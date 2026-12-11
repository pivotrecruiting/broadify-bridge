#pragma once

#include "capture/camera_source.h"

#include <chrono>
#include <cstdint>
#include <functional>
#include <future>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace broadify::meeting {

// Camera lab (--camera-lab): a guided session without the bridge that opens
// the real cameras through the platform CameraSource and prints what a code
// review cannot answer as JSON lines. CameraLab holds the measuring and
// reporting; the device access beyond CameraSource sits behind
// CameraLabProbes, so ctest runs the lab on the synthetic camera.

// Size and rate a camera is opened at or changed to.
struct CameraLabMode {
  uint32_t width = 0;
  uint32_t height = 0;
  uint32_t fps = 0;
};

// The changes applied to a running session, in this order: other frame
// durations at 1080p, then 1080p to 4K and back.
std::vector<CameraLabMode> defaultCameraLabFormatChanges();

// A format change on a running session as the device took it (macOS).
struct CameraLabFormatChange {
  bool applied = false;
  // How the device format was chosen (captureFormatMatchName).
  std::string match;
  // What the device reports as active afterwards.
  uint32_t width = 0;
  uint32_t height = 0;
  double fps = 0.0;
  // How long the call that set the format took.
  int64_t callMs = 0;
  std::string failure;
};

// A second reader opened on a device that already streams (Windows).
// HRESULTs as unsigned values, 0 = S_OK; readHr stays 0 when no read ran.
struct CameraLabSecondReader {
  uint32_t sourceHr = 0;
  uint32_t readerHr = 0;
  uint32_t readHr = 0;
  // From the open to the second reader's first frame; -1 without one.
  int64_t firstFrameMs = -1;
};

// Device access the lab needs beyond CameraSource; each platform has only
// part of it. The calls return futures so the lab keeps reading frames while
// the device works.
class CameraLabProbes {
 public:
  // Notification name, stable key of the camera it names (empty for a
  // system notification) and a free-text detail; called on any thread.
  using NotificationSink = std::function<void(
      const std::string &name, const std::string &stableKey, const std::string &detail)>;

  virtual ~CameraLabProbes() = default;

  // Sets format and frame duration of a device whose session runs, the way
  // the backend sets them when it opens one.
  virtual bool canChangeFormatInPlace() const { return false; }
  virtual std::future<CameraLabFormatChange> changeFormatInPlace(const CameraInfo &camera,
                                                                 CameraLabMode mode);
  // Opens a second reader on a device whose session runs and reads one frame.
  virtual bool canOpenSecondReader() const { return false; }
  virtual std::future<CameraLabSecondReader> openSecondReader(
      const CameraInfo &camera, std::chrono::milliseconds firstFrameTimeout);
  // Reports system and capture notifications (sleep, wake, lock, session
  // errors, device connects) until stopWatching(); false when it watches
  // nothing on this platform.
  virtual bool startWatching(NotificationSink sink) {
    (void)sink;
    return false;
  }
  virtual void stopWatching() {}
};

// AVFoundation on macOS, Media Foundation on Windows, nothing elsewhere.
std::unique_ptr<CameraLabProbes> createCameraLabProbes();

// Clock, output and the person at the keyboard; injectable for tests.
struct CameraLabIo {
  std::function<std::chrono::steady_clock::time_point()> now;
  std::function<void(std::chrono::milliseconds)> sleep;
  // One JSON line of the result.
  std::function<void(const std::string &)> emit;
  // Shows `prompt`; the future holds the typed line, nullopt at end of input.
  std::function<std::future<std::optional<std::string>>(const std::string &prompt)> ask;
};

// One frame as the lab saw it: capture time (steady clock) and size.
struct CameraLabFrame {
  uint64_t ns = 0;
  uint32_t width = 0;
  uint32_t height = 0;
};

// Longest time between two consecutive frames whose later frame arrived in
// (afterNs, untilNs], in ms; -1 when no such pair exists.
int64_t longestFrameGapMs(const std::vector<CameraLabFrame> &frames, uint64_t afterNs,
                          uint64_t untilNs);

// How a device list changed: same keys in the same order, keys at another
// position, new keys and missing keys.
struct CameraListChange {
  struct Move {
    std::string stableKey;
    int from = -1;
    int to = -1;
  };
  bool sameOrder = true;
  std::vector<Move> moved;
  std::vector<std::string> added;
  std::vector<std::string> removed;
};
CameraListChange compareCameraLists(const std::vector<CameraInfo> &before,
                                    const std::vector<CameraInfo> &after);

// "virtual" | "continuity" | "builtin" | "external", from the backend's hints.
std::string cameraKind(const CameraInfo &camera);

class CameraLab {
 public:
  CameraLab(CameraSource &camera, CameraLabProbes &probes, CameraLabIo io, CameraLabMode mode,
            std::vector<CameraLabMode> formatChanges = defaultCameraLabFormatChanges());

  // The guided session: device list (again after each change by hand and
  // once more before the measurements), time to the first frame per camera,
  // format changes on a running session, a second reader, then every camera
  // open while the person sleeps, wakes or locks the computer. Cameras are
  // opened by stable key. 0 when it ran to the end, 2 when the start was not
  // confirmed (nothing was opened).
  int run();

 private:
  using TimePoint = std::chrono::steady_clock::time_point;

  // One open of the camera at the lab's mode and the wait for its first frame.
  struct Opened {
    // The listed entry the camera was opened under (its position now); the
    // probes get this one, not the measured list's.
    CameraInfo camera;
    bool opened = false;
    int64_t openMs = -1;
    int64_t firstFrameMs = -1;
    std::optional<CameraLabFrame> first;
    std::string error;
  };

  std::vector<CameraInfo> listDevices();
  void measureFirstFrames(const std::vector<CameraInfo> &cameras);
  void measureFormatChanges(const std::vector<CameraInfo> &cameras);
  void probeSecondReaders(const std::vector<CameraInfo> &cameras);
  void observe(const std::vector<CameraInfo> &measured);

  // Opens the camera by its stable key; a key that is no longer listed or
  // another device that streams is an error.
  Opened open(const CameraInfo &camera);
  // Appends the program camera's new frames until `until`, or earlier once
  // `done` returns true.
  void recordFrames(std::vector<CameraLabFrame> &frames, uint64_t &lastNs, TimePoint until,
                    const std::function<bool()> &done = {});
  // Capture time of the newest frame per open camera, by stable key.
  std::map<std::string, uint64_t> latestFrameTimes(const std::vector<CameraInfo> &cameras);

  CameraSource &camera_;
  CameraLabProbes &probes_;
  CameraLabIo io_;
  CameraLabMode mode_;
  std::vector<CameraLabMode> formatChanges_;
  VideoFrame scratch_;
  // Newest frame seen per camera where the backend reports no per-camera
  // status (Windows): read through copyLatestFrameFrom.
  std::map<std::string, uint64_t> copiedFrameNs_;
};

}  // namespace broadify::meeting
