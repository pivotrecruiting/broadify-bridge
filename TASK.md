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

The package was built in two sittings. The first one (2026-12-13) was interrupted after its two commits; the
second one (2026-12-14) treated them as unreviewed work, compared the moved code with the old backend, ran every
gate again and recorded only its own results below.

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
- `camera_synthetic.{h,cpp}`: three comments now name the class as the place of the rules the test camera
  replicates. Comments only; no code of the test camera changed.
- Nothing moved out of `control_server.cpp`: it holds no set plan, no warm-switch decision and no job list; it
  decides through `CameraSource` and already runs in ctest (`control_server_test`).
- Not moved: the test camera (a clock-driven replica; see ADR-0013, addendum) and the Windows backend.

## Review
- Round: 2/3
- Verdict: PASS for the Mac refactor as far as ctest and a comparison of the code can show it; device behaviour
  unseen.
- Must-fix (open): none.
- Round 2 (second sitting), how the move was checked: every function of the class was compared with the
  function of the same name in `camera_avfoundation.mm` on `origin/dev`, token by token with comments and
  whitespace removed. 44 functions are identical (two of them under a new name: the device connect and
  disconnect handlers). 8 differ only where the device work was cut out (`@autoreleasepool`,
  `ensureAuthorization` to `backend_.ensureAccess`, the device loop of the enumeration, a lookup helper, the
  two test waits). `openStream`, `startStreams`, `closeStream`, `setAudioLevelsEnabled` and the frame and
  audio paths are split between class and backend and were read side by side; the device halves in the new
  `camera_avfoundation.mm` are the old statements in the old order.
- Notes (non-blocking):
  - Three places differ from the old code in ways no reader of the state can observe; each was checked by
    reading: the program camera is marked `active` once after the enumeration instead of per device; the
    start-timeout check reads the start through the stream list of the running start call (`starting_`), so a
    session closed during its start is treated as before, and the late start of a session that was closed after
    the start call gave up is no longer written to its (unreachable) record; autorelease pools sit around each
    backend call (the control calls keep their outer pool), so a session object the reopen worker lets go of is
    released outside a pool.
  - The scenario tests (`control_server_test`, `frame_pipeline_loop_test`, `camera_synthetic_test`) still run
    on the test camera, a replica of the class, not on the class. Their open/close counts are unchanged because
    the test camera's code is unchanged. What ties the replica to the class is `testSameAsTestCamera` (18 call
    steps, result, set, program camera, errors, session counts). A change of a rule in the class (packages 3a,
    3b, 3d) has to change the replica too, and that test fails when it does not.
  - The new test waits in real time (about 8.5 s). Its fixed pauses of 700 ms prove that no reopen attempt
    follows; one check depends on a control call starting within the 500 ms backoff of a job.
  - The first version of the test raced an event emitted by another thread; fixed in the first sitting by
    waiting for such events. Second sitting: 12 of 12 runs in a row passed, part of them beside the jest run.
- Handoff to human (if any):
  - The new test is compiled on Windows for the first time by the Windows CI or `dist:win`; it was never
    compiled with MSVC. It was read for compiler extensions (none found). If it breaks or flakes there, gate it
    with `if(NOT WIN32)` until Windows package 1.
  - Device session on the Mac: every camera path now runs through the class. See "unverified" in the report.

## Verification
All results below are from the second sitting (2026-12-14), on the branch as committed.
- [x] Red before green: with the test and its CMake entry, the production files as on `origin/dev`
  (`camera_avfoundation.mm`, `camera_source.h`) and without the class, the test target does not build:
  `fatal error: 'capture/camera_set_controller.h' file not found` (build exit 2). The class does not exist
  there; the old backend offers no seam the test could drive. With the class: passed.
- [x] The test can fail for the right reason (mutations of `camera_set_controller.cpp`, one at a time, each
  reverted; the test target rebuilt for each):
  - a set no longer ends the job of a device it commits: fails at "a set that opens the device ends its job"
    (`pendingCameraOpens().empty()`, line 829);
  - a reopened standby takes the program: fails at "a reopened standby does not take the program" (line 731);
  - the awaited frame no longer moves the program: fails at the first warm switch (`start(1)` answers false,
    line 600);
  - a set sees every open camera at another size: fails at "keep" (`opens("a") == 1 && closes("a") == 0`,
    line 462);
  - a failed warm-switch open stops what runs: fails at "the program stays on the running camera"
    (`isRunning()`, line 560);
  - a failed open in a set closes the running cameras: fails at the set with a running and a failing camera
    (line 549);
  - a reopened session is committed without its first frame: fails at "no frame within the attempt's wait"
    (line 743);
  - a set no longer closes the cameras it drops: fails at "remove" (`closes("a") == 1`, line 485).
  The first pass of this list gave two wrong lines: the Mac's `make` compares timestamps by the second, so a
  mutation written in the same second as the last build ran the binary of the mutation before it. Those two
  were run again with fresh timestamps (lines 560 and 549 above), and the clean test was rebuilt and passed.
- [x] `npm run test:meeting-helper-native`, after a full rebuild of everything that includes
  `camera_source.h`: 85 of 85 passed, 142.45 s. `camera_set_controller_test` 8.80 s, `control_server_test`
  0.36 s, `frame_pipeline_loop_test` 55.64 s, `camera_synthetic_test` 0.44 s, `meeting_recorder_writer_test`
  20.70 s (passed, no second run needed). A run before the comment edits: 85 of 85, 135.74 s. The Mac did not
  sleep during either run. No existing test file was edited (`git diff origin/dev --stat -- '*test*'` lists
  only the new test).
- [x] `npm run lint`: clean (exit 0, no finding).
- [x] `npm run test:jest`: 250 suites, 3471 tests passed, 24.3 s. No TypeScript changed, so there is no
  targeted suite.
- [x] `npm run test:release-contracts`: 143 passed, 0 failed (the helper's CMakeLists changed).
- [ ] Browser-verified: not UI-affecting.
- [ ] On a device: nothing. No bridge, helper or camera was started.
- [ ] Windows: nothing compiled or run. `camera_source.h` (one added accessor) and the new test target
  (`camera_set_controller_test` with `camera_set_controller.cpp`) are the only things a Windows build sees.
