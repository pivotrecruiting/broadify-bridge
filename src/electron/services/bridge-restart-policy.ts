/**
 * When the desktop app starts the bridge service again after it exited
 * without being asked to.
 *
 * The service is restarted without an end: 1 s after the first exit,
 * doubling up to 30 s. A service that ran for a minute worked, so its next
 * exit starts with the shortest wait again.
 */
export const BRIDGE_RESTART_BASE_DELAY_MS = 1000;
export const BRIDGE_RESTART_MAX_DELAY_MS = 30_000;
export const BRIDGE_RESTART_STABLE_RUN_MS = 60_000;

export type BridgeRestartStateT = {
  /** Restarts in a row without a stable run in between. */
  consecutive: number;
};

export function createBridgeRestartState(): BridgeRestartStateT {
  return { consecutive: 0 };
}

/**
 * Decide the wait before the next start.
 *
 * @param state Restart state so far.
 * @param uptimeMs How long the service ran before this exit; null when it
 * never came up (a start that failed).
 * @returns The wait and the state to keep.
 */
export function nextBridgeRestart(
  state: BridgeRestartStateT,
  uptimeMs: number | null
): { delayMs: number; attempt: number; state: BridgeRestartStateT } {
  const ranStably = uptimeMs !== null && uptimeMs >= BRIDGE_RESTART_STABLE_RUN_MS;
  const attempt = (ranStably ? 0 : state.consecutive) + 1;
  const delayMs = Math.min(
    BRIDGE_RESTART_BASE_DELAY_MS * 2 ** (attempt - 1),
    BRIDGE_RESTART_MAX_DELAY_MS
  );
  return { delayMs, attempt, state: { consecutive: attempt } };
}
