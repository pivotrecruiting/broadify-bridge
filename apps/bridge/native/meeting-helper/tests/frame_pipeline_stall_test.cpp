// The program loop's stall watch (pipeline/camera_stall_watch.h), driven tick
// by tick the way the loop calls it: once per program tick, at 25, 30, 50 and
// 60 frames per second. Inverts the pin of audit MAC-4, WIN-V1, CTRL-3,
// PIPE-1, OUT-V1 and S-MULTI-8 (cluster "Stall reopen gate never fires"): the
// old gate reset its window count on every tick without a new window and
// never reached the reopen.
#include "pipeline/camera_stall_watch.h"

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <functional>
#include <iostream>
#include <map>
#include <optional>
#include <string>
#include <vector>

namespace {

using broadify::meeting::CameraStallClock;
using broadify::meeting::CameraStallReport;
using broadify::meeting::CameraStallRole;
using broadify::meeting::CameraStallStep;
using broadify::meeting::CameraStallStream;
using broadify::meeting::CameraStallTick;
using broadify::meeting::CameraStallWatch;
using broadify::meeting::CameraStallWatches;
using std::chrono::duration_cast;
using std::chrono::milliseconds;
using std::chrono::nanoseconds;
using std::chrono::seconds;

void expect(bool condition, const std::string &message) {
  if (!condition) {
    std::cerr << "frame_pipeline_stall_test failed: " << message << std::endl;
    std::exit(1);
  }
}

const CameraStallClock::time_point kBase = CameraStallClock::time_point{} + seconds(100);

CameraStallClock::duration tickOf(uint32_t fps) {
  return duration_cast<CameraStallClock::duration>(nanoseconds(1'000'000'000 / fps));
}

// When something happened, as time since the last frame.
struct Timeline {
  std::vector<CameraStallClock::duration> stalled;
  std::vector<CameraStallClock::duration> recovered;
  std::vector<CameraStallClock::duration> reopens;
};

// Ticks one watch every `tick` from kBase (its last frame) up to `until`;
// `shape` may change each tick before it is fed (frame, pause, virtual
// camera) and returns false to skip the tick (a gap).
Timeline run(CameraStallWatch &watch, CameraStallClock::duration tick,
             CameraStallClock::duration until,
             const std::function<bool(CameraStallClock::duration, CameraStallTick &)> &shape) {
  Timeline timeline;
  CameraStallTick first;
  first.at = kBase;
  first.latestFrameNs = 1u;
  watch.tick(first);
  for (CameraStallClock::duration since = tick; since <= until; since += tick) {
    CameraStallTick next;
    next.at = kBase + since;
    next.latestFrameNs = 1u;
    if (!shape(since, next)) {
      continue;
    }
    const CameraStallStep step = watch.tick(next);
    if (step.stalled) {
      timeline.stalled.push_back(since);
    }
    if (step.recovered) {
      timeline.recovered.push_back(since);
    }
    if (step.reopenDue) {
      timeline.reopens.push_back(since);
    }
  }
  return timeline;
}

bool within(CameraStallClock::duration value, CameraStallClock::duration from,
            CameraStallClock::duration tick) {
  return value >= from && value < from + tick;
}

std::string at(uint32_t fps, const char *what) {
  return std::to_string(fps) + " fps: " + what;
}

void testPerTickAtProgramRates() {
  for (const uint32_t fps : {25u, 30u, 50u, 60u}) {
    const auto tick = tickOf(fps);
    CameraStallWatch watch;
    const Timeline timeline = run(watch, tick, seconds(20),
                                  [](CameraStallClock::duration, CameraStallTick &) { return true; });
    expect(timeline.stalled.size() == 1u && within(timeline.stalled[0], milliseconds(1500), tick),
           at(fps, "stalled once, at 1.5 s"));
    // Two windows, then 5 s and 10 s of backoff (each also needs two more
    // windows, which pass first).
    expect(timeline.reopens.size() == 3u, at(fps, "three reopens in 20 s"));
    expect(within(timeline.reopens[0], seconds(3), tick), at(fps, "first reopen after two windows"));
    expect(within(timeline.reopens[1], timeline.reopens[0] + seconds(5), tick),
           at(fps, "second reopen 5 s after the first"));
    expect(within(timeline.reopens[2], timeline.reopens[1] + seconds(10), tick),
           at(fps, "third reopen 10 s after the second"));
    expect(timeline.recovered.empty(), at(fps, "no recovery without a frame"));
    expect(watch.stalled() && watch.reopens() == 3u, at(fps, "still stalled after 20 s"));
  }
}

void testOnlyAFrameEndsTheStall() {
  for (const uint32_t fps : {25u, 30u, 50u, 60u}) {
    const auto tick = tickOf(fps);
    CameraStallWatch watch;
    // One frame at 2.9 s, none before or after it.
    const Timeline timeline =
        run(watch, tick, seconds(7), [](CameraStallClock::duration since, CameraStallTick &next) {
          next.latestFrameNs = since >= milliseconds(2900) ? 2u : 1u;
          return true;
        });
    expect(timeline.recovered.size() == 1u && within(timeline.recovered[0], milliseconds(2900), tick),
           at(fps, "the frame ends the stall"));
    expect(timeline.stalled.size() == 2u, at(fps, "a new stall after the frame"));
    expect(timeline.reopens.size() == 1u &&
               within(timeline.reopens[0], timeline.recovered[0] + seconds(3), tick),
           at(fps, "the reopen counts from the frame"));
  }
}

void testNeverWhileAnOpenIsPending() {
  for (const uint32_t fps : {25u, 30u, 50u, 60u}) {
    const auto tick = tickOf(fps);
    {
      CameraStallWatch watch;
      const Timeline timeline =
          run(watch, tick, seconds(20), [](CameraStallClock::duration, CameraStallTick &next) {
            next.paused = true;
            return true;
          });
      expect(timeline.stalled.empty() && timeline.reopens.empty(),
             at(fps, "a pending open is no stall time"));
    }
    // Pending from 1.0 s to 5.0 s: 3 s counted at 7.0 s.
    CameraStallWatch watch;
    bool reopenedWhilePending = false;
    const Timeline timeline =
        run(watch, tick, seconds(8), [&](CameraStallClock::duration since, CameraStallTick &next) {
          next.paused = since >= seconds(1) && since < seconds(5);
          return true;
        });
    for (const auto reopen : timeline.reopens) {
      reopenedWhilePending = reopenedWhilePending || (reopen >= seconds(1) && reopen < seconds(5));
    }
    expect(!reopenedWhilePending, at(fps, "no reopen while an open is pending"));
    expect(timeline.stalled.size() == 1u && within(timeline.stalled[0], milliseconds(5500), tick + tick),
           at(fps, "stalled after 1.5 s of counted time"));
    expect(timeline.reopens.size() == 1u && within(timeline.reopens[0], seconds(7), tick + tick),
           at(fps, "reopen after 3 s of counted time"));
  }
}

void testATickGapIsNoStallTime() {
  for (const uint32_t fps : {25u, 30u, 50u, 60u}) {
    const auto tick = tickOf(fps);
    CameraStallWatch watch;
    // The loop ticks to 1.0 s, then not for 10 s (a sleep), then again: the
    // gap counts 250 ms, so 1.25 s are counted at 11.0 s.
    const Timeline timeline =
        run(watch, tick, seconds(14), [](CameraStallClock::duration since, CameraStallTick &) {
          return since <= seconds(1) || since >= seconds(11);
        });
    expect(timeline.stalled.size() == 1u &&
               within(timeline.stalled[0], milliseconds(11250), tick + tick),
           at(fps, "a sleep counts at most 250 ms"));
    expect(timeline.reopens.size() == 1u &&
               within(timeline.reopens[0], milliseconds(12750), tick + tick),
           at(fps, "the reopen counts only the ticking time"));
  }
}

void testVirtualCameraDelaysTheReopen() {
  for (const uint32_t fps : {25u, 30u, 50u, 60u}) {
    const auto tick = tickOf(fps);
    {
      // The rate window still held the frames from before the stall when the
      // first window began: that window does not count.
      CameraStallWatch watch;
      const Timeline timeline =
          run(watch, tick, seconds(6), [](CameraStallClock::duration since, CameraStallTick &next) {
            next.vcamHoldsPicture = since < seconds(2);
            return true;
          });
      expect(timeline.stalled.size() == 1u && within(timeline.stalled[0], milliseconds(1500), tick),
             at(fps, "the stall is reported with a virtual-camera client"));
      expect(timeline.reopens.size() == 1u && within(timeline.reopens[0], milliseconds(4500), tick),
             at(fps, "the reopen waits one window with a virtual-camera client"));
    }
    CameraStallWatch watch;
    const Timeline timeline =
        run(watch, tick, seconds(10), [](CameraStallClock::duration, CameraStallTick &next) {
          next.vcamHoldsPicture = true;
          return true;
        });
    expect(timeline.reopens.empty(), at(fps, "no reopen while the rule holds"));
  }
}

CameraStallStream stream(const std::string &key, int index, CameraStallRole role,
                         uint64_t latestFrameNs) {
  CameraStallStream result;
  result.stableKey = key;
  result.cameraIndex = index;
  result.role = role;
  result.latestFrameNs = latestFrameNs;
  return result;
}

int reportsOf(const std::vector<CameraStallReport> &reports, const std::string &key,
              bool CameraStallStep::*field) {
  int count = 0;
  for (const CameraStallReport &report : reports) {
    count += report.stableKey == key && report.step.*field ? 1 : 0;
  }
  return count;
}

// Every open camera has its own watch: program, PiP and standby.
void testEveryOpenCamera() {
  const auto tick = tickOf(30u);
  CameraStallWatches watches(/*recoveryEnabled=*/true);
  int programReopens = 0;
  int pipReopens = 0;
  int standbyReopens = 0;
  int deliveringReports = 0;
  uint64_t frameNs = 1u;
  for (CameraStallClock::duration since{}; since <= milliseconds(3500); since += tick) {
    ++frameNs;
    const auto reports = watches.tick(
        kBase + since,
        {stream("program", 0, CameraStallRole::Program, 1u),
         stream("pip", 1, CameraStallRole::Pip, 1u),
         stream("standby", 2, CameraStallRole::Standby, 1u),
         stream("delivering", 3, CameraStallRole::Standby, frameNs)},
        {}, false, false);
    programReopens += reportsOf(reports, "program", &CameraStallStep::reopenDue);
    pipReopens += reportsOf(reports, "pip", &CameraStallStep::reopenDue);
    standbyReopens += reportsOf(reports, "standby", &CameraStallStep::reopenDue);
    deliveringReports += reportsOf(reports, "delivering", &CameraStallStep::stalled);
    if (since == milliseconds(1400) / tick * tick) {
      expect(!watches.programStalled() && !watches.pipStalled(), "stalled before 1.5 s");
    }
  }
  expect(programReopens == 1 && pipReopens == 1 && standbyReopens == 1,
         "program, PiP and standby camera are each reopened once");
  expect(deliveringReports == 0, "a delivering camera is no stall");
  expect(watches.programStalled() && watches.pipStalled(), "both flags are set");

  // A cut makes the delivering camera the program: the flag follows the role.
  auto reports = watches.tick(kBase + seconds(4),
                              {stream("program", 0, CameraStallRole::Standby, 1u),
                               stream("delivering", 3, CameraStallRole::Program, frameNs + 1u)},
                              {}, false, false);
  expect(!watches.programStalled() && !watches.pipStalled(),
         "the flags follow the cameras in program and PiP");
  // The PiP camera closed; opened again it starts with a fresh watch.
  reports = watches.tick(kBase + seconds(4) + tick,
                         {stream("pip", 1, CameraStallRole::Pip, 1u)}, {}, false, false);
  expect(reports.empty() && !watches.pipStalled(), "a closed camera's watch goes with it");
}

void testPendingGraceAndSwitch() {
  const auto tick = tickOf(30u);
  {
    CameraStallWatches watches(true);
    int reopens = 0;
    int stalls = 0;
    for (CameraStallClock::duration since{}; since <= seconds(10); since += tick) {
      const auto reports = watches.tick(
          kBase + since, {stream("program", 0, CameraStallRole::Program, 1u)}, {"program"},
          false, false);
      reopens += reportsOf(reports, "program", &CameraStallStep::reopenDue);
      stalls += reportsOf(reports, "program", &CameraStallStep::stalled);
    }
    expect(stalls == 0 && reopens == 0, "a camera whose open is pending is not counted");
  }
  {
    // camera.wake: the grace pauses every camera.
    CameraStallWatches watches(true);
    int reopens = 0;
    for (CameraStallClock::duration since{}; since <= seconds(5); since += tick) {
      const auto reports =
          watches.tick(kBase + since, {stream("program", 0, CameraStallRole::Program, 1u)}, {},
                       since < seconds(3), false);
      reopens += reportsOf(reports, "program", &CameraStallStep::reopenDue);
      if (since < milliseconds(4400)) {
        expect(!watches.programStalled(), "stalled during the wake grace");
      }
    }
    expect(watches.programStalled() && reopens == 0, "the grace delays the stall by 3 s");
  }
  {
    // Recovery off (Windows default): the stall is reported, no reopen.
    CameraStallWatches watches(false);
    int reopens = 0;
    int stalls = 0;
    for (CameraStallClock::duration since{}; since <= seconds(20); since += tick) {
      const auto reports = watches.tick(
          kBase + since, {stream("program", 0, CameraStallRole::Program, 1u)}, {}, false, false);
      reopens += reportsOf(reports, "program", &CameraStallStep::reopenDue);
      stalls += reportsOf(reports, "program", &CameraStallStep::stalled);
    }
    expect(stalls == 1 && reopens == 0, "recovery off reports the stall and never reopens");
  }
  {
    // The virtual-camera rule applies to the program camera only.
    CameraStallWatches watches(true);
    int programReopens = 0;
    int pipReopens = 0;
    for (CameraStallClock::duration since{}; since <= seconds(4); since += tick) {
      const auto reports = watches.tick(kBase + since,
                                        {stream("program", 0, CameraStallRole::Program, 1u),
                                         stream("pip", 1, CameraStallRole::Pip, 1u)},
                                        {}, false, /*vcamHoldsProgramPicture=*/true);
      programReopens += reportsOf(reports, "program", &CameraStallStep::reopenDue);
      pipReopens += reportsOf(reports, "pip", &CameraStallStep::reopenDue);
    }
    expect(programReopens == 0 && pipReopens == 1,
           "the virtual-camera rule holds the program camera only");
  }
}

// A camera whose session a reopen closed is not listed while its open is
// pending: it keeps its watch and its role for the flags, unless a listed
// camera has that role; once nothing is pending for it, its watch goes.
void testPendingCameraWithoutSession() {
  const auto tick = tickOf(30u);
  CameraStallWatches watches(true);
  CameraStallClock::duration since{};
  for (; since <= seconds(2); since += tick) {
    watches.tick(kBase + since,
                 {stream("program", 0, CameraStallRole::Program, 1u),
                  stream("pip", 1, CameraStallRole::Pip, 1u)},
                 {}, false, false);
  }
  expect(watches.programStalled() && watches.pipStalled(), "both cameras stalled");
  // Both are being reopened; the program camera stays listed (the loop adds
  // it from its program pointer), the PiP camera has no session.
  auto reports = watches.tick(kBase + since, {stream("program", 0, CameraStallRole::Program, 1u)},
                              {"program", "pip"}, false, false);
  expect(reports.empty() && watches.programStalled() && watches.pipStalled(),
         "a pending camera without a session keeps its stall");
  // A cut: another camera is the program now; the pending one is no stand-in.
  reports = watches.tick(kBase + since + tick,
                         {stream("other", 2, CameraStallRole::Program, 7u)}, {"program", "pip"},
                         false, false);
  expect(!watches.programStalled() && watches.pipStalled(),
         "a listed camera wins its role over a pending one");
  // The PiP camera comes back with a frame: recovered.
  reports = watches.tick(kBase + since + tick + tick,
                         {stream("other", 2, CameraStallRole::Program, 7u),
                          stream("pip", 1, CameraStallRole::Pip, 9u)},
                         {"program"}, false, false);
  expect(reportsOf(reports, "pip", &CameraStallStep::recovered) == 1 && !watches.pipStalled(),
         "the reopened camera's first frame ends its stall");
  // Nothing pending and not listed: the old program camera's watch goes.
  watches.tick(kBase + since + tick * 3, {stream("other", 2, CameraStallRole::Program, 7u)}, {},
               false, false);
  watches.tick(kBase + since + tick * 4,
               {stream("other", 2, CameraStallRole::Program, 7u),
                stream("program", 0, CameraStallRole::Pip, 1u)},
               {}, false, false);
  expect(!watches.pipStalled(), "a camera that left starts with a fresh watch");
}

// --- Startup grace (sessions) -------------------------------------------------

// Capture time of the newest frame at `since`, 0 before the first: frames at
// each of `startup` (time since the session's open), and from `regularFrom`
// on one per tick until `regularUntil`.
uint64_t newestFrameNs(CameraStallClock::duration since,
                       const std::vector<CameraStallClock::duration> &startup,
                       CameraStallClock::duration regularFrom,
                       CameraStallClock::duration regularUntil) {
  CameraStallClock::duration newest = CameraStallClock::duration::min();
  for (const auto frameAt : startup) {
    if (frameAt <= since) {
      newest = std::max(newest, frameAt);
    }
  }
  if (since >= regularFrom) {
    newest = std::max(newest, std::min(since, regularUntil));
  }
  return newest == CameraStallClock::duration::min()
             ? 0u
             : static_cast<uint64_t>(duration_cast<nanoseconds>(newest).count()) + 1u;
}

constexpr auto kNever = std::chrono::hours(1);

// Within two ticks of `expected`: a count that starts at the end of the
// grace includes the tick that ends it.
bool around(CameraStallClock::duration value, CameraStallClock::duration expected,
            CameraStallClock::duration tick) {
  return value + tick + tick >= expected && value <= expected + tick + tick;
}

// One watch over a session opened at kBase (id 1), ticked every `tick` from
// its open to `until`; `shape` may change each tick (frame, session).
Timeline runSession(CameraStallWatch &watch, CameraStallClock::duration tick,
                    CameraStallClock::duration until,
                    const std::function<void(CameraStallClock::duration, CameraStallTick &)> &shape) {
  Timeline timeline;
  for (CameraStallClock::duration since{}; since <= until; since += tick) {
    CameraStallTick next;
    next.at = kBase + since;
    next.sessionId = 1u;
    next.sessionStartedAt = kBase;
    shape(since, next);
    const CameraStallStep step = watch.tick(next);
    if (step.stalled) {
      timeline.stalled.push_back(since);
    }
    if (step.recovered) {
      timeline.recovered.push_back(since);
    }
    if (step.reopenDue) {
      timeline.reopens.push_back(since);
    }
  }
  return timeline;
}

bool quiet(const Timeline &timeline) {
  return timeline.stalled.empty() && timeline.recovered.empty() && timeline.reopens.empty();
}

// A camera that needs 9 s after its open for the first frame: no stall and
// no reopen. Without the grace it was stalled at 1.5 s and reopened at 3 s,
// and every reopen started its wait anew, so such a camera never came up.
void testSlowFirstFrame() {
  for (const uint32_t fps : {25u, 30u, 50u, 60u}) {
    const auto tick = tickOf(fps);
    CameraStallWatch watch;
    const Timeline timeline =
        runSession(watch, tick, seconds(30), [](CameraStallClock::duration since, CameraStallTick &next) {
          next.latestFrameNs = newestFrameNs(since, {}, seconds(9), kNever);
        });
    expect(quiet(timeline) && !watch.stalled() && watch.reopens() == 0u,
           at(fps, "a first frame 9 s after the open is no stall"));
  }
}

// Pauses of 2 to 6 s between the first frames: no stall, no reopen. A pause
// that runs over the end of the grace counts only from there.
void testIrregularStart() {
  for (const uint32_t fps : {25u, 30u, 50u, 60u}) {
    const auto tick = tickOf(fps);
    {
      CameraStallWatch watch;
      const Timeline timeline = runSession(
          watch, tick, seconds(30), [](CameraStallClock::duration since, CameraStallTick &next) {
            next.latestFrameNs = newestFrameNs(
                since, {seconds(4), milliseconds(6500), milliseconds(12500)},
                milliseconds(14500), kNever);
          });
      expect(quiet(timeline), at(fps, "pauses of 2.5, 6 and 2 s in the first 15 s are no stall"));
    }
    {
      // Last startup frame at 13.5 s, regular frames from 16.4 s: 1.4 s
      // counted after the grace.
      CameraStallWatch watch;
      const Timeline timeline = runSession(
          watch, tick, seconds(30), [](CameraStallClock::duration since, CameraStallTick &next) {
            next.latestFrameNs = newestFrameNs(since, {seconds(4), seconds(9), milliseconds(13500)},
                                               milliseconds(16400), kNever);
          });
      expect(quiet(timeline), at(fps, "a pause over the end of the grace counts from its end"));
    }
  }
}

// A camera that never delivers: stalled 1.5 s after the grace, reopened
// after two windows, then with the backoff (5 s, 10 s).
void testNeverDeliveringCamera() {
  for (const uint32_t fps : {25u, 30u, 50u, 60u}) {
    const auto tick = tickOf(fps);
    CameraStallWatch watch;
    const Timeline timeline =
        runSession(watch, tick, seconds(35), [](CameraStallClock::duration, CameraStallTick &) {});
    expect(timeline.stalled.size() == 1u && around(timeline.stalled[0], milliseconds(16500), tick),
           at(fps, "a camera without a first frame is stalled 1.5 s after the grace"));
    expect(timeline.reopens.size() == 3u, at(fps, "three reopens by 35 s"));
    expect(around(timeline.reopens[0], seconds(18), tick),
           at(fps, "the first reopen two windows after the grace"));
    expect(within(timeline.reopens[1], timeline.reopens[0] + seconds(5), tick),
           at(fps, "the second reopen after the 5 s backoff"));
    expect(within(timeline.reopens[2], timeline.reopens[1] + seconds(10), tick),
           at(fps, "the third reopen after the 10 s backoff"));
  }
}

// The reopen opened a new session (id 2): it has a startup grace of its own,
// the stall flag stays through it, and its first frame ends the stall. A
// new session that never delivers is reopened after its grace, not after the
// 5 s backoff.
void testReopenedSessionHasItsOwnGrace() {
  const auto tick = tickOf(30u);
  const auto reopenedAt = seconds(19);
  {
    CameraStallWatch watch;
    const Timeline timeline = runSession(
        watch, tick, seconds(40), [&](CameraStallClock::duration since, CameraStallTick &next) {
          if (since >= reopenedAt) {
            next.sessionId = 2u;
            next.sessionStartedAt = kBase + reopenedAt;
            next.latestFrameNs = newestFrameNs(since, {}, reopenedAt + seconds(8), kNever);
          }
        });
    expect(timeline.stalled.size() == 1u && timeline.reopens.size() == 1u,
           "one stall and one reopen of the first session");
    expect(timeline.recovered.size() == 1u &&
               within(timeline.recovered[0], reopenedAt + seconds(8), tick),
           "the new session's first frame, 8 s after its open, ends the stall");
  }
  {
    CameraStallWatch watch;
    bool stalledThroughGrace = true;
    const Timeline timeline = runSession(
        watch, tick, seconds(45), [&](CameraStallClock::duration since, CameraStallTick &next) {
          if (since >= reopenedAt) {
            next.sessionId = 2u;
            next.sessionStartedAt = kBase + reopenedAt;
            stalledThroughGrace = stalledThroughGrace && watch.stalled();
          }
        });
    expect(stalledThroughGrace, "the stall flag stays through the new session's grace");
    expect(timeline.stalled.size() == 1u, "the stall is reported once");
    expect(timeline.reopens.size() == 2u && around(timeline.reopens[1], reopenedAt + seconds(18), tick),
           "a new session without a frame is reopened two windows after its grace");
  }
}

// A camera that ran past the grace and then stops (another app reconfigured
// it) keeps the fast path: stalled after 1.5 s, reopened after 3 s, then
// with the backoff. One that stops inside the grace is judged once it ends.
void testStopAfterNormalRunning() {
  for (const uint32_t fps : {25u, 30u, 50u, 60u}) {
    const auto tick = tickOf(fps);
    {
      CameraStallWatch watch;
      const Timeline timeline = runSession(
          watch, tick, seconds(30), [](CameraStallClock::duration since, CameraStallTick &next) {
            next.latestFrameNs = newestFrameNs(since, {}, milliseconds(500), seconds(20));
          });
      expect(timeline.stalled.size() == 1u &&
                 within(timeline.stalled[0], milliseconds(21500), tick + tick),
             at(fps, "stalled 1.5 s after the last frame"));
      expect(timeline.reopens.size() == 2u && within(timeline.reopens[0], seconds(23), tick + tick) &&
                 within(timeline.reopens[1], timeline.reopens[0] + seconds(5), tick),
             at(fps, "reopened after two windows, then after the 5 s backoff"));
    }
    {
      CameraStallWatch watch;
      const Timeline timeline = runSession(
          watch, tick, seconds(20), [](CameraStallClock::duration since, CameraStallTick &next) {
            next.latestFrameNs = newestFrameNs(since, {}, milliseconds(500), seconds(5));
          });
      expect(timeline.stalled.size() == 1u && around(timeline.stalled[0], milliseconds(16500), tick) &&
                 timeline.reopens.size() == 1u && around(timeline.reopens[0], seconds(18), tick),
             at(fps, "a stop inside the grace is judged after it"));
    }
  }
}

// A first frame late in the grace keeps the pauses that follow it: the
// grace runs at least 8 s past the first frame. Before, a first frame 13 s
// after the start and a 6 s pause after it were stalled at 16.5 s and
// reopened at 18 s, which killed the stream that had just come up. A stop
// right after a late first frame is judged once that part ends.
void testLateFirstFrame() {
  for (const uint32_t fps : {25u, 30u, 50u, 60u}) {
    const auto tick = tickOf(fps);
    {
      CameraStallWatch watch;
      const Timeline timeline = runSession(
          watch, tick, seconds(35), [](CameraStallClock::duration since, CameraStallTick &next) {
            next.latestFrameNs = newestFrameNs(since, {seconds(13)}, seconds(19), kNever);
          });
      expect(quiet(timeline) && !watch.stalled() && watch.reopens() == 0u,
             at(fps, "a first frame at 13 s and a 6 s pause after it are no stall"));
    }
    {
      CameraStallWatch watch;
      const Timeline timeline = runSession(
          watch, tick, seconds(30), [](CameraStallClock::duration since, CameraStallTick &next) {
            next.latestFrameNs = newestFrameNs(since, {}, seconds(12), seconds(13));
          });
      expect(timeline.stalled.size() == 1u && around(timeline.stalled[0], milliseconds(21500), tick),
             at(fps, "a stop after a first frame at 12 s is stalled 1.5 s after first frame + 8 s"));
      expect(!timeline.reopens.empty() && around(timeline.reopens[0], seconds(23), tick),
             at(fps, "and reopened two windows after that"));
    }
  }
}

// The grace counts from the session's start, not its open: a session whose
// start has not returned (startRunning, the format re-apply) reports the
// read time, and its grace begins when the start returns.
void testGraceCountsFromTheStart() {
  for (const uint32_t fps : {25u, 30u, 50u, 60u}) {
    const auto tick = tickOf(fps);
    CameraStallWatch watch;
    const auto startedAt = seconds(6);
    const Timeline timeline = runSession(
        watch, tick, seconds(30), [&](CameraStallClock::duration since, CameraStallTick &next) {
          next.sessionStartedAt = kBase + std::min<CameraStallClock::duration>(since, startedAt);
        });
    expect(timeline.stalled.size() == 1u &&
               around(timeline.stalled[0], startedAt + milliseconds(16500), tick),
           at(fps, "a camera without frames is stalled 16.5 s after its start returned"));
    expect(!timeline.reopens.empty() && around(timeline.reopens[0], startedAt + seconds(18), tick),
           at(fps, "and reopened 18 s after it"));
  }
}

// A session whose start never returns (startRunning or the format re-apply
// hangs) reports the read time only up to kCameraSessionStartBudget (20 s)
// after its open; its grace counts from there. Before, it counted as
// starting for good: never stalled, never reopened, and camera.start spared
// it.
void testStartThatNeverReturns() {
  using broadify::meeting::cameraStartupGraceStart;
  using broadify::meeting::kCameraSessionStartBudget;
  expect(cameraStartupGraceStart(kBase, std::nullopt, kBase + seconds(5)) == kBase + seconds(5),
         "a start that has not returned counts from the read time");
  expect(cameraStartupGraceStart(kBase, kBase + seconds(6), kBase + seconds(30)) ==
             kBase + seconds(6),
         "a start that returned counts from its return");
  expect(cameraStartupGraceStart(kBase, std::nullopt, kBase + seconds(60)) ==
             kBase + kCameraSessionStartBudget,
         "a start that never returns counts from 20 s after the open");
  expect(cameraStartupGraceStart(kBase, kBase + seconds(25), kBase + seconds(30)) ==
             kBase + kCameraSessionStartBudget,
         "a start that returns after 20 s counts from 20 s after the open");
  for (const uint32_t fps : {25u, 30u, 50u, 60u}) {
    const auto tick = tickOf(fps);
    CameraStallWatch watch;
    const Timeline timeline = runSession(
        watch, tick, seconds(45), [](CameraStallClock::duration since, CameraStallTick &next) {
          next.sessionStartedAt = cameraStartupGraceStart(kBase, std::nullopt, kBase + since);
        });
    expect(timeline.stalled.size() == 1u &&
               around(timeline.stalled[0], kCameraSessionStartBudget + milliseconds(16500), tick),
           at(fps, "a session whose start never returns is stalled 36.5 s after its open"));
    expect(!timeline.reopens.empty() &&
               around(timeline.reopens[0], kCameraSessionStartBudget + seconds(18), tick),
           at(fps, "and reopened 38 s after it"));
  }
}

CameraStallStream sessionStream(const std::string &key, int index, CameraStallRole role,
                                uint64_t latestFrameNs) {
  CameraStallStream result = stream(key, index, role, latestFrameNs);
  result.sessionId = static_cast<uint64_t>(index) + 1u;
  result.sessionStartedAt = kBase;
  return result;
}

// The same rules for every role: a standby or PiP camera that starts slowly
// is left alone, one that never delivers is reopened after the grace; with
// recovery off it is only reported.
void testStartupGraceForEveryRole() {
  const auto tick = tickOf(30u);
  for (const bool recovery : {true, false}) {
    CameraStallWatches watches(recovery);
    std::map<std::string, Timeline> timelines;
    for (CameraStallClock::duration since{}; since <= seconds(19); since += tick) {
      const uint64_t regular = newestFrameNs(since, {}, CameraStallClock::duration::zero(), kNever);
      const uint64_t slow = newestFrameNs(since, {}, seconds(9), kNever);
      const auto reports = watches.tick(
          kBase + since,
          {sessionStream("program", 0, CameraStallRole::Program, regular),
           sessionStream("pip", 1, CameraStallRole::Pip, slow),
           sessionStream("standby-slow", 2, CameraStallRole::Standby, slow),
           sessionStream("standby-dead", 3, CameraStallRole::Standby, 0u)},
          {}, false, false);
      for (const CameraStallReport &report : reports) {
        Timeline &timeline = timelines[report.stableKey];
        if (report.step.stalled) {
          timeline.stalled.push_back(since);
        }
        if (report.step.reopenDue) {
          timeline.reopens.push_back(since);
        }
      }
      if (since < seconds(16)) {
        expect(!watches.programStalled() && !watches.pipStalled(), "no stall flag in the grace");
      }
    }
    expect(timelines.count("program") == 0u && timelines.count("pip") == 0u &&
               timelines.count("standby-slow") == 0u,
           "a delivering or slowly starting camera is left alone in every role");
    const Timeline &dead = timelines["standby-dead"];
    expect(dead.stalled.size() == 1u && around(dead.stalled[0], milliseconds(16500), tick),
           "a standby camera without frames is stalled 1.5 s after the grace");
    if (recovery) {
      expect(dead.reopens.size() == 1u && around(dead.reopens[0], seconds(18), tick),
             "a standby camera without frames is reopened two windows after the grace");
    } else {
      expect(dead.reopens.empty(), "recovery off: reported, never reopened");
    }
  }
}

// The program camera's startup grace as the loop hands it to camera.start
// (programStarting): only for the program role, only with sessions, and for
// a reopened session again, while the stall of the first one still shows.
void testProgramStarting() {
  const auto tick = tickOf(30u);
  CameraStallWatches watches(/*recoveryEnabled=*/true);
  const std::vector<CameraStallClock::duration> samples{seconds(5), seconds(17), seconds(25)};
  std::vector<bool> starting;
  bool stalledWhileStartingAgain = false;
  for (CameraStallClock::duration since{}; since <= seconds(40); since += tick) {
    CameraStallStream program = sessionStream("program", 0, CameraStallRole::Program, 0u);
    if (since >= seconds(20)) {
      program.sessionId = 9u;  // reopened at 20 s, no frame yet
      program.sessionStartedAt = kBase + seconds(20);
    }
    const CameraStallStream pip = sessionStream(
        "pip", 1, CameraStallRole::Pip,
        newestFrameNs(since, {}, CameraStallClock::duration::zero(), kNever));
    (void)watches.tick(kBase + since, {program, pip}, {}, false, false);
    if (starting.size() < samples.size() && since >= samples[starting.size()]) {
      starting.push_back(watches.programStarting());
      stalledWhileStartingAgain = watches.programStalled();
    }
  }
  expect((starting == std::vector<bool>{true, false, true}),
         "the program camera starts in its grace, not after it, and again after a reopen");
  expect(stalledWhileStartingAgain, "the stall of the first session still shows meanwhile");

  CameraStallWatches withoutSessions(/*recoveryEnabled=*/true);
  (void)withoutSessions.tick(kBase, {stream("program", 0, CameraStallRole::Program, 1u)}, {},
                             false, false);
  expect(!withoutSessions.programStarting(), "a backend without sessions never starts");
  withoutSessions.clear();
  expect(!withoutSessions.programStarting(), "no camera, nothing starts");
}

}  // namespace

int main() {
  testPerTickAtProgramRates();
  testOnlyAFrameEndsTheStall();
  testNeverWhileAnOpenIsPending();
  testATickGapIsNoStallTime();
  testVirtualCameraDelaysTheReopen();
  testEveryOpenCamera();
  testPendingGraceAndSwitch();
  testPendingCameraWithoutSession();
  testSlowFirstFrame();
  testIrregularStart();
  testNeverDeliveringCamera();
  testReopenedSessionHasItsOwnGrace();
  testStopAfterNormalRunning();
  testLateFirstFrame();
  testGraceCountsFromTheStart();
  testStartThatNeverReturns();
  testStartupGraceForEveryRole();
  testProgramStarting();
  std::cout << "frame_pipeline_stall_test passed" << std::endl;
  return 0;
}
