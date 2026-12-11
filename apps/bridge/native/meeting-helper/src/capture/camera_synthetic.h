#pragma once

#include "capture/camera_source.h"

#include <array>
#include <chrono>
#include <cstdint>
#include <functional>
#include <map>
#include <mutex>
#include <optional>
#include <string>
#include <vector>

namespace broadify::meeting {

// One device of the synthetic camera list and its script. The script fields
// can be changed at any time (updateDevice, or the fault RPC of the helper
// started with --synthetic-cameras).
struct SyntheticCameraDevice {
  std::string stableKey;
  std::string label;
  // Every frame of this device is filled with this colour (opaque).
  std::array<uint8_t, 3> color{128, 128, 128};
  // uhd_fps of the camera list (unset = backend without 4K discovery).
  std::optional<std::vector<uint32_t>> uhdFps;
  bool hasUhdMode = false;
  // What the device reports as its active format while it is the program
  // camera (a device that runs another mode than asked for). Unset: the
  // requested size and rate, match "exact".
  std::optional<CameraCaptureFormat> activeFormat;
  // Frames arrive at the requested rate while true; false is a stall (no
  // frame and no error). A device missing from the list delivers nothing.
  bool delivering = true;
  // Every open of this device takes this long (slow open).
  std::chrono::milliseconds openDelay{0};
  // Slow start: every session of this device delivers its first frame this
  // long after its open (a camera that needs seconds after each stream
  // start), then pauses once for `startupGap` before frames come at the
  // requested rate (a camera whose first seconds are irregular).
  std::chrono::milliseconds firstFrameDelay{0};
  std::chrono::milliseconds startupGap{0};
  // Failed open: every open fails, or only the opens at one of these widths
  // (a mode the device refuses).
  bool openFails = false;
  std::vector<uint32_t> openFailsAtWidths;
};

// What the control server and the program loop did with the synthetic camera.
struct SyntheticCameraCounters {
  int listCalls = 0;
  int startCalls = 0;
  int startSetCalls = 0;
  int reopenCalls = 0;
  int recoverCalls = 0;
  int programSelectCalls = 0;
  // camera_index of every start(), in call order.
  std::vector<int> startedIndices;
  std::vector<int> lastStartSetIndices;
  int lastProgramSelectIndex = -1;
  // Size of the last open attempt (start, startSet, reopen, recoverCamera).
  uint32_t lastOpenWidth = 0;
  uint32_t lastOpenHeight = 0;
  uint32_t lastOpenFps = 0;
  // Sessions opened and closed, by device stable key: the session ledger of
  // CameraSource (cameraSessions), devices without one left out.
  std::map<std::string, int> opens;
  std::map<std::string, int> closes;
};

// Scriptable CameraSource without devices: the test camera of ctest and of
// the helper's --synthetic-cameras mode. It follows the macOS backend's rules
// (camera_avfoundation.mm) through the same pure planners: sessions keyed by
// the camera index they were opened under, the additive set
// (planCameraSet/resolveProgramIndexAfterSet), the warm program switch
// (decideWarmStart), reopen() as a set at the new size, and a failed set
// that closes the cameras it was asked to drop. Every session has an id and
// an open time (CameraStreamStatus::sessionId), as on macOS. A warm switch
// refuses a device whose first frame comes later than the switch waits
// (kWarmStartFirstFrameTimeout) and closes its session, without the wait.
// What it does not model: asynchronous reopen jobs, their first-frame wait
// and back-off (recoverCamera reopens at once and commits the session before
// its first frame), sessions that are still starting (no `pending` stream),
// the 20 s start timeout, microphones, and every Media Foundation rule.
class SyntheticCameraSource : public CameraSource {
 public:
  using Clock = std::function<std::chrono::steady_clock::time_point()>;

  // Two delivering cameras: the helper's --synthetic-cameras list.
  static std::vector<SyntheticCameraDevice> defaultDevices();

  // `clock` drives frame times and ages (default: steady_clock::now). Slow
  // opens always wait in real time.
  explicit SyntheticCameraSource(
      std::vector<SyntheticCameraDevice> devices = defaultDevices(),
      Clock clock = {});

  // --- Script ---------------------------------------------------------------
  // Lists these devices in this order (camera index = position): a reorder,
  // an unplug (key left out) or a hot-plug (new key, default script).
  void setDeviceOrder(const std::vector<std::string> &stableKeys);
  // Changes the script of one known device; false for an unknown key.
  bool updateDevice(const std::string &stableKey,
                    const std::function<void(SyntheticCameraDevice &)> &change);
  void setMicrophonePermission(const std::string &status);

  // --- Observation ----------------------------------------------------------
  SyntheticCameraCounters counters() const;
  bool audioLevelsEnabled() const;

  // camera.synthetic.fault: optional `devices` (the new list order, see
  // setDeviceOrder) and, for `stable_key`, any of `delivering`,
  // `open_delay_ms`, `open_fails`, `first_frame_delay_ms` and
  // `startup_gap_ms`. Returns the result object (every known device with its
  // script and open/close counts), or sets `error`.
  std::string applyFaultRequest(const std::string &request, std::string &error);

  // --- CameraSource ----------------------------------------------------------
  std::vector<CameraInfo> listCameras() override;
  bool selectCamera(int cameraIndex) override;
  bool start(int cameraIndex, uint32_t width, uint32_t height, uint32_t fps) override;
  bool startSet(const std::vector<int> &cameraIndices, uint32_t width,
                uint32_t height, uint32_t fps) override;
  bool reopen(uint32_t width, uint32_t height, uint32_t fps) override;
  bool recoverCamera(int cameraIndex, uint32_t width, uint32_t height,
                     uint32_t fps) override;
  void stop() override;
  bool isRunning() const override;
  int activeCameraIndex() const override;
  std::vector<int> activeCameraSet() const override;
  bool setProgramCamera(int cameraIndex) override;
  bool copyLatestFrame(VideoFrame &frame) override;
  bool copyLatestFrameIfNew(uint64_t lastTimestampNs, VideoFrame &frame) override;
  bool copyLatestFrameFrom(int cameraIndex, uint64_t lastTimestampNs,
                           VideoFrame &frame) override;
  std::string lastError() const override;
  std::string stickyLastError() const override;
  uint64_t stickyLastErrorAtMs() const override;
  std::optional<CameraCaptureFormat> programCaptureFormat() const override;
  std::string cameraPermissionStatus() const override;
  std::string requestCameraPermission() override;
  std::string microphonePermissionStatus() const override;
  void setAudioLevelsEnabled(bool enabled) override;
  std::string activeCameraStableKey() const override;
  std::vector<CameraStreamStatus> openCameraStatus() const override;

 private:
  using TimePoint = std::chrono::steady_clock::time_point;

  // One open session: the device it holds and what it delivered.
  struct Stream {
    std::string stableKey;
    uint64_t sessionId = 0;
    TimePoint openedAt{};
    uint32_t width = 0;
    uint32_t height = 0;
    uint32_t fps = 0;
    uint64_t frames = 0;
    TimePoint lastFrameAt{};
    TimePoint nextFrameAt{};
    std::vector<uint8_t> picture;
  };

  TimePoint now() const;
  bool applySet(const std::vector<int> &cameraIndices, uint32_t width,
                uint32_t height, uint32_t fps);
  // Opens a session of the device at `cameraIndex` beside the running ones
  // and makes it the program camera; `awaitFirstFrame` refuses a device that
  // delivers nothing (the macOS first-frame wait, without the wait).
  bool openAndTakeProgram(int cameraIndex, uint32_t width, uint32_t height,
                          uint32_t fps, bool awaitFirstFrame);
  const SyntheticCameraDevice *listedDeviceLocked(int cameraIndex) const;
  bool deliversLocked(const std::string &stableKey) const;
  // Applies `change` to the script with every stream advanced to now; a
  // device that starts delivering again sends its next frame at once.
  void changeScriptLocked(const std::function<void()> &change);
  void advanceLocked(Stream &stream, TimePoint at) const;
  // Opens a session or returns nullopt with lastError_ set.
  std::optional<Stream> openStreamLocked(const std::string &stableKey,
                                         uint32_t width, uint32_t height,
                                         uint32_t fps, TimePoint at);
  void closeStreamLocked(const Stream &stream);
  std::chrono::milliseconds openDelayLocked(const std::vector<int> &cameraIndices) const;
  bool copyFrameLocked(int cameraIndex, uint64_t lastTimestampNs, VideoFrame &frame);
  void setStickyErrorLocked();
  std::string devicesJsonLocked() const;

  mutable std::mutex mutex_;
  Clock clock_;
  // Every device ever known, by stable key; `order_` holds the listed ones.
  std::map<std::string, SyntheticCameraDevice> devices_;
  std::vector<std::string> order_;
  // Open sessions keyed by the camera index they were opened under (as in
  // both platform backends); advanced on read.
  mutable std::map<int, Stream> streams_;
  int programIndex_ = 0;
  bool running_ = false;
  std::string lastError_;
  std::string stickyError_;
  uint64_t stickyErrorAtMs_ = 0;
  std::string microphoneStatus_ = "authorized";
  bool audioLevelsEnabled_ = false;
  uint64_t nextSessionId_ = 0;
  SyntheticCameraCounters counters_;
};

}  // namespace broadify::meeting
