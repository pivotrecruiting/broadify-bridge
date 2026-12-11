# Task: The connection list: one state, one event, on and off (`feature/connection-registry`)

## Raw request
ADR-0014, stage 3. The supervisor knows what a connection should be and is; nothing outside the engine
service can read it yet. The web app is to become display and remote control, so it needs one place that
lists the connections, one event when something changes, and a way to turn a set-up connection on or off
without sending its target again.

Local commits only; nothing is pushed; no bridge, helper or app is started; no device is opened.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `connection-stats`, `feature/connection-registry`, stacked on
  `feature/connection-supervisor`
- Base branch: dev (20729e65 = v0.27.3-rc.32)
- Zones touched: `apps/bridge/src/services/connections`, `apps/bridge/src/services/engine`
  (`engine-connection.ts`), `engine-adapter.ts`, command router, allowlist, policy, schemas, relay client
  (resync list), docs.
- Not touched: adapters, native helpers, SDKs, the relay server, the web app.

## Plan
1. `ConnectionRegistry`: register connections, `getStatus()`, `loadStatus()` (after each connection read what
   it keeps on disk), `setDesired(id, desired)`, and one `connections_status` event per turn of the event loop
   in which something changed.
2. `createEngineConnection`: the engine as an entry. State from the supervisor's snapshot; the target of an
   engine that is off is the persisted choice. On: connect the persisted choice like a restore. Off: the
   operator's disconnect.
3. Engine service: keeps the persisted choice in memory once read or written, `connectPersistedChoice`,
   `onConnectionChange`.
4. Commands `connections_get` and `connection_set_desired` (allowlist, policy, strict schema, router),
   capability `connections`, resync snapshot `connections_status_snapshot`.
5. Docs: `connection-list.md`, relay protocol, ADR stage table.

## Acceptance criteria
1. `connections_get` returns the engine entry with desired, phase, target, attempt, next attempt, last error
   and counters in snake_case; an engine that is off shows the persisted choice as its target.
2. Every change of the engine connection publishes `connections_status` with the whole list; several changes
   in one turn publish once.
3. `connection_set_desired {id:"engine", desired:true}` connects the persisted choice and succeeds even when
   the engine is off right now; without a set-up engine it fails with `connection_not_configured`; an unknown
   id fails with `connection_unknown`; a payload with a target or another key is rejected.
4. `connection_set_desired {desired:false}` behaves as `engine_disconnect`, including being remembered.
5. `get_status.capabilities.connections` is `{ state_model: 1, connects_on_start: false }`.
6. After `bridge_auth_ok` the bridge publishes `connections_status_snapshot`.
7. All bridge tests pass.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking):
  - The relay server has its own timeout table; the two new commands are not in it and get its default
    budget, like `mode_activate` today. Part of the relay stage.
  - While a connection waits, one event per attempt goes out. At the 30 s cadence that is one small event
    every 30 s per waiting connection.
  - `connects_on_start` is false until the next stage.
- Handoff to human (if any): none

## Verification
- [x] Tests pass: `npx jest apps/bridge/src --runInBand`: 209 suites, 3079 tests passed
- [x] Lint / type-check pass: `npx eslint` on the changed and new files: clean; `npx tsc -p
  tsconfig.build.json --noEmit` in `apps/bridge`: no errors
- [ ] Browser-verified (if UI-affecting): not UI-affecting
- [ ] Bug reproduced before the fix, gone after: not a bug fix
- Not run: no bridge started, no device opened; the event was not observed on a relay or in a web app.
