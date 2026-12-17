# Task: The virtual camera as an entry of the connection list (`feature/meeting-virtual-camera-connection`)

## Raw request
Product owner, 2026-12-17: on the redesigned connections page the row "Virtual camera" said "not active" and it
was unclear when it becomes active; its status followed a switch in the scene, not the real state. Agreed: the
bridge reports the real state of the virtual camera as an entry of its connection list, and the web app switches it
from the connections page. This branch is the bridge part.

## Context
- Worktree / branch: worktree `connection-stats`, `feature/meeting-virtual-camera-connection`, stacked on
  `feature/meeting-session-restore-on-start` (70955584). Local commits only; nothing is pushed; no bridge, helper or
  app was started.
- Built on what is there: the manager already knows whether the virtual camera is armed
  (`shouldRestoreVirtualCamera`: set by the engine start's background arm and by `meeting_output_configure`, carried
  by the session on disk) and reads its status with every status read (`client.virtualCameraStatus()`). Nothing new
  is asked of the helper.

## Plan
- Protocol: connection kind `virtual_camera`, target `{ kind: "virtual_camera" }`.
- `DerivedConnectionTracker` (`services/connections/`): the mechanics the camera's tracker had (times, kept error,
  counters, change detection), shared. The camera's tracker is ported onto it without a change of behaviour.
- `meeting-virtual-camera-connection.ts`: reads the status of both platforms (`readVirtualCameraReadiness`), derives
  the phase, read-only entry (`connection_not_switchable`: it is switched with `meeting_output_configure`).
- Manager: observes the virtual camera wherever it observes the camera, and when it is armed or disarmed.
- Capability `connects_on_start` names `virtual_camera`.

## Acceptance criteria
- [x] The list carries `virtual_camera`: off while not armed; connected when armed, the helper runs and the status
      says the system offers it; connecting with the helper's code and text while the system does not offer it;
      waiting with the next attempt while the crashed helper is restarted.
- [x] Armed from the saved session at a bridge start: desired again.
- [x] The camera's entry behaves as before (its 17 tests unchanged and green).
- [x] `npm run lint` clean, `npm run test:jest` green.

## Verification (2026-12-17)
- `npm run lint`: exit 0.
- `npm run test:jest`: 267 suites, 3827 tests passed (base: 266 suites, 3807). The one failure on the first full
  run was the pinned capability block, updated on purpose.
- New: `meeting-virtual-camera-connection.test.ts` (14 tests), 6 tests in `meeting-helper-manager.session.test.ts`
  ("the virtual camera in the connection list") and one more assertion in the restore test.
- Before: with the call that moves the virtual camera's entry removed from the manager, 6 tests fail (5 of the new
  ones and the restore test); restored afterwards.
- No native file changed; `npm run test:meeting-helper-native` was not run.

## Not verified
- Nothing was seen on a device. Whether the macOS status really flips to `running: true` once the extension is
  approved, and what it says on a machine where it never was installed, is taken from `vcam-helper.ts`.
- Windows: `output.vcam.status` is read as documented (`active`, `supported`, `last_error`); not run.
- An arm in the background that fails leaves the entry `off` (no reason in the list); only the explicit start
  through `meeting_output_configure` marks it as wanted when the helper answers with guidance.
