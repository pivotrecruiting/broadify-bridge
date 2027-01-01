import { getBridgeContext } from "../bridge-context.js";
import { GraphicsError, type GraphicsErrorCodeT } from "./graphics-errors.js";
import type { GraphicsOutputConfigT } from "./graphics-schemas.js";
import type { GraphicsOutputAdapter } from "./output-adapter.js";
import type {
  GraphicsRenderer,
  GraphicsRendererConfigT,
} from "./renderer/graphics-renderer.js";
import {
  applyFrameBusEnv,
  clearFrameBusEnv,
  type FrameBusConfigT,
} from "./framebus/framebus-config.js";

export type OutputTransitionStageT =
  | "renderer_configure"
  | "previous_adapter_stop"
  | "next_adapter_select"
  | "next_adapter_configure"
  | "persist";

type OutputTransitionRuntimeT = {
  outputConfig: GraphicsOutputConfigT | null;
  frameBusConfig: FrameBusConfigT | null;
  outputAdapter: GraphicsOutputAdapter;
};

type GraphicsOutputTransitionServiceDepsT = {
  getRenderer: () => GraphicsRenderer;
  getRuntime: () => OutputTransitionRuntimeT;
  setRuntime: (runtime: OutputTransitionRuntimeT) => void;
  selectOutputAdapter: (config: GraphicsOutputConfigT) => Promise<GraphicsOutputAdapter>;
  persistConfig: (config: GraphicsOutputConfigT) => Promise<void>;
  clearPersistedConfig: () => Promise<void>;
  resolveFrameBusConfig: (
    config: GraphicsOutputConfigT,
    previous: FrameBusConfigT | null
  ) => FrameBusConfigT;
  buildRendererConfig: (
    config: GraphicsOutputConfigT,
    frameBusConfig: FrameBusConfigT | null
  ) => GraphicsRendererConfigT;
  logFrameBusConfigChange: (
    previous: FrameBusConfigT | null,
    next: FrameBusConfigT
  ) => void;
  ownsProcessFrameBusEnv: boolean;
};

/**
 * Error raised when an atomic output transition fails.
 */
export class GraphicsOutputTransitionError extends Error {
  constructor(
    public readonly stage: OutputTransitionStageT,
    message: string,
    /** Typed code of the underlying GraphicsError, when there was one. */
    public readonly code: GraphicsErrorCodeT | null = null,
    /** The output that ran before the transition runs again. */
    public readonly previousOutputRestored: boolean = false
  ) {
    super(message);
    this.name = "GraphicsOutputTransitionError";
  }
}

export type OutputTransitionOptionsT = {
  /**
   * The transition brings back the output that is already configured (its
   * helper exited, its device was unplugged): the supervisor's attempt, not a
   * choice of the operator. A failure then leaves everything as it is: the
   * previous adapter is the dead one and is not started again as a rollback,
   * and the saved config is never cleared. It is what the operator wants; the
   * bridge keeps it and keeps trying until the device is back.
   */
  recovery?: boolean;
};

/**
 * Atomic output transition service.
 *
 * Serializes output transitions and guarantees rollback to the previous
 * runtime state if any transition stage fails.
 */
export class GraphicsOutputTransitionService {
  private transitionChain: Promise<void> = Promise.resolve();

  constructor(private readonly deps: GraphicsOutputTransitionServiceDepsT) {}

  private ownsProcessFrameBusEnv(): boolean {
    return this.deps.ownsProcessFrameBusEnv;
  }

  /**
   * Wait for currently running output transition to complete.
   */
  async waitForTransition(): Promise<void> {
    await this.transitionChain;
  }

  /**
   * Apply output configuration atomically.
   *
   * @param config Validated output configuration.
   * @param options `recovery` for the supervisor's attempt to bring the
   * configured output back.
   */
  async runAtomicTransition(
    config: GraphicsOutputConfigT,
    options: OutputTransitionOptionsT = {}
  ): Promise<void> {
    await this.enqueue(async () => {
      await this.applyAtomic(config, options);
    });
  }

  private async enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const runPromise = this.transitionChain.then(operation, operation);
    this.transitionChain = runPromise
      .then(() => undefined)
      .catch(() => undefined);
    return runPromise;
  }

  private async applyAtomic(
    config: GraphicsOutputConfigT,
    options: OutputTransitionOptionsT
  ): Promise<void> {
    const previous = this.deps.getRuntime();
    const nextFrameBusConfig = this.deps.resolveFrameBusConfig(
      config,
      previous.frameBusConfig
    );
    const nextRendererConfig = this.deps.buildRendererConfig(
      config,
      nextFrameBusConfig
    );
    let nextOutputAdapter: GraphicsOutputAdapter | null = null;
    let stage: OutputTransitionStageT = "next_adapter_select";

    try {
      nextOutputAdapter = await this.deps.selectOutputAdapter(config);

      stage = "renderer_configure";
      await this.deps.getRenderer().configureSession(nextRendererConfig);

      stage = "previous_adapter_stop";
      await previous.outputAdapter.stop();

      if (this.ownsProcessFrameBusEnv()) {
        // Studio output helpers consume FrameBus env vars on configure/start.
        applyFrameBusEnv(nextFrameBusConfig);
      }

      stage = "next_adapter_configure";
      await nextOutputAdapter.configure(config);

      stage = "persist";
      await this.deps.persistConfig(config);

      this.deps.setRuntime({
        outputConfig: config,
        frameBusConfig: nextFrameBusConfig,
        outputAdapter: nextOutputAdapter,
      });
      this.deps.logFrameBusConfigChange(previous.frameBusConfig, nextFrameBusConfig);
    } catch (error) {
      const rollbackResult = await this.rollback({
        previous,
        nextOutputAdapter,
        recovery: options.recovery === true,
      });
      const message = error instanceof Error ? error.message : String(error);
      const rollbackSuffix = rollbackResult.ok
        ? ""
        : ` | rollback_failed=${rollbackResult.message}`;
      throw new GraphicsOutputTransitionError(
        stage,
        `${message}${rollbackSuffix}`,
        error instanceof GraphicsError ? error.code : null,
        // A recovery does not start the previous adapter again, see rollback().
        rollbackResult.ok &&
          options.recovery !== true &&
          previous.outputConfig !== null
      );
    }
  }

  private async rollback(params: {
    previous: OutputTransitionRuntimeT;
    nextOutputAdapter: GraphicsOutputAdapter | null;
    recovery: boolean;
  }): Promise<{ ok: true } | { ok: false; message: string }> {
    const rollbackErrors: string[] = [];

    if (params.nextOutputAdapter) {
      try {
        await params.nextOutputAdapter.stop();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        rollbackErrors.push(`stop_next_adapter=${message}`);
      }
    }

    try {
      if (this.ownsProcessFrameBusEnv()) {
        if (params.previous.frameBusConfig) {
          applyFrameBusEnv(params.previous.frameBusConfig);
        } else {
          clearFrameBusEnv();
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      rollbackErrors.push(`restore_framebus_env=${message}`);
    }

    if (params.previous.outputConfig) {
      try {
        const previousRendererConfig = this.deps.buildRendererConfig(
          params.previous.outputConfig,
          params.previous.frameBusConfig
        );
        await this.deps.getRenderer().configureSession(previousRendererConfig);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        rollbackErrors.push(`restore_renderer_config=${message}`);
      }

      // A recovery replaces the adapter of the output that went away. That
      // adapter cannot be started either while the device is gone, so there
      // is nothing to roll back to: the output simply stays down.
      if (!params.recovery) {
        try {
          await params.previous.outputAdapter.configure(params.previous.outputConfig);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          rollbackErrors.push(`restore_previous_adapter=${message}`);
        }
      }
    }

    this.deps.setRuntime(params.previous);

    if (rollbackErrors.length === 0) {
      return { ok: true };
    }

    getBridgeContext().logger.error(
      `[Graphics] Output transition rollback failed: ${rollbackErrors.join(" | ")}`
    );

    if (params.recovery) {
      // The saved config is the operator's choice, not the cause of this
      // failure: it stays, so the output comes back after a bridge restart.
      return { ok: false, message: rollbackErrors.join(" | ") };
    }

    if (this.ownsProcessFrameBusEnv()) {
      clearFrameBusEnv();
    }
    try {
      await this.deps.clearPersistedConfig();
      getBridgeContext().logger.warn(
        "[Graphics] Cleared persisted output config after rollback failure"
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      getBridgeContext().logger.warn(
        `[Graphics] Failed to clear persisted output config after rollback failure: ${message}`
      );
    }

    return { ok: false, message: rollbackErrors.join(" | ") };
  }
}
