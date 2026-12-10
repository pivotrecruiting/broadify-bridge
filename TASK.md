# Task: Live-tile viewer grace and a FrameBus that cannot stop the picture (`fix/viewer-grace-framebus`)

## Raw request
Stage 1d of the camera connection cleanup ("Kleinkram"):
- A live-tile viewer that briefly disconnects is not thrown away before the web app's own grace (8 s) ends:
  the helper closes a disconnected viewer after a grace counted from the disconnect, not from its creation
  (`apps/bridge/native/live-stream/src/publisher.cpp`, shared with the PGM helper).
- A new offer from the same client replaces that client's old viewer instead of counting against the viewer
  limit; without a client identity, the oldest disconnected viewer is replaced first.
- The program FrameBus writer opens only while that output is on; an open failure is a helper error event and
  the picture loop keeps running; on Windows an already existing mapping is checked.
- Tests for both.

Local commits only; nothing is pushed.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: `continuity` worktree, `fix/viewer-grace-framebus`, stacked on `fix/camera-stall-recovery`
- Base branch: dev (197bc036 = v0.27.3-rc.30)
- Zones touched: `apps/bridge/native/live-stream` (publisher, new `viewer_reap.h`, tests),
  `apps/bridge/src/services/pgm`, `apps/bridge/src/services/meeting/meeting-program-stream.ts`,
  `apps/bridge/native/meeting-helper` (`src/pipeline/frame_pipeline.cpp`, `Shared/src/framebus_writer.c`, tests),
  docs.
- Audit ids: OUT-V4, PGM-V9 (viewer reaped by age since creation), CTRL-V8, PIPE-11 (pipeline thread exits
  silently on FrameBus failure); red-team note on the viewer limit.

## Findings that shaped the plan
- libdatachannel 0.22.6 reports `Disconnected` only when the peer ends the connection (DTLS close) and closes
  the connection right after (`remoteClose`), so `Disconnected` is terminal and lasts milliseconds. A network
  blip keeps the helper side `Connected` until libjuice's ICE consent expires (30 s). The old rule therefore
  never closed a viewer that could still recover; the new rule matters only for a library that reports a
  recoverable `Disconnected`.
- Offers carry no tab identity: `session_id` is a fresh UUID per attempt (web ticket route), `viewer_user_id`
  is the user for every tab. The web app closes its own old session before each new offer and on unload.
- The viewer cap lives in the bridge (`PgmSessionManager`), not in the helper.
- Nothing in the product reads the meeting program FrameBus; the output is off unless
  `meeting_output_configure` (`target: framebus`) switches it on.

## Plan
1. `live_stream/viewer_reap.h`: pure `viewerReapDue(connection, createdNs, connectionSinceNs, nowNs)`; ended at
   once, connecting 15 s after creation, disconnected 15 s after the disconnect. Publisher stamps
   `stateSinceNs` in the state callback and uses the rule.
2. `PgmSessionManager.releaseOldestDisconnected(helperSessions)`: at the cap the oldest session the helper
   reports as `disconnected` gives up its slot; both managers call it from the offer path (reconcile with
   `makeRoom`) and close the replaced viewer in the helper.
3. Pipeline: `followFramebusOutput` opens/closes the writer per tick from `framebus_running`; a failed open
   emits `{"type":"error","code":"framebus_open_failed"}` through `emitHelperEvent` and clears
   `framebus_running`.
4. Windows writer: `ERROR_ALREADY_EXISTS` after `CreateFileMappingA` fails the open.
5. Docs: `pgm-live-preview.md`, `meeting-helper-dev-setup.md`, `meeting-windows-performance.md`, status contract.

## Acceptance criteria
1. `viewer_reap_test`: a disconnected viewer created 60 s ago is kept 1 s and 9 s after the disconnect, closed
   after 15 s; the grace is longer than 8 s; connecting 15 s; ended at once; stamps after now never wrap.
   Fails with the old rule (10 s since creation).
2. `webrtc_loopback_test`: a connected viewer is not reaped; a viewer whose browser closed is reaped at once.
3. Jest: at the cap an offer replaces the oldest disconnected viewer (meeting and PGM manager) and the helper is
   asked to close it; connected/connecting viewers never give way; the periodic reconcile replaces nobody.
   Fails without the change.
4. `frame_pipeline_loop_test`: no FrameBus segment while the output is off, frames while on, gone after stop; a
   segment that cannot be created is reported exactly once as a helper error event, `framebus_running` is false
   again, the picture keeps running. Both fail on the previous loop.
5. `framebus_writer_test`: POSIX takes a held name over, Windows refuses it; a closed writer frees the name.
   The second open asks for a smaller segment than the held one, so on Windows only the existing-mapping check
   refuses it (a larger view already failed in `MapViewOfFile` before the change).
6. All repository checks pass (lint, protocol, bridge build, jest, release contracts, meeting-helper and
   pgm-helper ctest).

## Review
- Round: 2/3
- Verdict: PASS (after review round 2)
- Must-fix (open): none
- Fixed in round 2: the Windows branch of `framebus_writer_test` also passed on the old writer, because its
  second open asked for a larger segment and the old code failed in `MapViewOfFile`. It now asks for a smaller
  one, which the old code silently re-initialised.
- Notes (non-blocking): a tab that vanishes without a close keeps its slot until the ICE consent expires
  (30 s), as before; the Windows writer branch is compiled only by CI.
- Handoff to human (if any): device test of the live tile (reload, second device at the cap).

## Verification
- [x] Tests pass
- [x] Lint / type-check pass
- [ ] Browser-verified (if UI-affecting): not UI-affecting; no device test
- [x] Bug reproduced before the fix, gone after (reap rule, Jest replacement, loop FrameBus checks)
