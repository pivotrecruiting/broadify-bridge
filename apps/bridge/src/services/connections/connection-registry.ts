import type {
  ConnectionKindT,
  ConnectionStateT,
  ConnectionStatsT,
  ConnectionsStatusT,
} from "@broadify/protocol";
import type { ConnectionStatsSnapshotT } from "../shared/connection-stats.js";

/** Error code of `setDesired(id, true)` for a connection without a target. */
export const CONNECTION_NOT_CONFIGURED = "connection_not_configured";
/** Error code for an id the registry does not know. */
export const CONNECTION_UNKNOWN = "connection_unknown";
/**
 * Error code of `setDesired` for a connection that is switched by its own
 * commands (the graphics output, the program source).
 */
export const CONNECTION_NOT_SWITCHABLE = "connection_not_switchable";

export class ConnectionRegistryError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "ConnectionRegistryError";
  }
}

/** One connection the bridge owns, as the registry sees it. */
export type RegisteredConnectionT = {
  /** Stable id; unique in the registry. */
  id: string;
  kind: ConnectionKindT;
  /** The current state, built from what the connection knows right now. */
  getState(): ConnectionStateT;
  /**
   * Bring what the state needs from disk into memory (the persisted target
   * of a connection that is off). Called before a snapshot is read.
   */
  load?(): Promise<void>;
  /**
   * Turn the connection on (connect its persisted target and keep it
   * connected) or off (as a disconnect of the operator).
   *
   * @throws ConnectionRegistryError `connection_not_configured` when it is
   * turned on without a target.
   */
  setDesired(desired: boolean): Promise<void>;
  /** Tells the registry that `getState()` changed. */
  subscribe(listener: () => void): () => void;
};

type ConnectionRegistryDepsT = {
  /** Publishes the snapshot as the bridge event `connections_status`. */
  publish: (status: ConnectionsStatusT, reason: string) => void;
  now?: () => number;
};

/**
 * The list of connections the bridge owns (ADR-0014).
 *
 * Every connection kind registers here once. The registry answers "what
 * should be connected and what is", publishes that as one event whenever a
 * connection changes, and turns a set-up connection on or off by its id.
 */
export class ConnectionRegistry {
  private readonly connections = new Map<string, RegisteredConnectionT>();
  private readonly unsubscribes = new Map<string, () => void>();
  private publishQueued = false;
  private readonly now: () => number;

  constructor(private readonly deps: ConnectionRegistryDepsT) {
    this.now = deps.now ?? Date.now;
  }

  register(connection: RegisteredConnectionT): void {
    if (this.connections.has(connection.id)) {
      throw new Error(`Connection "${connection.id}" is already registered`);
    }
    this.connections.set(connection.id, connection);
    this.unsubscribes.set(
      connection.id,
      connection.subscribe(() => this.queuePublish())
    );
  }

  unregister(id: string): void {
    this.unsubscribes.get(id)?.();
    this.unsubscribes.delete(id);
    this.connections.delete(id);
  }

  /** The snapshot as it is in memory, in registration order. */
  getStatus(): ConnectionsStatusT {
    return {
      connections: Array.from(this.connections.values(), (connection) =>
        connection.getState()
      ),
      at: this.now(),
    };
  }

  /** The snapshot after every connection loaded what it keeps on disk. */
  async loadStatus(): Promise<ConnectionsStatusT> {
    await Promise.all(
      Array.from(this.connections.values(), (connection) =>
        // A connection that cannot read its file still has a state to show.
        connection.load?.().catch(() => undefined)
      )
    );
    return this.getStatus();
  }

  /**
   * Turn a connection on or off.
   *
   * @throws ConnectionRegistryError `connection_unknown` for an unknown id,
   * `connection_not_configured` when it is turned on without a target.
   */
  async setDesired(id: string, desired: boolean): Promise<ConnectionStateT> {
    const connection = this.connections.get(id);
    if (!connection) {
      throw new ConnectionRegistryError(
        CONNECTION_UNKNOWN,
        `Unknown connection "${id}"`
      );
    }
    await connection.setDesired(desired);
    return connection.getState();
  }

  /**
   * Several changes in one turn of the event loop (a phase change that also
   * moves the next attempt) become one event.
   */
  private queuePublish(): void {
    if (this.publishQueued) {
      return;
    }
    this.publishQueued = true;
    queueMicrotask(() => {
      this.publishQueued = false;
      this.deps.publish(this.getStatus(), "changed");
    });
  }
}

/** The counters in the wire shape of the connection state. */
export function toConnectionStats(
  stats: ConnectionStatsSnapshotT
): ConnectionStatsT {
  return {
    since: stats.since,
    connects: stats.connects,
    drops: stats.drops,
    recoveries: stats.recoveries,
    failed_attempts: stats.failedAttempts,
    last_connected_at: stats.lastConnectedAt,
    last_drop_at: stats.lastDropAt,
    down_since: stats.downSince,
    last_recovery_ms: stats.lastRecoveryMs,
    longest_recovery_ms: stats.longestRecoveryMs,
  };
}
