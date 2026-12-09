# Task: Release the 4K program without the `BRIDGE_MEETING_UHD` switch

## Raw request
Owner decision (2026-12-09): the 4K program (UHD) is released now **without** the planned device test. The release
switch `BRIDGE_MEETING_UHD` goes; the host check (Apple Silicon, at least 16 GB) stays. The device test plan remains
in the design doc as the acceptance test still to run.
Local commits only; nothing is pushed, no bridge/helper/renderer instance is started.

## Context
- Customer / project: broadify bridge
- Worktree / branch: ~/broadify-bridge-worktrees/meeting-uhd-release, feature/meeting-uhd-release
- Base branch: dev (8ff330a7, rc.29)
- Decision record: ADR-0010, addendum "4K nur ohne Keying, macOS" (2026-11-24) and addendum 2026-11-26
  (`camera_uhd_portrait` shares the gate); design `docs/bridge/architecture/meeting-4k-program-design.md`.
- Web app: unchanged; it already reads `program_formats.uhd` and `camera_uhd_portrait` from `get_status`.

## Plan
1. **Switch out.** `meeting-capabilities.ts`: remove `MEETING_UHD_ENV`, `isMeetingUhdReleased` and the `env`
   parameter of `getMeetingProgramFormatLimits`, `getMeetingCameraUhdPortrait` and `getMeetingCapabilities`
   (`MeetingCapabilityDepsT.env`). `uhd` and `camera_uhd_portrait` depend only on the platform (`darwin`) and the
   host check `isMeetingUhdHost` (arm64, at least `MEETING_UHD_MIN_MEMORY_BYTES`); the recording heights keep
   following the encoder probe (`encoder.uhd`).
2. **Plumbing.** `meeting-helper-manager.ts`: `resolveMeetingHelperCameraUhdPortraitArgs` loses its `environment`
   parameter. No other reader of the variable exists in electron, scripts, config or release contracts (grep).
3. **Tests.** `meeting-capabilities.test.ts`: drop the env fixtures and the "reads the switch" case; the gate cases
   become host cases ("darwin + arm64 + 32 GB -> uhd present", "arm64 with 8 GB -> none", "x64 -> none",
   "win32/linux -> none"). Comments in `command-router.test.ts`, `server-registration.test.ts` and the
   helper-manager test lose the switch; the test environment host (this Mac) is what those suites see, so their
   expectations take `isMeetingUhdHost(currentMeetingHost())` into account where `uhd` would now appear.
4. **Docs.** ADR-0010 status + decision note (released 2026-12-09 without device test by owner decision; the device
   test plan in the design doc, section 8, remains the acceptance test to run), ADR README row, design doc header,
   sections 2.6, 6 and 8, portrait design 3.4/9, field checklist, `meeting-status-contract.md`,
   `meeting-recording.md`, `relay-protocol.md`, protocol JSDoc (`packages/protocol/src/index.ts` and the tracked
   `dist/index.d.ts` through `npm run build:protocol`).

## Acceptance criteria
1. No file in the repo reads or names `BRIDGE_MEETING_UHD`, `MEETING_UHD_ENV` or `isMeetingUhdReleased`, except
   the ADR/design history that records that the switch existed and was removed (grep).
2. `getMeetingProgramFormatLimits("darwin", { arch: "arm64", totalMemoryBytes: 32 GB })` reports `uhd`
   `{ 3840, 2160, [25, 30] }`; arm64 with 8 GB, x64 with any memory, and win32/linux report no `uhd` (tests).
3. `getMeetingCameraUhdPortrait` and `capabilities.meeting.camera_uhd_portrait` follow the same gate (tests);
   `resolveMeetingHelperCameraUhdPortraitArgs("darwin", host)` passes `--camera-uhd-portrait-max-fps 30` on a
   qualifying Mac and nothing otherwise (test).
4. The base envelope, `keyer_max_height: 1080` and the recording heights (2160 only with `uhd` and a 4K encoder)
   are unchanged (existing tests still pass).
5. Docs name the release date and the owner decision, and no doc still says the bridge needs the switch.
6. `npm run lint`, `npx jest apps/bridge/src/services/meeting/meeting-capabilities.test.ts` and the other touched
   suites, `npm run test:release-contracts`, `npm run build:protocol`, `npm run build:bridge` pass.

## Review
- Round: 1/3
- Verdict: PASS (all criteria met, checks below run by Claude)
- Must-fix (open): none
- Notes (non-blocking): released without the device test by owner decision; the risk stays with the device test
  (design doc section 8), which is the acceptance test still to run. The two status suites
  (`command-router.test.ts`, `server-registration.test.ts`) now expect `uhd`/`camera_uhd_portrait` depending on the
  machine running the test (`isMeetingUhdHost(currentMeetingHost())`). Two comments in the meeting helper
  (`camera_capture_plan.h`, `camera_capture_plan_test.cpp`) lost the words "release switch"; comments only, no
  native build needed.
- Handoff to human (if any): none. Risk: untested on a device.

## Verification
- [x] Tests pass: `npm run test:jest` -> 249 suites / 3325 tests passed; the four touched suites 268/268;
      `npm run test:release-contracts` 142/142 passed
- [x] Lint / type-check pass: `npm run lint` clean; `npm run build:protocol` and `npm run build:bridge` (tsc) clean
- [ ] Browser-verified (if UI-affecting) — n/a (capability gate; no bridge may be started)
- [x] Before/after: the new test file against the HEAD sources (switch in place) -> 9 failed / 85 passed, each for
      the right reason (no `uhd` / no `camera_uhd_portrait` without the env variable); with the new sources 94/94
