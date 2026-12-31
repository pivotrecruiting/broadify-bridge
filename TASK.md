# Task: Companion test data stays out of the app (`feature/companion-test-data-out`)

## Raw request
The owner (2026-12-31), after a licence check of the Companion feature: "go, nimm die testdatei raus".
The Satellite API conformance cases copied from Bitfocus Companion (MIT) for the codec tests were compiled into
`apps/bridge/dist` and shipped in the app (`Resources/bridge/dist/services/companion/companion-satellite-corpus.fixture.js`),
with the copyright line but without the MIT permission text. They are test data and have no place in the app.

## Context
- Customer / project: broadify bridge.
- Worktree / branch: `../broadify-bridge-worktrees/companion-test-data-out`, `feature/companion-test-data-out`.
- Base branch: `dev` (4d3a2d80).

## Plan
1. `apps/bridge/tsconfig.build.json` excludes `src/**/*.fixture.ts` beside `src/**/*.test.ts`. Only the codec test
   imports the fixture; jest compiles through `tsconfig.test.json`, so the tests keep it.
2. `NOTICES.md` says the cases are test data only and not part of the application.

## Acceptance criteria
1. A clean `npm run build:bridge` writes no `*fixture*` file into `apps/bridge/dist` (before the change: four).
2. The Companion tests (82) and the whole jest suite pass unchanged.
3. Lint passes.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking): a local build that reuses an old `apps/bridge/dist` still carries a stale fixture
  (`clean:app` does not clear it); release builds run on fresh CI checkouts.
  `tsc -p apps/bridge/tsconfig.json --noEmit` reports 175 errors, all in older test files and untouched by this change
  (that config is unchanged); none in Companion or the fixture.
- Handoff to human (if any): none

## Verification
- [x] Bug reproduced before the fix: clean build of dev 4d3a2d80 → `dist/services/companion/` 48 files, 4 of them
      `companion-satellite-corpus.fixture.*`.
- [x] After the fix: clean build → 44 files, `find apps/bridge/dist -name '*fixture*'` → 0.
- [x] `npx jest apps/bridge/src/services/companion --runInBand` → 6 suites, 82 tests passed.
- [x] `npm run test:jest` (full suite) → 276 suites, 4048 tests passed.
- [x] `npm run lint` → exit 0
- [ ] Browser-verified: not UI-affecting.
