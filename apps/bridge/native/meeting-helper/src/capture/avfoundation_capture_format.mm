#include "capture/avfoundation_capture_format.h"

#if defined(__APPLE__)

#include "util/helper_event_log.h"
#include "util/json_utils.h"

#include <cctype>
#include <cmath>
#include <sstream>

namespace broadify::meeting {

namespace {

std::string fourccToString(FourCharCode code) {
  std::string text;
  for (int shift = 24; shift >= 0; shift -= 8) {
    const char ch = static_cast<char>((code >> shift) & 0xffu);
    text.push_back(std::isprint(static_cast<unsigned char>(ch)) ? ch : '?');
  }
  return text;
}

}  // namespace

// Candidate list for the pure selector, parallel to device.formats.
std::vector<CaptureFormatCandidate> captureFormatCandidates(
    NSArray<AVCaptureDeviceFormat *> *formats) {
  std::vector<CaptureFormatCandidate> candidates;
  candidates.reserve([formats count]);
  for (AVCaptureDeviceFormat *format in formats) {
    CaptureFormatCandidate candidate;
    const CMVideoDimensions dimensions =
        CMVideoFormatDescriptionGetDimensions(format.formatDescription);
    candidate.width = dimensions.width > 0 ? static_cast<uint32_t>(dimensions.width) : 0u;
    candidate.height = dimensions.height > 0 ? static_cast<uint32_t>(dimensions.height) : 0u;
    candidate.pixelFormat =
        fourccToString(CMFormatDescriptionGetMediaSubType(format.formatDescription));
    for (AVFrameRateRange *range in format.videoSupportedFrameRateRanges) {
      candidate.frameRateRanges.push_back({range.minFrameRate, range.maxFrameRate});
    }
    candidates.push_back(std::move(candidate));
  }
  return candidates;
}

ActiveCaptureFormat readActiveCaptureFormat(AVCaptureDevice *device) {
  ActiveCaptureFormat active;
  if (device == nil || device.activeFormat == nil) {
    return active;
  }
  const CMVideoDimensions dimensions =
      CMVideoFormatDescriptionGetDimensions(device.activeFormat.formatDescription);
  active.width = dimensions.width > 0 ? static_cast<uint32_t>(dimensions.width) : 0u;
  active.height = dimensions.height > 0 ? static_cast<uint32_t>(dimensions.height) : 0u;
  active.pixelFormat = fourccToString(
      CMFormatDescriptionGetMediaSubType(device.activeFormat.formatDescription));
  const CMTime duration = device.activeVideoMinFrameDuration;
  if (CMTIME_IS_VALID(duration) && duration.value > 0) {
    const double seconds = CMTimeGetSeconds(duration);
    active.fps = seconds > 0.0 ? 1.0 / seconds : 0.0;
  }
  return active;
}

namespace {

// Locks the device and sets the format + frame duration. AVFoundation throws
// for a duration outside the format's ranges, so the call is guarded and a
// camera_format_apply_failed event replaces a crash.
bool applyFormatToDevice(AVCaptureDevice *device, AVCaptureDeviceFormat *format,
                         CMTime frameDuration, std::string &failure) {
  bool locked = false;
  @try {
    NSError *error = nil;
    if (![device lockForConfiguration:&error]) {
      failure = std::string("lock_failed: ") +
                (error != nil ? [[error localizedDescription] UTF8String] ?: "" : "");
      return false;
    }
    locked = true;
    device.activeFormat = format;
    device.activeVideoMinFrameDuration = frameDuration;
    device.activeVideoMaxFrameDuration = frameDuration;
    [device unlockForConfiguration];
    return true;
  } @catch (NSException *exception) {
    const char *reason = exception.reason != nil ? [exception.reason UTF8String] : nullptr;
    failure = std::string("exception: ") + (reason != nullptr ? reason : "");
    if (locked) {
      [device unlockForConfiguration];
    }
    return false;
  }
}

void emitCameraFormatApplyFailedEvent(int cameraIndex, const AppliedCaptureFormat &applied) {
  std::ostringstream event;
  event.precision(10);
  event << "{\"type\":\"camera_format_apply_failed\",\"camera_index\":" << cameraIndex
        << ",\"width\":" << applied.width << ",\"height\":" << applied.height
        << ",\"fps\":" << applied.selection.fps << ",\"reason\":\""
        << jsonEscape(applied.failure) << "\"}";
  emitHelperEvent(event.str());
}

// Frame duration for the chosen rate taken from the RANGE's own CMTime
// values: a 30.00003-30.00003 range rejects CMTimeMake(1, 30) (outside the
// range -> AVFoundation throws), so an endpoint rate uses the endpoint's
// duration and only a rate strictly inside a continuous range (always the
// integer request) is synthesized.
CMTime frameDurationForRate(AVFrameRateRange *range, double fps) {
  if (std::fabs(fps - range.maxFrameRate) <= 1e-9) {
    return range.minFrameDuration;
  }
  if (std::fabs(fps - range.minFrameRate) <= 1e-9) {
    return range.maxFrameDuration;
  }
  return CMTimeMake(1, static_cast<int32_t>(std::llround(fps)));
}

}  // namespace

// Configures the device's active format and frame duration. Runs AFTER the
// device input is attached to the session and after the session preset was
// applied, so the preset (which may pick a format of its own) never wins over
// the explicit choice. AVCaptureSessionPresetInputPriority is iOS-only: on
// macOS the preset and the device's active format coexist, and the read-back
// after startRunning (verifyAppliedCaptureFormat) is the proof that the
// choice stuck. A selector "none" leaves the preset path untouched.
AppliedCaptureFormat applyCaptureFormat(AVCaptureDevice *device, int cameraIndex,
                                        uint32_t targetWidth,
                                        uint32_t targetHeight,
                                        uint32_t targetFps) {
  AppliedCaptureFormat result;
  if (device == nil) {
    result.failure = "no_device";
    return result;
  }
  NSArray<AVCaptureDeviceFormat *> *formats = device.formats;
  const std::vector<CaptureFormatCandidate> candidates =
      captureFormatCandidates(formats);
  result.selection = selectCaptureFormat(
      candidates, {targetWidth, targetHeight, static_cast<double>(targetFps)});
  if (result.selection.match == CaptureFormatMatch::None ||
      result.selection.candidateIndex < 0 ||
      static_cast<NSUInteger>(result.selection.candidateIndex) >= [formats count]) {
    return result;
  }
  const CaptureFormatCandidate &chosen =
      candidates[static_cast<size_t>(result.selection.candidateIndex)];
  result.width = chosen.width;
  result.height = chosen.height;
  result.pixelFormat = chosen.pixelFormat;
  result.format = formats[static_cast<NSUInteger>(result.selection.candidateIndex)];
  NSArray<AVFrameRateRange *> *ranges = result.format.videoSupportedFrameRateRanges;
  if (result.selection.rangeIndex < 0 ||
      static_cast<NSUInteger>(result.selection.rangeIndex) >= [ranges count]) {
    result.failure = "range_index_out_of_bounds";
    emitCameraFormatApplyFailedEvent(cameraIndex, result);
    return result;
  }
  AVFrameRateRange *range =
      ranges[static_cast<NSUInteger>(result.selection.rangeIndex)];
  result.frameDuration = frameDurationForRate(range, result.selection.fps);
  result.applied = applyFormatToDevice(device, result.format, result.frameDuration,
                                       result.failure);
  if (!result.applied) {
    emitCameraFormatApplyFailedEvent(cameraIndex, result);
  }
  return result;
}

// After startRunning: if the session reset the device format (macOS presets
// may reconfigure the device when the session starts), apply it once more.
// The device stays configurable while running.
void verifyAppliedCaptureFormat(AVCaptureDevice *device, int cameraIndex,
                                AppliedCaptureFormat &applied) {
  if (!applied.applied || device == nil || applied.format == nil) {
    return;
  }
  const ActiveCaptureFormat active = readActiveCaptureFormat(device);
  const bool matches = active.width == applied.width &&
                       active.height == applied.height &&
                       std::fabs(active.fps - applied.selection.fps) <= 0.05;
  if (matches) {
    return;
  }
  applied.reapplied = true;
  applied.applied = applyFormatToDevice(device, applied.format,
                                        applied.frameDuration, applied.failure);
  if (!applied.applied) {
    emitCameraFormatApplyFailedEvent(cameraIndex, applied);
  }
}

}  // namespace broadify::meeting

#endif
