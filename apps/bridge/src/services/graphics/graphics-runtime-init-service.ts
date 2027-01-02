import { assetRegistry } from "./asset-registry.js";
import { outputConfigStore } from "./output-config-store.js";
import type { GraphicsOutputConfigT } from "./graphics-schemas.js";
import type { GraphicsOutputAdapter } from "./output-adapter.js";
import type {
  GraphicsRenderer,
  GraphicsRendererConfigT,
} from "./renderer/graphics-renderer.js";
import { getBridgeContext } from "../bridge-context.js";
import { GraphicsError } from "./graphics-errors.js";

type GraphicsRuntimeInitServiceDepsT = {
  /**
   * Whether this manager owns persisted output state. The meeting planes run
   * through the SAME GraphicsManager class but are reconfigured explicitly on
   * every meeting start - persisting their config only let them overwrite the
   * studio selection in the shared store, so a meeting session cost the
   * operator the studio output on the next bridge start.
   */
  usePersistedOutputConfig?: boolean;
  getRenderer: () => GraphicsRenderer;
  setRenderer: (renderer: GraphicsRenderer) => void;
  setOutputAdapter: (adapter: GraphicsOutputAdapter) => void;
  setOutputConfig: (config: GraphicsOutputConfigT | null) => void;
  createStubRenderer: () => GraphicsRenderer;
  createStubOutputAdapter: () => GraphicsOutputAdapter;
  selectOutputAdapter: (config: GraphicsOutputConfigT) => Promise<GraphicsOutputAdapter>;
  applyFrameBusConfig: (config: GraphicsOutputConfigT) => void;
  buildRendererConfig: (config: GraphicsOutputConfigT) => GraphicsRendererConfigT;
  /** The saved output did not come up. */
  reportOutputFailure: (code: string, message: string) => void;
  /** The renderer reported an error; the output may well keep running. */
  reportRendererError: (message: string) => void;
};

export type GraphicsRuntimeInitResultT = {
  persistedApplyFailed: boolean;
  persistedConfig: GraphicsOutputConfigT | null;
};

/**
 * Runtime initializer and startup recovery workflow for graphics services.
 *
 * This service centralizes renderer startup, fallback to stub renderer,
 * asset bootstrap, and persisted output-config recovery logic. Loading the
 * persisted state (`initialize`) and applying it (`applyPersistedOutput`) are
 * separate steps: the output is applied only once the web app activates a
 * Studio/Conference mode, never at bridge start.
 */
export class GraphicsRuntimeInitService {
  constructor(private readonly deps: GraphicsRuntimeInitServiceDepsT) {}

  /**
   * Initialize graphics runtime once at process startup: assets, the
   * persisted output store (loaded and logged, not applied) and the renderer.
   */
  async initialize(): Promise<void> {
    await assetRegistry.initialize();
    if (this.deps.usePersistedOutputConfig === false) {
      await this.initializeRendererWithFallback();
      return;
    }
    await outputConfigStore.initialize();
    this.logPersistedRuntimeState();

    await this.initializeRendererWithFallback();
  }

  /**
   * Apply the persisted output config loaded by `initialize()`.
   *
   * Same error handling as the former startup apply: on failure the runtime
   * falls back to the stub adapter, the persisted config is kept, and the
   * caller hands recovery to the output supervisor. No-op for managers that
   * do not own the shared store (meeting planes).
   */
  async applyPersistedOutput(): Promise<GraphicsRuntimeInitResultT> {
    if (this.deps.usePersistedOutputConfig === false) {
      return { persistedApplyFailed: false, persistedConfig: null };
    }
    return this.applyPersistedOutputConfigIfPresent();
  }

  private logPersistedRuntimeState(): void {
    const assetCount = Object.keys(assetRegistry.getAssetMap()).length;
    const outputConfig = outputConfigStore.getConfig();
    getBridgeContext().logger.info(
      `[Graphics] Loaded persisted runtime state ${JSON.stringify({
        outputConfigured: Boolean(outputConfig),
        outputKey: outputConfig?.outputKey ?? null,
        format: outputConfig?.format ?? null,
        assetCount,
      })}`
    );
  }

  private async initializeRendererWithFallback(): Promise<void> {
    let renderer = this.deps.getRenderer();
    try {
      await renderer.initialize();
      getBridgeContext().logger.info(
        `[Graphics] Renderer initialized: ${renderer.constructor.name}`
      );
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      getBridgeContext().logger.warn(
        `[Graphics] Renderer init failed, falling back to stub: ${errorMessage}`
      );
      renderer = this.deps.createStubRenderer();
      await renderer.initialize();
      this.deps.setRenderer(renderer);
      getBridgeContext().logger.info(
        `[Graphics] Renderer initialized: ${renderer.constructor.name}`
      );
    }

    renderer.onError((error) => {
      this.deps.reportRendererError(error.message);
    });
    await renderer.setAssets(assetRegistry.getAssetMap());
  }

  private async applyPersistedOutputConfigIfPresent(): Promise<GraphicsRuntimeInitResultT> {
    const persisted = outputConfigStore.getConfig();
    if (!persisted) {
      return { persistedApplyFailed: false, persistedConfig: null };
    }
    if (persisted.outputKey === "key_fill_ndi") {
      // Earlier versions accepted it and showed nothing. There is nothing to
      // wait for, so it must not go to the output supervisor.
      getBridgeContext().logger.warn(
        "[Graphics] Saved output Key & Fill NDI is not available; choose another output"
      );
      return { persistedApplyFailed: false, persistedConfig: null };
    }

    this.deps.setOutputConfig(persisted);
    this.deps.applyFrameBusConfig(persisted);
    let stage: "renderer" | "output_helper" = "renderer";
    let nextAdapter: GraphicsOutputAdapter | null = null;
    const renderer = this.deps.getRenderer();

    try {
      await renderer.configureSession(this.deps.buildRendererConfig(persisted));
      stage = "output_helper";
      nextAdapter = await this.deps.selectOutputAdapter(persisted);
      await nextAdapter.configure(persisted);
      this.deps.setOutputAdapter(nextAdapter);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      // A typed GraphicsError (e.g. output_device_not_found from the adapter
      // factory) keeps its code; everything else maps by stage.
      const errorCode =
        error instanceof GraphicsError
          ? error.code
          : stage === "renderer"
            ? "renderer_error"
            : "output_helper_error";
      this.deps.reportOutputFailure(errorCode, errorMessage);
      getBridgeContext().logger.error(
        `[Graphics] Failed to apply persisted output config, falling back to stub: ${errorMessage}`
      );

      if (nextAdapter) {
        try {
          await nextAdapter.stop();
        } catch (stopError) {
          const stopMessage =
            stopError instanceof Error ? stopError.message : String(stopError);
          getBridgeContext().logger.warn(
            `[Graphics] Failed to stop failed startup output adapter: ${stopMessage}`
          );
        }
      }

      this.deps.setOutputConfig(null);
      this.deps.setOutputAdapter(this.deps.createStubOutputAdapter());
      // The persisted config is KEPT on purpose. Deleting it turned every
      // transient startup failure (a helper not ready, a display not yet
      // enumerated) into permanent data loss: the operator had to pick the
      // output again after every restart. A config that is genuinely wrong
      // fails again on the next start and is visible in the log; one that was
      // only unlucky simply works again.
      getBridgeContext().logger.warn(
        "[Graphics] Kept persisted output config despite startup failure; reconfigure to replace it"
      );
      return { persistedApplyFailed: true, persistedConfig: persisted };
    }
    return { persistedApplyFailed: false, persistedConfig: persisted };
  }
}
