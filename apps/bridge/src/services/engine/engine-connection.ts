import type { ConnectionStateT, ConnectionTargetT } from "@broadify/protocol";
import type { ConnectionSupervisorSnapshotT } from "../connections/connection-supervisor.js";
import {
  CONNECTION_NOT_CONFIGURED,
  ConnectionRegistryError,
  toConnectionStats,
  type RegisteredConnectionT,
} from "../connections/connection-registry.js";
import type { EngineConnectConfig } from "./engine-adapter-interface.js";

/** Id of the engine connection; the only one of its kind today. */
export const ENGINE_CONNECTION_ID = "engine";

/** What the engine service has to offer for the connection list. */
export type EngineConnectionSourceT = {
  getConnectionSnapshot(): ConnectionSupervisorSnapshotT<EngineConnectConfig>;
  /** The operator's last choice, connected or not; null before it was loaded. */
  getPersistedChoice(): EngineConnectConfig | null;
  loadPersistedChoice(): Promise<EngineConnectConfig | null>;
  /** Connect the choice and keep it connected; resolves once it is desired. */
  connectPersistedChoice(choice: EngineConnectConfig): Promise<void>;
  disconnect(): Promise<void>;
  onConnectionChange(listener: () => void): () => void;
};

function toTarget(config: EngineConnectConfig): ConnectionTargetT {
  const transport = config.transport ?? "network";
  return transport === "usb"
    ? { kind: "engine", type: config.type, transport }
    : { kind: "engine", type: config.type, transport, ip: config.ip, port: config.port };
}

/**
 * The engine as one entry of the bridge's connection list (ADR-0014).
 *
 * @param source The engine service.
 * @returns The engine connection for `ConnectionRegistry.register`.
 */
export function createEngineConnection(
  source: EngineConnectionSourceT
): RegisteredConnectionT {
  return {
    id: ENGINE_CONNECTION_ID,
    kind: "engine",

    getState(): ConnectionStateT {
      const snapshot = source.getConnectionSnapshot();
      // A connection that is off still shows what it would connect to.
      const config = snapshot.config ?? source.getPersistedChoice();
      return {
        id: ENGINE_CONNECTION_ID,
        kind: "engine",
        desired: snapshot.desired,
        phase: snapshot.phase,
        since: snapshot.since,
        target: config ? toTarget(config) : null,
        attempt: snapshot.attempt,
        next_attempt_at: snapshot.nextAttemptAt,
        last_error: snapshot.lastError,
        stats: toConnectionStats(snapshot.stats),
      };
    },

    async load(): Promise<void> {
      await source.loadPersistedChoice();
    },

    async setDesired(desired: boolean): Promise<void> {
      if (!desired) {
        await source.disconnect();
        return;
      }
      if (source.getConnectionSnapshot().desired) {
        return;
      }
      const choice = await source.loadPersistedChoice();
      if (!choice) {
        throw new ConnectionRegistryError(
          CONNECTION_NOT_CONFIGURED,
          "No engine is set up on this bridge"
        );
      }
      await source.connectPersistedChoice(choice);
    },

    subscribe: (listener) => source.onConnectionChange(listener),
  };
}
