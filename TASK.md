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

## Review
- Round: 0/3
- Verdict: self-check only; no independent review yet.
- Must-fix (open): none known.
- Notes (non-blocking):
  - Checked on the control path: after its 4 s the warm switch closes the new session and returns an error;
    the program does not switch later by itself. A later switch only comes from a new `camera.start` or
    `camera.select`, which opens the camera again. A camera that needs more than 4 s therefore cannot be
    switched to this way; `camera.open_set` (no first-frame wait) plus the grace brings it up. Changing the warm
    switch to stay open and switch on the first frame is a separate step with a device test. An open standby
    without a frame counts as stale for `decideWarmStart` and is closed and reopened when selected.
  - A control call that joins a running reopen attempt on its device can now wait up to about 15 s plus the
    session start; `camera.start` after an attempt that never got a frame can pass its 20 s RPC timeout.
  - A real stall within the first 15 s after an open is reported only after the grace (about 16.5 s) and
    reopened at about 18 s.
  - Every macOS open still starts the stream more than once (`startRunning` resets the device to its default,
    then `verifyAppliedCaptureFormat` applies the format again). Not changed here: it is the open path and
    needs a device test.
  - The camera lab's first-frame limit (10 s) is shorter than the slowest first frames seen on devices.
- Handoff to human (if any): device test of the slowly starting camera on macOS (open, standby, reopen after
  another app reconfigured it), only after the owner's go.

## Verification
- [x] Tests pass: helper ctest 84 of 84 (serial, 98.8 s; `frame_pipeline_loop_test` 26.5 s);
      `npm run test:jest` 250 suites, 3468 tests; `npm run test:release-contracts` 143 of 143.
- [x] Lint / type-check pass: `npm run lint` (exit 0), `npm run build:bridge` (exit 0).
- [ ] Browser-verified (if UI-affecting): not applicable.
- [x] Bug reproduced before the fix, gone after: the new loop check with the stall watch and loop of the base
      commit (test camera of this branch) fails with "slow start: the starting camera was reopened"; with the
      fix it passes. The new pure tests fail with the grace set to 0.
- [x] Each commit builds and its six camera tests pass on its own.
- [ ] Device test: none. `camera_avfoundation.mm` is only built; nothing ran against a camera.
