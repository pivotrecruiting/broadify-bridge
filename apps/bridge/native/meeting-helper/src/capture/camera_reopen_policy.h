#pragma once

#include <algorithm>
#include <array>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <map>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace broadify::meeting {

// Decision for committing a successfully reopened camera capture session.
// Pure and platform-neutral so the MediaFoundation-free unit test covers it.
struct CameraReopenCommit {
  int newProgramIndex = 0;
  bool becomesProgram = false;
  int staleSessionIndex = -1;
};

// sessionCameraIds maps each open session index to its device cameraId
// (symbolic link). The reopened camera takes the program slot only when it
// WAS the program camera — matched by device id, never by index, because
// indices shift on re-enumeration after replug. A leftover session of the
// same device under a different index is reported as stale so the caller can
// erase it (otherwise activeCameraSet() keeps announcing a ghost camera).
inline CameraReopenCommit resolveCameraReopenCommit(
    const std::map<int, std::string> &sessionCameraIds, int programIndex,
    const std::string &programCameraId, const std::string &reopenedCameraId,
    int reopenedNewIndex) {
  CameraReopenCommit commit;
  commit.becomesProgram =
      !programCameraId.empty() && reopenedCameraId == programCameraId;
  commit.newProgramIndex =
      commit.becomesProgram ? reopenedNewIndex : programIndex;
  for (const auto &entry : sessionCameraIds) {
    if (entry.second == reopenedCameraId && entry.first != reopenedNewIndex) {
      commit.staleSessionIndex = entry.first;
      break;
    }
  }
  return commit;
}

// Waits between the attempts of one reopen job: 0.5 s, 1 s, 2 s, then 5 s
// for every further attempt.
inline constexpr std::array<std::chrono::milliseconds, 4> kCameraReopenBackoffs{
    std::chrono::milliseconds(500), std::chrono::milliseconds(1000),
    std::chrono::milliseconds(2000), std::chrono::milliseconds(5000)};

// A pending reopen of one camera device (after a stall, a runtime error or a
// disconnect).
struct CameraReopenJob {
  std::string cameraId;
  int lastIndex = -1;
  uint32_t width = 0;
  uint32_t height = 0;
  uint32_t fps = 0;
  std::string reason;
  // Attempts made so far.
  size_t attempt = 0;
  std::chrono::steady_clock::time_point scheduledAt{};
  std::chrono::steady_clock::time_point nextAt{};
};

// The camera reopened by itself: it delivered a frame after its job was
// scheduled, so the job ends without an attempt (a fresh session is never
// closed by a recovery).
inline bool cameraReopenJobObsolete(const CameraReopenJob &job,
                                    std::chrono::steady_clock::time_point lastFrameAt) {
  return lastFrameAt > job.scheduledAt;
}

// The reopen jobs of one camera backend, by device id, and who may open a
// device: the backend's reopen worker or a control call (start, startSet).
// The backend keeps it under its lock and waits on its own condition. Audit
// cluster "macOS reopen worker not coordinated with control calls":
// - At most one job per device; scheduling it again changes nothing.
// - The worker attempts one job at a time and none while a control call
//   opens cameras. A control call first stops new attempts, then waits for a
//   running one to end (join), so a device never gets a second session
//   beside a reopen.
// - A control call that commits a session for a device ends its job; a
//   camera set ends the jobs of the devices it does not ask for.
// - A failed attempt always leaves its job with the next backoff, so a camera
//   under recovery is never left without a pending job.
// - While a device has a job or a control call opens it, an open of it is
//   pending: the program loop's stall watch does not count it.
class CameraReopenJobs {
 public:
  using Clock = std::chrono::steady_clock;

  // Queues `job` for its device unless the device has one; false then.
  bool schedule(CameraReopenJob job, Clock::time_point now) {
    if (jobs_.count(job.cameraId) > 0u) {
      return false;
    }
    job.attempt = 0;
    job.scheduledAt = now;
    job.nextAt = now + kCameraReopenBackoffs[0];
    const std::string cameraId = job.cameraId;
    jobs_.emplace(cameraId, std::move(job));
    return true;
  }

  // The device came back (connect notification): its job is due now.
  bool wake(const std::string &cameraId, Clock::time_point now) {
    const auto job = jobs_.find(cameraId);
    if (job == jobs_.end()) {
      return false;
    }
    job->second.nextAt = now;
    return true;
  }

  // The earliest due job, now attempting; nullopt while a control call opens
  // cameras, while an attempt runs, or when no job is due.
  std::optional<CameraReopenJob> takeDue(Clock::time_point now) {
    const std::optional<Clock::time_point> due = nextDueAt();
    if (!due || *due > now) {
      return std::nullopt;
    }
    const auto job = earliest();
    attempting_ = job->first;
    return job->second;
  }

  // When takeDue can hand out the next job; nullopt: not before a control
  // call or an attempt ends, or no job at all.
  std::optional<Clock::time_point> nextDueAt() const {
    if (controlDepth_ > 0u || attempting_ || jobs_.empty()) {
      return std::nullopt;
    }
    return earliest()->second.nextAt;
  }

  bool attempting() const { return attempting_.has_value(); }

  // The running attempt ended: reopened (or obsolete) ends its job, a failure
  // keeps it with the next backoff.
  void finishAttempt(bool reopened, Clock::time_point now) {
    if (!attempting_) {
      return;
    }
    const auto job = jobs_.find(*attempting_);
    attempting_.reset();
    if (job == jobs_.end()) {
      return;  // Ended meanwhile (stop).
    }
    if (reopened) {
      jobs_.erase(job);
      return;
    }
    job->second.attempt += 1u;
    const size_t step = std::min(job->second.attempt, kCameraReopenBackoffs.size() - 1u);
    job->second.nextAt = now + kCameraReopenBackoffs[step];
  }

  // A control call begins to open `cameraIds` (calls nest): no attempt
  // starts from here on. It must wait until attempting() is false before it
  // touches a device.
  void beginControl(const std::vector<std::string> &cameraIds) {
    ++controlDepth_;
    controlOpening_.insert(controlOpening_.end(), cameraIds.begin(), cameraIds.end());
  }

  void endControl() {
    if (controlDepth_ > 0u && --controlDepth_ == 0u) {
      controlOpening_.clear();
    }
  }

  // A control call committed a session for the device: its job ends.
  void end(const std::string &cameraId) { jobs_.erase(cameraId); }

  // A camera set asks for exactly `wanted`: the jobs of other devices end.
  void keepOnly(const std::vector<std::string> &wanted) {
    for (auto job = jobs_.begin(); job != jobs_.end();) {
      if (std::find(wanted.begin(), wanted.end(), job->first) == wanted.end() &&
          attempting_ != job->first) {
        job = jobs_.erase(job);
      } else {
        ++job;
      }
    }
  }

  bool has(const std::string &cameraId) const { return jobs_.count(cameraId) > 0u; }
  bool empty() const { return jobs_.empty(); }

  // Devices an open is pending for: a job waits or runs, or a control call
  // opens them.
  std::vector<std::string> pendingOpens() const {
    std::vector<std::string> devices;
    for (const auto &job : jobs_) {
      devices.push_back(job.first);
    }
    for (const std::string &cameraId : controlOpening_) {
      if (std::find(devices.begin(), devices.end(), cameraId) == devices.end()) {
        devices.push_back(cameraId);
      }
    }
    return devices;
  }

  // Every job ends (stop, nothing runs any more); a control call in progress
  // keeps its hold.
  void clear() { jobs_.clear(); }

 private:
  std::map<std::string, CameraReopenJob>::const_iterator earliest() const {
    return std::min_element(jobs_.begin(), jobs_.end(), [](const auto &a, const auto &b) {
      return a.second.nextAt < b.second.nextAt;
    });
  }

  std::map<std::string, CameraReopenJob> jobs_;
  std::optional<std::string> attempting_;
  size_t controlDepth_ = 0u;
  std::vector<std::string> controlOpening_;
};

}  // namespace broadify::meeting
