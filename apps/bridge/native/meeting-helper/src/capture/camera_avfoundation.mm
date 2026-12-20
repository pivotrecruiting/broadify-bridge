#include "capture/camera_source.h"

#if defined(__APPLE__)

#include "capture/avfoundation_capture_format.h"
#include "capture/camera_set_controller.h"
#include "capture/camera_startup_grace.h"
#include "capture/capture_format_selection.h"
#include "macos/macos_app.h"
#include "util/helper_event_log.h"
#include "util/json_utils.h"

#import <AVFoundation/AVFoundation.h>
#import <Accelerate/Accelerate.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <Foundation/Foundation.h>

#include <algorithm>
#include <cctype>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <iostream>
#include <iterator>
#include <limits>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

namespace broadify::meeting {
class AvFoundationCameraSource;
}

// Delegates address their stream by a token, not by camera index: a pending
// stream (warm switch, reopen) can share an index with the stream it is about
// to replace, and indices shift on re-enumeration.
@interface BroadifyCameraFrameDelegate : NSObject <AVCaptureVideoDataOutputSampleBufferDelegate>
- (instancetype)initWithOwner:(broadify::meeting::AvFoundationCameraSource *)owner
                  streamToken:(uint64_t)streamToken;
@end

@interface BroadifyCameraAudioDelegate : NSObject <AVCaptureAudioDataOutputSampleBufferDelegate>
- (instancetype)initWithOwner:(broadify::meeting::AvFoundationCameraSource *)owner
                  streamToken:(uint64_t)streamToken;
@end

static NSArray<AVCaptureDevice *> *BroadifyDiscoverVideoDevices() {
  NSMutableArray<AVCaptureDeviceType> *deviceTypes = [NSMutableArray arrayWithObject:AVCaptureDeviceTypeBuiltInWideAngleCamera];
  if (@available(macOS 14.0, *)) {
    [deviceTypes addObject:AVCaptureDeviceTypeExternal];
  } else {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    [deviceTypes addObject:AVCaptureDeviceTypeExternalUnknown];
#pragma clang diagnostic pop
  }
  AVCaptureDeviceDiscoverySession *session =
      [AVCaptureDeviceDiscoverySession discoverySessionWithDeviceTypes:deviceTypes
                                                             mediaType:AVMediaTypeVideo
                                                              position:AVCaptureDevicePositionUnspecified];
  return session.devices;
}

namespace broadify::meeting {

namespace {

std::string lowerAscii(std::string value) {
  std::transform(value.begin(), value.end(), value.begin(), [](unsigned char ch) {
    return static_cast<char>(std::tolower(ch));
  });
  return value;
}

bool isBroadifyVirtualCamera(const std::string &label, const std::string &uniqueId) {
  const std::string haystack = lowerAscii(label + " " + uniqueId);
  return haystack.find("com.broadify.vcam") != std::string::npos ||
         haystack.find("broadify camera") != std::string::npos ||
         haystack.find("broadify virtual camera") != std::string::npos;
}

std::string authorizationStatusToString(AVAuthorizationStatus status) {
  switch (status) {
    case AVAuthorizationStatusAuthorized:
      return "authorized";
    case AVAuthorizationStatusDenied:
      return "denied";
    case AVAuthorizationStatusRestricted:
      return "restricted";
    case AVAuthorizationStatusNotDetermined:
      return "not_determined";
  }
  return "unknown";
}

void emitCameraPermissionEvent(const std::string &status) {
  std::ostringstream event;
  event << "{\"type\":\"camera_permission_completed\",\"camera_permission_status\":\""
        << jsonEscape(status) << "\"}";
  emitHelperEvent(event.str());
}

void requestCameraAccessOnMainThread(void (^completion)(BOOL granted)) {
  void (^requestBlock)(void) = ^{
    prepareMacosCameraPermissionPrompt();
    [AVCaptureDevice requestAccessForMediaType:AVMediaTypeVideo completionHandler:completion];
  };
  if ([NSThread isMainThread]) {
    requestBlock();
  } else {
    dispatch_async(dispatch_get_main_queue(), requestBlock);
  }
}

bool requestCameraAccessBlockingOnMainThread() {
  dispatch_semaphore_t semaphore = dispatch_semaphore_create(0);
  __block BOOL granted = NO;
  requestCameraAccessOnMainThread(^(BOOL accessGranted) {
    granted = accessGranted;
    dispatch_semaphore_signal(semaphore);
  });
  dispatch_semaphore_wait(semaphore, DISPATCH_TIME_FOREVER);
  return granted == YES;
}

// Upper bound for the parallel startRunning of a set; a session that takes
// longer keeps starting in the background and is reported by the event.
// The startup grace of such a session counts from this bound at the latest
// (camera_startup_grace.h).
constexpr auto kSessionStartTimeout = kCameraSessionStartBudget;
std::string microphoneAuthorizationStatus() {
  return authorizationStatusToString(
      [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio]);
}

void emitMicrophonePermissionEvent(const std::string &status) {
  std::ostringstream event;
  event << "{\"type\":\"microphone_permission_completed\",\"microphone_permission_status\":\""
        << jsonEscape(status) << "\"}";
  emitHelperEvent(event.str());
}

// The state.get view of an open camera: the format the device reports back
// as active, and how it was chosen - "none" when the device did not take the
// selector's choice and runs whatever the session preset gave it.
CameraCaptureFormat reportedCaptureFormat(const ActiveCaptureFormat &active,
                                          const AppliedCaptureFormat &applied,
                                          uint32_t requestedFps) {
  CameraCaptureFormat reported;
  reported.width = active.width;
  reported.height = active.height;
  reported.fps = active.fps;
  reported.requestedFps = requestedFps;
  reported.match = captureFormatMatchName(
      applied.applied ? applied.selection.match : CaptureFormatMatch::None);
  return reported;
}

// One line per camera open: what was requested, what the selector chose and
// what the device reports back as active once the session runs. Parity with
// the Windows camera_native_media_type_selected event.
void emitCameraFormatSelectedEvent(int cameraIndex,
                                   const ActiveCaptureFormat &active,
                                   AVCaptureSession *session,
                                   const AppliedCaptureFormat &applied,
                                   uint32_t requestedWidth,
                                   uint32_t requestedHeight,
                                   uint32_t requestedFps) {
  const bool chosen = applied.selection.match != CaptureFormatMatch::None;
  std::ostringstream event;
  event.precision(10);
  event << "{\"type\":\"camera_format_selected\",\"camera_index\":" << cameraIndex
        << ",\"width\":" << (chosen ? applied.width : active.width)
        << ",\"height\":" << (chosen ? applied.height : active.height)
        << ",\"fps\":" << (chosen ? applied.selection.fps : active.fps)
        << ",\"pixel_format\":\"" << jsonEscape(chosen ? applied.pixelFormat : active.pixelFormat)
        << "\",\"requested_width\":" << requestedWidth
        << ",\"requested_height\":" << requestedHeight
        << ",\"requested_fps\":" << requestedFps
        << ",\"match\":\"" << captureFormatMatchName(applied.selection.match)
        << "\",\"applied\":" << (applied.applied ? "true" : "false")
        << ",\"reapplied\":" << (applied.reapplied ? "true" : "false")
        << ",\"applied_width\":" << active.width
        << ",\"applied_height\":" << active.height
        << ",\"applied_fps\":" << active.fps
        << ",\"applied_pixel_format\":\"" << jsonEscape(active.pixelFormat) << "\""
        << ",\"session_preset\":\""
        << jsonEscape(session != nil && session.sessionPreset != nil
                          ? [session.sessionPreset UTF8String] ?: ""
                          : "")
        << "\"";
  if (!applied.failure.empty()) {
    event << ",\"reason\":\"" << jsonEscape(applied.failure) << "\"";
  }
  event << "}";
  emitHelperEvent(event.str());
}

// The AVFoundation objects of one capture session (CameraDeviceSession). Each
// session holds its own objects and a private dispatch queue (a shared queue
// throttled the measured fps from 30 to 21).
struct AvFoundationSession final : CameraDeviceSession {
  // What its frames, its start and its audio levels are reported under
  // (bindSession).
  uint64_t token = 0;
  int cameraIndex = -1;
  std::string cameraId;
  AVCaptureDevice *device = nil;
  AVCaptureSession *session = nil;
  AVCaptureDeviceInput *input = nil;
  // Capture format chosen at open; verified and reported after startRunning.
  AppliedCaptureFormat appliedFormat;
  uint32_t requestedWidth = 0;
  uint32_t requestedHeight = 0;
  uint32_t requestedFps = 0;
  AVCaptureVideoDataOutput *output = nil;
  BroadifyCameraFrameDelegate *delegate = nil;
  dispatch_queue_t queue = nil;
  // V3 auto-director: the paired microphone.
  AVCaptureDeviceInput *audioInput = nil;
  AVCaptureAudioDataOutput *audioOutput = nil;
  BroadifyCameraAudioDelegate *audioDelegate = nil;
  dispatch_queue_t audioQueue = nil;
  std::vector<id> notificationTokens;
};

AvFoundationSession &avFoundationSession(CameraDeviceSession &session) {
  return static_cast<AvFoundationSession &>(session);
}

}  // namespace

// The macOS camera backend: AVFoundation device work only. Which cameras are
// open, which one is the program, the warm switch, the additive set and the
// reopen jobs are decided by the shared camera set logic
// (CameraSetController), which this class serves as its CameraSessionBackend
// and forwards every CameraSource call to.
class AvFoundationCameraSource final : public CameraSource, private CameraSessionBackend {
 public:
  AvFoundationCameraSource() : controller_(*this, sessionLedger()) {
    observeDeviceConnections();
  }

  ~AvFoundationCameraSource() override {
    stop();
    NSNotificationCenter *center = [NSNotificationCenter defaultCenter];
    for (id token : deviceNotificationTokens_) {
      [center removeObserver:token];
    }
    deviceNotificationTokens_.clear();
  }

  // --- CameraSource: forwarded to the camera set logic ------------------------

  std::vector<CameraInfo> listCameras() override { return controller_.listCameras(); }

  bool selectCamera(int cameraIndex) override { return controller_.selectCamera(cameraIndex); }

  bool selectCameraDevice(const CameraRef &camera) override {
    return controller_.selectCameraDevice(camera);
  }

  bool start(int cameraIndex, uint32_t width, uint32_t height, uint32_t fps) override {
    @autoreleasepool {
      return controller_.start(cameraIndex, width, height, fps);
    }
  }

  bool startSet(const std::vector<int> &cameraIndices, uint32_t width,
                uint32_t height, uint32_t fps) override {
    @autoreleasepool {
      return controller_.startSet(cameraIndices, width, height, fps);
    }
  }

  // The same calls with the camera named by its device (CameraRef).
  bool startCameraDevice(const CameraRef &camera, uint32_t width, uint32_t height,
                         uint32_t fps) override {
    @autoreleasepool {
      return controller_.startCameraDevice(camera, width, height, fps);
    }
  }

  bool startCameraDeviceSet(const std::vector<CameraRef> &cameras, uint32_t width,
                            uint32_t height, uint32_t fps) override {
    @autoreleasepool {
      return controller_.startCameraDeviceSet(cameras, width, height, fps);
    }
  }

  // Opens beside control (rule R9): the camera set logic holds no lock while
  // a session opens or starts, and every device call below already runs on
  // the reopen worker beside the control thread.
  bool opensBesideControl() const override { return true; }

  uint64_t programChoiceCount() const override { return controller_.programChoiceCount(); }

  bool startCameraDeviceAsOf(const CameraRef &camera, uint32_t width, uint32_t height,
                             uint32_t fps, uint64_t programChoices) override {
    @autoreleasepool {
      return controller_.startCameraDeviceAsOf(camera, width, height, fps, programChoices);
    }
  }

  bool reopen(uint32_t width, uint32_t height, uint32_t fps) override {
    @autoreleasepool {
      return controller_.reopen(width, height, fps);
    }
  }

  bool recoverCamera(int cameraIndex, uint32_t width, uint32_t height,
                     uint32_t fps) override {
    return controller_.recoverCamera(cameraIndex, width, height, fps);
  }

  bool recoverCameraDevice(const CameraRef &camera, uint32_t width, uint32_t height,
                           uint32_t fps) override {
    return controller_.recoverCameraDevice(camera, width, height, fps);
  }

  void stop() override {
    @autoreleasepool {
      controller_.stop();
    }
  }

  bool setProgramCamera(int cameraIndex) override {
    return controller_.setProgramCamera(cameraIndex);
  }

  bool setProgramCameraDevice(const CameraRef &camera) override {
    return controller_.setProgramCameraDevice(camera);
  }

  CameraRef programCamera() const override { return controller_.programCamera(); }

  CameraRef pendingProgramCamera() const override { return controller_.pendingProgramCamera(); }

  std::vector<int> activeCameraSet() const override { return controller_.activeCameraSet(); }

  std::string activeCameraStableKey() const override {
    return controller_.activeCameraStableKey();
  }

  std::vector<CameraStreamStatus> openCameraStatus() const override {
    return controller_.openCameraStatus();
  }

  std::vector<std::string> pendingCameraOpens() const override {
    return controller_.pendingCameraOpens();
  }

  int pendingProgramCameraIndex() const override {
    return controller_.pendingProgramCameraIndex();
  }

  bool cancelPendingProgramSwitch() override { return controller_.cancelPendingProgramSwitch(); }

  bool copyLatestFrameFrom(int cameraIndex, uint64_t lastTimestampNs,
                           VideoFrame &frame) override {
    return controller_.copyLatestFrameFrom(cameraIndex, lastTimestampNs, frame);
  }

  bool copyLatestFrameFromDevice(const CameraRef &camera, uint64_t lastTimestampNs,
                                 VideoFrame &frame) override {
    return controller_.copyLatestFrameFromDevice(camera, lastTimestampNs, frame);
  }

  bool isRunning() const override { return controller_.isRunning(); }

  int activeCameraIndex() const override { return controller_.activeCameraIndex(); }

  std::optional<CameraCaptureFormat> programCaptureFormat() const override {
    return controller_.programCaptureFormat();
  }

  bool copyLatestFrame(VideoFrame &frame) override { return controller_.copyLatestFrame(frame); }

  bool copyLatestFrameIfNew(uint64_t lastTimestampNs, VideoFrame &frame) override {
    return controller_.copyLatestFrameIfNew(lastTimestampNs, frame);
  }

  // The error the control server answers a failed call with. Control calls
  // write it. The reopen worker never does (it reports through the sticky
  // error and helper events), nor does the loop's stall recovery
  // (recoverCamera). The program loop's auto-director still does: its cut
  // calls setProgramCamera, which sets the error on a miss and clears it on a
  // cut. That writer goes away with the auto-director (stage 9c of the camera
  // cleanup plan).
  std::string lastError() const override { return controller_.lastError(); }

  // Sticky: a runtime error, disconnect, stall or failed (re)open stays
  // visible in state.get until a successful (re)open or stop, unlike
  // lastError(), which every control call's camera enumeration clears.
  std::string stickyLastError() const override { return controller_.stickyLastError(); }

  uint64_t stickyLastErrorAtMs() const override { return controller_.stickyLastErrorAtMs(); }

  std::string cameraPermissionStatus() const override { return controller_.permissionStatus(); }

  std::string microphonePermissionStatus() const override {
    const std::string system = microphoneAuthorizationStatus();
    std::lock_guard<std::mutex> lock(microphoneMutex_);
    if (system == "not_determined" && microphonePromptRequested_) {
      return "prompt_requested";
    }
    return system;
  }

  // Auto-director on: pair the open cameras' microphones (also on sessions
  // that already run); off: detach them again. A camera opened later follows
  // the flag.
  void setAudioLevelsEnabled(bool enabled) override {
    @autoreleasepool {
      const std::vector<std::shared_ptr<CameraDeviceSession>> sessions =
          controller_.setAudioLevelsEnabled(enabled);
      if (enabled) {
        if (!ensureMicrophoneAuthorization()) {
          return;  // Attached by the prompt's completion once granted.
        }
        for (const auto &session : sessions) {
          attachMicrophone(avFoundationSession(*session), /*reconfigure=*/true);
        }
      } else {
        for (const auto &session : sessions) {
          detachMicrophone(avFoundationSession(*session));
        }
      }
    }
  }

  // Only the cameras the auto-director may cut to (cameraHeardByAutoDirector).
  std::map<int, float> cameraAudioLevels() const override {
    return controller_.cameraAudioLevels();
  }

  std::string requestCameraPermission() override {
    @autoreleasepool {
      AVAuthorizationStatus status = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo];
      if (status == AVAuthorizationStatusAuthorized) {
        controller_.setPermissionStatus("authorized");
        return "authorized";
      }
      if (status == AVAuthorizationStatusDenied) {
        controller_.setPermissionStatus("denied");
        controller_.setError("Camera permission was not granted.", "denied");
        return "denied";
      }
      if (status == AVAuthorizationStatusRestricted) {
        controller_.setPermissionStatus("restricted");
        controller_.setError("Camera permission is restricted by the system.", "restricted");
        return "restricted";
      }
      if (status != AVAuthorizationStatusNotDetermined) {
        controller_.setPermissionStatus("unknown");
        return "unknown";
      }

      controller_.setPermissionStatus("prompt_requested");
      AvFoundationCameraSource *owner = this;
      requestCameraAccessOnMainThread(^(BOOL accessGranted) {
        const std::string completedStatus = accessGranted == YES ? "authorized" : "denied";
        owner->controller_.setPermissionStatus(completedStatus);
        if (accessGranted != YES) {
          owner->controller_.setError("Camera permission was not granted.", "denied");
        }
        emitCameraPermissionEvent(completedStatus);
      });
      return "prompt_requested";
    }
  }

  // --- From the capture delegates -------------------------------------------

  void handleSampleBuffer(uint64_t streamToken, CMSampleBufferRef sampleBuffer) {
    CVImageBufferRef imageBuffer = CMSampleBufferGetImageBuffer(sampleBuffer);
    if (imageBuffer == nullptr) {
      return;
    }
    CVPixelBufferLockBaseAddress(imageBuffer, kCVPixelBufferLock_ReadOnly);
    const size_t width = CVPixelBufferGetWidth(imageBuffer);
    const size_t height = CVPixelBufferGetHeight(imageBuffer);
    const size_t stride = CVPixelBufferGetBytesPerRow(imageBuffer);
    const auto *src = static_cast<const uint8_t *>(CVPixelBufferGetBaseAddress(imageBuffer));
    if (src == nullptr || width == 0 || height == 0) {
      CVPixelBufferUnlockBaseAddress(imageBuffer, kCVPixelBufferLock_ReadOnly);
      return;
    }

    VideoFrame frame;
    frame.width = static_cast<uint32_t>(width);
    frame.height = static_cast<uint32_t>(height);
    frame.timestampNs = nowNs();
    // The buffer of the frame before last: a steady stream allocates and
    // zero-fills nothing (CameraFrameRecycler).
    if (!controller_.takeFrameBuffer(streamToken, width * height * 4u, frame.rgba)) {
      CVPixelBufferUnlockBaseAddress(imageBuffer, kCVPixelBufferLock_ReadOnly);
      return;  // Stream was torn down before delivery.
    }
    // SIMD-accelerated BGRA->RGBA swizzle; the scalar per-pixel loop cost
    // several milliseconds per frame at 30fps.
    vImage_Buffer sourceBuffer;
    sourceBuffer.data = const_cast<uint8_t *>(src);
    sourceBuffer.height = height;
    sourceBuffer.width = width;
    sourceBuffer.rowBytes = stride;
    vImage_Buffer destinationBuffer;
    destinationBuffer.data = frame.rgba.data();
    destinationBuffer.height = height;
    destinationBuffer.width = width;
    destinationBuffer.rowBytes = width * 4u;
    const uint8_t kBgraToRgba[4] = {2, 1, 0, 3};
    const vImage_Error permuteStatus =
        vImagePermuteChannels_ARGB8888(&sourceBuffer, &destinationBuffer, kBgraToRgba, kvImageNoFlags);
    CVPixelBufferUnlockBaseAddress(imageBuffer, kCVPixelBufferLock_ReadOnly);
    if (permuteStatus != kvImageNoError) {
      return;
    }

    // The frame store, the first frame and a pending warm switch.
    controller_.publishFrame(streamToken, std::move(frame));
  }

  void handleAudioSample(uint64_t streamToken, CMSampleBufferRef sampleBuffer) {
    CMBlockBufferRef block = CMSampleBufferGetDataBuffer(sampleBuffer);
    if (block == nullptr) {
      return;
    }
    size_t length = 0;
    char *data = nullptr;
    if (CMBlockBufferGetDataPointer(block, 0, nullptr, &length, &data) !=
            kCMBlockBufferNoErr ||
        data == nullptr || length == 0) {
      return;
    }

    // AVCaptureAudioDataOutput delivers linear PCM but the concrete format
    // varies by device (macOS defaults to 32-bit float; some mics deliver
    // 16-bit signed int). Read the actual sample layout instead of assuming.
    CMFormatDescriptionRef format =
        CMSampleBufferGetFormatDescription(sampleBuffer);
    const AudioStreamBasicDescription *asbd =
        format != nullptr
            ? CMAudioFormatDescriptionGetStreamBasicDescription(format)
            : nullptr;
    if (asbd == nullptr) {
      return;
    }
    const bool isFloat =
        (asbd->mFormatFlags & kAudioFormatFlagIsFloat) != 0;
    const uint32_t bits = asbd->mBitsPerChannel;

    double sumSquares = 0.0;
    size_t count = 0;
    if (isFloat && bits == 32) {
      const float *samples = reinterpret_cast<const float *>(data);
      count = length / sizeof(float);
      for (size_t i = 0; i < count; ++i) {
        sumSquares += static_cast<double>(samples[i]) * samples[i];
      }
    } else if (!isFloat && bits == 16) {
      const int16_t *samples = reinterpret_cast<const int16_t *>(data);
      count = length / sizeof(int16_t);
      for (size_t i = 0; i < count; ++i) {
        const double s = samples[i] / 32768.0;
        sumSquares += s * s;
      }
    } else if (!isFloat && bits == 32) {
      const int32_t *samples = reinterpret_cast<const int32_t *>(data);
      count = length / sizeof(int32_t);
      for (size_t i = 0; i < count; ++i) {
        const double s = samples[i] / 2147483648.0;
        sumSquares += s * s;
      }
    } else {
      return;  // Unsupported layout — leave the level unchanged.
    }
    const float rms =
        count > 0 ? static_cast<float>(std::sqrt(sumSquares / count)) : 0.0f;

    controller_.noteAudioLevel(streamToken, rms);
  }

 private:
  // --- CameraSessionBackend ---------------------------------------------------

  bool ensureAccess() override {
    @autoreleasepool {
      AVAuthorizationStatus status = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo];
      if (status == AVAuthorizationStatusAuthorized) {
        controller_.setPermissionStatus("authorized");
        return true;
      }
      if (status != AVAuthorizationStatusNotDetermined) {
        controller_.setPermissionStatus(authorizationStatusToString(status));
        return false;
      }
      controller_.setPermissionStatus("not_determined");
      const bool granted = requestCameraAccessBlockingOnMainThread();
      const std::string completedStatus = granted ? "authorized" : "denied";
      controller_.setPermissionStatus(completedStatus);
      emitCameraPermissionEvent(completedStatus);
      return granted;
    }
  }

  std::vector<CameraInfo> listDevices() override {
    @autoreleasepool {
      NSArray<AVCaptureDevice *> *devices = BroadifyDiscoverVideoDevices();
      std::vector<CameraInfo> cameras;
      int index = 0;
      for (AVCaptureDevice *device in devices) {
        const std::string label = [[device localizedName] UTF8String] ?: "";
        const std::string cameraId = [[device uniqueID] UTF8String] ?: label;
        if (isBroadifyVirtualCamera(label, cameraId)) {
          continue;
        }

        CameraInfo info;
        info.cameraIndex = index++;
        info.label = label;
        info.cameraId = cameraId;
        info.displayName = info.label;
        info.stableKey = info.cameraId;
        info.backend = "avfoundation";
        info.deviceName = info.label;
        info.builtinCandidate = device.position == AVCaptureDevicePositionFront;
        info.virtualCandidate = info.label.find("Virtual") != std::string::npos ||
                                info.label.find("OBS") != std::string::npos;
        info.continuityCandidate = info.label.find("Continuity") != std::string::npos ||
                                   info.label.find("iPhone") != std::string::npos;
        info.available = true;
        // Read-only property access (ADR-0010, addendum "4K nur ohne
        // Keying"): no capture session, no lockForConfiguration, no
        // activeFormat change, so a running camera is left alone.
        const std::vector<CaptureFormatCandidate> candidates =
            captureFormatCandidates(device.formats);
        info.uhdFps = cameraUhdFrameRates(candidates);
        info.hasUhdMode = cameraHasUhdMode(candidates);
        cameras.push_back(info);
      }
      return cameras;
    }
  }

  // Creates the capture session of one device with its format and its video
  // output. Nothing runs yet, and nothing is delivered before bindSession.
  std::shared_ptr<CameraDeviceSession> openSession(const CameraSessionRequest &request,
                                                   std::string &error) override {
    @autoreleasepool {
      AVCaptureDevice *device = findDeviceByUniqueId(request.cameraId);
      if (device == nil) {
        error = "Requested camera device was not found.";
        return nullptr;
      }

      NSError *inputError = nil;
      AVCaptureDeviceInput *input =
          [AVCaptureDeviceInput deviceInputWithDevice:device error:&inputError];
      if (input == nil) {
        error = inputError != nil ? [[inputError localizedDescription] UTF8String]
                                  : "Could not create camera input.";
        return nullptr;
      }

      AVCaptureSession *session = [[AVCaptureSession alloc] init];
      session.sessionPreset = AVCaptureSessionPresetHigh;
      if (![session canAddInput:input]) {
        error = "Camera input cannot be added to capture session.";
        return nullptr;
      }
      [session addInput:input];
      // A 4K request (shorter edge of 2160 lines, ADR-0010 addendum "4K nur
      // ohne Keying") asks for the 3840x2160 preset where the camera has it and
      // for 1920x1080 otherwise. The activeFormat chosen below wins either way.
      NSArray<AVCaptureSessionPreset> *requestedPresets =
          request.width <= 1280u && request.height <= 720u
              ? @[ AVCaptureSessionPreset1280x720 ]
              : std::min(request.width, request.height) >= kUhdCaptureHeight
                    ? @[ AVCaptureSessionPreset3840x2160,
                         AVCaptureSessionPreset1920x1080 ]
                    : @[ AVCaptureSessionPreset1920x1080 ];
      for (AVCaptureSessionPreset requestedPreset in requestedPresets) {
        if ([session canSetSessionPreset:requestedPreset]) {
          session.sessionPreset = requestedPreset;
          break;
        }
      }
      // Device format + frame rate: after addInput and after the preset (see
      // applyCaptureFormat). The former order (configure before addInput, preset
      // afterwards) let the preset reset the frame duration, and the exact fps
      // match never accepted the Cam Link's 30.00003 so nothing was configured.
      const AppliedCaptureFormat appliedFormat =
          applyCaptureFormat(device, request.cameraIndex, request.width, request.height,
                             request.fps);

      AVCaptureVideoDataOutput *output = [[AVCaptureVideoDataOutput alloc] init];
      output.alwaysDiscardsLateVideoFrames = YES;
      output.videoSettings = @{
        (__bridge NSString *)kCVPixelBufferPixelFormatTypeKey:
            @(kCVPixelFormatType_32BGRA)
      };
      if (![session canAddOutput:output]) {
        error = "Camera output cannot be added to capture session.";
        return nullptr;
      }
      [session addOutput:output];

      auto stream = std::make_shared<AvFoundationSession>();
      stream->cameraIndex = request.cameraIndex;
      stream->cameraId = request.cameraId;
      stream->label = [[device localizedName] UTF8String] ?: "";
      stream->device = device;
      stream->session = session;
      stream->input = input;
      stream->appliedFormat = appliedFormat;
      stream->requestedWidth = request.width;
      stream->requestedHeight = request.height;
      stream->requestedFps = request.fps;
      stream->output = output;
      stream->queue = dispatch_queue_create(
          [[NSString stringWithFormat:@"com.broadify.meeting.camera.%d",
                                      request.cameraIndex] UTF8String],
          DISPATCH_QUEUE_SERIAL);
      return stream;
    }
  }

  // The session is registered under `token`: its frame delegate, the session
  // notifications and, while the auto-director listens, its microphone.
  void bindSession(CameraDeviceSession &deviceSession, uint64_t token) override {
    @autoreleasepool {
      AvFoundationSession &stream = avFoundationSession(deviceSession);
      stream.token = token;
      stream.delegate =
          [[BroadifyCameraFrameDelegate alloc] initWithOwner:this
                                                 streamToken:stream.token];
      [stream.output setSampleBufferDelegate:stream.delegate queue:stream.queue];

      // Session health: a runtime error (the device stopped, the format broke)
      // and the system notifications about the device itself (observed once
      // per source, see observeDeviceConnections) both end in a reopen of the
      // same device by its id with backoff. The blocks capture what they
      // need by value.
      NSNotificationCenter *center = [NSNotificationCenter defaultCenter];
      AvFoundationCameraSource *owner = this;
      const std::string streamCameraId = stream.cameraId;
      const int cameraIndex = stream.cameraIndex;
      const uint32_t width = stream.requestedWidth;
      const uint32_t height = stream.requestedHeight;
      const uint32_t fps = stream.requestedFps;
      id interruptedToken = [center
          addObserverForName:AVCaptureSessionWasInterruptedNotification
                      object:stream.session
                       queue:nil
                  usingBlock:^(NSNotification *note) {
                    (void)note;
                    emitCameraSessionEvent("camera_interrupted", cameraIndex,
                                           "session_interrupted");
                  }];
      id endedToken = [center
          addObserverForName:AVCaptureSessionInterruptionEndedNotification
                      object:stream.session
                       queue:nil
                  usingBlock:^(__unused NSNotification *note) {
                    emitCameraSessionEvent("camera_resumed", cameraIndex, "");
                  }];
      id runtimeErrorToken = [center
          addObserverForName:AVCaptureSessionRuntimeErrorNotification
                      object:stream.session
                       queue:nil
                  usingBlock:^(NSNotification *note) {
                    NSError *error = note.userInfo[AVCaptureSessionErrorKey];
                    const char *message =
                        error != nil ? error.localizedDescription.UTF8String : "";
                    const std::string reason = message != nullptr ? message : "";
                    emitCameraSessionEvent("camera_runtime_error", cameraIndex, reason);
                    owner->controller_.scheduleReopen(streamCameraId, cameraIndex, width,
                                                      height, fps,
                                                      "runtime_error: " + reason);
                  }];
      stream.notificationTokens = {interruptedToken, endedToken, runtimeErrorToken};

      // V3 auto-director: the paired microphone only while the director needs
      // the levels; the camera opens without it otherwise (and when the
      // microphone prompt is still pending).
      if (controller_.audioLevelsEnabled() && ensureMicrophoneAuthorization()) {
        attachMicrophone(stream, /*reconfigure=*/false);
      }
    }
  }

  // startRunning for every session at once: the call returns when the slowest
  // session runs (or kSessionStartTimeout passed; a late session keeps
  // starting and is reported by camera_session_start_timeout). Afterwards
  // the read-back after startRunning is the evidence that the chosen
  // format/rate stuck (applied_* fields); a reset is applied once more.
  bool startSessions(
      const std::vector<std::shared_ptr<CameraDeviceSession>> &sessions) override {
    @autoreleasepool {
      dispatch_group_t group = dispatch_group_create();
      dispatch_queue_t startQueue =
          dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
      for (const auto &session : sessions) {
        std::shared_ptr<AvFoundationSession> captured =
            std::static_pointer_cast<AvFoundationSession>(session);
        AvFoundationCameraSource *owner = this;
        dispatch_group_async(group, startQueue, ^{
          @autoreleasepool {
            [captured->session startRunning];
            verifyAppliedCaptureFormat(captured->device, captured->cameraIndex,
                                       captured->appliedFormat);
            const ActiveCaptureFormat active = readActiveCaptureFormat(captured->device);
            emitCameraFormatSelectedEvent(captured->cameraIndex, active,
                                          captured->session, captured->appliedFormat,
                                          captured->requestedWidth,
                                          captured->requestedHeight,
                                          captured->requestedFps);
            // The stream runs in the planned format from here: its startup
            // grace counts from this report.
            owner->controller_.noteSessionStarted(
                captured->token,
                reportedCaptureFormat(active, captured->appliedFormat,
                                      captured->requestedFps));
          }
        });
      }
      const dispatch_time_t deadline = dispatch_time(
          DISPATCH_TIME_NOW,
          std::chrono::duration_cast<std::chrono::nanoseconds>(kSessionStartTimeout).count());
      return dispatch_group_wait(group, deadline) == 0;
    }
  }

  // Tears one session down. Called without any lock held (stopRunning
  // blocks); a second call for the same session finds nothing left to do.
  void closeSession(CameraDeviceSession &deviceSession) override {
    @autoreleasepool {
      AvFoundationSession &stream = avFoundationSession(deviceSession);
      for (id token : stream.notificationTokens) {
        [[NSNotificationCenter defaultCenter] removeObserver:token];
      }
      stream.notificationTokens.clear();
      if (stream.output != nil) {
        [stream.output setSampleBufferDelegate:nil queue:nil];
      }
      if (stream.audioOutput != nil) {
        [stream.audioOutput setSampleBufferDelegate:nil queue:nil];
      }
      if (stream.session != nil && stream.session.isRunning) {
        [stream.session stopRunning];
      }
    }
  }

  // --- Device work --------------------------------------------------------------

  // Microphone access is optional (auto-director). Never blocks: an
  // undetermined status requests the prompt once, asynchronously, and the
  // caller goes on without the microphone; the completion attaches the
  // microphones when the director still wants them.
  bool ensureMicrophoneAuthorization() {
    const AVAuthorizationStatus status =
        [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
    if (status == AVAuthorizationStatusAuthorized) {
      return true;
    }
    if (status != AVAuthorizationStatusNotDetermined) {
      return false;
    }
    {
      std::lock_guard<std::mutex> lock(microphoneMutex_);
      if (microphonePromptRequested_) {
        return false;
      }
      microphonePromptRequested_ = true;
    }
    emitMicrophonePermissionEvent("prompt_requested");
    AvFoundationCameraSource *owner = this;
    void (^requestBlock)(void) = ^{
      [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio
                               completionHandler:^(BOOL accessGranted) {
                                 emitMicrophonePermissionEvent(accessGranted == YES ? "authorized" : "denied");
                                 if (accessGranted == YES) {
                                   owner->attachMicrophonesIfWanted();
                                 }
                               }];
    };
    if ([NSThread isMainThread]) {
      requestBlock();
    } else {
      dispatch_async(dispatch_get_main_queue(), requestBlock);
    }
    return false;
  }

  void attachMicrophonesIfWanted() {
    @autoreleasepool {
      for (const auto &session : controller_.sessionsWantingAudio()) {
        attachMicrophone(avFoundationSession(*session), /*reconfigure=*/true);
      }
    }
  }

  AVCaptureDevice *findDeviceByUniqueId(const std::string &uniqueId) {
    NSString *target = [NSString stringWithUTF8String:uniqueId.c_str()];
    NSArray<AVCaptureDevice *> *devices = BroadifyDiscoverVideoDevices();
    for (AVCaptureDevice *device in devices) {
      if ([[device uniqueID] isEqualToString:target]) {
        return device;
      }
    }
    return nil;
  }

  // Attaches the camera's paired microphone (matched by device name) so the
  // auto-director can measure the per-camera speech level. Best effort: a
  // camera without a microphone keeps a zero level. `reconfigure` wraps the
  // change in begin/commitConfiguration for a session that already runs.
  void attachMicrophone(AvFoundationSession &stream, bool reconfigure) {
    if (stream.audioInput != nil || stream.session == nil) {
      return;
    }
    AVCaptureDevice *audioDevice = findMatchingAudioDevice(stream.device);
    if (audioDevice == nil) {
      return;
    }
    NSError *audioError = nil;
    AVCaptureDeviceInput *audioInput =
        [AVCaptureDeviceInput deviceInputWithDevice:audioDevice error:&audioError];
    if (audioInput == nil) {
      return;
    }
    AVCaptureAudioDataOutput *audioOutput = [[AVCaptureAudioDataOutput alloc] init];
    if (stream.audioQueue == nil) {
      stream.audioQueue = dispatch_queue_create(
          [[NSString stringWithFormat:@"com.broadify.meeting.audio.%d",
                                      stream.cameraIndex] UTF8String],
          DISPATCH_QUEUE_SERIAL);
    }
    if (stream.audioDelegate == nil) {
      stream.audioDelegate = [[BroadifyCameraAudioDelegate alloc]
          initWithOwner:this
            streamToken:stream.token];
    }
    [audioOutput setSampleBufferDelegate:stream.audioDelegate queue:stream.audioQueue];
    if (reconfigure) {
      [stream.session beginConfiguration];
    }
    if ([stream.session canAddInput:audioInput]) {
      [stream.session addInput:audioInput];
      if ([stream.session canAddOutput:audioOutput]) {
        [stream.session addOutput:audioOutput];
        stream.audioInput = audioInput;
        stream.audioOutput = audioOutput;
      } else {
        [stream.session removeInput:audioInput];
      }
    }
    if (reconfigure) {
      [stream.session commitConfiguration];
    }
  }

  void detachMicrophone(AvFoundationSession &stream) {
    if (stream.audioInput == nil || stream.session == nil) {
      return;
    }
    [stream.session beginConfiguration];
    if (stream.audioOutput != nil) {
      [stream.audioOutput setSampleBufferDelegate:nil queue:nil];
      [stream.session removeOutput:stream.audioOutput];
    }
    [stream.session removeInput:stream.audioInput];
    [stream.session commitConfiguration];
    stream.audioInput = nil;
    stream.audioOutput = nil;
    controller_.resetAudioLevel(stream.token);
  }

  // Finds the microphone paired with a camera: prefer one whose name shares a
  // meaningful prefix (e.g. "iPhone" camera <-> "Mikrofon von iPhone"), else a
  // same-manufacturer external mic. Returns nil when nothing matches.
  AVCaptureDevice *findMatchingAudioDevice(AVCaptureDevice *cameraDevice) {
    NSString *cameraName = [cameraDevice localizedName];
    if (cameraName.length == 0) {
      return nil;
    }
    NSArray<AVCaptureDevice *> *audioDevices = [AVCaptureDeviceDiscoverySession
        discoverySessionWithDeviceTypes:@[
          AVCaptureDeviceTypeBuiltInMicrophone,
          AVCaptureDeviceTypeExternalUnknown
        ]
                              mediaType:AVMediaTypeAudio
                               position:AVCaptureDevicePositionUnspecified]
        .devices;
    for (AVCaptureDevice *audio in audioDevices) {
      NSString *audioName = [audio localizedName];
      // Match on any shared word >= 4 chars (e.g. "iPhone", device brand).
      for (NSString *word in
           [cameraName componentsSeparatedByString:@" "]) {
        if (word.length >= 4 &&
            [audioName rangeOfString:word
                             options:NSCaseInsensitiveSearch]
                    .location != NSNotFound) {
          return audio;
        }
      }
    }
    return nil;
  }

  // The system tells about devices coming and going: a disconnect of an open
  // camera schedules its reopen (the stream's runtime error usually follows
  // and is deduplicated by device id); a connect wakes a waiting reopen so
  // the camera is back as soon as it is plugged in again. What follows is the
  // controller's (noteDeviceDisconnected, noteDeviceConnected).
  void observeDeviceConnections() {
    NSNotificationCenter *center = [NSNotificationCenter defaultCenter];
    AvFoundationCameraSource *owner = this;
    id disconnected = [center
        addObserverForName:AVCaptureDeviceWasDisconnectedNotification
                    object:nil
                     queue:nil
                usingBlock:^(NSNotification *note) {
                  AVCaptureDevice *device = note.object;
                  if (![device isKindOfClass:[AVCaptureDevice class]] ||
                      ![device hasMediaType:AVMediaTypeVideo]) {
                    return;  // Microphones and other devices are not ours.
                  }
                  owner->controller_.noteDeviceDisconnected([[device uniqueID] UTF8String] ?: "",
                                                  [[device localizedName] UTF8String] ?: "");
                }];
    id connected = [center
        addObserverForName:AVCaptureDeviceWasConnectedNotification
                    object:nil
                     queue:nil
                usingBlock:^(NSNotification *note) {
                  AVCaptureDevice *device = note.object;
                  if (![device isKindOfClass:[AVCaptureDevice class]] ||
                      ![device hasMediaType:AVMediaTypeVideo]) {
                    return;
                  }
                  owner->controller_.noteDeviceConnected([[device uniqueID] UTF8String] ?: "",
                                               [[device localizedName] UTF8String] ?: "");
                }];
    deviceNotificationTokens_ = {disconnected, connected};
  }

  // Guards microphonePromptRequested_.
  mutable std::mutex microphoneMutex_;
  bool microphonePromptRequested_ = false;
  std::vector<id> deviceNotificationTokens_;
  // Last member: destroyed first, while everything it calls back into is
  // still alive.
  CameraSetController controller_;
};

}  // namespace broadify::meeting

@implementation BroadifyCameraFrameDelegate {
  broadify::meeting::AvFoundationCameraSource *_owner;
  uint64_t _streamToken;
}

- (instancetype)initWithOwner:(broadify::meeting::AvFoundationCameraSource *)owner
                  streamToken:(uint64_t)streamToken {
  self = [super init];
  if (self) {
    _owner = owner;
    _streamToken = streamToken;
  }
  return self;
}

- (void)captureOutput:(AVCaptureOutput *)output
    didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer
           fromConnection:(AVCaptureConnection *)connection {
  (void)output;
  (void)connection;
  if (_owner != nullptr) {
    _owner->handleSampleBuffer(_streamToken, sampleBuffer);
  }
}

@end

@implementation BroadifyCameraAudioDelegate {
  broadify::meeting::AvFoundationCameraSource *_owner;
  uint64_t _streamToken;
}

- (instancetype)initWithOwner:(broadify::meeting::AvFoundationCameraSource *)owner
                  streamToken:(uint64_t)streamToken {
  self = [super init];
  if (self) {
    _owner = owner;
    _streamToken = streamToken;
  }
  return self;
}

- (void)captureOutput:(AVCaptureOutput *)output
    didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer
           fromConnection:(AVCaptureConnection *)connection {
  (void)output;
  (void)connection;
  if (_owner != nullptr) {
    _owner->handleAudioSample(_streamToken, sampleBuffer);
  }
}

@end

namespace broadify::meeting {

std::unique_ptr<CameraSource> createCameraSource() {
  return std::make_unique<AvFoundationCameraSource>();
}

}  // namespace broadify::meeting

#endif
