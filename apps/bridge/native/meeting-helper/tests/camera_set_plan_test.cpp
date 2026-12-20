#include "capture/camera_set_plan.h"

#include <iostream>
#include <map>
#include <string>
#include <vector>

using broadify::meeting::CameraSetPlan;
using broadify::meeting::OpenCameraStream;
using broadify::meeting::planCameraSet;
using broadify::meeting::resolveProgramAfterSet;

namespace {

using Ids = std::vector<std::string>;

bool expect(bool condition, const char *what) {
  if (!condition) {
    std::cerr << "camera_set_plan_test failed: " << what << std::endl;
  }
  return condition;
}

OpenCameraStream stream(uint32_t width = 1920, uint32_t height = 1080, uint32_t fps = 30) {
  OpenCameraStream open;
  open.width = width;
  open.height = height;
  open.fps = fps;
  return open;
}

}  // namespace

int main() {
  bool ok = true;

  // Nothing open: everything requested is opened, in request order.
  {
    const CameraSetPlan plan = planCameraSet({}, {"cam-a", "cam-b"}, 1920, 1080, 30);
    ok &= expect(plan.open == Ids{"cam-a", "cam-b"}, "cold set opens all");
    ok &= expect(plan.keep.empty() && plan.reopen.empty() && plan.close.empty(),
                 "cold set has nothing else to do");
    ok &= expect(plan.requested == Ids{"cam-a", "cam-b"}, "cold set keeps the request order");
  }

  // PiP activation: the running program camera stays untouched, only the
  // second camera is opened.
  {
    const std::map<std::string, OpenCameraStream> open = {{"cam-a", stream()}};
    const CameraSetPlan plan = planCameraSet(open, {"cam-a", "cam-b"}, 1920, 1080, 30);
    ok &= expect(plan.keep == Ids{"cam-a"}, "program camera kept");
    ok &= expect(plan.open == Ids{"cam-b"}, "second camera opened");
    ok &= expect(plan.reopen.empty() && plan.close.empty(), "nothing closed");
  }

  // Shrinking the set closes the camera that is no longer requested.
  {
    const std::map<std::string, OpenCameraStream> open = {{"cam-a", stream()},
                                                          {"cam-b", stream()}};
    const CameraSetPlan plan = planCameraSet(open, {"cam-b"}, 1920, 1080, 30);
    ok &= expect(plan.keep == Ids{"cam-b"}, "requested camera kept");
    ok &= expect(plan.close == Ids{"cam-a"}, "dropped camera closed");
    ok &= expect(plan.open.empty() && plan.reopen.empty(), "no device work");
  }

  // Another size (keyer on/off changes the plan): same device, so it is
  // closed first and opened again, never run twice at once.
  {
    const std::map<std::string, OpenCameraStream> open = {{"cam-a", stream(3840, 2160)}};
    const CameraSetPlan plan = planCameraSet(open, {"cam-a"}, 1920, 1080, 30);
    ok &= expect(plan.reopen == Ids{"cam-a"}, "size change reopens");
    ok &= expect(plan.keep.empty() && plan.open.empty() && plan.close.empty(),
                 "size change does nothing else");
  }
  {
    const std::map<std::string, OpenCameraStream> open = {{"cam-a", stream(1920, 1080, 30)}};
    const CameraSetPlan plan = planCameraSet(open, {"cam-a"}, 1920, 1080, 60);
    ok &= expect(plan.reopen == Ids{"cam-a"}, "rate change reopens");
  }

  // The request order is free of the order the cameras were opened in (a
  // device list that changed its order, a page that sorts differently): the
  // same devices at the same size are kept, whatever their place.
  {
    const std::map<std::string, OpenCameraStream> open = {{"cam-a", stream()},
                                                          {"cam-b", stream()},
                                                          {"cam-c", stream()}};
    const CameraSetPlan plan =
        planCameraSet(open, {"cam-c", "cam-a", "cam-b"}, 1920, 1080, 30);
    ok &= expect(plan.keep == Ids{"cam-c", "cam-a", "cam-b"}, "a reordered request keeps all");
    ok &= expect(plan.open.empty() && plan.reopen.empty() && plan.close.empty(),
                 "a reordered request plans no device work");
  }

  // Duplicate devices in the request collapse to one stream.
  {
    const CameraSetPlan plan = planCameraSet({}, {"cam-a", "cam-a"}, 1920, 1080, 30);
    ok &= expect(plan.open == Ids{"cam-a"}, "duplicate request opens once");
    ok &= expect(plan.requested == Ids{"cam-a"}, "duplicate request is listed once");
  }

  // Program after the set: the camera on air stays when it is still open,
  // whatever its place in the request; else the first requested camera that
  // runs; none when no requested camera runs.
  {
    const CameraSetPlan plan = planCameraSet({}, {"cam-a", "cam-b", "cam-c"}, 1920, 1080, 30);
    ok &= expect(resolveProgramAfterSet(plan, {"cam-a", "cam-b"}, "cam-b") == "cam-b",
                 "the camera on air stays although it is not the first requested");
    ok &= expect(resolveProgramAfterSet(plan, {"cam-a", "cam-b"}, "") == "cam-a",
                 "first requested camera when nothing was on air");
    ok &= expect(resolveProgramAfterSet(plan, {"cam-b", "cam-c"}, "cam-x") == "cam-b",
                 "first requested camera that runs when the camera on air was dropped");
    ok &= expect(resolveProgramAfterSet(plan, {"cam-c"}, "cam-a") == "cam-c",
                 "the next requested camera when the first did not open");
    ok &= expect(resolveProgramAfterSet(plan, {"cam-x"}, "").empty(),
                 "no program when no requested camera runs");
    ok &= expect(resolveProgramAfterSet(plan, {}, "cam-a").empty(), "empty set has no program");
  }

  if (ok) {
    std::cout << "camera_set_plan_test passed" << std::endl;
  }
  return ok ? 0 : 1;
}
