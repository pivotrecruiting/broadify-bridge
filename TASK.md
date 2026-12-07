# Task: Delete meeting content from the bridge (`meeting_media_delete`)

## Raw request
Product owner (2026-12-07): "Everything I can upload on the scene page I must also be able to delete there."
Logos and backgrounds (Supabase assets) can already be deleted on `/scene`. Content (presentations, videos) lives
in the bridge's local media library (`meeting_media_fetch` stores it), and no relay command deletes it.
Local commits only; nothing is pushed, no bridge/helper/renderer instance is started.

## Context
- Customer / project: broadify bridge
- Worktree / branch: ~/broadify-bridge-worktrees/meeting-media-delete,
  feature/meeting-media-delete
- Base branch: dev (a1040b2d)
- Web counterpart: broadify web, branch `fix-scene-content-delete` (shows an update hint on older bridges)
- Relay: unchanged (forwards unknown commands with its default fast policy)

## Plan
1. **Command.** `meeting_media_delete { asset_id }` (snake_case like `meeting_media_get`), wired exactly like
   `meeting_media_get`: strict schema, allowlist, handler case, policy (side effect, fast budget,
   invalidates `meeting.media`), protocol types, docs.
2. **Lane.** The command runs on the `meeting.graphics` lane, the lane of `meeting_content_video_set`, so the
   on-air check below cannot race with a video being put on air.
3. **On air: refuse.** The bridge never changes the program implicitly; content leaves the program only by an
   explicit content command. A missing asset today is a plain command error and the program stays as it is.
   So a delete of content that is on air is refused with `errorCode: "meeting_media_asset_on_air"`:
   - video: `content_source.video.asset_id` (the bridge's own content layer state);
   - presentation: the helper's `program.media_layer` (`enabled`, not `source: "screen"`, same `asset_id`),
     read best effort from `state.get` while the engine runs.
4. **Not found.** An id without a stored asset answers `errorCode: "meeting_media_asset_not_found"`.
   An id with an invalid shape is a validation error, as for `meeting_media_get`.
5. **Render in flight.** A render that finishes after the delete must not bring the asset back: the service
   remembers deleted ids, skips metadata writes for them, and removes the folder again when the render ends.

## Acceptance criteria
1. `meeting_media_delete` is in the allowlist, has a side-effect policy (fast, `meeting.graphics` lane,
   invalidates `meeting.media`), and is handled by the meeting handler (tests).
2. Success removes the asset folder and answers `{ asset_id, deleted: true }`; the asset no longer appears in
   `listAssets` (service test with a real temp dir).
3. Unknown id → `success: false`, `errorCode: "meeting_media_asset_not_found"`; invalid payload → validation
   error (tests).
4. Video on air (content_source) or presentation on air (helper media layer) → `success: false`,
   `errorCode: "meeting_media_asset_on_air"`, nothing deleted (tests). Screen share with the same stale
   asset id does not block (test).
5. A render finishing after the delete leaves no folder and no metadata (service test).
6. Protocol package exports the payload/result types and error codes; relay protocol doc lists the command.
7. `npm run lint`, `npm run test:jest`, `npm run build:protocol`, `npm run build:bridge` pass. No native code
   changes (no ctest needed).

## Review
- Round: 1/3
- Verdict: PASS (all criteria met, checks below run by Claude)
- Must-fix (open): none
- Notes (non-blocking): presentation on-air check reads the helper best effort; a helper that does not answer
  never blocks a delete. Web counterpart shows "update the Bridge" on `error: "Unknown command"`.
- Handoff to human (if any): none

## Verification
- [x] Tests pass: `npm test` -> jest 249 suites / 3324 tests passed; release contracts 142/142 passed
- [x] Lint / type-check pass: `npm run lint` clean; `npm run build:protocol` and `npm run build:bridge` (tsc) clean
- [ ] Browser-verified (if UI-affecting) — n/a (bridge command; no bridge may be started)
- [x] Before/after: without the deleted-id guard the render test fails (folder written back), with it it passes
