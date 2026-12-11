# Task: The graphics output is a connection the bridge keeps up (`feature/output-connection`)

## Raw request
ADR-0014, stages 4 and 5 for the Studio graphics output (DeckLink / UltraStudio, display), and the product
owner's goal "as stable and as automatic as Companion". Until now:

- The saved output was applied only when a web app sent `mode_activate`, which depended on a visible tab and
  on the buttons of the selected session.
- The recovery made six attempts and then only reacted to "device added". An output whose device was there
  but held by another application stayed down until the operator configured it again.
- Every recovery attempt was loud: the status flipped to `configuring` and back to `error`, and each failure
  published `graphics_error`.
- Nothing listed the output as a connection.

Local commits only; nothing is pushed; no bridge, helper or app is started; no device is opened.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `connection-stats`, `feature/output-connection`, stacked on
  `fix/output-recovery-keeps-saved-config`
- Base branch: dev (20729e65 = v0.27.3-rc.32)
- Zones touched: `apps/bridge/src/services/graphics` (supervisor, manager, new connection entry),
  `apps/bridge/src/services/connections` (supervisor: `adopt`, `recover`; registration), command router
  (capability), `server.ts`, docs.
- Not touched: the output adapters, the native helpers, the renderer, the transition service, the validation
  of ports and formats, the meeting graphics planes (their managers get the same supervisor class, as before,
  but are not registered as connections and restore nothing at start).

## Plan
1. `ConnectionSupervisor`: `adopt(config)` (a session opened outside is desired and connected) and
   `recover(config, error)` (desired, not connected, first attempt after the first wait).
2. `GraphicsOutputSupervisor` on top of it, with the interface the manager already uses (`start`, `cancel`,
   `reset`, `getState`) plus `adopt`, `shutdown`, `getConnectionSnapshot`. Backoff 2 s to 60 s without an end;
   an attempt only while every target port is in the device cache; a device that appears wakes it.
3. Manager: the supervisor's apply is quiet (no `configuring`, no `graphics_error`; the reason as one status
   when it changes). A manual configure of an output on a device is adopted. `restoreOutputOnStart()`: the
   same apply as on `mode_activate` when the device is there; without the device no attempt, no event, and
   the supervisor waits for it. A saved stub needs no device and is applied right away, so the bridge needs
   `mode_activate` for nothing any more.
4. `createGraphicsOutputConnection`: the output in the connection list (read-only).
5. `startServer()` restores the output; the capability lists `graphics_output`.

## Acceptance criteria
1. A bridge that starts with a saved output on a device restores it without any command; without the device it
   publishes nothing and attempts nothing until the device is in the device cache.
2. After a helper exit the output is brought back; with the device present and the helper failing, attempts go
   on without an end, publish no `graphics_error`, and the output returns once the helper starts again.
3. While the device is absent no attempt is made and one `output_recovery_scheduled` is published in total.
4. A device that appears triggers an attempt at once; a device that is not the target does not.
5. A manual configure of an output on a device makes it desired; a stub does not; a manual configure and the
   shutdown end a running recovery.
6. `mode_activate` after the restore at start starts nothing a second time.
7. `connections_get` lists `graphics_output` with desired, phase, target ports, attempt, next attempt and the
   reason; `connection_set_desired` for it answers `connection_not_switchable`.
8. All bridge tests pass.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking):
  - Not seen on a device. Every attempt on a device that is present runs the atomic output transition (renderer
    session, helper start). How a DeckLink helper behaves when another application holds the device, how long
    an attempt takes there, and whether the 60 s cadence is right, need the session with the UltraStudio.
  - Consequence for operators (ADR-0014): whoever configured an output gets it back at every bridge start as
    soon as the device is connected, also on a day with meetings only, until they reset it once.
  - The reason `output_recovery_waiting_for_device` of the previous stage is gone again: there is no "attempts
    used up" any more. `output_recovery_scheduled` now also covers the wait for a device.
  - The entry is read-only. An output that is "off but remembered" (as the engine has it) would need the last
    real config to be kept beside a reset; not built.
  - Changed tests: the supervisor's suite is rewritten for the new behaviour (15 tests); one manager test
    expects the exit's reason to be handed to the supervisor.
- Handoff to human (if any): the device session for the output.

## Verification
- [x] Tests pass: `npx jest apps/bridge/src --runInBand`: 210 suites, 3121 tests passed
- [x] Lint / type-check pass: `npx eslint` on the changed folders and files: clean; `npx tsc -p
  tsconfig.build.json --noEmit` in `apps/bridge`: no errors
- [ ] Browser-verified (if UI-affecting): not UI-affecting
- [x] Bug reproduced before the fix, gone after: with the new manager and the old supervisor expectations, six
  tests failed for the replaced behaviour (give up after six attempts, loud attempts); the rewritten and new
  tests pin the new behaviour
- Not run: no bridge started, no device opened.
