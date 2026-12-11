#pragma once

// Objective-C++ only: how the macOS camera backend picks and sets a device
// format. Shared with the camera lab (lab/camera_lab_avfoundation.mm), which
// changes the format of a running session the way the backend sets it.

#include "capture/capture_format_selection.h"

#import <AVFoundation/AVFoundation.h>
#import <CoreMedia/CoreMedia.h>

#include <cstdint>
#include <string>
#include <vector>

namespace broadify::meeting {

// What applyCaptureFormat chose and whether the device took it; feeds the
// camera_format_selected event.
struct AppliedCaptureFormat {
  CaptureFormatSelection selection;
  uint32_t width = 0;
  uint32_t height = 0;
  std::string pixelFormat;
  AVCaptureDeviceFormat *format = nil;
  CMTime frameDuration = kCMTimeInvalid;
  bool applied = false;
  // True when the read-back after startRunning showed the session had reset
  // the format and it was applied a second time.
  bool reapplied = false;
  std::string failure;
};

// Dimensions and rate the device currently reports as active.
struct ActiveCaptureFormat {
  uint32_t width = 0;
  uint32_t height = 0;
  double fps = 0.0;
  std::string pixelFormat;
};

std::vector<CaptureFormatCandidate> captureFormatCandidates(
    NSArray<AVCaptureDeviceFormat *> *formats);
ActiveCaptureFormat readActiveCaptureFormat(AVCaptureDevice *device);
AppliedCaptureFormat applyCaptureFormat(AVCaptureDevice *device, int cameraIndex,
                                        uint32_t targetWidth,
                                        uint32_t targetHeight,
                                        uint32_t targetFps);
void verifyAppliedCaptureFormat(AVCaptureDevice *device, int cameraIndex,
                                AppliedCaptureFormat &applied);

}  // namespace broadify::meeting
