#pragma once

#include "capture/camera_startup_grace.h"

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <map>
#include <optional>
#include <string>
#include <vector>

namespace broadify::meeting {

// The program loop's watch over every open camera: when a camera counts as
// stalled (delivers no frame, reports no error) and when its reopen is due.
// Pure, so the tick-by-tick test drives it the way the loop does.
//
// - Stall time counts only while the program loop ticks: the time between two
//   ticks counts at most kCameraStallMaxTickGap, so a sleep or a blocked
//   picture thread is no stall time.
// - Only a real frame ends a stall. A tick without a frame never resets the
//   count.
// - A camera is stalled after kCameraStallWindow without a frame. Its reopen
//   is due after kCameraStallWindowsBeforeReopen such windows; the next one
//   needs as many windows again and 5 s after the previous reopen, then 10 s,
//   20 s and 30 s. The backoff stays with the camera while it is open.
// - A window that begins while a virtual-camera client reads the program and
//   the program camera delivered at least kCameraStallVcamUsableFps in its
//   last rate window does not count toward the reopen.
// - A tick while an open of the camera is pending (a reopen job waits or runs,
//   a control call opens it) or while the wake grace runs does not count.
// - Startup grace (capture/camera_startup_grace.h), for backends that report
//   their capture sessions (sessionId): a new session (a control call or a
//   reopen opened the camera) is judged on its own, and no tick counts while
//   its grace runs: kCameraStallStartupGrace after its start, and at least
//   kCameraFirstFrameGrace after its first frame, before or after that
//   frame. A camera may need several seconds after each stream start for its
//   first frame and may pause for seconds between its first frames; a stall
//   or a reopen in that time would restart the stream it is waiting for. A
//   stall reported before the new session stays until a frame comes. After
//   the grace the usual rules apply: a camera that never delivered is
//   stalled 1.5 s later and its reopen is due after two windows, with the
//   backoff it already has. A camera that runs past the grace and then stops
//   (another app reconfigured it) is stalled after 1.5 s as before.

using CameraStallClock = std::chrono::steady_clock;

inline constexpr auto kCameraStallWindow = std::chrono::milliseconds(1500);
inline constexpr uint32_t kCameraStallWindowsBeforeReopen = 2u;
inline constexpr auto kCameraStallMaxTickGap = std::chrono::milliseconds(250);
inline constexpr auto kCameraStallFirstBackoff = std::chrono::seconds(5);
inline constexpr auto kCameraStallMaxBackoff = std::chrono::seconds(30);
inline constexpr double kCameraStallVcamUsableFps = 10.0;
// After a wake or an unlock of the machine (camera.wake) the watch does not
// count for this long: a session the system resumes by itself is no stall.
inline constexpr auto kCameraWakeGrace = std::chrono::milliseconds(3000);
// After the start of a capture session the watch does not count for this
// long, and not until kCameraFirstFrameGrace after its first frame (startup
// grace above).
inline constexpr auto kCameraStallStartupGrace = kCameraStartupGrace;

// One camera on one program tick.
struct CameraStallTick {
  CameraStallClock::time_point at{};
  // Capture time of the camera's newest frame, 0 before its first. A value
  // other than the one of the previous tick is a new frame.
  uint64_t latestFrameNs = 0;
  // An open is pending or the wake grace runs: the tick does not count.
  bool paused = false;
  // The virtual-camera rule above holds on this tick.
  bool vcamHoldsPicture = false;
  // The capture session `latestFrameNs` belongs to, unique per open (0: the
  // backend reports no sessions, no startup grace), and when its stream
  // started in the planned format (CameraStreamStatus::sessionStartedAt;
  // the newest value counts).
  uint64_t sessionId = 0;
  CameraStallClock::time_point sessionStartedAt{};
};

// What one tick means for the camera.
struct CameraStallStep {
  // The camera became stalled on this tick (reported once per stall).
  bool stalled = false;
  // A frame ended a reported stall.
  bool recovered = false;
  bool reopenDue = false;
};

class CameraStallWatch {
 public:
  CameraStallStep tick(const CameraStallTick &tick) {
    CameraStallStep step;
    if (tick.sessionId != 0u && tick.sessionId != sessionId_) {
      // A new session: counted on its own once its startup grace is over.
      // The stall flag and the reopen backoff stay with the camera.
      sessionId_ = tick.sessionId;
      sessionFirstFrameAt_.reset();
      withoutFrame_ = CameraStallClock::duration::zero();
      windows_ = 0u;
      windowsTowardReopen_ = 0u;
    }
    if (tick.sessionId != 0u) {
      // A session whose start has not returned yet reports the read time,
      // up to kCameraSessionStartBudget after its open.
      sessionStartedAt_ = tick.sessionStartedAt;
    }
    const bool frameArrived = tick.latestFrameNs != 0u && tick.latestFrameNs != lastFrameNs_;
    if (tick.latestFrameNs != 0u) {
      lastFrameNs_ = tick.latestFrameNs;
    }
    if (frameArrived && sessionId_ != 0u && !sessionFirstFrameAt_) {
      sessionFirstFrameAt_ = tick.at;
    }
    const CameraStallClock::duration sinceLastTick =
        lastTickAt_ == CameraStallClock::time_point{}
            ? CameraStallClock::duration::zero()
            : std::clamp<CameraStallClock::duration>(tick.at - lastTickAt_,
                                                     CameraStallClock::duration::zero(),
                                                     kCameraStallMaxTickGap);
    lastTickAt_ = tick.at;
    if (frameArrived) {
      step.recovered = stalled_;
      stalled_ = false;
      withoutFrame_ = CameraStallClock::duration::zero();
      windows_ = 0u;
      windowsTowardReopen_ = 0u;
      return step;
    }
    if (tick.paused || starting(tick.at)) {
      return step;
    }
    withoutFrame_ += sinceLastTick;
    if (!stalled_ && withoutFrame_ >= kCameraStallWindow) {
      stalled_ = true;
      step.stalled = true;
    }
    const uint64_t windows = static_cast<uint64_t>(withoutFrame_ / kCameraStallWindow);
    if (windows > windows_) {
      if (!tick.vcamHoldsPicture) {
        windowsTowardReopen_ += static_cast<uint32_t>(windows - windows_);
      }
      windows_ = windows;
    }
    if (windowsTowardReopen_ >= kCameraStallWindowsBeforeReopen &&
        (reopens_ == 0u || tick.at - lastReopenAt_ >= backoff_)) {
      step.reopenDue = true;
      windowsTowardReopen_ = 0u;
      lastReopenAt_ = tick.at;
      if (++reopens_ > 1u) {
        backoff_ = std::min<CameraStallClock::duration>(backoff_ * 2, kCameraStallMaxBackoff);
      }
    }
    return step;
  }

  bool stalled() const { return stalled_; }
  // Counted time without a frame.
  CameraStallClock::duration withoutFrame() const { return withoutFrame_; }
  uint32_t reopens() const { return reopens_; }
  // The startup grace of the current session runs at `at`.
  bool starting(CameraStallClock::time_point at) const {
    return sessionId_ != 0u && at < cameraStartupGraceEnd(sessionStartedAt_, sessionFirstFrameAt_);
  }

 private:
  CameraStallClock::time_point lastTickAt_{};
  uint64_t lastFrameNs_ = 0u;
  CameraStallClock::duration withoutFrame_ = CameraStallClock::duration::zero();
  // Whole stall windows in withoutFrame_ seen so far.
  uint64_t windows_ = 0u;
  uint32_t windowsTowardReopen_ = 0u;
  bool stalled_ = false;
  uint32_t reopens_ = 0u;
  CameraStallClock::time_point lastReopenAt_{};
  CameraStallClock::duration backoff_ = kCameraStallFirstBackoff;
  // The current session (0: none reported), its start and its first frame
  // as this watch saw it.
  uint64_t sessionId_ = 0u;
  CameraStallClock::time_point sessionStartedAt_{};
  std::optional<CameraStallClock::time_point> sessionFirstFrameAt_;
};

enum class CameraStallRole { Program, Pip, Standby };

inline const char *cameraStallRoleName(CameraStallRole role) {
  switch (role) {
    case CameraStallRole::Program:
      return "program";
    case CameraStallRole::Pip:
      return "pip";
    case CameraStallRole::Standby:
      return "standby";
  }
  return "standby";
}

// One open camera as the loop sees it on one tick.
struct CameraStallStream {
  std::string stableKey;
  int cameraIndex = -1;
  CameraStallRole role = CameraStallRole::Standby;
  uint64_t latestFrameNs = 0;
  // Its capture session (CameraStallTick); 0 for a backend without sessions.
  uint64_t sessionId = 0;
  CameraStallClock::time_point sessionStartedAt{};
};

// A step of one camera that the loop reports (and acts on).
struct CameraStallReport {
  std::string stableKey;
  int cameraIndex = -1;
  CameraStallRole role = CameraStallRole::Standby;
  CameraStallStep step;
  int64_t withoutFrameMs = 0;
  uint32_t reopens = 0u;
};

// One watch per open camera, by stable key. With recovery off (the switch
// BROADIFY_MEETING_STALL_RECOVERY, off by default on Windows) stalls are
// reported but no reopen is ever due.
class CameraStallWatches {
 public:
  explicit CameraStallWatches(bool recoveryEnabled) : recoveryEnabled_(recoveryEnabled) {}

  // One program tick over every open camera. `pendingOpens` names the cameras
  // an open is pending for: they are not counted, and one whose session is
  // gone meanwhile (a reopen closed it) keeps its watch and its role. Any
  // other camera missing from `streams` is no longer open: its watch goes.
  // Returns the cameras whose step has something to report.
  std::vector<CameraStallReport> tick(CameraStallClock::time_point at,
                                      const std::vector<CameraStallStream> &streams,
                                      const std::vector<std::string> &pendingOpens,
                                      bool graceActive, bool vcamHoldsProgramPicture) {
    const auto pending = [&pendingOpens](const std::string &stableKey) {
      return std::find(pendingOpens.begin(), pendingOpens.end(), stableKey) !=
             pendingOpens.end();
    };
    std::vector<CameraStallReport> reports;
    std::map<std::string, Watched> open;
    for (const CameraStallStream &stream : streams) {
      const auto known = watches_.find(stream.stableKey);
      const auto [entry, added] = open.emplace(
          stream.stableKey, known == watches_.end() ? Watched{} : known->second);
      if (!added) {
        continue;  // One watch per camera, one tick per program tick.
      }
      Watched &watched = entry->second;
      watched.role = stream.role;
      watched.listed = true;
      CameraStallTick tick;
      tick.at = at;
      tick.latestFrameNs = stream.latestFrameNs;
      tick.sessionId = stream.sessionId;
      tick.sessionStartedAt = stream.sessionStartedAt;
      tick.paused = graceActive || pending(stream.stableKey);
      tick.vcamHoldsPicture =
          stream.role == CameraStallRole::Program && vcamHoldsProgramPicture;
      CameraStallStep step = watched.watch.tick(tick);
      step.reopenDue = step.reopenDue && recoveryEnabled_;
      if (step.stalled || step.recovered || step.reopenDue) {
        CameraStallReport report;
        report.stableKey = stream.stableKey;
        report.cameraIndex = stream.cameraIndex;
        report.role = stream.role;
        report.step = step;
        report.withoutFrameMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                                    watched.watch.withoutFrame())
                                    .count();
        report.reopens = watched.watch.reopens();
        reports.push_back(std::move(report));
      }
    }
    for (const auto &[stableKey, watched] : watches_) {
      if (pending(stableKey) && open.count(stableKey) == 0u) {
        Watched carried = watched;
        carried.listed = false;
        open.emplace(stableKey, std::move(carried));
      }
    }
    watches_ = std::move(open);
    const auto stalled = [](const CameraStallWatch &watch) { return watch.stalled(); };
    programStalled_ = holdsIn(CameraStallRole::Program, stalled);
    pipStalled_ = holdsIn(CameraStallRole::Pip, stalled);
    programStarting_ = holdsIn(CameraStallRole::Program,
                               [at](const CameraStallWatch &watch) { return watch.starting(at); });
    return reports;
  }

  // No camera runs.
  void clear() {
    watches_.clear();
    programStalled_ = false;
    pipStalled_ = false;
    programStarting_ = false;
  }

  // state.get camera_stalled / pip_camera_stalled as of the last tick.
  bool programStalled() const { return programStalled_; }
  bool pipStalled() const { return pipStalled_; }
  // The program camera's session was in its startup grace on the last tick
  // (never for a backend without sessions). camera.start does not restart it
  // meanwhile, even while a stall from before that session is still shown.
  bool programStarting() const { return programStarting_; }

 private:
  struct Watched {
    CameraStallWatch watch;
    // Its role on the last tick it was listed.
    CameraStallRole role = CameraStallRole::Standby;
    // Listed on this tick (false: kept while its open is pending).
    bool listed = false;
  };

  // `holds` is true of the camera in `role` on this tick (stalled, starting).
  // A kept camera stands in for its last role only while no listed camera
  // has that role.
  template <typename Predicate>
  bool holdsIn(CameraStallRole role, Predicate holds) const {
    const auto inRole = [role](bool listed) {
      return [role, listed](const auto &entry) {
        return entry.second.listed == listed && entry.second.role == role;
      };
    };
    const auto listed = std::find_if(watches_.begin(), watches_.end(), inRole(true));
    if (listed != watches_.end()) {
      return holds(listed->second.watch);
    }
    return std::any_of(watches_.begin(), watches_.end(), [&](const auto &entry) {
      return inRole(false)(entry) && holds(entry.second.watch);
    });
  }

  bool recoveryEnabled_;
  std::map<std::string, Watched> watches_;
  bool programStalled_ = false;
  bool pipStalled_ = false;
  bool programStarting_ = false;
};

}  // namespace broadify::meeting
