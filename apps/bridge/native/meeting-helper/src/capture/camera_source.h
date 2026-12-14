#pragma once

#include "capture/camera_session_ledger.h"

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

// One open camera stream for state.get (`cameras_open`): which camera, how
// many frames it delivered and how old its newest frame is (-1 before the
// first). `pending` marks a stream that is opening beside the running program
// camera (warm switch, reopen) and has not been committed yet.
struct CameraStreamStatus {
  int cameraIndex = -1;
  std::string stableKey;
  uint64_t frames = 0;
  int64_t lastFrameAgeMs = -1;
  bool pending = false;
  // Capture time (VideoFrame::timestampNs) of the newest frame, 0 before the
  // first: the program loop's stall watch. Not in the JSON.
  uint64_t latestFrameNs = 0;
  // The capture session behind this stream: an id unique per open (0: the
  // backend does not report its sessions) and when its stream started in the
  // planned format (macOS: startRunning and the format re-apply returned). A
  // session whose start has not returned yet reports the time of the read,
  // up to kCameraSessionStartBudget after its open
  // (cameraStartupGraceStart). The stall watch gives every new session its
  // startup grace from there (camera_startup_grace.h). Not in the JSON.
  uint64_t sessionId = 0;
  std::chrono::steady_clock::time_point sessionStartedAt{};
};

// A camera as a caller names it: its device (the stable key listCameras
// reports) and the list index that travels along (the position the camera
// had in the list the caller read). A backend that keys its sessions by
// device (macOS, the test camera) goes by the key and takes the index only
// when the key is empty; a backend that keys them by list position (Windows
// until its package, the stub) goes by the index.
struct CameraRef {
  std::string stableKey;
  int cameraIndex = -1;

  // Names a camera at all.
  bool valid() const { return !stableKey.empty() || cameraIndex >= 0; }
};

// Whether two references name the same camera: by device when both carry a
// stable key, else by list index.
inline bool sameCamera(const CameraRef &a, const CameraRef &b) {
  if (!a.stableKey.empty() && !b.stableKey.empty()) {
    return a.stableKey == b.stableKey;
  }
  return a.cameraIndex >= 0 && a.cameraIndex == b.cameraIndex;
}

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
  // Microphone (auto-director) authorization as the backend sees it:
  // "authorized" | "denied" | "restricted" | "not_determined" |
  // "prompt_requested" | "unsupported". Never blocks on the prompt.
  virtual std::string microphonePermissionStatus() const { return "unsupported"; }
  // Pair the open cameras' microphones only while the auto-director needs
  // their levels; a backend without audio capture ignores it.
  virtual void setAudioLevelsEnabled(bool enabled) { (void)enabled; }

  // --- Verifiable active camera (state.get) --------------------------------
  // Stable key (device id) of the program camera, empty while none runs.
  virtual std::string activeCameraStableKey() const { return ""; }
  // Every open (and pending) camera stream with its frame counters; empty on
  // backends that do not report per-camera streams.
  virtual std::vector<CameraStreamStatus> openCameraStatus() const { return {}; }
  // Stable keys of the cameras an open is pending for (a reopen job waits or
  // runs, a control call opens them): the program loop's stall watch does not
  // count them meanwhile. Empty on backends without reopen jobs.
  virtual std::vector<std::string> pendingCameraOpens() const { return {}; }
  // The open camera a warm switch waits for (camera_warm_switch.h): the
  // program moves to it on its next frame; -1 when no switch is pending
  // (and on backends without a warm switch).
  virtual int pendingProgramCameraIndex() const { return -1; }
  // Gives a pending warm switch up for an explicit program choice that
  // opens nothing (camera.select or camera.start of the camera on air): the
  // program stays, and the awaited camera's first frame no longer moves it.
  // Emits camera_program_switch_cancelled. A start, a set, a re-plan, a
  // program select, an auto-director cut and a stop end a pending switch in
  // the backend itself, with the same event. False when none was pending.
  virtual bool cancelPendingProgramSwitch() { return false; }

  // --- Cameras by device (camera cleanup plan, rule R6) ----------------------
  // The calls above name a camera by its list index; these name it by a
  // CameraRef. The control server and the program loop use these only. The
  // defaults go by the index, so a backend that keys its sessions by list
  // position behaves as before; a backend that keys them by device overrides
  // them and resolves an index-only reference once, at its entry.

  // The program camera and the camera a pending warm switch waits for, each
  // read in one step; an empty reference when there is none. A backend that
  // does not name its devices leaves the stable key empty.
  virtual CameraRef programCamera() const {
    return CameraRef{activeCameraStableKey(), activeCameraIndex()};
  }
  virtual CameraRef pendingProgramCamera() const {
    return CameraRef{"", pendingProgramCameraIndex()};
  }
  virtual bool selectCameraDevice(const CameraRef &camera) {
    return selectCamera(camera.cameraIndex);
  }
  virtual bool startCameraDevice(const CameraRef &camera, uint32_t width, uint32_t height,
                                 uint32_t fps) {
    return start(camera.cameraIndex, width, height, fps);
  }
  // The first camera becomes the program when no camera runs.
  virtual bool startCameraDeviceSet(const std::vector<CameraRef> &cameras, uint32_t width,
                                    uint32_t height, uint32_t fps) {
    std::vector<int> indices;
    indices.reserve(cameras.size());
    for (const CameraRef &camera : cameras) {
      indices.push_back(camera.cameraIndex);
    }
    return startSet(indices, width, height, fps);
  }
  virtual bool setProgramCameraDevice(const CameraRef &camera) {
    return setProgramCamera(camera.cameraIndex);
  }
  virtual bool copyLatestFrameFromDevice(const CameraRef &camera, uint64_t lastTimestampNs,
                                         VideoFrame &frame) {
    return copyLatestFrameFrom(camera.cameraIndex, lastTimestampNs, frame);
  }
  virtual bool recoverCameraDevice(const CameraRef &camera, uint32_t width, uint32_t height,
                                   uint32_t fps) {
    return recoverCamera(camera.cameraIndex, width, height, fps);
  }

  // --- Opens beside control (camera cleanup plan, rule R9) -------------------
  // Whether a call that opens cameras (a start, a set) may run on another
  // thread while the control thread keeps cutting, reading the status and
  // stopping: the backend holds no lock while it opens, and a stop beside an
  // open ends that open. The control server then runs such a call as a job
  // and answers at once (camera_open_jobs.h). False: every call stays on the
  // control thread, as before (Windows until its package, the stub).
  virtual bool opensBesideControl() const { return false; }
  // Counts the program choices that do not open anything: a cut to an open
  // camera (setProgramCameraDevice, also the auto-director's), a select of
  // one. 0 on a backend that does not count them.
  virtual uint64_t programChoiceCount() const { return 0; }
  // startCameraDevice for a caller that was asked earlier, when the count
  // was `programChoices`: the camera takes the program only when no program
  // choice was made since; else it opens (or stays open) as a standby and
  // the program stays where that choice put it. The last choice wins,
  // although the open it was made beside finishes later. Success either way.
  virtual bool startCameraDeviceAsOf(const CameraRef &camera, uint32_t width, uint32_t height,
                                     uint32_t fps, uint64_t programChoices) {
    (void)programChoices;
    return startCameraDevice(camera, width, height, fps);
  }

  // --- Recovery -------------------------------------------------------------
  // Reopen ONE camera by its stable identity after a stall, a runtime error
  // or a device disconnect: asynchronously with backoff where the backend has
  // it. The default routes the program camera to reopen() (Windows: its
  // existing capture-management reopen) and refuses any other camera.
  virtual bool recoverCamera(int cameraIndex, uint32_t width, uint32_t height,
                             uint32_t fps) {
    if (cameraIndex < 0 || cameraIndex != activeCameraIndex()) {
      return false;
    }
    return reopen(width, height, fps);
  }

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

  // --- Continuity (state.get continuity.camera_sessions) --------------------
  // Capture sessions per device since the helper started.
  std::map<std::string, CameraSessionCounts> cameraSessions() const {
    return sessionLedger_.snapshot();
  }

 protected:
  // A backend calls these when it takes hold of a capture session for a
  // device and when it lets the session go (camera_session_ledger.h).
  void noteCameraSessionOpened(const std::string &stableKey) {
    sessionLedger_.noteOpened(stableKey);
  }
  void noteCameraSessionClosed(const std::string &stableKey) {
    sessionLedger_.noteClosed(stableKey);
  }
  // The ledger itself, for a backend whose sessions are counted by the
  // shared camera set logic (camera_set_controller.h).
  CameraSessionLedger &sessionLedger() { return sessionLedger_; }

 private:
  CameraSessionLedger sessionLedger_;
};

std::unique_ptr<CameraSource> createCameraSource();
std::string camerasToJson(const std::vector<CameraInfo> &cameras);
std::string cameraToJson(const CameraInfo &camera);
// The camera_format value of state.get: the object, or null.
std::string cameraCaptureFormatToJson(
    const std::optional<CameraCaptureFormat> &format);
// The cameras_open value of state.get: a JSON array, [] when none is open.
std::string cameraStreamStatusToJson(const std::vector<CameraStreamStatus> &streams);

}  // namespace broadify::meeting
