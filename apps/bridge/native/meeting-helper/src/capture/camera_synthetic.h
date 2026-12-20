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
  // Level (0..1) of its paired microphone while the auto-director listens
  // (setAudioLevelsEnabled); from the open on, also before the first frame.
  float audioLevel = 0.0f;
};

// What the control server and the program loop did with the synthetic camera.
struct SyntheticCameraCounters {
  int listCalls = 0;
  int startCalls = 0;
  int startSetCalls = 0;
  int reopenCalls = 0;
  int recoverCalls = 0;
  int programSelectCalls = 0;
  // camera_index of every start(), in call order: the index the caller
  // named, also when it named the camera by its device beside it.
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
// (the shared camera set logic, camera_set_controller.cpp; a replica of it,
// which camera_set_controller_test holds against the real class with the
// same calls) through the same pure planners: sessions, the program camera
// and a pending switch keyed by device (stable key), with the list index
// derived from the newest list it enumerated (a call that names a camera by
// index means the device at that position of that list), the additive set
// (planCameraSet/resolveProgramAfterSet: a set does not move the program off
// a camera that stays open), the warm program switch (decideWarmStart),
// reopen() as a set at the new size, and a set of which no requested camera
// opens, which closes nothing. Every session has an id and
// a start time (CameraStreamStatus::sessionId; its stream runs from the
// open), as on macOS. The warm switch without its wait: a device whose first
// frame comes within kWarmStartFirstFrameTimeout takes the program at once;
// a later one stays open as a standby and takes the program on its first
// frame by the switch's deadline (warmSwitchDeadline: the end of its startup
// grace, not before the 4 s of the call; a pending switch, settled whenever
// the camera is read), and so does an open standby that is still starting.
// Every explicit program choice ends a pending switch (a start, a set, a
// select, a program select, a stop, cancelPendingProgramSwitch). It emits the macOS
// events of the pending switch (camera_program_switch_pending,
// camera_program_switched, camera_first_frame_timeout,
// camera_program_switch_cancelled).
// The auto-director hears the scripted microphone level of the cameras the
// macOS backend reports (cameraHeardByAutoDirector).
// It opens beside control like the macOS backend (rule R9): a slow open waits
// without the lock, so a cut, a status read and a stop are answered while a
// start or a set runs on another thread; a stop beside an open ends that open
// (its session is opened and closed, the call fails); and the last program
// choice wins (startCameraDeviceAsOf, programChoiceCount: a cut made after a
// start was asked for keeps the program and the camera of that start stays a
// standby; a set that ends beside a cut leaves the program where the cut put
// it).
// What it does not model: asynchronous reopen jobs, their first-frame wait
// and back-off (recoverCamera reopens at once and commits the session before
// its first frame), sessions that are still starting (no `pending` stream),
// the wait of a set that drops the camera on air for its successor's first
// frame (the program moves at once), the 20 s start timeout, real
// microphones, and every Media Foundation rule.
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
  // The same calls with the camera named by its device (CameraRef).
  CameraRef programCamera() const override;
  CameraRef pendingProgramCamera() const override;
  bool selectCameraDevice(const CameraRef &camera) override;
  bool startCameraDevice(const CameraRef &camera, uint32_t width, uint32_t height,
                         uint32_t fps) override;
  bool opensBesideControl() const override { return true; }
  uint64_t programChoiceCount() const override;
  bool startCameraDeviceAsOf(const CameraRef &camera, uint32_t width, uint32_t height,
                             uint32_t fps, uint64_t programChoices) override;
  bool startCameraDeviceSet(const std::vector<CameraRef> &cameras, uint32_t width,
                            uint32_t height, uint32_t fps) override;
  bool setProgramCameraDevice(const CameraRef &camera) override;
  bool copyLatestFrameFromDevice(const CameraRef &camera, uint64_t lastTimestampNs,
                                 VideoFrame &frame) override;
  bool recoverCameraDevice(const CameraRef &camera, uint32_t width, uint32_t height,
                           uint32_t fps) override;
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
  int pendingProgramCameraIndex() const override;
  bool cancelPendingProgramSwitch() override;
  std::map<int, float> cameraAudioLevels() const override;

 private:
  using TimePoint = std::chrono::steady_clock::time_point;

  // One open session: the device it holds and what it delivered.
  struct Stream {
    std::string stableKey;
    // The device's list index as of the newest list that held it
    // (refreshListLocked); reported, never a key.
    int cameraIndex = -1;
    uint64_t sessionId = 0;
    TimePoint openedAt{};
    uint32_t width = 0;
    uint32_t height = 0;
    uint32_t fps = 0;
    uint64_t frames = 0;
    std::optional<TimePoint> firstFrameAt;
    TimePoint lastFrameAt{};
    TimePoint nextFrameAt{};
    std::vector<uint8_t> picture;
  };

  // A warm switch that waits for a frame of one session: the program moves
  // to the device `stableKey` with the session's next frame after it had
  // `framesBefore`, if that frame comes by `until` (warmSwitchDeadline as of
  // the moment the switch was asked for).
  struct PendingProgram {
    std::string stableKey;
    uint64_t sessionId = 0;
    uint64_t framesBefore = 0;
    TimePoint until{};
  };

  TimePoint now() const;
  // Takes the device list as it is now as the list every index refers to:
  // the list index of each open stream and of the program camera follows it
  // (CameraSetController::refreshListLocked).
  void refreshListLocked() const;
  // The listed device a reference names: by its key, or, without one, the
  // device at that index of the list as it is now. Empty when not listed.
  std::string resolveListedLocked(const CameraRef &camera) const;
  int listIndexLocked(const std::string &stableKey) const;
  // The open stream a reference names: by its device, or, without a key, the
  // device at that index of the newest list enumerated.
  Stream *streamLocked(const CameraRef &camera) const;
  void setProgramLocked(const Stream &stream) const;
  bool selectListedLocked(const std::string &stableKey);
  // `programChoices`: the count of program choices when the start was asked
  // for (CameraSetController::startListedCamera).
  bool startListed(const std::string &stableKey, uint32_t width, uint32_t height,
                   uint32_t fps, uint64_t programChoices);
  // `requested`: the listed devices of the request, in its order; `missing`:
  // the error of a requested camera that is not listed.
  bool applySet(const std::vector<std::string> &requested, const std::string &missing,
                uint32_t width, uint32_t height, uint32_t fps);
  // Opens a session of the device beside the running ones and makes it the
  // program camera. With `awaitFirstFrame` only a device that delivers
  // within the switch's wait takes the program at once; any other stays open
  // and the switch waits for its first frame.
  bool openAndTakeProgram(const std::string &stableKey, uint32_t width, uint32_t height,
                          uint32_t fps, bool awaitFirstFrame, uint64_t programChoices);
  // A stop beside a slow open (`generation` is from before its wait): the
  // sessions of `stableKeys` that the open would have left are opened and
  // closed at once, and the call fails as on macOS.
  bool stoppedBesideOpenLocked(uint64_t generation, const std::vector<std::string> &stableKeys,
                               uint32_t width, uint32_t height, uint32_t fps);
  // The program moves to the open `stream` on its next frame (a pending
  // switch).
  void awaitProgramLocked(const Stream &stream);
  // Settles a pending switch as of `at`: the program moves on the awaited
  // frame; a session that went away or no frame by its end gives it up.
  void settlePendingProgramLocked(TimePoint at) const;
  // Ends a pending switch for an explicit program choice
  // (camera_program_switch_cancelled); nothing when none is pending.
  void cancelPendingProgramLocked();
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
  std::chrono::milliseconds openDelayLocked(const std::vector<std::string> &stableKeys) const;
  bool copyFrameLocked(Stream *stream, uint64_t lastTimestampNs, VideoFrame &frame);
  void setStickyErrorLocked();
  std::string devicesJsonLocked() const;

  mutable std::mutex mutex_;
  Clock clock_;
  // Every device ever known, by stable key; `order_` holds the listed ones.
  std::map<std::string, SyntheticCameraDevice> devices_;
  std::vector<std::string> order_;
  // The device list as last enumerated: what an index names.
  mutable std::vector<std::string> listed_;
  // Open sessions keyed by device (stable key), as in the shared camera set
  // logic; advanced on read.
  mutable std::map<std::string, Stream> streams_;
  // The program camera by device; a pending switch moves it when the camera
  // is read. Empty while nothing runs.
  mutable std::string programKey_;
  // The camera a start without a camera opens: the program camera, or the
  // one selectCamera recorded while nothing ran.
  mutable std::string selectedKey_;
  // List index of that camera as of the newest list that held it.
  mutable int programIndex_ = 0;
  mutable std::optional<PendingProgram> pendingProgram_;
  // The program choices that open nothing, counted (programChoiceCount).
  uint64_t programChoices_ = 0;
  // Bumped by stop(): a slow open from before gives up.
  uint64_t stopGeneration_ = 0;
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
