import type { ConnectionStateT, ConnectionTargetT } from "@broadify/protocol";
import {
  CONNECTION_NOT_SWITCHABLE,
  ConnectionRegistryError,
  toConnectionStats,
  type RegisteredConnectionT,
} from "../connections/connection-registry.js";
import type { PgmSourceConnectionSnapshotT } from "./pgm-helper-manager.js";
import type { PgmSourceFileT } from "./pgm-source-store.js";

/** Id of the program source; the only one of its kind today. */
export const PROGRAM_SOURCE_CONNECTION_ID = "program_source";

/** What the PGM helper manager has to offer for the connection list. */
export type ProgramSourceConnectionSourceT = {
  getSourceConnectionSnapshot(): PgmSourceConnectionSnapshotT;
  /** The saved source: the target of a connection the bridge has not restored (yet). */
  getSource(): PgmSourceFileT;
  onSourceConnectionChange(listener: () => void): () => void;
};

function toTarget(input: NonNullable<PgmSourceFileT["input"]>): ConnectionTargetT {
  return {
    kind: "program_source",
    input_kind: input.kind,
    stable_key: input.stable_key,
    display_name: input.display_name,
  };
}

/**
 * The program source (live program preview) as one entry of the bridge's
 * connection list (ADR-0014).
 *
 * The source is desired from the moment the operator selects it until they
 * clear it; the bridge selects the saved source again at its start. The
 * entry is read-only: the source is chosen with `pgm_select_source` and
 * cleared with `pgm_clear_source`, and clearing forgets it, so there is
 * nothing to turn on again.
 *
 * @param source The PGM helper manager.
 * @returns The program source connection for `ConnectionRegistry.register`.
 */
export function createProgramSourceConnection(
  source: ProgramSourceConnectionSourceT
): RegisteredConnectionT {
  return {
    id: PROGRAM_SOURCE_CONNECTION_ID,
    kind: "program_source",

    getState(): ConnectionStateT {
      const snapshot = source.getSourceConnectionSnapshot();
      const input = snapshot.config?.input ?? source.getSource().input;
      return {
        id: PROGRAM_SOURCE_CONNECTION_ID,
        kind: "program_source",
        desired: snapshot.desired,
        phase: snapshot.phase,
        since: snapshot.since,
        target: input ? toTarget(input) : null,
        attempt: snapshot.attempt,
        next_attempt_at: snapshot.nextAttemptAt,
        last_error: snapshot.lastError,
        stats: toConnectionStats(snapshot.stats),
      };
    },

    async setDesired(): Promise<void> {
      throw new ConnectionRegistryError(
        CONNECTION_NOT_SWITCHABLE,
        "The program source is selected with pgm_select_source and cleared with pgm_clear_source"
      );
    },

    subscribe: (listener) => source.onSourceConnectionChange(listener),
  };
}
