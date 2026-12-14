import type { ConnectionStateT, ConnectionsStatusT } from "@broadify/protocol";
import {
  ConnectionRegistry,
  toConnectionStats,
  type RegisteredConnectionT,
} from "./connection-registry.js";

const state = (id: string, overrides: Partial<ConnectionStateT> = {}): ConnectionStateT => ({
  id,
  kind: "engine",
  desired: false,
  phase: "off",
  since: 1,
  target: null,
  attempt: 0,
  next_attempt_at: null,
  last_error: null,
  stats: toConnectionStats({
    since: 1,
    connects: 0,
    drops: 0,
    recoveries: 0,
    failedAttempts: 0,
    lastConnectedAt: null,
    lastDropAt: null,
    downSince: null,
    lastRecoveryMs: null,
    longestRecoveryMs: null,
    lastError: null,
  }),
  ...overrides,
});

const createConnection = (id: string) => {
  let current = state(id);
  const listeners = new Set<() => void>();
  const connection: RegisteredConnectionT & {
    change: (next: Partial<ConnectionStateT>) => void;
    listenerCount: () => number;
  } = {
    id,
    kind: "engine",
    getState: () => current,
    load: jest.fn(async () => undefined),
    setDesired: jest.fn(async (desired: boolean) => {
      current = { ...current, desired, phase: desired ? "connecting" : "off" };
    }),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    change: (next) => {
      current = { ...current, ...next };
      for (const listener of listeners) {
        listener();
      }
    },
    listenerCount: () => listeners.size,
  };
  return connection;
};

const createRegistry = () => {
  const published: Array<{ status: ConnectionsStatusT; reason: string }> = [];
  const registry = new ConnectionRegistry({
    publish: (status, reason) => published.push({ status, reason }),
    now: () => 5_000,
  });
  return { registry, published };
};

describe("ConnectionRegistry", () => {
  it("lists the connections in registration order", () => {
    const { registry } = createRegistry();
    registry.register(createConnection("engine"));
    registry.register(createConnection("graphics_output"));

    expect(registry.getStatus()).toMatchObject({
      at: 5_000,
      connections: [{ id: "engine" }, { id: "graphics_output" }],
    });
  });

  it("refuses a second connection with the same id", () => {
    const { registry } = createRegistry();
    registry.register(createConnection("engine"));

    expect(() => registry.register(createConnection("engine"))).toThrow(
      'Connection "engine" is already registered',
    );
  });

  it("loads what the connections keep on disk before it answers", async () => {
    const { registry } = createRegistry();
    const engine = createConnection("engine");
    registry.register(engine);

    await registry.loadStatus();

    expect(engine.load).toHaveBeenCalledTimes(1);
  });

  it("still answers when a connection cannot load", async () => {
    const { registry } = createRegistry();
    const engine = createConnection("engine");
    (engine.load as jest.Mock).mockRejectedValue(new Error("disk gone"));
    registry.register(engine);
    registry.register(createConnection("graphics_output"));

    await expect(registry.loadStatus()).resolves.toMatchObject({
      connections: [{ id: "engine" }, { id: "graphics_output" }],
    });
  });

  it("publishes the whole list when a connection changes", async () => {
    const { registry, published } = createRegistry();
    const engine = createConnection("engine");
    registry.register(engine);
    registry.register(createConnection("graphics_output"));

    engine.change({ desired: true, phase: "connecting" });
    await Promise.resolve();

    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      reason: "changed",
      status: {
        connections: [
          { id: "engine", desired: true, phase: "connecting" },
          { id: "graphics_output", phase: "off" },
        ],
      },
    });
  });

  it("publishes once for several changes in the same turn, with the last state", async () => {
    const { registry, published } = createRegistry();
    const engine = createConnection("engine");
    registry.register(engine);

    engine.change({ phase: "connecting" });
    engine.change({ phase: "waiting", next_attempt_at: 9_000 });
    await Promise.resolve();

    expect(published).toHaveLength(1);
    expect(published[0]?.status.connections[0]).toMatchObject({
      phase: "waiting",
      next_attempt_at: 9_000,
    });
  });

  it("turns a connection on or off by its id and returns its state", async () => {
    const { registry } = createRegistry();
    const engine = createConnection("engine");
    registry.register(engine);

    await expect(registry.setDesired("engine", true)).resolves.toMatchObject({
      id: "engine",
      desired: true,
    });
    expect(engine.setDesired).toHaveBeenCalledWith(true);
  });

  it("rejects an unknown id with connection_unknown", async () => {
    const { registry } = createRegistry();

    await expect(registry.setDesired("nope", true)).rejects.toMatchObject({
      code: "connection_unknown",
    });
  });

  it("stops listening to a connection that was unregistered", async () => {
    const { registry, published } = createRegistry();
    const engine = createConnection("engine");
    registry.register(engine);

    registry.unregister("engine");
    engine.change({ phase: "connecting" });
    await Promise.resolve();

    expect(engine.listenerCount()).toBe(0);
    expect(published).toHaveLength(0);
    expect(registry.getStatus().connections).toEqual([]);
  });
});
