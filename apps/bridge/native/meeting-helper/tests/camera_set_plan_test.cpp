#include "capture/camera_set_plan.h"

#include <iostream>
#include <map>
#include <string>
#include <vector>

using broadify::meeting::CameraSetPlan;
using broadify::meeting::OpenCameraStream;
using broadify::meeting::planCameraSet;
using broadify::meeting::resolveProgramIndexAfterSet;

namespace {

bool expect(bool condition, const char *what) {
  if (!condition) {
    std::cerr << "camera_set_plan_test failed: " << what << std::endl;
  }
  return condition;
}

OpenCameraStream stream(const char *id, uint32_t width = 1920,
                        uint32_t height = 1080, uint32_t fps = 30) {
  OpenCameraStream open;
  open.cameraId = id;
  open.width = width;
  open.height = height;
  open.fps = fps;
  return open;
}

}  // namespace

int main() {
  bool ok = true;

  // Nothing open: everything requested is opened, the first is the program.
  {
    const CameraSetPlan plan =
        planCameraSet({}, {{0, "cam-a"}, {1, "cam-b"}}, 1920, 1080, 30);
    ok &= expect(plan.open == std::vector<int>{0, 1}, "cold set opens all");
    ok &= expect(plan.keep.empty() && plan.reopen.empty() && plan.close.empty(),
                 "cold set has nothing else to do");
    ok &= expect(plan.programIndex == 0, "cold set program is the first");
  }

  // PiP activation: the running program camera stays untouched, only the
  // second camera is opened.
  {
    const std::map<int, OpenCameraStream> open = {{0, stream("cam-a")}};
    const CameraSetPlan plan =
        planCameraSet(open, {{0, "cam-a"}, {1, "cam-b"}}, 1920, 1080, 30);
    ok &= expect(plan.keep == std::vector<int>{0}, "program camera kept");
    ok &= expect(plan.open == std::vector<int>{1}, "second camera opened");
    ok &= expect(plan.reopen.empty() && plan.close.empty(), "nothing closed");
    ok &= expect(plan.programIndex == 0, "program stays the first");
  }

  // Shrinking the set closes the camera that is no longer requested.
  {
    const std::map<int, OpenCameraStream> open = {{0, stream("cam-a")},
                                                  {1, stream("cam-b")}};
    const CameraSetPlan plan =
        planCameraSet(open, {{1, "cam-b"}}, 1920, 1080, 30);
    ok &= expect(plan.keep == std::vector<int>{1}, "requested camera kept");
    ok &= expect(plan.close == std::vector<int>{0}, "dropped camera closed");
    ok &= expect(plan.open.empty() && plan.reopen.empty(), "no device work");
    ok &= expect(plan.programIndex == 1, "program moves to the first requested");
  }

  // Another size (keyer on/off changes the plan): same device, so it is
  // closed first and opened again, never run twice at once.
  {
    const std::map<int, OpenCameraStream> open = {{0, stream("cam-a", 3840, 2160)}};
    const CameraSetPlan plan =
        planCameraSet(open, {{0, "cam-a"}}, 1920, 1080, 30);
    ok &= expect(plan.reopen == std::vector<int>{0}, "size change reopens");
    ok &= expect(plan.keep.empty() && plan.open.empty() && plan.close.empty(),
                 "size change does nothing else");
  }
  {
    const std::map<int, OpenCameraStream> open = {{0, stream("cam-a", 1920, 1080, 30)}};
    const CameraSetPlan plan =
        planCameraSet(open, {{0, "cam-a"}}, 1920, 1080, 60);
    ok &= expect(plan.reopen == std::vector<int>{0}, "rate change reopens");
  }

  // Index shift after a replug: index 1 now resolves to another device than
  // the stream under index 1 holds, so that stream is closed first and the
  // requested device opened under the index (never a silent wrong camera).
  {
    const std::map<int, OpenCameraStream> open = {{0, stream("cam-a")},
                                                  {1, stream("cam-b")}};
    const CameraSetPlan plan =
        planCameraSet(open, {{0, "cam-a"}, {1, "cam-c"}}, 1920, 1080, 30);
    ok &= expect(plan.keep == std::vector<int>{0}, "unchanged camera kept");
    ok &= expect(plan.reopen == std::vector<int>{1}, "new device under old index reopens the slot");
    ok &= expect(plan.open.empty() && plan.close.empty(), "the slot is reopened, not listed twice");
  }

  // Duplicate indices in the request collapse to one stream.
  {
    const CameraSetPlan plan =
        planCameraSet({}, {{0, "cam-a"}, {0, "cam-a"}}, 1920, 1080, 30);
    ok &= expect(plan.open == std::vector<int>{0}, "duplicate request opens once");
  }

  // Program after the set: the planned program when it opened, else the
  // current program when it survived, else the first open camera.
  {
    CameraSetPlan plan;
    plan.programIndex = 1;
    ok &= expect(resolveProgramIndexAfterSet(plan, {0, 1}, 0) == 1,
                 "planned program wins when open");
    ok &= expect(resolveProgramIndexAfterSet(plan, {0, 2}, 0) == 0,
                 "current program stays when the planned one failed");
    ok &= expect(resolveProgramIndexAfterSet(plan, {2, 3}, 0) == 2,
                 "first open camera when neither is open");
    ok &= expect(resolveProgramIndexAfterSet(plan, {}, 0) == -1,
                 "empty set has no program");
  }

  if (ok) {
    std::cout << "camera_set_plan_test passed" << std::endl;
  }
  return ok ? 0 : 1;
}
