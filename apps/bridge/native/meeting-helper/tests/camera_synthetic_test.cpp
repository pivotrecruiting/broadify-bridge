// The scriptable test camera on a manual clock: frames per session at the
// requested rate, stall, a mode change, slow and failed open, list reorder
// and hot-plug, per-session frame age, counted sessions, a slow start with
// session ids, the fault RPC body, the end of a pending switch by an
// explicit program choice, the start of a program camera without session,
// cameras by device: a cut, a frame, a set and a recovery that stay on
// the same device when the list changes its order, and opens beside control
// (real clock, real threads): a cut and a stop are answered while a start or
// a set waits in a slow open, and the cut is not undone when the open ends.
#include "capture/camera_synthetic.h"
#include "helper_common/helper_event_log.h"

#include <atomic>
#include <chrono>
#include <cstdlib>
#include <functional>
#include <iostream>
#include <map>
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

using broadify::meeting::CameraCaptureFormat;
using broadify::meeting::CameraRef;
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
  // A camera that delivers nothing does not take the program: it stays open
  // as a standby and the switch waits for its frame (pending). Its first
  // frame moves the program.
  camera.setDeviceOrder({"a", "b", "c"});
  CHECK(camera.updateDevice("c", [](SyntheticCameraDevice &script) { script.delivering = false; }));
  CHECK(camera.start(2, 64, 36, 30));
  CHECK(camera.activeCameraIndex() == 1 && camera.pendingProgramCameraIndex() == 2);
  CHECK((camera.activeCameraSet() == std::vector<int>{0, 1, 2}));
  advance(2000);
  CHECK(camera.activeCameraIndex() == 1);
  CHECK(camera.updateDevice("c", [](SyntheticCameraDevice &script) { script.delivering = true; }));
  CHECK(camera.activeCameraIndex() == 2 && camera.pendingProgramCameraIndex() == -1);
  // Selected again while it stalls in its grace: kept, no new session; the
  // switch is given up when no frame comes by the end of the grace (15 s
  // after its open), and the program stays.
  CHECK(camera.start(1, 64, 36, 30));
  CHECK(camera.updateDevice("c", [](SyntheticCameraDevice &script) { script.delivering = false; }));
  advance(3000);
  {
    const auto before = camera.counters();
    CHECK(camera.start(2, 64, 36, 30));
    CHECK(camera.activeCameraIndex() == 1 && camera.pendingProgramCameraIndex() == 2);
    CHECK(camera.counters().opens.at("c") == before.opens.at("c"));
    advance(10'000);
    CHECK(camera.activeCameraIndex() == 1 && camera.pendingProgramCameraIndex() == -1);
    CHECK((camera.activeCameraSet() == std::vector<int>{0, 1, 2}));
    CHECK(camera.counters().closes.count("c") == 0u);
  }
  CHECK(camera.startSet({0, 1}, 64, 36, 30));

  // Slow open: the set waits for the slowest camera (real time).
  CHECK(camera.updateDevice("c", [](SyntheticCameraDevice &script) {
    script.delivering = true;
    script.openDelay = milliseconds(50);
  }));
  const auto slowStart = steady_clock::now();
  CHECK(camera.startSet({0, 1, 2}, 64, 36, 30));
  CHECK(steady_clock::now() - slowStart >= milliseconds(50));
  CHECK((camera.activeCameraSet() == std::vector<int>{0, 1, 2}));
  // A set touches no session it keeps and leaves the program where it is
  // (camera b), although b is not its first camera.
  const auto beforeKeep = camera.counters();
  CHECK(camera.startSet({0, 1}, 64, 36, 30));
  CHECK(camera.activeCameraIndex() == 1 && camera.activeCameraStableKey() == "b");
  CHECK(camera.counters().opens == beforeKeep.opens);
  CHECK(camera.counters().closes.at("c") == beforeKeep.closes.at("c") + 1);

  // Failed open: always, or only at one width.
  CHECK(camera.updateDevice("b", [](SyntheticCameraDevice &script) {
    script.openFailsAtWidths = {1920u};
  }));
  CHECK(camera.startSet({0, 1}, 1920, 1080, 30));  // a opens, b does not
  CHECK((camera.activeCameraSet() == std::vector<int>{0}));
  CHECK(contains(camera.lastError(), "b failed to open at 1920x1080"));
  // The program camera b was closed for the other size and did not come
  // back: the first requested camera that runs has the program.
  CHECK(camera.activeCameraIndex() == 0 && camera.activeCameraStableKey() == "a");
  CHECK(camera.startSet({0, 1}, 3840, 2160, 30));
  CHECK((camera.activeCameraSet() == std::vector<int>{0, 1}));
  CHECK(camera.counters().lastOpenWidth == 3840u);

  // Reorder: the list follows, and so does the list index of every open
  // session and of the program camera, from the next enumeration on. The
  // sessions themselves stay with their devices.
  camera.setDeviceOrder({"b", "a", "c"});
  {
    const auto before = camera.counters();
    CHECK(camera.activeCameraIndex() == 0);  // The list has not been read yet.
    const auto cameras = camera.listCameras();
    CHECK(cameras[0].stableKey == "b" && cameras[1].stableKey == "a");
    CHECK(cameras[1].active && !cameras[0].active);
    const auto streams = camera.openCameraStatus();
    CHECK(findStream(streams, 0) != nullptr && findStream(streams, 0)->stableKey == "b");
    CHECK(findStream(streams, 1) != nullptr && findStream(streams, 1)->stableKey == "a");
    CHECK(camera.activeCameraIndex() == 1 && camera.activeCameraStableKey() == "a");
    CHECK((camera.activeCameraSet() == std::vector<int>{0, 1}));
    CHECK(camera.counters().opens == before.opens && camera.counters().closes == before.closes);
  }
  // Unplug: the session of the missing device stalls and keeps the index it
  // had last. Hot-plug: a new key is listed with the default script.
  camera.setDeviceOrder({"b", "c", "d"});
  {
    const uint64_t framesBefore = findStream(camera.openCameraStatus(), 1)->frames;
    advance(500);
    CHECK(findStream(camera.openCameraStatus(), 1)->frames == framesBefore);
    const auto cameras = camera.listCameras();
    CHECK(cameras.size() == 3u && cameras[2].stableKey == "d");
    CHECK(findStream(camera.openCameraStatus(), 1)->stableKey == "a");
    // No index names the unplugged camera any more: index 1 is camera c now,
    // which is not open.
    CHECK(!camera.setProgramCamera(1));
    CHECK(camera.activeCameraStableKey() == "a");
  }

  // recoverCamera closes and opens that one session at once.
  {
    const auto before = camera.counters();
    CHECK(camera.recoverCamera(0, 3840, 2160, 30));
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

  // Slow start: every session has its own id and start time; its first
  // frame comes `firstFrameDelay` after the open, the second `startupGap`
  // after the first, then one per 1/fps. A reopen is a new session with the
  // same slow start. A warm switch to a camera whose first frame comes later
  // than the switch waits (4 s) keeps its session open and moves the program
  // on that frame; so does a switch to an open standby that is still
  // starting. A frame after the session's startup grace comes too late.
  {
    std::atomic<int64_t> slowMs{50'000};
    const auto step = [&slowMs](int64_t ms) { slowMs += ms; };
    SyntheticCameraDevice slow = device("slow", 60);
    slow.firstFrameDelay = milliseconds(5000);
    slow.startupGap = milliseconds(3000);
    SyntheticCameraSource slowCamera({device("quick", 30), slow}, [&slowMs] {
      return steady_clock::time_point{} + milliseconds(slowMs.load());
    });
    CHECK(slowCamera.startSet({1}, 64, 36, 30));
    const auto openedAt = steady_clock::time_point{} + milliseconds(50'000);
    const auto status = [&slowCamera] { return slowCamera.openCameraStatus().at(0); };
    CHECK(status().sessionId != 0u && status().sessionStartedAt == openedAt);
    const uint64_t firstSession = status().sessionId;
    step(4999);
    CHECK(status().frames == 0u && status().latestFrameNs == 0u);
    step(1);
    CHECK(status().frames == 1u);
    step(2999);
    CHECK(status().frames == 1u);
    step(1);
    CHECK(status().frames == 2u);
    step(100);
    CHECK(status().frames == 5u && status().sessionId == firstSession);
    CHECK(slowCamera.recoverCamera(1, 64, 36, 30));
    CHECK(status().sessionId != firstSession && status().frames == 0u);
    CHECK(status().sessionStartedAt == openedAt + milliseconds(8100));
    step(5000);
    CHECK(status().frames == 1u);

    CHECK(slowCamera.startSet({0}, 64, 36, 30));
    const auto before = slowCamera.counters();
    CHECK(slowCamera.start(1, 64, 36, 30));
    CHECK(slowCamera.lastError().empty());
    CHECK(slowCamera.activeCameraIndex() == 0 && slowCamera.pendingProgramCameraIndex() == 1);
    CHECK(slowCamera.counters().opens.at("slow") == before.opens.at("slow") + 1);
    CHECK(slowCamera.counters().closes.at("slow") == before.closes.at("slow"));
    step(4999);
    CHECK(slowCamera.activeCameraIndex() == 0);
    step(1);
    CHECK(slowCamera.activeCameraIndex() == 1 && slowCamera.pendingProgramCameraIndex() == -1);
    // An open standby in the pause after its first frame: kept, and the
    // program moves on its second frame.
    CHECK(slowCamera.startSet({0, 1}, 64, 36, 30));
    CHECK(slowCamera.setProgramCamera(0));
    CHECK(slowCamera.activeCameraIndex() == 0);
    step(2500);
    CHECK(slowCamera.start(1, 64, 36, 30));
    CHECK(slowCamera.activeCameraIndex() == 0 && slowCamera.pendingProgramCameraIndex() == 1);
    step(500);
    CHECK(slowCamera.activeCameraIndex() == 1);
    CHECK(slowCamera.counters().opens.at("slow") == before.opens.at("slow") + 1);
    // A first frame after the grace does not move the program; the session
    // stays open as a standby.
    CHECK(slowCamera.updateDevice("slow", [](SyntheticCameraDevice &script) {
      script.firstFrameDelay = milliseconds(20'000);
    }));
    CHECK(slowCamera.startSet({0}, 64, 36, 30));
    CHECK(slowCamera.start(1, 64, 36, 30));
    step(15'000);
    CHECK(slowCamera.activeCameraIndex() == 0 && slowCamera.pendingProgramCameraIndex() == -1);
    step(5'000);
    CHECK(slowCamera.activeCameraIndex() == 0);
    CHECK((slowCamera.activeCameraSet() == std::vector<int>{0, 1}));
    // Within the 4 s the switch takes it at once (without the wait).
    CHECK(slowCamera.updateDevice("slow", [](SyntheticCameraDevice &script) {
      script.firstFrameDelay = milliseconds(3000);
    }));
    CHECK(slowCamera.startSet({0}, 64, 36, 30));
    CHECK(slowCamera.start(1, 64, 36, 30));
    CHECK(slowCamera.activeCameraIndex() == 1 && slowCamera.pendingProgramCameraIndex() == -1);

    std::string error;
    CHECK(contains(slowCamera.applyFaultRequest(
                       "{\"stable_key\":\"quick\",\"first_frame_delay_ms\":9000,"
                       "\"startup_gap_ms\":4000}",
                       error),
                   "{\"stable_key\":\"quick\",\"camera_index\":0,\"delivering\":true,"
                   "\"open_delay_ms\":0,\"open_fails\":false,\"first_frame_delay_ms\":9000,"
                   "\"startup_gap_ms\":4000,"));
    CHECK(error.empty());
  }

  // A standby chosen in the last second of its grace: the switch waits at
  // least the 4 s of the control call (warmSwitchDeadline), so the first
  // frame 2 s after the choice, 1 s after the end of the grace, still moves
  // the program (on macOS within the call's wait). Without a frame the
  // switch ends 4 s after the choice.
  {
    std::atomic<int64_t> lateMs{300'000};
    SyntheticCameraDevice lateStandby = device("late-standby", 80);
    lateStandby.firstFrameDelay = milliseconds(16'000);
    SyntheticCameraSource lateCamera({device("on-air", 30), lateStandby}, [&lateMs] {
      return steady_clock::time_point{} + milliseconds(lateMs.load());
    });
    const auto eventsOf = [](uint64_t since, const std::string &type) {
      int count = 0;
      for (const auto &event : broadify::helper::recentHelperEvents(since)) {
        count += contains(event.line, "\"type\":\"" + type + "\"") ? 1 : 0;
      }
      return count;
    };
    CHECK(lateCamera.startSet({0, 1}, 64, 36, 30));
    CHECK(lateCamera.activeCameraIndex() == 0);
    lateMs += 14'000;
    uint64_t since = broadify::helper::latestHelperEventSeq();
    CHECK(lateCamera.start(1, 64, 36, 30));
    CHECK(lateCamera.activeCameraIndex() == 0 && lateCamera.pendingProgramCameraIndex() == 1);
    CHECK(lateCamera.counters().opens.at("late-standby") == 1);
    lateMs += 1'500;
    CHECK(lateCamera.activeCameraIndex() == 0 && lateCamera.pendingProgramCameraIndex() == 1);
    lateMs += 500;
    CHECK(lateCamera.activeCameraIndex() == 1 && lateCamera.pendingProgramCameraIndex() == -1);
    CHECK(eventsOf(since, "camera_first_frame_timeout") == 0);
    CHECK(eventsOf(since, "camera_program_switched") == 1);

    CHECK(lateCamera.updateDevice("late-standby", [](SyntheticCameraDevice &script) {
      script.firstFrameDelay = milliseconds(30'000);
    }));
    CHECK(lateCamera.startSet({0}, 64, 36, 30));
    CHECK(lateCamera.startSet({0, 1}, 64, 36, 30));
    lateMs += 14'000;
    since = broadify::helper::latestHelperEventSeq();
    CHECK(lateCamera.start(1, 64, 36, 30));
    lateMs += 3'900;
    CHECK(lateCamera.pendingProgramCameraIndex() == 1);
    lateMs += 200;
    CHECK(lateCamera.activeCameraIndex() == 0 && lateCamera.pendingProgramCameraIndex() == -1);
    CHECK(eventsOf(since, "camera_first_frame_timeout") == 1);
  }

  // The auto-director hears a camera's microphone only once the camera has a
  // picture: the program camera, not the slow camera a pending switch waits
  // for (its microphone runs from the open), not a standby without a frame.
  // With its first frame the awaited camera takes the program and is heard.
  {
    std::atomic<int64_t> audioMs{400'000};
    SyntheticCameraDevice quiet = device("quiet", 30);
    quiet.audioLevel = 0.1f;
    SyntheticCameraDevice loudSlow = device("loud-slow", 60);
    loudSlow.firstFrameDelay = milliseconds(6000);
    loudSlow.audioLevel = 0.6f;
    SyntheticCameraDevice mute = device("mute", 90);
    mute.delivering = false;
    mute.audioLevel = 0.9f;
    SyntheticCameraSource audioCamera({quiet, loudSlow, mute}, [&audioMs] {
      return steady_clock::time_point{} + milliseconds(audioMs.load());
    });
    using Levels = std::map<int, float>;
    audioCamera.setAudioLevelsEnabled(true);
    CHECK(audioCamera.startSet({0, 2}, 64, 36, 30));
    CHECK((audioCamera.cameraAudioLevels() == Levels{{0, 0.1f}}));
    CHECK(audioCamera.start(1, 64, 36, 30));
    CHECK(audioCamera.pendingProgramCameraIndex() == 1);
    CHECK((audioCamera.cameraAudioLevels() == Levels{{0, 0.1f}}));
    audioMs += 6'000;
    CHECK(audioCamera.activeCameraIndex() == 1);
    CHECK((audioCamera.cameraAudioLevels() == Levels{{0, 0.1f}, {1, 0.6f}}));
    audioCamera.setAudioLevelsEnabled(false);
    CHECK((audioCamera.cameraAudioLevels() == Levels{{0, 0.0f}, {1, 0.0f}}));
  }

  // Every explicit program choice ends a pending switch, once, with
  // camera_program_switch_cancelled: the program stays where the choice put
  // it, and the awaited camera's frame no longer moves it. The choice of
  // the camera on air opens nothing, so the control server ends the switch
  // (cancelPendingProgramSwitch); a start of another camera, a program
  // select, a select, a set and a stop end it by themselves.
  {
    std::atomic<int64_t> nowMs{90'000};
    SyntheticCameraDevice dark = device("dark", 60);
    dark.delivering = false;
    SyntheticCameraSource cancelCamera({device("on-air", 30), dark, device("third", 90)},
                                       [&nowMs] {
                                         return steady_clock::time_point{} +
                                                milliseconds(nowMs.load());
                                       });
    const auto cancelledSince = [](uint64_t since) {
      int count = 0;
      for (const auto &event : broadify::helper::recentHelperEvents(since)) {
        count += contains(event.line, "\"type\":\"camera_program_switch_cancelled\"") &&
                         contains(event.line, "\"camera_index\":1")
                     ? 1
                     : 0;
      }
      return count;
    };
    const auto switchToDark = [&cancelCamera] {
      CHECK(cancelCamera.start(1, 64, 36, 30));
      CHECK(cancelCamera.pendingProgramCameraIndex() == 1);
    };
    CHECK(!cancelCamera.cancelPendingProgramSwitch());
    CHECK(cancelCamera.startSet({0}, 64, 36, 30));
    uint64_t since = broadify::helper::latestHelperEventSeq();
    switchToDark();
    CHECK(cancelCamera.activeCameraIndex() == 0);
    CHECK(cancelCamera.cancelPendingProgramSwitch());
    CHECK(!cancelCamera.cancelPendingProgramSwitch());
    CHECK(cancelCamera.activeCameraIndex() == 0 && cancelCamera.pendingProgramCameraIndex() == -1);
    CHECK(cancelledSince(since) == 1);
    nowMs += 1000;
    CHECK(cancelCamera.updateDevice("dark", [](SyntheticCameraDevice &script) {
      script.delivering = true;
    }));
    nowMs += 100;
    CHECK(cancelCamera.activeCameraIndex() == 0);
    CHECK(cancelCamera.updateDevice("dark", [](SyntheticCameraDevice &script) {
      script.delivering = false;
    }));

    const auto endsTheSwitch = [&](const std::function<bool()> &choice, int programAfter) {
      CHECK(cancelCamera.startSet({0}, 64, 36, 30));
      const uint64_t before = broadify::helper::latestHelperEventSeq();
      switchToDark();
      CHECK(choice());
      CHECK(cancelCamera.pendingProgramCameraIndex() == -1);
      CHECK(cancelledSince(before) == 1);
      CHECK(cancelCamera.updateDevice("dark", [](SyntheticCameraDevice &script) {
        script.delivering = true;
      }));
      nowMs += 100;
      CHECK(cancelCamera.activeCameraIndex() == programAfter);
      CHECK(cancelCamera.updateDevice("dark", [](SyntheticCameraDevice &script) {
        script.delivering = false;
      }));
    };
    endsTheSwitch([&] { return cancelCamera.start(2, 64, 36, 30); }, 2);
    endsTheSwitch([&] { return cancelCamera.setProgramCamera(0); }, 0);
    endsTheSwitch([&] { return cancelCamera.selectCamera(0); }, 0);
    endsTheSwitch([&] { return cancelCamera.startSet({0, 1}, 64, 36, 30); }, 0);
    endsTheSwitch(
        [&] {
          cancelCamera.stop();
          return true;
        },
        -1);
  }

  // The program camera's session is gone (its reopen could not open it) and
  // the program pointer still holds its index: a start of it is no switch.
  // Its new session takes the program at once, also when its first frame
  // comes late, and no switch is left pending (no switch_pending answer, no
  // camera_first_frame_timeout after the grace).
  {
    std::atomic<int64_t> goneMs{200'000};
    SyntheticCameraDevice late = device("late", 70);
    late.firstFrameDelay = milliseconds(20'000);
    SyntheticCameraSource goneCamera({device("standby", 40), late}, [&goneMs] {
      return steady_clock::time_point{} + milliseconds(goneMs.load());
    });
    const auto eventsOf = [](uint64_t since, const std::string &type) {
      int count = 0;
      for (const auto &event : broadify::helper::recentHelperEvents(since)) {
        count += contains(event.line, "\"type\":\"" + type + "\"") ? 1 : 0;
      }
      return count;
    };
    CHECK(goneCamera.startSet({1, 0}, 64, 36, 30));
    CHECK(goneCamera.activeCameraIndex() == 1);
    CHECK(goneCamera.updateDevice("late", [](SyntheticCameraDevice &script) {
      script.openFails = true;
    }));
    CHECK(!goneCamera.recoverCamera(1, 64, 36, 30));
    CHECK(goneCamera.activeCameraIndex() == 1);
    CHECK((goneCamera.activeCameraSet() == std::vector<int>{0}));
    CHECK(goneCamera.updateDevice("late", [](SyntheticCameraDevice &script) {
      script.openFails = false;
    }));
    const uint64_t since = broadify::helper::latestHelperEventSeq();
    CHECK(goneCamera.start(1, 64, 36, 30));
    CHECK(goneCamera.activeCameraIndex() == 1 && goneCamera.pendingProgramCameraIndex() == -1);
    goneMs += 25'000;
    CHECK(goneCamera.activeCameraIndex() == 1);
    CHECK(findStream(goneCamera.openCameraStatus(), 1)->frames > 0u);
    CHECK(eventsOf(since, "camera_program_switch_pending") == 0);
    CHECK(eventsOf(since, "camera_first_frame_timeout") == 0);
  }

  // Cameras by device (rule R6): a cut, a frame, a set and a recovery name
  // their camera by its stable key and stay on that device when the list
  // changes its order; the index that travels along is not used then. An
  // index alone means the device at that position of the list as last read.
  {
    std::atomic<int64_t> deviceMs{300'000};
    SyntheticCameraSource deviceCamera({device("a", 200), device("b", 100), device("c", 50)},
                                       [&deviceMs] {
                                         return steady_clock::time_point{} +
                                                milliseconds(deviceMs.load());
                                       });
    const auto redOf = [&deviceCamera](const CameraRef &ref) {
      VideoFrame picture;
      return deviceCamera.copyLatestFrameFromDevice(ref, 0u, picture) ? int{picture.rgba[0]} : -1;
    };
    CHECK(deviceCamera.startCameraDeviceSet({{"a", 0}, {"b", 1}, {"c", 2}}, 64, 36, 30));
    CHECK(deviceCamera.activeCameraStableKey() == "a" && deviceCamera.activeCameraIndex() == 0);
    CHECK(deviceCamera.counters().lastStartSetIndices == (std::vector<int>{0, 1, 2}));
    deviceMs += 100;
    const auto before = deviceCamera.counters();
    const auto untouched = [&] {
      return deviceCamera.counters().opens == before.opens &&
             deviceCamera.counters().closes == before.closes;
    };

    deviceCamera.setDeviceOrder({"c", "a", "b"});
    // A cut by stable key with an index that names another camera (index 0
    // is camera a in the list as last read, camera c in the new one): camera
    // b, the device the key names.
    CHECK(deviceCamera.setProgramCameraDevice({"b", 0}));
    CHECK(deviceCamera.activeCameraStableKey() == "b");
    CHECK(deviceCamera.programCamera().stableKey == "b");
    CHECK(deviceCamera.counters().lastProgramSelectIndex == 0);
    // The list has not been read since the reorder: an index alone still
    // means the list as last read (index 0 was camera a).
    CHECK(deviceCamera.setProgramCamera(0));
    CHECK(deviceCamera.activeCameraStableKey() == "a");
    // Read: indices are those of the new list.
    (void)deviceCamera.listCameras();
    CHECK(deviceCamera.activeCameraIndex() == 1);
    CHECK(deviceCamera.setProgramCamera(0));
    CHECK(deviceCamera.activeCameraStableKey() == "c" && deviceCamera.activeCameraIndex() == 0);
    CHECK(deviceCamera.programCamera().cameraIndex == 0);
    // A frame of one camera (picture-in-picture) by its device.
    deviceMs += 100;
    CHECK(redOf({"a", 0}) == 200 && redOf({"b", 0}) == 100 && redOf({"c", 1}) == 50);
    CHECK(redOf({"", 2}) == 100);  // By index: camera b sits at index 2 now.
    CHECK(redOf({"missing", 0}) == -1);
    // A key that is not open or not listed is refused; the index beside it
    // is not used.
    CHECK(!deviceCamera.setProgramCameraDevice({"missing", 1}));
    CHECK(deviceCamera.activeCameraStableKey() == "c");
    CHECK(!deviceCamera.startCameraDevice({"missing", 1}, 64, 36, 30));
    CHECK(deviceCamera.lastError() == "Requested camera is not available.");
    CHECK(!deviceCamera.selectCameraDevice({"missing", 1}));
    // start and select of an open camera by key: only the program moves.
    CHECK(deviceCamera.startCameraDevice({"b", 1}, 64, 36, 30));
    CHECK(deviceCamera.activeCameraStableKey() == "b" && deviceCamera.activeCameraIndex() == 2);
    CHECK(deviceCamera.selectCameraDevice({"a", 0}));
    CHECK(deviceCamera.activeCameraStableKey() == "a" && deviceCamera.activeCameraIndex() == 1);
    CHECK(untouched());

    // The set sent again with the indices of the old list and the same
    // stable keys: every camera is kept, the program stays.
    CHECK(deviceCamera.startCameraDeviceSet({{"a", 0}, {"b", 1}, {"c", 2}}, 64, 36, 30));
    CHECK(untouched() && deviceCamera.activeCameraStableKey() == "a");
    CHECK((deviceCamera.activeCameraSet() == std::vector<int>{0, 1, 2}));
    // The same by index only means the cameras at those positions of the
    // current list: the same three devices, nothing to do.
    CHECK(deviceCamera.startSet({0, 1, 2}, 64, 36, 30));
    CHECK(untouched() && deviceCamera.activeCameraStableKey() == "a");

    // A recovery by stable key after another reorder reopens that device and
    // no other; the program camera stays the program.
    deviceCamera.setDeviceOrder({"b", "c", "a"});
    CHECK(deviceCamera.recoverCameraDevice({"a", 1}, 64, 36, 30));
    {
      const auto after = deviceCamera.counters();
      CHECK(after.opens.at("a") == before.opens.at("a") + 1 && after.closes.at("a") == 1);
      CHECK(after.opens.at("b") == before.opens.at("b") && after.closes.count("b") == 0u);
      CHECK(after.opens.at("c") == before.opens.at("c") && after.closes.count("c") == 0u);
    }
    CHECK(deviceCamera.activeCameraStableKey() == "a" && deviceCamera.activeCameraIndex() == 2);
    CHECK((deviceCamera.activeCameraSet() == std::vector<int>{0, 1, 2}));

    // A set of which no requested camera opens closes nothing: the cameras
    // that run keep their sessions and the program, and no sticky error says
    // the camera is off.
    CHECK(deviceCamera.updateDevice("d", [](SyntheticCameraDevice &) {}) == false);
    deviceCamera.setDeviceOrder({"b", "c", "a", "d"});
    CHECK(deviceCamera.updateDevice("d", [](SyntheticCameraDevice &script) {
      script.openFails = true;
    }));
    const auto beforeFailure = deviceCamera.counters();
    CHECK(!deviceCamera.startCameraDeviceSet({{"d", 3}}, 64, 36, 30));
    CHECK(contains(deviceCamera.lastError(), "d failed to open"));
    CHECK(deviceCamera.stickyLastError().empty());
    CHECK(deviceCamera.isRunning() && deviceCamera.activeCameraStableKey() == "a");
    CHECK(deviceCamera.counters().closes == beforeFailure.closes);
    CHECK((deviceCamera.activeCameraSet() == std::vector<int>{0, 1, 2}));
    // With a camera that opens beside the failing one the set stands: the
    // camera it no longer asks for closes, the program stays on camera a.
    CHECK(deviceCamera.startCameraDeviceSet({{"d", 3}, {"b", 0}, {"a", 2}}, 64, 36, 30));
    CHECK(deviceCamera.activeCameraStableKey() == "a");
    CHECK((deviceCamera.activeCameraSet() == std::vector<int>{0, 2}));
    CHECK(deviceCamera.counters().closes.at("c") == 1);
    // A set that drops the camera on air: the first requested camera that
    // runs takes the program.
    CHECK(deviceCamera.startCameraDeviceSet({{"c", 1}, {"b", 0}}, 64, 36, 30));
    CHECK(deviceCamera.activeCameraStableKey() == "c" && deviceCamera.activeCameraIndex() == 1);
  }

  // Opens beside control (rule R9), as the macOS backend: a slow open waits
  // in real time without the lock.
  {
    const milliseconds slowOpen{600};
    const milliseconds answerBound{300};
    SyntheticCameraDevice slow = device("b", 100);
    slow.openDelay = slowOpen;
    const std::vector<SyntheticCameraDevice> devices{device("a", 200), slow, device("c", 50)};
    const auto beside = [&](const std::function<void()> &opens,
                            const std::function<void()> &meanwhile) {
      std::atomic<bool> returned{false};
      std::thread opener([&] {
        opens();
        returned = true;
      });
      // The open has begun its wait.
      std::this_thread::sleep_for(milliseconds(150));
      const auto asked = steady_clock::now();
      meanwhile();
      CHECK(steady_clock::now() - asked < answerBound);
      CHECK(!returned);
      opener.join();
    };

    // A cut beside a start: the camera that was opening stays a standby.
    {
      SyntheticCameraSource beside1(devices);
      CHECK(beside1.startSet({0, 2}, 64, 36, 30));
      bool started = false;
      beside(
          [&] { started = beside1.start(1, 64, 36, 30); },
          [&] {
            CHECK(beside1.setProgramCamera(2));
            CHECK(beside1.isRunning() && beside1.activeCameraStableKey() == "c");
            CHECK(beside1.openCameraStatus().size() == 2u);
            VideoFrame frame;
            CHECK(beside1.copyLatestFrame(frame) && frame.rgba[0] == 50);
          });
      CHECK(started);
      CHECK(beside1.activeCameraStableKey() == "c" && beside1.pendingProgramCameraIndex() == -1);
      CHECK((beside1.activeCameraSet() == std::vector<int>{0, 1, 2}));
      CHECK(beside1.counters().opens.at("b") == 1 && beside1.counters().closes.count("b") == 0u);
      CHECK(beside1.lastError().empty());
      // Asked for before a cut, run after it: an open camera stays a standby,
      // a start asked for after the cut takes the program.
      const uint64_t asked = beside1.programChoiceCount();
      CHECK(beside1.setProgramCamera(0));
      CHECK(beside1.programChoiceCount() == asked + 1u);
      CHECK(beside1.startCameraDeviceAsOf({"b", 1}, 64, 36, 30, asked));
      CHECK(beside1.activeCameraStableKey() == "a");
      CHECK(beside1.startCameraDeviceAsOf({"b", 1}, 64, 36, 30, beside1.programChoiceCount()));
      CHECK(beside1.activeCameraStableKey() == "b");
    }
    // A cut beside a set: the set leaves the program where the cut put it.
    {
      SyntheticCameraSource beside2(devices);
      CHECK(beside2.startSet({0, 2}, 64, 36, 30));
      bool stands = false;
      beside([&] { stands = beside2.startSet({0, 1, 2}, 64, 36, 30); },
             [&] { CHECK(beside2.setProgramCamera(2)); });
      CHECK(stands);
      CHECK(beside2.activeCameraStableKey() == "c");
      CHECK((beside2.activeCameraSet() == std::vector<int>{0, 1, 2}));
    }
    // A stop beside a start ends it: nothing runs, and the session the open
    // left is closed.
    {
      SyntheticCameraSource beside3(devices);
      CHECK(beside3.startSet({0}, 64, 36, 30));
      bool started = true;
      beside([&] { started = beside3.start(1, 64, 36, 30); }, [&] {
        beside3.stop();
        CHECK(!beside3.isRunning());
      });
      CHECK(!started);
      CHECK(beside3.lastError() == "The camera was stopped before it delivered a frame.");
      CHECK(!beside3.isRunning() && beside3.activeCameraSet().empty());
      CHECK(beside3.counters().opens.at("b") == 1 && beside3.counters().closes.at("b") == 1);
      CHECK(beside3.counters().opens.at("a") == 1 && beside3.counters().closes.at("a") == 1);
    }
  }

  std::cout << "camera_synthetic_test passed\n";
  return 0;
}
