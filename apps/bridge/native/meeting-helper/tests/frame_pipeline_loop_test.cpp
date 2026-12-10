// The real program loop (runFramePipeline) on its own thread with the
// synthetic camera, the stub screen source and the stub recorder, driven
// through handleRpc like the control server does. No device, no socket, no
// port: the frame store the outputs read is checked directly. Runs about six
// seconds of wall time, most of it in the stall check.
#include "capture/camera_synthetic.h"
#include "capture/screen_capture_stub.h"
#include "control/control_server.h"
#include "pipeline/frame_pipeline.h"
#include "preview/preview_frame_store.h"
#include "recorder/meeting_recorder.h"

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

using broadify::meeting::MeetingRecorder;
using broadify::meeting::MeetingState;
using broadify::meeting::Options;
using broadify::meeting::PreviewFrame;
using broadify::meeting::PreviewFrameStore;
using broadify::meeting::StubScreenCaptureSource;
using broadify::meeting::SyntheticCameraDevice;
using broadify::meeting::SyntheticCameraSource;
using std::chrono::milliseconds;
using std::chrono::steady_clock;

using Rgb = std::array<uint8_t, 3>;
constexpr Rgb kCameraAColor{220, 30, 30};
constexpr Rgb kCameraBColor{30, 200, 60};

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
  SyntheticCameraSource camera(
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
  const auto stalledFlag = [&] {
    std::lock_guard<std::mutex> lock(state.mutex);
    return state.cameraStalled;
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

  // Pinned today's behaviour (audit MAC-4, WIN-V1, CTRL-3, PIPE-1, cluster
  // "Stall reopen gate never fires"); inverted by the fix package. The
  // program camera stops delivering without an error: after 1.5 s the loop
  // reports camera_stalled, but its reopen gate never fires, so the camera
  // is not reopened at about 3 s (nor later) and the last frame stays.
  const auto before = camera.counters();
  uint64_t ticksBefore = 0u;
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    ticksBefore = state.renderedFrames + state.reusedFrames;
  }
  const auto stallStart = steady_clock::now();
  if (!camera.updateDevice("camera-b",
                           [](SyntheticCameraDevice &script) { script.delivering = false; })) {
    fail("camera B is not scriptable");
  }
  if (!waitUntil(stalledFlag, milliseconds(3000))) {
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
  if (after.recoverCalls != before.recoverCalls ||
      sessions(after.opens, "camera-b") != sessions(before.opens, "camera-b") ||
      sessions(after.closes, "camera-b") != sessions(before.closes, "camera-b")) {
    fail("pin MAC-4: the stalled camera was reopened (the fix package inverts this check)");
  }
  if (!stalledFlag() || !shows(store, kCameraBColor)) {
    fail("the stalled camera's last frame did not stay in the program");
  }

  stopLoop();
  std::cout << "frame_pipeline_loop_test passed" << std::endl;
  return 0;
}
