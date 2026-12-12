import { WebSocket } from "ws";
import { RelayClient } from "./relay-client.js";

/** A relay socket under the test's control. `terminate` ends it like the real one. */
class FakeWebSocket {
  public readyState: number = WebSocket.CONNECTING;
  public sent: string[] = [];
  public pingCalls = 0;
  public terminateCalls = 0;
  /** A socket that never reports its end (the handshake hangs for good). */
  public silentTerminate = false;

  private listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  on(event: string, listener: (...args: unknown[]) => void): void {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  ping(): void {
    this.pingCalls += 1;
  }

  close(code = 1000, reason = ""): void {
    this.readyState = WebSocket.CLOSED;
    this.emit("close", code, Buffer.from(reason, "utf-8"));
  }

  terminate(): void {
    this.terminateCalls += 1;
    this.readyState = WebSocket.CLOSED;
    if (!this.silentTerminate) {
      this.emit("close", 1006, Buffer.from("", "utf-8"));
    }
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
}

const flushAsync = async (): Promise<void> => {
  for (let index = 0; index < 10; index += 1) {
    await Promise.resolve();
  }
};

const createClient = (deps: Record<string, unknown> = {}) => {
  const sockets: FakeWebSocket[] = [];
  const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
  const client = new RelayClient("bridge-1", "ws://relay.test", logger, undefined, {
    createWebSocket: () => {
      const socket = new FakeWebSocket();
      sockets.push(socket);
      return socket as never;
    },
    getEnrollmentPublicKey: async () => {
      throw new Error("no identity");
    },
    // The middle of the jitter: every wait is exactly its nominal length.
    random: () => 0.5,
    // No network of the test machine: a real change must not reach a test.
    networkInterfacesFn: () => ({}),
    ...deps,
  } as never);
  const last = () => sockets[sockets.length - 1];
  return { client, sockets, logger, last };
};

describe("RelayClient: the link to the relay", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(1_000_000);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe("a connect that hangs", () => {
    it("is given up after the connect timeout and tried again", async () => {
      const { client, sockets, logger } = createClient({ relayConnectTimeoutMs: 15_000 });

      await client.connect();
      await jest.advanceTimersByTimeAsync(14_999);
      expect(sockets[0].terminateCalls).toBe(0);

      await jest.advanceTimersByTimeAsync(1);
      expect(sockets[0].terminateCalls).toBe(1);
      expect(logger.warn).toHaveBeenCalledWith(
        "Relay did not accept the connection within 15000ms, terminating socket",
      );

      await jest.advanceTimersByTimeAsync(1000);
      expect(sockets).toHaveLength(2);
    });

    it("is tried again even when the hanging socket never reports its end", async () => {
      const { client, sockets } = createClient({ relayConnectTimeoutMs: 15_000 });
      await client.connect();
      sockets[0].silentTerminate = true;

      await jest.advanceTimersByTimeAsync(15_000 + 1000);

      expect(sockets).toHaveLength(2);
    });

    it("leaves a socket alone that opened in time", async () => {
      const { client, sockets } = createClient({ relayConnectTimeoutMs: 15_000 });
      await client.connect();
      await jest.advanceTimersByTimeAsync(5000);
      sockets[0].open();
      await flushAsync();

      await jest.advanceTimersByTimeAsync(20_000);

      expect(sockets[0].terminateCalls).toBe(0);
      expect(sockets).toHaveLength(1);
    });

    it("a late end of the old socket does not take the new one down", async () => {
      const { client, sockets } = createClient({ relayConnectTimeoutMs: 15_000 });
      await client.connect();
      sockets[0].silentTerminate = true;
      await jest.advanceTimersByTimeAsync(15_000 + 1000);
      sockets[1].open();
      await flushAsync();
      expect(client.isConnected()).toBe(true);

      // The first socket reports its end only now.
      sockets[0].emit("close", 1006, Buffer.from(""));
      await jest.advanceTimersByTimeAsync(5000);

      expect(client.isConnected()).toBe(true);
      expect(sockets).toHaveLength(2);
    });
  });

  describe("the wait between attempts", () => {
    /** Opens the newest socket, ends it after `upMs` and returns the wait until the next socket is created. */
    const dropAfter = async (context: ReturnType<typeof createClient>, upMs: number): Promise<number> => {
      const { sockets, last } = context;
      last().open();
      await flushAsync();
      await jest.advanceTimersByTimeAsync(upMs);
      const before = sockets.length;
      last().close(1011, "gone");
      let waited = 0;
      while (sockets.length === before && waited < 120_000) {
        await jest.advanceTimersByTimeAsync(100);
        waited += 100;
      }
      return waited;
    };

    it("grows while every link is lost right after it opened (a relay that rejects the bridge)", async () => {
      const context = createClient();
      await context.client.connect();

      const waits: number[] = [];
      for (let round = 0; round < 8; round += 1) {
        waits.push(await dropAfter(context, 50));
      }

      expect(waits).toEqual([1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000]);
    });

    it("starts from the shortest again after a link that held", async () => {
      const context = createClient();
      await context.client.connect();
      await dropAfter(context, 50);
      await dropAfter(context, 50);
      await dropAfter(context, 50);

      expect(await dropAfter(context, 30_000)).toBe(1000);
    });

    it("grows while the relay cannot be reached at all", async () => {
      const { client, sockets } = createClient({ relayConnectTimeoutMs: 15_000 });
      await client.connect();

      const createdAt: number[] = [Date.now()];
      while (sockets.length < 4) {
        const before = sockets.length;
        // Each attempt fails at once, as a refused connection does.
        sockets[before - 1].emit("error", new Error("connect ECONNREFUSED"));
        sockets[before - 1].close(1006);
        while (sockets.length === before) {
          await jest.advanceTimersByTimeAsync(100);
        }
        createdAt.push(Date.now());
      }

      expect(createdAt.slice(1).map((time, index) => time - createdAt[index])).toEqual([1000, 2000, 4000]);
    });

    it("is spread by jitter, so bridges do not all come back in the same instant", async () => {
      const early = createClient({ random: () => 0 });
      const late = createClient({ random: () => 1 });
      for (const context of [early, late]) {
        await context.client.connect();
        context.last().open();
        await flushAsync();
        context.last().close(1012, "relay restart");
      }

      await jest.advanceTimersByTimeAsync(800);
      expect(early.sockets).toHaveLength(2);
      expect(late.sockets).toHaveLength(1);

      await jest.advanceTimersByTimeAsync(400);
      expect(late.sockets).toHaveLength(2);
    });
  });

  describe("after the computer slept", () => {
    /** The process did not run for `ms`: the clock moved on, the timers did not fire. */
    const sleep = async (ms: number) => {
      jest.setSystemTime(Date.now() + ms);
      await jest.advanceTimersByTimeAsync(5000);
    };

    it("checks a link that looks open at once and ends it when the relay does not answer", async () => {
      const { client, sockets, logger } = createClient({
        relayHeartbeatIntervalMs: 15_000,
        relayHeartbeatMaxMisses: 2,
      });
      await client.connect();
      sockets[0].open();
      await flushAsync();
      // Up for a while, the relay answering every heartbeat.
      for (let beat = 0; beat < 4; beat += 1) {
        await jest.advanceTimersByTimeAsync(15_000);
        sockets[0].emit("pong");
      }
      const pingsBefore = sockets[0].pingCalls;

      await sleep(10 * 60_000);
      expect(sockets[0].pingCalls).toBe(pingsBefore + 1);
      expect(sockets[0].terminateCalls).toBe(0);

      // The 5 s the relay has to answer, and the turn in which the verdict falls.
      await jest.advanceTimersByTimeAsync(5000 + 100);
      expect(sockets[0].terminateCalls).toBe(1);
      expect(logger.warn).toHaveBeenCalledWith(
        "Relay did not answer the link check, terminating socket",
      );

      await jest.advanceTimersByTimeAsync(1000);
      expect(sockets).toHaveLength(2);
    });

    it("keeps a link whose relay answers the check", async () => {
      const { client, sockets } = createClient();
      await client.connect();
      sockets[0].open();
      await flushAsync();

      await sleep(10 * 60_000);
      sockets[0].emit("pong");
      await jest.advanceTimersByTimeAsync(10_000);

      expect(sockets[0].terminateCalls).toBe(0);
      expect(client.isConnected()).toBe(true);
    });

    it("tries at once instead of waiting out a long wait", async () => {
      const context = createClient();
      const { client, sockets } = context;
      await client.connect();
      // Six failed links in a row: the next attempt is 60 s away.
      for (let round = 0; round < 6; round += 1) {
        sockets[sockets.length - 1].open();
        await flushAsync();
        const before = sockets.length;
        sockets[before - 1].close(1011, "gone");
        while (sockets.length === before) {
          await jest.advanceTimersByTimeAsync(100);
        }
      }
      sockets[sockets.length - 1].close(1011, "gone");
      const before = sockets.length;
      await jest.advanceTimersByTimeAsync(1000);
      expect(sockets).toHaveLength(before);

      await sleep(60_000);

      expect(sockets).toHaveLength(before + 1);
    });

    it("does nothing after a disconnect", async () => {
      const { client, sockets } = createClient();
      await client.connect();
      sockets[0].open();
      await flushAsync();
      await client.disconnect();

      await sleep(10 * 60_000);
      await jest.advanceTimersByTimeAsync(60_000);

      expect(sockets).toHaveLength(1);
      expect(sockets[0].terminateCalls).toBe(0);
    });
  });

  describe("when the network changes", () => {
    const address = (value: string) => ({ address: value, family: "IPv4", internal: false });
    const wifi = { en0: [address("192.168.1.20")] };
    const hotspot = { en0: [address("172.20.10.4")] };

    /** A client whose network the test switches. */
    const createClientOnNetwork = (deps: Record<string, unknown> = {}) => {
      const network = { current: wifi as Record<string, unknown[]> };
      const context = createClient({
        networkInterfacesFn: () => network.current,
        ...deps,
      });
      return { ...context, network };
    };

    it("checks a link that looks open within 5 s and ends it when the relay does not answer", async () => {
      const { client, sockets, logger, network } = createClientOnNetwork();
      await client.connect();
      sockets[0].open();
      await flushAsync();
      await jest.advanceTimersByTimeAsync(5000);
      expect(sockets[0].pingCalls).toBe(0);

      network.current = hotspot;
      await jest.advanceTimersByTimeAsync(5000);
      expect(sockets[0].pingCalls).toBe(1);
      expect(logger.info).toHaveBeenCalledWith(
        "[RelayClient] The network changed: checking the relay link",
      );

      await jest.advanceTimersByTimeAsync(5000 + 100);
      expect(sockets[0].terminateCalls).toBe(1);
      expect(logger.warn).toHaveBeenCalledWith(
        "Relay did not answer the link check, terminating socket",
      );

      await jest.advanceTimersByTimeAsync(1000);
      expect(sockets).toHaveLength(2);
    });

    it("keeps a link whose relay answers the check", async () => {
      const { client, sockets, network } = createClientOnNetwork();
      await client.connect();
      sockets[0].open();
      await flushAsync();

      // A cable is plugged in next to the Wi-Fi: the link over Wi-Fi lives on.
      network.current = { ...wifi, en7: [address("10.0.0.5")] };
      await jest.advanceTimersByTimeAsync(5000);
      expect(sockets[0].pingCalls).toBe(1);
      sockets[0].emit("pong");
      await jest.advanceTimersByTimeAsync(9000);

      expect(sockets[0].terminateCalls).toBe(0);
      expect(client.isConnected()).toBe(true);
    });

    it("checks once per change, not on every tick", async () => {
      const { client, sockets, network } = createClientOnNetwork();
      await client.connect();
      sockets[0].open();
      await flushAsync();

      network.current = hotspot;
      await jest.advanceTimersByTimeAsync(5000);
      sockets[0].emit("pong");
      await jest.advanceTimersByTimeAsync(5000);

      expect(sockets[0].pingCalls).toBe(1);
    });

    it("leaves the link alone while the network stays the same", async () => {
      const { client, sockets, network } = createClientOnNetwork();
      await client.connect();
      sockets[0].open();
      await flushAsync();

      // Addresses that come and go without a network change.
      network.current = {
        ...wifi,
        awdl0: [{ address: "fe80::a4b3:c2ff:fed1:e0f9", family: "IPv6", internal: false }],
      };
      await jest.advanceTimersByTimeAsync(10_000);

      expect(sockets[0].pingCalls).toBe(0);
    });

    it("tries at once instead of waiting out a long wait", async () => {
      const { client, sockets, network } = createClientOnNetwork();
      network.current = {};
      await client.connect();
      // Six failed links in a row: the next attempt is 60 s away.
      for (let round = 0; round < 6; round += 1) {
        sockets[sockets.length - 1].open();
        await flushAsync();
        const before = sockets.length;
        sockets[before - 1].close(1011, "gone");
        while (sockets.length === before) {
          await jest.advanceTimersByTimeAsync(100);
        }
      }
      sockets[sockets.length - 1].close(1011, "gone");
      const before = sockets.length;
      await jest.advanceTimersByTimeAsync(5000);
      expect(sockets).toHaveLength(before);

      network.current = wifi;
      await jest.advanceTimersByTimeAsync(5000);

      expect(sockets).toHaveLength(before + 1);
    });

    it("does not try at once when the last network went away", async () => {
      const { client, sockets, network } = createClientOnNetwork();
      await client.connect();
      for (let round = 0; round < 6; round += 1) {
        sockets[sockets.length - 1].open();
        await flushAsync();
        const before = sockets.length;
        sockets[before - 1].close(1011, "gone");
        while (sockets.length === before) {
          await jest.advanceTimersByTimeAsync(100);
        }
      }
      sockets[sockets.length - 1].close(1011, "gone");
      const before = sockets.length;

      network.current = {};
      await jest.advanceTimersByTimeAsync(10_000);

      expect(sockets).toHaveLength(before);
    });

    it("survives a system that cannot list its interfaces", async () => {
      const { client, sockets } = createClient({
        networkInterfacesFn: () => {
          throw new Error("uv_interface_addresses failed");
        },
      });
      await client.connect();
      sockets[0].open();
      await flushAsync();

      await jest.advanceTimersByTimeAsync(20_000);

      expect(client.isConnected()).toBe(true);
      expect(sockets[0].terminateCalls).toBe(0);
    });

    it("does nothing after a disconnect", async () => {
      const { client, sockets, network } = createClientOnNetwork();
      await client.connect();
      sockets[0].open();
      await flushAsync();
      await client.disconnect();

      network.current = hotspot;
      await jest.advanceTimersByTimeAsync(60_000);

      expect(sockets).toHaveLength(1);
      expect(sockets[0].pingCalls).toBe(0);
    });
  });
});
