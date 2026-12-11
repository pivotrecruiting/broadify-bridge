# Task: The program source is a connection the bridge keeps (`feature/pgm-connection`)

## Raw request
ADR-0014, stage 5 for the program source (live program preview, UVC and DeckLink inputs), and the product
owner's goal "as stable and as automatic as Companion". Until now:

- The saved source was selected once at the bridge start. A helper that did not start, or a source that was
  not plugged in, was not tried again unless the helper happened to run and report an input change.
- After a crash the helper was restarted with the shared helper policy, which gives up after its attempts.
- A returned source was selected again only on an input change; a failed select waited for the next change.
- Every start failure published `pgm_error`, also in the bridge's own attempts.
- Nothing listed the source as a connection.

Local commits only; nothing is pushed; no bridge, helper or app is started; no device is opened.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `connection-stats`, `feature/pgm-connection`, stacked on
  `fix/supervisor-flap-backoff`
- Base branch: dev (20729e65 = v0.27.3-rc.32)
- Zones touched: `apps/bridge/src/services/pgm` (manager, new connection entry),
  `apps/bridge/src/services/connections` (registration, shared error code), command router (capability), docs.
- Not touched: the native PGM helper, its control protocol, the helper client, viewer sessions, recording,
  snapshot, the command handler and its schemas, the meeting program stream.

## Plan
1. `PgmHelperManager` holds a `ConnectionSupervisor<PgmWantedSourceT>` (input + profile):
   - `selectSource` (operator) adopts the source after a successful select; `clearSource` disconnects.
   - `restoreOnBoot` connects with origin `restore`: never rejects, tried again without an end.
   - driver `open` = start the helper if needed + select; `canAttempt` = the device is listed and available
     (asked only while the helper runs; else the attempt starts it).
   - helper crash with a desired source = `sessionLost`; `stableAfterMs` 30 s for a crash loop. The shared
     helper restart policy (with its give-up) is no longer used here. Without a desired source the helper is
     not restarted (it starts on demand, as before).
   - `pgm_inputs_changed` (debounced 1.5 s as before): a connected source without a picture is lost; a
     waiting one is tried at once.
   - Background starts are quiet: `noteStartFailure` publishes the status when it changes and `pgm_error` only
     for what the operator asked for.
2. `createProgramSourceConnection`: entry `program_source` (read-only, `connection_not_switchable`, which
   moves to the registry as the shared code).
3. Registration; capability `connects_on_start` gains `program_source`.
4. Docs: `pgm-live-preview.md`, `connection-list.md`, ADR-0014 stage table.

## Acceptance criteria
1. A selected source is desired and connected; a cleared one is off and nothing is selected afterwards.
2. Unplugged (no picture + not listed after an input change): waiting, nothing selected, however long.
3. Back in the list: selected again on the input change, and without an event at the next look.
4. One select for a burst of input changes.
5. A select that fails while the device is listed is tried again by itself, without `pgm_error`.
6. A source that delivers a picture is left alone; so is a selected source without a picture while no input
   changed.
7. Bridge start: the saved source is selected; without one nothing starts; a missing source waits and is
   selected once listed; a helper that does not start is tried without an end, with one status and no
   `pgm_error`.
8. Helper crash with a source: started and selected again after 1 s; a crash right after every start is tried
   after 1, 2, 4, 8, 16, 30, 30 s...; without a source no restart; none after the shutdown began.
9. The operator's own select still rejects with the helper's code and publishes `pgm_error` for a helper
   that does not start.
10. The entry shows target, phase, attempt, next attempt, reason and counters; `setDesired` is refused.
11. `npm run lint` and the bridge's jest suite pass.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking):
  - Not seen with a helper or a device. What needs a look: unplugging and replugging a UVC source and a
    DeckLink input, a bridge start without the source, and a killed helper process.
  - "Unplugged" is still told from "no signal" by the input list after `pgm_inputs_changed`. If a helper did
    not report an unplug as an input change, the source would stay `connected` without a picture, as before.
  - While the source's device is missing, the helper is asked for its input list at every look (at most every
    30 s).
  - The tests replace the helper start by a fake, as the existing ones did; the real start runs only with a
    helper path that does not exist (so nothing is spawned) and in the Windows suite with a mocked spawn.
  - The previous tests of `reacquireSource` were replaced by tests of the same situations through the
    supervisor; the method is gone.
  - The web app does not show this entry yet; the live program dock keeps reading `pgm_status`.
- Handoff to human (if any): a device session for the three situations above, when there is a time window.

## Verification
- [x] Tests pass: `npm run test:jest`: 259 suites, 3695 tests passed
- [x] Lint pass: `npm run lint`: exit code 0. `tsc --noEmit -p apps/bridge` reports nothing in the files of
  this change.
- [ ] New behaviour red before: not shown test by test. The new tests read the connection snapshot, which the
  previous manager did not have, so against it they fail for that reason and not for the behaviour.
- Not run: no bridge started, no helper spawned, no device opened.
