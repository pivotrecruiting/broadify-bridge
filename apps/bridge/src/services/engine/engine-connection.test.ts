import type { ConnectionSupervisorSnapshotT } from "../connections/connection-supervisor.js";
import type { EngineConnectConfig } from "./engine-adapter-interface.js";
import {
  createEngineConnection,
  type EngineConnectionSourceT,
} from "./engine-connection.js";

type SnapshotT = ConnectionSupervisorSnapshotT<EngineConnectConfig>;

const NETWORK: EngineConnectConfig = { type: "atem", transport: "network", ip: "10.0.0.5", port: 9910 };
const USB: EngineConnectConfig = { type: "atem", transport: "usb", ip: "", port: 0 };

const snapshot = (overrides: Partial<SnapshotT> = {}): SnapshotT => ({
  desired: false,
  phase: "off",
  since: 100,
  config: null,
  attempt: 0,
  nextAttemptAt: null,
  lastError: null,
  stats: {
    since: 1,
    connects: 2,
    drops: 1,
    recoveries: 1,
    failedAttempts: 3,
    lastConnectedAt: 50,
    lastDropAt: 40,
    downSince: null,
    lastRecoveryMs: 10,
    longestRecoveryMs: 10,
    lastError: null,
  },
  ...overrides,
});

const createSource = (initial: Partial<SnapshotT> = {}, choice: EngineConnectConfig | null = null) => {
  let current = snapshot(initial);
  let persisted: EngineConnectConfig | null = null;
  const source: EngineConnectionSourceT & { set: (next: Partial<SnapshotT>) => void } = {
    getConnectionSnapshot: () => current,
    getPersistedChoice: () => persisted,
    loadPersistedChoice: jest.fn(async () => {
      persisted = choice;
      return choice;
    }),
    connectPersistedChoice: jest.fn(async () => undefined),
    disconnect: jest.fn(async () => undefined),
    onConnectionChange: jest.fn(() => () => undefined),
    set: (next) => {
      current = { ...current, ...next };
    },
  };
  return source;
};

describe("engine connection", () => {
  it("is the one engine entry of the list", () => {
    const connection = createEngineConnection(createSource());

    expect(connection).toMatchObject({ id: "engine", kind: "engine" });
  });

  it("reports desired, phase, attempts and the next attempt from the supervisor", () => {
    const connection = createEngineConnection(
      createSource({
        desired: true,
        phase: "waiting",
        since: 700,
        config: NETWORK,
        attempt: 3,
        nextAttemptAt: 9_000,
        lastError: { code: "CONNECTION_TIMEOUT", message: "Connection timeout", at: 650 },
      }),
    );

    expect(connection.getState()).toEqual({
      id: "engine",
      kind: "engine",
      desired: true,
      phase: "waiting",
      since: 700,
      target: { kind: "engine", type: "atem", transport: "network", ip: "10.0.0.5", port: 9910 },
      attempt: 3,
      next_attempt_at: 9_000,
      last_error: { code: "CONNECTION_TIMEOUT", message: "Connection timeout", at: 650 },
      stats: {
        since: 1,
        connects: 2,
        drops: 1,
        recoveries: 1,
        failed_attempts: 3,
        last_connected_at: 50,
        last_drop_at: 40,
        down_since: null,
        last_recovery_ms: 10,
        longest_recovery_ms: 10,
      },
    });
  });

  it("shows a USB target without the placeholder address", () => {
    const connection = createEngineConnection(
      createSource({ desired: true, phase: "connected", config: USB }),
    );

    expect(connection.getState().target).toEqual({
      kind: "engine",
      type: "atem",
      transport: "usb",
    });
  });

  it("shows the persisted choice as the target of an engine that is off", async () => {
    const connection = createEngineConnection(createSource({}, NETWORK));
    expect(connection.getState().target).toBeNull();

    await connection.load?.();

    expect(connection.getState()).toMatchObject({
      desired: false,
      phase: "off",
      target: { kind: "engine", transport: "network", ip: "10.0.0.5" },
    });
  });

  it("has no target when nothing was ever set up", async () => {
    const connection = createEngineConnection(createSource());

    await connection.load?.();

    expect(connection.getState().target).toBeNull();
  });

  it("turning it off disconnects as the operator", async () => {
    const source = createSource({ desired: true, phase: "connected", config: NETWORK });
    const connection = createEngineConnection(source);

    await connection.setDesired(false);

    expect(source.disconnect).toHaveBeenCalledTimes(1);
    expect(source.connectPersistedChoice).not.toHaveBeenCalled();
  });

  it("turning it on connects the persisted choice", async () => {
    const source = createSource({}, USB);
    const connection = createEngineConnection(source);

    await connection.setDesired(true);

    expect(source.connectPersistedChoice).toHaveBeenCalledWith(USB);
  });

  it("turning it on while it is already desired changes nothing", async () => {
    const source = createSource({ desired: true, phase: "waiting", config: NETWORK }, NETWORK);
    const connection = createEngineConnection(source);

    await connection.setDesired(true);

    expect(source.connectPersistedChoice).not.toHaveBeenCalled();
  });

  it("turning it on without a set-up engine fails with connection_not_configured", async () => {
    const source = createSource();
    const connection = createEngineConnection(source);

    await expect(connection.setDesired(true)).rejects.toMatchObject({
      code: "connection_not_configured",
    });
    expect(source.connectPersistedChoice).not.toHaveBeenCalled();
  });

  it("passes change notifications of the engine service through", () => {
    const source = createSource();
    const connection = createEngineConnection(source);
    const listener = () => undefined;

    connection.subscribe(listener);

    expect(source.onConnectionChange).toHaveBeenCalledWith(listener);
  });
});
