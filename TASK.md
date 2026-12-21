# Task: Windows live program in the RC channel (`feature/windows-live-program-rc`)

## Raw request
The owner tested v0.27.3-rc.33 on Windows (2026-12-21). The live program window said "not available on this
operating system". He asked to switch the Windows live program on "properly, clean and sustainable". To the
proposed throw-away test installer with a hand-written `.env` he answered: "I don't get it. Normally always cut an
RC."

## Context
- Worktree / branch: worktree `continuity`, `feature/windows-live-program-rc` from `origin/dev` e18299a9.
- The Windows live program (ADR-0009, D0-D10) is built on dev, behind a build switch and a run-time switch, both off
  in every release.
- The RC channel is internal (customers install stable builds), so it is the place for the device test.
- Decision recorded as ADR-0015 (successor of ADR-0009, point 8, for RC builds).

## Plan
- `release.yml`: in the step that resolves the channel, set `BROADIFY_PGM_WINDOWS=1` through `$GITHUB_ENV` for the
  rest of the Windows job of an RC tag. Stable builds never.
- Bridge (`pgm-env.ts`): on Windows without `BRIDGE_PGM_WINDOWS`, the channel decides; `BROADIFY_UPDATER_CHANNEL=rc`
  means on.
  - The channel is release-managed in the packaged `.env` and wins over `userData/.env` at every start, so the seed
    copy of the packaged `.env` cannot pin it.
  - `0/false/off/no` switches it off on one machine.
- Contract tests:
  - allow exactly that one form in `release.yml`;
  - flag any other form, place, or the stable channel;
  - pin that the bridge reads the channel, still never the build switch.
- Docs: ADR-0015, ADR index, ADR-0009 status, `pgm-live-preview-windows.md`.

## Acceptance criteria
- [x] Windows: RC channel on, stable channel and dev run off, explicit switch wins either way (pgm-env tests).
- [x] `release.yml` carries the switch only in the RC form, in the channel step, as the second step.
- [x] The release contracts pass without the switch (stable builds, PR CI) and with it as an RC Windows build sees it.
- [x] The RC form for the stable channel, without the guard, or in the job env fails the contract.
- [x] `npm run lint` without a finding, `npm run test:jest` green.

## Results (2026-12-21, on the working tree before the commit)
- `pgm-env.test.ts` before the change: the new RC test failed (off for `BROADIFY_UPDATER_CHANNEL=rc`). After: all
  10 pass.
- `pgm-helper-windows-release-contract.test.cjs` before the `release.yml` change: the new placement test failed. After:
  it passes.
- Two other contract tests pinned "release.yml never sets the switch" and were changed to the RC rule, with reason
  (ADR-0015):
  - "no npm script switches the live program on, and release.yml only for RC builds";
  - "the release workflows ... set it only for RC builds".

  The web app URL contract ran the channel step with `set -u` and found `RUNNER_OS` unset. The step now reads
  `${RUNNER_OS:-}`.
- `npm run test:release-contracts`: 144 of 144 without the switch. With
  `BROADIFY_PGM_WINDOWS=1 GITHUB_ACTIONS=true GITHUB_REF_NAME=v0.27.3-rc.34`: 144 of 144.
- `npm run lint`: exit 0. `npm run test:jest`: 269 suites, 3956 tests passed.

## Not verified
- No Windows release build with the switch has run in `release.yml` yet.
- The same chain runs once in the test workflow on `test-release/pgm-windows` (run 50833703479) before the RC is cut.
- Nothing seen on a Windows machine; that is the device session with the RC.

## Later merges into this branch
- 2026-12-21: `origin/dev` 7824f03b (PR #335, `fix/windows-launch-at-login`). Git reported one overlap, this file
  (kept this branch's); no source file conflicted. That task's record is in PR #335.
