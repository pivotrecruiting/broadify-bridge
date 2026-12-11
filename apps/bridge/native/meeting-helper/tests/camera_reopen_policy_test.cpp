#include "capture/camera_reopen_policy.h"
#include "capture/camera_warm_switch.h"
#include "pipeline/camera_stall_watch.h"

#include <algorithm>
#include <chrono>
#include <iostream>
#include <map>
#include <string>
#include <vector>

using broadify::meeting::CameraControlHold;
using broadify::meeting::CameraReopenCommit;
using broadify::meeting::CameraReopenJob;
using broadify::meeting::CameraReopenJobs;
using broadify::meeting::CameraSetCall;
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
// its next backoff, a control call never opens beside an attempt (it holds
// its devices and joins a running attempt of one of them) and ends the job
// of a device it commits.
bool testReopenJobs() {
  using std::chrono::milliseconds;
  using std::chrono::seconds;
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
    jobs.finishAttempt("cam-a", /*reopened=*/false, now);
    ok &= expect(jobs.has("cam-a") && !jobs.attempting() &&
                     lists(jobs.pendingOpens(), "cam-a") && jobs.nextDueAt() == now + wait,
                 "a failed attempt leaves the job pending with its next backoff");
    now += wait;
  }

  // One attempt per device, the devices side by side: an attempt that waits
  // for its first frame (up to 15 s) does not hold up another camera's
  // reopen. A reopened camera's job ends.
  {
    CameraReopenJobs perDevice;
    perDevice.schedule(jobFor("cam-a"), t0);
    perDevice.schedule(jobFor("cam-b"), t0);
    const auto first = perDevice.takeDue(t0 + milliseconds(500));
    const auto second = perDevice.takeDue(t0 + milliseconds(500));
    ok &= expect(first.has_value() && second.has_value() && first->cameraId != second->cameraId &&
                     perDevice.attempting(first->cameraId) &&
                     perDevice.attempting(second->cameraId),
                 "another device's job goes on beside a running attempt");
    ok &= expect(!perDevice.takeDue(t0 + seconds(60)) && !perDevice.nextDueAt(),
                 "at most one attempt per device");
    perDevice.finishAttempt(first->cameraId, /*reopened=*/true, t0 + milliseconds(600));
    ok &= expect(!perDevice.has(first->cameraId) && perDevice.attempting(second->cameraId) &&
                     !perDevice.attempting(first->cameraId),
                 "a reopened camera's job ends, the other attempt runs on");
    perDevice.finishAttempt(second->cameraId, /*reopened=*/false, t0 + seconds(15));
    ok &= expect(perDevice.has(second->cameraId) && !perDevice.attempting() &&
                     perDevice.nextDueAt() == t0 + seconds(15) + milliseconds(1000),
                 "a failed attempt keeps its job with the next backoff");
    perDevice.finishAttempt(second->cameraId, /*reopened=*/true, t0 + seconds(16));
    ok &= expect(perDevice.has(second->cameraId),
                 "finishing a device without a running attempt changes nothing");
  }

  // A camera set: no attempt starts while it opens cameras; its devices
  // are pending opens; committing a device ends that device's job.
  const CameraControlHold setHold{{"cam-a", "cam-c"}, /*wholeSet=*/true};
  jobs.beginControl(setHold);
  ok &= expect(!jobs.takeDue(now + std::chrono::hours(1)) && !jobs.nextDueAt(),
               "no attempt while a camera set opens cameras");
  ok &= expect(lists(jobs.pendingOpens(), "cam-c"), "a control call's devices are pending opens");
  jobs.end("cam-a");
  jobs.endControl(setHold);
  ok &= expect(!jobs.has("cam-a") && !lists(jobs.pendingOpens(), "cam-a") &&
                   !lists(jobs.pendingOpens(), "cam-c"),
               "a control call's commit ends the device's job");

  // Join per device: a call on one device (start) neither waits for nor
  // stops another device's attempt; a call on the attempting device and a
  // camera set or re-plan wait for it. A held device's job does not start.
  {
    CameraReopenJobs joined;
    joined.schedule(jobFor("cam-a"), t0);
    joined.schedule(jobFor("cam-b"), t0);
    const CameraControlHold onA{{"cam-a"}, /*wholeSet=*/false};
    const CameraControlHold onB{{"cam-b"}, /*wholeSet=*/false};
    const CameraControlHold wholeSet{{}, /*wholeSet=*/true};
    joined.beginControl(onA);
    const auto other = joined.takeDue(t0 + milliseconds(500));
    ok &= expect(other.has_value() && other->cameraId == "cam-b" && !joined.mustJoin(onA),
                 "a call on one device neither stops nor waits for another device's attempt");
    joined.endControl(onA);
    ok &= expect(joined.mustJoin(onB) && joined.mustJoin(wholeSet),
                 "a call on the attempting device and a camera set wait for the attempt");
    joined.beginControl(onB);
    joined.finishAttempt("cam-b", /*reopened=*/false, t0 + milliseconds(600));
    ok &= expect(!joined.mustJoin(onB) && joined.has("cam-b"),
                 "the join ends with the attempt; a failed attempt keeps its job");
    // Holds nest (start opening through startSet): the set stops every
    // attempt, the device hold stays when the set ends.
    joined.beginControl(wholeSet);
    ok &= expect(!joined.takeDue(t0 + seconds(10)) && !joined.nextDueAt(),
                 "no attempt while a camera set opens cameras");
    joined.endControl(wholeSet);
    const auto freeJob = joined.takeDue(t0 + seconds(10));
    ok &= expect(freeJob.has_value() && freeJob->cameraId == "cam-a",
                 "the held device's job waits, another device's job goes on");
    joined.finishAttempt("cam-a", /*reopened=*/true, t0 + seconds(10));
    ok &= expect(!joined.takeDue(t0 + seconds(10)) && !joined.nextDueAt(),
                 "no attempt of a held device");
    joined.endControl(onB);
    const auto released = joined.takeDue(t0 + seconds(10));
    ok &= expect(released.has_value() && released->cameraId == "cam-b",
                 "attempts go on after the control call");
  }

  // A camera set ends the jobs of the present devices it does not ask for;
  // an absent (unplugged) device keeps its job, since no set can name it. A
  // connect makes a job due at once; stop ends every job.
  {
    CameraReopenJobs set;
    set.schedule(jobFor("cam-a"), t0);
    set.schedule(jobFor("cam-b"), t0);
    set.schedule(jobFor("cam-unplugged"), t0);
    set.endUnrequested({"cam-a"}, {"cam-a", "cam-b"});
    ok &= expect(set.has("cam-a") && !set.has("cam-b"),
                 "a set ends the jobs of the present devices it drops");
    ok &= expect(set.has("cam-unplugged"), "an unplugged device keeps its job");
    ok &= expect(set.wake("cam-a", t0 + milliseconds(1)) &&
                     set.takeDue(t0 + milliseconds(1)).has_value(),
                 "a connect makes the job due at once");
    set.clear();
    set.finishAttempt("cam-a", /*reopened=*/false, t0 + milliseconds(2));
    ok &= expect(set.empty() && !set.attempting(), "stop ends every job");
  }

  // Which jobs a camera call ends (CameraReopenJobs::beginCameraSet, called
  // by the macOS backend's openCameraSet under its lock). A re-plan
  // (keyer.configure, camera.rotation.set, recapture) asks only for the
  // cameras that have a session: it ends no job, so a present camera whose
  // attempt failed (no session) keeps its next attempt, and so does an
  // unplugged one. A set ends the job of a present device it drops. Every
  // job that stays opens at the call's size.
  {
    CameraReopenJobs calls;
    for (const char *cameraId : {"cam-b", "cam-unplugged"}) {
      CameraReopenJob job = jobFor(cameraId);
      job.width = 3840u;
      job.height = 2160u;
      job.fps = 30u;
      calls.schedule(job, t0);
    }
    calls.beginCameraSet(CameraSetCall::Replan, {"cam-a"}, {"cam-a", "cam-b"}, 1920u, 1080u,
                         30u);
    ok &= expect(calls.has("cam-b") && calls.has("cam-unplugged"),
                 "a re-plan ends no job, also not one of a failed present camera");
    std::vector<std::string> attempted;
    for (const auto at : {t0 + milliseconds(500), t0 + milliseconds(500)}) {
      const auto job = calls.takeDue(at);
      ok &= expect(job.has_value() && job->width == 1920u && job->height == 1080u &&
                       job->fps == 30u,
                   "a job that stays after a re-plan opens at the re-plan's size");
      if (job.has_value()) {
        attempted.push_back(job->cameraId);
        calls.finishAttempt(job->cameraId, /*reopened=*/false, at);
      }
    }
    ok &= expect(lists(attempted, "cam-b") && lists(attempted, "cam-unplugged"),
                 "both jobs are attempted after the re-plan");
    calls.beginCameraSet(CameraSetCall::Set, {"cam-a"}, {"cam-a", "cam-b"}, 1280u, 720u, 25u);
    ok &= expect(!calls.has("cam-b") && calls.has("cam-unplugged"),
                 "a set ends the job of a present device it drops, not of an unplugged one");
    const auto kept = calls.takeDue(t0 + seconds(10));
    ok &= expect(kept.has_value() && kept->cameraId == "cam-unplugged" && kept->width == 1280u &&
                     kept->height == 720u && kept->fps == 25u,
                 "a job that stays after a set opens at the set's size");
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

  // First-frame waits. A reopen attempt waits 15 s for its first frame: a
  // camera may need several seconds after each stream start, and a shorter
  // wait closed sessions that were about to deliver. It waits at least as
  // long as the stall watch's startup grace, so the attempt, not a second
  // reopen, decides about a session that is still starting. A warm switch
  // of a control call keeps 4 s: it blocks the control channel meanwhile.
  ok &= expect(broadify::meeting::kCameraReopenFirstFrameTimeout == std::chrono::seconds(15),
               "a reopen attempt waits 15 s for its first frame");
  ok &= expect(broadify::meeting::kCameraReopenFirstFrameTimeout >=
                   broadify::meeting::kCameraStallStartupGrace,
               "a reopen attempt waits at least the startup grace");
  ok &= expect(broadify::meeting::kWarmStartFirstFrameTimeout == std::chrono::seconds(4),
               "a warm switch waits 4 s for its first frame");

  return ok ? 0 : 1;
}
