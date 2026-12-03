#pragma once

#include <cstdint>
#include <optional>
#include <string>
#include <vector>

namespace broadify::meeting {

// Why the camera picture is enlarged in the program (engine.camera_format
// upscale_reason, ADR-0010 addendum 2026-11-26). The plan decides the first
// five when a portrait program could have used a 4K camera picture; Device is
// only known once the camera runs smaller than it was asked for.
enum class CameraUpscaleReason {
  None,
  // The camera has no large enough mode (no 4K; or 720p in a 1080p program).
  CameraSize,
  // This machine/bridge does not capture 4K for a portrait program
  // (--camera-uhd-portrait-max-fps not given: Windows, Intel Mac, < 16 GB,
  // release switch off).
  Host,
  // The camera has 4K, but not at the program frame rate (Cam Link 4K: 4K
  // up to 30 fps).
  CameraFps,
  // A 4K camera picture is not released for this program frame rate (v1: up
  // to 30 fps).
  ProgramFps,
  // Keying was on when the camera was opened (keying runs up to 1080p).
  Keyer,
  // 4K was asked for and the device runs smaller.
  Device,
};

// Stable JSON name of a reason; nullptr for None.
const char *cameraUpscaleReasonName(CameraUpscaleReason reason);

struct CameraCapturePlanInput {
  uint32_t programWidth = 0;
  uint32_t programHeight = 0;
  uint32_t programFps = 0;
  // Clockwise rotation of this camera's picture (0/90/180/270).
  uint32_t rotationDegrees = 0;
  bool keyerEnabled = false;
  // --camera-uhd-portrait-max-fps: the highest program frame rate a portrait
  // program may capture the camera in 4K at; 0 = not allowed on this host.
  uint32_t uhdPortraitMaxFps = 0;
  // CameraInfo::uhdFps of the camera (program rates it delivers in 4K);
  // nullopt on backends that do not read the device formats (treated as no 4K).
  std::optional<std::vector<uint32_t>> cameraUhdFps;
  // CameraInfo::hasUhdMode: 4K at some rate, maybe none in cameraUhdFps
  // (29.97). Such a camera gets CameraFps, not CameraSize.
  bool cameraHasUhdMode = false;
};

// What to ask the camera for. A camera only offers landscape modes, so the
// request is always landscape.
struct CameraCapturePlan {
  uint32_t width = 0;
  uint32_t height = 0;
  // True when this is the 4K request of a portrait program (3840x2160 for a
  // 1080x1920 canvas): a smaller picture from the device is then `Device`.
  bool uhdPortrait = false;
  // Why the portrait program could not take the 4K request (None otherwise).
  CameraUpscaleReason reason = CameraUpscaleReason::None;
};

// Capture size of a camera for the running program (design section 3.1):
// - landscape program: the program size, any rotation (as before);
// - portrait program, camera turned by 90/270: 1920x1080, which turned is
//   exactly 1080x1920 (factor 1);
// - portrait program, camera upright (0/180): 3840x2160 when the host allows
//   it at the program rate, the camera has 4K at that rate (uhd_fps) and
//   keying is off; the 1215x2160 crop is then scaled down by 0.889.
//   Otherwise 1920x1080 with the first reason of: CameraSize, Host,
//   CameraFps, ProgramFps, Keyer. A camera with 4K only at 30 fps is never
//   asked for 4K by a 50/60 fps program (that would repeat frames).
CameraCapturePlan planCameraCapture(const CameraCapturePlanInput &input);

// The `upscale_reason` of a running camera (null when not upscaled): the
// plan's reason, else Device when the 4K portrait request came back smaller,
// else CameraSize.
CameraUpscaleReason resolveCameraUpscaleReason(const CameraCapturePlan &plan,
                                               uint32_t capturedWidth,
                                               uint32_t capturedHeight,
                                               bool upscaled);

}  // namespace broadify::meeting
