# Task: The camera comes back with the bridge (`feature/meeting-session-restore-on-start`)

## Raw request
Gabriel (2026-12-12), asked whether the camera should come back on its own after a bridge restart when it ran
before (the camera plan said no so far; mixer and output do it since ADR-0014): "Ja, wenn sie vorher lief".
The question named the consequence: the camera light can come on by itself after the bridge starts.

Local commits only; nothing is pushed; no bridge, helper or camera is started.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `connection-stats`, `feature/meeting-session-restore-on-start`, stacked on
  `feature/meeting-camera-connection`
- Base branch: dev (20729e65 = v0.27.3-rc.32)
- Zones touched: new `services/meeting/meeting-session-store.ts`, `services/meeting/meeting-helper-manager.ts`
  (persist, `restoreOnBoot`), `server.ts` (start hook), `services/command-router.ts` (capability), tests,
  docs (connection list, continuity contract, ADR-0013 and ADR-0014).
- Not touched: the native helper, command payloads, the web app.
- Changes an assumption of the camera plan (no session on disk, no return after a bridge restart); recorded
  in ADR-0013 with the date and the owner's decision.

## Plan
1. `MeetingSessionStore`: the image the manager already replays after a helper crash (start options, last
   camera calls, merged keyer config, virtual camera on) as a small JSON file under `<userData>/meeting/`.
   Serialized writes, strict schema on load, size limit, never throws.
2. The manager writes it while an engine session runs (start, camera call, camera stop, keyer, virtual
   camera). A stop by the operator removes it; the bridge's shutdown keeps it.
3. `restoreOnBoot()` from the server's start hook: a session with a camera on air is started with its
   options and replayed (keyer first, then camera, then virtual camera, as after a crash). A helper that
   does not start is tried again through the crash path. An engine without a camera is not started.
4. Capability `connects_on_start` lists `meeting_camera`.

## Acceptance criteria
1. The file holds start options, camera calls, keyer config and virtual camera, follows the operator's
   changes, is removed by an operator stop and kept through a shutdown; nothing is written before an engine
   start.
2. At the start a session with a camera is brought back with the same format and replayed; without a file,
   and for a session without a camera, nothing starts.
3. A helper that does not start is tried again and restored once it runs; an engine someone started
   meanwhile is left alone; nothing happens during a shutdown; the restore does not delete the file.
4. A file that is not a session of this bridge (no JSON, other version, unknown call, wrong types, too
   large) is ignored.
5. `npm run lint` and the bridge's jest suite pass; no test leaves a file outside its own temp directory.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking):
  - The camera light can come on by itself when the bridge starts (also with "start at login" on), if the
    camera ran when the bridge last ended and the operator did not stop the engine. That is the decision;
    the device session should show how it feels.
  - Screen sharing and recording are not restored (consent-like actions, one file per recording).
  - The camera calls are replayed as the web app sent them. Where they name the camera only by its list
    position, a reordered camera list after a reboot can pick another device; stage 3b of the camera plan
    (devices instead of list positions) removes that.
  - Three test files now mock the session store, so a manager under test never writes a real file.
  - Not seen on a device, not on Windows.
- Handoff to human (if any): device session: start the camera, quit the bridge, start it again without a
  browser, and see the camera (and the virtual camera) come back; then stop the engine, restart the bridge,
  and see that nothing starts.

## Verification
- [x] Tests pass: `npm run test:jest`: 266 suites, 3807 tests passed; no session file left in the temp
  directory afterwards.
- [x] Lint pass: `npm run lint`: exit code 0. `tsc --noEmit -p apps/bridge` reports nothing in the touched
  production files.
- [x] New behaviour red before, green after: with the manager of the previous commit 11 of the 13 new
  session tests failed (every write and every restore case); with the change all pass. The store's 14 tests
  came with the store.
- Not run: no bridge, helper or camera started.
