# Task: Remove the Conference service from the bridge (one-app plan, package 3d)

## Raw request
Owner (2026-12-03): Studio, Meeting and the video editor become one app; Conference is dropped. "Es gibt keinen Kunden
mit Conference." "Ja, dass Conference-Dinge wegfallen, ist okay" - the HDMI output of the meeting program and the
auto-director with ceiling microphones (Shure, Sennheiser). Multi-camera stays: those are meeting commands. Go for the
whole conversion ("durchziehen"). Local commits only; nothing is pushed, no PR, no bridge/helper/renderer instance is
started.

Plan document: `~/reports/Eine App Plan.md`, section 7 (3d). The web app stopped sending the commands in its package
"remove the Conference product from the web app" (branch `feature/one-app-conference-removal`); merge order: web
first, then this.

## Context
- Customer / project: broadify bridge
- Worktree / branch: /Users/gabrielbaeuerle/broadify-bridge-worktrees/remove-conference-service,
  feature/remove-conference-service
- Base branch: feature/graphics-shared-state (packages 3a + 3b, unmerged, on top of dev e2862b77) - both touch
  `meeting-command-handler.ts` and `relay-command-policy.ts`

## Plan
1. **The service.** Delete `apps/bridge/src/services/conference/` (display output, auto-director with its direction
   sources) and its wiring in `meeting/meeting-command-handler.ts` (command dispatch, engine-stop hooks, anything that
   exists only to serve it).
2. **The commands.** Remove the eight `conference_*` commands from the relay allowlist, the policy table, the
   command schemas (`ConferenceDisplayStartSchema` and friends), the command router's prefix dispatch, the protocol
   package types, and the Stream Deck glyphs. A `conference_*` command arriving from an older web app, or bound to a
   Stream Deck key in a mapping stored earlier, is answered like any unknown command: an error result, a logged
   line, nothing thrown, the deck keeps working.
3. **The display window.** Remove `graphics/display/display-output-entry.ts`, its preload and its entry in
   `src/electron/renderer-entry-policy.ts` and in the build/packaging lists - but only after verifying that nothing
   except the Conference display uses them (the Studio `video_hdmi` output uses the native display helper through
   `output-adapters/display-output-adapter.ts`; that stays untouched). If anything else uses the entry, keep it and
   report.
4. **What stays, on purpose.**
   - Multi-camera: `meeting_camera_open_set`, `meeting_camera_program_select`, `meeting_camera_pip_set`,
     `meeting_camera_auto_director` (level-based, a meeting feature) and everything they need. If the auto-director
     service was the only caller of a camera function, the function stays when a meeting command also reaches it and
     goes when not.
   - `mode_activate` with the mode value `conference`: older web apps still send it. It keeps restoring the Studio
     connections exactly as today. Do not touch `services/mode/`, the mode schema or `BridgeModeT`; comments there may
     say that `conference` is kept for older web apps.
   - `conference_mode` in the keyer configure payload: older web apps send it with every `meeting_keyer_configure`.
     The schema already strips unknown keys. Check the native helper source (`apps/bridge/native/meeting-helper/`,
     read only) for a consumer: if there is none, remove the field from the schema and from what is forwarded to the
     helper; if there is one, keep forwarding it and report. No native code is changed or built either way.
5. **Docs.** Remove or correct the Conference feature docs under `docs/bridge/` and `docs/integration/`; keep ADRs as
   history (add one line "Conference removed 2026-12" where an ADR describes it as current); update
   `docs/bridge/features/relay-protocol.md` command lists and the Stream Deck doc.

## Acceptance criteria
1. `apps/bridge/src/services/conference/` does not exist. `grep -rIil conference apps/bridge/src src packages/protocol/src`
   lists only: `services/mode/*` (the kept mode value), tests that prove criterion 3, and comments that explain the
   kept mode value. Every remaining occurrence is listed with its reason in the report.
2. Every meeting command and every meeting test behaves as before; no meeting test is weakened. Tests that only
   covered Conference are removed; tests that covered both keep their meeting half.
3. A `conference_*` command is refused as an unknown command at each entry: relay (`isRelayCommand` / allowlist),
   the command router, and a Stream Deck key press bound to it (the press publishes the deck's normal error event
   and the manager stays usable). One test per entry.
4. `mode_activate {mode:"conference"}` still succeeds and restores the Studio connections (existing tests unchanged).
5. A `meeting_keyer_configure` payload that carries `conference_mode` is accepted (stripped), with a test.
6. The packaged app no longer lists the display window entry, or the report states exactly why it stays.
7. `npm run lint`, `npm run test:jest`, `npm run test:release-contracts` and `npm run build:bridge` pass.
8. No native source and no native build output is changed.

## Out of scope
- Any native helper change. Any web change. `mode_activate` semantics. The relay server's own timeout table.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking):
  - Went with the service because nothing else used them: `graphics/display/display-contain-rect.ts` (only the
    display window imported it), `getExpectedFrameBusSizeFromHeader` in `framebus-layout.ts` (only caller was the
    display window), the Stream Deck glyphs `director` and `monitor` with their drawing code. A stored key bound to a
    `conference_*` command now renders the Broadify mark and answers a press with the deck's normal error event.
  - `conference_mode`: the native helper has no consumer (`control_server.cpp` parses `keyer.configure` field by field
    and never reads it). The field is gone from the schema; `.strip()` drops it for older web apps (test).
  - There was no packaging list that named the display window entry; it shipped through the wholesale copy of
    `apps/bridge/dist`. `build:bridge` is plain `tsc` and does not clean that folder: a dist tree built before this
    change keeps the old files until it is cleaned. The renderer-entry allowlist refuses the file either way.
  - No bridge-side reader of the meeting program FrameBus remains; `meeting_output_configure {target:"framebus"}`
    still starts and stops it. Whether that target still has a purpose is a product question, not part of this task.
  - The native sources still say "Conference" in comments (read-only here).
- Handoff to human (if any): none. Not verified: no packaged app was built, nothing ran on hardware or Windows.

## Verification
- [x] Tests pass: `npm run test:jest` - 246 suites, 3178 tests passed; `npm run test:release-contracts` - 142 passed
      (re-run by the reviewer)
- [x] Lint / type-check pass: `npm run lint` exit 0, `npm run build:bridge` (tsc) exit 0
- [x] Browser-verified (if UI-affecting): not UI-affecting
- [x] Bug reproduced before the fix, gone after: not a bug fix
