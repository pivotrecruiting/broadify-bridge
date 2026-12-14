#include "control/control_server.h"
#include "capture/camera_open_jobs.h"
#include "capture/camera_synthetic.h"
#include "capture/screen_capture_stub.h"
#include "helper_common/helper_event_log.h"
#include "util/helper_event_log.h"
#include "preview/preview_frame_store.h"
#include "recorder/meeting_recorder.h"
#include "util/json_utils.h"

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <cstdint>
#include <iostream>
#include <map>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <vector>

#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#else
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
#endif

namespace {

using broadify::meeting::CameraCaptureFormat;
using broadify::meeting::CameraInfo;
using broadify::meeting::MeetingRecorder;
using broadify::meeting::MeetingState;
using broadify::meeting::Options;
using broadify::meeting::PreviewFrame;
using broadify::meeting::PreviewFrameStore;
using broadify::meeting::RecordingCodec;
using broadify::meeting::RecordingDiskSpace;
using broadify::meeting::RecordingStatus;
using broadify::meeting::StubScreenCaptureSource;
using broadify::meeting::SyntheticCameraDevice;
using broadify::meeting::SyntheticCameraSource;
using broadify::meeting::extractIntField;
using broadify::meeting::extractObjectField;
using broadify::meeting::extractStringField;
using broadify::meeting::handleRpc;
using broadify::meeting::recordingStatusJson;
using broadify::meeting::runControlServer;

void fail(const char *message) {
  std::cerr << "control_server_test failed: " << message << std::endl;
  std::exit(1);
}

bool contains(const std::string &value, const std::string &needle) {
  return value.find(needle) != std::string::npos;
}

// One device of the test camera (capture/camera_synthetic.h); `uhdFps` as
// the backend reads it from the device formats (unset = not read).
SyntheticCameraDevice testCamera(const std::string &stableKey, const std::string &label,
                                 std::optional<std::vector<uint32_t>> uhdFps = std::nullopt) {
  SyntheticCameraDevice device;
  device.stableKey = stableKey;
  device.label = label;
  device.uhdFps = std::move(uhdFps);
  return device;
}

std::vector<SyntheticCameraDevice> twoCameras(
    std::optional<std::vector<uint32_t>> uhdFps = std::nullopt) {
  return {testCamera("camera-a-key", "Camera A", uhdFps),
          testCamera("camera-b-key", "Camera B", uhdFps)};
}

// Sessions of one device in the test camera's counters.
int sessions(const std::map<std::string, int> &counts, const std::string &stableKey) {
  const auto entry = counts.find(stableKey);
  return entry == counts.end() ? 0 : entry->second;
}

// Sets what a device reports as its active format (camera_format).
void reportFormat(SyntheticCameraSource &camera, const std::string &stableKey,
                  std::optional<CameraCaptureFormat> format) {
  if (!camera.updateDevice(stableKey, [&format](SyntheticCameraDevice &device) {
        device.activeFormat = format;
      })) {
    fail("unknown test camera");
  }
}

void setDelivering(SyntheticCameraSource &camera, const std::string &stableKey,
                   bool delivering) {
  if (!camera.updateDevice(stableKey, [delivering](SyntheticCameraDevice &device) {
        device.delivering = delivering;
      })) {
    fail("unknown test camera");
  }
}

// The test camera with an auto-director cut to `cutTo` right after a start
// returns: the program loop cuts beside a control call (macOS: while the
// call waits for its frame, or between its return and the control server's
// next read). One cut, then `cutTo` is -1 again.
class CutAfterStartCamera : public SyntheticCameraSource {
 public:
  using SyntheticCameraSource::SyntheticCameraSource;
  std::atomic<int> cutTo{-1};

  bool startCameraDevice(const broadify::meeting::CameraRef &camera, uint32_t width,
                         uint32_t height, uint32_t fps) override {
    const bool started = SyntheticCameraSource::startCameraDevice(camera, width, height, fps);
    const int target = cutTo.exchange(-1);
    if (started && target >= 0) {
      (void)setProgramCamera(target);
    }
    return started;
  }
};

// handleRpc on a state of its own with the given test camera, no socket.
class DirectRpc {
 public:
  DirectRpc(SyntheticCameraSource &camera, const Options &options)
      : camera_(camera), options_(options) {}

  std::string operator()(const std::string &request) {
    return handleRpc(request, state_, camera_, screen_, frames_, recorder_, nullptr, options_,
                     running_);
  }

  MeetingState &state() { return state_; }

 private:
  SyntheticCameraSource &camera_;
  Options options_;
  StubScreenCaptureSource screen_;
  MeetingState state_;
  PreviewFrameStore frames_;
  MeetingRecorder recorder_;
  std::atomic<bool> running_{true};
};

#if defined(_WIN32)
bool canBindControlEndpoint(const std::string &) {
  return true;
}

std::string controlEndpoint() {
  return "\\\\.\\pipe\\broadify-control-server-test-" +
         std::to_string(GetCurrentProcessId());
}

std::string sendRpc(const std::string &endpoint, const std::string &request) {
  HANDLE pipe = INVALID_HANDLE_VALUE;
  for (int attempt = 0; attempt < 100; ++attempt) {
    pipe = CreateFileA(endpoint.c_str(), GENERIC_READ | GENERIC_WRITE, 0,
                       nullptr, OPEN_EXISTING, 0, nullptr);
    if (pipe != INVALID_HANDLE_VALUE) {
      break;
    }
    Sleep(10);
  }
  if (pipe == INVALID_HANDLE_VALUE) {
    fail("CreateFileA");
  }
  DWORD written = 0;
  const std::string line = request + "\n";
  if (!WriteFile(pipe, line.data(), static_cast<DWORD>(line.size()), &written,
                 nullptr)) {
    CloseHandle(pipe);
    fail("WriteFile");
  }
  char buffer[8192];
  DWORD readBytes = 0;
  std::string response;
  while (ReadFile(pipe, buffer, sizeof(buffer), &readBytes, nullptr) &&
         readBytes > 0) {
    response.append(buffer, buffer + readBytes);
  }
  CloseHandle(pipe);
  return response;
}
#else
bool canBindControlEndpoint(const std::string &endpoint) {
  const int socketHandle = static_cast<int>(socket(AF_UNIX, SOCK_STREAM, 0));
  if (socketHandle < 0) {
    return false;
  }
  unlink(endpoint.c_str());
  sockaddr_un addr{};
  addr.sun_family = AF_UNIX;
  std::snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", endpoint.c_str());
  const bool ok =
      bind(socketHandle, reinterpret_cast<sockaddr *>(&addr), sizeof(addr)) == 0;
  close(socketHandle);
  unlink(endpoint.c_str());
  return ok;
}

std::string controlEndpoint() {
  const char *tmpDir = std::getenv("TMPDIR");
  const std::string base = tmpDir && *tmpDir ? tmpDir : "/tmp";
  return base + "/broadify-control-server-test-" + std::to_string(getpid()) +
         ".sock";
}

std::string sendRpc(const std::string &endpoint, const std::string &request) {
  const int socketHandle = static_cast<int>(socket(AF_UNIX, SOCK_STREAM, 0));
  if (socketHandle < 0) {
    fail("socket");
  }
  sockaddr_un addr{};
  addr.sun_family = AF_UNIX;
  std::snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", endpoint.c_str());
  if (connect(socketHandle, reinterpret_cast<sockaddr *>(&addr), sizeof(addr)) !=
      0) {
    close(socketHandle);
    fail("connect");
  }
  const std::string line = request + "\n";
  if (write(socketHandle, line.data(), line.size()) < 0) {
    close(socketHandle);
    fail("write");
  }
  char buffer[8192];
  std::string response;
  ssize_t readBytes = 0;
  while ((readBytes = read(socketHandle, buffer, sizeof(buffer))) > 0) {
    response.append(buffer, buffer + readBytes);
  }
  close(socketHandle);
  return response;
}
#endif

// --- Opens beside control (camera cleanup plan, rule R9) ----------------------
//
// A call that opens a camera, sent with `open_async`, is answered at once
// and runs as a job; the control channel answers every other call meanwhile.
// The test camera needs real seconds for its open here (openDelay waits in
// real time), so these checks run on the real clock.

// The longest a call may take to answer while an open is pending.
constexpr std::chrono::milliseconds kAnswerBound{500};

// The control server with a test camera: on its socket where one can be
// bound (one thread, one connection at a time, as in the helper), else
// handleRpc on the calling thread.
class OpenRig {
 public:
  explicit OpenRig(SyntheticCameraSource &camera) : camera_(camera) {
    options_.width = 1280;
    options_.height = 720;
    options_.fps = 30;
    // Its own endpoint: several of these servers run side by side.
    static std::atomic<int> rigs{0};
    endpoint_ = controlEndpoint() + "-open" + std::to_string(++rigs);
    socketMode_ = canBindControlEndpoint(endpoint_);
    if (!socketMode_) {
      return;
    }
    std::mutex readyMutex;
    std::condition_variable readyCv;
    bool ready = false;
    server_ = std::thread([&] {
      runControlServer(endpoint_, state_, camera_, screen_, frames_, recorder_, options_,
                       running_, [&] {
                         std::lock_guard<std::mutex> lock(readyMutex);
                         ready = true;
                         readyCv.notify_all();
                       });
    });
    std::unique_lock<std::mutex> lock(readyMutex);
    if (!readyCv.wait_for(lock, std::chrono::seconds(3), [&] { return ready; })) {
      fail("the control server of an open test did not start");
    }
  }

  // No job's call runs any more when the camera, the state and the frame
  // store go away.
  ~OpenRig() {
    if (state_.cameraOpenJobs) {
      (void)state_.cameraOpenJobs->waitIdle(std::chrono::seconds(20));
    }
    if (socketMode_) {
      (void)sendRpc(endpoint_, "{\"id\":\"stop\",\"method\":\"control.shutdown\"}");
      running_.store(false);
      server_.join();
    }
  }

  std::string operator()(const std::string &request) {
    if (socketMode_) {
      return sendRpc(endpoint_, request);
    }
    return handleRpc(request, state_, camera_, screen_, frames_, recorder_, nullptr, options_,
                     running_);
  }

  // The answer and how long it took.
  std::string timed(const std::string &request, std::chrono::milliseconds &elapsed) {
    const auto asked = std::chrono::steady_clock::now();
    std::string answer = (*this)(request);
    elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - asked);
    return answer;
  }

  // An answer within kAnswerBound, or the test fails with `what`.
  std::string prompt(const std::string &request, const char *what) {
    std::chrono::milliseconds elapsed{0};
    std::string answer = timed(request, elapsed);
    if (elapsed > kAnswerBound) {
      std::cerr << what << ": " << elapsed.count() << " ms" << std::endl;
      fail("a call waited behind a camera open");
    }
    return answer;
  }

  std::string jobStatus(int job) {
    return (*this)("{\"id\":\"j\",\"method\":\"camera.open.status\",\"open_job\":" +
                   std::to_string(job) + "}");
  }

  // Waits until the job has left `queued` and `running`; its status answer.
  std::string waitJob(int job, std::chrono::milliseconds timeout = std::chrono::seconds(15)) {
    const auto deadline = std::chrono::steady_clock::now() + timeout;
    while (true) {
      const std::string status = jobStatus(job);
      if (!contains(status, "\"state\":\"queued\"") &&
          !contains(status, "\"state\":\"running\"")) {
        return status;
      }
      if (std::chrono::steady_clock::now() > deadline) {
        std::cerr << status << std::endl;
        fail("a camera open job did not end");
      }
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
  }

  // Waits until the job's call runs.
  void waitRunning(int job) {
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(5);
    while (!contains(jobStatus(job), "\"state\":\"running\"")) {
      if (std::chrono::steady_clock::now() > deadline) {
        fail("a camera open job did not begin");
      }
      std::this_thread::sleep_for(std::chrono::milliseconds(5));
    }
  }

  std::string stateGet() { return (*this)("{\"id\":\"sg\",\"method\":\"state.get\"}"); }

 private:
  SyntheticCameraSource &camera_;
  Options options_;
  StubScreenCaptureSource screen_;
  MeetingState state_;
  PreviewFrameStore frames_;
  MeetingRecorder recorder_;
  std::atomic<bool> running_{true};
  std::string endpoint_;
  bool socketMode_ = false;
  std::thread server_;
};

std::vector<SyntheticCameraDevice> threeCameras(std::chrono::milliseconds openDelayOfB,
                                                bool openOfBFails = false) {
  std::vector<SyntheticCameraDevice> cameras = twoCameras();
  cameras[1].openDelay = openDelayOfB;
  cameras[1].openFails = openOfBFails;
  cameras.push_back(testCamera("camera-c-key", "Camera C"));
  return cameras;
}

// The `result` or `error` object of an answer or of a job's status.
std::string outcomeOf(const std::string &answer) {
  const std::string result = extractObjectField(answer, "result");
  const std::string nested = extractObjectField(result, "result");
  if (!nested.empty()) {
    return nested;
  }
  const std::string error = extractObjectField(answer, "error");
  return error.empty() ? result : error;
}

const char *const kStartBAsync =
    "{\"id\":\"o1\",\"method\":\"camera.start\",\"stable_key\":\"camera-b-key\","
    "\"camera_index\":1,\"open_async\":true}";
const char *const kStartBSync =
    "{\"id\":\"o1\",\"method\":\"camera.start\",\"stable_key\":\"camera-b-key\","
    "\"camera_index\":1}";
const char *const kOpenAAndC =
    "{\"id\":\"o0\",\"method\":\"camera.open_set\",\"camera_indices\":[0,2],"
    "\"camera_stable_keys\":[\"camera-a-key\",\"camera-c-key\"]}";

void testOpensBesideControl() {
  // A camera that needs several seconds to open: the call is answered at
  // once, and state.get, a cut to another open camera, picture-in-picture
  // and a viewer offer are answered while the open is pending. The cut is
  // not undone when the open ends.
  {
    const std::chrono::milliseconds openDelay{2500};
    SyntheticCameraSource camera(threeCameras(openDelay));
    OpenRig rpc(camera);
    if (!contains(rpc(kOpenAAndC), "\"program_stable_key\":\"camera-a-key\"")) {
      fail("the set of an open test did not put camera A on air");
    }
    const auto asked = std::chrono::steady_clock::now();
    const std::string pending = rpc.prompt(kStartBAsync, "camera.start with open_async");
    if (!contains(pending, "\"ok\":true") || !contains(pending, "\"open_pending\":true") ||
        !contains(pending, "\"open_job\":1") ||
        !contains(pending, "\"stable_key\":\"camera-b-key\",\"camera_index\":1") ||
        contains(pending, "reopened")) {
      std::cerr << pending << std::endl;
      fail("camera.start with open_async did not answer at once with its job");
    }
    rpc.waitRunning(1);
    const std::string during = rpc.prompt("{\"id\":\"o2\",\"method\":\"state.get\"}", "state.get");
    if (!contains(during, "\"camera_opens\":[{\"job\":1,\"method\":\"camera.start\","
                          "\"state\":\"running\"") ||
        !contains(during, "\"active_camera_stable_key\":\"camera-a-key\"") ||
        !contains(during, "\"camera_running\":true")) {
      std::cerr << during << std::endl;
      fail("state.get did not report the pending open beside the camera on air");
    }
    const std::string cut = rpc.prompt(
        "{\"id\":\"o3\",\"method\":\"camera.program_select\",\"stable_key\":\"camera-c-key\","
        "\"camera_index\":2}",
        "camera.program_select");
    const std::string pip = rpc.prompt(
        "{\"id\":\"o4\",\"method\":\"camera.pip_set\",\"stable_key\":\"camera-a-key\"}",
        "camera.pip_set");
    const std::string offer = rpc.prompt(
        "{\"id\":\"o5\",\"method\":\"program.viewer.offer\",\"params\":{\"viewer_id\":\"v1\","
        "\"sdp\":\"v=0\"}}",
        "program.viewer.offer");
    const std::string unknown = rpc.prompt(
        "{\"id\":\"o6\",\"method\":\"camera.open.status\",\"open_job\":99}",
        "camera.open.status");
    const std::string afterCut = rpc.prompt("{\"id\":\"o7\",\"method\":\"state.get\"}", "state.get");
    const std::string stillRunning = rpc.jobStatus(1);
    const auto answered = std::chrono::steady_clock::now() - asked;
    if (!contains(cut, "\"ok\":true") || !contains(pip, "\"pip_open\":true") ||
        // No program stream in this test: the offer is answered with its error.
        !contains(offer, "program_stream_unavailable") ||
        !contains(unknown, "camera_open_job_unknown") ||
        !contains(afterCut, "\"active_camera_stable_key\":\"camera-c-key\"") ||
        !contains(afterCut, "\"pip_camera_stable_key\":\"camera-a-key\"") ||
        !contains(stillRunning, "\"state\":\"running\"") || answered >= openDelay ||
        sessions(camera.counters().opens, "camera-b-key") != 0) {
      std::cerr << cut << pip << offer << unknown << afterCut << stillRunning << std::endl;
      fail("a cut, picture-in-picture, a viewer offer or the status waited behind the open");
    }
    const std::string done = rpc.waitJob(1);
    const std::string after = rpc.stateGet();
    if (!contains(done, "\"state\":\"done\"") ||
        !contains(done, "\"result\":{\"ok\":true,\"camera_index\":") ||
        !contains(done, "\"backend\":\"native\",\"reopened\":true") ||
        !contains(done, "\"stable_key\":\"camera-b-key\"") || contains(done, "switch_pending") ||
        sessions(camera.counters().opens, "camera-b-key") != 1 ||
        // The last choice wins: camera B is open as a standby.
        camera.activeCameraStableKey() != "camera-c-key" ||
        camera.pendingProgramCameraIndex() != -1 ||
        (camera.activeCameraSet() != std::vector<int>{0, 1, 2}) ||
        !contains(after, "\"active_camera_stable_key\":\"camera-c-key\"") ||
        !contains(after, "\"active_camera_index\":2") ||
        !contains(after, "\"camera_opens\":[{\"job\":1,\"method\":\"camera.start\","
                         "\"state\":\"done\"")) {
      std::cerr << done << after << std::endl;
      fail("the open that ended beside a cut undid the cut or did not report its result");
    }
  }

  // Without a cut beside it the job reports the result the call answers with
  // on the control thread, and the camera takes the program.
  {
    const std::chrono::milliseconds openDelay{600};
    SyntheticCameraSource asyncCamera(threeCameras(openDelay));
    SyntheticCameraSource syncCamera(threeCameras(openDelay));
    OpenRig asyncRpc(asyncCamera);
    OpenRig syncRpc(syncCamera);
    (void)asyncRpc(kOpenAAndC);
    (void)syncRpc(kOpenAAndC);
    std::chrono::milliseconds syncElapsed{0};
    const std::string syncAnswer = syncRpc.timed(kStartBSync, syncElapsed);
    const std::string pending = asyncRpc.prompt(kStartBAsync, "camera.start with open_async");
    const std::string done = asyncRpc.waitJob(extractIntField(pending, "open_job", 0));
    if (syncElapsed < openDelay || contains(syncAnswer, "open_pending") ||
        !contains(syncAnswer, "\"reopened\":true") || !contains(done, "\"state\":\"done\"") ||
        outcomeOf(done) != outcomeOf(syncAnswer) ||
        asyncCamera.activeCameraStableKey() != "camera-b-key" ||
        syncCamera.activeCameraStableKey() != "camera-b-key") {
      std::cerr << syncAnswer << done << std::endl;
      fail("the open job did not report what the call answers with on the control thread");
    }
    // Old and new: without `open_async` the call answered at the end. And a
    // backend that does not open beside its control calls answers at the end
    // also with it.
    class ControlThreadCamera : public SyntheticCameraSource {
     public:
      using SyntheticCameraSource::SyntheticCameraSource;
      bool opensBesideControl() const override { return false; }
    };
    ControlThreadCamera inlineCamera(threeCameras(openDelay));
    OpenRig inlineRpc(inlineCamera);
    (void)inlineRpc(kOpenAAndC);
    std::chrono::milliseconds inlineElapsed{0};
    const std::string inlineAnswer = inlineRpc.timed(kStartBAsync, inlineElapsed);
    const std::string inlineState = inlineRpc.stateGet();
    if (inlineElapsed < openDelay || contains(inlineAnswer, "open_pending") ||
        outcomeOf(inlineAnswer) != outcomeOf(syncAnswer) ||
        !contains(inlineState, "\"camera_opens\":[]")) {
      std::cerr << inlineAnswer << inlineState << std::endl;
      fail("a backend that opens on the control thread did not answer at the end");
    }
  }

  // A failed open leaves the running program untouched and is reported with
  // the error of the call.
  {
    const std::chrono::milliseconds openDelay{600};
    SyntheticCameraSource asyncCamera(threeCameras(openDelay, /*openOfBFails=*/true));
    SyntheticCameraSource syncCamera(threeCameras(openDelay, /*openOfBFails=*/true));
    OpenRig asyncRpc(asyncCamera);
    OpenRig syncRpc(syncCamera);
    (void)asyncRpc(kOpenAAndC);
    (void)syncRpc(kOpenAAndC);
    const std::string syncAnswer = syncRpc(kStartBSync);
    const auto before = asyncCamera.counters();
    const std::string pending = asyncRpc.prompt(kStartBAsync, "camera.start with open_async");
    asyncRpc.waitRunning(1);
    const std::string during = asyncRpc.prompt("{\"id\":\"f1\",\"method\":\"state.get\"}",
                                               "state.get");
    const std::string failed = asyncRpc.waitJob(1);
    const std::string after = asyncRpc.stateGet();
    const auto counters = asyncCamera.counters();
    if (!contains(syncAnswer, "camera_start_failed") ||
        !contains(pending, "\"open_pending\":true") ||
        !contains(during, "\"state\":\"running\"") || !contains(failed, "\"state\":\"failed\"") ||
        !contains(failed, "\"error\":{\"code\":\"camera_start_failed\",\"message\":\"Synthetic "
                          "camera camera-b-key failed to open at 1280x720.\"}") ||
        outcomeOf(failed) != outcomeOf(syncAnswer) || counters.opens != before.opens ||
        counters.closes != before.closes ||
        asyncCamera.activeCameraStableKey() != "camera-a-key" ||
        (asyncCamera.activeCameraSet() != std::vector<int>{0, 2}) ||
        !contains(after, "\"camera_running\":true") ||
        !contains(after, "\"active_camera_stable_key\":\"camera-a-key\"") ||
        !contains(after, "\"state\":\"failed\"")) {
      std::cerr << syncAnswer << failed << after << std::endl;
      fail("a failed open job touched the running program or did not report its error");
    }
  }

  // One pending job per device: a second start for the same device replaces
  // the pending one. The first reports the job that took its place, the
  // device is opened once, and the second reports the final result.
  {
    SyntheticCameraSource camera(threeCameras(std::chrono::milliseconds(700)));
    OpenRig rpc(camera);
    (void)rpc(kOpenAAndC);
    const std::string first = rpc.prompt(kStartBAsync, "camera.start with open_async");
    rpc.waitRunning(1);
    const std::string second = rpc.prompt(kStartBAsync, "the second camera.start");
    const std::string replaced = rpc.jobStatus(1);
    const std::string during = rpc.stateGet();
    // A start for another device is a job of its own, behind them.
    const std::string other = rpc.prompt(
        "{\"id\":\"r3\",\"method\":\"camera.start\",\"stable_key\":\"camera-c-key\","
        "\"open_async\":true}",
        "camera.start of another camera");
    if (!contains(first, "\"open_job\":1") || !contains(second, "\"open_pending\":true") ||
        !contains(second, "\"open_job\":2") || !contains(second, "\"state\":\"queued\"") ||
        !contains(replaced, "\"state\":\"replaced\"") ||
        !contains(replaced, "\"replaced_by\":2") ||
        // Its own outcome is not reported.
        contains(extractObjectField(replaced, "result"), "\"result\"") ||
        !contains(during, "{\"job\":1,\"method\":\"camera.start\",\"state\":\"replaced\"") ||
        !contains(during, "{\"job\":2,\"method\":\"camera.start\",\"state\":\"queued\"") ||
        !contains(other, "\"open_job\":3") ||
        !contains(rpc.jobStatus(2), "\"state\":\"queued\"")) {
      std::cerr << first << second << replaced << during << other << std::endl;
      fail("a second camera.start for the same device did not replace the pending job");
    }
    const std::string done = rpc.waitJob(2);
    const std::string last = rpc.waitJob(3);
    if (!contains(rpc.jobStatus(1), "\"state\":\"replaced\"") ||
        !contains(done, "\"state\":\"done\"") ||
        // Its call found the camera the first call had opened on air.
        !contains(done, "\"reopened\":false") ||
        !contains(done, "\"stable_key\":\"camera-b-key\"") ||
        sessions(camera.counters().opens, "camera-b-key") != 1 ||
        sessions(camera.counters().closes, "camera-b-key") != 0 ||
        !contains(last, "\"state\":\"done\"") ||
        camera.activeCameraStableKey() != "camera-c-key") {
      std::cerr << done << last << std::endl;
      fail("the job that replaced a pending one did not report the final result");
    }
  }

  // camera.stop is answered while an open is pending, ends it and every
  // queued one; no camera runs afterwards.
  {
    SyntheticCameraSource camera(threeCameras(std::chrono::milliseconds(700)));
    OpenRig rpc(camera);
    (void)rpc("{\"id\":\"t0\",\"method\":\"camera.start\",\"stable_key\":\"camera-a-key\"}");
    (void)rpc.prompt(kStartBAsync, "camera.start with open_async");
    rpc.waitRunning(1);
    (void)rpc.prompt(
        "{\"id\":\"t2\",\"method\":\"camera.start\",\"stable_key\":\"camera-c-key\","
        "\"open_async\":true}",
        "camera.start of another camera");
    const std::string stopped = rpc.prompt("{\"id\":\"t3\",\"method\":\"camera.stop\"}",
                                           "camera.stop");
    const std::string queued = rpc.jobStatus(2);
    const std::string running = rpc.waitJob(1);
    const std::string after = rpc.stateGet();
    const auto counters = camera.counters();
    const char *stoppedError =
        "\"error\":{\"code\":\"camera_start_failed\",\"message\":\"The camera was stopped "
        "before it delivered a frame.\"}";
    if (!contains(stopped, "\"ok\":true") || !contains(queued, "\"state\":\"failed\"") ||
        !contains(queued, stoppedError) || !contains(running, "\"state\":\"failed\"") ||
        !contains(running, stoppedError) || camera.isRunning() ||
        !camera.activeCameraSet().empty() || !contains(after, "\"camera_running\":false") ||
        !contains(after, "\"active_camera_index\":null") ||
        sessions(counters.opens, "camera-a-key") != sessions(counters.closes, "camera-a-key") ||
        sessions(counters.opens, "camera-b-key") != sessions(counters.closes, "camera-b-key") ||
        sessions(counters.opens, "camera-c-key") != 0) {
      std::cerr << stopped << queued << running << after << std::endl;
      fail("camera.stop beside a pending open left a camera running or a job pending");
    }
    // A start after the stop is a new job and opens.
    const std::string again = rpc(
        "{\"id\":\"t4\",\"method\":\"camera.start\",\"stable_key\":\"camera-a-key\","
        "\"open_async\":true}");
    const std::string opened = rpc.waitJob(extractIntField(again, "open_job", 0));
    if (!contains(opened, "\"state\":\"done\"") || !contains(opened, "\"reopened\":true") ||
        camera.activeCameraStableKey() != "camera-a-key") {
      std::cerr << again << opened << std::endl;
      fail("a camera.start after a stop beside an open did not open the camera");
    }
  }

  // A call that opens its camera only after camera.stop was asked for (the
  // stop came while the call had not reached the backend yet): the job
  // closes that camera again and reports the stop.
  {
    class LateOpenCamera : public SyntheticCameraSource {
     public:
      using SyntheticCameraSource::SyntheticCameraSource;
      bool startCameraDeviceAsOf(const broadify::meeting::CameraRef &camera, uint32_t width,
                                 uint32_t height, uint32_t fps,
                                 uint64_t programChoices) override {
        std::this_thread::sleep_for(std::chrono::milliseconds(400));
        return SyntheticCameraSource::startCameraDeviceAsOf(camera, width, height, fps,
                                                            programChoices);
      }
    };
    LateOpenCamera camera(threeCameras(std::chrono::milliseconds(0)));
    OpenRig rpc(camera);
    (void)rpc(kOpenAAndC);
    (void)rpc.prompt(kStartBAsync, "camera.start with open_async");
    rpc.waitRunning(1);
    const std::string stopped = rpc.prompt("{\"id\":\"l1\",\"method\":\"camera.stop\"}",
                                           "camera.stop");
    const std::string late = rpc.waitJob(1);
    const std::string after = rpc.stateGet();
    const auto counters = camera.counters();
    if (!contains(stopped, "\"ok\":true") || !contains(late, "\"state\":\"failed\"") ||
        !contains(late, "The camera was stopped before it delivered a frame.") ||
        camera.isRunning() || !camera.activeCameraSet().empty() ||
        !contains(after, "\"camera_running\":false") ||
        sessions(counters.opens, "camera-b-key") != 1 ||
        sessions(counters.closes, "camera-b-key") != 1) {
      std::cerr << stopped << late << after << std::endl;
      fail("a camera that a job opened after camera.stop kept running");
    }
  }

  // A camera set as a job: a cut beside it stays, and a start asked for
  // before a cut that runs after it (a queued job) leaves the program too.
  {
    SyntheticCameraSource camera(threeCameras(std::chrono::milliseconds(700)));
    OpenRig rpc(camera);
    (void)rpc(kOpenAAndC);
    const std::string set = rpc.prompt(
        "{\"id\":\"q1\",\"method\":\"camera.open_set\",\"camera_indices\":[0,1,2],"
        "\"camera_stable_keys\":[\"camera-a-key\",\"camera-b-key\",\"camera-c-key\"],"
        "\"open_async\":true}",
        "camera.open_set with open_async");
    rpc.waitRunning(1);
    // Queued behind the set, asked for before the cut below.
    const std::string start = rpc.prompt(
        "{\"id\":\"q2\",\"method\":\"camera.start\",\"stable_key\":\"camera-a-key\","
        "\"open_async\":true}",
        "camera.start behind the set");
    const std::string cut = rpc.prompt(
        "{\"id\":\"q3\",\"method\":\"camera.program_select\",\"stable_key\":\"camera-c-key\"}",
        "camera.program_select");
    const std::string setDone = rpc.waitJob(1);
    const std::string startDone = rpc.waitJob(2);
    if (!contains(set, "\"open_pending\":true") ||
        !contains(set, "\"camera_indices\":[0,1,2],\"camera_stable_keys\":[\"camera-a-key\","
                       "\"camera-b-key\",\"camera-c-key\"]") ||
        !contains(start, "\"open_job\":2") || !contains(cut, "\"ok\":true") ||
        !contains(setDone, "\"state\":\"done\"") ||
        !contains(setDone, "\"program_stable_key\":\"camera-c-key\"") ||
        !contains(setDone, "\"open\":[0,1,2]") || !contains(startDone, "\"state\":\"done\"") ||
        camera.activeCameraStableKey() != "camera-c-key" ||
        sessions(camera.counters().opens, "camera-a-key") != 1 ||
        sessions(camera.counters().opens, "camera-b-key") != 1) {
      std::cerr << set << setDone << startDone << std::endl;
      fail("a cut beside a camera set job, or before a queued start, was undone");
    }
  }

  // camera.select as a job, and a call without `open_async` beside a job: it
  // runs on the control thread once the job's call has returned.
  {
    SyntheticCameraSource camera(threeCameras(std::chrono::milliseconds(600)));
    OpenRig rpc(camera);
    const std::string select = rpc.prompt(
        "{\"id\":\"e1\",\"method\":\"camera.select\",\"stable_key\":\"camera-a-key\","
        "\"open_async\":true}",
        "camera.select with open_async");
    const std::string selected = rpc.waitJob(extractIntField(select, "open_job", 0));
    (void)rpc("{\"id\":\"e2\",\"method\":\"camera.start\",\"stable_key\":\"camera-a-key\"}");
    const std::string pending = rpc.prompt(kStartBAsync, "camera.start with open_async");
    const int job = extractIntField(pending, "open_job", 0);
    rpc.waitRunning(job);
    const std::string inlineStart =
        rpc("{\"id\":\"e4\",\"method\":\"camera.start\",\"stable_key\":\"camera-c-key\"}");
    const std::string jobAfter = rpc.jobStatus(job);
    if (!contains(select, "\"open_pending\":true") || !contains(selected, "\"state\":\"done\"") ||
        !contains(selected, "\"selection_source\":\"native_helper\",\"opened\":false") ||
        !contains(inlineStart, "\"reopened\":true") || contains(inlineStart, "open_pending") ||
        !contains(jobAfter, "\"state\":\"done\"") ||
        camera.activeCameraStableKey() != "camera-c-key" ||
        (camera.activeCameraSet() != std::vector<int>{0, 1, 2})) {
      std::cerr << select << selected << inlineStart << jobAfter << std::endl;
      fail("camera.select as a job, or a call on the control thread beside a job, went wrong");
    }
  }
}

}  // namespace

int main() {
  {
    // Camera list entry: uhd_fps (ADR-0010, addendum "4K nur ohne Keying")
    // is written where the backend read the device formats - a list, empty
    // for a camera without 4K - and left out where it did not.
    CameraInfo camera;
    camera.cameraIndex = 0;
    camera.label = "Camera";
    if (contains(broadify::meeting::cameraToJson(camera), "uhd_fps")) {
      fail("camera without read formats must not carry uhd_fps");
    }
    camera.uhdFps = std::vector<uint32_t>{};
    if (!contains(broadify::meeting::cameraToJson(camera),
                  ",\"active\":false,\"uhd_fps\":[]}")) {
      fail("camera without 4K must report an empty uhd_fps");
    }
    camera.uhdFps = std::vector<uint32_t>{25u, 30u, 60u};
    if (!contains(broadify::meeting::cameraToJson(camera),
                  ",\"uhd_fps\":[25,30,60]}")) {
      fail("camera with 4K must list its uhd_fps");
    }
  }
  {
    // Recording status: the audio counters are additive and optional. A
    // recorder that fills them (Windows) serializes numbers, one that does
    // not (macOS, stub) serializes null so the keys are always present.
    RecordingStatus withAudio;
    withAudio.active = false;
    withAudio.filePath = "C:\\rec\\a.mp4";
    withAudio.videoFrames = 630;
    withAudio.droppedFrames = 7;
    withAudio.queuedFrames = 1;
    withAudio.audioSamplesWritten = 12;
    withAudio.audioSamplesDroppedBeforeStart = 3;
    const std::string audioJson = recordingStatusJson(withAudio);
    if (!contains(audioJson, "\"audio_samples_written\":12") ||
        !contains(audioJson, "\"audio_samples_dropped\":3") ||
        !contains(audioJson, "\"video_frames\":630")) {
      fail("recording status did not serialize the audio counters");
    }
    // Recorder backlog counters (macOS worker mailbox / encoder drops) are
    // always numbers so the webapp can render them without null checks.
    if (!contains(audioJson, "\"dropped_frames\":7") ||
        !contains(audioJson, "\"queued_frames\":1")) {
      fail("recording status did not serialize the dropped/queued counters");
    }
    const std::string noAudioJson = recordingStatusJson(RecordingStatus{});
    if (!contains(noAudioJson, "\"audio_samples_written\":null") ||
        !contains(noAudioJson, "\"audio_samples_dropped\":null")) {
      fail("recording status without audio counters did not serialize null");
    }
    // Codec and container (ADR-0010) are null before the first recording and
    // follow the codec table afterwards.
    if (!contains(noAudioJson, "\"codec\":null") ||
        !contains(noAudioJson, "\"container\":null") ||
        !contains(noAudioJson, "\"disk_space_low\":null")) {
      fail("recording status without a recording did not serialize null codec fields");
    }
    RecordingStatus proRes;
    proRes.codec = RecordingCodec::ProRes422Hq;
    const std::string proResJson = recordingStatusJson(proRes);
    if (!contains(proResJson, "\"codec\":\"prores_422_hq\"") ||
        !contains(proResJson, "\"container\":\"mov\"")) {
      fail("recording status did not serialize codec and container");
    }
    RecordingStatus diskLow;
    diskLow.lastError = "recording_disk_space_low";
    diskLow.diskSpaceLow = RecordingDiskSpace{8'250'000'000ull, 1'000ull};
    if (!contains(recordingStatusJson(diskLow),
                  "\"disk_space_low\":{\"required_bytes\":8250000000,"
                  "\"free_bytes\":1000}")) {
      fail("recording status did not serialize the disk space shortfall");
    }
  }

  // Frame times and ages of the test camera follow this clock (ms), so
  // cameras_open and the sticky error time are exact.
  std::atomic<int64_t> clockMs{1'000'000};
  const SyntheticCameraSource::Clock manualClock = [&clockMs] {
    return std::chrono::steady_clock::time_point{} +
           std::chrono::milliseconds(clockMs.load());
  };
  std::vector<SyntheticCameraDevice> cameras = twoCameras();
  cameras.push_back(testCamera("camera-c-key", "Camera C"));
  SyntheticCameraSource camera(cameras, manualClock);
  StubScreenCaptureSource screen;
  MeetingState state;
  PreviewFrameStore previewFrames;
  MeetingRecorder recorder;
  Options options;
  options.width = 1280;
  options.height = 720;
  options.fps = 30;
  std::atomic<bool> running{true};
  std::mutex readyMutex;
  std::condition_variable readyCv;
  bool ready = false;
  const std::string endpoint = controlEndpoint();
  const bool socketMode = canBindControlEndpoint(endpoint);

  std::thread server;
  if (socketMode) {
    server = std::thread([&] {
      runControlServer(endpoint, state, camera, screen, previewFrames, recorder,
                       options, running, [&] {
                         std::lock_guard<std::mutex> lock(readyMutex);
                         ready = true;
                         readyCv.notify_all();
                       });
    });

    {
      std::unique_lock<std::mutex> lock(readyMutex);
      if (!readyCv.wait_for(lock, std::chrono::seconds(3),
                            [&] { return ready; })) {
        running.store(false);
        if (server.joinable()) {
          server.join();
        }
        fail("server did not start");
      }
    }
  } else {
    std::cout << "control_server_test: socket bind unavailable, using direct RPC"
              << std::endl;
  }

  auto stopServer = [&] {
    // Wake the server first: its accept() loop only re-checks `running` on the
    // next connection, so a failed assertion (which stops the server before
    // exiting) would otherwise hang forever instead of failing fast.
    if (socketMode && running.load()) {
      (void)sendRpc(endpoint,
                    "{\"id\":\"stop\",\"method\":\"control.shutdown\"}");
    }
    running.store(false);
    if (server.joinable()) {
      server.join();
    }
  };

  auto rpc = [&](const std::string &request) {
    if (socketMode) {
      return sendRpc(endpoint, request);
    }
    return handleRpc(request, state, camera, screen, previewFrames, recorder,
                     nullptr, options, running);
  };

  const std::string first =
      rpc("{\"id\":\"1\",\"method\":\"camera.start\","
                        "\"camera_index\":0}");
  if (!contains(first, "\"reopened\":true") || camera.counters().startCalls != 1) {
    stopServer();
    fail("first camera.start did not open camera 0");
  }
  // Landscape canvas: the camera is asked for exactly the canvas size.
  if (camera.counters().lastOpenWidth != options.width ||
      camera.counters().lastOpenHeight != options.height ||
      camera.counters().lastOpenFps != options.fps) {
    stopServer();
    fail("camera.start did not request the landscape canvas size");
  }

  const std::string second =
      rpc("{\"id\":\"2\",\"method\":\"camera.start\","
                        "\"camera_index\":0}");
  if (!contains(second, "\"reopened\":false") || camera.counters().startCalls != 1) {
    stopServer();
    fail("second camera.start was not idempotent");
  }

  (void)rpc("{\"id\":\"3\",\"method\":\"camera.stop\"}");
  const std::string stable =
      rpc("{\"id\":\"4\",\"method\":\"camera.start\","
                        "\"camera_index\":1,\"stable_key\":\"camera-a-key\"}");
  if (!contains(stable, "\"reopened\":true") || camera.counters().startCalls != 2 ||
      camera.counters().startedIndices.back() != 0) {
    stopServer();
    fail("stable_key did not take precedence over camera_index");
  }

  // Switching to a not-yet-opened camera while one runs (ADR-0012):
  // camera.select itself opens the target through the backend's start (warm
  // on macOS), so the program pointer never rests on a camera without a
  // session; the camera.start that the webapp sends next is then idempotent.
  const std::string selectedOpen =
      rpc("{\"id\":\"4a\",\"method\":\"camera.select\","
                          "\"camera_index\":1}");
  if (!contains(selectedOpen, "\"opened\":true") || camera.counters().startCalls != 3 ||
      camera.counters().startedIndices.back() != 1) {
    stopServer();
    fail("camera.select while running did not open the switched-to camera");
  }
  const std::string switched =
      rpc("{\"id\":\"4b\",\"method\":\"camera.start\","
                        "\"camera_index\":1}");
  if (!contains(switched, "\"reopened\":false") || camera.counters().startCalls != 3) {
    stopServer();
    fail("camera.start after an opening select was not idempotent");
  }
  // Selecting the camera that already is the program: nothing to open.
  const std::string selectedSame =
      rpc("{\"id\":\"4a2\",\"method\":\"camera.select\","
                          "\"camera_index\":1}");
  if (!contains(selectedSame, "\"opened\":false") || camera.counters().startCalls != 3) {
    stopServer();
    fail("camera.select of the running program camera opened it again");
  }
  // A warm switch to a camera that has not delivered keeps the program on
  // the camera that was on air: no camera_running:false, no -1 pointer. The
  // new camera stays open and the switch is pending (the answer says so); a
  // second select or start of it opens nothing, and its first frame moves
  // the program.
  setDelivering(camera, "camera-c-key", false);
  const int opensOfCBefore = sessions(camera.counters().opens, "camera-c-key");
  const std::string pendingSwitch =
      rpc("{\"id\":\"4a3\",\"method\":\"camera.start\","
                          "\"camera_index\":2}");
  if (!contains(pendingSwitch, "\"ok\":true") ||
      !contains(pendingSwitch, "\"camera_index\":1") ||
      !contains(pendingSwitch, "\"switch_pending\":true")) {
    stopServer();
    fail("a warm switch to a camera without a frame did not answer a pending switch");
  }
  {
    const std::string pendingState = rpc("{\"id\":\"4a4\",\"method\":\"state.get\"}");
    if (!contains(pendingState, "\"camera_running\":true") ||
        !contains(pendingState, "\"active_camera_index\":1") ||
        !contains(pendingState, "\"active_camera_stable_key\":\"camera-b-key\"")) {
      stopServer();
      fail("a pending warm switch marked the running camera as stopped or moved the program");
    }
  }
  const std::string pendingSelect =
      rpc("{\"id\":\"4a5\",\"method\":\"camera.select\","
                          "\"camera_index\":2}");
  const std::string pendingStart =
      rpc("{\"id\":\"4a6\",\"method\":\"camera.start\","
                          "\"camera_index\":2}");
  if (!contains(pendingSelect, "\"opened\":false") ||
      !contains(pendingSelect, "\"switch_pending\":true") ||
      !contains(pendingStart, "\"reopened\":false") ||
      !contains(pendingStart, "\"switch_pending\":true") || camera.activeCameraIndex() != 1 ||
      sessions(camera.counters().opens, "camera-c-key") != opensOfCBefore + 1) {
    stopServer();
    fail("a select or start of the camera a switch waits for opened it again");
  }
  setDelivering(camera, "camera-c-key", true);
  if (camera.activeCameraIndex() != 2) {
    stopServer();
    fail("the first frame of the camera a switch waits for did not move the program");
  }

  // recording.start parses the codec of the recording format (ADR-0010). A
  // name this helper does not know is refused with the stable token before
  // the recorder is touched; the bridge promotes it to the errorCode.
  // The same holds for a codec that is present but not a name (empty, not a
  // string): it must never fall back to H.264.
  for (const char *codecValue : {"\"av1\"", "\"\"", "5", "null"}) {
    const std::string refused =
        rpc(std::string("{\"id\":\"4r1\",\"method\":\"recording.start\","
                        "\"params\":{\"file_path\":\"/tmp/a.mp4\",\"codec\":") +
            codecValue + "}}");
    if (!contains(refused, "\"code\":\"recording_start_failed\"") ||
        !contains(refused,
                  "\"message\":\"meeting_recording_codec_unsupported\"")) {
      stopServer();
      fail("recording.start with an unknown codec was not refused with the codec token");
    }
  }
  // A known codec and an absent one (= h264) both reach the recorder; the
  // stub recorder of this test refuses every start without a token.
  for (const char *request :
       {"{\"id\":\"4r2\",\"method\":\"recording.start\","
        "\"params\":{\"file_path\":\"/tmp/a.mov\",\"codec\":\"prores_422\"}}",
        "{\"id\":\"4r3\",\"method\":\"recording.start\","
        "\"params\":{\"file_path\":\"/tmp/a.mp4\"}}"}) {
    const std::string response = rpc(request);
    if (!contains(response, "\"code\":\"recording_start_failed\"") ||
        contains(response, "meeting_recording_codec_unsupported")) {
      stopServer();
      fail("recording.start with a valid codec did not reach the recorder");
    }
  }

  // Defensive: an index-less camera.start (fresh machine, setup page starting
  // before any selection, so activeCameraIndex() is -1 and no stable_key is
  // sent) must fall back to the first available camera instead of failing to a
  // black preview. A concrete-but-unresolvable stable_key stays a hard error
  // (covered by the program_select case below).
  (void)rpc("{\"id\":\"4c\",\"method\":\"camera.stop\"}");
  const std::string defaulted =
      rpc("{\"id\":\"4d\",\"method\":\"camera.start\"}");
  if (!contains(defaulted, "\"reopened\":true") ||
      camera.counters().startedIndices.back() != 0) {
    stopServer();
    fail("index-less camera.start did not fall back to the first camera");
  }

  {
    std::lock_guard<std::mutex> lock(state.mutex);
    state.keyerMetrics.vcamPublishMs = 1.25;
    state.keyerMetrics.vcamPublishDropped = 7u;
    state.keyerMetrics.previewDownscaleMs = 1.75;
#if defined(_WIN32)
    state.keyerMetrics.cameraUploadMs = 0.33;
    state.keyerMetrics.frameOverheadMs = 4.5;
    state.keyerMetrics.budgetThresholdMs = 18.0;
    state.keyerMetrics.prepassGpu = false;
#endif
    state.degradationStage = "no_subject";
  }
  const std::string keyer =
      rpc("{\"id\":\"5\",\"method\":\"keyer.get\"}");
  if (!contains(keyer, "\"vcam_publish_ms\":1.250000") ||
      !contains(keyer, "\"vcam_publish_dropped\":7") ||
      !contains(keyer, "\"preview_downscale_ms\":1.750000") ||
      !contains(keyer, "\"empty_valid\":true") ||
      !contains(keyer, "\"no_subject\":true")) {
    stopServer();
    fail("keyer.get did not include vcam publish/preview downscale/no-subject fields");
  }
  // No backend has checked a model hash yet (CoreML/Vision on macOS never do):
  // the flag must be null, not a misleading "false" (= hash mismatch).
  if (!contains(keyer, "\"model_hash_ok\":null")) {
    stopServer();
    fail("keyer.get did not report model_hash_ok as null without a hash check");
  }
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    state.modelHashOk = true;
  }
  if (!contains(rpc("{\"id\":\"5h1\",\"method\":\"keyer.get\"}"),
                "\"model_hash_ok\":true")) {
    stopServer();
    fail("keyer.get did not report model_hash_ok true after a matching hash");
  }
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    state.modelHashOk = false;
  }
  if (!contains(rpc("{\"id\":\"5h2\",\"method\":\"keyer.get\"}"),
                "\"model_hash_ok\":false")) {
    stopServer();
    fail("keyer.get did not report model_hash_ok false after a hash mismatch");
  }
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    state.modelHashOk.reset();
  }
  if (!contains(rpc("{\"id\":\"5h3\",\"method\":\"keyer.get\"}"),
                "\"model_hash_ok\":null")) {
    stopServer();
    fail("keyer.get did not return model_hash_ok to null after reset");
  }
#if defined(_WIN32)
  if (!contains(keyer, "\"camera_upload_ms\":0.330000") ||
      !contains(keyer, "\"frame_overhead_ms\":4.500000") ||
      !contains(keyer, "\"budget_threshold_ms\":18.000000") ||
      !contains(keyer, "\"prepass_gpu\":false")) {
    stopServer();
    fail("keyer.get did not include Windows budget/upload metrics");
  }
#else
  if (contains(keyer, "\"camera_upload_ms\"") ||
      contains(keyer, "\"frame_overhead_ms\"") ||
      contains(keyer, "\"budget_threshold_ms\"") ||
      contains(keyer, "\"prepass_gpu\"")) {
    stopServer();
    fail("keyer.get changed macOS metric JSON");
  }
#endif

  const std::string keyerBackground = rpc("{\"id\":\"5a\",\"method\":\"keyer.configure\","
      "\"background_image_path\":\"/tmp/bg.png\","
      "\"background_asset_id\":\"a1\","
      "\"background_template_id\":\"t1\"}");
  if (!contains(keyerBackground, "\"background_image_set\":true") ||
      !contains(keyerBackground, "\"background_asset_id\":\"a1\"") ||
      !contains(keyerBackground, "\"background_template_id\":\"t1\"")) {
    stopServer();
    fail("keyer.configure did not surface background identity");
  }
  if (contains(keyerBackground, "/tmp/bg.png")) {
    stopServer();
    fail("keyer.get leaked background_image_path");
  }
  const std::string keyerTemplateClear = rpc("{\"id\":\"5b\",\"method\":\"keyer.configure\","
      "\"background_template_id\":null}");
  if (!contains(keyerTemplateClear, "\"background_asset_id\":\"a1\"") ||
      !contains(keyerTemplateClear, "\"background_template_id\":null")) {
    stopServer();
    fail("keyer.configure did not clear only the background template id");
  }
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    state.activeKeyer = "vision_person_segmentation";
  }
  const std::string keyerAssetChange = rpc("{\"id\":\"5c\",\"method\":\"keyer.configure\","
      "\"background_asset_id\":\"a2\"}");
  if (!contains(keyerAssetChange, "\"background_asset_id\":\"a2\"") ||
      !contains(keyerAssetChange, "\"background_template_id\":null") ||
      !contains(keyerAssetChange,
                "\"active_keyer\":\"vision_person_segmentation\"")) {
    stopServer();
    fail("background asset identity change reset active_keyer");
  }
  const std::string keyerReset =
      rpc("{\"id\":\"5d\",\"method\":\"keyer.reset\"}");
  if (!contains(keyerReset, "\"ok\":true")) {
    stopServer();
    fail("keyer.reset failed");
  }
  const std::string keyerAfterReset =
      rpc("{\"id\":\"5e\",\"method\":\"keyer.get\"}");
  if (!contains(keyerAfterReset, "\"background_image_set\":false") ||
      !contains(keyerAfterReset, "\"background_asset_id\":null") ||
      !contains(keyerAfterReset, "\"background_template_id\":null")) {
    stopServer();
    fail("keyer.reset did not clear background identity");
  }

  const std::string mediaPath = "C:\\Users\\J\303\266rg\\Decks\\page-02.png";
  const std::string mediaUpdate =
      rpc("{\"id\":\"6\",\"method\":\"program.update\","
                        "\"section\":\"media_layer\",\"values\":{"
                        "\"enabled\":true,\"render_status\":\"ready\","
                        "\"template_id\":\"tpl-1\","
                        "\"rendered_page_path\":\"C:\\\\Users\\\\J\\u00f6rg\\\\Decks\\\\page-02.png\","
                        "\"page\":2,\"page_count\":4,"
                        "\"x\":0.1,\"y\":0.2,\"width\":0.5,"
                        "\"height\":0.4,\"rotation\":5,"
                        "\"rotation_y\":-10}}");
  if (!contains(mediaUpdate, "\"ok\":true")) {
    stopServer();
    fail("media_layer update failed");
  }
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    if (state.mediaLayer.renderedPagePath != mediaPath) {
      stopServer();
      fail("rendered_page_path was not JSON-unescaped");
    }
  }

  // state.get carries the compact program summary + a monotonic
  // program_revision so other control clients can mirror "what is active".
  const std::string programState1 =
      rpc("{\"id\":\"6a\",\"method\":\"state.get\"}");
  if (!contains(programState1, "\"program\":") ||
      !contains(programState1, "\"program_revision\":") ||
      !contains(programState1, "\"media_layer\":{\"enabled\":true") ||
      !contains(programState1, "\"source\":\"page\"") ||
      !contains(programState1, "\"page\":2") ||
      !contains(programState1, "\"page_count\":4") ||
      !contains(programState1, "\"template_id\":\"tpl-1\"") ||
      !contains(programState1, "\"x\":0.1") ||
      !contains(programState1, "\"rotation_y\":-10") ||
      !contains(programState1, "\"render_status\":\"ready\"")) {
    stopServer();
    fail("state.get did not surface the program summary");
  }
  // Heavy fields must NOT be in the status push.
  if (contains(programState1, "rendered_page_path")) {
    stopServer();
    fail("state.get program summary leaked rendered_page_path");
  }

  const std::string mediaScreenUpdate =
      rpc("{\"id\":\"6s\",\"method\":\"program.update\","
                        "\"section\":\"media_layer\",\"values\":{"
                        "\"enabled\":true,\"mode\":\"pip\","
                        "\"source\":\"screen\"}}");
  const std::string mediaScreenState =
      rpc("{\"id\":\"6t\",\"method\":\"state.get\"}");
  const std::string mediaScreenRaw =
      rpc("{\"id\":\"6u\",\"method\":\"program.get\","
                        "\"section\":\"media_layer\"}");
  if (!contains(mediaScreenUpdate, "\"ok\":true") ||
      !contains(mediaScreenState, "\"source\":\"screen\"") ||
      !contains(mediaScreenRaw, "\"source\":\"screen\"")) {
    stopServer();
    fail("media_layer source=screen did not round-trip");
  }
  const std::string mediaBogusUpdate =
      rpc("{\"id\":\"6v\",\"method\":\"program.update\","
                        "\"section\":\"media_layer\",\"values\":{"
                        "\"enabled\":true,\"source\":\"bogus\"}}");
  const std::string mediaBogusState =
      rpc("{\"id\":\"6w\",\"method\":\"state.get\"}");
  if (!contains(mediaBogusUpdate, "\"ok\":true") ||
      !contains(mediaBogusState, "\"source\":\"page\"")) {
    stopServer();
    fail("media_layer bogus source did not normalize to page");
  }

  const std::string finiteUpdate =
      rpc("{\"id\":\"6aa\",\"method\":\"program.update\","
                        "\"section\":\"media_layer\",\"values\":{"
                        "\"enabled\":true,\"x\":1e999}}");
  if (!contains(finiteUpdate, "\"ok\":true")) {
    stopServer();
    fail("media_layer non-finite update failed");
  }
  const std::string programStateFinite =
      rpc("{\"id\":\"6ab\",\"method\":\"state.get\"}");
  if (!contains(programStateFinite, "\"x\":0") ||
      contains(programStateFinite, "inf")) {
    stopServer();
    fail("state.get emitted invalid JSON for non-finite media geometry");
  }

  // A cornerbug logo reports has_image=true but never the base64 image itself.
  const std::string logoUpdate = rpc("{\"id\":\"6b\",\"method\":\"program.update\",\"section\":\"cornerbug\","
      "\"values\":{\"enabled\":true,\"logo_asset_id\":\"logo-9\","
      "\"image_url\":\"https://x/y.png?token=abc\","
      "\"x\":0.8,\"image_data_url\":\"data:image/png;base64,AAAA\"}}");
  if (!contains(logoUpdate, "\"ok\":true")) {
    stopServer();
    fail("cornerbug update failed");
  }
  const std::string programState2 =
      rpc("{\"id\":\"6c\",\"method\":\"state.get\"}");
  if (!contains(programState2, "\"cornerbug\":{\"enabled\":true,\"has_image\":true") ||
      !contains(programState2, "\"logo_asset_id\":\"logo-9\"") ||
      !contains(programState2, "\"x\":0.8")) {
    stopServer();
    fail("state.get did not report cornerbug has_image");
  }
  if (contains(programState2, "image_data_url") ||
      contains(programState2, "base64") ||
      contains(programState2, "image_url") ||
      contains(programState2, "token=")) {
    stopServer();
    fail("state.get leaked the cornerbug image_data_url");
  }

  // camera.open_set resolves camera_stable_keys by device key, so a swapped
  // index order in camera_indices must not decide which cameras open.
  (void)rpc("{\"id\":\"7a\",\"method\":\"camera.stop\"}");
  const std::string openSet = rpc("{\"id\":\"7b\",\"method\":\"camera.open_set\",\"camera_indices\":[1,0],"
      "\"camera_stable_keys\":[\"camera-a-key\",\"camera-b-key\"]}");
  if (!contains(openSet, "\"ok\":true") ||
      camera.counters().lastStartSetIndices != std::vector<int>{0, 1}) {
    stopServer();
    fail("open_set did not resolve camera_stable_keys by device key");
  }

  // Without stable keys the positional indices are used unchanged. Camera B
  // delivers nothing yet, camera A its first frame (cameras_open below).
  (void)rpc("{\"id\":\"7c\",\"method\":\"camera.stop\"}");
  setDelivering(camera, "camera-b-key", false);
  const std::string openSetIdx = rpc("{\"id\":\"7d\",\"method\":\"camera.open_set\",\"camera_indices\":[1,0]}");
  if (!contains(openSetIdx, "\"ok\":true") ||
      camera.counters().lastStartSetIndices != std::vector<int>{1, 0}) {
    stopServer();
    fail("open_set without keys changed index behavior");
  }

  // program_select prefers stable_key over camera_index.
  const std::string programSelect = rpc("{\"id\":\"7e\",\"method\":\"camera.program_select\",\"camera_index\":0,"
      "\"stable_key\":\"camera-b-key\"}");
  if (!contains(programSelect, "\"ok\":true") ||
      camera.counters().lastProgramSelectIndex != 1) {
    stopServer();
    fail("program_select did not prefer stable_key");
  }

  // An unknown stable_key is a clean error, not a silent wrong-camera cut.
  const std::string badProgram = rpc("{\"id\":\"7f\",\"method\":\"camera.program_select\","
      "\"stable_key\":\"missing-key\"}");
  if (!contains(badProgram, "camera_program_select_failed")) {
    stopServer();
    fail("program_select accepted an unknown stable_key");
  }

  // Verifiable active camera (additive state.get fields): the device id the
  // program comes from, every open stream with its counters, the PiP stall
  // flag and the microphone status.
  {
    clockMs += 33;  // one frame interval minus a fraction: no second frame of A
    const std::string verifiable = rpc("{\"id\":\"7f1\",\"method\":\"state.get\"}");
    if (!contains(verifiable, "\"active_camera_stable_key\":\"camera-b-key\"") ||
        !contains(verifiable, "\"cameras_open\":[{\"camera_index\":0,\"stable_key\":\"camera-a-key\",\"frames\":1,\"last_frame_age_ms\":33,\"pending\":false},{\"camera_index\":1,\"stable_key\":\"camera-b-key\",\"frames\":0,\"last_frame_age_ms\":null,\"pending\":false}]") ||
        !contains(verifiable, "\"pip_camera_stalled\":false") ||
        !contains(verifiable, "\"microphone_permission_status\":\"authorized\"")) {
      stopServer();
      fail("state.get did not report the verifiable active camera fields");
    }
    setDelivering(camera, "camera-b-key", true);
    (void)rpc("{\"id\":\"7f2\",\"method\":\"camera.stop\"}");
    const std::string stopped = rpc("{\"id\":\"7f3\",\"method\":\"state.get\"}");
    if (!contains(stopped, "\"active_camera_stable_key\":null") ||
        !contains(stopped, "\"cameras_open\":[]")) {
      stopServer();
      fail("state.get did not clear the active camera fields after camera.stop");
    }
    // camera.select while nothing runs only records the program camera.
    const int startsBefore = camera.counters().startCalls;
    const std::string recorded = rpc("{\"id\":\"7f4\",\"method\":\"camera.select\",\"camera_index\":1}");
    if (!contains(recorded, "\"opened\":false") || camera.counters().startCalls != startsBefore) {
      stopServer();
      fail("camera.select while stopped opened a camera");
    }
    (void)rpc("{\"id\":\"7f5\",\"method\":\"camera.open_set\",\"camera_indices\":[1,0]}");
  }

  // Recent helper events ride along with state.get for a client without
  // stdout (macOS): only those after events_after_seq, newest seq alongside.
  {
    broadify::helper::resetRecentHelperEventsForTesting();
    broadify::meeting::emitHelperEvent("{\"type\":\"camera_runtime_error\",\"camera_index\":1,\"reason\":\"gone\"}");
    broadify::meeting::emitHelperEvent("{\"type\":\"camera_reopen_scheduled\",\"camera_index\":1}");
    const std::string all = rpc("{\"id\":\"7f6\",\"method\":\"state.get\"}");
    if (!contains(all, "\"helper_events\":{\"seq\":2,\"events\":[{\"seq\":1,\"line\":{\"type\":\"camera_runtime_error\",\"camera_index\":1,\"reason\":\"gone\"}},{\"seq\":2,\"line\":{\"type\":\"camera_reopen_scheduled\",\"camera_index\":1}}]}")) {
      stopServer();
      fail("state.get did not carry the recent helper events");
    }
    const std::string tail = rpc("{\"id\":\"7f7\",\"method\":\"state.get\",\"events_after_seq\":1}");
    if (!contains(tail, "\"helper_events\":{\"seq\":2,\"events\":[{\"seq\":2,")) {
      stopServer();
      fail("state.get did not filter the helper events by events_after_seq");
    }
    const std::string none = rpc("{\"id\":\"7f8\",\"method\":\"state.get\",\"events_after_seq\":2}");
    if (!contains(none, "\"helper_events\":{\"seq\":2,\"events\":[]}")) {
      stopServer();
      fail("state.get returned already seen helper events");
    }
  }

  // The auto-director pairs the microphones only while it runs, and a denied
  // microphone refuses the director visibly instead of running deaf.
  {
    const std::string on = rpc("{\"id\":\"7f9\",\"method\":\"camera.auto_director\",\"enabled\":true}");
    if (!contains(on, "\"auto_director\":true") || !camera.audioLevelsEnabled() ||
        !contains(on, "\"microphone_permission_status\":\"authorized\"")) {
      stopServer();
      fail("auto_director on did not enable the camera audio levels");
    }
    const std::string off = rpc("{\"id\":\"7f10\",\"method\":\"camera.auto_director\",\"enabled\":false}");
    if (!contains(off, "\"auto_director\":false") || camera.audioLevelsEnabled()) {
      stopServer();
      fail("auto_director off did not disable the camera audio levels");
    }
    camera.setMicrophonePermission("denied");
    const std::string denied = rpc("{\"id\":\"7f11\",\"method\":\"camera.auto_director\",\"enabled\":true}");
    if (!contains(denied, "auto_director_microphone_denied") || camera.audioLevelsEnabled()) {
      stopServer();
      fail("auto_director with a denied microphone was not refused");
    }
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      if (state.autoDirectorEnabled) {
        stopServer();
        fail("refused auto_director was still enabled in the state");
      }
    }
    camera.setMicrophonePermission("authorized");
  }

  // state.get reports the program camera's capture format, and null while
  // the backend has none to report (no camera running).
  {
    (void)rpc("{\"id\":\"7e0\",\"method\":\"camera.stop\"}");
    const std::string withoutFormat =
        rpc("{\"id\":\"7e\",\"method\":\"state.get\"}");
    if (!contains(withoutFormat, "\"camera_format\":null,")) {
      stopServer();
      fail("state.get did not report camera_format null without a format");
    }
    (void)rpc("{\"id\":\"7e1\",\"method\":\"camera.open_set\",\"camera_indices\":[1,0]}");
    reportFormat(camera, "camera-b-key",
                 CameraCaptureFormat{1920u, 1080u, 30.00003, 60u, "half_rate", std::nullopt});
    const std::string withFormat =
        rpc("{\"id\":\"7f\",\"method\":\"state.get\"}");
    // Plus how the program draws it (ADR-0010 addendum 2026-11-26): the
    // 1280x720 canvas of this test shows the 1080p picture reduced, so
    // nothing is enlarged and there is no reason.
    if (!contains(withFormat,
                  "\"camera_format\":{\"width\":1920,\"height\":1080,"
                  "\"fps\":30.00003,\"requested_fps\":60,"
                  "\"match\":\"half_rate\",\"requested_width\":1280,"
                  "\"requested_height\":720,\"rotation\":0,\"fit\":\"cover\","
                  "\"scale_factor\":0.667,\"upscaled\":false,"
                  "\"upscale_reason\":null},")) {
      stopServer();
      fail("state.get did not report the camera_format object");
    }
    reportFormat(camera, "camera-b-key", std::nullopt);
  }

  // state.get surfaces the STICKY camera error (survives a camera list),
  // while last_error stays the live value. Decoupling is the whole point of
  // the sticky field: the UI must keep showing "camera stopped" after a scan.
  (void)rpc("{\"id\":\"7g0\",\"method\":\"camera.stop\"}");
  if (!camera.updateDevice("camera-c-key",
                           [](SyntheticCameraDevice &device) { device.openFails = true; })) {
    stopServer();
    fail("camera C is not scriptable");
  }
  (void)rpc("{\"id\":\"7g1\",\"method\":\"camera.start\",\"camera_index\":2}");
  (void)rpc("{\"id\":\"7g2\",\"method\":\"camera.list\"}");  // clears the live error
  const std::string stateGet =
      rpc("{\"id\":\"7g\",\"method\":\"state.get\"}");
  if (!contains(stateGet,
                "\"camera_last_error\":\"Synthetic camera camera-c-key failed to open at 1280x720.\"") ||
      !contains(stateGet, "\"camera_last_error_at\":" + std::to_string(clockMs.load())) ||
      !contains(stateGet, "\"screen_capture\":{\"running\":false") ||
      !contains(stateGet, "\"captured_frames\":") ||
      !contains(stateGet, "\"title\":null") ||
      !contains(stateGet, "\"last_error\":null")) {
    stopServer();
    fail("state.get did not surface sticky camera error decoupled from last_error");
  }

  const std::string screenListUnsupported =
      rpc("{\"id\":\"8a\",\"method\":\"screen.list\"}");
  if (!contains(screenListUnsupported, "\"sources\":[") ||
      !contains(screenListUnsupported,
                "\"capabilities\":{\"supported\":false")) {
    stopServer();
    fail("screen.list did not return sources/capabilities shape");
  }
  const std::string screenStartUnsupported =
      rpc("{\"id\":\"8b\",\"method\":\"screen.start\","
              "\"source_id\":\"monitor:0x1\"}");
  if (!contains(screenStartUnsupported, "screen_capture_unsupported")) {
    stopServer();
    fail("screen.start without enumeration was not unsupported");
  }
  const std::string screenPickUnsupported =
      rpc("{\"id\":\"8c\",\"method\":\"screen.pick\"}");
  if (!contains(screenPickUnsupported, "screen_capture_unsupported")) {
    stopServer();
    fail("screen.pick without system picker was not unsupported");
  }
  const std::string screenStopIdle =
      rpc("{\"id\":\"8d\",\"method\":\"screen.stop\"}");
  if (!contains(screenStopIdle, "\"ok\":true")) {
    stopServer();
    fail("screen.stop was not idempotent");
  }

  screen.capabilitiesOverride.supported = true;
  screen.capabilitiesOverride.enumeration = true;
  screen.capabilitiesOverride.permissionStatus = "authorized";
  screen.capabilitiesOverride.unsupportedReason.clear();
  screen.knownSourceIds = {"monitor:0x1", "window:0x2"};
  const std::string screenList =
      rpc("{\"id\":\"8e\",\"method\":\"screen.list\"}");
  if (!contains(screenList, "\"source_id\":\"monitor:0x1\"") ||
      !contains(screenList, "\"capabilities\":{\"supported\":true")) {
    stopServer();
    fail("screen.list did not include known sources");
  }
  const std::string screenStart =
      rpc("{\"id\":\"8f\",\"method\":\"screen.start\","
              "\"source_id\":\"monitor:0x1\"}");
  if (!contains(screenStart, "\"ok\":true") ||
      !contains(screenStart, "\"source_id\":\"monitor:0x1\"") ||
      !contains(screenStart, "\"reopened\":false") ||
      screen.lastStartOptions.maxWidth != options.width ||
      screen.lastStartOptions.maxHeight != options.height ||
      screen.lastStartOptions.fps != options.fps ||
      !screen.lastStartOptions.includeCursor) {
    stopServer();
    fail("screen.start did not open known source with helper options");
  }
  const std::string screenReopen =
      rpc("{\"id\":\"8g\",\"method\":\"screen.start\","
              "\"source_id\":\"window:0x2\",\"include_cursor\":false}");
  if (!contains(screenReopen, "\"reopened\":true") ||
      screen.lastStartOptions.includeCursor) {
    stopServer();
    fail("screen.start did not mark different source as reopened");
  }
  const std::string screenUnknown =
      rpc("{\"id\":\"8h\",\"method\":\"screen.start\","
              "\"source_id\":\"monitor:0x9\"}");
  if (!contains(screenUnknown, "screen_source_not_found")) {
    stopServer();
    fail("screen.start accepted unknown source");
  }
  (void)rpc("{\"id\":\"8i\",\"method\":\"screen.stop\"}");
  screen.capabilitiesOverride.enumeration = false;
  const std::string screenNoEnumeration =
      rpc("{\"id\":\"8j\",\"method\":\"screen.start\","
              "\"source_id\":\"monitor:0x1\"}");
  if (!contains(screenNoEnumeration, "screen_capture_unsupported") ||
      !contains(screenNoEnumeration, "source_ids_unavailable_use_picker")) {
    stopServer();
    fail("screen.start without enumeration did not guide to picker");
  }

  screen.capabilitiesOverride.systemPicker = true;
  const std::string screenPick =
      rpc("{\"id\":\"8k\",\"method\":\"screen.pick\"}");
  const std::string screenPickBusy =
      rpc("{\"id\":\"8l\",\"method\":\"screen.pick\"}");
  if (!contains(screenPick, "\"picker_pending\":true") ||
      !contains(screenPickBusy, "screen_picker_busy")) {
    stopServer();
    fail("screen.pick did not return pending then busy");
  }

  (void)rpc("{\"id\":\"7\",\"method\":\"control.shutdown\"}");
  stopServer();

  // Portrait canvas (1080x1920): camera and screen capture are still asked
  // for the landscape equivalent; capture devices have no portrait modes and
  // the compositor cover-fits the frame.
  {
    SyntheticCameraSource portraitCamera(twoCameras());
    StubScreenCaptureSource portraitScreen;
    MeetingState portraitState;
    PreviewFrameStore portraitPreviewFrames;
    MeetingRecorder portraitRecorder;
    Options portraitOptions;
    portraitOptions.width = 1080;
    portraitOptions.height = 1920;
    portraitOptions.fps = 30;
    std::atomic<bool> portraitRunning{true};
    auto portraitRpc = [&](const std::string &request) {
      return handleRpc(request, portraitState, portraitCamera, portraitScreen,
                       portraitPreviewFrames, portraitRecorder, nullptr,
                       portraitOptions, portraitRunning);
    };
    const std::string portraitStart =
        portraitRpc("{\"id\":\"p1\",\"method\":\"camera.start\","
                    "\"camera_index\":0}");
    if (!contains(portraitStart, "\"reopened\":true") ||
        portraitCamera.counters().lastOpenWidth != 1920u ||
        portraitCamera.counters().lastOpenHeight != 1080u ||
        portraitCamera.counters().lastOpenFps != 30u) {
      fail("portrait camera.start did not request a landscape camera mode");
    }
    portraitScreen.capabilitiesOverride.supported = true;
    portraitScreen.capabilitiesOverride.enumeration = true;
    portraitScreen.capabilitiesOverride.permissionStatus = "authorized";
    portraitScreen.capabilitiesOverride.unsupportedReason.clear();
    portraitScreen.knownSourceIds = {"monitor:0x1"};
    const std::string portraitScreenStart =
        portraitRpc("{\"id\":\"p2\",\"method\":\"screen.start\","
                    "\"source_id\":\"monitor:0x1\"}");
    if (!contains(portraitScreenStart, "\"ok\":true") ||
        portraitScreen.lastStartOptions.maxWidth != 1920u ||
        portraitScreen.lastStartOptions.maxHeight != 1080u) {
      fail("portrait screen.start did not request landscape capture bounds");
    }
  }
  // Portrait program with an upright camera that delivers 4K at 30 fps,
  // released up to 30 fps (ADR-0010 addendum 2026-11-26): the capture plan,
  // keying lowering the camera, recapture, rotation and the status fields.
  {
    SyntheticCameraSource uhdCamera(twoCameras(std::vector<uint32_t>{30u}));
    StubScreenCaptureSource uhdScreen;
    MeetingState uhdState;
    PreviewFrameStore uhdPreviewFrames;
    MeetingRecorder uhdRecorder;
    Options uhdOptions;
    uhdOptions.width = 1080;
    uhdOptions.height = 1920;
    uhdOptions.fps = 30;
    uhdOptions.cameraUhdPortraitMaxFps = 30;
    std::atomic<bool> uhdRunning{true};
    auto uhdRpc = [&](const std::string &request) {
      return handleRpc(request, uhdState, uhdCamera, uhdScreen,
                       uhdPreviewFrames, uhdRecorder, nullptr, uhdOptions,
                       uhdRunning);
    };
    auto cameraFormat = [&](uint32_t width, uint32_t height) {
      reportFormat(uhdCamera, "camera-a-key",
                   CameraCaptureFormat{width, height, 30.0, 30u, "exact", std::nullopt});
      const std::string state = uhdRpc("{\"id\":\"u0\",\"method\":\"state.get\"}");
      const size_t begin = state.find("\"camera_format\":");
      return begin == std::string::npos ? std::string() : state.substr(begin, state.find('}', begin) - begin + 1u);
    };

    const std::string started =
        uhdRpc("{\"id\":\"u1\",\"method\":\"camera.start\",\"camera_index\":0}");
    if (!contains(started, "\"reopened\":true") || uhdCamera.counters().lastOpenWidth != 3840u ||
        uhdCamera.counters().lastOpenHeight != 2160u || uhdCamera.counters().lastOpenFps != 30u) {
      fail("portrait camera.start did not request 4K from a camera with 4K at the program rate");
    }
    const std::string uhdFormat = cameraFormat(3840u, 2160u);
    if (!contains(uhdFormat, "\"requested_width\":3840,\"requested_height\":2160,"
                             "\"rotation\":0,\"fit\":\"cover\",\"scale_factor\":0.889,"
                             "\"upscaled\":false,\"upscale_reason\":null")) {
      std::cerr << uhdFormat << std::endl;
      fail("camera_format did not report the reduced 4K picture");
    }
    // The device ran 1080p although 4K was asked for: device.
    if (!contains(cameraFormat(1920u, 1080u),
                  "\"scale_factor\":1.778,\"upscaled\":true,\"upscale_reason\":\"device\"")) {
      fail("camera_format did not report a smaller device picture as device");
    }

    // Sessions of the program camera opened so far.
    const auto programSessions = [&uhdCamera] {
      return sessions(uhdCamera.counters().opens, "camera-a-key");
    };
    // Keying on: the camera is opened again at 1080p before keying runs
    // (pinned separately below, S-KEYER-2).
    const int sessionsBeforeKeying = programSessions();
    const std::string keyed = uhdRpc(
        "{\"id\":\"u2\",\"method\":\"keyer.configure\",\"enabled\":true}");
    if (!contains(keyed, "\"camera_reopened\":true") ||
        programSessions() != sessionsBeforeKeying + 1 ||
        uhdCamera.counters().lastOpenWidth != 1920u ||
        uhdCamera.counters().lastOpenHeight != 1080u ||
        !contains(keyed, "\"settings\":{\"enabled\":true")) {
      fail("keyer.configure did not lower the 4K camera to 1080p before keying");
    }
    if (!contains(cameraFormat(1920u, 1080u),
                  "\"fit\":\"height_fit\",\"scale_factor\":1.778,\"upscaled\":true,"
                  "\"upscale_reason\":\"keyer\"")) {
      fail("camera_format did not name keying as the reason");
    }
    // Keying off opens nothing (no surprise during a broadcast) ...
    const std::string unkeyed = uhdRpc(
        "{\"id\":\"u3\",\"method\":\"keyer.configure\",\"enabled\":false}");
    if (!contains(unkeyed, "\"camera_reopened\":false") ||
        programSessions() != sessionsBeforeKeying + 1) {
      fail("keyer.configure enabled:false opened the camera again");
    }
    // ... nor does a start of the same camera without recapture ...
    const int startsBefore = uhdCamera.counters().startCalls;
    const std::string again =
        uhdRpc("{\"id\":\"u4\",\"method\":\"camera.start\",\"camera_index\":0}");
    if (!contains(again, "\"reopened\":false") ||
        uhdCamera.counters().startCalls != startsBefore ||
        programSessions() != sessionsBeforeKeying + 1) {
      fail("camera.start of the running camera without recapture opened it again");
    }
    // ... "Restart camera" (recapture) goes back to 4K.
    const std::string recaptured = uhdRpc(
        "{\"id\":\"u5\",\"method\":\"camera.start\",\"camera_index\":0,\"recapture\":true}");
    if (!contains(recaptured, "\"reopened\":true") ||
        uhdCamera.counters().lastOpenWidth != 3840u ||
        uhdCamera.counters().lastOpenHeight != 2160u) {
      fail("camera.start with recapture did not open the camera in 4K again");
    }
    const int sessionsAfterRecapture = programSessions();
    const std::string unchanged = uhdRpc(
        "{\"id\":\"u6\",\"method\":\"camera.start\",\"camera_index\":0,\"recapture\":true}");
    if (!contains(unchanged, "\"reopened\":false") ||
        programSessions() != sessionsAfterRecapture) {
      fail("camera.start with recapture reopened although the plan did not change");
    }

    // Rotation: only 0/90/180/270, a stable_key is required.
    for (const char *request :
         {"{\"id\":\"r1\",\"method\":\"camera.rotation.set\",\"stable_key\":\"camera-a-key\",\"rotation\":45}",
          "{\"id\":\"r2\",\"method\":\"camera.rotation.set\",\"stable_key\":\"camera-a-key\",\"rotation\":90.5}",
          "{\"id\":\"r3\",\"method\":\"camera.rotation.set\",\"stable_key\":\"camera-a-key\"}",
          "{\"id\":\"r4\",\"method\":\"camera.rotation.set\",\"rotation\":90}"}) {
      if (!contains(uhdRpc(request), "\"code\":\"invalid_request\"")) {
        fail("camera.rotation.set accepted an invalid request");
      }
    }
    // 90 on the program camera: the plan becomes 1920x1080 (turned: exactly
    // the canvas), so it is opened again (pinned separately below, S-KEYER-5).
    const std::string turned = uhdRpc(
        "{\"id\":\"r5\",\"method\":\"camera.rotation.set\",\"stable_key\":\"camera-a-key\",\"rotation\":90}");
    if (!contains(turned, "\"ok\":true,\"stable_key\":\"camera-a-key\",\"rotation\":90,\"reopened\":true") ||
        uhdCamera.counters().lastOpenWidth != 1920u ||
        uhdCamera.counters().lastOpenHeight != 1080u) {
      fail("camera.rotation.set 90 did not reopen the program camera at 1920x1080");
    }
    {
      std::lock_guard<std::mutex> lock(uhdState.mutex);
      if (uhdState.cameraRotations.count("camera-a-key") != 1u ||
          uhdState.cameraRotations.at("camera-a-key") != 90u ||
          uhdState.cameraRotationByIndex.count(0) != 1u ||
          uhdState.cameraRotationByIndex.at(0) != 90u) {
        fail("camera.rotation.set did not store the rotation for the pipeline");
      }
    }
    if (!contains(cameraFormat(1920u, 1080u),
                  "\"requested_width\":1920,\"requested_height\":1080,\"rotation\":90,"
                  "\"fit\":\"cover\",\"scale_factor\":1.000,\"upscaled\":false,"
                  "\"upscale_reason\":null")) {
      fail("camera_format did not report the turned camera at factor 1");
    }
    // 270 keeps the same plan: no reopen. 0 goes back to 4K and drops the entry.
    const int sessionsTurned = programSessions();
    if (!contains(uhdRpc("{\"id\":\"r6\",\"method\":\"camera.rotation.set\",\"stable_key\":\"camera-a-key\",\"rotation\":270}"),
                  "\"reopened\":false") ||
        programSessions() != sessionsTurned) {
      fail("camera.rotation.set 270 reopened although the plan did not change");
    }
    if (!contains(uhdRpc("{\"id\":\"r7\",\"method\":\"camera.rotation.set\",\"stable_key\":\"camera-a-key\",\"rotation\":0}"),
                  "\"reopened\":true") ||
        uhdCamera.counters().lastOpenWidth != 3840u) {
      fail("camera.rotation.set 0 did not reopen the camera in 4K");
    }
    {
      std::lock_guard<std::mutex> lock(uhdState.mutex);
      if (!uhdState.cameraRotations.empty() || !uhdState.cameraRotationByIndex.empty()) {
        fail("camera.rotation.set 0 did not remove the rotation");
      }
    }
    // A rotation of another camera does not touch the program camera.
    const int sessionsOther = programSessions();
    if (!contains(uhdRpc("{\"id\":\"r8\",\"method\":\"camera.rotation.set\",\"stable_key\":\"camera-b-key\",\"rotation\":90}"),
                  "\"reopened\":false") ||
        programSessions() != sessionsOther) {
      fail("camera.rotation.set of another camera reopened the program camera");
    }

    // Without the host option the same camera stays at 1080p: host.
    Options noHost = uhdOptions;
    noHost.cameraUhdPortraitMaxFps = 0;
    SyntheticCameraSource hostCamera(twoCameras(std::vector<uint32_t>{30u}));
    MeetingState hostState;
    std::atomic<bool> hostRunning{true};
    (void)handleRpc("{\"id\":\"h1\",\"method\":\"camera.start\",\"camera_index\":0}",
                    hostState, hostCamera, uhdScreen, uhdPreviewFrames, uhdRecorder,
                    nullptr, noHost, hostRunning);
    reportFormat(hostCamera, "camera-a-key",
                 CameraCaptureFormat{1920u, 1080u, 30.0, 30u, "exact", std::nullopt});
    const std::string hostStateJson =
        handleRpc("{\"id\":\"h2\",\"method\":\"state.get\"}", hostState, hostCamera,
                  uhdScreen, uhdPreviewFrames, uhdRecorder, nullptr, noHost, hostRunning);
    if (hostCamera.counters().lastOpenWidth != 1920u ||
        !contains(hostStateJson, "\"upscaled\":true,\"upscale_reason\":\"host\"")) {
      fail("portrait camera without the host option was not reported as host");
    }

    // A turned camera in a landscape program is contained (columns).
    Options landscape;
    landscape.width = 1920;
    landscape.height = 1080;
    landscape.fps = 30;
    SyntheticCameraSource turnedCamera(twoCameras());
    MeetingState turnedState;
    std::atomic<bool> turnedRunning{true};
    auto turnedRpc = [&](const std::string &request) {
      return handleRpc(request, turnedState, turnedCamera, uhdScreen, uhdPreviewFrames,
                       uhdRecorder, nullptr, landscape, turnedRunning);
    };
    (void)turnedRpc("{\"id\":\"t1\",\"method\":\"camera.rotation.set\",\"stable_key\":\"camera-b-key\",\"rotation\":270}");
    (void)turnedRpc("{\"id\":\"t2\",\"method\":\"camera.start\",\"stable_key\":\"camera-b-key\"}");
    reportFormat(turnedCamera, "camera-b-key",
                 CameraCaptureFormat{1920u, 1080u, 30.0, 30u, "exact", std::nullopt});
    const std::string turnedJson = turnedRpc("{\"id\":\"t3\",\"method\":\"state.get\"}");
    if (turnedCamera.counters().lastOpenWidth != 1920u ||
        turnedCamera.counters().lastOpenHeight != 1080u ||
        !contains(turnedJson, "\"requested_width\":1920,\"requested_height\":1080,"
                              "\"rotation\":270,\"fit\":\"contain\",\"scale_factor\":0.563,"
                              "\"upscaled\":false,\"upscale_reason\":null")) {
      std::cerr << turnedJson << std::endl;
      fail("a turned camera in a landscape program was not contained");
    }
  }

  // Review findings 2026-11-26: enumerations, a failed keyer reopen and the
  // reason of a conference camera.
  {
    SyntheticCameraSource reviewCamera(twoCameras(std::vector<uint32_t>{30u}));
    const auto failOpensAt = [&reviewCamera](std::vector<uint32_t> widths) {
      if (!reviewCamera.updateDevice("camera-b-key", [&widths](SyntheticCameraDevice &device) {
            device.openFailsAtWidths = widths;
          })) {
        fail("unknown test camera");
      }
    };
    StubScreenCaptureSource reviewScreen;
    MeetingState reviewState;
    PreviewFrameStore reviewPreviewFrames;
    MeetingRecorder reviewRecorder;
    Options reviewOptions;
    reviewOptions.width = 1080;
    reviewOptions.height = 1920;
    reviewOptions.fps = 30;
    reviewOptions.cameraUhdPortraitMaxFps = 30;
    std::atomic<bool> reviewRunning{true};
    auto reviewRpc = [&](const std::string &request) {
      return handleRpc(request, reviewState, reviewCamera, reviewScreen,
                       reviewPreviewFrames, reviewRecorder, nullptr, reviewOptions,
                       reviewRunning);
    };

    // The bridge replays stored rotations into a new helper before any
    // camera runs: no enumeration (on macOS it can wait on the camera
    // permission prompt), only the map.
    const std::string stored = reviewRpc(
        "{\"id\":\"v1\",\"method\":\"camera.rotation.set\",\"stable_key\":\"camera-b-key\",\"rotation\":90}");
    if (!contains(stored, "\"ok\":true") || !contains(stored, "\"reopened\":false") ||
        reviewCamera.counters().listCalls != 0) {
      fail("camera.rotation.set without a running camera enumerated the cameras");
    }
    {
      std::lock_guard<std::mutex> lock(reviewState.mutex);
      if (reviewState.cameraRotations.count("camera-b-key") != 1u ||
          !reviewState.cameraRotationByIndex.empty()) {
        fail("camera.rotation.set without a running camera did not only store the rotation");
      }
    }
    // The camera start builds the index map with one enumeration.
    (void)reviewRpc("{\"id\":\"v2\",\"method\":\"camera.start\",\"stable_key\":\"camera-b-key\"}");
    {
      std::lock_guard<std::mutex> lock(reviewState.mutex);
      if (reviewState.cameraRotationByIndex.count(1) != 1u ||
          reviewState.cameraRotationByIndex.at(1) != 90u) {
        fail("camera.start did not apply the rotation stored before it");
      }
    }
    if (reviewCamera.counters().listCalls != 1) {
      fail("camera.start with a stable_key enumerated the cameras more than once");
    }
    // Starting the running camera again (connection flows of other clients)
    // enumerates nothing by index, once by stable_key.
    (void)reviewRpc("{\"id\":\"v3\",\"method\":\"camera.start\",\"camera_index\":1}");
    if (reviewCamera.counters().listCalls != 1) {
      fail("camera.start of the running camera by index enumerated the cameras");
    }
    (void)reviewRpc("{\"id\":\"v4\",\"method\":\"camera.start\",\"stable_key\":\"camera-b-key\"}");
    if (reviewCamera.counters().listCalls != 2 || reviewCamera.counters().startCalls != 1) {
      fail("camera.start of the running camera by stable_key enumerated more than once or reopened");
    }

    // Keying on while an upright 4K camera runs, and the set cannot be
    // opened at 1080p: an error, keying stays off, the camera runs in 4K again.
    (void)reviewRpc("{\"id\":\"v5\",\"method\":\"camera.rotation.set\",\"stable_key\":\"camera-b-key\",\"rotation\":0}");
    if (reviewCamera.counters().lastOpenWidth != 3840u) {
      fail("camera.rotation.set 0 did not open the upright camera in 4K");
    }
    failOpensAt({1920u});
    const std::string keyFailed = reviewRpc(
        "{\"id\":\"v6\",\"method\":\"keyer.configure\",\"enabled\":true}");
    if (!contains(keyFailed, "\"code\":\"camera_reopen_failed\"") ||
        !contains(keyFailed, "runs at its former size again")) {
      std::cerr << keyFailed << std::endl;
      fail("keyer.configure answered ok although the camera could not be lowered");
    }
    {
      std::lock_guard<std::mutex> lock(reviewState.mutex);
      if (reviewState.keyerEnabled || !reviewState.cameraRunning ||
          reviewState.cameraStalled || reviewState.programCameraPlan.width != 3840u) {
        fail("a failed keyer reopen left keying on or the camera off");
      }
    }
    if (!reviewCamera.isRunning() || reviewCamera.counters().lastOpenWidth != 3840u) {
      fail("a failed keyer reopen did not open the camera at its former size");
    }
    // Neither size opens any more: the error and the state say the camera
    // is off, keying stays off.
    failOpensAt({1920u, 3840u});
    const std::string dark = reviewRpc(
        "{\"id\":\"v7\",\"method\":\"keyer.configure\",\"enabled\":true}");
    if (!contains(dark, "\"code\":\"camera_reopen_failed\"") ||
        !contains(dark, "and is off")) {
      std::cerr << dark << std::endl;
      fail("keyer.configure did not report a camera that could not be opened again");
    }
    {
      std::lock_guard<std::mutex> lock(reviewState.mutex);
      if (reviewState.keyerEnabled || reviewState.cameraRunning ||
          reviewState.activeCameraIndex != -1) {
        fail("a camera off after a failed keyer reopen was not reported off");
      }
    }
    failOpensAt({});

    // A conference set planned for its first camera (4K): the second camera
    // has no 4K mode and runs 1080p; in the program it is camera_size.
    SyntheticCameraSource setCamera(
        {testCamera("camera-a-key", "Camera A", std::vector<uint32_t>{30u}),
         testCamera("camera-b-key", "Camera B", std::vector<uint32_t>{})});
    MeetingState setState;
    std::atomic<bool> setRunning{true};
    auto setRpc = [&](const std::string &request) {
      return handleRpc(request, setState, setCamera, reviewScreen, reviewPreviewFrames,
                       reviewRecorder, nullptr, reviewOptions, setRunning);
    };
    (void)setRpc(
        "{\"id\":\"s1\",\"method\":\"camera.open_set\",\"camera_indices\":[0,1],"
        "\"camera_stable_keys\":[\"camera-a-key\",\"camera-b-key\"]}");
    if (setCamera.counters().lastOpenWidth != 3840u || setCamera.counters().listCalls != 1) {
      fail("camera.open_set did not plan 4K for its first camera with one enumeration");
    }
    (void)setRpc("{\"id\":\"s2\",\"method\":\"camera.program_select\",\"camera_index\":1}");
    // Both run 1080p although the set was opened in 4K.
    for (const char *key : {"camera-a-key", "camera-b-key"}) {
      reportFormat(setCamera, key,
                   CameraCaptureFormat{1920u, 1080u, 30.0, 30u, "exact", std::nullopt});
    }
    const std::string setJson = setRpc("{\"id\":\"s3\",\"method\":\"state.get\"}");
    if (!contains(setJson, "\"upscaled\":true,\"upscale_reason\":\"camera_size\"")) {
      std::cerr << setJson << std::endl;
      fail("the 1080p camera of a 4K set was not reported as camera_size");
    }
    // The first camera back in the program, run smaller than asked: device.
    (void)setRpc("{\"id\":\"s4\",\"method\":\"camera.program_select\",\"camera_index\":0}");
    if (!contains(setRpc("{\"id\":\"s5\",\"method\":\"state.get\"}"),
                  "\"upscaled\":true,\"upscale_reason\":\"device\"")) {
      fail("the first camera of a 4K set running 1080p was not reported as device");
    }
  }

  // PreviewFrameStore is shared by the virtual camera's raw stream, the WebRTC
  // program stream and the MJPEG preview. Stopping the virtual camera leaves
  // it alone (another reader may be on it); stopping the camera retires the
  // picture of that camera at once. Both ask the pipeline for a new frame,
  // which decides what the store holds from then on (PreviewPublishGate).
  {
    SyntheticCameraSource storeCamera(twoCameras());
    StubScreenCaptureSource storeScreen;
    MeetingState storeState;
    PreviewFrameStore storeFrames;
    MeetingRecorder storeRecorder;
    Options storeOptions;
    std::atomic<bool> storeRunning{true};
    auto storeRpc = [&](const std::string &request) {
      return handleRpc(request, storeState, storeCamera, storeScreen,
                       storeFrames, storeRecorder, nullptr, storeOptions,
                       storeRunning);
    };
    // What the pipeline does on its next tick: it renders, and clears the flag.
    auto takeProgramDirty = [&] {
      std::lock_guard<std::mutex> lock(storeState.mutex);
      const bool dirty = storeState.programDirty;
      storeState.programDirty = false;
      return dirty;
    };
    const std::vector<uint8_t> picture(2u * 2u * 4u, 200u);
    PreviewFrame stored;

    (void)storeRpc("{\"id\":\"f1\",\"method\":\"camera.start\",\"camera_index\":0}");
    (void)storeRpc("{\"id\":\"f2\",\"method\":\"output.vcam.raw.start\"}");
    storeFrames.publish(2u, 2u, picture.data(), picture.size());
    const uint64_t publishedSequence = storeFrames.sequence();
    (void)takeProgramDirty();

    const std::string rawStop =
        storeRpc("{\"id\":\"f3\",\"method\":\"output.vcam.raw.stop\"}");
    bool rawRunning = true;
    {
      std::lock_guard<std::mutex> lock(storeState.mutex);
      rawRunning = storeState.vcamRawRunning;
    }
    if (!contains(rawStop, "\"running\":false") || rawRunning) {
      fail("output.vcam.raw.stop did not stop the raw stream");
    }
    if (!storeFrames.copyLatest(stored) ||
        storeFrames.sequence() != publishedSequence) {
      fail("output.vcam.raw.stop blanked the frame store other outputs read");
    }
    if (!takeProgramDirty()) {
      fail("output.vcam.raw.stop did not ask the pipeline for a new frame");
    }

    (void)storeRpc("{\"id\":\"f4\",\"method\":\"camera.stop\"}");
    if (storeFrames.copyLatest(stored) ||
        storeFrames.copyLatestIfNew(0u, stored)) {
      fail("camera.stop left the picture of the stopped camera in the frame store");
    }
    if (!takeProgramDirty()) {
      fail("camera.stop did not ask the pipeline for a frame without the camera");
    }
  }

  // camera.synthetic.fault exists only in a helper started with
  // --synthetic-cameras; everywhere else it is an unknown method and changes
  // nothing.
  {
    SyntheticCameraSource faultCamera(twoCameras());
    Options plain;
    Options synthetic;
    synthetic.syntheticCameras = true;
    DirectRpc plainRpc(faultCamera, plain);
    DirectRpc syntheticRpc(faultCamera, synthetic);
    const std::string stall =
        "{\"id\":\"x1\",\"method\":\"camera.synthetic.fault\","
        "\"stable_key\":\"camera-b-key\",\"delivering\":false}";
    if (!contains(plainRpc(stall), "\"code\":\"unknown_method\"")) {
      fail("camera.synthetic.fault answered without --synthetic-cameras");
    }
    if (!contains(syntheticRpc("{\"id\":\"x2\",\"method\":\"camera.synthetic.fault\"}"),
                  "{\"stable_key\":\"camera-b-key\",\"camera_index\":1,\"delivering\":true,")) {
      fail("camera.synthetic.fault without the flag changed the script");
    }
    if (!contains(syntheticRpc(stall),
                  "{\"stable_key\":\"camera-b-key\",\"camera_index\":1,\"delivering\":false,"
                  "\"open_delay_ms\":0,\"open_fails\":false,\"first_frame_delay_ms\":0,"
                  "\"startup_gap_ms\":0,\"opens\":0,\"closes\":0}")) {
      fail("camera.synthetic.fault did not stall camera B");
    }
    if (!contains(syntheticRpc("{\"id\":\"x3\",\"method\":\"camera.synthetic.fault\","
                               "\"stable_key\":\"nope\",\"open_fails\":true}"),
                  "\"code\":\"invalid_params\"")) {
      fail("camera.synthetic.fault accepted an unknown camera");
    }
  }

  // state.get continuity: every capture session of a device is counted when
  // it opens and when it closes, a new session gets a new token, the entry
  // stays after the close, and reading changes nothing. Without a program
  // loop no camera picture is on air and no tick is counted.
  {
    SyntheticCameraSource sessionCamera(twoCameras());
    DirectRpc rpc(sessionCamera, Options{});
    const auto continuity = [&rpc] {
      return extractObjectField(rpc("{\"id\":\"c0\",\"method\":\"state.get\"}"),
                                "continuity");
    };
    const auto cameraA = [](const std::string &counters) {
      return extractObjectField(extractObjectField(counters, "camera_sessions"),
                                "camera-a-key");
    };
    if (continuity() !=
        "{\"camera_sessions\":{},\"program_camera\":{\"current_ms\":null,\"max_ms\":0,"
        "\"max_10s_ms\":0,\"stale_total_ms\":0},\"vcam_raw_connects\":0,"
        "\"ticks_without_camera_layer\":0}") {
      fail("state.get continuity of a fresh helper is not empty");
    }
    (void)rpc("{\"id\":\"c1\",\"method\":\"camera.start\",\"stable_key\":\"camera-a-key\"}");
    const std::string started = continuity();
    const std::string firstToken = extractStringField(cameraA(started), "session_token");
    if (firstToken.empty() || extractIntField(cameraA(started), "opens", -1) != 1 ||
        extractIntField(cameraA(started), "closes", -1) != 0 ||
        contains(started, "camera-b-key")) {
      fail("continuity did not count the opened camera session");
    }
    if (continuity() != started) {
      fail("reading state.get changed the continuity counters");
    }
    // Stop and start again: one close, one open, a new token.
    (void)rpc("{\"id\":\"c2\",\"method\":\"camera.stop\"}");
    const std::string stopped = continuity();
    if (extractStringField(cameraA(stopped), "session_token") != firstToken ||
        extractIntField(cameraA(stopped), "opens", -1) != 1 ||
        extractIntField(cameraA(stopped), "closes", -1) != 1) {
      fail("continuity did not count the closed camera session");
    }
    (void)rpc("{\"id\":\"c3\",\"method\":\"camera.start\",\"stable_key\":\"camera-a-key\"}");
    const std::string restarted = continuity();
    const std::string secondToken = extractStringField(cameraA(restarted), "session_token");
    if (secondToken.empty() || secondToken == firstToken ||
        extractIntField(cameraA(restarted), "opens", -1) != 2 ||
        extractIntField(cameraA(restarted), "closes", -1) != 1) {
      fail("continuity kept the token of a closed session");
    }
    // The recovery reopen of the backend (a device error): the same.
    if (!sessionCamera.recoverCamera(sessionCamera.activeCameraIndex(), 1280u, 720u, 30u)) {
      fail("the test camera did not recover");
    }
    const std::string recovered = continuity();
    const std::string thirdToken = extractStringField(cameraA(recovered), "session_token");
    if (thirdToken.empty() || thirdToken == secondToken ||
        extractIntField(cameraA(recovered), "opens", -1) != 3 ||
        extractIntField(cameraA(recovered), "closes", -1) != 2) {
      fail("continuity did not count the recovery reopen");
    }
  }

  // --- Pinned defects -------------------------------------------------------
  // Each block asserts TODAY's behaviour of the control server over the test
  // camera (macOS rules, capture/camera_synthetic.h). None of it is wanted:
  // the fix package for the named audit findings inverts the check.
  // Proof: unless a block says otherwise, the asserted behaviour is real code
  // (the control server and the pure planners the macOS backend shares). A
  // part marked "copy" is the test camera's copy of camera_avfoundation.mm:
  // it proves nothing about the backend, and a fix there must change
  // camera_synthetic.cpp in the same pull request or the pin stays green.
  Options landscapeOptions;
  landscapeOptions.width = 1280;
  landscapeOptions.height = 720;
  landscapeOptions.fps = 30;
  Options uhdPortraitOptions;
  uhdPortraitOptions.width = 1080;
  uhdPortraitOptions.height = 1920;
  uhdPortraitOptions.fps = 30;
  uhdPortraitOptions.cameraUhdPortraitMaxFps = 30;
  const std::string openBoth =
      "{\"id\":\"s1\",\"method\":\"camera.open_set\",\"camera_indices\":[0,1],"
      "\"camera_stable_keys\":[\"camera-a-key\",\"camera-b-key\"]}";

  // --- Cameras by device (camera cleanup plan, stage 3b) --------------------
  // Rule R6: a camera is named by its device (stable key); the list index is
  // derived from the newest camera list, reported, and still accepted. The
  // blocks below invert the pins MAC-V6, CTRL-10, MAC-V3 and CTRL-12 of the
  // test-camera package. Every check runs; the test fails at the end of the
  // section, so one run names all of them.
  // Proof: resolving a call to a device, the answers and the state are real
  // code (control server). Sessions by device, the program that stays over a
  // set and the failed set that closes nothing are the test camera's replica
  // of CameraSetController, which camera_set_controller_test holds against
  // the class with the same calls.
  int deviceFailures = 0;
  const auto expectDevice = [&deviceFailures](bool ok, const char *message) {
    if (!ok) {
      std::cerr << "control_server_test failed: " << message << std::endl;
      ++deviceFailures;
    }
  };
  const auto threeCameras = [] {
    return std::vector<SyntheticCameraDevice>{testCamera("camera-a-key", "Camera A"),
                                              testCamera("camera-b-key", "Camera B"),
                                              testCamera("camera-c-key", "Camera C")};
  };
  // One entry of cameras_open in state.get: {"camera_index":N,"stable_key":"K"
  const auto openEntry = [](int cameraIndex, const std::string &stableKey) {
    return "{\"camera_index\":" + std::to_string(cameraIndex) + ",\"stable_key\":\"" +
           stableKey + "\"";
  };

  // The same camera.open_set sent again after a cut (a reload, a second
  // client, the bridge's replay) leaves the program where it is.
  {
    SyntheticCameraSource deviceCamera(twoCameras());
    DirectRpc rpc(deviceCamera, landscapeOptions);
    const std::string first = rpc(openBoth);
    expectDevice(contains(first, "\"program_index\":0") &&
                     contains(first, "\"program_stable_key\":\"camera-a-key\"") &&
                     contains(first,
                              "\"camera_stable_keys\":[\"camera-a-key\",\"camera-b-key\"]"),
                 "camera.open_set does not name the program camera and its cameras by stable key");
    const std::string cut = rpc(
        "{\"id\":\"s2\",\"method\":\"camera.program_select\",\"stable_key\":\"camera-b-key\"}");
    expectDevice(deviceCamera.activeCameraStableKey() == "camera-b-key" &&
                     contains(cut, "\"program_index\":1") &&
                     contains(cut, "\"stable_key\":\"camera-b-key\""),
                 "the cut to camera B did not happen or its answer does not name the device");
    const auto before = deviceCamera.counters();
    const std::string again = rpc(openBoth);
    expectDevice(deviceCamera.activeCameraStableKey() == "camera-b-key" &&
                     contains(again, "\"program_index\":1") &&
                     contains(again, "\"program_stable_key\":\"camera-b-key\"") &&
                     contains(rpc("{\"id\":\"s3\",\"method\":\"state.get\"}"),
                              "\"active_camera_stable_key\":\"camera-b-key\""),
                 "a repeated camera.open_set moved the program off the camera on air (MAC-V6)");
    expectDevice(deviceCamera.counters().opens == before.opens &&
                     deviceCamera.counters().closes == before.closes,
                 "a repeated camera.open_set opened or closed a session");
  }

  // A camera.open_set that fails changes nothing that runs. (a) The only
  // requested camera does not open. (b) One of two does not open: the set
  // stands with the other, the program stays. (c) No requested camera
  // resolves. In each case the running camera keeps its session and the
  // program, and the state says so.
  {
    SyntheticCameraSource deviceCamera(threeCameras());
    DirectRpc rpc(deviceCamera, landscapeOptions);
    const auto setOpenFails = [&deviceCamera](bool fails) {
      if (!deviceCamera.updateDevice("camera-b-key", [fails](SyntheticCameraDevice &device) {
            device.openFails = fails;
          })) {
        fail("unknown test camera");
      }
    };
    const auto runsOnA = [&] {
      const std::string state = rpc("{\"id\":\"s6\",\"method\":\"state.get\"}");
      return deviceCamera.isRunning() &&
             deviceCamera.activeCameraStableKey() == "camera-a-key" &&
             sessions(deviceCamera.counters().closes, "camera-a-key") == 0 &&
             sessions(deviceCamera.counters().opens, "camera-a-key") == 1 &&
             contains(state, "\"camera_running\":true") &&
             contains(state, "\"active_camera_index\":0") &&
             contains(state, "\"active_camera_stable_key\":\"camera-a-key\"") &&
             contains(state, "\"cameras_open\":[{\"camera_index\":0,\"stable_key\":\"camera-a-key\"");
    };
    (void)rpc("{\"id\":\"s4\",\"method\":\"camera.start\",\"stable_key\":\"camera-a-key\"}");
    setOpenFails(true);
    const std::string failed = rpc(
        "{\"id\":\"s5\",\"method\":\"camera.open_set\",\"camera_indices\":[1],"
        "\"camera_stable_keys\":[\"camera-b-key\"]}");
    expectDevice(contains(failed, "\"code\":\"camera_start_failed\"") &&
                     contains(failed, "Synthetic camera camera-b-key failed to open"),
                 "a camera.open_set whose only camera does not open did not fail with its error");
    expectDevice(runsOnA(),
                 "a failed camera.open_set closed the running camera or reported it off (CTRL-10)");
    const std::string partly = rpc(
        "{\"id\":\"s7\",\"method\":\"camera.open_set\",\"camera_indices\":[1,0,2],"
        "\"camera_stable_keys\":[\"camera-b-key\",\"camera-a-key\",\"camera-c-key\"]}");
    expectDevice(contains(partly, "\"ok\":true") && contains(partly, "\"program_index\":0") &&
                     contains(partly, "\"open\":[0,2]") && runsOnA() &&
                     sessions(deviceCamera.counters().opens, "camera-c-key") == 1,
                 "a camera.open_set with one failing camera did not leave the program camera "
                 "untouched and open the others");
    const std::string unresolved = rpc(
        "{\"id\":\"s8\",\"method\":\"camera.open_set\",\"camera_indices\":[1],"
        "\"camera_stable_keys\":[\"missing-key\"]}");
    expectDevice(contains(unresolved, "\"code\":\"camera_start_failed\"") && runsOnA() &&
                     sessions(deviceCamera.counters().closes, "camera-c-key") == 0,
                 "a camera.open_set without a resolvable camera reported the running camera "
                 "as off or closed a camera (MAC-V3)");
  }

  // The device list changes order (a replug, a phone camera that joins).
  // Every call that names a device by stable key hits that device; its list
  // index is the one of the newest list.
  {
    SyntheticCameraSource deviceCamera(threeCameras());
    DirectRpc rpc(deviceCamera, landscapeOptions);
    const std::string openAll =
        "{\"id\":\"d1\",\"method\":\"camera.open_set\",\"camera_indices\":[0,1,2],"
        "\"camera_stable_keys\":[\"camera-a-key\",\"camera-b-key\",\"camera-c-key\"]}";
    (void)rpc(openAll);  // A, B, C listed and opened in this order
    (void)rpc("{\"id\":\"d2\",\"method\":\"camera.rotation.set\",\"stable_key\":\"camera-a-key\","
              "\"rotation\":90}");
    const auto before = deviceCamera.counters();
    const auto untouched = [&] {
      return deviceCamera.counters().opens == before.opens &&
             deviceCamera.counters().closes == before.closes;
    };
    deviceCamera.setDeviceOrder({"camera-c-key", "camera-b-key", "camera-a-key"});

    // A cut by stable key (pin CTRL-12 inverted): the key resolves to the new
    // index 2, and the program shows camera A.
    const std::string cut = rpc(
        "{\"id\":\"d3\",\"method\":\"camera.program_select\",\"stable_key\":\"camera-a-key\"}");
    expectDevice(contains(cut, "\"program_index\":2") &&
                     deviceCamera.activeCameraStableKey() == "camera-a-key" && untouched(),
                 "a cut by stable key after a reorder did not hit the requested camera (CTRL-12)");
    const std::string stateAfterCut = rpc("{\"id\":\"d4\",\"method\":\"state.get\"}");
    expectDevice(contains(stateAfterCut, "\"active_camera_index\":2") &&
                     contains(stateAfterCut, "\"active_camera_stable_key\":\"camera-a-key\"") &&
                     contains(stateAfterCut, openEntry(0, "camera-c-key")) &&
                     contains(stateAfterCut, openEntry(1, "camera-b-key")) &&
                     contains(stateAfterCut, openEntry(2, "camera-a-key")),
                 "state.get does not report the open cameras under their index in the new list");
    // The rotation stored for the device stays with it under its new index.
    expectDevice(contains(extractObjectField(stateAfterCut, "camera_format"), "\"rotation\":90"),
                 "the rotation of camera A was lost when its list index changed");

    // An index that now points to another device, with the stable key beside
    // it (an old index from a page that has not reloaded its list): the key
    // wins, the device at that index is never taken.
    const std::string staleIndex = rpc(
        "{\"id\":\"d5\",\"method\":\"camera.program_select\",\"camera_index\":1,"
        "\"stable_key\":\"camera-c-key\"}");
    expectDevice(contains(staleIndex, "\"program_index\":0") &&
                     deviceCamera.activeCameraStableKey() == "camera-c-key" && untouched(),
                 "a cut with a stale index and a stable key went to the device at the index");
    // A key that is not listed is refused; the index beside it is not used.
    const std::string unknownKey = rpc(
        "{\"id\":\"d6\",\"method\":\"camera.program_select\",\"camera_index\":1,"
        "\"stable_key\":\"missing-key\"}");
    expectDevice(contains(unknownKey, "\"code\":\"camera_program_select_failed\"") &&
                     deviceCamera.activeCameraStableKey() == "camera-c-key",
                 "a cut with an unknown stable key fell back to its index");
    // Without a key the index means the position in the list the helper last
    // reported (here: the list the calls above enumerated).
    const std::string byIndex =
        rpc("{\"id\":\"d7\",\"method\":\"camera.program_select\",\"camera_index\":1}");
    expectDevice(contains(byIndex, "\"program_index\":1") &&
                     contains(byIndex, "\"stable_key\":\"camera-b-key\"") &&
                     deviceCamera.activeCameraStableKey() == "camera-b-key" && untouched(),
                 "a cut by index did not hit the device at that position of the current list");

    // camera.start of the camera on air, by stable key with its old index:
    // the same camera, nothing opens.
    const std::string startAgain = rpc(
        "{\"id\":\"d8\",\"method\":\"camera.start\",\"camera_index\":1,"
        "\"stable_key\":\"camera-b-key\"}");
    expectDevice(contains(startAgain, "\"reopened\":false") && untouched() &&
                     deviceCamera.activeCameraStableKey() == "camera-b-key",
                 "camera.start of the camera on air reopened a camera after a reorder");
    // camera.start and camera.select of an open standby by stable key: only
    // the program moves.
    const std::string startStandby = rpc(
        "{\"id\":\"d9\",\"method\":\"camera.start\",\"camera_index\":0,"
        "\"stable_key\":\"camera-a-key\"}");
    expectDevice(contains(startStandby, "\"ok\":true") &&
                     contains(startStandby, "\"camera_index\":2") &&
                     deviceCamera.activeCameraStableKey() == "camera-a-key" && untouched(),
                 "camera.start of an open standby after a reorder opened or closed a session "
                 "or took another device");
    const std::string selectStandby = rpc(
        "{\"id\":\"d10\",\"method\":\"camera.select\",\"camera_index\":2,"
        "\"stable_key\":\"camera-c-key\"}");
    expectDevice(contains(selectStandby, "\"ok\":true") &&
                     deviceCamera.activeCameraStableKey() == "camera-c-key" && untouched(),
                 "camera.select of an open standby after a reorder opened or closed a session "
                 "or took another device");

    // The set sent again as it was first sent (the bridge's replay, a page
    // with its old list): old indices, the same stable keys. Nothing opens,
    // nothing closes, the program stays.
    const std::string replayed = rpc(openAll);
    expectDevice(contains(replayed, "\"ok\":true") && untouched() &&
                     deviceCamera.activeCameraStableKey() == "camera-c-key" &&
                     contains(replayed, "\"program_index\":0") &&
                     contains(replayed, "\"open\":[0,1,2]"),
                 "a replayed camera.open_set after a reorder opened, closed or moved a camera");
  }

  // Picture-in-picture names its camera by stable key; the index stays
  // accepted (-1 is off), and the answer says whether the camera is open.
  {
    SyntheticCameraSource deviceCamera(threeCameras());
    DirectRpc rpc(deviceCamera, landscapeOptions);
    (void)rpc(openBoth);  // A (program) and B open, C listed
    const auto pipState = [&rpc] {
      const std::string state = rpc("{\"id\":\"p0\",\"method\":\"state.get\"}");
      return std::make_pair(extractIntField(state, "pip_camera_index", -1),
                            extractStringField(state, "pip_camera_stable_key"));
    };
    expectDevice(contains(rpc("{\"id\":\"p1\",\"method\":\"state.get\"}"),
                          "\"pip_camera_stable_key\":null"),
                 "state.get does not report pip_camera_stable_key (null while off)");
    const std::string byKey = rpc(
        "{\"id\":\"p2\",\"method\":\"camera.pip_set\",\"camera_index\":1,"
        "\"stable_key\":\"camera-b-key\"}");
    expectDevice(contains(byKey, "\"ok\":true") && contains(byKey, "\"pip_index\":1") &&
                     contains(byKey, "\"pip_stable_key\":\"camera-b-key\"") &&
                     contains(byKey, "\"pip_open\":true"),
                 "camera.pip_set by stable key did not answer with the device and that it is open");
    expectDevice(pipState() == std::make_pair(1, std::string("camera-b-key")),
                 "state.get does not report the PiP camera by index and stable key");
    // The list changes order: the PiP camera is the same device, its index
    // the one of the newest list.
    deviceCamera.setDeviceOrder({"camera-b-key", "camera-c-key", "camera-a-key"});
    (void)rpc("{\"id\":\"p3\",\"method\":\"camera.list\"}");
    expectDevice(pipState() == std::make_pair(0, std::string("camera-b-key")),
                 "the PiP camera changed its device, or kept its old index, after a reorder");
    // A stale index beside the key: the key wins.
    const std::string staleIndex = rpc(
        "{\"id\":\"p4\",\"method\":\"camera.pip_set\",\"camera_index\":0,"
        "\"stable_key\":\"camera-a-key\"}");
    expectDevice(contains(staleIndex, "\"pip_index\":2") &&
                     pipState() == std::make_pair(2, std::string("camera-a-key")),
                 "camera.pip_set with a stale index and a stable key took the device at the index");
    // An unknown key is refused and changes nothing.
    const std::string unknownKey = rpc(
        "{\"id\":\"p5\",\"method\":\"camera.pip_set\",\"camera_index\":0,"
        "\"stable_key\":\"missing-key\"}");
    expectDevice(contains(unknownKey, "\"code\":\"camera_pip_set_failed\"") &&
                     pipState() == std::make_pair(2, std::string("camera-a-key")),
                 "camera.pip_set with an unknown stable key was not refused");
    // A listed camera that is not open: accepted, and the answer says so.
    const std::string notOpen = rpc(
        "{\"id\":\"p6\",\"method\":\"camera.pip_set\",\"stable_key\":\"camera-c-key\"}");
    expectDevice(contains(notOpen, "\"ok\":true") && contains(notOpen, "\"pip_index\":1") &&
                     contains(notOpen, "\"pip_open\":false"),
                 "camera.pip_set of a camera that is not open did not say so");
    // By index only (an older web app, a Stream Deck key): the open camera
    // at that position of the current list, held by its device from then on.
    const std::string byIndex =
        rpc("{\"id\":\"p7\",\"method\":\"camera.pip_set\",\"camera_index\":0}");
    expectDevice(contains(byIndex, "\"ok\":true") && contains(byIndex, "\"pip_index\":0") &&
                     pipState() == std::make_pair(0, std::string("camera-b-key")),
                 "camera.pip_set by index did not take the open camera at that position");
    const std::string off =
        rpc("{\"id\":\"p8\",\"method\":\"camera.pip_set\",\"camera_index\":-1}");
    const std::string offState = rpc("{\"id\":\"p9\",\"method\":\"state.get\"}");
    expectDevice(off.find("\"ok\":true,\"pip_index\":-1") != std::string::npos &&
                     contains(offState, "\"pip_camera_index\":null") &&
                     contains(offState, "\"pip_camera_stable_key\":null"),
                 "camera.pip_set -1 did not turn picture-in-picture off");
  }
  if (deviceFailures > 0) {
    std::exit(1);
  }

  // Pinned (S-KEYER-2, S-KEYER-5, CTRL-5; cluster "Close-before-open on any
  // size/fps re-plan"); inverted by the fix package: keyer.configure and
  // camera.rotation.set close the running program camera and open it again.
  {
    SyntheticCameraSource pinCamera(twoCameras(std::vector<uint32_t>{30u}));
    DirectRpc rpc(pinCamera, uhdPortraitOptions);
    (void)rpc("{\"id\":\"s11\",\"method\":\"camera.start\",\"camera_index\":0}");
    const auto closesOfA = [&pinCamera] {
      return sessions(pinCamera.counters().closes, "camera-a-key");
    };
    const auto opensOfA = [&pinCamera] {
      return sessions(pinCamera.counters().opens, "camera-a-key");
    };
    // Rotation of the program camera: 4K upright -> 1080p turned -> 4K.
    const std::string turned = rpc(
        "{\"id\":\"s12\",\"method\":\"camera.rotation.set\",\"stable_key\":\"camera-a-key\","
        "\"rotation\":90}");
    if (!contains(turned, "\"reopened\":true") || closesOfA() != 1 || opensOfA() != 2) {
      fail("pin S-KEYER-5: camera.rotation.set did not reopen the camera "
           "(the fix package inverts this check)");
    }
    (void)rpc("{\"id\":\"s13\",\"method\":\"camera.rotation.set\",\"stable_key\":\"camera-a-key\","
              "\"rotation\":0}");
    // Keying on the 4K camera: 1080p.
    const std::string keyed =
        rpc("{\"id\":\"s14\",\"method\":\"keyer.configure\",\"enabled\":true}");
    if (!contains(keyed, "\"camera_reopened\":true") || closesOfA() != 3 || opensOfA() != 4) {
      fail("pin S-KEYER-2: keyer.configure did not reopen the camera "
           "(the fix package inverts this check)");
    }
  }

  // Wake and unlock (CTRL-V1, MGR-2, MAC-V4, CTRL-4; cluster "Resume/unlock
  // hook sends camera.reopen"; inverts the pin of the test-camera package):
  // camera.wake touches no camera, also not one whose plan changed since it
  // was opened, and only arms the stall watch's grace. camera.reopen is gone.
  {
    SyntheticCameraSource pinCamera(twoCameras(std::vector<uint32_t>{30u}));
    DirectRpc rpc(pinCamera, uhdPortraitOptions);
    (void)rpc("{\"id\":\"s15\",\"method\":\"camera.start\",\"camera_index\":0}");
    // Keying on lowers the camera to 1080p, keying off leaves it there.
    (void)rpc("{\"id\":\"s16\",\"method\":\"keyer.configure\",\"enabled\":true}");
    (void)rpc("{\"id\":\"s17\",\"method\":\"keyer.configure\",\"enabled\":false}");
    const auto before = pinCamera.counters();
    const auto calledAt = std::chrono::steady_clock::now();
    const std::string woke = rpc("{\"id\":\"s18\",\"method\":\"camera.wake\"}");
    const auto after = pinCamera.counters();
    if (!contains(woke, "\"ok\":true") || !contains(woke, "\"grace_ms\":3000") ||
        after.reopenCalls != before.reopenCalls || after.startCalls != before.startCalls ||
        after.startSetCalls != before.startSetCalls ||
        after.recoverCalls != before.recoverCalls || after.listCalls != before.listCalls ||
        sessions(after.opens, "camera-a-key") != sessions(before.opens, "camera-a-key") ||
        sessions(after.closes, "camera-a-key") != sessions(before.closes, "camera-a-key")) {
      fail("camera.wake touched the camera");
    }
    {
      std::lock_guard<std::mutex> lock(rpc.state().mutex);
      if (rpc.state().cameraStallGraceUntil < calledAt + std::chrono::milliseconds(2900)) {
        fail("camera.wake did not arm the stall grace");
      }
    }
    if (!contains(rpc("{\"id\":\"s19\",\"method\":\"camera.reopen\"}"),
                  "\"code\":\"unknown_method\"")) {
      fail("camera.reopen still exists");
    }
  }

  // camera.start restarts a stalled program camera (the program loop's
  // flag, kept until a frame comes). A camera.start right after that
  // restart, before the new session's first frame, does not restart it
  // again, nor does one while the loop reports the session's startup grace;
  // one stall window later, without the grace, it does.
  {
    SyntheticCameraSource stallCamera(twoCameras());
    DirectRpc rpc(stallCamera, landscapeOptions);
    setDelivering(stallCamera, "camera-a-key", false);
    const std::string start =
        "{\"id\":\"s20\",\"method\":\"camera.start\",\"stable_key\":\"camera-a-key\"}";
    (void)rpc(start);
    const auto opensOfA = [&stallCamera] {
      return sessions(stallCamera.counters().opens, "camera-a-key");
    };
    // The loop's flag, and an open older than one stall window.
    const auto stalledSince = [&rpc](std::chrono::milliseconds openedAgo) {
      std::lock_guard<std::mutex> lock(rpc.state().mutex);
      rpc.state().cameraStalled = true;
      rpc.state().programCameraOpenedAt = std::chrono::steady_clock::now() - openedAgo;
    };
    const int opensBefore = opensOfA();
    stalledSince(std::chrono::milliseconds(2000));
    const std::string restarted = rpc(start);
    const std::string repeated = rpc(start);
    if (!contains(restarted, "\"reopened\":true") || !contains(repeated, "\"reopened\":false") ||
        opensOfA() != opensBefore + 1) {
      std::cerr << restarted << "\n" << repeated << std::endl;
      fail("a camera.start right after the restart of a stalled camera restarted it again");
    }
    // While the loop reports the program session's startup grace (macOS; also
    // a session a reopen opened, which stamps no control open), the flag of
    // the stall before it does not restart it either.
    stalledSince(std::chrono::milliseconds(20000));
    {
      std::lock_guard<std::mutex> lock(rpc.state().mutex);
      rpc.state().programCameraStarting = true;
    }
    if (!contains(rpc(start), "\"reopened\":false") || opensOfA() != opensBefore + 1) {
      fail("a camera.start restarted a stalled program camera in its startup grace");
    }
    {
      std::lock_guard<std::mutex> lock(rpc.state().mutex);
      rpc.state().programCameraStarting = false;
    }
    stalledSince(std::chrono::milliseconds(1500));
    if (!contains(rpc(start), "\"reopened\":true") || opensOfA() != opensBefore + 2) {
      fail("a camera still stalled one window after its restart was not restarted");
    }
  }

  // camera.open_set stamps the open time only when it opened the program
  // camera. An additive set that keeps the running program session leaves
  // it, so a camera.start of the stalled program camera right after the set
  // still restarts it.
  {
    SyntheticCameraSource setCamera(twoCameras());
    DirectRpc rpc(setCamera, landscapeOptions);
    setDelivering(setCamera, "camera-a-key", false);
    const auto openedAt = [&rpc] {
      std::lock_guard<std::mutex> lock(rpc.state().mutex);
      return rpc.state().programCameraOpenedAt;
    };
    const auto opensOfA = [&setCamera] {
      return sessions(setCamera.counters().opens, "camera-a-key");
    };
    const auto beforeFirstSet = std::chrono::steady_clock::now();
    (void)rpc("{\"id\":\"s21\",\"method\":\"camera.open_set\",\"camera_indices\":[0]}");
    if (opensOfA() != 1 || openedAt() < beforeFirstSet) {
      fail("a camera.open_set that opened the program camera did not stamp its open time");
    }
    const auto stalledAt = std::chrono::steady_clock::now() - std::chrono::milliseconds(2000);
    {
      std::lock_guard<std::mutex> lock(rpc.state().mutex);
      rpc.state().cameraStalled = true;
      rpc.state().programCameraOpenedAt = stalledAt;
    }
    const std::string added =
        rpc("{\"id\":\"s22\",\"method\":\"camera.open_set\",\"camera_indices\":[0,1]}");
    if (!contains(added, "\"ok\":true") || opensOfA() != 1 || openedAt() != stalledAt) {
      std::cerr << added << std::endl;
      fail("an additive camera.open_set stamped the open time of the program camera it kept");
    }
    const std::string restarted =
        rpc("{\"id\":\"s23\",\"method\":\"camera.start\",\"stable_key\":\"camera-a-key\"}");
    if (!contains(restarted, "\"reopened\":true") || opensOfA() != 2) {
      std::cerr << restarted << std::endl;
      fail("a camera.start of the stalled program camera right after an additive "
           "camera.open_set did not restart it");
    }
  }

  // The operator backs out of a pending warm switch by choosing the camera
  // still on air: camera.select or camera.start of it opens nothing and ends
  // the switch (camera_program_switch_cancelled), so the slow camera's first
  // frame later does not cut the program to it.
  for (const char *backOut :
       {"{\"id\":\"s24\",\"method\":\"camera.select\",\"stable_key\":\"camera-a-key\"}",
        "{\"id\":\"s25\",\"method\":\"camera.start\",\"stable_key\":\"camera-a-key\"}"}) {
    std::atomic<int64_t> switchMs{3'000'000};
    SyntheticCameraSource switchCamera(twoCameras(), [&switchMs] {
      return std::chrono::steady_clock::time_point{} +
             std::chrono::milliseconds(switchMs.load());
    });
    DirectRpc rpc(switchCamera, landscapeOptions);
    (void)rpc("{\"id\":\"s26\",\"method\":\"camera.start\",\"stable_key\":\"camera-a-key\"}");
    setDelivering(switchCamera, "camera-b-key", false);
    const std::string pending =
        rpc("{\"id\":\"s27\",\"method\":\"camera.select\",\"stable_key\":\"camera-b-key\"}");
    if (!contains(pending, "\"switch_pending\":true") ||
        switchCamera.pendingProgramCameraIndex() != 1) {
      std::cerr << pending << std::endl;
      fail("a select of a camera without a frame did not leave a pending switch");
    }
    const uint64_t eventsBefore = broadify::helper::latestHelperEventSeq();
    const auto startsBefore = switchCamera.counters().startCalls;
    const std::string backedOut = rpc(backOut);
    int cancelEvents = 0;
    for (const auto &event : broadify::helper::recentHelperEvents(eventsBefore)) {
      cancelEvents += contains(event.line, "\"type\":\"camera_program_switch_cancelled\"") ? 1 : 0;
    }
    if (!contains(backedOut, "\"ok\":true") || contains(backedOut, "switch_pending") ||
        switchCamera.counters().startCalls != startsBefore ||
        switchCamera.pendingProgramCameraIndex() != -1 || cancelEvents != 1) {
      std::cerr << backOut << "\n" << backedOut << std::endl;
      fail("choosing the camera on air did not end the pending switch");
    }
    switchMs += 1000;
    setDelivering(switchCamera, "camera-b-key", true);
    switchMs += 100;
    const std::string after = rpc("{\"id\":\"s28\",\"method\":\"state.get\"}");
    if (switchCamera.activeCameraIndex() != 0 ||
        !contains(after, "\"active_camera_stable_key\":\"camera-a-key\"")) {
      std::cerr << backOut << std::endl;
      fail("the first frame of a camera the operator backed out of moved the program");
    }
  }

  // A pending switch to a camera that never delivers ends at its deadline
  // without a frame (camera_first_frame_timeout), also with nothing to
  // reopen it (no program loop here, as with stall recovery off). Choosing
  // the camera again then opens it again instead of answering
  // switch_pending for good. Pinned on the test camera; the macOS backend
  // follows the same rule (warmSwitchExpired) and is only built.
  {
    std::atomic<int64_t> expiryMs{3'500'000};
    SyntheticCameraSource expiryCamera(twoCameras(), [&expiryMs] {
      return std::chrono::steady_clock::time_point{} +
             std::chrono::milliseconds(expiryMs.load());
    });
    DirectRpc rpc(expiryCamera, landscapeOptions);
    const std::string selectB =
        "{\"id\":\"s28a\",\"method\":\"camera.select\",\"stable_key\":\"camera-b-key\"}";
    (void)rpc("{\"id\":\"s28b\",\"method\":\"camera.start\",\"stable_key\":\"camera-a-key\"}");
    setDelivering(expiryCamera, "camera-b-key", false);
    if (!contains(rpc(selectB), "\"switch_pending\":true")) {
      fail("a select of a camera without a frame did not leave a pending switch");
    }
    const int opensOfB = sessions(expiryCamera.counters().opens, "camera-b-key");
    const uint64_t eventsBefore = broadify::helper::latestHelperEventSeq();
    expiryMs += 16'000;
    if (expiryCamera.pendingProgramCameraIndex() != -1) {
      fail("a pending switch to a camera that never delivers outlived its deadline");
    }
    int timeouts = 0;
    for (const auto &event : broadify::helper::recentHelperEvents(eventsBefore)) {
      timeouts += contains(event.line, "\"type\":\"camera_first_frame_timeout\"") ? 1 : 0;
    }
    const std::string again = rpc(selectB);
    if (timeouts != 1 || !contains(again, "\"opened\":true") ||
        sessions(expiryCamera.counters().opens, "camera-b-key") != opensOfB + 1 ||
        expiryCamera.activeCameraIndex() != 0) {
      std::cerr << again << std::endl;
      fail("a camera whose switch ended at its deadline was not opened again on the next select");
    }
  }

  // A pending warm switch keeps the capture plan of the camera on air (and
  // its open time): the reopen size, keying, rotation and recapture decide
  // on it. The plan of the awaited camera becomes the program plan when
  // that camera takes the program (the program loop settles it each tick),
  // and goes when the switch is given up or cancelled. Here the plans
  // differ: portrait program, camera A upright with 4K at the program rate
  // (3840x2160), camera B without (1920x1080).
  {
    std::atomic<int64_t> planMs{4'000'000};
    SyntheticCameraSource planCamera(
        {testCamera("camera-a-key", "Camera A", std::vector<uint32_t>{30u}),
         testCamera("camera-b-key", "Camera B")},
        [&planMs] {
          return std::chrono::steady_clock::time_point{} +
                 std::chrono::milliseconds(planMs.load());
        });
    DirectRpc rpc(planCamera, uhdPortraitOptions);
    const std::string selectA =
        "{\"id\":\"s29\",\"method\":\"camera.select\",\"stable_key\":\"camera-a-key\"}";
    const std::string selectB =
        "{\"id\":\"s30\",\"method\":\"camera.select\",\"stable_key\":\"camera-b-key\"}";
    // What the program loop does on each tick.
    const auto loopTick = [&rpc, &planCamera] {
      std::lock_guard<std::mutex> lock(rpc.state().mutex);
      const int pendingIndex = planCamera.pendingProgramCameraIndex();
      broadify::meeting::settlePendingProgramCameraPlanLocked(
          rpc.state(), planCamera.activeCameraIndex(), pendingIndex);
    };
    const auto planWidth = [&rpc] {
      std::lock_guard<std::mutex> lock(rpc.state().mutex);
      return rpc.state().programCameraPlan.width;
    };
    const auto openedAt = [&rpc] {
      std::lock_guard<std::mutex> lock(rpc.state().mutex);
      return rpc.state().programCameraOpenedAt;
    };
    const auto pendingPlan = [&rpc] {
      std::lock_guard<std::mutex> lock(rpc.state().mutex);
      return rpc.state().pendingProgramCameraPlan.has_value();
    };
    (void)rpc("{\"id\":\"s31\",\"method\":\"camera.start\",\"stable_key\":\"camera-a-key\"}");
    const auto openedAtA = openedAt();
    if (planWidth() != 3840u) {
      fail("the 4K camera was not planned at 3840x2160");
    }
    setDelivering(planCamera, "camera-b-key", false);
    const std::string pending = rpc(selectB);
    loopTick();
    if (!contains(pending, "\"switch_pending\":true") || planWidth() != 3840u ||
        openedAt() != openedAtA || !pendingPlan()) {
      std::cerr << pending << std::endl;
      fail("a pending warm switch took the plan or open time of the camera it waits for");
    }
    // Given up at the end of B's grace: the plan of A stays.
    planMs += 16'000;
    loopTick();
    if (planCamera.pendingProgramCameraIndex() != -1 || planWidth() != 3840u || pendingPlan()) {
      fail("a given-up warm switch left the plan of the camera it waited for");
    }
    // Cancelled by the choice of A: the plan of A stays, at once.
    (void)rpc(selectB);
    (void)rpc(selectA);
    if (planCamera.pendingProgramCameraIndex() != -1 || planWidth() != 3840u || pendingPlan()) {
      fail("a cancelled warm switch left the plan of the camera it waited for");
    }
    // Made: B's first frame moves the program, and its plan becomes the
    // program plan.
    if (!contains(rpc(selectB), "\"switch_pending\":true")) {
      fail("the second select of B did not leave a pending switch");
    }
    setDelivering(planCamera, "camera-b-key", true);
    planMs += 100;
    loopTick();
    if (planCamera.activeCameraIndex() != 1 || planWidth() != 1920u || pendingPlan()) {
      fail("a warm switch that was made did not take the plan of its camera");
    }
  }

  // An auto-director cut to an open camera C ends the pending switch beside
  // the select of B: B is open, C is on air. The answer is ok (no failure, no
  // pending switch), and the plan of B (4K, an upright camera with 4K at the
  // program rate) does not become the program plan of C.
  {
    CutAfterStartCamera cutCamera(
        {testCamera("camera-a-key", "Camera A"),
         testCamera("camera-b-key", "Camera B", std::vector<uint32_t>{30u}),
         testCamera("camera-c-key", "Camera C")});
    DirectRpc rpc(cutCamera, uhdPortraitOptions);
    const auto planWidth = [&rpc] {
      std::lock_guard<std::mutex> lock(rpc.state().mutex);
      return rpc.state().programCameraPlan.width;
    };
    const auto pendingPlan = [&rpc] {
      std::lock_guard<std::mutex> lock(rpc.state().mutex);
      return rpc.state().pendingProgramCameraPlan.has_value();
    };
    (void)rpc("{\"id\":\"s32a\",\"method\":\"camera.open_set\",\"camera_indices\":[0,2],"
              "\"camera_stable_keys\":[\"camera-a-key\",\"camera-c-key\"]}");
    if (cutCamera.activeCameraIndex() != 0 || planWidth() != 1920u) {
      fail("the set of A and C was not opened at 1080p with A on air");
    }
    setDelivering(cutCamera, "camera-b-key", false);
    cutCamera.cutTo.store(2);
    const std::string selected =
        rpc("{\"id\":\"s32b\",\"method\":\"camera.select\",\"stable_key\":\"camera-b-key\"}");
    if (!contains(selected, "\"ok\":true") || !contains(selected, "\"camera_index\":2") ||
        contains(selected, "switch_pending") || cutCamera.activeCameraIndex() != 2 ||
        planWidth() != 1920u || pendingPlan()) {
      std::cerr << selected << std::endl;
      fail("a cut beside a warm switch recorded the plan of the awaited camera for the camera on air");
    }
  }

  // Keying is turned on while a pending switch waits for a camera planned in
  // 4K (ADR-0010: 4K only without keying). Portrait program, A (1080p) on
  // air, B upright with 4K at the program rate (3840x2160) awaited. The
  // re-plan opens B at 1080p and, like every re-plan, ends the switch; B's
  // first frame then leaves A on air, and no camera runs keyed above 1080
  // lines. Before, keyer.configure looked at A's plan only and B came on air
  // keyed in 4K.
  {
    std::atomic<int64_t> keyMs{6'000'000};
    SyntheticCameraSource keyCamera(
        {testCamera("camera-a-key", "Camera A"),
         testCamera("camera-b-key", "Camera B", std::vector<uint32_t>{30u})},
        [&keyMs] {
          return std::chrono::steady_clock::time_point{} +
                 std::chrono::milliseconds(keyMs.load());
        });
    DirectRpc rpc(keyCamera, uhdPortraitOptions);
    // What the program loop does on each tick.
    const auto loopTick = [&rpc, &keyCamera] {
      std::lock_guard<std::mutex> lock(rpc.state().mutex);
      const int pendingIndex = keyCamera.pendingProgramCameraIndex();
      broadify::meeting::settlePendingProgramCameraPlanLocked(
          rpc.state(), keyCamera.activeCameraIndex(), pendingIndex);
    };
    const auto planHeight = [&rpc] {
      std::lock_guard<std::mutex> lock(rpc.state().mutex);
      return rpc.state().programCameraPlan.height;
    };
    (void)rpc("{\"id\":\"s32c\",\"method\":\"camera.start\",\"stable_key\":\"camera-a-key\"}");
    setDelivering(keyCamera, "camera-b-key", false);
    const std::string pending =
        rpc("{\"id\":\"s32d\",\"method\":\"camera.select\",\"stable_key\":\"camera-b-key\"}");
    if (!contains(pending, "\"switch_pending\":true") || keyCamera.counters().lastOpenWidth != 3840u ||
        planHeight() != 1080u) {
      std::cerr << pending << std::endl;
      fail("the switch to the 4K camera B did not wait beside the 1080p camera A");
    }
    const int opensOfB = sessions(keyCamera.counters().opens, "camera-b-key");
    const uint64_t eventsBefore = broadify::helper::latestHelperEventSeq();
    const std::string keyed =
        rpc("{\"id\":\"s32e\",\"method\":\"keyer.configure\",\"enabled\":true}");
    int cancelEvents = 0;
    for (const auto &event : broadify::helper::recentHelperEvents(eventsBefore)) {
      cancelEvents += contains(event.line, "\"type\":\"camera_program_switch_cancelled\"") ? 1 : 0;
    }
    setDelivering(keyCamera, "camera-b-key", true);
    keyMs += 100;
    loopTick();
    const std::optional<CameraCaptureFormat> format = keyCamera.programCaptureFormat();
    bool keyerEnabled = false;
    {
      std::lock_guard<std::mutex> lock(rpc.state().mutex);
      keyerEnabled = rpc.state().keyerEnabled;
    }
    if (!contains(keyed, "\"camera_reopened\":true") || !keyerEnabled ||
        sessions(keyCamera.counters().opens, "camera-b-key") != opensOfB + 1 ||
        keyCamera.counters().lastOpenWidth != 1920u || cancelEvents != 1 ||
        keyCamera.activeCameraIndex() != 0 || planHeight() > 1080u || !format ||
        std::min(format->width, format->height) > 1080u) {
      std::cerr << keyed << std::endl;
      fail("keying turned on during a switch to a 4K camera let that camera on air keyed in 4K");
    }
  }

  // The program camera's session is gone (its reopen could not open it):
  // camera.start of it opens it again as the program at once, also when its
  // first frame comes late. The answer names no pending switch, and no
  // camera_first_frame_timeout follows.
  {
    std::atomic<int64_t> goneMs{5'000'000};
    SyntheticCameraSource goneCamera(twoCameras(), [&goneMs] {
      return std::chrono::steady_clock::time_point{} +
             std::chrono::milliseconds(goneMs.load());
    });
    DirectRpc rpc(goneCamera, landscapeOptions);
    (void)rpc("{\"id\":\"s32\",\"method\":\"camera.start\",\"stable_key\":\"camera-a-key\"}");
    if (!goneCamera.updateDevice("camera-a-key", [](SyntheticCameraDevice &device) {
          device.openFails = true;
        }) ||
        goneCamera.recoverCamera(0, 1280, 720, 30) || !goneCamera.activeCameraSet().empty()) {
      fail("the test camera kept the session of a camera whose reopen failed");
    }
    (void)goneCamera.updateDevice("camera-a-key", [](SyntheticCameraDevice &device) {
      device.openFails = false;
      device.firstFrameDelay = std::chrono::milliseconds(20'000);
    });
    const uint64_t eventsBefore = broadify::helper::latestHelperEventSeq();
    const std::string restarted =
        rpc("{\"id\":\"s33\",\"method\":\"camera.start\",\"stable_key\":\"camera-a-key\"}");
    goneMs += 25'000;
    int timeouts = 0;
    for (const auto &event : broadify::helper::recentHelperEvents(eventsBefore)) {
      timeouts += contains(event.line, "\"type\":\"camera_first_frame_timeout\"") ? 1 : 0;
    }
    if (!contains(restarted, "\"reopened\":true") || contains(restarted, "switch_pending") ||
        goneCamera.activeCameraIndex() != 0 || timeouts != 0) {
      std::cerr << restarted << std::endl;
      fail("a camera.start of the program camera without a session left a pending switch");
    }
  }

  testOpensBesideControl();

  std::cout << "control_server_test passed" << std::endl;
  return 0;
}
