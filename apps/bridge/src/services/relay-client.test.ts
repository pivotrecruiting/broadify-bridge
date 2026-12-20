import { WebSocket } from "ws";
import { generateKeyPairSync, sign as signMessage } from "node:crypto";
import { RelayClient } from "./relay-client.js";
import {
  base64UrlEncode,
  stableStringify,
  type RelayCommandMetaT,
} from "./relay-command-security.js";

class FakeWebSocket {
  public readyState = WebSocket.CONNECTING;
  public sent: string[] = [];
  public closeCalls = 0;
  public pingCalls = 0;
  public terminateCalls = 0;

  private listeners = new Map<string, Array<(...args: any[]) => void>>();

  on(event: string, listener: (...args: any[]) => void): void {
    const existing = this.listeners.get(event) ?? [];
    existing.push(listener);
    this.listeners.set(event, existing);
  }

  send(data: string): void {
    if (this.sendThrows) {
      throw new Error("send failed");
    }
    this.sent.push(data);
  }

  sendThrows = false;

  ping(): void {
    this.pingCalls += 1;
  }

  close(code = 1000, reason = ""): void {
    this.closeCalls += 1;
    this.readyState = WebSocket.CLOSED;
    this.emit("close", code, Buffer.from(reason, "utf-8"));
  }

  terminate(): void {
    this.terminateCalls += 1;
    this.readyState = WebSocket.CLOSED;
  }

  open(): void {
    this.readyState = WebSocket.OPEN;
    this.emit("open");
  }

  receiveJson(payload: unknown): void {
    this.emit("message", JSON.stringify(payload));
  }

  emit(event: string, ...args: any[]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener(...args);
    }
  }
}

const createLogger = () => ({
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn(),
});

const flushAsync = async (): Promise<void> => {
  for (let index = 0; index < 10; index += 1) {
    await Promise.resolve();
  }
};

const createDeferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
};

describe("RelayClient", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("sends bridge_hello after the socket opens", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const client = new RelayClient(
      "bridge-1",
      "ws://relay.test",
      logger,
      "Studio A",
      {
        createWebSocket: () => socket,
        getVersion: () => "1.2.3",
        getEnrollmentPublicKey: async () => ({
          keyId: "bridge-key-1",
          algorithm: "ed25519",
          publicKeyPem: "pem",
        }),
      },
    );

    await client.connect();
    socket.open();
    await flushAsync();

    expect(client.isConnected()).toBe(true);
    expect(socket.sent).toHaveLength(1);
    expect(JSON.parse(socket.sent[0])).toEqual(
      expect.objectContaining({
        type: "bridge_hello",
        bridgeId: "bridge-1",
        protocolVersion: 2,
        sessionId: expect.any(String),
        lastProcessedSequence: 0,
        version: "1.2.3",
        bridgeName: "Studio A",
        auth: {
          bridgeKeyId: "bridge-key-1",
          algorithm: "ed25519",
        },
      }),
    );
  });

  it("schedules a reconnect after close", async () => {
    const sockets: FakeWebSocket[] = [];
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      // The middle of the jitter: the first wait is exactly 1 s.
      random: () => 0.5,
    });

    await client.connect();
    sockets[0].open();
    await flushAsync();

    sockets[0].emit("close");

    expect(sockets).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(999);
    expect(sockets).toHaveLength(1);

    await jest.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);
  });

  it("disconnect closes the socket and prevents reconnects", async () => {
    const sockets: FakeWebSocket[] = [];
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
    });

    await client.connect();
    sockets[0].open();
    await flushAsync();

    await client.disconnect();
    await jest.advanceTimersByTimeAsync(1000);

    expect(sockets[0].closeCalls).toBe(1);
    expect(sockets).toHaveLength(1);
    expect(client.isConnected()).toBe(false);
  });

  it("terminates an idle connection when the watchdog expires", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      relayIdleTimeoutMs: 100,
      setTimeoutFn: setTimeout,
      clearTimeoutFn: clearTimeout,
    });

    await client.connect();
    socket.open();
    await flushAsync();

    await jest.advanceTimersByTimeAsync(100);

    expect(socket.terminateCalls).toBe(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "Relay connection idle for >100ms, terminating socket",
    );
  });

  it("sends active heartbeat pings and resets on pong", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      relayHeartbeatIntervalMs: 100,
      relayHeartbeatMaxMisses: 2,
      setIntervalFn: setInterval,
      clearIntervalFn: clearInterval,
    });

    await client.connect();
    socket.open();
    await flushAsync();

    await jest.advanceTimersByTimeAsync(100);
    expect(socket.pingCalls).toBe(1);

    socket.emit("pong");

    await jest.advanceTimersByTimeAsync(100);
    expect(socket.pingCalls).toBe(2);
    expect(socket.terminateCalls).toBe(0);
  });

  it("terminates the socket after repeated missed heartbeats", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      relayHeartbeatIntervalMs: 100,
      relayHeartbeatMaxMisses: 2,
      setIntervalFn: setInterval,
      clearIntervalFn: clearInterval,
    });

    await client.connect();
    socket.open();
    await flushAsync();

    await jest.advanceTimersByTimeAsync(300);

    expect(socket.pingCalls).toBe(2);
    expect(socket.terminateCalls).toBe(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "Relay heartbeat missed 2 time(s), terminating socket",
    );
  });

  it("logs close code and reason when the relay closes the socket", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
    });

    await client.connect();
    socket.open();
    await flushAsync();

    socket.close(1012, "Reconnect for bridge auth");

    expect(logger.warn).toHaveBeenCalledWith(
      "Disconnected from relay server (code: 1012, reason: Reconnect for bridge auth)",
    );
  });

  it("responds to a bridge auth challenge", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      signAuthChallenge: async () => ({
        bridgeKeyId: "bridge-key-1",
        algorithm: "ed25519",
        signature: "sig-123",
      }),
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "bridge_auth_challenge",
      bridgeId: "bridge-1",
      challengeId: "challenge-1",
      nonce: "nonce-1",
      iat: 1000,
      exp: 1030,
      bridgeKeyId: "bridge-key-1",
      algorithm: "ed25519",
    });
    await flushAsync();

    expect(socket.sent).toHaveLength(1);
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: "bridge_auth_response",
      bridgeId: "bridge-1",
      challengeId: "challenge-1",
      bridgeKeyId: "bridge-key-1",
      algorithm: "ed25519",
      signature: "sig-123",
    });
  });

  it("acknowledges a relay command before sending the result", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      verifySignedCommand: async () => undefined,
      isRelayCommand: () => true,
      handleCommand: async () => ({
        success: true,
        data: { ok: true },
      }),
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "command",
      requestId: "req-1",
      sequence: 7,
      command: "engine_connect",
      payload: { foo: "bar" },
    });
    await flushAsync();

    expect(socket.sent).toHaveLength(4);
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: "command_received",
      requestId: "req-1",
      bridgeId: "bridge-1",
      sequence: 7,
    });
    expect(JSON.parse(socket.sent[1])).toEqual({
      type: "command_queued",
      requestId: "req-1",
      bridgeId: "bridge-1",
      sequence: 7,
      concurrencyKey: "engine",
      queuePosition: 0,
      invalidates: ["engine.status"],
    });
    expect(JSON.parse(socket.sent[2])).toEqual({
      type: "command_started",
      requestId: "req-1",
      bridgeId: "bridge-1",
      sequence: 7,
      concurrencyKey: "engine",
      invalidates: ["engine.status"],
    });
    expect(JSON.parse(socket.sent[3])).toEqual({
      type: "command_result",
      requestId: "req-1",
      success: true,
      data: { ok: true },
    });
  });

  it("accepts async relay commands as operations and emits a later operation_result", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const deferred = createDeferred<{ success: true; data: { configured: true } }>();
    const handleCommand = jest.fn(() => deferred.promise);
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      verifySignedCommand: async () => undefined,
      isRelayCommand: () => true,
      handleCommand,
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "command",
      requestId: "req-async",
      sequence: 8,
      command: "engine_vmix_ensure_browser_input",
      payload: {},
    });
    await flushAsync();

    expect(handleCommand).toHaveBeenCalledTimes(1);
    expect(socket.sent.map((entry) => JSON.parse(entry).type)).toEqual([
      "command_received",
      "command_queued",
      "command_started",
      "operation_accepted",
    ]);
    expect(JSON.parse(socket.sent[2])).toEqual(
      expect.objectContaining({
        type: "command_started",
        requestId: "req-async",
        operationId: "req-async",
      }),
    );
    expect(JSON.parse(socket.sent[3])).toEqual({
      type: "operation_accepted",
      requestId: "req-async",
      operationId: "req-async",
      bridgeId: "bridge-1",
      command: "engine_vmix_ensure_browser_input",
      status: "running",
      concurrencyKey: "engine",
      invalidates: ["engine.status", "graphics"],
    });

    deferred.resolve({ success: true, data: { configured: true } });
    await flushAsync();
    await flushAsync();

    expect(socket.sent.map((entry) => JSON.parse(entry).type)).toEqual([
      "command_received",
      "command_queued",
      "command_started",
      "operation_accepted",
      "operation_result",
    ]);
    expect(JSON.parse(socket.sent[4])).toEqual({
      type: "operation_result",
      operationId: "req-async",
      requestId: "req-async",
      bridgeId: "bridge-1",
      command: "engine_vmix_ensure_browser_input",
      success: true,
      data: { configured: true },
      invalidates: ["engine.status", "graphics"],
    });
  });

  it("maps command errorCode to command_result code", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const handleCommand = jest.fn(async () => ({
      success: false,
      error: "Camera permission was not granted.",
      errorCode: "camera_permission_denied",
    }));
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      verifySignedCommand: async () => undefined,
      isRelayCommand: () => true,
      handleCommand,
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "command",
      requestId: "req-camera-list",
      sequence: 9,
      command: "meeting_camera_list",
      payload: {},
    });
    await flushAsync();

    expect(JSON.parse(socket.sent[3])).toEqual({
      type: "command_result",
      requestId: "req-camera-list",
      success: false,
      error: "Camera permission was not granted.",
      code: "camera_permission_denied",
    });
  });

  it("maps async command errorCode to operation_result code", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const deferred = createDeferred<{
      success: false;
      error: string;
      errorCode: string;
    }>();
    const handleCommand = jest.fn(() => deferred.promise);
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      verifySignedCommand: async () => undefined,
      isRelayCommand: () => true,
      handleCommand,
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "command",
      requestId: "req-camera-start",
      sequence: 10,
      command: "meeting_camera_start",
      payload: {},
    });
    await flushAsync();

    deferred.resolve({
      success: false,
      error: "Camera permission was not granted.",
      errorCode: "camera_permission_denied",
    });
    await flushAsync();
    await flushAsync();

    expect(JSON.parse(socket.sent[4])).toEqual({
      type: "operation_result",
      operationId: "req-camera-start",
      requestId: "req-camera-start",
      bridgeId: "bridge-1",
      command: "meeting_camera_start",
      success: false,
      error: "Camera permission was not granted.",
      code: "camera_permission_denied",
      invalidates: ["meeting.camera"],
    });
  });

  it("deduplicates replayed requestIds and reuses cached command_result", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const handleCommand = jest.fn(async () => ({
      success: true,
      data: { executed: true },
    }));
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      verifySignedCommand: async () => undefined,
      isRelayCommand: () => true,
      handleCommand,
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "command",
      requestId: "req-dup",
      sequence: 11,
      command: "engine_get_status",
      payload: {},
    });
    await flushAsync();

    socket.receiveJson({
      type: "command",
      requestId: "req-dup",
      sequence: 11,
      command: "engine_get_status",
      payload: {},
    });
    await flushAsync();

    expect(handleCommand).toHaveBeenCalledTimes(1);
    expect(socket.sent).toHaveLength(6);
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: "command_received",
      requestId: "req-dup",
      bridgeId: "bridge-1",
      sequence: 11,
    });
    expect(JSON.parse(socket.sent[1])).toEqual({
      type: "command_queued",
      requestId: "req-dup",
      bridgeId: "bridge-1",
      sequence: 11,
      concurrencyKey: "read_only",
      queuePosition: 0,
      invalidates: ["engine.status"],
    });
    expect(JSON.parse(socket.sent[2])).toEqual({
      type: "command_started",
      requestId: "req-dup",
      bridgeId: "bridge-1",
      sequence: 11,
      concurrencyKey: "read_only",
      invalidates: ["engine.status"],
    });
    expect(JSON.parse(socket.sent[3])).toEqual({
      type: "command_result",
      requestId: "req-dup",
      success: true,
      data: { executed: true },
    });
    expect(JSON.parse(socket.sent[4])).toEqual({
      type: "command_received",
      requestId: "req-dup",
      bridgeId: "bridge-1",
      sequence: 11,
    });
    expect(JSON.parse(socket.sent[5])).toEqual({
      type: "command_result",
      requestId: "req-dup",
      success: true,
      data: { executed: true },
    });
  });

  it("serves a redelivered identical signed command from the result cache", async () => {
    // Real verifier path (no verifySignedCommand override): the relay signing
    // key is injected via env, so the module has to be loaded fresh.
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const originalPem = process.env.BRIDGE_RELAY_SIGNING_PUBLIC_KEY;
    const originalKid = process.env.BRIDGE_RELAY_SIGNING_KID;
    process.env.BRIDGE_RELAY_SIGNING_PUBLIC_KEY = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
    process.env.BRIDGE_RELAY_SIGNING_KID = "test-kid";
    jest.resetModules();

    try {
      const { RelayClient: FreshRelayClient } = require("./relay-client.js") as {
        RelayClient: typeof RelayClient;
      };

      const socket = new FakeWebSocket();
      const logger = createLogger();
      const handleCommand = jest.fn(async () => ({
        success: true,
        data: { executed: true },
      }));
      const client = new FreshRelayClient(
        "bridge-1",
        "ws://relay.test",
        logger,
        undefined,
        {
          createWebSocket: () => socket,
          getEnrollmentPublicKey: async () => {
            throw new Error("no identity");
          },
          handleCommand,
        },
      );

      await client.connect();
      socket.open();
      await flushAsync();
      socket.sent = [];

      const nowSec = Math.floor(Date.now() / 1000);
      const requestId = "req-redelivered";
      const command = "engine_get_status";
      const payload = {};
      const meta: RelayCommandMetaT = {
        bridgeId: "bridge-1",
        orgId: "org-1",
        scope: ["command:engine_get_status"],
        iat: nowSec - 5,
        exp: nowSec + 25,
        jti: "jti-redelivered",
        kid: "test-kid",
      };
      const signature = base64UrlEncode(
        signMessage(
          null,
          Buffer.from(
            stableStringify({ requestId, command, payload, meta }),
          ),
          privateKey,
        ),
      );
      const signedCommand = {
        type: "command",
        requestId,
        sequence: 21,
        command,
        payload,
        meta,
        signature,
      };

      socket.receiveJson(signedCommand);
      await flushAsync();

      // Relay redelivery of the identical signed message (ack lost).
      socket.receiveJson(signedCommand);
      await flushAsync();

      expect(handleCommand).toHaveBeenCalledTimes(1);
      const sentMessages = socket.sent.map((raw) => JSON.parse(raw));
      expect(JSON.stringify(sentMessages)).not.toContain("Replay detected");
      expect(sentMessages).toHaveLength(6);
      expect(sentMessages[4]).toEqual({
        type: "command_received",
        requestId,
        bridgeId: "bridge-1",
        sequence: 21,
      });
      expect(sentMessages[5]).toEqual({
        type: "command_result",
        requestId,
        success: true,
        data: { executed: true },
      });
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("Replay detected"),
      );
    } finally {
      if (originalPem === undefined) {
        delete process.env.BRIDGE_RELAY_SIGNING_PUBLIC_KEY;
      } else {
        process.env.BRIDGE_RELAY_SIGNING_PUBLIC_KEY = originalPem;
      }
      if (originalKid === undefined) {
        delete process.env.BRIDGE_RELAY_SIGNING_KID;
      } else {
        process.env.BRIDGE_RELAY_SIGNING_KID = originalKid;
      }
      jest.resetModules();
    }
  });

  it("deduplicates duplicate requestIds while the first execution is still running", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const deferred = createDeferred<{ success: true; data: { executed: true } }>();
    const handleCommand = jest.fn(() => deferred.promise);
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      verifySignedCommand: async () => undefined,
      isRelayCommand: () => true,
      handleCommand,
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "command",
      requestId: "req-inflight",
      sequence: 12,
      command: "engine_run_macro",
      payload: { macroId: 1 },
    });
    socket.receiveJson({
      type: "command",
      requestId: "req-inflight",
      sequence: 12,
      command: "engine_run_macro",
      payload: { macroId: 1 },
    });
    await flushAsync();

    expect(handleCommand).toHaveBeenCalledTimes(1);
    expect(socket.sent.map((entry) => JSON.parse(entry).type)).toEqual([
      "command_received",
      "command_received",
      "command_queued",
      "command_started",
    ]);

    deferred.resolve({ success: true, data: { executed: true } });
    await flushAsync();
    await flushAsync();

    expect(handleCommand).toHaveBeenCalledTimes(1);
    expect(socket.sent.map((entry) => JSON.parse(entry).type)).toEqual([
      "command_received",
      "command_received",
      "command_queued",
      "command_started",
      "command_result",
      "command_result",
    ]);
  });

  it("rejects duplicate requestIds with a different payload", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const deferred = createDeferred<{ success: true; data: { executed: true } }>();
    const handleCommand = jest.fn(() => deferred.promise);
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      verifySignedCommand: async () => undefined,
      isRelayCommand: () => true,
      handleCommand,
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "command",
      requestId: "req-conflict",
      command: "engine_run_macro",
      payload: { macroId: 1 },
    });
    socket.receiveJson({
      type: "command",
      requestId: "req-conflict",
      command: "engine_run_macro",
      payload: { macroId: 2 },
    });
    await flushAsync();

    expect(handleCommand).toHaveBeenCalledTimes(1);
    expect(JSON.parse(socket.sent[1])).toEqual({
      type: "command_result",
      requestId: "req-conflict",
      success: false,
      error: "requestId already exists for a different command or payload",
      code: "request_id_conflict",
    });

    deferred.resolve({ success: true, data: { executed: true } });
    await flushAsync();
  });

  it("runs side-effecting relay commands serially", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const first = createDeferred<{ success: true; data: { macroId: number } }>();
    const second = createDeferred<{ success: true; data: { macroId: number } }>();
    const handleCommand = jest
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      verifySignedCommand: async () => undefined,
      isRelayCommand: () => true,
      handleCommand,
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "command",
      requestId: "req-side-1",
      command: "engine_run_macro",
      payload: { macroId: 1 },
    });
    socket.receiveJson({
      type: "command",
      requestId: "req-side-2",
      command: "engine_run_macro",
      payload: { macroId: 2 },
    });
    await flushAsync();

    expect(handleCommand).toHaveBeenCalledTimes(1);
    expect(handleCommand).toHaveBeenNthCalledWith(1, "engine_run_macro", {
      macroId: 1,
    });

    first.resolve({ success: true, data: { macroId: 1 } });
    await flushAsync();
    await flushAsync();

    expect(handleCommand).toHaveBeenCalledTimes(2);
    expect(handleCommand).toHaveBeenNthCalledWith(2, "engine_run_macro", {
      macroId: 2,
    });

    second.resolve({ success: true, data: { macroId: 2 } });
    await flushAsync();
  });

  it("runs side-effect commands with different concurrency keys independently", async () => {
    // The audit's K-02 scenario: an open save dialog (meeting.recording.dialog,
    // up to 130s) must not block a camera/PiP toggle (meeting.camera).
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const dialog = createDeferred<{ success: true; data: { picked: boolean } }>();
    const handleCommand = jest.fn((command) => {
      if (command === "meeting_recording_pick_path") {
        return dialog.promise;
      }
      return Promise.resolve({ success: true, data: { toggled: true } });
    });
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      verifySignedCommand: async () => undefined,
      isRelayCommand: () => true,
      handleCommand,
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "command",
      requestId: "req-dialog",
      command: "meeting_recording_pick_path",
      payload: {},
    });
    socket.receiveJson({
      type: "command",
      requestId: "req-pip",
      command: "meeting_camera_pip_set",
      payload: { enabled: true },
    });
    await flushAsync();

    // The PiP command completes while the dialog command is still pending.
    expect(handleCommand).toHaveBeenCalledTimes(2);
    const sentTypes = socket.sent.map((raw) => {
      const message = JSON.parse(raw) as { type: string; requestId?: string };
      return `${message.type}:${message.requestId ?? ""}`;
    });
    expect(sentTypes).toContain("command_result:req-pip");
    expect(sentTypes).not.toContain("command_result:req-dialog");

    dialog.resolve({ success: true, data: { picked: true } });
    await flushAsync();
  });

  it("runs a meeting-layer graphics_send while a Studio graphics_configure_outputs is still running", async () => {
    // Both sends are the same command; the meeting layer lives on the meeting
    // planes, so a Studio output apply (16 s SLA) must not hold it back.
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const studioConfigure = createDeferred<{ success: true; data: object }>();
    const handleCommand = jest.fn((command) => {
      if (command === "graphics_configure_outputs") {
        return studioConfigure.promise;
      }
      return Promise.resolve({ success: true, data: {} });
    });
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      verifySignedCommand: async () => undefined,
      isRelayCommand: () => true,
      handleCommand,
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "command",
      requestId: "req-studio-configure",
      command: "graphics_configure_outputs",
      payload: { outputKey: "video_sdi" },
    });
    socket.receiveJson({
      type: "command",
      requestId: "req-studio-send",
      command: "graphics_send",
      payload: { layerId: "lower-third-1" },
    });
    socket.receiveJson({
      type: "command",
      requestId: "req-meeting-send",
      command: "graphics_send",
      payload: { layerId: "meeting-preset-1-lower-third" },
    });
    await flushAsync();

    // The meeting send ran and answered; the Studio send still waits in the
    // Studio lane behind the pending output apply.
    expect(handleCommand).toHaveBeenCalledTimes(2);
    expect(handleCommand).toHaveBeenCalledWith("graphics_send", {
      layerId: "meeting-preset-1-lower-third",
    });
    expect(handleCommand).not.toHaveBeenCalledWith("graphics_send", {
      layerId: "lower-third-1",
    });
    const sentTypes = () =>
      socket.sent.map((raw) => {
        const message = JSON.parse(raw) as { type: string; requestId?: string };
        return `${message.type}:${message.requestId ?? ""}`;
      });
    expect(sentTypes()).toContain("command_result:req-meeting-send");
    expect(sentTypes()).not.toContain("command_result:req-studio-send");
    expect(sentTypes()).not.toContain("command_result:req-studio-configure");
    // Each message names the lane the command waits in, with its position there.
    const queuedMessages = socket.sent
      .map(
        (raw) =>
          JSON.parse(raw) as {
            type: string;
            requestId?: string;
            concurrencyKey?: string;
            queuePosition?: number;
          },
      )
      .filter((message) => message.type === "command_queued");
    expect(queuedMessages).toEqual([
      expect.objectContaining({
        requestId: "req-studio-configure",
        concurrencyKey: "graphics",
        queuePosition: 0,
      }),
      expect.objectContaining({
        requestId: "req-studio-send",
        concurrencyKey: "graphics",
        queuePosition: 1,
      }),
      expect.objectContaining({
        requestId: "req-meeting-send",
        concurrencyKey: "meeting.graphics",
        queuePosition: 0,
      }),
    ]);

    studioConfigure.resolve({ success: true, data: {} });
    await flushAsync();
    await flushAsync();

    expect(handleCommand).toHaveBeenCalledTimes(3);
    expect(handleCommand).toHaveBeenLastCalledWith("graphics_send", {
      layerId: "lower-third-1",
    });
    expect(sentTypes()).toContain("command_result:req-studio-configure");
    expect(sentTypes()).toContain("command_result:req-studio-send");
  });

  it("runs meeting-layer graphics commands serially among themselves", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const firstSend = createDeferred<{ success: true; data: object }>();
    const handleCommand = jest
      .fn()
      .mockReturnValueOnce(firstSend.promise)
      .mockResolvedValue({ success: true, data: {} });
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      verifySignedCommand: async () => undefined,
      isRelayCommand: () => true,
      handleCommand,
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "command",
      requestId: "req-meeting-send",
      command: "graphics_send",
      payload: { layerId: "meeting-preset-1-lower-third" },
    });
    socket.receiveJson({
      type: "command",
      requestId: "req-meeting-remove",
      command: "graphics_remove",
      payload: { layerId: "meeting-preset-1-lower-third" },
    });
    await flushAsync();

    expect(handleCommand).toHaveBeenCalledTimes(1);

    firstSend.resolve({ success: true, data: {} });
    await flushAsync();
    await flushAsync();

    expect(handleCommand).toHaveBeenCalledTimes(2);
    expect(handleCommand).toHaveBeenLastCalledWith("graphics_remove", {
      layerId: "meeting-preset-1-lower-third",
    });
  });

  it("rejects side-effect commands beyond the per-key queue depth with queue_overflow", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const blocker = createDeferred<{ success: true; data: { macroId: number } }>();
    const handleCommand = jest.fn(() => blocker.promise);
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      verifySignedCommand: async () => undefined,
      isRelayCommand: () => true,
      handleCommand,
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    // 1 active + 8 queued fill the lane; the 10th command must be rejected.
    for (let index = 0; index < 10; index += 1) {
      socket.receiveJson({
        type: "command",
        requestId: `req-flood-${index}`,
        command: "engine_run_macro",
        payload: { macroId: index },
      });
    }
    await flushAsync();

    expect(handleCommand).toHaveBeenCalledTimes(1);
    const overflowResult = socket.sent
      .map((raw) => JSON.parse(raw) as {
        type: string;
        requestId?: string;
        success?: boolean;
        code?: string;
      })
      .find(
        (message) =>
          message.type === "command_result" &&
          message.requestId === "req-flood-9",
      );
    expect(overflowResult).toMatchObject({
      success: false,
      code: "queue_overflow",
    });

    blocker.resolve({ success: true, data: { macroId: 0 } });
    await flushAsync();
  });

  it("allows read-only commands to run while a side-effecting command is pending", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const sideEffect = createDeferred<{ success: true; data: { macroId: number } }>();
    const handleCommand = jest.fn((command) => {
      if (command === "engine_run_macro") {
        return sideEffect.promise;
      }
      return Promise.resolve({ success: true, data: { status: "ok" } });
    });
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      verifySignedCommand: async () => undefined,
      isRelayCommand: () => true,
      handleCommand,
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "command",
      requestId: "req-side-pending",
      command: "engine_run_macro",
      payload: { macroId: 1 },
    });
    socket.receiveJson({
      type: "command",
      requestId: "req-read-only",
      command: "engine_get_status",
      payload: {},
    });
    await flushAsync();

    expect(handleCommand).toHaveBeenCalledTimes(2);
    expect(handleCommand).toHaveBeenNthCalledWith(1, "engine_run_macro", {
      macroId: 1,
    });
    expect(handleCommand).toHaveBeenNthCalledWith(2, "engine_get_status", {});
    expect(
      socket.sent.some((entry) => {
        const message = JSON.parse(entry);
        return (
          message.type === "command_result" &&
          message.requestId === "req-read-only" &&
          message.success === true
        );
      }),
    ).toBe(true);

    sideEffect.resolve({ success: true, data: { macroId: 1 } });
    await flushAsync();
  });

  it("bounds concurrent read-only relay commands", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const first = createDeferred<{ success: true; data: { index: number } }>();
    const second = createDeferred<{ success: true; data: { index: number } }>();
    const handleCommand = jest
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      verifySignedCommand: async () => undefined,
      isRelayCommand: () => true,
      handleCommand,
      readOnlyCommandConcurrency: 1,
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "command",
      requestId: "req-read-1",
      command: "engine_get_status",
      payload: {},
    });
    socket.receiveJson({
      type: "command",
      requestId: "req-read-2",
      command: "graphics_list",
      payload: {},
    });
    await flushAsync();

    expect(handleCommand).toHaveBeenCalledTimes(1);

    first.resolve({ success: true, data: { index: 1 } });
    await flushAsync();
    await flushAsync();

    expect(handleCommand).toHaveBeenCalledTimes(2);

    second.resolve({ success: true, data: { index: 2 } });
    await flushAsync();
  });

  it("logs command SLA overruns without aborting the command", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const deferred = createDeferred<{ success: true; data: { connected: true } }>();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      verifySignedCommand: async () => undefined,
      isRelayCommand: () => true,
      handleCommand: () => deferred.promise,
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "command",
      requestId: "req-sla",
      command: "engine_connect",
      payload: { type: "atem", ip: "192.168.1.20", port: 9910 },
    });
    await flushAsync();

    await jest.advanceTimersByTimeAsync(17_000);

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("command_sla_exceeded"),
    );
    expect(socket.sent.map((entry) => JSON.parse(entry).type)).toEqual([
      "command_received",
      "command_queued",
      "command_started",
    ]);

    deferred.resolve({ success: true, data: { connected: true } });
    await flushAsync();
    await flushAsync();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("command_completed_after_sla"),
    );
    expect(socket.sent.map((entry) => JSON.parse(entry).type)).toEqual([
      "command_received",
      "command_queued",
      "command_started",
      "command_result",
    ]);
  });

  it("expires dedupe cache entries after configured TTL", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const handleCommand = jest.fn(async () => ({
      success: true,
      data: { fresh: true },
    }));
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      verifySignedCommand: async () => undefined,
      isRelayCommand: () => true,
      handleCommand,
      commandDedupeTtlMs: 10,
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "command",
      requestId: "req-expire",
      command: "engine_get_status",
      payload: {},
    });
    await flushAsync();

    await jest.advanceTimersByTimeAsync(11);

    socket.receiveJson({
      type: "command",
      requestId: "req-expire",
      command: "engine_get_status",
      payload: {},
    });
    await flushAsync();

    expect(handleCommand).toHaveBeenCalledTimes(2);
  });

  it("publishes resync snapshots after bridge_auth_ok", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const handleCommand = jest
      .fn()
      .mockResolvedValueOnce({ success: true, data: { bridge: "ok" } })
      .mockResolvedValueOnce({ success: true, data: { engine: "ok" } })
      .mockResolvedValueOnce({ success: true, data: { connections: [] } })
      .mockResolvedValueOnce({ success: true, data: { outputs: [] } })
      .mockResolvedValueOnce({ success: true, data: { graphics: [] } });

    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      handleCommand,
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "bridge_auth_ok",
      bridgeId: "bridge-1",
    });
    for (let index = 0; index < 7; index += 1) {
      await flushAsync();
    }

    const events = socket.sent
      .map((entry) => JSON.parse(entry))
      .filter((entry) => entry.type === "bridge_event")
      .map((entry) => ({
        event: entry.event,
        data: entry.data,
      }));

    expect(events.map((entry) => entry.event)).toEqual([
      "bridge_resync_required",
      "bridge_status_snapshot",
      "engine_status_snapshot",
      "connections_status_snapshot",
      "outputs_snapshot",
      "graphics_snapshot",
    ]);
    expect(handleCommand).toHaveBeenNthCalledWith(3, "connections_get", undefined);
    expect(handleCommand).toHaveBeenNthCalledWith(4, "list_outputs", undefined);
    expect(
      events.find((entry) => entry.event === "engine_status_snapshot")?.data
    ).toEqual(
      expect.objectContaining({
        reason: "bridge_auth_ok",
        at: expect.any(Number),
        snapshot: { engine: "ok" },
      })
    );
  });

  it("sends keepalives after auth and stops them on disconnect", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const handleCommand = jest.fn().mockResolvedValue({
      success: true,
      data: {},
    });
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      handleCommand,
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "bridge_auth_ok",
      bridgeId: "bridge-1",
    });
    await flushAsync();
    socket.sent = [];

    await jest.advanceTimersByTimeAsync(24_999);
    expect(
      socket.sent.map((entry) => JSON.parse(entry)).filter((entry) => entry.event === "keepalive"),
    ).toHaveLength(0);

    await jest.advanceTimersByTimeAsync(1);
    expect(
      socket.sent.map((entry) => JSON.parse(entry)).filter((entry) => entry.event === "keepalive"),
    ).toEqual([
      expect.objectContaining({
        type: "bridge_event",
        bridgeId: "bridge-1",
        event: "keepalive",
      }),
    ]);

    await client.disconnect();
    const sentAfterDisconnect = socket.sent.length;
    await jest.advanceTimersByTimeAsync(25_000);
    expect(socket.sent).toHaveLength(sentAfterDisconnect);
  });

  it("does not connect when already connecting", async () => {
    const socket = new FakeWebSocket();
    const createWebSocket = jest.fn(() => socket);
    const client = new RelayClient("bridge-1", "ws://relay.test", createLogger(), undefined, {
      createWebSocket: (url) => createWebSocket(url),
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
    });

    void client.connect();
    await flushAsync();
    void client.connect();
    await flushAsync();
    expect(createWebSocket).toHaveBeenCalledTimes(1);
  });

  it("does not connect when already connected and logs debug", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
    });

    await client.connect();
    socket.open();
    await flushAsync();
    expect(client.isConnected()).toBe(true);

    await client.connect();
    expect(logger.debug).toHaveBeenCalledWith("Already connected to relay");
  });

  it("does not connect when shutting down", async () => {
    const socket = new FakeWebSocket();
    const createWebSocket = jest.fn(() => socket);
    const client = new RelayClient("bridge-1", "ws://relay.test", createLogger(), undefined, {
      createWebSocket: (url) => createWebSocket(url),
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
    });

    await client.disconnect();
    await client.connect();
    expect(createWebSocket).not.toHaveBeenCalled();
  });

  it("logs generic disconnect when close has no code or reason", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.emit("close");
    expect(logger.warn).toHaveBeenCalledWith("Disconnected from relay server");
  });

  it("sends bridge_hello without auth when getEnrollmentPublicKey rejects", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no enrollment key");
      },
      getVersion: () => "1.0.0",
    });

    await client.connect();
    socket.open();
    await flushAsync();

    expect(socket.sent.length).toBeGreaterThanOrEqual(1);
    const hello = JSON.parse(socket.sent[0]);
    expect(hello.type).toBe("bridge_hello");
    expect(hello.bridgeId).toBe("bridge-1");
    expect(hello.version).toBe("1.0.0");
    expect(hello.auth).toBeUndefined();
  });

  it("drops message exceeding size limit and logs warning", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    const huge = JSON.stringify({
      type: "command",
      requestId: "req-1",
      command: "engine_get_status",
      payload: {},
    }) + "x".repeat(3 * 1024 * 1024);
    socket.emit("message", huge);
    await flushAsync();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/Dropped relay message exceeding size limit/)
    );
    expect(socket.sent).toHaveLength(0);
  });

  it("drops empty message and logs warning", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.emit("message", Buffer.alloc(0));
    await flushAsync();

    expect(logger.warn).toHaveBeenCalledWith("Dropped relay message: empty payload");
    expect(socket.sent).toHaveLength(0);
  });

  it("logs error when message is invalid JSON", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.emit("message", "not valid json {");
    await flushAsync();

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringMatching(/Error handling message/)
    );
  });

  it("handles bridge_auth_error and closes socket", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
    });

    await client.connect();
    socket.open();
    await flushAsync();

    socket.receiveJson({
      type: "bridge_auth_error",
      bridgeId: "bridge-1",
      error: "Invalid signature",
    });
    await flushAsync();

    expect(logger.warn).toHaveBeenCalledWith(
      "Relay bridge auth failed: Invalid signature"
    );
    expect(socket.closeCalls).toBe(1);
  });

  it("ignores bridge_auth_challenge for different bridgeId", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const signAuthChallenge = jest.fn();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      signAuthChallenge,
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "bridge_auth_challenge",
      bridgeId: "other-bridge",
      challengeId: "challenge-1",
      nonce: "nonce-1",
      iat: 1000,
      exp: 1030,
      bridgeKeyId: "bridge-key-1",
      algorithm: "ed25519",
    });
    await flushAsync();

    expect(signAuthChallenge).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "Ignored bridge auth challenge for different bridgeId"
    );
    expect(socket.sent).toHaveLength(0);
  });

  it("closes socket when signAuthChallenge throws", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      signAuthChallenge: async () => {
        throw new Error("signing failed");
      },
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "bridge_auth_challenge",
      bridgeId: "bridge-1",
      challengeId: "challenge-1",
      nonce: "nonce-1",
      iat: 1000,
      exp: 1030,
      bridgeKeyId: "bridge-key-1",
      algorithm: "ed25519",
    });
    await flushAsync();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/Failed to sign bridge auth challenge/)
    );
    expect(socket.closeCalls).toBe(1);
  });

  it("rejects command when verifySignedCommand throws and sends error result", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      verifySignedCommand: async () => {
        throw new Error("Invalid signature");
      },
      isRelayCommand: () => true,
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "command",
      requestId: "req-sig-fail",
      sequence: 1,
      command: "engine_connect",
      payload: {},
    });
    await flushAsync();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/Rejected relay command/)
    );
    expect(socket.sent).toHaveLength(1);
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: "command_result",
      requestId: "req-sig-fail",
      success: false,
      error: "Invalid signature",
    });
  });

  it("rejects unknown command and sends error result", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      verifySignedCommand: async () => undefined,
      isRelayCommand: () => false,
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "command",
      requestId: "req-unknown",
      command: "unknown_command",
      payload: {},
    });
    await flushAsync();

    expect(logger.warn).toHaveBeenCalledWith(
      "Rejected unknown command: unknown_command"
    );
    expect(socket.sent).toHaveLength(1);
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: "command_result",
      requestId: "req-unknown",
      success: false,
      error: "Unknown command",
    });
  });

  it("answers a removed conference command from an older web app as unknown, against the real allowlist", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const handleCommand = jest.fn();
    // No isRelayCommand override: the real allowlist decides.
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      verifySignedCommand: async () => undefined,
      handleCommand,
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "command",
      requestId: "req-conference",
      command: "conference_display_start",
      payload: {},
    });
    await flushAsync();

    expect(logger.warn).toHaveBeenCalledWith(
      "Rejected unknown command: conference_display_start"
    );
    expect(handleCommand).not.toHaveBeenCalled();
    expect(socket.sent).toHaveLength(1);
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: "command_result",
      requestId: "req-conference",
      success: false,
      error: "Unknown command",
    });
  });

  it("sends error result when handleCommand throws", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      verifySignedCommand: async () => undefined,
      isRelayCommand: () => true,
      handleCommand: async () => {
        throw new Error("handler crashed");
      },
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({
      type: "command",
      requestId: "req-crash",
      sequence: 2,
      command: "engine_get_status",
      payload: {},
    });
    await flushAsync();

    expect(socket.sent).toHaveLength(4);
    expect(JSON.parse(socket.sent[0]).type).toBe("command_received");
    expect(JSON.parse(socket.sent[1]).type).toBe("command_queued");
    expect(JSON.parse(socket.sent[2]).type).toBe("command_started");
    expect(JSON.parse(socket.sent[3])).toEqual({
      type: "command_result",
      requestId: "req-crash",
      success: false,
      error: "handler crashed",
    });
  });

  it("warns when sendBridgeEvent called while disconnected", async () => {
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => new FakeWebSocket(),
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
    });

    client.sendBridgeEvent({ event: "test_event", data: {} });
    expect(logger.warn).toHaveBeenCalledWith(
      "Cannot send bridge event: not connected to relay"
    );
  });

  it("logs WebSocket error and clears timers", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.emit("error", new Error("network error"));
    await flushAsync();

    expect(logger.error).toHaveBeenCalledWith("WebSocket error: network error");
  });

  it("adds an operator hint when the relay TLS chain is untrusted", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "wss://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
    });

    await client.connect();
    socket.emit(
      "error",
      Object.assign(new Error("self signed certificate in certificate chain"), {
        code: "SELF_SIGNED_CERT_IN_CHAIN",
      })
    );
    await flushAsync();

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining(
        "WebSocket error: self signed certificate in certificate chain (code: SELF_SIGNED_CERT_IN_CHAIN)"
      )
    );
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("TLS-inspecting proxy")
    );
  });

  it("schedules reconnect after createWebSocket throws", async () => {
    const logger = createLogger();
    const sockets: FakeWebSocket[] = [];
    let callCount = 0;
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => {
        callCount += 1;
        if (callCount === 1) {
          throw new Error("WebSocket constructor failed");
        }
        const s = new FakeWebSocket();
        sockets.push(s);
        return s;
      },
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
    });

    await client.connect();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringMatching(/Failed to create WebSocket connection/)
    );

    await jest.advanceTimersByTimeAsync(2000);
    expect(callCount).toBeGreaterThanOrEqual(2);
    expect(sockets.length).toBeGreaterThanOrEqual(1);
  });

  it("getLastSeen returns null when never connected", async () => {
    const client = new RelayClient("bridge-1", "ws://relay.test", createLogger(), undefined, {
      createWebSocket: () => new FakeWebSocket(),
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
    });
    expect(client.getLastSeen()).toBeNull();
  });

  it("getLastSeen returns date after message activity", async () => {
    const socket = new FakeWebSocket();
    const client = new RelayClient("bridge-1", "ws://relay.test", createLogger(), undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
    });

    await client.connect();
    socket.open();
    await flushAsync();
    expect(client.getLastSeen()).not.toBeNull();
  });

  it("logs disconnect with Buffer reason", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.emit("close", 1001, Buffer.from("Going away", "utf-8"));
    expect(logger.warn).toHaveBeenCalledWith(
      "Disconnected from relay server (code: 1001, reason: Going away)"
    );
  });

  it("logs error when ws.send throws", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      verifySignedCommand: async () => undefined,
      isRelayCommand: () => true,
      handleCommand: async () => ({ success: true, data: {} }),
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];
    socket.sendThrows = true;

    socket.receiveJson({
      type: "command",
      requestId: "req-1",
      command: "engine_get_status",
      payload: {},
    });
    await flushAsync();

    expect(logger.error).toHaveBeenCalledWith("Error sending message: send failed");
  });

  it("logs unknown message type", async () => {
    const socket = new FakeWebSocket();
    const logger = createLogger();
    const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
      createWebSocket: () => socket,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
    });

    await client.connect();
    socket.open();
    await flushAsync();
    socket.sent = [];

    socket.receiveJson({ type: "unknown_type", foo: "bar" });
    await flushAsync();

    expect(logger.warn).toHaveBeenCalledWith(
      "Unknown message type: unknown_type"
    );
  });
});
