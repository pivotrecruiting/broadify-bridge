import type { ConnectionPhaseT, ConnectionStateT } from "@broadify/protocol";
import {
  ConnectionRegistryError,
  toConnectionStats,
  type RegisteredConnectionT,
} from "../connections/connection-registry.js";
import type { ConnectionStatsSnapshotT } from "../shared/connection-stats.js";
import type { GraphicsOutputConnectionViewT } from "./graphics-manager.js";

/** Id of the Studio graphics output; the only one of its kind today. */
export const GRAPHICS_OUTPUT_CONNECTION_ID = "graphics_output";
/** Error code of `setDesired` for the output: it is switched by its own commands. */
export const CONNECTION_NOT_SWITCHABLE = "connection_not_switchable";

/** What the Studio graphics manager has to offer for the connection list. */
export type GraphicsOutputConnectionSourceT = {
  getOutputConnectionView(): GraphicsOutputConnectionViewT;
  onOutputConnectionChange(listener: () => void): () => void;
};

const emptyStats = (since: number): ConnectionStatsSnapshotT => ({
  since,
  connects: 0,
  drops: 0,
  recoveries: 0,
  failedAttempts: 0,
  lastConnectedAt: null,
  lastDropAt: null,
  downSince: null,
  lastRecoveryMs: null,
  longestRecoveryMs: null,
  lastError: null,
});

const phaseOf = (view: GraphicsOutputConnectionViewT): ConnectionPhaseT => {
  if (view.ready) {
    return "connected";
  }
  if (view.configuring) {
    return "connecting";
  }
  const supervised = view.supervised;
  if (supervised?.desired && supervised.phase !== "connected") {
    return supervised.phase;
  }
  return "off";
};

/**
 * The Studio graphics output as one entry of the bridge's connection list
 * (ADR-0014).
 *
 * The output is desired when an output on a device is up, is being brought
 * back, or waits for its device. A stub output and "nothing configured" are
 * not desired. The entry is read-only: the output is configured and reset
 * with `graphics_configure_outputs`, which validates ports and formats.
 *
 * @param source The Studio graphics manager.
 * @param startedAt Start of the counters shown before the supervisor has any.
 * @returns The output connection for `ConnectionRegistry.register`.
 */
export function createGraphicsOutputConnection(
  source: GraphicsOutputConnectionSourceT,
  startedAt: number = Date.now()
): RegisteredConnectionT {
  let phase: ConnectionPhaseT = "off";
  let since = startedAt;

  return {
    id: GRAPHICS_OUTPUT_CONNECTION_ID,
    kind: "graphics_output",

    getState(): ConnectionStateT {
      const view = source.getOutputConnectionView();
      const supervised = view.supervised;
      const nextPhase = phaseOf(view);
      if (nextPhase !== phase) {
        phase = nextPhase;
        since = supervised && supervised.phase === nextPhase ? supervised.since : Date.now();
      }
      const waiting = phase === "waiting" || phase === "connecting";
      const config = view.config;
      return {
        id: GRAPHICS_OUTPUT_CONNECTION_ID,
        kind: "graphics_output",
        // Saved but not started (before the restore) counts as not desired:
        // nothing is working on it yet.
        desired: phase !== "off",
        phase,
        since,
        target: config
          ? {
              kind: "graphics_output",
              output_key: config.outputKey,
              output_ids: [config.targets.output1Id, config.targets.output2Id].filter(
                (id): id is string => typeof id === "string" && id.length > 0
              ),
            }
          : null,
        attempt: waiting ? (supervised?.attempt ?? 0) : 0,
        next_attempt_at: phase === "waiting" ? (supervised?.nextAttemptAt ?? null) : null,
        last_error:
          phase === "connected" || !view.lastError
            ? null
            : {
                code: view.lastError.code,
                message: view.lastError.message,
                at: view.lastError.at,
              },
        stats: toConnectionStats(supervised?.stats ?? emptyStats(startedAt)),
      };
    },

    async setDesired(): Promise<void> {
      throw new ConnectionRegistryError(
        CONNECTION_NOT_SWITCHABLE,
        "The graphics output is configured and reset with graphics_configure_outputs"
      );
    },

    subscribe: (listener) => source.onOutputConnectionChange(listener),
  };
}
