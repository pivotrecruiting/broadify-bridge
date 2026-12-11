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
1. `camera_lab_test`: device rounds and the comparison after a reorder and hot-plug, `n` lists once more; every
   camera is opened by its stable key although the list changes after the last round (an unplugged one is "not
   listed"), and a different streaming device is reported as an error; three opens per camera with the time to
   the first frame (400 ms for a delayed camera, an error for one that fails to open); format changes whose probe
   answers later while the device keeps its old size for 60 ms: a gap of 120 ms plus at most one frame, the new
   size after 180 ms, no new-size time for a change of rate only, a 3.5 s pause measured past the 3 s window with
   the backend's reopen counted (1 / 1), a gap still open at the 10 s limit reported as a lower bound and counted
   on into the next change; a second reader that answers after 300 ms while the first reader is read (5 frames),
   then a 533 ms gap, the HRESULTs in hex and a reopen counted; the observation reports both notifications, the
   2.3 s gap of the camera that stopped, 400 ms from the wake to its next frame, the reopen of that camera (1 / 1,
   the other 0 / 0), and opens the cameras at their current positions; a backend without per-camera status is read
   per camera; an unconfirmed start opens nothing. Every session the lab opened is closed again. A lab that waits
   on a probe before reading frames blocks on the fake clock and fails by the 60 s ctest timeout.
2. `options_test`: `--camera-lab` is off by default and takes no value. With `--synthetic-cameras` the lab runs on
   the test cameras without probes and opens no device (one run of the binary by hand, exit code 0; not in CI).
3. The helper builds on macOS with the lab and the moved helpers; `frame_pipeline_loop_test` still leaves device
   code (now also `src/lab/` and the moved file) out.
4. Script tests: default folder under the home directory, a folder inside the repository is refused, file names
   carry time and platform only; deltas within one helper, after a restart (also one seen only in a sample) and
   without a helper; the table has no device keys; the runner reads before, polls, reads after, and waits the full
   hold time; a failed read is retried; the route is read over HTTP on an ephemeral port; every step id is in the
   "Test" column of the contract table.
5. The contract has one row per trigger with allowed deltas, proof, test and status today from the pin tests; a
   row without a test or measurement is "ungeprueft", code reading alone is "kein Beleg"; ADR-0013 has R1 to R10,
   the proof method and what is not done; no device names or measurement data.
6. All repository checks pass (lint, protocol, bridge build, Jest, release contracts, the new script tests,
   meeting-helper ctest).

## Review
- Round: 3/3
- Verdict: PASS after fixes (two independent reviewers, round 1)
- Must-fix (resolved): session deltas in `observe_summary` untested (now a scripted reopen); the second reader's
  reading during the probe untested (the fake answers later on the manual clock); cameras opened by list position
  (now by stable key from a fresh list, the streaming device checked, the observation maps keys to positions).
- Should-fix (resolved): a format-change gap longer than the 3 s window was lost (reading goes on while a gap is
  open, up to 10 s, `open_gap_ms`, the last frame carries into the next change); the new-size condition untested
  (`first_new_size_ms` null without a size change); `n` reused a stale list; `--synthetic-cameras` ignored by the
  lab; no session counts for format change and second reader; the contract test only searched the whole file;
  "erfuellt laut Audit" rows without a test.
- Notes (non-blocking): the lab has never run against a device; the Windows probe is compiled only by CI; the
  macOS format change works on the device of the backend's running session (the device format is process-wide),
  without touching the session preset; the script's maximum picture age may include up to 10 s before a step.
- Round 3 (four nits on measurement accuracy in `src/lab/camera_lab.cpp`, all acted on, each with a
  `camera_lab_test` case that fails without its fix):
  - The 1 s lead before a format change is covered: the session snapshots chain from line to line, so a backend
    reopen during a lead is counted in the next line (`testReopenDuringTheLead`).
  - A call still running at the 10 s limit: the window ends where the lab stopped reading frames, before it waits
    in `get()`; that wait is no `open_gap_ms`, and a frame that came during the wait starts the next change, so
    no stale frame carries into its `baseline_gap_ms` (`testFormatCallBeyondTheLimit`, a deferred fake call).
    Without a new frame the camera's own gap still goes on from the last frame (`testFormatChangeGapBeyondTheLimit`
    unchanged).
  - `observe()` checks after `startSet` which devices stream (where the backend names them, as `open()` does) and
    emits `not opened` / `opened, not requested` lines (`testObserveChecksTheOpenedCameras`). Backends without
    per-camera status (Windows) are not checked.
  - `open()` keeps the listed `CameraInfo` it opened; the format change probe gets that one (and the second reader
    probe too, same defect, its Windows code only reads the stable id). Checked in `testFullSession` after a swap.
- Handoff to human (if any): device sessions with the lab and the script, only after the owner's go.

## Verification
- [x] Tests pass
- [x] Lint / type-check pass
- [ ] Browser-verified (if UI-affecting): not UI-affecting; the lab mode ran once with `--synthetic-cameras` only,
  never against a device
- [x] New logic shown red: mutations of the lab (fallback frame path, resume time) and of the script (retry,
      all-time maximum) turn their tests red
