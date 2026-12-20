# Task: the live program helper does not crash on an NTSC frame rate (`fix/pgm-uvc-frame-duration`)

## Raw request

Product owner, 2026-12-20, with the bridge RC 0.27.3-rc.32 and an ATEM Mini on USB-C: "PGM helper crashed and did
not recover after 3 restart attempts." Then: "ja, bau beide fixes."

## Context

- Worktree `continuity` (it holds a build of the pgm helper), branch `fix/pgm-uvc-frame-duration` from `origin/dev`
  20729e65 (rc.32). Nothing is pushed.
- Crash reports (`~/Library/Logs/DiagnosticReports/BroadifyPgmHelper-2026-12-20-*.ips`): SIGABRT from an uncaught
  Objective-C exception in `-[AVCaptureDALDevice setActiveVideoMinFrameDuration:]`, called by
  `UvcVideoSource::start` while the source "Blackmagic Design" (the ATEM's USB webcam, UVC 0x1EDB:0xBE95) was
  selected.
- Cause, from the code: the helper rebuilt the frame duration from the rate as a decimal,
  `CMTimeMake(1000, fps * 1000)`. For 29.97 fps that is 1000/29970 s, the device states 1001/30000 s; AVFoundation
  throws for a duration outside the announced ranges. Integer rates (25, 30, 50) were exact, NTSC rates were not.
  The bridge restarted the helper three times with the same source, then gave up.
- The meeting helper already guards the same call (`applyFormatToDevice`, `@try`/`@catch`).

## Acceptance criteria

- [x] The frame duration is the one the device states for its fastest range (`fastestFrameDuration`), never rebuilt
      from a decimal rate.
- [x] An exception while setting format or duration is caught; the device keeps its own rate and the helper emits
      `pgm_format_apply_failed` with the reason instead of aborting.
- [x] Unit test of `fastestFrameDuration` (NTSC rates, fastest range, invalid ranges, none).
- [x] `npm run test:pgm-helper-native` green; `npm run lint` and the jest suite unaffected.

## Verification

See the commit; nothing was tried with a device.

Round: 1/3
