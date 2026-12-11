# Task: The bridge service runs while the app runs (`feature/bridge-service-autostart`)

## Raw request
ADR-0014, stage 6, and the product owner's decision of 2026-12-11: "the service starts with the app and
restarts after a crash; a switch 'start at login', off by default". Until now the bridge service started only
after a click on "Start" (audit finding A1), and an exit nobody asked for left every device offline until
someone clicked again (finding B8: the bridge ends itself on any unhandled rejection, and the desktop app only
logged the exit).

Local commits only; nothing is pushed; no bridge, helper or app is started; no device is opened.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `connection-stats`, `feature/bridge-service-autostart`, stacked on
  `feature/connect-on-start`
- Base branch: dev (20729e65 = v0.27.3-rc.32)
- Zones touched: desktop main (`src/electron/main.ts`, `src/electron/services`), preload and IPC types,
  renderer UI (`src/ui`), docs (`docs/desktop`, ADR stage table). The bridge server is not touched.

## Plan
1. `bridge-restart-policy.ts`: pure. 1 s doubling to 30 s without an end; a run of 60 s resets it.
2. `bridge-start-config-store.ts`: the operator's last start config (host, port, network binding) in
   `<userData>/bridge-start-config.json`, validated on load and save.
3. `bridge-service-controller.ts`: the service is wanted from a start (operator or launch) until a stop by the
   operator or the shutdown. While wanted, an unexpected exit is answered with a restart.
4. `BridgeProcessManager.setExitListener` reports every exit with `expected`; a late exit of an older process
   no longer clears the reference to a newer one.
5. `main.ts`: the body of the `bridgeStart` handler becomes `startBridgeService(config, origin)`. The handler,
   the start at launch and the restart go through the controller; `bridgeStop` stops through it; shutdown and
   update install tell it first. The web app opens only for a start the operator caused.
6. Start at login: IPC `bridgeGetLaunchAtLogin` / `bridgeSetLaunchAtLogin`, a switch in the window (installed
   app only), and staying in the background when launched that way.
7. Docs: desktop bridge integration, preload IPC, ADR stage table.

## Acceptance criteria
1. After one start by the operator, the next launch of the app starts the service by itself with the same
   host, port and network binding; before that, or without accepted terms or a bridge name, it does not.
2. An exit nobody asked for is followed by a restart after 1 s; failing restarts continue with a growing wait
   up to 30 s, without an end; a run of 60 s resets the wait.
3. A stop by the operator, the app shutdown and the update install are followed by no restart.
4. An exit during a start is not answered with a second, parallel start.
5. No browser opens for a restart after a crash or for a launch at login; it opens as before for a start by
   the operator and for a launch by the operator.
6. The switch shows what the system reports, is off by default, hidden in a development run, and changing it
   calls `setLoginItemSettings` with `--hidden`.
7. All tests pass.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking):
  - Not run in a real app: nothing here was observed in a started Electron app, on macOS or Windows. The
    login item (`wasOpenedAtLogin` on macOS, `--hidden` on Windows), hiding the window and the restart after a
    real crash need a session with the installed test build.
  - "Stop Server" lasts until the next launch of the app. An operator who never wants the service has to quit
    the app; there is no "do not start by itself" switch.
  - A service that crashes at every start is restarted every 30 s without an end. The window shows it as not
    running between the attempts; there is no own "restarting" display yet.
  - The saved port is the one the service really got. If the wished port was busy once, the next launch asks
    for the fallback port.
  - UI text is English, as the rest of the window.
- Handoff to human (if any): a session with a test build before this ships.

## Verification
- [x] Tests pass: `npm run test:jest`: 257 suites, 3625 tests passed
- [x] Lint / type-check pass: `npm run lint`: clean; `npx tsc --project src/electron/tsconfig.json --noEmit`
  and `npx tsc -p tsconfig.app.json --noEmit`: no errors
- [ ] Browser-verified (if UI-affecting): not run; the switch was not seen in a window
- [ ] Bug reproduced before the fix, gone after: A1 and B8 are missing behaviour; the new tests pin it
- Not run: no app started, no login item registered, no bridge process started or killed.
