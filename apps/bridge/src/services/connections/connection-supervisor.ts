import type { ConnectionPhaseT } from "@broadify/protocol";
import { ReconnectScheduler } from "../shared/backoff.js";
import {
  ConnectionStats,
  type ConnectionStatsSnapshotT,
} from "../shared/connection-stats.js";

export const RETRY_BASE_DELAY_MS = 1000;
export const RETRY_MAX_DELAY_MS = 30_000;
export const RETRY_JITTER_RATIO = 0.2;

/**
 * How the driver opens a session:
 * - `manual`: the operator asked; a failure is theirs to see.
 * - `background`: the supervisor's own attempt; it reports through the
 *   connection state only.
 */
export type ConnectionOpenModeT = "manual" | "background";

/** Why a connect was asked for: by the operator, or to restore what is desired. */
export type ConnectionConnectOriginT = "manual" | "restore";

export type ConnectionFailureT = {
  code: string | null;
  message: string;
  at: number;
};

/** What a connection kind has to provide. */
export type ConnectionDriverT<TConfig> = {
  /** Open a session with this config. Rejects when it did not come up. */
  open(config: TConfig, mode: ConnectionOpenModeT): Promise<void>;
  /** End the session for good: the connection is no longer desired. */
  close(): Promise<void>;
  /**
   * Free the resources of a session the supervisor opens again. The
   * connection stays desired.
   */
  release(): Promise<void>;
};

export type ConnectionSupervisorSnapshotT<TConfig> = {
  /** Whether the supervisor keeps this connection connected. */
  desired: boolean;
  phase: ConnectionPhaseT;
  /** When the phase began. */
  since: number;
  /** The config that is desired; null when nothing is. */
  config: TConfig | null;
  /** Failed attempts since it last worked; 0 while connected. */
  attempt: number;
  /** Set in `waiting`, else null. */
  nextAttemptAt: number | null;
  /** Why it is not connected or why the last attempt failed; null while connected. */
  lastError: ConnectionFailureT | null;
  stats: ConnectionStatsSnapshotT;
};

export type ConnectionSupervisorEventT =
  | { kind: "drop"; error: string | null }
  | { kind: "recovery"; downMs: number; failedAttempts: number };

type TimerT = ReturnType<typeof setTimeout>;

type ConnectionSupervisorDepsT<TConfig> = {
  driver: ConnectionDriverT<TConfig>;
  /** Called after every change of the snapshot. */
  onChange?: (snapshot: ConnectionSupervisorSnapshotT<TConfig>) => void;
  /** Called for a drop and for a recovery, for the owner to log. */
  onEvent?: (event: ConnectionSupervisorEventT) => void;
  /**
   * Whether a manual connect that failed is retried in the background: true
   * for a target that worked before (it is probably just off), false for one
   * that never worked (it may be a typo). Without it nothing is retried.
   */
  keepTryingAfterManualFailure?: (config: TConfig) => Promise<boolean>;
  /**
   * Cheap check before a background attempt, for example "is the device
   * plugged in". False skips the attempt; the connection keeps waiting.
   */
  canAttempt?: (config: TConfig) => boolean | Promise<boolean>;
  /**
   * How long a session that recovers by itself (`sessionImpaired`) is left
   * alone before the supervisor takes over. Without it there is no grace.
   */
  selfHealGraceMs?: number;
  /**
   * How long a session has to last to count as stable. A session that is
   * lost sooner does not start the waits from the shortest again: a device
   * that throws the bridge out right after every connect, or a helper that
   * crashes at its start, is tried with a growing wait instead of at the
   * shortest one without an end. Without it every lost session starts with
   * the shortest wait.
   */
  stableAfterMs?: number;
  /** Extracts a stable code from a failure, if the kind has one. */
  errorCode?: (error: unknown) => string | null;
  createScheduler?: () => ReconnectScheduler;
  now?: () => number;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  random?: () => number;
};

/**
 * Keeps one connection connected (ADR-0014).
 *
 * A connection is desired from a connect until a disconnect of the operator.
 * While it is desired the supervisor never gives up: after a failed attempt
 * and after a lost session it waits (1 s, doubling, at most 30 s) and tries
 * again, without an end. The waits start from the shortest again once a
 * session lasted (`stableAfterMs`). What should be and what is are separate:
 * `desired` is the one, `phase` the other.
 *
 * The supervisor knows nothing about devices. The connection kind provides a
 * driver and tells the supervisor when a working session is lost, starts to
 * recover by itself, or has recovered.
 */
export class ConnectionSupervisor<TConfig> {
  private desired: TConfig | null = null;
  private phase: ConnectionPhaseT = "off";
  private since: number;
  private attempt = 0;
  private lastError: ConnectionFailureT | null = null;
  private shutdownRequested = false;
  /** Bumped by every connect, disconnect and shutdown; stale work compares against it. */
  private generation = 0;
  private selfHealTimer: TimerT | null = null;
  /** When the session that works (or just stopped working) came up. */
  private connectedAt: number | null = null;
  private readonly scheduler: ReconnectScheduler;
  private readonly stats: ConnectionStats;
  private readonly now: () => number;
  private readonly setTimeoutFn: typeof setTimeout;
  private readonly clearTimeoutFn: typeof clearTimeout;

  constructor(private readonly deps: ConnectionSupervisorDepsT<TConfig>) {
    this.now = deps.now ?? Date.now;
    this.setTimeoutFn = deps.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = deps.clearTimeoutFn ?? clearTimeout;
    this.since = this.now();
    this.stats = new ConnectionStats({ now: this.now });
    this.scheduler =
      deps.createScheduler?.() ??
      new ReconnectScheduler({
        baseMs: RETRY_BASE_DELAY_MS,
        maxMs: RETRY_MAX_DELAY_MS,
        jitterRatio: RETRY_JITTER_RATIO,
        setTimeoutFn: this.setTimeoutFn,
        clearTimeoutFn: this.clearTimeoutFn,
        now: this.now,
        random: deps.random,
      });
  }

  /**
   * Make this config the desired one and connect.
   *
   * A manual connect rejects with the failure of its attempt. Whether the
   * supervisor keeps trying afterwards is decided by
   * `keepTryingAfterManualFailure`. A restore never rejects: its failure is
   * the first of the attempts the supervisor makes anyway.
   */
  async connect(config: TConfig, origin: ConnectionConnectOriginT): Promise<void> {
    const generation = this.startGeneration();
    this.shutdownRequested = false;
    this.desired = config;
    this.attempt = 0;
    this.lastError = null;

    if (origin !== "manual") {
      await this.runAttempt(generation);
      return;
    }

    // Forced: a manual connect can replace a background attempt that is
    // already connecting, with another config.
    this.setPhase("connecting", { force: true });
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
    this.markConnected();
  }

  /**
   * Take over a session that was opened outside the supervisor (the
   * operator's own, validated configure): this config is desired and
   * connected from now on. A later `sessionLost` is recovered like any other.
   */
  adopt(config: TConfig): void {
    this.startGeneration();
    this.shutdownRequested = false;
    this.desired = config;
    this.markConnected();
  }

  /**
   * Keep this config desired although it is not connected and an attempt
   * just failed outside the supervisor (a restore at start that found no
   * device). The first attempt of the supervisor comes after the first wait.
   */
  recover(config: TConfig, error?: unknown): void {
    const generation = this.startGeneration();
    this.shutdownRequested = false;
    this.desired = config;
    this.attempt = 0;
    this.lastError = error === undefined ? null : this.toFailure(error);
    this.scheduleNext(generation);
  }

  /** The operator does not want this connection any more. */
  async disconnect(): Promise<void> {
    this.startGeneration();
    this.desired = null;
    this.attempt = 0;
    this.lastError = null;
    this.stats.observe(false, { requested: true });
    this.setPhase("off");
    await this.deps.driver.close();
  }

  /** Stop all pending work; the driver is closed by the owner. */
  beginShutdown(): void {
    this.shutdownRequested = true;
    this.startGeneration();
    this.stats.observe(false, { requested: true });
  }

  /** True while a config is desired and no shutdown began. */
  isSupervising(): boolean {
    return this.desired !== null && !this.shutdownRequested;
  }

  getSnapshot(): ConnectionSupervisorSnapshotT<TConfig> {
    return {
      desired: this.desired !== null,
      phase: this.phase,
      since: this.since,
      config: this.desired,
      attempt: this.attempt,
      nextAttemptAt:
        this.phase === "waiting" ? this.scheduler.getNextRetryAt() : null,
      lastError: this.lastError,
      stats: this.stats.snapshot(),
    };
  }

  /**
   * Try now instead of at the scheduled time, for example because the device
   * was plugged in. Does nothing unless the connection is waiting.
   */
  wake(): void {
    if (this.phase !== "waiting" || !this.isSupervising()) {
      return;
    }
    this.scheduler.cancel();
    void this.runAttempt(this.generation);
  }

  /** The working session is gone: reconnect. */
  sessionLost(error?: unknown): void {
    if (!this.isSupervising() || (this.phase !== "connected" && !this.selfHealTimer)) {
      return;
    }
    this.beginRecovery(this.generation, error);
  }

  /**
   * The working session lost its device and tries to get it back by itself
   * (a library that reconnects). The supervisor waits `selfHealGraceMs`
   * before it takes over.
   */
  sessionImpaired(error?: unknown): void {
    if (!this.isSupervising() || this.phase !== "connected") {
      return;
    }
    const graceMs = this.deps.selfHealGraceMs ?? 0;
    if (graceMs <= 0) {
      this.beginRecovery(this.generation, error);
      return;
    }
    this.noteDrop(error);
    this.settleBackoffAfterSession();
    this.setPhase("connecting");
    const generation = this.generation;
    this.selfHealTimer = this.setTimeoutFn(() => {
      this.selfHealTimer = null;
      if (generation !== this.generation || !this.isSupervising()) {
        return;
      }
      this.beginRecovery(generation, error);
    }, graceMs);
    this.selfHealTimer.unref?.();
  }

  /** The session that tried to recover by itself works again. */
  sessionRestored(): void {
    if (!this.selfHealTimer || !this.isSupervising()) {
      return;
    }
    this.clearSelfHealTimer();
    this.markConnected();
  }

  private startGeneration(): number {
    this.generation += 1;
    this.scheduler.reset();
    this.clearSelfHealTimer();
    this.connectedAt = null;
    return this.generation;
  }

  /**
   * A session just ended. One that lasted starts the waits from the shortest
   * again; one that did not leaves them where they were.
   */
  private settleBackoffAfterSession(): void {
    const connectedAt = this.connectedAt;
    this.connectedAt = null;
    if (connectedAt === null) {
      return;
    }
    const stableAfterMs = this.deps.stableAfterMs ?? 0;
    if (this.now() - connectedAt >= stableAfterMs) {
      this.scheduler.reset();
    }
  }

  /**
   * A manual connect failed. The target that worked before is retried like a
   * lost session; anything else is not desired any more.
   */
  private async handleManualFailure(
    config: TConfig,
    generation: number,
    error: unknown
  ): Promise<void> {
    this.stats.attemptFailed(this.errorMessage(error));
    // The answer may come from disk: whatever goes wrong there, the caller
    // gets the error of its connect, not of this lookup.
    const keepTrying = await Promise.resolve()
      .then(() => this.deps.keepTryingAfterManualFailure?.(config) ?? false)
      .catch(() => false);
    if (generation !== this.generation || this.shutdownRequested) {
      return;
    }
    this.lastError = this.toFailure(error);
    if (!keepTrying) {
      this.desired = null;
      this.attempt = 0;
      this.setPhase("off");
      return;
    }
    this.attempt = 1;
    this.scheduleNext(generation);
  }

  /** A working session is lost: release it and start to try again. */
  private beginRecovery(generation: number, error?: unknown): void {
    const selfHealWasPending = this.selfHealTimer !== null;
    this.scheduler.cancel();
    this.settleBackoffAfterSession();
    this.clearSelfHealTimer();
    void this.deps.driver.release();
    if (!this.isSupervising() || generation !== this.generation) {
      return;
    }
    if (!selfHealWasPending) {
      this.noteDrop(error);
    } else if (error !== undefined) {
      this.lastError = this.toFailure(error);
    }
    this.attempt = 0;
    this.scheduleNext(generation);
  }

  private noteDrop(error?: unknown): void {
    this.lastError = error === undefined ? null : this.toFailure(error);
    const event = this.stats.observe(false, {
      error: this.lastError?.message ?? null,
    });
    if (event?.kind === "drop") {
      this.deps.onEvent?.({ kind: "drop", error: event.error });
    }
  }

  private async runAttempt(generation: number): Promise<void> {
    const config = this.desired;
    if (!config || this.shutdownRequested || generation !== this.generation) {
      return;
    }
    if (!(await this.mayAttempt(config))) {
      if (generation === this.generation && this.isSupervising()) {
        this.scheduleNext(generation);
      }
      return;
    }
    if (generation !== this.generation || !this.isSupervising()) {
      return;
    }
    this.setPhase("connecting");
    try {
      await this.deps.driver.open(config, "background");
    } catch (error) {
      if (generation !== this.generation || !this.isSupervising()) {
        return;
      }
      this.stats.attemptFailed(this.errorMessage(error));
      this.lastError = this.toFailure(error);
      this.attempt += 1;
      this.scheduleNext(generation);
      return;
    }
    if (generation !== this.generation) {
      return;
    }
    this.markConnected();
  }

  /** A failing check must not stop the supervisor: it then simply attempts. */
  private async mayAttempt(config: TConfig): Promise<boolean> {
    if (!this.deps.canAttempt) {
      return true;
    }
    try {
      return await this.deps.canAttempt(config);
    } catch {
      return true;
    }
  }

  private scheduleNext(generation: number): void {
    this.scheduler.schedule(() => this.runAttempt(generation));
    this.setPhase("waiting", { force: true });
  }

  private markConnected(): void {
    // The waits are not started from the shortest here: whether they are is
    // decided when this session ends, by how long it lasted.
    this.scheduler.cancel();
    this.connectedAt = this.now();
    this.attempt = 0;
    this.lastError = null;
    const event = this.stats.observe(true);
    if (event?.kind === "recovery") {
      this.deps.onEvent?.({
        kind: "recovery",
        downMs: event.downMs,
        failedAttempts: event.failedAttempts,
      });
    }
    this.setPhase("connected");
  }

  /**
   * @param options.force Report although the phase is the same: the next
   * attempt time or the last error changed.
   */
  private setPhase(phase: ConnectionPhaseT, options: { force?: boolean } = {}): void {
    if (this.phase !== phase) {
      this.phase = phase;
      this.since = this.now();
    } else if (!options.force) {
      return;
    }
    this.deps.onChange?.(this.getSnapshot());
  }

  private clearSelfHealTimer(): void {
    if (!this.selfHealTimer) {
      return;
    }
    this.clearTimeoutFn(this.selfHealTimer);
    this.selfHealTimer = null;
  }

  private toFailure(error: unknown): ConnectionFailureT {
    return {
      code: this.deps.errorCode?.(error) ?? null,
      message: this.errorMessage(error),
      at: this.now(),
    };
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
