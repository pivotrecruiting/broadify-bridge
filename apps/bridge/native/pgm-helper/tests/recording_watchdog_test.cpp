// A recording that takes frames and does not grow is over; one without frames is not.
#include "recorder/recording_watchdog.h"

#include <cstdlib>
#include <iostream>

using namespace broadify::pgm;

static void fail(const char *m) { std::cerr << "recording_watchdog_test failed: " << m << std::endl; std::exit(1); }

int main() {
  constexpr uint64_t kTick = 500'000'000ULL;
  constexpr uint64_t kTicks = kRecordingStallNs / kTick;

  RecordingWatchdog healthy;
  healthy.arm(1);
  for (uint64_t i = 1; i <= kTicks * 3; ++i) {
    if (healthy.onTick(1 + i * kTick, i * 15, i * 15)) fail("a growing file is not stalled");
  }

  // Nothing is ever written: reported after the limit, not before.
  RecordingWatchdog stalled;
  stalled.arm(1);
  for (uint64_t i = 1; i < kTicks; ++i) {
    if (stalled.onTick(1 + i * kTick, i * 15, 0)) fail("reported too early");
  }
  if (!stalled.onTick(1 + kTicks * kTick, kTicks * 15, 0)) fail("a stall must be reported");

  // No frames arrive (signal gone): however long, this is a gap and not a stall.
  RecordingWatchdog idle;
  idle.arm(1);
  for (uint64_t i = 1; i <= kTicks * 3; ++i) {
    if (idle.onTick(1 + i * kTick, 100, 90)) fail("no frames, no stall");
  }
  // When they come back the full time counts again.
  if (idle.onTick(1 + (kTicks * 3 + 1) * kTick, 115, 90)) fail("the time starts when the frames return");

  // A new recording starts from zero.
  stalled.arm(1 + kTicks * kTick);
  if (stalled.onTick(1 + (kTicks + 1) * kTick, 15, 0)) fail("arm must restart the time");

  std::cout << "recording_watchdog_test passed" << std::endl;
  return 0;
}
