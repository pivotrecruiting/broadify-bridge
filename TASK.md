# Task: Opening a camera blocks nothing (`feature/camera-open-nonblocking`)

## Raw request
Package 3d of the camera cleanup plan ("Kamera-Oeffnen blockiert nichts", rule R9): `camera.start` and
`open_set` answer in the helper with "running"; the job per device opens and takes over at the first frame.
Program select, picture-in-picture, status and viewer offers never wait behind it. The bridge keeps answering
the web app only at the end, so nothing changes for older web states.

Scope of this round (Mac first): in the native helper the control channel no longer blocks while a camera
opens. The open runs as a job, the command answers at once with a pending state, the outcome is in the
status. The bridge (meeting helper client) waits for the outcome through the status, within the existing time
budgets, and answers the web app as today.

Local commits only; nothing is pushed; no bridge, helper or app is started; no device is opened.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `continuity`, `feature/camera-open-nonblocking`
- Base branch: `feature/camera-device-keys` (package 3b, on 3c, on dev 20729e65 = v0.27.3-rc.32)
- Zones touched: `apps/bridge/native/meeting-helper` (`src/capture`, `src/control`, `src/state`, tests,
  `CMakeLists.txt`), `apps/bridge/src/services/meeting`, `packages/protocol`, docs.
- What is already there and is built on, not rebuilt:
  - The helper's control channel is one thread that serves one connection at a time
    (`helper-common/src/rpc_transport.cpp`); `handleRpc` runs inline. The bridge sends every RPC through one
    queue (`helpers/helper-rpc-client.ts`). So today everything waits behind a camera open on both sides.
  - `CameraSetController` (3c, by device since 3b) is thread-safe and never holds its lock in a backend call:
    a cut, a status read, a stop and the reopen worker already run beside a control call that opens. The open
    itself already "takes over at the first frame": a closed camera opens beside the camera on air and the
    pending switch moves the program with its first frame (`awaitProgramSwitch`, `publishFrame`).
  - The test camera has a slow open (`openDelay`, real time, without its lock held) and the fake session
    backend of `camera_set_controller_test` has the same script.
  - `pendingCameraOpens()` already tells the stall watch which devices a control call is opening.
  - The bridge's relay client runs every `meeting_camera_*` command in one serial lane (`meeting.camera`,
    `relay-client.ts`), and the relay has its own queue budgets. Neither is part of this package.

## Acceptance criteria
1. Helper, answer at once: `camera.start`, `camera.select` and `camera.open_set` sent with `open_async: true`
   to a backend that opens beside its control calls (macOS, the test camera) answer at once with
   `open_pending: true`, `open_job` and `state`; the open runs as a job off the control thread. Without
   `open_async`, and on a backend that does not open beside its control calls (Windows, the stub), the call
   answers as before, at the end, with the same result.
2. ctest, slow open: with a test camera that needs several seconds to open, `state.get`, a
   `camera.program_select` of another open camera, `camera.pip_set` and `program.viewer.offer` each answer
   within a short bound while the open is pending; `state.get` names the job (`camera_opens`).
3. The outcome is in the status: `camera.open.status` (by job) and `camera_opens` in `state.get` report
   `queued`, `running`, `done` with the result the call would have answered with, `failed` with its error
   code and text, or `replaced` with the job that took its place.
4. ctest, failed open: a failed open leaves the running program untouched (session +0 / +0, program camera,
   `camera_running`) and is reported with the error code and text of the synchronous call.
5. ctest, one job per device: a second start for the same device replaces the pending job (the first reports
   `replaced` and names the second; the device is opened once; the second reports the final result).
6. Last choice wins: a cut made while an open is pending is not undone when the open finishes. The camera
   that was opening stays open as a standby; a camera set that finishes beside a cut leaves the program where
   the cut put it (class, test camera, control server).
7. `camera.stop` answers while an open is pending, ends that open and every queued one; no camera runs
   afterwards.
8. jest: `meeting_camera_start`, `meeting_camera_select` and `meeting_camera_open_set` still resolve with the
   final result: success, each error case (the helper's error code and text), a replaced job (the result of
   the job that took its place), a helper that goes away, and the timeout with the same code and text within
   the current budgets (20 s / 11 s / 25 s, counted from the moment the helper starts the job). An older
   helper that answers synchronously still works (the answer itself says whether it is final).
9. Old and new: every existing command, payload, status field and error text stays. New status fields are
   additive; the bridge reports `capabilities.meeting.camera_opens` where the helper reports open jobs
   (macOS).
10. Windows: no Windows-only file is edited; every shared file the Windows helper compiles and that changed is
    listed as unverified there.
11. Docs: continuity contract, status contract, camera lifecycle, ADR-0013 addendum.
12. `npm run lint`, `npm run test:meeting-helper-native`, `npm run test:jest`, `npm run test:release-contracts`
    pass.

## Plan
1. Tests first, red against the unchanged production code where they can build against it:
   `control_server_test` (slow open: answers while pending, failed open, replace, stop, cut beside the open),
   `camera_set_controller_test` and `camera_synthetic_test` (a cut beside an open), jest for the client.
   `camera_open_jobs_test` (new class) is shown red by mutation.
2. `capture/camera_open_jobs.{h,cpp}`: the job table and its one worker (platform-neutral).
3. `camera_source.h`: `opensBesideControl`, `programChoiceCount`, `startCameraDeviceAsOf` (defaults keep
   every other backend as it is); `CameraSetController` and the test camera implement them.
4. `control_server.cpp`: the three calls as functions, the job entry, `camera.open.status`, `camera_opens`,
   `camera.stop` beside a job, one lock for the calls that still open on the control thread.
5. Bridge: `meeting-helper-client.ts` waits for the job; capability; protocol type.
6. Docs, gates, review.

## What was built
Native helper (`apps/bridge/native/meeting-helper`):
- `capture/camera_open_jobs.{h,cpp}` (new, platform-neutral, no camera in it): `CameraOpenJobs`. A call that
  opens cameras is submitted as a job and answered at once; one worker runs the jobs in the order they were
  asked for. One pending job per key (call plus device, or the set as a whole): a new one replaces it. `stop()`
  ends the queued jobs and tells the running call. `exclusive()` is the lock a job's call runs under.
- `capture/camera_source.h`: `opensBesideControl()` (default false), `programChoiceCount()` (default 0),
  `startCameraDeviceAsOf()` (default: `startCameraDevice`). No backend has to change for them.
- `capture/camera_set_controller.{h,cpp}`: counts the program choices that open nothing (a cut, a select of an
  open camera). A start takes the program only when none was made since it was asked for; else the camera
  opens, or stays open, as a standby and the call answers success (event `camera_program_switch_cancelled`,
  reason `program_choice`). A set reads the program camera when it stands, also after its wait for a
  successor's first frame. `camera_avfoundation.mm` only forwards the three calls and says that it opens
  beside control.
- `capture/camera_synthetic.{h,cpp}`: the test camera follows the same rules and ends a slow open when a stop
  comes beside it.
- `control/control_server.cpp`: the bodies of `camera.start`, `camera.select` and `camera.open_set` are
  functions now (`cameraStartCall`, `cameraSelectCall`, `cameraOpenSetCall`; their returns are the only change)
  and are answered by `answerCameraOpenCall`: on the control thread as before, or, with `open_async: true` on
  a backend that opens beside control, as a job. New RPC `camera.open.status`; `camera_opens` in `state.get`;
  `camera.stop` ends the open jobs first and does not wait; `control.shutdown` ends the queued ones; a call
  that still opens on the control thread (no `open_async`, keying on, a rotation) takes the jobs' lock.
- `state/meeting_state.h`: `cameraOpenJobs` (created with the first job).
- Tests: `camera_open_jobs_test` (new, 7 cases), `control_server_test` (`testOpensBesideControl`, 8 scenarios
  over the control server's socket), `camera_set_controller_test` (5 new cases and 5 more steps in the
  comparison with the test camera), `camera_synthetic_test` (3 scenarios on the real clock with threads).

Bridge (`apps/bridge/src`, `packages/protocol`):
- `meeting-helper-client.ts`: `cameraStart`, `cameraSelect`, `cameraOpenSet` send `open_async` and, when the
  helper answers with a job, read `camera.open.status` (every 25 to 250 ms) until it is done, failed, replaced
  (then the job that took its place) or the call's budget ran out. `cameraProgramSelect` and `cameraPipSet`
  wait for a pending open of the camera they name, and for no other. `onCameraOpenPending` for the owner.
- `meeting-helper-manager.ts`: `createHelperClient` publishes the status when an open becomes pending
  (`camera_open_pending`). `status-publish-policy.ts`: `age_ms` and `run_ms` are volatile.
- `meeting-capabilities.ts`: `camera_opens: true` on macOS. `packages/protocol`: `camera_opens`,
  `MeetingCameraOpenJobT`; `dist` rebuilt with `npm run build:protocol`.
- The command handler is unchanged: it gets the final result or the error from the client as before.

Docs: `meeting-camera-lifecycle.md` (new section "Kamera-Oeffnen blockiert nichts"),
`meeting-continuity-contract.md` (four new rows), `meeting-status-contract.md`, `relay-protocol.md`, ADR-0013
addendum 2026-12-14 (package 3d).

Not built, on purpose:
- Windows-only files are untouched. The Windows backend opens on the control thread as before
  (`opensBesideControl` false) and the bridge reports no `camera_opens` there.
- The bridge's relay lane `meeting.camera` (`relay-command-policy.ts`, `relay-client.ts`) is unchanged: a cut
  that comes over the relay still waits behind a running camera start there. See the handoff.
- Keying on and a rotation still reopen cameras on the control thread and wait for a running open (package
  3a removes the reopen).
- An open that already runs in the backend is not aborted when a newer job replaces it; only `camera.stop`
  ends it.
- "A camera counts as open only after its first frame" for a cut to a standby without a frame (audit MAC-9).

## Review
- Round: 1/3
- Verdict: PASS for the Mac part as far as ctest and jest can show it; no device was opened.
- Must-fix (open): none.
- Found and fixed in the round:
  - A cut made while a camera opened was undone when the open finished (the start took the program, a set
    put it back on the camera that was on air when it began). Without the fix the cut that now answers at once
    would have lost again seconds later. Fixed in the class and in the test camera ("the last choice wins");
    the count is taken when the call is asked for, so a cut before a queued job's call is covered too.
  - The test camera opened its camera after a stop that came during a slow open; the class already ended
    that open. The replica now does the same.
  - Two test servers of `control_server_test` bound the same socket path: the second answered the calls meant
    for the first. Each test server has its own endpoint now.
  - `server-registration.test.ts` and `command-router.test.ts` pin the whole capability block and failed in
    the first full jest run (2 failed of 3534); `camera_opens` added there.
  - The status publish policy would have published every poll while a job is listed (`age_ms`, `run_ms`
    move); both are volatile now, with a test.
  - Three cases had no failing test when the mutation list was drawn up (a camera opened after a stop, a
    starting standby with a stale count, a cut during a set's wait for its successor); tests added, and the
    mutations M4, M8 and M10 are caught by them.
- Notes (non-blocking):
  - "The last choice wins" also holds for the auto-director: its cut during an open keeps the program, as it
    already ended a pending switch. With the auto-director on, a camera started by hand can therefore end as
    a standby.
  - The jobs run one after another. An open still waits behind another open.
  - The bridge's budgets (20 s / 11 s / 25 s) count from the moment the helper starts the job, as they
    counted from the moment the call reached the head of the bridge's RPC queue. A job that never leaves the
    helper's queue is given up after the budget plus 60 s (`CAMERA_OPEN_QUEUE_WAIT_CAP_MS`), a new constant.
  - The error text of a failed open is the backend's last error. A call on the control thread can clear it
    between the failure and the read; the job then reports "The camera could not be opened." with the right
    code. Not seen in a test.
  - A job that was replaced while its call ran reports nothing of its own; whoever waits for it gets the
    result of the job that took its place (for the same request usually `reopened: false`, since the camera
    is open by then).
  - `control_server.cpp` has a large diff because the three handler bodies moved into functions.
- Handoff to human:
  - Nothing was seen on a device. First things to look at: a slow camera open with the multi-camera card
    (status stays live, a Stream Deck cut to another open camera is immediate), and whether AVFoundation
    opens a camera beside a cut without a gap in the picture.
  - Decision: over the relay every `meeting_camera_*` command runs in the bridge's one lane `meeting.camera`,
    and the relay has its own queue budgets (audit RELAY-8). So a cut from the web app still waits behind a
    camera start. Splitting the lane (cuts and picture-in-picture in their own lane) is small in the bridge;
    the helper client already keeps a cut to the camera that is opening behind that open. It changes the
    command policy that relay and web app mirror by hand, so it was left for stage 8 or an explicit go.
  - Windows: `camera_source.h`, `camera_set_controller.{h,cpp}`, `camera_synthetic.{h,cpp}`,
    `camera_open_jobs.{h,cpp}` (new), `state/meeting_state.h`, `control/control_server.cpp`,
    `CMakeLists.txt` and the four tests are compiled there for the first time by the Windows CI. The test
    camera opens beside control on Windows too, so `control_server_test` runs the job path there, with its
    0.5 s bounds over the named pipe.

## Verification
All results are from this sitting (2026-12-14), on the branch as committed. No run crossed a sleep of the
machine (wall times match the test times).
- [x] Baseline before any change: `npm run test:meeting-helper-native`: 85 of 85 passed, 140.85 s.
- [x] Red before green, native, new tests against the helper sources of `feature/camera-device-keys`
  (`git checkout feature/camera-device-keys -- apps/bridge/native/meeting-helper/src`, restored afterwards;
  the parts of the tests that name new symbols were cut out for these runs only):
  - `control_server_test`: exit 1, "camera.start with open_async: 2510 ms", "a call waited behind a camera
    open" (the old control thread blocks for the whole open).
  - `camera_set_controller_test`: exit 1 at `camera.activeCameraStableKey() == "c"` after the start had
    returned (the cut beside the start was undone; the cut, the frame and the status themselves were answered
    within 300 ms on the old class too). Run alone, the cut beside a set: exit 1 at the same check (the set
    put the program back); the stop beside a start passed on the old class too (a guard, not a change).
  - `camera_synthetic_test`: exit 1 for the cut beside a start (`beside1.activeCameraStableKey() == "c"`),
    then, with that check out of the way, for the cut beside a set (`beside2.activeCameraStableKey() == "c"`)
    and for the stop beside a start (`!started`: the old replica opened after the stop).
- [x] Tests that need new symbols cannot build against the old sources (`camera_open_jobs_test`, the count of
  program choices, the later scenarios of `control_server_test`). Mutations of the new code, one at a time,
  each reverted through git, the four test targets rebuilt and run for each: 16 of 16 caught.
  - M1 a queued job of the same key is not replaced: `camera_open_jobs_test`;
  - M2 the running job of the same key is not replaced: `camera_open_jobs_test`, `control_server_test` ("a
    second camera.start for the same device did not replace the pending job");
  - M3 a stop does not end the queued jobs: `camera_open_jobs_test`, `control_server_test`;
  - M4 a job does not close the camera its call opened after a stop: `control_server_test`;
  - M5 `camera.stop` does not end the open jobs: `control_server_test`;
  - M6 a job starts its camera without the count it was asked at: `control_server_test` ("a cut ... before a
    queued start, was undone");
  - M7 a start asked before a cut moves the pointer to an open camera: `camera_set_controller_test`;
  - M8 ... sets a pending switch for a starting standby: `camera_set_controller_test`;
  - M9 ... ends the pending switch a later call set up: `camera_set_controller_test`;
  - M10 a set does not look at the program again after its wait for a successor: `camera_set_controller_test`;
  - M11 a call on the control thread does not take the jobs' lock: `control_server_test`;
  - M12 the same as M7 in the test camera: `camera_synthetic_test`, `control_server_test`, and the comparison
    in `camera_set_controller_test` (step 37);
  - M13 a cut is not counted as a program choice: `camera_set_controller_test`;
  - M14 the worker does not take the lock a call runs under: `camera_open_jobs_test`, `control_server_test`;
  - M15 `state.get` does not list the open jobs: `control_server_test`;
  - M16 a stop beside a slow open does not end it (test camera): `camera_synthetic_test`.
- [x] Red before green, jest: the new tests against the bridge code of `feature/camera-device-keys` (five
  production files checked out from it, restored afterwards; type diagnostics off for this run only, since
  the tests name symbols the old code does not export): 36 failed, 452 passed in 5 suites. The old client
  resolves with the pending answer instead of the result, sends no `open_async` and reads no status; no
  capability; no publish at the start of an open; `age_ms` in the projection. Passed before and after: an
  error of a helper that answers at the end, the older helper through the handler, and a change of a job's
  state as a change of the status.
- [x] `npm run test:meeting-helper-native`: 86 of 86 passed, 162.69 s (`camera_open_jobs_test` 0.39 s,
  `control_server_test` 8.95 s, `camera_set_controller_test` 13.65 s, `camera_synthetic_test` 2.15 s,
  `frame_pipeline_loop_test` 59.02 s; `meeting_recorder_writer_test` passed at the first run, 20.98 s).
- [x] `npm run test:jest`: 252 suites, 3534 tests passed, 23.4 s.
- [x] `npx jest apps/bridge/src/services/meeting/web-meeting-command-payloads.test.ts --runInBand`: 83 passed,
  fixtures unchanged.
- [x] `npm run lint`: exit 0, no finding.
- [x] `npm run test:release-contracts`: 143 passed, 0 failed.
- [x] `npx tsc -p apps/bridge/tsconfig.build.json --noEmit`: exit 0 (not a project gate).
- [ ] Device: not run. Nothing in this package was seen on a camera, on macOS or on Windows.
- [ ] Windows build and ctest: not run (cannot be built on this machine).
- [ ] Browser: not applicable to this repository; an older web app against this bridge was checked only
  through the payload fixtures and the handler tests.
