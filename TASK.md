# Task: Camera lab, continuity measurement script and the continuity contract (`feature/continuity-camera-lab`)

## Raw request
Stage 0e of the camera connection cleanup ("Messwerkzeug"):
- A standalone helper mode `--camera-lab` that works without the bridge, opens the real cameras and prints JSON
  lines: the device list with stable keys before and after a prompt, time from open to first frame per camera, on
  macOS the frame gap when format and frame duration change on a running session, the notifications around
  sleep/wake, on Windows whether a second reader opens on a streaming device. Device I/O separated from the
  measuring and reporting, which is unit-tested on the test camera. The mode must not be run here.
- `scripts/measure-meeting-continuity.cjs`: a guided script (one Enter per step, German prompts) that reads the
  continuity counters from the bridge's local route before and after each trigger (format switch, static picture
  for 60 s, camera switch, keying on/off, helper kill, web reload) and writes JSON and a Markdown table into a
  folder outside the repository. Pure parts tested with node:test.
- `docs/bridge/features/meeting-continuity-contract.md`: one table (trigger, allowed counter deltas, where proven,
  test id, status today).
- `docs/bridge/architecture/adr/0013-kamera-kontinuitaet.md`: rules R1 to R10, proof method, what is deliberately
  not done.

Local commits only; nothing is pushed.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: `continuity` worktree, `feature/continuity-camera-lab`, stacked on `fix/viewer-grace-framebus`
- Base branch: dev (197bc036 = v0.27.3-rc.30)
- Zones touched: `apps/bridge/native/meeting-helper` (new `src/lab/`, `src/capture/avfoundation_capture_format.*`,
  `src/main.cpp`, `src/common/options.*`, CMake, tests), `scripts/`, `package.json`, docs.
- Audit: `remaining_unknowns` (open timing, in-place format change, device list after replug, sleep/wake
  notifications, Windows second reader); red-team notes "the camera lab needs the installed app's engine
  stopped" and "no measurement data, device names or ids in the public repository".

## Plan
1. Move the macOS device-format helpers (`captureFormatCandidates`, `readActiveCaptureFormat`,
   `applyCaptureFormat`, `verifyAppliedCaptureFormat`) unchanged into `capture/avfoundation_capture_format.{h,mm}`,
   so the lab sets a format exactly the way the backend does.
2. `lab/camera_lab.{h,cpp}`: `CameraLab` runs the guided session on any `CameraSource`; `CameraLabProbes` holds
   what `CameraSource` cannot do (format change in place, second reader, notifications), returning futures so the
   lab keeps reading frames meanwhile; clock, sleep, output and prompts are injected (`CameraLabIo`).
3. Probes: macOS (`lab/camera_lab_avfoundation.mm`: `applyCaptureFormat` on the device of the running session;
   workspace, lock, capture session and device notifications), Windows (`lab/camera_lab_mediafoundation.cpp`:
   second source and async reader), none elsewhere.
4. `--camera-lab` in `main.cpp` next to the other standalone modes: the platform `CameraSource`, JSON lines via
   `printEvent`, prompts on stderr, Ctrl+C ends at once; on macOS the lab runs beside the main run loop.
5. `camera_lab_test` on the synthetic camera with a manual clock and fake probes.
6. The measurement script with injected I/O, its node:test file and `npm run test:measure-continuity`.
7. Contract doc, ADR-0013, dev setup sections, a link from the lifecycle doc.

## Acceptance criteria
1. `camera_lab_test`: device rounds and the comparison after a reorder and hot-plug; three opens per camera with
   the time to the first frame (400 ms for a delayed camera, an error for one that fails to open); format changes
   with a 120 ms device pause give a gap of 120 ms plus at most one frame and the new size after 120 ms; a second
   reader that stalls the first gives a 500 ms gap and the HRESULTs in hex; the observation reports both
   notifications, the 2.3 s gap of the camera that stopped, 400 ms from the wake to its next frame, no sessions
   opened or closed; a backend without per-camera status is read per camera; an unconfirmed start opens nothing.
   Every session the lab opened is closed again.
2. `options_test`: `--camera-lab` is off by default and takes no value.
3. The helper builds on macOS with the lab and the moved helpers; `frame_pipeline_loop_test` still leaves device
   code (now also `src/lab/` and the moved file) out.
4. Script tests: default folder under the home directory, a folder inside the repository is refused, file names
   carry time and platform only; deltas within one helper, after a restart (also one seen only in a sample) and
   without a helper; the table has no device keys; the runner reads before, polls, reads after, and waits the full
   hold time; a failed read is retried; the route is read over HTTP on an ephemeral port; every step id is in the
   contract.
5. The contract has one row per trigger with allowed deltas, proof, test and status today from the pin tests;
   ADR-0013 has R1 to R10, the proof method and what is not done; no device names or measurement data.
6. All repository checks pass (lint, protocol, bridge build, Jest, release contracts, the new script tests,
   meeting-helper ctest).

## Review
- Round: 1/3
- Verdict: PASS (self-review)
- Must-fix (open): none
- Notes (non-blocking): the lab has never run against a device; the Windows probe is compiled only by CI; the
  macOS format change works on the device of the backend's running session (the device format is process-wide),
  without touching the session preset; the script's maximum picture age may include up to 10 s before a step.
- Handoff to human (if any): device sessions with the lab and the script, only after the owner's go.

## Verification
- [x] Tests pass
- [x] Lint / type-check pass
- [ ] Browser-verified (if UI-affecting): not UI-affecting; the lab mode was never run (it opens real cameras)
- [x] New logic shown red: mutations of the lab (fallback frame path, resume time) and of the script (retry,
      all-time maximum) turn their tests red
