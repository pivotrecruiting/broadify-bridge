// The camera lab (--camera-lab) on the synthetic camera, a manual clock and
// fake probes: device list rounds and their comparison, time to the first
// frame, the gap of a format change on a running session, a second reader
// that stalls the first, the observation around scripted notifications, the
// path for backends without per-camera status, and a start that is not
// confirmed. No device, no port.
#include "lab/camera_lab.h"

#include "capture/camera_synthetic.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdlib>
#include <functional>
#include <future>
#include <iostream>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace {

using broadify::meeting::CameraCaptureFormat;
using broadify::meeting::CameraInfo;
using broadify::meeting::CameraLab;
using broadify::meeting::CameraLabFormatChange;
using broadify::meeting::CameraLabFrame;
using broadify::meeting::CameraLabIo;
using broadify::meeting::CameraLabMode;
using broadify::meeting::CameraLabProbes;
using broadify::meeting::CameraLabSecondReader;
using broadify::meeting::CameraStreamStatus;
using broadify::meeting::SyntheticCameraDevice;
using broadify::meeting::SyntheticCameraSource;
using std::chrono::milliseconds;
using std::chrono::steady_clock;

void fail(const std::string &message) {
  std::cerr << "camera_lab_test failed: " << message << "\n";
  std::exit(1);
}

#define CHECK(expr)                                                  \
  do {                                                               \
    if (!(expr)) {                                                   \
      fail(std::string(#expr) + " at line " + std::to_string(__LINE__)); \
    }                                                                \
  } while (0)

bool contains(const std::string &value, const std::string &needle) {
  return value.find(needle) != std::string::npos;
}

// Manual clock: sleep() runs the scripted actions at their own time.
class FakeTime {
 public:
  steady_clock::time_point now() const {
    return steady_clock::time_point{} + milliseconds(nowMs_.load());
  }
  int64_t ms() const { return nowMs_.load(); }
  void at(int64_t whenMs, std::function<void()> action) {
    actions_.emplace(whenMs, std::move(action));
  }
  void sleep(milliseconds duration) {
    const int64_t target = nowMs_.load() + duration.count();
    while (!actions_.empty() && actions_.begin()->first <= target) {
      const auto next = actions_.begin();
      nowMs_ = std::max(nowMs_.load(), next->first);
      const std::function<void()> action = next->second;
      actions_.erase(next);
      action();
    }
    nowMs_ = target;
  }

 private:
  std::atomic<int64_t> nowMs_{100'000};
  std::multimap<int64_t, std::function<void()>> actions_;
};

void setDelivering(SyntheticCameraSource &camera, const std::string &key, bool delivering) {
  if (!camera.updateDevice(key, [delivering](SyntheticCameraDevice &device) {
        device.delivering = delivering;
      })) {
    fail("unknown test camera " + key);
  }
}

// The synthetic camera with two lab scripts: a first frame that comes a
// while after each start(), and a backend without per-camera status.
class ScriptedCamera : public SyntheticCameraSource {
 public:
  ScriptedCamera(std::vector<SyntheticCameraDevice> devices, FakeTime &time)
      : SyntheticCameraSource(std::move(devices), [&time] { return time.now(); }), time_(time) {}

  std::map<std::string, int64_t> firstFrameDelayMs;
  bool hideStreamStatus = false;

  bool start(int cameraIndex, uint32_t width, uint32_t height, uint32_t fps) override {
    const std::vector<CameraInfo> cameras = listCameras();
    if (cameraIndex >= 0 && static_cast<size_t>(cameraIndex) < cameras.size()) {
      const std::string key = cameras[static_cast<size_t>(cameraIndex)].stableKey;
      const auto delay = firstFrameDelayMs.find(key);
      if (delay != firstFrameDelayMs.end()) {
        setDelivering(*this, key, false);
        time_.at(time_.ms() + delay->second, [this, key] { setDelivering(*this, key, true); });
      }
    }
    return SyntheticCameraSource::start(cameraIndex, width, height, fps);
  }

  std::vector<CameraStreamStatus> openCameraStatus() const override {
    return hideStreamStatus ? std::vector<CameraStreamStatus>{}
                            : SyntheticCameraSource::openCameraStatus();
  }

 private:
  FakeTime &time_;
};

template <typename T>
std::future<T> ready(T value) {
  std::promise<T> promise;
  promise.set_value(std::move(value));
  return promise.get_future();
}

// A device that pauses 120 ms on a format change and then delivers the new
// size; a second reader that stalls the first reader for 500 ms.
class FakeProbes : public CameraLabProbes {
 public:
  FakeProbes(SyntheticCameraSource &camera, FakeTime &time) : camera_(camera), time_(time) {}

  bool canChangeFormatInPlace() const override { return true; }
  std::future<CameraLabFormatChange> changeFormatInPlace(const CameraInfo &camera,
                                                         CameraLabMode mode) override {
    const std::string key = camera.stableKey;
    camera_.updateDevice(key, [mode](SyntheticCameraDevice &device) {
      device.activeFormat = CameraCaptureFormat{
          mode.width, mode.height, static_cast<double>(mode.fps), mode.fps, "exact", std::nullopt};
      device.delivering = false;
    });
    time_.at(time_.ms() + 120, [this, key] { setDelivering(camera_, key, true); });
    CameraLabFormatChange change;
    change.applied = true;
    change.match = "exact";
    change.width = mode.width;
    change.height = mode.height;
    change.fps = mode.fps;
    change.callMs = 4;
    return ready(change);
  }

  bool canOpenSecondReader() const override { return true; }
  std::future<CameraLabSecondReader> openSecondReader(const CameraInfo &camera,
                                                      milliseconds timeout) override {
    secondReaderTimeout = timeout;
    const std::string key = camera.stableKey;
    setDelivering(camera_, key, false);
    time_.at(time_.ms() + 500, [this, key] { setDelivering(camera_, key, true); });
    CameraLabSecondReader second;
    second.readHr = 0xC00D3704u;
    return ready(second);
  }

  bool startWatching(NotificationSink sink) override {
    sink_ = std::move(sink);
    return true;
  }
  void stopWatching() override {
    sink_ = nullptr;
    stopped = true;
  }

  void notify(const std::string &name) {
    if (!sink_) {
      fail("notification while nothing watches");
    }
    sink_(name, "", "");
  }

  milliseconds secondReaderTimeout{0};
  bool stopped = false;

 private:
  SyntheticCameraSource &camera_;
  FakeTime &time_;
  NotificationSink sink_;
};

SyntheticCameraDevice device(const std::string &key) {
  SyntheticCameraDevice result;
  result.stableKey = key;
  result.label = "Camera " + key;
  return result;
}

std::vector<std::string> linesWith(const std::vector<std::string> &lines,
                                   const std::string &needle) {
  std::vector<std::string> found;
  for (const std::string &line : lines) {
    if (contains(line, needle)) {
      found.push_back(line);
    }
  }
  return found;
}

std::string onlyLineWith(const std::vector<std::string> &lines, const std::string &needle) {
  const std::vector<std::string> found = linesWith(lines, needle);
  if (found.size() != 1u) {
    fail("expected one line with " + needle + ", got " + std::to_string(found.size()));
  }
  return found.front();
}

std::string observeSummary(const std::vector<std::string> &lines, const std::string &key) {
  return onlyLineWith(lines, "\"step\":\"observe_summary\",\"stable_key\":\"" + key + "\"");
}

// A number field of a JSON line (-1 for null or a missing field).
int64_t field(const std::string &line, const std::string &name) {
  const std::string key = "\"" + name + "\":";
  const size_t at = line.find(key);
  if (at == std::string::npos || line.compare(at + key.size(), 4, "null") == 0) {
    return -1;
  }
  return std::stoll(line.substr(at + key.size()));
}

CameraLabIo labIo(FakeTime &time, std::vector<std::string> &lines,
                  std::function<std::future<std::optional<std::string>>(const std::string &)> ask) {
  CameraLabIo io;
  io.now = [&time] { return time.now(); };
  io.sleep = [&time](milliseconds duration) { time.sleep(duration); };
  io.emit = [&lines](const std::string &line) { lines.push_back(line); };
  io.ask = std::move(ask);
  return io;
}

void testPureHelpers() {
  // Gaps count by the later frame's time, in the half-open window.
  const std::vector<CameraLabFrame> frames{{1'000'000'000u, 0, 0},
                                           {1'040'000'000u, 0, 0},
                                           {1'300'000'000u, 0, 0},
                                           {1'333'000'000u, 0, 0}};
  CHECK(broadify::meeting::longestFrameGapMs(frames, 0u, 1'040'000'000u) == 40);
  CHECK(broadify::meeting::longestFrameGapMs(frames, 1'040'000'000u, 2'000'000'000u) == 260);
  CHECK(broadify::meeting::longestFrameGapMs(frames, 1'333'000'000u, 2'000'000'000u) == -1);
  CHECK(broadify::meeting::longestFrameGapMs({}, 0u, 2'000'000'000u) == -1);

  const auto info = [](const std::string &key) {
    CameraInfo camera;
    camera.stableKey = key;
    return camera;
  };
  const auto same = broadify::meeting::compareCameraLists({info("a"), info("b")},
                                                          {info("a"), info("b")});
  CHECK(same.sameOrder && same.moved.empty() && same.added.empty() && same.removed.empty());
  const auto unplugged = broadify::meeting::compareCameraLists({info("a"), info("b")},
                                                               {info("b")});
  CHECK(!unplugged.sameOrder && unplugged.removed == std::vector<std::string>{"a"});
  CHECK(unplugged.moved.size() == 1u && unplugged.moved[0].stableKey == "b" &&
        unplugged.moved[0].from == 1 && unplugged.moved[0].to == 0);

  CameraInfo kind = info("k");
  CHECK(broadify::meeting::cameraKind(kind) == "external");
  kind.builtinCandidate = true;
  CHECK(broadify::meeting::cameraKind(kind) == "builtin");
  kind.continuityCandidate = true;
  CHECK(broadify::meeting::cameraKind(kind) == "continuity");
  kind.virtualCandidate = true;
  CHECK(broadify::meeting::cameraKind(kind) == "virtual");

  const std::vector<CameraLabMode> changes = broadify::meeting::defaultCameraLabFormatChanges();
  CHECK(changes.size() == 6u && changes[4].width == 3840u && changes[4].height == 2160u &&
        changes.back().width == 1920u && changes.back().fps == 30u);
}

// The full session with probes: a reorder and a hot-plug, a camera whose
// first frame comes after 400 ms, a camera that fails to open, format
// changes, a second reader and an observation around sleep and wake.
void testFullSession() {
  FakeTime time;
  ScriptedCamera camera({device("a"), device("b")}, time);
  camera.firstFrameDelayMs["a"] = 400;
  FakeProbes probes(camera, time);
  std::vector<std::string> lines;
  int asks = 0;
  const auto ask = [&](const std::string &prompt) -> std::future<std::optional<std::string>> {
    ++asks;
    if (contains(prompt, "Press Enter to end the observation")) {
      // Sleep at 1 s, camera a stops at 1.1 s, wake at 3 s, a delivers
      // again at 3.4 s, the person ends the observation at 5 s.
      const int64_t at = time.ms();
      auto done = std::make_shared<std::promise<std::optional<std::string>>>();
      time.at(at + 1000, [&probes] { probes.notify("will_sleep"); });
      time.at(at + 1100, [&camera] { setDelivering(camera, "a", false); });
      time.at(at + 3000, [&probes] { probes.notify("did_wake"); });
      time.at(at + 3400, [&camera] { setDelivering(camera, "a", true); });
      time.at(at + 5000, [done] { done->set_value(std::string()); });
      return done->get_future();
    }
    if (contains(prompt, "list again")) {
      if (asks == 2) {
        // The person replugs: b first, a second, a new camera c that fails.
        camera.setDeviceOrder({"b", "a", "c"});
        CHECK(camera.updateDevice("c", [](SyntheticCameraDevice &script) {
          script.openFails = true;
        }));
        return ready(std::optional<std::string>(""));
      }
      return ready(std::optional<std::string>(" N "));
    }
    return ready(std::optional<std::string>(""));
  };
  CameraLab lab(camera, probes, labIo(time, lines, ask), CameraLabMode{64, 36, 30},
                {CameraLabMode{64, 36, 25}, CameraLabMode{128, 72, 30}});
  CHECK(lab.run() == 0);
  CHECK(asks == 4);
  CHECK(lines.front() ==
        "{\"type\":\"camera_lab\",\"step\":\"start\",\"mode\":{\"width\":64,\"height\":36,"
        "\"fps\":30},\"format_in_place\":true,\"second_reader\":true}");
  CHECK(lines.back() == "{\"type\":\"camera_lab\",\"step\":\"end\",\"completed\":true}");

  // Device list before and after the replug, compared with the first list.
  CHECK(onlyLineWith(lines, "\"step\":\"devices\",\"round\":0") ==
        "{\"type\":\"camera_lab\",\"step\":\"devices\",\"round\":0,\"devices\":["
        "{\"index\":0,\"stable_key\":\"a\",\"label\":\"Camera a\",\"kind\":\"external\"},"
        "{\"index\":1,\"stable_key\":\"b\",\"label\":\"Camera b\",\"kind\":\"external\"}]}");
  CHECK(contains(onlyLineWith(lines, "\"step\":\"devices\",\"round\":1"),
                 "{\"index\":0,\"stable_key\":\"b\""));
  CHECK(onlyLineWith(lines, "\"step\":\"devices_compare\"") ==
        "{\"type\":\"camera_lab\",\"step\":\"devices_compare\",\"round\":1,"
        "\"same_order\":false,\"moved\":[{\"stable_key\":\"a\",\"from\":0,\"to\":1},"
        "{\"stable_key\":\"b\",\"from\":1,\"to\":0}],\"added\":[\"c\"],\"removed\":[]}");

  // Time to the first frame: three runs per camera of the latest list.
  const std::vector<std::string> firstFrames = linesWith(lines, "\"step\":\"first_frame\"");
  CHECK(firstFrames.size() == 9u);
  CHECK(contains(firstFrames[0], "\"stable_key\":\"b\",\"run\":1,\"opened\":true"));
  CHECK(field(firstFrames[0], "first_frame_ms") == 0);
  CHECK(contains(firstFrames[0],
                 "\"format\":{\"width\":64,\"height\":36,\"fps\":30,\"match\":\"exact\"},"
                 "\"error\":null}"));
  for (const std::string &line : linesWith(firstFrames, "\"stable_key\":\"a\"")) {
    CHECK(field(line, "first_frame_ms") == 400);
  }
  CHECK(contains(firstFrames[6],
                 "\"stable_key\":\"c\",\"run\":1,\"opened\":false,\"open_ms\":0,"
                 "\"first_frame_ms\":null,\"close_ms\":0,\"format\":null,"
                 "\"error\":\"Synthetic camera c failed to open at 64x36.\"}"));
  CHECK(contains(onlyLineWith(lines, "\"step\":\"first_frame_summary\",\"stable_key\":\"a\""),
                 "\"runs\":3,\"with_frame\":3,\"min_ms\":400,\"max_ms\":400}"));
  CHECK(contains(onlyLineWith(lines, "\"step\":\"first_frame_summary\",\"stable_key\":\"c\""),
                 "\"with_frame\":0,\"min_ms\":null,\"max_ms\":null}"));

  // Format changes on the running session: the device pauses 120 ms, so the
  // gap is 120 ms plus at most one frame interval; the new size is there
  // after 120 ms.
  const std::vector<std::string> changes = linesWith(lines, "\"step\":\"format_change\"");
  CHECK(changes.size() == 5u);
  CHECK(contains(changes[0], "\"stable_key\":\"b\",\"from\":{\"width\":64,\"height\":36,"
                             "\"fps\":30},\"to\":{\"width\":64,\"height\":36,\"fps\":25},"
                             "\"applied\":true,\"match\":\"exact\",\"active\":{\"width\":64,"
                             "\"height\":36,\"fps\":25},\"call_ms\":4,\"baseline_gap_ms\":33,"));
  CHECK(contains(changes[1], "\"from\":{\"width\":64,\"height\":36,\"fps\":25},"
                             "\"to\":{\"width\":128,\"height\":72,\"fps\":30}"));
  for (const std::string &line : linesWith(changes, "\"applied\":true")) {
    CHECK(field(line, "max_gap_ms") >= 120 && field(line, "max_gap_ms") <= 154);
    CHECK(field(line, "first_new_size_ms") == 120);
    CHECK(field(line, "frames_after") > 80);
    CHECK(contains(line, "\"error\":null}"));
  }
  CHECK(changes[4] ==
        "{\"type\":\"camera_lab\",\"step\":\"format_change\",\"stable_key\":\"c\","
        "\"error\":\"Synthetic camera c failed to open at 64x36.\"}");

  // The second reader stalls the first one for 500 ms.
  const std::vector<std::string> readers = linesWith(lines, "\"step\":\"second_reader\"");
  CHECK(readers.size() == 3u);
  CHECK(probes.secondReaderTimeout == milliseconds(5000));
  for (size_t index = 0; index < 2u; ++index) {
    CHECK(contains(readers[index], "\"source_hr\":\"0x00000000\",\"reader_hr\":\"0x00000000\","
                                   "\"read_hr\":\"0xc00d3704\",\"second_first_frame_ms\":null,"
                                   "\"first_reader_frames_during\":0,"));
    CHECK(field(readers[index], "first_reader_max_gap_ms") == 500);
    CHECK(field(readers[index], "first_reader_frames_after") > 40);
  }
  CHECK(contains(readers[2], "\"stable_key\":\"c\",\"error\":"));

  // The observation: both notifications, the gap of camera a from 1.1 s to
  // 3.4 s, and when each camera delivered after the wake.
  CHECK(onlyLineWith(lines, "\"phase\":\"start\"") ==
        "{\"type\":\"camera_lab\",\"step\":\"observe\",\"phase\":\"start\","
        "\"cameras\":[\"b\",\"a\",\"c\"],\"notifications\":true}");
  CHECK(onlyLineWith(lines, "\"name\":\"will_sleep\"") ==
        "{\"type\":\"camera_lab\",\"step\":\"observe\",\"event\":\"notification\","
        "\"name\":\"will_sleep\",\"stable_key\":null,\"detail\":null,\"at_ms\":1000}");
  CHECK(field(onlyLineWith(lines, "\"name\":\"did_wake\""), "at_ms") == 3000);
  const std::string gap = onlyLineWith(lines, "\"event\":\"frame_gap\"");
  CHECK(contains(gap, "\"stable_key\":\"a\""));
  CHECK(field(gap, "gap_ms") >= 2300 && field(gap, "gap_ms") <= 2334);
  CHECK(field(gap, "to_ms") == 3400);
  const std::string summaryA = observeSummary(lines, "a");
  CHECK(field(summaryA, "gaps_over_250ms") == 1);
  CHECK(field(summaryA, "resumed_after_last_notification_ms") == 400);
  CHECK(contains(summaryA, "\"sessions_opened\":0,\"sessions_closed\":0}"));
  const std::string summaryB = observeSummary(lines, "b");
  CHECK(field(summaryB, "gaps_over_250ms") == 0 && field(summaryB, "max_gap_ms") <= 34);
  CHECK(field(summaryB, "resumed_after_last_notification_ms") >= 0 &&
        field(summaryB, "resumed_after_last_notification_ms") <= 34);
  CHECK(field(summaryB, "frames_seen") > 140);
  CHECK(observeSummary(lines, "c") ==
        "{\"type\":\"camera_lab\",\"step\":\"observe_summary\",\"stable_key\":\"c\","
        "\"frames_seen\":0,\"max_gap_ms\":null,\"gaps_over_250ms\":0,"
        "\"last_frame_age_ms\":null,\"resumed_after_last_notification_ms\":null,"
        "\"sessions_opened\":0,\"sessions_closed\":0}");
  CHECK(probes.stopped);

  // Every session the lab opened is closed again.
  CHECK(!camera.isRunning());
  const auto counters = camera.counters();
  for (const auto &[key, opens] : counters.opens) {
    CHECK(counters.closes.count(key) == 1u && counters.closes.at(key) == opens);
  }
}

// A backend without per-camera status and a platform without probes: the
// probe steps are skipped, the observation reads each camera's frames.
void testWithoutProbesOrStreamStatus() {
  FakeTime time;
  ScriptedCamera camera({device("a"), device("b")}, time);
  camera.hideStreamStatus = true;
  CameraLabProbes probes;
  std::vector<std::string> lines;
  const auto ask = [&](const std::string &prompt) -> std::future<std::optional<std::string>> {
    if (contains(prompt, "Press Enter to end the observation")) {
      const int64_t at = time.ms();
      auto done = std::make_shared<std::promise<std::optional<std::string>>>();
      time.at(at + 200, [&camera] { setDelivering(camera, "b", false); });
      time.at(at + 800, [&camera] { setDelivering(camera, "b", true); });
      time.at(at + 1500, [done] { done->set_value(std::string()); });
      return done->get_future();
    }
    return ready(std::optional<std::string>(contains(prompt, "list again") ? "n" : ""));
  };
  CameraLab lab(camera, probes, labIo(time, lines, ask), CameraLabMode{64, 36, 30});
  CHECK(lab.run() == 0);
  CHECK(contains(lines.front(), "\"format_in_place\":false,\"second_reader\":false}"));
  CHECK(onlyLineWith(lines, "\"step\":\"format_change\"") ==
        "{\"type\":\"camera_lab\",\"step\":\"format_change\",\"skipped\":\"platform\"}");
  CHECK(onlyLineWith(lines, "\"step\":\"second_reader\"") ==
        "{\"type\":\"camera_lab\",\"step\":\"second_reader\",\"skipped\":\"platform\"}");
  CHECK(contains(onlyLineWith(lines, "\"phase\":\"start\""), "\"notifications\":false}"));
  const std::string gap = onlyLineWith(lines, "\"event\":\"frame_gap\"");
  CHECK(contains(gap, "\"stable_key\":\"b\""));
  CHECK(field(gap, "gap_ms") >= 600 && field(gap, "gap_ms") <= 634);
  const std::string summaryA = observeSummary(lines, "a");
  CHECK(field(summaryA, "frames_seen") > 40 && field(summaryA, "max_gap_ms") <= 34);
  CHECK(contains(summaryA, "\"resumed_after_last_notification_ms\":null"));
  CHECK(!camera.isRunning());
}

// No confirmation (end of input at the start prompt): nothing is opened.
void testStartNotConfirmed() {
  FakeTime time;
  ScriptedCamera camera({device("a")}, time);
  FakeProbes probes(camera, time);
  std::vector<std::string> lines;
  CameraLab lab(camera, probes,
                labIo(time, lines,
                      [](const std::string &) { return ready(std::optional<std::string>()); }),
                CameraLabMode{64, 36, 30});
  CHECK(lab.run() == 2);
  CHECK(lines.size() == 2u);
  CHECK(lines.back() == "{\"type\":\"camera_lab\",\"step\":\"end\",\"completed\":false}");
  const auto counters = camera.counters();
  CHECK(counters.listCalls == 0 && counters.startCalls == 0 && counters.startSetCalls == 0);
}

}  // namespace

int main() {
  testPureHelpers();
  testFullSession();
  testWithoutProbesOrStreamStatus();
  testStartNotConfirmed();
  std::cout << "camera_lab_test passed\n";
  return 0;
}
