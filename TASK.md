# Task: Virtual camera heartbeat, raw-frame port and shared frame store (`fix/vcam-heartbeat-frame-store`)

## Raw request
Stage 1a of the camera connection cleanup. Two things have to hold afterwards:

- Teams/Zoom on macOS never flash the gray no-signal card while the program picture stands still.
- Stopping a camera or the virtual camera never leaves a stale picture of a person in the shared frame store.

Asked for: raw-frame heartbeat 1000 ms -> 250 ms (with its cost stated), a bounded retry for the raw-frame port
instead of one attempt, the client socket closed on the `503` "disarmed" answer, and the two blind
`PreviewFrameStore::clear()` calls in `camera.stop` and `output.vcam.raw.stop` replaced by the correct rule. The
macOS camera extension is not changed (that needs a system-extension update and comes later).

Review round: a test that goes red when the loop's store wiring is reverted, and no busy wait of the stream
workers on the emptied store (the rule makes it the normal path of every first connect to a live program).

Local commits only; nothing is pushed.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: `continuity` worktree, `fix/vcam-heartbeat-frame-store`, stacked on `ci/native-tests-on-pr`
- Base branch: dev (197bc036 = v0.27.3-rc.30)
- Zones touched: `apps/bridge/native/meeting-helper` (`src/preview`, `src/pipeline`, `src/control`, `src/main.cpp`,
  tests), feature docs of the virtual camera.
- Facts the change rests on: the installed macOS extension reads with a 1 s socket timeout and treats a timeout as
  a disconnect; it speaks protocol v1 (full frame per record, no header-only keep-alive). The Windows DLL reads with
  5 s and asks for protocol v2.

## Plan
1. **Heartbeat.** `kRawFrameHeartbeatInterval` 1000 ms -> 250 ms. The header-only keep-alive (v2, before the first
   frame) stays as it is. Cost for a still 1920x1080 picture: 4 x 8 294 432 bytes = about 33.2 MB/s over loopback
   per v1 client (before: about 8.3 MB/s). A live program is unaffected.
2. **Port.** `openRawFrameListener` retries a busy port for 3 s in 100 ms steps (a fresh socket per attempt), reports
   the first failure once as `meeting_vcam_raw` / `bind_retry`, and only then gives up with the existing
   `vcam_raw_bind_failed` events. `runRawFrameServer` gets `onBindSettled`; `main.cpp` prints `ready` after it, so the
   error still precedes `ready` and the bridge keeps aborting the engine start where it does today (start without
   LaunchServices). The control server answers meanwhile.
3. **503.** `handleClient` closes the client socket on every way out (scope guard); the disarmed answer leaked it.
4. **Frame store.** One rule, enforced by the only writer, the program loop (`PreviewPublishGate::decide`, applied
   per tick by `settlePreviewStore`, both in `frame_pipeline_gating`): the store holds the program frame as last
   rendered, or nothing.
   - With a consumer: as before (every rendered frame, every second one above 30 fps).
   - Without a consumer, still program (no camera, screen or graphics running): a frame is rendered only on a
     change; it is published.
   - Without a consumer, live program: nothing is copied per tick; the stored frame is retired
     (`PreviewFrameStore::clear()`, now a no-op on an empty store).
   - `output.vcam.raw.stop` no longer touches the store: the live tile and the MJPEG preview read it too. A handler
     clear there was also racy (the loop published again for the client that was still counted).
   - `camera.stop` keeps its immediate clear: that frame shows the stopped camera, privacy beats continuity. The
     refill is now guaranteed without a consumer: the next tick renders without the camera and publishes.
   - Above 30 fps the loop no longer sleeps on a frame the gate held back (`staticTickMayIdle` asks
     `hasPendingFrame`); after `camera.stop` that frame is the first one without the camera.
   - An emptied store is nothing to wait for: `PreviewFrameStore::waitForNewFrame` returns only for a stored frame,
     and `clear()` wakes nobody. Before, the raw-frame worker went round its loop without a pause until the next
     publish (audit OUT-8); with the rule above that would be every first connect to a live program nobody was
     reading. The program stream's 20 ms pause for the same case (`kEmptyStoreWait`) becomes dead and is removed.
5. **Docs.** `docs/bridge/features/virtual-camera-macos.md` (heartbeat and why, port, store rule),
   `virtual-camera-windows.md`, `pgm-live-preview-windows.md`, `docs/bridge/support/vcam-runbook.md`.

## Acceptance criteria
1. `raw_frame_server_test`: a v1 client with a 1 s receive timeout reads a still 1080p store for 3 s without a
   timeout and gets at least 9 records; the `503` answer is followed by end of stream; a port that is busy at first
   is bound once it is free (`bind_retry` once, no `vcam_raw_bind_failed`); a port that stays busy ends in
   `vcam_raw_bind_failed` before `onBindSettled`; a client that connects after the stored frame was retired gets the
   newly published frame first, and until then the process uses at most 5 % CPU of the wall time (macOS/Linux
   only: the check reads `getrusage`). Ephemeral ports only.
2. `frame_pipeline_gating_test`: without a consumer a still program publishes its rendered frame, a live program
   retires the stored one; a frame held back by the decimation is settled when the last consumer leaves. With a
   real store (`settlePreviewStore`): a live or keyer_live frame nobody reads empties it, the idle program's frame
   without the camera is stored, no program frame leaves it alone; a static tick does not idle on a held-back frame
   (`staticTickMayIdle`).
3. `control_server_test`: `output.vcam.raw.stop` leaves frame and sequence of the store untouched and marks the
   program dirty; `camera.stop` leaves no frame in the store and marks the program dirty.
4. `preview_frame_store_test`: a retired frame is never handed out; clearing an empty store changes nothing; a reader
   waits through an emptied store until its deadline, and a publish wakes it.
5. Each of these tests fails when its part of the change is reverted, with two exceptions. The "retired frame is
   not served" half of criterion 1 is a guard: it holds on the base too (the base cleared the store as well); its
   no-spin half fails on the base. The calls in `frame_pipeline.cpp` (`settlePreviewStore`, `staticTickMayIdle`) and
   the wait for the bind before `ready` in `main.cpp` are read and compiled only: no test runs the real loop or
   `main` until the loop harness (stage 0b) exists.
6. No status field, command, capability or error code changes. One additional diagnostic helper event
   (`meeting_vcam_raw` / `bind_retry`).

## Review
- Round: 1/3
- Verdict: two should-fix findings, both acted on.
- Must-fix (open): none
- Notes (non-blocking):
  - Wiring untested: the store step and the idle check moved out of the loop into `settlePreviewStore` and
    `staticTickMayIdle` and are tested with a real store. Reverting the clear, the live mode mapping or the
    `hasPendingFrame` check turns `frame_pipeline_gating_test` red. That the loop calls them stays for the 0b
    harness to pin.
  - Busy wait on the emptied store: fixed in `waitForNewFrame` (see plan 4). Reverting it turns
    `preview_frame_store_test`, `raw_frame_server_test` and `program_stream_idle_test` red.
- Handoff to human (if any): the device measurement (60 s still picture in Teams, before and after).

## Verification
- Native: `cmake --build` and `ctest` of `apps/bridge/native/meeting-helper` on macOS (MODNet off).
- Repository: `npm run lint`, `build:protocol`, `build:bridge`, `test:jest`, `test:release-contracts`.
- Not run on a device: no Teams/Zoom session, no real camera, no helper process. Windows compiles in CI only.
