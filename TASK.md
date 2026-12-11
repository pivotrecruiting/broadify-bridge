# Task: One scriptable test camera, a loop-level test and pinned camera defects (`feature/continuity-test-camera`)

## Raw request
Stage 0b of the camera connection cleanup: the camera lifetime rules must be testable without devices, on macOS
and in Windows CI, and today's confirmed defects are pinned by tests that later fix packages invert.

Asked for:
- One scriptable test camera that implements `CameraSource`: scripted frame delivery per stream, stall, slow open,
  failed open, device list reorder, per-stream frame age, counted open/close calls. It replaces the inline stub of
  `tests/control_server_test.cpp`, links into ctest and is selectable in the helper with `--synthetic-cameras`
  (pattern of the PGM helper's `--synthetic-source`), together with a fault-injection RPC that exists only in that
  mode. No second or third fake.
- A loop-level test: the real frame pipeline on a thread with the test camera and the stub screen source, no
  recorder, no real encoder, no fixed ports, bounded run time.
- Pin tests of today's behaviour (plain assertions, audit id, "inverted by the fix package"): the stall reopen gate
  at 25/30/50/60 fps with the caller's real flag pattern; `open_set` after a program select moves the program; a
  failed `open_set` drops running cameras; a device list reorder makes a cut hit another device; `keyer.configure`
  and `camera.rotation.set` reopen the camera; `camera.reopen` touches a stream with a fresh frame.
- No product behaviour change; flag and fault RPC inert unless asked for.

Local commits only; nothing is pushed.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: `continuity` worktree, `feature/continuity-test-camera`, stacked on `fix/vcam-heartbeat-frame-store`
- Base branch: dev (197bc036 = v0.27.3-rc.30)
- Zones touched: `apps/bridge/native/meeting-helper` (`src/capture`, `src/common`, `src/control`, `src/main.cpp`,
  `CMakeLists.txt`, tests), `docs/bridge/features/meeting-camera-lifecycle.md`, `docs/bridge/dev/meeting-helper-dev-setup.md`,
  `docs/bridge/subsystems/output-helper.md`.
- Audit ids: MAC-18, WIN-17, CTRL-15, PIPE-13 (test gaps) and the cluster "Stall reopen gate never fires".

## Plan
1. **Test camera** `capture/camera_synthetic.{h,cpp}` (`SyntheticCameraSource`). It follows the macOS backend through
   the same pure planners (`planCameraSet`, `resolveProgramIndexAfterSet`, `decideWarmStart`): sessions keyed by the
   index they were opened under, additive set, warm switch, `reopen()` as a set at the new size, a failed set closes
   what it was asked to drop. Script per device: delivering, open delay, open fails (always or at given widths),
   reported active format, list order (reorder, unplug, hot-plug). Frames are produced lazily on an injectable clock
   at the requested rate (solid colour per device). Counters: list/start/startSet/reopen/recover/program-select calls,
   last open size, sessions opened and closed per device. Not modelled: asynchronous reopen with back-off, pending
   sessions, the 20 s start limit, microphones, every Media Foundation rule.
2. **Helper mode.** `--synthetic-cameras` (`Options::syntheticCameras`) makes `main` create the test camera instead of
   `createCameraSource()`. `camera.synthetic.fault` (list order, `delivering`, `open_delay_ms`, `open_fails`; answers
   every device with its script and session counts) is dispatched only when the flag is set and the camera is the
   test camera; otherwise it stays `unknown_method`. The bridge never passes the flag.
3. **Stubs replaced.** `control_server_test` and `program_stream_rpc_test` use the test camera; their inline stubs are
   deleted. Existing assertions keep their meaning (counts of opened sessions instead of `startSet` calls; a camera
   that delivers nothing for the failed warm switch; a failed open for the sticky error; the reported format for
   `camera_format`).
4. **Pins.** `frame_pipeline_stall_test`: the gate called once per tick with the loop's flag pattern never reopens in
   10 s at 25/30/50/60 fps. `control_server_test`: the five control-level pins (2)-(6).
5. **Loop test** `frame_pipeline_loop_test`: the helper's sources without `main.cpp` and without every device
   backend (camera, screen, recorder, stream encoder, macOS app), stubs in their place, no ONNX/OpenVINO defines,
   CPU compositor through the environment. It opens two cameras through `handleRpc`, checks the program picture in
   the frame store, a cut, the store rule without a reader, a mid-stream frame size change of the program camera,
   and pins the stall of the program camera and of the PiP camera: `camera_stalled` (macOS: also
   `pip_camera_stalled`) after 1.5 s, no reopen and no `recoverCamera` within 3.6 s while the loop keeps ticking.
6. **Docs.** Test camera section and table of pinned defects in `meeting-camera-lifecycle.md`, with a column that
   says which pins run on real code and which only on the test camera's copy of `camera_avfoundation.mm`; the
   stall reopen claim corrected there and in `output-helper.md`; flag and fault RPC in `meeting-helper-dev-setup.md`.

## Acceptance criteria
1. `camera_synthetic_test`: frames at the requested rate on a manual clock, stall and resume, frame age, a reported
   mode of another size changes the frame size, warm switch
   beside a running camera, a non-delivering camera refused as program, slow open (real wait), failed open always
   and per width, reorder keeps sessions under their open index, unplug stalls, hot-plug lists a new device,
   `recoverCamera` closes and opens one session, sticky error with time, fault RPC body and its errors.
2. `options_test`: `--synthetic-cameras` sets the flag, default off.
3. `control_server_test`: every existing assertion runs on the test camera and passes; `camera.synthetic.fault`
   answers `unknown_method` without the flag and changes nothing, works with it; the five pins pass.
4. `frame_pipeline_stall_test` pin passes; with the audit's fix idea (no reset on a non-window tick) it fails.
5. `frame_pipeline_loop_test` passes in about 4 s, including a frame size change mid-stream; with the same fix idea
   it fails at the program stall pin, and with the fix at the PiP call site only it fails at the PiP stall pin.
6. Full ctest of the meeting helper passes on macOS. No status field, command, capability or error code changes; the
   helper without the flag behaves as before.

## Review
- Round: 1/3
- Verdict: four should-fix points from two reviewers, all acted on.
- Must-fix (open): none
- Fixed: PiP stall pinned at loop level (macOS); pins that rest on the test camera's copy of the macOS backend
  (CTRL-10 close, CTRL-12/MAC-2 index-keyed sessions) marked in the test and in the doc table; stall reopen claim
  corrected in `output-helper.md`; mid-stream frame size change through the real loop.
- Notes (non-blocking): defects that live only in `camera_avfoundation.mm` / `camera_mediafoundation.cpp` stay
  unpinned on real code; the copy-based pins need the fix PR to change `camera_synthetic.cpp` together with the
  backend.
- Round 2 (nits only): the macOS paragraph of `output-helper.md` now says the stall reopen is intended and not
  triggered today, so no sentence there states it as current fact; `output-helper.md` added to the zones touched.
  Accepted as disclosed: the copy-only assertions in pins (3a) and (4) of `control_server_test.cpp` stay.
- Handoff to human (if any):

## Verification
- Native: `cmake --build` and `ctest` of `apps/bridge/native/meeting-helper` on macOS (MODNet off).
- Repository: `npm run lint`, `build:protocol`, `build:bridge`, `test:jest`, `test:release-contracts`.
- Not run: no helper process, no real camera. Windows compiles the new test target and the test camera in CI only.
