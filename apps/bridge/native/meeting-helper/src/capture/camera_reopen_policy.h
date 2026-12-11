#pragma once

#include <algorithm>
#include <array>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <iterator>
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

// How long one reopen attempt waits for the new session's first frame,
// counted from the session's start (as the startup grace), before it counts
// as failed and closes that session. A camera may need several seconds after
// each stream start for its first frame; a shorter wait closed sessions that
// were about to deliver, and every next attempt started the stream and the
// wait anew. The attempts of other devices go on meanwhile; a control call
// on the device (or a camera set) joins the attempt, so it may wait up to
// this long plus the session start.
inline constexpr auto kCameraReopenFirstFrameTimeout = std::chrono::seconds(15);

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

// The two control calls that open a camera set at one size: a camera set
// (startSet: camera.open_set, a first start) and a re-plan of the open
// cameras in another size (reopen: keyer.configure, camera.rotation.set,
// camera.start with recapture).
enum class CameraSetCall { Set, Replan };

// What a control call holds while it opens cameras: the devices it opens
// (start), or every device (a camera set or a re-plan, which may close or
// reopen any open camera).
struct CameraControlHold {
  std::vector<std::string> cameraIds;
  bool wholeSet = false;
};

// The reopen jobs of one camera backend, by device id, and who may open a
// device: the backend's reopen worker or a control call (start, startSet).
// The backend keeps it under its lock and waits on its own condition. Audit
// cluster "macOS reopen worker not coordinated with control calls":
// - At most one job per device; scheduling it again changes nothing.
// - At most one attempt per device, never one of a device a control call
//   holds. The attempts of different devices run side by side: one that
//   waits for its first frame (up to kCameraReopenFirstFrameTimeout) does
//   not hold up the reopen of another camera. A control call first holds its
//   devices, then waits for a running attempt on one of them to end (join),
//   so a device never gets a second session beside a reopen. A call on
//   another device neither waits for nor stops an attempt; a camera set or a
//   re-plan joins every running attempt.
// - A control call that commits a session for a device ends its job. A
//   camera set ends the jobs of the present devices it does not ask for; an
//   absent (unplugged) device keeps its job, since no set can name it. A
//   re-plan of the open cameras in another size ends no job. Every job that
//   stays opens at the size of the last set or re-plan.
// - A failed attempt always leaves its job with the next backoff, so a camera
//   under recovery is never left without a pending job.
// - While a device has a job or a control call opens it, an open of it is
//   pending: the program loop's stall watch does not count it. An attempt
//   waits up to kCameraReopenFirstFrameTimeout for its first frame, so the
//   next attempt never restarts a session that is still starting.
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

  // The earliest due job of a device that no control call holds and that
  // has no running attempt, now attempting; nullopt when no such job is due.
  std::optional<CameraReopenJob> takeDue(Clock::time_point now) {
    const auto job = earliestFree();
    if (job == jobs_.end() || job->second.nextAt > now) {
      return std::nullopt;
    }
    attempting_.push_back(job->first);
    return job->second;
  }

  // When takeDue can hand out the next job; nullopt: not before a control
  // call or an attempt ends, or no job at all.
  std::optional<Clock::time_point> nextDueAt() const {
    const auto job = earliestFree();
    if (job == jobs_.end()) {
      return std::nullopt;
    }
    return job->second.nextAt;
  }

  // An attempt runs (on `cameraId`, or on any device).
  bool attempting() const { return !attempting_.empty(); }
  bool attempting(const std::string &cameraId) const {
    return std::find(attempting_.begin(), attempting_.end(), cameraId) != attempting_.end();
  }

  // The attempt on `cameraId` ended: reopened (or obsolete) ends its job, a
  // failure keeps it with the next backoff.
  void finishAttempt(const std::string &cameraId, bool reopened, Clock::time_point now) {
    const auto running = std::find(attempting_.begin(), attempting_.end(), cameraId);
    if (running == attempting_.end()) {
      return;
    }
    attempting_.erase(running);
    const auto job = jobs_.find(cameraId);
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

  // A control call begins (holds nest): no attempt of a held device starts
  // from here on. The call must wait while mustJoin(hold) before it touches
  // a device.
  void beginControl(const CameraControlHold &hold) {
    wholeSetHolds_ += hold.wholeSet ? 1u : 0u;
    held_.insert(held_.end(), hold.cameraIds.begin(), hold.cameraIds.end());
  }

  void endControl(const CameraControlHold &hold) {
    if (hold.wholeSet && wholeSetHolds_ > 0u) {
      --wholeSetHolds_;
    }
    for (const std::string &cameraId : hold.cameraIds) {
      const auto entry = std::find(held_.begin(), held_.end(), cameraId);
      if (entry != held_.end()) {
        held_.erase(entry);
      }
    }
  }

  // An attempt runs on a device the call holds (a camera set or a re-plan:
  // on any device): it waits for that attempt.
  bool mustJoin(const CameraControlHold &hold) const {
    if (hold.wholeSet) {
      return attempting();
    }
    return std::any_of(hold.cameraIds.begin(), hold.cameraIds.end(),
                       [this](const std::string &cameraId) { return attempting(cameraId); });
  }

  // A control call committed a session for the device: its job ends.
  void end(const std::string &cameraId) { jobs_.erase(cameraId); }

  // A camera set or a re-plan (`call`) opens `requested` out of the
  // `present` devices at width x height @ fps. A set ends the jobs of the
  // present devices it does not ask for (endUnrequested). A re-plan ends
  // none: it asks only for the cameras that have a session, and a camera
  // whose attempt failed has none, so it would lose its next attempt. Every
  // job that stays takes the call's size: a recovering camera comes back at
  // the size of the set (e.g. 1080p once keying is on), its format chosen
  // when the attempt opens it.
  void beginCameraSet(CameraSetCall call, const std::vector<std::string> &requested,
                      const std::vector<std::string> &present, uint32_t width,
                      uint32_t height, uint32_t fps) {
    if (call == CameraSetCall::Set) {
      endUnrequested(requested, present);
    }
    for (auto &job : jobs_) {
      job.second.width = width;
      job.second.height = height;
      job.second.fps = fps;
    }
  }

  // A camera set asks for `requested` out of the `present` devices: the jobs
  // of present devices it does not ask for end, an absent device keeps its
  // job.
  void endUnrequested(const std::vector<std::string> &requested,
                      const std::vector<std::string> &present) {
    for (auto job = jobs_.begin(); job != jobs_.end();) {
      const bool isPresent =
          std::find(present.begin(), present.end(), job->first) != present.end();
      const bool isRequested =
          std::find(requested.begin(), requested.end(), job->first) != requested.end();
      job = isPresent && !isRequested ? jobs_.erase(job) : std::next(job);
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
    for (const std::string &cameraId : held_) {
      if (std::find(devices.begin(), devices.end(), cameraId) == devices.end()) {
        devices.push_back(cameraId);
      }
    }
    return devices;
  }

  // Every job ends (stop, nothing runs any more); a control call in progress
  // keeps its hold, a running attempt ends with finishAttempt.
  void clear() { jobs_.clear(); }

 private:
  // The job takeDue hands out next: none while a camera set holds every
  // device, else the earliest of a device that no call holds and that has
  // no running attempt.
  std::map<std::string, CameraReopenJob>::const_iterator earliestFree() const {
    auto earliest = jobs_.end();
    if (wholeSetHolds_ > 0u) {
      return earliest;
    }
    for (auto job = jobs_.begin(); job != jobs_.end(); ++job) {
      const bool isHeld = std::find(held_.begin(), held_.end(), job->first) != held_.end();
      if (!isHeld && !attempting(job->first) &&
          (earliest == jobs_.end() || job->second.nextAt < earliest->second.nextAt)) {
        earliest = job;
      }
    }
    return earliest;
  }

  std::map<std::string, CameraReopenJob> jobs_;
  // The devices with a running attempt.
  std::vector<std::string> attempting_;
  // Camera sets in progress, and the devices every control call in progress
  // opens (one entry per hold).
  size_t wholeSetHolds_ = 0u;
  std::vector<std::string> held_;
};

}  // namespace broadify::meeting
