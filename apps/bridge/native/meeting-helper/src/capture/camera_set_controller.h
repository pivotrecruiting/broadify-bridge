#pragma once

#include "capture/camera_reopen_policy.h"
#include "capture/camera_session_ledger.h"
#include "capture/camera_source.h"
#include "capture/camera_warm_switch.h"

#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <vector>

namespace broadify::meeting {

// One capture session of a camera device as its backend holds it (the
// platform objects of the session). Opaque to the controller, which only
// hands it back to the backend that opened it.
struct CameraDeviceSession {
  virtual ~CameraDeviceSession() = default;
  // Name of the device, for events and error texts. Set by the backend
  // before openSession returns.
  std::string label;
};

// What the controller asks a backend to open: the device by its id, the
// camera index it has in the enumeration of this call (events carry it) and
// the size and rate the capture plan asks for.
struct CameraSessionRequest {
  int cameraIndex = -1;
  std::string cameraId;
  uint32_t width = 0;
  uint32_t height = 0;
  uint32_t fps = 0;
};

// The device side of a camera backend: everything the camera set logic
// (CameraSetController) needs from a platform. A backend decides nothing
// about sets, the program camera, a switch or a reopen.
//
// Threads: the controller calls these from control calls and from its reopen
// worker, never with its lock held, and never two calls for the same session
// at once, except closeSession, which may be called twice for one session
// (stop beside a call that still opens it) and must be harmless then.
class CameraSessionBackend {
 public:
  virtual ~CameraSessionBackend() = default;

  // Access to cameras is granted (may ask the user and block meanwhile). The
  // backend reports the detailed status through
  // CameraSetController::setPermissionStatus.
  virtual bool ensureAccess() = 0;

  // The present camera devices in enumeration order, `active` left false
  // (the controller marks the program camera).
  virtual std::vector<CameraInfo> listDevices() = 0;

  // Creates the capture session of one device, not started and delivering
  // nothing yet. A failure returns nullptr with its reason in `error`.
  virtual std::shared_ptr<CameraDeviceSession> openSession(const CameraSessionRequest &request,
                                                           std::string &error) = 0;

  // The controller registered the session: its start, frames and audio
  // levels are reported under `token` from now on.
  virtual void bindSession(CameraDeviceSession &session, uint64_t token) = 0;

  // Starts every session at once and returns when all of them run in their
  // planned format, each reported with noteSessionStarted, or when
  // kCameraSessionStartBudget has passed (false then; a late session keeps
  // starting and reports its start when it comes). Frames arrive through
  // takeFrameBuffer/publishFrame from the start on.
  virtual bool startSessions(
      const std::vector<std::shared_ptr<CameraDeviceSession>> &sessions) = 0;

  // Ends the session: no frame of it is published after the call returns.
  virtual void closeSession(CameraDeviceSession &session) = 0;
};

// The waits of the controller that a test shortens; the defaults are the
// production values.
struct CameraSetTiming {
  // How long a warm switch's control call waits for the frame that moves the
  // program (camera_warm_switch.h).
  std::chrono::milliseconds warmFirstFrameWait =
      std::chrono::duration_cast<std::chrono::milliseconds>(kWarmStartFirstFrameTimeout);
  // How long a reopen attempt waits for its new session's first frame
  // (camera_reopen_policy.h).
  std::chrono::milliseconds reopenFirstFrameWait =
      std::chrono::duration_cast<std::chrono::milliseconds>(kCameraReopenFirstFrameTimeout);
};

// The helper event of a camera session: {"type":..,"camera_index":..} and
// the reason when there is one.
void emitCameraSessionEvent(const char *type, int cameraIndex, const std::string &reason);

// The camera logic of a backend that can run several capture sessions side
// by side, platform-neutral over CameraSessionBackend: which cameras are
// open, which one is the program, and every way that changes.
//
// - Additive set (camera_set_plan.h): cameras that run as requested stay
//   untouched, missing ones open beside them, a camera whose size or device
//   changed is closed first and opened again, cameras no longer requested
//   close once the new sessions run.
// - Warm program switch (camera_warm_switch.h): a camera that is open and
//   delivering only gets the program pointer; a closed one opens beside the
//   running program camera and takes over on its first frame; a switch
//   without that frame in the call's wait stays pending until its deadline.
// - Reopen jobs (camera_reopen_policy.h): one job per device after a stall,
//   a runtime error or a disconnect, attempted with backoff by one worker
//   thread; a new session is committed on its first frame, and the program
//   follows the device id, not the index.
// - The session ledger counts every session from its registration to its
//   close, and the frame store keeps each session's newest frame.
//
// It mirrors the CameraSource calls of the same names; a backend forwards
// them. All methods are thread-safe.
class CameraSetController {
 public:
  CameraSetController(CameraSessionBackend &backend, CameraSessionLedger &ledger,
                      CameraSetTiming timing = {});
  // Stops (closes every session, joins the reopen worker).
  ~CameraSetController();
  CameraSetController(const CameraSetController &) = delete;
  CameraSetController &operator=(const CameraSetController &) = delete;

  // --- Control calls (CameraSource) -----------------------------------------
  // A control call's enumeration: sets or clears the error it reports and
  // marks the program camera.
  std::vector<CameraInfo> listCameras();
  // Records the program camera for the next start while nothing runs. While
  // a camera runs the pointer only moves to an OPEN camera (seamless cut);
  // the control server opens a closed one through start() instead, so the
  // program never points at a camera without a session (ADR-0012).
  bool selectCamera(int cameraIndex);
  // Warm program switch (camera_warm_switch.h). Other open cameras stay open
  // as warm standbys.
  bool start(int cameraIndex, uint32_t width, uint32_t height, uint32_t fps);
  // Additive set; ends the reopen jobs of the present devices it does not
  // ask for.
  bool startSet(const std::vector<int> &cameraIndices, uint32_t width, uint32_t height,
                uint32_t fps);
  // Opens the set again in another size (a plan change): reopens exactly the
  // streams whose size differs, program camera first, and ends no reopen job.
  bool reopen(uint32_t width, uint32_t height, uint32_t fps);
  // Asynchronous recovery of ONE camera by its device id (a stall reported by
  // the program loop).
  bool recoverCamera(int cameraIndex, uint32_t width, uint32_t height, uint32_t fps);
  void stop();
  bool setProgramCamera(int cameraIndex);
  bool cancelPendingProgramSwitch();

  // --- Status (CameraSource) ------------------------------------------------
  bool isRunning() const;
  int activeCameraIndex() const;
  std::vector<int> activeCameraSet() const;
  std::string activeCameraStableKey() const;
  std::vector<CameraStreamStatus> openCameraStatus() const;
  std::vector<std::string> pendingCameraOpens() const;
  int pendingProgramCameraIndex() const;
  std::optional<CameraCaptureFormat> programCaptureFormat() const;
  // Only the cameras the auto-director may cut to (cameraHeardByAutoDirector).
  std::map<int, float> cameraAudioLevels() const;
  // The error the control server answers a failed call with. Control calls
  // write it; the reopen worker and recoverCamera never do.
  std::string lastError() const;
  // Sticky: a runtime error, disconnect, stall or failed (re)open stays
  // visible until a successful (re)open or stop.
  std::string stickyLastError() const;
  uint64_t stickyLastErrorAtMs() const;
  std::string permissionStatus() const;

  // --- Frames (CameraSource) ------------------------------------------------
  bool copyLatestFrame(VideoFrame &frame);
  bool copyLatestFrameIfNew(uint64_t lastTimestampNs, VideoFrame &frame);
  bool copyLatestFrameFrom(int cameraIndex, uint64_t lastTimestampNs, VideoFrame &frame);

  // --- From the backend -----------------------------------------------------
  void setPermissionStatus(const std::string &status);
  // The error of a control call, with the permission status when it is one.
  void setError(const std::string &error, const std::string &permissionStatus = "");
  // The session's stream runs in its planned format (its startup grace
  // counts from here); `format` is what the device reports as active.
  void noteSessionStarted(uint64_t token, const std::optional<CameraCaptureFormat> &format);
  // The pixel buffer for the session's next frame of `bytes` bytes, recycled
  // from the frame before last (CameraFrameRecycler); false when the session
  // is gone. The backend fills it without any lock and publishes it.
  bool takeFrameBuffer(uint64_t token, std::size_t bytes, std::vector<uint8_t> &buffer);
  // A frame of the session, stamped with nowNs() by the backend. The first
  // one ends a warm switch's or a reopen's wait; the frame a pending switch
  // waits for moves the program.
  void publishFrame(uint64_t token, VideoFrame &&frame);
  // Level (RMS, 0..1) of one audio buffer of the session's paired
  // microphone; smoothed here.
  void noteAudioLevel(uint64_t token, float rms);
  void resetAudioLevel(uint64_t token);
  // Queues a reopen of `cameraId` (one job per device) and runs the worker
  // when none runs: a runtime error of its session. Only for a device that
  // has a committed session or is the program camera.
  void scheduleReopen(const std::string &cameraId, int lastIndex, uint32_t width,
                      uint32_t height, uint32_t fps, const std::string &reason);
  // The system reports a device gone (an open one gets a reopen job) or back
  // (its waiting job is due at once).
  void noteDeviceDisconnected(const std::string &cameraId, const std::string &label);
  void noteDeviceConnected(const std::string &cameraId, const std::string &label);
  // Whether the open cameras' microphones are wanted (auto-director); a
  // session bound later follows the flag. Returns the committed sessions so
  // the backend attaches or detaches their microphones.
  std::vector<std::shared_ptr<CameraDeviceSession>> setAudioLevelsEnabled(bool enabled);
  bool audioLevelsEnabled() const;
  // The committed sessions while the microphones are wanted, none otherwise.
  std::vector<std::shared_ptr<CameraDeviceSession>> sessionsWantingAudio() const;

 private:
  using Clock = std::chrono::steady_clock;

  // One open camera session and what it delivered.
  struct Stream {
    uint64_t token = 0;
    int cameraIndex = -1;
    std::string cameraId;
    std::string label;
    std::shared_ptr<CameraDeviceSession> session;
    // Read back once the session runs; nullopt until then.
    std::optional<CameraCaptureFormat> reportedFormat;
    uint32_t requestedWidth = 0;
    uint32_t requestedHeight = 0;
    uint32_t requestedFps = 0;
    VideoFrame latestFrame;
    // Buffer of the frame before latestFrame, the next frame is written into
    // it (CameraFrameRecycler).
    std::vector<uint8_t> spareRgba;
    bool hasFrame = false;
    uint64_t frames = 0;
    Clock::time_point lastFrameAt{};
    // Its first frame (the startup grace runs at least kCameraFirstFrameGrace
    // past it).
    std::optional<Clock::time_point> firstFrameAt;
    // When it was registered (its token assigned), and when the backend
    // reported its start: the stream runs in the planned format from then on,
    // and its startup grace counts from there, from kCameraSessionStartBudget
    // after the open at the latest (graceStartLocked;
    // CameraStreamStatus::sessionStartedAt; the session id is `token`).
    Clock::time_point openedAt{};
    bool sessionStarted = false;
    Clock::time_point startedAt{};
    // Auto-director: paired microphone level (smoothed RMS, 0..1).
    float audioLevel = 0.0f;
  };

  // A control call that may open cameras (start: its device; a set or a
  // re-plan: every device): from its start no reopen attempt of a held
  // device begins, and it waits for a running one to end, so a device never
  // gets a second session beside a reopen (camera_reopen_policy.h). Calls
  // nest.
  class ControlOpen {
   public:
    ControlOpen(CameraSetController &owner, CameraControlHold hold);
    ~ControlOpen();
    ControlOpen(const ControlOpen &) = delete;
    ControlOpen &operator=(const ControlOpen &) = delete;

   private:
    CameraSetController &owner_;
    const CameraControlHold hold_;
  };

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

  // A reopen attempt whose new session waits for its first frame
  // (CameraSetTiming::reopenFirstFrameWait from its start). Not committed
  // meanwhile; the worker goes on with the jobs of other devices.
  struct ReopenWait {
    CameraReopenJob job;
    int cameraIndex = -1;
    std::string label;
    std::shared_ptr<Stream> stream;
    Clock::time_point deadline{};
  };

  // A control call's enumeration sets (or clears) lastError_; the reopen
  // worker's leaves it alone, so the error a control call reports is its own
  // (the worker reports through the sticky error and its events).
  std::vector<CameraInfo> enumerateCameras(bool controlCall);
  bool openCameraSet(const std::vector<int> &cameraIndices, uint32_t width, uint32_t height,
                     uint32_t fps, CameraSetCall call);
  bool reopenWantedLocked(const std::string &cameraId) const;
  void setErrorLocked(const std::string &error);
  void setStickyErrorLocked(const std::string &error);
  PendingProgramEnd expirePendingProgramLocked(Clock::time_point now) const;
  PendingProgramEnd takePendingProgramLocked();
  static void emitPendingProgramEnd(const PendingProgramEnd &end);
  static Clock::time_point graceStartLocked(const Stream &stream, Clock::time_point now);
  static bool startingLocked(const Stream &stream, Clock::time_point now);
  std::shared_ptr<Stream> openStream(int cameraIndex, const std::string &cameraId,
                                     uint32_t width, uint32_t height, uint32_t fps,
                                     std::string &error);
  void startStreams(const std::vector<std::shared_ptr<Stream>> &streams);
  bool openAndTakeProgram(const CameraInfo &camera, uint32_t width, uint32_t height,
                          uint32_t fps, bool awaitFirstFrame);
  bool awaitProgramSwitch(const CameraInfo &camera, const std::shared_ptr<Stream> &stream,
                          uint64_t generation);
  void closeStream(const std::shared_ptr<Stream> &stream);
  void runReopenWorker(uint64_t generation);
  void finishReopenAttempt(const std::string &cameraId, bool reopened, const std::string &error);
  void failReopenAttempt(const CameraReopenJob &job, int cameraIndex, const std::string &error);
  void attemptReopen(const CameraReopenJob &job, uint64_t generation);
  void finishReopenWait(const ReopenWait &wait, uint64_t generation);

  CameraSessionBackend &backend_;
  CameraSessionLedger &ledger_;
  const CameraSetTiming timing_;

  mutable std::mutex mutex_;
  // Signalled when a stream delivers its first frame (warm switch, reopen)
  // and when a pending warm switch ends.
  std::condition_variable frameCv_;
  // A pending warm switch (camera_warm_switch.h): the program moves to the
  // session with this token on its next frame, if that comes by
  // pendingProgramUntil_ (warmSwitchDeadline: the end of its startup grace,
  // not before the control call's wait ends); 0: none. Every explicit
  // program choice ends it (camera_program_switch_cancelled): a start, a
  // set, a re-plan, a select, a program select, a stop,
  // cancelPendingProgramSwitch.
  // Mutable: a read that finds its deadline passed gives it up
  // (expirePendingProgramLocked).
  mutable uint64_t pendingProgramToken_ = 0;
  Clock::time_point pendingProgramUntil_{};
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
  bool audioLevelsEnabled_ = false;
  // All committed cameras by index. programIndex_ selects which one feeds
  // copyLatestFrame (the program feed).
  std::map<int, std::shared_ptr<Stream>> streams_;
  // Every live stream by token, committed and pending alike: frames are
  // published into this map.
  std::map<uint64_t, std::shared_ptr<Stream>> streamsByToken_;
  // The streams a startStreams call is starting, also once closed: their
  // start is still noted, so a late close is not reported as a start timeout.
  std::vector<std::shared_ptr<Stream>> starting_;
  uint64_t nextStreamToken_ = 0;
  // Bumped by stop(): a reopen or first-frame wait from before gives up.
  uint64_t sessionGeneration_ = 0;
  CameraReopenJobs reopenJobs_;
  std::condition_variable reopenCv_;
  // The attempts that wait for their first frame (runReopenWorker).
  std::vector<ReopenWait> reopenWaits_;
  std::thread reopenThread_;
  bool reopenThreadRunning_ = false;
};

}  // namespace broadify::meeting
