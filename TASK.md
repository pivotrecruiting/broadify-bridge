# Task: Studio and Meeting graphics share no process state (one-app plan, packages 3a + 3b)

## Raw request
Owner (2026-12-03): Studio, Meeting and the video editor become one app; Studio and Meeting functions must work at
the same time. He approved starting with the two bridge defects found while planning ("ja, fange damit an"). Both hit
today's Conference mode already. Local commits only; nothing is pushed, no PR, no bridge/helper/renderer instance is
started.

Plan document: `~/reports/Eine App Plan.md`, section 7 (3a, 3b).

## Context
- Customer / project: broadify bridge, graphics (Studio output + Meeting planes)
- Worktree / branch: /Users/gabrielbaeuerle/broadify-bridge-worktrees/graphics-shared-state,
  feature/graphics-shared-state
- Base branch: dev (e2862b77, v0.27.3-rc.25)

## Findings (read from the code, not reproduced on a device)
1. **A meeting start wipes Studio's vMix browser-input state.** All three `GraphicsManager` instances (Studio,
   meeting back, meeting front) default to the one `browserInputRuntime` singleton (`graphics-manager.ts`, ctor). Every
   manager calls `browserInputRuntime.configure(this.outputConfig)` after an output apply and `configure(null)` on
   shutdown; `configure` drops its config for any non-`browser_input` key and clears all layers
   (`browser-input-runtime.ts`). The meeting managers configure `outputKey: "framebus"` on every engine-start pre-warm,
   so a Studio session on `browser_input` loses its layers and `getStatus()` turns null.
2. **Process-global `BRIDGE_FRAMEBUS_*` race.** `configureMeetingGraphicsOutputs` (`meeting-command-handler.ts`)
   writes the meeting bus name, slot count and pixel format into `process.env` across awaited renderer cold starts
   (seconds) and restores a snapshot afterwards. Studio resolves its bus name as override -> previous -> env ->
   generated (`framebus-config.ts`) and its output helpers read the env at spawn. A first Studio output apply inside
   that window (`mode_activate` next to `meeting_engine_start`, different relay lanes) can adopt a meeting bus name
   or spawn a helper with the wrong one. The meeting managers already carry `frameBusOverrides`; the env write exists
   only because the renderer child inherits `process.env` at spawn.
3. **Shared relay lane.** Studio and meeting `graphics_*` commands share the side-effect lane `graphics`
   (`relay-command-policy.ts`, `concurrencyKey`), so a Studio `graphics_configure_outputs` (16 s SLA) holds meeting
   `graphics_send` back.

## Plan
1. **Runtime per manager (finding 1).** `GraphicsManager` defaults to its own `new BrowserInputRuntime()`. Only the
   Studio singleton (`export const graphicsManager`) passes the shared `browserInputRuntime` that the vMix route
   serves. No no-op class, no flag: a private instance of the real class is inert because it is never
   `browser_input`.
2. **Bus identity travels with the spawn, not the process (finding 2).**
   - `framebus-config.ts`: one function that turns `FrameBusOverridesT` into the spawn env of a renderer child
     (`BRIDGE_FRAMEBUS_NAME`, `BRIDGE_FRAMEBUS_SLOT_COUNT`, `BRIDGE_FRAMEBUS_PIXEL_FORMAT`), using the module's
     existing default pixel format. Single source for these three names on the override path.
   - `ElectronRendererClient`: optional constructor option with env entries applied on top of the inherited env at
     its one spawn site (also on recovery respawns, which go through the same site).
   - `GraphicsManager.selectRenderer()` passes that spawn env when the manager has `frameBusOverrides`.
   - `meeting-command-handler.ts`: remove the env snapshot, the two env writes and the restore. The serializing
     queue stays (it still prevents two concurrent cold starts); its comment says what it is for now.
   - The Studio path stays bit-identical: no overrides -> no spawn env -> the child inherits `process.env` as today,
     and `ownsProcessFrameBusEnv` is unchanged.
3. **Own lane for meeting-layer graphics (finding 3).**
   - One dependency-free predicate for "this payload targets a meeting layer". Today there are two
     (`isMeetingGraphicsLayerPayload` in `meeting/meeting-graphics-manager.ts`, `isMeetingScopedLayer` in
     `graphics/graphics-layer-service.ts`). Move the rule into one small module without manager imports; router,
     layer service and lane resolution all use it.
   - `relay-command-policy.ts`: a function that resolves the lane of a command from policy and payload. For
     `graphics_send`, `graphics_update_values`, `graphics_update_layout`, `graphics_remove` with a meeting-layer
     payload the lane is `meeting.graphics` (the existing lane of the meeting planes' configure and content
     commands; corrected in review round 1, see Review); everything else keeps `policy.concurrencyKey`. `relay-client.ts` uses
     that function where it picks the lane. Timeouts, SLA, replay policy and queue depth are unchanged.
4. Docs in the same change: the graphics / meeting feature docs under `docs/bridge/` that describe the env, the
   shared runtime or the lanes; a short ADR only if an existing ADR states the opposite.

## Acceptance criteria
1. Configuring or shutting down a `GraphicsManager` that was built without an injected runtime never calls
   `configure`, `clearLayers` or any mutator of the shared `browserInputRuntime`; a Studio manager on
   `browser_input` keeps its layers and status while two other managers configure `framebus` and shut down.
2. The Studio singleton still uses the shared runtime (the vMix route keeps working unchanged).
3. During `meeting_graphics_configure_outputs` and the engine-start pre-warm, `process.env.BRIDGE_FRAMEBUS_NAME`,
   `_SLOT_COUNT` and `_PIXEL_FORMAT` never change - asserted inside the awaited `configureOutputs` call, not only
   after it - for the cases: env set by Studio, env unset, configure fails.
4. A renderer client built with spawn env passes those entries to the child and leaves `process.env` untouched; a
   client built without them spawns with the inherited env exactly as before.
5. The meeting managers' renderer children get the meeting bus name, slot count and pixel format through the spawn
   env; a Studio `buildFrameBusConfig` running while a meeting configure is in flight resolves a non-meeting name.
6. `graphics_send`, `graphics_update_values`, `graphics_update_layout`, `graphics_remove` with a meeting layer run in
   lane `meeting.graphics`; the same commands with a Studio layer and all other `graphics_*` commands keep lane
   `graphics`. A meeting `graphics_send` is executed while a Studio `graphics_configure_outputs` is still running.
7. One predicate decides "meeting layer" for router, layer service and lane resolution.
8. `npm run lint`, `npm run test:jest` and `npm run build:bridge` pass. No test is weakened; tests that pinned the
   old env snapshot/restore are replaced by criterion 3.
9. No behaviour change for: Studio output transitions, `frameBusOverrides` precedence, relay timeouts and replay
   policies, the wire format of any command or event.

## Out of scope
- `mode_activate` semantics, removing the Conference service (plan 3c, 3d), load measurement (3f), any web change.
- Native helpers. Nothing is built or started natively.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (resolved in round 1, both corrections of the plan by the reviewer):
  - The plan named a new lane `graphics.meeting`. The bridge already has the lane `meeting.graphics` for the meeting
    planes' configure and content commands; meeting-layer commands belong there, as a Studio layer shares the lane of
    the Studio output configure. One constant (`MEETING_GRAPHICS_LANE`) for the policy entries and the resolver.
  - `command_queued` / `command_started` kept reporting the policy key (`graphics`) next to a `queuePosition` of
    another lane. They now report the lane the command really waits in. The relay does not serialize by this field
    (it only carries it; checked on relay `origin/main`), the web app only types it as optional.
- Notes (non-blocking):
  - The predicate takes a layer id (`isMeetingLayerId`), not a payload: the layer service only has ids.
  - Fewer `graphics_status` events with reason `browser_input_state`: each manager now publishes only for its own
    runtime (before, every change of the shared runtime made all three managers publish). Format unchanged.
  - A crashed meeting renderer now respawns with its own bus identity (before: the ambient env outside the window).
  - Left alone, out of scope: the meeting bus names are literals again in `renderer/electron-renderer-entry.ts`
    (separate bundle); `intelligence/usage-event-recorder.ts` has a `meeting-` prefix for source ids, not layer ids.
- Handoff to human (if any): none. Not verified on a device: no real renderer child was spawned (the spawn env is
  asserted on the mocked `spawn` call), and neither defect was reproduced on hardware before the fix.

## Verification
- [x] Tests pass: `npm run test:jest` - 249 suites, 3196 tests passed; `npm run test:release-contracts` - 142 passed
- [x] Lint / type-check pass: `npm run lint` exit 0, `npm run build:bridge` (tsc) exit 0
- [x] Browser-verified (if UI-affecting): not UI-affecting
- [x] Bug reproduced before the fix, gone after: with only the production files reverted to dev, the eight touched
      test suites fail with 28 tests (shared runtime configured and Studio layers gone; env changed inside the
      configure; meeting send not executed while the Studio configure runs; spawn env missing); green with the fix
