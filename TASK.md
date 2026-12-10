# Task: Engine status "unknown", guarded engine stop, camera_set capability, web payload net (`feature/engine-status-stale-stop-guard`)

## Raw request
Bridge part of stage 2 of the approved cleanup plan "a connected camera stays connected" (stages 2d and 2e,
plus the bridge half of the compatibility net 0d):

1. The web app must be able to tell "engine state unknown for a moment" from "no camera". Today a status read
   that fails while the engine runs publishes `engine: null`, which every client reads as "no camera".
2. The web app must be able to stop the engine safely while a recording may run. Today `meeting_engine_stop`
   always finalizes a running recording and stops; the only protection is a separate recording read in the web
   app, one command before the stop.
3. The web app must see whether the multi-camera set is additive. Windows closes every camera on each set
   change, macOS does not, and nothing in the capabilities says so.
4. A safety net: the payloads the web app sends today for the meeting commands, checked against the bridge
   schemas, so a strict schema can never start to reject a released web app.

Local commits only; nothing is pushed; no bridge, helper or app is started; no device is opened.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `continuity-ts`, `feature/engine-status-stale-stop-guard`
- Base branch: dev (197bc036 = v0.27.3-rc.30)
- Zones touched: bridge meeting services (`apps/bridge/src/services/meeting`), shared protocol
  (`packages/protocol`), docs (`docs/bridge/features`). TypeScript only: no native code, no Windows-only line.
- Web app read for reference only (its dev branch at commit 99798839): how it parses the status, which
  payloads it sends, which error codes it already knows.

## Plan
1. **`engine_stale` (status).** `getFullStatus` keeps the helper sections of the last good read (`engine`,
   `framebus`, `keyer`, `recording`, `virtualCamera`, `camera_permission_status`). When a read fails while the
   engine runs, the snapshot carries them with `engine_stale: true` and `engineError` instead of
   `engine: null`. They are kept for 15 s and only for the helper client they were read through, so they never
   outlive their engine run; after that the snapshot has `engine: null` again, still with `engine_stale: true`.
   `engine_stale` is set on every snapshot (`false` when read, `false` when no engine runs), so a stopped
   engine stays distinguishable from an unknown one and a client that merges snapshots key by key never keeps
   an old `true`. No sequence number: the web app already orders by bridge time.
2. **No "running" after the lifecycle event.** A read that spans a stop, an exit or a restart is discarded and
   the snapshot is taken again from the current state; the manager status is read after the helper answered,
   not before.
3. **Guarded stop.** `meeting_engine_stop` takes the optional boolean `refuse_if_recording` (payload stays
   strict). With `true` the bridge asks the helper (`recording.status`) and refuses with
   `meeting_recording_active` while it records, or `meeting_recording_unknown` when the helper cannot say -
   the two codes the web app already uses for its own check. Without the field, or with `false`, the command
   behaves exactly as before. Capability `engine_stop_guard: true` on every platform, also in
   `packages/protocol`.
4. **Capability `camera_set: "additive"`** on macOS only, behind one platform list (Windows is one line once
   its backend follows and has been checked on a device). No new platform field: `get_status.data.platform`
   (since v0.27.2) and `platform` of the meeting status already carry it; both are pinned by existing tests.
5. **Golden file** `fixtures/web-meeting-command-payloads.json`: the payload of every `meeting_*` command as
   the web app builds it, derivation in the file header. The Jest test runs each case through the command
   handler and stops right after the handler's own schema accepted it, so the schema that really guards a
   command is the one tested.
6. **Docs:** `meeting-status-contract.md` and `relay-protocol.md`.

## Acceptance criteria
1. A failed status read of a running engine reports the last good helper sections with `engine_stale: true`
   and `engineError`; the next good read reports `engine_stale: false` without `engineError`
   (`meeting-helper-manager.test.ts`, "engine_stale").
2. The kept sections are dropped after 15 s and are never those of an earlier engine run (same file).
3. A stopped engine reports `engine: null`, `engine_stale: false`, no `engineError` (same file).
4. A read that the helper's exit interrupts reports the exited engine (`manager.state: "error"`), in the
   failing and in the succeeding flavour; the last published status after `engine_exited` is never "running"
   (same file).
5. A stale snapshot is published at once and keeps the Stream Deck REC mirror on (same file).
6. `meeting_engine_stop` without the field, with `{}` and with `refuse_if_recording: false` stops without
   asking the recorder; any other key is an invalid payload (`meeting-command-handler.test.ts`).
7. With `refuse_if_recording: true`: refused with `meeting_recording_active` while the helper records, with
   `meeting_recording_unknown` when the helper does not answer, both without calling `stop()`; stops after
   the helper reported no recording; stops without asking when no engine runs (same file).
8. `engine_stop_guard: true` on darwin, win32 and linux; `camera_set: "additive"` on darwin only
   (`meeting-capabilities.test.ts`, `command-router.test.ts`, `server-registration.test.ts`).
9. Every golden payload passes the handler's validation; every meeting command of the relay allowlist has a
   case or is listed as not sent; a tightened schema makes the test fail
   (`web-meeting-command-payloads.test.ts`).
10. `npm run lint`, `npm run build:protocol`, `npm run build:bridge`, `npm run test:jest` and
    `npm run test:release-contracts` pass.

## Review
- Round: 1/3
- Verdict: PASS (self-review; no second reviewer in this run)
- Must-fix (open): none
- Notes (non-blocking):
  - The guarded stop is not atomic in the helper: check and stop are two helper requests. A recording start
    that reaches the helper in between is still finalized by the stop. Closing that needs a helper-side check
    (native code, not part of this TypeScript-only branch).
  - `engine_stale` snapshots show the state of the last good read. A command that ran since then is not in
    them yet; the 15 s bound and the next good read limit how long.
  - An older web app does not read `engine_stale`: for at most 15 s it shows the last known engine state
    where it used to show "no camera".
- Handoff to human (if any): the web app has to adopt the three additions (treat `engine_stale: true` as
  unknown; send `refuse_if_recording` only with `engine_stop_guard`; read `camera_set` with the platform).

## Verification
- [x] Tests pass: `npm run test:jest` - 250 suites, 3446 tests, 0 failures. `npm run test:release-contracts`
      - 142 tests, 142 pass, 0 fail.
- [x] Lint / type-check pass: `npm run lint` (exit 0), `npm run build:protocol`, `npm run build:bridge`.
- [ ] Browser-verified (if UI-affecting): not applicable, no UI in this branch.
- [x] Bug reproduced before the fix, gone after: with the production files of the base commit the new
      `engine_stale` tests fail (7 of 7; the two exit tests show `manager.state: "running"` after the exit)
      and 5 of the 6 new stop tests fail (the sixth pins the strict payload, which already held).
- [ ] Device test: none. Nothing here was run against a helper, a camera or a recorder.
