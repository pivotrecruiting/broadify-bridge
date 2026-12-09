# Task: Warm camera switch and camera recovery on macOS (`feature/camera-warm-switch`)

## Raw request
Product owner click test (2026-12-09, MacBook M1 Pro, internal + external USB camera):
1. Turning on picture-in-picture and switching between cameras is very slow; the program freezes for seconds.
2. The external webcam "crashed" once; a banner on the connections page promised a reconnect that never came.

Read-only analysis (verified in this task): on macOS `startSet` tears down every session including the live
program camera and opens the whole set again, one camera after another, with a device enumeration per camera and
a microphone attached even when the auto-director is off; `camera.start` does the same for one camera;
`camera.select` moves the program pointer to a camera that is not open; the control loop serves one request at a
time, so `pip_set`/`state.get` wait for the whole open; AVFoundation runtime errors and interruptions only log,
`reopen()` is not implemented, the stall reopen runs only on Windows, the PiP camera is not stall-watched, and
on macOS the helper's stdout events never reach the bridge (launched via `/usr/bin/open`).

Local commits only; nothing is pushed; no bridge, meeting helper, renderer or app is started.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: `~/broadify-bridge-worktrees/camera-warm-switch`, `feature/camera-warm-switch`
- Base branch: dev (8ff330a7 = v0.27.3-rc.29)
- Zones touched: native meeting helper (`apps/bridge/native/meeting-helper`), bridge meeting services
  (`apps/bridge/src/services/meeting`), docs (`docs/bridge/features`, ADR).
- Windows camera backend: behaviour unchanged (additive interface defaults only).

## Plan
E. Speed
1. **Additive `startSet` (macOS).** A pure plan (`camera_set_plan.h`, unit-tested) splits the request into
   keep / open / reopen / close: an open stream with the same stable id and the same requested size stays
   untouched; missing cameras are opened; cameras no longer requested are closed only after the new ones run;
   a stream whose device id or size changed is closed first and opened again (same device twice with different
   formats is not safe). The program camera is never stopped while it stays in the set at the same size.
2. **Parallel session start.** New sessions call `startRunning` on a dispatch group; the request takes as long
   as the slowest camera, not the sum.
3. **Warm `camera.start`.** Target already open and delivering frames: only the program pointer moves. Target not
   open: it is opened as a pending stream while the current program camera keeps running; the pointer moves when
   the first frame arrives (bounded wait); a failure or timeout keeps the program on the old camera and answers
   `camera_start_failed` with the reason. The control server no longer marks the camera as stopped when a warm
   start fails. Other open cameras stay open (warm standby), `camera.stop` closes everything.
4. **`camera.select` never points at a closed camera.** Decision (ADR-0012): while a camera runs, `camera.select`
   performs the warm switch of (3) (open on demand); while nothing runs it only records the program camera for
   the next `camera.start`. Failure is `camera_select_failed` with the backend reason.
5. **Microphone only for the auto-director.** The paired microphone is attached when `camera.auto_director`
   enables it (also to already open sessions) and detached when it is disabled.
6. **Status publishes** after `meeting_camera_pip_set` and `meeting_camera_open_set`.
7. **Replay list.** `cameraStart` drops stale `cameraSelect`/`cameraProgramSelect`; `cameraOpenSet` drops
   `cameraStart`/`cameraSelect`/`cameraProgramSelect`; `cameraSelect` and `cameraProgramSelect` drop each other.
8. **Microphone authorization never blocks.** Undetermined → the prompt is requested asynchronously, the open goes
   on without the microphone, `microphone_permission_status` reports `prompt_requested`; denied/restricted makes
   `camera.auto_director {enabled:true}` answer `auto_director_microphone_denied`.
9. **Verifiable active camera.** `state.get` adds `active_camera_stable_key`, `cameras_open[]` (per open camera:
   `camera_index`, `stable_key`, `frames`, `last_frame_age_ms`, `pending`), `pip_camera_stalled`,
   `microphone_permission_status`. All additive.

F. Recovery (macOS)
10. **Reopen by stable id with backoff.** `AVCaptureSessionRuntimeErrorNotification` and
    `AVCaptureDeviceWasDisconnectedNotification` set the sticky error, emit `camera_runtime_error` /
    `camera_disconnected` and schedule a reopen of that camera by its unique id (0.5/1/2/5 s backoff, unbounded
    while the camera should run, interruptible by stop). `AVCaptureDeviceWasConnectedNotification` wakes a
    waiting reopen at once. A reopened program camera follows the program slot (`camera_reopen_policy.h`), a
    reopened PiP camera never hijacks it. Events `camera_reopen_scheduled/attempt/success/failure` as on Windows.
11. **Stall watchdog on both platforms.** The pipeline's stall reopen (`shouldReopenStalledCamera`) runs on macOS
    too, through a new `recoverCamera(index, ...)` whose default keeps Windows on its existing `reopen()`.
    The PiP camera gets its own stall watch (`camera_stalled` with `role:"pip"`, `pip_camera_stalled` in
    `state.get`, `camera_recovered` on the next frame).
12. **Events reach the bridge on macOS.** The helper keeps a bounded ring of its recent event lines
    (`helper_events` in `state.get`, with `seq`; the bridge asks `events_after_seq`). The bridge consumes it on
    the status poll when stdout is not connected (LaunchServices launch) and routes each line through the same
    stdout handler, so `camera_runtime_error`, `camera_disconnected`, stalls and reopen outcomes force a status
    publish and one error event per episode. `camera_runtime_error`, `camera_disconnected`, `camera_connected`,
    `camera_interrupted`, `camera_resumed` join the bridge's camera status event list.

Docs: `docs/bridge/features/meeting-camera-lifecycle.md` (new, macOS camera behaviour), status contract and
relay protocol (new fields/reasons), `output-helper.md` (macOS reopen), ADR-0012 (`camera.select` semantics,
additive set, replay rules).

## Acceptance criteria
1. `camera_set_plan_test` (ctest): same id + same size → keep; missing → open; not requested → close; changed
   size or id → reopen; program index resolution (first requested, else current program, else first open).
2. `camera_warm_switch_test` (ctest): pointer-only when the target is open and fresh; open-and-swap when the
   target is not open; close-and-open when the target is the stale program camera; plain open when nothing runs.
3. `helper_event_ring_test` (ctest): bounded ring, monotonic `seq`, `after_seq` filtering, JSON array output.
4. `control_server_test` (ctest): `camera.select` while running opens the target (stub `startCalls` grows) and
   answers `opened:true`; while stopped it only records the pointer; a failing warm `camera.start` keeps
   `camera_running:true` and the old `active_camera_index`; `state.get` carries `active_camera_stable_key`,
   `cameras_open`, `pip_camera_stalled`, `microphone_permission_status`, `helper_events` (filtered by
   `events_after_seq`); `camera.auto_director` toggles the backend's audio levels and refuses with
   `auto_director_microphone_denied` when the microphone is denied.
5. `frame_pipeline_stall_test` keeps passing (Windows backoff untouched); the stall reopen call in the pipeline is
   platform-neutral and goes through `recoverCamera`.
6. Jest `meeting-helper-manager.test.ts`: replay-list clearing rules (7); `camera_runtime_error` and
   `camera_disconnected` force a status publish and one error event; `helper_events` from `state.get` are routed
   through the stdout handler exactly once per `seq` and only when stdout is not connected.
7. Jest `meeting-command-handler.test.ts`: `meeting_camera_pip_set` → `camera_pip_set`, `meeting_camera_open_set`
   → `camera_open_set` status publish.
8. `apps/bridge/native/meeting-helper/src/capture/camera_avfoundation.mm` compiles (meeting helper target
   builds); the macOS backend implements additive `startSet`, parallel start, warm `start`, `recoverCamera`,
   `reopen`, `setAudioLevelsEnabled`, `microphonePermissionStatus`, `openCameraStatus`,
   `activeCameraStableKey`, sticky errors.
9. Docs updated (new feature doc, status contract, relay protocol, output-helper, ADR-0012 + index).
10. `npm run lint`, `npx jest apps/bridge/src/services/meeting`, `npm run build:bridge`, native ctest (meeting
    helper tests, built with cmake, nothing launched) pass.

## Review
- Round: 1/3
- Verdict: PASS (all criteria met; checks below run by Claude, outputs recorded)
- Must-fix (open): none
- Notes (non-blocking): the stub camera of `control_server_test` keeps the Windows "start replaces the set"
  semantics, so the additive macOS behaviour is covered by the pure-policy tests and the AVFoundation code is
  compile-checked only (no device, no helper start here). `camera.start` on macOS keeps other open cameras as warm
  standbys; the webapp can shrink the set with `camera.open_set` if USB bandwidth matters.
- Handoff to human (if any): device test on the MacBook (internal + external USB camera): PiP on/off, switch,
  unplug/replug the external camera, keyer on/off while two cameras are open. The parallel start and the
  first-frame wait were not measured on hardware here.

## Verification
- [x] Tests pass: native `ctest` 77/77 (meeting helper build dir, MODNET off, nothing launched); jest
  `apps/bridge/src/services/meeting` 26 suites / 617 tests passed
- [x] Lint / type-check pass: `npm run lint` clean; `npm run build:bridge` (tsc) clean
- [ ] Browser-verified (if UI-affecting) — n/a, no helper/bridge may be started here
- [x] Before/after: with the dev `control_server.cpp` the extended `control_server_test` fails at
  "camera.select while running did not open the switched-to camera"; with the change it passes
