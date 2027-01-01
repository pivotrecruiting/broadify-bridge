import { setBridgeContext } from "../bridge-context.js";
import {
  GraphicsOutputTransitionService,
  GraphicsOutputTransitionError,
} from "./graphics-output-transition-service.js";

const baseConfig = {
  version: 1 as const,
  outputKey: "stub" as const,
  targets: {},
  format: { width: 1920, height: 1080, fps: 50 },
  range: "legal" as const,
  colorspace: "auto" as const,
};

const mockAdapter = {
  configure: jest.fn().mockResolvedValue(undefined),
  stop: jest.fn().mockResolvedValue(undefined),
  sendFrame: jest.fn().mockResolvedValue(undefined),
};

const mockRenderer = {
  configureSession: jest.fn().mockResolvedValue(undefined),
  initialize: jest.fn().mockResolvedValue(undefined),
  setAssets: jest.fn().mockResolvedValue(undefined),
  renderLayer: jest.fn().mockResolvedValue(undefined),
  updateValues: jest.fn().mockResolvedValue(undefined),
  updateLayout: jest.fn().mockResolvedValue(undefined),
  removeLayer: jest.fn().mockResolvedValue(undefined),
  onError: jest.fn(),
  shutdown: jest.fn().mockResolvedValue(undefined),
};

const mockFrameBusConfig = {
  name: "fb-1",
  slotCount: 2,
  pixelFormat: 1 as const,
  width: 1920,
  height: 1080,
  fps: 50,
  frameSize: 0,
  slotStride: 0,
  headerSize: 0,
  size: 0,
};

const mockRendererConfig = { width: 1920, height: 1080, fps: 50 };

describe("GraphicsOutputTransitionService", () => {
  let getRuntime: () => {
    outputConfig: typeof baseConfig | null;
    frameBusConfig: typeof mockFrameBusConfig | null;
    outputAdapter: typeof mockAdapter;
  };
  let setRuntime: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.BRIDGE_FRAMEBUS_NAME;
    delete process.env.BRIDGE_FRAMEBUS_SLOT_COUNT;
    delete process.env.BRIDGE_FRAMEBUS_PIXEL_FORMAT;
    setBridgeContext({
      userDataDir: "/tmp",
      logPath: "/tmp/bridge.log",
      logger: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      },
    });
    const runtime = {
      outputConfig: null,
      frameBusConfig: null,
      outputAdapter: { ...mockAdapter },
    };
    getRuntime = () => runtime;
    setRuntime = jest.fn((r: typeof runtime) => {
      Object.assign(runtime, r);
    });
  });

  describe("GraphicsOutputTransitionError", () => {
    it("has stage and name", () => {
      const err = new GraphicsOutputTransitionError(
        "renderer_configure",
        "config failed"
      );
      expect(err.stage).toBe("renderer_configure");
      expect(err.message).toBe("config failed");
      expect(err.name).toBe("GraphicsOutputTransitionError");
    });
  });

  describe("waitForTransition", () => {
    it("resolves when no transition is running", async () => {
      const service = new GraphicsOutputTransitionService({
        getRenderer: () => mockRenderer as never,
        getRuntime,
        setRuntime,
        selectOutputAdapter: jest.fn().mockResolvedValue({ ...mockAdapter }),
        persistConfig: jest.fn().mockResolvedValue(undefined),
        clearPersistedConfig: jest.fn().mockResolvedValue(undefined),
        resolveFrameBusConfig: jest.fn().mockReturnValue(mockFrameBusConfig),
        buildRendererConfig: jest.fn().mockReturnValue(mockRendererConfig),
        logFrameBusConfigChange: jest.fn(),
        ownsProcessFrameBusEnv: true,
      });

      await expect(service.waitForTransition()).resolves.toBeUndefined();
    });
  });

  describe("runAtomicTransition", () => {
    it("runs full transition and updates runtime", async () => {
      const selectOutputAdapter = jest.fn().mockResolvedValue({ ...mockAdapter });
      const persistConfig = jest.fn().mockResolvedValue(undefined);
      const resolveFrameBusConfig = jest.fn().mockReturnValue(mockFrameBusConfig);
      const buildRendererConfig = jest.fn().mockReturnValue(mockRendererConfig);
      const logFrameBusConfigChange = jest.fn();

      const service = new GraphicsOutputTransitionService({
        getRenderer: () => mockRenderer as never,
        getRuntime,
        setRuntime,
        selectOutputAdapter,
        persistConfig,
        clearPersistedConfig: jest.fn().mockResolvedValue(undefined),
        resolveFrameBusConfig,
        buildRendererConfig,
        logFrameBusConfigChange,
        ownsProcessFrameBusEnv: true,
      });

      await service.runAtomicTransition(baseConfig);

      expect(selectOutputAdapter).toHaveBeenCalledWith(baseConfig);
      expect(mockRenderer.configureSession).toHaveBeenCalledWith(mockRendererConfig);
      expect(mockAdapter.stop).toHaveBeenCalled();
      expect(mockAdapter.configure).toHaveBeenCalledWith(baseConfig);
      expect(persistConfig).toHaveBeenCalledWith(baseConfig);
      expect(setRuntime).toHaveBeenCalledWith(
        expect.objectContaining({
          outputConfig: baseConfig,
          frameBusConfig: mockFrameBusConfig,
        })
      );
      expect(logFrameBusConfigChange).toHaveBeenCalled();
    });

    it("writes FrameBus env for the Studio owner path", async () => {
      const service = new GraphicsOutputTransitionService({
        getRenderer: () => mockRenderer as never,
        getRuntime,
        setRuntime,
        selectOutputAdapter: jest.fn().mockResolvedValue({ ...mockAdapter }),
        persistConfig: jest.fn().mockResolvedValue(undefined),
        clearPersistedConfig: jest.fn().mockResolvedValue(undefined),
        resolveFrameBusConfig: jest.fn().mockReturnValue(mockFrameBusConfig),
        buildRendererConfig: jest.fn().mockReturnValue(mockRendererConfig),
        logFrameBusConfigChange: jest.fn(),
        ownsProcessFrameBusEnv: true,
      });

      await service.runAtomicTransition(baseConfig);

      expect(process.env.BRIDGE_FRAMEBUS_NAME).toBe(mockFrameBusConfig.name);
      expect(process.env.BRIDGE_FRAMEBUS_SLOT_COUNT).toBe("2");
    });

    it("does not write FrameBus env in apply or rollback when the manager does not own process env", async () => {
      process.env.BRIDGE_FRAMEBUS_NAME = "studio-bus";
      process.env.BRIDGE_FRAMEBUS_SLOT_COUNT = "4";
      process.env.BRIDGE_FRAMEBUS_PIXEL_FORMAT = "1";
      const service = new GraphicsOutputTransitionService({
        getRenderer: () => mockRenderer as never,
        getRuntime,
        setRuntime,
        selectOutputAdapter: jest.fn().mockResolvedValue({ ...mockAdapter }),
        persistConfig: jest.fn().mockResolvedValue(undefined),
        clearPersistedConfig: jest.fn().mockResolvedValue(undefined),
        resolveFrameBusConfig: jest.fn().mockReturnValue(mockFrameBusConfig),
        buildRendererConfig: jest.fn().mockReturnValue(mockRendererConfig),
        logFrameBusConfigChange: jest.fn(),
        ownsProcessFrameBusEnv: false,
      });

      await service.runAtomicTransition(baseConfig);

      expect(process.env.BRIDGE_FRAMEBUS_NAME).toBe("studio-bus");
      expect(process.env.BRIDGE_FRAMEBUS_SLOT_COUNT).toBe("4");

      mockRenderer.configureSession.mockRejectedValueOnce(
        new Error("configure failed"),
      );
      await expect(service.runAtomicTransition(baseConfig)).rejects.toMatchObject({
        name: "GraphicsOutputTransitionError",
        stage: "renderer_configure",
      });

      expect(process.env.BRIDGE_FRAMEBUS_NAME).toBe("studio-bus");
      expect(process.env.BRIDGE_FRAMEBUS_SLOT_COUNT).toBe("4");
      expect(process.env.BRIDGE_FRAMEBUS_PIXEL_FORMAT).toBe("1");
    });

    it("restores FrameBus env on rollback for the Studio owner path", async () => {
      const previousFrameBusConfig = {
        ...mockFrameBusConfig,
        name: "previous-studio-bus",
        slotCount: 3,
      };
      const previousConfig = { ...baseConfig };
      const previousAdapter = { ...mockAdapter };
      const runtime = {
        outputConfig: previousConfig,
        frameBusConfig: previousFrameBusConfig,
        outputAdapter: previousAdapter,
      };
      const localSetRuntime = jest.fn((r: typeof runtime) => {
        Object.assign(runtime, r);
      });
      mockRenderer.configureSession.mockRejectedValueOnce(
        new Error("configure failed"),
      );
      const service = new GraphicsOutputTransitionService({
        getRenderer: () => mockRenderer as never,
        getRuntime: () => runtime,
        setRuntime: localSetRuntime,
        selectOutputAdapter: jest.fn().mockResolvedValue({ ...mockAdapter }),
        persistConfig: jest.fn().mockResolvedValue(undefined),
        clearPersistedConfig: jest.fn().mockResolvedValue(undefined),
        resolveFrameBusConfig: jest.fn().mockReturnValue(mockFrameBusConfig),
        buildRendererConfig: jest.fn().mockReturnValue(mockRendererConfig),
        logFrameBusConfigChange: jest.fn(),
        ownsProcessFrameBusEnv: true,
      });

      await expect(service.runAtomicTransition(baseConfig)).rejects.toMatchObject({
        name: "GraphicsOutputTransitionError",
        stage: "renderer_configure",
      });

      expect(process.env.BRIDGE_FRAMEBUS_NAME).toBe("previous-studio-bus");
      expect(process.env.BRIDGE_FRAMEBUS_SLOT_COUNT).toBe("3");
    });

    it("throws GraphicsOutputTransitionError with stage when a step fails", async () => {
      mockRenderer.configureSession.mockRejectedValueOnce(
        new Error("configure failed")
      );

      const service = new GraphicsOutputTransitionService({
        getRenderer: () => mockRenderer as never,
        getRuntime,
        setRuntime,
        selectOutputAdapter: jest.fn().mockResolvedValue({ ...mockAdapter }),
        persistConfig: jest.fn().mockResolvedValue(undefined),
        clearPersistedConfig: jest.fn().mockResolvedValue(undefined),
        resolveFrameBusConfig: jest.fn().mockReturnValue(mockFrameBusConfig),
        buildRendererConfig: jest.fn().mockReturnValue(mockRendererConfig),
        logFrameBusConfigChange: jest.fn(),
        ownsProcessFrameBusEnv: true,
      });

      await expect(service.runAtomicTransition(baseConfig)).rejects.toMatchObject({
        name: "GraphicsOutputTransitionError",
        stage: "renderer_configure",
        message: expect.stringContaining("configure failed"),
        // Nothing ran before, so there was nothing to go back to.
        previousOutputRestored: false,
      });
    });

    it("includes rollback_failed in message when rollback fails", async () => {
      const nextAdapterStopFails = {
        ...mockAdapter,
        stop: jest.fn().mockRejectedValue(new Error("stop failed")),
      };
      mockRenderer.configureSession.mockRejectedValueOnce(new Error("session fail"));

      const service = new GraphicsOutputTransitionService({
        getRenderer: () => mockRenderer as never,
        getRuntime,
        setRuntime,
        selectOutputAdapter: jest.fn().mockResolvedValue(nextAdapterStopFails),
        persistConfig: jest.fn().mockResolvedValue(undefined),
        clearPersistedConfig: jest.fn().mockResolvedValue(undefined),
        resolveFrameBusConfig: jest.fn().mockReturnValue(mockFrameBusConfig),
        buildRendererConfig: jest.fn().mockReturnValue(mockRendererConfig),
        logFrameBusConfigChange: jest.fn(),
        ownsProcessFrameBusEnv: true,
      });

      await expect(service.runAtomicTransition(baseConfig)).rejects.toMatchObject({
        name: "GraphicsOutputTransitionError",
        message: expect.stringMatching(/rollback_failed|stop_next_adapter/),
        previousOutputRestored: false,
      });
    });
  });

  describe("recovery of the output that is already configured", () => {
    // The device of the configured output was unplugged: its helper is gone,
    // and every attempt to start it fails until the device is back.
    const createUnpluggedRuntime = () => {
      const deadAdapter = {
        ...mockAdapter,
        configure: jest.fn().mockRejectedValue(new Error("DeckLink device not found")),
        stop: jest.fn().mockResolvedValue(undefined),
      };
      const runtime = {
        outputConfig: baseConfig,
        frameBusConfig: mockFrameBusConfig,
        outputAdapter: deadAdapter,
      };
      const nextAdapter = {
        ...mockAdapter,
        configure: jest.fn().mockRejectedValue(new Error("DeckLink device not found")),
        stop: jest.fn().mockResolvedValue(undefined),
      };
      const clearPersistedConfig = jest.fn().mockResolvedValue(undefined);
      const persistConfig = jest.fn().mockResolvedValue(undefined);
      const service = new GraphicsOutputTransitionService({
        getRenderer: () => mockRenderer as never,
        getRuntime: () => runtime as never,
        setRuntime: jest.fn((next: typeof runtime) => {
          Object.assign(runtime, next);
        }) as never,
        selectOutputAdapter: jest.fn().mockResolvedValue(nextAdapter),
        persistConfig,
        clearPersistedConfig,
        resolveFrameBusConfig: jest.fn().mockReturnValue(mockFrameBusConfig),
        buildRendererConfig: jest.fn().mockReturnValue(mockRendererConfig),
        logFrameBusConfigChange: jest.fn(),
        ownsProcessFrameBusEnv: true,
      });
      return { service, runtime, deadAdapter, nextAdapter, clearPersistedConfig, persistConfig };
    };

    it("keeps the saved output config when the device is still gone", async () => {
      const { service, clearPersistedConfig, runtime } = createUnpluggedRuntime();

      await expect(
        service.runAtomicTransition(baseConfig, { recovery: true }),
      ).rejects.toMatchObject({
        name: "GraphicsOutputTransitionError",
        stage: "next_adapter_configure",
      });

      // The operator's choice stays on disk: the bridge restores it after a
      // restart and keeps trying until the device is back.
      expect(clearPersistedConfig).not.toHaveBeenCalled();
      expect(runtime.outputConfig).toBe(baseConfig);
    });

    it("does not start the dead output again as a rollback", async () => {
      const { service, deadAdapter, nextAdapter } = createUnpluggedRuntime();

      await service.runAtomicTransition(baseConfig, { recovery: true }).catch(() => undefined);

      expect(deadAdapter.configure).not.toHaveBeenCalled();
      expect(nextAdapter.stop).toHaveBeenCalledTimes(1);
    });

    it("reports no failed rollback for a recovery attempt that failed", async () => {
      const { service } = createUnpluggedRuntime();

      await expect(
        service.runAtomicTransition(baseConfig, { recovery: true }),
      ).rejects.toMatchObject({
        message: expect.not.stringContaining("rollback_failed"),
      });
    });

    it("still rolls back and clears as before for a config the operator applied", async () => {
      const { service, deadAdapter, clearPersistedConfig } = createUnpluggedRuntime();

      await service.runAtomicTransition(baseConfig).catch(() => undefined);

      expect(deadAdapter.configure).toHaveBeenCalledTimes(1);
      expect(clearPersistedConfig).toHaveBeenCalledTimes(1);
    });

    it("takes the output over and saves it when the device is back", async () => {
      const { service, nextAdapter, persistConfig, runtime } = createUnpluggedRuntime();
      nextAdapter.configure.mockResolvedValue(undefined);

      await service.runAtomicTransition(baseConfig, { recovery: true });

      expect(persistConfig).toHaveBeenCalledWith(baseConfig);
      expect(runtime.outputAdapter).toBe(nextAdapter);
    });
  });
});
