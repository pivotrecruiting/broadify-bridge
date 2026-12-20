# Task: Connections, camera stage 3 and the live program fix to dev (`feature/dev-bundle-connections-camera`)

## Raw request
The owner asked to merge the local work to dev and to cut a release candidate from it (2026-12-20), and chose
"everything" over "only the live program fix". This branch is the local integration branch
`integration/connections-camera` plus one test commit, so it goes to dev as one pull request:

- the connection chain (ADR-0014, the bridge owns the connections), up to `feature/meeting-session-restore-on-start`,
  and `feature/meeting-virtual-camera-connection`;
- the camera chain, stage 3 of the camera cleanup plan: `feature/camera-shared-set-logic` (3c),
  `feature/camera-device-keys` (3b), `feature/camera-open-nonblocking` (3d);
- `fix/pgm-uvc-frame-duration` (the live program helper does not crash on an NTSC frame rate);
- the web payload cases of the web app that goes to dev at the same time (`web-meeting-command-payloads.json`).

## Bundle checks (2026-12-20, on 7cbf77bb)
- `npm run lint`: exit 0.
- `npm run test:jest`: 269 suites, 3953 tests passed.
- `npm run test:release-contracts`: 143 passed, 0 failed.
- `npm run test:pgm-helper-native`: 25 of 25 passed.
- `npm run test:meeting-helper-native`: 86 of 86 passed.
- The new web payload cases pass the handler's validation (90 cases in the file).
- Not verified: nothing of the bundle was seen on a device beyond a short session (bridge link and a built-in
  camera); the release candidate cut from it is the device test.

## Former raw request of `integration/connections-camera`
Local integration branch. It joins the two
local chains that were built side by side from dev 20729e65 (v0.27.3-rc.32), so that they can be checked and
seen on a device together:

- the camera chain, stage 3 of the camera cleanup plan: `feature/camera-shared-set-logic` (3c),
  `feature/camera-device-keys` (3b), `feature/camera-open-nonblocking` (3d);
- the connection chain (ADR-0014), up to `feature/meeting-session-restore-on-start`.

## Context
- Worktree / branch: worktree `continuity`, `integration/connections-camera`
- Built as: `feature/camera-open-nonblocking` with `feature/meeting-session-restore-on-start` merged in.
- The cut and the order of the pull requests are decided after the device session. Whichever chain goes to
  dev second takes the resolution below.

## What overlapped
Git reported two files: this file and `apps/bridge/src/services/meeting/meeting-helper-manager.ts`.

Both chains changed the record of the camera calls that is replayed into a helper:

- Camera chain (3d): every recorded call keeps its place in the order the calls were asked for
  (`{ options, asked }`), `noteCameraCall` and `noteCameraStopped` take that place, `noteCameraSetProgram`
  is new.
- Connection chain: a change of the record ends a pending retry of the camera replay, tells the connection
  list and writes the session to disk; the replay moved into `replayCameraCalls` with a retry; the record is
  written to and read from the session file.

Resolution:

- The record keeps the form of the camera chain. `noteCameraCall` (when it records) and `noteCameraStopped`
  end with one new private step, `cameraRecordChanged()`: end the retry, tell the connection list, write the
  session. A call that is refused because a newer one is recorded changes nothing and triggers nothing.
- `replayCameraCalls`, `buildSession` and `resolveCameraTarget` read `options` of an entry.
- The session file keeps its format (the calls without their places). `restoreOnBoot` gives the calls it
  reads their places in replay order, before anything asked for in the new run.
- `restoreRuntimeConfig` replays through `replayCameraCalls` and schedules the retry, as in the connection
  chain.

## Acceptance criteria
- [x] `npm run lint` without a finding.
- [x] `npm run test:jest` green; no test of either chain is edited to make it pass, or the edit is named
      here with its reason.
- [x] `npm run test:meeting-helper-native` green (the native sources are those of the camera chain).
- [x] `npm run test:release-contracts` green.

## Results (2026-12-14, on the merged tree before the commit)
- `npm run lint`: exit 0.
- `npm run test:jest`: 268 suites, 3926 tests passed.
- `npm run test:release-contracts`: 143 passed, 0 failed.
- `npm run test:meeting-helper-native`: 86 of 86 passed, 155.83 s.
- `npm run build:protocol`: the tracked `packages/protocol/dist/index.d.ts` is unchanged by a fresh build.
- No existing test of either chain was edited. Four tests were added to
  `meeting-helper-manager.session.test.ts` ("follows the order the camera calls were asked in"): the session
  holds the program camera a set answered with; a call that a newer one outranks writes nothing; a camera
  asked for after a stop stays when the stop answers last; a restored session is older than anything asked
  for in the new run.
- The new tests can fail, shown by three temporary changes of the manager, each restored: without the
  record-changed step in `noteCameraCall` 5 tests fail (3 of the new ones, plus the retry and the
  connection-list test of the connection chain); restored calls with the highest place: the restore test
  fails; a stop that clears everything: the stop test fails.

## Later merges into this branch
- 2026-12-17: `feature/meeting-virtual-camera-connection` (b812643d, the virtual camera as an entry of the connection
  list). Git reported one overlap, this file; no source file conflicted. Checks after the merge: see the merge commit.
- 2026-12-20: `fix/pgm-uvc-frame-duration` (3919f9a9). Git reported one overlap, this file (kept this branch's).

## Not verified
- Nothing was seen on a device, in the running app or in a browser.
