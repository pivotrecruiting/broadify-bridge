# Task: Connection state model and ADR-0014 (`feature/connection-state-model`)

## Raw request
Product owner, 2026-12-11, after the audit of the device connections: do not test the intermediate state of
stage 1, build it properly, "clean and at Companion level". His decisions: the web app becomes display and
remote control of the bridge's connections; the bridge service starts with the app, restarts after a crash,
with a switch "start at login"; the relay is changed on dev first and goes to production only after his test;
several switchers at once are prepared, not enabled.

This branch lays the foundation: the decision (ADR-0014) and the contract (`ConnectionStateT` and neighbours
in the protocol package). No behaviour changes.

Local commits only; nothing is pushed; no bridge, helper or app is started; no device is opened.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `connection-stats`, `feature/connection-state-model`, stacked on
  `fix/pgm-source-reacquire`. The six stage-1 branches form one line now (the second chain was moved on top of
  the first; its code tree is the one all tests ran on).
- Base branch: dev (20729e65 = v0.27.3-rc.32)
- Zones touched: `packages/protocol` (types only, `dist` rebuilt), `docs/bridge/architecture/adr`.

## Plan
1. ADR-0014 "Die Bridge besitzt die Verbindungen": context from the audit, the seven decisions, consequences,
   rejected alternatives, stages.
2. Protocol: `ConnectionKindT`, `ConnectionPhaseT` (`connected`, `connecting`, `waiting`, `off`),
   `ConnectionTargetT`, `ConnectionErrorT`, `ConnectionStatsT`, `ConnectionStateT`, `ConnectionsStatusT`,
   `ConnectionSetDesiredPayloadT`, `ConnectionsCapabilitiesT`. snake_case wire keys.

## Acceptance criteria
1. The protocol package builds; `dist/index.d.ts` carries the new types.
2. The state separates `desired` from `phase`; an error is information (`last_error`), not a phase.
3. The ADR is listed in the ADR index.
4. Nothing else changes: all bridge tests pass unchanged.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking):
  - The `TASK.md` of the three branches that were moved on top of the first chain still say "cut from dev".
    They are stacked on `fix/engine-never-give-up` now.
- Handoff to human (if any): none

## Verification
- [x] Tests pass: `npm run test:jest`: see the commit after this file for the numbers of the branch tip
- [x] Lint / type-check pass: `npm run build:protocol` clean; `npx tsc -p tsconfig.build.json --noEmit` in
  `apps/bridge`: no errors
- [ ] Browser-verified (if UI-affecting): not UI-affecting
- [ ] Bug reproduced before the fix, gone after: not a bug fix
