# Task: The program source comes back after a replug (`fix/pgm-source-reacquire`)

## Raw request
Audit of the device connections, 2026-12-11, finding B6: the program source of the live preview (a UVC
capture device) is restored once at bridge start, without a retry, and after an unplug the native helper only
marks `no_signal`. Nobody selects the source again when it is plugged back in; the bridge only forwards
`pgm_inputs_changed` to the web app.

Local commits only; nothing is pushed; no bridge, helper or app is started; no device is opened.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `connection-stats`, `fix/pgm-source-reacquire`, stacked on
  `fix/graphics-output-keeps-recovering` (second chain, cut from dev)
- Base branch: dev (20729e65 = v0.27.3-rc.32)
- Zones touched: `apps/bridge/src/services/pgm/pgm-helper-manager.ts`, its test,
  `docs/bridge/features/pgm-live-preview.md`.
- Not touched: the native pgm-helper, the helper protocol, the relay, the web app. PGM media still never
  crosses the relay (ADR-0004); only the existing local helper calls are used.

## Plan
1. Tests first, failing on the old code: an unplugged source that is listed again is selected again; a source
   missing at bridge start is selected once it appears; a burst of changes selects once; a failed select does
   not stop anything. Guard tests that hold before and after: a delivering source, a just-selected source
   without a signal yet and a cleared source are left alone.
2. On the helper event `pgm_inputs_changed` the manager schedules one check `SOURCE_REACQUIRE_DELAY_MS`
   (1.5 s) later. The delay lets the helper bring a replugged source back by itself and folds a burst.
3. `reacquireSource()`: only when the helper runs and the persisted source has no picture (not the running
   input, or `no_signal`); it reads the input list, and when the source is listed and available and still the
   persisted one, it calls the existing `selectSource`.
4. Timers are cleared on stop and shutdown.
5. Docs: `pgm-live-preview.md`.

## Acceptance criteria
1. Persisted source running with `no_signal`, listed and available again: `source.select` is called once with
   its id and the persisted profile.
2. Persisted source not selected (bridge started without it), listed now: selected.
3. A source that delivers, or that is selected without a reported signal, is not selected again, and the
   input list is not even read for a delivering source.
4. A source that is still missing, or listed as not available: nothing is selected.
5. Several `pgm_inputs_changed` in a row lead to one select.
6. A source the operator cleared in the meantime is not selected.
7. A failing select is logged, the helper keeps running, and the next change tries again.
8. All bridge tests pass.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking):
  - Depends on the native helper emitting `pgm_inputs_changed` on a hot-plug and marking `no_signal` on an
    unplug, as the code says it does. Neither was observed on a device, on macOS or on Windows.
  - Not covered: a helper that does not start at bridge start (the crash restart policy covers crashes of a
    running helper only), and a "restore with retry" independent of input changes.
  - If the helper already brings a replugged source back by itself, the check finds a delivering source and
    does nothing.
- Handoff to human (if any): none

## Verification
- [x] Tests pass: `npx jest apps/bridge/src --runInBand`: 206 suites, 2997 tests passed
- [x] Lint / type-check pass: `npx eslint` on the two changed `.ts` files: clean; `npx tsc -p
  tsconfig.build.json --noEmit` in `apps/bridge`: no errors
- [ ] Browser-verified (if UI-affecting): not UI-affecting
- [x] Bug reproduced before the fix, gone after: five new tests failed on the old production code and pass
  now; three guard tests passed before and after
- Not run: no bridge started, no helper started, no capture device plugged or unplugged.
