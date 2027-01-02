import { existsSync, readFileSync } from "node:fs";
import type { ChildProcess } from "node:child_process";
import type { PgmRecordingEndReasonT, PgmRecordingResultT, PgmRecordingT, PgmStatusT, VideoInputDescriptorT } from "@broadify/protocol";

import { getBridgeContext } from "../bridge-context.js";
import {
  ConnectionSupervisor,
  type ConnectionOpenModeT,
  type ConnectionSupervisorSnapshotT,
} from "../connections/connection-supervisor.js";
import {
  inspectHelperIdentity,
  launchHelper,
  resolveControlSocketPath,
  resolveHelperEventLogPath,
  resolveHelperPath,
  waitForHelperPing,
  type HelperSpecT,
} from "../helpers/helper-launch.js";
import { isPgmPlatformSupported, parsePgmEnv, pgmUnsupportedPlatformMessage } from "./pgm-env.js";
import { PgmError } from "./pgm-errors.js";
import { publishPgmErrorEvent, publishPgmStatusEvent } from "./pgm-event-publisher.js";
import { PgmHelperClient, PgmHelperRequestError } from "./pgm-helper-client.js";
import { PgmSessionManager } from "./pgm-session-manager.js";
import { EMPTY_PGM_SOURCE, PgmSourceStore, type PgmSourceFileT } from "./pgm-source-store.js";
import type { PgmWebrtcOfferT } from "./pgm-command-schemas.js";

export const PGM_HELPER_SPEC: HelperSpecT = {
  dirName: "pgm-helper",
  binaryName: "pgm-helper",
  pathEnv: "BRIDGE_PGM_HELPER_PATH",
  macosAppName: "Broadify Bridge PGM Helper.app",
  macosExecutableName: "BroadifyPgmHelper",
  socketPrefix: "pgm",
};

const PING_ATTEMPTS = 40;
const PING_DELAY_MS = 250;
const STATUS_PUBLISH_MIN_INTERVAL_MS = 250;

export type PgmHelperLifecycleStateT = "stopped" | "starting" | "running" | "error";

type LoggerT = { debug?: (msg: string) => void; info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void };

const getLogger = (): LoggerT => {
  try {
    return getBridgeContext().logger;
  } catch {
    return { info: console.info, warn: console.warn, error: console.error };
  }
};

/** How often the bridge-side session map is checked against the helper's live viewers. */
const SESSION_RECONCILE_MS = 10_000;
/** The helper reports nothing while it records; the file size is asked for. */
const RECORDING_REFRESH_MS = 5_000;

/**
 * After the input list changed, the helper gets this long to bring a replugged
 * source back by itself before the bridge selects it again. It also folds a
 * burst of changes into one check.
 */
const SOURCE_REACQUIRE_DELAY_MS = 1500;
/**
 * How long the source has to run before a loss is retried at the shortest
 * wait again: a helper that crashes right after every start is started with
 * a growing wait (1 s doubling to 30 s), not every second without an end.
 */
export const PGM_STABLE_SESSION_MS = 30_000;

/** The program source the bridge keeps selected: the saved input with its profile. */
export type PgmWantedSourceT = {
  input: NonNullable<PgmSourceFileT["input"]>;
  profile: PgmSourceFileT["profile"];
};

export type PgmSourceConnectionSnapshotT = ConnectionSupervisorSnapshotT<PgmWantedSourceT>;

/** PeerConnection states after which the helper drops the viewer (see WebRtcPublisher::reapDead). */
export function isDeadViewerState(state: string): boolean {
  return state === "closed" || state === "failed";
}

export function idlePgmStatus(enabled: boolean, lastError: { code: string; message: string } | null = null): PgmStatusT {
  return { enabled, state: lastError ? "error" : "idle", input: null, signal: null, encoder: null, audio: false, viewers: 0, last_error: lastError };
}

/** A helper stdout/event-log line; the status projection the manager keeps. */
export function applyHelperEvent(current: PgmStatusT, line: string): { status: PgmStatusT; kind: string; event: Record<string, unknown> } | null {
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  const type = typeof event.type === "string" ? event.type : "";
  if (type === "pgm_status" && event.status && typeof event.status === "object") {
    return { status: { ...(event.status as PgmStatusT), enabled: current.enabled }, kind: type, event };
  }
  if (type === "pgm_signal" && event.signal && typeof event.signal === "object") {
    return { status: { ...current, signal: event.signal as PgmStatusT["signal"] }, kind: type, event };
  }
  if (type === "pgm_error" && typeof event.code === "string") {
    return { status: { ...current, state: "error", last_error: { code: event.code, message: String(event.message ?? "") } }, kind: type, event };
  }
  if (type === "pgm_recording" && typeof event.active === "boolean") {
    return { status: { ...current, recording: recordingFromEvent(current.recording ?? null, event) }, kind: type, event };
  }
  return { status: current, kind: type, event };
}

const RECORDING_END_REASONS = new Set<string>([
  "stopped", "source_changed", "source_lost", "disk_full", "write_failed", "stalled", "helper_exited", "shutdown",
] satisfies PgmRecordingEndReasonT[]);

const isRecordingEndReason = (value: unknown): value is PgmRecordingEndReasonT => typeof value === "string" && RECORDING_END_REASONS.has(value);

const optionalNumber = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

/**
 * Projects a helper `pgm_recording` event (start: file + archive encoder
 * parameters; stop: ok/error) onto `status.recording`, so a helper-side stop
 * (source cleared, shutdown) reaches the web app without a status round trip.
 * The next `pgm_status` snapshot replaces the projection anyway.
 */
function recordingFromEvent(current: PgmRecordingT | null, event: Record<string, unknown>): PgmRecordingT {
  const error = typeof event.error === "string" ? event.error : null;
  if (event.active !== true) {
    return { active: false, file_path: null, started_at_ms: null, bytes: current?.bytes ?? 0, error };
  }
  const recording: PgmRecordingT = {
    active: true,
    file_path: typeof event.file_path === "string" ? event.file_path : (current?.file_path ?? null),
    started_at_ms: current?.active ? (current.started_at_ms ?? null) : Date.now(),
    bytes: current?.active ? current.bytes : 0,
    error,
  };
  if (event.profile === "high") {
    recording.profile = "high";
  }
  for (const key of ["bitrate_kbps", "width", "height", "fps_num", "fps_den", "frames"] as const) {
    const value = optionalNumber(event[key]);
    if (value !== undefined) {
      recording[key] = value;
    }
  }
  return recording;
}

export type PgmHelperManagerDepsT = {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  userDataDir: () => string;
  createClient: (socketPath: string) => PgmHelperClient;
  /** Jitter of the waits between attempts; fixed in tests. */
  random?: () => number;
};

const defaultDeps: PgmHelperManagerDepsT = {
  env: process.env,
  platform: process.platform,
  userDataDir: () => getBridgeContext().userDataDir,
  createClient: (socketPath) => new PgmHelperClient(socketPath),
};

/**
 * Lifecycle of the native PGM helper: started on demand (first source
 * selection or viewer), kept alive while a source is selected, stopped with
 * the bridge. Status comes from helper events (stdout on Windows, event log
 * tail on macOS where Launch Services swallows stdio) and from `pgm.status`.
 *
 * The selected source is a connection the bridge keeps (ADR-0014), held by
 * the general `ConnectionSupervisor`:
 *
 * - A source the operator selected is desired from then on, until they clear
 *   it. The bridge selects the saved source by itself at its start.
 * - A helper that crashes is started again and the source selected again,
 *   without an end; one that crashes right after every start with a growing
 *   wait.
 * - A source whose device is unplugged waits: nothing is selected while the
 *   device is not listed. It is selected again when the helper reports that
 *   the inputs changed, and at the latest at the next look.
 * - A source that is selected but has no picture (a capture box without an
 *   input signal) is not a lost connection and is left alone.
 * - The supervisor's own attempts are quiet: they change the status and the
 *   connection state and publish no `pgm_error`.
 */
export class PgmHelperManager {
  private state: PgmHelperLifecycleStateT = "stopped";
  private process: ChildProcess | null = null;
  private client: PgmHelperClient | null = null;
  private status: PgmStatusT;
  private stdoutBuffer = "";
  private startPromise: Promise<void> | null = null;
  private shutdownRequested = false;
  private lastPublishAt = 0;
  private publishTimer: NodeJS.Timeout | null = null;
  private eventLogOffset = 0;
  private eventLogTimer: NodeJS.Timeout | null = null;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private recordingTimer: NodeJS.Timeout | null = null;
  private reacquireTimer: NodeJS.Timeout | null = null;
  private readonly sessions: PgmSessionManager;
  private readonly supervisor: ConnectionSupervisor<PgmWantedSourceT>;
  private readonly connectionListeners = new Set<() => void>();
  /** The reason of the wait that was logged last, so each is logged once. */
  private lastLoggedWaitReason: string | null = null;
  /** Resolved lazily: the singleton is created at import time, before the bridge context (userDataDir) exists. */
  private store: PgmSourceStore | null = null;
  private source: PgmSourceFileT = EMPTY_PGM_SOURCE;
  private sourceLoaded = false;
  private lastRecording: PgmRecordingResultT | null = null;
  /** Why the bridge itself is ending the recording right now; the helper only knows that it was told to. */
  private recordingEndReason: PgmRecordingEndReasonT | null = null;

  constructor(private readonly deps: PgmHelperManagerDepsT = defaultDeps) {
    const env = parsePgmEnv(deps.env);
    this.status = idlePgmStatus(env.enabled);
    this.sessions = new PgmSessionManager(env.maxViewers);
    this.supervisor = new ConnectionSupervisor<PgmWantedSourceT>({
      driver: {
        open: (config, mode) => this.openSource(config, mode),
        // The manager clears the source and stops the helper itself.
        close: async () => undefined,
        // A lost helper is gone already; a source that lost its device is
        // replaced by the next select.
        release: async () => undefined,
      },
      canAttempt: (config) => this.isSourceListed(config),
      stableAfterMs: PGM_STABLE_SESSION_MS,
      errorCode: (error) => (error instanceof PgmError ? error.code : null),
      onChange: (snapshot) => this.handleConnectionChange(snapshot),
      onEvent: (event) => {
        if (event.kind === "drop") {
          getLogger().warn(`[PGM] Program source dropped${event.error ? `: ${event.error}` : ""}`);
          return;
        }
        getLogger().info(`[PGM] Program source recovered after ${event.downMs} ms and ${event.failedAttempts} failed attempt(s)`);
      },
      random: deps.random,
    });
  }

  /** Desired, phase, attempts and counters of the program source connection. */
  getSourceConnectionSnapshot(): PgmSourceConnectionSnapshotT {
    return this.supervisor.getSnapshot();
  }

  /** Called whenever `getSourceConnectionSnapshot()` or the saved source may say something new. */
  onSourceConnectionChange(listener: () => void): () => void {
    this.connectionListeners.add(listener);
    return () => {
      this.connectionListeners.delete(listener);
    };
  }

  private notifyConnectionChange(): void {
    for (const listener of this.connectionListeners) {
      listener();
    }
  }

  private handleConnectionChange(snapshot: PgmSourceConnectionSnapshotT): void {
    const reason = snapshot.phase === "waiting" ? (snapshot.lastError?.message ?? null) : null;
    if (reason && reason !== this.lastLoggedWaitReason) {
      getLogger().warn(`[PGM] Program source is not up, trying again: ${reason}`);
    }
    this.lastLoggedWaitReason = reason;
    this.notifyConnectionChange();
  }

  private getStore(): PgmSourceStore | null {
    if (!this.store) {
      try {
        this.store = new PgmSourceStore(this.deps.userDataDir());
      } catch {
        return null; // context not ready yet; retried on the next call
      }
    }
    return this.store;
  }

  /** The persisted program source (loaded from disk on first use). */
  getSource(): PgmSourceFileT {
    if (!this.sourceLoaded) {
      const store = this.getStore();
      if (store) {
        this.source = store.load();
        this.sourceLoaded = true;
      }
    }
    return this.source;
  }

  private async persistSource(next: PgmSourceFileT): Promise<void> {
    this.source = next;
    this.sourceLoaded = true;
    try {
      await this.getStore()?.save(next);
    } catch (error: unknown) {
      getLogger().warn(`[PGM] Persisting the program source failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.notifyConnectionChange();
  }

  getStatus(): PgmStatusT {
    return { ...this.status, viewers: this.sessions.count(), last_recording: this.status.recording?.active ? null : this.lastRecording };
  }

  getSessions(): { sessions: Array<{ session_id: string; viewer_user_id: string; label: string | null; created_at: number }>; max_viewers: number; active_viewers: number } {
    return {
      sessions: this.sessions.list().map((s) => ({ session_id: s.sessionId, viewer_user_id: s.viewerUserId, label: s.label, created_at: s.createdAt })),
      max_viewers: parsePgmEnv(this.deps.env).maxViewers,
      active_viewers: this.sessions.count(),
    };
  }

  isRunning(): boolean {
    return this.state === "running" && this.client !== null;
  }

  async listInputs(): Promise<{ inputs: VideoInputDescriptorT[]; camera_permission: string }> {
    const client = await this.ensureRunning();
    return client.inputsList();
  }

  /**
   * The operator selects a source: it is saved and desired from now on.
   * @param stopRecording the operator agreed to end a running recording.
   */
  async selectSource(inputId: string, profile: "auto" | "lan" | "remote", stopRecording = false): Promise<PgmStatusT> {
    const client = await this.ensureRunning();
    await this.endRecordingForSourceChange(stopRecording);
    const status = await client.sourceSelect(inputId, profile).catch((error) => this.rethrow(error));
    const input = status.input ? { kind: status.input.kind, stable_key: status.input.stable_key, display_name: status.input.display_name } : null;
    await this.persistSource({ version: 1, input, profile });
    this.setStatus(status, "source_selected", true);
    if (input) {
      this.supervisor.adopt({ input, profile });
    } else {
      await this.supervisor.disconnect();
    }
    return this.getStatus();
  }

  /** The operator clears the source: it is forgotten and no longer desired. */
  async clearSource(stopRecording = false): Promise<PgmStatusT> {
    await this.endRecordingForSourceChange(stopRecording);
    await this.supervisor.disconnect();
    await this.persistSource({ version: 1, input: null, profile: this.getSource().profile });
    if (this.client) {
      const status = await this.client.sourceClear().catch((error) => this.rethrow(error));
      this.setStatus(status, "source_cleared", true);
    }
    this.sessions.clear();
    // Nothing to serve: stop the helper, it is started again on demand.
    await this.stop();
    return this.getStatus();
  }

  async offer(payload: PgmWebrtcOfferT): Promise<{ sdp: string; max_viewers: number; active_viewers: number }> {
    const env = parsePgmEnv(this.deps.env);
    const source = this.getSource();
    if (!source.input) {
      throw new PgmError("pgm_no_signal", "No program source is selected on this bridge.");
    }
    if (!this.sessions.reserve(payload.session_id, payload.viewer_user_id, payload.label ?? null)) {
      // Browsers that reloaded or lost power never sent pgm_webrtc_close: ask the helper
      // which viewers are really alive before refusing.
      await this.reconcileSessions(true);
      if (!this.sessions.reserve(payload.session_id, payload.viewer_user_id, payload.label ?? null)) {
        throw new PgmError("pgm_viewer_limit", `Viewer limit reached (${env.maxViewers}).`, { max_viewers: env.maxViewers, active_viewers: this.sessions.count() });
      }
    }
    try {
      const client = await this.ensureRunning();
      const { sdp } = await client.viewerOffer(payload, source.profile);
      this.requestStatusPublish("viewer_added");
      return { sdp, max_viewers: env.maxViewers, active_viewers: this.sessions.count() };
    } catch (error: unknown) {
      this.sessions.release(payload.session_id);
      this.rethrow(error);
    }
  }

  async close(sessionId: string, viewerUserId: string): Promise<void> {
    if (!this.sessions.owned(sessionId, viewerUserId)) {
      throw new PgmError("pgm_session_not_found", "No live program session with this id for this viewer.");
    }
    this.sessions.release(sessionId);
    if (this.client) {
      await this.client.viewerClose(sessionId).catch(() => undefined);
    }
    this.requestStatusPublish("viewer_closed");
  }

  async snapshot(quality: number): Promise<{ jpeg_base64: string; width: number; height: number; captured_at_ms: number }> {
    const client = await this.ensureRunning();
    return client.snapshot(quality).catch((error) => this.rethrow(error));
  }

  async recordingStart(filePath: string): Promise<PgmStatusT> {
    const client = await this.ensureRunning();
    await client.recordingStart(filePath).catch((error) => this.rethrow(error));
    const status = await client.status().catch(() => null);
    if (status) {
      this.setStatus(status, "recording_started", true);
    }
    return this.getStatus();
  }

  /** The source carries the recording: changing it ends the file, so the operator has to say so. */
  private async endRecordingForSourceChange(stopRecording: boolean): Promise<void> {
    if (!this.client || !this.status.recording?.active) {
      return;
    }
    if (!stopRecording) {
      throw new PgmError("recording_active", "The program is being recorded. Stop the recording before changing the source.");
    }
    await this.endRecording(this.client, "source_changed");
  }

  /** Ends the recording with the time it needs; a file that could not be finished is reported, not thrown. */
  private async endRecording(client: PgmHelperClient, reason: PgmRecordingEndReasonT): Promise<void> {
    this.recordingEndReason = reason;
    const filePath = this.status.recording?.file_path ?? null;
    try {
      await client.recordingStop();
      this.noteRecordingEnd({ reason, ok: true, file_path: filePath, error: null });
    } catch (error: unknown) {
      this.noteRecordingEnd({ reason, ok: false, file_path: filePath && `${filePath}.part`, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * Keeps how a recording ended. The same end arrives twice, as the answer to
   * the stop and as the helper's event; the event knows more and wins.
   */
  private noteRecordingEnd(result: Omit<PgmRecordingResultT, "ended_at_ms">, fromHelper = false): void {
    if (!fromHelper && !this.status.recording?.active) {
      return;
    }
    const reason = fromHelper && result.reason === "stopped" && this.recordingEndReason ? this.recordingEndReason : result.reason;
    this.lastRecording = { ...result, reason, ended_at_ms: Date.now() };
    if (this.status.recording) {
      this.status = { ...this.status, recording: { active: false, file_path: null, started_at_ms: null, bytes: this.status.recording.bytes, error: result.error } };
    }
    if (reason !== "stopped" && reason !== "source_changed" || !result.ok) {
      getLogger().warn(`[PGM] Recording ended (${reason}, ${result.ok ? "file finished" : "file not finished"})${result.error ? `: ${result.error}` : ""}`);
    }
  }

  async recordingStop(): Promise<PgmStatusT> {
    if (!this.client) {
      throw new PgmError("pgm_session_not_found", "No recording is running (helper is not active).");
    }
    this.recordingEndReason = null;
    await this.client.recordingStop().catch((error) => this.rethrow(error));
    const status = await this.client.status().catch(() => null);
    if (status) {
      this.setStatus(status, "recording_stopped", true);
    }
    return this.getStatus();
  }

  /**
   * Selects the saved source at the start of the bridge and keeps it selected
   * from then on. Never rejects: a helper that does not start or a source
   * that is not plugged in is tried again by the supervisor. A Windows bridge
   * started without BRIDGE_PGM_WINDOWS leaves a source saved with the switch
   * alone instead of starting the helper.
   */
  async restoreOnBoot(): Promise<void> {
    const source = this.getSource();
    if (!parsePgmEnv(this.deps.env).enabled || !isPgmPlatformSupported(this.deps.platform, this.deps.env) || !source.input) {
      return;
    }
    await this.supervisor.connect({ input: source.input, profile: source.profile }, "restore");
  }

  /** The supervisor's own select: at the start, after a crash, when the device is back. */
  private async openSource(config: PgmWantedSourceT, mode: ConnectionOpenModeT): Promise<void> {
    const client = await this.ensureRunning(mode);
    if (this.status.recording?.active) {
      // Without its source the recording only holds a growing gap.
      await this.endRecording(client, "source_lost");
    }
    const status = await client.sourceSelect(`${config.input.kind}:${config.input.stable_key}`, config.profile).catch((error) => this.rethrow(error));
    this.setStatus(status, "source_restored", true);
  }

  /**
   * Whether selecting the source can work: its device is listed and
   * available. While the helper does not run, the attempt itself starts it.
   */
  private async isSourceListed(config: PgmWantedSourceT): Promise<boolean> {
    const client = this.client;
    if (!client || this.state !== "running") {
      return true;
    }
    const { inputs } = await client.inputsList();
    return inputs.some((input) => input.kind === config.input.kind && input.stable_key === config.input.stable_key && input.available);
  }

  /** True when the wanted source is not the one running, or runs without a signal. */
  private sourceNeedsReacquire(): boolean {
    const wanted = this.supervisor.getSnapshot().config?.input;
    if (!wanted) {
      return false;
    }
    const { input, signal } = this.status;
    const selected = input?.kind === wanted.kind && input.stable_key === wanted.stable_key;
    return !selected || signal?.no_signal === true;
  }

  /**
   * The helper reported that inputs were plugged or unplugged. A source that
   * is connected and has no picture lost its device: the supervisor takes
   * over. A source that waits is tried at once; the check before the attempt
   * says whether its device is back.
   */
  private handleInputsChanged(): void {
    if (!this.supervisor.isSupervising()) {
      return;
    }
    if (this.supervisor.getSnapshot().phase === "connected" && this.sourceNeedsReacquire()) {
      this.supervisor.sessionLost(new PgmError("pgm_no_signal", "The program source lost its device."));
    }
    this.supervisor.wake();
  }

  /** One look for a burst of input changes, after the devices settled. */
  private scheduleInputsCheck(): void {
    if (this.reacquireTimer || this.shutdownRequested) {
      return;
    }
    this.reacquireTimer = setTimeout(() => {
      this.reacquireTimer = null;
      this.handleInputsChanged();
    }, SOURCE_REACQUIRE_DELAY_MS);
    this.reacquireTimer.unref?.();
  }

  private clearReacquireTimer(): void {
    if (this.reacquireTimer) {
      clearTimeout(this.reacquireTimer);
      this.reacquireTimer = null;
    }
  }

  async stop(): Promise<void> {
    this.clearReacquireTimer();
    this.stopEventLogTail();
    this.stopSessionReconcile();
    const client = this.client;
    this.client = null;
    if (client) {
      await client.shutdown().catch(() => undefined);
    }
    this.killProcess();
    this.state = "stopped";
    this.setStatus(idlePgmStatus(parsePgmEnv(this.deps.env).enabled), "stopped", true);
  }

  beginShutdown(): void {
    this.shutdownRequested = true;
    this.supervisor.beginShutdown();
    this.clearReacquireTimer();
  }

  private rethrow(error: unknown): never {
    if (error instanceof PgmHelperRequestError) {
      throw new PgmError(isKnownPgmCode(error.code) ? error.code : "helper_not_reachable", error.message);
    }
    throw error;
  }

  /**
   * @param mode `background` for the supervisor's own attempts: a helper
   * that does not start is then a status, not an error event.
   */
  private async ensureRunning(mode: ConnectionOpenModeT = "manual"): Promise<PgmHelperClient> {
    if (!parsePgmEnv(this.deps.env).enabled) {
      throw new PgmError("pgm_disabled", "Live program preview is disabled on this bridge.");
    }
    if (!isPgmPlatformSupported(this.deps.platform, this.deps.env)) {
      throw new PgmError("pgm_unsupported_bridge", pgmUnsupportedPlatformMessage(this.deps.platform));
    }
    if (this.client && this.state === "running") {
      return this.client;
    }
    if (!this.startPromise) {
      this.startPromise = this.startInternal(mode).finally(() => {
        this.startPromise = null;
      });
    }
    await this.startPromise;
    if (!this.client) {
      throw new PgmError("helper_not_reachable", this.status.last_error?.message ?? "PGM helper did not start.");
    }
    return this.client;
  }

  /**
   * The helper did not start. Asked for by the operator, that is an error
   * event. In the supervisor's own attempts it is a status, published when
   * it says something new.
   */
  private noteStartFailure(reason: string, message: string, mode: ConnectionOpenModeT): void {
    this.state = "error";
    if (mode === "manual" || this.status.last_error?.message !== message) {
      this.setStatus(idlePgmStatus(true, { code: "helper_not_reachable", message }), reason, true);
    }
    if (mode === "manual") {
      publishPgmErrorEvent(reason, message);
    }
  }

  private async startInternal(mode: ConnectionOpenModeT): Promise<void> {
    const logger = getLogger();
    const helperPath = resolveHelperPath(PGM_HELPER_SPEC);
    if (!existsSync(helperPath)) {
      this.noteStartFailure("helper_missing", `PGM helper is not installed (${helperPath}).`, mode);
      return;
    }
    const identity = inspectHelperIdentity(PGM_HELPER_SPEC, helperPath);
    if (this.deps.platform === "darwin" && identity.codeSignatureStatus !== "valid") {
      logger.warn(`[PGM] Helper code signature is ${identity.codeSignatureStatus}; the camera permission prompt may be hidden.`);
    }
    this.state = "starting";
    this.stdoutBuffer = "";
    const controlSocketPath = resolveControlSocketPath(PGM_HELPER_SPEC);
    const eventLogPath = resolveHelperEventLogPath(PGM_HELPER_SPEC);
    const args = ["--run", "--parent-pid", String(process.pid), "--control-socket", controlSocketPath, "--event-log", eventLogPath];
    if (this.deps.env.BRIDGE_PGM_SYNTHETIC_SOURCE) {
      args.push("--synthetic-source", this.deps.env.BRIDGE_PGM_SYNTHETIC_SOURCE);
    }
    if (this.deps.env.BRIDGE_LOG_PERF === "1") {
      args.push("--log-perf");
    }
    logger.info(`[PGM] Starting helper: ${identity.appPath ?? helperPath} ${args.join(" ")}`);
    const launched = launchHelper(identity, args, { ...this.deps.env, PGM_CONTROL_SOCKET: controlSocketPath });
    this.process = launched.child;
    launched.child.stdout?.on("data", (chunk: Buffer) => this.handleStdoutChunk(chunk));
    launched.child.stderr?.on("data", (chunk: Buffer) => logger.warn(`[PgmHelper] ${chunk.toString().trimEnd()}`));
    launched.child.on("exit", (code, signal) => {
      logger.info(`[PGM] Helper exited (code ${code ?? "null"}, signal ${signal ?? "null"})`);
      this.handleProcessExit();
    });
    launched.child.on("error", (error) => {
      this.state = "error";
      if (mode === "manual") {
        publishPgmErrorEvent("spawn_failed", error.message);
      } else {
        logger.warn(`[PGM] Helper did not spawn: ${error.message}`);
      }
    });
    if (launched.viaLaunchServices) {
      this.startEventLogTail(eventLogPath);
    }
    const client = this.deps.createClient(controlSocketPath);
    const ping = await waitForHelperPing(() => client.ping(), PING_ATTEMPTS, PING_DELAY_MS);
    if (!ping.healthy) {
      this.killProcess();
      this.noteStartFailure("helper_ping_failed", `PGM helper did not respond to control.ping: ${ping.lastError ?? "unknown"}`, mode);
      return;
    }
    this.client = client;
    this.state = "running";
    this.startSessionReconcile();
    const status = await client.status().catch(() => null);
    if (status) {
      this.setStatus(status, "helper_started", true);
    }
  }

  private handleStdoutChunk(chunk: Buffer): void {
    this.stdoutBuffer += chunk.toString("utf8");
    let index = this.stdoutBuffer.indexOf("\n");
    while (index !== -1) {
      const line = this.stdoutBuffer.slice(0, index).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1);
      if (line) {
        this.handleHelperLine(line);
      }
      index = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleHelperLine(line: string): void {
    const applied = applyHelperEvent(this.status, line);
    if (!applied) {
      return;
    }
    if (applied.kind === "pgm_status" || applied.kind === "pgm_signal" || applied.kind === "pgm_error") {
      this.setStatus(applied.status, applied.kind, false);
    } else if (applied.kind === "pgm_recording") {
      const { event } = applied;
      if (event.active === false) {
        this.noteRecordingEnd({
          reason: isRecordingEndReason(event.reason) ? event.reason : "stopped",
          ok: event.ok !== false,
          file_path: typeof event.file_path === "string" ? event.file_path : null,
          error: typeof event.error === "string" ? event.error : null,
        }, true);
      } else if (event.active === true) {
        this.recordingEndReason = null;
      }
      this.setStatus(applied.status, "recording_changed", true);
    } else if (applied.kind === "pgm_recording_encoder_restarted") {
      getLogger().warn(`[PGM] Recording encoder set up again: ${line}`);
    } else if (applied.kind === "pgm_viewer_state") {
      const viewerId = typeof applied.event.viewer_id === "string" ? applied.event.viewer_id : null;
      const viewerState = typeof applied.event.state === "string" ? applied.event.state : "";
      if (viewerId && isDeadViewerState(viewerState) && this.sessions.has(viewerId)) {
        this.sessions.release(viewerId);
        this.requestStatusPublish("viewer_closed");
      }
    } else if (applied.kind === "pgm_inputs_changed") {
      const publish = getBridgeContext().publishBridgeEvent;
      publish?.({ event: "pgm_inputs_changed", data: { at: Date.now() } });
      // The selected source may just have gone or come back (or arrived
      // for the first time after a start without it).
      this.scheduleInputsCheck();
    } else if (applied.kind === "pgm_perf") {
      getLogger().debug?.(`[PGM] perf ${line}`);
    }
  }

  /**
   * Drops bridge-side sessions whose PeerConnection the helper no longer has
   * (closed/failed, or reaped 15 s after it disconnected / 15 s never connected).
   * Without this a browser that reloads or loses power keeps its slot forever
   * and the viewer cap locks everyone out. `makeRoom` (an offer at the cap):
   * the oldest disconnected viewer is replaced too and closed in the helper.
   */
  async reconcileSessions(makeRoom = false): Promise<string[]> {
    const client = this.client;
    if (!client || this.state !== "running") {
      return [];
    }
    let result: Awaited<ReturnType<PgmHelperClient["sessionsList"]>>;
    try {
      result = await client.sessionsList();
    } catch {
      return [];
    }
    const live = new Set(result.sessions.filter((s) => !isDeadViewerState(s.state)).map((s) => s.viewer_id));
    const dropped = this.sessions.reconcile(live);
    const replaced = makeRoom ? this.sessions.releaseOldestDisconnected(result.sessions) : null;
    if (replaced) {
      dropped.push(replaced);
      await client.viewerClose(replaced).catch(() => undefined);
    }
    if (dropped.length > 0) {
      getLogger().info(`[PGM] Released ${dropped.length} viewer session(s) the helper no longer serves`);
      this.requestStatusPublish("viewer_closed");
    }
    return dropped;
  }

  private startSessionReconcile(): void {
    this.stopSessionReconcile();
    this.reconcileTimer = setInterval(() => {
      void this.reconcileSessions();
    }, SESSION_RECONCILE_MS);
    this.reconcileTimer.unref?.();
  }

  private stopSessionReconcile(): void {
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
  }

  // macOS: Launch Services swallows stdout, so the sidecar event log is tailed.
  private startEventLogTail(path: string): void {
    this.eventLogOffset = 0;
    this.stopEventLogTail();
    this.eventLogTimer = setInterval(() => {
      try {
        const content = readFileSync(path, "utf8");
        if (content.length < this.eventLogOffset) {
          this.eventLogOffset = 0;
        }
        const fresh = content.slice(this.eventLogOffset);
        this.eventLogOffset = content.length;
        for (const line of fresh.split("\n")) {
          if (line.trim()) {
            this.handleHelperLine(line.trim());
          }
        }
      } catch {
        // Not written yet.
      }
    }, 250);
    this.eventLogTimer.unref?.();
  }

  private stopEventLogTail(): void {
    if (this.eventLogTimer) {
      clearInterval(this.eventLogTimer);
      this.eventLogTimer = null;
    }
  }

  private setStatus(status: PgmStatusT, reason: string, force: boolean): void {
    this.status = { ...status, enabled: parsePgmEnv(this.deps.env).enabled };
    this.updateRecordingRefresh();
    this.requestStatusPublish(reason, force);
  }

  /** Runs exactly while the status says that a recording is active. */
  private updateRecordingRefresh(): void {
    const recording = this.client !== null && this.status.recording?.active === true;
    if (recording && !this.recordingTimer) {
      this.recordingTimer = setInterval(() => {
        void this.refreshRecordingStatus();
      }, RECORDING_REFRESH_MS);
      this.recordingTimer.unref?.();
    } else if (!recording && this.recordingTimer) {
      clearInterval(this.recordingTimer);
      this.recordingTimer = null;
    }
  }

  private async refreshRecordingStatus(): Promise<void> {
    const client = this.client;
    const status = await client?.status().catch(() => null);
    if (this.client !== client || !client) {
      // The helper ended meanwhile.
      this.updateRecordingRefresh();
      return;
    }
    // A stop that finished while this answer was on its way is newer.
    if (status && this.status.recording?.active) {
      this.setStatus(status, "recording_progress", false);
    }
  }

  private requestStatusPublish(reason: string, force = false): void {
    const elapsed = Date.now() - this.lastPublishAt;
    if (force || elapsed >= STATUS_PUBLISH_MIN_INTERVAL_MS) {
      this.lastPublishAt = Date.now();
      publishPgmStatusEvent(reason, this.getStatus());
      return;
    }
    if (!this.publishTimer) {
      this.publishTimer = setTimeout(() => {
        this.publishTimer = null;
        this.lastPublishAt = Date.now();
        publishPgmStatusEvent(reason, this.getStatus());
      }, STATUS_PUBLISH_MIN_INTERVAL_MS - elapsed);
      this.publishTimer.unref?.();
    }
  }

  private handleProcessExit(): void {
    const crashed = this.state === "running" && !this.shutdownRequested;
    this.process = null;
    this.client = null;
    this.stopEventLogTail();
    this.stopSessionReconcile();
    if (this.state !== "stopped") {
      this.state = crashed ? "error" : "stopped";
    }
    this.sessions.clear();
    if (this.status.recording?.active) {
      const filePath = this.status.recording.file_path;
      this.noteRecordingEnd({ reason: this.shutdownRequested ? "shutdown" : "helper_exited", ok: false, file_path: filePath && `${filePath}.part`, error: "The program helper ended while it was recording." });
    }
    if (!crashed) {
      return;
    }
    if (!this.supervisor.isSupervising()) {
      // No source to serve: the helper is started again on demand.
      this.setStatus(idlePgmStatus(true), "helper_crashed", true);
      return;
    }
    getLogger().warn("[PGM] Helper crashed; the program source is brought back");
    this.setStatus(idlePgmStatus(true, { code: "helper_not_reachable", message: "PGM helper restarting after a crash." }), "helper_crashed", true);
    // Starts the helper and selects the source again, after a wait that
    // grows while the helper keeps crashing right after its start.
    this.supervisor.sessionLost(new PgmError("helper_not_reachable", "PGM helper exited."));
  }

  private killProcess(): void {
    const child = this.process;
    this.process = null;
    if (!child) {
      return;
    }
    try {
      child.kill("SIGTERM");
    } catch {
      // already gone
    }
    const force = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }, 5000);
    force.unref?.();
    child.once("exit", () => clearTimeout(force));
  }
}

const KNOWN_PGM_CODES = new Set([
  "pgm_disabled", "pgm_unsupported_bridge", "pgm_not_implemented", "pgm_viewer_limit", "pgm_no_signal", "pgm_sdp_invalid",
  "pgm_session_not_found", "input_not_found", "device_in_use", "camera_permission_denied", "encoder_unavailable", "helper_not_reachable",
  "recording_failed", "snapshot_failed", "recording_unsupported", "recording_disk_full",
]);

function isKnownPgmCode(code: string): code is import("./pgm-errors.js").PgmErrorCodeT {
  return KNOWN_PGM_CODES.has(code);
}

export const pgmHelperManager = new PgmHelperManager();
