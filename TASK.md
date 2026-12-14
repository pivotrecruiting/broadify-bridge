# Task: Cameras are named by device, not by list position (`feature/camera-device-keys`)

## Raw request
Package 3b of the camera cleanup plan ("Geraete statt Listenplaetze"): backends and state by device id
(`camera_source.h`, `control_server.cpp`, `state/meeting_state.h`, `frame_pipeline.cpp`). `open_set` does not
move the program when something is running; a camera counts as open only after its first frame; a failure
changes nothing. Picture-in-picture by stable key and checked. Commands and the Stream Deck assignment take
stable keys (capability `camera_keys`); as long as old bridges exist the index always travels along.

Scope of this round (Mac first): the helper's state, control commands and status address cameras by their
stable key (rule R6). The list index stays accepted and reported and is resolved to a device at the edge,
once. Bridge TypeScript: command schemas, handler, capability, the replay after a helper restart and the
Stream Deck assignment use stable keys when present and fall back to the index.

Local commits only; nothing is pushed; no bridge, helper or app is started; no device is opened.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `continuity`, `feature/camera-device-keys`
- Base branch: `feature/camera-shared-set-logic` (package 3c, on top of dev 20729e65 = v0.27.3-rc.32)
- Zones touched: `apps/bridge/native/meeting-helper` (`src/capture`, `src/control`, `src/state`,
  `src/pipeline`, tests), `apps/bridge/src/services/meeting`, `apps/bridge/src/services/streamdeck`,
  `packages/protocol`, docs.
- What is already there and is built on, not rebuilt:
  - `CameraSetController` (package 3c) holds the camera logic of the macOS backend; the test camera
    (`camera_synthetic.*`) is its replica and has the "reorder list" switch (`setDeviceOrder`, RPC
    `camera.synthetic.fault` with `devices`).
  - The reopen jobs are already per device id (`CameraReopenJobs`), the session ledger and the stall watches
    are keyed by stable key, `state.get` already reports `cameras_open` and `active_camera_stable_key`.
  - `camera.select`, `camera.start`, `camera.program_select` and `camera.open_set` already accept stable
    keys, but resolve them to a list index that the backend then looks up among sessions keyed by the index
    they were opened under (audit CTRL-12). `camera.pip_set` takes an index only (CTRL-9).
  - The bridge already passes these payloads through and replays the last camera calls after a helper
    restart, as they were sent.

## Acceptance criteria
1. Sessions by device. `CameraSetController` and the test camera key their sessions, the program pointer, a
   pending switch and a reopen commit by device id. The list index of a camera is derived from the newest
   camera list and only reported. A call that names a camera by index is resolved to a device once, at the
   entry of the backend, against the current list.
2. `CameraSource` gets calls that take a camera reference (stable key plus the index that travels along):
   select, start, set, program camera, frame of one camera, recovery. Their defaults go by the index, so the
   Windows backend and the stub keep their behaviour without an edit.
3. ctest with a reordered camera list (test camera and fake session backend): a cut by stable key, picture-
   in-picture, a reopen and a set sent again all stay on the same device; sessions +0 / +0 where nothing has
   to open. A reopened camera that comes back under an index another open camera used to have does not close
   that camera.
4. An index that now points to another device: with a stable key in the call the key wins and the program
   never moves to the device at that index; without a key the index means the device at that position of the
   current list.
5. `camera.open_set`: (a) sent again after a cut, the program stays where it is (inverts pin MAC-V6);
   (b) with one failing device the running program camera keeps its session and the program, and the state
   says so (inverts pins CTRL-10, MAC-V3); when no requested camera opens, nothing is closed; (c) a set that
   drops the camera on air keeps it on air until the camera that takes over delivered its first frame, at
   most the warm switch's wait.
6. Picture-in-picture: `camera.pip_set` takes `stable_key` (the index stays accepted, -1 is off), the answer
   says whether that camera is open, an unknown key is refused; the inset follows the device over a reorder
   and is not drawn from a camera that is no longer open. `state.get` adds `pip_camera_stable_key`.
7. Status and answers gain additive fields only; every existing field and error text stays.
8. Bridge: capability `capabilities.meeting.camera_keys` (macOS); schemas for `meeting_camera_open_set`,
   `meeting_camera_program_select`, `meeting_camera_pip_set` accept the old payloads (index only) and the new
   ones; the handler passes key and index on; the replay after a helper restart uses the stable keys the
   helper answered with and falls back to the index; a Stream Deck key bound with a stable key works and
   shows the right glyph. `web-meeting-command-payloads.test.ts` passes without a change of its fixtures.
9. Windows: no Windows-only file is edited. Every shared file the Windows helper compiles and that changed is
   listed as unverified there.
10. Docs: continuity contract, camera lifecycle, status contract, relay protocol; ADR-0013 addendum.
11. `npm run lint`, `npm run test:meeting-helper-native`, `npm run test:jest` pass.

## Plan
1. Tests first, red against the unchanged production code:
   `camera_set_plan_test` (planner by device), `camera_set_controller_test` and `camera_synthetic_test`
   (reorder, failing set, set after a cut, dropped program camera), `control_server_test` (the four pins
   inverted, reorder scenarios, PiP by key, answers), `frame_pipeline_loop_test` (PiP and recovery after a
   reorder); jest for schemas, capability, handler, replay, glyph.
2. `camera_source.h`: `CameraRef`, the calls by reference with index defaults.
3. `camera_set_plan.h` by device id; `CameraSetController` and the test camera keyed by device id.
4. `meeting_state.h`, `control_server.cpp`, `frame_pipeline.cpp`: resolve once, compare devices, PiP and
   rotation by key, additive answers and status.
5. Bridge TypeScript and protocol.
6. Docs, gates, review.

## What was built
Native helper (`apps/bridge/native/meeting-helper`):
- `capture/camera_source.h`: `CameraRef` (stable key plus the index that travels along), `sameCamera`, and the
  calls by reference: `programCamera`, `pendingProgramCamera`, `selectCameraDevice`, `startCameraDevice`,
  `startCameraDeviceSet`, `setProgramCameraDevice`, `copyLatestFrameFromDevice`, `recoverCameraDevice`. Every
  default goes by the index; the calls by index stay.
- `capture/camera_set_plan.h`: the planner by device id (`planCameraSet`, `resolveProgramAfterSet`). The branch
  "the index resolves to another device" is gone; the program stays on a camera that stays open.
- `capture/camera_set_controller.{h,cpp}`: sessions (`streams_`), program camera, pending switch and reopen
  commit by device id; `refreshListLocked` derives every list index from the newest enumeration;
  `committedLocked` is the one place an index is resolved to a device. A set that fails closes nothing and
  leaves the reopen jobs alone; a set that drops the camera on air waits for its successor's first frame
  (`CameraSetTiming::warmFirstFrameWait`); a camera.stop beside a set no longer leaves the set's new sessions
  committed. `camera_avfoundation.mm` only forwards the new calls.
- `capture/camera_synthetic.{h,cpp}`: the test camera follows the same rules (sessions by stable key, list as
  last read, program stays, failed set closes nothing).
- `state/meeting_state.h`: `pipCameraStableKey`, `cameraPlanReasonByStableKey`, the pending plan by
  `CameraRef`, lookups by device first (`cameraRotationDegreesLocked`, `cameraPlanReasonLocked`).
- `control/control_server.cpp`: `resolveCameraRef` (once per call; an unlisted stable key is refused, the index
  beside it never used), all camera calls through references, `camera.pip_set` by stable key with `pip_open`,
  `pip_camera_stable_key` in `state.get`, stable keys in the answers, `camera_running` after a failed set as
  the backend has it.
- `pipeline/frame_pipeline.cpp`: PiP, rotation, stall roles and recovery by reference; the inset of a PiP
  camera that is no longer open is dropped.
- Tests: `camera_set_plan_test` (rewritten for the planner by device), `control_server_test` (pins MAC-V6,
  CTRL-10, MAC-V3, CTRL-12 inverted; 27 checks in the section "Cameras by device"),
  `camera_set_controller_test` (`testCamerasByDevice`, `testSetDropsProgramCamera`, reorder steps in the
  comparison with the test camera), `camera_synthetic_test`, `frame_pipeline_loop_test`
  (`checkCamerasByDevice`; its ctest timeout 60 s to 120 s, the run takes about 60 s).

Bridge (`apps/bridge/src`, `packages/protocol`):
- `meeting-capabilities.ts`: `camera_keys: true` on macOS (`MEETING_CAMERA_KEYS_PLATFORMS`).
- `meeting-command-schemas.ts`: `MeetingCameraOpenSetSchema`, `MeetingCameraProgramSelectSchema`,
  `MeetingCameraPipSetSchema` (passthrough, every field optional).
- `meeting-camera-keys.ts` and `meeting-command-handler.ts`: the call recorded for the replay names the device
  (the stable key from the helper's answer beside the index); after an open set the program camera from the
  answer is recorded as the newest program choice.
- `streamdeck/key-glyphs.ts`: a PiP key bound with a stable key shows "on".
- `packages/protocol`: `camera_keys`, `MeetingCameraTargetPayloadT`, `MeetingCameraOpenSetPayloadT`; `dist`
  rebuilt with `npm run build:protocol` (the file is tracked).

Docs: `meeting-camera-lifecycle.md` (new section "Kameras nach Geraet", set rules, replay, pins),
`meeting-continuity-contract.md`, `meeting-status-contract.md`, `relay-protocol.md`, ADR-0013 addendum
2026-12-14.

Not built, on purpose:
- Windows-only files are untouched. The Windows backend keeps its sessions by list position.
- "A camera counts as open only after its first frame" is built for the hand-over of the program in a set
  that drops the camera on air. A new standby camera of a set still counts as open at once, and
  `camera.program_select` to it before its first frame still moves the pointer (audit MAC-9): that needs the
  non-blocking open of package 3d.
- The index tables of the state (rotation, plan reason by index) stay for backends that do not name devices;
  they go with the Windows package.
- A set at another size still closes first (package 3a).
- The web app (package 3f) is another repository.

## Review
- Round: 1/3
- Verdict: PASS for the Mac part as far as ctest and jest can show it; no device was opened.
- Must-fix (open): none.
- Found and fixed in the round:
  - The first versions of the "cut by stable key with a stale index" checks used the camera's own old index,
    which still names the same device in the list as last enumerated: mutation M3 (key looked up by index)
    passed that check and was caught only later. The checks now send an index that names another camera, and
    the comparison with the test camera does the same (M13 is now caught there too).
  - `camera.open_set` with stable keys counted its entries by the longer of the two arrays; it counts by the
    keys again, as before.
  - The Stream Deck glyph test first expected "off" for a PiP binding without an index; that would have
    changed existing bindings and was dropped.
- Notes (non-blocking):
  - A command that names a camera by index only means the list the helper last read (the one its reported
    indices come from). A page whose list is older than that names another camera; only the stable key is
    safe.
  - `camera.pip_set` is "checked" in this sense: an unknown stable key is refused, the answer says whether the
    camera is open, and the inset is only drawn while it is. An index-only call for a camera that is not open
    is still accepted, as before, so no older client gets a new error.
  - A set that drops the camera on air waits at most 4 s for its successor and then stands also without a
    frame. The control channel is busy for that time.
  - The schemas refuse a `camera_index` that is not an integer and a `stable_key` that is not a string; the
    record schema before let them through to the helper, which ignored them.
  - Shared code the Windows helper compiles changed (see Handoff). Its defaults keep the index path, but two
    answers differ there: `camera.pip_set` adds `pip_open`, and a call sent with a stable key gets it echoed.
  - The auto-director still cuts by list index (it reads levels and cuts within one tick); it is to be removed
    (plan, assumption 3).
- Handoff to human:
  - Nothing was seen on a device. First thing to measure (camera lab `devices`, M5): whether the device id of a
    camera survives unplugging, another port and wake. The whole package rests on it.
  - Windows: `camera_source.h`, `camera_set_plan.h`, `camera_set_controller.{h,cpp}`,
    `camera_synthetic.{h,cpp}`, `state/meeting_state.h`, `control/control_server.cpp`,
    `pipeline/frame_pipeline.cpp`, the five changed tests and `CMakeLists.txt` are compiled there for the first
    time by the Windows CI.

## Verification
All results are from this sitting (2026-12-14), on the branch as committed. No run crossed a sleep of the
machine (wall times match the baseline).
- [x] Baseline before any change: `npm run test:meeting-helper-native`: 85 of 85 passed, 135.82 s.
- [x] Red before green, native, on the unchanged production code: `control_server_test` with the new section
  and the unchanged sources of `feature/camera-shared-set-logic`: exit 1, 24 of its 27 checks failed, among
  them "a repeated camera.open_set moved the program off the camera on air (MAC-V6)", "a failed
  camera.open_set closed the running camera or reported it off (CTRL-10)", "... (MAC-V3)", "a cut by stable
  key after a reorder did not hit the requested camera (CTRL-12)", "a cut with a stale index and a stable key
  went to the device at the index", "a replayed camera.open_set after a reorder opened, closed or moved a
  camera", and every PiP check. The 3 that passed there hold on both sides (a failed set answers with its
  error; a repeated set opens nothing; `camera.start` of the camera on air opens nothing). After the change:
  passed.
- [x] The tests that need the new calls (`camera_set_controller_test`, `camera_synthetic_test`,
  `camera_set_plan_test`, `frame_pipeline_loop_test`) cannot build against the old sources. That they fail for
  the right reason is shown by mutations of the new code, one at a time, each reverted, the test targets
  rebuilt for each (13 of 13 caught):
  - M1 a set moves the program to its first camera: `camera_set_plan_test` ("the camera on air stays although
    it is not the first requested"), `camera_set_controller_test` (line 519), `control_server_test` (MAC-V6);
  - M2 a failed set closes the cameras it was asked to drop (class): `camera_set_controller_test` (line 626);
  - M3 a reference with a stable key is looked up by its index (class): `camera_set_controller_test` (line 990,
    the cut by stable key);
  - M4 no wait for the successor's first frame: `camera_set_controller_test` (line 1120, the camera on air
    meanwhile);
  - M5 an enumeration does not refresh the list index of open streams: `camera_set_controller_test` (line 1003);
  - M6 a reopened session takes the place of the camera that had its list index: `camera_set_controller_test`
    (line 1085, camera c keeps its session);
  - M7 an unknown stable key falls back to the index: `control_server_test`;
  - M8 a failed `camera.open_set` reports the camera off: `control_server_test` (CTRL-10, MAC-V3);
  - M9 a failed set closes cameras (test camera): `control_server_test`, `camera_synthetic_test`, and the
    comparison in `camera_set_controller_test` (step 17);
  - M10 the program loop reads the PiP camera by index: `frame_pipeline_loop_test` ("program or
    picture-in-picture changed their camera when the list was reordered");
  - M11 the inset of a closed PiP camera stays: `frame_pipeline_loop_test`;
  - M12 `camera.pip_set` stores the index, not the device: `control_server_test`;
  - M13 the test camera looks a keyed reference up by its index: `camera_synthetic_test`, and the comparison in
    `camera_set_controller_test` (step 21).
- [x] Red before green, jest: the new tests against the unchanged bridge code: 10 failed in 4 suites
  (schemas: 3, capability: 2, handler: 3, glyph: 2; one glyph expectation was wrong and was dropped, see
  Review). The compatibility tests passed before and after: an index-only payload reaches the helper
  unchanged and is recorded as sent when the helper names no device; a set sent with keys keeps them.
- [x] `npm run test:meeting-helper-native`: 85 of 85 passed, 143.05 s (`camera_set_controller_test` 9.95 s,
  `frame_pipeline_loop_test` 59.08 s, `control_server_test` 0.31 s; `meeting_recorder_writer_test` passed at
  the first run, 21.01 s).
- [x] `npm run test:jest`: 252 suites, 3494 tests passed, 23.7 s.
- [x] `npx jest apps/bridge/src/services/meeting/web-meeting-command-payloads.test.ts --runInBand`: 83 passed,
  fixtures unchanged.
- [x] `npm run lint`: exit 0, no finding.
- [x] `npm run test:release-contracts`: 143 passed, 0 failed.
- [x] `npx tsc -p apps/bridge/tsconfig.build.json --noEmit`: exit 0 (not a project gate; run because the
  protocol types changed).
- [ ] Device: not run. Nothing in this package was seen on a camera, on macOS or on Windows.
- [ ] Windows build and ctest: not run (cannot be built on this machine).
- [ ] Browser: not applicable to this repository; an older web app against this helper was checked only
  through the payload fixtures.
