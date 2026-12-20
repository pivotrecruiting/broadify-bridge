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
// camera index it has in the enumeration of this call (events carry it; the
// device is never looked up by it) and the size and rate the capture plan
// asks for.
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
  // (the controller marks the program camera). `cameraId` is the identity
  // the controller keys everything by, and it is what the controller reports
  // as the stable key: a backend sets `stableKey` to the same value.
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
// - Cameras by device (rule R6 of the camera cleanup plan): sessions, the
//   program camera, a pending switch and a reopen are held by device id. A
//   list index is derived from the newest enumeration and only reported; a
//   call that names a camera by index is resolved to the device at that
//   position of the list, once, at its entry (the calls by CameraRef take
//   the device and use the index only when the reference has no key).
// - Additive set (camera_set_plan.h): cameras that run as requested stay
//   untouched, missing ones open beside them, a camera whose size changed is
//   closed first and opened again, cameras no longer requested close once
//   the set stands. A set does not move the program off a camera that stays
//   open; a set of which no camera opens closes nothing; a set that drops
//   the camera on air keeps it until its successor delivered a frame.
// - Warm program switch (camera_warm_switch.h): a camera that is open and
//   delivering only gets the program pointer; a closed one opens beside the
//   running program camera and takes over on its first frame; a switch
//   without that frame in the call's wait stays pending until its deadline.
// - Opens beside control (rule R9): no lock is held while a backend opens,
//   so a cut, a status read and a stop are answered while a start or a set
//   runs on another thread. The last program choice wins: a cut made after a
//   start was asked for keeps the program, and the camera of that start
//   stays open as a standby; a set that ends beside a cut leaves the program
//   where the cut put it.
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
  // A control call's enumeration: sets or clears the error it reports,
  // marks the program camera, and is the list every index refers to from
  // then on.
  std::vector<CameraInfo> listCameras();
  // Records the program camera for the next start while nothing runs. While
  // a camera runs the pointer only moves to an OPEN camera (seamless cut);
  // the control server opens a closed one through start() instead, so the
  // program never points at a camera without a session (ADR-0012).
  bool selectCamera(int cameraIndex);
  bool selectCameraDevice(const CameraRef &camera);
  // Warm program switch (camera_warm_switch.h). Other open cameras stay open
  // as warm standbys. A negative index: the camera selected or on air last.
  bool start(int cameraIndex, uint32_t width, uint32_t height, uint32_t fps);
  bool startCameraDevice(const CameraRef &camera, uint32_t width, uint32_t height,
                         uint32_t fps);
  // The same for a caller that was asked when programChoiceCount() was
  // `programChoices` (a job that runs later, camera_open_jobs.h): the camera
  // takes the program only when no program choice was made since; else it
  // opens, or stays open, as a standby and the program stays where that
  // choice put it. start and startCameraDevice take the count at their entry,
  // so a cut beside the open they wait in is not undone by its end either.
  bool startCameraDeviceAsOf(const CameraRef &camera, uint32_t width, uint32_t height,
                             uint32_t fps, uint64_t programChoices);
  // Additive set; ends the reopen jobs of the present devices it does not
  // ask for.
  bool startSet(const std::vector<int> &cameraIndices, uint32_t width, uint32_t height,
                uint32_t fps);
  bool startCameraDeviceSet(const std::vector<CameraRef> &cameras, uint32_t width,
                            uint32_t height, uint32_t fps);
  // Opens the set again in another size (a plan change): reopens exactly the
  // streams whose size differs, program camera first, and ends no reopen job.
  bool reopen(uint32_t width, uint32_t height, uint32_t fps);
  // Asynchronous recovery of ONE camera by its device id (a stall reported by
  // the program loop).
  bool recoverCamera(int cameraIndex, uint32_t width, uint32_t height, uint32_t fps);
  bool recoverCameraDevice(const CameraRef &camera, uint32_t width, uint32_t height,
                           uint32_t fps);
  void stop();
  bool setProgramCamera(int cameraIndex);
  bool setProgramCameraDevice(const CameraRef &camera);
  bool cancelPendingProgramSwitch();

  // --- Status (CameraSource) ------------------------------------------------
  bool isRunning() const;
  // The program choices that open nothing, counted: a cut to an open camera
  // (setProgramCamera, also the auto-director's) and a select of one.
  uint64_t programChoiceCount() const;
  // List indices as of the newest enumeration; a device that is not listed
  // any more (unplugged) keeps the index it had last.
  int activeCameraIndex() const;
  std::vector<int> activeCameraSet() const;
  std::string activeCameraStableKey() const;
  // The program camera and the camera a pending warm switch waits for, by
  // device and list index, each read in one step.
  CameraRef programCamera() const;
  CameraRef pendingProgramCamera() const;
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
  bool copyLatestFrameFromDevice(const CameraRef &camera, uint64_t lastTimestampNs,
                                 VideoFrame &frame);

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
    // The device's list index as of the newest enumeration that listed it
    // (refreshListLocked); reported and carried by events, never a key.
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
    // The device's list index when the attempt began, for its events.
    int cameraIndex = -1;
    std::string label;
    std::shared_ptr<Stream> stream;
    Clock::time_point deadline{};
  };

  // A control call's enumeration sets (or clears) lastError_; the reopen
  // worker's leaves it alone, so the error a control call reports is its own
  // (the worker reports through the sticky error and its events).
  std::vector<CameraInfo> enumerateCameras(bool controlCall);
  // Takes `cameras` as the list every index refers to: the list index of
  // each open stream and of the program camera follows it.
  void refreshListLocked(const std::vector<CameraInfo> &cameras);
  // The committed stream a reference names: by its device, or, without a
  // key, the device at that index of the newest enumeration.
  std::shared_ptr<Stream> committedLocked(const CameraRef &camera) const;
  // The program moves to the committed `stream`.
  void setProgramLocked(const Stream &stream);
  bool selectListedCamera(const CameraInfo &camera);
  // `camera`: the reference of a start; an empty one names the camera
  // selected or on air last.
  bool startResolved(const CameraRef &camera, uint32_t width, uint32_t height, uint32_t fps,
                     uint64_t programChoices);
  bool startListedCamera(const std::vector<CameraInfo> &cameras, const CameraInfo &camera,
                         uint32_t width, uint32_t height, uint32_t fps,
                         uint64_t programChoices);
  // `requested`: the listed cameras of the request, in its order; `missing`:
  // the error of a requested camera that is not listed, empty when all are.
  bool openCameraSet(const std::vector<CameraInfo> &cameras,
                     const std::vector<CameraInfo> &requested, const std::string &missing,
                     uint32_t width, uint32_t height, uint32_t fps, CameraSetCall call);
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
  // Commits `stream` as the session of its device and returns the session it
  // replaces, if any, for the caller to close.
  std::shared_ptr<Stream> commitLocked(const std::shared_ptr<Stream> &stream);
  void startStreams(const std::vector<std::shared_ptr<Stream>> &streams);
  bool openAndTakeProgram(const CameraInfo &camera, uint32_t width, uint32_t height,
                          uint32_t fps, bool awaitFirstFrame, uint64_t programChoices);
  bool awaitProgramSwitch(const CameraInfo &camera, const std::shared_ptr<Stream> &stream,
                          uint64_t generation, uint64_t programChoices);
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
  // Device id of the program camera: the identity every cut, set and reopen
  // follows. It stays while the device has no session (a reopen job brings
  // it back) and is empty while nothing runs.
  std::string programCameraId_;
  // The camera a start without a camera opens: the program camera, or the
  // one selectCamera recorded while nothing ran. Kept over a stop.
  std::string selectedCameraId_;
  // List index of that camera as of the newest enumeration that listed it.
  int programIndex_ = 0;
  // Counts the program choices that open nothing (programChoiceCount). A
  // start that was asked before the newest of them opens its camera as a
  // standby and leaves the program where that choice put it.
  uint64_t programChoices_ = 0;
  // The devices of the newest enumeration by their list index: what an
  // index names.
  std::map<int, std::string> listedIds_;
  std::string lastError_;
  std::string stickyError_;
  uint64_t stickyErrorAtMs_ = 0;
  std::string permissionStatus_ = "unknown";
  bool audioLevelsEnabled_ = false;
  // All committed cameras by device id. programCameraId_ selects which one
  // feeds copyLatestFrame (the program feed).
  std::map<std::string, std::shared_ptr<Stream>> streams_;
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
