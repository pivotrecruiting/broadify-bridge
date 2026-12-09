// The real ProgramStream worker end to end: a libdatachannel "browser" in this
// process offers a recvonly video section, program frames are published into
// PreviewFrameStore the way the frame pipeline does, and the receiver sees RTP.
// Covers what the RPC test with the stub cannot: consumer registration, the
// frame hand-over, encoder set-up from the frame geometry, the picked encoder
// in the event and the status, reconfiguration on a program format change
// (1920x1080 -> 1080x1920) and on a profile change, the wait on a cleared
// store, idle without viewers, stop and restart.
//
// Built twice from this file:
//   program_stream_loopback_test       the platform's frame converter and its
//       hardware encoder (macOS: VideoToolbox, Windows: Media Foundation). On
//       a machine without a hardware H.264 encoder the stream must report
//       `encoder_unavailable` and encode nothing: there is no software path.
//   program_stream_nv12_loopback_test  the NV12 converter (the Windows one,
//       pure C++) on top of an encoder defined in this test
//       (PROGRAM_STREAM_TEST_ENCODER). Runs on every platform without
//       hardware: the frames must arrive as frame-size NV12 with the right
//       pixels, no encoder call may happen while the PreviewFrameStore lock is
//       held, a frame the encoder refuses is counted as dropped, an encoder
//       that keeps refusing (or reports itself broken) is torn down and set up
//       again with the keyframe request kept (`encoder_restarts`), and a failed
//       encoder set-up must not be repeated with every frame but must not
//       hold back another target, nor anything after a set-up that worked.
#include "live/program_stream.h"

#include "encode_failure_policy.h"  // the PGM helper's rebuild decision the worker shares
#include "encoder_retry_backoff.h"  // the PGM helper's back-off the worker paces failed set-ups with
#include "helper_common/helper_event_log.h"
#include "live_stream/bitrate_ladder.h"
#include "live_stream/video_encoder.h"
#include "preview/preview_frame_store.h"
#include "state/meeting_state.h"

#include <rtc/rtc.hpp>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <functional>
#include <future>
#include <iostream>
#include <memory>
#include <mutex>
#include <random>
#include <string>
#include <thread>
#include <utility>
#include <vector>

// Process CPU time, for the check that an idle worker does not spin.
#if defined(_WIN32)
#include <windows.h>
#else
#include <sys/resource.h>
#endif

using namespace broadify::live;
using broadify::meeting::MeetingState;
using broadify::meeting::PreviewFrameStore;
using broadify::meeting::ProgramStream;
using broadify::meeting::ProgramStreamConfig;

#if defined(PROGRAM_STREAM_TEST_ENCODER)
#define TEST_NAME "program_stream_nv12_loopback_test"
#else
#define TEST_NAME "program_stream_loopback_test"
#endif

namespace {

// CPU time of the process as a share of the wall time while the worker has nothing to take. The
// measurements behind the limit are in program_stream_idle_test.cpp: an idle process stays far below
// it however loaded the machine is, a spinning worker far above.
constexpr double kMaxIdleCpuShare = 0.05;

[[noreturn]] void fail(const std::string &message) {
  std::cerr << TEST_NAME " failed: " << message << std::endl;
  // No unwinding: worker, encoder and libdatachannel threads are still running.
  std::_Exit(1);
}

bool waitFor(const std::function<bool()> &condition, int timeoutMs) {
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
  while (!condition()) {
    if (std::chrono::steady_clock::now() > deadline) {
      return false;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
  }
  return true;
}

bool contains(const std::string &haystack, const std::string &needle) { return haystack.find(needle) != std::string::npos; }

/** Unsigned number behind `"key":` in a flat JSON object; fails the test when the key is missing. */
uint64_t numberField(const std::string &json, const std::string &key) {
  const std::string marker = "\"" + key + "\":";
  const size_t at = json.find(marker);
  if (at == std::string::npos) {
    fail("no \"" + key + "\" in " + json);
  }
  return std::strtoull(json.c_str() + at + marker.size(), nullptr, 10);
}

// Left half red, right half blue: two flat areas whose NV12 values are known.
std::vector<uint8_t> makeProgramFrame(uint32_t width, uint32_t height) {
  std::vector<uint8_t> rgba(static_cast<size_t>(width) * height * 4);
  for (uint32_t y = 0; y < height; ++y) {
    for (uint32_t x = 0; x < width; ++x) {
      uint8_t *px = rgba.data() + (static_cast<size_t>(y) * width + x) * 4;
      const bool left = x < width / 2;
      px[0] = left ? 255 : 0;
      px[1] = 0;
      px[2] = left ? 0 : 255;
      px[3] = 255;
    }
  }
  return rgba;
}

/** Publishes one program frame every 33 ms, like the frame pipeline while a preview consumer is registered. */
class FramePublisher {
 public:
  explicit FramePublisher(PreviewFrameStore &store) : store_(store) {}
  ~FramePublisher() { stop(); }

  void start(uint32_t width, uint32_t height) {
    stop();
    {
      std::lock_guard<std::mutex> lock(mutex_);
      width_ = width;
      height_ = height;
      rgba_ = makeProgramFrame(width, height);
    }
    resume();
  }

  /** Publishes the frame it had again, after stop(). */
  void resume() {
    stop();
    running_.store(true);
    thread_ = std::thread([this] {
      while (running_.load()) {
        {
          std::lock_guard<std::mutex> lock(mutex_);
          store_.publish(width_, height_, rgba_.data(), rgba_.size());
        }
        published_.fetch_add(1);
        std::this_thread::sleep_for(std::chrono::milliseconds(33));
      }
    });
  }

  void stop() {
    running_.store(false);
    if (thread_.joinable()) {
      thread_.join();
    }
  }

  uint64_t published() const { return published_.load(); }

 private:
  PreviewFrameStore &store_;
  std::mutex mutex_;
  uint32_t width_ = 0;
  uint32_t height_ = 0;
  std::vector<uint8_t> rgba_;
  std::atomic<bool> running_{false};
  std::atomic<uint64_t> published_{0};
  std::thread thread_;
};

/**
 * Rewrites the ICE candidates of an SDP to one host candidate on the loopback
 * address with the same port. Both PeerConnections bind their socket to every
 * local address, so the checks then run over the loopback interface. On the
 * host's own LAN addresses, datagrams between two sockets of one process are
 * dropped by local packet filters on some machines (application firewall,
 * VPN clients), which has nothing to do with the stream under test.
 */
std::string signalLoopbackCandidate(const std::string &sdp) {
  std::string out;
  bool written = false;
  size_t pos = 0;
  while (pos < sdp.size()) {
    size_t end = sdp.find('\n', pos);
    end = end == std::string::npos ? sdp.size() : end + 1;
    const std::string line = sdp.substr(pos, end - pos);
    pos = end;
    if (line.rfind("a=candidate:", 0) != 0) {
      out += line;
      continue;
    }
    // a=candidate:<foundation> <component> <transport> <priority> <address> <port> typ host
    size_t address = 0;
    for (int field = 0; field < 4 && address != std::string::npos; ++field) {
      address = line.find(' ', address);
      address = address == std::string::npos ? address : address + 1;
    }
    const size_t addressEnd = address == std::string::npos ? address : line.find(' ', address);
    const bool ipv4 = addressEnd != std::string::npos && line.find('.', address) < addressEnd;
    if (written || !ipv4 || !contains(line, " typ host")) {
      continue;
    }
    out += line.substr(0, address) + "127.0.0.1" + line.substr(addressEnd);
    written = true;
  }
  // No IPv4 host candidate to rewrite: leave the description as it was.
  return written ? out : sdp;
}

/** The receiving side: a PeerConnection with one recvonly H.264 section, as the web app's viewer offers it. */
struct Browser {
  std::string viewerId;
  std::shared_ptr<rtc::PeerConnection> pc;
  std::shared_ptr<rtc::Track> track;
  std::shared_ptr<std::atomic<int>> rtpPackets = std::make_shared<std::atomic<int>>(0);

  std::string offer() {
    rtc::Configuration config;
    pc = std::make_shared<rtc::PeerConnection>(config);
    rtc::Description::Video video("0", rtc::Description::Direction::RecvOnly);
    video.addH264Codec(96, "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f");
    track = pc->addTrack(video);
    auto gathered = std::make_shared<std::promise<void>>();
    auto once = std::make_shared<std::atomic<bool>>(false);
    pc->onGatheringStateChange([gathered, once](rtc::PeerConnection::GatheringState state) {
      if (state == rtc::PeerConnection::GatheringState::Complete && !once->exchange(true)) {
        gathered->set_value();
      }
    });
    auto packets = rtpPackets;
    track->onMessage([packets](rtc::message_variant) { packets->fetch_add(1); });
    pc->setLocalDescription();
    if (gathered->get_future().wait_for(std::chrono::seconds(10)) != std::future_status::ready) {
      fail("browser ICE gathering timeout");
    }
    const auto description = pc->localDescription();
    if (!description) {
      fail("browser has no offer");
    }
    return std::string(*description);
  }

  bool connect(const std::string &answer) {
    pc->setRemoteDescription(rtc::Description(answer, rtc::Description::Type::Answer));
    return waitFor([this] { return pc->state() == rtc::PeerConnection::State::Connected && track->isOpen(); }, 10000);
  }

  void close() {
    if (pc) {
      pc->close();
    }
  }
};

/**
 * One viewer session against the stream. ICE runs over the loopback interface;
 * if that does not connect, one attempt uses the candidates as gathered and a
 * last one the loopback again.
 */
std::unique_ptr<Browser> joinViewer(ProgramStream &stream, const std::string &name, const std::string &profile) {
  for (int attempt = 0; attempt < 3; ++attempt) {
    const bool loopback = attempt != 1;
    auto browser = std::make_unique<Browser>();
    browser->viewerId = name + "-" + std::to_string(attempt + 1);
    const std::string &viewerId = browser->viewerId;
    ViewerOfferRequest request;
    request.viewerId = viewerId;
    request.sdp = loopback ? signalLoopbackCandidate(browser->offer()) : browser->offer();
    request.profile = profile;
    std::string answer;
    try {
      answer = stream.viewerOffer(request);
    } catch (const RpcFailure &failure) {
      fail("viewerOffer refused a valid offer: " + failure.code + " " + failure.message);
    }
    if (!contains(answer, "a=sendonly") || !contains(answer, "H264/90000")) {
      fail("answer is not a sendonly H.264 section");
    }
    if (contains(answer, "opus")) {
      fail("the program stream has no audio: the answer must not offer Opus");
    }
    if (browser->connect(loopback ? signalLoopbackCandidate(answer) : answer)) {
      return browser;
    }
    std::cerr << TEST_NAME ": viewer " << viewerId << " did not connect (attempt " << attempt + 1 << ")" << std::endl;
    stream.viewerClose(viewerId);
    browser->close();
  }
  fail("the viewer did not connect");
}

int consumerCount(MeetingState &state) {
  std::lock_guard<std::mutex> lock(state.mutex);
  return state.programStreamClientCount;
}

std::vector<std::string> programStreamEvents(const std::string &path, const std::string &event) {
  std::vector<std::string> events;
  // The path is UTF-8, like the one the event log writes to.
  std::ifstream file(std::filesystem::u8path(path));
  std::string line;
  while (std::getline(file, line)) {
    if (contains(line, "\"type\":\"meeting_program_stream\"") && contains(line, "\"event\":\"" + event + "\"")) {
      events.push_back(line);
    }
  }
  return events;
}

std::vector<std::string> encoderConfiguredEvents(const std::string &path) { return programStreamEvents(path, "encoder_configured"); }
std::vector<std::string> encoderRestartedEvents(const std::string &path) { return programStreamEvents(path, "encoder_restarted"); }

std::string encoderJsonFor(const EncodeTarget &target) {
  return "\"width\":" + std::to_string(target.width) + ",\"height\":" + std::to_string(target.height) + ",\"fps\":" +
         std::to_string(target.fpsNum) + ",\"bitrate_kbps\":" + std::to_string(target.bitrateKbps) + ",\"profile\":\"" +
         target.profileName + "\"";
}

// Which encoder was picked, as the event and the status say it: backend and hardware, then what the
// encoder reports about itself, with the keys of the PGM helper's encoder event.
#if defined(PROGRAM_STREAM_TEST_ENCODER)
// TestEncoder::info() reports what a Windows hardware encoder does.
const char *const kEncoderBackend = "test";
const char *const kEncoderDetail =
    ",\"name\":\"Test \\\"H.264\\\" Encoder MFT\",\"vendor_id\":\"VEN_10DE\",\"vendor\":\"nvidia\","
    "\"settings\":{\"rate_control\":\"cbr\",\"low_latency\":true}";
#elif defined(__APPLE__)
const char *const kEncoderBackend = "videotoolbox";
const char *const kEncoderDetail = "";  // VideoToolbox reports backend and hardware only
#else
const char *const kEncoderBackend = "mediafoundation";
const char *const kEncoderDetail = nullptr;  // name, vendor and settings are the machine's: not pinned here
#endif

/** The `encoder` object of the status for `target`, up to its end where the encoder's own report is known. */
std::string encoderStatusFor(const EncodeTarget &target) {
  const std::string head =
      std::string("\"encoder\":{\"backend\":\"") + kEncoderBackend + "\",\"hardware\":true," + encoderJsonFor(target);
  return kEncoderDetail != nullptr ? head + kEncoderDetail + "}" : head;
}

/** The rest of an encoder_configured event from the target on, up to its end where the encoder's own report is known. */
std::string encoderEventFor(const EncodeTarget &target) {
  const std::string head = encoderJsonFor(target) + ",\"backend\":\"" + kEncoderBackend + "\",\"hardware\":true";
  return kEncoderDetail != nullptr ? head + kEncoderDetail + "}" : head;
}

double processCpuSeconds() {
#if defined(_WIN32)
  FILETIME creation;
  FILETIME exited;
  FILETIME kernel;
  FILETIME user;
  if (!GetProcessTimes(GetCurrentProcess(), &creation, &exited, &kernel, &user)) {
    return 0.0;
  }
  ULARGE_INTEGER kernelTime;
  kernelTime.LowPart = kernel.dwLowDateTime;
  kernelTime.HighPart = kernel.dwHighDateTime;
  ULARGE_INTEGER userTime;
  userTime.LowPart = user.dwLowDateTime;
  userTime.HighPart = user.dwHighDateTime;
  return static_cast<double>(kernelTime.QuadPart + userTime.QuadPart) / 1e7;  // 100 ns units
#else
  rusage usage{};
  getrusage(RUSAGE_SELF, &usage);
  return static_cast<double>(usage.ru_utime.tv_sec + usage.ru_stime.tv_sec) +
         static_cast<double>(usage.ru_utime.tv_usec + usage.ru_stime.tv_usec) / 1e6;
#endif
}

#if defined(PROGRAM_STREAM_TEST_ENCODER)

// --- the encoder of the NV12 build ---------------------------------------------

// The pause the worker keeps before it tries a failed encoder set-up for the same target again.
constexpr long long kRetryMs = static_cast<long long>(broadify::pgm::kEncoderRetryIntervalNs / 1'000'000ULL);

// BT.709 limited range of the two halves of makeProgramFrame().
constexpr uint8_t kRedY = 63, kRedCb = 102, kRedCr = 240;
constexpr uint8_t kBlueY = 32, kBlueCb = 240, kBlueCr = 118;

struct TestEncoderState {
  std::mutex mutex;
  PreviewFrameStore *store = nullptr;
  bool failConfigure = false;
  uint32_t failWidth = 0;  // configure() also fails for a target of this width
  int refuseEncodes = 0;   // encode() returns false for this many frames
  int refusedEncodes = 0;
  bool broken = false;     // the encoder reports itself broken and refuses every frame (until configured again)
  int configureAttempts = 0;
  int failedAttempts = 0;
  std::vector<std::chrono::steady_clock::time_point> attemptTimes;
  std::vector<EncodeTarget> configured;
  std::vector<std::pair<uint32_t, uint32_t>> firstFrameSizes;  // per configured encoder: size of its first frame
  uint64_t frames = 0;
  uint64_t forcedKeyframes = 0;
  uint32_t lastWidth = 0;
  uint32_t lastHeight = 0;
  uint64_t lastCaptureNs = 0;
  int storeLockProbes = 0;
  std::string violation;  // first broken expectation seen on the worker thread
};

TestEncoderState &encoderState() {
  static TestEncoderState state;
  return state;
}

void noteViolation(const std::string &what) {
  TestEncoderState &state = encoderState();
  std::lock_guard<std::mutex> lock(state.mutex);
  if (state.violation.empty()) {
    state.violation = what;
  }
}

// The store's lock is free when another thread gets through one of its accessors in time.
void probeStoreLock(const char *during) {
  PreviewFrameStore *store = nullptr;
  {
    TestEncoderState &state = encoderState();
    std::lock_guard<std::mutex> lock(state.mutex);
    store = state.store;
    ++state.storeLockProbes;
  }
  if (store == nullptr) {
    return;
  }
  auto done = std::make_shared<std::promise<void>>();
  std::future<void> finished = done->get_future();
  std::thread([store, done] {
    (void)store->sequence();
    done->set_value();
  }).detach();
  if (finished.wait_for(std::chrono::seconds(2)) != std::future_status::ready) {
    noteViolation(std::string("the PreviewFrameStore lock is held during ") + during);
  }
}

uint8_t planeByte(const FramePlane &plane, uint32_t x, uint32_t y) { return plane.data[static_cast<size_t>(y) * plane.stride + x]; }

void checkNv12Frame(const CapturedFrame &frame) {
  if (frame.pixelFormat != "nv12" || frame.planeCount != 2 || frame.nativeHandle != nullptr) {
    noteViolation("the frame is not NV12 in two CPU planes");
    return;
  }
  const uint32_t chromaWidth = (frame.width + 1) / 2;
  const uint32_t chromaRows = (frame.height + 1) / 2;
  if (frame.width == 0 || frame.height == 0 || frame.planes[0].data == nullptr || frame.planes[1].data == nullptr ||
      frame.planes[0].stride < frame.width || frame.planes[0].rows != frame.height || frame.planes[1].stride < 2 * chromaWidth ||
      frame.planes[1].rows != chromaRows) {
    noteViolation("NV12 plane geometry does not match the frame size");
    return;
  }
  const uint32_t leftX = frame.width / 4;
  const uint32_t rightX = frame.width - 1 - frame.width / 4;
  const uint32_t midY = frame.height / 2;
  const FramePlane &luma = frame.planes[0];
  const FramePlane &chroma = frame.planes[1];
  const bool red = planeByte(luma, leftX, midY) == kRedY && planeByte(luma, 0, 0) == kRedY &&
                   planeByte(chroma, 2 * (leftX / 2), midY / 2) == kRedCb && planeByte(chroma, 2 * (leftX / 2) + 1, midY / 2) == kRedCr;
  const bool blue = planeByte(luma, rightX, midY) == kBlueY && planeByte(luma, frame.width - 1, frame.height - 1) == kBlueY &&
                    planeByte(chroma, 2 * (rightX / 2), midY / 2) == kBlueCb &&
                    planeByte(chroma, 2 * (rightX / 2) + 1, chromaRows - 1) == kBlueCr;
  if (!red || !blue) {
    noteViolation("NV12 pixels are not the BT.709 limited-range values of the program frame");
  }
}

class TestEncoder final : public VideoEncoder {
 public:
  bool configure(const EncodeTarget &target, std::string &errorCode, std::string &error) override {
    probeStoreLock("VideoEncoder::configure");
    TestEncoderState &state = encoderState();
    std::lock_guard<std::mutex> lock(state.mutex);
    ++state.configureAttempts;
    state.attemptTimes.push_back(std::chrono::steady_clock::now());
    if (state.failConfigure || (state.failWidth != 0 && target.width == state.failWidth)) {
      ++state.failedAttempts;
      errorCode = "encoder_unavailable";
      error = "test encoder: no hardware encoder";
      return false;
    }
    state.configured.push_back(target);
    state.broken = false;  // a new session, like VideoToolbox's configure() clears its invalid-session flag
    configured_ = true;
    first_ = true;
    return true;
  }

  // What a VideoToolbox encoder says after kVTInvalidSessionErr, a Media Foundation one after its session failed.
  bool broken() const override {
    TestEncoderState &state = encoderState();
    std::lock_guard<std::mutex> lock(state.mutex);
    return state.broken;
  }

  bool encode(const CapturedFrame &frame, bool forceKeyframe) override {
    if (!configured_) {
      noteViolation("encode() on an encoder that was never configured");
      return false;
    }
    uint64_t index = 0;
    {
      TestEncoderState &state = encoderState();
      std::lock_guard<std::mutex> lock(state.mutex);
      if (state.broken) {
        ++state.refusedEncodes;
        return false;  // a broken encoder refuses every frame
      }
      if (state.refuseEncodes > 0) {
        --state.refuseEncodes;
        ++state.refusedEncodes;
        return false;  // the frame is the worker's to count as dropped
      }
      index = state.frames++;
      if (forceKeyframe) {
        ++state.forcedKeyframes;
      }
      if (frame.captureNs < state.lastCaptureNs) {
        state.violation = state.violation.empty() ? "capture timestamps went backwards" : state.violation;
      }
      state.lastCaptureNs = frame.captureNs;
      state.lastWidth = frame.width;
      state.lastHeight = frame.height;
      if (first_) {
        state.firstFrameSizes.emplace_back(frame.width, frame.height);
      }
    }
    if (index < 5 || index % 15 == 0) {
      probeStoreLock("VideoEncoder::encode");
    }
    checkNv12Frame(frame);
    const bool keyframe = forceKeyframe || first_;
    first_ = false;
    EncodedAccessUnit unit;
    unit.keyframe = keyframe;
    unit.captureNs = frame.captureNs;
    if (keyframe) {
      unit.annexB = {0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0, 0, 0, 1, 0x68, 0xce, 0x38, 0x80, 0, 0, 0, 1, 0x65, 0x88, 0x84, 0x00, 0x11, 0x22};
    } else {
      unit.annexB = {0, 0, 0, 1, 0x41, 0x9a, 0x24, 0x6c, 0x41, 0x7f};
    }
    unit.annexB.resize(unit.annexB.size() + 600, 0x33);
    if (onAccessUnit) {
      onAccessUnit(std::move(unit));
    }
    return true;
  }

  void setBitrate(uint32_t, uint32_t) override {}
  void requestKeyframe() override {}
  void flush() override {}
  // The identity a Windows hardware encoder reports (kEncoderDetail is the same as JSON members).
  EncoderInfo info() const override {
    EncoderInfo info;
    info.backend = "test";
    info.hardware = true;
    info.name = "Test \"H.264\" Encoder MFT";
    info.vendorId = "VEN_10DE";
    info.settings = "{\"rate_control\":\"cbr\",\"low_latency\":true}";
    return info;
  }

 private:
  bool configured_ = false;
  bool first_ = true;
};

int configureAttempts() {
  TestEncoderState &state = encoderState();
  std::lock_guard<std::mutex> lock(state.mutex);
  return state.configureAttempts;
}

int failedAttempts() {
  TestEncoderState &state = encoderState();
  std::lock_guard<std::mutex> lock(state.mutex);
  return state.failedAttempts;
}

int refusedEncodes() {
  TestEncoderState &state = encoderState();
  std::lock_guard<std::mutex> lock(state.mutex);
  return state.refusedEncodes;
}

/** Milliseconds between two set-up attempts (0-based, in the order they ran). */
long long msBetweenAttempts(size_t first, size_t second) {
  TestEncoderState &state = encoderState();
  std::lock_guard<std::mutex> lock(state.mutex);
  return std::chrono::duration_cast<std::chrono::milliseconds>(state.attemptTimes.at(second) - state.attemptTimes.at(first)).count();
}

size_t configuredEncoders() {
  TestEncoderState &state = encoderState();
  std::lock_guard<std::mutex> lock(state.mutex);
  return state.configured.size();
}

uint64_t encoderFrames() {
  TestEncoderState &state = encoderState();
  std::lock_guard<std::mutex> lock(state.mutex);
  return state.frames;
}

void expectNoViolation(const char *where) {
  TestEncoderState &state = encoderState();
  std::lock_guard<std::mutex> lock(state.mutex);
  if (!state.violation.empty()) {
    fail(std::string(where) + ": " + state.violation);
  }
}

#endif  // PROGRAM_STREAM_TEST_ENCODER

}  // namespace

#if defined(PROGRAM_STREAM_TEST_ENCODER)
// Takes the place of the platform encoder: with this definition the encoder object of the live_stream
// archive is never pulled into this binary.
namespace broadify::live {
std::unique_ptr<VideoEncoder> createHardwareEncoder() { return std::make_unique<TestEncoder>(); }
}  // namespace broadify::live
#endif

int main() {
  rtc::InitLogger(rtc::LogLevel::Warning);
  // One file per run: the same test may run in another checkout at the same time.
  const std::string eventLog = (std::filesystem::temp_directory_path() /
                                (std::string(TEST_NAME) + "-" + std::to_string(std::random_device{}()) + "-events.jsonl"))
                                   .u8string();
  broadify::helper::setHelperEventLogPath(eventLog);

  MeetingState state;
  PreviewFrameStore frames;
  FramePublisher publisher(frames);
  ProgramStream stream(frames, state, ProgramStreamConfig{1920, 1080, 30});
  if (!stream.supported()) {
    fail("this build links the real program stream: supported() must be true");
  }
#if defined(PROGRAM_STREAM_TEST_ENCODER)
  {
    std::lock_guard<std::mutex> lock(encoderState().mutex);
    encoderState().store = &frames;
  }
#endif

  // Before start(): offers are refused with the stable code.
  try {
    ViewerOfferRequest request;
    request.viewerId = "early";
    request.sdp = "v=0";
    stream.viewerOffer(request);
    fail("an offer before start() must be refused");
  } catch (const RpcFailure &failure) {
    if (failure.code != "program_stream_unavailable") {
      fail("offer before start(): code " + failure.code);
    }
  }

  stream.start();

  // Without viewers nothing is copied or encoded, whatever the pipeline publishes.
  publisher.start(1920, 1080);
  if (!waitFor([&] { return publisher.published() >= 10; }, 5000)) {
    fail("the frame publisher does not run");
  }
  std::string status = stream.statusJson();
  if (!contains(status, "\"supported\":true,\"active\":false,\"viewers\":0,\"encoder\":null,\"encoded_frames\":0,\"dropped_frames\":0,") ||
      !contains(status, "\"last_error\":null")) {
    fail("idle status: " + status);
  }
  if (consumerCount(state) != 0) {
    fail("a consumer is registered without a viewer");
  }
  if (stream.sessionsJson() != "[]") {
    fail("idle sessions: " + stream.sessionsJson());
  }

#if defined(PROGRAM_STREAM_TEST_ENCODER)
  // --- NV12 build: failed encoder set-up, then the frame hand-over ---------------
  {
    std::lock_guard<std::mutex> lock(encoderState().mutex);
    encoderState().failConfigure = true;
  }
#endif

  uint64_t revisionBefore = 0;
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    state.programDirty = false;
    revisionBefore = state.programRevision;
  }
#if defined(PROGRAM_STREAM_TEST_ENCODER)
  const auto joinedAt = std::chrono::steady_clock::now();
#endif
  std::unique_ptr<Browser> viewer = joinViewer(stream, "viewer", "remote");
  if (!waitFor([&] { return consumerCount(state) == 1; }, 2000)) {
    fail("the worker did not register as a preview consumer for its viewer");
  }
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    if (!state.programDirty || state.programRevision <= revisionBefore) {
      fail("a joining viewer must mark the program dirty");
    }
  }
  if (stream.viewerCount() != 1 || !contains(stream.sessionsJson(), "\"viewer_id\":\"" + viewer->viewerId + "\"")) {
    fail("viewer bookkeeping: " + stream.sessionsJson());
  }

  bool hardware = true;
#if defined(PROGRAM_STREAM_TEST_ENCODER)
  // The set-up fails: `encoder_unavailable` with the encoder's message, frames are dropped, and the
  // attempt is not repeated with every frame (30 per second here) while the retry pause runs.
  if (!waitFor([&] { return numberField(stream.statusJson(), "dropped_frames") >= 25; }, 5000)) {
    fail("frames are not dropped while the encoder is unavailable: " + stream.statusJson());
  }
  status = stream.statusJson();
  if (!contains(status, "\"encoder\":null") ||
      !contains(status, "\"last_error\":{\"code\":\"encoder_unavailable\",\"message\":\"test encoder: no hardware encoder\"}") ||
      numberField(status, "encoded_frames") != 0) {
    fail("unavailable status: " + status);
  }
  {
    // One attempt, then one more per elapsed retry pause: never one per frame.
    const auto elapsedMs =
        std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - joinedAt).count();
    const int attempts = configureAttempts();
    if (attempts < 1 || attempts > 1 + static_cast<int>(elapsedMs / kRetryMs)) {
      fail("the failed encoder set-up ran " + std::to_string(attempts) + " times in " + std::to_string(elapsedMs) + " ms");
    }
  }
  if (viewer->rtpPackets->load() != 0 || encoderFrames() != 0) {
    fail("something was encoded without an encoder");
  }
  expectNoViolation("unavailable");
  // The encoder becomes available: the next attempt after the pause configures it and the stream starts.
  {
    std::lock_guard<std::mutex> lock(encoderState().mutex);
    encoderState().failConfigure = false;
  }
  if (!waitFor([&] { return configuredEncoders() >= 1; }, 12000)) {
    fail("the encoder set-up was not retried after the pause");
  }
  // The same target is not tried again before the pause is over.
  if (msBetweenAttempts(0, 1) < kRetryMs - 200) {
    fail("the failed target was tried again after " + std::to_string(msBetweenAttempts(0, 1)) + " ms");
  }
#endif

  // First viewer with profile "remote": a 1920x1080 program is encoded as 1280x720 (frame larger than the target).
  const EncodeTarget remoteLandscape = selectEncodeTarget(1920, 1080, 30, 1, EncodeProfile::Remote);
#if defined(PROGRAM_STREAM_TEST_ENCODER)
  if (!waitFor([&] { return numberField(stream.statusJson(), "encoded_frames") >= 15; }, 15000)) {
    fail("no frames encoded after the encoder became available: " + stream.statusJson());
  }
  status = stream.statusJson();
#else
  if (!waitFor(
          [&] {
            const std::string json = stream.statusJson();
            return contains(json, "\"code\":\"encoder_unavailable\"") || numberField(json, "encoded_frames") >= 15;
          },
          15000)) {
    fail("neither encoded frames nor encoder_unavailable: " + stream.statusJson());
  }
  status = stream.statusJson();
  if (contains(status, "\"code\":\"encoder_unavailable\"")) {
    // No hardware H.264 encoder on this machine (CI runner, VM): the doctrine case. Nothing may be encoded.
    hardware = false;
    if (!waitFor([&] { return numberField(stream.statusJson(), "dropped_frames") >= 25; }, 5000)) {
      fail("frames are not dropped while the encoder is unavailable: " + stream.statusJson());
    }
    status = stream.statusJson();
    if (!contains(status, "\"encoder\":null") || numberField(status, "encoded_frames") != 0 || numberField(status, "encoded_bytes") != 0) {
      fail("encoder_unavailable but something was encoded: " + status);
    }
    if (viewer->rtpPackets->load() != 0) {
      fail("encoder_unavailable but the viewer received RTP");
    }
    if (!encoderConfiguredEvents(eventLog).empty()) {
      fail("encoder_unavailable but an encoder_configured event was emitted");
    }
    std::cout << TEST_NAME ": no hardware encoder, status " << status << std::endl;
  }
#endif

  if (hardware) {
    if (!contains(status, "\"active\":true,\"viewers\":1," + encoderStatusFor(remoteLandscape)) ||
        !contains(status, "\"last_error\":null")) {
      fail("1920x1080 remote status: " + status);
    }
    if (numberField(status, "encoded_bytes") == 0) {
      fail("encoded frames without bytes: " + status);
    }
    if (!waitFor([&] { return viewer->rtpPackets->load() >= 15; }, 10000)) {
      fail("the viewer received too little RTP for the 1920x1080 program");
    }

#if defined(PROGRAM_STREAM_TEST_ENCODER)
    // The encoder refuses frames (encode() returns false, as an encoder that failed or is closing does):
    // each of them is counted as dropped. A short run keeps the encoder; a run of
    // kMaxConsecutiveEncodeFailures tears it down and sets a new one up (encode_failure_policy.h).
    const int kRefusalsKept = static_cast<int>(broadify::pgm::kMaxConsecutiveEncodeFailures) - 1;
    const int kRefusalsRestart = static_cast<int>(broadify::pgm::kMaxConsecutiveEncodeFailures);
    if (numberField(stream.statusJson(), "encoder_restarts") != 0) {
      fail("encoder_restarts must start at 0: " + stream.statusJson());
    }
    {
      // One short of the threshold: dropped, the encoder stays, nothing is rebuilt.
      const std::string before = stream.statusJson();
      {
        std::lock_guard<std::mutex> lock(encoderState().mutex);
        encoderState().refuseEncodes = kRefusalsKept;
      }
      if (!waitFor([&] { return refusedEncodes() == kRefusalsKept; }, 5000)) {
        fail("the encoder was not handed further frames");
      }
      // Two more frames through the encoder: by then the worker has counted the last refusal.
      const uint64_t encodedAtRefusal = numberField(stream.statusJson(), "encoded_frames");
      if (!waitFor([&] { return numberField(stream.statusJson(), "encoded_frames") >= encodedAtRefusal + 2; }, 5000)) {
        fail("no frames encoded after the refused ones: " + stream.statusJson());
      }
      const std::string after = stream.statusJson();
      if (numberField(after, "dropped_frames") != numberField(before, "dropped_frames") + static_cast<uint64_t>(kRefusalsKept)) {
        fail("refused frames must count as dropped frames: " + before + " -> " + after);
      }
      if (!contains(after, encoderStatusFor(remoteLandscape)) || !contains(after, "\"last_error\":null") ||
          numberField(after, "encoder_restarts") != 0 || configuredEncoders() != 1) {
        fail("a short run of refused frames must not change the encoder or report an error: " + after);
      }
    }
    {
      // The threshold: the encoder is torn down and a new one configured for the same target; the
      // restart is counted and reported, and the first frame of the new encoder is a forced keyframe
      // (the request survives the frames that failed).
      const std::string before = stream.statusJson();
      const uint64_t forcedBefore = [] {
        std::lock_guard<std::mutex> lock(encoderState().mutex);
        return encoderState().forcedKeyframes;
      }();
      {
        std::lock_guard<std::mutex> lock(encoderState().mutex);
        encoderState().refuseEncodes = kRefusalsRestart;
      }
      if (!waitFor([&] { return configuredEncoders() == 2; }, 5000)) {
        fail("the encoder was not set up again after " + std::to_string(kRefusalsRestart) + " refused frames: " + stream.statusJson());
      }
      const uint64_t encodedAtRestart = numberField(stream.statusJson(), "encoded_frames");
      if (!waitFor([&] { return numberField(stream.statusJson(), "encoded_frames") >= encodedAtRestart + 2; }, 5000)) {
        fail("no frames encoded by the new encoder: " + stream.statusJson());
      }
      const std::string after = stream.statusJson();
      if (numberField(after, "encoder_restarts") != 1) {
        fail("one restart must be counted: " + after);
      }
      if (numberField(after, "dropped_frames") != numberField(before, "dropped_frames") + static_cast<uint64_t>(kRefusalsRestart)) {
        fail("the refused frames before the restart count as dropped: " + before + " -> " + after);
      }
      if (!contains(after, encoderStatusFor(remoteLandscape)) || !contains(after, "\"last_error\":null")) {
        fail("the new encoder must have the same target and no error: " + after);
      }
      {
        std::lock_guard<std::mutex> lock(encoderState().mutex);
        if (encoderState().forcedKeyframes < forcedBefore + 1) {
          fail("the new encoder must start on a forced keyframe");
        }
      }
      const std::vector<std::string> restarted = encoderRestartedEvents(eventLog);
      if (restarted.size() != 1 || !contains(restarted[0], "\"reason\":\"encode_failed\",\"encoder_restarts\":1}")) {
        fail("expected one encoder_restarted event with reason encode_failed, got " + std::to_string(restarted.size()));
      }
    }
    {
      // An encoder that reports itself broken is rebuilt on its first failed frame, not after the run.
      {
        std::lock_guard<std::mutex> lock(encoderState().mutex);
        encoderState().broken = true;
      }
      if (!waitFor([&] { return configuredEncoders() == 3; }, 5000)) {
        fail("a broken encoder was not set up again: " + stream.statusJson());
      }
      const int refusedByBroken = refusedEncodes() - kRefusalsKept - kRefusalsRestart;
      if (refusedByBroken != 1) {
        fail("a broken encoder must be rebuilt after one refused frame, not " + std::to_string(refusedByBroken));
      }
      if (!waitFor([&] { return numberField(stream.statusJson(), "encoder_restarts") == 2; }, 2000)) {
        fail("the broken encoder's restart must be counted: " + stream.statusJson());
      }
      const std::vector<std::string> restarted = encoderRestartedEvents(eventLog);
      if (restarted.size() != 2 || !contains(restarted[1], "\"reason\":\"encoder_broken\",\"encoder_restarts\":2}")) {
        fail("expected a second encoder_restarted event with reason encoder_broken");
      }
      const uint64_t encodedAtRestart = numberField(stream.statusJson(), "encoded_frames");
      if (!waitFor([&] { return numberField(stream.statusJson(), "encoded_frames") >= encodedAtRestart + 2; }, 5000)) {
        fail("no frames encoded after the broken encoder was replaced: " + stream.statusJson());
      }
    }
#endif

    // The program turns portrait: the encoder follows the frame geometry (720x1280 for "remote").
    const EncodeTarget remotePortrait = selectEncodeTarget(1080, 1920, 30, 1, EncodeProfile::Remote);
    publisher.start(1080, 1920);
    if (!waitFor([&] { return contains(stream.statusJson(), encoderStatusFor(remotePortrait)); }, 10000)) {
      fail("the encoder did not follow the program to 1080x1920: " + stream.statusJson());
    }
    const uint64_t encodedAtSwitch = numberField(stream.statusJson(), "encoded_frames");
    const int rtpAtSwitch = viewer->rtpPackets->load();
    if (!waitFor([&] { return numberField(stream.statusJson(), "encoded_frames") >= encodedAtSwitch + 15; }, 10000)) {
      fail("no frames encoded after the switch to 1080x1920: " + stream.statusJson());
    }
    if (!waitFor([&] { return viewer->rtpPackets->load() >= rtpAtSwitch + 15; }, 10000)) {
      fail("the viewer received too little RTP for the 1080x1920 program");
    }
  }

  // Every published frame is handed over at most once (one may be on its way while the counters are read).
  {
    const std::string json = stream.statusJson();
    const uint64_t handled = numberField(json, "encoded_frames") + numberField(json, "dropped_frames");
    if (handled > publisher.published() + 1) {
      fail("the worker handled " + std::to_string(handled) + " frames, " + std::to_string(publisher.published()) + " were published");
    }
  }

  // The store is cleared while the viewer stays (camera stop): there is a new sequence but no frame to
  // take. The worker has to wait for the next publish, not spin on the store.
  publisher.stop();
  frames.clear();
  std::this_thread::sleep_for(std::chrono::milliseconds(200));
  {
    const double cpuBefore = processCpuSeconds();
    const auto wallBefore = std::chrono::steady_clock::now();
    std::this_thread::sleep_for(std::chrono::milliseconds(1000));
    const double cpu = processCpuSeconds() - cpuBefore;
    const double wall = std::chrono::duration<double>(std::chrono::steady_clock::now() - wallBefore).count();
    const double share = wall > 0.0 ? cpu / wall : 0.0;
    std::cout << TEST_NAME ": CPU share of wall time with the store cleared " << share << std::endl;
    if (share > kMaxIdleCpuShare) {
      fail("the worker spins on a cleared store: CPU share " + std::to_string(share) + " of wall time");
    }
  }
  // The wait does not cost the next frame: it is taken as soon as the pipeline publishes again.
  {
    const std::string json = stream.statusJson();
    const uint64_t handledBefore = numberField(json, "encoded_frames") + numberField(json, "dropped_frames");
    publisher.resume();
    if (!waitFor(
            [&] {
              const std::string now = stream.statusJson();
              return numberField(now, "encoded_frames") + numberField(now, "dropped_frames") > handledBefore;
            },
            5000)) {
      fail("the worker did not take the frame published after the cleared store: " + stream.statusJson());
    }
  }

  // The viewer leaves: the consumer registration goes away and nothing is encoded any more.
  stream.viewerClose(viewer->viewerId);
  viewer->close();
  if (!waitFor([&] { return consumerCount(state) == 0; }, 2000)) {
    fail("the worker kept its consumer registration without a viewer");
  }
  if (stream.viewerCount() != 0 || !contains(stream.statusJson(), "\"active\":false,\"viewers\":0")) {
    fail("status after the viewer left: " + stream.statusJson());
  }
  std::this_thread::sleep_for(std::chrono::milliseconds(300));  // frames still inside the encoder
  const std::string idleBefore = stream.statusJson();
  const uint64_t publishedIdle = publisher.published();
  if (!waitFor([&] { return publisher.published() >= publishedIdle + 10; }, 5000)) {
    fail("the frame publisher stopped");
  }
  const std::string idleAfter = stream.statusJson();
  if (numberField(idleBefore, "encoded_frames") != numberField(idleAfter, "encoded_frames") ||
      numberField(idleBefore, "dropped_frames") != numberField(idleAfter, "dropped_frames")) {
    fail("frames were handled without a viewer: " + idleBefore + " -> " + idleAfter);
  }

  if (hardware) {
    // A new first viewer picks the ladder profile: "lan" keeps the portrait program at 1080x1920.
    const EncodeTarget lanPortrait = selectEncodeTarget(1080, 1920, 30, 1, EncodeProfile::Lan);
    std::unique_ptr<Browser> second = joinViewer(stream, "second-viewer", "lan");
    if (!waitFor([&] { return contains(stream.statusJson(), encoderStatusFor(lanPortrait)); }, 10000)) {
      fail("the first viewer's profile did not reconfigure the encoder: " + stream.statusJson());
    }
    if (!waitFor([&] { return second->rtpPackets->load() >= 15; }, 10000)) {
      fail("the second viewer received too little RTP");
    }
    // One encoder per target, in the order the program and the viewers asked for; the NV12 build
    // has two more for the first target, from the two restarts.
    const std::vector<std::string> events = encoderConfiguredEvents(eventLog);
    std::vector<EncodeTarget> expected = {remoteLandscape};
#if defined(PROGRAM_STREAM_TEST_ENCODER)
    expected.push_back(remoteLandscape);
    expected.push_back(remoteLandscape);
#endif
    expected.push_back(selectEncodeTarget(1080, 1920, 30, 1, EncodeProfile::Remote));
    expected.push_back(lanPortrait);
    if (events.size() != expected.size()) {
      fail("expected " + std::to_string(expected.size()) + " encoder_configured events, got " + std::to_string(events.size()));
    }
    for (size_t i = 0; i < expected.size(); ++i) {
      if (!contains(events[i], encoderEventFor(expected[i]))) {
        fail("encoder_configured event " + std::to_string(i) + ": " + events[i]);
      }
    }
#if defined(PROGRAM_STREAM_TEST_ENCODER)
    // A failed set-up holds back its own target only, and only until a set-up works again. The program
    // goes to 960x540, whose encoder fails; to 640x360, which is tried at once and works; and straight
    // back to 960x540, which is tried at once again although its own failure is less than the retry
    // pause old. (Held back, every 960x540 frame would be dropped for the rest of that pause while the
    // status still showed the 640x360 encoder and no error.)
    const EncodeTarget refused = selectEncodeTarget(960, 540, 30, 1, EncodeProfile::Lan);
    const EncodeTarget small = selectEncodeTarget(640, 360, 30, 1, EncodeProfile::Lan);
    if (refused.width == small.width) {
      fail("the two test programs must map to encode targets of different widths");
    }
    {
      std::lock_guard<std::mutex> lock(encoderState().mutex);
      encoderState().failWidth = refused.width;
    }
    const int failedBefore = failedAttempts();
    const size_t configuredBefore = configuredEncoders();
    const size_t attemptsBefore = static_cast<size_t>(configureAttempts());
    publisher.start(960, 540);
    if (!waitFor([&] { return failedAttempts() == failedBefore + 1; }, 5000)) {
      fail("no set-up attempt for the 960x540 program");
    }
    publisher.start(640, 360);
    if (!waitFor([&] { return configuredEncoders() == configuredBefore + 1; }, 2500)) {
      fail("a failed set-up held back the attempt for another target");
    }
    if (!waitFor(
            [&] {
              const std::string json = stream.statusJson();
              return contains(json, encoderStatusFor(small)) && contains(json, "\"last_error\":null");
            },
            2000)) {
      fail("status with the 640x360 encoder: " + stream.statusJson());
    }
    publisher.start(960, 540);
    if (!waitFor([&] { return failedAttempts() == failedBefore + 2; }, 2000)) {
      fail("the returning 960x540 program was not tried again at once: " + stream.statusJson());
    }
    // Attempts from attemptsBefore on: 960x540 fails, 640x360 works, 960x540 fails again.
    if (msBetweenAttempts(attemptsBefore, attemptsBefore + 2) >= kRetryMs - 500) {
      fail("the returning target waited " + std::to_string(msBetweenAttempts(attemptsBefore, attemptsBefore + 2)) +
           " ms: a set-up that works must clear the retry pause");
    }
    // The status says what is the case: no encoder, and the failure.
    status = stream.statusJson();
    if (!contains(status, "\"encoder\":null") || !contains(status, "\"code\":\"encoder_unavailable\"")) {
      fail("status after the failed reconfiguration: " + status);
    }
    // Its own failure holds the target back again: no attempt with every frame.
    std::this_thread::sleep_for(std::chrono::milliseconds(500));
    if (static_cast<size_t>(configureAttempts()) != attemptsBefore + 3) {
      fail("the failed target was tried again within its retry pause");
    }
#endif
    second->close();
  }

#if defined(PROGRAM_STREAM_TEST_ENCODER)
  {
    expectNoViolation("hand-over");
    // The 640x360 set-up that worked between the two 960x540 failures is the sixth event (three for the
    // first target: the set-up and the two restarts).
    const std::vector<std::string> events = encoderConfiguredEvents(eventLog);
    if (events.size() != 6 || !contains(events[5], encoderEventFor(selectEncodeTarget(640, 360, 30, 1, EncodeProfile::Lan)))) {
      fail("expected a sixth encoder_configured event, for the 640x360 program; got " + std::to_string(events.size()));
    }
    TestEncoderState &encoder = encoderState();
    std::lock_guard<std::mutex> lock(encoder.mutex);
    const EncodeTarget expected[] = {remoteLandscape, remoteLandscape, remoteLandscape,
                                     selectEncodeTarget(1080, 1920, 30, 1, EncodeProfile::Remote),
                                     selectEncodeTarget(1080, 1920, 30, 1, EncodeProfile::Lan),
                                     selectEncodeTarget(640, 360, 30, 1, EncodeProfile::Lan)};
    // The program frame each of these encoders was fed with.
    const std::pair<uint32_t, uint32_t> programSizes[] = {{1920, 1080}, {1920, 1080}, {1920, 1080}, {1080, 1920}, {1080, 1920}, {640, 360}};
    constexpr size_t kConfigured = 6;
    // The failed attempts (the first set-up, 960x540 twice), and exactly one set-up per target that
    // worked, plus the two restarts of the first one.
    if (encoder.failedAttempts < 3 || encoder.configured.size() != kConfigured ||
        encoder.configureAttempts != encoder.failedAttempts + static_cast<int>(kConfigured)) {
      fail("encoder set-ups: " + std::to_string(encoder.configureAttempts) + " attempts, " + std::to_string(encoder.failedAttempts) +
           " failed, " + std::to_string(encoder.configured.size()) + " configured");
    }
    for (size_t i = 0; i < kConfigured; ++i) {
      if (encoder.configured[i].width != expected[i].width || encoder.configured[i].height != expected[i].height ||
          encoder.configured[i].bitrateKbps != expected[i].bitrateKbps || encoder.configured[i].profileName != expected[i].profileName) {
        fail("encoder target " + std::to_string(i) + " does not come from the frame geometry and the viewer's profile");
      }
    }
    // The frames stay at the size of the program frame, also where the target is smaller (1920x1080 into
    // 1280x720, 1080x1920 into 720x1280): scaling to the target is the encoder's input stage.
    if (encoder.firstFrameSizes.size() != kConfigured) {
      fail("not every configured encoder was given a frame");
    }
    for (size_t i = 0; i < kConfigured; ++i) {
      if (encoder.firstFrameSizes[i] != programSizes[i]) {
        fail("encoder " + std::to_string(i) + " was given " + std::to_string(encoder.firstFrameSizes[i].first) + "x" +
             std::to_string(encoder.firstFrameSizes[i].second) + " frames, not the program frame");
      }
    }
    if (encoder.lastWidth != 640 || encoder.lastHeight != 360) {
      fail("the last frame handed to an encoder is not the 640x360 program frame");
    }
    // Every new encoder (set-up, two restarts, two targets, 640x360) and viewer starts on a forced keyframe.
    if (encoder.forcedKeyframes < 5) {
      fail("a new encoder or viewer must start on a forced keyframe");
    }
    if (encoder.storeLockProbes < 8) {
      fail("the store lock was not probed");
    }
  }
#endif

  // stop(): viewers are closed, later offers are refused; start() brings the stream back.
  stream.stop();
  if (stream.viewerCount() != 0 || consumerCount(state) != 0) {
    fail("stop() left a viewer or the consumer registration behind");
  }
  try {
    ViewerOfferRequest request;
    request.viewerId = "late";
    request.sdp = "v=0";
    stream.viewerOffer(request);
    fail("an offer after stop() must be refused");
  } catch (const RpcFailure &failure) {
    if (failure.code != "program_stream_unavailable") {
      fail("offer after stop(): code " + failure.code);
    }
  }
  stream.start();
  if (!contains(stream.statusJson(), "\"supported\":true,\"active\":false,\"viewers\":0,\"encoder\":null")) {
    fail("status after restart: " + stream.statusJson());
  }
  stream.stop();
  publisher.stop();
  broadify::helper::setHelperEventLogPath("");
  std::error_code ignored;
  std::filesystem::remove(std::filesystem::u8path(eventLog), ignored);

  std::cout << TEST_NAME " passed" << (hardware ? "" : " (no hardware encoder: encoder_unavailable, nothing encoded)") << std::endl;
  return 0;
}
