# Task: Honest engine status while the bridge reconnects (`fix/engine-reconnect-honest-status`)

## Raw request
Audit of the device connections, 2026-12-11, findings C2, C3 and C4. The engine connection feels unstable
although the device is fine, because the status the bridge reports jumps while its own supervisor is working:

- C2: after a drop the state is reset to `disconnected` although the next attempt is already scheduled.
- C3: every failed background attempt sets `error` and publishes `engine_error`, against the documented
  contract ("auto-reconnect failures stay on connecting"). The existing test did not see it, because its fake
  adapter threw without reporting an error state first, unlike the real adapters.
- C4: a manual disconnect during a connect that is still in flight is overwritten up to 10 s later by that
  attempt's failure.

Local commits only; nothing is pushed; no bridge, helper or app is started; no device is opened.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `connection-stats`, `fix/engine-reconnect-honest-status`, stacked on
  `feature/connection-stats`
- Base branch: dev (20729e65 = v0.27.3-rc.32)
- Zones touched: `apps/bridge/src/services/engine-adapter.ts`, `apps/bridge/src/services/engine`
  (supervisor, state store), `apps/bridge/src/services/mode` (comment only), docs.
- Not touched: adapters, native helpers, SDKs, the relay, the protocol package, the web app.

## Plan
1. Tests first, with an adapter that reports `error` before its connect rejects (the existing
   `createFailingRestoreAdapters`): a reconnected drop, a failing startup restore, a disconnect during a connect.
   They have to fail on the old code.
2. Supervisor: the driver gets `release()` (close the adapter, keep the state) next to `close()` (end the
   session, reset the state). A drop and the take-over after the self-heal grace release; a disconnect and a
   give-up close. `isSupervising()` says whether a loss is reconnected.
3. Service: `reportedStatus()` maps what the adapter says to what the bridge reports. While the supervisor
   owns the recovery (a background attempt, or a session that came up), a loss or a failed attempt is
   `connecting`, with the reason in `error` / `reconnect.lastError`. The first retry after a drop keeps the
   reason of the drop.
4. Service: a failure of a session that a disconnect or a newer connect took away writes no state and counts
   as no failed attempt.
5. The gate "publish restore errors only in a Studio mode" (`startupRestoreActive`, `isStudioRestoreActive`
   dependency) goes: background attempts no longer produce an error state at all.
6. State store: `connectedSince` is cleared whenever the status is not `connected`.
7. Docs: `engine-connection-lifecycle.md`, `mode-activation.md`, `relay-protocol.md`.

## Acceptance criteria
1. After a drop of a connected engine with a desired config, no `engine_status` with `disconnected` or `error`
   is published until the engine is connected again or the operator disconnects; the state is `connecting`
   with the reason of the drop, then with `reconnect`.
2. A failed background attempt (startup restore or session reconnect) with an adapter that reports `error`
   first leaves the state on `connecting` with `reconnect.lastError`, publishes no `engine_error` and
   broadcasts no `engine.error`, whatever mode is active.
3. A manual connect that fails still reports `error`, publishes `engine_error` with the adapter's code and
   broadcasts `engine.error`.
4. A manual disconnect during an in-flight connect leaves `disconnected` without an error when that attempt
   fails later, and the attempt counts as no failed attempt.
5. The three new tests fail without the production change (seen: 3 failed) and pass with it.
6. All bridge tests pass.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking):
  - The `engine_connect` command of an attempt that a disconnect took away still returns the attempt's late
    error to its caller (up to 10 s later for ATEM). Ending it at once needs either a change in every adapter
    or a race in the central connect path; left out on purpose.
  - `ModeActivationState.isStudioRestoreActive()` has no reader in production code any more; kept with its
    tests.
  - Web app: its "Disconnect" button is disabled while the engine is `connecting`
    (`connection-button.tsx`, `disconnectOnly ? !isConnected || isLoading`). With a reconnect loop that never
    ends the operator cannot stop it or enter another device. That exists today after every drop; this branch
    makes `connecting` steady instead of flickering. The web app must allow a disconnect while connecting
    before this ships.
  - Changed tests: two tests of the removed gate are replaced by one that asserts no `engine_error` in any
    mode; two tests that expected `engine_error` for a drop of a connected engine now expect `connecting`
    (drop) and a failing manual connect (error code).
- Handoff to human (if any): the web app point above.

## Verification
- [x] Tests pass: `npx jest apps/bridge/src --runInBand`: 207 suites, 2994 tests passed
- [x] Lint / type-check pass: `npx eslint` on the changed `.ts` files: clean; `npx tsc -p tsconfig.build.json
  --noEmit` in `apps/bridge`: no errors
- [ ] Browser-verified (if UI-affecting): not run; the web app is not part of this branch
- [x] Bug reproduced before the fix, gone after: the three new tests failed on the old production code
  (the startup restore published `connecting, error, connecting, connecting, error, ...`), and pass now
- Not run: no bridge started, no device opened. The status sequence is proven against the fake adapter that
  behaves like the real ones, not against an ATEM, vMix or TriCaster.
