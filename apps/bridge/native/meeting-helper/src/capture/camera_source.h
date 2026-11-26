#pragma once

#include <cstdint>
#include <chrono>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <thread>
#include <vector>

namespace broadify::meeting {

struct CameraInfo {
  int cameraIndex = 0;
  std::string label;
  std::string cameraId;
  std::string displayName;
  std::string stableKey;
  std::string backend;
  std::string deviceName;
  bool builtinCandidate = false;
  bool virtualCandidate = false;
  bool continuityCandidate = false;
  bool available = true;
  bool active = false;
  // Program frame rates the camera delivers in 4K (cameraUhdFrameRates),
  // ascending; empty = no 4K mode. Unset on backends that do not read the
  // device formats (Windows, stub): `uhd_fps` is then left out of the JSON.
  std::optional<std::vector<uint32_t>> uhdFps;
  // Any mode of at least 3840x2160, at any rate (cameraHasUhdMode); only for
  // the capture plan's reason, not in the JSON.
  bool hasUhdMode = false;
};

// Capture format of the program camera: what the device reports as active
// once it runs, next to the rate that was requested (the program's) and how
// the format was chosen (captureFormatMatchName). A camera below the program
// rate has each of its frames shown more than once.
// How the program draws that picture (ADR-0010 addendum 2026-11-26): what
// the capture plan asked for, the rotation applied before keyer and
// compositor, the fit and the resulting factor. Filled by the control server
// for state.get; the backends leave it empty.
struct CameraCaptureDraw {
  uint32_t requestedWidth = 0;
  uint32_t requestedHeight = 0;
  uint32_t rotation = 0;
  // "cover" | "contain" | "height_fit" (cameraFitName).
  std::string fit = "cover";
  // Program pixels per camera pixel of the drawn (turned) picture, without
  // the speaker layout, 3 decimals.
  double scaleFactor = 1.0;
  // scaleFactor > kCameraUpscaleThreshold.
  bool upscaled = false;
  // cameraUpscaleReasonName, empty (null) unless upscaled.
  std::string upscaleReason;
};

struct CameraCaptureFormat {
  uint32_t width = 0;
  uint32_t height = 0;
  double fps = 0.0;
  uint32_t requestedFps = 0;
  std::string match;
  std::optional<CameraCaptureDraw> draw;
};

struct VideoFrame {
  uint32_t width = 0;
  uint32_t height = 0;
  uint64_t timestampNs = 0;
  uint64_t captureQpc = 0;
  std::vector<uint8_t> rgba;
};

class CameraSource {
 public:
  virtual ~CameraSource() = default;

  virtual std::vector<CameraInfo> listCameras() = 0;
  virtual bool selectCamera(int cameraIndex) = 0;
  virtual bool selectCameraByStableKey(const std::string &stableKey) {
    const std::vector<CameraInfo> cameras = listCameras();
    for (const CameraInfo &camera : cameras) {
      if (camera.stableKey == stableKey || camera.cameraId == stableKey) {
        return selectCamera(camera.cameraIndex);
      }
    }
    return false;
  }
  virtual bool start(int cameraIndex, uint32_t width, uint32_t height, uint32_t fps) = 0;
  virtual bool startByStableKey(const std::string &stableKey, uint32_t width,
                                uint32_t height, uint32_t fps) {
    const std::vector<CameraInfo> cameras = listCameras();
    for (const CameraInfo &camera : cameras) {
      if (camera.stableKey == stableKey || camera.cameraId == stableKey) {
        return start(camera.cameraIndex, width, height, fps);
      }
    }
    return false;
  }
  virtual bool reopen(uint32_t width, uint32_t height, uint32_t fps) {
    (void)width;
    (void)height;
    (void)fps;
    return false;
  }
  virtual void stop() = 0;
  virtual bool isRunning() const = 0;
  virtual int activeCameraIndex() const = 0;
  virtual bool copyLatestFrame(VideoFrame &frame) = 0;
  virtual bool copyLatestFrameIfNew(uint64_t lastTimestampNs, VideoFrame &frame) {
    if (!copyLatestFrame(frame) || frame.timestampNs == lastTimestampNs) {
      return false;
    }
    return true;
  }
#if defined(_WIN32)
  virtual bool takeLatestFrameIfNew(uint64_t lastTimestampNs, VideoFrame &frame) {
    return copyLatestFrameIfNew(lastTimestampNs, frame);
  }
#endif
  virtual bool waitForFrameOrTimeout(
      uint64_t lastTimestampNs,
      std::chrono::steady_clock::time_point deadline) {
    (void)lastTimestampNs;
    std::this_thread::sleep_until(deadline);
    return false;
  }
  virtual std::string lastError() const = 0;
  // Sticky last capture error for UI surfacing. Unlike lastError(), a camera
  // enumeration (listCameras) must not clear it, so a "camera stopped
  // delivering frames" state stays visible until a successful (re)open or
  // stop. Default: mirror lastError() with no timestamp (backends without a
  // sticky notion, e.g. macOS, keep their current behavior).
  virtual std::string stickyLastError() const { return lastError(); }
  virtual uint64_t stickyLastErrorAtMs() const { return 0; }
  // Capture format of the program camera, or nullopt while no camera runs
  // (and on backends that do not report it). Surfaced as camera_format in
  // state.get.
  virtual std::optional<CameraCaptureFormat> programCaptureFormat() const {
    return std::nullopt;
  }
  virtual std::string cameraPermissionStatus() const = 0;
  virtual std::string requestCameraPermission() = 0;

  // --- Multi-camera (Conference) ---------------------------------------------
  // Open several cameras at once and switch the program feed between them with
  // no device reopen (seamless cut) or read a specific one for picture-in-
  // picture. Backends without multi-camera support fall back to the single
  // active camera via these default implementations, so meeting and the stub
  // keep working unchanged.

  // Opens every listed camera simultaneously; the first becomes the program.
  virtual bool startSet(const std::vector<int> &cameraIndices, uint32_t width,
                        uint32_t height, uint32_t fps) {
    return !cameraIndices.empty() &&
           start(cameraIndices.front(), width, height, fps);
  }

  // The cameras currently open (program + any additional ones).
  virtual std::vector<int> activeCameraSet() const {
    const int index = activeCameraIndex();
    return index >= 0 ? std::vector<int>{index} : std::vector<int>{};
  }

  // Switches which open camera feeds the program (copyLatestFrame). Seamless
  // when the camera is already open; falls back to selectCamera otherwise.
  virtual bool setProgramCamera(int cameraIndex) {
    return selectCamera(cameraIndex);
  }

  // Reads the newest frame of a specific open camera (for PiP/preview).
  virtual bool copyLatestFrameFrom(int cameraIndex, uint64_t lastTimestampNs,
                                   VideoFrame &frame) {
    if (cameraIndex != activeCameraIndex()) {
      return false;
    }
    return copyLatestFrameIfNew(lastTimestampNs, frame);
  }

  // --- Auto-director (V3) ----------------------------------------------------
  // Recent audio level (0..1, smoothed RMS) of each open camera's paired
  // microphone, keyed by camera index. Empty when audio capture is unsupported.
  // The auto-director cuts the program to the loudest speaker.
  virtual std::map<int, float> cameraAudioLevels() const { return {}; }
};

std::unique_ptr<CameraSource> createCameraSource();
std::string camerasToJson(const std::vector<CameraInfo> &cameras);
std::string cameraToJson(const CameraInfo &camera);
// The camera_format value of state.get: the object, or null.
std::string cameraCaptureFormatToJson(
    const std::optional<CameraCaptureFormat> &format);

}  // namespace broadify::meeting
