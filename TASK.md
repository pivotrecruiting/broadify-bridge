# Task: The meeting camera is a connection the bridge keeps (`feature/meeting-camera-connection`)

## Raw request
Gabriel (2026-12-12): "okay kannst du kameras noch mit bauen?"; chosen: "Beides, klein zuerst". This is the
second half of the small part: the camera appears in the bridge's connection list (so the dot in the web app
can turn red when it is gone), and a camera that could not be opened again after a helper restart is tried
again instead of staying off.

Local commits only; nothing is pushed; no bridge, helper or camera is started.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `connection-stats`, `feature/meeting-camera-connection`, stacked on
  `fix/meeting-helper-keeps-restarting`
- Base branch: dev (20729e65 = v0.27.3-rc.32)
- Zones touched: `packages/protocol` (kind and target `meeting_camera`), new
  `services/meeting/meeting-camera-connection.ts`, `services/meeting/meeting-helper-manager.ts` (observation,
  camera replay retry), `services/connections/bridge-connections.ts`, tests, docs.
- Not touched: the native helper, the camera commands and their payloads, the meeting status, the web app.

## Plan
1. `MeetingCameraConnectionTracker`: turns what the manager already knows (helper lifecycle, restart timer,
   camera fields of the last status read, recorded camera calls) into a `ConnectionStateT`; remembers when a
   phase began; counts losses and returns; notifies on change. No timer, no call to the helper.
2. The manager observes at every status publish (2 s poll and forced publishes) and at the points where it
   changes something itself (camera call recorded or cleared, start, stop, exit, restart scheduled or begun).
   The camera fields are kept apart from the status read that other commands drop, so the entry does not
   flicker when, say, the keyer changes.
3. The replay of the camera calls after a helper restart reports whether it worked; a failed replay is
   scheduled again (2 s doubling to 30 s, jitter) until it works, the operator chooses another camera or
   stops it, or the helper is gone.
4. Registered in the connection list as `meeting_camera`, read-only.

## Acceptance criteria
1. Off without a wanted camera; connected when the helper reports the started camera as running; connecting
   with `camera_stalled` while the helper reopens it; waiting with attempt and next attempt after a helper
   crash and while a camera cannot be opened in a running helper; off after an operator stop.
2. `since` moves only with the phase; a repeated observation notifies nobody; a keyer change does not touch
   the entry; an operator stop is not counted as a drop.
3. A failed camera replay is retried after 2, 4, 8 s … until it works and then no more; a new camera call, a
   camera stop and a helper exit end the retries.
4. `connection_set_desired` for `meeting_camera` answers `connection_not_switchable`.
5. `npm run lint` and the bridge's jest suite pass; the existing manager tests pass unchanged.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking):
  - "A camera is wanted" is derived from the recorded camera calls, which the bridge already keeps for the
    replay after a crash. A camera started by anything else than the bridge's commands is not seen.
  - The retry covers the bridge's own failed replay only. A camera that is lost while the helper runs is
    reopened by the helper itself (stall recovery, reopen policy); the entry shows it as connecting.
  - An older web app ignores the unknown kind only if its parser does; the web branch of this work is not
    deployed anywhere yet and learns the kind in its own commit.
  - Not seen with a real helper or camera.
- Handoff to human (if any): device session: unplug the camera, kill the meeting helper, watch the dot.

## Verification
- [x] Tests pass: `npm run test:jest`: 265 suites, 3780 tests passed.
- [x] Lint pass: `npm run lint`: exit code 0. `tsc --noEmit -p apps/bridge` reports nothing in the touched
  production files.
- [x] New behaviour red before, green after: the tracker's 17 tests were written before the module existed.
  With the manager of the previous commit 9 of the 17 session tests failed (camera retry, every list entry
  case); with the change all pass.
- Not run: no bridge, helper or camera started.
