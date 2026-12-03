#include "capture/camera_capture_plan.h"

#include <algorithm>

namespace broadify::meeting {
namespace {

constexpr uint32_t kUhdWidth = 3840u;
constexpr uint32_t kUhdHeight = 2160u;

bool containsRate(const std::vector<uint32_t> &rates, uint32_t fps) {
  return std::find(rates.begin(), rates.end(), fps) != rates.end();
}

}  // namespace

const char *cameraUpscaleReasonName(CameraUpscaleReason reason) {
  switch (reason) {
    case CameraUpscaleReason::None:
      return nullptr;
    case CameraUpscaleReason::CameraSize:
      return "camera_size";
    case CameraUpscaleReason::Host:
      return "host";
    case CameraUpscaleReason::CameraFps:
      return "camera_fps";
    case CameraUpscaleReason::ProgramFps:
      return "program_fps";
    case CameraUpscaleReason::Keyer:
      return "keyer";
    case CameraUpscaleReason::Device:
      return "device";
  }
  return nullptr;
}

CameraCapturePlan planCameraCapture(const CameraCapturePlanInput &input) {
  CameraCapturePlan plan;
  // The landscape equivalent of the canvas (captureRequestSize).
  plan.width = std::max(input.programWidth, input.programHeight);
  plan.height = std::min(input.programWidth, input.programHeight);
  const bool portraitProgram = input.programHeight > input.programWidth;
  const bool turned =
      input.rotationDegrees == 90u || input.rotationDegrees == 270u;
  if (!portraitProgram || turned) {
    return plan;
  }
  // Portrait program from an upright landscape camera: the visible strip is
  // only 9/16 of the picture width, so a 1080p camera is enlarged 1.78x.
  const bool cameraHasUhd =
      (input.cameraUhdFps.has_value() && !input.cameraUhdFps->empty()) ||
      input.cameraHasUhdMode;
  if (!cameraHasUhd) {
    plan.reason = CameraUpscaleReason::CameraSize;
  } else if (input.uhdPortraitMaxFps == 0u) {
    plan.reason = CameraUpscaleReason::Host;
  } else if (!input.cameraUhdFps.has_value() ||
             !containsRate(*input.cameraUhdFps, input.programFps)) {
    plan.reason = CameraUpscaleReason::CameraFps;
  } else if (input.programFps > input.uhdPortraitMaxFps) {
    plan.reason = CameraUpscaleReason::ProgramFps;
  } else if (input.keyerEnabled) {
    plan.reason = CameraUpscaleReason::Keyer;
  } else {
    plan.width = kUhdWidth;
    plan.height = kUhdHeight;
    plan.uhdPortrait = true;
  }
  return plan;
}

CameraUpscaleReason resolveCameraUpscaleReason(const CameraCapturePlan &plan,
                                               uint32_t capturedWidth,
                                               uint32_t capturedHeight,
                                               bool upscaled) {
  if (!upscaled) {
    return CameraUpscaleReason::None;
  }
  if (plan.reason != CameraUpscaleReason::None) {
    return plan.reason;
  }
  if (plan.uhdPortrait &&
      (capturedWidth < plan.width || capturedHeight < plan.height)) {
    return CameraUpscaleReason::Device;
  }
  return CameraUpscaleReason::CameraSize;
}

}  // namespace broadify::meeting
