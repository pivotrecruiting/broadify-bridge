import { ReconnectScheduler } from "../shared/backoff.js";
import {
  GraphicsOutputSupervisor,
  OUTPUT_STABLE_SESSION_MS,
} from "./graphics-output-supervisor.js";
import type { GraphicsOutputConfigT } from "./graphics-schemas.js";

const createConfig = (): GraphicsOutputConfigT => ({
  version: 1,
  outputKey: "video_sdi",
  targets: { output1Id: "decklink-1-sdi" },
  format: { width: 1920, height: 1080, fps: 50 },
  range: "legal",
  colorspace: "auto",
});

describe("GraphicsOutputSupervisor", () => {
  const createSupervisor = (options: { present?: boolean } = {}) => {
    let present = options.present ?? true;
    let deviceListener:
      | ((change: { moduleName: string; added: string[]; removed: string[]; devices: unknown[] }) => void)
      | null = null;
    const deps = {
      reapply: jest.fn(async (): Promise<void> => undefined),
      subscribeDevices: jest.fn((listener) => {
        deviceListener = listener;
        return () => {
          deviceListener = null;
        };
      }),
      createScheduler: () =>
        new ReconnectScheduler({
          baseMs: 100,
          maxMs: 400,
          jitterRatio: 0,
        }),
      isTargetPresent: jest.fn(() => present),
      publishStatus: jest.fn(),
      logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      now: () => Date.now(),
    };
    return {
      supervisor: new GraphicsOutputSupervisor(deps),
      deps,
      setPresent: (value: boolean) => {
        present = value;
      },
      emitDeviceAdded: (added: string[]) =>
        deviceListener?.({
          moduleName: "decklink",
          added,
          removed: [],
          devices: [],
        }),
      hasDeviceListener: () => deviceListener !== null,
    };
  };

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(3_000_000);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe("an output that could not be restored", () => {
    it("is desired and tried again after the first wait, not at once", async () => {
      const { supervisor, deps } = createSupervisor();
      const config = createConfig();

      supervisor.start({ reason: "init_failed", config });

      expect(deps.reapply).not.toHaveBeenCalled();
      expect(supervisor.getState()).toMatchObject({
        active: true,
        reason: "init_failed",
        attempt: 0,
        nextRetryAt: Date.now() + 100,
        config,
      });

      await jest.advanceTimersByTimeAsync(100);

      expect(deps.reapply).toHaveBeenCalledWith(config);
      expect(supervisor.getState()).toMatchObject({ active: false, config: null });
    });

    it("keeps trying without an end while the device is there and the output fails", async () => {
      const { supervisor, deps } = createSupervisor();
      deps.reapply.mockRejectedValue(new Error("device is held by another application"));

      supervisor.start({ reason: "init_failed", config: createConfig() });
      // 100, 200, 400 ms, then every 400 ms.
      await jest.advanceTimersByTimeAsync(100 + 200 + 400 + 400 * 20);

      expect(deps.reapply).toHaveBeenCalledTimes(23);
      expect(supervisor.getState()).toMatchObject({ active: true, attempt: 23 });
    });

    it("attempts nothing while the device is not there, and stays desired", async () => {
      const { supervisor, deps } = createSupervisor({ present: false });

      supervisor.start({ reason: "init_failed", config: createConfig() });
      await jest.advanceTimersByTimeAsync(60_000);

      expect(deps.reapply).not.toHaveBeenCalled();
      expect(supervisor.getState()).toMatchObject({ active: true, attempt: 0 });
    });

    it("says once that a retry is scheduled while the device stays away", async () => {
      const { supervisor, deps } = createSupervisor({ present: false });

      supervisor.start({ reason: "init_failed", config: createConfig() });
      await jest.advanceTimersByTimeAsync(60_000);

      expect(deps.publishStatus.mock.calls).toEqual([["output_recovery_scheduled"]]);
    });

    it("brings the output up at once when its device appears", async () => {
      const { supervisor, deps, setPresent, emitDeviceAdded } = createSupervisor({
        present: false,
      });
      supervisor.start({ reason: "init_failed", config: createConfig() });
      await jest.advanceTimersByTimeAsync(350);
      expect(deps.reapply).not.toHaveBeenCalled();

      setPresent(true);
      emitDeviceAdded(["decklink-1-sdi"]);
      await jest.advanceTimersByTimeAsync(0);

      expect(deps.reapply).toHaveBeenCalledTimes(1);
      expect(supervisor.getState()).toMatchObject({ active: false });
    });

    it("ignores a device that is not the output's target", async () => {
      const { supervisor, deps, emitDeviceAdded } = createSupervisor({ present: false });
      supervisor.start({ reason: "init_failed", config: createConfig() });

      emitDeviceAdded(["decklink-2-sdi"]);
      await jest.advanceTimersByTimeAsync(0);

      expect(deps.reapply).not.toHaveBeenCalled();
    });

    it("says for every failed attempt that the next one is scheduled, and nothing for the attempt itself", async () => {
      const { supervisor, deps } = createSupervisor();
      deps.reapply
        .mockRejectedValueOnce(new Error("busy"))
        .mockRejectedValueOnce(new Error("busy"))
        .mockResolvedValueOnce(undefined);

      supervisor.start({ reason: "init_failed", config: createConfig() });
      await jest.advanceTimersByTimeAsync(100 + 200 + 400);

      // The first wait and the wait after each of the two failures. That the
      // output is back is announced by whoever applied it.
      expect(deps.publishStatus.mock.calls).toEqual([
        ["output_recovery_scheduled"],
        ["output_recovery_scheduled"],
        ["output_recovery_scheduled"],
      ]);
    });

    it("does not start a second recovery for the same config", async () => {
      const { supervisor, deps } = createSupervisor();
      const config = createConfig();
      deps.reapply.mockRejectedValue(new Error("busy"));
      supervisor.start({ reason: "init_failed", config });
      await jest.advanceTimersByTimeAsync(100 + 200);
      const attempt = supervisor.getState().attempt;

      supervisor.start({ reason: "init_failed", config });

      expect(supervisor.getState().attempt).toBe(attempt);
    });
  });

  describe("an output the operator configured", () => {
    it("is kept up from then on without an attempt of its own", async () => {
      const { supervisor, deps } = createSupervisor();
      const config = createConfig();

      supervisor.adopt(config);
      await jest.advanceTimersByTimeAsync(60_000);

      expect(deps.reapply).not.toHaveBeenCalled();
      expect(deps.publishStatus).not.toHaveBeenCalled();
      expect(supervisor.getState()).toMatchObject({ active: false, config: null });
      expect(supervisor.getConnectionSnapshot()).toMatchObject({
        desired: true,
        phase: "connected",
        config,
      });
    });

    it("is brought back when its helper exits", async () => {
      const { supervisor, deps } = createSupervisor();
      const config = createConfig();
      supervisor.adopt(config);

      supervisor.start({
        reason: "helper_exit",
        config,
        error: new Error("Output helper exited"),
      });

      expect(supervisor.getState()).toMatchObject({
        active: true,
        reason: "helper_exit",
        config,
      });
      expect(supervisor.getConnectionSnapshot()).toMatchObject({
        phase: "waiting",
        lastError: { message: "Output helper exited" },
      });

      await jest.advanceTimersByTimeAsync(100);

      expect(deps.reapply).toHaveBeenCalledWith(config);
      expect(supervisor.getConnectionSnapshot()).toMatchObject({ phase: "connected" });
      expect(supervisor.getConnectionSnapshot().stats).toMatchObject({
        drops: 1,
        recoveries: 1,
      });
    });

    it("is brought back with a growing wait when it fails again right after every start", async () => {
      const { supervisor, deps } = createSupervisor();
      const config = createConfig();
      supervisor.adopt(config);

      // The helper exits 50 ms after every start.
      const waits: number[] = [];
      for (let round = 0; round < 4; round += 1) {
        await jest.advanceTimersByTimeAsync(50);
        supervisor.start({ reason: "helper_exit", config, error: new Error("helper exited") });
        const wait = (supervisor.getState().nextRetryAt ?? 0) - Date.now();
        waits.push(wait);
        await jest.advanceTimersByTimeAsync(wait);
        expect(supervisor.getConnectionSnapshot().phase).toBe("connected");
      }

      expect(waits).toEqual([100, 200, 400, 400]);
      expect(deps.reapply).toHaveBeenCalledTimes(4);
    });

    it("is brought back at the shortest wait again once it ran for a while", async () => {
      const { supervisor } = createSupervisor();
      const config = createConfig();
      supervisor.adopt(config);
      for (let round = 0; round < 3; round += 1) {
        await jest.advanceTimersByTimeAsync(50);
        supervisor.start({ reason: "helper_exit", config });
        await jest.advanceTimersByTimeAsync((supervisor.getState().nextRetryAt ?? 0) - Date.now());
      }

      await jest.advanceTimersByTimeAsync(OUTPUT_STABLE_SESSION_MS);
      supervisor.start({ reason: "helper_exit", config });

      expect(supervisor.getState().nextRetryAt).toBe(Date.now() + 100);
    });

    it("logs the drop and the recovery", async () => {
      const { supervisor, deps } = createSupervisor();
      const config = createConfig();
      supervisor.adopt(config);

      supervisor.start({ reason: "helper_exit", config, error: new Error("device gone") });
      await jest.advanceTimersByTimeAsync(100);

      expect(deps.logger.warn).toHaveBeenCalledWith(
        "[GraphicsOutputSupervisor] Output dropped: device gone",
      );
      expect(deps.logger.info).toHaveBeenCalledWith(
        "[GraphicsOutputSupervisor] Output recovered after 100 ms and 0 failed attempt(s)",
      );
    });
  });

  describe("ending it", () => {
    it("cancel stops every further attempt", async () => {
      const { supervisor, deps } = createSupervisor();
      deps.reapply.mockRejectedValue(new Error("busy"));
      supervisor.start({ reason: "helper_exit", config: createConfig() });

      supervisor.cancel("manual");
      await jest.advanceTimersByTimeAsync(60_000);

      expect(deps.reapply).not.toHaveBeenCalled();
      expect(supervisor.getState()).toMatchObject({
        active: false,
        reason: null,
        config: null,
      });
    });

    it("reset forgets an output that was kept up", async () => {
      const { supervisor } = createSupervisor();
      supervisor.adopt(createConfig());

      supervisor.reset();

      expect(supervisor.getConnectionSnapshot()).toMatchObject({
        desired: false,
        phase: "off",
        config: null,
      });
    });

    it("shutdown stops the attempts and the device subscription", async () => {
      const { supervisor, deps, hasDeviceListener } = createSupervisor();
      deps.reapply.mockRejectedValue(new Error("busy"));
      supervisor.start({ reason: "helper_exit", config: createConfig() });
      expect(hasDeviceListener()).toBe(true);

      supervisor.shutdown();
      await jest.advanceTimersByTimeAsync(60_000);

      expect(deps.reapply).not.toHaveBeenCalled();
      expect(hasDeviceListener()).toBe(false);
    });
  });

  it("has no overlapping attempts", async () => {
    const { supervisor, deps, emitDeviceAdded } = createSupervisor();
    let finish: () => void = () => {};
    deps.reapply.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    supervisor.start({ reason: "init_failed", config: createConfig() });
    await jest.advanceTimersByTimeAsync(100);
    expect(deps.reapply).toHaveBeenCalledTimes(1);

    // The device is reported again while the attempt still runs.
    emitDeviceAdded(["decklink-1-sdi"]);
    await jest.advanceTimersByTimeAsync(1_000);

    expect(deps.reapply).toHaveBeenCalledTimes(1);
    finish();
  });
});
