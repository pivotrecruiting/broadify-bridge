import type { EngineConnectConfig } from "./engine-adapter-interface.js";
import type { EngineReconnectInfoT, EngineStatusT } from "../engine-types.js";
import { ReconnectScheduler } from "../shared/backoff.js";

export const STARTUP_AUTO_CONNECT_DELAY_MS = 3000;
/** Scheduled retries of the active phase; after them the supervisor probes. */
export const ACTIVE_RETRY_ATTEMPTS = 5;
export const RECONNECT_BASE_DELAY_MS = 1000;
export const RECONNECT_MAX_DELAY_MS = 30_000;
export const RECONNECT_JITTER_RATIO = 0.2;
/** Distance of two quiet probes once the active retries are used up. */
export const PROBE_INTERVAL_MS = 30_000;
export const SELF_HEAL_GRACE_MS = 30_000;

type EngineConnectOriginT = "manual" | "startup";
/**
 * How the driver opens a session:
 * - `manual`: the operator asked; a failure is theirs to see.
 * - `retry`: an attempt of the active phase; the engine is "connecting".
 * - `probe`: a quiet attempt of the probing phase; nothing changes unless it
 *   comes up.
 */
export type EngineOpenModeT = "manual" | "retry" | "probe";
type SchedulerKindT = "retry" | "probe";
type TimerT = ReturnType<typeof setTimeout>;

type EngineConnectionSupervisorDepsT = {
  driver: {
    open(config: EngineConnectConfig, mode?: EngineOpenModeT): Promise<void>;
    /** End the session for good: close the adapter and reset the state. */
    close(): Promise<void>;
    /**
     * Close the adapter of a session the supervisor reconnects. The reported
     * state stays as it is: what the engine is between two attempts follows
     * from the phase (`onReconnectStateChange`), not from closing an adapter.
     */
    release(): Promise<void>;
  };
  getStatus: () => EngineStatusT;
  onReconnectStateChange: (info: EngineReconnectInfoT | null) => void;
  /**
   * Whether a manual connect that failed is retried in the background: true
   * for the engine that worked before (it is probably just off), false for a
   * config that never worked (it may be a typo). Without it nothing is retried.
   */
  keepTryingAfterManualFailure?: (config: EngineConnectConfig) => Promise<boolean>;
  createScheduler?: (kind: SchedulerKindT) => ReconnectScheduler;
  logger?: {
    debug?: (message: string) => void;
    info?: (message: string) => void;
    warn?: (message: string) => void;
    error?: (message: string) => void;
  };
  now?: () => number;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  random?: () => number;
};

/**
 * Keeps the engine the operator asked for connected.
 *
 * A desired config exists from a connect until a disconnect or the shutdown.
 * While it exists the supervisor never gives up: a lost session and a failed
 * background attempt are retried in two phases.
 *
 * - Active: `ACTIVE_RETRY_ATTEMPTS` retries with exponential backoff. The
 *   engine is reported as connecting.
 * - Probing: one quiet attempt every `PROBE_INTERVAL_MS`, without an end. The
 *   engine is reported as disconnected, so the operator is free to connect
 *   something else, and it comes back by itself once it is reachable.
 */
export class EngineConnectionSupervisor {
  private desired: EngineConnectConfig | null = null;
  private shutdownRequested = false;
  private generation = 0;
  private readonly retryScheduler: ReconnectScheduler;
  private readonly probeScheduler: ReconnectScheduler;
  private selfHealTimer: TimerT | null = null;
  private readonly deps: Required<
    Omit<
      EngineConnectionSupervisorDepsT,
      "logger" | "createScheduler" | "random" | "keepTryingAfterManualFailure"
    >
  > &
    Pick<
      EngineConnectionSupervisorDepsT,
      "logger" | "random" | "keepTryingAfterManualFailure"
    >;

  constructor(deps: EngineConnectionSupervisorDepsT) {
    this.deps = {
      now: Date.now,
      setTimeoutFn: setTimeout,
      clearTimeoutFn: clearTimeout,
      ...deps,
    };
    const timing = {
      setTimeoutFn: this.deps.setTimeoutFn,
      clearTimeoutFn: this.deps.clearTimeoutFn,
      now: this.deps.now,
      random: deps.random,
    };
    this.retryScheduler =
      deps.createScheduler?.("retry") ??
      new ReconnectScheduler({
        baseMs: RECONNECT_BASE_DELAY_MS,
        maxMs: RECONNECT_MAX_DELAY_MS,
        jitterRatio: RECONNECT_JITTER_RATIO,
        maxAttempts: ACTIVE_RETRY_ATTEMPTS,
        ...timing,
      });
    this.probeScheduler =
      deps.createScheduler?.("probe") ??
      new ReconnectScheduler({
        baseMs: PROBE_INTERVAL_MS,
        maxMs: PROBE_INTERVAL_MS,
        jitterRatio: RECONNECT_JITTER_RATIO,
        ...timing,
      });
  }

  async connect(
    config: EngineConnectConfig,
    origin: EngineConnectOriginT
  ): Promise<void> {
    this.generation += 1;
    const generation = this.generation;
    this.shutdownRequested = false;
    this.desired = config;
    this.cancelPending();
    this.resetSchedulers();
    if (origin !== "manual") {
      await this.runAttempt(generation, "retry");
      return;
    }

    try {
      await this.deps.driver.open(config, "manual");
    } catch (error) {
      if (generation === this.generation) {
        await this.handleManualFailure(config, generation, error);
      }
      throw error;
    }
    if (generation !== this.generation) {
      return;
    }
    this.deps.onReconnectStateChange(null);
  }

  async disconnect(): Promise<void> {
    this.desired = null;
    this.generation += 1;
    this.cancelPending();
    await this.deps.driver.close();
  }

  beginShutdown(): void {
    this.shutdownRequested = true;
    this.desired = null;
    this.generation += 1;
    this.cancelPending();
  }

  /**
   * True while a desired config exists and no shutdown began: a lost session
   * is reconnected and a failed background attempt is retried.
   */
  isSupervising(): boolean {
    return this.desired !== null && !this.shutdownRequested;
  }

  cancelPending(): void {
    this.retryScheduler.cancel();
    this.probeScheduler.cancel();
    this.clearSelfHealTimer();
    this.deps.onReconnectStateChange(null);
  }

  handleSessionStatus(prev: EngineStatusT, next: EngineStatusT): void {
    if (!this.desired || this.shutdownRequested) {
      return;
    }
    if (prev === "connected" && next === "connected") {
      this.clearSelfHealTimer();
      return;
    }
    if (prev === "connected" && next === "connecting") {
      this.armSelfHealGrace(this.generation);
      return;
    }
    if (
      prev === "connected" &&
      (next === "disconnected" || next === "error")
    ) {
      this.beginRecovery(this.generation);
    }
  }

  /**
   * A manual connect failed. The engine that worked before is retried like a
   * lost session; anything else is not desired any more.
   */
  private async handleManualFailure(
    config: EngineConnectConfig,
    generation: number,
    error: unknown
  ): Promise<void> {
    // The answer may come from disk: whatever goes wrong there, the caller
    // gets the error of its connect, not of this lookup.
    const keepTrying = await Promise.resolve()
      .then(() => this.deps.keepTryingAfterManualFailure?.(config) ?? false)
      .catch(() => false);
    if (generation !== this.generation || this.shutdownRequested) {
      return;
    }
    if (!keepTrying) {
      this.desired = null;
      return;
    }
    this.scheduleNext(generation, this.errorMessage(error));
  }

  /** A working session is lost: release it and start the two phases anew. */
  private beginRecovery(generation: number): void {
    this.retryScheduler.cancel();
    this.probeScheduler.cancel();
    this.clearSelfHealTimer();
    void this.deps.driver.release();
    if (!this.desired || this.shutdownRequested || generation !== this.generation) {
      return;
    }
    this.resetSchedulers();
    this.scheduleNext(generation);
  }

  private async runAttempt(
    generation: number,
    mode: "retry" | "probe"
  ): Promise<void> {
    const config = this.desired;
    if (!config || this.shutdownRequested || generation !== this.generation) {
      return;
    }
    try {
      await this.deps.driver.open(config, mode);
      if (generation !== this.generation) {
        return;
      }
      this.resetSchedulers();
      this.deps.onReconnectStateChange(null);
    } catch (error) {
      if (!this.desired || this.shutdownRequested || generation !== this.generation) {
        return;
      }
      this.scheduleNext(generation, this.errorMessage(error));
    }
  }

  /**
   * Schedule the next attempt: an active retry while there are any left,
   * otherwise a quiet probe.
   */
  private scheduleNext(generation: number, lastError?: string): void {
    const wasProbing = this.probeScheduler.attempt > 0;
    const retrying = this.retryScheduler.schedule(() =>
      this.runAttempt(generation, "retry")
    );
    if (!retrying) {
      this.probeScheduler.schedule(() => this.runAttempt(generation, "probe"));
      if (!wasProbing) {
        this.deps.logger?.info?.(
          `[Engine] Active retries used up; probing every ${Math.round(
            PROBE_INTERVAL_MS / 1000
          )} s until the engine is back`
        );
      }
    }
    const scheduler = retrying ? this.retryScheduler : this.probeScheduler;
    this.deps.onReconnectStateChange({
      attempt: this.retryScheduler.attempt + this.probeScheduler.attempt,
      nextRetryAt: scheduler.getNextRetryAt(),
      lastError,
      probing: !retrying,
    });
  }

  private resetSchedulers(): void {
    this.retryScheduler.reset();
    this.probeScheduler.reset();
  }

  private armSelfHealGrace(generation: number): void {
    this.clearSelfHealTimer();
    this.selfHealTimer = this.deps.setTimeoutFn(() => {
      this.selfHealTimer = null;
      if (this.deps.getStatus() === "connected") {
        return;
      }
      this.beginRecovery(generation);
    }, SELF_HEAL_GRACE_MS);
    this.selfHealTimer.unref?.();
  }

  private clearSelfHealTimer(): void {
    if (!this.selfHealTimer) {
      return;
    }
    this.deps.clearTimeoutFn(this.selfHealTimer);
    this.selfHealTimer = null;
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
