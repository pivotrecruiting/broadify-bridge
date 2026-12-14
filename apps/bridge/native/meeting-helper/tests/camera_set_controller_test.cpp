// The camera set logic of the multi-session backends (CameraSetController)
// on a fake session backend: no device, no platform code. The fake is
// scripted with the test camera's devices (SyntheticCameraDevice) and
// delivers frames from a pump thread in real time, as a camera does.
//
// Covered: the additive set (keep, add, remove, resize; the program stays on
// its camera), a failed open that changes nothing that runs, the warm program
// switch with its pending state, the completion of a reopen (commit on the
// first frame, program by device id, failed attempt), the job list (one job
// per device, a control call that commits the device ends its job, a call
// joins a running attempt), cameras by device (a cut, a frame, a set and a
// reopen stay on their device when the list changes its order; a set that
// drops the camera on air waits for its successor's first frame), opens
// beside control (a cut, a frame, the status and a stop are answered while a
// start or a set waits in the backend's open, and the cut is not undone when
// that open ends), and the same call sequences on SyntheticCameraSource
// (session counts, set, program).
#include "capture/camera_set_controller.h"
#include "capture/camera_synthetic.h"
#include "helper_common/helper_event_log.h"
#include "helper_common/json_utils.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdlib>
#include <functional>
#include <iostream>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#define CHECK(expr)                                                     \
  do {                                                                  \
    if (!(expr)) {                                                      \
      std::cerr << "CHECK failed at " << __FILE__ << ":" << __LINE__    \
                << ": " << #expr << "\n";                               \
      std::exit(1);                                                     \
    }                                                                   \
  } while (0)

namespace {

using broadify::helper::latestHelperEventSeq;
using broadify::helper::nowNs;
using broadify::helper::recentHelperEvents;
using broadify::helper::RecentHelperEvent;
using broadify::meeting::CameraCaptureFormat;
using broadify::meeting::CameraDeviceSession;
using broadify::meeting::CameraInfo;
using broadify::meeting::CameraRef;
using broadify::meeting::CameraSessionBackend;
using broadify::meeting::CameraSessionCounts;
using broadify::meeting::CameraSessionLedger;
using broadify::meeting::CameraSessionRequest;
using broadify::meeting::CameraSetController;
using broadify::meeting::CameraSetTiming;
using broadify::meeting::CameraStreamStatus;
using broadify::meeting::SyntheticCameraDevice;
using broadify::meeting::SyntheticCameraSource;
using broadify::meeting::VideoFrame;
using std::chrono::milliseconds;
using std::chrono::steady_clock;

struct FakeSession : CameraDeviceSession {
  std::string key;
  uint32_t width = 0;
  uint32_t height = 0;
  uint32_t fps = 0;
  // Guarded by FakeSessions::mutex_.
  uint64_t token = 0;
  bool started = false;
  bool closed = false;
  // Dead: this session never delivers again (a stalled or broken stream).
  bool dead = false;
  steady_clock::time_point startedAt{};
};

// A session backend without devices. Each device follows its
// SyntheticCameraDevice script: `delivering`, `openFails`,
// `openFailsAtWidths`, `openDelay` and `firstFrameDelay`. A pump thread
// publishes a frame for every started session of a delivering device every
// few milliseconds.
class FakeSessions : public CameraSessionBackend {
 public:
  explicit FakeSessions(std::vector<SyntheticCameraDevice> devices) {
    for (SyntheticCameraDevice &device : devices) {
      order_.push_back(device.stableKey);
      devices_[device.stableKey] = std::move(device);
    }
  }

  ~FakeSessions() override { stopPump(); }

  void attach(CameraSetController *controller) {
    controller_ = controller;
    pump_ = std::thread([this] { runPump(); });
  }

  void stopPump() {
    stopPump_ = true;
    if (pump_.joinable()) {
      pump_.join();
    }
  }

  // --- Script ---------------------------------------------------------------
  // A script change waits for the pump's cycle in progress: no frame of the
  // script before is published after it returns.
  void setOrder(const std::vector<std::string> &keys) {
    std::lock_guard<std::mutex> cycle(pumpCycleMutex_);
    std::lock_guard<std::mutex> lock(mutex_);
    order_ = keys;
  }
  void update(const std::string &key, const std::function<void(SyntheticCameraDevice &)> &change) {
    std::lock_guard<std::mutex> cycle(pumpCycleMutex_);
    std::lock_guard<std::mutex> lock(mutex_);
    change(devices_.at(key));
  }
  void setAccess(bool granted) { access_ = granted; }
  // The device's open sessions stop delivering for good; a new session
  // follows the device script again.
  void stallSessions(const std::string &key) {
    std::lock_guard<std::mutex> cycle(pumpCycleMutex_);
    std::lock_guard<std::mutex> lock(mutex_);
    for (const auto &session : sessions_) {
      if (session->key == key) {
        session->dead = true;
      }
    }
  }
  // Sessions of this device never report their start, and the start of a set
  // with one of them runs out of its budget.
  void setStartTimesOut(const std::string &key) {
    std::lock_guard<std::mutex> lock(mutex_);
    startTimesOut_.push_back(key);
  }

  // --- Observation ----------------------------------------------------------
  // "open:<key>", "close:<key>" in call order (a session's second close is
  // not logged).
  std::vector<std::string> log() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return log_;
  }
  int opensOf(const std::string &key) const {
    const std::vector<std::string> entries = log();
    return static_cast<int>(std::count(entries.begin(), entries.end(), "open:" + key));
  }

  // --- CameraSessionBackend ---------------------------------------------------
  bool ensureAccess() override {
    if (controller_ != nullptr) {
      controller_->setPermissionStatus(access_ ? "authorized" : "denied");
    }
    return access_;
  }

  std::vector<CameraInfo> listDevices() override {
    std::lock_guard<std::mutex> lock(mutex_);
    std::vector<CameraInfo> cameras;
    for (size_t index = 0; index < order_.size(); ++index) {
      const SyntheticCameraDevice &device = devices_.at(order_[index]);
      CameraInfo info;
      info.cameraIndex = static_cast<int>(index);
      info.label = device.label;
      info.cameraId = device.stableKey;
      info.displayName = device.label;
      info.stableKey = device.stableKey;
      info.backend = "fake";
      cameras.push_back(std::move(info));
    }
    return cameras;
  }

  std::shared_ptr<CameraDeviceSession> openSession(const CameraSessionRequest &request,
                                                   std::string &error) override {
    milliseconds delay{0};
    {
      std::lock_guard<std::mutex> lock(mutex_);
      if (std::find(order_.begin(), order_.end(), request.cameraId) == order_.end()) {
        error = "Requested camera device was not found.";
        return nullptr;
      }
      const SyntheticCameraDevice &device = devices_.at(request.cameraId);
      if (device.openFails ||
          std::find(device.openFailsAtWidths.begin(), device.openFailsAtWidths.end(),
                    request.width) != device.openFailsAtWidths.end()) {
        // The test camera's text, so both report the same error.
        error = "Synthetic camera " + request.cameraId + " failed to open at " +
                std::to_string(request.width) + "x" + std::to_string(request.height) + ".";
        return nullptr;
      }
      delay = device.openDelay;
    }
    if (delay.count() > 0) {
      std::this_thread::sleep_for(delay);
    }
    auto session = std::make_shared<FakeSession>();
    session->key = request.cameraId;
    session->width = request.width;
    session->height = request.height;
    session->fps = request.fps;
    std::lock_guard<std::mutex> lock(mutex_);
    session->label = devices_.at(request.cameraId).label;
    sessions_.push_back(session);
    log_.push_back("open:" + request.cameraId);
    return session;
  }

  void bindSession(CameraDeviceSession &session, uint64_t token) override {
    std::lock_guard<std::mutex> lock(mutex_);
    static_cast<FakeSession &>(session).token = token;
  }

  bool startSessions(const std::vector<std::shared_ptr<CameraDeviceSession>> &sessions) override {
    struct Started {
      uint64_t token = 0;
      CameraCaptureFormat format;
    };
    std::vector<Started> started;
    bool allStarted = true;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      for (const auto &entry : sessions) {
        FakeSession &session = static_cast<FakeSession &>(*entry);
        session.started = true;
        session.startedAt = steady_clock::now();
        if (std::find(startTimesOut_.begin(), startTimesOut_.end(), session.key) !=
            startTimesOut_.end()) {
          allStarted = false;
          continue;
        }
        started.push_back({session.token,
                           CameraCaptureFormat{session.width, session.height,
                                               static_cast<double>(session.fps), session.fps,
                                               "exact", std::nullopt}});
      }
    }
    for (const Started &entry : started) {
      controller_->noteSessionStarted(entry.token, entry.format);
    }
    return allStarted;
  }

  void closeSession(CameraDeviceSession &session) override {
    std::lock_guard<std::mutex> lock(mutex_);
    FakeSession &fake = static_cast<FakeSession &>(session);
    if (!fake.closed) {
      fake.closed = true;
      log_.push_back("close:" + fake.key);
    }
  }

 private:
  void runPump() {
    while (!stopPump_) {
      struct Due {
        uint64_t token = 0;
        uint32_t width = 0;
        uint32_t height = 0;
        uint8_t fill = 0;
      };
      std::vector<Due> due;
      std::unique_lock<std::mutex> cycle(pumpCycleMutex_);
      {
        std::lock_guard<std::mutex> lock(mutex_);
        const auto now = steady_clock::now();
        for (const auto &session : sessions_) {
          if (!session->started || session->closed || session->dead || session->token == 0u) {
            continue;
          }
          const SyntheticCameraDevice &device = devices_.at(session->key);
          const bool listed =
              std::find(order_.begin(), order_.end(), session->key) != order_.end();
          if (listed && device.delivering &&
              now >= session->startedAt + device.firstFrameDelay) {
            due.push_back({session->token, session->width, session->height, device.color[0]});
          }
        }
      }
      for (const Due &entry : due) {
        VideoFrame frame;
        frame.width = entry.width;
        frame.height = entry.height;
        frame.timestampNs = nowNs();
        if (!controller_->takeFrameBuffer(
                entry.token, static_cast<size_t>(entry.width) * entry.height * 4u, frame.rgba)) {
          continue;  // Closed meanwhile.
        }
        // Every byte is the device's colour, so a frame names its device.
        std::fill(frame.rgba.begin(), frame.rgba.end(), entry.fill);
        controller_->publishFrame(entry.token, std::move(frame));
      }
      cycle.unlock();
      std::this_thread::sleep_for(milliseconds(3));
    }
  }

  // Held by the pump for one cycle (collect and publish), and by a script
  // change. Never taken by a backend call, so the controller never waits
  // for it.
  std::mutex pumpCycleMutex_;
  mutable std::mutex mutex_;
  std::map<std::string, SyntheticCameraDevice> devices_;
  std::vector<std::string> order_;
  std::vector<std::string> startTimesOut_;
  std::vector<std::shared_ptr<FakeSession>> sessions_;
  std::vector<std::string> log_;
  std::atomic<bool> access_{true};
  CameraSetController *controller_ = nullptr;
  std::thread pump_;
  std::atomic<bool> stopPump_{false};
};

uint8_t fillOf(const std::string &key) {
  return static_cast<uint8_t>(key.empty() ? 0 : key.front());
}

// The waits a test shortens: the warm switch's call waits 400 ms for its
// frame, a reopen attempt 300 ms.
CameraSetTiming testTiming() {
  CameraSetTiming timing;
  timing.warmFirstFrameWait = milliseconds(400);
  timing.reopenFirstFrameWait = milliseconds(300);
  return timing;
}

// A device whose frames carry the first character of its key (fillOf).
SyntheticCameraDevice device(const std::string &key) {
  SyntheticCameraDevice result;
  result.stableKey = key;
  result.label = "Camera " + key;
  result.color = {fillOf(key), 0, 0};
  return result;
}

SyntheticCameraDevice silentDevice(const std::string &key) {
  SyntheticCameraDevice result = device(key);
  result.delivering = false;
  return result;
}

struct Rig {
  FakeSessions sessions;
  CameraSessionLedger ledger;
  CameraSetController camera;

  explicit Rig(std::vector<SyntheticCameraDevice> devices, CameraSetTiming timing = testTiming())
      : sessions(std::move(devices)), camera(sessions, ledger, timing) {
    sessions.attach(&camera);
  }
  ~Rig() {
    camera.stop();
    sessions.stopPump();
  }

  int opens(const std::string &key) const {
    const std::map<std::string, CameraSessionCounts> counts = ledger.snapshot();
    const auto entry = counts.find(key);
    return entry == counts.end() ? 0 : static_cast<int>(entry->second.opens);
  }
  int closes(const std::string &key) const {
    const std::map<std::string, CameraSessionCounts> counts = ledger.snapshot();
    const auto entry = counts.find(key);
    return entry == counts.end() ? 0 : static_cast<int>(entry->second.closes);
  }
  // The id of the committed session at `cameraIndex`, 0 when none.
  uint64_t sessionId(int cameraIndex) const {
    for (const CameraStreamStatus &stream : camera.openCameraStatus()) {
      if (stream.cameraIndex == cameraIndex && !stream.pending) {
        return stream.sessionId;
      }
    }
    return 0u;
  }
  uint64_t frames(int cameraIndex) const {
    for (const CameraStreamStatus &stream : camera.openCameraStatus()) {
      if (stream.cameraIndex == cameraIndex && !stream.pending) {
        return stream.frames;
      }
    }
    return 0u;
  }
  // The id of the committed session of the device `key`, 0 when none.
  uint64_t sessionIdOf(const std::string &key) const {
    for (const CameraStreamStatus &stream : camera.openCameraStatus()) {
      if (stream.stableKey == key && !stream.pending) {
        return stream.sessionId;
      }
    }
    return 0u;
  }
  // The list index the committed session of the device `key` reports, -1
  // when none.
  int indexOf(const std::string &key) const {
    for (const CameraStreamStatus &stream : camera.openCameraStatus()) {
      if (stream.stableKey == key && !stream.pending) {
        return stream.cameraIndex;
      }
    }
    return -1;
  }
  // The device whose frame `camera` names, by the colour of the frame; 0
  // when no frame of it can be read.
  uint8_t fillFrom(const CameraRef &ref) {
    VideoFrame frame;
    return camera.copyLatestFrameFromDevice(ref, 0u, frame) && !frame.rgba.empty()
               ? frame.rgba.front()
               : uint8_t{0};
  }
  bool pendingOpen(const std::string &key) const {
    const std::vector<std::string> pending = camera.pendingCameraOpens();
    return std::find(pending.begin(), pending.end(), key) != pending.end();
  }
};

bool waitFor(const std::function<bool()> &condition, milliseconds timeout = milliseconds(8000)) {
  const auto deadline = steady_clock::now() + timeout;
  while (steady_clock::now() < deadline) {
    if (condition()) {
      return true;
    }
    std::this_thread::sleep_for(milliseconds(5));
  }
  return condition();
}

bool contains(const std::string &value, const std::string &needle) {
  return value.find(needle) != std::string::npos;
}

// Helper events after `afterSeq` of `type`, with `needle` in their line.
int countEvents(uint64_t afterSeq, const std::string &type, const std::string &needle = "") {
  int count = 0;
  for (const RecentHelperEvent &event : recentHelperEvents(afterSeq)) {
    if (contains(event.line, "\"type\":\"" + type + "\"") &&
        (needle.empty() || contains(event.line, needle))) {
      ++count;
    }
  }
  return count;
}

// An event of another thread (the frame that moves the program, the reopen
// worker) is emitted after the state it reports: wait for it.
bool waitForEvents(uint64_t afterSeq, int count, const std::string &type,
                   const std::string &needle = "") {
  return waitFor([&] { return countEvents(afterSeq, type, needle) == count; });
}

// Position of the `nth` (1-based) `entry` in `log`, -1 when there are fewer.
int positionOf(const std::vector<std::string> &log, const std::string &entry, int nth) {
  int seen = 0;
  for (size_t index = 0; index < log.size(); ++index) {
    if (log[index] == entry && ++seen == nth) {
      return static_cast<int>(index);
    }
  }
  return -1;
}

const std::vector<int> kNone{};

// Apply a set: cameras that run as requested are kept, missing ones are
// added, cameras no longer requested are removed, another size closes first
// and opens again.
void testApplySet() {
  Rig rig({device("a"), device("b"), device("c")});
  CameraSetController &camera = rig.camera;

  CHECK(!camera.isRunning() && camera.activeCameraIndex() == -1);
  CHECK(camera.startSet({0}, 64, 36, 30));
  CHECK(camera.isRunning() && camera.activeCameraIndex() == 0);
  CHECK(camera.activeCameraStableKey() == "a");
  CHECK(camera.activeCameraSet() == std::vector<int>{0});
  CHECK(rig.opens("a") == 1 && rig.closes("a") == 0);
  CHECK(camera.lastError().empty() && camera.stickyLastError().empty());
  CHECK(camera.permissionStatus() == "authorized");
  const uint64_t sessionA = rig.sessionId(0);
  CHECK(sessionA != 0u);
  {
    const auto cameras = camera.listCameras();
    CHECK(cameras.size() == 3u && cameras[0].active && !cameras[1].active);
  }

  // The frame store and the reported format of the program camera.
  VideoFrame frame;
  CHECK(waitFor([&] { return camera.copyLatestFrame(frame); }));
  CHECK(frame.width == 64u && frame.height == 36u && frame.rgba.size() == 64u * 36u * 4u);
  CHECK(camera.copyLatestFrameIfNew(0u, frame));
  CHECK(camera.copyLatestFrameFrom(0, 0u, frame));
  CHECK(!camera.copyLatestFrameFrom(1, 0u, frame));
  {
    const auto format = camera.programCaptureFormat();
    CHECK(format && format->width == 64u && format->height == 36u && format->match == "exact");
  }

  // Keep: the same set again touches nothing.
  CHECK(camera.startSet({0}, 64, 36, 30));
  CHECK(rig.opens("a") == 1 && rig.closes("a") == 0);
  CHECK(rig.sessionId(0) == sessionA && rig.sessions.opensOf("a") == 1);

  // Add: the running camera keeps its session, the new one opens beside it.
  CHECK(camera.startSet({0, 1}, 64, 36, 30));
  CHECK(rig.opens("a") == 1 && rig.closes("a") == 0 && rig.sessionId(0) == sessionA);
  CHECK(rig.opens("b") == 1 && rig.closes("b") == 0);
  CHECK((camera.activeCameraSet() == std::vector<int>{0, 1}));
  CHECK(camera.activeCameraIndex() == 0);
  const uint64_t sessionB = rig.sessionId(1);

  // A cut moves only the pointer. The same set again leaves the program on
  // the camera on air, although that is not its first camera: a set decides
  // which cameras are open, not which one is on air (continuity contract,
  // "Gleicher Kamerasatz erneut").
  CHECK(camera.setProgramCamera(1));
  CHECK(camera.activeCameraIndex() == 1 && camera.activeCameraStableKey() == "b");
  CHECK(camera.startSet({0, 1}, 64, 36, 30));
  CHECK(camera.activeCameraIndex() == 1 && camera.activeCameraStableKey() == "b");
  CHECK(rig.opens("a") == 1 && rig.opens("b") == 1 && rig.closes("a") == 0 &&
        rig.closes("b") == 0);
  CHECK(rig.sessionId(0) == sessionA && rig.sessionId(1) == sessionB);

  // Remove: the camera no longer asked for closes, the kept one is untouched.
  CHECK(camera.startSet({1}, 64, 36, 30));
  CHECK(rig.closes("a") == 1 && rig.opens("a") == 1);
  CHECK(rig.opens("b") == 1 && rig.closes("b") == 0 && rig.sessionId(1) == sessionB);
  CHECK(camera.activeCameraSet() == std::vector<int>{1});
  CHECK(camera.activeCameraIndex() == 1 && camera.activeCameraStableKey() == "b");

  // Another size: closed first, then opened again (never two sessions with
  // different formats on one device).
  CHECK(camera.startSet({1}, 128, 72, 30));
  CHECK(rig.opens("b") == 2 && rig.closes("b") == 1);
  {
    const std::vector<std::string> log = rig.sessions.log();
    CHECK(positionOf(log, "close:b", 1) >= 0);
    CHECK(positionOf(log, "close:b", 1) < positionOf(log, "open:b", 2));
  }
  CHECK(rig.sessionId(1) != sessionB);

  // A duplicate asks for one stream; a missing index is reported, the set
  // still stands.
  CHECK(camera.startSet({1, 1, 7}, 128, 72, 30));
  CHECK(rig.opens("b") == 2 && rig.closes("b") == 1);
  CHECK(camera.lastError() == "Requested camera index is not available.");
  CHECK(!camera.startSet({}, 128, 72, 30));
  CHECK(camera.lastError() == "No cameras requested.");
  CHECK(camera.isRunning() && rig.closes("b") == 1);

  // A re-plan reopens exactly the streams whose size differs, and none when
  // nothing changed.
  CHECK(camera.reopen(64, 36, 30));
  CHECK(rig.opens("b") == 3 && rig.closes("b") == 2 && camera.activeCameraIndex() == 1);
  CHECK(camera.reopen(64, 36, 30));
  CHECK(rig.opens("b") == 3 && rig.closes("b") == 2);

  // Stop closes every session.
  camera.stop();
  CHECK(!camera.isRunning() && camera.activeCameraIndex() == -1);
  CHECK(camera.activeCameraSet() == kNone && camera.activeCameraStableKey().empty());
  CHECK(rig.closes("b") == 3 && rig.closes("a") == 1);
  CHECK(!camera.reopen(64, 36, 30));
  CHECK(camera.lastError() == "No active camera to reopen.");

  // A program camera chosen while nothing runs is the one the next start opens.
  CHECK(camera.selectCamera(2));
  CHECK(camera.start(-1, 64, 36, 30));
  CHECK(camera.activeCameraIndex() == 2 && camera.activeCameraStableKey() == "c");
  CHECK(!camera.selectCamera(9));
  CHECK(camera.lastError() == "Requested camera index is not available.");
  CHECK(!camera.selectCamera(0));
  CHECK(camera.lastError() == "Requested camera is not open; start it instead of selecting it.");
  CHECK(camera.activeCameraIndex() == 2);
}

// A failed open changes nothing that runs: neither as part of a set nor as a
// warm switch.
void testFailedOpenChangesNothingThatRuns() {
  SyntheticCameraDevice failing = device("b");
  failing.openFails = true;
  Rig rig({device("a"), failing});
  CameraSetController &camera = rig.camera;
  const std::string openError = "Synthetic camera b failed to open at 64x36.";

  CHECK(camera.startSet({0}, 64, 36, 30));
  const uint64_t sessionA = rig.sessionId(0);

  // Set: the camera that runs stays as it is; the call names the failure.
  CHECK(camera.startSet({0, 1}, 64, 36, 30));
  CHECK(camera.lastError() == openError);
  CHECK(camera.stickyLastError().empty());
  CHECK(rig.sessionId(0) == sessionA && rig.opens("a") == 1 && rig.closes("a") == 0);
  CHECK(rig.opens("b") == 0 && rig.closes("b") == 0);
  CHECK(camera.activeCameraSet() == std::vector<int>{0} && camera.activeCameraIndex() == 0);

  // Warm switch: the program stays on the running camera.
  CHECK(!camera.start(1, 64, 36, 30));
  CHECK(camera.lastError() == openError && camera.stickyLastError() == openError);
  CHECK(camera.stickyLastErrorAtMs() != 0u);
  CHECK(camera.isRunning() && camera.activeCameraIndex() == 0);
  CHECK(camera.activeCameraStableKey() == "a");
  CHECK(rig.sessionId(0) == sessionA && rig.opens("a") == 1 && rig.closes("a") == 0);
  CHECK(camera.pendingProgramCameraIndex() == -1);

  // An unknown camera and a missing permission fail before anything opens.
  CHECK(!camera.start(9, 64, 36, 30));
  CHECK(camera.lastError() == "Requested camera index is not available.");
  rig.sessions.setAccess(false);
  CHECK(!camera.start(0, 64, 36, 30));
  CHECK(camera.lastError() == "Camera permission was not granted.");
  CHECK(camera.permissionStatus() == "denied");
  CHECK(!camera.startSet({0}, 64, 36, 30));
  CHECK(camera.lastError() == "Camera permission was not granted.");
  rig.sessions.setAccess(true);
  CHECK(rig.sessionId(0) == sessionA && rig.opens("a") == 1 && rig.closes("a") == 0);
  CHECK(camera.isRunning() && camera.activeCameraIndex() == 0);

  // A set that asks only for the failing camera fails and closes nothing:
  // the running camera keeps its session and the program, and the sticky
  // error is not written (it still is the one of the warm switch above;
  // continuity contract, "Kamerasatz scheitert").
  const uint64_t stickyAt = camera.stickyLastErrorAtMs();
  std::this_thread::sleep_for(milliseconds(5));
  CHECK(!camera.startSet({1}, 64, 36, 30));
  CHECK(camera.lastError() == openError && camera.stickyLastErrorAtMs() == stickyAt);
  CHECK(rig.sessionId(0) == sessionA && rig.opens("a") == 1 && rig.closes("a") == 0);
  CHECK(camera.isRunning() && camera.activeCameraStableKey() == "a");
  CHECK(camera.activeCameraSet() == std::vector<int>{0});
  // Nothing ran: the failed set leaves nothing running and its error stays.
  camera.stop();
  CHECK(!camera.startSet({1}, 64, 36, 30));
  CHECK(camera.lastError() == openError && camera.stickyLastError() == openError);
  CHECK(!camera.isRunning() && rig.closes("a") == 1);
}

// The warm program switch: first the new camera, then the program.
void testWarmSwitch() {
  SyntheticCameraDevice slow = device("b");
  slow.firstFrameDelay = milliseconds(40);
  Rig rig({device("a"), slow, silentDevice("c"), silentDevice("d")});
  CameraSetController &camera = rig.camera;

  CHECK(camera.start(0, 64, 36, 30));
  CHECK(camera.activeCameraIndex() == 0 && rig.opens("a") == 1);
  const uint64_t sessionA = rig.sessionId(0);

  // A closed camera opens beside the program camera and takes the program on
  // its first frame; the camera before stays open.
  uint64_t mark = latestHelperEventSeq();
  CHECK(camera.start(1, 64, 36, 30));
  CHECK(camera.activeCameraIndex() == 1 && camera.activeCameraStableKey() == "b");
  CHECK(camera.pendingProgramCameraIndex() == -1);
  CHECK((camera.activeCameraSet() == std::vector<int>{0, 1}));
  CHECK(rig.sessionId(0) == sessionA && rig.opens("a") == 1 && rig.closes("a") == 0);
  CHECK(rig.opens("b") == 1 && rig.closes("b") == 0);
  CHECK(waitForEvents(mark, 1, "camera_program_switched", "\"camera_index\":1"));
  CHECK(countEvents(mark, "camera_program_switched", "\"reason\":\"first_frame\"") == 1);
  CHECK(camera.lastError().empty());

  // An open, delivering camera only gets the pointer.
  mark = latestHelperEventSeq();
  CHECK(camera.start(0, 64, 36, 30));
  CHECK(camera.activeCameraIndex() == 0);
  CHECK(rig.opens("a") == 1 && rig.opens("b") == 1 && rig.closes("a") == 0 &&
        rig.closes("b") == 0);
  CHECK(countEvents(mark, "camera_program_switched", "\"reason\":\"warm\"") == 1);

  // No frame within the call's wait: the camera stays open as a standby, the
  // switch stays pending and the program stays where it is.
  mark = latestHelperEventSeq();
  const auto asked = steady_clock::now();
  CHECK(camera.start(2, 64, 36, 30));
  CHECK(steady_clock::now() - asked >= milliseconds(390));
  CHECK(camera.activeCameraIndex() == 0 && camera.activeCameraStableKey() == "a");
  CHECK(camera.pendingProgramCameraIndex() == 2);
  CHECK((camera.activeCameraSet() == std::vector<int>{0, 1, 2}));
  CHECK(rig.opens("c") == 1 && rig.closes("c") == 0);
  CHECK(camera.lastError().empty() && camera.stickyLastError().empty());
  CHECK(countEvents(mark, "camera_program_switch_pending", "\"camera_index\":2") == 1);
  {
    // The auto-director does not hear the awaited camera.
    const std::map<int, float> levels = camera.cameraAudioLevels();
    CHECK(levels.count(0) == 1u && levels.count(1) == 1u && levels.count(2) == 0u);
  }

  // Choosing it again opens nothing; the switch is still pending.
  CHECK(camera.start(2, 64, 36, 30));
  CHECK(rig.opens("c") == 1 && rig.closes("c") == 0);
  CHECK(camera.pendingProgramCameraIndex() == 2 && camera.activeCameraIndex() == 0);

  // Its first frame moves the program.
  mark = latestHelperEventSeq();
  rig.sessions.update("c", [](SyntheticCameraDevice &script) { script.delivering = true; });
  CHECK(waitFor([&] { return camera.activeCameraIndex() == 2; }));
  CHECK(camera.pendingProgramCameraIndex() == -1 && camera.activeCameraStableKey() == "c");
  CHECK(waitForEvents(mark, 1, "camera_program_switched", "\"camera_index\":2"));
  CHECK(rig.opens("a") == 1 && rig.closes("a") == 0 && rig.opens("c") == 1);

  // An explicit choice ends a pending switch: the awaited camera's frame no
  // longer moves the program.
  CHECK(camera.start(0, 64, 36, 30));
  mark = latestHelperEventSeq();
  CHECK(camera.start(3, 64, 36, 30));
  CHECK(camera.pendingProgramCameraIndex() == 3 && camera.activeCameraIndex() == 0);
  CHECK(camera.cancelPendingProgramSwitch());
  CHECK(!camera.cancelPendingProgramSwitch());
  CHECK(camera.pendingProgramCameraIndex() == -1);
  CHECK(countEvents(mark, "camera_program_switch_cancelled", "\"camera_index\":3") == 1);
  rig.sessions.update("d", [](SyntheticCameraDevice &script) { script.delivering = true; });
  CHECK(waitFor([&] { return rig.frames(3) > 0u; }));
  CHECK(camera.activeCameraIndex() == 0);
  CHECK(rig.opens("d") == 1 && rig.closes("d") == 0);

  // A program select needs an open camera and moves only the pointer.
  CHECK(!camera.setProgramCamera(7));
  CHECK(camera.lastError() == "Requested program camera is not open.");
  CHECK(camera.setProgramCamera(3));
  CHECK(camera.activeCameraIndex() == 3 && camera.activeCameraStableKey() == "d");
}

// A session whose start does not return within its budget is reported and
// kept; its startup grace has not begun.
void testStartTimeout() {
  Rig rig({device("a")});
  rig.sessions.setStartTimesOut("a");
  const uint64_t mark = latestHelperEventSeq();
  CHECK(rig.camera.startSet({0}, 64, 36, 30));
  CHECK(countEvents(mark, "camera_session_start_timeout", "\"camera_index\":0") == 1);
  CHECK(rig.camera.isRunning() && rig.opens("a") == 1 && rig.closes("a") == 0);
  CHECK(!rig.camera.programCaptureFormat().has_value());
}

// Finishing a reopen: the new session is committed on its first frame, the
// program follows the device id, a standby does not take the program, a
// session without a frame is closed and its job stays.
void testReopenCompletion() {
  {
    Rig rig({device("a"), device("b")});
    CameraSetController &camera = rig.camera;
    CHECK(camera.startSet({0, 1}, 64, 36, 30));
    CHECK(camera.lastError().empty());

    // A camera that delivers again needs no reopen: its job ends unattempted.
    uint64_t mark = latestHelperEventSeq();
    CHECK(camera.recoverCamera(0, 64, 36, 30));
    CHECK(rig.pendingOpen("a") && camera.stickyLastError() == "stalled");
    CHECK(waitFor([&] { return !rig.pendingOpen("a"); }));
    CHECK(rig.opens("a") == 1 && rig.closes("a") == 0);
    CHECK(camera.stickyLastError().empty());
    CHECK(countEvents(mark, "camera_reopen_scheduled") == 1);
    CHECK(countEvents(mark, "camera_reopen_attempt") == 0);

    // The program camera stalled: its dead session is closed first, the new
    // one is committed on its first frame and is the program again.
    const uint64_t sessionA = rig.sessionId(0);
    rig.sessions.stallSessions("a");
    mark = latestHelperEventSeq();
    CHECK(camera.recoverCamera(0, 64, 36, 30));
    CHECK(rig.pendingOpen("a") && camera.stickyLastError() == "stalled");
    CHECK(waitFor([&] { return rig.opens("a") == 2 && !rig.pendingOpen("a"); }));
    CHECK(rig.closes("a") == 1);
    {
      const std::vector<std::string> log = rig.sessions.log();
      CHECK(positionOf(log, "close:a", 1) >= 0);
      CHECK(positionOf(log, "close:a", 1) < positionOf(log, "open:a", 2));
    }
    CHECK(camera.activeCameraIndex() == 0 && camera.activeCameraStableKey() == "a");
    CHECK((camera.activeCameraSet() == std::vector<int>{0, 1}));
    CHECK(rig.sessionId(0) != sessionA && rig.sessionId(0) != 0u);
    CHECK(camera.stickyLastError().empty() && camera.lastError().empty());
    CHECK(rig.opens("b") == 1 && rig.closes("b") == 0);
    CHECK(countEvents(mark, "camera_reopen_scheduled", "\"reason\":\"stalled\"") == 1);
    CHECK(countEvents(mark, "camera_reopen_attempt", "\"attempt\":1") == 1);
    CHECK(waitForEvents(mark, 1, "camera_reopen_success", "\"camera_index\":0"));

    // A reopened standby does not take the program.
    rig.sessions.stallSessions("b");
    CHECK(camera.recoverCamera(1, 64, 36, 30));
    CHECK(waitFor([&] { return rig.opens("b") == 2 && !rig.pendingOpen("b"); }));
    CHECK(rig.closes("b") == 1);
    CHECK(camera.activeCameraIndex() == 0 && camera.activeCameraStableKey() == "a");
    CHECK(rig.opens("a") == 2 && rig.closes("a") == 1);

    // No frame within the attempt's wait: the new session is closed, the job
    // stays with its backoff, and the program camera stays the program
    // although it has no session.
    rig.sessions.stallSessions("a");
    rig.sessions.update("a", [](SyntheticCameraDevice &script) { script.delivering = false; });
    mark = latestHelperEventSeq();
    CHECK(camera.recoverCamera(0, 64, 36, 30));
    CHECK(waitFor([&] {
      return contains(camera.stickyLastError(), "Camera delivered no frame within");
    }));
    CHECK(countEvents(mark, "camera_reopen_failure", "\"attempt\":1") == 1);
    CHECK(rig.opens("a") == 3 && rig.closes("a") == 3);
    CHECK(rig.pendingOpen("a"));
    CHECK(camera.activeCameraSet() == std::vector<int>{1});
    CHECK(camera.isRunning() && camera.activeCameraIndex() == 0);
    CHECK(camera.activeCameraStableKey() == "a");
    CHECK(camera.lastError().empty());
    CHECK(rig.opens("b") == 2 && rig.closes("b") == 1);
    // The program camera without a session is still wanted: no second job.
    CHECK(camera.recoverCamera(0, 64, 36, 30));
    CHECK(countEvents(mark, "camera_reopen_scheduled") == 1);

    // The device is back: its job is due at once and brings the camera back.
    rig.sessions.update("a", [](SyntheticCameraDevice &script) { script.delivering = true; });
    camera.noteDeviceConnected("a", "Camera a");
    CHECK(waitFor([&] {
      return camera.activeCameraSet() == std::vector<int>{0, 1} && !rig.pendingOpen("a");
    }));
    CHECK(camera.activeCameraIndex() == 0 && camera.activeCameraStableKey() == "a");
    CHECK(camera.stickyLastError().empty());
    CHECK(waitForEvents(mark, 1, "camera_reopen_success", "\"camera_index\":0"));
    CHECK(countEvents(mark, "camera_connected", "\"reopen_pending\":true") == 1);

    // A camera that is not open is not recovered.
    CHECK(!camera.recoverCamera(5, 64, 36, 30));
    camera.stop();
    CHECK(!camera.recoverCamera(0, 64, 36, 30));
  }

  // The index shifted while the camera was gone (replug): the reopened
  // session takes the device's new index, and the program follows the device.
  {
    Rig rig({device("a"), device("b"), device("c")});
    CameraSetController &camera = rig.camera;
    CHECK(camera.startSet({0}, 64, 36, 30));
    rig.sessions.stallSessions("a");
    rig.sessions.setOrder({"b", "a", "c"});
    CHECK(camera.recoverCamera(0, 64, 36, 30));
    CHECK(waitFor([&] { return rig.opens("a") == 2 && !rig.pendingOpen("a"); }));
    CHECK(camera.activeCameraIndex() == 1 && camera.activeCameraStableKey() == "a");
    CHECK(camera.activeCameraSet() == std::vector<int>{1});
    CHECK(rig.closes("a") == 1 && rig.opens("b") == 0);

    // Unplugged: the system reports it, the attempts find no device and open
    // nothing; the job waits for the device and reopens it where it then is.
    rig.sessions.stallSessions("a");
    rig.sessions.setOrder({"b", "c"});
    const uint64_t mark = latestHelperEventSeq();
    camera.noteDeviceDisconnected("a", "Camera a");
    CHECK(countEvents(mark, "camera_disconnected", "\"camera_index\":1") == 1);
    CHECK(camera.stickyLastError() == "device_disconnected");
    CHECK(rig.pendingOpen("a"));
    std::this_thread::sleep_for(milliseconds(700));
    CHECK(rig.opens("a") == 2 && rig.pendingOpen("a"));
    CHECK(countEvents(mark, "camera_reopen_attempt") == 0);
    rig.sessions.setOrder({"b", "c", "a"});
    camera.noteDeviceConnected("a", "Camera a");
    CHECK(waitFor([&] { return rig.opens("a") == 3 && !rig.pendingOpen("a"); }));
    CHECK(camera.activeCameraIndex() == 2 && camera.activeCameraStableKey() == "a");
    CHECK(camera.activeCameraSet() == std::vector<int>{2});
    // A device that is not open is none of ours.
    camera.noteDeviceDisconnected("b", "Camera b");
    CHECK(!rig.pendingOpen("b"));
  }
}

// The job list: one job per device, and a newer control call for the same
// device ends the older job, so no attempt follows it.
void testOneJobPerDevice() {
  {
    Rig rig({device("a"), device("b")});
    CameraSetController &camera = rig.camera;
    CHECK(camera.startSet({0, 1}, 64, 36, 30));

    // Scheduling twice is one job.
    rig.sessions.stallSessions("b");
    uint64_t mark = latestHelperEventSeq();
    CHECK(camera.recoverCamera(1, 64, 36, 30));
    CHECK(camera.recoverCamera(1, 64, 36, 30));
    CHECK(countEvents(mark, "camera_reopen_scheduled") == 1);
    CHECK(camera.pendingCameraOpens() == std::vector<std::string>{"b"});

    // A set that opens the device ends its job: the set's session stays the
    // only new one.
    CHECK(camera.startSet({0, 1}, 128, 72, 30));
    CHECK(camera.pendingCameraOpens().empty());
    CHECK(rig.opens("b") == 2 && rig.closes("b") == 1);
    std::this_thread::sleep_for(milliseconds(700));
    CHECK(rig.opens("b") == 2 && rig.closes("b") == 1);
    CHECK(countEvents(mark, "camera_reopen_attempt") == 0);

    // A start that opens the device ends its job.
    rig.sessions.stallSessions("b");
    mark = latestHelperEventSeq();
    CHECK(camera.recoverCamera(1, 128, 72, 30));
    CHECK(rig.pendingOpen("b"));
    CHECK(camera.start(1, 64, 36, 30));
    CHECK(camera.pendingCameraOpens().empty());
    CHECK(camera.activeCameraIndex() == 1);
    CHECK(rig.opens("b") == 3 && rig.closes("b") == 2);
    std::this_thread::sleep_for(milliseconds(700));
    CHECK(rig.opens("b") == 3 && rig.closes("b") == 2);
    CHECK(countEvents(mark, "camera_reopen_attempt") == 0);

    // A set that no longer asks for the device ends its job: the camera is
    // closed and stays closed.
    rig.sessions.stallSessions("a");
    mark = latestHelperEventSeq();
    CHECK(camera.recoverCamera(0, 128, 72, 30));
    CHECK(rig.pendingOpen("a"));
    CHECK(camera.startSet({1}, 64, 36, 30));
    CHECK(camera.pendingCameraOpens().empty());
    CHECK(rig.opens("a") == 2 && rig.closes("a") == 2);
    std::this_thread::sleep_for(milliseconds(700));
    CHECK(rig.opens("a") == 2 && camera.activeCameraSet() == std::vector<int>{1});
    CHECK(countEvents(mark, "camera_reopen_attempt") == 0);

    // A stop ends every job.
    rig.sessions.stallSessions("b");
    CHECK(camera.recoverCamera(1, 64, 36, 30));
    camera.stop();
    CHECK(camera.pendingCameraOpens().empty());
    std::this_thread::sleep_for(milliseconds(700));
    CHECK(rig.opens("b") == 3 && rig.closes("b") == 3);
  }

  // A control call on a device joins that device's running attempt instead
  // of opening a second session beside it; a call on another device does
  // not wait.
  {
    CameraSetTiming timing = testTiming();
    timing.reopenFirstFrameWait = milliseconds(6000);
    Rig rig({device("a"), device("b")}, timing);
    CameraSetController &camera = rig.camera;
    CHECK(camera.startSet({0, 1}, 64, 36, 30));
    rig.sessions.stallSessions("b");
    rig.sessions.update("b", [](SyntheticCameraDevice &script) { script.delivering = false; });
    CHECK(camera.recoverCamera(1, 64, 36, 30));
    // The attempt opened its session and waits for the first frame.
    CHECK(waitFor([&] { return rig.sessions.opensOf("b") == 2; }));

    std::atomic<bool> returned{false};
    std::atomic<bool> result{false};
    std::thread call([&] {
      result = camera.start(1, 64, 36, 30);
      returned = true;
    });
    std::this_thread::sleep_for(milliseconds(250));
    CHECK(!returned);

    const auto asked = steady_clock::now();
    CHECK(camera.start(0, 64, 36, 30));
    CHECK(steady_clock::now() - asked < milliseconds(2000));
    CHECK(!returned);

    rig.sessions.update("b", [](SyntheticCameraDevice &script) { script.delivering = true; });
    CHECK(waitFor([&] { return returned.load(); }));
    call.join();
    CHECK(result);
    CHECK(camera.activeCameraIndex() == 1 && camera.activeCameraStableKey() == "b");
    CHECK(rig.sessions.opensOf("b") == 2 && rig.opens("b") == 2 && rig.closes("b") == 1);
    CHECK(camera.pendingCameraOpens().empty());
  }
}


// Cameras by device (rule R6): sessions and the program camera are held by
// device id. A call that names a camera by its stable key hits that device
// when the list changed its order, whatever index travels along; an index
// alone means the device at that position of the list as last enumerated.
void testCamerasByDevice() {
  {
    Rig rig({device("a"), device("b"), device("c")});
    CameraSetController &camera = rig.camera;
    CHECK(camera.startCameraDeviceSet({{"a", 0}, {"b", 1}, {"c", 2}}, 64, 36, 30));
    CHECK(camera.activeCameraStableKey() == "a" && camera.activeCameraIndex() == 0);
    CHECK(waitFor([&] {
      return rig.fillFrom({"a", 0}) != 0 && rig.fillFrom({"b", 1}) != 0 &&
             rig.fillFrom({"c", 2}) != 0;
    }));
    const uint64_t sessionA = rig.sessionIdOf("a");
    const uint64_t sessionB = rig.sessionIdOf("b");
    const uint64_t sessionC = rig.sessionIdOf("c");
    const auto untouched = [&] {
      return rig.opens("a") == 1 && rig.opens("b") == 1 && rig.opens("c") == 1 &&
             rig.closes("a") == 0 && rig.closes("b") == 0 && rig.closes("c") == 0 &&
             rig.sessionIdOf("a") == sessionA && rig.sessionIdOf("b") == sessionB &&
             rig.sessionIdOf("c") == sessionC;
    };

    rig.sessions.setOrder({"c", "a", "b"});
    // A cut by stable key with an index that names another camera (index 0
    // is camera a in the list as last enumerated, camera c in the new one):
    // camera b, the device the key names.
    CHECK(camera.setProgramCameraDevice({"b", 0}));
    CHECK(camera.activeCameraStableKey() == "b" && camera.programCamera().stableKey == "b");
    // Not enumerated since the reorder: an index alone still means the list
    // as last enumerated (index 0 was camera a).
    CHECK(camera.setProgramCamera(0));
    CHECK(camera.activeCameraStableKey() == "a" && camera.activeCameraIndex() == 0);
    // Enumerated: every index is the one of the new list; no session moved.
    {
      const auto cameras = camera.listCameras();
      CHECK(cameras.size() == 3u && cameras[1].stableKey == "a" && cameras[1].active);
      CHECK(!cameras[0].active && !cameras[2].active);
    }
    CHECK(camera.activeCameraIndex() == 1 && camera.programCamera().cameraIndex == 1);
    CHECK((camera.activeCameraSet() == std::vector<int>{0, 1, 2}));
    CHECK(rig.indexOf("c") == 0 && rig.indexOf("a") == 1 && rig.indexOf("b") == 2);
    CHECK(camera.setProgramCamera(0));
    CHECK(camera.activeCameraStableKey() == "c" && camera.activeCameraIndex() == 0);
    {
      // The program feed is the device's own picture.
      VideoFrame frame;
      CHECK(waitFor([&] { return camera.copyLatestFrameIfNew(0u, frame); }));
      CHECK(frame.rgba.front() == fillOf("c"));
    }

    // The frame of one camera (picture-in-picture) by its device; by index
    // alone, the device at that position of the list.
    CHECK(rig.fillFrom({"a", 0}) == fillOf("a") && rig.fillFrom({"b", 0}) == fillOf("b") &&
          rig.fillFrom({"c", 1}) == fillOf("c"));
    CHECK(rig.fillFrom({"", 2}) == fillOf("b") && rig.fillFrom({"", 0}) == fillOf("c"));
    CHECK(rig.fillFrom({"missing", 0}) == 0 && rig.fillFrom({"", 7}) == 0);
    {
      VideoFrame frame;
      CHECK(camera.copyLatestFrameFrom(1, 0u, frame) && frame.rgba.front() == fillOf("a"));
    }

    // A key that is not open or not listed is refused; the index beside it
    // is never used.
    CHECK(!camera.setProgramCameraDevice({"missing", 1}));
    CHECK(camera.lastError() == "Requested program camera is not open.");
    CHECK(camera.activeCameraStableKey() == "c");
    CHECK(!camera.startCameraDevice({"missing", 1}, 64, 36, 30));
    CHECK(camera.lastError() == "Requested camera is not available.");
    CHECK(!camera.selectCameraDevice({"missing", 1}));
    CHECK(camera.activeCameraStableKey() == "c" && untouched());

    // start and select of an open camera by key: only the program moves.
    CHECK(camera.startCameraDevice({"b", 1}, 64, 36, 30));
    CHECK(camera.activeCameraStableKey() == "b" && camera.activeCameraIndex() == 2);
    CHECK(camera.selectCameraDevice({"a", 0}));
    CHECK(camera.activeCameraStableKey() == "a" && camera.activeCameraIndex() == 1);
    CHECK(untouched());

    // The set sent again with the indices of the old list and the same
    // stable keys (the bridge's replay): every camera is kept, the program
    // stays. By index only it names the cameras at those positions of the
    // current list: the same three devices.
    CHECK(camera.startCameraDeviceSet({{"a", 0}, {"b", 1}, {"c", 2}}, 64, 36, 30));
    CHECK(untouched() && camera.activeCameraStableKey() == "a");
    CHECK(camera.startSet({0, 1, 2}, 64, 36, 30));
    CHECK(untouched() && camera.activeCameraStableKey() == "a");
    CHECK(camera.lastError().empty());
    // A stale index with its key keeps the camera; the same index alone
    // names another device, so the set changes.
    CHECK(camera.startCameraDeviceSet({{"a", 0}, {"b", 1}}, 64, 36, 30));
    CHECK(rig.closes("c") == 1 && rig.closes("a") == 0 && rig.closes("b") == 0);
    CHECK(rig.sessionIdOf("a") == sessionA && rig.sessionIdOf("b") == sessionB);
    CHECK(camera.activeCameraStableKey() == "a");

    // A stall recovery by stable key reopens that device and no other.
    rig.sessions.stallSessions("b");
    CHECK(camera.recoverCameraDevice({"b", 1}, 64, 36, 30));
    CHECK(waitFor([&] { return rig.opens("b") == 2 && !rig.pendingOpen("b"); }));
    CHECK(rig.closes("b") == 1 && rig.sessionIdOf("a") == sessionA && rig.closes("a") == 0);
    CHECK(camera.activeCameraStableKey() == "a" && rig.indexOf("b") == 2);
    CHECK(!camera.recoverCameraDevice({"c", 0}, 64, 36, 30));
  }

  // A camera that comes back under a list index another open camera had
  // before (unplugged from the front of the list, plugged in again at its
  // end) takes its own place: the other camera keeps its session, and the
  // program stays where it is.
  {
    Rig rig({device("a"), device("b"), device("c")});
    CameraSetController &camera = rig.camera;
    CHECK(camera.startSet({0, 1, 2}, 64, 36, 30));
    CHECK(camera.setProgramCamera(1));
    const uint64_t sessionB = rig.sessionIdOf("b");
    const uint64_t sessionC = rig.sessionIdOf("c");
    rig.sessions.stallSessions("a");
    rig.sessions.setOrder({"b", "c"});
    camera.noteDeviceDisconnected("a", "Camera a");
    CHECK(rig.pendingOpen("a"));
    rig.sessions.setOrder({"b", "c", "a"});
    camera.noteDeviceConnected("a", "Camera a");
    CHECK(waitFor([&] { return rig.opens("a") == 2 && !rig.pendingOpen("a"); }));
    CHECK(rig.closes("a") == 1);
    CHECK(rig.opens("c") == 1 && rig.closes("c") == 0 && rig.sessionIdOf("c") == sessionC);
    CHECK(rig.opens("b") == 1 && rig.closes("b") == 0 && rig.sessionIdOf("b") == sessionB);
    CHECK(camera.activeCameraStableKey() == "b" && camera.activeCameraIndex() == 0);
    CHECK((camera.activeCameraSet() == std::vector<int>{0, 1, 2}));
    CHECK(rig.indexOf("b") == 0 && rig.indexOf("c") == 1 && rig.indexOf("a") == 2);
    CHECK(waitFor([&] { return rig.fillFrom({"a", 0}) == fillOf("a"); }));
    CHECK(rig.fillFrom({"", 2}) == fillOf("a") && rig.fillFrom({"", 1}) == fillOf("c"));
  }
}

// A set that no longer holds the camera on air: its successor counts as open
// with its first frame. Until then, at most the warm switch's wait, the
// camera on air stays committed and keeps the program; it is closed after.
void testSetDropsProgramCamera() {
  SyntheticCameraDevice slow = device("b");
  slow.firstFrameDelay = milliseconds(200);
  Rig rig({device("a"), slow, silentDevice("c")});
  CameraSetController &camera = rig.camera;
  CHECK(camera.startSet({0}, 64, 36, 30));
  VideoFrame frame;
  CHECK(waitFor([&] { return camera.copyLatestFrame(frame); }));

  // While the set waits for camera b's first frame, camera a is on air.
  std::atomic<bool> sampled{false};
  std::atomic<bool> aOnAirMeanwhile{false};
  std::thread sampler([&] {
    std::this_thread::sleep_for(milliseconds(80));
    aOnAirMeanwhile = camera.activeCameraStableKey() == "a" && rig.closes("a") == 0 &&
                      rig.opens("b") == 1 && rig.fillFrom({"a", 0}) == fillOf("a");
    sampled = true;
  });
  const auto asked = steady_clock::now();
  CHECK(camera.startSet({1}, 64, 36, 30));
  const auto took = steady_clock::now() - asked;
  sampler.join();
  CHECK(sampled && aOnAirMeanwhile);
  CHECK(took >= milliseconds(190) && took < milliseconds(390));
  // The program moved to a camera that has a picture; then camera a closed.
  CHECK(camera.activeCameraStableKey() == "b" && rig.fillFrom({"b", 1}) == fillOf("b"));
  CHECK(rig.closes("a") == 1 && camera.activeCameraSet() == std::vector<int>{1});
  {
    const std::vector<std::string> log = rig.sessions.log();
    CHECK(positionOf(log, "open:b", 1) < positionOf(log, "close:a", 1));
  }
  CHECK(camera.lastError().empty());

  // A successor that delivers nothing: the set stands after the wait, as
  // asked for (the explicit set decides; no camera is kept that was dropped).
  const auto askedSilent = steady_clock::now();
  CHECK(camera.startSet({2}, 64, 36, 30));
  CHECK(steady_clock::now() - askedSilent >= milliseconds(390));
  CHECK(camera.activeCameraStableKey() == "c" && rig.closes("b") == 1);
  CHECK(camera.activeCameraSet() == std::vector<int>{2});

  // No camera on air with a picture: nothing to wait for.
  const auto askedBack = steady_clock::now();
  CHECK(camera.startSet({0}, 64, 36, 30));
  CHECK(steady_clock::now() - askedBack < milliseconds(300));
  CHECK(camera.activeCameraStableKey() == "a" && rig.closes("c") == 1);

  // The camera on air stays in the set: a new camera beside it is committed
  // at once, the program does not move and nothing waits.
  const auto askedAdd = steady_clock::now();
  CHECK(camera.startSet({1, 0}, 64, 36, 30));
  CHECK(steady_clock::now() - askedAdd < milliseconds(190));
  CHECK(camera.activeCameraStableKey() == "a");
  CHECK((camera.activeCameraSet() == std::vector<int>{0, 1}));
}


// How long a call that opens nothing may take while another call waits in a
// backend open of kSlowOpen.
const milliseconds kSlowOpen{700};
const milliseconds kAnswerBound{300};

SyntheticCameraDevice slowDevice(const std::string &key) {
  SyntheticCameraDevice result = device(key);
  result.openDelay = kSlowOpen;
  return result;
}

// Opens beside control (rule R9), with the calls of the control server but
// no job: the call that opens runs on a thread of the test, as a job's call
// does. While it waits in the backend's open, a cut, a frame and the status
// are answered; and the cut is not undone when the open ends: the camera
// that was opening stays open as a standby.
void testCutBesideAStart() {
  Rig rig({device("a"), slowDevice("b"), device("c")});
  CameraSetController &camera = rig.camera;
  CHECK(camera.startSet({0, 2}, 64, 36, 30));
  CHECK(waitFor([&] { return rig.frames(0) > 0u && rig.frames(2) > 0u; }));
  CHECK(camera.activeCameraStableKey() == "a");

  const uint64_t eventsBefore = latestHelperEventSeq();
  std::atomic<bool> started{false};
  std::atomic<bool> returned{false};
  std::thread opener([&] {
    started = camera.start(1, 64, 36, 30);
    returned = true;
  });
  CHECK(waitFor([&] { return rig.pendingOpen("b"); }));

  const auto asked = steady_clock::now();
  CHECK(camera.setProgramCamera(2));
  CHECK(camera.isRunning() && camera.activeCameraStableKey() == "c");
  CHECK(camera.openCameraStatus().size() == 2u);
  CHECK(rig.fillFrom({"c", 2}) == fillOf("c"));
  VideoFrame program;
  CHECK(camera.copyLatestFrame(program) && program.rgba.front() == fillOf("c"));
  CHECK(steady_clock::now() - asked < kAnswerBound);
  // All of that while the open still waited.
  CHECK(!returned);

  opener.join();
  CHECK(started);
  // The last choice wins: the program stays where the cut put it.
  CHECK(camera.activeCameraStableKey() == "c" && camera.activeCameraIndex() == 2);
  CHECK(camera.pendingProgramCameraIndex() == -1);
  CHECK(rig.sessionIdOf("b") != 0u && rig.opens("b") == 1 && rig.closes("b") == 0);
  CHECK((camera.activeCameraSet() == std::vector<int>{0, 1, 2}));
  CHECK(camera.lastError().empty() && camera.stickyLastError().empty());
  CHECK(waitFor([&] { return rig.frames(1) > 0u; }));
  // Its first frame moves nothing either.
  CHECK(camera.activeCameraStableKey() == "c");
  CHECK(countEvents(eventsBefore, "camera_program_switched") == 0);
  CHECK(waitForEvents(eventsBefore, 1, "camera_program_switch_cancelled", "program_choice"));

  // Without a cut beside it the camera takes the program as before.
  rig.sessions.update("b", [](SyntheticCameraDevice &script) { script.openDelay = milliseconds(0); });
  CHECK(camera.startSet({0, 2}, 64, 36, 30));
  CHECK(camera.start(1, 64, 36, 30));
  CHECK(camera.activeCameraStableKey() == "b");
}

// A start that was asked for before a cut and runs after it (a queued job):
// the camera opens, or stays open, as a standby. Asked for after the cut, it
// takes the program.
void testStartAskedBeforeACut() {
  Rig rig({device("a"), device("b"), device("c"), device("d")});
  CameraSetController &camera = rig.camera;
  CHECK(camera.startSet({0, 1, 2}, 64, 36, 30));
  CHECK(waitFor([&] { return rig.frames(0) > 0u && rig.frames(1) > 0u && rig.frames(2) > 0u; }));

  // An open camera: only the pointer would move.
  uint64_t asked = camera.programChoiceCount();
  CHECK(camera.setProgramCamera(2));
  CHECK(camera.programChoiceCount() == asked + 1u);
  CHECK(camera.startCameraDeviceAsOf({"b", 1}, 64, 36, 30, asked));
  CHECK(camera.activeCameraStableKey() == "c");
  CHECK(camera.startCameraDeviceAsOf({"b", 1}, 64, 36, 30, camera.programChoiceCount()));
  CHECK(camera.activeCameraStableKey() == "b");

  // A closed camera: it opens beside the others and waits for nothing.
  asked = camera.programChoiceCount();
  CHECK(camera.selectCameraDevice({"a", 0}));
  CHECK(camera.programChoiceCount() == asked + 1u);
  const uint64_t eventsBefore = latestHelperEventSeq();
  CHECK(camera.startCameraDeviceAsOf({"d", 3}, 64, 36, 30, asked));
  CHECK(camera.activeCameraStableKey() == "a" && camera.pendingProgramCameraIndex() == -1);
  CHECK(rig.sessionIdOf("d") != 0u && rig.opens("d") == 1);
  CHECK(countEvents(eventsBefore, "camera_program_switch_pending") == 0);
  CHECK(waitFor([&] { return rig.frames(3) > 0u; }));
  CHECK(camera.activeCameraStableKey() == "a");

  // The cut ended a pending switch itself; a start asked before that cut
  // does not end the switch a later call set up.
  rig.sessions.update("c", [](SyntheticCameraDevice &script) { script.delivering = false; });
  CHECK(camera.startSet({0, 1, 3}, 64, 36, 30));
  asked = camera.programChoiceCount();
  CHECK(camera.setProgramCamera(1));
  CHECK(camera.start(2, 64, 36, 30));
  CHECK(camera.pendingProgramCameraIndex() == 2 && camera.activeCameraStableKey() == "b");
  CHECK(camera.startCameraDeviceAsOf({"d", 3}, 64, 36, 30, asked));
  CHECK(camera.pendingProgramCameraIndex() == 2 && camera.activeCameraStableKey() == "b");

  // An open standby that has no frame yet (it is still starting): asked for
  // before a cut, it gets no pending switch; asked for after it, it does.
  camera.stop();
  rig.sessions.update("d", [](SyntheticCameraDevice &script) { script.delivering = false; });
  CHECK(camera.startSet({0, 1, 3}, 64, 36, 30));
  CHECK(waitFor([&] { return rig.frames(0) > 0u && rig.frames(1) > 0u; }));
  asked = camera.programChoiceCount();
  CHECK(camera.setProgramCamera(1));
  CHECK(camera.startCameraDeviceAsOf({"d", 3}, 64, 36, 30, asked));
  CHECK(camera.pendingProgramCameraIndex() == -1 && camera.activeCameraStableKey() == "b");
  CHECK(camera.startCameraDeviceAsOf({"d", 3}, 64, 36, 30, camera.programChoiceCount()));
  CHECK(camera.pendingProgramCameraIndex() == 3 && camera.activeCameraStableKey() == "b");

  // Nothing runs: there is no program a choice could hold.
  camera.stop();
  CHECK(camera.startCameraDeviceAsOf({"a", 0}, 64, 36, 30, 0u));
  CHECK(camera.activeCameraStableKey() == "a");
}

// A camera set that waits in the backend's open of one camera while the
// program is cut to another: the set leaves the program where the cut put it.
void testCutBesideASet() {
  Rig rig({device("a"), slowDevice("b"), device("c")});
  CameraSetController &camera = rig.camera;
  CHECK(camera.startSet({0, 2}, 64, 36, 30));
  CHECK(waitFor([&] { return rig.frames(0) > 0u && rig.frames(2) > 0u; }));

  std::atomic<bool> stands{false};
  std::atomic<bool> returned{false};
  std::thread opener([&] {
    stands = camera.startSet({0, 1, 2}, 64, 36, 30);
    returned = true;
  });
  CHECK(waitFor([&] { return rig.pendingOpen("b"); }));
  const auto asked = steady_clock::now();
  CHECK(camera.setProgramCamera(2));
  CHECK(steady_clock::now() - asked < kAnswerBound);
  CHECK(!returned);
  opener.join();
  CHECK(stands);
  CHECK(camera.activeCameraStableKey() == "c");
  CHECK((camera.activeCameraSet() == std::vector<int>{0, 1, 2}));
  CHECK(rig.opens("a") == 1 && rig.opens("b") == 1 && rig.opens("c") == 1);
  CHECK(rig.closes("a") == 0 && rig.closes("c") == 0);
}

// A set that drops the camera on air waits for its successor's first frame.
// A cut during that wait to a camera that stays open keeps the program: the
// set does not move it to the successor it was waiting for.
void testCutWhileASetWaitsForItsSuccessor() {
  CameraSetTiming timing = testTiming();
  timing.warmFirstFrameWait = milliseconds(600);
  Rig rig({device("a"), silentDevice("b"), device("c")}, timing);
  CameraSetController &camera = rig.camera;
  CHECK(camera.startSet({0, 2}, 64, 36, 30));
  CHECK(waitFor([&] { return rig.frames(0) > 0u && rig.frames(2) > 0u; }));
  CHECK(camera.activeCameraStableKey() == "a");

  std::atomic<bool> stands{false};
  std::atomic<bool> returned{false};
  std::thread opener([&] {
    // Without camera a: its successor is b, the first camera asked for, and
    // b delivers nothing.
    stands = camera.startSet({1, 2}, 64, 36, 30);
    returned = true;
  });
  // The set has opened b and waits for its frame; a is still on air.
  CHECK(waitFor([&] { return rig.opens("b") == 1; }));
  std::this_thread::sleep_for(milliseconds(100));
  CHECK(!returned && camera.activeCameraStableKey() == "a");
  CHECK(camera.setProgramCamera(2));
  opener.join();
  CHECK(stands);
  CHECK(camera.activeCameraStableKey() == "c");
  CHECK((camera.activeCameraSet() == std::vector<int>{1, 2}));
  CHECK(rig.closes("a") == 1 && rig.closes("c") == 0);
}

// A stop is answered while a start waits in the backend's open, and ends
// that start: nothing runs afterwards and the session it opened is closed.
void testStopBesideAStart() {
  Rig rig({device("a"), slowDevice("b")});
  CameraSetController &camera = rig.camera;
  CHECK(camera.startSet({0}, 64, 36, 30));
  CHECK(waitFor([&] { return rig.frames(0) > 0u; }));

  std::atomic<bool> started{true};
  std::atomic<bool> returned{false};
  std::thread opener([&] {
    started = camera.start(1, 64, 36, 30);
    returned = true;
  });
  CHECK(waitFor([&] { return rig.pendingOpen("b"); }));
  const auto asked = steady_clock::now();
  camera.stop();
  CHECK(!camera.isRunning());
  CHECK(steady_clock::now() - asked < kAnswerBound);
  CHECK(!returned);
  opener.join();
  CHECK(!started);
  CHECK(camera.lastError() == "The camera was stopped before it delivered a frame.");
  CHECK(!camera.isRunning() && camera.activeCameraSet().empty());
  CHECK(rig.opens("a") == rig.closes("a") && rig.opens("b") == rig.closes("b"));
}

// The same control calls on the test camera (SyntheticCameraSource) and on
// the controller give the same result, set, program camera and session
// counts: the replica the scenario tests run on follows the real logic.
void testSameAsTestCamera() {
  SyntheticCameraDevice failing = device("c");
  failing.openFails = true;
  SyntheticCameraDevice picky = device("d");
  picky.openFailsAtWidths = {128};
  const std::vector<SyntheticCameraDevice> devices{device("a"), device("b"), failing, picky};

  SyntheticCameraSource replica(devices);
  Rig rig(devices);
  CameraSetController &camera = rig.camera;

  int step = 0;
  const auto same = [&](bool replicaResult, bool controllerResult) {
    ++step;
    const auto fail = [&](const char *what) {
      std::cerr << "camera_set_controller_test: step " << step << " differs from the test camera: "
                << what << "\n";
      std::exit(1);
    };
    if (replicaResult != controllerResult) {
      fail("result");
    }
    if (replica.isRunning() != camera.isRunning()) {
      fail("running");
    }
    if (replica.activeCameraIndex() != camera.activeCameraIndex()) {
      fail("program index");
    }
    if (replica.activeCameraStableKey() != camera.activeCameraStableKey()) {
      fail("program stable key");
    }
    if (replica.activeCameraSet() != camera.activeCameraSet()) {
      fail("open set");
    }
    if (replica.pendingProgramCameraIndex() != camera.pendingProgramCameraIndex()) {
      fail("pending switch");
    }
    if (replica.lastError() != camera.lastError()) {
      fail("last error");
    }
    if (replica.stickyLastError() != camera.stickyLastError()) {
      fail("sticky error");
    }
    const std::map<std::string, CameraSessionCounts> expected = replica.cameraSessions();
    const std::map<std::string, CameraSessionCounts> actual = rig.ledger.snapshot();
    for (const std::string key : {"a", "b", "c", "d"}) {
      const auto want = expected.find(key);
      const auto got = actual.find(key);
      const uint64_t wantOpens = want == expected.end() ? 0u : want->second.opens;
      const uint64_t wantCloses = want == expected.end() ? 0u : want->second.closes;
      const uint64_t gotOpens = got == actual.end() ? 0u : got->second.opens;
      const uint64_t gotCloses = got == actual.end() ? 0u : got->second.closes;
      if (wantOpens != gotOpens || wantCloses != gotCloses) {
        fail("session counts");
      }
    }
  };

  same(replica.startSet({0}, 64, 36, 30), camera.startSet({0}, 64, 36, 30));
  same(replica.startSet({0}, 64, 36, 30), camera.startSet({0}, 64, 36, 30));
  same(replica.startSet({0, 1}, 64, 36, 30), camera.startSet({0, 1}, 64, 36, 30));
  same(replica.setProgramCamera(1), camera.setProgramCamera(1));
  same(replica.startSet({0, 1}, 64, 36, 30), camera.startSet({0, 1}, 64, 36, 30));
  // A set with a camera that does not open, and one that asks only for it.
  same(replica.startSet({0, 1, 2}, 64, 36, 30), camera.startSet({0, 1, 2}, 64, 36, 30));
  same(replica.startSet({1}, 64, 36, 30), camera.startSet({1}, 64, 36, 30));
  // Warm switches: to a closed camera, back to the open one, to a failing one.
  same(replica.start(0, 64, 36, 30), camera.start(0, 64, 36, 30));
  same(replica.start(1, 64, 36, 30), camera.start(1, 64, 36, 30));
  same(replica.start(2, 64, 36, 30), camera.start(2, 64, 36, 30));
  same(replica.setProgramCamera(3), camera.setProgramCamera(3));
  same(replica.selectCamera(0), camera.selectCamera(0));
  // A re-plan: every open camera in another size, then one that refuses it.
  same(replica.reopen(96, 54, 30), camera.reopen(96, 54, 30));
  same(replica.startSet({0, 3}, 96, 54, 30), camera.startSet({0, 3}, 96, 54, 30));
  same(replica.reopen(128, 72, 30), camera.reopen(128, 72, 30));
  same(replica.start(3, 64, 36, 30), camera.start(3, 64, 36, 30));
  same(replica.startSet({2}, 64, 36, 30), camera.startSet({2}, 64, 36, 30));
  same(replica.start(1, 64, 36, 30), camera.start(1, 64, 36, 30));

  // Cameras by device: the list changes its order under open cameras, and
  // the calls name devices by stable key with an index of the old list, by
  // index alone, and after the list was read again.
  same(replica.startSet({0, 1, 3}, 64, 36, 30), camera.startSet({0, 1, 3}, 64, 36, 30));
  const std::vector<std::string> reordered{"d", "c", "a", "b"};
  replica.setDeviceOrder(reordered);
  rig.sessions.setOrder(reordered);
  same(true, true);
  // The index beside each key names another camera in the list as last
  // enumerated: only the key can be meant.
  same(replica.setProgramCameraDevice({"d", 0}), camera.setProgramCameraDevice({"d", 0}));
  same(replica.setProgramCamera(0), camera.setProgramCamera(0));
  same(replica.setProgramCameraDevice({"c", 1}), camera.setProgramCameraDevice({"c", 1}));
  same(replica.startCameraDevice({"b", 0}, 64, 36, 30),
       camera.startCameraDevice({"b", 0}, 64, 36, 30));
  same(replica.setProgramCamera(0), camera.setProgramCamera(0));
  same(replica.setProgramCameraDevice({"a", 0}), camera.setProgramCameraDevice({"a", 0}));
  same(replica.selectCameraDevice({"b", 1}), camera.selectCameraDevice({"b", 1}));
  same(replica.selectCameraDevice({"x", 0}), camera.selectCameraDevice({"x", 0}));
  same(replica.startCameraDeviceSet({{"a", 0}, {"b", 1}, {"d", 3}}, 64, 36, 30),
       camera.startCameraDeviceSet({{"a", 0}, {"b", 1}, {"d", 3}}, 64, 36, 30));
  same(replica.startSet({2, 3}, 64, 36, 30), camera.startSet({2, 3}, 64, 36, 30));
  same(replica.startCameraDeviceSet({{"c", 1}}, 64, 36, 30),
       camera.startCameraDeviceSet({{"c", 1}}, 64, 36, 30));
  same(replica.startCameraDeviceSet({{"c", 1}, {"x", 9}, {"d", 0}}, 64, 36, 30),
       camera.startCameraDeviceSet({{"c", 1}, {"x", 9}, {"d", 0}}, 64, 36, 30));
  same(replica.startCameraDevice({"x", 0}, 64, 36, 30),
       camera.startCameraDevice({"x", 0}, 64, 36, 30));
  same(replica.reopen(96, 54, 30), camera.reopen(96, 54, 30));
  // The last program choice wins: a start asked for before a cut leaves the
  // program where the cut put it, for an open camera and for a closed one;
  // asked for after it, the start takes the program. (The cameras deliver
  // before each start: a start right after an open would find no frame on
  // the controller and one on the test camera, which has it with the open.)
  same(replica.startCameraDeviceSet({{"a", 2}, {"d", 0}}, 96, 54, 30),
       camera.startCameraDeviceSet({{"a", 2}, {"d", 0}}, 96, 54, 30));
  CHECK(waitFor([&] { return rig.frames(0) > 0u && rig.frames(2) > 0u; }));
  CHECK(replica.programChoiceCount() == camera.programChoiceCount());
  const uint64_t asked = camera.programChoiceCount();
  same(replica.setProgramCameraDevice({"a", 2}), camera.setProgramCameraDevice({"a", 2}));
  CHECK(replica.programChoiceCount() == camera.programChoiceCount());
  CHECK(camera.programChoiceCount() == asked + 1u);
  same(replica.startCameraDeviceAsOf({"d", 0}, 96, 54, 30, asked),
       camera.startCameraDeviceAsOf({"d", 0}, 96, 54, 30, asked));
  same(replica.startCameraDeviceAsOf({"b", 3}, 96, 54, 30, asked),
       camera.startCameraDeviceAsOf({"b", 3}, 96, 54, 30, asked));
  CHECK(camera.activeCameraStableKey() == "a");
  CHECK(waitFor([&] { return rig.frames(3) > 0u; }));
  same(replica.startCameraDeviceAsOf({"d", 0}, 96, 54, 30, replica.programChoiceCount()),
       camera.startCameraDeviceAsOf({"d", 0}, 96, 54, 30, camera.programChoiceCount()));
  CHECK(camera.activeCameraStableKey() == "d");
  replica.stop();
  camera.stop();
  same(true, true);
}

}  // namespace

int main() {
  testApplySet();
  testFailedOpenChangesNothingThatRuns();
  testWarmSwitch();
  testStartTimeout();
  testReopenCompletion();
  testOneJobPerDevice();
  testCamerasByDevice();
  testSetDropsProgramCamera();
  testCutBesideAStart();
  testStartAskedBeforeACut();
  testCutBesideASet();
  testCutWhileASetWaitsForItsSuccessor();
  testStopBesideAStart();
  testSameAsTestCamera();
  std::cout << "camera_set_controller_test passed\n";
  return 0;
}
