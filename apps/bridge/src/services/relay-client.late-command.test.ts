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
  close(): void {
    this.readyState = WebSocket.CLOSED;
    this.emit("close", 1000, Buffer.from(""));
  }
  terminate(): void {
    this.close();
  }
  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener(...args);
    }
  }
  of(requestId: string): Array<Record<string, unknown>> {
    return this.sent
      .map((entry) => JSON.parse(entry) as Record<string, unknown>)
      .filter((message) => message.requestId === requestId);
  }
}

const flush = async (): Promise<void> => {
  for (let index = 0; index < 30; index += 1) {
    await Promise.resolve();
  }
};

const TOO_LATE = {
  success: false,
  code: "command_too_late",
  error: "The command came too late and was not executed",
};

/** The two clocks are years apart on purpose. */
const RELAY_CLOCK_AHEAD_MS = 1_700_000_000_000;

const setup = async (options: { withRelayTime?: boolean } = {}) => {
  let now = 5_000;
  const socket = new FakeWebSocket();
  const finish: Array<() => void> = [];
  const executed: string[] = [];
  const client = new RelayClient(
    "bridge-1",
    "ws://relay.test",
    { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
    undefined,
    {
      createWebSocket: () => socket as never,
      getEnrollmentPublicKey: async () => {
        throw new Error("no identity");
      },
      verifySignedCommand: async () => undefined,
      isRelayCommand: () => true,
      handleCommand: (command: string, payload?: Record<string, unknown>) => {
        executed.push(String(payload?.name ?? command));
        return new Promise((resolve) => {
          finish.push(() => resolve({ success: true }));
        });
      },
      networkInterfacesFn: () => ({}),
      steadyNow: () => now,
    } as never,
  );
  await client.connect();
  socket.readyState = WebSocket.OPEN;
  socket.emit("open");
  await flush();
  if (options.withRelayTime !== false) {
    socket.emit("ping", Buffer.from(String(now - 30 + RELAY_CLOCK_AHEAD_MS)));
  }

  /** The relay sent the command `onTheWayMs` ago; it arrives now. */
  const receive = async (
    requestId: string,
    onTheWayMs: number,
    command = "engine_run_macro",
    meta: Record<string, unknown> = {
      sentAtMs: now - onTheWayMs + RELAY_CLOCK_AHEAD_MS,
      deliverWithinMs: 5_000,
      startWithinMs: 5_000,
    },
  ) => {
    socket.emit(
      "message",
      JSON.stringify({
        type: "command",
        requestId,
        command,
        payload: { name: requestId },
        meta,
      }),
    );
    await flush();
  };

  return {
    socket,
    executed,
    receive,
    pass: (ms: number) => {
      now += ms;
    },
    finishNext: async () => {
      finish.shift()?.();
      await flush();
    },
    stop: () => client.disconnect(),
  };
};

describe("RelayClient: commands the relay has given up on", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("runs a command that arrives in time", async () => {
    const bridge = await setup();
    bridge.pass(20_000);
    await bridge.receive("in-time", 1_000);
    expect(bridge.executed).toEqual(["in-time"]);
    await bridge.stop();
  });

  it("drops a command that was stuck on the way and says so", async () => {
    const bridge = await setup();
    bridge.pass(20_000);
    await bridge.receive("stuck", 12_000);
    expect(bridge.executed).toEqual([]);
    expect(bridge.socket.of("stuck")).toEqual([
      { type: "command_result", requestId: "stuck", ...TOO_LATE },
    ]);
    await bridge.stop();
  });

  it("runs only the second press after a stall, not both", async () => {
    const bridge = await setup();
    bridge.pass(20_000);
    await bridge.receive("first-press", 8_000, "meeting_recording_toggle");
    await bridge.receive("second-press", 2_000, "meeting_recording_toggle");
    expect(bridge.executed).toEqual(["second-press"]);
    await bridge.stop();
  });

  it("gives a redelivered late command the same answer", async () => {
    const bridge = await setup();
    bridge.pass(20_000);
    await bridge.receive("stuck", 12_000);
    await bridge.receive("stuck", 12_000);
    expect(bridge.executed).toEqual([]);
    expect(bridge.socket.of("stuck").at(-1)).toMatchObject(TOO_LATE);
    await bridge.stop();
  });

  it("drops a command whose turn comes after the relay's queue timeout", async () => {
    const bridge = await setup();
    await bridge.receive("long", 30);
    await bridge.receive("waits", 30);
    await bridge.receive("waits-too", 30, "engine_run_macro", {
      sentAtMs: 5_000 + RELAY_CLOCK_AHEAD_MS,
      deliverWithinMs: 5_000,
      startWithinMs: 20_000,
    });
    bridge.pass(6_000);
    await bridge.finishNext();

    expect(bridge.executed).toEqual(["long", "waits-too"]);
    const answers = bridge.socket.of("waits");
    expect(answers.map((message) => message.type)).not.toContain("command_started");
    expect(answers.at(-1)).toMatchObject(TOO_LATE);

    // The lane is free again afterwards.
    await bridge.finishNext();
    await bridge.receive("next", 30);
    expect(bridge.executed).toEqual(["long", "waits-too", "next"]);
    await bridge.stop();
  });

  it("runs everything from a relay that states no times", async () => {
    const bridge = await setup({ withRelayTime: false });
    bridge.socket.emit("ping", Buffer.alloc(0));
    await bridge.receive("old-relay", 0, "engine_run_macro", {});
    bridge.pass(60_000);
    await bridge.finishNext();
    await bridge.receive("old-relay-2", 0, "engine_run_macro", {});
    expect(bridge.executed).toEqual(["old-relay", "old-relay-2"]);
    await bridge.stop();
  });
});
