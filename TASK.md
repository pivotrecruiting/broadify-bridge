# Task: A dead TriCaster is noticed; a vMix connect is all or nothing (`fix/engine-adapters-liveness`)

## Raw request
Audit of the device connections, 2026-12-11, findings B3 and C9 (plus the overlapping polls):

- B3: the TriCaster adapter swallows every polling error and never changes its status at runtime. A TriCaster
  that is switched off stays `connected`, so the supervisor never reconnects it.
- C9: the vMix adapter reports `connected` before it loads the macro list. When that load fails, the manual
  connect returns an error, but for the supervisor it is a session that dropped, and it starts a reconnect
  loop without an end.
- Both adapters start a poll every 2 s with a 5 s request timeout and no guard: on a dead host the requests
  overlap.

Local commits only; nothing is pushed; no bridge, helper or app is started; no device is opened.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `connection-stats`, `fix/engine-adapters-liveness`, cut from dev (not stacked on
  the engine supervisor branches)
- Base branch: dev (20729e65 = v0.27.3-rc.32)
- Zones touched: `apps/bridge/src/services/engine/adapters/tricaster-adapter.ts`, `vmix-adapter.ts`, their
  tests, `docs/bridge/features/engine-connection-lifecycle.md`.
- Not touched: the HTTP clients, the ATEM and RØDECaster adapters, native helpers, SDKs, the commands sent to
  the devices.

## Plan
1. Tests first, failing on the old code: a TriCaster without answers goes to `error` after two polls and stops
   polling; no second poll while one waits; nothing written after a disconnect; a vMix whose macro list fails
   during the connect never reports `connected`; `connected` arrives with the macros; no overlapping vMix poll.
   Two guard tests that hold before and after: a TriCaster that answers 404 stays connected; one failed poll
   between good ones does not count.
2. TriCaster: the macro poll counts as answered when any request got an HTTP answer. Two polls in a row
   without any answer report `error` with the same error mapping as the connect (extracted into
   `toEngineError`), and stop the polling.
3. vMix: load the macro list before `connected` and report both in one state. The `failOnError` option of
   `updateMacrosFromApi` goes.
4. Both: a poll in flight blocks the next tick; a poll answered after a disconnect writes nothing.

## Acceptance criteria
1. TriCaster: two polls in a row in which no request was answered move the adapter to `error` with the mapped
   error code, and the polling stops.
2. TriCaster: HTTP answers without a macro list (404) keep it `connected`; a failed poll followed by an
   answered one resets the count.
3. vMix: a connect whose macro list fails rejects, ends in `error` and never reports `connected`.
4. vMix: the first `connected` state carries the macros.
5. Both: while a poll waits for its answer no further request starts; a late answer after `disconnect()`
   changes neither status nor macros.
6. All bridge tests pass.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking):
  - vMix: with the poll guard a vMix that stops answering (timeouts, not refused connections) is reported after
    about 13 s instead of about 9 s, because the second poll starts only after the first timed out.
  - TriCaster: about 20 to 25 s until a switched-off system is reported. Not measured on a device; the two
    macro endpoints and their behaviour on a real TriCaster are taken from the existing code.
  - The other callers of `updateMacrosFromApi` in the TriCaster adapter (after a macro run or stop) are not
    behind the poll guard and can count a failure of their own.
- Handoff to human (if any): none

## Verification
- [x] Tests pass: `npx jest apps/bridge/src --runInBand`: 206 suites, 2986 tests passed
- [x] Lint / type-check pass: `npx eslint` on the four changed `.ts` files: clean; `npx tsc -p
  tsconfig.build.json --noEmit` in `apps/bridge`: no errors
- [ ] Browser-verified (if UI-affecting): not UI-affecting
- [x] Bug reproduced before the fix, gone after: seven new tests failed on the old production code and pass
  now; the two guard tests passed before and after
- Not run: no bridge started, no TriCaster or vMix contacted.
