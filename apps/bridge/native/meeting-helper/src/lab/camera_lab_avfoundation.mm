#include "lab/camera_lab.h"

#if defined(__APPLE__)

#include "capture/avfoundation_capture_format.h"

#import <AVFoundation/AVFoundation.h>
#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>

#include <chrono>
#include <memory>
#include <mutex>
#include <utility>
#include <vector>

namespace broadify::meeting {
namespace {

std::string utf8(NSString *value) {
  const char *text = value != nil ? [value UTF8String] : nullptr;
  return text != nullptr ? text : "";
}

// Stable key (uniqueID) of the camera a notification names: the device
// itself or the first video input of a capture session; empty otherwise.
std::string notifiedCameraKey(id object) {
  if ([object isKindOfClass:[AVCaptureDevice class]]) {
    return utf8([(AVCaptureDevice *)object uniqueID]);
  }
  if ([object isKindOfClass:[AVCaptureSession class]]) {
    for (AVCaptureInput *input in [(AVCaptureSession *)object inputs]) {
      if ([input isKindOfClass:[AVCaptureDeviceInput class]]) {
        AVCaptureDevice *device = [(AVCaptureDeviceInput *)input device];
        if ([device hasMediaType:AVMediaTypeVideo]) {
          return utf8(device.uniqueID);
        }
      }
    }
  }
  return "";
}

// The format change runs on the device the backend's running session holds:
// the device format is global to the process, so setting it here changes
// that session in place, through the backend's own selection.
class AvFoundationCameraLabProbes final : public CameraLabProbes {
 public:
  ~AvFoundationCameraLabProbes() override { stopWatching(); }

  bool canChangeFormatInPlace() const override { return true; }

  std::future<CameraLabFormatChange> changeFormatInPlace(const CameraInfo &camera,
                                                         CameraLabMode mode) override {
    const std::string stableKey = camera.stableKey;
    const int cameraIndex = camera.cameraIndex;
    return std::async(std::launch::async, [stableKey, cameraIndex,
                                           mode]() -> CameraLabFormatChange {
      @autoreleasepool {
        CameraLabFormatChange change;
        NSString *uniqueId = [NSString stringWithUTF8String:stableKey.c_str()];
        AVCaptureDevice *device =
            uniqueId != nil ? [AVCaptureDevice deviceWithUniqueID:uniqueId] : nil;
        if (device == nil) {
          change.failure = "device_not_found";
          return change;
        }
        const auto calledAt = std::chrono::steady_clock::now();
        const AppliedCaptureFormat applied =
            applyCaptureFormat(device, cameraIndex, mode.width, mode.height, mode.fps);
        change.callMs = static_cast<int64_t>(
            std::chrono::duration_cast<std::chrono::milliseconds>(
                std::chrono::steady_clock::now() - calledAt)
                .count());
        const ActiveCaptureFormat active = readActiveCaptureFormat(device);
        change.applied = applied.applied;
        change.match = captureFormatMatchName(applied.selection.match);
        change.width = active.width;
        change.height = active.height;
        change.fps = active.fps;
        change.failure = applied.applied || !applied.failure.empty() ? applied.failure
                                                                      : "no_matching_format";
        return change;
      }
    });
  }

  // Sleep, wake, screen sleep, lock and session switch from the workspace,
  // runtime errors, interruptions and start/stop of every capture session,
  // and video devices coming and going. Registered on the main thread, whose
  // run loop delivers the workspace and distributed notifications.
  bool startWatching(NotificationSink sink) override {
    stopWatching();
    const auto shared = std::make_shared<NotificationSink>(std::move(sink));
    void (^registerAll)(void) = ^{
      NSNotificationCenter *workspace = [[NSWorkspace sharedWorkspace] notificationCenter];
      observe(workspace, NSWorkspaceWillSleepNotification, "will_sleep", shared);
      observe(workspace, NSWorkspaceDidWakeNotification, "did_wake", shared);
      observe(workspace, NSWorkspaceScreensDidSleepNotification, "screens_did_sleep", shared);
      observe(workspace, NSWorkspaceScreensDidWakeNotification, "screens_did_wake", shared);
      observe(workspace, NSWorkspaceSessionDidResignActiveNotification, "session_resigned",
              shared);
      observe(workspace, NSWorkspaceSessionDidBecomeActiveNotification, "session_active",
              shared);
      NSNotificationCenter *distributed = [NSDistributedNotificationCenter defaultCenter];
      observe(distributed, @"com.apple.screenIsLocked", "screen_locked", shared);
      observe(distributed, @"com.apple.screenIsUnlocked", "screen_unlocked", shared);
      NSNotificationCenter *capture = [NSNotificationCenter defaultCenter];
      observe(capture, AVCaptureSessionRuntimeErrorNotification, "session_runtime_error",
              shared);
      observe(capture, AVCaptureSessionWasInterruptedNotification, "session_interrupted",
              shared);
      observe(capture, AVCaptureSessionInterruptionEndedNotification,
              "session_interruption_ended", shared);
      observe(capture, AVCaptureSessionDidStartRunningNotification, "session_started", shared);
      observe(capture, AVCaptureSessionDidStopRunningNotification, "session_stopped", shared);
      observe(capture, AVCaptureDeviceWasConnectedNotification, "device_connected", shared);
      observe(capture, AVCaptureDeviceWasDisconnectedNotification, "device_disconnected",
              shared);
    };
    if ([NSThread isMainThread]) {
      registerAll();
    } else {
      dispatch_sync(dispatch_get_main_queue(), registerAll);
    }
    return true;
  }

  void stopWatching() override {
    std::vector<std::pair<NSNotificationCenter *, id>> tokens;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      tokens.swap(tokens_);
    }
    for (const auto &[center, token] : tokens) {
      [center removeObserver:token];
    }
  }

 private:
  void observe(NSNotificationCenter *center, NSNotificationName name, const char *label,
               const std::shared_ptr<NotificationSink> &sink) {
    const std::shared_ptr<NotificationSink> target = sink;
    id token = [center addObserverForName:name
                                   object:nil
                                    queue:nil
                               usingBlock:^(NSNotification *note) {
                                 id object = note.object;
                                 // Microphones connect and disconnect too.
                                 if ([object isKindOfClass:[AVCaptureDevice class]] &&
                                     ![(AVCaptureDevice *)object hasMediaType:AVMediaTypeVideo]) {
                                   return;
                                 }
                                 NSError *error = note.userInfo[AVCaptureSessionErrorKey];
                                 const std::string detail =
                                     [error isKindOfClass:[NSError class]]
                                         ? utf8(error.localizedDescription)
                                         : "";
                                 (*target)(label, notifiedCameraKey(object), detail);
                               }];
    std::lock_guard<std::mutex> lock(mutex_);
    tokens_.emplace_back(center, token);
  }

  std::mutex mutex_;
  std::vector<std::pair<NSNotificationCenter *, id>> tokens_;
};

}  // namespace

std::unique_ptr<CameraLabProbes> createCameraLabProbes() {
  return std::make_unique<AvFoundationCameraLabProbes>();
}

}  // namespace broadify::meeting

#endif
