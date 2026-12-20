import { WebSocket } from "ws";
import { RelayClient } from "./relay-client.js";

/** A relay socket under the test's control. */
class FakeWebSocket {
  public readyState: number = WebSocket.CONNECTING;
  public sent: string[] = [];

  private listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  on(event: string, listener: (...args: unknown[]) => void): void {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  ping(): void {}

  close(code = 1000, reason = ""): void {
    this.readyState = WebSocket.CLOSED;
    this.emit("close", code, Buffer.from(reason, "utf-8"));
  }

  terminate(): void {
    this.close(1006);
  }

  open(): void {
    this.readyState = WebSocket.OPEN;
    this.emit("open");
  }

  receiveJson(payload: unknown): void {
    this.emit("message", JSON.stringify(payload));
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener(...args);
    }
  }

  /** What the bridge wrote of the given types, parsed. */
  answers(...types: string[]): Array<Record<string, unknown>> {
    return this.sent
      .map((entry) => JSON.parse(entry) as Record<string, unknown>)
      .filter((message) => types.includes(message.type as string));
  }
}

const flushAsync = async (): Promise<void> => {
  for (let index = 0; index < 20; index += 1) {
    await Promise.resolve();
  }
};

type CommandResultT = { success: boolean; data?: unknown; error?: string };

/** A command the test finishes when it wants to. */
const deferred = () => {
  let resolve!: (result: CommandResultT) => void;
  const promise = new Promise<CommandResultT>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const SYNC_COMMAND = "engine_connect";
const ASYNC_COMMAND = "engine_vmix_ensure_browser_input";

const createClient = () => {
  const sockets: FakeWebSocket[] = [];
  const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
  const running = deferred();
  const handleCommand = jest.fn(async (command: string) => {
    if (command === SYNC_COMMAND || command === ASYNC_COMMAND) {
      return running.promise;
    }
    // The snapshots the bridge publishes after it signed in.
    return { success: true, data: {} };
  });
  const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
    createWebSocket: () => {
      const socket = new FakeWebSocket();
      sockets.push(socket);
      return socket as never;
    },
    getEnrollmentPublicKey: async () => {
      throw new Error("no identity");
    },
    verifySignedCommand: async () => undefined,
    isRelayCommand: () => true,
    handleCommand,
    random: () => 0.5,
    networkInterfacesFn: () => ({}),
  } as never);

  /** A new link that the relay accepted. */
  const signIn = async (socket: FakeWebSocket) => {
    socket.open();
    await flushAsync();
    socket.receiveJson({ type: "bridge_auth_ok", bridgeId: "bridge-1" });
    await flushAsync();
  };

  /** The link ends; returns the socket of the next attempt (the wait grows with every loss). */
  const loseLink = async () => {
    const before = sockets.length;
    sockets[before - 1].close(1006);
    for (let waitedMs = 0; sockets.length === before && waitedMs < 60_000; waitedMs += 100) {
      await jest.advanceTimersByTimeAsync(100);
    }
    expect(sockets).toHaveLength(before + 1);
    return sockets[before];
  };

  const command = (name: string, requestId: string) => ({
    type: "command",
    requestId,
    sequence: 7,
    command: name,
    payload: { target: "atem" },
  });

  return { client, sockets, logger, running, handleCommand, signIn, loseLink, command };
};

describe("RelayClient: answers survive a lost link", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(1_000_000);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe("a command that finishes while the link is down", () => {
    it("is answered on the next link, once the relay accepted the bridge", async () => {
      const { client, sockets, running, signIn, loseLink, command } = createClient();
      await client.connect();
      await signIn(sockets[0]);
      sockets[0].receiveJson(command(SYNC_COMMAND, "req-1"));
      await flushAsync();

      const next = await loseLink();
      running.resolve({ success: true, data: { connected: true } });
      await flushAsync();
      expect(sockets[0].answers("command_result")).toEqual([]);

      next.open();
      await flushAsync();
      expect(next.answers("command_result")).toEqual([]);

      next.receiveJson({ type: "bridge_auth_ok", bridgeId: "bridge-1" });
      await flushAsync();
      expect(next.answers("command_result")).toEqual([
        {
          type: "command_result",
          requestId: "req-1",
          success: true,
          data: { connected: true },
        },
      ]);
    });

    it("is answered once, also over further links", async () => {
      const { client, sockets, running, signIn, loseLink, command } = createClient();
      await client.connect();
      await signIn(sockets[0]);
      sockets[0].receiveJson(command(SYNC_COMMAND, "req-1"));
      await flushAsync();
      const second = await loseLink();
      running.resolve({ success: true });
      await flushAsync();
      await signIn(second);
      expect(second.answers("command_result")).toHaveLength(1);
      // The relay reads on: the answer arrived.
      second.emit("pong");

      const third = await loseLink();
      await signIn(third);

      expect(third.answers("command_result")).toEqual([]);
    });

    it("is answered before the status snapshots of the new link", async () => {
      const { client, sockets, running, signIn, loseLink, command } = createClient();
      await client.connect();
      await signIn(sockets[0]);
      sockets[0].receiveJson(command(SYNC_COMMAND, "req-1"));
      await flushAsync();
      const next = await loseLink();
      running.resolve({ success: true });
      await flushAsync();

      await signIn(next);

      const types = next.sent.map((entry) => (JSON.parse(entry) as { type: string }).type);
      expect(types.indexOf("command_result")).toBeGreaterThan(-1);
      expect(types.indexOf("command_result")).toBeLessThan(types.indexOf("bridge_event"));
    });

    it("is dropped when the link stays away for longer than anyone waits", async () => {
      const { client, sockets, running, signIn, command } = createClient();
      await client.connect();
      await signIn(sockets[0]);
      sockets[0].receiveJson(command(SYNC_COMMAND, "req-1"));
      await flushAsync();
      sockets[0].close(1006);
      running.resolve({ success: true });
      await flushAsync();

      // No relay for six minutes: every attempt hangs and is given up.
      await jest.advanceTimersByTimeAsync(6 * 60_000);
      await signIn(sockets[sockets.length - 1]);

      expect(sockets[sockets.length - 1].answers("command_result")).toEqual([]);
    });
  });

  describe("an answer written into a link that then ended", () => {
    it("is written again when the relay gave no sign of life after it", async () => {
      const { client, sockets, running, signIn, loseLink, command } = createClient();
      await client.connect();
      await signIn(sockets[0]);
      sockets[0].receiveJson(command(SYNC_COMMAND, "req-1"));
      await flushAsync();
      running.resolve({ success: true, data: { connected: true } });
      await flushAsync();
      expect(sockets[0].answers("command_result")).toHaveLength(1);

      const next = await loseLink();
      await signIn(next);

      expect(next.answers("command_result")).toEqual([
        {
          type: "command_result",
          requestId: "req-1",
          success: true,
          data: { connected: true },
        },
      ]);
    });

    it("is not written again when the relay was heard after it", async () => {
      const { client, sockets, running, signIn, loseLink, command } = createClient();
      await client.connect();
      await signIn(sockets[0]);
      sockets[0].receiveJson(command(SYNC_COMMAND, "req-1"));
      await flushAsync();
      running.resolve({ success: true });
      await flushAsync();
      sockets[0].emit("pong");

      const next = await loseLink();
      await signIn(next);

      expect(next.answers("command_result")).toEqual([]);
    });
  });

  describe("the relay sends the command again on the new link", () => {
    it("gets one answer when the replay comes before the sign-in is confirmed", async () => {
      const { client, sockets, running, loseLink, command, handleCommand } = createClient();
      await client.connect();
      sockets[0].open();
      await flushAsync();
      sockets[0].receiveJson({ type: "bridge_auth_ok", bridgeId: "bridge-1" });
      await flushAsync();
      sockets[0].receiveJson(command(SYNC_COMMAND, "req-1"));
      await flushAsync();
      const next = await loseLink();
      running.resolve({ success: true });
      await flushAsync();

      next.open();
      await flushAsync();
      next.receiveJson(command(SYNC_COMMAND, "req-1"));
      await flushAsync();
      next.receiveJson({ type: "bridge_auth_ok", bridgeId: "bridge-1" });
      await flushAsync();

      expect(next.answers("command_result")).toHaveLength(1);
      expect(
        handleCommand.mock.calls.filter(([name]) => name === SYNC_COMMAND),
      ).toHaveLength(1);
    });

    it("gets one answer when replay and sign-in arrive together", async () => {
      const { client, sockets, running, signIn, loseLink, command } = createClient();
      await client.connect();
      await signIn(sockets[0]);
      sockets[0].receiveJson(command(SYNC_COMMAND, "req-1"));
      await flushAsync();
      const next = await loseLink();
      running.resolve({ success: true });
      await flushAsync();

      next.open();
      await flushAsync();
      // The relay replays, then confirms: both are read in the same turn.
      next.receiveJson(command(SYNC_COMMAND, "req-1"));
      next.receiveJson({ type: "bridge_auth_ok", bridgeId: "bridge-1" });
      await flushAsync();

      expect(next.answers("command_result")).toHaveLength(1);
      expect(next.answers("command_received")).toHaveLength(1);
    });
  });

  describe("an operation that runs in the background", () => {
    it("reports its result on the next link when it finished while the link was down", async () => {
      const { client, sockets, running, signIn, loseLink, command } = createClient();
      await client.connect();
      await signIn(sockets[0]);
      sockets[0].receiveJson(command(ASYNC_COMMAND, "req-op"));
      await flushAsync();
      expect(sockets[0].answers("operation_accepted")).toHaveLength(1);
      // The relay read the acceptance.
      sockets[0].emit("pong");

      const next = await loseLink();
      running.resolve({ success: true, data: { input: 4 } });
      await flushAsync();
      await signIn(next);

      expect(next.answers("operation_accepted")).toEqual([]);
      expect(next.answers("operation_result")).toEqual([
        expect.objectContaining({
          type: "operation_result",
          operationId: "req-op",
          requestId: "req-op",
          success: true,
          data: { input: 4 },
        }),
      ]);
    });

    it("delivers acceptance and result in this order when the link went down before both", async () => {
      const { client, sockets, running, signIn, command } = createClient();
      await client.connect();
      await signIn(sockets[0]);
      sockets[0].receiveJson(command(ASYNC_COMMAND, "req-op"));
      // The link ends before the bridge could answer anything.
      sockets[0].close(1006);
      running.resolve({ success: true });
      await flushAsync();
      await jest.advanceTimersByTimeAsync(1000);

      await signIn(sockets[1]);

      expect(
        sockets[1].answers("operation_accepted", "operation_result").map((message) => message.type),
      ).toEqual(["operation_accepted", "operation_result"]);
    });

    it("does not repeat a result it wrote: the relay would announce it twice", async () => {
      const { client, sockets, running, signIn, loseLink, command } = createClient();
      await client.connect();
      await signIn(sockets[0]);
      sockets[0].receiveJson(command(ASYNC_COMMAND, "req-op"));
      await flushAsync();
      sockets[0].emit("pong");
      running.resolve({ success: true });
      await flushAsync();
      expect(sockets[0].answers("operation_result")).toHaveLength(1);

      const next = await loseLink();
      await signIn(next);

      expect(next.answers("operation_result")).toEqual([]);
    });
  });
});
