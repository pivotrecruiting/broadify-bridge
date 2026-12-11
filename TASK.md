# Task: The engine supervisor never gives up, and remembers a disconnect (`fix/engine-never-give-up`)

## Raw request
Audit of the device connections, 2026-12-11, findings B1, B2 and A9:

- B1: the startup restore makes five attempts (about 70 s) and then gives up for the rest of the bridge run.
  A switcher that is switched on later is never found.
- B2: a manual connect that fails is never retried, not even to the engine that worked yesterday.
- A9: a disconnect by the operator is not remembered. The persisted choice stays, and the next
  `mode_activate` connects the engine again.

Local commits only; nothing is pushed; no bridge, helper or app is started; no device is opened.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `connection-stats`, `fix/engine-never-give-up`, stacked on
  `fix/engine-reconnect-honest-status`
- Base branch: dev (20729e65 = v0.27.3-rc.32)
- Zones touched: `apps/bridge/src/services/engine` (supervisor, connection store),
  `apps/bridge/src/services/engine-adapter.ts`, `apps/bridge/src/services/engine-types.ts`,
  `apps/bridge/src/server.ts` (one argument), docs.
- Not touched: adapters, native helpers, SDKs, the relay, the protocol package, the web app.

## A constraint found on the way
The web app disables its engine controls while the engine is `connecting`: the form, the footer "Connect" and
the "Disconnect" button (`connection-button.tsx`: `disconnectOnly ? !isConnected || isLoading`). "Retry for
ever and report connecting" would therefore lock the operator out whenever the engine is gone for good
(another venue). The design below does not depend on a web app change.

## Plan
1. Tests first for: a restore that connects when the engine appears after the old give-up point; a reconnect
   after a drop that does not stay on `connecting` for ever; a manual failure to the known engine that is
   retried; a disconnect that is remembered. They have to fail on the old code.
2. Supervisor: one recovery for the startup restore, a drop and a retried manual failure, in two phases.
   Active: `ACTIVE_RETRY_ATTEMPTS` (5) retries with the existing backoff, reported as `connecting`. Probing:
   one quiet attempt every `PROBE_INTERVAL_MS` (30 s) without an end, reported as `disconnected` with
   `reconnect.probing: true`. No give-up. The driver's `open` takes the mode (`manual`, `retry`, `probe`).
   The two schedulers `startup` / `session` become `retry` / `probe`.
3. Service: a probe is quiet (no state change, no adapter state applied until it comes up). Entering the
   probing phase reports `disconnected` and clears the macro list. `startPersistedAutoConnect()` does nothing
   while the supervisor is supervising.
4. Manual failure: retried only for the persisted choice (`keepTryingAfterManualFailure`); a config that
   never worked ends the desired config. A failing lookup never replaces the connect error.
5. Connection store: `markDisconnected()` adds `desired: false`; `load()` returns only a desired choice;
   `loadChoice()` returns it either way. `disconnect()` takes the reason; the shutdown passes `shutdown` and
   is not remembered.
6. Docs: `engine-connection-lifecycle.md`, `mode-activation.md`.

## Acceptance criteria
1. A startup restore whose engine is unreachable makes its attempts, then reports `disconnected` with
   `reconnect.probing: true`, keeps probing every 30 s and connects when the engine is reachable.
2. A failed probe publishes no `engine_status` with `connecting` or `error` and no `engine_error`.
3. A reconnect after a drop follows the same two phases; the macro list is empty once it probes.
4. A second `startPersistedAutoConnect()` while the supervisor probes starts nothing and leaves the status.
5. A manual connect to another engine replaces the one being probed.
6. A failed manual connect to the persisted choice rejects with its error and is retried; one to another
   config is not retried and leaves no desired config; a failing lookup leaves the connect error.
7. `engine_disconnect` writes `desired: false` and keeps the choice; the next restore does nothing; a manual
   connect makes the choice desired again; the shutdown disconnect writes nothing. Files without the key
   behave as before.
8. A disconnect stops the probing.
9. All bridge tests pass.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking):
  - Finding C10 (`get_status.engine.configured` reads the runtime config) is left out: the web app does not
    read the field.
  - While an engine is missing, a probe runs every 30 s without an end. For ATEM over USB that starts the
    native helper each time, for ATEM over IP it is a 10 s connect attempt. Not measured on a device.
  - After a failed manual connect to the known engine the web app sets `error` from the command result while
    the bridge already reports `connecting`; the next status event (about 1 s later) corrects it.
  - The web app shows nothing of `reconnect` yet, so in the probing phase the operator sees `disconnected`
    without "the bridge keeps trying".
  - The active phase still disables the web app's engine controls for up to about a minute and a half.
  - Changed tests: the two "gives up after five attempts" supervisor tests and the service test for the
    silent give-up are replaced by tests of the two phases.
  - Startup retries now carry the same 20 % jitter as session retries (one scheduler pair). The test of a
    failing startup restore from the previous branch depended on exact delays and failed now and then; it
    fixes its random source now (15 runs of the two engine suites in a row: no failure).
- Handoff to human (if any): none

## Verification
- [x] Tests pass: `npx jest apps/bridge/src --runInBand`: 207 suites, 3018 tests passed
- [x] Lint / type-check pass: `npx eslint` on the changed `.ts` files: clean; `npx tsc -p tsconfig.build.json
  --noEmit` in `apps/bridge`: no errors
- [ ] Browser-verified (if UI-affecting): not run; the web app is not part of this branch
- [x] Bug reproduced before the fix, gone after: four new tests failed on the old production code and pass
  now (the fifth, "never worked", is a guard that holds before and after)
- Not run: no bridge started, no device opened.
