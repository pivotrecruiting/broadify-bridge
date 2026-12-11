# Task: The bridge restores the engine at its own start (`feature/connect-on-start`)

## Raw request
ADR-0014, stage 4, and the product owner's requirement of 2026-12-11: a connection the bridge builds by
itself has to stand whether or not a web app is open, visible or open on several devices. Until now the
engine was restored only when a web app sent `mode_activate`, which depended on a visible tab and on the
buttons of the selected session, and was not repeated when it got lost.

Local commits only; nothing is pushed; no bridge, helper or app is started; no device is opened.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `connection-stats`, `feature/connect-on-start`, stacked on
  `feature/connection-registry`
- Base branch: dev (20729e65 = v0.27.3-rc.32)
- Zones touched: `apps/bridge/src/server.ts`, command router (capability), `packages/protocol` (capability
  type), docs.

## Plan
1. `startServer()` calls `engineAdapter.startPersistedAutoConnect()` right after `listen`, before and
   independent of the relay connect.
2. The capability `connects_on_start` becomes the list of kinds the bridge connects at its own start
   (`["engine"]`), so a web app can tell that the graphics output still needs `mode_activate`.
3. Docs: lifecycle, mode activation, connection list, ADR stage table.

## Acceptance criteria
1. A bridge that starts restores the engine without any command from a web app.
2. The restore does not wait for the relay.
3. An engine the operator disconnected is not restored (pinned by the store and service tests of the
   previous branches).
4. A later `mode_activate` arms no second restore (pinned by the idempotency tests of the service).
5. The persisted graphics output is still applied only on `mode_activate`.
6. All bridge tests pass.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking):
  - Consequence for operators (ADR-0014, "Folgen"): whoever left an engine connected gets it restored at
    every bridge start, also on a day with meetings only, until they disconnect it once. For an ATEM over USB
    that means the bridge claims it as soon as it is reachable.
  - This reverses the decision of rc.19 ("no restore at start"). Its reason, error toasts in a meeting, is
    gone because background attempts publish no `engine_error`; not checked against a web app.
- Handoff to human (if any): none

## Verification
- [x] Tests pass: `npx jest apps/bridge/src --runInBand`: 209 suites, 3080 tests passed
- [x] Lint / type-check pass: `npx eslint` on the changed files: clean; `npm run build:protocol` and
  `npx tsc -p tsconfig.build.json --noEmit` in `apps/bridge`: no errors
- [ ] Browser-verified (if UI-affecting): not UI-affecting
- [x] Bug reproduced before the fix, gone after: the server test that pinned "no restore at start" is
  replaced by one that pins the restore
- Not run: no bridge started, no device opened.
