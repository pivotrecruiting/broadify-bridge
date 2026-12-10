// The camera lab (--camera-lab) on the synthetic camera, a manual clock and
// fake probes: device list rounds and their comparison, cameras opened by
// stable key after the list changed (the probes get the entry they were
// opened under), time to the first frame, the gaps of format changes on a
// running session (one longer than the window, one beyond the limit, a call
// beyond the limit), a second reader that stalls the first, backend reopens
// in each step and in a lead, the observation around scripted notifications
// and of a set that opened another camera, the path for backends without
// per-camera status, and a start that is not confirmed. No device, no port.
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
#include <utility>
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

// Reopens the session of an open test camera, as a backend recovery does.
void reopenSession(SyntheticCameraSource &camera, const std::string &key, CameraLabMode mode) {
  for (const CameraStreamStatus &stream : camera.openCameraStatus()) {
    if (stream.stableKey == key) {
      if (!camera.recoverCamera(stream.cameraIndex, mode.width, mode.height, mode.fps)) {
        fail("test camera " + key + " did not reopen");
      }
      return;
    }
  }
  fail("no open session of test camera " + key);
}

// The synthetic camera with three lab scripts: a first frame that comes a
// while after each start(), a list that changes between the lab's lookup and
// the backend's own (a hot-plug at the wrong moment, at start() or at
// startSet()), and a backend without per-camera status.
class ScriptedCamera : public SyntheticCameraSource {
 public:
  ScriptedCamera(std::vector<SyntheticCameraDevice> devices, FakeTime &time)
      : SyntheticCameraSource(std::move(devices), [&time] { return time.now(); }), time_(time) {}

  std::map<std::string, int64_t> firstFrameDelayMs;
  // Applied as the device order at the next start(), before it opens.
  std::vector<std::string> orderAtNextStart;
  // The same for the next startSet().
  std::vector<std::string> orderAtNextStartSet;
  bool hideStreamStatus = false;

  bool start(int cameraIndex, uint32_t width, uint32_t height, uint32_t fps) override {
    if (!orderAtNextStart.empty()) {
      setDeviceOrder(std::exchange(orderAtNextStart, {}));
    }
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

  bool startSet(const std::vector<int> &cameraIndices, uint32_t width, uint32_t height,
                uint32_t fps) override {
    if (!orderAtNextStartSet.empty()) {
      setDeviceOrder(std::exchange(orderAtNextStartSet, {}));
    }
    return SyntheticCameraSource::startSet(cameraIndices, width, height, fps);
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

// How the fake device takes one format change: it keeps its old size while
// the call runs (callMs), then pauses and delivers the new size; `reopen`
// makes the backend reopen its session meanwhile, `reopenLaterMs` (from the
// call) at a time of its own.
constexpr int64_t kFormatCallMs = 60;
// The lab waits this long for a call or a frame (kFirstFrameTimeout).
constexpr int64_t kLabLimitMs = 10000;
struct FormatScript {
  int64_t pauseMs = 120;
  bool reopen = false;
  int64_t callMs = kFormatCallMs;
  int64_t reopenLaterMs = -1;
};

// Probes whose calls end later on the manual clock, so the lab has to read
// frames while they run. A format change follows its FormatScript. A second
// reader stalls the first reader 190 ms after the call (between two frames),
// answers after 300 ms, and the first reader delivers again after 700 ms.
class FakeProbes : public CameraLabProbes {
 public:
  FakeProbes(SyntheticCameraSource &camera, FakeTime &time) : camera_(camera), time_(time) {}

  // One script per change, in the order of the changes, again for each camera.
  std::vector<FormatScript> formatScripts{FormatScript{}};
  // The second reader of this camera also makes the backend reopen it.
  std::string reopenOnSecondReader;

  bool canChangeFormatInPlace() const override { return true; }
  std::future<CameraLabFormatChange> changeFormatInPlace(const CameraInfo &camera,
                                                         CameraLabMode mode) override {
    const FormatScript script = formatScripts[formatCalls_++ % formatScripts.size()];
    const std::string key = camera.stableKey;
    formatCameraIndices[key].push_back(camera.cameraIndex);
    const int64_t at = time_.ms();
    if (script.reopenLaterMs >= 0) {
      time_.at(at + script.reopenLaterMs, [this, key, mode] { reopenSession(camera_, key, mode); });
    }
    if (script.callMs > kLabLimitMs) {
      // Still running at the lab's limit: the future is never ready while
      // the lab polls, and get() blocks until the call ends on this clock.
      return std::async(std::launch::deferred, [this, key, mode, script, at] {
        time_.sleep(milliseconds(at + script.callMs - time_.ms()));
        const CameraLabFormatChange change = applyFormat(key, mode, script);
        time_.at(time_.ms() + script.pauseMs, [this, key] { setDelivering(camera_, key, true); });
        return change;
      });
    }
    const auto answer = std::make_shared<std::promise<CameraLabFormatChange>>();
    time_.at(at + script.callMs, [this, key, mode, script, answer] {
      answer->set_value(applyFormat(key, mode, script));
    });
    time_.at(at + script.callMs + script.pauseMs,
             [this, key] { setDelivering(camera_, key, true); });
    return answer->get_future();
  }

  bool canOpenSecondReader() const override { return true; }
  std::future<CameraLabSecondReader> openSecondReader(const CameraInfo &camera,
                                                      milliseconds timeout) override {
    secondReaderTimeout = timeout;
    const std::string key = camera.stableKey;
    secondReaderCameraIndex[key] = camera.cameraIndex;
    const auto answer = std::make_shared<std::promise<CameraLabSecondReader>>();
    const int64_t at = time_.ms();
    time_.at(at + 190, [this, key] {
      setDelivering(camera_, key, false);
      if (key == reopenOnSecondReader) {
        reopenSession(camera_, key, CameraLabMode{64, 36, 30});
      }
    });
    time_.at(at + 300, [answer] {
      CameraLabSecondReader second;
      second.readHr = 0xC00D3704u;
      answer->set_value(second);
    });
    time_.at(at + 700, [this, key] { setDelivering(camera_, key, true); });
    return answer->get_future();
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
  // The camera index each probe call got, by stable key.
  std::map<std::string, std::vector<int>> formatCameraIndices;
  std::map<std::string, int> secondReaderCameraIndex;

 private:
  // The device takes the new format and pauses.
  CameraLabFormatChange applyFormat(const std::string &key, CameraLabMode mode,
                                    const FormatScript &script) {
    camera_.updateDevice(key, [mode](SyntheticCameraDevice &device) {
      device.activeFormat = CameraCaptureFormat{
          mode.width, mode.height, static_cast<double>(mode.fps), mode.fps, "exact",
          std::nullopt};
      device.delivering = false;
    });
    if (script.reopen) {
      reopenSession(camera_, key, mode);
    }
    CameraLabFormatChange change;
    change.applied = true;
    change.match = "exact";
    change.width = mode.width;
    change.height = mode.height;
    change.fps = mode.fps;
    change.callMs = script.callMs;
    return change;
  }

  SyntheticCameraSource &camera_;
  FakeTime &time_;
  size_t formatCalls_ = 0;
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

// The full session with probes: a reorder and a hot-plug, then after the
// last list another reorder and an unplug, a camera whose first frame comes
// after 400 ms, a camera that fails to open, format changes (one longer than
// the window, with a backend reopen), a second reader with a reopen, and an
// observation around sleep and wake with a reopen.
void testFullSession() {
  FakeTime time;
  ScriptedCamera camera({device("a"), device("b")}, time);
  camera.firstFrameDelayMs["a"] = 400;
  FakeProbes probes(camera, time);
  probes.formatScripts = {{120, false}, {120, false}, {3500, true}};
  probes.reopenOnSecondReader = "a";
  std::vector<std::string> lines;
  int asks = 0;
  const auto ask = [&](const std::string &prompt) -> std::future<std::optional<std::string>> {
    ++asks;
    if (contains(prompt, "Press Enter to end the observation")) {
      // Sleep at 1 s, camera a stops at 1.1 s, wake at 3 s, the backend
      // reopens a at 3.2 s, a delivers again at 3.4 s, the person ends the
      // observation at 5 s.
      const int64_t at = time.ms();
      auto done = std::make_shared<std::promise<std::optional<std::string>>>();
      time.at(at + 1000, [&probes] { probes.notify("will_sleep"); });
      time.at(at + 1100, [&camera] { setDelivering(camera, "a", false); });
      time.at(at + 3000, [&probes] { probes.notify("did_wake"); });
      time.at(at + 3200, [&camera] { reopenSession(camera, "a", CameraLabMode{64, 36, 30}); });
      time.at(at + 3400, [&camera] { setDelivering(camera, "a", true); });
      time.at(at + 5000, [done] { done->set_value(std::string()); });
      return done->get_future();
    }
    if (contains(prompt, "list again")) {
      if (asks == 2) {
        // The person replugs: b first, a second, new cameras c (fails to
        // open) and d.
        camera.setDeviceOrder({"b", "a", "c", "d"});
        CHECK(camera.updateDevice("c", [](SyntheticCameraDevice &script) {
          script.openFails = true;
        }));
        return ready(std::optional<std::string>(""));
      }
      // After the last list a and b swap places and d is unplugged: the lab
      // still measures each camera under its own key.
      time.at(time.ms() + 1, [&camera] { camera.setDeviceOrder({"a", "b", "c"}); });
      return ready(std::optional<std::string>(" N "));
    }
    return ready(std::optional<std::string>(""));
  };
  CameraLab lab(camera, probes, labIo(time, lines, ask), CameraLabMode{64, 36, 30},
                {CameraLabMode{64, 36, 25}, CameraLabMode{128, 72, 30}, CameraLabMode{64, 36, 30}});
  CHECK(lab.run() == 0);
  CHECK(asks == 4);
  CHECK(lines.front() ==
        "{\"type\":\"camera_lab\",\"step\":\"start\",\"mode\":{\"width\":64,\"height\":36,"
        "\"fps\":30},\"format_in_place\":true,\"second_reader\":true}");
  CHECK(lines.back() == "{\"type\":\"camera_lab\",\"step\":\"end\",\"completed\":true}");

  // Device list before and after the replug, compared with the first list;
  // `n` lists once more.
  CHECK(onlyLineWith(lines, "\"step\":\"devices\",\"round\":0") ==
        "{\"type\":\"camera_lab\",\"step\":\"devices\",\"round\":0,\"devices\":["
        "{\"index\":0,\"stable_key\":\"a\",\"label\":\"Camera a\",\"kind\":\"external\"},"
        "{\"index\":1,\"stable_key\":\"b\",\"label\":\"Camera b\",\"kind\":\"external\"}]}");
  CHECK(contains(onlyLineWith(lines, "\"step\":\"devices\",\"round\":1"),
                 "{\"index\":0,\"stable_key\":\"b\""));
  const std::string compared =
      "\"same_order\":false,\"moved\":[{\"stable_key\":\"a\",\"from\":0,\"to\":1},"
      "{\"stable_key\":\"b\",\"from\":1,\"to\":0}],\"added\":[\"c\",\"d\"],\"removed\":[]}";
  CHECK(onlyLineWith(lines, "\"step\":\"devices_compare\",\"round\":1") ==
        "{\"type\":\"camera_lab\",\"step\":\"devices_compare\",\"round\":1," + compared);
  CHECK(onlyLineWith(lines, "\"step\":\"devices_compare\",\"round\":2") ==
        "{\"type\":\"camera_lab\",\"step\":\"devices_compare\",\"round\":2," + compared);
  CHECK(linesWith(lines, "\"step\":\"devices\"").size() == 3u);

  // Time to the first frame: three runs per camera of the last list, each
  // camera opened by its key although a and b swapped places after it.
  const std::vector<std::string> firstFrames = linesWith(lines, "\"step\":\"first_frame\"");
  CHECK(firstFrames.size() == 12u);
  CHECK(contains(firstFrames[0], "\"stable_key\":\"b\",\"run\":1,\"opened\":true"));
  CHECK(contains(firstFrames[0],
                 "\"format\":{\"width\":64,\"height\":36,\"fps\":30,\"match\":\"exact\"},"
                 "\"error\":null}"));
  for (const std::string &line : linesWith(firstFrames, "\"stable_key\":\"b\"")) {
    CHECK(field(line, "first_frame_ms") == 0);
  }
  for (const std::string &line : linesWith(firstFrames, "\"stable_key\":\"a\"")) {
    CHECK(field(line, "first_frame_ms") == 400);
  }
  CHECK(contains(firstFrames[6],
                 "\"stable_key\":\"c\",\"run\":1,\"opened\":false,\"open_ms\":0,"
                 "\"first_frame_ms\":null,\"close_ms\":0,\"format\":null,"
                 "\"error\":\"Synthetic camera c failed to open at 64x36.\"}"));
  CHECK(contains(firstFrames[9],
                 "\"stable_key\":\"d\",\"run\":1,\"opened\":false,\"open_ms\":null,"
                 "\"first_frame_ms\":null,\"close_ms\":0,\"format\":null,"
                 "\"error\":\"not listed\"}"));
  CHECK(contains(onlyLineWith(lines, "\"step\":\"first_frame_summary\",\"stable_key\":\"a\""),
                 "\"runs\":3,\"with_frame\":3,\"min_ms\":400,\"max_ms\":400}"));
  CHECK(contains(onlyLineWith(lines, "\"step\":\"first_frame_summary\",\"stable_key\":\"c\""),
                 "\"with_frame\":0,\"min_ms\":null,\"max_ms\":null}"));

  // Format changes on the running session. The device keeps its old size
  // for 60 ms, then pauses 120 ms: a gap of 120 ms plus at most one frame
  // interval, the new size after 180 ms, nothing for a change of rate only.
  // The third change pauses 3.5 s, longer than the window, while the backend
  // reopens the session.
  const std::vector<std::string> changes = linesWith(lines, "\"step\":\"format_change\"");
  CHECK(changes.size() == 8u);
  CHECK(contains(changes[0], "\"stable_key\":\"b\",\"from\":{\"width\":64,\"height\":36,"
                             "\"fps\":30},\"to\":{\"width\":64,\"height\":36,\"fps\":25},"
                             "\"applied\":true,\"match\":\"exact\",\"active\":{\"width\":64,"
                             "\"height\":36,\"fps\":25},\"call_ms\":60,\"baseline_gap_ms\":33,"));
  CHECK(contains(changes[1], "\"from\":{\"width\":64,\"height\":36,\"fps\":25},"
                             "\"to\":{\"width\":128,\"height\":72,\"fps\":30}"));
  for (size_t measured = 0; measured < 2u; ++measured) {
    const std::string &rateOnly = changes[measured * 3u];
    const std::string &larger = changes[measured * 3u + 1u];
    const std::string &longPause = changes[measured * 3u + 2u];
    CHECK(contains(rateOnly, measured == 0u ? "\"stable_key\":\"b\"" : "\"stable_key\":\"a\""));
    for (const std::string *line : {&rateOnly, &larger}) {
      CHECK(field(*line, "baseline_gap_ms") == 33);
      CHECK(field(*line, "max_gap_ms") >= 120 && field(*line, "max_gap_ms") <= 154);
      CHECK(field(*line, "frames_after") > 80);
      CHECK(contains(*line, "\"open_gap_ms\":null,\"sessions_opened\":0,\"sessions_closed\":0,"
                            "\"error\":null}"));
    }
    CHECK(contains(rateOnly, "\"first_new_size_ms\":null,"));
    CHECK(field(larger, "first_new_size_ms") == 180);
    CHECK(field(longPause, "baseline_gap_ms") == 33);
    CHECK(field(longPause, "max_gap_ms") >= 3500 && field(longPause, "max_gap_ms") <= 3534);
    CHECK(field(longPause, "first_new_size_ms") == 3560);
    CHECK(contains(longPause, "\"open_gap_ms\":null,\"sessions_opened\":1,\"sessions_closed\":1,"
                              "\"error\":null}"));
  }
  CHECK(changes[6] ==
        "{\"type\":\"camera_lab\",\"step\":\"format_change\",\"stable_key\":\"c\","
        "\"error\":\"Synthetic camera c failed to open at 64x36.\"}");
  CHECK(changes[7] ==
        "{\"type\":\"camera_lab\",\"step\":\"format_change\",\"stable_key\":\"d\","
        "\"error\":\"not listed\"}");
  // The probes get each camera's entry of the list it was opened from (a at
  // 0, b at 1 after the swap), not the measured list's (b at 0, a at 1).
  CHECK((probes.formatCameraIndices["b"] == std::vector<int>{1, 1, 1}));
  CHECK((probes.formatCameraIndices["a"] == std::vector<int>{0, 0, 0}));
  CHECK(probes.secondReaderCameraIndex["b"] == 1 && probes.secondReaderCameraIndex["a"] == 0);

  // The second reader stalls the first one from 190 ms to 700 ms and
  // answers after 300 ms: the lab reads the first reader meanwhile (five
  // frames at 30 fps), then 2 s more. The backend reopens camera a.
  const std::vector<std::string> readers = linesWith(lines, "\"step\":\"second_reader\"");
  CHECK(readers.size() == 4u);
  CHECK(probes.secondReaderTimeout == milliseconds(5000));
  for (size_t index = 0; index < 2u; ++index) {
    CHECK(contains(readers[index], index == 0u ? "\"stable_key\":\"b\"" : "\"stable_key\":\"a\""));
    CHECK(contains(readers[index], "\"source_hr\":\"0x00000000\",\"reader_hr\":\"0x00000000\","
                                   "\"read_hr\":\"0xc00d3704\",\"second_first_frame_ms\":null,"
                                   "\"first_reader_frames_during\":5,"
                                   "\"first_reader_frames_after\":49,"
                                   "\"first_reader_max_gap_ms\":533,"));
  }
  CHECK(contains(readers[0], "\"sessions_opened\":0,\"sessions_closed\":0}"));
  CHECK(contains(readers[1], "\"sessions_opened\":1,\"sessions_closed\":1}"));
  CHECK(contains(readers[2], "\"stable_key\":\"c\",\"error\":"));
  CHECK(readers[3] ==
        "{\"type\":\"camera_lab\",\"step\":\"second_reader\",\"stable_key\":\"d\","
        "\"error\":\"not listed\"}");

  // The observation opens the listed cameras at their positions now (a at
  // 0, b at 1), reports both notifications, the gap of camera a from 1.1 s
  // to 3.4 s, when each camera delivered after the wake, and the reopen.
  CHECK(onlyLineWith(lines, "\"step\":\"observe\",\"stable_key\":\"d\"") ==
        "{\"type\":\"camera_lab\",\"step\":\"observe\",\"stable_key\":\"d\","
        "\"error\":\"not listed\"}");
  CHECK((camera.counters().lastStartSetIndices == std::vector<int>{1, 0, 2}));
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
  CHECK(contains(summaryA, "\"sessions_opened\":1,\"sessions_closed\":1}"));
  const std::string summaryB = observeSummary(lines, "b");
  CHECK(field(summaryB, "gaps_over_250ms") == 0 && field(summaryB, "max_gap_ms") <= 34);
  CHECK(field(summaryB, "resumed_after_last_notification_ms") >= 0 &&
        field(summaryB, "resumed_after_last_notification_ms") <= 34);
  CHECK(field(summaryB, "frames_seen") > 140);
  CHECK(contains(summaryB, "\"sessions_opened\":0,\"sessions_closed\":0}"));
  CHECK(observeSummary(lines, "c") ==
        "{\"type\":\"camera_lab\",\"step\":\"observe_summary\",\"stable_key\":\"c\","
        "\"frames_seen\":0,\"max_gap_ms\":null,\"gaps_over_250ms\":0,"
        "\"last_frame_age_ms\":null,\"resumed_after_last_notification_ms\":null,"
        "\"sessions_opened\":0,\"sessions_closed\":0}");
  CHECK(linesWith(lines, "\"step\":\"observe_summary\"").size() == 3u);
  CHECK(probes.stopped);

  // Every session the lab opened is closed again.
  CHECK(!camera.isRunning());
  const auto counters = camera.counters();
  for (const auto &[key, opens] : counters.opens) {
    CHECK(counters.closes.count(key) == 1u && counters.closes.at(key) == opens);
  }
}

// The list changes between the lab's lookup and the backend's own: the
// camera that streams is not the one asked for, and the run says so.
void testOpenChecksTheStreamingCamera() {
  FakeTime time;
  ScriptedCamera camera({device("a"), device("b")}, time);
  camera.orderAtNextStart = {"b", "a"};
  CameraLabProbes probes;
  std::vector<std::string> lines;
  CameraLab lab(camera, probes,
                labIo(time, lines,
                      [](const std::string &prompt) {
                        return ready(std::optional<std::string>(
                            contains(prompt, "list again") ? "n" : ""));
                      }),
                CameraLabMode{64, 36, 30});
  CHECK(lab.run() == 0);
  const std::vector<std::string> firstFrames =
      linesWith(lines, "\"step\":\"first_frame\",\"stable_key\":\"a\"");
  CHECK(firstFrames.size() == 3u);
  CHECK(contains(firstFrames[0], "\"run\":1,\"opened\":true,"));
  CHECK(contains(firstFrames[0], "\"first_frame_ms\":null,"));
  CHECK(contains(firstFrames[0], "\"error\":\"another camera streams: b\"}"));
  CHECK(field(firstFrames[1], "first_frame_ms") == 0 &&
        contains(firstFrames[1], "\"error\":null}"));
}

// A format change after which the device delivers nothing until the limit:
// the gap that is still open is reported as a lower bound, and the next
// change counts it from the last frame before it.
void testFormatChangeGapBeyondTheLimit() {
  FakeTime time;
  ScriptedCamera camera({device("a")}, time);
  FakeProbes probes(camera, time);
  probes.formatScripts = {{12000, false}, {120, false}};
  std::vector<std::string> lines;
  CameraLab lab(camera, probes,
                labIo(time, lines,
                      [](const std::string &prompt) {
                        return ready(std::optional<std::string>(
                            contains(prompt, "list again") ? "n" : ""));
                      }),
                CameraLabMode{64, 36, 30}, {CameraLabMode{128, 72, 30}, CameraLabMode{64, 36, 30}});
  CHECK(lab.run() == 0);
  const std::vector<std::string> changes = linesWith(lines, "\"step\":\"format_change\"");
  CHECK(changes.size() == 2u);
  // Old-size frames for 60 ms, then nothing until the 10 s limit.
  CHECK(contains(changes[0], "\"first_new_size_ms\":null,"));
  CHECK(field(changes[0], "max_gap_ms") >= 33 && field(changes[0], "max_gap_ms") <= 34);
  CHECK(field(changes[0], "open_gap_ms") >= 9940 && field(changes[0], "open_gap_ms") <= 9973);
  // The next change 1 s later ends that gap after 180 ms: about 11.1 s.
  CHECK(contains(changes[1], "\"baseline_gap_ms\":null,"));
  CHECK(field(changes[1], "max_gap_ms") >= 11120 && field(changes[1], "max_gap_ms") <= 11154);
  CHECK(contains(changes[1], "\"open_gap_ms\":null,"));
}

// The format call still runs at the 10 s limit while the camera delivers:
// the lab waits in get() for the last 2 s of the call. That wait is no open
// gap, and the next change does not start from the last frame before it.
void testFormatCallBeyondTheLimit() {
  FakeTime time;
  ScriptedCamera camera({device("a")}, time);
  FakeProbes probes(camera, time);
  FormatScript slow;
  slow.callMs = 12000;
  slow.pauseMs = 0;
  probes.formatScripts = {slow, FormatScript{}};
  std::vector<std::string> lines;
  CameraLab lab(camera, probes,
                labIo(time, lines,
                      [](const std::string &prompt) {
                        return ready(std::optional<std::string>(
                            contains(prompt, "list again") ? "n" : ""));
                      }),
                CameraLabMode{64, 36, 30}, {CameraLabMode{128, 72, 30}, CameraLabMode{64, 36, 30}});
  CHECK(lab.run() == 0);
  const std::vector<std::string> changes = linesWith(lines, "\"step\":\"format_change\"");
  CHECK(changes.size() == 2u);
  CHECK(field(changes[0], "call_ms") == 12000);
  CHECK(field(changes[0], "max_gap_ms") >= 33 && field(changes[0], "max_gap_ms") <= 34);
  CHECK(contains(changes[0], "\"open_gap_ms\":null,"));
  CHECK(field(changes[1], "baseline_gap_ms") >= 0 && field(changes[1], "baseline_gap_ms") <= 34);
}

// The backend reopens the session 3.5 s after a change, in the 1 s lead of
// the next one: the next line counts it.
void testReopenDuringTheLead() {
  FakeTime time;
  ScriptedCamera camera({device("a")}, time);
  FakeProbes probes(camera, time);
  FormatScript reopenLater;
  reopenLater.reopenLaterMs = 3500;
  probes.formatScripts = {reopenLater, FormatScript{}};
  std::vector<std::string> lines;
  CameraLab lab(camera, probes,
                labIo(time, lines,
                      [](const std::string &prompt) {
                        return ready(std::optional<std::string>(
                            contains(prompt, "list again") ? "n" : ""));
                      }),
                CameraLabMode{64, 36, 30}, {CameraLabMode{64, 36, 25}, CameraLabMode{64, 36, 30}});
  CHECK(lab.run() == 0);
  const std::vector<std::string> changes = linesWith(lines, "\"step\":\"format_change\"");
  CHECK(changes.size() == 2u);
  CHECK(contains(changes[0], "\"sessions_opened\":0,\"sessions_closed\":0,"));
  CHECK(contains(changes[1], "\"sessions_opened\":1,\"sessions_closed\":1,"));
}

// A camera plugged in between the lab's lookup and the backend's own takes
// the first position: the set opens it and a, not b. The observation says
// so for both keys.
void testObserveChecksTheOpenedCameras() {
  FakeTime time;
  ScriptedCamera camera({device("a"), device("b")}, time);
  camera.orderAtNextStartSet = {"c", "a", "b"};
  CameraLabProbes probes;
  std::vector<std::string> lines;
  const auto ask = [&](const std::string &prompt) -> std::future<std::optional<std::string>> {
    if (contains(prompt, "Press Enter to end the observation")) {
      auto done = std::make_shared<std::promise<std::optional<std::string>>>();
      time.at(time.ms() + 500, [done] { done->set_value(std::string()); });
      return done->get_future();
    }
    return ready(std::optional<std::string>(contains(prompt, "list again") ? "n" : ""));
  };
  CameraLab lab(camera, probes, labIo(time, lines, ask), CameraLabMode{64, 36, 30});
  CHECK(lab.run() == 0);
  CHECK((camera.counters().lastStartSetIndices == std::vector<int>{0, 1}));
  CHECK(onlyLineWith(lines, "\"error\":\"not opened\"") ==
        "{\"type\":\"camera_lab\",\"step\":\"observe\",\"stable_key\":\"b\","
        "\"error\":\"not opened\"}");
  CHECK(onlyLineWith(lines, "\"error\":\"opened, not requested\"") ==
        "{\"type\":\"camera_lab\",\"step\":\"observe\",\"stable_key\":\"c\","
        "\"error\":\"opened, not requested\"}");
  CHECK(field(observeSummary(lines, "b"), "frames_seen") == 0);
  CHECK(field(observeSummary(lines, "a"), "frames_seen") > 10);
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
  testOpenChecksTheStreamingCamera();
  testFormatChangeGapBeyondTheLimit();
  testFormatCallBeyondTheLimit();
  testReopenDuringTheLead();
  testObserveChecksTheOpenedCameras();
  testWithoutProbesOrStreamStatus();
  testStartNotConfirmed();
  std::cout << "camera_lab_test passed\n";
  return 0;
}
