import type { ConnectionStateT, ConnectionTargetT } from "@broadify/protocol";

import {
  CONNECTION_NOT_CONFIGURED,
  ConnectionRegistryError,
  toConnectionStats,
  type RegisteredConnectionT,
} from "../connections/connection-registry.js";
import type { CompanionService } from "./companion-service.js";
import type { CompanionConfigT } from "./companion-schemas.js";

/** Id of the Companion connection; the only one of its kind. */
export const COMPANION_CONNECTION_ID = "companion";

export type CompanionConnectionSourceT = Pick<
  CompanionService,
  | "getConnectionSnapshot"
  | "getPersistedChoice"
  | "loadPersistedChoice"
  | "connectPersisted"
  | "disconnect"
  | "onConnectionChange"
>;

function toTarget(config: CompanionConfigT): ConnectionTargetT {
  return { kind: "companion", host: config.host, http_port: config.http_port, satellite_port: config.satellite_port };
}

/**
 * Companion's Satellite session as one entry of the bridge's connection list
 * (ADR-0014): switched on and off with `connection_set_desired` like the mixer.
 */
export function createCompanionConnection(source: CompanionConnectionSourceT): RegisteredConnectionT {
  return {
    id: COMPANION_CONNECTION_ID,
    kind: "companion",

    getState(): ConnectionStateT {
      const snapshot = source.getConnectionSnapshot();
      // A connection that is off still shows what it would connect to.
      const config = snapshot.config ?? source.getPersistedChoice();
      return {
        id: COMPANION_CONNECTION_ID,
        kind: "companion",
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
      if (!(await source.loadPersistedChoice())) {
        throw new ConnectionRegistryError(CONNECTION_NOT_CONFIGURED, "No Companion is set up on this bridge");
      }
      await source.connectPersisted();
    },

    subscribe: (listener) => source.onConnectionChange(listener),
  };
}
