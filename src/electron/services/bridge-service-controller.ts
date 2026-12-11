import {
  createBridgeRestartState,
  nextBridgeRestart,
  type BridgeRestartStateT,
} from "./bridge-restart-policy.js";
import type { BridgeStartConfigT } from "./bridge-start-config-store.js";

/**
 * Why the bridge service is started:
 * - `operator`: the operator pressed start.
 * - `launch`: the app was launched and starts the service by itself.
 * - `restart`: the service exited without being asked to.
 */
export type BridgeStartOriginT = "operator" | "launch" | "restart";

export type BridgeStartResultT = {
  success: boolean;
  error?: string;
  actualPort?: number;
  webAppUrl?: string;
};

type TimerT = ReturnType<typeof setTimeout>;

type BridgeServiceControllerDepsT = {
  /** Start the service; resolves with the outcome, never rejects for a failed start. */
  start: (
    config: BridgeStartConfigT,
    origin: BridgeStartOriginT
  ) => Promise<BridgeStartResultT>;
  /** Stop the service on the operator's request. */
  stop: () => Promise<{ success: boolean; error?: string }>;
  loadConfig: () => BridgeStartConfigT | null;
  saveConfig: (config: BridgeStartConfigT) => void;
  /** Whether the app may start the service by itself (terms accepted, bridge named). */
  canStartWithoutOperator: () => boolean;
  /** A restart was scheduled; for the log and the window. */
  onRestartScheduled?: (info: { attempt: number; delayMs: number; reason: string }) => void;
  logger?: {
    info: (message: string) => void;
    warn: (message: string) => void;
  };
  now?: () => number;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
};

/**
 * Keeps the bridge service running while the app runs (ADR-0014, stage 6).
 *
 * The service is wanted from a start (by the operator or at the app's launch)
 * until the operator stops it or the app shuts down. While it is wanted, an
 * exit nobody asked for is answered with a restart, without an end. The
 * operator's last start config is remembered, so the next launch of the app
 * starts the service by itself.
 */
export class BridgeServiceController {
  private wanted = false;
  private starting = false;
  private shuttingDown = false;
  private config: BridgeStartConfigT | null = null;
  private runningSince: number | null = null;
  private restartState: BridgeRestartStateT = createBridgeRestartState();
  private restartTimer: TimerT | null = null;
  private readonly now: () => number;
  private readonly setTimeoutFn: typeof setTimeout;
  private readonly clearTimeoutFn: typeof clearTimeout;

  constructor(private readonly deps: BridgeServiceControllerDepsT) {
    this.now = deps.now ?? Date.now;
    this.setTimeoutFn = deps.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = deps.clearTimeoutFn ?? clearTimeout;
  }

  /** The operator starts the service with this config. */
  async startByOperator(config: BridgeStartConfigT): Promise<BridgeStartResultT> {
    this.clearRestartTimer();
    this.restartState = createBridgeRestartState();
    const result = await this.run(config, "operator");
    if (result.success) {
      this.saveConfig(result.actualPort ? { ...config, port: result.actualPort } : config);
    }
    return result;
  }

  /**
   * The app was launched: start the service with the operator's last config.
   * Does nothing before the first start by the operator, or while the app
   * may not start the service by itself.
   *
   * @returns The outcome, or null when nothing was started.
   */
  async startOnLaunch(): Promise<BridgeStartResultT | null> {
    if (this.wanted || this.starting || this.shuttingDown) {
      return null;
    }
    const config = this.deps.loadConfig();
    if (!config || !this.deps.canStartWithoutOperator()) {
      return null;
    }
    const result = await this.run(config, "launch");
    if (!result.success) {
      // Wanted all the same: a launch that fails is retried like a crash.
      this.wanted = true;
      this.scheduleRestart(null, result.error ?? "start failed");
    }
    return result;
  }

  /** The operator stops the service: it is not wanted until the next start. */
  async stopByOperator(): Promise<{ success: boolean; error?: string }> {
    this.wanted = false;
    this.runningSince = null;
    this.clearRestartTimer();
    return this.deps.stop();
  }

  /** The app shuts down: nothing is restarted any more. */
  beginShutdown(): void {
    this.shuttingDown = true;
    this.wanted = false;
    this.clearRestartTimer();
  }

  /**
   * The service process exited.
   *
   * @param expected True when the exit was asked for (a stop, a shutdown, or
   * the stop that precedes a start).
   */
  handleExit(expected: boolean): void {
    const uptimeMs = this.runningSince !== null ? this.now() - this.runningSince : null;
    this.runningSince = null;
    if (expected || !this.wanted || this.shuttingDown || this.starting) {
      // An exit during a start is that start's failure; its result decides.
      return;
    }
    this.scheduleRestart(uptimeMs, "exited unexpectedly");
  }

  /** True while the service should be running. */
  isWanted(): boolean {
    return this.wanted;
  }

  /** True while a restart is waiting for its time. */
  isRestartPending(): boolean {
    return this.restartTimer !== null;
  }

  private async run(
    config: BridgeStartConfigT,
    origin: BridgeStartOriginT
  ): Promise<BridgeStartResultT> {
    this.starting = true;
    let result: BridgeStartResultT;
    try {
      result = await this.deps.start(config, origin);
    } catch (error) {
      result = {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      this.starting = false;
    }
    if (this.shuttingDown) {
      return result;
    }
    if (result.success) {
      this.wanted = true;
      this.config = result.actualPort ? { ...config, port: result.actualPort } : config;
      this.runningSince = this.now();
    } else if (origin === "operator") {
      this.wanted = false;
    }
    return result;
  }

  private scheduleRestart(uptimeMs: number | null, reason: string): void {
    const config = this.config ?? this.deps.loadConfig();
    if (!config || this.restartTimer) {
      return;
    }
    const next = nextBridgeRestart(this.restartState, uptimeMs);
    this.restartState = next.state;
    this.deps.logger?.warn(
      `[BridgeService] Service ${reason}; restart attempt ${next.attempt} in ${next.delayMs} ms`
    );
    this.deps.onRestartScheduled?.({
      attempt: next.attempt,
      delayMs: next.delayMs,
      reason,
    });
    this.restartTimer = this.setTimeoutFn(() => {
      this.restartTimer = null;
      void this.restart(config);
    }, next.delayMs);
    this.restartTimer.unref?.();
  }

  private async restart(config: BridgeStartConfigT): Promise<void> {
    if (!this.wanted || this.shuttingDown) {
      return;
    }
    const result = await this.run(config, "restart");
    if (result.success) {
      this.deps.logger?.info("[BridgeService] Service is running again");
      return;
    }
    if (this.wanted && !this.shuttingDown) {
      this.scheduleRestart(null, result.error ?? "restart failed");
    }
  }

  private saveConfig(config: BridgeStartConfigT): void {
    try {
      this.deps.saveConfig(config);
    } catch (error) {
      this.deps.logger?.warn(
        `[BridgeService] Could not remember the start config: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) {
      this.clearTimeoutFn(this.restartTimer);
      this.restartTimer = null;
    }
  }
}
