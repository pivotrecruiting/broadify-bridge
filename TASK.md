# Task: The DeckLink device watch survives a long run; the output recovery says when it waits (`fix/graphics-output-keeps-recovering`)

## Raw request
Audit of the device connections, 2026-12-11, findings B4, B5 and B7 (graphics output on DeckLink /
UltraStudio):

- B4: the output recovery makes six attempts and then only reacts to "device added". It still publishes
  `output_recovery_scheduled` although nothing is scheduled.
- B5: the DeckLink device watch restarts its helper at most eight times per bridge run. After the eighth exit
  hot-plug detection is gone for good, and with it the only thing that wakes the output recovery.
- B7: a removed device is not evaluated.

The approved plan asked for "keep trying slowly (every 60 s) after the six attempts". That part is NOT built
here, on purpose; see "Scope decision".

Local commits only; nothing is pushed; no bridge, helper or app is started; no device is opened.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `connection-stats`, `fix/graphics-output-keeps-recovering`, stacked on
  `fix/engine-adapters-liveness` (second chain, cut from dev)
- Base branch: dev (20729e65 = v0.27.3-rc.32)
- Zones touched: `apps/bridge/src/modules/decklink/decklink-helper.ts` (the watch wrapper, not the native
  helper), `apps/bridge/src/services/graphics/graphics-output-supervisor.ts`, their tests,
  `docs/bridge/features/output-config.md`.
- Not touched: the native DeckLink helper, the SDK, the output adapters, the renderer, the transition service.

## Scope decision
An output recovery attempt is not a cheap probe. `applyOutputConfig` runs the atomic transition
(`graphics-output-transition-service.ts`): it reconfigures the renderer session, stops the previous adapter,
and on failure rolls back by configuring renderer and previous adapter again; a failed rollback clears the
persisted output config. Every failed attempt also sets the status to `configuring`, then `error`, and
publishes `graphics_error`. Repeating that every 60 s without an end would flip the status once a minute and
repeat the renderer reconfiguration on a path that works today, and none of it can be checked without a
device. So the endless slow retry stays out until it can be built as a quiet probe and tested on an
UltraStudio. What is built is what makes the existing design ("wait for the device") reliable and honest.

## Plan
1. Tests first, failing on the old code: twelve watch-helper exits, each after ten minutes of normal
   watching, are all restarted; once no attempt is scheduled the supervisor publishes
   `output_recovery_waiting_for_device`.
2. DeckLink watch: a helper that ran at least `WATCH_STABLE_RUN_MS` (60 s) gets a fresh restart budget on its
   next exit. Eight quick exits in a row still end the watch (a helper that cannot run is not respawned for
   ever; the existing test stays).
3. Output supervisor: when the scheduler has no attempt left, publish `output_recovery_waiting_for_device`
   instead of `output_recovery_scheduled`.
4. Docs: `output-config.md`.

## Acceptance criteria
1. A watch helper that exits after a stable run is restarted with the first backoff step, however often that
   happened before in this bridge run.
2. Eight exits in a row without a stable run still end the watch with the existing error line.
3. With attempts left, a failed recovery attempt publishes `output_recovery_scheduled`; with none left it
   publishes `output_recovery_waiting_for_device` once, and `nextRetryAt` is null.
4. A reappearing target device still triggers an immediate attempt.
5. All bridge tests pass.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking):
  - Not built: the slow retry without an end (B4), see "Scope decision". Without it an output whose device is
    present but busy (for example an UltraStudio held by another application) still stops after six attempts
    until the device reappears or the operator configures the output again.
  - Not built: evaluating a removed device (B7).
  - To check with a device, not verified here: whether a failed recovery attempt after `helper_exit` ends in a
    failed rollback and thereby clears the persisted output config (`graphics-output-transition-service.ts`,
    `rollback`). Read from the code only.
  - `output_recovery_waiting_for_device` is a new `reason` of `graphics_status`. The web app does not read the
    recovery reasons.
- Handoff to human (if any): the decision whether the quiet output probe is built, with a device session.

## Verification
- [x] Tests pass: `npx jest apps/bridge/src --runInBand`: 206 suites, 2988 tests passed
- [x] Lint / type-check pass: `npx eslint` on the four changed `.ts` files: clean; `npx tsc -p
  tsconfig.build.json --noEmit` in `apps/bridge`: no errors
- [ ] Browser-verified (if UI-affecting): not UI-affecting
- [x] Bug reproduced before the fix, gone after: the two new tests failed on the old production code and pass
  now
- Not run: no bridge started, no DeckLink or UltraStudio opened, the native helper not started.
