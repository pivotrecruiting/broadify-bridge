# Task: One supervisor for every connection; the engine runs on it (`feature/connection-supervisor`)

## Raw request
ADR-0014, stage 2. The engine had its own supervisor, the graphics output another, the program source a
third mechanism, each with its own rules. Stage 1 of the audit made the engine one never give up, but had to
bend the reported status ("disconnected while it keeps probing") because desired and actual were one field.

Local commits only; nothing is pushed; no bridge, helper or app is started; no device is opened.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `connection-stats`, `feature/connection-supervisor`, stacked on
  `feature/connection-state-model`
- Base branch: dev (20729e65 = v0.27.3-rc.32)
- Zones touched: `apps/bridge/src/services/connections` (new), `apps/bridge/src/services/engine-adapter.ts`,
  removal of `apps/bridge/src/services/engine/engine-connection-supervisor.ts`, docs.
- Not touched: adapters, native helpers, SDKs, the relay, the web app, the output and program source paths.

## Plan
1. `ConnectionSupervisor<TConfig>`: desired config, phase (`connected`, `connecting`, `waiting`, `off`),
   attempt count, next attempt, last error, counters. One backoff (1 s doubling to 30 s, 20 % jitter), without
   an end. The connection kind provides a driver (`open`, `close`, `release`) and reports `sessionLost`,
   `sessionImpaired` (it recovers by itself; optional grace) and `sessionRestored`. A cheap check before an
   attempt (`canAttempt`) and `wake()` for the kinds that have hot-plug.
2. `EngineAdapterService` uses it. The adapter's state after the session came up is translated into the three
   session reports; what an adapter says while an attempt connects is ignored.
3. The older engine status is derived from the supervisor's snapshot in one function (`statusFields`), with
   the "disconnected after five failed attempts" rule kept for web apps that read only that status.
4. The counters live in the supervisor.
5. An open that a newer open overtook before it created its adapter creates none.
6. Tests of the general supervisor; the engine service tests stay the safety net.

## Acceptance criteria
1. The supervisor never gives up while a config is desired, for a restore, a lost session and a manual failure
   to a known target; a manual failure to an unknown target ends the desire and keeps the reason.
2. `phase` and `desired` are reported separately; `waiting` carries the time of the next attempt.
3. A session that recovers by itself is left alone for the grace time and counts one drop, whether it comes
   back, times out or reports the loss itself.
4. `canAttempt` false skips attempts without ending the wait; a throwing check does not stop the supervisor.
5. `wake()` attempts at once only while waiting.
6. A late failure of an attempt that a newer connect or a disconnect replaced changes nothing.
7. The engine service behaves as before for everything its 58 tests pin; three of them change (see notes).
8. All bridge tests pass.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking):
  - Found on the way: two opens could race. A startup attempt that a manual connect overtook before it created
    its adapter went on and left an adapter connecting beside the manual one, never closed. Fixed with a
    session counter; one new test, and the existing test of a superseded attempt now lets the attempt reach
    its adapter first.
  - `reconnect.attempt` in the older status is now the number of the attempt that waits or runs (failed
    attempts + 1), the same for a restore and for a lost session. Two expectations changed by one.
  - A manual failure to the known engine no longer shows `error` for a moment and publishes no `engine_error`:
    the connection stays desired and waits. The command still returns its error.
  - The cadence is one backoff now (1, 2, 4, 8, 16, 30, 30 … s). The older status turns to `disconnected`
    after five failed attempts, one scheduled retry earlier than in stage 1 for a restore.
  - `canAttempt` and `wake()` have no user yet; the program source and the graphics output follow.
- Handoff to human (if any): none

## Verification
- [x] Tests pass: `npx jest apps/bridge/src --runInBand`: 207 suites, 3049 tests passed (28 new for the
  supervisor, 59 for the engine service)
- [x] Lint / type-check pass: `npx eslint` on the changed files: clean; `npx tsc -p tsconfig.build.json
  --noEmit` in `apps/bridge`: no errors
- [ ] Browser-verified (if UI-affecting): not UI-affecting
- [x] Bug reproduced before the fix, gone after: for the race, the existing test of a superseded attempt failed
  with the new supervisor (the overtaken attempt's adapter was never closed) and passes with the session
  counter
- Not run: no bridge started, no device opened.
