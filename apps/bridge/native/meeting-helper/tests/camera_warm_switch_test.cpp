#include "capture/camera_warm_switch.h"

#include <iostream>

using broadify::meeting::decideWarmStart;
using broadify::meeting::kWarmFrameMaxAgeNs;
using broadify::meeting::WarmStartAction;
using broadify::meeting::WarmStartTarget;

namespace {

bool expect(bool condition, const char *what) {
  if (!condition) {
    std::cerr << "camera_warm_switch_test failed: " << what << std::endl;
  }
  return condition;
}

constexpr uint64_t kNow = 100'000'000'000ull;

WarmStartTarget openTarget(bool isProgram, bool sameSize, uint64_t lastFrameNs) {
  WarmStartTarget target;
  target.open = true;
  target.isProgram = isProgram;
  target.sameSize = sameSize;
  target.hasFrame = lastFrameNs != 0;
  target.lastFrameNs = lastFrameNs;
  return target;
}

}  // namespace

int main() {
  bool ok = true;

  // Nothing on air: a plain open, whatever the target looks like.
  ok &= expect(decideWarmStart(false, {}, kNow) == WarmStartAction::OpenFresh,
               "stopped engine opens fresh");

  // Target not open while a camera runs: open beside it, swap on first frame.
  ok &= expect(decideWarmStart(true, {}, kNow) == WarmStartAction::OpenAndSwap,
               "closed target is opened and swapped");

  // Target open, same size, fresh frame: just move the pointer.
  ok &= expect(decideWarmStart(true, openTarget(false, true, kNow - 50'000'000ull), kNow) ==
                   WarmStartAction::SwitchPointer,
               "fresh standby camera is a pointer switch");
  ok &= expect(decideWarmStart(true, openTarget(true, true, kNow - 50'000'000ull), kNow) ==
                   WarmStartAction::SwitchPointer,
               "fresh program camera again is a pointer switch");

  // Target open but stale (no frame for longer than the window): the same
  // device must not be opened twice, so close it and open it again.
  ok &= expect(decideWarmStart(true, openTarget(true, true, kNow - kWarmFrameMaxAgeNs), kNow) ==
                   WarmStartAction::CloseAndOpen,
               "stale program camera is closed and opened");
  ok &= expect(decideWarmStart(true, openTarget(false, true, 0), kNow) ==
                   WarmStartAction::CloseAndOpen,
               "open camera without any frame after its startup grace is closed and opened");

  // Target open at another size: close and open, program or not.
  ok &= expect(decideWarmStart(true, openTarget(true, false, kNow - 1'000ull), kNow) ==
                   WarmStartAction::CloseAndOpen,
               "size change of the program camera is close and open");
  ok &= expect(decideWarmStart(true, openTarget(false, false, kNow - 1'000ull), kNow) ==
                   WarmStartAction::CloseAndOpen,
               "size change of a standby camera is close and open");

  // An open standby in its startup grace (no frame yet, or a pause of its
  // first seconds) is kept: the program moves on its next frame. Closing it
  // would restart the stream it waits for.
  {
    WarmStartTarget waiting = openTarget(false, true, 0);
    waiting.starting = true;
    ok &= expect(decideWarmStart(true, waiting, kNow) == WarmStartAction::SwitchOnFrame,
                 "a starting standby without a frame is kept");
    WarmStartTarget pausing = openTarget(false, true, kNow - kWarmFrameMaxAgeNs);
    pausing.starting = true;
    ok &= expect(decideWarmStart(true, pausing, kNow) == WarmStartAction::SwitchOnFrame,
                 "a starting standby in a pause is kept");
    WarmStartTarget delivering = openTarget(false, true, kNow - 50'000'000ull);
    delivering.starting = true;
    ok &= expect(decideWarmStart(true, delivering, kNow) == WarmStartAction::SwitchPointer,
                 "a starting standby that delivers is a pointer switch");
    WarmStartTarget resized = openTarget(false, false, 0);
    resized.starting = true;
    ok &= expect(decideWarmStart(true, resized, kNow) == WarmStartAction::CloseAndOpen,
                 "a starting standby at another size is closed and opened");
    // The program camera: whether a stalled one is restarted is the control
    // server's call (camera.start spares one in its startup grace).
    WarmStartTarget program = openTarget(true, true, 0);
    program.starting = true;
    ok &= expect(decideWarmStart(true, program, kNow) == WarmStartAction::CloseAndOpen,
                 "a stale program camera is closed and opened, starting or not");
  }

  // Boundary: a frame exactly at the age limit is stale; one tick younger is fresh.
  ok &= expect(decideWarmStart(true, openTarget(false, true, kNow - kWarmFrameMaxAgeNs + 1), kNow) ==
                   WarmStartAction::SwitchPointer,
               "frame one tick inside the window is fresh");
  // A clock that went backwards never counts as fresh.
  ok &= expect(decideWarmStart(true, openTarget(false, true, kNow + 1), kNow) ==
                   WarmStartAction::CloseAndOpen,
               "future frame timestamp is not fresh");

  if (ok) {
    std::cout << "camera_warm_switch_test passed" << std::endl;
  }
  return ok ? 0 : 1;
}
