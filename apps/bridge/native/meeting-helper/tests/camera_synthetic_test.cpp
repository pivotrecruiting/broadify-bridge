// The scriptable test camera on a manual clock: frames per session at the
// requested rate, stall, a mode change, slow and failed open, list reorder
// and hot-plug, per-session frame age, counted sessions and the fault RPC
// body.
#include "capture/camera_synthetic.h"

#include <atomic>
#include <chrono>
#include <cstdlib>
#include <iostream>
#include <string>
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

using broadify::meeting::CameraCaptureFormat;
using broadify::meeting::CameraStreamStatus;
using broadify::meeting::SyntheticCameraDevice;
using broadify::meeting::SyntheticCameraSource;
using broadify::meeting::VideoFrame;
using std::chrono::milliseconds;
using std::chrono::steady_clock;

SyntheticCameraDevice device(const std::string &key, uint8_t red) {
  SyntheticCameraDevice result;
  result.stableKey = key;
  result.label = "Camera " + key;
  result.color = {red, 20, 30};
  return result;
}

bool contains(const std::string &value, const std::string &needle) {
  return value.find(needle) != std::string::npos;
}

const CameraStreamStatus *findStream(const std::vector<CameraStreamStatus> &streams,
                                     int cameraIndex) {
  for (const CameraStreamStatus &stream : streams) {
    if (stream.cameraIndex == cameraIndex) {
      return &stream;
    }
  }
  return nullptr;
}

}  // namespace

int main() {
  std::atomic<int64_t> clockMs{10'000};
  const auto advance = [&clockMs](int64_t ms) { clockMs += ms; };
  SyntheticCameraSource camera({device("a", 200), device("b", 100)}, [&clockMs] {
    return steady_clock::time_point{} + milliseconds(clockMs.load());
  });

  // The list: position = camera index, synthetic backend, counted.
  {
    const auto cameras = camera.listCameras();
    CHECK(cameras.size() == 2u);
    CHECK(cameras[0].cameraIndex == 0 && cameras[0].stableKey == "a");
    CHECK(cameras[1].cameraIndex == 1 && cameras[1].stableKey == "b");
    CHECK(cameras[0].backend == "synthetic");
    CHECK(camera.counters().listCalls == 1);
  }

  // Frames: the first one at open, then one per 1/fps; a late reader gets
  // the newest. Size and colour are the session's and the device's.
  CHECK(camera.start(0, 64, 36, 30));
  CHECK(camera.isRunning() && camera.activeCameraIndex() == 0);
  CHECK(camera.activeCameraStableKey() == "a");
  VideoFrame frame;
  CHECK(camera.copyLatestFrameIfNew(0u, frame));
  CHECK(frame.width == 64u && frame.height == 36u);
  CHECK(frame.rgba.size() == 64u * 36u * 4u);
  CHECK(frame.rgba[0] == 200u && frame.rgba[1] == 20u && frame.rgba[3] == 255u);
  const uint64_t firstFrameNs = frame.timestampNs;
  advance(20);
  CHECK(!camera.copyLatestFrameIfNew(firstFrameNs, frame));
  advance(80);  // 100 ms after the first frame: three more at 30 fps
  CHECK(camera.copyLatestFrameIfNew(firstFrameNs, frame));
  CHECK(frame.timestampNs > firstFrameNs);
  {
    const auto streams = camera.openCameraStatus();
    CHECK(streams.size() == 1u);
    CHECK(streams[0].stableKey == "a" && streams[0].frames == 4u);
    CHECK(streams[0].lastFrameAgeMs == 0);
    CHECK(!streams[0].pending);
  }

  // Stall: no frame and a growing age; delivery resumes with a frame at once.
  CHECK(camera.updateDevice("a", [](SyntheticCameraDevice &script) { script.delivering = false; }));
  const uint64_t stalledFrameNs = frame.timestampNs;
  advance(2000);
  CHECK(!camera.copyLatestFrameIfNew(stalledFrameNs, frame));
  CHECK(camera.openCameraStatus()[0].lastFrameAgeMs >= 2000);
  CHECK(camera.updateDevice("a", [](SyntheticCameraDevice &script) { script.delivering = true; }));
  CHECK(camera.copyLatestFrameIfNew(stalledFrameNs, frame));
  CHECK(camera.openCameraStatus()[0].lastFrameAgeMs == 0);
  CHECK(!camera.updateDevice("missing", [](SyntheticCameraDevice &) {}));

  // Another mode set from outside (activeFormat): from the next frame on,
  // frames have its size.
  CHECK(camera.updateDevice("a", [](SyntheticCameraDevice &script) {
    script.activeFormat = CameraCaptureFormat{32u, 18u, 30.0};
  }));
  advance(40);
  CHECK(camera.copyLatestFrameIfNew(frame.timestampNs, frame));
  CHECK(frame.width == 32u && frame.height == 18u && frame.rgba.size() == 32u * 18u * 4u);
  CHECK(camera.updateDevice("a", [](SyntheticCameraDevice &script) {
    script.activeFormat.reset();
  }));

  // Warm switch (macOS rule): b opens beside a and takes the program; a
  // stays open as a standby.
  CHECK(camera.start(1, 64, 36, 30));
  CHECK(camera.activeCameraIndex() == 1);
  CHECK((camera.activeCameraSet() == std::vector<int>{0, 1}));
  // A camera that delivers nothing does not take the program.
  camera.setDeviceOrder({"a", "b", "c"});
  CHECK(camera.updateDevice("c", [](SyntheticCameraDevice &script) { script.delivering = false; }));
  CHECK(!camera.start(2, 64, 36, 30));
  CHECK(contains(camera.lastError(), "delivered no frame"));
  CHECK(camera.activeCameraIndex() == 1);

  // Slow open: the set waits for the slowest camera (real time).
  CHECK(camera.updateDevice("c", [](SyntheticCameraDevice &script) {
    script.delivering = true;
    script.openDelay = milliseconds(50);
  }));
  const auto slowStart = steady_clock::now();
  CHECK(camera.startSet({0, 1, 2}, 64, 36, 30));
  CHECK(steady_clock::now() - slowStart >= milliseconds(50));
  CHECK((camera.activeCameraSet() == std::vector<int>{0, 1, 2}));
  // An unchanged set touches no session; the first camera is the program.
  const auto beforeKeep = camera.counters();
  CHECK(camera.startSet({0, 1}, 64, 36, 30));
  CHECK(camera.activeCameraIndex() == 0);
  CHECK(camera.counters().opens == beforeKeep.opens);
  CHECK(camera.counters().closes.at("c") == beforeKeep.closes.at("c") + 1);

  // Failed open: always, or only at one width.
  CHECK(camera.updateDevice("b", [](SyntheticCameraDevice &script) {
    script.openFailsAtWidths = {1920u};
  }));
  CHECK(camera.startSet({0, 1}, 1920, 1080, 30));  // a opens, b does not
  CHECK((camera.activeCameraSet() == std::vector<int>{0}));
  CHECK(contains(camera.lastError(), "b failed to open at 1920x1080"));
  CHECK(camera.startSet({0, 1}, 3840, 2160, 30));
  CHECK((camera.activeCameraSet() == std::vector<int>{0, 1}));
  CHECK(camera.counters().lastOpenWidth == 3840u);

  // Reorder: the list follows, the open sessions keep the index they were
  // opened under (as the platform backends do).
  camera.setDeviceOrder({"b", "a", "c"});
  {
    const auto cameras = camera.listCameras();
    CHECK(cameras[0].stableKey == "b" && cameras[1].stableKey == "a");
    const auto streams = camera.openCameraStatus();
    CHECK(findStream(streams, 0) != nullptr && findStream(streams, 0)->stableKey == "a");
  }
  // Unplug: the session of the missing device stalls. Hot-plug: a new key is
  // listed with the default script.
  camera.setDeviceOrder({"b", "c", "d"});
  {
    const uint64_t framesBefore = findStream(camera.openCameraStatus(), 0)->frames;
    advance(500);
    CHECK(findStream(camera.openCameraStatus(), 0)->frames == framesBefore);
    const auto cameras = camera.listCameras();
    CHECK(cameras.size() == 3u && cameras[2].stableKey == "d");
  }

  // recoverCamera closes and opens that one session at once.
  {
    const auto before = camera.counters();
    CHECK(camera.recoverCamera(1, 3840, 2160, 30));
    const auto after = camera.counters();
    CHECK(after.recoverCalls == before.recoverCalls + 1);
    CHECK(after.closes.at("b") == before.closes.at("b") + 1);
    CHECK(after.opens.at("b") == before.opens.at("b") + 1);
    CHECK(!camera.recoverCamera(7, 3840, 2160, 30));
  }

  // stop closes every session; a failed fresh start leaves a sticky error
  // with the time of the failure, a later enumeration clears only the live one.
  camera.stop();
  CHECK(!camera.isRunning() && camera.activeCameraSet().empty());
  CHECK(camera.updateDevice("c", [](SyntheticCameraDevice &script) { script.openFails = true; }));
  CHECK(!camera.start(1, 64, 36, 30));
  CHECK(!camera.isRunning());
  CHECK(contains(camera.stickyLastError(), "c failed to open"));
  CHECK(camera.stickyLastErrorAtMs() == static_cast<uint64_t>(clockMs.load()));
  (void)camera.listCameras();
  CHECK(camera.lastError().empty() && !camera.stickyLastError().empty());

  // The fault RPC body: list order, then the script of one device.
  {
    std::string error;
    const std::string result = camera.applyFaultRequest(
        "{\"method\":\"camera.synthetic.fault\",\"devices\":[\"a\",\"b\"],"
        "\"stable_key\":\"b\",\"delivering\":false,\"open_delay_ms\":250,"
        "\"open_fails\":true}",
        error);
    CHECK(error.empty());
    CHECK(contains(result, "{\"stable_key\":\"b\",\"camera_index\":1,\"delivering\":false,"
                           "\"open_delay_ms\":250,\"open_fails\":true,"));
    CHECK(contains(result, "{\"stable_key\":\"d\",\"camera_index\":null,"));
    CHECK(camera.listCameras().size() == 2u);
    (void)camera.applyFaultRequest("{\"stable_key\":\"nope\",\"delivering\":true}", error);
    CHECK(contains(error, "Unknown synthetic camera: nope"));
    error.clear();
    (void)camera.applyFaultRequest("{\"delivering\":true}", error);
    CHECK(contains(error, "stable_key is required"));
  }

  std::cout << "camera_synthetic_test passed\n";
  return 0;
}
