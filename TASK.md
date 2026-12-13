# Task: Shared camera set logic, testable on every platform (`feature/camera-shared-set-logic`)

## Raw request
Package 3c of the camera cleanup plan ("Gemeinsame Logik testbar machen"): move "apply a camera set", "finish a
reopen" and the job list into one platform-neutral class over a small session interface (open, first frame,
close). AVFoundation and Media Foundation then only provide device input and output, so the real logic runs in
ctest, later also on the Windows CI runner.

Scope of this round: a refactor without a change of behaviour on the Mac. The decision logic that lives inside
the AVFoundation backend moves into the class; the AVFoundation backend uses it; ctest covers it through a fake
session backend scripted with the test camera's devices. The Windows backend stays as it is (Windows package 1).

Local commits only; nothing is pushed; no bridge, helper or app is started; no device is opened.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `continuity`, `feature/camera-shared-set-logic`
- Base branch: dev (20729e65 = v0.27.3-rc.32)
- Zones touched: `apps/bridge/native/meeting-helper` (`src/capture`, tests, CMake), docs
  (`docs/bridge/features`, ADR-0013).
- What is already there and stays: the pure planners (`camera_set_plan.h`, `camera_warm_switch.h`,
  `camera_reopen_policy.h` with the job table `CameraReopenJobs`, `camera_startup_grace.h`), the session ledger,
  the test camera (`camera_synthetic.*`). The control server decides through `CameraSource` only and already runs
  in ctest (`control_server_test`), so nothing moves out of `control_server.cpp`.

## Acceptance criteria
1. `capture/camera_set_controller.{h,cpp}` holds the camera logic of the macOS backend without any platform
   include: the committed set by index, the program pointer by device id, the warm switch with its pending state,
   the additive set, the re-plan, stop, the frame bookkeeping (first frame, counters, frame store), the reopen
   jobs with their worker, the first-frame wait and the commit of a reopened session, the errors a control call
   and the status report. It talks to devices only through `CameraSessionBackend` (access, device list, open,
   bind, start, close) and is told about a session through its token (started, frame, audio level).
2. `camera_avfoundation.mm` implements `CameraSessionBackend` and forwards every `CameraSource` call to the
   controller. It keeps only AVFoundation work: permission, device discovery, capture session, format, frame
   conversion, microphone pairing, system notifications.
3. New ctest `camera_set_controller_test` drives the class through a fake session backend scripted with
   `SyntheticCameraDevice`:
   - apply set: keep (same set again: +0/+0), add (running camera +0/+0, new one +1/+0), remove (dropped camera
     +0/+1, kept one +0/+0), a changed size closes first and opens again;
   - a failed open changes nothing that runs (set and warm switch): the running camera keeps its session and the
     program; the known violation "a set that asks only for a failing camera closes the running one" stays
     pinned as it is today;
   - warm switch: the program moves on the first frame, the old camera stays open; without a frame in the call's
     wait the switch stays pending and moves later; an explicit choice ends it;
   - reopen completion: the session is committed on its first frame, the program follows the device id also
     when the index shifted, a standby does not take the program, a session without a frame is closed and the
     job stays;
   - one job per device; a control call that commits a session for the device ends its older job, and no
     attempt follows.
   The same call sequences on `SyntheticCameraSource` give the same session counts, set and program camera.
4. The existing ctest and jest suites pass without an edited test. The open/close counts of the existing
   scenario tests (`control_server_test`, `frame_pipeline_loop_test`, `camera_synthetic_test`) are unchanged:
   the test camera itself is not touched.
5. The Windows backend and every shared header it compiles against keep their behaviour; any edit to a shared
   header is additive and listed as unverified on Windows.
6. Docs: continuity contract and camera lifecycle name the class and what ctest now proves; ADR-0013 gets an
   addendum with the decision (one class over a session interface; the test camera stays a separate replica for
   now; Windows moves onto the class in Windows package 1).
7. `npm run lint`, `npm run test:meeting-helper-native`, `npm run test:jest` pass.

## Plan
1. Header `capture/camera_set_controller.h`: `CameraDeviceSession`, `CameraSessionRequest`,
   `CameraSessionBackend`, `CameraSetTiming` (the two waits a test shortens; production values by default),
   `CameraSetController`.
2. Test `tests/camera_set_controller_test.cpp` and its CMake entry first; it cannot build before the class
   exists (red). Then `camera_set_controller.cpp`, moved method by method from `camera_avfoundation.mm`.
3. Mutation checks: break one rule at a time in the class and see the matching test fail.
4. Move `camera_avfoundation.mm` onto the class. `CameraSource` gets a protected accessor for its session
   ledger so the class counts sessions in the same ledger.
5. Docs, gates, review.

## What was built
- `capture/camera_set_controller.{h,cpp}`: `CameraSetController` over `CameraSessionBackend` (ensureAccess,
  listDevices, openSession, bindSession, startSessions, closeSession). The methods were moved from
  `camera_avfoundation.mm` one by one; the pure planners and the job table (`CameraReopenJobs`) are used as
  before. `CameraSetTiming` makes two waits adjustable for tests (warm switch call wait, reopen first-frame
  wait), production values by default.
- `camera_avfoundation.mm` (2370 to 1078 lines): the AVFoundation session objects (`AvFoundationSession`), the
  backend interface, and one forwarding line per `CameraSource` call. The microphone prompt flag has its own
  small lock.
- `camera_source.h`: protected `sessionLedger()` so the class counts in the same ledger. Additive.
- `tests/camera_set_controller_test.cpp` and its CMake entry (built on every platform, like the other pure
  tests; timeout 120 s). The controller source is linked into the helper on macOS only.
- Nothing moved out of `control_server.cpp`: it decides through `CameraSource` and already runs in ctest.
- Not moved: the test camera (`camera_synthetic.*`, untouched) and the Windows backend.

## Review
- Round: 1/3
- Verdict: PASS for the Mac refactor as far as ctest can show it; device behaviour unseen.
- Must-fix (open): none.
- Notes (non-blocking):
  - Three places differ from the old code in ways no reader of the state can observe; each was checked by
    reading: the program camera is marked `active` once after the enumeration instead of per device; the
    start-timeout check reads the start through the stream list of the running start call (`starting_`), so a
    session closed during its start is treated as before; autorelease pools sit around each backend call (the
    control calls keep their outer pool).
  - The new test waits in real time (about 8.5 s). Its fixed pauses of 700 ms prove that no reopen attempt
    follows; one check depends on a control call starting within the 500 ms backoff of a job.
  - The first version of the test raced an event emitted by another thread (1 failure in 6 runs); fixed by
    waiting for such events; then 20 of 20 runs passed.
- Handoff to human (if any):
  - The new test is compiled on Windows for the first time by the Windows CI or `dist:win`; it was never
    compiled with MSVC. If it breaks or flakes there, gate it with `if(NOT WIN32)` until Windows package 1.
  - Device session on the Mac: every camera path now runs through the class. See "unverified".

## Verification
- [x] Red before green: with the test and its CMake entry but without the class, the build cannot be generated
  ("No SOURCES given to target: camera_set_controller_test", the source of the class is missing). With the
  class: passed.
- [x] The test can fail for the right reason (mutations of `camera_set_controller.cpp`, each reverted):
  - a set no longer ends the job of a device it commits: fails at "a set that opens the device ends its job"
    (`pendingCameraOpens().empty()`);
  - a reopened standby takes the program: fails at "a reopened standby does not take the program";
  - the awaited frame no longer moves the program: fails at the first warm switch (`start(1)` answers false);
  - a set reopens the cameras it should keep: fails at "keep" (`opens("a") == 1 && closes("a") == 0`);
  - a failed warm-switch open stops what runs: fails at "the program stays on the running camera".
- [x] `npm run test:meeting-helper-native`: 85 of 85 passed, 133.91 s (base before the change: 84 of 84,
  126.03 s; the new one is `camera_set_controller_test`, 8.47 s). `control_server_test`,
  `frame_pipeline_loop_test` (55.36 s), `camera_synthetic_test` unchanged and green; no existing test was
  edited. `meeting_recorder_writer_test` passed in this run.
  Two earlier runs are void: the Mac slept with its lid closed during them, and the tests that spanned a sleep
  were killed by their wall-clock timeout (`frame_pipeline_loop_test`, `program_stream_nv12_loopback_test`,
  about 910 s each); in the first of them `meeting_recorder_writer_test` also failed (the known flaky one).
- [x] `npm run lint`: clean.
- [x] `npm run test:jest`: 250 suites, 3471 tests passed.
- [x] `npm run test:release-contracts`: 143 passed (the helper's CMakeLists changed).
- [ ] Browser-verified: not UI-affecting.
- [ ] On a device: nothing. No bridge, helper or camera was started.
- [ ] Windows: nothing compiled or run. `camera_source.h` (one added accessor) and the new test target are
  the only things a Windows build sees.
