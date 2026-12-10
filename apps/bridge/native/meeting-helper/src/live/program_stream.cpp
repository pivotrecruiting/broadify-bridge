#include "live/program_stream.h"

// Both from the PGM helper's common directory (CMake target program_stream_encoder_info): one
// implementation for the two helpers.
#include "encode_failure_policy.h"
#include "encoder_info_json.h"
#include "encoder_retry_backoff.h"
#include "live/program_frame_converter.h"
#include "live_stream/bitrate_ladder.h"
#include "live_stream/monotonic_clock.h"
#include "live_stream/publisher.h"
#include "live_stream/video_encoder.h"
#include "preview/preview_frame_store.h"
#include "state/meeting_state.h"
#include "helper_common/helper_event_log.h"
#include "helper_common/json_utils.h"

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <memory>
#include <mutex>
#include <string>
#include <thread>

namespace broadify::meeting {

using broadify::helper::jsonEscape;

namespace {

constexpr auto kIdlePoll = std::chrono::milliseconds(100);
constexpr auto kFrameWait = std::chrono::milliseconds(200);
constexpr auto kHousekeeping = std::chrono::seconds(1);
constexpr auto kEmptyStoreWait = std::chrono::milliseconds(20);

}  // namespace

struct ProgramStream::Impl {
  Impl(PreviewFrameStore &framesIn, MeetingState &stateIn, ProgramStreamConfig configIn)
      : frames(framesIn), state(stateIn), config(configIn) {}

  PreviewFrameStore &frames;
  MeetingState &state;
  ProgramStreamConfig config;

  std::shared_ptr<live::WebRtcPublisher> publisher;
  std::unique_ptr<live::VideoEncoder> encoder;
  live::EncodeTarget target;
  bool encoderConfigured = false;
  std::string profile = "auto";
  std::string lastErrorCode;
  std::string lastErrorMessage;
  std::unique_ptr<ProgramFrameConverter> converter = createProgramFrameConverter();
  // Where the converter asks for it, spaces out the set-up attempts after a failure: the target that
  // failed waits, another one (size or frame rate) is tried at once, and a set-up that works clears
  // the wait.
  pgm::EncoderRetryBackoff encoderRetry;
  // Worker only: decides after a failed encode() whether the encoder is rebuilt (encode_failure_policy.h).
  pgm::EncodeFailurePolicy encodeFailures;
  // Worker only: the frame taken out of the store for a converter that must not run under the store lock.
  PreviewFrame frameCopy;

  std::thread worker;
  std::atomic<bool> running{false};
  std::atomic<bool> keyframeWanted{false};
  std::mutex mutex;              // encoder/profile/error; the converter is the worker's (stop() touches it after the join)
  std::mutex wakeMutex;
  std::condition_variable wake;  // stop() wakes an idle worker
  bool consumerRegistered = false;

  std::atomic<uint64_t> encodedFrames{0};
  std::atomic<uint64_t> droppedFrames{0};
  std::atomic<uint64_t> encodedBytes{0};
  // Encoders torn down because encode() kept failing (status `encoder_restarts`); never reset while the stream runs.
  std::atomic<uint64_t> encoderRestarts{0};

  void setConsumer(bool active) {
    if (active == consumerRegistered) {
      return;
    }
    consumerRegistered = active;
    std::lock_guard<std::mutex> lock(state.mutex);
    state.programStreamClientCount = active ? 1 : 0;
    // A joining viewer needs a fresh frame even when the program is static.
    state.programDirty = true;
    ++state.programRevision;
  }

  void teardownEncoderLocked() {
    encoder.reset();
    encoderConfigured = false;
    encodeFailures.reset();
  }

  // encode() kept failing (encode_failure_policy.h): the encoder is gone for good (invalid VideoToolbox
  // session, failed Media Foundation session) or at least not coming back by itself. Tear it down; the
  // next frame configures a new one through ensureEncoderLocked(), which forces a keyframe. The retry
  // pause is cleared: the failure was in encoding, not in setting up, so the set-up is tried at once.
  void restartEncoderLocked(bool encoderBroken) {
    const uint64_t restarts = encoderRestarts.fetch_add(1) + 1;
    teardownEncoderLocked();
    encoderRetry.reset();
    keyframeWanted.store(true);
    broadify::helper::emitHelperEvent("{\"type\":\"meeting_program_stream\",\"event\":\"encoder_restarted\",\"reason\":\"" +
                                      std::string(encoderBroken ? "encoder_broken" : "encode_failed") +
                                      "\",\"encoder_restarts\":" + std::to_string(restarts) + "}");
  }

  bool ensureEncoderLocked(uint32_t width, uint32_t height) {
    const live::EncodeTarget wanted =
        live::selectEncodeTarget(width, height, config.fps == 0 ? 30u : config.fps, 1, live::parseEncodeProfile(profile));
    if (encoderConfigured && encoder && wanted.width == target.width && wanted.height == target.height &&
        wanted.bitrateKbps == target.bitrateKbps) {
      return true;
    }
    // While an attempt waits there is no encoder and last_error names the failure: the attempt that
    // failed tore the old encoder down, and a set-up that works clears the wait.
    if (converter->pacesEncoderRetries() && !encoderRetry.attemptDue(wanted, live::monotonicNowNs())) {
      return false;
    }
    teardownEncoderLocked();
    encoder = live::createHardwareEncoder();
    if (!encoder) {
      lastErrorCode = "encoder_unavailable";
      lastErrorMessage = "No hardware H.264 encoder on this machine.";
      encoderRetry.onFailure(wanted, live::monotonicNowNs());
      return false;
    }
    // The encoder's thread gets its own reference to the publisher: it never reads `publisher`, which stop() resets.
    encoder->onAccessUnit = [this, sink = publisher](live::EncodedAccessUnit &&unit) { onAccessUnit(sink.get(), std::move(unit)); };
    std::string code;
    std::string error;
    if (!encoder->configure(wanted, code, error)) {
      lastErrorCode = code;
      lastErrorMessage = error;
      encoder.reset();
      // Counted from the end of the attempt: a set-up that fails slowly is not tried again at once.
      encoderRetry.onFailure(wanted, live::monotonicNowNs());
      return false;
    }
    target = wanted;
    encoderConfigured = true;
    encoderRetry.reset();
    lastErrorCode.clear();
    lastErrorMessage.clear();
    keyframeWanted.store(true);
    // Says which encoder was picked, with the keys of the PGM helper's `pgm_encoder_configured`: backend and
    // hardware, then what the encoder reports about itself (Windows: name, vendor and settings of the MFT).
    const live::EncoderInfo info = encoder->info();
    broadify::helper::emitHelperEvent("{\"type\":\"meeting_program_stream\",\"event\":\"encoder_configured\",\"width\":" +
                                      std::to_string(wanted.width) + ",\"height\":" + std::to_string(wanted.height) +
                                      ",\"fps\":" + std::to_string(wanted.fpsNum) + ",\"bitrate_kbps\":" +
                                      std::to_string(wanted.bitrateKbps) + ",\"profile\":\"" + jsonEscape(wanted.profileName) +
                                      "\",\"backend\":\"" + jsonEscape(info.backend) + "\",\"hardware\":" +
                                      (info.hardware ? "true" : "false") + pgm::encoderDetailJsonMembers(info) + "}");
    return true;
  }

  void onAccessUnit(live::WebRtcPublisher *sink, live::EncodedAccessUnit &&unit) {
    encodedFrames.fetch_add(1);
    encodedBytes.fetch_add(unit.annexB.size());
    if (sink != nullptr) {
      sink->sendVideo(unit);
    }
    live::releaseEncodedSample(unit);  // no passthrough recorder here; the meeting recorder has its own writer
  }

  // Converter buffers at the size of the program frame, not of the encode
  // target: the conversion writes frame-size rows and the encoder scales to
  // its session size. Independent of the encoder: a profile change keeps them,
  // a frame size change rebuilds them even when the encode target stays the same.
  bool prepareConverterLocked(uint32_t width, uint32_t height) {
    if (converter->prepare(width, height)) {
      return true;
    }
    teardownEncoderLocked();  // a later frame reconfigures and clears the error once the buffers exist
    lastErrorCode = "encoder_unavailable";
    lastErrorMessage = converter->failure();
    return false;
  }

  // One conversion pass into the converter's buffer, then the encoder. `frame` is the store's own frame
  // (the PreviewFrameStore lock is held) or the worker's copy of it, as the converter asks for.
  void encodeFrame(const PreviewFrame &frame) {
    if (frame.width == 0 || frame.height == 0) {
      droppedFrames.fetch_add(1);
      return;
    }
    live::VideoEncoder *activeEncoder = nullptr;
    {
      std::lock_guard<std::mutex> lock(mutex);
      if (!prepareConverterLocked(frame.width, frame.height) || !ensureEncoderLocked(frame.width, frame.height)) {
        droppedFrames.fetch_add(1);
        return;
      }
      activeEncoder = encoder.get();
    }
    live::CapturedFrame captured;
    if (!converter->convert(frame, captured)) {
      droppedFrames.fetch_add(1);  // no free buffer, or buffer and frame geometry disagree: drop, never block
      return;
    }
    captured.captureNs = live::monotonicNowNs();
    const bool keyframe = keyframeWanted.exchange(false);
    if (activeEncoder->encode(captured, keyframe)) {
      encodeFailures.onSuccess();
    } else {
      droppedFrames.fetch_add(1);
      if (keyframe) {
        keyframeWanted.store(true);  // the request (PLI, new viewer) outlives the frame that failed
      }
      const bool broken = activeEncoder->broken();
      if (encodeFailures.onFailure(broken)) {
        std::lock_guard<std::mutex> lock(mutex);
        if (encoder.get() == activeEncoder) {
          restartEncoderLocked(broken);
        }
      }
    }
    converter->release(captured);
  }

  void run() {
    uint64_t lastSequence = 0;
    auto lastHousekeeping = std::chrono::steady_clock::now();
    while (running.load()) {
      const size_t viewers = publisher ? publisher->viewerCount() : 0;
      setConsumer(viewers > 0);
      const auto now = std::chrono::steady_clock::now();
      if (now - lastHousekeeping >= kHousekeeping) {
        lastHousekeeping = now;
        if (publisher && publisher->reapDead() > 0) {
          broadify::helper::emitHelperEvent("{\"type\":\"meeting_program_stream\",\"event\":\"viewers_reaped\",\"viewers\":" +
                                            std::to_string(publisher->viewerCount()) + "}");
        }
      }
      if (viewers == 0) {
        std::unique_lock<std::mutex> lock(wakeMutex);
        wake.wait_for(lock, kIdlePoll, [this]() { return !running.load(); });
        lastSequence = 0;  // the next viewer starts from the freshest frame
        continue;
      }
      if (!frames.waitForNewFrame(lastSequence, now + kFrameWait)) {
        continue;
      }
      bool taken = false;
      if (converter->runsUnderStoreLock()) {
        taken = frames.visitLatestIfNew(lastSequence, [&](const PreviewFrame &frame) {
          lastSequence = frame.sequence;
          encodeFrame(frame);
        });
      } else if (frames.copyLatestIfNew(lastSequence, frameCopy)) {
        // The store lock was held for this copy only: conversion and encoder calls run without it.
        lastSequence = frameCopy.sequence;
        encodeFrame(frameCopy);
        taken = true;
      }
      if (!taken) {
        // A new sequence without a frame: the store was cleared (camera stop, virtual camera stop).
        // There is nothing to take until the next publish and waitForNewFrame() would return at
        // once again, so wait here instead of spinning.
        std::unique_lock<std::mutex> lock(wakeMutex);
        wake.wait_for(lock, kEmptyStoreWait, [this]() { return !running.load(); });
      }
    }
    setConsumer(false);
  }
};

ProgramStream::ProgramStream(PreviewFrameStore &frames, MeetingState &state, ProgramStreamConfig config)
    : impl_(new Impl(frames, state, config)) {}

ProgramStream::~ProgramStream() {
  stop();
  delete impl_;
}

void ProgramStream::start() {
  if (impl_->running.exchange(true)) {
    return;
  }
  impl_->publisher =
      std::make_shared<live::WebRtcPublisher>([this]() { impl_->keyframeWanted.store(true); }, "meeting_viewer_state");
  impl_->worker = std::thread([this]() { impl_->run(); });
}

void ProgramStream::stop() {
  if (!impl_->running.exchange(false)) {
    return;
  }
  {
    std::lock_guard<std::mutex> lock(impl_->wakeMutex);
    impl_->wake.notify_all();
  }
  if (impl_->worker.joinable()) {
    impl_->worker.join();
  }
  if (impl_->publisher) {
    impl_->publisher->closeAll();
  }
  std::lock_guard<std::mutex> lock(impl_->mutex);
  if (impl_->encoder) {
    impl_->encoder->flush();
  }
  impl_->teardownEncoderLocked();
  impl_->encoderRetry.reset();
  impl_->converter->reset();
  impl_->publisher.reset();
}

bool ProgramStream::supported() const { return true; }

std::string ProgramStream::viewerOffer(const live::ViewerOfferRequest &request) {
  if (!impl_->running.load() || !impl_->publisher) {
    throw live::RpcFailure{"program_stream_unavailable", "The program stream is not running."};
  }
  {
    std::lock_guard<std::mutex> lock(impl_->mutex);
    if (impl_->publisher->viewerCount() == 0 && !request.profile.empty()) {
      impl_->profile = request.profile;  // the first viewer picks the ladder profile
    }
  }
  const std::string answer = impl_->publisher->addViewer(request, /*audioAvailable=*/false);
  impl_->keyframeWanted.store(true);
  return answer;
}

void ProgramStream::viewerClose(const std::string &viewerId) {
  if (impl_->publisher) {
    impl_->publisher->removeViewer(viewerId);
  }
}

size_t ProgramStream::viewerCount() const { return impl_->publisher ? impl_->publisher->viewerCount() : 0; }

std::string ProgramStream::sessionsJson() const { return impl_->publisher ? impl_->publisher->sessionsJson() : "[]"; }

std::string ProgramStream::statusJson() const {
  std::lock_guard<std::mutex> lock(impl_->mutex);
  const size_t viewers = viewerCount();
  std::string encoderJson = "null";
  if (impl_->encoderConfigured && impl_->encoder) {
    const live::EncoderInfo info = impl_->encoder->info();
    encoderJson = "{\"backend\":\"" + jsonEscape(info.backend) + "\",\"hardware\":" + (info.hardware ? "true" : "false") +
                  ",\"width\":" + std::to_string(impl_->target.width) + ",\"height\":" + std::to_string(impl_->target.height) +
                  ",\"fps\":" + std::to_string(impl_->target.fpsNum) + ",\"bitrate_kbps\":" + std::to_string(impl_->target.bitrateKbps) +
                  ",\"profile\":\"" + jsonEscape(impl_->target.profileName) + "\"" + pgm::encoderDetailJsonMembers(info) + "}";
  }
  std::string errorJson = "null";
  if (!impl_->lastErrorCode.empty()) {
    errorJson = "{\"code\":\"" + jsonEscape(impl_->lastErrorCode) + "\",\"message\":\"" + jsonEscape(impl_->lastErrorMessage) + "\"}";
  }
  return "{\"supported\":true,\"active\":" + std::string(viewers > 0 ? "true" : "false") + ",\"viewers\":" + std::to_string(viewers) +
         ",\"encoder\":" + encoderJson + ",\"encoded_frames\":" + std::to_string(impl_->encodedFrames.load()) +
         ",\"dropped_frames\":" + std::to_string(impl_->droppedFrames.load()) + ",\"encoder_restarts\":" +
         std::to_string(impl_->encoderRestarts.load()) + ",\"encoded_bytes\":" + std::to_string(impl_->encodedBytes.load()) +
         ",\"last_error\":" + errorJson + "}";
}

}  // namespace broadify::meeting
