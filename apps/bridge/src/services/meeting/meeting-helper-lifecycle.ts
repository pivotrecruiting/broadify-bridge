/**
 * Lifecycle of the meeting helper as the bridge sees it.
 *
 * - `stopped`: nobody wants the engine (never started, or stopped on purpose).
 * - `starting`: a start is in flight.
 * - `running`: the helper answered its first control.ping.
 * - `error`: the engine is wanted but down. Crash recovery works in this state
 *   only, so nothing but a start or an intentional stop may leave it.
 */
export type MeetingHelperLifecycleStateT =
  | "stopped"
  | "starting"
  | "running"
  | "error";

/**
 * - `start`: a start attempt begins.
 * - `ready`: the started helper answers.
 * - `fail`: the start attempt failed, or the process could not be spawned.
 * - `exit`: the helper process ended although nobody asked it to.
 * - `stop`: an intentional end (stop command, bridge shutdown).
 */
export type MeetingHelperLifecycleEventT =
  | "start"
  | "ready"
  | "fail"
  | "exit"
  | "stop";

const TRANSITIONS: Record<
  MeetingHelperLifecycleStateT,
  Partial<Record<MeetingHelperLifecycleEventT, MeetingHelperLifecycleStateT>>
> = {
  // After a stop, the rest of an interrupted start no longer counts.
  stopped: { start: "starting" },
  starting: { ready: "running", fail: "error", exit: "error", stop: "stopped" },
  running: { fail: "error", exit: "error", stop: "stopped" },
  // A helper that is killed after a failed start exits a moment later; that
  // exit must not end the recovery that is already scheduled.
  error: { start: "starting", stop: "stopped" },
};

/** The state after `event`; an event without a transition changes nothing. Pure. */
export function nextLifecycle(
  state: MeetingHelperLifecycleStateT,
  event: MeetingHelperLifecycleEventT,
): MeetingHelperLifecycleStateT {
  return TRANSITIONS[state][event] ?? state;
}
