import { setBridgeContext } from "../bridge-context.js";
import { GraphicsError } from "./graphics-errors.js";
import { GraphicsRuntimeInitService } from "./graphics-runtime-init-service.js";

const mockAssetRegistryInit = jest.fn().mockResolvedValue(undefined);
const mockOutputStoreInit = jest.fn().mockResolvedValue(undefined);
const mockGetConfig = jest.fn().mockReturnValue(null);
const mockClear = jest.fn().mockResolvedValue(undefined);

jest.mock("./asset-registry.js", () => ({
  assetRegistry: {
    initialize: () => mockAssetRegistryInit(),
    getAssetMap: () => ({}),
  },
}));

jest.mock("./output-config-store.js", () => ({
  outputConfigStore: {
    initialize: () => mockOutputStoreInit(),
    getConfig: () => mockGetConfig(),
    clear: () => mockClear(),
  },
}));

describe("GraphicsRuntimeInitService", () => {
  const mockLogger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };

  beforeEach(() => {
    setBridgeContext({
      userDataDir: "/tmp",
      logPath: "/tmp/bridge.log",
      logger: mockLogger,
    });
    jest.clearAllMocks();
    mockGetConfig.mockReturnValue(null);
  });

  it("initializes asset registry and output config store", async () => {
    const getRenderer = jest.fn().mockReturnValue({
      initialize: jest.fn().mockResolvedValue(undefined),
      setAssets: jest.fn().mockResolvedValue(undefined),
      onError: jest.fn(),
      configureSession: jest.fn(),
      renderLayer: jest.fn(),
      updateValues: jest.fn(),
      updateLayout: jest.fn(),
      removeLayer: jest.fn(),
      shutdown: jest.fn(),
    });
    const setRenderer = jest.fn();
    const setOutputAdapter = jest.fn();
    const setOutputConfig = jest.fn();
    const createStubRenderer = jest.fn().mockReturnValue({
      initialize: jest.fn().mockResolvedValue(undefined),
      setAssets: jest.fn().mockResolvedValue(undefined),
      onError: jest.fn(),
      configureSession: jest.fn(),
      renderLayer: jest.fn(),
      updateValues: jest.fn(),
      updateLayout: jest.fn(),
      removeLayer: jest.fn(),
      shutdown: jest.fn(),
    });
    const createStubOutputAdapter = jest.fn().mockReturnValue({
      configure: jest.fn(),
      stop: jest.fn(),
      sendFrame: jest.fn(),
    });

    const service = new GraphicsRuntimeInitService({
      getRenderer,
      setRenderer,
      setOutputAdapter,
      setOutputConfig,
      createStubRenderer,
      createStubOutputAdapter,
      selectOutputAdapter: jest.fn(),
      applyFrameBusConfig: jest.fn(),
      buildRendererConfig: jest.fn().mockReturnValue({}),
      reportOutputFailure: jest.fn(),
      reportRendererError: jest.fn(),
    });

    await service.initialize();

    expect(mockAssetRegistryInit).toHaveBeenCalled();
    expect(mockOutputStoreInit).toHaveBeenCalled();
    expect(getRenderer().initialize).toHaveBeenCalled();
    expect(mockLogger.info).toHaveBeenCalledWith(
      expect.stringContaining("Renderer initialized")
    );
  });

  it("falls back to stub renderer when init fails", async () => {
    const stubRenderer = {
      initialize: jest.fn().mockResolvedValue(undefined),
      setAssets: jest.fn().mockResolvedValue(undefined),
      onError: jest.fn(),
      configureSession: jest.fn(),
      renderLayer: jest.fn(),
      updateValues: jest.fn(),
      updateLayout: jest.fn(),
      removeLayer: jest.fn(),
      shutdown: jest.fn(),
    };
    const getRenderer = jest.fn().mockReturnValue({
      initialize: jest.fn().mockRejectedValue(new Error("init failed")),
      setAssets: jest.fn(),
      onError: jest.fn(),
      configureSession: jest.fn(),
      renderLayer: jest.fn(),
      updateValues: jest.fn(),
      updateLayout: jest.fn(),
      removeLayer: jest.fn(),
      shutdown: jest.fn(),
    });
    const setRenderer = jest.fn();

    const service = new GraphicsRuntimeInitService({
      getRenderer,
      setRenderer,
      setOutputAdapter: jest.fn(),
      setOutputConfig: jest.fn(),
      createStubRenderer: () => stubRenderer as never,
      createStubOutputAdapter: jest.fn(),
      selectOutputAdapter: jest.fn(),
      applyFrameBusConfig: jest.fn(),
      buildRendererConfig: jest.fn().mockReturnValue({}),
      reportOutputFailure: jest.fn(),
      reportRendererError: jest.fn(),
    });

    await service.initialize();

    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Renderer init failed, falling back to stub")
    );
    expect(setRenderer).toHaveBeenCalledWith(stubRenderer);
    expect(stubRenderer.initialize).toHaveBeenCalled();
  });

  it("initialize loads the persisted output config and applyPersistedOutput applies it", async () => {
    const persistedConfig = {
      version: 1 as const,
      outputKey: "stub" as const,
      targets: {},
      format: { width: 1920, height: 1080, fps: 50 },
      range: "legal" as const,
      colorspace: "auto" as const,
    };
    mockGetConfig.mockReturnValue(persistedConfig);

    const setOutputConfig = jest.fn();
    const applyFrameBusConfig = jest.fn();
    const buildRendererConfig = jest.fn().mockReturnValue({});
    const mockAdapter = {
      configure: jest.fn().mockResolvedValue(undefined),
      stop: jest.fn().mockResolvedValue(undefined),
      sendFrame: jest.fn(),
    };
    const selectOutputAdapter = jest.fn().mockResolvedValue(mockAdapter);

    const renderer = {
      initialize: jest.fn().mockResolvedValue(undefined),
      configureSession: jest.fn().mockResolvedValue(undefined),
      setAssets: jest.fn().mockResolvedValue(undefined),
      onError: jest.fn(),
      renderLayer: jest.fn(),
      updateValues: jest.fn(),
      updateLayout: jest.fn(),
      removeLayer: jest.fn(),
      shutdown: jest.fn(),
    };

    const service = new GraphicsRuntimeInitService({
      getRenderer: () => renderer as never,
      setRenderer: jest.fn(),
      setOutputAdapter: jest.fn(),
      setOutputConfig,
      createStubRenderer: jest.fn(),
      createStubOutputAdapter: jest.fn().mockReturnValue({}),
      selectOutputAdapter,
      applyFrameBusConfig,
      buildRendererConfig,
      reportOutputFailure: jest.fn(),
      reportRendererError: jest.fn(),
    });

    await service.initialize();

    // initialize() only loads and validates the persisted state. The output
    // is applied once the web app activates a Studio/Conference mode
    // (mode_activate), never at bridge start.
    expect(mockOutputStoreInit).toHaveBeenCalled();
    expect(mockLogger.info).toHaveBeenCalledWith(
      expect.stringContaining("Loaded persisted runtime state")
    );
    expect(setOutputConfig).not.toHaveBeenCalled();
    expect(renderer.configureSession).not.toHaveBeenCalled();
    expect(selectOutputAdapter).not.toHaveBeenCalled();

    await expect(service.applyPersistedOutput()).resolves.toEqual({
      persistedApplyFailed: false,
      persistedConfig,
    });

    expect(setOutputConfig).toHaveBeenCalledWith(persistedConfig);
    expect(applyFrameBusConfig).toHaveBeenCalledWith(persistedConfig);
    expect(renderer.configureSession).toHaveBeenCalled();
    expect(selectOutputAdapter).toHaveBeenCalledWith(persistedConfig);
    expect(mockAdapter.configure).toHaveBeenCalledWith(persistedConfig);
  });

  it("skips the shared store entirely when usePersistedOutputConfig is false", async () => {
    // The meeting planes run through the same manager class. Restoring the
    // shared store from them booted a meeting session config into a fresh
    // start; combined with persisting it, a meeting session overwrote the
    // studio output selection (field: startup restored "framebus" -> black).
    mockGetConfig.mockReturnValue({
      version: 1,
      outputKey: "framebus",
      targets: {},
      format: { width: 1920, height: 1080, fps: 30 },
      range: "full",
      colorspace: "rec709",
    });
    const setOutputConfig = jest.fn();
    const renderer = {
      initialize: jest.fn().mockResolvedValue(undefined),
      configureSession: jest.fn().mockResolvedValue(undefined),
      setAssets: jest.fn().mockResolvedValue(undefined),
      onError: jest.fn(),
      renderLayer: jest.fn(),
      updateValues: jest.fn(),
      updateLayout: jest.fn(),
      removeLayer: jest.fn(),
      shutdown: jest.fn(),
    };

    const service = new GraphicsRuntimeInitService({
      usePersistedOutputConfig: false,
      getRenderer: () => renderer as never,
      setRenderer: jest.fn(),
      setOutputAdapter: jest.fn(),
      setOutputConfig,
      createStubRenderer: jest.fn(),
      createStubOutputAdapter: jest.fn(),
      selectOutputAdapter: jest.fn(),
      applyFrameBusConfig: jest.fn(),
      buildRendererConfig: jest.fn(),
      reportOutputFailure: jest.fn(),
      reportRendererError: jest.fn(),
    });

    await service.initialize();

    expect(renderer.initialize).toHaveBeenCalled();
    expect(renderer.configureSession).not.toHaveBeenCalled();
    expect(setOutputConfig).not.toHaveBeenCalled();
  });

  it("on persisted config failure falls back to stub but KEEPS the store", async () => {
    mockGetConfig.mockReturnValue({
      version: 1,
      outputKey: "stub",
      targets: {},
      format: { width: 1920, height: 1080, fps: 50 },
      range: "legal",
      colorspace: "auto",
    });
    const setOutputConfig = jest.fn();
    const setOutputAdapter = jest.fn();
    const stubAdapter = { configure: jest.fn(), stop: jest.fn(), sendFrame: jest.fn() };
    const createStubOutputAdapter = jest.fn().mockReturnValue(stubAdapter);
    const renderer = {
      initialize: jest.fn().mockResolvedValue(undefined),
      configureSession: jest.fn().mockRejectedValue(new Error("session failed")),
      setAssets: jest.fn().mockResolvedValue(undefined),
      onError: jest.fn(),
      renderLayer: jest.fn(),
      updateValues: jest.fn(),
      updateLayout: jest.fn(),
      removeLayer: jest.fn(),
      shutdown: jest.fn(),
    };

    const service = new GraphicsRuntimeInitService({
      getRenderer: () => renderer as never,
      setRenderer: jest.fn(),
      setOutputAdapter,
      setOutputConfig,
      createStubRenderer: jest.fn(),
      createStubOutputAdapter,
      selectOutputAdapter: jest.fn().mockResolvedValue({ configure: jest.fn(), stop: jest.fn(), sendFrame: jest.fn() }),
      applyFrameBusConfig: jest.fn(),
      buildRendererConfig: jest.fn().mockReturnValue({}),
      reportOutputFailure: jest.fn(),
      reportRendererError: jest.fn(),
    });

    await service.initialize();
    await service.applyPersistedOutput();

    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to apply persisted output config")
    );
    expect(setOutputConfig).toHaveBeenCalledWith(null);
    expect(setOutputAdapter).toHaveBeenCalledWith(stubAdapter);
    // Regression: the store used to be wiped here, so any transient startup
    // failure (helper not ready, display not yet enumerated) cost the operator
    // the output selection permanently - it had to be picked again after every
    // restart.
    expect(mockClear).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Kept persisted output config")
    );
  });

  it("returns persistedApplyFailed=true and keeps the persisted config", async () => {
    const persistedConfig = {
      version: 1,
      outputKey: "stub",
      targets: {},
      format: { width: 1920, height: 1080, fps: 50 },
      range: "legal",
      colorspace: "auto",
    };
    mockGetConfig.mockReturnValue(persistedConfig);
    const stubAdapter = { configure: jest.fn(), stop: jest.fn(), sendFrame: jest.fn() };
    const renderer = {
      initialize: jest.fn().mockResolvedValue(undefined),
      configureSession: jest.fn().mockRejectedValue(new Error("session failed")),
      setAssets: jest.fn().mockResolvedValue(undefined),
      onError: jest.fn(),
      renderLayer: jest.fn(),
      updateValues: jest.fn(),
      updateLayout: jest.fn(),
      removeLayer: jest.fn(),
      shutdown: jest.fn(),
    };
    const service = new GraphicsRuntimeInitService({
      getRenderer: () => renderer as never,
      setRenderer: jest.fn(),
      setOutputAdapter: jest.fn(),
      setOutputConfig: jest.fn(),
      createStubRenderer: jest.fn(),
      createStubOutputAdapter: jest.fn().mockReturnValue(stubAdapter),
      selectOutputAdapter: jest.fn(),
      applyFrameBusConfig: jest.fn(),
      buildRendererConfig: jest.fn().mockReturnValue({}),
      reportOutputFailure: jest.fn(),
      reportRendererError: jest.fn(),
    });

    await service.initialize();
    await expect(service.applyPersistedOutput()).resolves.toEqual({
      persistedApplyFailed: true,
      persistedConfig,
    });
    expect(mockClear).not.toHaveBeenCalled();
  });

  it("applyPersistedOutput is a no-op without a persisted config", async () => {
    const renderer = {
      initialize: jest.fn().mockResolvedValue(undefined),
      configureSession: jest.fn().mockResolvedValue(undefined),
      setAssets: jest.fn().mockResolvedValue(undefined),
      onError: jest.fn(),
      renderLayer: jest.fn(),
      updateValues: jest.fn(),
      updateLayout: jest.fn(),
      removeLayer: jest.fn(),
      shutdown: jest.fn(),
    };
    const setOutputConfig = jest.fn();
    const service = new GraphicsRuntimeInitService({
      getRenderer: () => renderer as never,
      setRenderer: jest.fn(),
      setOutputAdapter: jest.fn(),
      setOutputConfig,
      createStubRenderer: jest.fn(),
      createStubOutputAdapter: jest.fn(),
      selectOutputAdapter: jest.fn(),
      applyFrameBusConfig: jest.fn(),
      buildRendererConfig: jest.fn().mockReturnValue({}),
      reportOutputFailure: jest.fn(),
      reportRendererError: jest.fn(),
    });

    await service.initialize();
    await expect(service.applyPersistedOutput()).resolves.toEqual({
      persistedApplyFailed: false,
      persistedConfig: null,
    });
    expect(renderer.configureSession).not.toHaveBeenCalled();
    expect(setOutputConfig).not.toHaveBeenCalled();
  });

  it("applyPersistedOutput never touches the shared store when usePersistedOutputConfig is false", async () => {
    mockGetConfig.mockReturnValue({
      version: 1,
      outputKey: "framebus",
      targets: {},
      format: { width: 1920, height: 1080, fps: 30 },
      range: "full",
      colorspace: "rec709",
    });
    const renderer = {
      initialize: jest.fn().mockResolvedValue(undefined),
      configureSession: jest.fn().mockResolvedValue(undefined),
      setAssets: jest.fn().mockResolvedValue(undefined),
      onError: jest.fn(),
      renderLayer: jest.fn(),
      updateValues: jest.fn(),
      updateLayout: jest.fn(),
      removeLayer: jest.fn(),
      shutdown: jest.fn(),
    };
    const setOutputConfig = jest.fn();
    const service = new GraphicsRuntimeInitService({
      usePersistedOutputConfig: false,
      getRenderer: () => renderer as never,
      setRenderer: jest.fn(),
      setOutputAdapter: jest.fn(),
      setOutputConfig,
      createStubRenderer: jest.fn(),
      createStubOutputAdapter: jest.fn(),
      selectOutputAdapter: jest.fn(),
      applyFrameBusConfig: jest.fn(),
      buildRendererConfig: jest.fn().mockReturnValue({}),
      reportOutputFailure: jest.fn(),
      reportRendererError: jest.fn(),
    });

    await service.initialize();
    await expect(service.applyPersistedOutput()).resolves.toEqual({
      persistedApplyFailed: false,
      persistedConfig: null,
    });
    expect(renderer.configureSession).not.toHaveBeenCalled();
    expect(setOutputConfig).not.toHaveBeenCalled();
  });

  it("applyPersistedOutput reports the typed code of a GraphicsError from the adapter factory", async () => {
    const persistedConfig = {
      version: 1,
      outputKey: "video_hdmi",
      targets: { output1Id: "display-7" },
      format: { width: 1920, height: 1080, fps: 50 },
      range: "legal",
      colorspace: "auto",
    };
    mockGetConfig.mockReturnValue(persistedConfig);
    const reportOutputFailure = jest.fn();
    const stubAdapter = { configure: jest.fn(), stop: jest.fn(), sendFrame: jest.fn() };
    const renderer = {
      initialize: jest.fn().mockResolvedValue(undefined),
      configureSession: jest.fn().mockResolvedValue(undefined),
      setAssets: jest.fn().mockResolvedValue(undefined),
      onError: jest.fn(),
      renderLayer: jest.fn(),
      updateValues: jest.fn(),
      updateLayout: jest.fn(),
      removeLayer: jest.fn(),
      shutdown: jest.fn(),
    };
    const service = new GraphicsRuntimeInitService({
      getRenderer: () => renderer as never,
      setRenderer: jest.fn(),
      setOutputAdapter: jest.fn(),
      setOutputConfig: jest.fn(),
      createStubRenderer: jest.fn(),
      createStubOutputAdapter: jest.fn().mockReturnValue(stubAdapter),
      selectOutputAdapter: jest
        .fn()
        .mockRejectedValue(
          new GraphicsError(
            "output_device_not_found",
            "Display output display-7 is not connected"
          )
        ),
      applyFrameBusConfig: jest.fn(),
      buildRendererConfig: jest.fn().mockReturnValue({}),
      reportOutputFailure,
      reportRendererError: jest.fn(),
    });

    await service.initialize();
    await expect(service.applyPersistedOutput()).resolves.toEqual({
      persistedApplyFailed: true,
      persistedConfig,
    });
    expect(reportOutputFailure).toHaveBeenCalledWith(
      "output_device_not_found",
      "Display output display-7 is not connected"
    );
    expect(mockClear).not.toHaveBeenCalled();
  });
});
