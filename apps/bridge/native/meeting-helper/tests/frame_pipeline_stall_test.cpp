// The program loop's stall watch (pipeline/camera_stall_watch.h), driven tick
// by tick the way the loop calls it: once per program tick, at 25, 30, 50 and
// 60 frames per second. Inverts the pin of audit MAC-4, WIN-V1, CTRL-3,
// PIPE-1, OUT-V1 and S-MULTI-8 (cluster "Stall reopen gate never fires"): the
// old gate reset its window count on every tick without a new window and
// never reached the reopen.
#include "pipeline/camera_stall_watch.h"

#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <functional>
#include <iostream>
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
  std::cout << "frame_pipeline_stall_test passed" << std::endl;
  return 0;
}
