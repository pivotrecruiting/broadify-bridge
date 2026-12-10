# Task: Program stream heartbeat and encoder recovery (`feature/program-stream-heartbeat`)

## Raw request
The live program preview in the web app (WebRTC, `meeting_program_offer` / `pgm_webrtc_offer`) sometimes freezes.
The web side gets a stall watchdog that restarts the session when no frames arrive for ~5 s and asks for
keyframes (PLI). For that to work the bridge must keep delivering frames while a viewer is connected and must
recover a broken encoder. Make the counters needed to diagnose a freeze visible in `meeting_program_status`.
Local commits only; nothing is pushed, no bridge/helper/renderer instance is started.

## Context
- Customer / project: broadify bridge
- Worktree / branch: ~/broadify-bridge-worktrees/program-stream-heartbeat, `feature/program-stream-heartbeat`
- Base branch: dev (8ff330a7 = rc.29)
- Another agent changes the camera code (`camera_avfoundation.mm`, camera/stall parts of `frame_pipeline.cpp`) in
  parallel: changes in `frame_pipeline.cpp` stay minimal and local to the preview publish path.
- Findings (verified in code):
  - Meeting: the compositor publishes to `PreviewFrameStore` only when the program re-renders
    (`PreviewPublishGate::shouldPublish(programRendered, ...)`); the 1 s static heartbeat
    (`kStaticHeartbeatInterval`) feeds the framebus only. A still program (camera off, static slide) sends no
    frame, so a PLI goes unanswered until something changes. `lastStaticHeartbeatAt` is only advanced by the
    framebus write.
  - Encoder: `VideoEncoder::encode()` returns false on any error (VideoToolbox: any `OSStatus`, including
    `kVTInvalidSessionErr`; Media Foundation: after 30 consecutive MFT errors the session is `failed_` and
    refuses every frame for good). Neither `ProgramStream` (meeting) nor `PgmEngine` rebuilds the encoder:
    `ensureEncoder*` keeps it because it is still "configured". Failures only bump `dropped_frames`, and the
    meeting worker consumes the keyframe-request flag even when the encode fails (the MF encoder keeps its own
    `forceNext_` internally; VideoToolbox does not).
  - PGM: UVC/DeckLink/synthetic sources deliver frames continuously, so a still picture is still a stream of
    frames; the only gap is the broken encoder. No heartbeat needed there.
  - Status: the bridge passes the helper's `program.stream.status` object through unchanged
    (`client.programStreamStatus()` → `...helper`), so new helper fields reach the web without a schema change.
  - Profile: `meeting_program_offer` always sends `profile: "auto"` (= LAN tier); the helper lets the first viewer
    pick the ladder profile. `PgmWebrtcOfferSchema` is strict and shared with `pgm_webrtc_offer`.

## Plan
1. **Heartbeat (meeting helper).** `PipelineRuntimeState` gets `programStreamClients` (from
   `state.programStreamClientCount`). New pure gate in `frame_pipeline_gating`:
   `shouldPublishPreviewHeartbeat(programStreamClients, hasProgramFrame, publishedThisTick, heartbeatDue)`.
   In `frame_pipeline.cpp` the preview publish becomes `gate || heartbeat`, and a heartbeat publish advances
   `lastStaticHeartbeatAt` (so the heartbeat stays at 1/s also without a framebus). No extra render: the cached
   `programFrame` (or its downscaled copy) is published again. MJPEG-only consumers are not changed.
2. **Encoder recovery (both helpers).** Shared header-only policy in the PGM helper's `common` directory (like
   `encoder_retry_backoff.h`): `EncodeFailurePolicy` with `kMaxConsecutiveEncodeFailures = 5`; `onFailure()`
   returns true when the encoder is to be rebuilt, `onSuccess()` resets. `VideoEncoder` gets a non-breaking
   `virtual bool broken() const` (default false): VideoToolbox sets it on `kVTInvalidSessionErr`, Media Foundation
   when its session failed; a broken encoder is rebuilt on the next failed frame without waiting for N.
   `ProgramStream::encodeFrame` and `PgmEngine::onFrame`: failed encode → `dropped_frames++`, the keyframe flag is
   restored if it was consumed, the policy decides; a restart tears the encoder down (fresh object), clears the
   retry back-off, bumps `encoder_restarts`, emits `meeting_program_stream {event:"encoder_restarted"}` /
   `pgm_encoder_restarted`, and the next frame reconfigures through the existing `ensureEncoder*` path (which
   already forces a keyframe).
3. **Status.** `program.stream.status` (meeting) adds `encoder_restarts`; `encoded_frames`, `dropped_frames`,
   `viewers` are already there (stub too). `pgm.status` adds `encoded_frames`, `dropped_frames`, `encoder_restarts`.
4. **Remote profile (small).** `MeetingProgramOfferSchema = PgmWebrtcOfferSchema.extend({ profile: enum(auto|lan|remote).optional() })`
   for `meeting_program_offer` only; `MeetingProgramStream.offer` passes `payload.profile ?? "auto"`.
   `pgm_webrtc_offer` keeps its strict schema (the PGM profile belongs to `pgm_source_select`).
5. **Tests.** ctest: `frame_pipeline_gating_test` (heartbeat gate: viewer + still program → publish once per
   heartbeat, no viewer → never, never twice in a tick), `encode_failure_policy_test` (PGM helper, pure),
   `program_stream_nv12_loopback_test` (fake encoder refuses N-1 frames → encoder kept; N frames → one
   reconfigure, `encoder_restarts` 1, restart event, next frame is a forced keyframe; `broken()` → immediate
   rebuild). jest: schema (profile accepted for meeting, rejected for pgm), `MeetingProgramStream.offer` passes
   the profile, status passes the counters through. Docs: `pgm-live-preview.md`, `pgm-live-preview-windows.md`,
   `relay-protocol.md`.

## Acceptance criteria
1. With a program-stream viewer registered and a still program, the frame pipeline publishes the last program
   frame to `PreviewFrameStore` at least once per second; without a viewer the still program publishes nothing
   (gating test).
2. After `kMaxConsecutiveEncodeFailures` consecutive failed `encode()` calls, or one failure of a `broken()`
   encoder, the meeting worker and the PGM engine tear the encoder down and configure a new one; the keyframe
   request survives the failed encode; `encoder_restarts` counts it (policy test + nv12 loopback test).
3. Fewer than N consecutive failures keep the encoder (nv12 loopback test, as today).
4. `meeting_program_status` exposes `viewers`, `encoded_frames`, `dropped_frames`, `encoder_restarts`
   (helper status + jest pass-through test); `pgm_status` exposes the same three counters.
5. `meeting_program_offer` accepts `profile: "remote"` (optional, default `"auto"`) and passes it to the helper;
   `pgm_webrtc_offer` still rejects unknown keys (jest).
6. `npm run lint`, touched jest suites, `npm run build:protocol`/`build:bridge` (tsc) pass; meeting-helper ctest
   (gating, program stream rpc/loopback/nv12 loopback/idle) and PGM helper ctest pass locally (macOS). Windows
   encoder path is covered by the shared caller-level recovery; noted, not built here.
7. No helper, bridge or renderer is started as a server; nothing is pushed.

## Review
- Round: 1/3
- Verdict: PASS (criteria 1-7 met; checks below run by Claude, real output recorded)
- Must-fix (open): none
- Notes (non-blocking): the heartbeat re-publishes the cached frame, so a 4K program pays one half-scale
  downscale per second while a viewer watches a still picture (~ms); the `remote` profile is picked by the first
  viewer only (helper rule unchanged); the Windows (Media Foundation) encoder path is covered by the shared
  caller-level recovery and `broken()` (session `failed_`), compiled only on Windows - not built here.
- Handoff to human (if any): none

## Verification
- [x] Tests pass: meeting-helper ctest 74/74 (full suite, incl. frame_pipeline_gating_test, program_stream_rpc_test,
      program_stream_loopback_test, program_stream_nv12_loopback_test, program_stream_idle_test,
      program_stream_scale_test); pgm-helper ctest 23/23 (binary + tests, WebRTC on, incl.
      encode_failure_policy_test); jest touched suites 5 suites / 220 tests (meeting-program-stream,
      pgm-command-schemas, meeting-command-handler, pgm-command-handler, pgm-helper-manager)
- [x] Lint / type-check pass: `npm run lint` clean; `npm run build:protocol` and `npm run build:bridge` (tsc) clean
- [ ] Browser-verified (if UI-affecting) - n/a (helper/bridge change; no bridge or helper may be started)
- [x] Before/after: with the heartbeat gate returning false (old behaviour) frame_pipeline_gating_test fails
      ("a still program with a stream viewer publishes once per heartbeat"); with the old program_stream.cpp
      program_stream_nv12_loopback_test fails (no `encoder_restarts` in the status, encoder kept). Both pass with
      the change.
