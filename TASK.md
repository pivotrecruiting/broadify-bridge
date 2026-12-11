# Task: Count what a device connection does (`feature/connection-stats`)

## Raw request
Audit of the device connections (ATEM over IP and USB, vMix, TriCaster, RØDECaster, DeckLink/UltraStudio
output, program source), 2026-12-11: they feel unstable although real drops are rare, and nothing measures it.
Stage 0 of the approved plan: count per connection how often it dropped, how many attempts failed and how long
it took to come back, so the later stages can be judged by numbers instead of by feeling.

Local commits only; nothing is pushed; no bridge, helper or app is started; no device is opened.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `connection-stats`, `feature/connection-stats`
- Base branch: dev (20729e65 = v0.27.3-rc.32)
- Zones touched: `apps/bridge/src/services/shared`, `apps/bridge/src/services/engine-adapter.ts`,
  `apps/bridge/src/routes/engine.ts`, `apps/bridge/src/services/command-router.ts`, docs
  (`docs/bridge/features/engine-connection-lifecycle.md`).
- Not touched: adapters, native helpers, SDKs, the relay, the protocol package, the web app.

## Plan
1. `services/shared/connection-stats.ts`: a pure counter for one connection. It is told "connected or not"
   (with "the operator asked for this close") and "an attempt failed". It counts connects, drops (a loss nobody
   asked for), recoveries, failed attempts, and keeps the time of the last drop, how long the last and the
   longest recovery took, and since when it is down. It returns a `drop` / `recovery` event for the caller to
   log. No timers, no I/O; the clock is injected.
2. `EngineAdapterService` owns one instance. Every state it broadcasts is observed; `disconnect()` marks its
   own close as asked for; a failed `openSession` counts as a failed attempt. One log line per drop (warn) and
   per recovery (info). `getConnectionStats()` returns the snapshot.
3. `GET /engine/status` and the relay command `engine_get_status` return the snapshot as an additional `stats`
   field next to `state`. Nothing existing changes or moves.
4. Docs: a short section in `engine-connection-lifecycle.md`.

## Acceptance criteria
1. A drop is counted only when a connected engine stops being connected without `disconnect()`; a manual
   disconnect counts no drop.
2. A drop followed by `connected` counts one recovery with its duration; several failed attempts in between
   are counted and reported with the recovery.
3. A connection that never came up counts failed attempts but no drop and no recovery.
4. `GET /engine/status` and `engine_get_status` carry `stats`; every field they returned before is unchanged.
5. One warn line per drop and one info line per recovery; no secrets in them.
6. The existing engine tests pass; the two suites that mock the engine service only gain the new method in
   their mock.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking):
  - An attempt that a disconnect superseded still counts as a failed attempt. The next package
    (`fix/engine-reconnect-honest-status`) tells the two apart.
  - `get_status` (polled every 5 s per tab) does not carry the counters; only the two engine status reads do.
  - Nothing shows the counters in the web app yet.
- Handoff to human (if any): none

## Verification
- [x] Tests pass: `npx jest apps/bridge/src/services/engine-adapter.test.ts
  apps/bridge/src/routes/engine.integration.test.ts apps/bridge/src/services/command-router.test.ts
  apps/bridge/src/services/shared --runInBand`: 11 suites, 212 tests passed
- [x] Lint / type-check pass: `npx eslint` on the eight changed files: clean; `npx tsc -p tsconfig.build.json
  --noEmit` in `apps/bridge`: no errors
- [ ] Browser-verified (if UI-affecting): not UI-affecting
- [ ] Bug reproduced before the fix, gone after: not a bug fix
- Not run: no bridge started, no device opened.
