# Task: The connection list rides on `get_status` (`feature/connections-in-status`)

## Raw request
ADR-0014, preparation of the web app stage. The audit found that status events reach a browser only when it
hangs on the same relay machine as the bridge (finding C1), and that the web app switches its fallback poll
off while its socket counts as subscribed. The web app polls `get_status` every 5 s for its bridge link
anyway. If the connection list is part of that answer, the web app's display is right within one poll
whatever happens to the events, without one extra command.

Local commits only; nothing is pushed; no bridge, helper or app is started; no device is opened.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `connection-stats`, `feature/connections-in-status`, stacked on
  `feature/bridge-service-autostart`
- Base branch: dev (20729e65 = v0.27.3-rc.32)
- Zones touched: command router (`get_status`), `server.ts`, docs.

## Plan
1. `get_status.data.connections_status`: the event's payload (`{ connections, at }`) as it is in memory
   (`connectionRegistry.getStatus()`), no disk read in the poll path.
2. `startServer()` reads what the connections keep on disk once (`connectionRegistry.loadStatus()`), so the
   target of a connection that is off is there from the first poll on.

## Acceptance criteria
1. `get_status` returns `connections_status` with the registry's list and its time, and reads nothing from disk
   for it.
2. The bridge loads the connections' disk state once at its start.
3. All bridge tests pass.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking):
  - The answer of `get_status` grows by one small object per connection (three at most for now).
- Handoff to human (if any): none

## Verification
- [x] Tests pass: `npx jest apps/bridge/src --runInBand`: 209 suites, 3082 tests passed
- [x] Lint / type-check pass: `npx eslint` on the changed files: clean; `npx tsc -p tsconfig.build.json
  --noEmit` in `apps/bridge`: no errors
- [ ] Browser-verified (if UI-affecting): not UI-affecting
- [ ] Bug reproduced before the fix, gone after: not a bug fix
