#pragma once

#include <algorithm>
#include <chrono>
#include <optional>

namespace broadify::meeting {

// The startup grace of a camera capture session. A camera may need several
// seconds after each stream start for its first frame and may pause for
// seconds between its first frames. Judging it in that time (a stall, a
// reopen, a warm switch that closes it) restarts the stream it is waiting
// for.
//
// The grace counts from the session's start, the moment its stream runs in
// the planned format (macOS: startRunning and the format re-apply have
// returned; both may restart the stream), not from its open. It runs
// kCameraStartupGrace from there, and at least kCameraFirstFrameGrace after
// the session's first frame, so a first frame late in the grace still gets
// the pauses that follow it.
//
// Shared by the program loop's stall watch (pipeline/camera_stall_watch.h)
// and the warm switch (camera_warm_switch.h). The macOS reopen worker waits
// as long for a first frame (kCameraReopenFirstFrameTimeout), counted from
// the same start.
using CameraStartupClock = std::chrono::steady_clock;

// Longer than the slowest first frame and the pauses of a camera's first
// seconds that devices have shown.
inline constexpr auto kCameraStartupGrace = std::chrono::seconds(15);
inline constexpr auto kCameraFirstFrameGrace = std::chrono::seconds(8);

// When the grace of a session that started at `startedAt` ends;
// `firstFrameAt`: its first frame, if one came.
inline CameraStartupClock::time_point cameraStartupGraceEnd(
    CameraStartupClock::time_point startedAt,
    std::optional<CameraStartupClock::time_point> firstFrameAt) {
  const CameraStartupClock::time_point fromStart = startedAt + kCameraStartupGrace;
  if (!firstFrameAt) {
    return fromStart;
  }
  return std::max(fromStart, *firstFrameAt + kCameraFirstFrameGrace);
}

}  // namespace broadify::meeting
