# Task: A slowly starting camera is not reopened to death (`fix/camera-stall-slow-start`)

## Raw request
Follow-up to the stall recovery (stage 1b). In a live test on macOS an external UVC webcam that needs several
seconds after each stream start for its first frame, and pauses for seconds between its first frames, never came
up: the stall watch reported it 1.5 s after the open, made its reopen due after 3 s, and the reopen waited only
4 s for a first frame before it closed the session and retried. Every retry started the stream anew. The same
camera as a standby showed the same loop. With stall recovery off it worked. Recovery must stay on: it is what
brings back a camera that another app reconfigured (the reopen applies our format again).

Asked for:
- Startup grace: after every open or reopen of a camera the watch makes no reopen due for 15 s and reports no
  stall before the first frame; afterwards the usual rules with backoff. A camera that ran normally and then
  stops keeps the fast path.
- The macOS reopen waits 15 s for the first frame and never tears down a session that is still starting. The
  warm switch of a control call keeps its 4 s (check what happens after it).
- Check (and pin where possible) that each reopen applies the planned format again.
- With stall recovery off, the stall error must not promise a recovery (keep the error code).
- Pure watch tests (slow start, irregular start, never delivering, stop after normal running, standby), a slow
  start in the test camera and a loop test that fails on the old rules. Docs. Windows unchanged.

Local commits only; nothing is pushed; no bridge, helper or app is started; no device is opened.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `continuity`, `fix/camera-stall-slow-start`
- Base branch: dev (5e15c0a7 = v0.27.3-rc.31)
- Zones touched: `apps/bridge/native/meeting-helper` (`src/pipeline`, `src/capture`, tests),
  `apps/bridge/src/services/meeting`, docs (`docs/bridge/features`, `docs/bridge/subsystems`,
  `docs/bridge/dev`, ADR-0012).

## Plan
1. Sessions in the camera status: `CameraStreamStatus::sessionId` (0: the backend reports none) and
   `sessionOpenedAt`, not in the JSON. macOS: the stream token and the open time. The test camera fills both.
2. `pipeline/camera_stall_watch.h`: a new session id starts a new count (stall flag and backoff stay with the
   camera); no tick counts until `kCameraStallStartupGrace` (15 s) after the session's open, before or after its
   first frame. Backends without sessions keep today's rules. The loop passes the session through.
3. macOS reopen worker: `kCameraReopenFirstFrameTimeout` (15 s, `camera_reopen_policy.h`). The warm switch's 4 s
   move to `camera_warm_switch.h` (`kWarmStartFirstFrameTimeout`), value unchanged.
4. Test camera: `firstFrameDelay` and `startupGap` per device (fault RPC `first_frame_delay_ms`,
   `startup_gap_ms`); a warm switch refuses a device whose first frame comes after 4 s and closes its session.
5. Stall message: the helper's `camera_stalled` event carries `recovery: true|false`; the bridge says "attempting
   automatic recovery" only for `true` or a helper without the field.
6. Docs: lifecycle, continuity contract, status contract, output helper, dev setup, ADR-0012 addendum.

## Acceptance criteria
1. `frame_pipeline_stall_test` at 25/30/50/60 fps: a first frame 9 s after the open is no stall; pauses of 2.5, 6
   and 2 s in the first 15 s are no stall, a pause over the end of the grace counts from its end; a camera that
   never delivers is stalled about 16.5 s after the open and reopened at about 18 s, then after 5 s and 10 s; a
   reopened session has its own grace, the flag stays through it, its first frame ends the stall; a stop after
   20 s of frames is stalled after 1.5 s and reopened after 3 s and 5 s more; a stop inside the grace is judged
   after it; program, PiP and standby follow the same rules; recovery off never reopens. The tests without
   sessions are unchanged.
2. `frame_pipeline_loop_test`: a test camera with a 5 s first frame and a 3.5 s pause after it, opened by
   `camera.open_set` with recovery on, comes on air by itself within 10 s with no stall flag, no `camera_stalled`
   event, no `recoverCamera` call and one session. Fails against the old watch ("the starting camera was
   reopened").
3. `frame_pipeline_loop_test`: the reopen of a stalled camera asks for the size and rate of the set.
4. `frame_pipeline_loop_test`: the stall event says `recovery: false` with recovery off and `recovery: true`
   with it on. `meeting-helper-manager.test.ts`: the error text promises a recovery for `true` and a missing
   field, not for `false`; the code stays `camera_stalled`.
5. `camera_synthetic_test`: session ids and open times, the slow start frame by frame, a reopen as a new
   session, the warm switch refusal above 4 s and its acceptance below, the fault RPC fields.
6. `camera_reopen_policy_test`: the reopen waits 15 s, at least the startup grace; the warm switch 4 s.
7. `npm run lint`, `npm run build:bridge`, `npm run test:jest`, `npm run test:release-contracts` and the helper
   ctest pass.

## Plan, round 1 (review findings)
7. One startup grace for the watch and the warm switch (`capture/camera_startup_grace.h`): 15 s from the session's
   start (macOS: when `startRunning` and the format re-apply returned) and at least 8 s past its first frame.
   `CameraStreamStatus::sessionStartedAt` replaces `sessionOpenedAt`; a session still starting reports the read time.
8. The loop hands the program session's grace to the control server (`MeetingState::programCameraStarting`);
   `camera.start` restarts a stalled program camera only outside it.
9. Warm switch: an open standby still in its grace is kept (`SwitchOnFrame`). A new session is committed as a standby
   at once; the call waits up to 4 s for the frame that moves the program, then answers `switch_pending: true` and the
   frame handler moves the program on the session's next frame within its grace (else
   `camera_first_frame_timeout`). Repeated select/start of that camera opens nothing. Test camera models it.
10. Reopen attempts per device: the worker opens one session at a time, a session that waits for its first frame
    does so beside other devices' jobs. Whole-set calls still join every attempt.
11. `camera.select` RPC timeout 11 s (below the 12 s relay timeout of the fast command).
12. Loop test: a check with sessions (grace shortened by earlier starts), a capture plan that differs from the
    canvas, and `camera.start` in the reopened session's grace; the main stall sequence runs without sessions.

## Acceptance criteria, round 1
8. `frame_pipeline_stall_test`: a first frame at 13 s and a 6 s pause are no stall; a stop after a first frame at
   12 s is stalled at about 21.5 s; a session whose start returns at 6 s is stalled about 16.5 s after that;
   `programStarting` only for the program role, only with sessions, again after a reopen.
9. `control_server_test`: `camera.start` does not restart a stalled program camera while `programCameraStarting`;
   a warm switch to a camera without a frame answers `switch_pending`, keeps the program, a repeated select/start
   opens nothing, its first frame moves the program.
10. `camera_warm_switch_test`, `camera_synthetic_test`: `SwitchOnFrame` for a starting standby only; pending switch
    on first frame, on the next frame after a pause, given up after the grace; within 4 s at once.
11. `frame_pipeline_loop_test`: the warm switch to a slow standby and to a closed slow camera (pending, the old
    camera stays, one session each, no stall/timeout events) fails on the old code; the sessions check fails when
    the reopen ignores the plan and when `camera.start` ignores the grace.
12. `camera_reopen_policy_test`: another device's job goes on beside a running attempt; fails with the old
    single-attempt rule. `meeting-helper-timeouts.test.ts`: `camera.select` 11 s, below the relay timeout.

## Review
- Round: 1/3
- Verdict: round 1 findings fixed (1 must_fix, 3 should_fix, 3 nits).
- Must-fix (open): none known.
- Fixed in round 1:
  - must_fix warm switch: pending switch, `SwitchOnFrame`, no restart on repeated choice (plan 9).
  - should_fix grace start: grace from the stream start and past the first frame (plan 7).
  - should_fix `camera.start` guard: uses the loop's startup grace (plan 8).
  - should_fix single reopen worker: attempts per device (plan 10); whole-set calls still join every attempt
    (documented under limits).
  - nit reopen size check: now discriminating (plan 12).
  - nit `camera.select` timeout: 11 s, not 20 s, because the relay times the fast command out at 12 s (plan 11).
  - nit aged sessions in the loop test: main sequence without sessions, new check with sessions (plan 12).
- Notes (non-blocking):
  - A pending warm switch is not in `state.get`; only the answer and the events show it.
  - A camera set or a re-plan waits for every running reopen attempt, now up to 15 s for a first frame;
    `camera.start`/`camera.select` of the same camera likewise; their RPC timeouts (20 s / 11 s) can pass.
  - A real stall within the grace is reported after it (16.5 s, up to 8 s later after a late first frame).
  - Every macOS open still starts the stream more than once (`verifyAppliedCaptureFormat`); not changed here.
  - `CloseAndOpen` of a standby whose device then fails to open loses that standby, as before.
- Handoff to human (if any): device test of the slowly starting camera on macOS (open, standby, warm switch to
  it, reopen after another app reconfigured it, a second camera's reopen while the slow one waits), only after
  the owner's go.

## Verification
- [x] Tests pass: helper ctest 84 of 84 via `npm run test:meeting-helper-native` (126.4 s;
      `frame_pipeline_loop_test` 50.5 s); `npm run test:jest` 250 suites, 3470 tests;
      `npm run test:release-contracts` 143 of 143.
- [x] Lint / type-check pass: `npm run lint` (exit 0), `npm run build:bridge` (exit 0).
- [ ] Browser-verified (if UI-affecting): not applicable.
- [x] Bug reproduced before the fix, gone after: round 0 as recorded before. Round 1: the new loop warm-switch
      check fails on the old warm switch ("selecting a starting standby did not leave a pending switch"); the
      sessions check fails with a reopen that ignores the plan and with the old `camera.start` guard; the new
      stall tests fail without the first-frame part and with a start stamped once; the control guard test fails
      without the grace; the per-device policy test fails with the single-attempt rule.
- [x] Each round-1 commit was built in the working tree and its touched tests run before it was committed (no
      separate checkout per commit).
- [ ] Device test: none. `camera_avfoundation.mm` is only built; nothing ran against a camera.
