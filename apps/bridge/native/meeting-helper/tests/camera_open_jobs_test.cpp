// The control calls that open cameras as jobs off the control thread
// (CameraOpenJobs, rule R9 of the camera cleanup plan). No camera: a job is a
// function, held open by a gate where a test needs a call that takes long.
//
// Covered: submit answers at once and the jobs run in the order they were
// asked for; one pending job per key (a queued one is dropped, one whose call
// runs ends as replaced and its outcome is not reported); a stop ends the
// queued jobs and tells the running call; the lock a call runs under; the
// status as JSON; how many finished jobs are kept; the destructor.
#include "capture/camera_open_jobs.h"

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdlib>
#include <functional>
#include <iostream>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#define CHECK(expr)                                                     \
  do {                                                                  \
    if (!(expr)) {                                                      \
      std::cerr << "CHECK failed at " << __FILE__ << ":" << __LINE__    \
                << ": " << #expr << "\n";                               \
      std::exit(1);                                                     \
    }                                                                   \
  } while (0)

namespace {

using broadify::meeting::CameraOpenJobs;
using broadify::meeting::CameraOpenJobState;
using broadify::meeting::CameraOpenJobStatus;
using broadify::meeting::CameraOpenOutcome;
using broadify::meeting::CameraOpenRun;
using broadify::meeting::cameraOpenJobJson;
using broadify::meeting::cameraOpenJobsJson;
using std::chrono::milliseconds;
using std::chrono::steady_clock;

// Holds a job's call until the test opens it.
class Gate {
 public:
  void open() {
    std::lock_guard<std::mutex> lock(mutex_);
    open_ = true;
    changed_.notify_all();
  }
  void pass() {
    std::unique_lock<std::mutex> lock(mutex_);
    entered_ = true;
    changed_.notify_all();
    changed_.wait(lock, [this] { return open_; });
  }
  // A call waits in the gate.
  bool waitEntered(milliseconds timeout = milliseconds(5000)) {
    std::unique_lock<std::mutex> lock(mutex_);
    return changed_.wait_for(lock, timeout, [this] { return entered_; });
  }

 private:
  std::mutex mutex_;
  std::condition_variable changed_;
  bool open_ = false;
  bool entered_ = false;
};

// The order the calls ran in.
class RunLog {
 public:
  void add(const std::string &name) {
    std::lock_guard<std::mutex> lock(mutex_);
    names_.push_back(name);
  }
  std::vector<std::string> names() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return names_;
  }

 private:
  mutable std::mutex mutex_;
  std::vector<std::string> names_;
};

CameraOpenJobs::Request request(const std::string &key, CameraOpenJobs::Work work,
                                const std::string &target = "") {
  CameraOpenJobs::Request result;
  result.method = "camera.start";
  result.key = key;
  result.target = target;
  result.work = std::move(work);
  result.whenStopped = CameraOpenOutcome::failure("camera_start_failed", "stopped");
  return result;
}

CameraOpenJobs::Work answer(RunLog &log, const std::string &name) {
  return [&log, name](const CameraOpenRun &) {
    log.add(name);
    return CameraOpenOutcome::success("{\"ok\":true,\"name\":\"" + name + "\"}");
  };
}

CameraOpenJobs::Work gated(RunLog &log, const std::string &name, Gate &gate) {
  return [&log, name, &gate](const CameraOpenRun &) {
    gate.pass();
    log.add(name);
    return CameraOpenOutcome::success("{\"ok\":true,\"name\":\"" + name + "\"}");
  };
}

CameraOpenJobState stateOf(const CameraOpenJobs &jobs, uint64_t id) {
  const std::optional<CameraOpenJobStatus> status = jobs.status(id);
  CHECK(status.has_value());
  return status->state;
}

bool contains(const std::string &value, const std::string &needle) {
  return value.find(needle) != std::string::npos;
}

// Submit never waits for a call, and the jobs run in the order asked for.
void testAnswersAtOnceAndRunsInOrder() {
  RunLog log;
  Gate gate;
  CameraOpenJobs jobs;
  CHECK(jobs.idle() && jobs.shown().empty());

  const auto before = steady_clock::now();
  const CameraOpenJobStatus first = jobs.submit(request("a", gated(log, "a", gate)));
  CHECK(gate.waitEntered());
  const CameraOpenJobStatus second = jobs.submit(request("b", answer(log, "b")));
  const CameraOpenJobStatus third = jobs.submit(request("c", answer(log, "c")));
  CHECK(steady_clock::now() - before < milliseconds(2000));
  CHECK(first.id == 1u && second.id == 2u && third.id == 3u);
  CHECK(second.state == CameraOpenJobState::Queued && second.runMs == -1);
  CHECK(stateOf(jobs, first.id) == CameraOpenJobState::Running);
  CHECK(stateOf(jobs, third.id) == CameraOpenJobState::Queued);
  CHECK(!jobs.idle() && jobs.shown().size() == 3u);
  CHECK(log.names().empty());
  // The status of a running job is read while its call runs.
  CHECK(jobs.status(first.id)->runMs >= 0);

  gate.open();
  CHECK(jobs.waitIdle(milliseconds(5000)));
  CHECK((log.names() == std::vector<std::string>{"a", "b", "c"}));
  const CameraOpenJobStatus done = *jobs.status(first.id);
  CHECK(done.state == CameraOpenJobState::Done && done.outcome.ok);
  CHECK(done.outcome.result == "{\"ok\":true,\"name\":\"a\"}");
  CHECK(stateOf(jobs, third.id) == CameraOpenJobState::Done);
  // A finished job stays shown for a while.
  CHECK(jobs.shown().size() == 3u);
}

// A new job takes the place of the queued job of its key: that one never
// runs and names its successor.
void testReplacesQueuedJob() {
  RunLog log;
  Gate gate;
  CameraOpenJobs jobs;
  const uint64_t blocker = jobs.submit(request("a", gated(log, "a", gate))).id;
  CHECK(gate.waitEntered());
  const uint64_t old = jobs.submit(request("b", answer(log, "b-old"))).id;
  const uint64_t other = jobs.submit(request("c", answer(log, "c"))).id;
  const uint64_t newer = jobs.submit(request("b", answer(log, "b-new"))).id;

  const CameraOpenJobStatus replaced = *jobs.status(old);
  CHECK(replaced.state == CameraOpenJobState::Replaced && replaced.replacedBy == newer);
  CHECK(stateOf(jobs, other) == CameraOpenJobState::Queued);
  CHECK(stateOf(jobs, newer) == CameraOpenJobState::Queued);

  gate.open();
  CHECK(jobs.waitIdle(milliseconds(5000)));
  // The replaced job did not run; the new one runs at the end of the queue.
  CHECK((log.names() == std::vector<std::string>{"a", "c", "b-new"}));
  CHECK(stateOf(jobs, old) == CameraOpenJobState::Replaced);
  CHECK(stateOf(jobs, newer) == CameraOpenJobState::Done);
  CHECK(stateOf(jobs, blocker) == CameraOpenJobState::Done);
}

// A new job also takes the place of the job whose call already runs: that
// call cannot be taken back, so it ends as replaced at once, its outcome is
// not reported, and the new job runs when it has returned.
void testReplacesRunningJob() {
  RunLog log;
  Gate gate;
  CameraOpenJobs jobs;
  const uint64_t old = jobs.submit(request("a", gated(log, "a-old", gate))).id;
  CHECK(gate.waitEntered());
  const CameraOpenJobStatus newer = jobs.submit(request("a", answer(log, "a-new")));

  CHECK(newer.state == CameraOpenJobState::Queued);
  CameraOpenJobStatus replaced = *jobs.status(old);
  CHECK(replaced.state == CameraOpenJobState::Replaced && replaced.replacedBy == newer.id);
  // One pending job for the key is shown as pending.
  int pending = 0;
  for (const CameraOpenJobStatus &job : jobs.shown()) {
    pending += job.state == CameraOpenJobState::Queued || job.state == CameraOpenJobState::Running
                   ? 1
                   : 0;
  }
  CHECK(pending == 1);
  // The new job waits for the call that runs.
  std::this_thread::sleep_for(milliseconds(50));
  CHECK(log.names().empty() && !jobs.idle());

  gate.open();
  CHECK(jobs.waitIdle(milliseconds(5000)));
  CHECK((log.names() == std::vector<std::string>{"a-old", "a-new"}));
  replaced = *jobs.status(old);
  CHECK(replaced.state == CameraOpenJobState::Replaced && replaced.replacedBy == newer.id);
  CHECK(!replaced.outcome.ok && replaced.outcome.result.empty());
  const CameraOpenJobStatus done = *jobs.status(newer.id);
  CHECK(done.state == CameraOpenJobState::Done);
  CHECK(done.outcome.result == "{\"ok\":true,\"name\":\"a-new\"}");
  // A chain: whoever waits for the first job reaches the last one.
  CHECK(contains(cameraOpenJobJson(replaced), "\"replaced_by\":" + std::to_string(newer.id)));
}

// A stop ends every queued job with the outcome it was submitted with for
// that case; the call that runs learns of it and still reports its outcome.
void testStop() {
  RunLog log;
  Gate gate;
  CameraOpenJobs jobs;
  std::atomic<bool> stoppedBefore{true};
  std::atomic<bool> stoppedAfter{false};
  const uint64_t running =
      jobs.submit(request("a", [&](const CameraOpenRun &run) {
            stoppedBefore = run.stopped();
            gate.pass();
            stoppedAfter = run.stopped();
            return CameraOpenOutcome::failure("camera_start_failed", "ended by the stop");
          })).id;
  CHECK(gate.waitEntered());
  const uint64_t queued = jobs.submit(request("b", answer(log, "b"))).id;

  jobs.stop();
  const CameraOpenJobStatus ended = *jobs.status(queued);
  CHECK(ended.state == CameraOpenJobState::Failed);
  CHECK(ended.outcome.errorCode == "camera_start_failed" && ended.outcome.errorMessage == "stopped");
  CHECK(stateOf(jobs, running) == CameraOpenJobState::Running);

  gate.open();
  CHECK(jobs.waitIdle(milliseconds(5000)));
  CHECK(!stoppedBefore && stoppedAfter);
  CHECK(log.names().empty());
  const CameraOpenJobStatus failed = *jobs.status(running);
  CHECK(failed.state == CameraOpenJobState::Failed);
  CHECK(failed.outcome.errorMessage == "ended by the stop");

  // A job submitted after the stop runs, and its call sees no stop.
  std::atomic<bool> laterStopped{true};
  const uint64_t later =
      jobs.submit(request("a", [&](const CameraOpenRun &run) {
            laterStopped = run.stopped();
            return CameraOpenOutcome::success("{\"ok\":true}");
          })).id;
  CHECK(jobs.waitIdle(milliseconds(5000)));
  CHECK(!laterStopped && stateOf(jobs, later) == CameraOpenJobState::Done);
}

// A call on the control thread that opens cameras itself takes the lock a
// job's call runs under: the job waits for it, and it waits for the job.
void testExclusive() {
  RunLog log;
  CameraOpenJobs jobs;
  uint64_t id = 0;
  {
    const std::unique_lock<std::mutex> exclusive = jobs.exclusive();
    id = jobs.submit(request("a", answer(log, "a"))).id;
    std::this_thread::sleep_for(milliseconds(100));
    CHECK(log.names().empty());
    CHECK(stateOf(jobs, id) != CameraOpenJobState::Done);
  }
  CHECK(jobs.waitIdle(milliseconds(5000)));
  CHECK(stateOf(jobs, id) == CameraOpenJobState::Done);

  Gate gate;
  (void)jobs.submit(request("b", gated(log, "b", gate)));
  CHECK(gate.waitEntered());
  std::atomic<bool> taken{false};
  std::thread control([&] {
    const std::unique_lock<std::mutex> exclusive = jobs.exclusive();
    taken = true;
  });
  std::this_thread::sleep_for(milliseconds(100));
  CHECK(!taken);
  gate.open();
  control.join();
  CHECK(taken);
  CHECK(jobs.waitIdle(milliseconds(5000)));
}

// The status as JSON, an unknown id, and how many finished jobs are kept.
void testStatusJson() {
  RunLog log;
  CameraOpenJobs jobs;
  const uint64_t done =
      jobs.submit(request("a", answer(log, "a"), "\"stable_key\":\"key-a\",\"camera_index\":1"))
          .id;
  const uint64_t failed = jobs.submit(request("b", [](const CameraOpenRun &) {
                                return CameraOpenOutcome::failure("camera_start_failed",
                                                                  "Camera \"B\" failed.");
                              })).id;
  CHECK(jobs.waitIdle(milliseconds(5000)));

  const std::string doneJson = cameraOpenJobJson(*jobs.status(done));
  CHECK(contains(doneJson, "{\"job\":" + std::to_string(done) + ",\"method\":\"camera.start\""));
  CHECK(contains(doneJson, "\"state\":\"done\""));
  CHECK(contains(doneJson, "\"age_ms\":") && contains(doneJson, "\"run_ms\":"));
  CHECK(contains(doneJson, "\"stable_key\":\"key-a\",\"camera_index\":1"));
  CHECK(contains(doneJson, "\"result\":{\"ok\":true,\"name\":\"a\"}"));
  CHECK(!contains(doneJson, "\"error\"") && !contains(doneJson, "replaced_by"));

  const std::string failedJson = cameraOpenJobJson(*jobs.status(failed));
  CHECK(contains(failedJson, "\"state\":\"failed\""));
  CHECK(contains(failedJson,
                 "\"error\":{\"code\":\"camera_start_failed\",\"message\":\"Camera \\\"B\\\" "
                 "failed.\"}"));
  CHECK(!contains(failedJson, "\"result\""));

  const std::string all = cameraOpenJobsJson(jobs.shown());
  CHECK(all.front() == '[' && all.back() == ']');
  CHECK(contains(all, "\"job\":" + std::to_string(done)) &&
        contains(all, "\"job\":" + std::to_string(failed)));
  CHECK(cameraOpenJobsJson({}) == "[]");

  CHECK(!jobs.status(0).has_value() && !jobs.status(999).has_value());
  // Only the newest finished jobs are kept.
  for (size_t index = 0; index < CameraOpenJobs::kKeptFinished; ++index) {
    (void)jobs.submit(request("k" + std::to_string(index), answer(log, "k")));
  }
  CHECK(jobs.waitIdle(milliseconds(10000)));
  CHECK(!jobs.status(done).has_value() && !jobs.status(failed).has_value());
  CHECK(jobs.shown().size() == CameraOpenJobs::kKeptFinished);
}

// The destructor waits for the call that runs and drops the queued jobs.
void testDestructor() {
  RunLog log;
  Gate gate;
  std::thread opener;
  {
    CameraOpenJobs jobs;
    (void)jobs.submit(request("a", gated(log, "a", gate)));
    CHECK(gate.waitEntered());
    (void)jobs.submit(request("b", answer(log, "b")));
    opener = std::thread([&gate] {
      std::this_thread::sleep_for(milliseconds(100));
      gate.open();
    });
  }
  opener.join();
  CHECK((log.names() == std::vector<std::string>{"a"}));
}

}  // namespace

int main() {
  testAnswersAtOnceAndRunsInOrder();
  testReplacesQueuedJob();
  testReplacesRunningJob();
  testStop();
  testExclusive();
  testStatusJson();
  testDestructor();
  std::cout << "camera_open_jobs_test passed" << std::endl;
  return 0;
}
