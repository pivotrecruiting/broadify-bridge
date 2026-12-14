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
(filled in below once it exists)

## Review
- Round: 0/3
- Verdict: (pending)

## Verification
(pending)
