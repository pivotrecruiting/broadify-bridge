import { WebSocket } from "ws";
import { createHash, createPublicKey, randomUUID } from "node:crypto";
import {
  isRelayCommand,
  type RelayCommand,
} from "./relay-command-allowlist.js";
import {
  stableStringify,
  type RelayCommandMetaT,
  type VerifySignedRelayCommandResultT,
  verifySignedRelayCommand,
} from "./relay-command-security.js";
import {
  getRelayCommandPolicy,
  resolveRelayCommandLane,
} from "./relay-command-policy.js";
import {
  getRelayBridgeEnrollmentPublicKey,
  signRelayBridgeAuthChallenge,
} from "./relay-bridge-identity.js";
import { lookup } from "node:dns/promises";
import net from "node:net";
import { networkInterfaces } from "node:os";
import { performance } from "node:perf_hooks";
import { getRuntimeAppVersion } from "./runtime-app-version.js";
import { describeRelaySocketError } from "./relay-socket-error.js";
import { ReconnectScheduler } from "./shared/backoff.js";
import { RelayDeliveryClock } from "./relay-delivery-clock.js";
import { RelayResultOutbox } from "./relay-result-outbox.js";
import {
  getNetworkFingerprint,
  type NetworkInterfacesT,
} from "./shared/network-fingerprint.js";

const MAX_RELAY_MESSAGE_BYTES = 2 * 1024 * 1024;
const RELAY_COMMAND_TTL_SECONDS = 30;
const RELAY_COMMAND_SKEW_SECONDS = 60;
// jtis live at most TTL+skew (<= 90 s), so eviction of still-live jtis only
// starts above ~55 commands/s.
const MAX_JTI_CACHE_SIZE = 5000;
const RELAY_PROTOCOL_VERSION = 2;
const RELAY_COMMAND_DEDUPE_TTL_MS =
  Number(process.env.BRIDGE_RELAY_COMMAND_DEDUPE_TTL_MS) || 5 * 60_000;
const RELAY_COMMAND_DEDUPE_MAX_ENTRIES =
  Number(process.env.BRIDGE_RELAY_COMMAND_DEDUPE_MAX_ENTRIES) || 5000;
const RELAY_WS_HEARTBEAT_INTERVAL_MS =
  Number(process.env.BRIDGE_RELAY_WS_HEARTBEAT_INTERVAL_MS) || 15000;
const RELAY_WS_HEARTBEAT_MAX_MISSES =
  Number(process.env.BRIDGE_RELAY_WS_HEARTBEAT_MAX_MISSES) || 2;
const RELAY_WS_IDLE_TIMEOUT_MS =
  Number(process.env.BRIDGE_RELAY_WS_IDLE_TIMEOUT_MS) || 90000;
// A connect that neither opens nor fails (a network that swallows packets)
// would otherwise block every further attempt.
const RELAY_WS_CONNECT_TIMEOUT_MS =
  Number(process.env.BRIDGE_RELAY_WS_CONNECT_TIMEOUT_MS) || 15000;
// Waits between connect attempts: 1 s doubling to 60 s, spread by jitter so
// that all bridges do not come back in the same instant after a relay deploy.
const RELAY_RECONNECT_BASE_MS = 1000;
const RELAY_RECONNECT_MAX_MS = 60_000;
const RELAY_RECONNECT_JITTER_RATIO = 0.2;
// The waits start from the shortest again only after a link that held this
// long. A relay that rejects the bridge right after every connect (an auth
// error) is then tried with a growing wait instead of every second.
const RELAY_STABLE_LINK_MS = 30_000;
// The link watch looks every 5 s for the two things that kill a link without
// the socket noticing: the process did not run (the computer slept, the event
// loop stood still - a tick that fires 15 s or more late), and the machine
// changed its network (Wi-Fi to cable, another Wi-Fi, a hotspot). The link is
// then checked at once instead of at the next heartbeat (up to 45 s later).
const RELAY_LINK_WATCH_INTERVAL_MS = 5000;
const RELAY_PAUSE_GAP_MS = 15_000;
const RELAY_LINK_PROBE_TIMEOUT_MS = 5000;
// Answers to commands that the link could not carry wait for the next link
// (see RelayResultOutbox). The relay keeps a command open for at most its
// execution budget (the longest is about two minutes) and an operation until
// its own timeout; after five minutes nobody waits any more.
const RELAY_RESULT_OUTBOX_MAX_ENTRIES = 100;
const RELAY_RESULT_OUTBOX_MAX_AGE_MS = 5 * 60_000;
const RELAY_READ_ONLY_COMMAND_CONCURRENCY =
  Number(process.env.BRIDGE_RELAY_READ_ONLY_COMMAND_CONCURRENCY) || 4;
// Backstop against unbounded pileups behind a stuck command; commands beyond
// this depth per concurrency key are rejected with `queue_overflow` instead
// of waiting into their relay timeout.
const MAX_SIDE_EFFECT_QUEUE_DEPTH = 8;

export class RelayCommandQueueOverflowError extends Error {
  readonly code = "queue_overflow";

  constructor(message: string) {
    super(message);
    this.name = "RelayCommandQueueOverflowError";
  }
}

/**
 * The relay already told the caller that the command failed, so it must not
 * run any more: the operator has seen the error and may have tried again.
 */
export class RelayCommandTooLateError extends Error {
  readonly code = "command_too_late";

  constructor() {
    super("The command came too late and was not executed");
    this.name = "RelayCommandTooLateError";
  }
}

/** The acknowledgement needs time as well before the relay gives up. */
const RELAY_ACK_RETURN_MARGIN_MS = 500;

const isDuration = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

const RELAY_PUBLIC_KEY_PEM =
  process.env.BRIDGE_RELAY_SIGNING_PUBLIC_KEY ||
  process.env.RELAY_SIGNING_PUBLIC_KEY;
const RELAY_PUBLIC_KEY_KID =
  process.env.BRIDGE_RELAY_SIGNING_KID || process.env.RELAY_SIGNING_KID;
const RELAY_JWKS_URL =
  process.env.BRIDGE_RELAY_JWKS_URL || process.env.RELAY_JWKS_URL;

const isPrivateIpv4 = (ip: string): boolean => {
  const parts = ip.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => Number.isNaN(part))) {
    return true;
  }
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
};

const isPrivateIpv6 = (ip: string): boolean => {
  const normalized = ip.toLowerCase();
  if (normalized === "::" || normalized === "::1") return true;
  if (normalized.startsWith("fe80:")) return true;
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
  if (normalized.startsWith("ff")) return true;
  if (normalized.startsWith("2001:db8")) return true;
  if (normalized.startsWith("::ffff:")) {
    const mapped = normalized.slice("::ffff:".length);
    if (net.isIP(mapped) === 4) {
      return isPrivateIpv4(mapped);
    }
  }
  return false;
};

const isPrivateAddress = (ip: string): boolean => {
  const ipVersion = net.isIP(ip);
  if (ipVersion === 4) {
    return isPrivateIpv4(ip);
  }
  if (ipVersion === 6) {
    return isPrivateIpv6(ip);
  }
  return true;
};

const validateJwksUrl = async (): Promise<URL> => {
  if (!RELAY_JWKS_URL) {
    throw new Error("JWKS URL not configured");
  }
  let url: URL;
  try {
    url = new URL(RELAY_JWKS_URL);
  } catch {
    throw new Error("Invalid JWKS URL");
  }
  if (url.protocol !== "https:") {
    throw new Error("JWKS URL must use https");
  }
  if (url.username || url.password) {
    throw new Error("JWKS URL must not include credentials");
  }
  const host = url.hostname;
  if (net.isIP(host)) {
    if (isPrivateAddress(host)) {
      throw new Error("JWKS URL resolves to private address");
    }
    return url;
  }
  const addresses = await lookup(host, { all: true });
  if (addresses.length === 0) {
    throw new Error("JWKS URL DNS lookup failed");
  }
  for (const record of addresses) {
    if (isPrivateAddress(record.address)) {
      throw new Error("JWKS URL resolves to private address");
    }
  }
  return url;
};

const getRelayMessageByteLength = (data: WebSocket.Data): number => {
  if (typeof data === "string") {
    return Buffer.byteLength(data, "utf-8");
  }
  if (Buffer.isBuffer(data)) {
    return data.length;
  }
  if (data instanceof ArrayBuffer) {
    return data.byteLength;
  }
  if (Array.isArray(data)) {
    return data.reduce((total, chunk) => total + chunk.length, 0);
  }
  return 0;
};

const relayMessageToString = (data: WebSocket.Data): string => {
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf-8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf-8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf-8");
  }
  return "";
};

/**
 * Relay message types
 */
/**
 * Sent to the relay upon connection to announce bridge identity/version.
 */
interface BridgeHelloMessage {
  type: "bridge_hello";
  bridgeId: string;
  protocolVersion: number;
  sessionId: string;
  lastProcessedSequence: number;
  version: string;
  bridgeName?: string;
  auth?: {
    bridgeKeyId: string;
    algorithm: "ed25519";
  };
}

interface BridgeEventMessage {
  type: "bridge_event";
  bridgeId: string;
  event: string;
  data?: unknown;
  timestamp: number;
}

/**
 * Conversation Intelligence broker request (bridge -> relay). Control
 * messages only; payload files upload directly to storage (contract §3 in
 * docs/integration/conversation-intelligence-contract.md).
 */
export type CiRequestTypeT =
  | "ci_call_start"
  | "ci_call_end"
  | "ci_upload_request"
  | "ci_upload_complete";

export type CiRequestMessageT = {
  type: CiRequestTypeT;
  callId: string;
  startedAt?: number;
  endedAt?: number;
  reason?: string;
  kind?: "graphics" | "transcript";
  controlSessionId?: string;
};

export type CiResultMessageT = {
  type: "ci_result";
  op: CiRequestTypeT;
  callId: string;
  success: boolean;
  accepted?: boolean;
  reason?: string;
  uploadUrl?: string;
  storagePath?: string;
  error?: string;
};

/**
 * Command payload received from relay.
 */
interface RelayCommandMessage {
  type: "command";
  requestId: string;
  sequence?: number;
  command: string;
  payload?: Record<string, unknown>;
  meta?: RelayCommandMetaT;
  signature?: string;
}

interface CommandReceivedMessage {
  type: "command_received";
  requestId: string;
  bridgeId: string;
  sequence?: number;
}

interface CommandQueuedMessage {
  type: "command_queued";
  requestId: string;
  bridgeId: string;
  sequence?: number;
  concurrencyKey: string;
  queuePosition: number;
  invalidates: string[];
}

interface CommandStartedMessage {
  type: "command_started";
  requestId: string;
  bridgeId: string;
  sequence?: number;
  concurrencyKey: string;
  invalidates: string[];
  operationId?: string;
}

interface OperationAcceptedMessage {
  type: "operation_accepted";
  requestId: string;
  operationId: string;
  bridgeId: string;
  command: string;
  status: "queued" | "running";
  concurrencyKey: string;
  invalidates: string[];
}

interface OperationResultMessage {
  type: "operation_result";
  operationId: string;
  requestId: string;
  bridgeId: string;
  command: string;
  success: boolean;
  data?: unknown;
  error?: string;
  code?: string;
  invalidates: string[];
}

/**
 * Command result response sent back to relay.
 */
interface CommandResultMessage {
  type: "command_result";
  requestId: string;
  success: boolean;
  data?: unknown;
  error?: string;
  code?: string;
}

interface RelayBridgeAuthChallengeMessage {
  type: "bridge_auth_challenge";
  bridgeId: string;
  challengeId: string;
  nonce: string;
  iat: number;
  exp: number;
  bridgeKeyId: string;
  algorithm: "ed25519";
}

interface RelayBridgeAuthOkMessage {
  type: "bridge_auth_ok";
  bridgeId: string;
}

interface RelayBridgeAuthErrorMessage {
  type: "bridge_auth_error";
  bridgeId?: string;
  error: string;
}

interface BridgeAuthResponseMessage {
  type: "bridge_auth_response";
  bridgeId: string;
  challengeId: string;
  bridgeKeyId: string;
  algorithm: "ed25519";
  signature: string;
}

type RelayMessage =
  | RelayCommandMessage
  | RelayBridgeAuthChallengeMessage
  | RelayBridgeAuthOkMessage
  | RelayBridgeAuthErrorMessage
  | CiResultMessageT;

type PublicKeyCacheEntry = {
  kid: string;
  key: ReturnType<typeof createPublicKey>;
};

type RelaySocketLikeT = {
  readyState: number;
  on(event: "open", listener: () => void): void;
  on(event: "message", listener: (data: WebSocket.Data) => void): void;
  on(event: "ping", listener: (data?: Buffer) => void): void;
  on(event: "pong", listener: () => void): void;
  on(event: "close", listener: (code?: number, reason?: Buffer | string) => void): void;
  on(event: "error", listener: (error: Error) => void): void;
  ping?: () => void;
  send: (data: string) => void;
  close: () => void;
  terminate: () => void;
};

type RelayClientDepsT = {
  createWebSocket?: (url: string) => RelaySocketLikeT;
  getVersion?: () => string;
  getEnrollmentPublicKey?: typeof getRelayBridgeEnrollmentPublicKey;
  signAuthChallenge?: typeof signRelayBridgeAuthChallenge;
  verifySignedCommand?: (message: RelayCommandMessage) => Promise<void>;
  /** Steady clock in ms for deadlines; tests only. */
  steadyNow?: () => number;
  isRelayCommand?: (command: string) => boolean;
  handleCommand?: (
    command: RelayCommand,
    payload?: Record<string, unknown>,
  ) => Promise<{
    success: boolean;
    data?: unknown;
    error?: string;
    errorCode?: string;
  }>;
  now?: () => Date;
  relayHeartbeatIntervalMs?: number;
  relayHeartbeatMaxMisses?: number;
  relayIdleTimeoutMs?: number;
  relayConnectTimeoutMs?: number;
  /** Jitter of the waits between connect attempts; fixed in tests. */
  random?: () => number;
  /** The machine's network interfaces (`os.networkInterfaces`). */
  networkInterfacesFn?: () => NetworkInterfacesT;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
  commandDedupeTtlMs?: number;
  commandDedupeMaxEntries?: number;
  readOnlyCommandConcurrency?: number;
};

/** What the bridge answers a relay command with. */
type RelayAnswerMessageT =
  | CommandResultMessage
  | OperationAcceptedMessage
  | OperationResultMessage;

type CommandResultCacheEntry = {
  expiresAt: number;
  sequence?: number;
  command: RelayCommand;
  payloadHash: string;
  result: CommandResultMessage | OperationAcceptedMessage;
};

type InFlightCommandResultEntry = {
  command: RelayCommand;
  payloadHash: string;
  sequence?: number;
  resultPromise: Promise<CommandResultMessage | OperationAcceptedMessage>;
};

type ActiveOperationEntry = {
  operationId: string;
  requestId: string;
  command: RelayCommand;
  payloadHash: string;
  concurrencyKey: string;
  invalidates: string[];
  status: "queued" | "running";
};

const publicKeyCache = new Map<string, PublicKeyCacheEntry>();
let jwksRefreshInFlight: Promise<void> | null = null;
const seenJti = new Map<string, number>();

const registerPublicKey = (
  kid: string,
  key: ReturnType<typeof createPublicKey>,
) => {
  publicKeyCache.set(kid, { kid, key });
};

const loadPublicKeyFromEnv = () => {
  if (!RELAY_PUBLIC_KEY_PEM || !RELAY_PUBLIC_KEY_KID) {
    return;
  }
  if (!publicKeyCache.has(RELAY_PUBLIC_KEY_KID)) {
    const key = createPublicKey(RELAY_PUBLIC_KEY_PEM);
    registerPublicKey(RELAY_PUBLIC_KEY_KID, key);
  }
};

const refreshJwks = async () => {
  if (!RELAY_JWKS_URL) {
    return;
  }
  if (jwksRefreshInFlight) {
    await jwksRefreshInFlight;
    return;
  }
  jwksRefreshInFlight = (async () => {
    const jwksUrl = await validateJwksUrl();
    const response = await fetch(jwksUrl.toString(), { method: "GET" });
    if (!response.ok) {
      throw new Error(`JWKS fetch failed: ${response.status}`);
    }
    const data = (await response.json()) as {
      keys?: Record<string, unknown>[];
    };
    if (!Array.isArray(data.keys)) {
      throw new Error("JWKS response missing keys");
    }
    for (const key of data.keys) {
      if (typeof key?.kid !== "string") {
        continue;
      }
      try {
        const publicKey = createPublicKey({ key, format: "jwk" });
        registerPublicKey(key.kid, publicKey);
      } catch {
        // ignore invalid keys
      }
    }
  })();
  try {
    await jwksRefreshInFlight;
  } finally {
    jwksRefreshInFlight = null;
  }
};

const getPublicKey = async (kid: string) => {
  loadPublicKeyFromEnv();
  const cached = publicKeyCache.get(kid);
  if (cached) {
    return cached.key;
  }
  if (RELAY_JWKS_URL) {
    await refreshJwks();
    return publicKeyCache.get(kid)?.key;
  }
  return undefined;
};

const defaultHandleCommand = async (
  command: RelayCommand,
  payload?: Record<string, unknown>,
) => {
  const { commandRouter } = await import("./command-router.js");
  return commandRouter.handleCommand(command, payload);
};

const getCommandPayloadHash = (payload?: Record<string, unknown>): string => {
  return createHash("sha256")
    .update(stableStringify(payload ?? null))
    .digest("hex");
};

const buildRequestIdConflictResult = (
  requestId: string,
): CommandResultMessage => ({
  type: "command_result",
  requestId,
  success: false,
  error: "requestId already exists for a different command or payload",
  code: "request_id_conflict",
});

/**
 * Relay Client Service
 *
 * Manages outbound WebSocket connection to Relay Server.
 * Handles bridge registration, command reception, and result sending.
 */
export class RelayClient {
  private ws: RelaySocketLikeT | null = null;
  private bridgeId: string;
  private relayUrl: string;
  private bridgeName?: string;
  private readonly relaySessionId: string;
  private lastProcessedSequence = 0;
  private readonly deliveryClock = new RelayDeliveryClock(() => this.steadyNow());
  private readonly commandResultCache = new Map<string, CommandResultCacheEntry>();
  private readonly inFlightCommandResults = new Map<
    string,
    InFlightCommandResultEntry
  >();
  private readonly readOnlyCommandQueue: Array<() => void> = [];
  private activeReadOnlyCommands = 0;
  // One serial lane per lane key (resolveRelayCommandLane: the policy
  // concurrencyKey, split for meeting-layer graphics). A single global lane
  // meant a long-running dialog/download command (up to 130s) blocked every
  // other control action - camera switch, PiP, keyer, mute - into relay
  // timeouts. Same key stays strictly serial; different keys run independently.
  private readonly sideEffectLanesByKey = new Map<
    string,
    { active: boolean; queue: Array<() => void> }
  >();
  private readonly activeOperationsByConcurrencyKey = new Map<
    string,
    ActiveOperationEntry
  >();
  private readonly pendingCiRequests = new Map<
    string,
    {
      promise: Promise<CiResultMessageT>;
      resolve: (result: CiResultMessageT) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private readonly reconnectScheduler: ReconnectScheduler;
  private readonly resultOutbox = new RelayResultOutbox<RelayAnswerMessageT>({
    maxEntries: RELAY_RESULT_OUTBOX_MAX_ENTRIES,
    maxAgeMs: RELAY_RESULT_OUTBOX_MAX_AGE_MS,
    // The relay drops a second `command_result` or `operation_accepted` (it
    // knows the request no more), but announces an `operation_result` again.
    isSafeToRepeat: (message) => message.type !== "operation_result",
  });
  private connectTimer: NodeJS.Timeout | null = null;
  /** When the current link opened; null while there is none. */
  private linkOpenedAt: number | null = null;
  private linkWatchTimer: NodeJS.Timeout | null = null;
  private lastLinkWatchTickAt = 0;
  /** The networks the machine was on at the last tick; null when unknown. */
  private lastNetworkFingerprint: string | null = null;
  private linkProbeTimer: NodeJS.Timeout | null = null;
  /** Counts everything received from the relay; a probe compares against it. */
  private relayActivitySeq = 0;
  private relayHeartbeatTimer: NodeJS.Timeout | null = null;
  private relayLivenessTimer: NodeJS.Timeout | null = null;
  private relayKeepaliveTimer: NodeJS.Timeout | null = null;
  private relayMissedHeartbeats = 0;
  private isConnecting = false;
  private isShuttingDown = false;
  private lastSeen: Date | null = null;
  private logger: {
    info: (msg: string) => void;
    error: (msg: string) => void;
    warn: (msg: string) => void;
    debug?: (msg: string) => void;
  };
  private readonly deps: RelayClientDepsT;

  /**
   * Create a relay client instance.
   *
   * @param bridgeId Bridge identifier.
   * @param relayUrl Relay WebSocket URL.
   * @param logger Optional logger implementation.
   * @param bridgeName Optional bridge display name.
   */
  constructor(
    bridgeId: string,
    relayUrl: string,
    logger?: {
      info: (msg: string) => void;
      error: (msg: string) => void;
      warn: (msg: string) => void;
      debug?: (msg: string) => void;
    },
    bridgeName?: string,
    deps: RelayClientDepsT = {},
  ) {
    this.bridgeId = bridgeId;
    this.relayUrl = relayUrl;
    this.bridgeName = bridgeName;
    this.relaySessionId = randomUUID();
    this.deps = deps;
    this.reconnectScheduler = new ReconnectScheduler({
      baseMs: RELAY_RECONNECT_BASE_MS,
      maxMs: RELAY_RECONNECT_MAX_MS,
      jitterRatio: RELAY_RECONNECT_JITTER_RATIO,
      // Only what was given: an undefined entry would replace the default.
      ...(deps.setTimeoutFn ? { setTimeoutFn: deps.setTimeoutFn } : {}),
      ...(deps.clearTimeoutFn ? { clearTimeoutFn: deps.clearTimeoutFn } : {}),
      ...(deps.random ? { random: deps.random } : {}),
    });
    this.logger = logger || {
      info: (msg: string) => console.log(`[RelayClient] ${msg}`),
      error: (msg: string) => console.error(`[RelayClient] ${msg}`),
      warn: (msg: string) => console.warn(`[RelayClient] ${msg}`),
      debug: (msg: string) => console.debug(`[RelayClient] ${msg}`),
    };
  }

  /**
   * Publish bridge event to relay subscribers.
   *
   * @param payload Event payload (type + data).
   */
  sendBridgeEvent(payload: { event: string; data?: unknown }): void {
    if (!this.isConnected()) {
      this.logger.warn("Cannot send bridge event: not connected to relay");
      return;
    }
    const message: BridgeEventMessage = {
      type: "bridge_event",
      bridgeId: this.bridgeId,
      event: payload.event,
      data: payload.data,
      timestamp: Date.now(),
    };
    this.send(message);
  }

  /**
   * Send a Conversation Intelligence broker request and await its ci_result.
   * Requests are joined per (op, callId): a duplicate while one is in flight
   * returns the same promise. Rejections (not connected, timeout, socket
   * loss) are retried by the upload queue's backoff, never here.
   */
  sendCiRequest(
    request: CiRequestMessageT,
    timeoutMs = 15_000,
  ): Promise<CiResultMessageT> {
    const key = `${request.type}:${request.callId}`;
    const pending = this.pendingCiRequests.get(key);
    if (pending) {
      return pending.promise;
    }
    if (!this.isConnected()) {
      return Promise.reject(new Error("Relay not connected"));
    }

    let resolve!: (result: CiResultMessageT) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<CiResultMessageT>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const timer = setTimeout(() => {
      this.pendingCiRequests.delete(key);
      reject(new Error(`CI request timed out: ${key}`));
    }, timeoutMs);
    timer.unref?.();
    this.pendingCiRequests.set(key, { promise, resolve, reject, timer });

    this.send({ ...request, bridgeId: this.bridgeId });
    return promise;
  }

  private handleCiResult(message: CiResultMessageT): void {
    const key = `${message.op}:${message.callId}`;
    const pending = this.pendingCiRequests.get(key);
    if (!pending) {
      this.logger.warn(`Unmatched ci_result for ${key}`);
      return;
    }
    clearTimeout(pending.timer);
    this.pendingCiRequests.delete(key);
    pending.resolve(message);
  }

  private rejectPendingCiRequests(reason: string): void {
    for (const [key, pending] of this.pendingCiRequests) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`${reason}: ${key}`));
    }
    this.pendingCiRequests.clear();
  }

  /**
   * Check if connected to relay
   */
  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  /**
   * Get last seen timestamp
   */
  getLastSeen(): Date | null {
    return this.lastSeen;
  }

  private markRelayActivity(source: string): void {
    this.lastSeen = (this.deps.now ?? (() => new Date()))();
    this.relayMissedHeartbeats = 0;
    this.relayActivitySeq += 1;
    this.resultOutbox.relayAnswered();
    this.resetRelayLivenessWatchdog();
    this.logger.debug?.(`[RelayClient] Relay activity: ${source}`);
  }

  private pruneCommandResultCache(now = Date.now()): void {
    const maxEntries =
      this.deps.commandDedupeMaxEntries ?? RELAY_COMMAND_DEDUPE_MAX_ENTRIES;
    for (const [requestId, entry] of this.commandResultCache.entries()) {
      if (entry.expiresAt <= now) {
        this.commandResultCache.delete(requestId);
      }
    }
    while (this.commandResultCache.size > maxEntries) {
      const oldest = this.commandResultCache.keys().next().value as
        | string
        | undefined;
      if (!oldest) {
        break;
      }
      this.commandResultCache.delete(oldest);
    }
  }

  private getCachedCommandResult(requestId: string): CommandResultCacheEntry | null {
    this.pruneCommandResultCache();
    const cached = this.commandResultCache.get(requestId);
    if (!cached) {
      return null;
    }
    if (cached.expiresAt <= Date.now()) {
      this.commandResultCache.delete(requestId);
      return null;
    }
    return cached;
  }

  private cacheCommandResult(
    requestId: string,
    sequence: number | undefined,
    command: RelayCommand,
    payloadHash: string,
    result: CommandResultMessage | OperationAcceptedMessage,
  ): void {
    const dedupeTtlMs = this.deps.commandDedupeTtlMs ?? RELAY_COMMAND_DEDUPE_TTL_MS;
    this.pruneCommandResultCache();
    this.commandResultCache.set(requestId, {
      expiresAt: Date.now() + dedupeTtlMs,
      sequence,
      command,
      payloadHash,
      result,
    });
    this.pruneCommandResultCache();
  }

  private getReadOnlyCommandConcurrency(): number {
    const configured =
      this.deps.readOnlyCommandConcurrency ?? RELAY_READ_ONLY_COMMAND_CONCURRENCY;
    return Number.isFinite(configured) && configured > 0
      ? Math.floor(configured)
      : RELAY_READ_ONLY_COMMAND_CONCURRENCY;
  }

  private enqueueReadOnlyCommand<T>(
    operation: () => Promise<T>,
    onStart: () => void,
  ): Promise<T> {
    const maxConcurrent = this.getReadOnlyCommandConcurrency();

    return new Promise<T>((resolve, reject) => {
      const run = () => {
        this.activeReadOnlyCommands += 1;
        onStart();
        operation()
          .then(resolve, reject)
          .finally(() => {
            this.activeReadOnlyCommands -= 1;
            const next = this.readOnlyCommandQueue.shift();
            next?.();
          });
      };

      if (this.activeReadOnlyCommands < maxConcurrent) {
        run();
        return;
      }

      this.readOnlyCommandQueue.push(run);
    });
  }

  private getSideEffectLane(concurrencyKey: string): {
    active: boolean;
    queue: Array<() => void>;
  } {
    let lane = this.sideEffectLanesByKey.get(concurrencyKey);
    if (!lane) {
      lane = { active: false, queue: [] };
      this.sideEffectLanesByKey.set(concurrencyKey, lane);
    }
    return lane;
  }

  private enqueueSideEffectCommand<T>(
    concurrencyKey: string,
    operation: () => Promise<T>,
    onStart: () => void,
    startWithinMs?: number,
  ): Promise<T> {
    const lane = this.getSideEffectLane(concurrencyKey);
    const queuedAt = this.steadyNow();
    return new Promise<T>((resolve, reject) => {
      const runNext = () => {
        lane.active = false;
        const next = lane.queue.shift();
        if (next) {
          next();
        } else {
          this.sideEffectLanesByKey.delete(concurrencyKey);
        }
      };
      const run = () => {
        if (isDuration(startWithinMs) && this.steadyNow() - queuedAt >= startWithinMs) {
          reject(new RelayCommandTooLateError());
          runNext();
          return;
        }
        lane.active = true;
        onStart();
        operation().then(resolve, reject).finally(runNext);
      };

      if (!lane.active) {
        run();
        return;
      }

      if (lane.queue.length >= MAX_SIDE_EFFECT_QUEUE_DEPTH) {
        reject(
          new RelayCommandQueueOverflowError(
            `Command queue for '${concurrencyKey}' is full (${MAX_SIDE_EFFECT_QUEUE_DEPTH} waiting).`,
          ),
        );
        return;
      }

      lane.queue.push(run);
    });
  }

  private async executeCommandWithSlaLogging(
    command: RelayCommand,
    requestId: string,
    payload?: Record<string, unknown>,
  ): Promise<{
    success: boolean;
    data?: unknown;
    error?: string;
    errorCode?: string;
  }> {
    const policy = getRelayCommandPolicy(command);
    const handleCommand = this.deps.handleCommand ?? defaultHandleCommand;
    const startedAt = Date.now();
    let exceededSla = false;
    const setTimeoutFn = this.deps.setTimeoutFn ?? setTimeout;
    const clearTimeoutFn = this.deps.clearTimeoutFn ?? clearTimeout;
    const timeoutId = setTimeoutFn(() => {
      exceededSla = true;
      this.logger.warn(
        `[RelayClient] command_sla_exceeded ${JSON.stringify({
          command,
          requestId,
          timeoutClass: policy.timeoutClass,
          bridgeLocalSlaMs: policy.bridgeLocalSlaMs,
        })}`,
      );
    }, policy.bridgeLocalSlaMs);
    timeoutId.unref?.();

    let success = false;
    try {
      const result = await handleCommand(command, payload);
      success = result.success;
      return result;
    } finally {
      clearTimeoutFn(timeoutId);
      const durationMs = Date.now() - startedAt;
      const logPayload = JSON.stringify({
        command,
        requestId,
        executionMode: policy.executionMode,
        timeoutClass: policy.timeoutClass,
        success,
        durationMs,
        bridgeLocalSlaMs: policy.bridgeLocalSlaMs,
      });
      if (exceededSla) {
        this.logger.warn(`[RelayClient] command_completed_after_sla ${logPayload}`);
      } else if (policy.executionMode === "side_effect") {
        // What changed something must be in the log at its default level.
        this.logger.info(`[RelayClient] command_completed ${logPayload}`);
      } else {
        this.logger.debug?.(`[RelayClient] command_completed ${logPayload}`);
      }
    }
  }

  private scheduleCommandExecution(
    command: RelayCommand,
    requestId: string,
    sequence: number | undefined,
    payload?: Record<string, unknown>,
    operationId?: string,
    startWithinMs?: number,
  ): Promise<{
    success: boolean;
    data?: unknown;
    error?: string;
    errorCode?: string;
  }> {
    const policy = getRelayCommandPolicy(command);
    const operation = () =>
      this.executeCommandWithSlaLogging(command, requestId, payload);
    // The lane can depend on the payload (meeting-layer graphics commands);
    // command_queued/command_started report the lane the command really waits
    // and runs in, so queuePosition and concurrencyKey describe the same queue.
    const laneKey = resolveRelayCommandLane(policy, payload);
    const sideEffectLane =
      policy.executionMode === "side_effect"
        ? this.sideEffectLanesByKey.get(laneKey)
        : undefined;
    const queuePosition =
      policy.executionMode === "side_effect"
        ? (sideEffectLane?.queue.length ?? 0) + (sideEffectLane?.active ? 1 : 0)
        : Math.max(
            0,
            this.activeReadOnlyCommands -
              this.getReadOnlyCommandConcurrency() +
              1,
          ) + this.readOnlyCommandQueue.length;
    const queuedMessage: CommandQueuedMessage = {
      type: "command_queued",
      requestId,
      bridgeId: this.bridgeId,
      sequence,
      concurrencyKey: laneKey,
      queuePosition,
      invalidates: policy.invalidates,
    };
    this.send(queuedMessage);
    const onStart = () => {
      const startedMessage: CommandStartedMessage = {
        type: "command_started",
        requestId,
        bridgeId: this.bridgeId,
        sequence,
        concurrencyKey: laneKey,
        invalidates: policy.invalidates,
        operationId,
      };
      this.send(startedMessage);
    };

    if (policy.executionMode === "side_effect") {
      return this.enqueueSideEffectCommand(laneKey, operation, onStart, startWithinMs);
    }

    return this.enqueueReadOnlyCommand(operation, onStart);
  }

  private async executeCommandToResultMessage(
    command: RelayCommand,
    requestId: string,
    sequence: number | undefined,
    payloadHash: string,
    payload?: Record<string, unknown>,
    startWithinMs?: number,
  ): Promise<CommandResultMessage> {
    await Promise.resolve();
    let resultMessage: CommandResultMessage;
    try {
      const result = await this.scheduleCommandExecution(
        command,
        requestId,
        sequence,
        payload,
        undefined,
        startWithinMs,
      );
      resultMessage = {
        type: "command_result",
        requestId,
        success: result.success,
        data: result.data,
        error: result.error,
        code: result.errorCode,
      };
    } catch (error: unknown) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      resultMessage = {
        type: "command_result",
        requestId,
        success: false,
        error: errorMessage,
        code:
          error instanceof RelayCommandQueueOverflowError ||
          error instanceof RelayCommandTooLateError
            ? error.code
            : undefined,
      };
    }

    this.cacheCommandResult(requestId, sequence, command, payloadHash, resultMessage);
    return resultMessage;
  }

  private async executeCommandToOutboundMessage(
    command: RelayCommand,
    requestId: string,
    sequence: number | undefined,
    payloadHash: string,
    payload?: Record<string, unknown>,
    startWithinMs?: number,
  ): Promise<CommandResultMessage | OperationAcceptedMessage> {
    const policy = getRelayCommandPolicy(command);
    if (policy.responseMode !== "async") {
      return this.executeCommandToResultMessage(
        command,
        requestId,
        sequence,
        payloadHash,
        payload,
        startWithinMs,
      );
    }

    await Promise.resolve();
    const active = this.activeOperationsByConcurrencyKey.get(
      policy.concurrencyKey,
    );
    if (active) {
      if (
        policy.resourceConflictPolicy === "join_existing" &&
        active.command === command &&
        active.payloadHash === payloadHash
      ) {
        return {
          type: "operation_accepted",
          requestId,
          operationId: active.operationId,
          bridgeId: this.bridgeId,
          command,
          status: active.status,
          concurrencyKey: active.concurrencyKey,
          invalidates: active.invalidates,
        };
      }

      return {
        type: "command_result",
        requestId,
        success: false,
        error: "Resource is busy with another operation",
        code: "resource_busy",
      };
    }

    const operationId = requestId;
    const activeOperation: ActiveOperationEntry = {
      operationId,
      requestId,
      command,
      payloadHash,
      concurrencyKey: policy.concurrencyKey,
      invalidates: policy.invalidates,
      status: "queued",
    };
    this.activeOperationsByConcurrencyKey.set(
      policy.concurrencyKey,
      activeOperation,
    );

    const executionPromise = this.scheduleCommandExecution(
      command,
      requestId,
      sequence,
      payload,
      operationId,
    );
    activeOperation.status = "running";

    void executionPromise
      .then((result) => {
        const message: OperationResultMessage = {
          type: "operation_result",
          operationId,
          requestId,
          bridgeId: this.bridgeId,
          command,
          success: result.success,
          data: result.data,
          error: result.error,
          code: result.errorCode,
          invalidates: policy.invalidates,
        };
        this.deliverAnswer(message);
      })
      .catch((error: unknown) => {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        const message: OperationResultMessage = {
          type: "operation_result",
          operationId,
          requestId,
          bridgeId: this.bridgeId,
          command,
          success: false,
          error: errorMessage,
          invalidates: policy.invalidates,
        };
        this.deliverAnswer(message);
      })
      .finally(() => {
        const current = this.activeOperationsByConcurrencyKey.get(
          policy.concurrencyKey,
        );
        if (current?.operationId === operationId) {
          this.activeOperationsByConcurrencyKey.delete(policy.concurrencyKey);
        }
      });

    const accepted: OperationAcceptedMessage = {
      type: "operation_accepted",
      requestId,
      operationId,
      bridgeId: this.bridgeId,
      command,
      status: activeOperation.status,
      concurrencyKey: policy.concurrencyKey,
      invalidates: policy.invalidates,
    };
    this.cacheCommandResult(requestId, sequence, command, payloadHash, accepted);
    return accepted;
  }

  private async publishResyncSnapshots(reason: string): Promise<void> {
    const handleCommand = this.deps.handleCommand ?? defaultHandleCommand;
    this.sendBridgeEvent({
      event: "bridge_resync_required",
      data: { reason, at: Date.now() },
    });

    const snapshotCommands: Array<{
      command: RelayCommand;
      payload?: Record<string, unknown>;
      event: string;
    }> = [
      { command: "get_status", event: "bridge_status_snapshot" },
      { command: "engine_get_status", event: "engine_status_snapshot" },
      // The connection list (ADR-0014): what should be connected and what is.
      { command: "connections_get", event: "connections_status_snapshot" },
      { command: "list_outputs", event: "outputs_snapshot" },
      { command: "graphics_list", event: "graphics_snapshot" },
      // The studio graphics_list only covers the studio plane. The meeting
      // graphics planes (back/front) carry the additive preset "active" state
      // that control clients mirror, so they must be re-published on reconnect
      // too — otherwise a preset badge stays stale until the next live change.
      { command: "graphics_list_meeting", event: "graphics_meeting_snapshot" },
      // Meeting + deck state joined the resync set with WP-2.4: after a relay
      // reconnect the webapp otherwise kept a stale recording/program view.
      // The webapp already listens for "meeting_status_snapshot".
      { command: "meeting_get_state", event: "meeting_status_snapshot" },
      { command: "streamdeck_status", event: "streamdeck_status_snapshot" },
    ];

    for (const snapshot of snapshotCommands) {
      try {
        const result = await handleCommand(snapshot.command, snapshot.payload);
        if (!result.success) {
          this.logger.warn(
            `Failed to publish ${snapshot.event}: ${result.error ?? "command failed"}`,
          );
          continue;
        }
        this.sendBridgeEvent({
          event: snapshot.event,
          data: {
            reason,
            snapshot: result.data,
            at: Date.now(),
          },
        });
      } catch (error: unknown) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        this.logger.warn(`Failed to publish ${snapshot.event}: ${errorMessage}`);
      }
    }
  }

  private startRelayHeartbeat(): void {
    this.clearRelayHeartbeat();

    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || this.isShuttingDown) {
      return;
    }

    if (!this.ws.ping) {
      this.logger.debug?.("[RelayClient] Relay heartbeat disabled: socket has no ping()");
      return;
    }

    const relayHeartbeatIntervalMs =
      this.deps.relayHeartbeatIntervalMs ?? RELAY_WS_HEARTBEAT_INTERVAL_MS;
    const relayHeartbeatMaxMisses =
      this.deps.relayHeartbeatMaxMisses ?? RELAY_WS_HEARTBEAT_MAX_MISSES;
    const setIntervalFn = this.deps.setIntervalFn ?? setInterval;

    this.relayMissedHeartbeats = 0;
    this.relayHeartbeatTimer = setIntervalFn(() => {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        return;
      }

      const ping = ws.ping;
      if (!ping) {
        return;
      }

      if (this.relayMissedHeartbeats >= relayHeartbeatMaxMisses) {
        this.logger.warn(
          `Relay heartbeat missed ${this.relayMissedHeartbeats} time(s), terminating socket`
        );
        try {
          ws.terminate();
        } catch {
          // Ignore terminate errors; close handler will drive reconnect.
        }
        return;
      }

      this.relayMissedHeartbeats += 1;
      try {
        ping.call(ws);
        this.logger.debug?.(
          `[RelayClient] Sent relay heartbeat ping #${this.relayMissedHeartbeats}`
        );
      } catch (error: unknown) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        this.logger.warn(`Failed to send relay heartbeat ping: ${errorMessage}`);
      }
    }, relayHeartbeatIntervalMs);
    this.relayHeartbeatTimer.unref?.();
  }

  private clearRelayHeartbeat(): void {
    const clearIntervalFn = this.deps.clearIntervalFn ?? clearInterval;
    if (this.relayHeartbeatTimer) {
      clearIntervalFn(this.relayHeartbeatTimer);
      this.relayHeartbeatTimer = null;
    }
    if (this.relayKeepaliveTimer) {
      clearIntervalFn(this.relayKeepaliveTimer);
      this.relayKeepaliveTimer = null;
    }
    this.relayMissedHeartbeats = 0;
  }

  // Application-level keepalive on top of the WS ping heartbeat: a tiny
  // bridge_event every 25s guarantees real traffic on EVERY hop (relay app,
  // edge proxies), so neither an idle-suspending relay host nor a proxy idle
  // timeout can silently kill an otherwise healthy connection. Subscribed
  // webapp clients ignore the unknown event name.
  private startRelayKeepalive(): void {
    const setIntervalFn = this.deps.setIntervalFn ?? setInterval;
    const clearIntervalFn = this.deps.clearIntervalFn ?? clearInterval;
    if (this.relayKeepaliveTimer) {
      clearIntervalFn(this.relayKeepaliveTimer);
    }
    this.relayKeepaliveTimer = setIntervalFn(() => {
      if (!this.isConnected()) {
        return;
      }
      this.sendBridgeEvent({ event: "keepalive" });
    }, 25_000);
    this.relayKeepaliveTimer.unref?.();
  }

  private resetRelayLivenessWatchdog(): void {
    if (this.relayLivenessTimer) {
      clearTimeout(this.relayLivenessTimer);
      this.relayLivenessTimer = null;
    }

    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || this.isShuttingDown) {
      return;
    }

    const relayIdleTimeoutMs =
      this.deps.relayIdleTimeoutMs ?? RELAY_WS_IDLE_TIMEOUT_MS;
    const setTimeoutFn = this.deps.setTimeoutFn ?? setTimeout;
    this.relayLivenessTimer = setTimeoutFn(() => {
      this.relayLivenessTimer = null;
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return;
      }
      this.logger.warn(
        `Relay connection idle for >${relayIdleTimeoutMs}ms, terminating socket`
      );
      try {
        this.ws.terminate();
      } catch {
        // Ignore terminate errors; close handler will drive reconnect.
      }
    }, relayIdleTimeoutMs);
    this.relayLivenessTimer.unref?.();
  }

  private clearRelayLivenessWatchdog(): void {
    const clearTimeoutFn = this.deps.clearTimeoutFn ?? clearTimeout;
    if (this.relayLivenessTimer) {
      clearTimeoutFn(this.relayLivenessTimer);
      this.relayLivenessTimer = null;
    }
  }

  /**
   * Connect to relay server.
   *
   * @returns Promise resolved when connection attempt is initiated.
   */
  async connect(): Promise<void> {
    if (this.isConnecting || this.isShuttingDown) {
      return;
    }

    if (this.isConnected()) {
      this.logger.debug?.("Already connected to relay");
      return;
    }

    this.isConnecting = true;

    try {
      this.logger.info(`Connecting to relay at ${this.relayUrl}...`);

      const ws = (this.deps.createWebSocket ?? ((url) => new WebSocket(url)))(
        this.relayUrl,
      );
      this.ws = ws;
      this.startLinkWatch();
      this.armConnectTimeout(ws);

      ws.on("open", () => {
        if (this.ws !== ws) {
          return;
        }
        this.logger.info("Connected to relay server");
        this.isConnecting = false;
        this.clearConnectTimer();
        this.linkOpenedAt = Date.now();
        this.deliveryClock.reset();
        this.markRelayActivity("open");
        this.startRelayHeartbeat();

        // Send bridge_hello message
        this.sendHello();
      });

      ws.on("message", (data: WebSocket.Data) => {
        this.markRelayActivity("message");
        this.handleMessage(data);
      });

      ws.on("ping", (data) => {
        if (this.ws === ws && data && data.length > 0) {
          this.deliveryClock.observe(Number(data.toString("utf-8")));
        }
        this.markRelayActivity("ping");
      });

      ws.on("pong", () => {
        this.markRelayActivity("pong");
      });

      ws.on("close", (code?: number, reason?: Buffer | string) => {
        if (this.ws !== ws) {
          // An older socket reports its end late: the current link is not its.
          return;
        }
        const closeReason =
          typeof reason === "string"
            ? reason
            : Buffer.isBuffer(reason)
              ? reason.toString("utf-8")
              : "";
        if (code || closeReason) {
          this.logger.warn(
            `Disconnected from relay server (code: ${code ?? "unknown"}, reason: ${closeReason || "n/a"})`
          );
        } else {
          this.logger.warn("Disconnected from relay server");
        }
        this.handleSocketClosed(ws);
      });

      ws.on("error", (error: Error) => {
        if (this.ws !== ws) {
          // A socket that was given up (connect timeout) reports its abort.
          return;
        }
        this.logger.error(`WebSocket error: ${describeRelaySocketError(error)}`);
        this.clearRelayHeartbeat();
        this.clearRelayLivenessWatchdog();
        this.isConnecting = false;
      });
    } catch (error: unknown) {
      this.isConnecting = false;
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Failed to create WebSocket connection: ${errorMessage}`,
      );

      if (!this.isShuttingDown) {
        this.scheduleReconnect();
      }
    }
  }

  /**
   * Send bridge_hello message
   */
  private sendHello(): void {
    if (!this.isConnected()) {
      return;
    }

    const message: BridgeHelloMessage = {
      type: "bridge_hello",
      bridgeId: this.bridgeId,
      protocolVersion: RELAY_PROTOCOL_VERSION,
      sessionId: this.relaySessionId,
      lastProcessedSequence: this.lastProcessedSequence,
      version: getRuntimeAppVersion(),
    };
    if (this.bridgeName) {
      message.bridgeName = this.bridgeName;
    }
    const getEnrollmentPublicKey =
      this.deps.getEnrollmentPublicKey ?? getRelayBridgeEnrollmentPublicKey;
    const getVersionValue = this.deps.getVersion ?? getRuntimeAppVersion;
    message.version = getVersionValue();
    void getEnrollmentPublicKey()
      .then((identity) => {
        message.auth = {
          bridgeKeyId: identity.keyId,
          algorithm: identity.algorithm,
        };
      })
      .catch(() => {
        // Best-effort capability advertisement; relay can still fall back during rollout.
      })
      .finally(() => {
        this.send(message);
        this.logger.debug?.(`Sent bridge_hello with bridgeId: ${this.bridgeId}`);
      });
  }

  /**
   * Handle incoming message from relay.
   *
   * Relay data is untrusted and must be validated downstream.
   */
  private async handleMessage(data: WebSocket.Data): Promise<void> {
    try {
      const messageSize = getRelayMessageByteLength(data);
      if (messageSize > MAX_RELAY_MESSAGE_BYTES) {
        this.logger.warn(
          `Dropped relay message exceeding size limit (${messageSize} bytes)`,
        );
        return;
      }
      const messageText = relayMessageToString(data);
      if (!messageText) {
        this.logger.warn("Dropped relay message: empty payload");
        return;
      }
      const message: RelayMessage = JSON.parse(messageText);
      this.lastSeen = (this.deps.now ?? (() => new Date()))();

      if (message.type === "bridge_auth_challenge") {
        await this.handleBridgeAuthChallenge(message);
      } else if (message.type === "bridge_auth_ok") {
        this.logger.info("Relay bridge auth successful");
        this.startRelayKeepalive();
        this.redeliverHeldAnswers();
        void this.publishResyncSnapshots("bridge_auth_ok");
      } else if (message.type === "bridge_auth_error") {
        this.logger.warn(`Relay bridge auth failed: ${message.error}`);
        this.ws?.close();
      } else if (message.type === "command") {
        await this.handleCommand(message);
      } else if (message.type === "ci_result") {
        this.handleCiResult(message);
      } else {
        this.logger.warn(
          `Unknown message type: ${(message as { type: string }).type}`,
        );
      }
    } catch (error: unknown) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      this.logger.error(`Error handling message: ${errorMessage}`);
    }
  }

  private async handleBridgeAuthChallenge(
    message: RelayBridgeAuthChallengeMessage,
  ): Promise<void> {
    if (message.bridgeId !== this.bridgeId) {
      this.logger.warn("Ignored bridge auth challenge for different bridgeId");
      return;
    }

    try {
      const signAuthChallenge =
        this.deps.signAuthChallenge ?? signRelayBridgeAuthChallenge;
      const { bridgeKeyId, algorithm, signature } =
        await signAuthChallenge({
          bridgeId: message.bridgeId,
          challengeId: message.challengeId,
          nonce: message.nonce,
          iat: message.iat,
          exp: message.exp,
          bridgeKeyId: message.bridgeKeyId,
          algorithm: message.algorithm,
        });

      const response: BridgeAuthResponseMessage = {
        type: "bridge_auth_response",
        bridgeId: message.bridgeId,
        challengeId: message.challengeId,
        bridgeKeyId,
        algorithm,
        signature,
      };
      this.send(response);
      this.logger.debug?.("Sent bridge_auth_response");
    } catch (error: unknown) {
      const errorMessage =
        error instanceof Error ? error.message : "Bridge auth signing failed";
      this.logger.warn(`Failed to sign bridge auth challenge: ${errorMessage}`);
      this.ws?.close();
    }
  }

  /**
   * Handle command from relay.
   *
   * @param message Untrusted relay command message.
   */
  private async handleCommand(message: RelayCommandMessage): Promise<void> {
    let verification: VerifySignedRelayCommandResultT;
    try {
      verification = await this.verifySignedCommand(message);
    } catch (error: unknown) {
      const errorMessage =
        error instanceof Error ? error.message : "Invalid relay signature";
      this.logger.warn(
        `Rejected relay command (requestId: ${message.requestId}): ${errorMessage}`,
      );
      this.send({
        type: "command_result",
        requestId: message.requestId,
        success: false,
        error: errorMessage,
      });
      return;
    }

    if (verification.replayedJti) {
      this.logger.debug?.(
        `Redelivered signed command, serving cached result (requestId: ${message.requestId})`,
      );
    }

    const isKnownRelayCommand = this.deps.isRelayCommand ?? isRelayCommand;
    if (!isKnownRelayCommand(message.command)) {
      this.logger.warn(`Rejected unknown command: ${String(message.command)}`);
      this.send({
        type: "command_result",
        requestId: message.requestId,
        success: false,
        error: "Unknown command",
      });
      return;
    }

    const command = message.command as RelayCommand;
    this.logger.debug?.(
      `Received relay command: ${command} (requestId: ${message.requestId})`,
    );

    const sequence =
      Number.isInteger(message.sequence) && (message.sequence as number) > 0
        ? (message.sequence as number)
        : undefined;
    const payloadHash = getCommandPayloadHash(message.payload);
    if (sequence) {
      this.lastProcessedSequence = Math.max(this.lastProcessedSequence, sequence);
    }

    const cachedResult = this.getCachedCommandResult(message.requestId);
    if (cachedResult) {
      if (
        cachedResult.command !== command ||
        cachedResult.payloadHash !== payloadHash
      ) {
        this.logger.warn(
          `Rejected duplicate requestId with conflicting command payload: ${message.requestId}`,
        );
        this.send(buildRequestIdConflictResult(message.requestId));
        return;
      }
      this.lastProcessedSequence = Math.max(
        this.lastProcessedSequence,
        cachedResult.sequence ?? 0,
      );
      this.send({
        type: "command_received",
        requestId: message.requestId,
        bridgeId: this.bridgeId,
        sequence,
      });
      if (this.resultOutbox.claimForReplay(cachedResult.result)) {
        this.deliverAnswer(cachedResult.result);
        this.logger.debug?.(
          `Replayed cached command_result for duplicate requestId: ${message.requestId}`,
        );
      }
      return;
    }

    const inFlight = this.inFlightCommandResults.get(message.requestId);
    if (inFlight) {
      if (inFlight.command !== command || inFlight.payloadHash !== payloadHash) {
        this.logger.warn(
          `Rejected duplicate requestId with conflicting in-flight command payload: ${message.requestId}`,
        );
        this.send(buildRequestIdConflictResult(message.requestId));
        return;
      }
      this.send({
        type: "command_received",
        requestId: message.requestId,
        bridgeId: this.bridgeId,
        sequence,
      });
      this.deliverAnswer(await inFlight.resultPromise);
      return;
    }

    if (this.isDeliveredTooLate(message.meta)) {
      const error = new RelayCommandTooLateError();
      this.logger.warn(
        `Dropped relay command that came too late: ${command} (requestId: ${message.requestId})`,
      );
      const result: CommandResultMessage = {
        type: "command_result",
        requestId: message.requestId,
        success: false,
        error: error.message,
        code: error.code,
      };
      this.cacheCommandResult(message.requestId, sequence, command, payloadHash, result);
      this.send(result);
      return;
    }

    const resultPromise = this.executeCommandToOutboundMessage(
      command,
      message.requestId,
      sequence,
      payloadHash,
      message.payload,
      message.meta?.startWithinMs,
    );
    this.inFlightCommandResults.set(message.requestId, {
      command,
      payloadHash,
      sequence,
      resultPromise,
    });
    void resultPromise.finally(() => {
      this.inFlightCommandResults.delete(message.requestId);
    });

    const receivedMessage: CommandReceivedMessage = {
      type: "command_received",
      requestId: message.requestId,
      bridgeId: this.bridgeId,
      sequence,
    };
    this.send(receivedMessage);
    this.deliverAnswer(await resultPromise);
  }

  /** Local time that never jumps, unlike the wall clock. */
  private steadyNow(): number {
    return (this.deps.steadyNow ?? (() => performance.now()))();
  }

  /** True when the relay has given up on this command, or is about to. */
  private isDeliveredTooLate(meta: RelayCommandMetaT | undefined): boolean {
    if (!meta || !isDuration(meta.sentAtMs) || !isDuration(meta.deliverWithinMs)) {
      return false;
    }
    const delayMs = this.deliveryClock.delayOf(meta.sentAtMs);
    this.deliveryClock.observe(meta.sentAtMs);
    return delayMs > Math.max(0, meta.deliverWithinMs - RELAY_ACK_RETURN_MARGIN_MS);
  }

  /**
   * Write the answer to a command. The command ran whether or not the link
   * holds, so an answer that cannot be written waits for the next link.
   */
  private deliverAnswer(message: RelayAnswerMessageT): void {
    if (this.send(message)) {
      this.resultOutbox.written(message);
      return;
    }
    this.resultOutbox.hold(message);
    this.logger.info(
      `[RelayClient] Keeping ${message.type} for the next relay link (requestId: ${message.requestId})`,
    );
  }

  /** The relay accepted the bridge on a new link: hand in what the last one could not carry. */
  private redeliverHeldAnswers(): void {
    const held = this.resultOutbox.takeAll();
    if (held.length === 0) {
      return;
    }
    this.logger.info(
      `[RelayClient] Delivering ${held.length} answer(s) the last relay link could not carry`,
    );
    for (const message of held) {
      this.deliverAnswer(message);
    }
  }

  /**
   * Send message to relay
   *
   * @returns Whether the message was written into an open link.
   */
  private send(message: unknown): boolean {
    if (!this.isConnected() || !this.ws) {
      this.logger.warn("Cannot send message: not connected to relay");
      return false;
    }

    try {
      this.ws.send(JSON.stringify(message));
      return true;
    } catch (error: unknown) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      this.logger.error(`Error sending message: ${errorMessage}`);
      return false;
    }
  }

  private async verifySignedCommand(
    message: RelayCommandMessage,
  ): Promise<VerifySignedRelayCommandResultT> {
    if (this.deps.verifySignedCommand) {
      await this.deps.verifySignedCommand(message);
      return { replayedJti: false };
    }
    return verifySignedRelayCommand({
      message,
      bridgeId: this.bridgeId,
      getPublicKey,
      seenJti,
      relayCommandSkewSeconds: RELAY_COMMAND_SKEW_SECONDS,
      relayCommandTtlSeconds: RELAY_COMMAND_TTL_SECONDS,
      maxJtiCacheSize: MAX_JTI_CACHE_SIZE,
      // A seen jti is only tolerated when the result for this requestId can
      // be served from the dedupe cache or the in-flight map (redelivery).
      isKnownRequestId: (requestId) =>
        this.getCachedCommandResult(requestId) !== null ||
        this.inFlightCommandResults.has(requestId),
    });
  }

  /**
   * The current socket is gone: release what belonged to the link and try
   * again. Called for its `close`, and directly where a socket may not
   * report its end.
   */
  private handleSocketClosed(ws: RelaySocketLikeT): void {
    if (this.ws !== ws) {
      return;
    }
    this.clearConnectTimer();
    this.clearLinkProbe();
    this.clearRelayHeartbeat();
    this.clearRelayLivenessWatchdog();
    this.rejectPendingCiRequests("Relay disconnected");
    this.resultOutbox.linkLost();
    this.ws = null;
    this.isConnecting = false;
    this.lastSeen = null;

    const openedAt = this.linkOpenedAt;
    this.linkOpenedAt = null;
    if (openedAt !== null && Date.now() - openedAt >= RELAY_STABLE_LINK_MS) {
      // The link held: the next attempt comes after the shortest wait.
      this.reconnectScheduler.reset();
    }

    if (!this.isShuttingDown) {
      this.scheduleReconnect();
    }
  }

  /**
   * Schedule the next connect attempt: 1 s doubling to 60 s with jitter,
   * without an end. The waits grow until a link held for a while.
   */
  private scheduleReconnect(): void {
    if (this.isShuttingDown) {
      this.reconnectScheduler.cancel();
      return;
    }

    this.reconnectScheduler.schedule(() => {
      void this.connect();
    });
    const nextRetryAt = this.reconnectScheduler.getNextRetryAt();
    this.logger.debug?.(
      `Scheduling reconnect attempt ${this.reconnectScheduler.attempt} in ${
        nextRetryAt === null ? "?" : Math.max(0, nextRetryAt - Date.now())
      }ms`,
    );
  }

  /** Give up a connect that neither opens nor fails. */
  private armConnectTimeout(ws: RelaySocketLikeT): void {
    this.clearConnectTimer();
    const connectTimeoutMs =
      this.deps.relayConnectTimeoutMs ?? RELAY_WS_CONNECT_TIMEOUT_MS;
    const setTimeoutFn = this.deps.setTimeoutFn ?? setTimeout;
    this.connectTimer = setTimeoutFn(() => {
      this.connectTimer = null;
      if (this.ws !== ws || ws.readyState === WebSocket.OPEN) {
        return;
      }
      this.logger.warn(
        `Relay did not accept the connection within ${connectTimeoutMs}ms, terminating socket`
      );
      try {
        ws.terminate();
      } catch {
        // Ignore terminate errors; the socket is given up either way.
      }
      // A socket that never opened may not report its end.
      this.handleSocketClosed(ws);
    }, connectTimeoutMs);
    this.connectTimer.unref?.();
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) {
      (this.deps.clearTimeoutFn ?? clearTimeout)(this.connectTimer);
      this.connectTimer = null;
    }
  }

  /**
   * Notice what ends a link without the socket noticing: the process did not
   * run for a while (the computer slept), or the machine changed its network.
   * The socket still looks open here until the heartbeat misses twice.
   */
  private startLinkWatch(): void {
    if (this.linkWatchTimer) {
      return;
    }
    const setIntervalFn = this.deps.setIntervalFn ?? setInterval;
    this.lastLinkWatchTickAt = Date.now();
    this.lastNetworkFingerprint = this.readNetworkFingerprint();
    this.linkWatchTimer = setIntervalFn(() => {
      const now = Date.now();
      const gapMs = now - this.lastLinkWatchTickAt;
      this.lastLinkWatchTickAt = now;

      const fingerprint = this.readNetworkFingerprint();
      const networkChanged =
        fingerprint !== null &&
        this.lastNetworkFingerprint !== null &&
        fingerprint !== this.lastNetworkFingerprint;
      if (fingerprint !== null) {
        this.lastNetworkFingerprint = fingerprint;
      }

      if (gapMs >= RELAY_PAUSE_GAP_MS) {
        this.handlePause(gapMs);
      } else if (networkChanged) {
        this.handleNetworkChange(fingerprint !== "");
      }
    }, RELAY_LINK_WATCH_INTERVAL_MS);
    this.linkWatchTimer.unref?.();
  }

  /** The networks the machine is on; null when the system cannot tell. */
  private readNetworkFingerprint(): string | null {
    try {
      return getNetworkFingerprint(
        (this.deps.networkInterfacesFn ?? networkInterfaces)(),
      );
    } catch {
      return null;
    }
  }

  private stopLinkWatch(): void {
    if (this.linkWatchTimer) {
      (this.deps.clearIntervalFn ?? clearInterval)(this.linkWatchTimer);
      this.linkWatchTimer = null;
    }
    this.clearLinkProbe();
  }

  private handlePause(gapMs: number): void {
    if (this.isShuttingDown) {
      return;
    }
    this.logger.info(
      `[RelayClient] The process did not run for ${Math.round(gapMs / 1000)} s (sleep?): checking the relay link`
    );
    this.checkRelayLinkNow(true);
  }

  /**
   * @param hasNetwork False when the last network went away: there is no way
   *   to the relay then, and a waiting bridge keeps its wait.
   */
  private handleNetworkChange(hasNetwork: boolean): void {
    if (this.isShuttingDown) {
      return;
    }
    this.logger.info("[RelayClient] The network changed: checking the relay link");
    this.checkRelayLinkNow(hasNetwork);
  }

  /**
   * Something happened that may have ended the link unnoticed: probe an open
   * link, and let a bridge that waits for its next attempt try at once.
   */
  private checkRelayLinkNow(tryAtOnce: boolean): void {
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      this.probeRelayLink(ws);
      return;
    }
    if (ws) {
      // A connect is under way; its timeout watches it.
      return;
    }
    if (tryAtOnce && this.reconnectScheduler.isArmed()) {
      // The network is probably back: do not wait out a long wait.
      this.reconnectScheduler.reset();
      void this.connect();
    }
  }

  /** Ask the relay for a sign of life now and end the link when none comes. */
  private probeRelayLink(ws: RelaySocketLikeT): void {
    if (!ws.ping || this.linkProbeTimer) {
      return;
    }
    const activityAtProbe = this.relayActivitySeq;
    try {
      ws.ping();
    } catch {
      // A socket that cannot send is found dead below.
    }
    const setTimeoutFn = this.deps.setTimeoutFn ?? setTimeout;
    this.linkProbeTimer = setTimeoutFn(() => {
      this.linkProbeTimer = null;
      // After a stall this timer can be due before answers that already
      // arrived were read: let the socket be read first.
      setImmediate(() => {
        if (
          this.ws !== ws ||
          ws.readyState !== WebSocket.OPEN ||
          this.relayActivitySeq !== activityAtProbe
        ) {
          return;
        }
        this.logger.warn(
          "Relay did not answer the link check, terminating socket"
        );
        try {
          ws.terminate();
        } catch {
          // Ignore terminate errors; close handler will drive reconnect.
        }
      });
    }, RELAY_LINK_PROBE_TIMEOUT_MS);
    this.linkProbeTimer.unref?.();
  }

  private clearLinkProbe(): void {
    if (this.linkProbeTimer) {
      (this.deps.clearTimeoutFn ?? clearTimeout)(this.linkProbeTimer);
      this.linkProbeTimer = null;
    }
  }

  /**
   * Disconnect from relay
   */
  async disconnect(): Promise<void> {
    this.isShuttingDown = true;
    this.clearRelayHeartbeat();
    this.clearRelayLivenessWatchdog();
    this.stopLinkWatch();
    this.clearConnectTimer();
    this.reconnectScheduler.cancel();

    const ws = this.ws;
    if (ws) {
      ws.close();
      // The socket reports its end later (or already did): release the link
      // now, so nothing of it is left waiting.
      this.handleSocketClosed(ws);
    }

    this.logger.info("Disconnected from relay");
  }
}
