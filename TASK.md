# Task: A stalled camera comes back by itself, wake touches no camera (`fix/camera-stall-recovery`)

## Raw request
Stage 1b + 1c of the camera connection cleanup: a camera that silently stops delivering is recovered
automatically after about 3 s on macOS, recovery never fights with control calls, and waking or unlocking the
machine never touches a healthy camera.

Asked for:
- A pure stall watch per open camera stream (program, PiP, standby). Only a real frame resets it; it counts only
  time the picture loop ticks; old thresholds and backoff; it skips a camera while an open is pending.
- Delete `shouldReopenStalledCamera`, its edge flag and the copied PiP block. The pipeline is the only writer of
  the stall flags; check every reader (camera.start's idempotent path).
- One recovery rule in `camera_reopen_policy.h` and the macOS backend: one job per device, cancelled when a
  control call commits the device, never two sessions on one device, a failed recovery always leaves a retry,
  the camera is never left without a pending job; the last frame stays on air meanwhile.
- `BROADIFY_MEETING_STALL_RECOVERY=0|1`, read by the bridge and forwarded as a helper option; default on for
  macOS, off for Windows (Windows stays as today).
- The Electron resume/unlock hook reopens and re-plans nothing; it only arms a short grace for the watch.
- Tests: tick-by-tick watch tests at 25/30/50/60 fps, a loop test with the test camera, policy tests, Jest for
  the forwarding; invert the stall pin of the test-camera package. Docs: lifecycle doc and ADR-0012.

Local commits only; nothing is pushed.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: `continuity` worktree, `fix/camera-stall-recovery`, stacked on `feature/continuity-counters`
- Base branch: dev (197bc036 = v0.27.3-rc.30)
- Zones touched: `apps/bridge/native/meeting-helper` (`src/pipeline`, `src/capture`, `src/control`, `src/state`,
  `src/common`, tests), `apps/bridge/src/services/meeting`, `apps/bridge/src/routes`, `src/electron/main.ts`, docs.
- Audit clusters: "Stall reopen gate never fires", "cameraStalled has two writers; camera.reopen is a no-op that
  clears it", "macOS reopen worker not coordinated with control calls", "Resume/unlock hook sends camera.reopen".

## Plan
1. `pipeline/camera_stall_watch.h`: `CameraStallWatch` (one camera) and `CameraStallWatches` (all open cameras by
   stable key, roles, the two flags, the recovery switch). Frame arrival by the capture time of the newest frame.
2. Pipeline: feed every open camera from `openCameraStatus` (new `latestFrameNs`) or, without per-camera status
   (Windows, stub), the program camera from the frame the loop read; pause cameras in `pendingCameraOpens()` and
   during the wake grace (a pending camera whose session is gone keeps its watch); report events, call
   `recoverCamera` when due; write the flags. Delete the old gate.
3. Control server: no writes of `cameraStalled`/`pipCameraStalled`; `camera.reopen` replaced by `camera.wake`
   (arms `MeetingState::cameraStallGraceUntil`, 3 s). `camera.start` judges the stall flag only for a program
   camera a control call opened at least one stall window ago (`MeetingState::programCameraOpenedAt`).
4. `camera_reopen_policy.h`: `CameraReopenJobs` (schedule, takeDue, finishAttempt, control holds per device or
   for the whole set and join, end on commit, `beginCameraSet` (a set ends present unrequested jobs, a
   re-plan none; every job that stays takes the call's size), pending opens) and `cameraReopenJobObsolete`.
   macOS backend uses it: `start` holds its device, `startSet` and `reopen` hold every device; `reopen` reads
   the open set after the join and ends no job.
5. Options `--stall-recovery 0|1` (default on, off on Windows); bridge `resolveMeetingHelperStallRecoveryArgs`.
6. Bridge route `POST /meeting/camera/wake`, client `cameraWake`, Electron hook; route and RPC `camera.reopen`
   removed (the hook was the only caller).
7. Docs: lifecycle, ADR-0012 addendum, status contract, output-helper, runbook, dev setup, helper README.

## Acceptance criteria
1. `frame_pipeline_stall_test`: at 25/30/50/60 fps, stalled once at 1.5 s, reopens at 3 s, +5 s, +10 s; a frame
   restarts the count; no count and no reopen while an open is pending; a 10 s tick gap counts 250 ms; a
   virtual-camera client delays the reopen one window; per camera (program, PiP, standby), flags follow the
   roles, grace pauses, recovery off never reopens, the vcam rule holds the program camera only; a pending
   camera without a session keeps its watch and flag, a listed camera wins its role.
2. `frame_pipeline_loop_test` (real loop, test camera): program and PiP camera reopened exactly once at about
   3 s and again after 5 s, a standby camera only 3 s after its pending open ended, picture held and
   `ticks_without_camera_layer` 0; recovery off: no reopen; `camera.wake` delays the stall report by 3 s; a
   `camera.start` that leaves the camera frozen keeps the flag.
3. `control_server_test`: `camera.wake` touches no backend call or session and arms the grace;
   `camera.reopen` answers `unknown_method`; a `camera.start` right after the restart of a stalled camera does
   not restart it again, one stall window later it does; an additive `camera.open_set` that keeps the program
   camera leaves its open time, so a `camera.start` of the stalled program camera right after it restarts it.
4. `camera_reopen_policy_test`: one job per device, backoff 0.5/1/2/5/5 s with the job kept after every failure,
   one attempt at a time, no attempt during a camera set, a call on one device neither waits for nor stops
   another device's attempt, a call on the attempting device and a set join it, a held device's job waits, end
   on commit, a set ends the jobs of present unrequested devices and keeps an unplugged device's job, a
   re-plan ends no job (also not the one of a present camera whose attempt failed), every job that stays
   takes the size of the set or re-plan, wake, obsolete job.
5. `options_test`: platform default and 0|1 override. Jest: env forwarding, the wake route (no reopen route), the
   Electron hook posts `/meeting/camera/wake`.
6. Each behaviour change fails its test without the change (mutation checks: control writer back, switch
   ignored, pending ignored, grace ignored; round 2: join of any device, hold ignored, set ends unplugged jobs,
   restart reader without the open window, open time not stamped; round 3: open_set stamps always, a re-plan
   ends jobs like a set, surviving jobs keep their old size). Full ctest, Jest, lint, builds and release
   contracts pass.
7. No status field removed, no relay command, capability or error code changed.

## Review
- Round: 3/3
- Verdict: round 1 had one must-fix, found by both reviewers (a re-plan and a set during an unplug ended reopen
  jobs; a re-plan read the set before the join), and two should-fix (the backend-wide join, found by both; a
  camera.start re-restart before the first frame). All fixed in round 2.
- Must-fix (open):
- Notes (non-blocking):
  - `reopen()` reading the set after the join is compiled only (backend ordering, no test camera model).
  - macOS backend changes (`camera_avfoundation.mm`) are compiled only; no device run.
  - Windows: the wake hook no longer reopens the program camera; with stall recovery off by default there, a
    camera that stays silently dead after wake is not reopened until the user restarts it or the reader errors.
- Round 3 (four nits, all acted on):
  - `camera.open_set` stamps `programCameraOpenedAt` only when the program device got a new session in the
    call (session ledger token before and after; a backend that names no program camera stamps as before).
    New `control_server_test` block; it fails when the stamp is unconditional.
  - Re-plan regression: the decision which jobs a call ends is now `CameraReopenJobs::beginCameraSet` with
    `CameraSetCall::Set|Replan`; `camera_reopen_policy_test` checks that a re-plan keeps the job of a present
    camera whose attempt failed and of an unplugged one, and that a set ends the dropped present one. It fails
    when `Replan` ends jobs like a set. That `reopen()` passes `Replan` is compiled only (no test runs
    `camera_avfoundation.mm`). The older assertion "the join ends with the attempt; a failed attempt keeps its
    job" only checks `finishAttempt` and is no longer named as the regression test.
  - `lastError_` race: `openStream` hands its error to its caller; the reopen worker never writes `lastError_`.
    (Not "only control calls write it": the auto-director's program cut in the loop still sets and clears it
    through `setProgramCamera`; that writer goes with the auto-director in stage 9c.) The reopen worker
    enumerates without touching it (`enumerateCameras(false)`), reports failures through the sticky error only
    and no longer clears `lastError_` on success; the program loop's `recoverCamera` no longer writes it.
    So a failed `start(A)` answers with A's own error even while a reopen attempt of another camera runs, and
    the sticky error it sets is A's (with the auto-director on, a cut in between can still clear it).
    Sticky semantics unchanged (set by a failed open or attempt, cleared by a successful (re)open or stop).
    No new lock. Compiled only; no pure seam exists for the backend's threads.
  - Size of a job that survives a re-plan: chosen fix is to retarget, not a comment. `beginCameraSet` gives
    every job that stays the call's width/height/fps. This fits the stage-3 rule "format fixed at open": no
    running stream changes; the job opens the device fresh and chooses the format then. A PiP camera that
    recovers after keying came on now comes back at 1080p, not 4K. Fails without the fix in the policy test.
- Handoff to human (if any): device session (macOS, then Windows) after the owner's go.

## Verification
- [x] Tests pass
- [x] Lint / type-check pass
- [ ] Browser-verified (if UI-affecting): not UI-affecting
- [x] Bug reproduced before the fix, gone after (old pins inverted; mutation checks red)
