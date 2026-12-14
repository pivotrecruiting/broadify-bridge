import {
  BridgeServiceController,
  type BridgeStartOriginT,
  type BridgeStartResultT,
} from "./bridge-service-controller.js";
import type { BridgeStartConfigT } from "./bridge-start-config-store.js";

const CONFIG: BridgeStartConfigT = { host: "127.0.0.1", port: 8787, networkBindingId: "localhost" };

const createController = (options: { saved?: BridgeStartConfigT | null; allowed?: boolean } = {}) => {
  let saved = options.saved ?? null;
  const starts: Array<{ config: BridgeStartConfigT; origin: BridgeStartOriginT }> = [];
  const start = jest.fn(
    async (config: BridgeStartConfigT, origin: BridgeStartOriginT): Promise<BridgeStartResultT> => {
      starts.push({ config, origin });
      return { success: true };
    },
  );
  const stop = jest.fn(async () => ({ success: true }));
  const saveConfig = jest.fn((config: BridgeStartConfigT) => {
    saved = config;
  });
  const onRestartScheduled = jest.fn();
  const controller = new BridgeServiceController({
    start,
    stop,
    loadConfig: () => saved,
    saveConfig,
    canStartWithoutOperator: () => options.allowed ?? true,
    onRestartScheduled,
    logger: { info: jest.fn(), warn: jest.fn() },
    now: () => Date.now(),
    setTimeoutFn: setTimeout,
    clearTimeoutFn: clearTimeout,
  });
  return { controller, start, stop, saveConfig, starts, onRestartScheduled, getSaved: () => saved };
};

describe("BridgeServiceController", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(2_000_000);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe("start by the operator", () => {
    it("starts, remembers the config and wants the service", async () => {
      const { controller, starts, getSaved } = createController();

      await expect(controller.startByOperator(CONFIG)).resolves.toEqual({ success: true });

      expect(starts).toEqual([{ config: CONFIG, origin: "operator" }]);
      expect(getSaved()).toEqual(CONFIG);
      expect(controller.isWanted()).toBe(true);
    });

    it("remembers the port the service really got", async () => {
      const { controller, start, getSaved } = createController();
      start.mockResolvedValueOnce({ success: true, actualPort: 8788 });

      await controller.startByOperator(CONFIG);

      expect(getSaved()).toEqual({ ...CONFIG, port: 8788 });
    });

    it("returns a failed start, remembers nothing and restarts nothing", async () => {
      const { controller, start, saveConfig } = createController();
      start.mockResolvedValueOnce({ success: false, error: "address not available" });

      await expect(controller.startByOperator(CONFIG)).resolves.toEqual({
        success: false,
        error: "address not available",
      });
      await jest.advanceTimersByTimeAsync(120_000);

      expect(saveConfig).not.toHaveBeenCalled();
      expect(controller.isWanted()).toBe(false);
      expect(start).toHaveBeenCalledTimes(1);
    });

    it("still starts when the config cannot be remembered", async () => {
      const { controller, saveConfig } = createController();
      saveConfig.mockImplementationOnce(() => {
        throw new Error("disk full");
      });

      await expect(controller.startByOperator(CONFIG)).resolves.toEqual({ success: true });
      expect(controller.isWanted()).toBe(true);
    });
  });

  describe("start at the app's launch", () => {
    it("starts with the operator's last config", async () => {
      const { controller, starts } = createController({ saved: CONFIG });

      await expect(controller.startOnLaunch()).resolves.toEqual({ success: true });

      expect(starts).toEqual([{ config: CONFIG, origin: "launch" }]);
      expect(controller.isWanted()).toBe(true);
    });

    it("does nothing before the operator started the service once", async () => {
      const { controller, start } = createController({ saved: null });

      await expect(controller.startOnLaunch()).resolves.toBeNull();

      expect(start).not.toHaveBeenCalled();
      expect(controller.isWanted()).toBe(false);
    });

    it("does nothing while the app may not start the service by itself", async () => {
      const { controller, start } = createController({ saved: CONFIG, allowed: false });

      await expect(controller.startOnLaunch()).resolves.toBeNull();

      expect(start).not.toHaveBeenCalled();
    });

    it("keeps trying when the launch start fails", async () => {
      const { controller, start } = createController({ saved: CONFIG });
      start
        .mockResolvedValueOnce({ success: false, error: "port busy" })
        .mockResolvedValueOnce({ success: false, error: "port busy" });

      await controller.startOnLaunch();
      await jest.advanceTimersByTimeAsync(1000 + 2000);

      expect(start.mock.calls.map(([, origin]) => origin)).toEqual([
        "launch",
        "restart",
        "restart",
      ]);
      expect(controller.isWanted()).toBe(true);
      expect(controller.isRestartPending()).toBe(false);
    });

    it("does not start a second time while the service is wanted", async () => {
      const { controller, start } = createController({ saved: CONFIG });
      await controller.startOnLaunch();

      await expect(controller.startOnLaunch()).resolves.toBeNull();

      expect(start).toHaveBeenCalledTimes(1);
    });
  });

  describe("an exit nobody asked for", () => {
    it("is answered with a restart after 1 s", async () => {
      const { controller, starts, onRestartScheduled } = createController();
      await controller.startByOperator(CONFIG);

      controller.handleExit(false);
      expect(controller.isRestartPending()).toBe(true);
      expect(onRestartScheduled).toHaveBeenCalledWith({
        attempt: 1,
        delayMs: 1000,
        reason: "exited unexpectedly",
      });

      await jest.advanceTimersByTimeAsync(1000);

      expect(starts.map((entry) => entry.origin)).toEqual(["operator", "restart"]);
      expect(starts[1]?.config).toEqual(CONFIG);
    });

    it("restarts with the port the service really ran on", async () => {
      const { controller, start } = createController();
      start.mockResolvedValueOnce({ success: true, actualPort: 8788 });
      await controller.startByOperator(CONFIG);

      controller.handleExit(false);
      await jest.advanceTimersByTimeAsync(1000);

      expect(start.mock.calls[1]?.[0].port).toBe(8788);
      expect(start.mock.calls[1]?.[1]).toBe("restart");
    });

    it("is retried with a growing wait, without an end, while restarts fail", async () => {
      const { controller, start } = createController();
      await controller.startByOperator(CONFIG);
      start.mockResolvedValue({ success: false, error: "crashes at start" });

      controller.handleExit(false);
      await jest.advanceTimersByTimeAsync(1000 + 2000 + 4000 + 8000 + 16000);
      expect(start).toHaveBeenCalledTimes(1 + 5);

      await jest.advanceTimersByTimeAsync(30_000 * 20);

      expect(start).toHaveBeenCalledTimes(1 + 5 + 20);
      expect(controller.isWanted()).toBe(true);
    });

    it("starts with the shortest wait again after the service ran for a minute", async () => {
      const { controller, onRestartScheduled } = createController();
      await controller.startByOperator(CONFIG);
      controller.handleExit(false);
      await jest.advanceTimersByTimeAsync(1000);
      controller.handleExit(false);
      await jest.advanceTimersByTimeAsync(2000);
      onRestartScheduled.mockClear();

      await jest.advanceTimersByTimeAsync(60_000);
      controller.handleExit(false);

      expect(onRestartScheduled).toHaveBeenCalledWith(
        expect.objectContaining({ attempt: 1, delayMs: 1000 }),
      );
    });

    it("is not restarted twice for two exit events of the same process", async () => {
      const { controller, start } = createController();
      await controller.startByOperator(CONFIG);

      controller.handleExit(false);
      controller.handleExit(false);
      await jest.advanceTimersByTimeAsync(1000);

      expect(start).toHaveBeenCalledTimes(2);
    });
  });

  describe("an exit that was asked for", () => {
    it("is not restarted", async () => {
      const { controller, start } = createController();
      await controller.startByOperator(CONFIG);

      controller.handleExit(true);
      await jest.advanceTimersByTimeAsync(120_000);

      expect(start).toHaveBeenCalledTimes(1);
    });

    it("a stop by the operator ends the wish and a pending restart", async () => {
      const { controller, start, stop } = createController();
      await controller.startByOperator(CONFIG);
      controller.handleExit(false);

      await controller.stopByOperator();
      controller.handleExit(true);
      await jest.advanceTimersByTimeAsync(120_000);

      expect(stop).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledTimes(1);
      expect(controller.isWanted()).toBe(false);
      expect(controller.isRestartPending()).toBe(false);
    });

    it("an exit while a start is under way is that start's own failure", async () => {
      let finish: (result: BridgeStartResultT) => void = () => {};
      const { controller, start } = createController();
      start.mockImplementationOnce(
        () =>
          new Promise<BridgeStartResultT>((resolve) => {
            finish = resolve;
          }),
      );
      const starting = controller.startByOperator(CONFIG);

      controller.handleExit(false);
      finish({ success: false, error: "exited at start" });
      await starting;
      await jest.advanceTimersByTimeAsync(120_000);

      expect(start).toHaveBeenCalledTimes(1);
      expect(controller.isRestartPending()).toBe(false);
    });
  });

  describe("shutdown", () => {
    it("restarts nothing any more", async () => {
      const { controller, start } = createController();
      await controller.startByOperator(CONFIG);
      controller.handleExit(false);

      controller.beginShutdown();
      controller.handleExit(false);
      await jest.advanceTimersByTimeAsync(120_000);

      expect(start).toHaveBeenCalledTimes(1);
      expect(controller.isWanted()).toBe(false);
    });

    it("does not start at launch after the shutdown began", async () => {
      const { controller, start } = createController({ saved: CONFIG });
      controller.beginShutdown();

      await expect(controller.startOnLaunch()).resolves.toBeNull();

      expect(start).not.toHaveBeenCalled();
    });
  });
});
