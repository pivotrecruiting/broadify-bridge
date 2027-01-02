import type {
  GraphicsBackgroundModeT,
  GraphicsCategoryT,
  GraphicsFormatT,
  GraphicsLayoutT,
  GraphicsOutputConfigT,
  GraphicsOutputKeyT,
  GraphicsSendPayloadT,
  GraphicsTargetsT,
} from "./graphics-schemas.js";
import {
  GraphicsConfigureOutputsSchema,
  GraphicsSendSchema,
  GraphicsUpdateLayoutSchema,
  GraphicsUpdateValuesSchema,
  GraphicsRemoveSchema,
  GraphicsRemovePresetSchema,
  GRAPHICS_OUTPUT_CONFIG_VERSION,
  outputNeedsDevice,
} from "./graphics-schemas.js";
import { outputConfigStore } from "./output-config-store.js";
import { StubOutputAdapter } from "./output-adapters/stub-output-adapter.js";
import type { GraphicsOutputAdapter } from "./output-adapter.js";
import { getBridgeContext } from "../bridge-context.js";
import { resolveSessionBackgroundMode } from "./session-background.js";
import { isDevelopmentMode } from "../dev-mode.js";
import { ElectronRendererClient } from "./renderer/electron-renderer-client.js";
import { StubRenderer } from "./renderer/stub-renderer.js";
import type {
  GraphicsRenderer,
  GraphicsRendererConfigT,
} from "./renderer/graphics-renderer.js";
import { deriveTemplateBindings } from "./template-bindings.js";
import { createTestPatternPayload } from "./test-pattern.js";
import {
  buildFrameBusSpawnEnv,
  type FrameBusConfigT,
  type FrameBusOverridesT,
} from "./framebus/framebus-config.js";
import { GraphicsError, type GraphicsErrorCodeT } from "./graphics-errors.js";
import type {
  GraphicsActivePresetT,
  GraphicsLayerStateT,
  PreparedLayerT,
  GraphicsStatusSnapshotT,
  GraphicsOutputStatusT,
} from "./graphics-manager-types.js";
import {
  clearAllLayers,
  removeLayerState,
  removeLayerWithRenderer,
  renderPreparedLayer,
  storePreparedLayerState,
} from "./graphics-layer-service.js";
import {
  publishGraphicsErrorEvent,
  publishGraphicsStatusEvent,
} from "./graphics-event-publisher.js";
import { GraphicsPresetService } from "./graphics-preset-service.js";
import {
  GraphicsOutputTransitionError,
  GraphicsOutputTransitionService,
} from "./graphics-output-transition-service.js";
import { assetRegistry } from "./asset-registry.js";
import { prepareLayerForRender } from "./graphics-layer-prepare-service.js";
import {
  summarizeRawPayload,
  summarizeSendPayload,
} from "./graphics-payload-diagnostics.js";
import { GraphicsRuntimeInitService } from "./graphics-runtime-init-service.js";
import {
  GraphicsOutputSupervisor,
  type GraphicsOutputConnectionSnapshotT,
} from "./graphics-output-supervisor.js";
import {
  applyFrameBusSessionConfig,
  logFrameBusConfigChange,
  resolveFrameBusConfig,
} from "./graphics-framebus-session-service.js";
import {
  BrowserInputRuntime,
  browserInputRuntime,
} from "./browser-input-runtime.js";
import {
  graphicsUsageRecorder,
  type GraphicsUsageRecorderLikeT,
} from "../intelligence/usage-event-recorder.js";
import { isSessionLogEnabled, recordSwitcherEvent } from "../session-log/session-log-service.js";
import { ReconnectScheduler } from "../shared/backoff.js";
import { formatZodError } from "../shared/zod-error-message.js";
import { deviceCache } from "../device-cache.js";
import { findCachedDevicePortById } from "./graphics-device-port-resolver.js";

type GraphicsRuntimeInitServiceLikeT = Pick<
  GraphicsRuntimeInitService,
  "initialize" | "applyPersistedOutput"
>;
type GraphicsOutputSupervisorLikeT = Pick<
  GraphicsOutputSupervisor,
  "start" | "cancel" | "reset" | "getState"
> &
  Partial<
    Pick<GraphicsOutputSupervisor, "adopt" | "shutdown" | "getConnectionSnapshot">
  >;

/** What the connection list needs to know about the Studio output (ADR-0014). */
export type GraphicsOutputConnectionViewT = {
  /** The output the operator wants: the one that is up, being recovered, or saved. */
  config: GraphicsOutputConfigT | null;
  /** True when that output is up. */
  ready: boolean;
  /** True while the operator's own configure runs. */
  configuring: boolean;
  lastError: { code: string; message: string; at: number } | null;
  /** The supervisor's view; null for a manager whose supervisor has none. */
  supervised: GraphicsOutputConnectionSnapshotT | null;
};

/** A stub output is "no output": nothing to keep up or to restore. */
const isRealOutput = (
  config: GraphicsOutputConfigT | null,
): config is GraphicsOutputConfigT =>
  config !== null && config.outputKey !== "stub";
type GraphicsOutputTransitionServiceLikeT = Pick<
  GraphicsOutputTransitionService,
  "runAtomicTransition" | "waitForTransition"
>;
type ValidateOutputTargetsT = (
  outputKey: GraphicsOutputKeyT,
  targets: GraphicsTargetsT,
  options: { currentOutputConfig: GraphicsOutputConfigT | null },
) => Promise<void>;
type ValidateOutputFormatT = (
  outputKey: GraphicsOutputKeyT,
  targets: GraphicsTargetsT,
  format: GraphicsFormatT,
) => Promise<void>;

type GraphicsManagerDepsT = {
  /**
   * Plane identity carried on every graphics_status event/snapshot so a client
   * can keep this plane's active presets apart from the others. Default
   * "studio" for the singleton; the meeting planes pass "meeting-back"/-front.
   */
  sourceId?: string;
  /**
   * Conversation-Intelligence observer for on-air intervals. Fire-and-forget
   * on every visibility transition; never awaited, never allowed to affect
   * the render path.
   */
  usageRecorder?: GraphicsUsageRecorderLikeT;
  createRenderer?: () => GraphicsRenderer;
  /**
   * Explicit FrameBus name/slotCount for this manager instance. Wins over the
   * process-global BRIDGE_FRAMEBUS_* env vars in every resolve (configure,
   * persisted-config restore, rollback), so the dual meeting renderers can
   * never pick up the ambient name of the other bus, and is handed to this
   * manager's renderer child as spawn env. The Studio singleton passes
   * nothing here and keeps the env path bit-identical.
   */
  frameBusOverrides?: FrameBusOverridesT;
  /** False for the meeting planes: never write or restore the shared output store. */
  persistOutputConfig?: boolean;
  runtimeInitService?: GraphicsRuntimeInitServiceLikeT;
  outputTransitionService?: GraphicsOutputTransitionServiceLikeT;
  selectOutputAdapter?: (
    config: GraphicsOutputConfigT,
  ) => Promise<GraphicsOutputAdapter>;
  isDevelopmentMode?: () => boolean;
  validateOutputTargets?: ValidateOutputTargetsT;
  validateOutputFormat?: ValidateOutputFormatT;
  publishGraphicsError?: (code: GraphicsErrorCodeT, message: string) => void;
  outputSupervisor?: GraphicsOutputSupervisorLikeT;
  /**
   * Projection of this manager's layers for the vMix browser-input page.
   * Default: a private instance. Only the Studio singleton passes the shared
   * runtime the HTTP/WS route serves; with one runtime for all managers, the
   * meeting planes' configure and shutdown cleared the Studio layers.
   */
  browserInputRuntime?: Pick<
    BrowserInputRuntime,
    | "configure"
    | "clearLayers"
    | "upsertLayer"
    | "updateValues"
    | "updateLayout"
    | "removeLayer"
    | "removePreset"
    | "reportError"
    | "subscribe"
    | "getStatus"
  >;
};

async function defaultSelectOutputAdapter(
  config: GraphicsOutputConfigT,
): Promise<GraphicsOutputAdapter> {
  const { selectOutputAdapter } =
    await import("./graphics-output-adapter-factory.js");
  return selectOutputAdapter(config);
}

async function defaultValidateOutputTargets(
  outputKey: GraphicsOutputKeyT,
  targets: GraphicsTargetsT,
  options: { currentOutputConfig: GraphicsOutputConfigT | null },
): Promise<void> {
  const { validateOutputTargets } =
    await import("./graphics-output-validation-service.js");
  return validateOutputTargets(outputKey, targets, options);
}

async function defaultValidateOutputFormat(
  outputKey: GraphicsOutputKeyT,
  targets: GraphicsTargetsT,
  format: GraphicsFormatT,
): Promise<void> {
  const { validateOutputFormat } =
    await import("./graphics-output-validation-service.js");
  return validateOutputFormat(outputKey, targets, format);
}

/**
 * Graphics manager orchestrates layers, rendering, and output.
 * Legacy frame compositing/ticker paths were removed; renderer + helpers operate on FrameBus.
 */
export class GraphicsManager {
  private readonly deps: GraphicsManagerDepsT;
  private renderer: GraphicsRenderer;
  private outputAdapter: GraphicsOutputAdapter;
  private initialized = false;
  private initializePromise: Promise<void> | null = null;
  private applyPersistedOutputPromise: Promise<void> | null = null;
  private layers = new Map<string, GraphicsLayerStateT>();
  private categoryToLayer = new Map<GraphicsCategoryT, string>();
  private outputConfig: GraphicsOutputConfigT | null = null;
  private outputStatus: GraphicsOutputStatusT = "unconfigured";
  private lastOutputError: GraphicsStatusSnapshotT["lastOutputError"] = null;
  private activePreset: GraphicsActivePresetT | null = null;
  private frameBusConfig: FrameBusConfigT | null = null;
  private presetService: GraphicsPresetService;
  private outputTransitionService: GraphicsOutputTransitionServiceLikeT;
  private runtimeInitService: GraphicsRuntimeInitServiceLikeT;
  private outputSupervisor: GraphicsOutputSupervisorLikeT;
  private readonly outputConnectionListeners = new Set<() => void>();
  private outputAdapterLifecycleUnsubscribe: (() => void) | null = null;
  private browserInputRuntime: NonNullable<
    GraphicsManagerDepsT["browserInputRuntime"]
  >;

  private readonly sourceId: string;
  private readonly usageRecorder: GraphicsUsageRecorderLikeT;

  constructor(deps: GraphicsManagerDepsT = {}) {
    this.deps = deps;
    this.sourceId = deps.sourceId ?? "studio";
    this.usageRecorder = deps.usageRecorder ?? graphicsUsageRecorder;
    this.browserInputRuntime =
      this.deps.browserInputRuntime ?? new BrowserInputRuntime();
    this.renderer = this.deps.createRenderer?.() ?? this.selectRenderer();
    this.outputAdapter = new StubOutputAdapter();
    const selectOutputAdapter =
      this.deps.selectOutputAdapter ?? defaultSelectOutputAdapter;
    assetRegistry.registerUsage(() =>
      Array.from(this.layers.values()).flatMap((layer) => layer.assetIds ?? []),
    );
    this.presetService = new GraphicsPresetService({
      layers: this.layers,
      categoryToLayer: this.categoryToLayer,
      getActivePreset: () => this.activePreset,
      setActivePreset: (preset) => {
        this.activePreset = preset;
      },
      publishStatus: (reason) => {
        publishGraphicsStatusEvent(reason, this.getStatusSnapshot());
      },
      removeLayer: (layerId, reason) => this.removeLayerById(layerId, reason),
    });
    this.outputTransitionService =
      this.deps.outputTransitionService ??
      new GraphicsOutputTransitionService({
        getRenderer: () => this.renderer,
        getRuntime: () => ({
          outputConfig: this.outputConfig,
          frameBusConfig: this.frameBusConfig,
          outputAdapter: this.outputAdapter,
        }),
        setRuntime: (runtime) => {
          this.outputConfig = runtime.outputConfig;
          this.frameBusConfig = runtime.frameBusConfig;
          this.outputAdapter = runtime.outputAdapter;
          this.attachOutputAdapterLifecycle(runtime.outputAdapter);
        },
        selectOutputAdapter,
        persistConfig: (config) =>
          this.deps.persistOutputConfig === false
            ? Promise.resolve()
            : outputConfigStore.setConfig(config),
        clearPersistedConfig: () =>
          this.deps.persistOutputConfig === false
            ? Promise.resolve()
            : outputConfigStore.clear(),
        resolveFrameBusConfig: (config, previous) =>
          resolveFrameBusConfig(config, previous, this.deps.frameBusOverrides),
        buildRendererConfig: (config, frameBusConfig) =>
          this.buildRendererConfig(config, frameBusConfig),
        logFrameBusConfigChange,
        ownsProcessFrameBusEnv: !this.deps.frameBusOverrides?.name,
      });
    this.runtimeInitService =
      this.deps.runtimeInitService ??
      new GraphicsRuntimeInitService({
        usePersistedOutputConfig: this.deps.persistOutputConfig !== false,
        getRenderer: () => this.renderer,
        setRenderer: (renderer) => {
          this.renderer = renderer;
        },
        setOutputAdapter: (adapter) => {
          this.outputAdapter = adapter;
          this.attachOutputAdapterLifecycle(adapter);
        },
        setOutputConfig: (config) => {
          this.outputConfig = config;
        },
        createStubRenderer: () => new StubRenderer(),
        createStubOutputAdapter: () => new StubOutputAdapter(),
        selectOutputAdapter,
        applyFrameBusConfig: (config) => {
          this.frameBusConfig = applyFrameBusSessionConfig(
            config,
            this.frameBusConfig,
            this.deps.frameBusOverrides,
          );
        },
        buildRendererConfig: (config) => this.buildRendererConfig(config),
        reportOutputFailure: (code, message) => {
          this.outputStatus = "error";
          this.reportGraphicsError(code, message);
        },
        reportRendererError: (message) => {
          // One rejected layer or a caught exception leaves the picture on the
          // output. Only a renderer that is given up takes the output with it.
          if (this.renderer.getLifecycleState?.() === "degraded") {
            this.outputStatus = "error";
          }
          this.reportGraphicsError("renderer_error", message);
        },
      });
    this.outputSupervisor =
      this.deps.outputSupervisor ?? this.createOutputSupervisor();

    this.browserInputRuntime.subscribe(() => {
      if (!this.initialized) {
        return;
      }
      publishGraphicsStatusEvent(
        "browser_input_state",
        this.getStatusSnapshot(),
      );
    });
  }

  /**
   * Initialize renderer and assets, and load the persisted output config.
   *
   * The persisted output is NOT applied here; `applyPersistedOutput()` does
   * that once the web app activates a Studio/Conference mode (`mode_activate`).
   *
   * @returns Promise resolved when initialization completes.
   */
  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }
    // Concurrent callers join the in-flight run: the `initialized` flag alone
    // let two racing calls both pass the check and initialize twice (WP-2.7).
    if (this.initializePromise) {
      return this.initializePromise;
    }
    this.initializePromise = (async () => {
      try {
        await this.runtimeInitService.initialize();
        this.outputStatus = this.outputConfig ? "ready" : "unconfigured";
        this.lastOutputError = null;
        this.initialized = true;
      } finally {
        this.initializePromise = null;
      }
    })();
    return this.initializePromise;
  }

  /**
   * Apply the persisted output config loaded by `initialize()`.
   *
   * Idempotent: a no-op once an output is configured, while the output
   * supervisor is already recovering a failed apply, or while another apply is
   * in flight (concurrent callers join it). On failure the persisted config is
   * kept, the error is published, and the supervisor waits for the device.
   *
   * @returns Promise resolved when the apply attempt has settled.
   */
  /**
   * Restore the output the operator left configured, at the bridge's own
   * start and without a web app (ADR-0014).
   *
   * With the output's device connected this is the same apply as on
   * `mode_activate`. Without it nothing is attempted and nothing is
   * published: the output is handed to the supervisor, which brings it up as
   * soon as the device appears. A bridge that starts while its operator is in
   * a meeting and the Studio device is in a drawer stays quiet. A saved output
   * that needs no device (stub, browser input) is applied right away.
   *
   * @returns Promise resolved when the restore was started or skipped.
   */
  async restoreOutputOnStart(): Promise<void> {
    await this.initialize();
    if (this.deps.persistOutputConfig === false) {
      return;
    }
    const persisted = outputConfigStore.getConfig();
    if (
      !persisted ||
      this.outputConfig ||
      this.applyPersistedOutputPromise ||
      this.outputSupervisor.getState().active
    ) {
      return;
    }
    if (
      !outputNeedsDevice(persisted.outputKey) ||
      (await this.isOutputTargetPresent(persisted))
    ) {
      await this.applyPersistedOutput();
      return;
    }
    getBridgeContext().logger.info(
      "[Graphics] The device of the saved output is not connected; waiting for it",
    );
    this.outputStatus = "error";
    this.lastOutputError = {
      code: "output_device_not_found",
      message: "The device of the configured output is not connected",
      at: Date.now(),
    };
    this.outputSupervisor.start({ reason: "init_failed", config: persisted });
    this.notifyOutputConnectionChange();
  }

  /** The Studio output as the connection list shows it. */
  getOutputConnectionView(): GraphicsOutputConnectionViewT {
    const supervised = this.outputSupervisor.getConnectionSnapshot?.() ?? null;
    const saved =
      this.deps.persistOutputConfig === false
        ? null
        : outputConfigStore.getConfig();
    const config = isRealOutput(this.outputConfig)
      ? this.outputConfig
      : (supervised?.config ?? (isRealOutput(saved) ? saved : null));
    return {
      config,
      ready: this.outputStatus === "ready" && isRealOutput(this.outputConfig),
      configuring: this.outputStatus === "configuring",
      lastError: this.lastOutputError,
      supervised,
    };
  }

  /** Called whenever `getOutputConnectionView()` may say something new. */
  onOutputConnectionChange(listener: () => void): () => void {
    this.outputConnectionListeners.add(listener);
    return () => {
      this.outputConnectionListeners.delete(listener);
    };
  }

  private notifyOutputConnectionChange(): void {
    for (const listener of this.outputConnectionListeners) {
      listener();
    }
  }

  async applyPersistedOutput(): Promise<void> {
    await this.initialize();
    if (this.applyPersistedOutputPromise) {
      return this.applyPersistedOutputPromise;
    }
    if (this.outputConfig || this.outputSupervisor.getState().active) {
      getBridgeContext().logger.debug?.(
        "[Graphics] Persisted output apply skipped: output already configured or recovering",
      );
      return;
    }
    this.applyPersistedOutputPromise = (async () => {
      try {
        await this.waitForOutputTransition();
        const result = await this.runtimeInitService.applyPersistedOutput();
        if (result.persistedApplyFailed && result.persistedConfig) {
          this.outputStatus = "error";
          this.lastOutputError ??= {
            code: "output_helper_error",
            message: "Persisted output config failed to apply",
            at: Date.now(),
          };
          this.outputSupervisor.start({
            reason: "init_failed",
            config: result.persistedConfig,
          });
          return;
        }
        this.outputStatus = this.outputConfig ? "ready" : "unconfigured";
        this.lastOutputError = null;
        if (this.outputConfig) {
          // Unlike the old startup apply, clients are connected by now:
          // announce the restored output like a configure would.
          publishGraphicsStatusEvent(
            "outputs_configured",
            this.getStatusSnapshot(),
          );
        }
      } finally {
        this.applyPersistedOutputPromise = null;
      }
    })();
    return this.applyPersistedOutputPromise;
  }

  /**
   * Configure graphics outputs.
   *
   * @param payload Untrusted output configuration payload.
   * @returns Promise resolved when outputs are configured.
   */
  async configureOutputs(payload: unknown): Promise<void> {
    await this.initialize();
    const parseResult = GraphicsConfigureOutputsSchema.safeParse(payload);
    if (!parseResult.success) {
      this.failGraphics(
        "output_config_error",
        formatZodError(parseResult.error, "Invalid output configuration"),
      );
    }
    const config: GraphicsOutputConfigT = parseResult.data;
    getBridgeContext().logger.info(
      `[Graphics] Configure outputs ${JSON.stringify({
        outputKey: config.outputKey,
        targets: config.targets,
        format: config.format,
        range: config.range,
        colorspace: config.colorspace,
        version: config.version,
      })}`,
    );
    if (config.version > GRAPHICS_OUTPUT_CONFIG_VERSION) {
      this.failGraphics(
        "output_config_error",
        `Unsupported graphics output config version: ${config.version}`,
      );
    }
    const devMode = this.deps.isDevelopmentMode?.() ?? isDevelopmentMode();
    if (devMode) {
      getBridgeContext().logger.warn(
        "[Graphics] DEVELOPMENT mode enabled: skipping output validation and using stub output adapter",
      );
    } else {
      const validateTargets =
        this.deps.validateOutputTargets ?? defaultValidateOutputTargets;
      const validateFormat =
        this.deps.validateOutputFormat ?? defaultValidateOutputFormat;
      try {
        await validateTargets(config.outputKey, config.targets, {
          currentOutputConfig: this.outputConfig,
        });
        await validateFormat(config.outputKey, config.targets, config.format);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.failGraphics("output_config_error", message);
      }
    }
    this.outputSupervisor.cancel("manual");
    await this.applyOutputConfig(config, { source: "manual" });
  }

  /**
   * Shutdown graphics renderer and output resources.
   *
   * @returns Promise resolved once resources are released.
   */
  /**
   * Post-production SessionEventLog: every plane (studio and meeting), with
   * template id and the text fields that were on air so the edit can place
   * the same graphic again. Fire-and-forget, never throws.
   */
  private recordSessionGraphic(
    type: "graphic_shown" | "graphic_hidden" | "graphic_updated",
    layerId: string,
    templateId: string | null,
    values: Record<string, unknown> | null,
  ): void {
    // Off by default (ADR-0008): on-air text fields are not even read.
    if (!isSessionLogEnabled()) {
      return;
    }
    try {
      const fields: Record<string, string> = {};
      if (values) {
        for (const [key, value] of Object.entries(values)) {
          if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
            fields[key] = String(value).slice(0, 500);
          }
        }
      }
      recordSwitcherEvent({
        type,
        source: this.sourceId,
        graphic_id: layerId,
        template_id: templateId,
        fields: values ? fields : null,
      });
    } catch {
      // observability only
    }
  }

  async shutdown(): Promise<void> {
    // layers.clear() below bypasses removeLayerById: close the usage
    // intervals first so no on-air interval stays open across a restart.
    for (const layerId of this.layers.keys()) {
      this.recordSessionGraphic("graphic_hidden", layerId, null, null);
      this.usageRecorder.recordLayerHidden({
        source: this.sourceId,
        layerId,
        reason: "shutdown",
      });
    }
    this.presetService.clearActivePreset();
    this.layers.clear();
    this.categoryToLayer.clear();
    this.outputConfig = null;
    this.outputStatus = "unconfigured";
    this.lastOutputError = null;
    this.browserInputRuntime.configure(null);
    this.outputSupervisor.cancel("shutdown");
    this.outputSupervisor.shutdown?.();

    try {
      await this.outputAdapter.stop();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      getBridgeContext().logger.warn(
        `[Graphics] Output adapter stop failed during shutdown: ${message}`,
      );
    }

    try {
      await this.renderer.shutdown();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      getBridgeContext().logger.warn(
        `[Graphics] Renderer shutdown failed: ${message}`,
      );
    }

    this.initialized = false;
  }

  /**
   * Force the renderer to re-send its configuration and re-attach its
   * FrameBus writer on the next configureOutputs. Must be called after the
   * bus region was force-recreated outside the renderer (meeting engine
   * start), otherwise the renderer keeps writing into the unlinked region.
   */
  invalidateRendererFrameBusAttachment(): void {
    this.renderer.invalidateFrameBusAttachment?.();
  }

  /**
   * Create or update a graphics layer.
   *
   * @param payload Untrusted graphics layer payload.
   * @returns Promise resolved when the layer is scheduled for render.
   */
  async sendLayer(payload: unknown): Promise<void> {
    await this.initialize();
    await this.waitForOutputTransition();

    if (!this.outputConfig) {
      throw new Error("Outputs not configured");
    }

    let data: GraphicsSendPayloadT;
    try {
      data = GraphicsSendSchema.parse(payload);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      getBridgeContext().logger.error(
        `[Graphics] graphics_send payload rejected (schema): ${message} ${JSON.stringify(
          {
            error: message,
            payload: summarizeRawPayload(payload),
            outputConfig: this.outputConfig,
          },
        )}`,
      );
      throw error;
    }

    getBridgeContext().logger.debug?.(
      `[Graphics] graphics_send payload ${JSON.stringify({
        payload: summarizeSendPayload(data),
        outputConfig: this.outputConfig,
      })}`,
    );

    if (typeof data.durationMs === "number" && !data.presetId) {
      throw new Error("Preset ID is required when durationMs is set");
    }

    const renderInfo = data.bundle.manifest?.render as
      | { width?: number; height?: number; fps?: number }
      | undefined;

    if (renderInfo) {
      if (
        (typeof renderInfo.width === "number" &&
          renderInfo.width !== this.outputConfig.format.width) ||
        (typeof renderInfo.height === "number" &&
          renderInfo.height !== this.outputConfig.format.height) ||
        (typeof renderInfo.fps === "number" &&
          renderInfo.fps !== this.outputConfig.format.fps)
      ) {
        getBridgeContext().logger.warn(
          `[Graphics] Bundle manifest render format mismatch ${JSON.stringify({
            renderInfo,
            outputFormat: this.outputConfig.format,
            layerId: data.layerId,
            category: data.category,
            presetId: data.presetId ?? null,
          })}`,
        );
      }
    }

    const normalizedRender = {
      ...(renderInfo && typeof renderInfo === "object"
        ? (renderInfo as Record<string, unknown>)
        : {}),
      width: this.outputConfig.format.width,
      height: this.outputConfig.format.height,
      fps: this.outputConfig.format.fps,
    };
    const normalizedData: GraphicsSendPayloadT = {
      ...data,
      bundle: {
        ...data.bundle,
        manifest: {
          ...data.bundle.manifest,
          render: normalizedRender,
        },
      },
    };

    let prepared: PreparedLayerT;
    try {
      prepared = await prepareLayerForRender(
        normalizedData,
        this.outputConfig.outputKey,
        this.renderer,
      );
    } catch (error) {
      if (this.outputConfig.outputKey === "browser_input") {
        const message = error instanceof Error ? error.message : String(error);
        this.browserInputRuntime.reportError("invalid_graphics_data", message);
      }
      throw error;
    }
    const durationMs =
      typeof data.durationMs === "number" ? data.durationMs : null;
    const { deferredLayerIds } = await this.presetService.prepareBeforeRender(
      prepared.presetId,
      prepared.category,
      prepared.layerId,
    );

    let renderedLayerIds: string[] = [];
    if (this.outputConfig.outputKey === "browser_input") {
      storePreparedLayerState({
        layers: this.layers,
        categoryToLayer: this.categoryToLayer,
        data: prepared,
      });
      renderedLayerIds = [prepared.layerId];
      this.browserInputRuntime.upsertLayer(prepared);
    } else {
      await renderPreparedLayer({
        renderer: this.renderer,
        layers: this.layers,
        categoryToLayer: this.categoryToLayer,
        outputFormat: this.outputConfig?.format ?? null,
        data: prepared,
        onRendered: (layerIds) => {
          renderedLayerIds = layerIds;
        },
      });
    }

    this.usageRecorder.recordLayerShown({
      source: this.sourceId,
      layerId: prepared.layerId,
      category: prepared.category,
      presetId: prepared.presetId,
      reportPresetId: prepared.reportPresetId,
    });
    this.recordSessionGraphic("graphic_shown", prepared.layerId, prepared.presetId ?? prepared.category, prepared.values);

    // Cross-category leftovers of the replaced preset go away only now that
    // the new layer is live: removing them first dropped the output to the
    // idle frame between two graphics. This order turns the switch into a
    // crossfade - the old layer plays its exit while the new one is on air.
    for (const layerId of deferredLayerIds) {
      await this.removeLayerById(layerId, "preset_replace");
    }

    this.presetService.syncAfterRender(
      prepared.layerId,
      prepared.presetId,
      durationMs,
    );
    this.presetService.maybeStartPresetTimers(
      renderedLayerIds.length > 0 ? renderedLayerIds : [prepared.layerId],
    );

    // Reporting-only preset layers (meeting presets) deliberately skip the
    // exclusive preset-ownership path (syncAfterRender returns early without a
    // presetId), which is what normally publishes status. Broadcast the change
    // here so control clients learn the preset became active live — otherwise
    // the "active" state only appears on a reconnect resync.
    if (prepared.reportPresetId) {
      publishGraphicsStatusEvent("report_preset_send", this.getStatusSnapshot());
    }
  }

  /**
   * Create or replace a bridge-internal layer with bridge-authored HTML.
   *
   * SECURITY: this path bypasses the customer-template sanitizer, so it must
   * NEVER receive user- or relay-supplied HTML. Callers pass structured,
   * validated inputs (asset ids, vetted URLs) into trusted builders such as
   * meeting-content-layers.ts and hand only the resulting markup here.
   *
   * @param payload Trusted internal layer definition.
   */
  async sendInternalLayer(payload: {
    layerId: string;
    category: GraphicsCategoryT;
    html: string;
    css?: string;
    zIndex?: number;
    layout?: GraphicsLayoutT;
    backgroundMode?: GraphicsBackgroundModeT;
  }): Promise<void> {
    await this.initialize();
    await this.waitForOutputTransition();

    if (!this.outputConfig) {
      throw new Error("Outputs not configured");
    }

    const prepared: PreparedLayerT = {
      layerId: payload.layerId,
      category: payload.category,
      backgroundMode: payload.backgroundMode ?? "transparent",
      layout: payload.layout ?? { x: 0, y: 0, scale: 1 },
      zIndex: payload.zIndex ?? 0,
      bundle: {
        manifest: { render: { ...this.outputConfig.format } },
        html: payload.html,
        css: payload.css ?? "",
        schema: {},
        defaults: {},
        assets: [],
      },
      values: {},
      bindings: {
        cssVariables: {},
        textContent: {},
        textTypes: {},
        animationClass: "",
      },
    };

    await renderPreparedLayer({
      renderer: this.renderer,
      layers: this.layers,
      categoryToLayer: this.categoryToLayer,
      outputFormat: this.outputConfig.format,
      data: prepared,
      onRendered: () => undefined,
    });

    this.usageRecorder.recordLayerShown({
      source: this.sourceId,
      layerId: prepared.layerId,
      category: prepared.category,
    });
    this.recordSessionGraphic("graphic_shown", prepared.layerId, prepared.category, prepared.values);
  }

  /**
   * Update values for an existing layer.
   *
   * @param payload Untrusted update payload.
   * @returns Promise resolved after values are applied.
   */
  async updateValues(payload: unknown): Promise<void> {
    await this.initialize();
    await this.waitForOutputTransition();

    const data = GraphicsUpdateValuesSchema.parse(payload);
    const layer = this.layers.get(data.layerId);
    if (!layer) {
      if (this.outputConfig?.outputKey === "browser_input") {
        this.browserInputRuntime.reportError(
          "state_inconsistent",
          `Browser-input layer not found for updateValues: ${data.layerId}`,
        );
      }
      throw new Error("Layer not found");
    }

    layer.values = { ...layer.values, ...data.values };
    this.recordSessionGraphic("graphic_updated", data.layerId, layer.presetId ?? null, layer.values);
    layer.bindings = deriveTemplateBindings(
      {
        schema: layer.schema,
        defaults: layer.defaults,
      },
      layer.values,
    );

    if (this.outputConfig?.outputKey === "browser_input") {
      this.browserInputRuntime.updateValues(
        data.layerId,
        layer.values,
        layer.bindings,
      );
      return;
    }

    await this.renderer.updateValues(
      data.layerId,
      layer.values,
      layer.bindings,
    );
  }

  /**
   * Update layout for an existing layer.
   *
   * @param payload Untrusted update payload.
   * @returns Promise resolved after layout is applied.
   */
  async updateLayout(payload: unknown): Promise<void> {
    await this.initialize();
    await this.waitForOutputTransition();

    const data = GraphicsUpdateLayoutSchema.parse(payload);
    const layer = this.layers.get(data.layerId);
    if (!layer) {
      if (this.outputConfig?.outputKey === "browser_input") {
        this.browserInputRuntime.reportError(
          "state_inconsistent",
          `Browser-input layer not found for updateLayout: ${data.layerId}`,
        );
      }
      throw new Error("Layer not found");
    }

    layer.layout = data.layout;
    if (typeof data.zIndex === "number") {
      layer.zIndex = data.zIndex;
    }

    if (this.outputConfig?.outputKey === "browser_input") {
      this.browserInputRuntime.updateLayout(
        data.layerId,
        data.layout,
        data.zIndex,
      );
      return;
    }

    await this.renderer.updateLayout(data.layerId, data.layout, data.zIndex);
  }

  /**
   * Remove a layer.
   *
   * @param payload Untrusted remove payload.
   * @returns Promise resolved after layer removal.
   */
  async removeLayer(payload: unknown): Promise<void> {
    await this.initialize();
    await this.waitForOutputTransition();

    const data = GraphicsRemoveSchema.parse(payload);
    const layer = this.layers.get(data.layerId);
    if (!layer) {
      return;
    }

    await this.removeLayerById(data.layerId, "remove_layer");
    this.presetService.handleLayerRemoved(layer);

    // Mirror the reporting-only send path: broadcast status when a reportPresetId
    // layer is removed so control clients see the preset go inactive live.
    if (layer.reportPresetId) {
      publishGraphicsStatusEvent(
        "report_preset_remove",
        this.getStatusSnapshot(),
      );
    }
  }

  /**
   * Remove a preset.
   *
   * @param payload Untrusted preset removal payload.
   * @returns Promise resolved after preset removal.
   */
  async removePreset(payload: unknown): Promise<void> {
    await this.initialize();
    await this.waitForOutputTransition();

    const data = GraphicsRemovePresetSchema.parse(payload);
    await this.presetService.removePresetById(data.presetId, "manual");
  }

  /**
   * Render the built-in test pattern, replacing any active layers.
   *
   * @returns Promise resolved after test pattern is sent.
   */
  async sendTestPattern(): Promise<void> {
    await this.initialize();
    await this.waitForOutputTransition();
    if (this.outputConfig?.outputKey === "browser_input") {
      const activeLayers = Array.from(this.layers.keys());
      for (const layerId of activeLayers) {
        await this.removeLayerById(layerId, "clear_all_layers");
      }
      this.presetService.clearActivePreset();
      publishGraphicsStatusEvent("clear_all_layers", this.getStatusSnapshot());
    } else {
      // clearAllLayers removes via the layer service, bypassing
      // removeLayerById — close the on-air intervals explicitly.
      const clearedLayerIds = Array.from(this.layers.keys());
      await clearAllLayers({
        renderer: this.renderer,
        layers: this.layers,
        categoryToLayer: this.categoryToLayer,
        clearActivePreset: () => this.presetService.clearActivePreset(),
        publishStatus: (reason) =>
          publishGraphicsStatusEvent(reason, this.getStatusSnapshot()),
      });
      for (const layerId of clearedLayerIds) {
        this.recordSessionGraphic("graphic_hidden", layerId, null, null);
        this.usageRecorder.recordLayerHidden({
          source: this.sourceId,
          layerId,
          reason: "clear_all_layers",
        });
      }
    }
    await this.sendLayer(createTestPatternPayload());
  }

  /**
   * List output config and active layers.
   *
   * @returns Snapshot of output configuration and layer state.
   */
  getStatus(): {
    source?: string;
    rendererLifecycleState: GraphicsStatusSnapshotT["rendererLifecycleState"];
    outputsConfigured: boolean;
    outputStatus: GraphicsStatusSnapshotT["outputStatus"];
    lastOutputError: GraphicsStatusSnapshotT["lastOutputError"];
    outputConfig: GraphicsOutputConfigT | null;
    pendingOutputConfig: GraphicsOutputConfigT | null;
    outputRecovery: GraphicsStatusSnapshotT["outputRecovery"];
    browserInput: GraphicsStatusSnapshotT["browserInput"];
    layers: unknown[];
    activePreset: {
      presetId: string;
      durationMs: number | null;
      startedAt: number | null;
      expiresAt: number | null;
      pendingStart: boolean;
      layerIds: string[];
      categories?: GraphicsCategoryT[];
    } | null;
    activePresets: Array<{
      presetId: string;
      durationMs: number | null;
      startedAt: number | null;
      expiresAt: number | null;
      pendingStart: boolean;
      layerIds: string[];
      categories?: GraphicsCategoryT[];
    }>;
  } {
    const layers = Array.from(this.layers.values()).map((layer) => ({
      layerId: layer.layerId,
      category: layer.category,
      layout: layer.layout,
      zIndex: layer.zIndex,
      presetId: layer.presetId,
      reportPresetId: layer.reportPresetId,
    }));
    const status = this.getStatusSnapshot();

    return {
      source: status.source,
      rendererLifecycleState: status.rendererLifecycleState,
      outputsConfigured: status.outputsConfigured,
      outputStatus: status.outputStatus,
      lastOutputError: status.lastOutputError,
      outputConfig: this.outputConfig,
      pendingOutputConfig: status.pendingOutputConfig,
      outputRecovery: status.outputRecovery,
      browserInput: status.browserInput,
      layers,
      activePreset: status.activePreset,
      activePresets: status.activePresets,
    };
  }

  private getStatusSnapshot(): GraphicsStatusSnapshotT {
    const buildPresetStatus = (
      presetId: string,
      layerIds: string[]
    ): NonNullable<GraphicsStatusSnapshotT["activePreset"]> => {
      const categories = new Set<GraphicsCategoryT>();
      layerIds.forEach((layerId) => {
        const layer = this.layers.get(layerId);
        if (layer?.category) {
          categories.add(layer.category);
        }
      });
      const timerPreset =
        this.activePreset?.presetId === presetId ? this.activePreset : null;

      return {
        presetId,
        durationMs: timerPreset?.durationMs ?? null,
        startedAt: timerPreset?.startedAt ?? null,
        expiresAt: timerPreset?.expiresAt ?? null,
        pendingStart: timerPreset?.pendingStart ?? false,
        layerIds,
        categories: Array.from(categories),
      };
    };

    const activePreset = this.activePreset
      ? buildPresetStatus(
          this.activePreset.presetId,
          Array.from(this.activePreset.layerIds)
        )
      : null;
    const layerIdsByPreset = new Map<string, string[]>();
    Array.from(this.layers.values()).forEach((layer) => {
      // Group by the owning preset id when present, otherwise by the
      // reporting-only id. The latter lets additive meeting preset layers
      // surface in activePresets WITHOUT going through preset ownership
      // (they are sent with reportPresetId, never presetId).
      const groupId = layer.presetId ?? layer.reportPresetId;
      if (!groupId) {
        return;
      }
      const layerIds = layerIdsByPreset.get(groupId) ?? [];
      layerIds.push(layer.layerId);
      layerIdsByPreset.set(groupId, layerIds);
    });
    const activePresets = Array.from(layerIdsByPreset.entries()).map(
      ([presetId, layerIds]) => buildPresetStatus(presetId, layerIds)
    );
    const recoveryState = this.outputSupervisor.getState();

    return {
      source: this.sourceId,
      rendererLifecycleState: this.renderer.getLifecycleState?.() ?? "ready",
      outputsConfigured:
        this.outputStatus === "ready" &&
        this.outputConfig !== null &&
        this.outputConfig.outputKey !== "stub",
      outputStatus: this.outputStatus,
      lastOutputError: this.lastOutputError,
      outputConfig: this.outputConfig,
      pendingOutputConfig: recoveryState.active ? recoveryState.config : null,
      outputRecovery: recoveryState.active
        ? {
            active: recoveryState.active,
            reason: recoveryState.reason,
            attempt: recoveryState.attempt,
            nextRetryAt: recoveryState.nextRetryAt,
          }
        : null,
      browserInput: this.browserInputRuntime.getStatus(),
      activePreset,
      activePresets,
    };
  }

  private async waitForOutputTransition(): Promise<void> {
    await this.outputTransitionService.waitForTransition();
  }

  private async applyOutputConfig(
    config: GraphicsOutputConfigT,
    options: { source: "manual" | "supervisor" },
  ): Promise<void> {
    // The supervisor's own attempt is quiet: the status does not flip to
    // "configuring", and a failure that says nothing new is not announced.
    const quiet = options.source === "supervisor";
    try {
      if (!quiet) {
        this.outputStatus = "configuring";
        this.lastOutputError = null;
        publishGraphicsStatusEvent(
          "outputs_configuring",
          this.getStatusSnapshot(),
        );
        this.notifyOutputConnectionChange();
      }
      await this.outputTransitionService.runAtomicTransition(config, {
        recovery: quiet,
      });
      this.outputStatus = this.outputConfig ? "ready" : "unconfigured";
      this.lastOutputError = null;
      this.browserInputRuntime.configure(this.outputConfig);
      if (options.source === "manual") {
        // The operator's output is kept up from now on; a stub is no output.
        if (isRealOutput(this.outputConfig) && this.outputSupervisor.adopt) {
          this.outputSupervisor.adopt(this.outputConfig);
        } else {
          this.outputSupervisor.reset();
        }
      }
      publishGraphicsStatusEvent(
        "outputs_configured",
        this.getStatusSnapshot(),
      );
      this.notifyOutputConnectionChange();
    } catch (error) {
      const code: GraphicsErrorCodeT =
        error instanceof GraphicsOutputTransitionError
          ? (error.code ??
            (error.stage === "renderer_configure"
              ? "renderer_error"
              : error.stage === "persist"
                ? "output_config_error"
                : "output_helper_error"))
          : "output_config_error";
      const message = error instanceof Error ? error.message : String(error);
      if (quiet) {
        this.noteQuietOutputFailure(code, message);
        throw new GraphicsError(code, message);
      }
      const restored =
        error instanceof GraphicsOutputTransitionError &&
        error.previousOutputRestored;
      this.outputStatus = restored ? "ready" : "error";
      if (restored && isRealOutput(this.outputConfig)) {
        // The configure took the running output from the supervisor; it is
        // kept up again from now on.
        this.outputSupervisor.adopt?.(this.outputConfig);
      }
      this.notifyOutputConnectionChange();
      this.failGraphics(code, message);
    }
  }

  /**
   * A recovery attempt failed. The output stays in error; its reason is
   * updated and announced as a status only when it changed. No
   * `graphics_error` event: nobody asked for this attempt.
   */
  private noteQuietOutputFailure(code: GraphicsErrorCodeT, message: string): void {
    this.outputStatus = "error";
    if (
      this.lastOutputError?.code === code &&
      this.lastOutputError.message === message
    ) {
      return;
    }
    this.lastOutputError = { code, message, at: Date.now() };
    publishGraphicsStatusEvent("output_error", this.getStatusSnapshot());
    this.notifyOutputConnectionChange();
  }

  private createOutputSupervisor(): GraphicsOutputSupervisor {
    return new GraphicsOutputSupervisor({
      reapply: (config) =>
        this.applyOutputConfig(config, { source: "supervisor" }),
      subscribeDevices: (cb) => deviceCache.onDevicesChanged(cb),
      // Without an end: the supervisor attempts only while the target device
      // is there, so a device that is unplugged costs nothing.
      createScheduler: () =>
        new ReconnectScheduler({
          baseMs: 2000,
          maxMs: 60_000,
          jitterRatio: 0.2,
        }),
      isTargetPresent: (config) => this.isOutputTargetPresent(config),
      publishStatus: (reason) => {
        publishGraphicsStatusEvent(reason, this.getStatusSnapshot());
        this.notifyOutputConnectionChange();
      },
      logger: {
        debug: (message) => getBridgeContext().logger.debug?.(message),
        info: (message) => getBridgeContext().logger.info(message),
        warn: (message) => getBridgeContext().logger.warn(message),
        error: (message) => getBridgeContext().logger.error(message),
      },
      now: () => Date.now(),
    });
  }

  /**
   * Whether every target port of this output is in the device cache right now.
   * True for an output without a device: there is nothing to wait for.
   */
  private async isOutputTargetPresent(
    config: GraphicsOutputConfigT,
  ): Promise<boolean> {
    if (!outputNeedsDevice(config.outputKey)) {
      return true;
    }
    const targetIds = [
      config.targets.output1Id,
      config.targets.output2Id,
    ].filter((id): id is string => typeof id === "string" && id.length > 0);
    if (targetIds.length === 0) {
      return false;
    }
    const matches = await Promise.all(
      targetIds.map((id) => findCachedDevicePortById(id)),
    );
    return matches.every(Boolean);
  }

  private attachOutputAdapterLifecycle(adapter: GraphicsOutputAdapter): void {
    this.outputAdapterLifecycleUnsubscribe?.();
    this.outputAdapterLifecycleUnsubscribe = null;
    if (!adapter.onLifecycle) {
      return;
    }
    this.outputAdapterLifecycleUnsubscribe = adapter.onLifecycle((event) => {
      if (event.type === "playback_started") {
        getBridgeContext().logger.info("[Graphics] Output helper playback started");
        return;
      }
      if (event.type === "fatal") {
        getBridgeContext().logger.error(
          `[Graphics] Output helper fatal: ${event.code} ${event.message}`,
        );
        return;
      }
      if (
        event.type !== "exited" ||
        event.requested ||
        this.outputConfig === null
      ) {
        return;
      }
      const messageParts = [
        `Output helper exited (code ${event.code}, signal ${event.signal})`,
      ];
      if (event.fatal) {
        messageParts.push(`fatal=${event.fatal.code}: ${event.fatal.message}`);
      }
      if (event.lastStderr.length > 0) {
        messageParts.push(`stderr=${event.lastStderr.join(" | ")}`);
      }
      const message = messageParts.join(" ");
      this.outputStatus = "error";
      this.reportGraphicsError("output_helper_error", message);
      this.outputSupervisor.start({
        reason: "helper_exit",
        config: this.outputConfig,
        error: new Error(message),
      });
      this.notifyOutputConnectionChange();
    });
  }

  private selectRenderer(): GraphicsRenderer {
    if (process.env.BRIDGE_GRAPHICS_RENDERER === "stub") {
      return new StubRenderer();
    }

    // A manager with a fixed bus hands its identity to its own renderer child
    // at spawn. Without overrides the child inherits the process env, which
    // this manager owns (ownsProcessFrameBusEnv).
    const { frameBusOverrides } = this.deps;
    return frameBusOverrides
      ? new ElectronRendererClient({
          spawnEnv: buildFrameBusSpawnEnv(frameBusOverrides),
        })
      : new ElectronRendererClient();
  }

  private buildRendererConfig(
    config: GraphicsOutputConfigT,
    frameBusConfig: FrameBusConfigT | null = this.frameBusConfig,
  ): GraphicsRendererConfigT {
    return {
      width: config.format.width,
      height: config.format.height,
      fps: config.format.fps,
      pixelFormat: frameBusConfig?.pixelFormat ?? 1,
      framebusName: frameBusConfig?.name ?? "",
      framebusSlotCount: frameBusConfig?.slotCount ?? 0,
      framebusSize: frameBusConfig?.size ?? 0,
      backgroundMode: resolveSessionBackgroundMode(config.outputKey),
    };
  }

  private failGraphics(code: GraphicsErrorCodeT, message: string): never {
    this.reportGraphicsError(code, message);
    throw new GraphicsError(code, message);
  }

  /**
   * Announce an error. It says nothing about the output: whoever knows that
   * the output changed sets `outputStatus` first. The web app locks the
   * graphics buttons while the status is not `ready`.
   */
  private reportGraphicsError(code: string, message: string): void {
    this.lastOutputError = {
      code,
      message,
      at: Date.now(),
    };
    const publishGraphicsError =
      this.deps.publishGraphicsError ?? publishGraphicsErrorEvent;
    publishGraphicsError(code as GraphicsErrorCodeT, message);
    publishGraphicsStatusEvent("output_error", this.getStatusSnapshot());
  }

  private async removeLayerById(
    layerId: string,
    reason: string,
  ): Promise<void> {
    const wasActive = this.layers.has(layerId);
    if (this.outputConfig?.outputKey === "browser_input") {
      removeLayerState(
        {
          layers: this.layers,
          categoryToLayer: this.categoryToLayer,
        },
        layerId,
      );
      this.browserInputRuntime.removeLayer(layerId);
    } else {
      await removeLayerWithRenderer(
        {
          renderer: this.renderer,
          layers: this.layers,
          categoryToLayer: this.categoryToLayer,
        },
        layerId,
        reason,
      );
    }

    if (wasActive) {
      this.recordSessionGraphic("graphic_hidden", layerId, null, null);
      this.usageRecorder.recordLayerHidden({
        source: this.sourceId,
        layerId,
        reason,
      });
    }
  }
}

export const graphicsManager = new GraphicsManager({ browserInputRuntime });
