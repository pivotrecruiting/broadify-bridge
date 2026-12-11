# Task: A failed output recovery no longer deletes the saved output config (`fix/output-recovery-keeps-saved-config`)

## Raw request
Audit of the device connections, 2026-12-11, and the product owner's complaint that after a bridge start
"everything has to be connected by hand again". The audit left one suspicion about the graphics output open
(read from the code, not verified): a recovery attempt that fails may delete the saved output config.

Verified now, with a test through the real manager, supervisor and transition service: it does.

- The output's device (UltraStudio, DeckLink) is unplugged while the bridge runs. The output helper exits; the
  supervisor starts a recovery with the same config, 2 s later.
- The attempt fails (no device). The transition service "rolls back" by configuring the previous adapter with
  the previous config. That adapter is the one that just died; starting it fails for the same reason.
- A failed rollback clears the persisted output config.

So two seconds after the unplug the config was gone from disk. In the same bridge run a replug still brought
the output back (the supervisor holds the config in memory) and saved it again. But a bridge that was
restarted before that, or stopped in the evening with the device already packed away, had nothing to restore.

Local commits only; nothing is pushed; no bridge, helper or app is started; no device is opened.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `connection-stats`, `fix/output-recovery-keeps-saved-config`, stacked on
  `feature/connections-in-status`
- Base branch: dev (20729e65 = v0.27.3-rc.32)
- Zones touched: `apps/bridge/src/services/graphics/graphics-output-transition-service.ts`,
  `graphics-manager.ts` (one call), tests, `docs/bridge/features/output-config.md`.
- Not touched: the output adapters, the native helpers, the renderer, the supervisor's schedule.

## Plan
1. Tests first, failing on the old code: at the transition service (the saved config is not cleared, the dead
   adapter is not started again, no `rollback_failed`), and through the manager with the real supervisor.
2. `runAtomicTransition(config, { recovery })`. A recovery that fails stops the new adapter, restores FrameBus
   env and renderer config, does not configure the previous adapter and never clears the persisted config.
3. `applyOutputConfig` passes `recovery` for `source: "supervisor"`.
4. A config the operator applies keeps the rollback and the clear after a failed rollback as they were.

## Acceptance criteria
1. After the device of the configured output is gone and recovery attempts fail, `outputConfigStore.clear()`
   is not called, and the config stays pending in the status.
2. A failed recovery attempt does not call `configure` on the previous adapter.
3. When the device is back, a recovery attempt takes the output over and persists the config as before.
4. A failed transition the operator started behaves as before, including the clear after a failed rollback.
5. All bridge tests pass.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking):
  - Proven with fakes of the adapter ("configure fails while the device is gone"), not with an UltraStudio.
    That the real DeckLink helper fails to start without its device follows from its arguments
    (`--playback --device <id>`); the exact failure (exit or ready timeout) was not observed.
  - The clear after a failed rollback of an operator's own transition is left as it was. Whether deleting the
    previous, working config is right there too is a separate question.
  - The supervisor still stops after six attempts and waits for the device to reappear.
- Handoff to human (if any): none

## Verification
- [x] Tests pass: `npx jest apps/bridge/src --runInBand`: 209 suites, 3088 tests passed
- [x] Lint / type-check pass: `npx eslint` on the four changed files: clean; `npx tsc -p tsconfig.build.json
  --noEmit` in `apps/bridge`: no errors
- [ ] Browser-verified (if UI-affecting): not UI-affecting
- [x] Bug reproduced before the fix, gone after: with the transition service of the previous commit the manager
  test counts 3 calls of `outputConfigStore.clear()` in the 17 s after the unplug; with the fix 0. Three of the
  five new transition tests fail on the old code.
- Not run: no bridge started, no device opened.
