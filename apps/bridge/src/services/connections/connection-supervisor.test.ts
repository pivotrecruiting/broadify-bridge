import { ReconnectScheduler } from "../shared/backoff.js";
import {
  ConnectionSupervisor,
  RETRY_BASE_DELAY_MS,
  RETRY_MAX_DELAY_MS,
  type ConnectionSupervisorEventT,
  type ConnectionSupervisorSnapshotT,
} from "./connection-supervisor.js";

type ConfigT = { target: string };

const config: ConfigT = { target: "device-a" };

type OptionsT = {
  keepTryingAfterManualFailure?: (config: ConfigT) => Promise<boolean>;
  canAttempt?: (config: ConfigT) => boolean | Promise<boolean>;
  selfHealGraceMs?: number;
  stableAfterMs?: number;
};

const createSupervisor = (options: OptionsT = {}) => {
  const calls: string[] = [];
  const snapshots: ConnectionSupervisorSnapshotT<ConfigT>[] = [];
  const events: ConnectionSupervisorEventT[] = [];
  const driver = {
    open: jest.fn(async (_config: ConfigT, mode: string) => {
      calls.push(`open:${mode}`);
    }),
    close: jest.fn(async () => {
      calls.push("close");
    }),
    release: jest.fn(async () => {
      calls.push("release");
    }),
  };
  const supervisor = new ConnectionSupervisor<ConfigT>({
    driver,
    onChange: (snapshot) => snapshots.push(snapshot),
    onEvent: (event) => events.push(event),
    errorCode: (error) =>
      error instanceof Error && "code" in error
        ? String((error as Error & { code: unknown }).code)
        : null,
    createScheduler: () =>
      new ReconnectScheduler({
        baseMs: RETRY_BASE_DELAY_MS,
        maxMs: RETRY_MAX_DELAY_MS,
        jitterRatio: 0,
        setTimeoutFn: setTimeout,
        clearTimeoutFn: clearTimeout,
        now: () => Date.now(),
      }),
    now: () => Date.now(),
    setTimeoutFn: setTimeout,
    clearTimeoutFn: clearTimeout,
    ...options,
  });
  const phases = () => snapshots.map((snapshot) => snapshot.phase);
  return { supervisor, driver, calls, snapshots, events, phases };
};

describe("ConnectionSupervisor", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(1_000_000);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("starts off: nothing desired, nothing scheduled", () => {
    const { supervisor } = createSupervisor();

    expect(supervisor.getSnapshot()).toMatchObject({
      desired: false,
      phase: "off",
      config: null,
      attempt: 0,
      nextAttemptAt: null,
      lastError: null,
    });
    expect(supervisor.isSupervising()).toBe(false);
  });

  describe("manual connect", () => {
    it("goes through connecting to connected and is desired", async () => {
      const { supervisor, phases, calls } = createSupervisor();

      await supervisor.connect(config, "manual");

      expect(calls).toEqual(["open:manual"]);
      expect(phases()).toEqual(["connecting", "connected"]);
      expect(supervisor.getSnapshot()).toMatchObject({
        desired: true,
        phase: "connected",
        config,
        attempt: 0,
        lastError: null,
      });
      expect(supervisor.getSnapshot().stats).toMatchObject({ connects: 1, drops: 0 });
    });

    it("rejects, is off and keeps the reason when nothing says to keep trying", async () => {
      const { supervisor, driver } = createSupervisor();
      driver.open.mockRejectedValue(Object.assign(new Error("typo"), { code: "DEVICE_UNREACHABLE" }));

      await expect(supervisor.connect(config, "manual")).rejects.toThrow("typo");
      await jest.advanceTimersByTimeAsync(120_000);

      expect(driver.open).toHaveBeenCalledTimes(1);
      expect(supervisor.getSnapshot()).toMatchObject({
        desired: false,
        phase: "off",
        config: null,
        lastError: { code: "DEVICE_UNREACHABLE", message: "typo" },
      });
      expect(supervisor.isSupervising()).toBe(false);
    });

    it("rejects and keeps trying a target that worked before", async () => {
      const { supervisor, driver } = createSupervisor({
        keepTryingAfterManualFailure: async () => true,
      });
      driver.open
        .mockRejectedValueOnce(new Error("switched off"))
        .mockResolvedValueOnce(undefined);

      await expect(supervisor.connect(config, "manual")).rejects.toThrow("switched off");

      expect(supervisor.getSnapshot()).toMatchObject({
        desired: true,
        phase: "waiting",
        attempt: 1,
        nextAttemptAt: Date.now() + 1000,
        lastError: { message: "switched off" },
      });

      await jest.advanceTimersByTimeAsync(1000);

      expect(driver.open.mock.calls.map(([, mode]) => mode)).toEqual(["manual", "background"]);
      expect(supervisor.getSnapshot()).toMatchObject({
        phase: "connected",
        attempt: 0,
        lastError: null,
      });
    });

    it("rejects with the connect error when the rule for a failure throws", async () => {
      const { supervisor, driver } = createSupervisor({
        keepTryingAfterManualFailure: async () => {
          throw new Error("disk gone");
        },
      });
      driver.open.mockRejectedValue(new Error("switched off"));

      await expect(supervisor.connect(config, "manual")).rejects.toThrow("switched off");

      expect(supervisor.getSnapshot()).toMatchObject({ desired: false, phase: "off" });
    });

    it("a disconnect while the rule for a failure is pending wins", async () => {
      let answer: (keep: boolean) => void = () => {};
      const { supervisor, driver } = createSupervisor({
        keepTryingAfterManualFailure: () =>
          new Promise<boolean>((resolve) => {
            answer = resolve;
          }),
      });
      driver.open.mockRejectedValue(new Error("switched off"));
      const connecting = supervisor.connect(config, "manual").catch(() => undefined);
      await jest.advanceTimersByTimeAsync(0);

      await supervisor.disconnect();
      answer(true);
      await connecting;
      await jest.advanceTimersByTimeAsync(120_000);

      expect(driver.open).toHaveBeenCalledTimes(1);
      expect(supervisor.getSnapshot()).toMatchObject({
        desired: false,
        phase: "off",
        lastError: null,
      });
    });
  });

  describe("restore", () => {
    it("never rejects and never gives up: it waits and tries again without an end", async () => {
      const { supervisor, driver } = createSupervisor();
      driver.open.mockRejectedValue(new Error("no device"));

      await expect(supervisor.connect(config, "restore")).resolves.toBeUndefined();
      // 1, 2, 4, 8, 16 s, then every 30 s.
      await jest.advanceTimersByTimeAsync(1000 + 2000 + 4000 + 8000 + 16000);
      expect(driver.open).toHaveBeenCalledTimes(6);

      await jest.advanceTimersByTimeAsync(30_000 * 10);

      expect(driver.open).toHaveBeenCalledTimes(16);
      expect(driver.close).not.toHaveBeenCalled();
      expect(supervisor.getSnapshot()).toMatchObject({
        desired: true,
        phase: "waiting",
        attempt: 16,
        lastError: { message: "no device" },
      });
    });

    it("reports connecting during an attempt and waiting between attempts", async () => {
      let fail: (error: Error) => void = () => {};
      const { supervisor, driver, phases } = createSupervisor();
      driver.open.mockImplementation(
        () =>
          new Promise<void>((_resolve, reject) => {
            fail = reject;
          }),
      );

      void supervisor.connect(config, "restore");
      await jest.advanceTimersByTimeAsync(0);
      expect(supervisor.getSnapshot()).toMatchObject({ phase: "connecting", nextAttemptAt: null });

      fail(new Error("no device"));
      await jest.advanceTimersByTimeAsync(0);
      expect(supervisor.getSnapshot()).toMatchObject({
        phase: "waiting",
        attempt: 1,
        nextAttemptAt: Date.now() + 1000,
      });

      await jest.advanceTimersByTimeAsync(1000);
      expect(phases()).toEqual(["connecting", "waiting", "connecting"]);
    });

    it("connects when the device appears, however late", async () => {
      const { supervisor, driver } = createSupervisor();
      driver.open.mockRejectedValue(new Error("no device"));
      await supervisor.connect(config, "restore");
      await jest.advanceTimersByTimeAsync(10 * 60_000);

      driver.open.mockResolvedValue(undefined);
      await jest.advanceTimersByTimeAsync(30_000);

      expect(supervisor.getSnapshot()).toMatchObject({
        phase: "connected",
        attempt: 0,
        lastError: null,
        nextAttemptAt: null,
      });
      const opens = driver.open.mock.calls.length;
      await jest.advanceTimersByTimeAsync(10 * 60_000);
      expect(driver.open).toHaveBeenCalledTimes(opens);
    });
  });

  describe("a lost session", () => {
    it("is released, waits and is opened again", async () => {
      const { supervisor, calls } = createSupervisor();
      await supervisor.connect(config, "manual");

      supervisor.sessionLost(new Error("cable pulled"));

      expect(calls).toEqual(["open:manual", "release"]);
      expect(supervisor.getSnapshot()).toMatchObject({
        desired: true,
        phase: "waiting",
        attempt: 0,
        nextAttemptAt: Date.now() + 1000,
        lastError: { message: "cable pulled" },
      });

      await jest.advanceTimersByTimeAsync(1000);

      expect(calls).toEqual(["open:manual", "release", "open:background"]);
      expect(supervisor.getSnapshot()).toMatchObject({ phase: "connected", lastError: null });
    });

    it("counts the drop and the recovery and reports both", async () => {
      const { supervisor, driver, events } = createSupervisor();
      await supervisor.connect(config, "manual");
      driver.open
        .mockRejectedValueOnce(new Error("still gone"))
        .mockResolvedValueOnce(undefined);

      supervisor.sessionLost(new Error("cable pulled"));
      await jest.advanceTimersByTimeAsync(1000 + 2000);

      expect(events).toEqual([
        { kind: "drop", error: "cable pulled" },
        { kind: "recovery", downMs: 3000, failedAttempts: 1 },
      ]);
      expect(supervisor.getSnapshot().stats).toMatchObject({
        connects: 2,
        drops: 1,
        recoveries: 1,
        failedAttempts: 1,
        lastRecoveryMs: 3000,
      });
    });

    it("starts with the shortest wait again after a recovery", async () => {
      const { supervisor, driver } = createSupervisor();
      await supervisor.connect(config, "manual");
      driver.open
        .mockRejectedValueOnce(new Error("gone"))
        .mockRejectedValueOnce(new Error("gone"))
        .mockResolvedValue(undefined);
      supervisor.sessionLost();
      await jest.advanceTimersByTimeAsync(1000 + 2000 + 4000);
      expect(supervisor.getSnapshot().phase).toBe("connected");

      supervisor.sessionLost();

      expect(supervisor.getSnapshot()).toMatchObject({
        phase: "waiting",
        attempt: 0,
        nextAttemptAt: Date.now() + 1000,
      });
    });

    it("is ignored when the connection is not connected", async () => {
      const { supervisor, driver } = createSupervisor();
      driver.open.mockRejectedValue(new Error("no device"));
      await supervisor.connect(config, "restore");
      const before = supervisor.getSnapshot();

      supervisor.sessionLost(new Error("again"));

      expect(driver.release).not.toHaveBeenCalled();
      expect(supervisor.getSnapshot()).toEqual(before);
    });

    it("is not reconnected after a disconnect", async () => {
      const { supervisor, driver } = createSupervisor();
      await supervisor.connect(config, "manual");
      await supervisor.disconnect();

      supervisor.sessionLost();
      await jest.advanceTimersByTimeAsync(120_000);

      expect(driver.open).toHaveBeenCalledTimes(1);
      expect(driver.release).not.toHaveBeenCalled();
    });
  });

  describe("a session that does not last", () => {
    /** Loses the session 500 ms after each connect and waits for the next one. */
    const flap = async (
      supervisor: ConnectionSupervisor<ConfigT>,
      rounds: number
    ): Promise<number[]> => {
      const waits: number[] = [];
      for (let round = 0; round < rounds; round += 1) {
        await jest.advanceTimersByTimeAsync(500);
        supervisor.sessionLost(new Error("thrown out"));
        const wait = (supervisor.getSnapshot().nextAttemptAt ?? 0) - Date.now();
        waits.push(wait);
        await jest.advanceTimersByTimeAsync(wait);
        expect(supervisor.getSnapshot().phase).toBe("connected");
      }
      return waits;
    };

    it("is tried again with a growing wait while each session is lost before it counts as stable", async () => {
      const { supervisor, driver } = createSupervisor({ stableAfterMs: 10_000 });
      await supervisor.connect(config, "manual");

      // Every open works and the session is lost 500 ms later: a device that
      // throws the bridge out again, a helper that crashes at its start.
      const waits = await flap(supervisor, 7);

      expect(waits).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
      expect(driver.open).toHaveBeenCalledTimes(8);
    });

    it("starts with the shortest wait again once a session lasted", async () => {
      const { supervisor } = createSupervisor({ stableAfterMs: 10_000 });
      await supervisor.connect(config, "manual");
      expect(await flap(supervisor, 3)).toEqual([1000, 2000, 4000]);

      await jest.advanceTimersByTimeAsync(10_000);
      supervisor.sessionLost();

      expect(supervisor.getSnapshot()).toMatchObject({
        phase: "waiting",
        nextAttemptAt: Date.now() + 1000,
      });
    });

    it("counts a session that recovers by itself from its connect, not from its recovery", async () => {
      const { supervisor } = createSupervisor({
        stableAfterMs: 10_000,
        selfHealGraceMs: 5000,
      });
      await supervisor.connect(config, "manual");
      expect(await flap(supervisor, 1)).toEqual([1000]);

      // Lost again after 500 ms, this time through the grace time.
      await jest.advanceTimersByTimeAsync(500);
      supervisor.sessionImpaired(new Error("link down"));
      await jest.advanceTimersByTimeAsync(5000);

      expect(supervisor.getSnapshot()).toMatchObject({
        phase: "waiting",
        nextAttemptAt: Date.now() + 2000,
      });
    });

    it("an adopted session and a new connect start fresh", async () => {
      const { supervisor } = createSupervisor({ stableAfterMs: 10_000 });
      await supervisor.connect(config, "manual");
      await flap(supervisor, 3);

      supervisor.adopt({ target: "device-b" });
      await jest.advanceTimersByTimeAsync(500);
      supervisor.sessionLost();

      expect(supervisor.getSnapshot().nextAttemptAt).toBe(Date.now() + 1000);
    });

    it("without the rule every lost session starts with the shortest wait", async () => {
      const { supervisor } = createSupervisor();
      await supervisor.connect(config, "manual");
      for (let round = 0; round < 3; round += 1) {
        await jest.advanceTimersByTimeAsync(500);
        supervisor.sessionLost();
        expect(supervisor.getSnapshot().nextAttemptAt).toBe(Date.now() + 1000);
        await jest.advanceTimersByTimeAsync(1000);
      }
    });
  });

  describe("a session that recovers by itself", () => {
    it("is left alone for the grace time and is connected again when it reports back", async () => {
      const { supervisor, driver, events } = createSupervisor({ selfHealGraceMs: 30_000 });
      await supervisor.connect(config, "manual");

      supervisor.sessionImpaired(new Error("link lost"));
      expect(supervisor.getSnapshot()).toMatchObject({
        desired: true,
        phase: "connecting",
        lastError: { message: "link lost" },
      });

      await jest.advanceTimersByTimeAsync(5000);
      supervisor.sessionRestored();
      await jest.advanceTimersByTimeAsync(60_000);

      expect(driver.release).not.toHaveBeenCalled();
      expect(driver.open).toHaveBeenCalledTimes(1);
      expect(supervisor.getSnapshot()).toMatchObject({ phase: "connected", lastError: null });
      expect(events).toEqual([
        { kind: "drop", error: "link lost" },
        { kind: "recovery", downMs: 5000, failedAttempts: 0 },
      ]);
    });

    it("is taken over after the grace time, counting one drop", async () => {
      const { supervisor, calls, events } = createSupervisor({ selfHealGraceMs: 30_000 });
      await supervisor.connect(config, "manual");

      supervisor.sessionImpaired(new Error("link lost"));
      await jest.advanceTimersByTimeAsync(29_999);
      expect(calls).toEqual(["open:manual"]);

      await jest.advanceTimersByTimeAsync(1);
      expect(calls).toEqual(["open:manual", "release"]);
      expect(supervisor.getSnapshot().phase).toBe("waiting");

      await jest.advanceTimersByTimeAsync(1000);
      expect(calls).toEqual(["open:manual", "release", "open:background"]);
      expect(events.filter((event) => event.kind === "drop")).toHaveLength(1);
    });

    it("is taken over at once when it reports the loss itself", async () => {
      const { supervisor, calls, events } = createSupervisor({ selfHealGraceMs: 30_000 });
      await supervisor.connect(config, "manual");
      supervisor.sessionImpaired(new Error("link lost"));

      supervisor.sessionLost(new Error("gave up"));

      expect(calls).toEqual(["open:manual", "release"]);
      expect(supervisor.getSnapshot()).toMatchObject({
        phase: "waiting",
        lastError: { message: "gave up" },
      });
      expect(events.filter((event) => event.kind === "drop")).toHaveLength(1);
    });

    it("is treated as lost at once without a grace time", async () => {
      const { supervisor, calls } = createSupervisor();
      await supervisor.connect(config, "manual");

      supervisor.sessionImpaired();

      expect(calls).toEqual(["open:manual", "release"]);
      expect(supervisor.getSnapshot().phase).toBe("waiting");
    });
  });

  describe("the cheap check before an attempt", () => {
    it("skips the attempt while it says no, and the connection keeps waiting", async () => {
      let present = false;
      const { supervisor, driver } = createSupervisor({ canAttempt: () => present });

      await supervisor.connect(config, "restore");
      await jest.advanceTimersByTimeAsync(5 * 60_000);

      expect(driver.open).not.toHaveBeenCalled();
      expect(supervisor.getSnapshot()).toMatchObject({
        desired: true,
        phase: "waiting",
        attempt: 0,
      });

      present = true;
      await jest.advanceTimersByTimeAsync(30_000);

      expect(driver.open).toHaveBeenCalledTimes(1);
      expect(supervisor.getSnapshot().phase).toBe("connected");
    });

    it("does not stop the supervisor when it throws: the attempt is made", async () => {
      const { supervisor, driver } = createSupervisor({
        canAttempt: () => {
          throw new Error("device list broken");
        },
      });

      await supervisor.connect(config, "restore");

      expect(driver.open).toHaveBeenCalledTimes(1);
    });

    it("is not asked for a manual connect", async () => {
      const canAttempt = jest.fn(() => false);
      const { supervisor, driver } = createSupervisor({ canAttempt });

      await supervisor.connect(config, "manual");

      expect(canAttempt).not.toHaveBeenCalled();
      expect(driver.open).toHaveBeenCalledTimes(1);
    });
  });

  describe("wake", () => {
    it("tries at once instead of at the scheduled time", async () => {
      const { supervisor, driver } = createSupervisor();
      driver.open.mockRejectedValue(new Error("no device"));
      await supervisor.connect(config, "restore");
      await jest.advanceTimersByTimeAsync(5 * 60_000);
      const opens = driver.open.mock.calls.length;
      driver.open.mockResolvedValue(undefined);

      supervisor.wake();
      await jest.advanceTimersByTimeAsync(0);

      expect(driver.open).toHaveBeenCalledTimes(opens + 1);
      expect(supervisor.getSnapshot().phase).toBe("connected");
    });

    it("does nothing while connected, connecting or off", async () => {
      const { supervisor, driver } = createSupervisor();
      supervisor.wake();
      await supervisor.connect(config, "manual");
      supervisor.wake();
      await jest.advanceTimersByTimeAsync(0);

      expect(driver.open).toHaveBeenCalledTimes(1);
    });
  });

  describe("a session that was opened outside", () => {
    it("is desired and connected once it was adopted, without an open", () => {
      const { supervisor, driver } = createSupervisor();

      supervisor.adopt(config);

      expect(driver.open).not.toHaveBeenCalled();
      expect(supervisor.getSnapshot()).toMatchObject({
        desired: true,
        phase: "connected",
        config,
        attempt: 0,
        lastError: null,
      });
      expect(supervisor.getSnapshot().stats).toMatchObject({ connects: 1 });
    });

    it("is recovered like any other when it is lost", async () => {
      const { supervisor, calls, events } = createSupervisor();
      supervisor.adopt(config);

      supervisor.sessionLost(new Error("helper exited"));
      await jest.advanceTimersByTimeAsync(1000);

      expect(calls).toEqual(["release", "open:background"]);
      expect(supervisor.getSnapshot().phase).toBe("connected");
      expect(events.map((event) => event.kind)).toEqual(["drop", "recovery"]);
    });

    it("replaces whatever was desired before", async () => {
      const { supervisor, driver } = createSupervisor();
      driver.open.mockRejectedValue(new Error("no device"));
      await supervisor.connect(config, "restore");

      supervisor.adopt({ target: "device-b" });
      await jest.advanceTimersByTimeAsync(120_000);

      expect(driver.open).toHaveBeenCalledTimes(1);
      expect(supervisor.getSnapshot()).toMatchObject({
        phase: "connected",
        config: { target: "device-b" },
      });
    });
  });

  describe("recover", () => {
    it("keeps the config desired and waits before its first attempt", async () => {
      const { supervisor, driver } = createSupervisor();

      supervisor.recover(config, new Error("no device at start"));

      expect(driver.open).not.toHaveBeenCalled();
      expect(supervisor.getSnapshot()).toMatchObject({
        desired: true,
        phase: "waiting",
        attempt: 0,
        nextAttemptAt: Date.now() + 1000,
        lastError: { message: "no device at start" },
      });

      await jest.advanceTimersByTimeAsync(1000);

      expect(driver.open).toHaveBeenCalledTimes(1);
      expect(supervisor.getSnapshot().phase).toBe("connected");
    });

    it("counts no drop: nothing was connected", () => {
      const { supervisor, events } = createSupervisor();

      supervisor.recover(config);

      expect(events).toEqual([]);
      expect(supervisor.getSnapshot().stats).toMatchObject({ drops: 0, downSince: null });
    });
  });

  describe("disconnect and shutdown", () => {
    it("a disconnect ends the desire, stops the retries and closes", async () => {
      const { supervisor, driver, calls } = createSupervisor();
      driver.open.mockRejectedValue(new Error("no device"));
      await supervisor.connect(config, "restore");

      await supervisor.disconnect();
      await jest.advanceTimersByTimeAsync(120_000);

      expect(driver.open).toHaveBeenCalledTimes(1);
      expect(calls.at(-1)).toBe("close");
      expect(supervisor.getSnapshot()).toMatchObject({
        desired: false,
        phase: "off",
        config: null,
        attempt: 0,
        nextAttemptAt: null,
        lastError: null,
      });
    });

    it("a disconnect of a working connection counts no drop", async () => {
      const { supervisor, events } = createSupervisor();
      await supervisor.connect(config, "manual");

      await supervisor.disconnect();

      expect(events).toEqual([]);
      expect(supervisor.getSnapshot().stats).toMatchObject({ drops: 0, downSince: null });
    });

    it("a shutdown stops everything and reconnects nothing", async () => {
      const { supervisor, driver } = createSupervisor();
      await supervisor.connect(config, "manual");

      supervisor.beginShutdown();
      supervisor.sessionLost();
      await jest.advanceTimersByTimeAsync(120_000);

      expect(driver.open).toHaveBeenCalledTimes(1);
      expect(driver.release).not.toHaveBeenCalled();
      expect(supervisor.isSupervising()).toBe(false);
    });
  });

  describe("a newer connect", () => {
    it("makes a late failure of the older attempt harmless", async () => {
      let rejectOld: (error: Error) => void = () => {};
      const { supervisor, driver } = createSupervisor();
      driver.open.mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectOld = reject;
          }),
      );
      const older = supervisor.connect(config, "restore");
      await jest.advanceTimersByTimeAsync(0);

      await supervisor.connect({ target: "device-b" }, "manual");
      rejectOld(new Error("stale failure"));
      await older;
      await jest.advanceTimersByTimeAsync(120_000);

      expect(driver.open).toHaveBeenCalledTimes(2);
      expect(supervisor.getSnapshot()).toMatchObject({
        phase: "connected",
        config: { target: "device-b" },
        lastError: null,
      });
    });

    it("replaces a target that is being waited for", async () => {
      const { supervisor, driver } = createSupervisor();
      driver.open.mockRejectedValueOnce(new Error("no device"));
      await supervisor.connect(config, "restore");

      await supervisor.connect({ target: "device-b" }, "manual");
      await jest.advanceTimersByTimeAsync(120_000);

      expect(driver.open).toHaveBeenCalledTimes(2);
      expect(supervisor.getSnapshot()).toMatchObject({
        phase: "connected",
        config: { target: "device-b" },
      });
    });
  });
});
