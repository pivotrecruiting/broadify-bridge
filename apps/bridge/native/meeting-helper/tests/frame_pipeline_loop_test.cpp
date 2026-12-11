// The real program loop (runFramePipeline) on its own thread with the
// synthetic camera, the stub screen source and the stub recorder, driven
// through handleRpc like the control server does. No device, no socket, no
// port: the frame store the outputs read is checked directly. Runs about five
// seconds of wall time, most of it in the stall check.
#include "capture/camera_synthetic.h"
#include "capture/screen_capture_stub.h"
#include "control/control_server.h"
#include "pipeline/frame_pipeline.h"
#include "preview/preview_frame_store.h"
#include "recorder/meeting_recorder.h"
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

// The test camera with the stop of both device backends: they stop running
// at once but return only after closing every session (stopRunning,
// capture-thread joins), and they can take their lock late.
// `whileStopping` runs before and after the stop.
class BlockingStopCameraSource : public SyntheticCameraSource {
 public:
  using SyntheticCameraSource::SyntheticCameraSource;
  std::function<void()> whileStopping;

  void stop() override {
    if (whileStopping) {
      whileStopping();
    }
    SyntheticCameraSource::stop();
    if (whileStopping) {
      whileStopping();
    }
  }
};

// FrameBus segment of this run: never the helper's name, so a running app
// is not touched (macOS allows 31 characters for the shared memory name).
std::string uniqueFramebusName() {
  std::random_device random;
  std::ostringstream name;
  name << "bfy-loop-test-" << std::hex << random();
  return name.str();
}

}  // namespace

int main() {
  Options options;
  options.width = 64u;
  options.height = 36u;
  options.fps = 30u;
  options.framebusName = uniqueFramebusName();
  // No preview or raw-frame server is started; nothing binds a port.
  options.previewPort = 0u;
  options.vcamFramePort = 0u;

  MeetingState state;
  {
    // A reader of the frame store (an MJPEG client): live frames are published.
    std::lock_guard<std::mutex> lock(state.mutex);
    state.previewClientCount = 1;
  }
  BlockingStopCameraSource camera(
      {device("camera-a", kCameraAColor), device("camera-b", kCameraBColor)});
  StubScreenCaptureSource screen;
  PreviewFrameStore store;
  MeetingRecorder recorder;
  std::atomic<bool> running{true};
  std::thread loop([&] {
    broadify::meeting::runFramePipeline(options, state, camera, screen, store, nullptr,
#if defined(_WIN32)
                                        nullptr,
#endif
                                        recorder, running);
  });
  const auto stopLoop = [&] {
    running.store(false);
    if (loop.joinable()) {
      loop.join();
    }
  };
  const auto fail = [&](const char *message) {
    stopLoop();
    std::cerr << "frame_pipeline_loop_test failed: " << message << std::endl;
    std::exit(1);
  };
  const auto rpc = [&](const std::string &request) {
    return broadify::meeting::handleRpc(request, state, camera, screen, store, recorder,
                                        nullptr, options, running);
  };
  // Program and PiP camera reported as stalled (the PiP watch is macOS only).
  const auto stalledFlags = [&] {
    std::lock_guard<std::mutex> lock(state.mutex);
#if defined(__APPLE__)
    return state.cameraStalled && state.pipCameraStalled;
#else
    return state.cameraStalled;
#endif
  };

  // Two cameras open, the first one in the program: its picture reaches the
  // store the virtual camera, the live tile and the preview read.
  const std::string opened = rpc(
      "{\"id\":\"1\",\"method\":\"camera.open_set\",\"camera_indices\":[0,1],"
      "\"camera_stable_keys\":[\"camera-a\",\"camera-b\"]}");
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

  // Pinned today's behaviour (audit MAC-4, WIN-V1, CTRL-3, PIPE-1, OUT-V1,
  // S-MULTI-8, cluster "Stall reopen gate never fires"); inverted by the fix
  // package. The program camera and the PiP camera stop delivering without
  // an error: after 1.5 s the loop reports camera_stalled (macOS: also
  // pip_camera_stalled), but neither reopen gate ever fires, so no camera is
  // reopened at about 3 s (nor later) and the last frame stays.
  const auto before = camera.counters();
  uint64_t ticksBefore = 0u;
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    ticksBefore = state.renderedFrames + state.reusedFrames;
  }
  const auto stallStart = steady_clock::now();
  for (const char *stableKey : {"camera-a", "camera-b"}) {
    if (!camera.updateDevice(stableKey,
                             [](SyntheticCameraDevice &script) { script.delivering = false; })) {
      fail("a camera is not scriptable");
    }
  }
  if (!waitUntil(stalledFlags, milliseconds(3000))) {
    fail("a camera without frames was not reported as stalled");
  }
  while (steady_clock::now() < stallStart + milliseconds(3600)) {
    std::this_thread::sleep_for(milliseconds(50));
  }
  const auto after = camera.counters();
  uint64_t ticksAfter = 0u;
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    ticksAfter = state.renderedFrames + state.reusedFrames;
  }
  // The loop ran at its frame rate meanwhile (about 108 ticks at 30 fps),
  // so the gate was asked on every stalled tick.
  if (ticksAfter - ticksBefore < 30u) {
    fail("the loop did not tick while the camera stalled");
  }
  const auto reopened = [&](const std::string &stableKey) {
    return sessions(after.opens, stableKey) != sessions(before.opens, stableKey) ||
           sessions(after.closes, stableKey) != sessions(before.closes, stableKey);
  };
  if (reopened("camera-b")) {
    fail("pin MAC-4: the stalled program camera was reopened "
         "(the fix package inverts this check)");
  }
  if (reopened("camera-a")) {
    fail("pin MAC-4: the stalled PiP camera was reopened (the fix package inverts this check)");
  }
  if (after.recoverCalls != before.recoverCalls) {
    fail("pin MAC-4: recoverCamera was called for a stalled camera "
         "(the fix package inverts this check)");
  }
  if (!stalledFlags() || !shows(store, kCameraBNewModeColor)) {
    fail("the stalled camera's last frame did not stay in the program");
  }

  // state.get continuity over the real loop. Since the stall began the
  // program has shown camera B's last picture: its age and the time it was
  // held (older than 250 ms) grew with the stall.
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
  const std::string held = continuity();
  if (programCamera(held, "current_ms") < 3000 || programCamera(held, "max_ms") < 3000 ||
      programCamera(held, "max_10s_ms") < 3000 ||
      programCamera(held, "stale_total_ms") < 3000 ||
      extractIntField(held, "ticks_without_camera_layer", -1) != 0) {
    fail("continuity did not show the held picture of the stalled camera");
  }
  // The backend reopens the stalled program camera (its recovery): a new
  // session, but the same picture stays on air and the held time goes on.
  if (!camera.recoverCamera(camera.activeCameraIndex(), options.width, options.height,
                            options.fps)) {
    fail("the test camera did not reopen camera B");
  }
  std::this_thread::sleep_for(milliseconds(300));
  const std::string reopenedB = continuity();
  if (sessionToken(reopenedB, "camera-b").empty() ||
      sessionToken(reopenedB, "camera-b") == sessionToken(held, "camera-b") ||
      programCamera(reopenedB, "current_ms") < programCamera(held, "current_ms") + 250 ||
      programCamera(reopenedB, "stale_total_ms") <
          programCamera(held, "stale_total_ms") + 250) {
    fail("continuity started over with the reopen of the stalled camera");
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

  stopLoop();
  std::cout << "frame_pipeline_loop_test passed" << std::endl;
  return 0;
}
