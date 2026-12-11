import type { EngineConnectConfig } from "./engine-adapter-interface.js";
import type { EngineReconnectInfoT, EngineStatusT } from "../engine-types.js";
import {
  ACTIVE_RETRY_ATTEMPTS,
  EngineConnectionSupervisor,
  PROBE_INTERVAL_MS,
  RECONNECT_BASE_DELAY_MS,
  SELF_HEAL_GRACE_MS,
} from "./engine-connection-supervisor.js";
import { ReconnectScheduler } from "../shared/backoff.js";

const config: EngineConnectConfig = {
  type: "atem",
  transport: "usb",
  ip: "",
  port: 0,
};

/** The active phase from its first scheduled retry to its last: 1, 2, 4, 8, 16 s. */
const ACTIVE_PHASE_MS = 1000 + 2000 + 4000 + 8000 + 16000;

const createSupervisor = (
  keepTryingAfterManualFailure?: (config: EngineConnectConfig) => Promise<boolean>,
) => {
  let status: EngineStatusT = "disconnected";
  const events: string[] = [];
  const reconnectInfos: Array<EngineReconnectInfoT | null> = [];
  const driver = {
    open: jest.fn(async () => {
      events.push("open");
      status = "connected";
    }),
    close: jest.fn(async () => {
      events.push("close");
      status = "disconnected";
    }),
    release: jest.fn(async () => {
      events.push("release");
    }),
  };
  const supervisor = new EngineConnectionSupervisor({
    driver,
    getStatus: () => status,
    onReconnectStateChange: (info) => reconnectInfos.push(info),
    keepTryingAfterManualFailure,
    createScheduler: (kind) =>
      new ReconnectScheduler({
        baseMs: kind === "probe" ? PROBE_INTERVAL_MS : RECONNECT_BASE_DELAY_MS,
        maxMs: kind === "probe" ? PROBE_INTERVAL_MS : 30_000,
        jitterRatio: 0,
        maxAttempts: kind === "probe" ? undefined : ACTIVE_RETRY_ATTEMPTS,
        setTimeoutFn: setTimeout,
        clearTimeoutFn: clearTimeout,
        now: () => Date.now(),
        random: () => 0.5,
      }),
    logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    now: () => Date.now(),
    setTimeoutFn: setTimeout,
    clearTimeoutFn: clearTimeout,
  });
  return { supervisor, driver, events, reconnectInfos, setStatus: (next: EngineStatusT) => { status = next; } };
};

describe("EngineConnectionSupervisor", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("reconnects after an unsolicited drop with exponential backoff", async () => {
    const { supervisor, driver, events } = createSupervisor();
    await supervisor.connect(config, "manual");
    driver.open
      .mockImplementationOnce(async () => {
        events.push("open");
        throw new Error("first miss");
      })
      .mockImplementationOnce(async () => {
        events.push("open");
        throw new Error("second miss");
      })
      .mockImplementationOnce(async () => {
        events.push("open");
        throw new Error("third miss");
      })
      .mockImplementationOnce(async () => {
        events.push("open");
      });

    supervisor.handleSessionStatus("connected", "disconnected");

    expect(events).toEqual(["open", "release"]);
    expect(driver.close).not.toHaveBeenCalled();
    await Promise.resolve();
    await jest.advanceTimersByTimeAsync(1001);
    expect(events).toEqual(["open", "release", "open"]);
    await jest.advanceTimersByTimeAsync(2000);
    expect(events).toEqual(["open", "release", "open", "open"]);
    await jest.advanceTimersByTimeAsync(4000);
    expect(events).toEqual(["open", "release", "open", "open", "open"]);
    await jest.advanceTimersByTimeAsync(8000);
    expect(events).toEqual(["open", "release", "open", "open", "open", "open"]);
  });

  it("stays passive during self-heal and takes over after the grace period", async () => {
    const { supervisor, driver, events, setStatus } = createSupervisor();
    await supervisor.connect(config, "manual");

    supervisor.handleSessionStatus("connected", "connecting");
    setStatus("connecting");
    await jest.advanceTimersByTimeAsync(SELF_HEAL_GRACE_MS - 1);
    expect(driver.release).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    expect(events).toEqual(["open", "release"]);
    expect(driver.close).not.toHaveBeenCalled();
  });

  it("manual disconnect cancels a pending retry", async () => {
    const { supervisor, driver } = createSupervisor();
    await supervisor.connect(config, "manual");
    driver.open.mockRejectedValueOnce(new Error("miss"));
    supervisor.handleSessionStatus("connected", "disconnected");

    await supervisor.disconnect();
    await jest.advanceTimersByTimeAsync(1000);

    expect(driver.open).toHaveBeenCalledTimes(1);
  });

  it("beginShutdown suppresses reconnects on later drops", async () => {
    const { supervisor, driver } = createSupervisor();
    await supervisor.connect(config, "manual");
    supervisor.beginShutdown();

    supervisor.handleSessionStatus("connected", "disconnected");
    await jest.advanceTimersByTimeAsync(1000);

    expect(driver.open).toHaveBeenCalledTimes(1);
  });

  it("a startup connect never gives up: active retries, then a probe every PROBE_INTERVAL_MS", async () => {
    const { supervisor, driver, reconnectInfos } = createSupervisor();
    driver.open.mockRejectedValue(new Error("no switcher"));

    await supervisor.connect(config, "startup");
    await jest.advanceTimersByTimeAsync(ACTIVE_PHASE_MS);

    // The immediate attempt plus the active retries.
    expect(driver.open).toHaveBeenCalledTimes(1 + ACTIVE_RETRY_ATTEMPTS);
    expect(driver.open.mock.calls.map(([, mode]) => mode)).toEqual([
      "retry",
      "retry",
      "retry",
      "retry",
      "retry",
      "retry",
    ]);
    expect(driver.close).not.toHaveBeenCalled();
    expect(supervisor.isSupervising()).toBe(true);
    expect(reconnectInfos.at(-1)).toMatchObject({
      attempt: ACTIVE_RETRY_ATTEMPTS + 1,
      lastError: "no switcher",
      probing: true,
    });

    await jest.advanceTimersByTimeAsync(PROBE_INTERVAL_MS * 3);

    expect(driver.open).toHaveBeenCalledTimes(1 + ACTIVE_RETRY_ATTEMPTS + 3);
    expect(driver.open.mock.calls.at(-1)?.[1]).toBe("probe");
    expect(reconnectInfos.at(-1)).toMatchObject({ probing: true });
  });

  it("reports the active phase as not probing", async () => {
    const { supervisor, driver, reconnectInfos } = createSupervisor();
    driver.open.mockRejectedValue(new Error("no switcher"));

    await supervisor.connect(config, "startup");

    expect(reconnectInfos.at(-1)).toMatchObject({ attempt: 1, probing: false });
  });

  it("a probe that comes up ends the recovery", async () => {
    const { supervisor, driver, reconnectInfos } = createSupervisor();
    driver.open.mockRejectedValue(new Error("no switcher"));
    await supervisor.connect(config, "startup");
    await jest.advanceTimersByTimeAsync(ACTIVE_PHASE_MS);

    driver.open.mockResolvedValue(undefined);
    await jest.advanceTimersByTimeAsync(PROBE_INTERVAL_MS);
    const opens = driver.open.mock.calls.length;
    await jest.advanceTimersByTimeAsync(PROBE_INTERVAL_MS * 3);

    expect(reconnectInfos.at(-1)).toBeNull();
    expect(driver.open).toHaveBeenCalledTimes(opens);
  });

  it("a drop after a recovery starts with the active phase again", async () => {
    const { supervisor, driver, reconnectInfos } = createSupervisor();
    driver.open.mockRejectedValue(new Error("no switcher"));
    await supervisor.connect(config, "startup");
    await jest.advanceTimersByTimeAsync(ACTIVE_PHASE_MS);
    driver.open.mockResolvedValue(undefined);
    await jest.advanceTimersByTimeAsync(PROBE_INTERVAL_MS);

    supervisor.handleSessionStatus("connected", "disconnected");

    expect(reconnectInfos.at(-1)).toMatchObject({ attempt: 1, probing: false });
  });

  it("a session reconnect probes after its active retries", async () => {
    const { supervisor, driver, reconnectInfos } = createSupervisor();
    await supervisor.connect(config, "manual");
    driver.open.mockRejectedValue(new Error("gone"));

    supervisor.handleSessionStatus("connected", "error");
    await jest.advanceTimersByTimeAsync(ACTIVE_PHASE_MS);

    expect(driver.open).toHaveBeenCalledTimes(1 + ACTIVE_RETRY_ATTEMPTS);
    expect(reconnectInfos.at(-1)).toMatchObject({ probing: true, lastError: "gone" });
    expect(driver.close).not.toHaveBeenCalled();
  });

  it("a failed manual connect to an unknown engine is not retried and not supervised", async () => {
    const { supervisor, driver } = createSupervisor(async () => false);
    driver.open.mockRejectedValue(new Error("typo"));

    await expect(supervisor.connect(config, "manual")).rejects.toThrow("typo");
    await jest.advanceTimersByTimeAsync(120_000);

    expect(driver.open).toHaveBeenCalledTimes(1);
    expect(supervisor.isSupervising()).toBe(false);
  });

  it("a failed manual connect without a rule for it is not retried", async () => {
    const { supervisor, driver } = createSupervisor();
    driver.open.mockRejectedValue(new Error("typo"));

    await expect(supervisor.connect(config, "manual")).rejects.toThrow("typo");
    await jest.advanceTimersByTimeAsync(120_000);

    expect(driver.open).toHaveBeenCalledTimes(1);
    expect(supervisor.isSupervising()).toBe(false);
  });

  it("a failed manual connect to the known engine is retried and still rejects", async () => {
    const { supervisor, driver, reconnectInfos } = createSupervisor(async () => true);
    driver.open
      .mockRejectedValueOnce(new Error("switched off"))
      .mockResolvedValueOnce(undefined);

    await expect(supervisor.connect(config, "manual")).rejects.toThrow("switched off");

    expect(supervisor.isSupervising()).toBe(true);
    expect(reconnectInfos.at(-1)).toMatchObject({
      attempt: 1,
      lastError: "switched off",
      probing: false,
    });

    await jest.advanceTimersByTimeAsync(1000);

    expect(driver.open).toHaveBeenCalledTimes(2);
    expect(driver.open.mock.calls[1]?.[1]).toBe("retry");
    expect(reconnectInfos.at(-1)).toBeNull();
  });

  it("rejects with the connect error when the rule for a manual failure throws", async () => {
    const { supervisor, driver } = createSupervisor(async () => {
      throw new Error("disk gone");
    });
    driver.open.mockRejectedValue(new Error("switched off"));

    await expect(supervisor.connect(config, "manual")).rejects.toThrow("switched off");

    expect(supervisor.isSupervising()).toBe(false);
  });

  it("a disconnect while the rule for a manual failure is pending wins", async () => {
    let answer: (keep: boolean) => void = () => {};
    const { supervisor, driver } = createSupervisor(
      () =>
        new Promise<boolean>((resolve) => {
          answer = resolve;
        }),
    );
    driver.open.mockRejectedValue(new Error("switched off"));
    const connecting = supervisor.connect(config, "manual").catch(() => undefined);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    await supervisor.disconnect();
    answer(true);
    await connecting;
    await jest.advanceTimersByTimeAsync(120_000);

    expect(driver.open).toHaveBeenCalledTimes(1);
    expect(supervisor.isSupervising()).toBe(false);
  });

  it("a manual connect during an in-flight startup attempt invalidates it", async () => {
    const { supervisor, driver, reconnectInfos } = createSupervisor();
    let rejectStartup: (error: Error) => void;
    driver.open.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectStartup = reject;
        }),
    );
    const startupConnect = supervisor.connect(config, "startup");
    await Promise.resolve();

    await supervisor.connect({ type: "atem", ip: "10.0.0.10", port: 9910 }, "manual");
    rejectStartup!(new Error("stale startup failure"));
    await startupConnect;
    await jest.advanceTimersByTimeAsync(60_000);

    expect(driver.open).toHaveBeenCalledTimes(2);
    expect(reconnectInfos.at(-1)).toBeNull();
  });

  it("resets backoff after a successful reconnect", async () => {
    const { supervisor, driver, reconnectInfos } = createSupervisor();
    await supervisor.connect(config, "manual");
    driver.open.mockRejectedValueOnce(new Error("miss")).mockResolvedValueOnce(undefined);

    supervisor.handleSessionStatus("connected", "disconnected");
    await jest.advanceTimersByTimeAsync(1000);
    await jest.advanceTimersByTimeAsync(2000);

    expect(reconnectInfos.at(-1)).toBeNull();
  });

  it("ignores disconnected→disconnected", async () => {
    const { supervisor, driver } = createSupervisor();
    await supervisor.connect(config, "manual");

    supervisor.handleSessionStatus("disconnected", "disconnected");
    await jest.advanceTimersByTimeAsync(1000);

    expect(driver.close).not.toHaveBeenCalled();
    expect(driver.release).not.toHaveBeenCalled();
    expect(driver.open).toHaveBeenCalledTimes(1);
  });

  it("supervises from a connect until a disconnect or a shutdown", async () => {
    const { supervisor } = createSupervisor();
    expect(supervisor.isSupervising()).toBe(false);

    await supervisor.connect(config, "manual");
    expect(supervisor.isSupervising()).toBe(true);

    await supervisor.disconnect();
    expect(supervisor.isSupervising()).toBe(false);

    await supervisor.connect(config, "manual");
    supervisor.beginShutdown();
    expect(supervisor.isSupervising()).toBe(false);
  });
});
