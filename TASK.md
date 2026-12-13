# Task: The meeting helper is restarted without an end (`fix/meeting-helper-keeps-restarting`)

## Raw request
Gabriel (2026-12-12): "okay kannst du kameras noch mit bauen?", and on the question of what to build: "Beides,
klein zuerst": first the small part (the camera in the connection list, no giving up after a helper crash),
then stage 3 of the camera plan. This is the "no giving up" part.

The meeting helper owns cameras, keyer, virtual camera and program output. After a crash the bridge restarted
it three times (after 1, 2 and 4 s) and then gave up: everything stayed dead until someone started the engine
again by hand. Mixer, output and program source are tried without an end since ADR-0014; the camera was the
exception.

Local commits only; nothing is pushed; no bridge and no helper is started.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `connection-stats`, `fix/meeting-helper-keeps-restarting`, stacked on
  `fix/relay-result-redelivery`
- Base branch: dev (20729e65 = v0.27.3-rc.32)
- Zones touched: `apps/bridge/src/services/meeting/meeting-helper-manager.ts` (`scheduleRestart`), a new test
  file, `docs/bridge/dev/meeting-helper-dev-setup.md`.
- Not touched: the shared `helper-restart-policy` (its three quick attempts stay), the native helper, what is
  replayed after a restart, the web app.

## Plan
1. When the quick attempts are used up, the operator is told once as before (`meeting_error` with
   `helper_restart_exhausted`, same text), and the bridge keeps trying every 60 s.
2. A slow attempt that works restores the camera, keyer and virtual camera like a quick one and reports
   `engine_restarted`.
3. The attempts end with a stop or a start by the operator and with the bridge's shutdown, as before. A
   helper that ran for a minute starts the next series with the quick attempts again.

## Acceptance criteria
1. A helper that does not come back is started after 1, 2 and 4 s and then once a minute without an end;
   `helper_restart_exhausted` is published once per series.
2. A later attempt that works replays the runtime configuration once and publishes `engine_restarted`; no
   timer is left.
3. A stop, a start by the operator and `beginShutdown()` end the attempts.
4. The existing manager tests pass unchanged; `npm run lint` and the bridge's jest suite pass.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking):
  - A helper that dies on every start is now started once a minute for as long as the engine is wanted. With
    a camera in the session that can mean a camera light that comes on briefly every minute. The operator
    ends it with "stop"; the entry in the connection list (next branch) shows it as waiting with the attempt
    count.
  - The text of `helper_restart_exhausted` is unchanged, so an older web app shows what it showed. That the
    bridge keeps trying is in the bridge log and, from the next branch on, in the connection list.
  - Not seen with a real helper.
- Handoff to human (if any): none for this branch alone; the device session covers it (kill the meeting
  helper several times in a row).

## Verification
- [x] Tests pass: `npm run test:jest`: 264 suites, 3752 tests passed; the two manager suites: 128 passed.
- [x] Lint pass: `npm run lint`: exit code 0.
- [x] New behaviour red before, green after: against the unchanged manager 2 of the 6 new tests failed (no
  attempt after the third, no return on a later attempt); the other 4 describe what stays. With the change
  all pass.
- Not run: no bridge started, no helper started.
