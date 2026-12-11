/**
 * Counters of one supervised connection since the bridge started.
 */
export type ConnectionStatsSnapshotT = {
  /** When counting started. */
  since: number;
  /** Times the connection came up. */
  connects: number;
  /** Times a working connection was lost without anyone asking for it. */
  drops: number;
  /** Drops that ended in a working connection again. */
  recoveries: number;
  /** Connect attempts that failed. */
  failedAttempts: number;
  lastConnectedAt: number | null;
  lastDropAt: number | null;
  /** Start of the current outage; null while connected or closed on request. */
  downSince: number | null;
  /** How long the last recovered outage lasted. */
  lastRecoveryMs: number | null;
  longestRecoveryMs: number | null;
  /** Last error an observation or a failed attempt carried. */
  lastError: string | null;
};

export type ConnectionStatsEventT =
  | { kind: "drop"; at: number; error: string | null }
  | { kind: "recovery"; at: number; downMs: number; failedAttempts: number };

type ConnectionStatsOptionsT = {
  now?: () => number;
};

type ObserveOptionsT = {
  /** The loss was asked for (operator disconnect, shutdown): not a drop. */
  requested?: boolean;
  error?: string | null;
};

/**
 * Counts what one connection does: drops, failed attempts and how long a
 * recovery took. Pure bookkeeping: it is told what happened and never touches
 * a device, a timer or a log. The owner logs the events `observe` returns.
 */
export class ConnectionStats {
  private readonly now: () => number;
  private readonly since: number;
  private connected = false;
  private connects = 0;
  private drops = 0;
  private recoveries = 0;
  private failedAttempts = 0;
  private failedAttemptsWhileDown = 0;
  private lastConnectedAt: number | null = null;
  private lastDropAt: number | null = null;
  private downSince: number | null = null;
  private lastRecoveryMs: number | null = null;
  private longestRecoveryMs: number | null = null;
  private lastError: string | null = null;

  constructor(options: ConnectionStatsOptionsT = {}) {
    this.now = options.now ?? Date.now;
    this.since = this.now();
  }

  /**
   * Report whether the connection works right now. Repeated reports of the
   * same answer are ignored, so every state change can be passed through.
   *
   * @returns The drop or recovery this report completed, if any.
   */
  observe(
    connected: boolean,
    options: ObserveOptionsT = {}
  ): ConnectionStatsEventT | null {
    if (options.error) {
      this.lastError = options.error;
    }
    if (connected === this.connected) {
      if (!connected && options.requested) {
        // The operator gave up on an outage: it is over, not recovered.
        this.endOutage();
      }
      return null;
    }
    this.connected = connected;
    const at = this.now();

    if (connected) {
      this.connects += 1;
      this.lastConnectedAt = at;
      if (this.downSince === null) {
        this.failedAttemptsWhileDown = 0;
        return null;
      }
      const downMs = Math.max(0, at - this.downSince);
      const failedAttempts = this.failedAttemptsWhileDown;
      this.recoveries += 1;
      this.lastRecoveryMs = downMs;
      this.longestRecoveryMs = Math.max(this.longestRecoveryMs ?? 0, downMs);
      this.endOutage();
      return { kind: "recovery", at, downMs, failedAttempts };
    }

    if (options.requested) {
      this.endOutage();
      return null;
    }
    this.drops += 1;
    this.lastDropAt = at;
    this.downSince = at;
    this.failedAttemptsWhileDown = 0;
    return { kind: "drop", at, error: options.error ?? null };
  }

  /** Report a connect attempt that did not end in a working connection. */
  attemptFailed(error?: string | null): void {
    this.failedAttempts += 1;
    this.failedAttemptsWhileDown += 1;
    if (error) {
      this.lastError = error;
    }
  }

  snapshot(): ConnectionStatsSnapshotT {
    return {
      since: this.since,
      connects: this.connects,
      drops: this.drops,
      recoveries: this.recoveries,
      failedAttempts: this.failedAttempts,
      lastConnectedAt: this.lastConnectedAt,
      lastDropAt: this.lastDropAt,
      downSince: this.downSince,
      lastRecoveryMs: this.lastRecoveryMs,
      longestRecoveryMs: this.longestRecoveryMs,
      lastError: this.lastError,
    };
  }

  private endOutage(): void {
    this.downSince = null;
    this.failedAttemptsWhileDown = 0;
  }
}
