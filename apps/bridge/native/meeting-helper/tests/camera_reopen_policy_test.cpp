#include "capture/camera_reopen_policy.h"

#include <algorithm>
#include <chrono>
#include <iostream>
#include <map>
#include <string>
#include <vector>

using broadify::meeting::CameraReopenCommit;
using broadify::meeting::CameraReopenJob;
using broadify::meeting::CameraReopenJobs;
using broadify::meeting::cameraReopenJobObsolete;
using broadify::meeting::resolveCameraReopenCommit;

namespace {

bool expect(bool condition, const char *what) {
  if (!condition) {
    std::cerr << "camera_reopen_policy_test failed: " << what << std::endl;
  }
  return condition;
}

CameraReopenJob jobFor(const std::string &cameraId) {
  CameraReopenJob job;
  job.cameraId = cameraId;
  job.reason = "stalled";
  return job;
}

bool lists(const std::vector<std::string> &devices, const std::string &cameraId) {
  return std::find(devices.begin(), devices.end(), cameraId) != devices.end();
}

// The job table: one job per device, a failure always leaves the job with
// its next backoff, a control call never opens beside an attempt (it stops
// new ones and joins the running one) and ends the job of a device it
// commits.
bool testReopenJobs() {
  using std::chrono::milliseconds;
  bool ok = true;
  const auto t0 = std::chrono::steady_clock::time_point{} + std::chrono::seconds(100);

  CameraReopenJobs jobs;
  ok &= expect(jobs.schedule(jobFor("cam-a"), t0), "a job is scheduled");
  ok &= expect(!jobs.schedule(jobFor("cam-a"), t0 + milliseconds(10)),
               "at most one job per device");
  ok &= expect(!jobs.takeDue(t0 + milliseconds(499)), "the first attempt waits 0.5 s");
  ok &= expect(jobs.nextDueAt() == t0 + milliseconds(500), "the first attempt is due at 0.5 s");
  ok &= expect(lists(jobs.pendingOpens(), "cam-a"), "a waiting job is a pending open");

  // Failure rule: every failed attempt leaves the job, 1 s, 2 s, then 5 s.
  auto now = t0 + milliseconds(500);
  for (const milliseconds wait : {milliseconds(1000), milliseconds(2000), milliseconds(5000),
                                  milliseconds(5000)}) {
    const auto job = jobs.takeDue(now);
    ok &= expect(job.has_value() && job->cameraId == "cam-a" && jobs.attempting(),
                 "the due job is attempted");
    jobs.finishAttempt(/*reopened=*/false, now);
    ok &= expect(jobs.has("cam-a") && !jobs.attempting() &&
                     lists(jobs.pendingOpens(), "cam-a") && jobs.nextDueAt() == now + wait,
                 "a failed attempt leaves the job pending with its next backoff");
    now += wait;
  }

  // One attempt at a time; a reopened camera's job ends.
  {
    CameraReopenJobs single;
    single.schedule(jobFor("cam-a"), t0);
    single.schedule(jobFor("cam-b"), t0);
    const auto first = single.takeDue(t0 + milliseconds(500));
    ok &= expect(first.has_value() && !single.takeDue(t0 + milliseconds(500)) &&
                     !single.nextDueAt(),
                 "one attempt at a time");
    single.finishAttempt(/*reopened=*/true, t0 + milliseconds(600));
    ok &= expect(!single.has(first->cameraId) && single.takeDue(t0 + milliseconds(600)),
                 "a reopened camera's job ends, the next one follows");
  }

  // A control call: no attempt starts while it opens cameras; its devices
  // are pending opens; committing a device ends that device's job.
  jobs.beginControl({"cam-a", "cam-c"});
  ok &= expect(!jobs.takeDue(now + std::chrono::hours(1)) && !jobs.nextDueAt(),
               "no attempt while a control call opens cameras");
  ok &= expect(lists(jobs.pendingOpens(), "cam-c"), "a control call's devices are pending opens");
  jobs.end("cam-a");
  jobs.endControl();
  ok &= expect(!jobs.has("cam-a") && !lists(jobs.pendingOpens(), "cam-a") &&
                   !lists(jobs.pendingOpens(), "cam-c"),
               "a control call's commit ends the device's job");

  // Join: a control call that begins during an attempt waits for it; the
  // attempt ends, and still no new attempt starts until the call is done.
  {
    CameraReopenJobs joined;
    joined.schedule(jobFor("cam-a"), t0);
    joined.schedule(jobFor("cam-b"), t0);
    const auto running = joined.takeDue(t0 + milliseconds(500));
    joined.beginControl({"cam-a"});
    ok &= expect(running.has_value() && joined.attempting(),
                 "a control call sees the running attempt and waits");
    joined.finishAttempt(/*reopened=*/false, t0 + milliseconds(600));
    ok &= expect(!joined.attempting() && !joined.takeDue(t0 + std::chrono::seconds(10)),
                 "after the join no attempt starts beside the control call");
    // Calls nest (start opening through startSet).
    joined.beginControl({"cam-a"});
    joined.endControl();
    ok &= expect(!joined.takeDue(t0 + std::chrono::seconds(10)), "a nested call keeps the hold");
    joined.endControl();
    ok &= expect(joined.takeDue(t0 + std::chrono::seconds(10)).has_value(),
                 "attempts go on after the control call");
  }

  // A set ends the jobs of the devices it does not ask for; a connect makes
  // a job due at once; stop ends every job.
  {
    CameraReopenJobs set;
    set.schedule(jobFor("cam-a"), t0);
    set.schedule(jobFor("cam-b"), t0);
    set.keepOnly({"cam-a"});
    ok &= expect(set.has("cam-a") && !set.has("cam-b"), "a set ends the jobs it drops");
    ok &= expect(set.wake("cam-a", t0 + milliseconds(1)) &&
                     set.takeDue(t0 + milliseconds(1)).has_value(),
                 "a connect makes the job due at once");
    set.clear();
    set.finishAttempt(/*reopened=*/false, t0 + milliseconds(2));
    ok &= expect(set.empty() && !set.attempting(), "stop ends every job");
  }

  // A camera that delivered after its job was scheduled is not reopened.
  {
    CameraReopenJob job = jobFor("cam-a");
    job.scheduledAt = t0;
    ok &= expect(cameraReopenJobObsolete(job, t0 + milliseconds(1)),
                 "a frame after the schedule makes the job obsolete");
    ok &= expect(!cameraReopenJobObsolete(job, t0 - milliseconds(1)) &&
                     !cameraReopenJobObsolete(job, std::chrono::steady_clock::time_point{}),
                 "an older frame leaves the job");
  }
  return ok;
}

}  // namespace

int main() {
  bool ok = testReopenJobs();

  // A reopened standby/PiP camera must never take over the program slot.
  {
    const std::map<int, std::string> sessions = {{0, "cam-a"}, {1, "cam-b"}};
    const CameraReopenCommit commit =
        resolveCameraReopenCommit(sessions, 0, "cam-a", "cam-b", 1);
    ok &= expect(!commit.becomesProgram, "pip reopen does not become program");
    ok &= expect(commit.newProgramIndex == 0, "pip reopen keeps program index");
    ok &= expect(commit.staleSessionIndex == -1,
                 "same-index pip reopen has no stale session");
  }

  // The program camera reopening under a shifted index follows the program
  // slot along and reports the leftover session under the old index as stale.
  {
    const std::map<int, std::string> sessions = {{0, "cam-a"}, {1, "cam-b"}};
    const CameraReopenCommit commit =
        resolveCameraReopenCommit(sessions, 0, "cam-a", "cam-a", 2);
    ok &= expect(commit.becomesProgram, "program reopen becomes program");
    ok &= expect(commit.newProgramIndex == 2, "program follows the new index");
    ok &= expect(commit.staleSessionIndex == 0,
                 "old-index session reported stale");
  }

  // Reopen under the unchanged index: no stale session, program follows.
  {
    const std::map<int, std::string> sessions = {{0, "cam-a"}};
    const CameraReopenCommit commit =
        resolveCameraReopenCommit(sessions, 0, "cam-a", "cam-a", 0);
    ok &= expect(commit.becomesProgram, "same-index program reopen");
    ok &= expect(commit.newProgramIndex == 0, "same-index program index");
    ok &= expect(commit.staleSessionIndex == -1, "no stale on same index");
  }

  // A PiP camera reopening under a shifted index still cleans up its leftover
  // session without touching the program slot.
  {
    const std::map<int, std::string> sessions = {{0, "cam-a"}, {1, "cam-b"}};
    const CameraReopenCommit commit =
        resolveCameraReopenCommit(sessions, 0, "cam-a", "cam-b", 3);
    ok &= expect(!commit.becomesProgram, "shifted pip stays non-program");
    ok &= expect(commit.newProgramIndex == 0, "shifted pip keeps program");
    ok &= expect(commit.staleSessionIndex == 1, "shifted pip stale session");
  }

  // Unknown program camera id (legacy select-only state): stay conservative.
  {
    const std::map<int, std::string> sessions = {{0, "cam-a"}};
    const CameraReopenCommit commit =
        resolveCameraReopenCommit(sessions, 0, "", "cam-a", 1);
    ok &= expect(!commit.becomesProgram, "empty program id never hijacks");
    ok &= expect(commit.newProgramIndex == 0, "empty program id keeps index");
    ok &= expect(commit.staleSessionIndex == 0,
                 "empty program id still cleans stale session");
  }

  return ok ? 0 : 1;
}
