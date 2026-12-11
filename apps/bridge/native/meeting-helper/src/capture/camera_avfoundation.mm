#include "capture/camera_source.h"

#if defined(__APPLE__)

#include "capture/avfoundation_capture_format.h"
#include "capture/camera_frame_recycler.h"
#include "capture/camera_reopen_policy.h"
#include "capture/camera_set_plan.h"
#include "capture/camera_startup_grace.h"
#include "capture/camera_warm_switch.h"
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

void emitCameraSessionEvent(const char *type, int cameraIndex,
                            const std::string &reason) {
  std::ostringstream event;
  event << "{\"type\":\"" << type << "\",\"camera_index\":" << cameraIndex;
  if (!reason.empty()) {
    event << ",\"reason\":\"" << jsonEscape(reason) << "\"";
  }
  event << "}";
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

uint64_t steadyAgeMs(std::chrono::steady_clock::time_point since,
                     std::chrono::steady_clock::time_point now) {
  return static_cast<uint64_t>(
      std::chrono::duration_cast<std::chrono::milliseconds>(now - since).count());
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

}  // namespace

class AvFoundationCameraSource final : public CameraSource {
 public:
  AvFoundationCameraSource() { observeDeviceConnections(); }

  ~AvFoundationCameraSource() override {
    stop();
    NSNotificationCenter *center = [NSNotificationCenter defaultCenter];
    for (id token : deviceNotificationTokens_) {
      [center removeObserver:token];
    }
    deviceNotificationTokens_.clear();
  }

  std::vector<CameraInfo> listCameras() override {
    return enumerateCameras(/*controlCall=*/true);
  }

 private:
  // A control call's enumeration sets (or clears) lastError_; the reopen
  // worker's leaves it alone, so the error a control call reports is its own
  // (the worker reports through the sticky error and its events).
  std::vector<CameraInfo> enumerateCameras(bool controlCall) {
    @autoreleasepool {
      if (!ensureAuthorization()) {
        if (controlCall) {
          setError("Camera permission was not granted.", "denied");
        } else {
          setPermissionStatus("denied");
        }
        return {};
      }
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
        info.active = isRunning() && activeCameraIndex() == info.cameraIndex;
        // Read-only property access (ADR-0010, addendum "4K nur ohne
        // Keying"): no capture session, no lockForConfiguration, no
        // activeFormat change, so a running camera is left alone.
        const std::vector<CaptureFormatCandidate> candidates =
            captureFormatCandidates(device.formats);
        info.uhdFps = cameraUhdFrameRates(candidates);
        info.hasUhdMode = cameraHasUhdMode(candidates);
        cameras.push_back(info);
      }
      if (controlCall) {
        setError("", "authorized");
      } else {
        setPermissionStatus("authorized");
      }
      return cameras;
    }
  }

 public:

  // Records the program camera for the next start while nothing runs. While
  // a camera runs the pointer only moves to an OPEN camera (seamless cut);
  // the control server opens a closed one through start() instead, so the
  // program never points at a camera without a session (ADR-0012).
  bool selectCamera(int cameraIndex) override {
    const std::vector<CameraInfo> cameras = listCameras();
    const auto camera = std::find_if(cameras.begin(), cameras.end(), [cameraIndex](const CameraInfo &info) {
      return info.cameraIndex == cameraIndex;
    });
    if (camera == cameras.end()) {
      setError("Requested camera index is not available.");
      return false;
    }

    PendingProgramEnd cancelled;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      if (running_ && streams_.count(camera->cameraIndex) == 0) {
        setErrorLocked("Requested camera is not open; start it instead of selecting it.");
        return false;
      }
      cancelled = takePendingProgramLocked();
      programIndex_ = camera->cameraIndex;
      if (running_) {
        programCameraId_ = streams_[programIndex_]->cameraId;
      }
      lastError_.clear();
    }
    emitPendingProgramEnd(cancelled);
    return true;
  }

  // Warm program switch (camera_warm_switch.h): a camera that is open and
  // delivering only gets the program pointer; a closed one is opened beside
  // the running program camera and takes over on its first frame; an open
  // standby that is still starting is kept and takes over on its next frame;
  // the program camera itself, when stale or at another size, is closed and
  // opened again. A camera that has not delivered within
  // kWarmStartFirstFrameTimeout stays open and the switch stays pending.
  // Other open cameras stay open as warm standbys.
  bool start(int cameraIndex, uint32_t width, uint32_t height, uint32_t fps) override {
    @autoreleasepool {
      int resolvedIndex = cameraIndex;
      if (resolvedIndex < 0) {
        std::lock_guard<std::mutex> lock(mutex_);
        resolvedIndex = programIndex_;
      }
      if (!ensureAuthorization()) {
        setError("Camera permission was not granted.", "denied");
        return false;
      }
      const std::vector<CameraInfo> cameras = listCameras();
      const CameraInfo *camera = findCamera(cameras, resolvedIndex);
      if (camera == nullptr) {
        setError("Requested camera index is not available.");
        return false;
      }
      // Holds this device only: a reopen attempt of another camera neither
      // delays this call nor is stopped by it. (The end of this device's own
      // attempt, once its session delivered, waits while the one reopen
      // worker opens another camera; this call waits for that end.)
      const ControlOpen control(*this, {{camera->cameraId}, /*wholeSet=*/false});

      WarmStartTarget target;
      bool running = false;
      std::shared_ptr<CameraStream> targetStream;
      uint64_t generation = 0;
      PendingProgramEnd cancelled;
      {
        std::lock_guard<std::mutex> lock(mutex_);
        // A new start replaces a pending warm switch.
        cancelled = takePendingProgramLocked();
        running = running_;
        generation = sessionGeneration_;
        const auto it = streams_.find(resolvedIndex);
        if (it != streams_.end()) {
          const CameraStream &stream = *it->second;
          targetStream = it->second;
          target.open = true;
          target.isProgram = programIndex_ == resolvedIndex;
          target.sameSize = stream.cameraId == camera->cameraId &&
                            stream.requestedWidth == width &&
                            stream.requestedHeight == height &&
                            stream.requestedFps == fps;
          target.hasFrame = stream.hasFrame;
          target.lastFrameNs = stream.latestFrame.timestampNs;
          target.starting = startingLocked(stream, std::chrono::steady_clock::now());
        }
      }
      emitPendingProgramEnd(cancelled);
      switch (decideWarmStart(running, target, nowNs())) {
        case WarmStartAction::OpenFresh:
          return startSet({resolvedIndex}, width, height, fps);
        case WarmStartAction::SwitchPointer: {
          std::lock_guard<std::mutex> lock(mutex_);
          programIndex_ = resolvedIndex;
          programCameraId_ = camera->cameraId;
          lastError_.clear();
          emitCameraSessionEvent("camera_program_switched", resolvedIndex, "warm");
          return true;
        }
        case WarmStartAction::OpenAndSwap:
          return openAndTakeProgram(*camera, width, height, fps, /*awaitFirstFrame=*/true);
        case WarmStartAction::SwitchOnFrame:
          return awaitProgramSwitch(*camera, targetStream, generation);
        case WarmStartAction::CloseAndOpen: {
          std::shared_ptr<CameraStream> old;
          {
            std::lock_guard<std::mutex> lock(mutex_);
            const auto it = streams_.find(resolvedIndex);
            if (it != streams_.end()) {
              old = it->second;
              streams_.erase(it);
            }
          }
          closeStream(old);
          // Nothing to protect when the stale camera was the program itself;
          // another running program camera keeps the air until the frame.
          return openAndTakeProgram(*camera, width, height, fps,
                                    /*awaitFirstFrame=*/!target.isProgram);
        }
      }
      return false;
    }
  }

  bool startSet(const std::vector<int> &cameraIndices, uint32_t width,
                uint32_t height, uint32_t fps) override {
    return openCameraSet(cameraIndices, width, height, fps, CameraSetCall::Set);
  }

  // Additive set (camera_set_plan.h): open streams that already run as
  // requested stay untouched (the program camera never stops while it stays
  // in the set), missing cameras are opened beside them, cameras that are
  // no longer requested are closed once the new sessions run, and a stream
  // whose size or device changed is closed first and opened again. New
  // sessions start in parallel, so the call takes as long as the slowest
  // camera, not the sum. A camera set (startSet) ends the reopen jobs of the
  // present devices it does not ask for; a re-plan (reopen) ends none. The
  // jobs that stay open at this call's size (CameraReopenJobs::beginCameraSet).
  bool openCameraSet(const std::vector<int> &cameraIndices, uint32_t width,
                     uint32_t height, uint32_t fps, CameraSetCall call) {
    @autoreleasepool {
      if (cameraIndices.empty()) {
        setError("No cameras requested.");
        return false;
      }
      if (!ensureAuthorization()) {
        setError("Camera permission was not granted.", "denied");
        return false;
      }

      const std::vector<CameraInfo> cameras = listCameras();
      std::vector<std::pair<int, std::string>> requested;
      std::string missing;
      for (int requestedIndex : cameraIndices) {
        const CameraInfo *camera = findCamera(cameras, requestedIndex);
        if (camera == nullptr) {
          missing = "Requested camera index is not available.";
          continue;
        }
        requested.emplace_back(camera->cameraIndex, camera->cameraId);
      }
      if (requested.empty()) {
        setError(missing.empty() ? "No requested camera is available." : missing);
        return false;
      }
      std::vector<std::string> requestedIds;
      for (const auto &entry : requested) {
        requestedIds.push_back(entry.second);
      }
      const ControlOpen control(*this, {requestedIds, /*wholeSet=*/true});

      std::map<int, OpenCameraStream> openStreams;
      int programBefore = -1;
      PendingProgramEnd cancelled;
      {
        std::lock_guard<std::mutex> lock(mutex_);
        std::vector<std::string> presentIds;
        for (const CameraInfo &camera : cameras) {
          presentIds.push_back(camera.cameraId);
        }
        reopenJobs_.beginCameraSet(call, requestedIds, presentIds, width, height, fps);
        // A set or a re-plan defines the program: it replaces a pending switch.
        cancelled = takePendingProgramLocked();
        for (const auto &entry : streams_) {
          OpenCameraStream open;
          open.cameraId = entry.second->cameraId;
          open.width = entry.second->requestedWidth;
          open.height = entry.second->requestedHeight;
          open.fps = entry.second->requestedFps;
          openStreams[entry.first] = open;
        }
        programBefore = running_ ? programIndex_ : -1;
      }
      emitPendingProgramEnd(cancelled);
      const CameraSetPlan plan =
          planCameraSet(openStreams, requested, width, height, fps);

      // Reopen: the same device must not run twice with different formats,
      // so these are closed before they are opened again.
      std::vector<std::shared_ptr<CameraStream>> closing;
      {
        std::lock_guard<std::mutex> lock(mutex_);
        for (int index : plan.reopen) {
          const auto it = streams_.find(index);
          if (it != streams_.end()) {
            closing.push_back(it->second);
            streams_.erase(it);
          }
        }
      }
      for (const auto &stream : closing) {
        closeStream(stream);
      }
      closing.clear();

      std::vector<int> toOpen = plan.reopen;
      toOpen.insert(toOpen.end(), plan.open.begin(), plan.open.end());
      std::vector<std::shared_ptr<CameraStream>> opened;
      std::string openError;
      for (int index : toOpen) {
        const CameraInfo *camera = findCamera(cameras, index);
        std::string error;
        auto stream =
            openStream(camera->cameraIndex, camera->cameraId, width, height, fps, error);
        if (stream == nullptr) {
          openError = error;
          continue;
        }
        opened.push_back(stream);
      }
      startStreams(opened);

      std::vector<std::shared_ptr<CameraStream>> dropped;
      bool anyRequestedOpen = false;
      {
        std::lock_guard<std::mutex> lock(mutex_);
        for (int index : plan.close) {
          const auto it = streams_.find(index);
          if (it != streams_.end()) {
            dropped.push_back(it->second);
            streams_.erase(it);
          }
        }
        for (const auto &stream : opened) {
          streams_[stream->cameraIndex] = stream;
          reopenJobs_.end(stream->cameraId);
        }
        std::vector<int> openIndices;
        for (const auto &entry : streams_) {
          openIndices.push_back(entry.first);
        }
        programIndex_ = resolveProgramIndexAfterSet(plan, openIndices, programBefore);
        running_ = !streams_.empty();
        programCameraId_ = running_ ? streams_[programIndex_]->cameraId : "";
        for (const auto &entry : requested) {
          anyRequestedOpen = anyRequestedOpen || streams_.count(entry.first) > 0;
        }
        if (anyRequestedOpen) {
          permissionStatus_ = "authorized";
          stickyError_.clear();
          stickyErrorAtMs_ = 0;
          lastError_ = !openError.empty() ? openError : missing;
        } else {
          lastError_ = openError.empty()
                           ? (missing.empty() ? "No requested camera could be opened." : missing)
                           : openError;
          if (!running_) {
            stickyError_ = lastError_;
            stickyErrorAtMs_ = nowNs() / 1000000ull;
          }
        }
        if (!running_) {
          ++sessionGeneration_;
          reopenJobs_.clear();
          reopenCv_.notify_all();
        }
      }
      for (const auto &stream : dropped) {
        closeStream(stream);
      }
      return anyRequestedOpen;
    }
  }

  // Opens the set again in another size (plan change, e.g. keying on/off):
  // the additive set reopens exactly the streams whose size differs and is a
  // no-op when nothing changed. Program camera first so it stays the
  // program. The set is read after a running reopen attempt ended, so a
  // camera it just brought back stays; a camera whose attempt failed has no
  // session to re-plan and keeps its job, which now opens at the new size.
  bool reopen(uint32_t width, uint32_t height, uint32_t fps) override {
    const ControlOpen control(*this, {{}, /*wholeSet=*/true});
    std::vector<int> indices;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      if (!running_) {
        setErrorLocked("No active camera to reopen.");
        return false;
      }
      indices.push_back(programIndex_);
      for (const auto &entry : streams_) {
        if (entry.first != programIndex_) {
          indices.push_back(entry.first);
        }
      }
    }
    return openCameraSet(indices, width, height, fps, CameraSetCall::Replan);
  }

  // Asynchronous recovery of ONE camera by its device id (stall from the
  // pipeline watchdog); the same path the runtime-error and disconnect
  // notifications take. The program camera counts as open also while its
  // session is gone (a failed reopen or switch closed it): it gets a job
  // again, so it is never left without one.
  bool recoverCamera(int cameraIndex, uint32_t width, uint32_t height,
                     uint32_t fps) override {
    std::string cameraId;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      const auto it = streams_.find(cameraIndex);
      if (running_ && it != streams_.end()) {
        cameraId = it->second->cameraId;
      } else if (running_ && cameraIndex == programIndex_) {
        cameraId = programCameraId_;
      }
      if (cameraId.empty()) {
        // No lastError_ here: the caller is the program loop, and this path
        // must not overwrite the error of a control call beside it.
        return false;
      }
    }
    scheduleReopen(cameraId, cameraIndex, width, height, fps, "stalled");
    return true;
  }

  void stop() override {
    @autoreleasepool {
      std::vector<std::shared_ptr<CameraStream>> streams;
      std::thread reopenThread;
      PendingProgramEnd cancelled;
      {
        std::lock_guard<std::mutex> lock(mutex_);
        for (auto &entry : streamsByToken_) {
          streams.push_back(entry.second);
        }
        cancelled = takePendingProgramLocked();
        streams_.clear();
        running_ = false;
        programCameraId_.clear();
        stickyError_.clear();
        stickyErrorAtMs_ = 0;
        ++sessionGeneration_;
        reopenJobs_.clear();
        reopenThread = std::move(reopenThread_);
        reopenCv_.notify_all();
        frameCv_.notify_all();
      }
      emitPendingProgramEnd(cancelled);
      if (reopenThread.joinable()) {
        reopenThread.join();
      }
      for (const auto &stream : streams) {
        closeStream(stream);
      }
    }
  }

  bool setProgramCamera(int cameraIndex) override {
    PendingProgramEnd cancelled;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      const auto it = streams_.find(cameraIndex);
      if (it == streams_.end()) {
        setErrorLocked("Requested program camera is not open.");
        return false;
      }
      // Seamless: all cameras are already running; only the program pointer moves.
      cancelled = takePendingProgramLocked();
      programIndex_ = cameraIndex;
      programCameraId_ = it->second->cameraId;
      lastError_.clear();
    }
    emitPendingProgramEnd(cancelled);
    return true;
  }

  std::vector<int> activeCameraSet() const override {
    std::lock_guard<std::mutex> lock(mutex_);
    std::vector<int> indices;
    indices.reserve(streams_.size());
    for (const auto &entry : streams_) {
      indices.push_back(entry.first);
    }
    return indices;
  }

  std::string activeCameraStableKey() const override {
    std::lock_guard<std::mutex> lock(mutex_);
    return running_ ? programCameraId_ : "";
  }

  std::vector<CameraStreamStatus> openCameraStatus() const override {
    std::unique_lock<std::mutex> lock(mutex_);
    const auto now = std::chrono::steady_clock::now();
    // The program loop reads this every tick: a pending switch whose deadline
    // passed ends here at the latest.
    const PendingProgramEnd expired = expirePendingProgramLocked(now);
    std::vector<CameraStreamStatus> result;
    for (const auto &entry : streamsByToken_) {
      const CameraStream &stream = *entry.second;
      CameraStreamStatus status;
      status.cameraIndex = stream.cameraIndex;
      status.stableKey = stream.cameraId;
      status.frames = stream.frames;
      status.lastFrameAgeMs =
          stream.hasFrame ? static_cast<int64_t>(steadyAgeMs(stream.lastFrameAt, now)) : -1;
      status.latestFrameNs = stream.hasFrame ? stream.latestFrame.timestampNs : 0u;
      status.sessionId = stream.token;
      // Still in startRunning or the format re-apply: its grace has not
      // begun, up to kCameraSessionStartBudget after the open.
      status.sessionStartedAt = graceStartLocked(stream, now);
      const auto committed = streams_.find(stream.cameraIndex);
      status.pending = committed == streams_.end() || committed->second.get() != &stream;
      result.push_back(status);
    }
    std::sort(result.begin(), result.end(),
              [](const CameraStreamStatus &a, const CameraStreamStatus &b) {
                return a.cameraIndex != b.cameraIndex ? a.cameraIndex < b.cameraIndex
                                                      : a.pending < b.pending;
              });
    lock.unlock();
    emitPendingProgramEnd(expired);
    return result;
  }

  std::vector<std::string> pendingCameraOpens() const override {
    std::lock_guard<std::mutex> lock(mutex_);
    return reopenJobs_.pendingOpens();
  }

  int pendingProgramCameraIndex() const override {
    PendingProgramEnd expired;
    int index = -1;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      expired = expirePendingProgramLocked(std::chrono::steady_clock::now());
      if (pendingProgramToken_ != 0u) {
        const auto stream = streamsByToken_.find(pendingProgramToken_);
        index = stream == streamsByToken_.end() ? -1 : stream->second->cameraIndex;
      }
    }
    emitPendingProgramEnd(expired);
    return index;
  }

  bool cancelPendingProgramSwitch() override {
    PendingProgramEnd cancelled;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      cancelled = takePendingProgramLocked();
    }
    emitPendingProgramEnd(cancelled);
    return cancelled.cancelledIndex >= 0;
  }

  bool copyLatestFrameFrom(int cameraIndex, uint64_t lastTimestampNs,
                           VideoFrame &frame) override {
    std::lock_guard<std::mutex> lock(mutex_);
    const auto it = streams_.find(cameraIndex);
    if (it == streams_.end() || !it->second->hasFrame ||
        it->second->latestFrame.timestampNs == lastTimestampNs) {
      return false;
    }
    frame = it->second->latestFrame;
    return true;
  }

  bool isRunning() const override {
    std::lock_guard<std::mutex> lock(mutex_);
    return running_;
  }

  int activeCameraIndex() const override {
    std::lock_guard<std::mutex> lock(mutex_);
    return running_ ? programIndex_ : -1;
  }

  std::optional<CameraCaptureFormat> programCaptureFormat() const override {
    std::lock_guard<std::mutex> lock(mutex_);
    const auto it = streams_.find(programIndex_);
    if (!running_ || it == streams_.end()) {
      return std::nullopt;
    }
    return it->second->reportedFormat;
  }

  bool copyLatestFrame(VideoFrame &frame) override {
    std::lock_guard<std::mutex> lock(mutex_);
    const auto it = streams_.find(programIndex_);
    if (it == streams_.end() || !it->second->hasFrame) {
      return false;
    }
    frame = it->second->latestFrame;
    return true;
  }

  // Checks the timestamp before copying: the default implementation copies
  // the full frame (~3.7 MB) first and only then compares, which wastes a
  // copy on every poll where no new frame arrived.
  bool copyLatestFrameIfNew(uint64_t lastTimestampNs, VideoFrame &frame) override {
    std::lock_guard<std::mutex> lock(mutex_);
    const auto it = streams_.find(programIndex_);
    if (it == streams_.end() || !it->second->hasFrame ||
        it->second->latestFrame.timestampNs == lastTimestampNs) {
      return false;
    }
    frame = it->second->latestFrame;
    return true;
  }

  // The error the control server answers a failed call with. Control calls
  // write it. The reopen worker never does (it reports through the sticky
  // error and helper events), nor does the loop's stall recovery
  // (recoverCamera). The program loop's auto-director still does: its cut
  // calls setProgramCamera, which sets the error on a miss and clears it on a
  // cut. That writer goes away with the auto-director (stage 9c of the camera
  // cleanup plan).
  std::string lastError() const override {
    std::lock_guard<std::mutex> lock(mutex_);
    return lastError_;
  }

  // Sticky: a runtime error, disconnect, stall or failed (re)open stays
  // visible in state.get until a successful (re)open or stop, unlike
  // lastError(), which every control call's camera enumeration clears.
  std::string stickyLastError() const override {
    std::lock_guard<std::mutex> lock(mutex_);
    return stickyError_;
  }

  uint64_t stickyLastErrorAtMs() const override {
    std::lock_guard<std::mutex> lock(mutex_);
    return stickyErrorAtMs_;
  }

  std::string cameraPermissionStatus() const override {
    std::lock_guard<std::mutex> lock(mutex_);
    return permissionStatus_;
  }

  std::string microphonePermissionStatus() const override {
    const std::string system = microphoneAuthorizationStatus();
    std::lock_guard<std::mutex> lock(mutex_);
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
      std::vector<std::shared_ptr<CameraStream>> streams;
      {
        std::lock_guard<std::mutex> lock(mutex_);
        audioLevelsEnabled_ = enabled;
        for (const auto &entry : streams_) {
          streams.push_back(entry.second);
        }
      }
      if (enabled) {
        if (!ensureMicrophoneAuthorization()) {
          return;  // Attached by the prompt's completion once granted.
        }
        for (const auto &stream : streams) {
          attachMicrophone(*stream, /*reconfigure=*/true);
        }
      } else {
        for (const auto &stream : streams) {
          detachMicrophone(*stream);
        }
      }
    }
  }

  std::string requestCameraPermission() override {
    @autoreleasepool {
      AVAuthorizationStatus status = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo];
      if (status == AVAuthorizationStatusAuthorized) {
        setPermissionStatus("authorized");
        return "authorized";
      }
      if (status == AVAuthorizationStatusDenied) {
        setPermissionStatus("denied");
        setError("Camera permission was not granted.", "denied");
        return "denied";
      }
      if (status == AVAuthorizationStatusRestricted) {
        setPermissionStatus("restricted");
        setError("Camera permission is restricted by the system.", "restricted");
        return "restricted";
      }
      if (status != AVAuthorizationStatusNotDetermined) {
        setPermissionStatus("unknown");
        return "unknown";
      }

      setPermissionStatus("prompt_requested");
      AvFoundationCameraSource *owner = this;
      requestCameraAccessOnMainThread(^(BOOL accessGranted) {
        const std::string completedStatus = accessGranted == YES ? "authorized" : "denied";
        owner->setPermissionStatus(completedStatus);
        if (accessGranted != YES) {
          owner->setError("Camera permission was not granted.", "denied");
        }
        emitCameraPermissionEvent(completedStatus);
      });
      return "prompt_requested";
    }
  }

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
    {
      // The buffer of the frame before last: a steady stream allocates and
      // zero-fills nothing (CameraFrameRecycler).
      std::lock_guard<std::mutex> lock(mutex_);
      const auto stream = streamsByToken_.find(streamToken);
      if (stream == streamsByToken_.end()) {
        CVPixelBufferUnlockBaseAddress(imageBuffer, kCVPixelBufferLock_ReadOnly);
        return;  // Stream was torn down before delivery.
      }
      frame.rgba = CameraFrameRecycler::takeBuffer(stream->second->spareRgba,
                                                   width * height * 4u);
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

    bool switched = false;
    bool givenUp = false;
    int cameraIndex = -1;
    std::string label;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      const auto it = streamsByToken_.find(streamToken);
      if (it == streamsByToken_.end()) {
        return;  // Stream was torn down between delivery and lock.
      }
      CameraStream &stream = *it->second;
      CameraFrameRecycler::publish(stream.latestFrame, stream.spareRgba, std::move(frame));
      stream.lastFrameAt = std::chrono::steady_clock::now();
      ++stream.frames;
      if (!stream.hasFrame) {
        stream.hasFrame = true;
        stream.firstFrameAt = stream.lastFrameAt;
        // A warm switch or a reopen waits for exactly this.
        frameCv_.notify_all();
        reopenCv_.notify_all();
      }
      if (pendingProgramToken_ == streamToken) {
        // The frame a pending warm switch waits for: it moves the program
        // by the switch's deadline (warmSwitchDeadline); a later one gives
        // the switch up and the program stays.
        pendingProgramToken_ = 0;
        const auto committed = streams_.find(stream.cameraIndex);
        switched = running_ && committed != streams_.end() &&
                   committed->second.get() == &stream &&
                   stream.lastFrameAt <= pendingProgramUntil_;
        givenUp = !switched;
        if (switched) {
          programIndex_ = stream.cameraIndex;
          programCameraId_ = stream.cameraId;
          stickyError_.clear();
          stickyErrorAtMs_ = 0;
        }
        cameraIndex = stream.cameraIndex;
        label = stream.label;
        frameCv_.notify_all();
      }
    }
    if (switched) {
      emitCameraSessionEvent("camera_program_switched", cameraIndex, "first_frame");
    }
    if (givenUp) {
      emitCameraSessionEvent("camera_first_frame_timeout", cameraIndex, label);
    }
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

    std::lock_guard<std::mutex> lock(mutex_);
    const auto it = streamsByToken_.find(streamToken);
    if (it == streamsByToken_.end()) {
      return;
    }
    // Exponential smoothing so brief transients do not dominate.
    it->second->audioLevel = 0.6f * it->second->audioLevel + 0.4f * rms;
  }

  // Only the cameras the auto-director may cut to (cameraHeardByAutoDirector):
  // a committed stream without a picture yet, or the one a pending warm
  // switch waits for, is left out although its microphone already runs.
  std::map<int, float> cameraAudioLevels() const override {
    std::lock_guard<std::mutex> lock(mutex_);
    std::map<int, float> levels;
    for (const auto &entry : streams_) {
      const CameraStream &stream = *entry.second;
      const bool awaited = pendingProgramToken_ != 0u && stream.token == pendingProgramToken_;
      if (cameraHeardByAutoDirector(entry.first == programIndex_, stream.hasFrame, awaited)) {
        levels[entry.first] = stream.audioLevel;
      }
    }
    return levels;
  }

 private:
  // One open camera. Each holds its own AVFoundation objects and a private
  // dispatch queue (a shared queue throttled the measured fps from 30 to 21).
  struct CameraStream {
    uint64_t token = 0;
    int cameraIndex = -1;
    std::string cameraId;
    std::string label;
    AVCaptureDevice *device = nil;
    AVCaptureSession *session = nil;
    AVCaptureDeviceInput *input = nil;
    // Capture format chosen at open; verified and reported after startRunning.
    AppliedCaptureFormat appliedFormat;
    // Read back once the session runs (guarded by mutex_); nullopt until then.
    std::optional<CameraCaptureFormat> reportedFormat;
    uint32_t requestedWidth = 0;
    uint32_t requestedHeight = 0;
    uint32_t requestedFps = 0;
    AVCaptureVideoDataOutput *output = nil;
    BroadifyCameraFrameDelegate *delegate = nil;
    dispatch_queue_t queue = nil;
    VideoFrame latestFrame;
    // Buffer of the frame before latestFrame, the next frame is written into
    // it (CameraFrameRecycler).
    std::vector<uint8_t> spareRgba;
    bool hasFrame = false;
    uint64_t frames = 0;
    std::chrono::steady_clock::time_point lastFrameAt{};
    // Its first frame (the startup grace runs at least kCameraFirstFrameGrace
    // past it).
    std::optional<std::chrono::steady_clock::time_point> firstFrameAt;
    // When it was opened (its token assigned), and when startRunning and the
    // format re-apply returned (set by startStreams; guarded by mutex_): the
    // stream runs in the planned format from then on, and its startup grace
    // counts from there, from kCameraSessionStartBudget after the open at the
    // latest (graceStartLocked; CameraStreamStatus::sessionStartedAt; the
    // session id is `token`).
    std::chrono::steady_clock::time_point openedAt{};
    bool sessionStarted = false;
    std::chrono::steady_clock::time_point startedAt{};
    // V3 auto-director: paired microphone level (smoothed RMS, 0..1).
    AVCaptureDeviceInput *audioInput = nil;
    AVCaptureAudioDataOutput *audioOutput = nil;
    BroadifyCameraAudioDelegate *audioDelegate = nil;
    dispatch_queue_t audioQueue = nil;
    float audioLevel = 0.0f;
    std::vector<id> notificationTokens;
  };

  // A control call that may open cameras (start: its device; a set or a
  // re-plan: every device): from its start no reopen attempt of a held
  // device begins, and it waits for a running one to end, so a device never
  // gets a second session beside a reopen (camera_reopen_policy.h). Calls
  // nest.
  class ControlOpen {
   public:
    ControlOpen(AvFoundationCameraSource &owner, CameraControlHold hold)
        : owner_(owner), hold_(std::move(hold)) {
      std::unique_lock<std::mutex> lock(owner_.mutex_);
      owner_.reopenJobs_.beginControl(hold_);
      owner_.reopenCv_.wait(lock, [this] { return !owner_.reopenJobs_.mustJoin(hold_); });
    }
    ~ControlOpen() {
      std::lock_guard<std::mutex> lock(owner_.mutex_);
      owner_.reopenJobs_.endControl(hold_);
      owner_.reopenCv_.notify_all();
    }
    ControlOpen(const ControlOpen &) = delete;
    ControlOpen &operator=(const ControlOpen &) = delete;

   private:
    AvFoundationCameraSource &owner_;
    const CameraControlHold hold_;
  };

  // The device has a committed stream or is the program camera: a reopen of
  // it is wanted. A session that was never committed (a failed switch)
  // belongs to the call that opened it.
  bool reopenWantedLocked(const std::string &cameraId) const {
    if (running_ && programCameraId_ == cameraId) {
      return true;
    }
    return std::any_of(streams_.begin(), streams_.end(), [&cameraId](const auto &entry) {
      return entry.second->cameraId == cameraId;
    });
  }

  void setErrorLocked(const std::string &error) { lastError_ = error; }

  // How a pending warm switch ended under mutex_, for its event once the
  // lock is released (emitPendingProgramEnd): `cancelledIndex` by an
  // explicit program choice (camera_program_switch_cancelled),
  // `givenUpIndex` because its deadline passed without the awaited frame
  // (camera_first_frame_timeout). -1: not that way.
  struct PendingProgramEnd {
    int cancelledIndex = -1;
    int givenUpIndex = -1;
    std::string givenUpLabel;
  };

  // Gives a pending warm switch up once its deadline passed
  // (warmSwitchExpired). The frame handler only judges frames that come: a
  // session that delivers nothing would keep the switch for good, and every
  // select or start of its camera would answer switch_pending without
  // opening it (with stall recovery off nothing would ever close it).
  // Called wherever the switch is read. Caller holds mutex_.
  PendingProgramEnd expirePendingProgramLocked(std::chrono::steady_clock::time_point now) const {
    PendingProgramEnd end;
    if (pendingProgramToken_ == 0u || !warmSwitchExpired(pendingProgramUntil_, now)) {
      return end;
    }
    const auto stream = streamsByToken_.find(pendingProgramToken_);
    pendingProgramToken_ = 0;
    if (stream != streamsByToken_.end()) {
      end.givenUpIndex = stream->second->cameraIndex;
      end.givenUpLabel = stream->second->label;
    }
    return end;
  }

  // Ends a pending warm switch for an explicit program choice: the camera it
  // waited for in `cancelledIndex`, or, when its deadline had passed, in
  // `givenUpIndex`. The caller emits emitPendingProgramEnd once mutex_ is
  // released. Caller holds mutex_.
  PendingProgramEnd takePendingProgramLocked() {
    PendingProgramEnd end = expirePendingProgramLocked(std::chrono::steady_clock::now());
    if (pendingProgramToken_ == 0u) {
      return end;
    }
    const auto stream = streamsByToken_.find(pendingProgramToken_);
    cancelledProgramToken_ = pendingProgramToken_;
    pendingProgramToken_ = 0;
    if (stream != streamsByToken_.end()) {
      end.cancelledIndex = stream->second->cameraIndex;
    }
    // A control call may wait for this switch (awaitProgramSwitch): it ends
    // now, not at the end of its wait.
    frameCv_.notify_all();
    return end;
  }

  static void emitPendingProgramEnd(const PendingProgramEnd &end) {
    if (end.cancelledIndex >= 0) {
      emitCameraSessionEvent("camera_program_switch_cancelled", end.cancelledIndex, "replaced");
    }
    if (end.givenUpIndex >= 0) {
      emitCameraSessionEvent("camera_first_frame_timeout", end.givenUpIndex, end.givenUpLabel);
    }
  }

  // Where the startup grace of `stream` counts from at `now`
  // (camera_startup_grace.h): its start, the read time while that has not
  // returned, kCameraSessionStartBudget after its open at the latest.
  // Caller holds mutex_.
  static std::chrono::steady_clock::time_point graceStartLocked(
      const CameraStream &stream, std::chrono::steady_clock::time_point now) {
    return cameraStartupGraceStart(
        stream.openedAt,
        stream.sessionStarted
            ? std::optional<std::chrono::steady_clock::time_point>(stream.startedAt)
            : std::nullopt,
        now);
  }

  // The session of `stream` is in its startup grace at `now`; one whose
  // start has not returned is too, until its budget runs out. Caller holds
  // mutex_.
  static bool startingLocked(const CameraStream &stream,
                             std::chrono::steady_clock::time_point now) {
    return now < cameraStartupGraceEnd(graceStartLocked(stream, now), stream.firstFrameAt);
  }

  static const CameraInfo *findCamera(const std::vector<CameraInfo> &cameras, int cameraIndex) {
    const auto it = std::find_if(cameras.begin(), cameras.end(),
                                 [cameraIndex](const CameraInfo &info) {
                                   return info.cameraIndex == cameraIndex;
                                 });
    return it == cameras.end() ? nullptr : &*it;
  }

  static const CameraInfo *findCameraById(const std::vector<CameraInfo> &cameras,
                                          const std::string &cameraId) {
    const auto it = std::find_if(cameras.begin(), cameras.end(),
                                 [&cameraId](const CameraInfo &info) {
                                   return info.cameraId == cameraId;
                                 });
    return it == cameras.end() ? nullptr : &*it;
  }

  bool ensureAuthorization() {
    AVAuthorizationStatus status = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo];
    if (status == AVAuthorizationStatusAuthorized) {
      setPermissionStatus("authorized");
      return true;
    }
    if (status != AVAuthorizationStatusNotDetermined) {
      setPermissionStatus(authorizationStatusToString(status));
      return false;
    }
    setPermissionStatus("not_determined");
    const bool granted = requestCameraAccessBlockingOnMainThread();
    const std::string completedStatus = granted ? "authorized" : "denied";
    setPermissionStatus(completedStatus);
    emitCameraPermissionEvent(completedStatus);
    return granted;
  }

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
      std::lock_guard<std::mutex> lock(mutex_);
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
      std::vector<std::shared_ptr<CameraStream>> streams;
      {
        std::lock_guard<std::mutex> lock(mutex_);
        if (!audioLevelsEnabled_) {
          return;
        }
        for (const auto &entry : streams_) {
          streams.push_back(entry.second);
        }
      }
      for (const auto &stream : streams) {
        attachMicrophone(*stream, /*reconfigure=*/true);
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

  void setPermissionStatus(const std::string &status) {
    std::lock_guard<std::mutex> lock(mutex_);
    permissionStatus_ = status;
  }

  void setError(const std::string &error, const std::string &permissionStatus = "") {
    std::lock_guard<std::mutex> lock(mutex_);
    lastError_ = error;
    if (!permissionStatus.empty()) {
      permissionStatus_ = permissionStatus;
    }
  }

  void setStickyErrorLocked(const std::string &error) {
    stickyError_ = error;
    stickyErrorAtMs_ = nowNs() / 1000000ull;
  }

  // Opens a camera device into a new stream. The stream receives frames
  // from now on (registered by token) but is not part of streams_ until the
  // caller commits it. A failure returns nullptr with its reason in `error`
  // and leaves lastError_ alone: control calls and the reopen worker open
  // concurrently (per-device holds), so each caller reports its own error.
  std::shared_ptr<CameraStream> openStream(int cameraIndex,
                                           const std::string &cameraId,
                                           uint32_t width, uint32_t height,
                                           uint32_t fps, std::string &error) {
    AVCaptureDevice *device = findDeviceByUniqueId(cameraId);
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
        width <= 1280u && height <= 720u
            ? @[ AVCaptureSessionPreset1280x720 ]
            : std::min(width, height) >= kUhdCaptureHeight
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
        applyCaptureFormat(device, cameraIndex, width, height, fps);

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

    auto stream = std::make_shared<CameraStream>();
    stream->cameraIndex = cameraIndex;
    stream->cameraId = cameraId;
    stream->label = [[device localizedName] UTF8String] ?: "";
    stream->device = device;
    stream->session = session;
    stream->input = input;
    stream->appliedFormat = appliedFormat;
    stream->requestedWidth = width;
    stream->requestedHeight = height;
    stream->requestedFps = fps;
    stream->output = output;
    stream->queue = dispatch_queue_create(
        [[NSString stringWithFormat:@"com.broadify.meeting.camera.%d",
                                    cameraIndex] UTF8String],
        DISPATCH_QUEUE_SERIAL);
    {
      std::lock_guard<std::mutex> lock(mutex_);
      stream->token = ++nextStreamToken_;
      stream->openedAt = std::chrono::steady_clock::now();
      streamsByToken_[stream->token] = stream;
      noteCameraSessionOpened(cameraId);
    }
    stream->delegate =
        [[BroadifyCameraFrameDelegate alloc] initWithOwner:this
                                               streamToken:stream->token];
    [output setSampleBufferDelegate:stream->delegate queue:stream->queue];

    // Session health: a runtime error (the device stopped, the format broke)
    // and the system notifications about the device itself (observed once
    // per source, see observeDeviceConnections) both end in a reopen of the
    // same device by its id with backoff.
    NSNotificationCenter *center = [NSNotificationCenter defaultCenter];
    AvFoundationCameraSource *owner = this;
    const std::string streamCameraId = cameraId;
    id interruptedToken = [center
        addObserverForName:AVCaptureSessionWasInterruptedNotification
                    object:session
                     queue:nil
                usingBlock:^(NSNotification *note) {
                  (void)note;
                  emitCameraSessionEvent("camera_interrupted", cameraIndex,
                                         "session_interrupted");
                }];
    id endedToken = [center
        addObserverForName:AVCaptureSessionInterruptionEndedNotification
                    object:session
                     queue:nil
                usingBlock:^(__unused NSNotification *note) {
                  emitCameraSessionEvent("camera_resumed", cameraIndex, "");
                }];
    id runtimeErrorToken = [center
        addObserverForName:AVCaptureSessionRuntimeErrorNotification
                    object:session
                     queue:nil
                usingBlock:^(NSNotification *note) {
                  NSError *error = note.userInfo[AVCaptureSessionErrorKey];
                  const char *message =
                      error != nil ? error.localizedDescription.UTF8String : "";
                  const std::string reason = message != nullptr ? message : "";
                  emitCameraSessionEvent("camera_runtime_error", cameraIndex, reason);
                  owner->scheduleReopen(streamCameraId, cameraIndex, width, height, fps,
                                        "runtime_error: " + reason);
                }];
    stream->notificationTokens = {interruptedToken, endedToken,
                                  runtimeErrorToken};

    // V3 auto-director: the paired microphone only while the director needs
    // the levels; the camera opens without it otherwise (and when the
    // microphone prompt is still pending).
    bool wantAudio = false;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      wantAudio = audioLevelsEnabled_;
    }
    if (wantAudio && ensureMicrophoneAuthorization()) {
      attachMicrophone(*stream, /*reconfigure=*/false);
    }
    return stream;
  }

  // startRunning for every stream at once: the call returns when the slowest
  // session runs (or kSessionStartTimeout passed; a late session keeps
  // starting and is reported by camera_session_start_timeout). Afterwards
  // the read-back after startRunning is the evidence that the chosen
  // format/rate stuck (applied_* fields); a reset is applied once more.
  void startStreams(const std::vector<std::shared_ptr<CameraStream>> &streams) {
    if (streams.empty()) {
      return;
    }
    dispatch_group_t group = dispatch_group_create();
    dispatch_queue_t startQueue =
        dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
    for (const auto &stream : streams) {
      std::shared_ptr<CameraStream> captured = stream;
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
          std::lock_guard<std::mutex> lock(owner->mutex_);
          captured->reportedFormat = reportedCaptureFormat(
              active, captured->appliedFormat, captured->requestedFps);
          captured->sessionStarted = true;
          captured->startedAt = std::chrono::steady_clock::now();
        }
      });
    }
    const dispatch_time_t deadline = dispatch_time(
        DISPATCH_TIME_NOW,
        std::chrono::duration_cast<std::chrono::nanoseconds>(kSessionStartTimeout).count());
    if (dispatch_group_wait(group, deadline) != 0) {
      for (const auto &stream : streams) {
        bool started = false;
        {
          std::lock_guard<std::mutex> lock(mutex_);
          started = stream->sessionStarted;
        }
        if (!started) {
          emitCameraSessionEvent("camera_session_start_timeout", stream->cameraIndex,
                                 stream->label);
        }
      }
    }
  }

  // Opens `camera` beside whatever runs and makes it the program: at once, or
  // (`awaitFirstFrame`) as an open standby that takes the program on its
  // first frame (awaitProgramSwitch); the running program camera stays on
  // air meanwhile. Other open cameras stay open as warm standbys.
  bool openAndTakeProgram(const CameraInfo &camera, uint32_t width, uint32_t height,
                          uint32_t fps, bool awaitFirstFrame) {
    uint64_t generation = 0;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      generation = sessionGeneration_;
    }
    std::string openError;
    auto stream =
        openStream(camera.cameraIndex, camera.cameraId, width, height, fps, openError);
    if (stream == nullptr) {
      std::lock_guard<std::mutex> lock(mutex_);
      lastError_ = openError;
      setStickyErrorLocked(openError);
      return false;
    }
    startStreams({stream});
    std::shared_ptr<CameraStream> replaced;
    bool stopped = false;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      stopped = sessionGeneration_ != generation;
      // The program pointer already holds this index (the program camera's
      // session was gone): no other camera to protect, no switch to wait for.
      awaitFirstFrame = awaitFirstFrame && programIndex_ != camera.cameraIndex;
      if (!stopped) {
        // Committed now, also while it waits for its first frame: a session
        // that is still starting is never closed for being late.
        const auto it = streams_.find(camera.cameraIndex);
        if (it != streams_.end() && it->second != stream) {
          replaced = it->second;
        }
        streams_[camera.cameraIndex] = stream;
        reopenJobs_.end(camera.cameraId);
        running_ = true;
        permissionStatus_ = "authorized";
        if (!awaitFirstFrame) {
          programIndex_ = camera.cameraIndex;
          programCameraId_ = camera.cameraId;
          lastError_.clear();
          stickyError_.clear();
          stickyErrorAtMs_ = 0;
        }
      }
    }
    if (stopped) {
      // Stopped meanwhile: the new session goes away too.
      closeStream(stream);
      std::lock_guard<std::mutex> lock(mutex_);
      lastError_ = "The camera was stopped before it delivered a frame.";
      return false;
    }
    closeStream(replaced);
    if (!awaitFirstFrame) {
      emitCameraSessionEvent("camera_program_switched", camera.cameraIndex, "reopened");
      return true;
    }
    return awaitProgramSwitch(camera, stream, generation);
  }

  // Moves the program to `stream`, an open (committed) standby, on its next
  // frame: the frame handler moves the pointer (handleSampleBuffer). Waits
  // kWarmStartFirstFrameTimeout for that frame; without it the switch stays
  // pending until its deadline (warmSwitchDeadline), and the call answers
  // true (state: switch pending). True also when an explicit choice beside
  // it (an auto-director cut) ends the switch first: the camera is open, the
  // program is where that choice put it. False when the session or the
  // source went away meanwhile.
  bool awaitProgramSwitch(const CameraInfo &camera,
                          const std::shared_ptr<CameraStream> &stream, uint64_t generation) {
    {
      std::unique_lock<std::mutex> lock(mutex_);
      const auto committed = streams_.find(camera.cameraIndex);
      if (!running_ || sessionGeneration_ != generation || committed == streams_.end() ||
          committed->second != stream) {
        lastError_ = "The camera was closed before it delivered a frame.";
        return false;
      }
      const uint64_t token = stream->token;
      pendingProgramToken_ = token;
      const auto now = std::chrono::steady_clock::now();
      // Never before this call's own wait ends: a frame within it always
      // moves the program, also for a standby late in its grace.
      pendingProgramUntil_ = warmSwitchDeadline(
          cameraStartupGraceEnd(graceStartLocked(*stream, now), stream->firstFrameAt), now);
      frameCv_.wait_for(lock, kWarmStartFirstFrameTimeout, [&] {
        return pendingProgramToken_ != token || sessionGeneration_ != generation;
      });
      const auto after = streams_.find(camera.cameraIndex);
      const bool committedAfter = running_ && sessionGeneration_ == generation &&
                                  after != streams_.end() && after->second == stream;
      const bool switched = committedAfter && programIndex_ == camera.cameraIndex;
      if (switched) {
        lastError_.clear();
        return true;
      }
      if (committedAfter && pendingProgramToken_ != token &&
          cancelledProgramToken_ == token) {
        // An explicit program choice beside this call (an auto-director cut
        // of the program loop) ended the switch: the camera is open as a
        // standby, and the program is where that choice put it. No failure,
        // no sticky error; the cancel has its own event.
        lastError_.clear();
        return true;
      }
      if (pendingProgramToken_ != token || sessionGeneration_ != generation) {
        // Given up meanwhile (the session ended: a stall reopen closed it)
        // or stopped: the program stays where it was.
        if (pendingProgramToken_ == token) {
          pendingProgramToken_ = 0;
        }
        if (!running_ || sessionGeneration_ != generation) {
          // camera.stop cleared the sticky error; the stop is no camera fault.
          lastError_ = "The camera was stopped before it delivered a frame.";
          return false;
        }
        std::ostringstream message;
        message << "Camera \"" << camera.label
                << "\" delivered no frame; the program stays on the current camera.";
        lastError_ = message.str();
        setStickyErrorLocked(lastError_);
        return false;
      }
      lastError_.clear();
    }
    emitCameraSessionEvent("camera_program_switch_pending", camera.cameraIndex, "first_frame");
    return true;
  }

  // Tears one stream down. Called without mutex_ held (stopRunning blocks).
  void closeStream(const std::shared_ptr<CameraStream> &stream) {
    if (stream == nullptr) {
      return;
    }
    bool givenUp = false;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      // Counted once: stop() and a reopen job can both close one stream.
      if (streamsByToken_.erase(stream->token) > 0u) {
        noteCameraSessionClosed(stream->cameraId);
      }
      if (pendingProgramToken_ == stream->token) {
        // The session ends before the frame a warm switch waits for (a stall
        // reopen after its grace): the switch is given up. Control calls
        // replace a pending switch before they close anything.
        pendingProgramToken_ = 0;
        givenUp = true;
        frameCv_.notify_all();
      }
    }
    if (givenUp) {
      emitCameraSessionEvent("camera_first_frame_timeout", stream->cameraIndex, stream->label);
    }
    for (id token : stream->notificationTokens) {
      [[NSNotificationCenter defaultCenter] removeObserver:token];
    }
    stream->notificationTokens.clear();
    if (stream->output != nil) {
      [stream->output setSampleBufferDelegate:nil queue:nil];
    }
    if (stream->audioOutput != nil) {
      [stream->audioOutput setSampleBufferDelegate:nil queue:nil];
    }
    if (stream->session != nil && stream->session.isRunning) {
      [stream->session stopRunning];
    }
  }

  // Attaches the camera's paired microphone (matched by device name) so the
  // auto-director can measure the per-camera speech level. Best effort: a
  // camera without a microphone keeps a zero level. `reconfigure` wraps the
  // change in begin/commitConfiguration for a session that already runs.
  void attachMicrophone(CameraStream &stream, bool reconfigure) {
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

  void detachMicrophone(CameraStream &stream) {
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
    std::lock_guard<std::mutex> lock(mutex_);
    stream.audioLevel = 0.0f;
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

  // --- Recovery -------------------------------------------------------------

  // The system tells about devices coming and going: a disconnect of an open
  // camera schedules its reopen (the stream's runtime error usually follows
  // and is deduplicated by device id); a connect wakes a waiting reopen so
  // the camera is back as soon as it is plugged in again.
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
                  owner->handleDeviceDisconnected([[device uniqueID] UTF8String] ?: "",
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
                  owner->handleDeviceConnected([[device uniqueID] UTF8String] ?: "",
                                               [[device localizedName] UTF8String] ?: "");
                }];
    deviceNotificationTokens_ = {disconnected, connected};
  }

  void handleDeviceDisconnected(const std::string &cameraId, const std::string &label) {
    std::shared_ptr<CameraStream> stream;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      for (const auto &entry : streams_) {
        if (entry.second->cameraId == cameraId) {
          stream = entry.second;
          break;
        }
      }
    }
    if (stream == nullptr) {
      return;  // Not one of ours.
    }
    std::ostringstream event;
    event << "{\"type\":\"camera_disconnected\",\"camera_index\":" << stream->cameraIndex
          << ",\"device_name\":\"" << jsonEscape(label) << "\"}";
    emitHelperEvent(event.str());
    scheduleReopen(cameraId, stream->cameraIndex, stream->requestedWidth,
                   stream->requestedHeight, stream->requestedFps, "device_disconnected");
  }

  void handleDeviceConnected(const std::string &cameraId, const std::string &label) {
    bool pending = false;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      pending = reopenJobs_.wake(cameraId, std::chrono::steady_clock::now());
      if (pending) {
        reopenCv_.notify_all();
      }
    }
    std::ostringstream event;
    event << "{\"type\":\"camera_connected\",\"device_name\":\"" << jsonEscape(label)
          << "\",\"reopen_pending\":" << (pending ? "true" : "false") << "}";
    emitHelperEvent(event.str());
  }

  // Queues a reopen of `cameraId` (one job per device; a repeated failure
  // only refreshes the sticky error) and runs the worker thread when none
  // runs. The error stays sticky until the reopen succeeds or the camera is
  // stopped. Only for a wanted device (reopenWantedLocked).
  void scheduleReopen(const std::string &cameraId, int lastIndex, uint32_t width,
                      uint32_t height, uint32_t fps, const std::string &reason) {
    std::thread finished;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      if (!running_ || !reopenWantedLocked(cameraId)) {
        return;
      }
      setStickyErrorLocked(reason);
      CameraReopenJob job;
      job.cameraId = cameraId;
      job.lastIndex = lastIndex;
      job.width = width;
      job.height = height;
      job.fps = fps;
      job.reason = reason;
      if (!reopenJobs_.schedule(std::move(job), std::chrono::steady_clock::now())) {
        return;
      }
      std::ostringstream event;
      event << "{\"type\":\"camera_reopen_scheduled\",\"camera_index\":" << lastIndex
            << ",\"reason\":\"" << jsonEscape(reason) << "\",\"backoff_ms\":"
            << kCameraReopenBackoffs[0].count() << "}";
      emitHelperEvent(event.str());
      if (reopenThreadRunning_) {
        reopenCv_.notify_all();
        return;
      }
      if (reopenThread_.joinable()) {
        finished = std::move(reopenThread_);
      }
      reopenThreadRunning_ = true;
      const uint64_t generation = sessionGeneration_;
      reopenThread_ = std::thread([this, generation] { runReopenWorker(generation); });
    }
    if (finished.joinable()) {
      finished.join();
    }
  }

  // A reopen attempt whose new session waits for its first frame
  // (kCameraReopenFirstFrameTimeout from its start). Not committed meanwhile;
  // the worker goes on with the jobs of other devices.
  struct ReopenWait {
    CameraReopenJob job;
    int cameraIndex = -1;
    std::string label;
    std::shared_ptr<CameraStream> stream;
    std::chrono::steady_clock::time_point deadline{};
  };

  // One worker for all pending reopens: sleeps until the earliest job is due
  // or a waiting session's first frame or deadline comes (or a device
  // connect, stop, new job or the end of a control call wakes it). It opens
  // one session at a time; a session that waits for its first frame does so
  // beside the attempts of other devices (camera_reopen_policy.h). Each
  // attempt either commits its new session or leaves its job with the next
  // backoff.
  void runReopenWorker(uint64_t generation) {
    while (true) {
      std::optional<CameraReopenJob> job;
      std::vector<ReopenWait> ended;
      {
        std::unique_lock<std::mutex> lock(mutex_);
        while (true) {
          const bool stopped = !running_ || sessionGeneration_ != generation;
          const auto now = std::chrono::steady_clock::now();
          // Waits that ended: a first frame, the deadline or a stop.
          for (auto wait = reopenWaits_.begin(); wait != reopenWaits_.end();) {
            if (stopped || wait->stream->hasFrame || now >= wait->deadline) {
              ended.push_back(std::move(*wait));
              wait = reopenWaits_.erase(wait);
            } else {
              ++wait;
            }
          }
          if (!ended.empty()) {
            break;
          }
          const bool noJobs = stopped || reopenJobs_.empty();
          if (noJobs && reopenWaits_.empty()) {
            reopenThreadRunning_ = false;
            return;
          }
          if (!noJobs) {
            if (std::optional<CameraReopenJob> due = reopenJobs_.takeDue(now)) {
              job = std::move(due);
              break;
            }
          }
          std::optional<std::chrono::steady_clock::time_point> wakeAt;
          if (!noJobs) {
            wakeAt = reopenJobs_.nextDueAt();
          }
          for (const ReopenWait &wait : reopenWaits_) {
            if (!wakeAt || wait.deadline < *wakeAt) {
              wakeAt = wait.deadline;
            }
          }
          if (wakeAt) {
            reopenCv_.wait_until(lock, *wakeAt);
          } else {
            reopenCv_.wait(lock);
          }
        }
      }
      for (const ReopenWait &wait : ended) {
        finishReopenWait(wait, generation);
      }
      if (job) {
        attemptReopen(*job, generation);
      }
    }
  }

  // Ends the attempt on `cameraId` (camera_reopen_policy.h): reopened ends
  // the job, a failure leaves it with the next backoff and its error as the
  // sticky error (lastError_ is not touched here).
  void finishReopenAttempt(const std::string &cameraId, bool reopened,
                           const std::string &error) {
    std::lock_guard<std::mutex> lock(mutex_);
    reopenJobs_.finishAttempt(cameraId, reopened, std::chrono::steady_clock::now());
    if (!error.empty()) {
      setStickyErrorLocked(error);
    }
    reopenCv_.notify_all();
  }

  // A failed attempt: its event, and its job keeps the next backoff.
  void failReopenAttempt(const CameraReopenJob &job, int cameraIndex, const std::string &error) {
    std::ostringstream failure;
    failure << "{\"type\":\"camera_reopen_failure\",\"camera_index\":" << cameraIndex
            << ",\"attempt\":" << (job.attempt + 1) << ",\"error\":\"" << jsonEscape(error)
            << "\"}";
    emitHelperEvent(failure.str());
    finishReopenAttempt(job.cameraId, /*reopened=*/false,
                        error.empty() ? "Could not reopen the camera." : error);
  }

  void attemptReopen(const CameraReopenJob &job, uint64_t generation) {
    @autoreleasepool {
      {
        // Delivering again since the job was scheduled: nothing to reopen.
        std::lock_guard<std::mutex> lock(mutex_);
        const auto delivering =
            std::find_if(streams_.begin(), streams_.end(), [&job](const auto &entry) {
              return entry.second->cameraId == job.cameraId &&
                     cameraReopenJobObsolete(job, entry.second->lastFrameAt);
            });
        if (delivering != streams_.end()) {
          reopenJobs_.finishAttempt(job.cameraId, /*reopened=*/true,
                                    std::chrono::steady_clock::now());
          stickyError_.clear();
          stickyErrorAtMs_ = 0;
          reopenCv_.notify_all();
          return;
        }
      }
      const std::vector<CameraInfo> cameras = enumerateCameras(/*controlCall=*/false);
      const CameraInfo *camera = findCameraById(cameras, job.cameraId);
      if (camera == nullptr) {
        // Unplugged: wait for the connect notification (or the next backoff).
        finishReopenAttempt(job.cameraId, /*reopened=*/false, "");
        return;
      }
      std::ostringstream attemptEvent;
      attemptEvent << "{\"type\":\"camera_reopen_attempt\",\"camera_index\":" << camera->cameraIndex
                   << ",\"attempt\":" << (job.attempt + 1) << ",\"reason\":\""
                   << jsonEscape(job.reason) << "\",\"device_name\":\""
                   << jsonEscape(camera->label) << "\"}";
      emitHelperEvent(attemptEvent.str());

      // The failed session of the same device goes first: the device must
      // not run twice with different formats, and a dead session holds no
      // picture anyway. The program pointer keeps the device id, so the new
      // session takes the program slot back (resolveCameraReopenCommit).
      std::vector<std::shared_ptr<CameraStream>> previous;
      {
        std::lock_guard<std::mutex> lock(mutex_);
        for (auto it = streams_.begin(); it != streams_.end();) {
          if (it->second->cameraId == job.cameraId) {
            previous.push_back(it->second);
            it = streams_.erase(it);
          } else {
            ++it;
          }
        }
      }
      for (const auto &stream : previous) {
        closeStream(stream);
      }

      // The new session applies the planned format again (openStream: device
      // format and frame rate for the job's size, verified after
      // startRunning), so a camera another app switched to another mode
      // comes back in ours. It gets the full first-frame wait from its start
      // (a camera may need several seconds after each stream start); the
      // worker goes on with other devices meanwhile.
      std::string error;
      auto stream = openStream(camera->cameraIndex, camera->cameraId, job.width,
                               job.height, job.fps, error);
      if (stream == nullptr) {
        failReopenAttempt(job, camera->cameraIndex, error);
        return;
      }
      startStreams({stream});
      {
        std::lock_guard<std::mutex> lock(mutex_);
        if (!stream->hasFrame && running_ && sessionGeneration_ == generation) {
          ReopenWait wait;
          wait.job = job;
          wait.cameraIndex = camera->cameraIndex;
          wait.label = camera->label;
          wait.stream = stream;
          wait.deadline = std::chrono::steady_clock::now() + kCameraReopenFirstFrameTimeout;
          reopenWaits_.push_back(std::move(wait));
          return;
        }
      }
      // Delivered during its start (or stopped meanwhile): ends at once.
      ReopenWait immediate;
      immediate.job = job;
      immediate.cameraIndex = camera->cameraIndex;
      immediate.label = camera->label;
      immediate.stream = stream;
      finishReopenWait(immediate, generation);
    }
  }

  // Ends an attempt whose session waited for its first frame: commits it,
  // or closes it and leaves the job with its next backoff. After a stop the
  // session goes away without an event.
  void finishReopenWait(const ReopenWait &wait, uint64_t generation) {
    @autoreleasepool {
      const CameraReopenJob &job = wait.job;
      std::shared_ptr<CameraStream> stream = wait.stream;
      bool stopped = false;
      bool delivered = false;
      {
        std::lock_guard<std::mutex> lock(mutex_);
        stopped = !running_ || sessionGeneration_ != generation;
        delivered = stream->hasFrame;
      }
      if (stopped || !delivered) {
        closeStream(stream);
        if (stopped) {
          finishReopenAttempt(job.cameraId, /*reopened=*/false, "");
          return;
        }
        failReopenAttempt(job, wait.cameraIndex,
                          "Camera delivered no frame within " +
                              std::to_string(std::chrono::duration_cast<std::chrono::seconds>(
                                                 kCameraReopenFirstFrameTimeout)
                                                 .count()) +
                              " s of the reopen.");
        return;
      }

      std::shared_ptr<CameraStream> old;
      std::shared_ptr<CameraStream> stale;
      {
        std::lock_guard<std::mutex> lock(mutex_);
        if (!running_ || sessionGeneration_ != generation) {
          old = stream;  // Stopped meanwhile: the new session goes away too.
        } else {
          std::map<int, std::string> sessionCameraIds;
          for (const auto &entry : streams_) {
            sessionCameraIds[entry.first] = entry.second->cameraId;
          }
          // A reopened standby/PiP camera must not hijack the program cut;
          // only the program camera (matched by device id - the index may
          // have shifted after a replug) moves programIndex_ along.
          const CameraReopenCommit commit = resolveCameraReopenCommit(
              sessionCameraIds, programIndex_, programCameraId_, job.cameraId,
              wait.cameraIndex);
          if (commit.staleSessionIndex >= 0) {
            const auto staleIt = streams_.find(commit.staleSessionIndex);
            if (staleIt != streams_.end()) {
              stale = staleIt->second;
              streams_.erase(staleIt);
            }
          }
          const auto oldIt = streams_.find(wait.cameraIndex);
          if (oldIt != streams_.end()) {
            old = oldIt->second;
          }
          streams_[wait.cameraIndex] = stream;
          programIndex_ = commit.newProgramIndex;
          if (commit.becomesProgram) {
            programCameraId_ = job.cameraId;
          }
          // lastError_ stays: the reopen worker never writes it.
          stickyError_.clear();
          stickyErrorAtMs_ = 0;
        }
        reopenJobs_.finishAttempt(job.cameraId, /*reopened=*/true,
                                  std::chrono::steady_clock::now());
        reopenCv_.notify_all();
      }
      closeStream(old);
      closeStream(stale);
      std::ostringstream success;
      success << "{\"type\":\"camera_reopen_success\",\"camera_index\":" << wait.cameraIndex
              << ",\"device_name\":\"" << jsonEscape(wait.label) << "\"}";
      emitHelperEvent(success.str());
    }
  }

  mutable std::mutex mutex_;
  // Signalled when a stream delivers its first frame (warm switch, reopen)
  // and when a pending warm switch ends.
  std::condition_variable frameCv_;
  // A pending warm switch (camera_warm_switch.h): the program moves to the
  // session with this token on its next frame, if that comes by
  // pendingProgramUntil_ (warmSwitchDeadline: the end of its startup grace,
  // not before the control call's wait ends); 0: none. Every
  // explicit program choice ends it (camera_program_switch_cancelled): a
  // start, a set, a re-plan, a select, a program select, a stop,
  // cancelPendingProgramSwitch.
  // Mutable: a read that finds its deadline passed gives it up
  // (expirePendingProgramLocked).
  mutable uint64_t pendingProgramToken_ = 0;
  std::chrono::steady_clock::time_point pendingProgramUntil_{};
  // The token of the last switch an explicit choice cancelled: the call
  // that waits for it answers success, not a missing frame.
  uint64_t cancelledProgramToken_ = 0;
  bool running_ = false;
  int programIndex_ = 0;
  // Device id of the program camera: the identity a reopen follows.
  std::string programCameraId_;
  std::string lastError_;
  std::string stickyError_;
  uint64_t stickyErrorAtMs_ = 0;
  std::string permissionStatus_ = "unknown";
  bool microphonePromptRequested_ = false;
  bool audioLevelsEnabled_ = false;
  // All committed cameras by index. programIndex_ selects which one feeds
  // copyLatestFrame (the program feed).
  std::map<int, std::shared_ptr<CameraStream>> streams_;
  // Every live stream by token, committed and pending alike: the frame
  // delegates deliver into this map.
  std::map<uint64_t, std::shared_ptr<CameraStream>> streamsByToken_;
  uint64_t nextStreamToken_ = 0;
  // Bumped by stop(): a reopen or first-frame wait from before gives up.
  uint64_t sessionGeneration_ = 0;
  CameraReopenJobs reopenJobs_;
  std::condition_variable reopenCv_;
  // The attempts that wait for their first frame (runReopenWorker).
  std::vector<ReopenWait> reopenWaits_;
  std::thread reopenThread_;
  bool reopenThreadRunning_ = false;
  std::vector<id> deviceNotificationTokens_;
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
