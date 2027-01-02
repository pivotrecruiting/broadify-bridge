import { getBridgeContext, setBridgeContext } from "../bridge-context.js";
import { recordSwitcherEvent } from "../session-log/session-log-service.js";
import { browserInputRuntime } from "./browser-input-runtime.js";
import { GraphicsError } from "./graphics-errors.js";
import { GraphicsManager } from "./graphics-manager.js";
import { GraphicsOutputTransitionError } from "./graphics-output-transition-service.js";
import { GRAPHICS_OUTPUT_CONFIG_VERSION } from "./graphics-schemas.js";
import { createTestPatternPayload } from "./test-pattern.js";
import type { GraphicsRenderer } from "./renderer/graphics-renderer.js";

const mockAssetStore = jest.fn().mockResolvedValue(undefined);
const mockAssetGet = jest.fn().mockReturnValue(null);
const mockAssetGetMap = jest.fn().mockReturnValue({});
const mockAssetInit = jest.fn().mockResolvedValue(undefined);
jest.mock("./asset-registry.js", () => ({
  assetRegistry: {
    registerUsage: jest.fn(),
    initialize: () => mockAssetInit(),
    storeAsset: (...args: unknown[]) => mockAssetStore(...args),
    getAsset: (id: string) => mockAssetGet(id),
    getAssetMap: () => mockAssetGetMap(),
  },
}));

const mockOutputStoreInit = jest.fn().mockResolvedValue(undefined);
const mockOutputStoreSet = jest.fn().mockResolvedValue(undefined);
const mockOutputStoreClear = jest.fn().mockResolvedValue(undefined);
const mockOutputStoreGetConfig = jest.fn().mockReturnValue(null);
jest.mock("./output-config-store.js", () => ({
  outputConfigStore: {
    initialize: () => mockOutputStoreInit(),
    setConfig: (...args: unknown[]) => mockOutputStoreSet(...args),
    clear: () => mockOutputStoreClear(),
    getConfig: () => mockOutputStoreGetConfig(),
  },
}));

const mockSanitizeCss = jest.fn((css: string) => css);
const mockValidateTemplate = jest.fn(() => ({
  assetIds: new Set<string>(),
  warnings: [],
}));
jest.mock("./template-sanitizer.js", () => ({
  sanitizeTemplateCss: (css: string) => mockSanitizeCss(css),
  validateTemplate: (html: string, css: string) => mockValidateTemplate(html, css),
}));

// SessionEventLog sink spied; the on/off switch (isSessionLogEnabled) stays real.
jest.mock("../session-log/session-log-service.js", () => ({
  ...jest.requireActual("../session-log/session-log-service.js"),
  recordSwitcherEvent: jest.fn(),
}));

const createRenderer = (): GraphicsRenderer => ({
  initialize: jest.fn(async () => undefined),
  configureSession: jest.fn(async () => undefined),
  setAssets: jest.fn(async () => undefined),
  renderLayer: jest.fn(async () => undefined),
  updateValues: jest.fn(async () => undefined),
  updateLayout: jest.fn(async () => undefined),
  removeLayer: jest.fn(async () => undefined),
  onError: jest.fn(),
  shutdown: jest.fn(async () => undefined),
});

const createValidConfig = () => ({
  version: GRAPHICS_OUTPUT_CONFIG_VERSION,
  outputKey: "stub" as const,
  targets: {},
  format: {
    width: 1920,
    height: 1080,
    fps: 50,
  },
  range: "legal" as const,
  colorspace: "auto" as const,
});

/** An output on a device, as opposed to the stub ("no output"). */
const createRealOutputConfig = () => ({
  ...createValidConfig(),
  outputKey: "video_sdi" as const,
  targets: { output1Id: "decklink-1-sdi" },
});

describe("GraphicsManager", () => {
  beforeEach(() => {
    mockOutputStoreGetConfig.mockReturnValue(null);
    delete process.env.BRIDGE_FRAMEBUS_NAME;
    delete process.env.BRIDGE_FRAMEBUS_SLOT_COUNT;
    delete process.env.BRIDGE_FRAMEBUS_PIXEL_FORMAT;
    setBridgeContext({
      userDataDir: "/tmp/bridge-data",
      logPath: "/tmp/bridge.log",
      logger: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      },
    });
  });

  it("initializes runtime only once", async () => {
    const initialize = jest.fn(async () => undefined);
    const manager = new GraphicsManager({
      createRenderer,
      runtimeInitService: {
        initialize,
      },
    });

    await manager.initialize();
    await manager.initialize();

    expect(initialize).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid output config payloads before transition", async () => {
    const runAtomicTransition = jest.fn(async () => undefined);
    const manager = new GraphicsManager({
      createRenderer,
      runtimeInitService: {
        initialize: jest.fn(async () => undefined),
      },
      outputTransitionService: {
        waitForTransition: jest.fn(async () => undefined),
        runAtomicTransition,
      },
    });

    await expect(manager.configureOutputs({})).rejects.toMatchObject({
      code: "output_config_error",
    });
    expect(runAtomicTransition).not.toHaveBeenCalled();
  });

  it("fails configureOutputs with a readable output_config_error for an invalid payload", async () => {
    const runAtomicTransition = jest.fn(async () => undefined);
    const manager = new GraphicsManager({
      createRenderer,
      runtimeInitService: {
        initialize: jest.fn(async () => undefined),
      },
      outputTransitionService: {
        waitForTransition: jest.fn(async () => undefined),
        runAtomicTransition,
      },
    });

    await expect(
      manager.configureOutputs({
        outputKey: "video_hdmi",
        targets: { output1Id: "display-1" },
        format: { width: 1920, height: 1080, fps: 25, displayModeId: 13.5 },
      }),
    ).rejects.toMatchObject({
      code: "output_config_error",
      message: expect.stringMatching(/^(?!\[).*format\.displayModeId/),
    });
    expect(runAtomicTransition).not.toHaveBeenCalled();
  });

  it("rejects unsupported config versions", async () => {
    const runAtomicTransition = jest.fn(async () => undefined);
    const manager = new GraphicsManager({
      createRenderer,
      runtimeInitService: {
        initialize: jest.fn(async () => undefined),
      },
      outputTransitionService: {
        waitForTransition: jest.fn(async () => undefined),
        runAtomicTransition,
      },
    });

    await expect(
      manager.configureOutputs({
        ...createValidConfig(),
        version: GRAPHICS_OUTPUT_CONFIG_VERSION + 1,
      })
    ).rejects.toMatchObject({
      code: "output_config_error",
    });
    expect(runAtomicTransition).not.toHaveBeenCalled();
  });

  it("skips output validation in development mode and applies the transition", async () => {
    const validateOutputTargets = jest.fn(async () => undefined);
    const validateOutputFormat = jest.fn(async () => undefined);
    const runAtomicTransition = jest.fn(async () => undefined);
    const manager = new GraphicsManager({
      createRenderer,
      runtimeInitService: {
        initialize: jest.fn(async () => undefined),
      },
      outputTransitionService: {
        waitForTransition: jest.fn(async () => undefined),
        runAtomicTransition,
      },
      isDevelopmentMode: () => true,
      validateOutputTargets,
      validateOutputFormat,
    });

    await manager.configureOutputs(createValidConfig());

    expect(validateOutputTargets).not.toHaveBeenCalled();
    expect(validateOutputFormat).not.toHaveBeenCalled();
    expect(runAtomicTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        outputKey: "stub",
      }),
      // The operator applied it: not a recovery.
      { recovery: false }
    );
  });

  it("maps renderer transition failures to renderer_error", async () => {
    const manager = new GraphicsManager({
      createRenderer,
      runtimeInitService: {
        initialize: jest.fn(async () => undefined),
      },
      outputTransitionService: {
        waitForTransition: jest.fn(async () => undefined),
        runAtomicTransition: jest.fn(async () => {
          throw new GraphicsOutputTransitionError(
            "renderer_configure",
            "renderer failed"
          );
        }),
      },
      isDevelopmentMode: () => true,
    });

    await expect(manager.configureOutputs(createValidConfig())).rejects.toEqual(
      expect.objectContaining<Partial<GraphicsError>>({
        code: "renderer_error",
        message: "renderer failed",
      })
    );
    expect(manager.getStatusSnapshot()).toMatchObject({
      outputsConfigured: false,
      outputStatus: "error",
      lastOutputError: {
        code: "renderer_error",
        message: "renderer failed",
      },
    });
  });

  it("rejects sendLayer when outputs are not configured", async () => {
    const waitForTransition = jest.fn(async () => undefined);
    const manager = new GraphicsManager({
      createRenderer,
      runtimeInitService: {
        initialize: jest.fn(async () => undefined),
      },
      outputTransitionService: {
        waitForTransition,
        runAtomicTransition: jest.fn(async () => undefined),
      },
    });

    await expect(manager.sendLayer({})).rejects.toThrow("Outputs not configured");
    expect(waitForTransition).toHaveBeenCalledTimes(1);
  });

  it("rejects when validateOutputTargets throws in production mode", async () => {
    const runAtomicTransition = jest.fn(async () => undefined);
    const manager = new GraphicsManager({
      createRenderer,
      runtimeInitService: { initialize: jest.fn(async () => undefined) },
      outputTransitionService: {
        waitForTransition: jest.fn(async () => undefined),
        runAtomicTransition,
      },
      isDevelopmentMode: () => false,
      validateOutputTargets: jest
        .fn()
        .mockRejectedValue(new Error("target validation failed")),
      validateOutputFormat: jest.fn(async () => undefined),
    });

    await expect(manager.configureOutputs(createValidConfig())).rejects.toEqual(
      expect.objectContaining<Partial<GraphicsError>>({
        code: "output_config_error",
        message: "target validation failed",
      })
    );
    expect(runAtomicTransition).not.toHaveBeenCalled();
  });

  it("rejects when validateOutputFormat throws in production mode", async () => {
    const runAtomicTransition = jest.fn(async () => undefined);
    const manager = new GraphicsManager({
      createRenderer,
      runtimeInitService: { initialize: jest.fn(async () => undefined) },
      outputTransitionService: {
        waitForTransition: jest.fn(async () => undefined),
        runAtomicTransition,
      },
      isDevelopmentMode: () => false,
      validateOutputTargets: jest.fn(async () => undefined),
      validateOutputFormat: jest
        .fn()
        .mockRejectedValue(new Error("format validation failed")),
    });

    await expect(manager.configureOutputs(createValidConfig())).rejects.toEqual(
      expect.objectContaining<Partial<GraphicsError>>({
        code: "output_config_error",
        message: "format validation failed",
      })
    );
    expect(runAtomicTransition).not.toHaveBeenCalled();
  });

  it("calls validateOutputTargets and validateOutputFormat when not in development mode", async () => {
    const validateOutputTargets = jest.fn(async () => undefined);
    const validateOutputFormat = jest.fn(async () => undefined);
    const runAtomicTransition = jest.fn(async () => undefined);
    const manager = new GraphicsManager({
      createRenderer,
      runtimeInitService: {
        initialize: jest.fn(async () => undefined),
      },
      outputTransitionService: {
        waitForTransition: jest.fn(async () => undefined),
        runAtomicTransition,
      },
      isDevelopmentMode: () => false,
      validateOutputTargets,
      validateOutputFormat,
    });

    await manager.configureOutputs(createValidConfig());

    expect(validateOutputTargets).toHaveBeenCalledWith(
      "stub",
      {},
      expect.objectContaining({ currentOutputConfig: null })
    );
    expect(validateOutputFormat).toHaveBeenCalledWith(
      "stub",
      {},
      expect.objectContaining({ width: 1920, height: 1080, fps: 50 })
    );
    expect(runAtomicTransition).toHaveBeenCalledWith(
      expect.objectContaining({ outputKey: "stub" }),
      // The operator applied it: not a recovery.
      { recovery: false },
    );
  });

  it("getStatus returns outputConfig null and activePreset null when not configured", async () => {
    const manager = new GraphicsManager({
      createRenderer,
      runtimeInitService: {
        initialize: jest.fn(async () => undefined),
      },
      outputTransitionService: {
        waitForTransition: jest.fn(async () => undefined),
        runAtomicTransition: jest.fn(async () => undefined),
      },
    });
    await manager.initialize();

    const status = manager.getStatus();

    expect(status).toHaveProperty("outputConfig", null);
    expect(status).toHaveProperty("layers");
    expect(Array.isArray(status.layers)).toBe(true);
    expect(status).toHaveProperty("activePreset", null);
    expect(status).toHaveProperty("activePresets");
    expect(Array.isArray(status.activePresets)).toBe(true);
  });

  it("maps persist transition failures to output_config_error", async () => {
    const manager = new GraphicsManager({
      createRenderer,
      runtimeInitService: { initialize: jest.fn(async () => undefined) },
      outputTransitionService: {
        waitForTransition: jest.fn(async () => undefined),
        runAtomicTransition: jest.fn(async () => {
          throw new GraphicsOutputTransitionError("persist", "disk full");
        }),
      },
      isDevelopmentMode: () => true,
    });

    await expect(manager.configureOutputs(createValidConfig())).rejects.toEqual(
      expect.objectContaining<Partial<GraphicsError>>({
        code: "output_config_error",
        message: "disk full",
      })
    );
  });

  it("maps generic transition errors to output_config_error", async () => {
    const manager = new GraphicsManager({
      createRenderer,
      runtimeInitService: { initialize: jest.fn(async () => undefined) },
      outputTransitionService: {
        waitForTransition: jest.fn(async () => undefined),
        runAtomicTransition: jest.fn(async () => {
          throw new Error("unexpected transition error");
        }),
      },
      isDevelopmentMode: () => true,
    });

    await expect(manager.configureOutputs(createValidConfig())).rejects.toEqual(
      expect.objectContaining<Partial<GraphicsError>>({
        code: "output_config_error",
        message: "unexpected transition error",
      })
    );
  });

  it("maps output_helper transition failures to output_helper_error", async () => {
    const manager = new GraphicsManager({
      createRenderer,
      runtimeInitService: { initialize: jest.fn(async () => undefined) },
      outputTransitionService: {
        waitForTransition: jest.fn(async () => undefined),
        runAtomicTransition: jest.fn(async () => {
          throw new GraphicsOutputTransitionError(
            "next_adapter_configure",
            "adapter failed"
          );
        }),
      },
      isDevelopmentMode: () => true,
    });

    await expect(manager.configureOutputs(createValidConfig())).rejects.toEqual(
      expect.objectContaining<Partial<GraphicsError>>({
        code: "output_helper_error",
        message: "adapter failed",
      })
    );
  });

  it("reports output_helper_error and starts the supervisor when the active adapter exits after ready", async () => {
    let lifecycleHandler: ((event: unknown) => void) | null = null;
    const adapter = {
      configure: jest.fn().mockResolvedValue(undefined),
      stop: jest.fn().mockResolvedValue(undefined),
      sendFrame: jest.fn(),
      onLifecycle: jest.fn((handler: (event: unknown) => void) => {
        lifecycleHandler = handler;
        return () => undefined;
      }),
    };
    const outputSupervisor = {
      start: jest.fn(),
      cancel: jest.fn(),
      reset: jest.fn(),
      getState: jest.fn(() => ({ active: false, reason: null, attempt: 0, nextRetryAt: null })),
    };
    const publishGraphicsError = jest.fn();
    const manager = new GraphicsManager({
      createRenderer,
      selectOutputAdapter: async () => adapter as never,
      isDevelopmentMode: () => true,
      outputSupervisor: outputSupervisor as never,
      publishGraphicsError,
    });

    await manager.initialize();
    await manager.configureOutputs(createValidConfig());
    expect(manager.getStatus().outputStatus).toBe("ready");
    lifecycleHandler?.({
      type: "exited",
      code: 1,
      signal: null,
      requested: false,
      lastStderr: ["DeckLink device not found"],
    });
    expect(manager.getStatus().outputStatus).toBe("error");

    expect(publishGraphicsError).toHaveBeenCalledWith(
      "output_helper_error",
      expect.stringContaining("DeckLink device not found"),
    );
    expect(outputSupervisor.start).toHaveBeenCalledWith({
      reason: "helper_exit",
      config: expect.objectContaining({ outputKey: "stub" }),
      error: expect.objectContaining({
        message: expect.stringContaining("DeckLink device not found"),
      }),
    });
  });

  describe("an error while the output runs", () => {
    /** A manager whose output on a device is up. */
    const createRunningOutput = async () => {
      let rendererFails: ((error: Error) => void) | null = null;
      let lifecycleState = "ready";
      const renderer = {
        ...createRenderer(),
        onError: jest.fn((callback: (error: Error) => void) => {
          rendererFails = callback;
        }),
        getLifecycleState: () => lifecycleState,
      } as unknown as GraphicsRenderer & { configureSession: jest.Mock };
      const adapter = {
        configure: jest.fn().mockResolvedValue(undefined),
        stop: jest.fn().mockResolvedValue(undefined),
        sendFrame: jest.fn(),
      };
      const outputSupervisor = {
        start: jest.fn(),
        cancel: jest.fn(),
        reset: jest.fn(),
        adopt: jest.fn(),
        getState: jest.fn(() => ({ active: false, reason: null, attempt: 0, nextRetryAt: null })),
      };
      const publishGraphicsError = jest.fn();
      const validateOutputTargets = jest.fn(async () => undefined);
      const manager = new GraphicsManager({
        createRenderer: () => renderer,
        selectOutputAdapter: async () => adapter as never,
        isDevelopmentMode: () => false,
        validateOutputTargets,
        validateOutputFormat: jest.fn(async () => undefined),
        outputSupervisor: outputSupervisor as never,
        publishGraphicsError,
      });
      await manager.initialize();
      await manager.configureOutputs(createRealOutputConfig());
      expect(manager.getStatus()).toMatchObject({
        outputsConfigured: true,
        outputStatus: "ready",
      });
      return {
        manager,
        renderer,
        adapter,
        outputSupervisor,
        publishGraphicsError,
        validateOutputTargets,
        failRenderer: (message: string, state = "ready") => {
          lifecycleState = state;
          rendererFails?.(new Error(message));
        },
      };
    };

    it("keeps the output ready when the renderer reports an error and goes on", async () => {
      const { manager, publishGraphicsError, failRenderer } = await createRunningOutput();

      failRenderer("layer rejected");

      expect(publishGraphicsError).toHaveBeenCalledWith("renderer_error", "layer rejected");
      expect(manager.getStatus()).toMatchObject({
        outputsConfigured: true,
        outputStatus: "ready",
        lastOutputError: { code: "renderer_error", message: "layer rejected" },
      });
    });

    it("reports the output as failed when the renderer is given up", async () => {
      const { manager, failRenderer } = await createRunningOutput();

      failRenderer("degraded after repeated failures", "degraded");

      expect(manager.getStatus()).toMatchObject({
        outputsConfigured: false,
        outputStatus: "error",
      });
    });

    it("keeps the output ready when another configuration is rejected before it is applied", async () => {
      const { manager, validateOutputTargets, outputSupervisor } = await createRunningOutput();
      outputSupervisor.cancel.mockClear();
      validateOutputTargets.mockRejectedValueOnce(new Error("port is not there"));

      await expect(manager.configureOutputs(createRealOutputConfig())).rejects.toMatchObject({
        code: "output_config_error",
      });
      await expect(manager.configureOutputs({})).rejects.toMatchObject({
        code: "output_config_error",
      });

      expect(manager.getStatus()).toMatchObject({
        outputsConfigured: true,
        outputStatus: "ready",
        outputConfig: { outputKey: "video_sdi" },
      });
      expect(outputSupervisor.cancel).not.toHaveBeenCalled();
    });

    it("is ready and kept up again when a failed change went back to the output before it", async () => {
      const { manager, adapter, outputSupervisor } = await createRunningOutput();
      outputSupervisor.adopt.mockClear();
      adapter.configure.mockRejectedValueOnce(new Error("device is held"));

      await expect(
        manager.configureOutputs({
          ...createRealOutputConfig(),
          targets: { output1Id: "decklink-2-sdi" },
        }),
      ).rejects.toMatchObject({ code: "output_helper_error" });

      expect(manager.getStatus()).toMatchObject({
        outputsConfigured: true,
        outputStatus: "ready",
        outputConfig: { targets: { output1Id: "decklink-1-sdi" } },
        lastOutputError: { code: "output_helper_error" },
      });
      expect(outputSupervisor.adopt).toHaveBeenCalledWith(
        expect.objectContaining({ targets: { output1Id: "decklink-1-sdi" } }),
      );
    });

    it("is failed when the way back fails too", async () => {
      const { manager, adapter, outputSupervisor } = await createRunningOutput();
      outputSupervisor.adopt.mockClear();
      adapter.configure.mockRejectedValue(new Error("device is held"));

      await expect(
        manager.configureOutputs(createRealOutputConfig()),
      ).rejects.toMatchObject({ code: "output_helper_error" });

      expect(manager.getStatus()).toMatchObject({
        outputsConfigured: false,
        outputStatus: "error",
      });
      expect(outputSupervisor.adopt).not.toHaveBeenCalled();
    });
  });

  it("keeps the saved output config when the device of the output is unplugged and the recovery fails", async () => {
    jest.useFakeTimers();
    try {
      let lifecycleHandler: ((event: unknown) => void) | null = null;
      let devicePresent = true;
      const adapter = {
        // The helper starts while the device is there, and not without it.
        configure: jest.fn(async () => {
          if (!devicePresent) {
            throw new Error("DeckLink device not found");
          }
        }),
        stop: jest.fn().mockResolvedValue(undefined),
        sendFrame: jest.fn(),
        onLifecycle: jest.fn((handler: (event: unknown) => void) => {
          lifecycleHandler = handler;
          return () => undefined;
        }),
      };
      const manager = new GraphicsManager({
        createRenderer,
        selectOutputAdapter: async () => adapter as never,
        isDevelopmentMode: () => true,
        publishGraphicsError: jest.fn(),
      });
      // The device stays listed (its ports are in the device cache), but its
      // helper cannot start: the supervisor keeps attempting.
      jest
        .spyOn(
          manager as unknown as { isOutputTargetPresent: () => Promise<boolean> },
          "isOutputTargetPresent",
        )
        .mockResolvedValue(true);
      await manager.initialize();
      await manager.configureOutputs(createRealOutputConfig());
      mockOutputStoreClear.mockClear();

      devicePresent = false;
      lifecycleHandler?.({
        type: "exited",
        code: 1,
        signal: null,
        requested: false,
        lastStderr: ["DeckLink device not found"],
      });
      // The supervisor's attempts: 2 s, then 4 s, 8 s later.
      await jest.advanceTimersByTimeAsync(2000 * 1.2 + 4000 * 1.2 + 8000 * 1.2);

      expect(adapter.configure.mock.calls.length).toBeGreaterThan(2);
      expect(mockOutputStoreClear).not.toHaveBeenCalled();
      expect(manager.getStatusSnapshot().pendingOutputConfig).toMatchObject({
        outputKey: "video_sdi",
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it("writes process FrameBus env for the default Studio manager path", async () => {
    const renderer = createRenderer();
    const adapter = {
      configure: jest.fn().mockResolvedValue(undefined),
      stop: jest.fn().mockResolvedValue(undefined),
      sendFrame: jest.fn(),
    };
    const manager = new GraphicsManager({
      createRenderer: () => renderer,
      selectOutputAdapter: async () => adapter as never,
      isDevelopmentMode: () => true,
    });

    await manager.initialize();
    await manager.configureOutputs(createValidConfig());

    expect(process.env.BRIDGE_FRAMEBUS_NAME).toMatch(
      /^broadify-framebus-[a-f0-9]{12}$/,
    );
    expect(process.env.BRIDGE_FRAMEBUS_SLOT_COUNT).toBe("3");
    expect(process.env.BRIDGE_FRAMEBUS_PIXEL_FORMAT).toBe("1");
  });

  it("keeps process FrameBus env untouched for managers with FrameBus overrides", async () => {
    process.env.BRIDGE_FRAMEBUS_NAME = "studio-bus";
    process.env.BRIDGE_FRAMEBUS_SLOT_COUNT = "4";
    process.env.BRIDGE_FRAMEBUS_PIXEL_FORMAT = "1";
    const renderer = createRenderer();
    const adapter = {
      configure: jest.fn().mockResolvedValue(undefined),
      stop: jest.fn().mockResolvedValue(undefined),
      sendFrame: jest.fn(),
    };
    const manager = new GraphicsManager({
      createRenderer: () => renderer,
      selectOutputAdapter: async () => adapter as never,
      isDevelopmentMode: () => true,
      frameBusOverrides: {
        name: "bfy-meet-gfx-front",
        slotCount: 3,
      },
      persistOutputConfig: false,
    });

    await manager.initialize();
    await manager.configureOutputs(createValidConfig());

    expect(process.env.BRIDGE_FRAMEBUS_NAME).toBe("studio-bus");
    expect(process.env.BRIDGE_FRAMEBUS_SLOT_COUNT).toBe("4");
    expect(process.env.BRIDGE_FRAMEBUS_PIXEL_FORMAT).toBe("1");
    expect(renderer.configureSession).toHaveBeenCalledWith(
      expect.objectContaining({
        framebusName: "bfy-meet-gfx-front",
        framebusSlotCount: 3,
      }),
    );
  });

  describe("the output as a connection the bridge owns (ADR-0014)", () => {
    const createOutputSupervisor = () => {
      let state: { active: boolean; config: unknown } = { active: false, config: null };
      return {
        start: jest.fn((params: { config: unknown }) => {
          state = { active: true, config: params.config };
        }),
        cancel: jest.fn(),
        reset: jest.fn(),
        adopt: jest.fn(),
        getState: jest.fn(() => ({
          active: state.active,
          reason: null,
          attempt: 0,
          nextRetryAt: null,
          config: state.config,
        })),
      };
    };
    const presence = (manager: GraphicsManager, present: boolean) =>
      jest
        .spyOn(
          manager as unknown as { isOutputTargetPresent: () => Promise<boolean> },
          "isOutputTargetPresent",
        )
        .mockResolvedValue(present);

    it("keeps an output the operator configured up from then on", async () => {
      const outputSupervisor = createOutputSupervisor();
      const adapter = {
        configure: jest.fn().mockResolvedValue(undefined),
        stop: jest.fn().mockResolvedValue(undefined),
        sendFrame: jest.fn(),
      };
      const manager = new GraphicsManager({
        createRenderer,
        selectOutputAdapter: async () => adapter as never,
        isDevelopmentMode: () => true,
        outputSupervisor: outputSupervisor as never,
      });
      await manager.initialize();

      await manager.configureOutputs(createRealOutputConfig());

      expect(outputSupervisor.adopt).toHaveBeenCalledWith(
        expect.objectContaining({ outputKey: "video_sdi" }),
      );
      expect(outputSupervisor.reset).not.toHaveBeenCalled();
    });

    it("keeps nothing up for a stub output", async () => {
      const outputSupervisor = createOutputSupervisor();
      const manager = new GraphicsManager({
        createRenderer,
        isDevelopmentMode: () => true,
        outputSupervisor: outputSupervisor as never,
      });
      await manager.initialize();

      await manager.configureOutputs(createValidConfig());

      expect(outputSupervisor.adopt).not.toHaveBeenCalled();
      expect(outputSupervisor.reset).toHaveBeenCalledTimes(1);
    });

    it("restores the saved output at start when its device is there", async () => {
      const persistedConfig = createRealOutputConfig();
      mockOutputStoreGetConfig.mockReturnValue(persistedConfig);
      const applyPersistedOutput = jest.fn(async () => ({
        persistedApplyFailed: false,
        persistedConfig,
      }));
      const outputSupervisor = createOutputSupervisor();
      const manager = new GraphicsManager({
        createRenderer,
        runtimeInitService: {
          initialize: jest.fn(async () => undefined),
          applyPersistedOutput,
        },
        outputSupervisor: outputSupervisor as never,
      });
      presence(manager, true);

      await manager.restoreOutputOnStart();

      expect(applyPersistedOutput).toHaveBeenCalledTimes(1);
      expect(outputSupervisor.start).not.toHaveBeenCalled();
    });

    it("stays quiet at start when the device of the saved output is not there, and waits for it", async () => {
      const persistedConfig = createRealOutputConfig();
      mockOutputStoreGetConfig.mockReturnValue(persistedConfig);
      const applyPersistedOutput = jest.fn();
      const publishGraphicsError = jest.fn();
      const outputSupervisor = createOutputSupervisor();
      const manager = new GraphicsManager({
        createRenderer,
        runtimeInitService: {
          initialize: jest.fn(async () => undefined),
          applyPersistedOutput,
        },
        outputSupervisor: outputSupervisor as never,
        publishGraphicsError,
      });
      presence(manager, false);

      await manager.restoreOutputOnStart();

      expect(applyPersistedOutput).not.toHaveBeenCalled();
      expect(publishGraphicsError).not.toHaveBeenCalled();
      expect(outputSupervisor.start).toHaveBeenCalledWith({
        reason: "init_failed",
        config: persistedConfig,
      });
      expect(manager.getStatus()).toMatchObject({
        outputsConfigured: false,
        outputStatus: "error",
        lastOutputError: expect.objectContaining({ code: "output_device_not_found" }),
      });
    });

    it("restores nothing at start without a saved output", async () => {
      const applyPersistedOutput = jest.fn();
      const outputSupervisor = createOutputSupervisor();
      const manager = new GraphicsManager({
        createRenderer,
        runtimeInitService: {
          initialize: jest.fn(async () => undefined),
          applyPersistedOutput,
        },
        outputSupervisor: outputSupervisor as never,
      });
      presence(manager, true);
      mockOutputStoreGetConfig.mockReturnValue(null);

      await manager.restoreOutputOnStart();

      expect(applyPersistedOutput).not.toHaveBeenCalled();
      expect(outputSupervisor.start).not.toHaveBeenCalled();
    });

    it("applies a saved stub at start: it needs no device", async () => {
      const persistedConfig = createValidConfig();
      mockOutputStoreGetConfig.mockReturnValue(persistedConfig);
      const applyPersistedOutput = jest.fn(async () => ({
        persistedApplyFailed: false,
        persistedConfig,
      }));
      const outputSupervisor = createOutputSupervisor();
      const manager = new GraphicsManager({
        createRenderer,
        runtimeInitService: {
          initialize: jest.fn(async () => undefined),
          applyPersistedOutput,
        },
        outputSupervisor: outputSupervisor as never,
      });
      // No device anywhere: a stub does not ask for one.
      presence(manager, false);

      await manager.restoreOutputOnStart();

      expect(applyPersistedOutput).toHaveBeenCalledTimes(1);
      expect(outputSupervisor.start).not.toHaveBeenCalled();
    });

    it.each(["browser_input", "framebus"] as const)(
      "applies a saved %s output at start: it has no device to wait for",
      async (outputKey) => {
        const persistedConfig = { ...createValidConfig(), outputKey, targets: {} };
        mockOutputStoreGetConfig.mockReturnValue(persistedConfig);
        const applyPersistedOutput = jest.fn(async () => ({
          persistedApplyFailed: false,
          persistedConfig,
        }));
        const outputSupervisor = createOutputSupervisor();
        const manager = new GraphicsManager({
          createRenderer,
          runtimeInitService: {
            initialize: jest.fn(async () => undefined),
            applyPersistedOutput,
          },
          outputSupervisor: outputSupervisor as never,
        });

        await manager.restoreOutputOnStart();

        expect(applyPersistedOutput).toHaveBeenCalledTimes(1);
        expect(outputSupervisor.start).not.toHaveBeenCalled();
      },
    );

    it("starts no second restore while the output is already being recovered", async () => {
      const persistedConfig = createRealOutputConfig();
      mockOutputStoreGetConfig.mockReturnValue(persistedConfig);
      const outputSupervisor = createOutputSupervisor();
      const manager = new GraphicsManager({
        createRenderer,
        runtimeInitService: {
          initialize: jest.fn(async () => undefined),
          applyPersistedOutput: jest.fn(),
        },
        outputSupervisor: outputSupervisor as never,
      });
      presence(manager, false);

      await manager.restoreOutputOnStart();
      await manager.restoreOutputOnStart();
      // A web app that still sends mode_activate.
      await manager.applyPersistedOutput();

      expect(outputSupervisor.start).toHaveBeenCalledTimes(1);
    });

    it("a recovery attempt that fails is quiet: no graphics_error, the reason once as a status", async () => {
      jest.useFakeTimers();
      try {
        let helperStarts = true;
        let lifecycleHandler: ((event: unknown) => void) | null = null;
        const adapter = {
          configure: jest.fn(async () => {
            if (!helperStarts) {
              throw new Error("device is held by another application");
            }
          }),
          stop: jest.fn().mockResolvedValue(undefined),
          sendFrame: jest.fn(),
          onLifecycle: jest.fn((handler: (event: unknown) => void) => {
            lifecycleHandler = handler;
            return () => undefined;
          }),
        };
        const publishGraphicsError = jest.fn();
        const manager = new GraphicsManager({
          createRenderer,
          selectOutputAdapter: async () => adapter as never,
          isDevelopmentMode: () => true,
          publishGraphicsError,
        });
        presence(manager, true);
        await manager.initialize();
        await manager.configureOutputs(createRealOutputConfig());

        helperStarts = false;
        lifecycleHandler?.({
          type: "exited",
          code: 1,
          signal: null,
          requested: false,
          lastStderr: [],
        });
        // The exit itself is announced once.
        expect(publishGraphicsError).toHaveBeenCalledTimes(1);
        publishGraphicsError.mockClear();

        await jest.advanceTimersByTimeAsync(2400 + 4800 + 9600 + 19200);

        expect(adapter.configure.mock.calls.length).toBeGreaterThan(3);
        expect(publishGraphicsError).not.toHaveBeenCalled();
        expect(manager.getStatus()).toMatchObject({
          outputStatus: "error",
          lastOutputError: expect.objectContaining({
            message: expect.stringContaining("device is held by another application"),
          }),
        });

        // The device is free again: the output comes back by itself.
        helperStarts = true;
        await jest.advanceTimersByTimeAsync(60_000 * 1.2);

        expect(manager.getStatus()).toMatchObject({
          outputsConfigured: true,
          outputStatus: "ready",
          lastOutputError: null,
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it("describes the output for the connection list", async () => {
      const persistedConfig = createRealOutputConfig();
      mockOutputStoreGetConfig.mockReturnValue(persistedConfig);
      const outputSupervisor = createOutputSupervisor();
      const manager = new GraphicsManager({
        createRenderer,
        runtimeInitService: {
          initialize: jest.fn(async () => undefined),
          applyPersistedOutput: jest.fn(),
        },
        outputSupervisor: outputSupervisor as never,
      });
      presence(manager, false);
      const changes = jest.fn();
      manager.onOutputConnectionChange(changes);

      expect(manager.getOutputConnectionView()).toMatchObject({
        // Saved, but nothing started yet.
        config: persistedConfig,
        ready: false,
        configuring: false,
        lastError: null,
      });

      await manager.restoreOutputOnStart();

      expect(changes).toHaveBeenCalled();
      expect(manager.getOutputConnectionView()).toMatchObject({
        config: persistedConfig,
        ready: false,
        lastError: expect.objectContaining({ code: "output_device_not_found" }),
      });
    });
  });

  it("initialize does not apply the persisted output; applyPersistedOutput does", async () => {
    const persistedConfig = createValidConfig();
    const applyPersistedOutput = jest.fn(async () => ({
      persistedApplyFailed: false,
      persistedConfig,
    }));
    const manager = new GraphicsManager({
      createRenderer,
      runtimeInitService: {
        initialize: jest.fn(async () => undefined),
        applyPersistedOutput,
      },
    });

    await manager.initialize();

    expect(applyPersistedOutput).not.toHaveBeenCalled();
    expect(manager.getStatus()).toMatchObject({
      outputsConfigured: false,
      outputStatus: "unconfigured",
    });

    await manager.applyPersistedOutput();

    expect(applyPersistedOutput).toHaveBeenCalledTimes(1);
  });

  it("keeps lastOutputError and outputStatus=error when the persisted apply fails and does not re-apply while recovery is active", async () => {
    const persistedConfig = createValidConfig();
    let recoveryActive = false;
    const outputSupervisor = {
      start: jest.fn(() => {
        recoveryActive = true;
      }),
      cancel: jest.fn(),
      reset: jest.fn(),
      getState: jest.fn(() => ({
        active: recoveryActive,
        reason: recoveryActive ? "init_failed" : null,
        attempt: 0,
        nextRetryAt: null,
      })),
    };
    const applyPersistedOutput = jest.fn(async () => ({
      persistedApplyFailed: true,
      persistedConfig,
    }));
    const manager = new GraphicsManager({
      createRenderer,
      runtimeInitService: {
        initialize: jest.fn(async () => undefined),
        applyPersistedOutput,
      },
      outputSupervisor: outputSupervisor as never,
    });

    await manager.initialize();
    await manager.applyPersistedOutput();

    expect(manager.getStatus()).toMatchObject({
      outputStatus: "error",
      lastOutputError: expect.objectContaining({ code: "output_helper_error" }),
    });
    expect(outputSupervisor.start).toHaveBeenCalledWith({
      reason: "init_failed",
      config: persistedConfig,
    });

    // A second activation (another client, a reload) must not start a second
    // apply next to the supervisor's recovery loop.
    await manager.applyPersistedOutput();
    expect(applyPersistedOutput).toHaveBeenCalledTimes(1);
    expect(outputSupervisor.start).toHaveBeenCalledTimes(1);
  });

  it("applyPersistedOutput is idempotent once an output is configured and publishes the configured status", async () => {
    // A non-stub key: the snapshot reports outputsConfigured=false for "stub".
    const persistedConfig = { ...createValidConfig(), outputKey: "framebus" as const };
    mockOutputStoreGetConfig.mockReturnValue(persistedConfig);
    const adapter = {
      configure: jest.fn(async () => undefined),
      stop: jest.fn(async () => undefined),
      sendFrame: jest.fn(),
    };
    const selectOutputAdapter = jest.fn(async () => adapter as never);
    const publishBridgeEvent = jest.fn();
    setBridgeContext({
      ...getBridgeContext(),
      publishBridgeEvent,
    });
    const manager = new GraphicsManager({
      createRenderer,
      selectOutputAdapter,
    });

    await manager.initialize();
    expect(selectOutputAdapter).not.toHaveBeenCalled();

    const first = manager.applyPersistedOutput();
    const second = manager.applyPersistedOutput();
    await Promise.all([first, second]);
    await manager.applyPersistedOutput();

    expect(selectOutputAdapter).toHaveBeenCalledTimes(1);
    expect(adapter.configure).toHaveBeenCalledWith(persistedConfig);
    expect(manager.getStatus()).toMatchObject({
      outputsConfigured: true,
      outputStatus: "ready",
      outputConfig: persistedConfig,
    });
    expect(publishBridgeEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "graphics_status",
        data: expect.objectContaining({
          reason: "outputs_configured",
          outputsConfigured: true,
        }),
      }),
    );
  });

  it("publishes pendingOutputConfig while recovery is active", async () => {
    const pendingConfig = createValidConfig();
    const manager = new GraphicsManager({
      createRenderer,
      runtimeInitService: { initialize: jest.fn(async () => undefined) },
      outputSupervisor: {
        start: jest.fn(),
        cancel: jest.fn(),
        reset: jest.fn(),
        getState: jest.fn(() => ({
          active: true,
          reason: "init_failed",
          attempt: 2,
          nextRetryAt: 1234,
          config: pendingConfig,
        })),
      } as never,
    });

    await manager.initialize();

    expect(manager.getStatus()).toMatchObject({
      pendingOutputConfig: pendingConfig,
      outputRecovery: {
        active: true,
        reason: "init_failed",
        attempt: 2,
        nextRetryAt: 1234,
      },
    });
  });

  it("manual configureOutputs cancels the supervisor", async () => {
    const outputSupervisor = {
      start: jest.fn(),
      cancel: jest.fn(),
      reset: jest.fn(),
      getState: jest.fn(() => ({ active: false, reason: null, attempt: 0, nextRetryAt: null })),
    };
    const manager = new GraphicsManager({
      createRenderer,
      runtimeInitService: { initialize: jest.fn(async () => undefined) },
      outputTransitionService: {
        waitForTransition: jest.fn(async () => undefined),
        runAtomicTransition: jest.fn(async () => undefined),
      },
      isDevelopmentMode: () => true,
      outputSupervisor: outputSupervisor as never,
    });

    await manager.configureOutputs(createValidConfig());

    expect(outputSupervisor.cancel).toHaveBeenCalledWith("manual");
    expect(outputSupervisor.reset).toHaveBeenCalled();
  });

  it("handles output adapter stop failure during shutdown", async () => {
    const stubAdapterForShutdown = {
      configure: jest.fn().mockResolvedValue(undefined),
      stop: jest.fn().mockRejectedValue(new Error("stop failed")),
      sendFrame: jest.fn(),
    };
    const manager = new GraphicsManager({
      createRenderer,
      selectOutputAdapter: async () => stubAdapterForShutdown as never,
      isDevelopmentMode: () => true,
    });
    await manager.initialize();
    await manager.configureOutputs(createValidConfig());

    const logger = getBridgeContext().logger as { warn: jest.Mock };
    await manager.shutdown();

    expect(stubAdapterForShutdown.stop).toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Output adapter stop failed")
    );
  });

  it("handles renderer shutdown failure during shutdown", async () => {
    const renderer = createRenderer();
    (renderer.shutdown as jest.Mock).mockRejectedValueOnce(
      new Error("shutdown failed")
    );
    const manager = new GraphicsManager({
      createRenderer: () => renderer,
      runtimeInitService: { initialize: jest.fn(async () => undefined) },
      outputTransitionService: {
        waitForTransition: jest.fn(async () => undefined),
        runAtomicTransition: jest.fn(async () => undefined),
      },
    });
    await manager.initialize();

    const logger = getBridgeContext().logger as { warn: jest.Mock };
    await manager.shutdown();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Renderer shutdown failed")
    );
  });
});

describe("GraphicsManager with configured outputs", () => {
  const stubAdapter = {
    configure: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
    sendFrame: jest.fn(),
  };

  function createManagerWithRealTransition(
    renderer?: GraphicsRenderer,
    extraDeps: Partial<ConstructorParameters<typeof GraphicsManager>[0]> = {},
  ) {
    const r = renderer ?? createRenderer();
    return new GraphicsManager({
      createRenderer: () => r,
      selectOutputAdapter: async () => stubAdapter as never,
      isDevelopmentMode: () => true,
      ...extraDeps,
    });
  }

  function createUsageRecorder() {
    return {
      recordLayerShown: jest.fn(),
      recordLayerHidden: jest.fn(),
      recordCallStarted: jest.fn(),
      recordCallEnded: jest.fn(),
    };
  }

  beforeEach(() => {
    setBridgeContext({
      userDataDir: "/tmp/bridge-data",
      logPath: "/tmp/bridge.log",
      logger: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      },
      publishBridgeEvent: jest.fn(),
    });
    jest.clearAllMocks();
    mockValidateTemplate.mockReturnValue({ assetIds: new Set<string>() });
  });

  it("sendLayer succeeds after configureOutputs and renders layer", async () => {
    const manager = createManagerWithRealTransition();
    await manager.initialize();
    await manager.configureOutputs(createValidConfig());

    const payload = createTestPatternPayload();
    await manager.sendLayer(payload);

    const status = manager.getStatus();
    expect(status.outputConfig).not.toBeNull();
    expect(status.layers).toHaveLength(1);
    expect(status.layers[0]).toMatchObject({
      layerId: "test-pattern",
      category: "overlays",
    });
  });

  it("renders the incoming preset layer BEFORE removing the replaced category", async () => {
    // Field flicker that survived the same-id fix: switching between presets
    // whose graphics live in different categories (overlay <-> lower third)
    // tore the old layer down first, so the output dropped to the idle frame
    // between the two graphics. The removal is deferred until the new layer
    // is live, which turns the switch into a crossfade.
    const callOrder: string[] = [];
    const renderer = createRenderer();
    (renderer.renderLayer as jest.Mock).mockImplementation(async (data: { layerId: string }) => {
      callOrder.push(`render:${data.layerId}`);
    });
    (renderer.removeLayer as jest.Mock).mockImplementation(async (layerId: string) => {
      callOrder.push(`remove:${layerId}`);
    });
    const manager = createManagerWithRealTransition(renderer);
    await manager.initialize();
    await manager.configureOutputs(createValidConfig());

    const base = createTestPatternPayload();
    await manager.sendLayer({
      ...base,
      layerId: "overlays-old",
      category: "overlays",
      presetId: "preset-a",
    });
    await manager.sendLayer({
      ...base,
      layerId: "lower-thirds-new",
      category: "lower-thirds",
      presetId: "preset-b",
    });

    const renderNew = callOrder.indexOf("render:lower-thirds-new");
    const removeOld = callOrder.indexOf("remove:overlays-old");
    expect(renderNew).toBeGreaterThanOrEqual(0);
    expect(removeOld).toBeGreaterThanOrEqual(0);
    expect(renderNew).toBeLessThan(removeOld);
  });

  it("projects browser_input layers into browser runtime without renderer frames", async () => {
    const renderer = createRenderer();
    const browserInputRuntime = {
      configure: jest.fn(),
      clearLayers: jest.fn(),
      upsertLayer: jest.fn(),
      updateValues: jest.fn(),
      updateLayout: jest.fn(),
      removeLayer: jest.fn(),
      removePreset: jest.fn(),
      reportError: jest.fn(),
      subscribe: jest.fn(() => () => undefined),
      getStatus: jest.fn(() => ({
        mode: "browser_input" as const,
        ready: true,
        stateStatus: "ready" as const,
        stateValid: true,
        browserInputUrl: "http://127.0.0.1:8787/graphics/browser-input",
        browserInputWsUrl: "ws://127.0.0.1:8787/graphics/browser-input/ws",
        recommendedInputName: "Broadify Browser Input",
        transport: "websocket" as const,
        browserClientCount: 0,
        lastBrowserClientSeenAt: null,
        stateVersion: 1,
        format: { width: 1920, height: 1080, fps: 50 },
        lastError: null,
      })),
    };
    const manager = new GraphicsManager({
      createRenderer: () => renderer,
      selectOutputAdapter: async () => stubAdapter as never,
      isDevelopmentMode: () => true,
      browserInputRuntime,
    });
    await manager.initialize();
    await manager.configureOutputs({
      ...createValidConfig(),
      outputKey: "browser_input",
    });

    await manager.sendLayer(createTestPatternPayload());

    expect(browserInputRuntime.configure).toHaveBeenCalled();
    expect(browserInputRuntime.subscribe).toHaveBeenCalled();
    expect(browserInputRuntime.upsertLayer).toHaveBeenCalledWith(
      expect.objectContaining({
        layerId: "test-pattern",
      })
    );
    expect(renderer.renderLayer).not.toHaveBeenCalled();
  });

  it("reports state inconsistency for browser_input value updates on missing layers", async () => {
    const browserInputRuntime = {
      configure: jest.fn(),
      clearLayers: jest.fn(),
      upsertLayer: jest.fn(),
      updateValues: jest.fn(),
      updateLayout: jest.fn(),
      removeLayer: jest.fn(),
      removePreset: jest.fn(),
      reportError: jest.fn(),
      subscribe: jest.fn(() => () => undefined),
      getStatus: jest.fn(() => null),
    };
    const manager = new GraphicsManager({
      createRenderer,
      selectOutputAdapter: async () => stubAdapter as never,
      isDevelopmentMode: () => true,
      browserInputRuntime,
    });
    await manager.initialize();
    await manager.configureOutputs({
      ...createValidConfig(),
      outputKey: "browser_input",
    });

    await expect(
      manager.updateValues({
        layerId: "missing-layer",
        values: { title: "x" },
      })
    ).rejects.toThrow("Layer not found");

    expect(browserInputRuntime.reportError).toHaveBeenCalledWith(
      "state_inconsistent",
      expect.stringContaining("missing-layer")
    );
  });

  describe("browser-input runtime ownership", () => {
    const createFrameBusConfig = () => ({
      outputKey: "framebus" as const,
      targets: {},
      format: { width: 1920, height: 1080, fps: 30 },
      range: "full" as const,
      colorspace: "rec709" as const,
    });
    const createMeetingPlaneManager = (plane: "back" | "front") =>
      createManagerWithRealTransition(undefined, {
        sourceId: `meeting-${plane}`,
        frameBusOverrides: { name: `bfy-meet-gfx-${plane}`, slotCount: 3 },
        persistOutputConfig: false,
      });

    afterEach(() => {
      jest.restoreAllMocks();
      browserInputRuntime.configure(null);
    });

    it("a manager built without an injected runtime never touches the shared runtime", async () => {
      const mutators = [
        "configure",
        "clearLayers",
        "upsertLayer",
        "updateValues",
        "updateLayout",
        "removeLayer",
        "removePreset",
        "reportError",
        "markBrowserClientSeen",
        "registerBrowserClient",
        "unregisterBrowserClient",
      ] as const;
      const spies = mutators.map((mutator) =>
        jest.spyOn(browserInputRuntime, mutator),
      );
      const subscribe = jest.spyOn(browserInputRuntime, "subscribe");
      // Every mutator bumps the state version, so this also covers mutators
      // added to the runtime after this list was written.
      const stateVersionBefore = browserInputRuntime.getSnapshot().stateVersion;

      const manager = createMeetingPlaneManager("back");
      await manager.initialize();
      await manager.configureOutputs(createFrameBusConfig());
      await manager.sendLayer(createTestPatternPayload());
      await manager.updateValues({ layerId: "test-pattern", values: {} });
      await manager.removeLayer({ layerId: "test-pattern" });
      await manager.shutdown();

      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
      }
      expect(subscribe).not.toHaveBeenCalled();
      expect(browserInputRuntime.getSnapshot().stateVersion).toBe(
        stateVersionBefore,
      );
      expect(manager.getStatus().browserInput).toBeNull();
    });

    it("a Studio manager on browser_input keeps its layers and status while two other managers configure framebus and shut down", async () => {
      const studio = createManagerWithRealTransition(undefined, {
        browserInputRuntime,
      });
      await studio.initialize();
      await studio.configureOutputs({
        ...createValidConfig(),
        outputKey: "browser_input",
      });
      await studio.sendLayer(createTestPatternPayload());
      const expectStudioBrowserInputIntact = () => {
        expect(
          browserInputRuntime.getSnapshot().layers.map((layer) => layer.layerId),
        ).toEqual(["test-pattern"]);
        expect(browserInputRuntime.getStatus()).toMatchObject({
          mode: "browser_input",
          stateStatus: "ready",
        });
        expect(studio.getStatus().browserInput).toMatchObject({
          mode: "browser_input",
          stateStatus: "ready",
        });
      };
      expectStudioBrowserInputIntact();

      const back = createMeetingPlaneManager("back");
      const front = createMeetingPlaneManager("front");
      for (const meetingManager of [back, front]) {
        await meetingManager.initialize();
        await meetingManager.configureOutputs(createFrameBusConfig());
      }
      expectStudioBrowserInputIntact();

      await back.shutdown();
      await front.shutdown();
      expectStudioBrowserInputIntact();

      // The vMix page still follows the Studio session afterwards.
      await studio.removeLayer({ layerId: "test-pattern" });
      expect(browserInputRuntime.getSnapshot().layers).toEqual([]);
      expect(browserInputRuntime.getStatus()).toMatchObject({
        stateStatus: "empty",
      });
    });

    it("the Studio singleton projects browser_input layers into the shared runtime the vMix route serves", async () => {
      const savedEnv = { ...process.env };
      // No renderer child and no output validation for the real singleton.
      process.env.BRIDGE_GRAPHICS_RENDERER = "stub";
      process.env.DEVELOPMENT = "true";
      try {
        // Own module registry: the singleton is built at import with this env.
        await jest.isolateModulesAsync(async () => {
          const bridgeContext = await import("../bridge-context.js");
          bridgeContext.setBridgeContext(getBridgeContext());
          const { browserInputRuntime: sharedRuntime } = await import(
            "./browser-input-runtime.js"
          );
          const { graphicsManager } = await import("./graphics-manager.js");

          await graphicsManager.configureOutputs({
            ...createValidConfig(),
            outputKey: "browser_input",
          });
          await graphicsManager.sendLayer(createTestPatternPayload());

          expect(
            sharedRuntime.getSnapshot().layers.map((layer) => layer.layerId),
          ).toEqual(["test-pattern"]);
          expect(sharedRuntime.getStatus()).toMatchObject({
            mode: "browser_input",
            stateStatus: "ready",
          });
          expect(graphicsManager.getStatus().browserInput).toMatchObject({
            mode: "browser_input",
            stateStatus: "ready",
          });

          await graphicsManager.shutdown();
          expect(sharedRuntime.getStatus()).toBeNull();
        });
      } finally {
        for (const key of Object.keys(process.env)) {
          if (!(key in savedEnv)) {
            delete process.env[key];
          }
        }
        Object.assign(process.env, savedEnv);
      }
    });
  });

  it("sendLayer rejects when durationMs is set without presetId", async () => {
    const manager = createManagerWithRealTransition();
    await manager.initialize();
    await manager.configureOutputs(createValidConfig());

    const payload = {
      ...createTestPatternPayload(),
      durationMs: 5000,
      presetId: undefined,
    };

    await expect(manager.sendLayer(payload)).rejects.toThrow(
      "Preset ID is required when durationMs is set"
    );
  });

  it("sendLayer logs format mismatch when bundle manifest render differs from output", async () => {
    const manager = createManagerWithRealTransition();
    const logger = getBridgeContext().logger as { warn: jest.Mock };
    await manager.initialize();
    await manager.configureOutputs(createValidConfig());

    const payload = {
      ...createTestPatternPayload(),
      bundle: {
        ...createTestPatternPayload().bundle,
        manifest: {
          ...createTestPatternPayload().bundle.manifest,
          render: { width: 1280, height: 720, fps: 60 },
        },
      },
    };
    await manager.sendLayer(payload);

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Bundle manifest render format mismatch")
    );
  });

  it("sendLayer rejects invalid payload schema", async () => {
    const manager = createManagerWithRealTransition();
    await manager.initialize();
    await manager.configureOutputs(createValidConfig());

    await expect(manager.sendLayer({ invalid: "payload" })).rejects.toThrow();
  });

  it("updateValues updates layer values", async () => {
    const renderer = createRenderer();
    const manager = createManagerWithRealTransition(renderer);
    await manager.initialize();
    await manager.configureOutputs(createValidConfig());
    await manager.sendLayer(createTestPatternPayload());

    await manager.updateValues({
      layerId: "test-pattern",
      values: { title: "Updated" },
    });

    expect(renderer.updateValues).toHaveBeenCalledWith(
      "test-pattern",
      expect.objectContaining({ title: "Updated" }),
      expect.any(Object)
    );
  });

  it("updateValues throws when layer not found", async () => {
    const manager = createManagerWithRealTransition();
    await manager.initialize();
    await manager.configureOutputs(createValidConfig());

    await expect(
      manager.updateValues({
        layerId: "nonexistent",
        values: { x: 1 },
      })
    ).rejects.toThrow("Layer not found");
  });

  it("updateLayout updates layer layout", async () => {
    const renderer = createRenderer();
    const manager = createManagerWithRealTransition(renderer);
    await manager.initialize();
    await manager.configureOutputs(createValidConfig());
    await manager.sendLayer(createTestPatternPayload());

    await manager.updateLayout({
      layerId: "test-pattern",
      layout: { x: 100, y: 200, scale: 1.5 },
      zIndex: 10,
    });

    expect(renderer.updateLayout).toHaveBeenCalledWith(
      "test-pattern",
      { x: 100, y: 200, scale: 1.5 },
      10
    );
  });

  it("updateLayout throws when layer not found", async () => {
    const manager = createManagerWithRealTransition();
    await manager.initialize();
    await manager.configureOutputs(createValidConfig());

    await expect(
      manager.updateLayout({
        layerId: "nonexistent",
        layout: { x: 0, y: 0, scale: 1 },
      })
    ).rejects.toThrow("Layer not found");
  });

  it("removeLayer returns early when layer not found", async () => {
    const renderer = createRenderer();
    const manager = createManagerWithRealTransition(renderer);
    await manager.initialize();
    await manager.configureOutputs(createValidConfig());

    await manager.removeLayer({ layerId: "nonexistent" });

    expect(renderer.removeLayer).not.toHaveBeenCalled();
  });

  it("removeLayer removes existing layer", async () => {
    const renderer = createRenderer();
    const manager = createManagerWithRealTransition(renderer);
    await manager.initialize();
    await manager.configureOutputs(createValidConfig());
    await manager.sendLayer(createTestPatternPayload());

    await manager.removeLayer({ layerId: "test-pattern" });

    expect(renderer.removeLayer).toHaveBeenCalledWith("test-pattern");
    const status = manager.getStatus();
    expect(status.layers).toHaveLength(0);
  });

  it("removePreset removes preset by id", async () => {
    const manager = createManagerWithRealTransition();
    await manager.initialize();
    await manager.configureOutputs(createValidConfig());
    await manager.sendLayer({
      ...createTestPatternPayload(),
      presetId: "preset-1",
      durationMs: 10000,
    });

    await manager.removePreset({ presetId: "preset-1" });

    const status = manager.getStatus();
    expect(status.activePreset).toBeNull();
  });

  it("sendTestPattern clears layers and sends test pattern", async () => {
    const manager = createManagerWithRealTransition();
    await manager.initialize();
    await manager.configureOutputs(createValidConfig());
    await manager.sendLayer(createTestPatternPayload());

    await manager.sendTestPattern();

    const status = manager.getStatus();
    expect(status.layers).toHaveLength(1);
    expect(status.layers[0].layerId).toBe("test-pattern");
  });

  it("getStatus returns activePreset when preset is active", async () => {
    const manager = createManagerWithRealTransition();
    await manager.initialize();
    await manager.configureOutputs(createValidConfig());
    await manager.sendLayer({
      ...createTestPatternPayload(),
      presetId: "preset-1",
      durationMs: 5000,
    });

    const status = manager.getStatus();

    expect(status.activePreset).not.toBeNull();
    expect(status.activePreset?.presetId).toBe("preset-1");
    expect(status.activePresets).toHaveLength(1);
  });

  it("keeps background preset active after sending a foreground preset", async () => {
    const manager = createManagerWithRealTransition();
    await manager.initialize();
    await manager.configureOutputs(createValidConfig());
    await manager.sendLayer({
      ...createTestPatternPayload(),
      layerId: "background-layer",
      category: "backgrounds",
      zIndex: 0,
      presetId: "background-preset",
    });
    await manager.sendLayer({
      ...createTestPatternPayload(),
      layerId: "foreground-layer",
      category: "overlays",
      zIndex: 20,
      presetId: "foreground-preset",
    });

    const status = manager.getStatus();
    const activePresetIds = status.activePresets.map(
      (preset) => preset.presetId
    );

    expect(activePresetIds).toEqual([
      "background-preset",
      "foreground-preset",
    ]);
    expect(status.layers).toHaveLength(2);
    expect(status.activePreset?.presetId).toBe("foreground-preset");
  });

  it("surfaces reportPresetId in activePresets without owning the preset", async () => {
    const manager = createManagerWithRealTransition();
    await manager.initialize();
    await manager.configureOutputs(createValidConfig());
    await manager.sendLayer({
      ...createTestPatternPayload(),
      layerId: "report-layer",
      category: "lower-thirds",
      reportPresetId: "preset-meeting-1",
    });

    const status = manager.getStatus();

    // Reported for cross-client badge sync...
    expect(status.activePresets.map((preset) => preset.presetId)).toEqual([
      "preset-meeting-1",
    ]);
    // ...but never taken as the owned/active preset (no ownership, no timer).
    expect(status.activePreset).toBeNull();
  });

  it("publishes a graphics_status event on reportPresetId send and remove", async () => {
    const manager = createManagerWithRealTransition();
    await manager.initialize();
    await manager.configureOutputs(createValidConfig());
    const publish = getBridgeContext().publishBridgeEvent as jest.Mock;

    const graphicsStatusEvents = () =>
      publish.mock.calls.filter(([event]) => event?.event === "graphics_status");

    const beforeSend = graphicsStatusEvents().length;
    await manager.sendLayer({
      ...createTestPatternPayload(),
      layerId: "report-layer",
      category: "lower-thirds",
      reportPresetId: "preset-meeting-1",
    });
    // The reporting-only send must broadcast status so control clients see it
    // become active live (regression: it previously only surfaced on resync).
    expect(graphicsStatusEvents().length).toBeGreaterThan(beforeSend);
    const sendEvent = graphicsStatusEvents().at(-1)?.[0];
    expect(
      sendEvent.data.activePresets.map((p: { presetId: string }) => p.presetId)
    ).toContain("preset-meeting-1");

    const beforeRemove = graphicsStatusEvents().length;
    await manager.removeLayer({ layerId: "report-layer" });
    expect(graphicsStatusEvents().length).toBeGreaterThan(beforeRemove);
    const removeEvent = graphicsStatusEvents().at(-1)?.[0];
    expect(removeEvent.data.activePresets).toHaveLength(0);
  });

  it("does not remove other layers when a reportPresetId is sent (no ownership sweep)", async () => {
    const manager = createManagerWithRealTransition();
    await manager.initialize();
    await manager.configureOutputs(createValidConfig());
    // An independent, non-preset layer (mirrors the meeting content layer).
    await manager.sendLayer({
      ...createTestPatternPayload(),
      layerId: "content-layer",
      category: "overlays",
      zIndex: 20,
    });
    // A reporting-only preset layer in the SAME (non-background) replace group:
    // a real presetId here would sweep "content-layer"; reportPresetId must not.
    await manager.sendLayer({
      ...createTestPatternPayload(),
      layerId: "report-layer",
      category: "lower-thirds",
      zIndex: 30,
      reportPresetId: "preset-meeting-1",
    });

    const status = manager.getStatus();
    const layerIds = status.layers.map(
      (layer) => (layer as { layerId: string }).layerId
    );

    expect(layerIds).toContain("content-layer");
    expect(layerIds).toContain("report-layer");
    expect(status.activePreset).toBeNull();
  });

  describe("layer canvas", () => {
    const CANVAS = { width: 1080, height: 1920 };

    const createConfiguredManager = async () => {
      const renderer = createRenderer();
      const manager = createManagerWithRealTransition(renderer);
      await manager.initialize();
      await manager.configureOutputs(createValidConfig());
      const renderLayer = renderer.renderLayer as jest.Mock;
      return { manager, renderLayer };
    };

    it("renders a graphics_send without a canvas as before: no canvas reaches the renderer", async () => {
      const { manager, renderLayer } = await createConfiguredManager();

      await manager.sendLayer(createTestPatternPayload());

      expect(renderLayer).toHaveBeenCalledTimes(1);
      expect("canvas" in renderLayer.mock.calls[0][0]).toBe(false);
    });

    it("hands the canvas of a graphics_send to the renderer", async () => {
      const { manager, renderLayer } = await createConfiguredManager();

      await manager.sendLayer({ ...createTestPatternPayload(), canvas: CANVAS });

      expect(renderLayer).toHaveBeenCalledWith(
        expect.objectContaining({ layerId: "test-pattern", canvas: CANVAS }),
      );
    });

    it("follows the latest graphics_send of a layer: another canvas, then none", async () => {
      const { manager, renderLayer } = await createConfiguredManager();

      await manager.sendLayer({ ...createTestPatternPayload(), canvas: CANVAS });
      await manager.sendLayer({
        ...createTestPatternPayload(),
        canvas: { width: 720, height: 1280 },
      });
      await manager.sendLayer(createTestPatternPayload());

      expect(renderLayer.mock.calls.map(([input]) => input.canvas)).toEqual([
        CANVAS,
        { width: 720, height: 1280 },
        undefined,
      ]);
      expect("canvas" in renderLayer.mock.calls[2][0]).toBe(false);
    });

    it("rejects an invalid canvas like any other invalid field", async () => {
      const { manager, renderLayer } = await createConfiguredManager();

      await expect(
        manager.sendLayer({
          ...createTestPatternPayload(),
          canvas: { width: 8, height: 1920 },
        }),
      ).rejects.toThrow();
      expect(renderLayer).not.toHaveBeenCalled();
    });
  });

  describe("usage tracking", () => {
    it("reports shown with plane identity and preset ids", async () => {
      const usageRecorder = createUsageRecorder();
      const manager = createManagerWithRealTransition(undefined, {
        usageRecorder,
      });
      await manager.initialize();
      await manager.configureOutputs(createValidConfig());

      await manager.sendLayer({
        ...createTestPatternPayload(),
        layerId: "overlays-tracked",
        category: "overlays",
        presetId: "preset-a",
      });

      expect(usageRecorder.recordLayerShown).toHaveBeenCalledWith({
        source: "studio",
        layerId: "overlays-tracked",
        category: "overlays",
        presetId: "preset-a",
        reportPresetId: undefined,
      });
      expect(usageRecorder.recordLayerHidden).not.toHaveBeenCalled();
    });

    it("reports the replaced cross-category layer as hidden after the new one is shown", async () => {
      const usageRecorder = createUsageRecorder();
      const manager = createManagerWithRealTransition(undefined, {
        usageRecorder,
      });
      await manager.initialize();
      await manager.configureOutputs(createValidConfig());

      const base = createTestPatternPayload();
      await manager.sendLayer({
        ...base,
        layerId: "overlays-old",
        category: "overlays",
        presetId: "preset-a",
      });
      await manager.sendLayer({
        ...base,
        layerId: "lower-thirds-new",
        category: "lower-thirds",
        presetId: "preset-b",
      });

      expect(usageRecorder.recordLayerHidden).toHaveBeenCalledWith({
        source: "studio",
        layerId: "overlays-old",
        reason: "preset_replace",
      });
      const shownOrder = usageRecorder.recordLayerShown.mock.invocationCallOrder;
      const hiddenOrder =
        usageRecorder.recordLayerHidden.mock.invocationCallOrder;
      // Crossfade order: the new layer is on air before the old one closes.
      expect(shownOrder[1]).toBeLessThan(hiddenOrder[0]);
    });

    it("closes all intervals when the test pattern clears active layers", async () => {
      const usageRecorder = createUsageRecorder();
      const manager = createManagerWithRealTransition(undefined, {
        usageRecorder,
      });
      await manager.initialize();
      await manager.configureOutputs(createValidConfig());
      await manager.sendLayer({
        ...createTestPatternPayload(),
        layerId: "overlays-active",
        category: "overlays",
      });

      await manager.sendTestPattern();

      expect(usageRecorder.recordLayerHidden).toHaveBeenCalledWith({
        source: "studio",
        layerId: "overlays-active",
        reason: "clear_all_layers",
      });
    });

    it("closes open intervals on shutdown", async () => {
      const usageRecorder = createUsageRecorder();
      const manager = createManagerWithRealTransition(undefined, {
        usageRecorder,
      });
      await manager.initialize();
      await manager.configureOutputs(createValidConfig());
      await manager.sendLayer({
        ...createTestPatternPayload(),
        layerId: "overlays-open",
        category: "overlays",
      });

      await manager.shutdown();

      expect(usageRecorder.recordLayerHidden).toHaveBeenCalledWith({
        source: "studio",
        layerId: "overlays-open",
        reason: "shutdown",
      });
    });

    it("does not report hidden for layers that never rendered", async () => {
      const usageRecorder = createUsageRecorder();
      const renderer = createRenderer();
      (renderer.renderLayer as jest.Mock).mockRejectedValue(
        new Error("render failed"),
      );
      const manager = createManagerWithRealTransition(renderer, {
        usageRecorder,
      });
      await manager.initialize();
      await manager.configureOutputs(createValidConfig());

      await expect(
        manager.sendLayer({
          ...createTestPatternPayload(),
          layerId: "overlays-failed",
          category: "overlays",
        }),
      ).rejects.toThrow("render failed");

      expect(usageRecorder.recordLayerShown).not.toHaveBeenCalled();
      expect(usageRecorder.recordLayerHidden).not.toHaveBeenCalled();
    });
  });

  describe("session event log (ADR-0008)", () => {
    const showUpdateHide = async (manager: GraphicsManager) => {
      await manager.initialize();
      await manager.configureOutputs(createValidConfig());
      await manager.sendLayer({
        ...createTestPatternPayload(),
        layerId: "lower-third",
        category: "lower-thirds",
        presetId: "preset-lt",
        values: { name: "Ada Lovelace", round: 2 },
      });
      await manager.updateValues({
        layerId: "lower-third",
        values: { title: "Guest" },
      });
      await manager.removeLayer({ layerId: "lower-third" });
    };

    it("hands no on-air graphic to the recorder without a post-production URL", async () => {
      await showUpdateHide(createManagerWithRealTransition());

      expect(recordSwitcherEvent).not.toHaveBeenCalled();
    });

    it("does not read the on-air text fields without a post-production URL", () => {
      const reads: PropertyKey[] = [];
      const values = new Proxy<Record<string, unknown>>(
        { name: "Ada Lovelace" },
        {
          get: (target, key) => {
            reads.push(key);
            return Reflect.get(target, key);
          },
          ownKeys: (target) => {
            reads.push("ownKeys");
            return Reflect.ownKeys(target);
          },
        },
      );
      const internals = createManagerWithRealTransition() as unknown as {
        recordSessionGraphic: (
          type: "graphic_shown",
          layerId: string,
          templateId: string | null,
          values: Record<string, unknown> | null,
        ) => void;
      };

      internals.recordSessionGraphic("graphic_shown", "lower-third", "preset-lt", values);

      expect(reads).toEqual([]);
      expect(recordSwitcherEvent).not.toHaveBeenCalled();
    });

    it("records shown, updated and hidden with the text fields once a post-production URL is set", async () => {
      setBridgeContext({
        ...getBridgeContext(),
        postproApiUrl: "https://postpro.example",
      });

      await showUpdateHide(createManagerWithRealTransition());

      expect(
        (recordSwitcherEvent as jest.Mock).mock.calls.map(([event]) => event),
      ).toEqual([
        {
          type: "graphic_shown",
          source: "studio",
          graphic_id: "lower-third",
          template_id: "preset-lt",
          fields: { name: "Ada Lovelace", round: "2" },
        },
        {
          type: "graphic_updated",
          source: "studio",
          graphic_id: "lower-third",
          template_id: "preset-lt",
          fields: { name: "Ada Lovelace", round: "2", title: "Guest" },
        },
        {
          type: "graphic_hidden",
          source: "studio",
          graphic_id: "lower-third",
          template_id: null,
          fields: null,
        },
      ]);
    });
  });
});
