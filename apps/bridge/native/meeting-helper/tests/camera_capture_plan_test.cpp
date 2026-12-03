// Capture size of the camera per program (design section 3.1) and every
// reason of section 3.2. Before this rule the helper always asked for the
// landscape equivalent of the canvas (captureRequestSize): 1920x1080 for a
// 1080x1920 program, also from a camera with 4K.
#include "capture/camera_capture_plan.h"

#include <cstdlib>
#include <cstring>
#include <iostream>

using broadify::meeting::CameraCapturePlan;
using broadify::meeting::CameraCapturePlanInput;
using broadify::meeting::CameraUpscaleReason;
using broadify::meeting::cameraUpscaleReasonName;
using broadify::meeting::planCameraCapture;
using broadify::meeting::resolveCameraUpscaleReason;

#define CHECK(expr)                                                     \
  do {                                                                  \
    if (!(expr)) {                                                       \
      std::cerr << "CHECK failed at " << __FILE__ << ":" << __LINE__    \
                << ": " << #expr << "\n";                              \
      std::exit(1);                                                      \
    }                                                                   \
  } while (0)

namespace {

// 9:16 at 30 fps on an Apple Silicon Mac with the release switch, from a
// camera that delivers 4K at 25 and 30 fps, keying off.
CameraCapturePlanInput portrait30() {
  CameraCapturePlanInput input;
  input.programWidth = 1080u;
  input.programHeight = 1920u;
  input.programFps = 30u;
  input.uhdPortraitMaxFps = 30u;
  input.cameraUhdFps = std::vector<uint32_t>{25u, 30u};
  return input;
}

bool requests(const CameraCapturePlan &plan, uint32_t width, uint32_t height) {
  return plan.width == width && plan.height == height;
}

}  // namespace

int main() {
  // Portrait, upright camera with 4K at the program rate: 4K, scaled down.
  {
    const CameraCapturePlan plan = planCameraCapture(portrait30());
    CHECK(requests(plan, 3840u, 2160u));
    CHECK(plan.uhdPortrait);
    CHECK(plan.reason == CameraUpscaleReason::None);
    CameraCapturePlanInput at25 = portrait30();
    at25.programFps = 25u;
    CHECK(requests(planCameraCapture(at25), 3840u, 2160u));
    CameraCapturePlanInput upsideDown = portrait30();
    upsideDown.rotationDegrees = 180u;
    CHECK(requests(planCameraCapture(upsideDown), 3840u, 2160u));
  }

  // 60 fps program, camera with 4K only up to 30 (Cam Link 4K): never 4K30
  // (repeated frames); 1080p and camera_fps.
  {
    CameraCapturePlanInput input = portrait30();
    input.programFps = 60u;
    input.cameraUhdFps = std::vector<uint32_t>{25u, 30u};
    const CameraCapturePlan plan = planCameraCapture(input);
    CHECK(requests(plan, 1920u, 1080u));
    CHECK(!plan.uhdPortrait);
    CHECK(plan.reason == CameraUpscaleReason::CameraFps);
  }

  // No 4K mode at all (Pocket 6K over HDMI): camera_size; also when the
  // backend does not read the device formats (uhd_fps unknown).
  {
    CameraCapturePlanInput input = portrait30();
    input.cameraUhdFps = std::vector<uint32_t>{};
    CHECK(planCameraCapture(input).reason == CameraUpscaleReason::CameraSize);
    CHECK(requests(planCameraCapture(input), 1920u, 1080u));
    input.cameraUhdFps = std::nullopt;
    CHECK(planCameraCapture(input).reason == CameraUpscaleReason::CameraSize);
  }

  // 4K only at a rate no program uses (29.97 / 59.94, 24): the camera has 4K,
  // so camera_fps ("not at this rate"), never camera_size ("no 4K"); 1080p.
  {
    CameraCapturePlanInput input = portrait30();
    input.cameraUhdFps = std::vector<uint32_t>{};
    input.cameraHasUhdMode = true;
    const CameraCapturePlan plan = planCameraCapture(input);
    CHECK(requests(plan, 1920u, 1080u));
    CHECK(!plan.uhdPortrait);
    CHECK(plan.reason == CameraUpscaleReason::CameraFps);
    // The host gate still comes first.
    input.uhdPortraitMaxFps = 0u;
    CHECK(planCameraCapture(input).reason == CameraUpscaleReason::Host);
  }

  // The bridge did not pass the option (Windows, Intel Mac, < 16 GB, switch off): host.
  {
    CameraCapturePlanInput input = portrait30();
    input.uhdPortraitMaxFps = 0u;
    const CameraCapturePlan plan = planCameraCapture(input);
    CHECK(requests(plan, 1920u, 1080u));
    CHECK(plan.reason == CameraUpscaleReason::Host);
  }

  // Camera has 4K at 60, but v1 releases the 4K picture only up to 30: program_fps.
  {
    CameraCapturePlanInput input = portrait30();
    input.programFps = 60u;
    input.cameraUhdFps = std::vector<uint32_t>{25u, 30u, 50u, 60u};
    const CameraCapturePlan plan = planCameraCapture(input);
    CHECK(requests(plan, 1920u, 1080u));
    CHECK(plan.reason == CameraUpscaleReason::ProgramFps);
  }

  // Keying on when the camera opens: 1080p, keyer.
  {
    CameraCapturePlanInput input = portrait30();
    input.keyerEnabled = true;
    const CameraCapturePlan plan = planCameraCapture(input);
    CHECK(requests(plan, 1920u, 1080u));
    CHECK(plan.reason == CameraUpscaleReason::Keyer);
  }

  // Reason order: camera_size before host before camera_fps before program_fps before keyer.
  {
    CameraCapturePlanInput input = portrait30();
    input.cameraUhdFps = std::vector<uint32_t>{};
    input.uhdPortraitMaxFps = 0u;
    input.keyerEnabled = true;
    CHECK(planCameraCapture(input).reason == CameraUpscaleReason::CameraSize);
    input.cameraUhdFps = std::vector<uint32_t>{30u};
    input.programFps = 60u;
    CHECK(planCameraCapture(input).reason == CameraUpscaleReason::Host);
    input.uhdPortraitMaxFps = 30u;
    CHECK(planCameraCapture(input).reason == CameraUpscaleReason::CameraFps);
    input.cameraUhdFps = std::vector<uint32_t>{30u, 60u};
    CHECK(planCameraCapture(input).reason == CameraUpscaleReason::ProgramFps);
    input.programFps = 30u;
    CHECK(planCameraCapture(input).reason == CameraUpscaleReason::Keyer);
  }

  // Camera turned by 90/270 in portrait: 1920x1080, turned exactly the
  // canvas, no reason - also from a camera with 4K.
  for (const uint32_t degrees : {90u, 270u}) {
    CameraCapturePlanInput input = portrait30();
    input.rotationDegrees = degrees;
    const CameraCapturePlan plan = planCameraCapture(input);
    CHECK(requests(plan, 1920u, 1080u));
    CHECK(!plan.uhdPortrait);
    CHECK(plan.reason == CameraUpscaleReason::None);
  }

  // Landscape programs keep the program size, any rotation, no reason.
  for (const uint32_t degrees : {0u, 90u, 180u, 270u}) {
    CameraCapturePlanInput hd = portrait30();
    hd.programWidth = 1920u;
    hd.programHeight = 1080u;
    hd.rotationDegrees = degrees;
    const CameraCapturePlan hdPlan = planCameraCapture(hd);
    CHECK(requests(hdPlan, 1920u, 1080u));
    CHECK(hdPlan.reason == CameraUpscaleReason::None);
    CameraCapturePlanInput uhd = hd;
    uhd.programWidth = 3840u;
    uhd.programHeight = 2160u;
    CHECK(requests(planCameraCapture(uhd), 3840u, 2160u));
    CameraCapturePlanInput small = hd;
    small.programWidth = 1280u;
    small.programHeight = 720u;
    CHECK(requests(planCameraCapture(small), 1280u, 720u));
  }

  // upscale_reason of a running camera.
  {
    const CameraCapturePlan uhdPlan = planCameraCapture(portrait30());
    // 4K asked for, device runs 1080p: device.
    CHECK(resolveCameraUpscaleReason(uhdPlan, 1920u, 1080u, true) ==
          CameraUpscaleReason::Device);
    // Not upscaled: no reason.
    CHECK(resolveCameraUpscaleReason(uhdPlan, 3840u, 2160u, false) ==
          CameraUpscaleReason::None);
    CameraCapturePlanInput noUhd = portrait30();
    noUhd.cameraUhdFps = std::vector<uint32_t>{};
    CHECK(resolveCameraUpscaleReason(planCameraCapture(noUhd), 1920u, 1080u, true) ==
          CameraUpscaleReason::CameraSize);
    // 720p camera in a 1080p program: camera_size.
    CameraCapturePlanInput landscape = portrait30();
    landscape.programWidth = 1920u;
    landscape.programHeight = 1080u;
    CHECK(resolveCameraUpscaleReason(planCameraCapture(landscape), 1280u, 720u, true) ==
          CameraUpscaleReason::CameraSize);
  }

  CHECK(cameraUpscaleReasonName(CameraUpscaleReason::None) == nullptr);
  CHECK(std::strcmp(cameraUpscaleReasonName(CameraUpscaleReason::CameraSize), "camera_size") == 0);
  CHECK(std::strcmp(cameraUpscaleReasonName(CameraUpscaleReason::Host), "host") == 0);
  CHECK(std::strcmp(cameraUpscaleReasonName(CameraUpscaleReason::CameraFps), "camera_fps") == 0);
  CHECK(std::strcmp(cameraUpscaleReasonName(CameraUpscaleReason::ProgramFps), "program_fps") == 0);
  CHECK(std::strcmp(cameraUpscaleReasonName(CameraUpscaleReason::Keyer), "keyer") == 0);
  CHECK(std::strcmp(cameraUpscaleReasonName(CameraUpscaleReason::Device), "device") == 0);

  std::cout << "camera_capture_plan_test passed\n";
  return 0;
}
