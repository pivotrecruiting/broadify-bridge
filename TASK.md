# Task: A connection that does not last is retried with a growing wait (`fix/supervisor-flap-backoff`)

## Raw request
ADR-0014: one supervisor for all connection kinds that never gives up. Found while preparing the program source
for it: the supervisor started its waits from the shortest again after every connect. A device that throws the
bridge out right after each connect (a mixer whose connection limit is reached, a loose cable), or a helper
that exits right after each start, was therefore opened again every second (output: every two seconds) without
an end. Before the supervisor never gave up, the old limits (5 or 6 attempts) had bounded that.

Local commits only; nothing is pushed; no bridge, helper or app is started; no device is opened.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `connection-stats`, `fix/supervisor-flap-backoff`, stacked on
  `feature/output-connection`
- Base branch: dev (20729e65 = v0.27.3-rc.32)
- Zones touched: `apps/bridge/src/services/connections` (supervisor), `engine-adapter.ts` and
  `graphics/graphics-output-supervisor.ts` (one option each), ADR-0014.
- Not touched: adapters, helpers, SDKs, protocol.

## Plan
1. `ConnectionSupervisor`: option `stableAfterMs`. The backoff is no longer reset at a connect but when a
   session ends, and only if that session lasted at least `stableAfterMs`. A session that recovers by itself
   (`sessionImpaired`) is judged at the moment it was impaired. A new connect, an adopt and a disconnect start
   fresh as before. Without the option nothing changes.
2. Mixer: `STABLE_SESSION_MS = 10_000`. Output: `OUTPUT_STABLE_SESSION_MS = 30_000`.
3. ADR-0014, decision 3.

## Acceptance criteria
1. Sessions lost 500 ms after each connect are retried after 1, 2, 4, 8, 16, 30, 30 s.
2. After a session that lasted `stableAfterMs`, the next loss is retried after the shortest wait.
3. A loss through the grace time counts the session from its connect.
4. An adopted session and a new connect start fresh.
5. Without `stableAfterMs` every lost session starts with the shortest wait (unchanged).
6. Mixer and output behave accordingly through their own services (growing wait, reset after a stable run).
7. Every existing test of the supervisor, the engine service and the graphics services passes unchanged.
8. `npm run lint` and the bridge's jest suite pass.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking):
  - The counter of failed attempts (`attempt`) still starts at 0 with every connect; only the wait keeps
    growing. The legacy engine status ("probing" after five failed attempts) is therefore unchanged.
  - A link that holds a few seconds and drops again is now retried less often than before (up to 30 s apart).
    That is the usual rule for flapping connections; it trades a little availability of a broken link for not
    hammering the device.
  - Not seen with a device.
- Handoff to human (if any): none

## Verification
- [x] Tests pass: `npm run test:jest`: 258 suites, 3676 tests passed
- [x] Lint pass: `npm run lint`: exit code 0. `tsc --noEmit -p apps/bridge` reports nothing in the files of
  this change; it reports errors in test files this branch does not touch (`module-registry.test.ts` and
  others), as on dev.
- [x] New behaviour red before, green after: before the production change the two supervisor tests of the
  growing wait, the engine test and the output test of the growing wait failed; with the change all pass
- Not run: no bridge started, no device opened.
