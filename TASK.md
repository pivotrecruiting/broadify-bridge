# Task: The switch "Start Broadify Bridge when I log in" works on Windows (`fix/windows-launch-at-login`)

## Raw request
The owner installed the release candidate v0.27.3-rc.33 on Windows (2026-12-21): "The function 'Start Bridge when
I log in' cannot be activated." He asked for it to be fixed "properly, clean and sustainable".

## Cause (read from the code)
- `bridgeSetLaunchAtLogin` writes the login item with the args `["--hidden"]` (`src/electron/main.ts`), so the app
  starts in the background at login.
- Both handlers then read the state with `app.getLoginItemSettings()` and no options. On Windows, Electron compares
  the args of the Run entry with the args passed to `getLoginItemSettings` (default: none). The entry carries
  `--hidden`, so `openAtLogin` is false. Electron's own documentation: "If you provided `path` and `args` options to
  `app.setLoginItemSettings`, then you need to pass the same arguments here for `openAtLogin` to be set correctly."
- The switch shows what the system reports, so it jumps back to off. The entry is most likely written all the same,
  and the switch can never turn it off again.
- macOS ignores the args, which is why the switch works there.

## Context
- Worktree / branch: worktree `continuity`, `fix/windows-launch-at-login` from `origin/dev` e18299a9 (v0.27.3-rc.33).
- Desktop app only (Electron main process). No bridge server, no web app, no native helper.

## Plan
- One small module, `src/electron/services/launch-at-login.ts`, owns the args and reads and writes the setting.
  Writing and reading go through it with the same args, so they cannot drift apart again.
- On Windows, the state is `executableWillLaunchAtLogin`. It is true when the app is registered and its Run entry is
  not deactivated, so a start the operator switched off under Task Manager > Startup apps shows as off. Turning
  the switch on writes the entry with `enabled: true` (Electron's default), which approves it again.
- macOS keeps `openAtLogin`, as before.

## Acceptance criteria
- [x] On Windows, turning the switch on reports on; reading it afterwards reports on. Tested against a fake that
      behaves like Electron on Windows: it compares args, and has a Run entry that can be deactivated.
- [x] On Windows, a start deactivated in Task Manager reports off.
- [x] Turning it off reports off, on both platforms.
- [x] macOS behaves as before.
- [x] The test in `main.test.ts` for Windows fails without the fix, for this reason.
- [x] `npm run lint` without a finding, `npm run test:jest` green.

## Results (2026-12-21, on the working tree before the commit)
- `npx jest src/electron/main.test.ts` without the fix: the new Windows test fails with `enabled: false` after a
  successful set, which is the owner's symptom. With the fix it passes.
- `src/electron/services/launch-at-login.test.ts`: 6 tests. They run against fakes of Electron's Windows behaviour
  (args compared, Run entry that Task Manager can deactivate, write approves it again) and its macOS behaviour.
- `npm run lint`: exit 0.
- `npx tsc --project src/electron/tsconfig.json --noEmit`: exit 0.
- `npm run test:jest`: 270 suites, 3960 tests passed (rc.33: 269 / 3953).
- No existing test was edited to pass. `main.test.ts` now passes the arguments of `getLoginItemSettings` through to
  its mock, so a test can see them, and resets the mock of `setLoginItemSettings` before each test.

## Not verified
- Nothing seen on a Windows machine. The owner checks it with the next release candidate.
