#pragma once

#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <functional>
#include <map>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <vector>

namespace broadify::meeting {

// What a control call that opens cameras ended with: the result object it
// answers with, or its error code and text.
struct CameraOpenOutcome {
  bool ok = false;
  // The JSON object of the answer's `result` when ok.
  std::string result;
  std::string errorCode;
  std::string errorMessage;

  static CameraOpenOutcome success(std::string result) {
    CameraOpenOutcome outcome;
    outcome.ok = true;
    outcome.result = std::move(result);
    return outcome;
  }
  static CameraOpenOutcome failure(std::string code, std::string message) {
    CameraOpenOutcome outcome;
    outcome.errorCode = std::move(code);
    outcome.errorMessage = std::move(message);
    return outcome;
  }
};

// queued: waits for the jobs before it. running: its call is opening.
// done / failed: ended with its outcome. replaced: a newer job for the same
// key took its place (`replacedBy`); its own outcome is not reported.
enum class CameraOpenJobState { Queued, Running, Done, Failed, Replaced };

const char *cameraOpenJobStateName(CameraOpenJobState state);

struct CameraOpenJobStatus {
  uint64_t id = 0;
  // The control call ("camera.start", "camera.select", "camera.open_set").
  std::string method;
  CameraOpenJobState state = CameraOpenJobState::Queued;
  // The job that took this one's place, 0 unless replaced.
  uint64_t replacedBy = 0;
  // Since the job was submitted, and since its call began (-1 before).
  int64_t ageMs = 0;
  int64_t runMs = -1;
  // How the call named its cameras: JSON members without braces, e.g.
  // `"stable_key":"k","camera_index":1`; may be empty.
  std::string target;
  // Set for done and failed.
  CameraOpenOutcome outcome;
};

// What a job's call can ask while it runs.
class CameraOpenRun {
 public:
  explicit CameraOpenRun(std::function<bool()> stopped) : stopped_(std::move(stopped)) {}
  // camera.stop was asked for since this job's call began: whatever the call
  // opened has to go again, and the job reports the stop as its error.
  bool stopped() const { return stopped_(); }

 private:
  std::function<bool()> stopped_;
};

// The control calls that open cameras, run off the control thread (rule R9
// of the camera cleanup plan: opening a camera blocks nothing). A call is
// submitted as a job and answered at once; one worker runs the jobs in the
// order they were asked for, as the control thread did before, and the
// outcome of each stays readable by its id.
//
// - One pending job per key (the call and the device it names, or the camera
//   set as a whole): a new job replaces the pending one of its key. A queued
//   one is dropped; one whose call already runs cannot be taken back, so it
//   ends as replaced at once and its outcome is not reported: the new job
//   runs when that call has returned and finds what it left. Whoever waits
//   for a replaced job follows `replacedBy`.
// - A stop (camera.stop) ends every queued job with the outcome it was
//   submitted with for that case, and the call that runs learns of it
//   (CameraOpenRun::stopped).
// - `exclusive()` is the lock a job's call runs under: a control call that
//   still opens cameras on the control thread itself takes it, so two calls
//   never open at the same time.
//
// The class knows nothing about cameras: a job is a function. All methods are
// thread-safe.
class CameraOpenJobs {
 public:
  using Work = std::function<CameraOpenOutcome(const CameraOpenRun &)>;

  struct Request {
    std::string method;
    // Jobs with the same key replace each other.
    std::string key;
    std::string target;
    Work work;
    // The outcome when a stop ends the job before its call began.
    CameraOpenOutcome whenStopped;
  };

  CameraOpenJobs() = default;
  // Drops the queued jobs and waits for the call that runs.
  ~CameraOpenJobs();
  CameraOpenJobs(const CameraOpenJobs &) = delete;
  CameraOpenJobs &operator=(const CameraOpenJobs &) = delete;

  // Queues the job and returns its status (queued, or running when the
  // worker already took it). Never waits for a call.
  CameraOpenJobStatus submit(Request request);
  // A job by its id; nullopt for an id that was never given or whose job
  // ended longer ago than the last kKeptFinished jobs.
  std::optional<CameraOpenJobStatus> status(uint64_t id) const;
  // The jobs that have not ended, and the ones that ended within
  // kShownAfterEnd, oldest first: the `camera_opens` of state.get.
  std::vector<CameraOpenJobStatus> shown() const;
  // camera.stop: ends the queued jobs and tells the running call.
  void stop();
  // No job is queued or running.
  bool idle() const;
  // Blocks until no job is queued or running, at most `timeout`; false when
  // it ran out. For tests and the shutdown.
  bool waitIdle(std::chrono::milliseconds timeout) const;
  // The lock a job's call runs under.
  std::unique_lock<std::mutex> exclusive();

  // Finished jobs kept for status(), and how long shown() lists one.
  static constexpr std::size_t kKeptFinished = 32;
  static constexpr std::chrono::seconds kShownAfterEnd{10};

 private:
  using Clock = std::chrono::steady_clock;

  struct Job {
    uint64_t id = 0;
    std::string method;
    std::string key;
    std::string target;
    Work work;
    CameraOpenOutcome whenStopped;
    CameraOpenJobState state = CameraOpenJobState::Queued;
    uint64_t replacedBy = 0;
    Clock::time_point submittedAt{};
    std::optional<Clock::time_point> startedAt;
    std::optional<Clock::time_point> endedAt;
    CameraOpenOutcome outcome;
  };

  CameraOpenJobStatus statusLocked(const Job &job, Clock::time_point now) const;
  void endLocked(Job &job, CameraOpenJobState state, Clock::time_point now);
  void runWorker();

  // Held while a job's call runs (and by exclusive()).
  std::mutex runMutex_;
  mutable std::mutex mutex_;
  mutable std::condition_variable changed_;
  std::map<uint64_t, Job> jobs_;
  std::deque<uint64_t> queue_;
  // Ended jobs, oldest first, for the kKeptFinished limit.
  std::deque<uint64_t> finished_;
  // The job whose call runs, 0 when none.
  uint64_t runningId_ = 0;
  uint64_t nextId_ = 0;
  // Bumped by stop(): the running call compares it with its value at start.
  uint64_t stopEpoch_ = 0;
  bool shutdown_ = false;
  std::thread worker_;
};

// One job as JSON: {"job":..,"method":..,"state":..,"age_ms":..} with its
// target members, `run_ms` once its call began, `replaced_by`, `result` or
// `error` where it has one.
std::string cameraOpenJobJson(const CameraOpenJobStatus &job);
// A JSON array of jobs.
std::string cameraOpenJobsJson(const std::vector<CameraOpenJobStatus> &jobs);

}  // namespace broadify::meeting
