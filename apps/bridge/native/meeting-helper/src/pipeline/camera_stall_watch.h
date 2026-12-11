#pragma once

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <map>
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
    const bool frameArrived = tick.latestFrameNs != 0u && tick.latestFrameNs != lastFrameNs_;
    if (tick.latestFrameNs != 0u) {
      lastFrameNs_ = tick.latestFrameNs;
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
    if (tick.paused) {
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
    programStalled_ = stalledIn(CameraStallRole::Program);
    pipStalled_ = stalledIn(CameraStallRole::Pip);
    return reports;
  }

  // No camera runs.
  void clear() {
    watches_.clear();
    programStalled_ = false;
    pipStalled_ = false;
  }

  // state.get camera_stalled / pip_camera_stalled as of the last tick.
  bool programStalled() const { return programStalled_; }
  bool pipStalled() const { return pipStalled_; }

 private:
  struct Watched {
    CameraStallWatch watch;
    // Its role on the last tick it was listed.
    CameraStallRole role = CameraStallRole::Standby;
    // Listed on this tick (false: kept while its open is pending).
    bool listed = false;
  };

  // The camera in `role` on this tick is stalled. A kept camera stands in for
  // its last role only while no listed camera has that role.
  bool stalledIn(CameraStallRole role) const {
    const auto inRole = [role](bool listed) {
      return [role, listed](const auto &entry) {
        return entry.second.listed == listed && entry.second.role == role;
      };
    };
    const auto listed = std::find_if(watches_.begin(), watches_.end(), inRole(true));
    if (listed != watches_.end()) {
      return listed->second.watch.stalled();
    }
    return std::any_of(watches_.begin(), watches_.end(), [&](const auto &entry) {
      return inRole(false)(entry) && entry.second.watch.stalled();
    });
  }

  bool recoveryEnabled_;
  std::map<std::string, Watched> watches_;
  bool programStalled_ = false;
  bool pipStalled_ = false;
};

}  // namespace broadify::meeting
