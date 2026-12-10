# Task: Continuity counters in state.get and the bridge, status dedupe fixed (`feature/continuity-counters`)

## Raw request
Stage 0c of the camera connection cleanup: four numbers decide every later stage, and they must be readable
from the helper status and from the bridge. Stop re-publishing the meeting status on every poll.

Asked for (additive status only, nothing a current web app relies on changes):
- Helper `state.get`: a `continuity` object with (a) per camera, keyed by stable key, a session token that changes
  with every new capture session and monotonic counts of session opens and closes; (b) the age of the camera
  picture the program shows, its lifetime maximum, its maximum over the last 10 s and the summed time it was older
  than 250 ms, counting on across a reopen or a cut; (c) virtual-camera raw-stream client connects; (d) program
  ticks without a camera layer while a camera is wanted. Counters on the capture or picture thread lock-free; no
  read-with-reset.
- macOS backend and the test camera fill (a); the Windows backend with the smallest symmetrical change.
- Bridge: helper process starts and exits by reason in the manager, exposed with the helper's continuity on a
  local-only diagnostics route; the continuity object in the status snapshot.
- Status dedupe: frame counters, frame ages, `helper_events` and the new counters are no change. The 6 s minimum
  publish cadence stays, pinned by a test, with the mirroring web file named.

Local commits only; nothing is pushed.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: `continuity` worktree, `feature/continuity-counters`, stacked on `feature/continuity-test-camera`
- Base branch: dev (197bc036 = v0.27.3-rc.30)
- Zones touched: `apps/bridge/native/meeting-helper` (`src/capture`, `src/state`, `src/pipeline`, `src/control`,
  `src/preview`, `CMakeLists.txt`, tests), `apps/bridge/src/services/meeting`, `apps/bridge/src/routes`,
  `docs/bridge/features/meeting-status-contract.md`.
- Audit ids: MGR-V6, CMD-V10, S-RECOVER-18 (status dedupe defeated by frame counters).

## Plan
1. **Session ledger** `capture/camera_session_ledger.h`, held by `CameraSource`: opens, closes and a token per
   stable key; the token prefix is random per process. macOS counts a stream when it registers it and when
   `closeStream` unregisters it (once). Windows counts the sessions it holds (startSet commit, reopen commit,
   stop, replaced by a reopen). The test camera counts through the same ledger.
2. **Program counters** `state/continuity_counters.h` in `MeetingState`: `ProgramCameraAgeMeter` (one writer, the
   loop; `current_ms` at the read, maxima and sum as of the last tick; 10 one-second buckets for the 10 s
   maximum), raw-stream connects (`VcamClientCounter`), ticks without a camera picture. `MeetingState::cameraWanted`
   is latched by the loop when a camera runs and cleared when `camera.stop` begins; `MeetingState::cameraStopping`
   keeps the loop from latching it again while the backend blocks in its stop.
3. **state.get** gets `continuity`, built before the state lock.
4. **Status dedupe**: `frames`, `last_frame_age_ms`, `helper_events`, `continuity` are volatile keys. The 6 s floor
   stays (web: `lib/meeting/meeting-status-liveness.ts`).
5. **Bridge**: the manager counts spawned helpers and exits (`stopped`, `crashed`, `control_channel_lost`,
   `start_failed`); the spawn wiring moves into `watchHelperProcess` unchanged. Every status snapshot carries
   top-level `continuity.helper_process`. `GET /meeting/continuity` (local or token) answers the bridge counts plus
   a fresh `state.get` continuity of the helper.
6. **Docs**: `meeting-status-contract.md`.

## Acceptance criteria
1. `continuity_counters_test`: ledger counts and tokens (new token per session and per process, entry stays,
   reads change nothing); age meter on a hand-made tick sequence (healthy, stall, held picture across a reopen and
   a cut, fresh again, no picture, 10 s window forgets, lifetime maximum stays).
2. `control_server_test`: a fresh helper reports an empty continuity; camera start, stop, start and a backend
   recovery each move opens/closes and the token as expected; two reads are equal.
3. `frame_pipeline_loop_test`: after the stall the picture age, maxima and held time are above 3 s; a reopen of the
   stalled camera gives a new token while age and held time grow on; a cut to a delivering camera leaves held time
   and maximum where they were; a backend that drops its cameras counts ticks without a camera picture,
   `camera.stop` stops that count; a `camera.stop` whose backend takes its lock late and blocks after it stopped
   running (as macOS and Windows do) counts no tick.
4. `raw_frame_server_test`: five stream clients are five connects; the disarmed 503 answer is none.
5. Jest: a realistic macOS poll that differs only in counters is the same projection; a change of the open cameras
   still publishes; polls every 2 s publish exactly every 6 s; the manager counts starts and exits by reason
   (including the control-channel kill), the snapshot carries them, a read changes nothing; the diagnostics read
   handles no helper, an older helper and a failed read; the route answers and stays local.
6. Each new test fails on the production code without the change. Full ctest, Jest, lint, builds and release
   contracts pass. No command, capability or error code changes; old and new web apps behave as today.

## Review
- Round: 1/3
- Verdict: (pending)
- Must-fix (resolved, round 1): `ticks_without_camera_layer` rose on every `camera.stop` with a device backend,
  because `cameraWanted` was cleared only after the blocking backend stop. Now cleared before it, and
  `cameraStopping` closes the window in which the loop could latch it again before the backend stops running.
- Must-fix (open):
- Notes (non-blocking):
- Handoff to human (if any):

## Verification
- [x] Tests pass
- [x] Lint / type-check pass
- [ ] Browser-verified (if UI-affecting): not UI-affecting
- [x] Bug reproduced before the fix, gone after (new tests red on the code without the change)
