// The real program loop (runFramePipeline) on its own thread with the
// synthetic camera, the stub screen source and the stub recorder, driven
// through handleRpc like the control server does. No device, no socket, no
// port: the frame store the outputs read is checked directly. Runs about
// sixty seconds of wall time, most of it in the stall and slow-start
// checks.
#include "capture/camera_synthetic.h"
#include "capture/screen_capture_stub.h"
#include "compose/program_geometry.h"
#include "control/control_server.h"
#include "framebus_reader.h"
#include "pipeline/camera_stall_watch.h"
#include "pipeline/frame_pipeline.h"
#include "preview/preview_frame_store.h"
#include "recorder/meeting_recorder.h"
#include "util/helper_event_log.h"
#include "util/json_utils.h"

#include <array>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <functional>
#include <iostream>
#include <map>
#include <mutex>
#include <optional>
#include <random>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

namespace {

using broadify::meeting::CameraCaptureFormat;
using broadify::meeting::MeetingRecorder;
using broadify::meeting::MeetingState;
using broadify::meeting::Options;
using broadify::meeting::PreviewFrame;
using broadify::meeting::PreviewFrameStore;
using broadify::meeting::StubScreenCaptureSource;
using broadify::meeting::SyntheticCameraDevice;
using broadify::meeting::SyntheticCameraSource;
using broadify::meeting::extractIntField;
using broadify::meeting::extractObjectField;
using broadify::meeting::extractStringField;
using std::chrono::milliseconds;
using std::chrono::steady_clock;

using Rgb = std::array<uint8_t, 3>;
constexpr Rgb kCameraAColor{220, 30, 30};
constexpr Rgb kCameraBColor{30, 200, 60};
// Camera B after it switched to another mode: the colour only marks the
// frames of the new size.
constexpr Rgb kCameraBNewModeColor{40, 90, 220};
constexpr Rgb kCameraCColor{230, 200, 30};

SyntheticCameraDevice device(const std::string &stableKey, const Rgb &color) {
  SyntheticCameraDevice result;
  result.stableKey = stableKey;
  result.label = stableKey;
  result.color = color;
  return result;
}

// Polls `condition` every 10 ms until it holds or `timeout` has passed.
bool waitUntil(const std::function<bool()> &condition, milliseconds timeout) {
  const auto deadline = steady_clock::now() + timeout;
  while (!condition()) {
    if (steady_clock::now() >= deadline) {
      return false;
    }
    std::this_thread::sleep_for(milliseconds(10));
  }
  return true;
}

// Centre pixel of the stored program frame, if there is one.
std::optional<Rgb> centerColor(const PreviewFrameStore &store) {
  PreviewFrame frame;
  if (!store.copyLatest(frame) || frame.width == 0u || frame.height == 0u) {
    return std::nullopt;
  }
  const size_t offset =
      (static_cast<size_t>(frame.height / 2u) * frame.width + frame.width / 2u) * 4u;
  return Rgb{frame.rgba[offset], frame.rgba[offset + 1u], frame.rgba[offset + 2u]};
}

// Centre pixel of the picture-in-picture inset of the stored program frame
// (cameraPipInsetGeometry for a PiP camera of the program's aspect ratio),
// if there is a frame.
std::optional<Rgb> pipInsetColor(const PreviewFrameStore &store) {
  PreviewFrame frame;
  if (!store.copyLatest(frame) || frame.width == 0u || frame.height == 0u) {
    return std::nullopt;
  }
  const broadify::meeting::CameraPipInsetGeometry inset =
      broadify::meeting::cameraPipInsetGeometry(frame.width, frame.height, frame.width,
                                                frame.height);
  if (!inset.visible) {
    return std::nullopt;
  }
  const size_t offset = (static_cast<size_t>(inset.y + inset.height / 2u) * frame.width +
                         inset.x + inset.width / 2u) *
                        4u;
  return Rgb{frame.rgba[offset], frame.rgba[offset + 1u], frame.rgba[offset + 2u]};
}

bool sameColor(const std::optional<Rgb> &color, const Rgb &expected) {
  if (!color) {
    return false;
  }
  for (size_t channel = 0; channel < 3u; ++channel) {
    if (std::abs(static_cast<int>((*color)[channel]) - static_cast<int>(expected[channel])) > 3) {
      return false;
    }
  }
  return true;
}

int sessions(const std::map<std::string, int> &counts, const std::string &stableKey) {
  const auto entry = counts.find(stableKey);
  return entry == counts.end() ? 0 : entry->second;
}

bool shows(const PreviewFrameStore &store, const Rgb &expected) {
  const std::optional<Rgb> color = centerColor(store);
  if (!color) {
    return false;
  }
  for (size_t channel = 0; channel < 3u; ++channel) {
    if (std::abs(static_cast<int>((*color)[channel]) - static_cast<int>(expected[channel])) > 3) {
      return false;
    }
  }
  return true;
}

// The test camera with three traits of the device backends. Their stop: they
// stop running at once but return only after closing every session
// (stopRunning, capture-thread joins), and they can take their lock late;
// `whileStopping` runs before and after the stop. Their pending opens (macOS:
// a reopen job waits or runs): set by setPendingOpens. Their sessions: the
// macOS backend reports them (the stall watch's startup grace), the Windows
// backend does not. Unless a check sets `reportsSessions`, the test camera
// reports none, so the stall checks of a camera that ran and then stopped
// follow the rules without a grace (as on Windows) and need not wait it out.
// `sessionAgeMs` reports every session as started that much earlier, so the
// grace of a session without frames ends sooner (the part after a first
// frame stays).
class DeviceLikeCameraSource : public SyntheticCameraSource {
 public:
  using SyntheticCameraSource::SyntheticCameraSource;
  std::function<void()> whileStopping;
  std::atomic<bool> reportsSessions{false};
  std::atomic<int64_t> sessionAgeMs{0};

  std::vector<broadify::meeting::CameraStreamStatus> openCameraStatus() const override {
    std::vector<broadify::meeting::CameraStreamStatus> streams =
        SyntheticCameraSource::openCameraStatus();
    for (auto &stream : streams) {
      if (!reportsSessions.load()) {
        stream.sessionId = 0u;
        stream.sessionStartedAt = {};
      } else {
        stream.sessionStartedAt -= milliseconds(sessionAgeMs.load());
      }
    }
    return streams;
  }

  void stop() override {
    if (whileStopping) {
      whileStopping();
    }
    SyntheticCameraSource::stop();
    if (whileStopping) {
      whileStopping();
    }
  }

  void setPendingOpens(std::vector<std::string> stableKeys) {
    std::lock_guard<std::mutex> lock(pendingMutex_);
    pendingOpens_ = std::move(stableKeys);
  }

  std::vector<std::string> pendingCameraOpens() const override {
    std::lock_guard<std::mutex> lock(pendingMutex_);
    return pendingOpens_;
  }

 private:
  mutable std::mutex pendingMutex_;
  std::vector<std::string> pendingOpens_;
};

// FrameBus segment of this run: never the helper's name, so a running app
// is not touched (macOS allows 31 characters for the shared memory name).
std::string uniqueFramebusName() {
  std::random_device random;
  std::ostringstream name;
  name << "bfy-loop-test-" << std::hex << random();
  return name.str();
}

// A 64x36 program at 30 fps; nothing binds a port.
Options loopOptions(bool stallRecovery) {
  Options options;
  options.width = 64u;
  options.height = 36u;
  options.fps = 30u;
  options.framebusName = uniqueFramebusName();
  // No preview or raw-frame server is started; nothing binds a port.
  options.previewPort = 0u;
  options.vcamFramePort = 0u;
  // Set either way: the default differs between macOS and Windows.
  options.stallRecovery = stallRecovery;
  return options;
}

// The program loop on its own thread over the test camera, with one reader of
// the frame store (an MJPEG client), so live frames are published.
struct ProgramLoop {
  ProgramLoop(const Options &loopOptions, std::vector<SyntheticCameraDevice> devices)
      : options(loopOptions), camera(std::move(devices)) {
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      state.previewClientCount = 1;
    }
    thread = std::thread([this] {
      broadify::meeting::runFramePipeline(options, state, camera, screen, store, nullptr,
#if defined(_WIN32)
                                          nullptr,
#endif
                                          recorder, running);
    });
  }
  ~ProgramLoop() { stop(); }

  void stop() {
    running.store(false);
    if (thread.joinable()) {
      thread.join();
    }
  }

  std::string rpc(const std::string &request) {
    return broadify::meeting::handleRpc(request, state, camera, screen, store, recorder,
                                        nullptr, options, running);
  }

  Options options;
  MeetingState state;
  DeviceLikeCameraSource camera;
  StubScreenCaptureSource screen;
  PreviewFrameStore store;
  MeetingRecorder recorder;
  std::atomic<bool> running{true};
  std::thread thread;
};

[[noreturn]] void failLoop(ProgramLoop &program, const char *message) {
  program.stop();
  std::cerr << "frame_pipeline_loop_test failed: " << message << std::endl;
  std::exit(1);
}

// Stall recovery off (the Windows default): the stall is reported, no camera
// is reopened and the last frame stays. A wake (camera.wake) right before the
// stall delays its report by the 3 s grace. The loop is the only writer of
// the stall flag: a camera.start that leaves the camera frozen does not clear
// it (audit MAC-V1, PIPE-8).
void checkStallRecoveryOff() {
  ProgramLoop program(loopOptions(/*stallRecovery=*/false), {device("camera-a", kCameraAColor)});
  if (program.rpc("{\"id\":\"off1\",\"method\":\"camera.start\",\"camera_index\":0}")
              .find("\"ok\":true") == std::string::npos ||
      !waitUntil([&] { return shows(program.store, kCameraAColor); }, milliseconds(3000))) {
    failLoop(program, "recovery off: camera A did not come on air");
  }
  const auto stalled = [&] {
    std::lock_guard<std::mutex> lock(program.state.mutex);
    return program.state.cameraStalled;
  };
  // Taken before the call, so the grace the loop sees ends no earlier than
  // wakeAt + 3 s, however long this thread is held up in between.
  const auto wakeAt = steady_clock::now();
  if (program.rpc("{\"id\":\"off2\",\"method\":\"camera.wake\"}").find("\"ok\":true") ==
      std::string::npos) {
    failLoop(program, "camera.wake was refused");
  }
  const uint64_t eventsBeforeStall = broadify::helper::latestHelperEventSeq();
  const auto stallStart = steady_clock::now();
  (void)program.camera.updateDevice(
      "camera-a", [](SyntheticCameraDevice &script) { script.delivering = false; });
  if (!waitUntil(stalled, milliseconds(5500))) {
    failLoop(program, "recovery off: the stall was not reported after the grace");
  }
  // The first tick after the grace counts at most kCameraStallMaxTickGap of
  // the time before it, the rest of the stall window passes after the grace.
  // Load on the machine only makes the report later.
  constexpr milliseconds kEarliestReport = broadify::meeting::kCameraWakeGrace +
                                           broadify::meeting::kCameraStallWindow -
                                           broadify::meeting::kCameraStallMaxTickGap;
  static_assert(kEarliestReport == milliseconds(4250));
  if (steady_clock::now() < wakeAt + kEarliestReport) {
    failLoop(program, "recovery off: the wake grace did not delay the stall report");
  }
  // The event says that no reopen follows: the bridge then promises none.
  bool saysNoRecovery = false;
  for (const auto &event : broadify::helper::recentHelperEvents(eventsBeforeStall)) {
    saysNoRecovery = saysNoRecovery ||
                     (event.line.find("\"type\":\"camera_stalled\"") != std::string::npos &&
                      event.line.find("\"recovery\":false") != std::string::npos);
  }
  if (!saysNoRecovery) {
    failLoop(program, "recovery off: the stall event did not say that no reopen follows");
  }
  if (program.rpc("{\"id\":\"off3\",\"method\":\"camera.start\",\"camera_index\":0}")
          .find("\"ok\":true") == std::string::npos) {
    failLoop(program, "recovery off: camera.start of the stalled camera was refused");
  }
  std::this_thread::sleep_for(milliseconds(300));
  if (!stalled()) {
    failLoop(program, "camera.start cleared the stall flag of a camera that stays frozen");
  }
  // With recovery on, the reopen would be due 3 s after the grace.
  while (steady_clock::now() < stallStart + milliseconds(6600)) {
    std::this_thread::sleep_for(milliseconds(50));
  }
  if (program.camera.counters().recoverCalls != 0 || !shows(program.store, kCameraAColor)) {
    failLoop(program, "recovery off: the stalled camera was reopened");
  }
}

// Frames written to the program FrameBus segment, or -1 while there is none.
int64_t framebusFrames(const std::string &name) {
  framebus_reader_t *reader = framebus_reader_open(name.c_str());
  if (reader == nullptr) {
    return -1;
  }
  const int64_t frames = static_cast<int64_t>(framebus_reader_seq(reader));
  framebus_reader_close(reader);
  return frames;
}

// The program FrameBus (audit CTRL-V8, PIPE-11): its segment exists only
// while the output is on, and the program is written into it.
void checkProgramFramebusFollowsOutput() {
  ProgramLoop program(loopOptions(/*stallRecovery=*/false), {device("camera-a", kCameraAColor)});
  const std::string &name = program.options.framebusName;
  if (program.rpc("{\"id\":\"fb1\",\"method\":\"camera.start\",\"camera_index\":0}")
              .find("\"ok\":true") == std::string::npos ||
      !waitUntil([&] { return shows(program.store, kCameraAColor); }, milliseconds(3000))) {
    failLoop(program, "framebus: camera A did not come on air");
  }
  if (framebusFrames(name) != -1) {
    failLoop(program, "the FrameBus segment exists while its output is off");
  }
  (void)program.rpc("{\"id\":\"fb2\",\"method\":\"output.framebus.start\"}");
  if (!waitUntil([&] { return framebusFrames(name) > 0; }, milliseconds(2000))) {
    failLoop(program, "the FrameBus output was switched on but nothing was written");
  }
  (void)program.rpc("{\"id\":\"fb3\",\"method\":\"output.framebus.stop\"}");
  if (!waitUntil([&] { return framebusFrames(name) == -1; }, milliseconds(2000))) {
    failLoop(program, "the FrameBus segment outlived its output");
  }
}

// A FrameBus segment that cannot be created (here: no name) is reported once
// as a helper error event, which reaches the bridge on macOS too (state.get
// helper_events), and switches the output off again. The picture loop runs
// on: before, it ended at once and the helper had no program at all.
void checkFramebusOpenFailureKeepsPicture() {
  Options options = loopOptions(/*stallRecovery=*/false);
  options.framebusName.clear();
  ProgramLoop program(options, {device("camera-a", kCameraAColor)});
  if (program.rpc("{\"id\":\"ff1\",\"method\":\"camera.start\",\"camera_index\":0}")
              .find("\"ok\":true") == std::string::npos ||
      !waitUntil([&] { return shows(program.store, kCameraAColor); }, milliseconds(3000))) {
    failLoop(program, "without a FrameBus segment the program did not run");
  }
  const uint64_t eventsBefore = broadify::helper::latestHelperEventSeq();
  const auto openFailures = [&] {
    int count = 0;
    for (const auto &event : broadify::helper::recentHelperEvents(eventsBefore)) {
      if (event.line.find("\"code\":\"framebus_open_failed\"") != std::string::npos &&
          event.line.find("\"type\":\"error\"") != std::string::npos) {
        ++count;
      }
    }
    return count;
  };
  const auto loopPasses = [&] {
    std::lock_guard<std::mutex> lock(program.state.mutex);
    return program.state.renderedFrames + program.state.reusedFrames;
  };
  (void)program.rpc("{\"id\":\"ff2\",\"method\":\"output.framebus.start\"}");
  if (!waitUntil([&] { return openFailures() == 1; }, milliseconds(2000))) {
    failLoop(program, "the failed FrameBus open was not reported as a helper error event");
  }
  const uint64_t passes = loopPasses();
  if (!waitUntil([&] { return loopPasses() >= passes + 5u; }, milliseconds(2000)) ||
      !shows(program.store, kCameraAColor)) {
    failLoop(program, "the picture loop stopped after the failed FrameBus open");
  }
  if (openFailures() != 1 ||
      program.rpc("{\"id\":\"ff3\",\"method\":\"output.framebus.status\"}")
              .find("\"running\":false") == std::string::npos) {
    failLoop(program, "the failed FrameBus output was retried or still reported as running");
  }
}

// A camera that needs seconds after each open for its first frame and then
// pauses once (a UVC webcam's start), opened by camera.open_set with recovery
// on: it comes on air by itself, the loop reports no stall and reopens
// nothing. Without the startup grace the loop reported it after 1.5 s and
// reopened it after 3 s, every reopen started its wait anew, and the camera
// did not come on air.
void checkSlowStartingCamera() {
  SyntheticCameraDevice slow = device("camera-slow", kCameraCColor);
  slow.firstFrameDelay = milliseconds(5000);
  slow.startupGap = milliseconds(3500);
  ProgramLoop program(loopOptions(/*stallRecovery=*/true), {slow});
  program.camera.reportsSessions.store(true);
  const uint64_t eventsBefore = broadify::helper::latestHelperEventSeq();
  const auto openedAt = steady_clock::now();
  if (program.rpc("{\"id\":\"slow1\",\"method\":\"camera.open_set\",\"camera_indices\":[0],"
                  "\"camera_stable_keys\":[\"camera-slow\"]}")
          .find("\"ok\":true") == std::string::npos) {
    failLoop(program, "slow start: camera.open_set was refused");
  }
  bool stalledSeen = false;
  bool onAir = false;
  while (steady_clock::now() < openedAt + milliseconds(10000)) {
    {
      std::lock_guard<std::mutex> lock(program.state.mutex);
      stalledSeen = stalledSeen || program.state.cameraStalled;
    }
    onAir = onAir || shows(program.store, kCameraCColor);
    std::this_thread::sleep_for(milliseconds(20));
  }
  int stallEvents = 0;
  for (const auto &event : broadify::helper::recentHelperEvents(eventsBefore)) {
    if (event.line.find("\"type\":\"camera_stalled\"") != std::string::npos) {
      ++stallEvents;
    }
  }
  const auto counters = program.camera.counters();
  if (counters.recoverCalls != 0 || sessions(counters.opens, "camera-slow") != 1) {
    failLoop(program, "slow start: the starting camera was reopened");
  }
  if (stalledSeen || stallEvents != 0) {
    failLoop(program, "slow start: the starting camera was reported as stalled");
  }
  if (!onAir || !shows(program.store, kCameraCColor)) {
    failLoop(program, "slow start: the camera did not come on air by itself");
  }
}

// Events of `type` since `since`.
int eventsOf(uint64_t since, const char *type) {
  const std::string needle = std::string("\"type\":\"") + type + "\"";
  int count = 0;
  for (const auto &event : broadify::helper::recentHelperEvents(since)) {
    if (event.line.find(needle) != std::string::npos) {
      ++count;
    }
  }
  return count;
}

// A warm switch to a camera that needs seconds for its first frame, while
// another camera is on air (recovery on, sessions as on macOS). Chosen as an
// open standby that is still starting, it keeps its session and takes the
// program on its first frame; chosen while closed, it is opened beside the
// program camera and does the same. The answer says the switch is pending,
// the old camera stays on air until then, and nothing is reported as
// stalled, reopened or given up. Before, the switch closed the starting
// standby, opened it again, waited 4 s and gave up; every new choice
// restarted the camera.
void checkSlowCameraWarmSwitch() {
  SyntheticCameraDevice slowB = device("camera-slow-b", kCameraBColor);
  slowB.firstFrameDelay = milliseconds(5000);
  slowB.startupGap = milliseconds(3500);
  SyntheticCameraDevice slowC = device("camera-slow-c", kCameraCColor);
  slowC.firstFrameDelay = milliseconds(5000);
  slowC.startupGap = milliseconds(3500);
  ProgramLoop program(loopOptions(/*stallRecovery=*/true),
                      {device("camera-a", kCameraAColor), slowB, slowC});
  program.camera.reportsSessions.store(true);
  const uint64_t eventsBefore = broadify::helper::latestHelperEventSeq();
  bool stalledSeen = false;
  const auto watchUntil = [&](const std::function<bool()> &done, milliseconds timeout) {
    return waitUntil(
        [&] {
          {
            std::lock_guard<std::mutex> lock(program.state.mutex);
            stalledSeen = stalledSeen || program.state.cameraStalled;
          }
          return done();
        },
        timeout);
  };
  const auto openedAt = steady_clock::now();
  if (program.rpc("{\"id\":\"ws1\",\"method\":\"camera.open_set\",\"camera_indices\":[0,1],"
                  "\"camera_stable_keys\":[\"camera-a\",\"camera-slow-b\"]}")
              .find("\"ok\":true") == std::string::npos ||
      !waitUntil([&] { return shows(program.store, kCameraAColor); }, milliseconds(3000))) {
    failLoop(program, "warm switch: camera A did not come on air");
  }
  // The open standby, still waiting for its first frame.
  const std::string selected = program.rpc(
      "{\"id\":\"ws2\",\"method\":\"camera.select\",\"stable_key\":\"camera-slow-b\"}");
  if (selected.find("\"ok\":true") == std::string::npos ||
      selected.find("\"switch_pending\":true") == std::string::npos) {
    failLoop(program, "warm switch: selecting a starting standby did not leave a pending switch");
  }
  if (!shows(program.store, kCameraAColor)) {
    failLoop(program, "warm switch: the program left camera A before the new camera delivered");
  }
  const auto pendingPlan = [&program] {
    std::lock_guard<std::mutex> lock(program.state.mutex);
    return program.state.pendingProgramCameraPlan.has_value();
  };
  if (!pendingPlan()) {
    failLoop(program, "warm switch: the plan of the starting standby did not wait for the switch");
  }
  if (!watchUntil([&] { return shows(program.store, kCameraBColor); }, milliseconds(7000)) ||
      steady_clock::now() < openedAt + milliseconds(4500)) {
    failLoop(program, "warm switch: the starting standby did not take the program on its first frame");
  }
  // The loop makes the waiting plan the program plan once the switch is made.
  if (!waitUntil([&] { return !pendingPlan(); }, milliseconds(1000))) {
    failLoop(program, "warm switch: the loop did not settle the plan of the switch it saw made");
  }
  // A closed camera, opened beside the program camera, which is itself in
  // the pause after its first frame.
  const std::string started = program.rpc(
      "{\"id\":\"ws3\",\"method\":\"camera.start\",\"stable_key\":\"camera-slow-c\"}");
  const auto startedAt = steady_clock::now();
  if (started.find("\"ok\":true") == std::string::npos ||
      started.find("\"switch_pending\":true") == std::string::npos ||
      !shows(program.store, kCameraBColor)) {
    failLoop(program, "warm switch: starting a closed slow camera did not leave a pending switch");
  }
  if (!watchUntil([&] { return shows(program.store, kCameraCColor); }, milliseconds(7000)) ||
      steady_clock::now() < startedAt + milliseconds(4500)) {
    failLoop(program, "warm switch: the opened camera did not take the program on its first frame");
  }
  const auto counters = program.camera.counters();
  if (sessions(counters.opens, "camera-slow-b") != 1 ||
      sessions(counters.opens, "camera-slow-c") != 1 || counters.recoverCalls != 0) {
    failLoop(program, "warm switch: a starting camera was opened again");
  }
  if (stalledSeen || eventsOf(eventsBefore, "camera_stalled") != 0 ||
      eventsOf(eventsBefore, "camera_first_frame_timeout") != 0) {
    failLoop(program, "warm switch: a starting camera was reported as stalled or given up");
  }
  if (eventsOf(eventsBefore, "camera_program_switch_pending") != 2 ||
      eventsOf(eventsBefore, "camera_program_switched") != 2) {
    failLoop(program, "warm switch: the pending switches were not reported");
  }
}

// The auto-director and a warm switch to a slow camera (recovery on, sessions
// as on macOS). B is loud from its open on (its microphone runs at once), A
// on air is quiet. While the switch waits for B's first frame the director
// does not cut to B, which would keep A's last picture on air and end the
// switch; B takes the program with its first frame. Before, the director cut
// to B after its dwell (0.9 s) and the switch was cancelled.
void checkAutoDirectorWaitsForPicture() {
  SyntheticCameraDevice loudB = device("camera-loud-b", kCameraBColor);
  loudB.firstFrameDelay = milliseconds(5000);
  loudB.audioLevel = 0.5f;
  ProgramLoop program(loopOptions(/*stallRecovery=*/true),
                      {device("camera-a", kCameraAColor), loudB});
  program.camera.reportsSessions.store(true);
  if (program.rpc("{\"id\":\"ad1\",\"method\":\"camera.start\",\"stable_key\":\"camera-a\"}")
              .find("\"ok\":true") == std::string::npos ||
      !waitUntil([&] { return shows(program.store, kCameraAColor); }, milliseconds(3000))) {
    failLoop(program, "auto-director: camera A did not come on air");
  }
  if (program.rpc("{\"id\":\"ad2\",\"method\":\"camera.auto_director\",\"enabled\":true}")
          .find("\"auto_director\":true") == std::string::npos) {
    failLoop(program, "auto-director: it did not turn on");
  }
  const uint64_t eventsBefore = broadify::helper::latestHelperEventSeq();
  const std::string selected = program.rpc(
      "{\"id\":\"ad3\",\"method\":\"camera.select\",\"stable_key\":\"camera-loud-b\"}");
  const auto selectedAt = steady_clock::now();
  if (selected.find("\"switch_pending\":true") == std::string::npos) {
    failLoop(program, "auto-director: the select of the slow camera did not leave a pending switch");
  }
  if (!waitUntil([&] { return shows(program.store, kCameraBColor); }, milliseconds(7000)) ||
      steady_clock::now() < selectedAt + milliseconds(4500)) {
    failLoop(program, "auto-director: the slow camera did not take the program on its first frame");
  }
  if (program.camera.counters().programSelectCalls != 0 ||
      eventsOf(eventsBefore, "camera_program_switch_cancelled") != 0 ||
      eventsOf(eventsBefore, "camera_program_switched") != 1) {
    failLoop(program, "auto-director: it cut to a camera without a picture");
  }
}

// A camera that never delivers, with sessions as on macOS (grace shortened
// to 4 s per session by sessionAgeMs) and a capture plan that differs from
// the canvas (portrait program, upright camera with 4K at the program rate:
// 3840x2160 instead of 64x36). The loop reports it after the grace and
// reopens it in the size and rate of its plan. The reopened session has a
// grace of its own: the stall flag stays, camera.start does not restart it
// meanwhile, and the next reopen comes two windows after that grace, not
// 5 s (backoff) after the first one.
void checkStalledCameraWithSessions() {
  Options options = loopOptions(/*stallRecovery=*/true);
  options.width = 36u;
  options.height = 64u;
  options.cameraUhdPortraitMaxFps = 30u;
  SyntheticCameraDevice uhd = device("camera-uhd", kCameraAColor);
  uhd.uhdFps = std::vector<uint32_t>{30u};
  uhd.hasUhdMode = true;
  uhd.delivering = false;
  // Small frames whatever the session size, should one be read.
  uhd.activeFormat = CameraCaptureFormat{32u, 18u, 30.0};
  ProgramLoop program(options, {uhd});
  program.camera.reportsSessions.store(true);
  program.camera.sessionAgeMs.store(11'000);
  const auto stalled = [&] {
    std::lock_guard<std::mutex> lock(program.state.mutex);
    return program.state.cameraStalled;
  };
  const auto reopens = [&] { return program.camera.counters().recoverCalls; };
  const auto openedAt = steady_clock::now();
  const auto since = [&] { return steady_clock::now() - openedAt; };
  const std::string startRequest =
      "{\"id\":\"sw1\",\"method\":\"camera.start\",\"stable_key\":\"camera-uhd\"}";
  if (program.rpc(startRequest).find("\"ok\":true") == std::string::npos ||
      program.camera.counters().lastOpenWidth != 3840u) {
    failLoop(program, "sessions: the camera was not opened at its 4K plan");
  }
  while (since() < milliseconds(4500)) {
    if (stalled()) {
      failLoop(program, "sessions: the camera was reported as stalled in its grace");
    }
    std::this_thread::sleep_for(milliseconds(20));
  }
  if (!waitUntil([&] { return reopens() >= 1; }, milliseconds(4000)) ||
      since() < milliseconds(6500) || !stalled()) {
    failLoop(program, "sessions: the camera was not reported and reopened after its grace");
  }
  const auto firstReopen = since();
  const auto counters = program.camera.counters();
  if (counters.lastOpenWidth != 3840u || counters.lastOpenHeight != 2160u ||
      counters.lastOpenFps != 30u) {
    failLoop(program, "sessions: the reopen did not ask for the size and rate of the plan");
  }
  // A camera.start while the reopened session starts does not restart it,
  // although the stall flag of the first session still shows.
  std::this_thread::sleep_for(milliseconds(1500));
  const int opensBeforeStart = sessions(program.camera.counters().opens, "camera-uhd");
  const std::string restart = program.rpc(startRequest);
  if (restart.find("\"reopened\":false") == std::string::npos ||
      sessions(program.camera.counters().opens, "camera-uhd") != opensBeforeStart || !stalled()) {
    failLoop(program, "sessions: camera.start restarted a session in its grace");
  }
  // No second reopen at the backoff (5 s after the first); one two windows
  // after the new session's grace (4 s + 3 s after the first).
  while (since() < firstReopen + milliseconds(6300)) {
    if (reopens() != 1 || !stalled()) {
      failLoop(program, "sessions: the reopened session was judged in its grace");
    }
    std::this_thread::sleep_for(milliseconds(20));
  }
  if (!waitUntil([&] { return reopens() >= 2; }, milliseconds(2500))) {
    failLoop(program, "sessions: the reopened session was not reopened after its grace");
  }
}

// Cameras by device (rule R6) through the real program loop: after the
// camera list changed its order, a cut and a picture-in-picture by stable key
// show the device that was asked for, the stall recovery of the program
// camera reopens that device and no other, and a PiP camera a set no longer
// holds is not drawn any more. The calls carry an index of the old list
// beside the key, as a page that has not read the new list sends them.
void checkCamerasByDevice() {
  ProgramLoop program(loopOptions(/*stallRecovery=*/true),
                      {device("camera-a", kCameraAColor), device("camera-b", kCameraBColor),
                       device("camera-c", kCameraCColor)});
  PreviewFrameStore &store = program.store;
  const auto fail = [&](const char *message) { failLoop(program, message); };
  const auto showsWithInset = [&](const Rgb &programColor, const Rgb &insetColor) {
    return shows(store, programColor) && sameColor(pipInsetColor(store), insetColor);
  };
  if (program
          .rpc("{\"id\":\"d1\",\"method\":\"camera.open_set\",\"camera_indices\":[0,1,2],"
               "\"camera_stable_keys\":[\"camera-a\",\"camera-b\",\"camera-c\"]}")
          .find("\"ok\":true") == std::string::npos) {
    fail("devices: camera.open_set was refused");
  }
  // Camera A in the program, camera B as picture-in-picture.
  if (program
          .rpc("{\"id\":\"d2\",\"method\":\"camera.pip_set\",\"camera_index\":1,"
               "\"stable_key\":\"camera-b\"}")
          .find("\"pip_open\":true") == std::string::npos) {
    fail("devices: camera.pip_set by stable key did not report the open camera");
  }
  if (!waitUntil([&] { return showsWithInset(kCameraAColor, kCameraBColor); },
                 milliseconds(3000))) {
    fail("devices: the program did not show camera A with camera B as picture-in-picture");
  }
  const auto before = program.camera.counters();

  // The list changes its order: camera A moves from index 0 to 2, camera C
  // from 2 to 1, camera B from 1 to 0. The picture stays as it is.
  program.camera.setDeviceOrder({"camera-b", "camera-c", "camera-a"});
  (void)program.rpc("{\"id\":\"d3\",\"method\":\"camera.list\"}");
  std::this_thread::sleep_for(milliseconds(200));
  if (!showsWithInset(kCameraAColor, kCameraBColor)) {
    fail("devices: program or picture-in-picture changed their camera when the list was reordered");
  }
  // A cut to camera C by stable key, with its old index 2 (camera A now).
  (void)program.rpc("{\"id\":\"d4\",\"method\":\"camera.program_select\",\"camera_index\":2,"
                    "\"stable_key\":\"camera-c\"}");
  if (!waitUntil([&] { return showsWithInset(kCameraCColor, kCameraBColor); },
                 milliseconds(2000))) {
    fail("devices: the cut by stable key after a reorder did not show camera C");
  }
  // Picture-in-picture to camera A by stable key, with its old index 0
  // (camera B now).
  (void)program.rpc("{\"id\":\"d5\",\"method\":\"camera.pip_set\",\"camera_index\":0,"
                    "\"stable_key\":\"camera-a\"}");
  if (!waitUntil([&] { return showsWithInset(kCameraCColor, kCameraAColor); },
                 milliseconds(2000))) {
    fail("devices: picture-in-picture by stable key after a reorder did not show camera A");
  }
  if (program.camera.counters().opens != before.opens ||
      program.camera.counters().closes != before.closes) {
    fail("devices: a cut or picture-in-picture after a reorder opened or closed a session");
  }

  // The program camera C stalls: the loop's recovery reopens camera C, and
  // only camera C, although another camera has the index C was opened under.
  if (!program.camera.updateDevice("camera-c", [](SyntheticCameraDevice &script) {
        script.delivering = false;
      })) {
    fail("devices: camera C is not scriptable");
  }
  if (!waitUntil([&] { return program.camera.counters().recoverCalls > before.recoverCalls; },
                 milliseconds(6000))) {
    fail("devices: the stalled program camera was not reopened");
  }
  {
    const auto after = program.camera.counters();
    if (sessions(after.opens, "camera-c") != sessions(before.opens, "camera-c") + 1 ||
        sessions(after.closes, "camera-c") != sessions(before.closes, "camera-c") + 1 ||
        sessions(after.opens, "camera-a") != sessions(before.opens, "camera-a") ||
        sessions(after.closes, "camera-a") != sessions(before.closes, "camera-a") ||
        sessions(after.opens, "camera-b") != sessions(before.opens, "camera-b") ||
        sessions(after.closes, "camera-b") != sessions(before.closes, "camera-b")) {
      fail("devices: the stall recovery after a reorder reopened another camera than camera C");
    }
  }
  if (program.camera.activeCameraStableKey() != "camera-c") {
    fail("devices: the stall recovery moved the program off camera C");
  }
  if (!program.camera.updateDevice("camera-c", [](SyntheticCameraDevice &script) {
        script.delivering = true;
      }) ||
      !waitUntil([&] { return showsWithInset(kCameraCColor, kCameraAColor); },
                 milliseconds(2000))) {
    fail("devices: the recovered camera C did not come back with camera A as picture-in-picture");
  }

  // A set that no longer holds the PiP camera A: its last picture is not
  // drawn any more (the inset shows the program), and the program stays.
  if (program
          .rpc("{\"id\":\"d6\",\"method\":\"camera.open_set\",\"camera_indices\":[1,0],"
               "\"camera_stable_keys\":[\"camera-c\",\"camera-b\"]}")
          .find("\"ok\":true") == std::string::npos) {
    fail("devices: the set without the PiP camera was refused");
  }
  if (!waitUntil([&] { return showsWithInset(kCameraCColor, kCameraCColor); },
                 milliseconds(2000))) {
    fail("devices: the picture-in-picture of a camera that is no longer open stayed on air");
  }
  // Opened again, the same device is picture-in-picture again: the choice is
  // held by its device.
  if (program
          .rpc("{\"id\":\"d7\",\"method\":\"camera.open_set\",\"camera_indices\":[1,0,2],"
               "\"camera_stable_keys\":[\"camera-c\",\"camera-b\",\"camera-a\"]}")
          .find("\"ok\":true") == std::string::npos ||
      !waitUntil([&] { return showsWithInset(kCameraCColor, kCameraAColor); },
                 milliseconds(2000))) {
    fail("devices: the PiP camera did not come back when its device was opened again");
  }
}

}  // namespace

int main() {
  checkCamerasByDevice();
  checkProgramFramebusFollowsOutput();
  checkFramebusOpenFailureKeepsPicture();
  checkStallRecoveryOff();
  checkSlowStartingCamera();
  checkSlowCameraWarmSwitch();
  checkAutoDirectorWaitsForPicture();
  checkStalledCameraWithSessions();

  ProgramLoop program(loopOptions(/*stallRecovery=*/true),
                      {device("camera-a", kCameraAColor), device("camera-b", kCameraBColor),
                       device("camera-c", kCameraCColor)});
  const Options &options = program.options;
  MeetingState &state = program.state;
  DeviceLikeCameraSource &camera = program.camera;
  PreviewFrameStore &store = program.store;
  const auto fail = [&](const char *message) { failLoop(program, message); };
  const auto rpc = [&](const std::string &request) { return program.rpc(request); };
  // Program and PiP camera reported as stalled.
  const auto stalledFlags = [&] {
    std::lock_guard<std::mutex> lock(state.mutex);
    return state.cameraStalled && state.pipCameraStalled;
  };

  // Three cameras open, the first one in the program: its picture reaches the
  // store the virtual camera, the live tile and the preview read.
  const std::string opened = rpc(
      "{\"id\":\"1\",\"method\":\"camera.open_set\",\"camera_indices\":[0,1,2],"
      "\"camera_stable_keys\":[\"camera-a\",\"camera-b\",\"camera-c\"]}");
  if (opened.find("\"ok\":true") == std::string::npos) {
    fail("camera.open_set was refused");
  }
  if (!waitUntil([&] { return shows(store, kCameraAColor); }, milliseconds(3000))) {
    fail("the program did not show camera A");
  }

  // A cut to the other open camera reaches the store.
  (void)rpc("{\"id\":\"2\",\"method\":\"camera.program_select\",\"stable_key\":\"camera-b\"}");
  if (!waitUntil([&] { return shows(store, kCameraBColor); }, milliseconds(2000))) {
    fail("the cut to camera B did not reach the program");
  }

  // The store rule of the loop (frame_pipeline_gating.h): a live program
  // nobody reads leaves nothing in the store; a new reader gets frames again.
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    state.previewClientCount = 0;
  }
  if (!waitUntil([&] { return !centerColor(store).has_value(); }, milliseconds(2000))) {
    fail("a live program without a reader left its frame in the store");
  }
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    state.previewClientCount = 1;
  }
  if (!waitUntil([&] { return shows(store, kCameraBColor); }, milliseconds(2000))) {
    fail("a new reader did not get the program again");
  }

  // The program camera changes its frame size mid-stream (the device runs
  // another mode, set from outside): the loop keeps drawing it.
  if (!camera.updateDevice("camera-b", [](SyntheticCameraDevice &script) {
        script.activeFormat = CameraCaptureFormat{32u, 18u, 30.0};
        script.color = kCameraBNewModeColor;
      })) {
    fail("camera B is not scriptable");
  }
  if (!waitUntil([&] { return shows(store, kCameraBNewModeColor); }, milliseconds(2000))) {
    fail("a frame of another size did not reach the program");
  }

  // Camera A, still open beside the program, is drawn as picture-in-picture.
  if (rpc("{\"id\":\"3\",\"method\":\"camera.pip_set\",\"camera_index\":0}")
          .find("\"ok\":true") == std::string::npos) {
    fail("camera.pip_set was refused");
  }

  // The stall watch over every open camera (audit MAC-4, WIN-V1, CTRL-3,
  // PIPE-1, OUT-V1, S-MULTI-8; inverts the pin of the test-camera package).
  // The program camera B, the PiP camera A and the standby camera C stop
  // delivering without an error. The test camera reports no sessions here
  // (no startup grace, as on Windows; checkStalledCameraWithSessions covers
  // the grace). After 1.5 s the loop reports them; at 3 s it reopens B and
  // A, each exactly once, and again 5 s later. C has an open
  // pending (a reopen job of the backend) at first: it is not counted until
  // that ends. The program keeps showing B's last picture all the while.
  const auto continuity = [&] {
    return extractObjectField(rpc("{\"id\":\"4\",\"method\":\"state.get\"}"),
                              "continuity");
  };
  const auto programCamera = [](const std::string &counters, const char *field) {
    return extractIntField(extractObjectField(counters, "program_camera"), field, -1);
  };
  const auto sessionToken = [](const std::string &counters, const char *stableKey) {
    return extractStringField(
        extractObjectField(extractObjectField(counters, "camera_sessions"), stableKey),
        "session_token");
  };
  const std::string beforeStall = continuity();
  const auto before = camera.counters();
  const auto reopens = [&](const char *stableKey) {
    return sessions(camera.counters().opens, stableKey) - sessions(before.opens, stableKey);
  };
  const auto stallStart = steady_clock::now();
  const auto sinceStall = [&] { return steady_clock::now() - stallStart; };
  camera.setPendingOpens({"camera-c"});
  for (const char *stableKey : {"camera-a", "camera-b", "camera-c"}) {
    if (!camera.updateDevice(stableKey,
                             [](SyntheticCameraDevice &script) { script.delivering = false; })) {
      fail("a camera is not scriptable");
    }
  }
  const uint64_t eventsBeforeStall = broadify::helper::latestHelperEventSeq();
  if (!waitUntil(stalledFlags, milliseconds(3000))) {
    fail("a camera without frames was not reported as stalled");
  }
  for (const auto &event : broadify::helper::recentHelperEvents(eventsBeforeStall)) {
    if (event.line.find("\"type\":\"camera_stalled\",") != std::string::npos &&
        event.line.find("\"event\":\"reopen\"") == std::string::npos &&
        event.line.find("\"recovery\":true") == std::string::npos) {
      fail("a stall event with recovery on did not say that a reopen follows");
    }
  }
  while (sinceStall() < milliseconds(2700)) {
    std::this_thread::sleep_for(milliseconds(20));
  }
  if (camera.counters().recoverCalls != before.recoverCalls) {
    fail("a stalled camera was reopened before two stall windows");
  }
  if (!waitUntil([&] { return reopens("camera-a") >= 1 && reopens("camera-b") >= 1; },
                 milliseconds(3000))) {
    fail("the stalled program and PiP cameras were not reopened at about 3 s");
  }
  if (reopens("camera-a") != 1 || reopens("camera-b") != 1 || reopens("camera-c") != 0 ||
      camera.counters().recoverCalls != before.recoverCalls + 2) {
    fail("not exactly one reopen of program and PiP camera, or a reopen while an open was pending");
  }
  // The size a reopen asks for: checkStalledCameraWithSessions (a plan that
  // differs from the canvas).
  // The open of C ends; from here on C is counted.
  camera.setPendingOpens({});
  const auto pendingEnded = sinceStall();
  // The program kept B's last picture: its age grew through the reopen of B,
  // the camera picture never left the program, and B has a new session.
  const std::string held = continuity();
  if (programCamera(held, "current_ms") < 2900 || programCamera(held, "max_ms") < 2900 ||
      programCamera(held, "stale_total_ms") < 2500 ||
      extractIntField(held, "ticks_without_camera_layer", -1) != 0 ||
      sessionToken(held, "camera-b").empty() ||
      sessionToken(held, "camera-b") == sessionToken(beforeStall, "camera-b")) {
    fail("continuity did not show the held picture across the reopen");
  }
  // Between the first and the second reopen (5 s of backoff) only C is
  // reopened, once, 3 s after its open ended.
  if (!waitUntil([&] { return reopens("camera-c") >= 1; }, milliseconds(4000)) ||
      sinceStall() - pendingEnded < milliseconds(2900)) {
    fail("the standby camera was not reopened 3 s after its pending open ended");
  }
  while (sinceStall() < milliseconds(7500)) {
    std::this_thread::sleep_for(milliseconds(50));
  }
  if (reopens("camera-a") != 1 || reopens("camera-b") != 1 || reopens("camera-c") != 1) {
    fail("a reopen came before its backoff");
  }
  if (!waitUntil([&] { return reopens("camera-a") >= 2 && reopens("camera-b") >= 2; },
                 milliseconds(3500))) {
    fail("the stalled cameras were not reopened again after the backoff");
  }
  const std::string reopenedB = continuity();
  if (reopens("camera-a") != 2 || reopens("camera-b") != 2 || !stalledFlags() ||
      !shows(store, kCameraBNewModeColor) ||
      programCamera(reopenedB, "current_ms") < programCamera(held, "current_ms") + 4000 ||
      extractIntField(reopenedB, "ticks_without_camera_layer", -1) != 0) {
    fail("the program did not keep the stalled camera's last picture through the reopens");
  }
  // Camera A delivers again and the program cuts to it: a fresh picture,
  // while the held time and the lifetime maximum go on from where they were.
  if (!camera.updateDevice("camera-a",
                           [](SyntheticCameraDevice &script) { script.delivering = true; })) {
    fail("camera A is not scriptable");
  }
  (void)rpc("{\"id\":\"5\",\"method\":\"camera.program_select\",\"stable_key\":\"camera-a\"}");
  if (!waitUntil([&] { return shows(store, kCameraAColor); }, milliseconds(2000)) ||
      !waitUntil([&] { return programCamera(continuity(), "current_ms") < 250; },
                 milliseconds(2000))) {
    fail("the cut to camera A did not bring a fresh picture");
  }
  const std::string cut = continuity();
  if (programCamera(cut, "stale_total_ms") < programCamera(reopenedB, "stale_total_ms") ||
      programCamera(cut, "max_ms") < programCamera(reopenedB, "max_ms")) {
    fail("continuity started over with the cut");
  }
  // The backend drops every camera without a camera.stop (a device gone, a
  // failed set): ticks without a camera picture while one is wanted.
  camera.stop();
  if (!waitUntil([&] { return extractIntField(continuity(), "ticks_without_camera_layer", -1) >= 5; },
                 milliseconds(2000)) ||
      continuity().find("\"current_ms\":null") == std::string::npos) {
    fail("continuity did not count ticks without the wanted camera");
  }
  // After camera.stop no camera is wanted: the count stands still.
  (void)rpc("{\"id\":\"6\",\"method\":\"camera.stop\"}");
  std::this_thread::sleep_for(milliseconds(100));
  const int ticksAfterStop = extractIntField(continuity(), "ticks_without_camera_layer", -1);
  std::this_thread::sleep_for(milliseconds(300));
  if (extractIntField(continuity(), "ticks_without_camera_layer", -1) != ticksAfterStop) {
    fail("continuity counted ticks after camera.stop");
  }
  // camera.stop on a backend that blocks in its stop: the loop ticks before
  // the camera stops running and while the stop closes it. No camera is
  // wanted from the start of camera.stop, so none of these ticks counts.
  if (rpc("{\"id\":\"7\",\"method\":\"camera.open_set\",\"camera_indices\":[0],"
          "\"camera_stable_keys\":[\"camera-a\"]}")
          .find("\"ok\":true") == std::string::npos ||
      !waitUntil([&] { return shows(store, kCameraAColor); }, milliseconds(2000))) {
    fail("camera A did not come back on air");
  }
  const auto loopPasses = [&] {
    std::lock_guard<std::mutex> lock(state.mutex);
    return state.renderedFrames + state.reusedFrames;
  };
  bool loopTickedWhileStopping = true;
  camera.whileStopping = [&] {
    const uint64_t passes = loopPasses();
    loopTickedWhileStopping =
        waitUntil([&] { return loopPasses() >= passes + 3u; }, milliseconds(1000)) &&
        loopTickedWhileStopping;
  };
  const int ticksBeforeBlockingStop =
      extractIntField(continuity(), "ticks_without_camera_layer", -1);
  (void)rpc("{\"id\":\"8\",\"method\":\"camera.stop\"}");
  camera.whileStopping = nullptr;
  if (!loopTickedWhileStopping) {
    fail("the loop did not tick while camera.stop blocked");
  }
  if (extractIntField(continuity(), "ticks_without_camera_layer", -1) !=
      ticksBeforeBlockingStop) {
    fail("continuity counted the ticks while camera.stop closed the camera");
  }

  program.stop();
  std::cout << "frame_pipeline_loop_test passed" << std::endl;
  return 0;
}
