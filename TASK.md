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

## Plan, round 2 (verification findings on the round-1 fixes)
13. Every explicit program choice ends a pending warm switch: `CameraSource::cancelPendingProgramSwitch` (default
    none pending); the control server calls it where `camera.select`/`camera.start` of the camera on air answer
    without the backend. macOS and the test camera emit `camera_program_switch_cancelled` for every pending switch an
    explicit choice ends (that call, a start, a set, a re-plan, a select, a program select, an auto-director cut, a
    stop). The bridge forwards it as a status publish without an error event.
14. The grace start is bounded: `cameraStartupGraceStart` counts from the session's start, the read time before it
    returned, and from `kCameraSessionStartBudget` (20 s, the macOS start timeout) after the open at the latest.
    macOS keeps each stream's open time and uses the rule for the reported start, "starting" and the pending
    switch's end.
15. A pending switch keeps the program plan and open time of the camera on air: the awaited camera's plan waits in
    `MeetingState::pendingProgramCameraPlan`; the loop makes it the program plan once that camera is the program and
    drops it once the switch ends otherwise; the choice of the camera on air and any recorded program plan drop it.
16. `openAndTakeProgram` (macOS, test camera) takes the program at once when the pointer already holds the index (the
    program camera's session was gone): no pending switch, no `switch_pending`, no late timeout.

## Acceptance criteria, round 2
13. `control_server_test`: `camera.select` and `camera.start` of the camera on air during a pending switch open
    nothing, end it with one `camera_program_switch_cancelled`, and the slow camera's first frame leaves the program;
    fails before ("choosing the camera on air did not end the pending switch"). `camera_synthetic_test`: the cancel
    call, a start of another camera, a program select, a select, a set and a stop each end a pending switch once
    with the event, and the awaited frame no longer moves the program. `meeting-helper-manager.test.ts`: the event is
    forwarded without an error event.
14. `frame_pipeline_stall_test`: the pure rule (read time, returned start, 20 s cap, a start after the cap) and a
    session whose start never returns: stalled at about 36.5 s, reopened at about 38 s, at 25/30/50/60 fps; fails
    with the unbounded rule.
15. `control_server_test` (portrait, 4K camera on air, 1080p camera awaited): plan and open time stay through the
    pending switch, its end by the grace and a cancel; the awaited plan becomes the program plan when the switch is
    made; fails before. `frame_pipeline_loop_test`: the loop settles the waiting plan after the switch; fails without
    the loop's settle.
16. `camera_synthetic_test` and `control_server_test`: a start of the program camera without a session takes the
    program at once with a late first frame, no `switch_pending`, no timeout event; both fail before.
17. `npm run lint`, `npm run build:bridge`, `npm run test:jest`, `npm run test:release-contracts`, helper ctest pass.

## Plan, round 3 (verification findings on the round-2 fixes)
17. A warm switch's deadline is the end of the awaited session's grace, never before the call's own 4 s
    (`warmSwitchDeadline`): a frame within the call's wait always moves the program. macOS and the test camera.
18. macOS gives a pending switch up once its deadline has passed without a frame (`warmSwitchExpired`), in every read of
    it (`pendingProgramCameraIndex`, `openCameraStatus` each loop tick, an explicit choice), with
    `camera_first_frame_timeout`; a select of that camera then opens it again (the test camera already did this).
19. A cancel of a pending switch (an auto-director cut) wakes the control call that waits for it; that call answers ok
    without a sticky error. A stop during the wait says so, without a sticky error. `openProgramCamera` records the plan
    only for the camera on air; when another choice holds the program, the plan of the camera on air stays.
20. The auto-director hears the program camera always, any other camera only with a picture and not while a pending
    switch waits for it (`cameraHeardByAutoDirector`); macOS and the test camera (scripted `audioLevel`).
21. `keyer.configure` compares against the taller of the program plan and the waiting plan
    (`plannedCameraHeightLocked`): keying on during a switch to a 4K camera re-plans the set at 1080p, which ends the
    switch.
22. `camera.start` of the camera on air that opens nothing no longer ends a pending switch; `camera.select` of it still
    does (corrects round-2 plan 13 for `camera.start`).
23. Not fixed, documented as limits: a camera whose switch ends without any frame stays a standby and is reopened with
    backoff; whole-set calls (also `keyer.configure`) and status polls wait for a reopen's first frame; one reopen worker
    commits a delivered session only when it is free.

## Acceptance criteria, round 3
18. `camera_warm_switch_test`: the deadline rule, the expiry rule and the director rule; each fails with the old rule.
19. `camera_synthetic_test`: a standby chosen 1 s before the end of its grace takes the program on a frame 2 s later; a
    switch without a frame ends 4 s after the choice (fails with the grace end as deadline); a pending camera and a
    standby without a frame are not heard by the director (fails when every committed camera is heard).
20. `control_server_test`: after the deadline without a frame a select opens the camera again (pin on the test camera);
    a director cut right after the start of an awaited camera answers ok and keeps the 1080p plan (fails before);
    keying on during a switch to a 4K camera reopens it at 1080p, ends the switch, and no camera above 1080 lines comes
    on air keyed (fails before); `camera.start` of the camera on air leaves the switch and the slow camera's frame
    moves the program, `camera.select` of it ends it (fails before).
21. `frame_pipeline_loop_test`: with the director on, a loud slow camera chosen while a quiet one is on air takes the
    program with its first frame, without a cut or a cancel (fails when every committed camera is heard).
22. `npm run lint` and the helper ctest pass; TypeScript unchanged in round 3.

## Round 4 (owner-side decision on the last verification)
24. Item 22 is reverted: `camera.start` of the camera on air that opens nothing ends a pending switch again, like
    `camera.select` of it. The web app chooses cameras with `camera.start`, so this is the operator's way back;
    cancelling is the safe direction (the program stays). Since 2026-12-11 the web app's connection flows send no
    `camera.start` while a camera runs; an older web version can cancel a pending switch, and the operator then chooses
    again. Test: `control_server_test` pins the cancel for both calls (the round-2 test again).

## Review
- Round: 3/3
- Verdict: round 3 findings handled: 4 should_fix fixed, 4 of 6 nits fixed, 2 nits documented as limits (reasons
  below). No round 4; open points go to the human.
- Must-fix (open): none known.
- Fixed in round 3:
  - should_fix keying during a pending switch to a 4K camera brought it on air keyed in 4K (plan 21).
  - should_fix a macOS pending switch did not end at its deadline without a frame (plan 18).
  - should_fix the auto-director could cut to the awaited camera before its picture (plan 20).
  - should_fix `camera.start` of the camera on air (other clients' connection flows) cancelled the operator's switch
    (plan 22). This reverses part of round-2 plan 13: the round-2 finding asked that choosing the camera on air ends
    the switch; that stays for `camera.select`, the operator's back-out.
  - nit a select late in a standby's grace failed with "delivered no frame" on a frame within its 4 s (plan 17).
  - nit and nit (same cause) a director cut during the call's wait gave a false failure and a sticky error; a cut right
    after the start recorded the awaited camera's plan for the camera on air (plan 19).
- Documented, not fixed (plan 23):
  - nit a never-delivering camera stays a standby after its switch ends and is reopened with backoff without end.
    Closing it when the switch is given up needs a blocking `stopRunning` off the program loop and the frame queue;
    not cheap. Same as any open-set standby that never delivers.
  - nit whole-set calls wait for a reopen's 15 s first-frame wait (`keyer.configure` can pass its 15 s timeout with a
    4K camera under reopen). A fix needs a re-plan that takes over a starting reopen session; not cheap.
  - nit one reopen worker commits a delivered session only between its own opens. A fix needs an attempt per thread or
    a commit from the frame handler with deferred closes; macOS-only, untestable here, not cheap.
- Fixed in round 2:
  - must_fix a pending switch survived the choice of the camera on air (plan 13).
  - should_fix the grace of a session whose start never returns had no end (plan 14).
  - nit the awaited camera's plan replaced the program plan during a pending switch (plan 15).
  - nit a start of the session-less program camera left a pending switch for its own index (plan 16).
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
  - The loop settles the waiting plan once per tick; a control call in the tick after a switch still sees the old
    program plan (as it sees the old `state.activeCameraIndex`).
  - A stall reopen of a standby (also the awaited camera) asks for the program plan's size, as before.
  - A camera set or a re-plan waits for every running reopen attempt, now up to 15 s for a first frame;
    `camera.start`/`camera.select` of the same camera likewise; their RPC timeouts (20 s / 11 s) can pass.
  - A real stall within the grace is reported after it (16.5 s, up to 8 s later after a late first frame).
  - Every macOS open still starts the stream more than once (`verifyAppliedCaptureFormat`); not changed here.
  - `CloseAndOpen` of a standby whose device then fails to open loses that standby, as before.
  - A pending switch to a camera planned in 4K ends when keying is turned on (the re-plan); the operator chooses that
    camera again for it to come on air at 1080p.
  - The pending switch's macOS expiry runs on the next read (each loop tick at the latest), not on a timer.
- Handoff to human (if any): device test of the slowly starting camera on macOS (open, standby, warm switch to
  it, backing out of that switch by `camera.select` of the camera on air, a second client connecting during the
  switch, the auto-director beside it, keying on during a switch to a 4K camera, a camera that never delivers with
  stall recovery off, reopen after another app reconfigured it, a second camera's reopen while the slow one waits),
  only after the owner's go. Decide on the three documented limits (plan 23).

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
- [x] Round 2: helper ctest 84 of 84 (`ctest --test-dir apps/bridge/native/meeting-helper/build`, 126.5 s;
      `frame_pipeline_loop_test` 50.6 s); `npm run lint` (exit 0); `npm run build:bridge` (exit 0);
      `npm run test:jest` 250 suites, 3471 tests; `npm run test:release-contracts` 143 of 143.
- [x] Round 2, before the fixes: `control_server_test` failed ("choosing the camera on air did not end the pending
      switch"; "a pending warm switch took the plan or open time of the camera it waits for"; "a camera.start of the
      program camera without a session left a pending switch"); `camera_synthetic_test` failed (no cancel; a pending
      switch for the program's own index); `frame_pipeline_stall_test` failed with the unbounded rule (pure rule and
      "stalled 36.5 s after its open"); `frame_pipeline_loop_test` failed without the loop's settle;
      `meeting-helper-manager.test.ts` failed without the forwarded event.
- [x] Round 3: helper ctest 84 of 84 (`ctest --test-dir apps/bridge/native/meeting-helper/build
      --output-on-failure` after a fresh configure with `-DBROADIFY_ENABLE_MODNET=OFF` and build, 133.8 s;
      `frame_pipeline_loop_test` 55.6 s, `meeting_recorder_writer_test` passed first time); `npm run lint` (exit 0);
      `npm run test:release-contracts` 143 of 143. No TypeScript changed in round 3, so `build:bridge` and
      `test:jest` were not run again (round-2 results above).
- [x] Round 3, before the fixes (production file reverted or rule swapped back, test rebuilt):
      `camera_warm_switch_test` failed with the grace end as deadline, with a switch that never expires and with a
      director that hears every committed camera; `camera_synthetic_test` failed with the grace end as deadline
      ("activeCameraIndex() == 0 && pendingProgramCameraIndex() == 1") and with the old hearing rule;
      `control_server_test` failed on the previous `control_server.cpp` ("a cut beside a warm switch recorded the
      plan of the awaited camera for the camera on air"; "keying turned on during a switch to a 4K camera let that
      camera on air keyed in 4K"; "a camera.start of the camera on air ended the pending switch");
      `frame_pipeline_loop_test` failed with the old hearing rule ("auto-director: it cut to a camera without a
      picture"). The expiry pin in `control_server_test` passes before too (the test camera had the rule).
- [ ] Device test: none. `camera_avfoundation.mm` is only built; nothing ran against a camera.
