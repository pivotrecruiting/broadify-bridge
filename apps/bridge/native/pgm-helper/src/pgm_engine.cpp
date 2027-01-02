#include "pgm_engine.h"

#include "capture/snapshot.h"
#include "live_stream/monotonic_clock.h"
#include "common/encoder_info_json.h"
#include "common/pgm_options.h"
#include "helper_common/helper_event_log.h"
#include "helper_common/json_utils.h"
#include "helper_common/recording_encode_policy.h"

#include <chrono>
#include <sstream>

namespace broadify::pgm {

using broadify::helper::emitHelperEvent;
using broadify::helper::jsonEscape;

namespace {

std::string inputJson(const VideoInputInfo &info) {
  std::ostringstream out;
  out << "{\"id\":\"" << jsonEscape(info.id) << "\",\"kind\":\"" << jsonEscape(info.kind) << "\",\"display_name\":\""
      << jsonEscape(info.displayName) << "\",\"device_id\":\"" << jsonEscape(info.deviceId) << "\",\"stable_key\":\""
      << jsonEscape(info.stableKey) << "\",\"available\":" << (info.available ? "true" : "false") << ",\"in_use\":"
      << (info.inUse ? "true" : "false") << "}";
  return out.str();
}

/** `decode` names the codec the capture backend decodes before delivery ("mjpg"); empty leaves the field out. */
std::string signalJson(const VideoSignal &signal, const std::string &decode) {
  std::ostringstream out;
  out << "{\"width\":" << signal.width << ",\"height\":" << signal.height << ",\"fps_num\":" << signal.fpsNum
      << ",\"fps_den\":" << signal.fpsDen << ",\"scan\":\"progressive\",\"pixel_format\":\"" << jsonEscape(signal.pixelFormat)
      << "\",\"no_signal\":" << (signal.noSignal ? "true" : "false");
  if (!decode.empty()) {
    out << ",\"decode\":\"" << jsonEscape(decode) << "\"";
  }
  out << "}";
  return out.str();
}

}  // namespace

PgmEngine::PgmEngine(PgmEngineConfig config) : config_(std::move(config)) {
  publisher_ = std::make_unique<WebRtcPublisher>([this]() { keyframeWanted_.store(true); });
  enumerator_ = createUvcEnumerator();
  if (!enumerator_) {
    return;
  }
  enumerator_->setChangeHandler([this]() {
    emitHelperEvent("{\"type\":\"pgm_inputs_changed\"}");
    std::lock_guard<std::mutex> lock(mutex_);
    if (hasInput_ && input_.kind == "uvc") {
      bool present = false;
      for (const VideoInputInfo &info : enumerator_->list()) {
        if (info.stableKey == input_.stableKey) {
          present = true;
        }
      }
      if (!present && tracker_.markNoSignal()) {
        emitHelperEvent("{\"type\":\"pgm_signal\",\"signal\":" + signalJsonLocked() + "}");
      }
    }
  });
}

PgmEngine::~PgmEngine() { stop(); }

void PgmEngine::start() {
  if (running_.exchange(true)) {
    return;
  }
  housekeeping_ = std::thread([this]() { housekeeping(); });
  if (!config_.syntheticSource.empty()) {
    selectSource("synthetic:" + config_.syntheticSource, "lan");
  }
}

void PgmEngine::stop() {
  if (!running_.exchange(false)) {
    return;
  }
  if (housekeeping_.joinable()) {
    housekeeping_.join();
  }
  releaseSource("shutdown");
  publisher_->closeAll();
  std::lock_guard<std::mutex> lock(mutex_);
  latestFrame_.reset();
}

std::string PgmEngine::inputsListJson() {
  std::string json = "{\"inputs\":[";
  bool first = true;
  if (enumerator_) {
    for (const VideoInputInfo &info : enumerator_->list()) {
      json += (first ? "" : ",") + inputJson(info);
      first = false;
    }
  }
  json += "],\"camera_permission\":\"";
  json += enumerator_ ? jsonEscape(enumerator_->ensureCameraAuthorization()) : "unavailable";
  return json + "\"}";
}

std::string PgmEngine::signalJsonLocked() const {
  return signalJson(tracker_.signal(), source_ ? source_->decode() : std::string());
}

std::string PgmEngine::stateLocked() const {
  if (!lastErrorCode_.empty()) {
    return "error";
  }
  if (!hasInput_) {
    return "idle";
  }
  if (tracker_.signal().noSignal) {
    return encoderConfigured_ ? "no_signal" : "starting";
  }
  return "running";
}

std::string PgmEngine::statusJsonLocked() const {
  std::ostringstream out;
  out << "{\"enabled\":true,\"state\":\"" << stateLocked() << "\",\"input\":" << (hasInput_ ? inputJson(input_) : "null")
      << ",\"signal\":" << (hasInput_ ? signalJsonLocked() : "null") << ",\"encoder\":";
  if (encoderConfigured_ && encoder_) {
    const EncoderInfo info = encoder_->info();
    // The encoder's identity (name, vendor, settings that took effect) follows the keys that were always there.
    out << "{\"backend\":\"" << jsonEscape(info.backend) << "\",\"hardware\":" << (info.hardware ? "true" : "false")
        << ",\"bitrate_kbps\":" << target_.bitrateKbps << ",\"profile\":\"" << jsonEscape(target_.profileName) << "\""
        << encoderDetailJsonMembers(info) << "}";
  } else {
    out << "null";
  }
  out << ",\"audio\":" << (audioRunning_ ? "true" : "false") << ",\"viewers\":" << publisher_->viewerCount()
      // Preview encoder counters, like the meeting helper's program.stream.status: a frozen viewer is
      // diagnosed from the web (frames still encoded? dropped? encoder rebuilt?).
      << ",\"encoded_frames\":" << encodedFrames_.load() << ",\"dropped_frames\":" << droppedFrames_.load()
      << ",\"encoder_restarts\":" << encoderRestarts_.load()
      << ",\"recording\":" << recordingJsonLocked() << ",\"last_error\":";
  if (lastErrorCode_.empty()) {
    out << "null";
  } else {
    out << "{\"code\":\"" << jsonEscape(lastErrorCode_) << "\",\"message\":\"" << jsonEscape(lastErrorMessage_) << "\"}";
  }
  out << "}";
  return out.str();
}

std::string PgmEngine::statusJson() {
  std::lock_guard<std::mutex> lock(mutex_);
  return statusJsonLocked();
}

std::string PgmEngine::perfJson() {
  std::lock_guard<std::mutex> lock(mutex_);
  std::ostringstream out;
  out << "{\"capture_fps\":" << captureFps_ << ",\"encode_fps\":" << encodeFps_ << ",\"bitrate_kbps\":" << bitrateKbps_
      << ",\"dropped\":" << droppedFrames_.load() << ",\"viewers\":" << publisher_->viewerCount() << ",\"recording_fps\":"
      << recordingFps_ << ",\"recording_kbps\":" << recordingKbps_ << ",\"recording_dropped\":" << recordingDropped_.load() << "}";
  return out.str();
}

std::string PgmEngine::sessionsJson() {
  return "{\"sessions\":" + publisher_->sessionsJson() + "}";
}

void PgmEngine::setErrorLocked(const std::string &code, const std::string &message) {
  lastErrorCode_ = code;
  lastErrorMessage_ = message;
  emitHelperEvent("{\"type\":\"pgm_error\",\"code\":\"" + jsonEscape(code) + "\",\"message\":\"" + jsonEscape(message) + "\"}");
}

void PgmEngine::emitStatus() {
  std::string json;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    json = statusJsonLocked();
  }
  emitHelperEvent("{\"type\":\"pgm_status\",\"status\":" + json + "}");
}

void PgmEngine::selectSource(const std::string &inputId, const std::string &profile) {
  std::unique_ptr<VideoSource> source;
  VideoInputInfo info;
  if (inputId.rfind("synthetic:", 0) == 0) {
    uint32_t width = 0;
    uint32_t height = 0;
    double fps = 0.0;
    if (!parseSyntheticSpec(inputId.substr(10), width, height, fps)) {
      throw RpcFailure{"input_not_found", "Synthetic source spec must be WxH@fps."};
    }
    source = createSyntheticSource(width, height, fps);
    if (!source) {
      throw RpcFailure{"input_not_found", "No synthetic source on this platform."};
    }
    info.id = inputId;
    info.kind = "uvc";
    info.displayName = "Synthetic " + inputId.substr(10);
    info.stableKey = inputId;
  } else {
    if (!enumerator_) {
      throw RpcFailure{"input_not_found", "No video input backend on this platform."};
    }
    const std::string permission = enumerator_->ensureCameraAuthorization();
    if (permission != "authorized") {
      throw RpcFailure{"camera_permission_denied", "Camera access is " + permission + "."};
    }
    for (const VideoInputInfo &candidate : enumerator_->list()) {
      if (candidate.id == inputId || candidate.stableKey == inputId) {
        info = candidate;
      }
    }
    if (info.id.empty()) {
      throw RpcFailure{"input_not_found", "No video input with id " + inputId + "."};
    }
    source = enumerator_->open(info.stableKey);
    if (!source) {
      throw RpcFailure{"input_not_found", "The video input disappeared."};
    }
  }
  releaseSource("source_changed");
  std::string errorCode;
  std::string error;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    profile_ = parseEncodeProfile(profile);
    input_ = info;
    hasInput_ = true;
    lastErrorCode_.clear();
    lastErrorMessage_.clear();
    tracker_ = VideoSignalTracker();
    encoderConfigured_ = false;
    encoderRetry_.reset();
    source_ = std::move(source);
    if (!source_->start([this](const CapturedFrame &frame) { onFrame(frame); }, errorCode, error)) {
      source_.reset();
      hasInput_ = false;
      setErrorLocked(errorCode, error);
    } else if (inputId.rfind("synthetic:", 0) != 0) {
      startAudioLocked(info);
    }
  }
  if (!errorCode.empty()) {
    throw RpcFailure{errorCode, error};
  }
  emitStatus();
}

void PgmEngine::clearSource() { releaseSource("source_changed"); }

void PgmEngine::releaseSource(const std::string &recordingReason) {
  finishRecording(recordingReason);
  std::unique_ptr<VideoSource> source;
  std::unique_ptr<VideoEncoder> encoder;
  std::unique_ptr<AudioSource> audio;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    source = std::move(source_);
    encoder = std::move(encoder_);
    audio = detachAudioLocked();
    hasInput_ = false;
    encoderConfigured_ = false;
    encoderRetry_.reset();
    tracker_ = VideoSignalTracker();
  }
  if (audio) {
    // Outside mutex_, like the video source: stop() may wait for a sink call
    // in flight, and that call takes the mutex.
    audio->stop();
  }
  if (source) {
    source->stop();
  }
  if (encoder) {
    encoder->flush();
  }
  emitStatus();
}

void PgmEngine::startAudioLocked(const VideoInputInfo &video) {
  audioSource_ = createPairedAudioSource(video.displayName, video.deviceId);
  if (!audioSource_) {
    return;
  }
  opus_ = std::make_unique<OpusAudioEncoder>();
  if (!opus_->ready()) {
    audioSource_.reset();
    opus_.reset();
    return;
  }
  opus_->onPacket = [this](EncodedAudioPacket &&packet) { publisher_->sendAudio(packet); };
  std::string code;
  std::string error;
  if (!audioSource_->start([this](const AudioChunk &chunk) {
        recorder_.appendAudio(chunk);
        std::lock_guard<std::mutex> lock(mutex_);
        if (opus_) {
          opus_->push(chunk);
        }
      }, code, error)) {
    emitHelperEvent("{\"type\":\"pgm_audio_unavailable\",\"code\":\"" + jsonEscape(code) + "\",\"message\":\"" + jsonEscape(error) + "\"}");
    audioSource_.reset();
    opus_.reset();
    return;
  }
  audioRunning_ = true;
}

std::unique_ptr<AudioSource> PgmEngine::detachAudioLocked() {
  opus_.reset();
  audioRunning_ = false;
  return std::move(audioSource_);
}

bool PgmEngine::ensureEncoderForSignalLocked(std::string &errorCode, std::string &error) {
  const VideoSignal &signal = tracker_.signal();
  if (signal.noSignal || signal.width == 0 || signal.fpsNum == 0) {
    return false;
  }
  const EncodeTarget target = selectEncodeTarget(signal.width, signal.height, signal.fpsNum, signal.fpsDen, profile_);
  if (encoderConfigured_ && encoder_ && target.width == target_.width && target.height == target_.height &&
      target.fpsNum == target_.fpsNum && target.fpsDen == target_.fpsDen) {
    return true;
  }
  if (!encoderRetry_.attemptDue(target, monotonicNowNs())) {
    // This setup failed a moment ago and the failure is reported; no error code, the caller only drops the frame.
    return false;
  }
  if (!encoder_) {
    encoder_ = createHardwareEncoder();
    if (!encoder_) {
      errorCode = "encoder_unavailable";
      error = "No hardware encoder on this platform.";
      encoderRetry_.onFailure(target, monotonicNowNs());
      return false;
    }
    encoder_->onAccessUnit = [this](EncodedAccessUnit &&unit) { onAccessUnit(std::move(unit)); };
  }
  if (!encoder_->configure(target, errorCode, error)) {
    encoderConfigured_ = false;
    // The interval counts from the end of the attempt: a setup that fails slowly is not tried again at once.
    encoderRetry_.onFailure(target, monotonicNowNs());
    return false;
  }
  target_ = target;
  encoderConfigured_ = true;
  encoderRetry_.reset();
  encodeFailures_.reset();
  keyframeWanted_.store(true);
  // Says which encoder was picked; on Windows that is the encoder MFT the search ended up with.
  const EncoderInfo info = encoder_->info();
  emitHelperEvent("{\"type\":\"pgm_encoder_configured\",\"width\":" + std::to_string(target.width) + ",\"height\":" +
                  std::to_string(target.height) + ",\"fps_num\":" + std::to_string(target.fpsNum) + ",\"fps_den\":" +
                  std::to_string(target.fpsDen) + ",\"bitrate_kbps\":" + std::to_string(target.bitrateKbps) +
                  ",\"backend\":\"" + jsonEscape(info.backend) + "\",\"hardware\":" + (info.hardware ? "true" : "false") +
                  encoderDetailJsonMembers(info) + "}");
  return true;
}

void PgmEngine::restartEncoderLocked(bool encoderBroken) {
  // encode() kept failing (common/encode_failure_policy.h): the encoder has lost its session (invalid
  // VideoToolbox session, failed Media Foundation session after MEError) or is not coming back by itself.
  // A fresh encoder object; the next frame sets it up through ensureEncoderForSignalLocked(), which forces
  // a keyframe. The retry pause is cleared: the failure was in encoding, not in setting up.
  const uint64_t restarts = encoderRestarts_.fetch_add(1) + 1;
  encoder_.reset();
  encoderConfigured_ = false;
  encodeFailures_.reset();
  encoderRetry_.reset();
  keyframeWanted_.store(true);
  emitHelperEvent(std::string("{\"type\":\"pgm_encoder_restarted\",\"reason\":\"") +
                  (encoderBroken ? "encoder_broken" : "encode_failed") + "\",\"encoder_restarts\":" + std::to_string(restarts) + "}");
}

void PgmEngine::onFrame(const CapturedFrame &frame) {
  capturedFrames_.fetch_add(1);
  bool statusChanged = false;
  VideoEncoder *encoder = nullptr;
  bool forceKey = false;
  std::shared_ptr<VideoEncoder> recordingEncoder;
  RecordingGateDecision recording;
  bool recordingFpsChanged = false;
  std::string signalForEvent;
  std::string recordingForEvent;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    if (!hasInput_) {
      return;
    }
    const bool signalChanged = tracker_.onFrame(frame.width, frame.height, frame.pixelFormat, frame.captureNs);
    if (signalChanged) {
      emitHelperEvent("{\"type\":\"pgm_signal\",\"signal\":" + signalJsonLocked() + "}");
      std::string code;
      std::string error;
      // A changed signal is tried at once, whatever failed before.
      encoderRetry_.reset();
      if (!ensureEncoderForSignalLocked(code, error) && !code.empty()) {
        setErrorLocked(code, error);
      } else if (!lastErrorCode_.empty() && code.empty()) {
        lastErrorCode_.clear();
        lastErrorMessage_.clear();
      }
      statusChanged = true;
    }
    if (!encoderConfigured_) {
      // Frame rate not measured yet (first frames) or encoder failed: nothing to encode into.
      // A failed setup is not repeated on every frame: without a signal change it is tried
      // again once per kEncoderRetryIntervalNs (common/encoder_retry_backoff.h).
      std::string code;
      std::string error;
      if (ensureEncoderForSignalLocked(code, error)) {
        statusChanged = true;
      } else {
        droppedFrames_.fetch_add(1);
        if (!code.empty() && lastErrorCode_ != code) {
          setErrorLocked(code, error);
          statusChanged = true;
        }
      }
    }
    keepLatestFrameLocked(frame);
    // Live preview: viewers only. The recording no longer keeps this encoder running (ADR-0006).
    if (RecordingSignalGate::shouldEncodePreview(publisher_->viewerCount(), encoderConfigured_)) {
      encoder = encoder_.get();
      forceKey = keyframeWanted_.exchange(false);
    }
    if (recordingEncoder_) {
      recording = recordingGate_.onFrame(frame.width, frame.height, frame.pixelFormat);
      if (signalChanged) {
        recordingFpsChanged = recordingGate_.fpsChanged(tracker_.signal().fpsNum, tracker_.signal().fpsDen);
      }
      if (recording.encode) {
        recordingEncoder = recordingEncoder_;
      }
      if (recording.mismatchStarted || recording.mismatchEnded || recordingFpsChanged) {
        signalForEvent = signalJsonLocked();
        // The geometry the recording is bound to, including the pixel format the gate compares against.
        recordingForEvent = recordingEncoderJsonLocked();
        recordingForEvent.back() = ',';
        recordingForEvent += "\"pixel_format\":\"" + jsonEscape(recordingSignal_.pixelFormat) + "\"}";
      }
    }
  }
  if (encoder != nullptr) {
    if (encoder->encode(frame, forceKey)) {
      encodeFailures_.onSuccess();
    } else {
      droppedFrames_.fetch_add(1);
      if (forceKey) {
        keyframeWanted_.store(true);  // the request (PLI, new viewer) outlives the frame that failed
      }
      const bool broken = encoder->broken();
      if (encodeFailures_.onFailure(broken)) {
        std::lock_guard<std::mutex> lock(mutex_);
        if (encoder_.get() == encoder) {
          restartEncoderLocked(broken);
          statusChanged = true;
        }
      }
    }
  }
  if (recordingEncoder) {
    encodeRecordingFrame(recordingEncoder, frame, recording.forceKeyframe);
  }
  if (recording.mismatchStarted || recording.mismatchEnded) {
    // Signal change during a recording is a gap, the file stays valid: frames
    // are skipped until the start geometry returns (then a forced keyframe).
    emitHelperEvent(std::string("{\"type\":\"pgm_recording_signal_mismatch\",\"phase\":\"") +
                    (recording.mismatchStarted ? "started" : "ended") + "\",\"signal\":" + signalForEvent +
                    ",\"recording\":" + recordingForEvent + "}");
  }
  if (recordingFpsChanged) {
    emitHelperEvent("{\"type\":\"pgm_recording_fps_changed\",\"signal\":" + signalForEvent + "}");
  }
  if (statusChanged) {
    emitStatus();
  }
}

void PgmEngine::encodeRecordingFrame(const std::shared_ptr<VideoEncoder> &encoder, const CapturedFrame &frame, bool forceKeyframe) {
  if (recordingPolicyFor_.lock() != encoder) {
    recordingPolicyFor_ = encoder;
    recordingEncodeFailures_.reset();
    recordingEncoderRetry_.reset();
    recordingEncoderLost_ = false;
  }
  recordingAttempts_.fetch_add(1);
  if (!recordingEncoderLost_) {
    if (encoder->encode(frame, forceKeyframe)) {
      recordingEncodeFailures_.onSuccess();
      return;
    }
    if (forceKeyframe) {
      encoder->requestKeyframe();  // outlives the frame that failed
    }
    recordingEncoderLost_ = recordingEncodeFailures_.onFailure(encoder->broken());
  }
  recordingDropped_.fetch_add(1);
  // recordingTarget_ is fixed while recordingEncoder_ is set, which the caller saw under mutex_.
  if (!recordingEncoderLost_ || !recordingEncoderRetry_.attemptDue(recordingTarget_, monotonicNowNs())) {
    return;
  }
  // A fresh session in the same encoder, so the recording goes on with a keyframe in the same file. Outside
  // mutex_ like the set-up in recordingStart(). When it keeps failing the watchdog ends the recording.
  std::string code;
  std::string error;
  const bool configured = encoder->configure(recordingTarget_, code, error);
  if (configured) {
    recordingEncoderLost_ = false;
    recordingEncoderRetry_.reset();
  } else {
    recordingEncoderRetry_.onFailure(recordingTarget_, monotonicNowNs());
  }
  emitHelperEvent(std::string("{\"type\":\"pgm_recording_encoder_restarted\",\"ok\":") + (configured ? "true" : "false") +
                  ",\"dropped\":" + std::to_string(recordingDropped_.load()) + ",\"error\":" +
                  (error.empty() ? "null" : "\"" + jsonEscape(error) + "\"") + "}");
}

void PgmEngine::endFailedRecording() {
  recorder_.checkVolume();
  const RecordingStatus status = recorder_.status();
  if (!status.active) {
    return;
  }
  bool stalled = false;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    stalled = recordingEncoder_ && recordingWatchdog_.onTick(monotonicNowNs(), recordingAttempts_.load(), status.frames);
  }
  if (stalled) {
    recorder_.fail(kRecordingStalled, "The recording no longer received any pictures.");
  }
  if (stalled || !status.failure.empty()) {
    finishRecording(kRecordingStalled);
    emitStatus();
  }
}

void PgmEngine::onAccessUnit(EncodedAccessUnit &&unit) {
  encodedFrames_.fetch_add(1);
  encodedBytes_.fetch_add(unit.annexB.size());
  publisher_->sendVideo(unit);
  releaseEncodedSample(unit);
}

void PgmEngine::onRecordingAccessUnit(EncodedAccessUnit &&unit) {
  recordingFrames_.fetch_add(1);
  recordingBytes_.fetch_add(unit.annexB.size());
  recorder_.appendVideo(unit);
  releaseEncodedSample(unit);
}

void PgmEngine::keepLatestFrameLocked(const CapturedFrame &frame) {
  // A frame that cannot be retained leaves the previous snapshot frame in place.
  if (std::shared_ptr<const RetainedFrame> retained = retainFrame(frame)) {
    latestFrame_ = std::move(retained);
  }
}

std::string PgmEngine::recordingEncoderJsonLocked() const {
  std::ostringstream out;
  out << "{\"profile\":\"" << (recordingTarget_.h264Profile == H264Profile::High ? "high" : "main") << "\",\"bitrate_kbps\":"
      << recordingTarget_.bitrateKbps << ",\"width\":" << recordingTarget_.width << ",\"height\":" << recordingTarget_.height
      << ",\"fps_num\":" << recordingTarget_.fpsNum << ",\"fps_den\":" << recordingTarget_.fpsDen << "}";
  return out.str();
}

std::string PgmEngine::recordingJsonLocked() const {
  const RecordingStatus rec = recorder_.status();
  std::ostringstream out;
  out << "{\"active\":" << (rec.active ? "true" : "false") << ",\"file_path\":"
      << (rec.filePath.empty() ? "null" : "\"" + jsonEscape(rec.filePath) + "\"") << ",\"started_at_ms\":"
      << (rec.active ? std::to_string(rec.startedAtMs) : "null") << ",\"bytes\":" << rec.bytes << ",\"error\":"
      << (rec.error.empty() ? "null" : "\"" + jsonEscape(rec.error) + "\"");
  if (rec.active && recordingEncoder_) {
    out << ",\"profile\":\"" << (recordingTarget_.h264Profile == H264Profile::High ? "high" : "main") << "\",\"bitrate_kbps\":"
        << recordingTarget_.bitrateKbps << ",\"width\":" << recordingTarget_.width << ",\"height\":" << recordingTarget_.height
        << ",\"fps_num\":" << recordingTarget_.fpsNum << ",\"fps_den\":" << recordingTarget_.fpsDen << ",\"frames\":"
        << recordingFrames_.load();
  }
  out << "}";
  return out.str();
}

std::string PgmEngine::recordingStart(const std::string &filePath) {
  if (!Mp4Recorder::supported()) {
    throw RpcFailure{"recording_unsupported", "Recording the program is not supported on this platform yet."};
  }
  std::lock_guard<std::mutex> lifecycle(recordingLifecycleMutex_);
  bool audio = false;
  VideoSignal signal;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    if (!hasInput_) {
      throw RpcFailure{"pgm_no_signal", "No program source is selected."};
    }
    if (recordingEncoder_ || recorder_.isActive()) {
      throw RpcFailure{"recording_failed", "A recording is already running."};
    }
    signal = tracker_.signal();
    if (signal.noSignal || signal.width == 0 || signal.fpsNum == 0) {
      throw RpcFailure{"pgm_no_signal", "The program signal is not measured yet."};
    }
    audio = audioRunning_;
  }
  // Own archive encoder (ADR-0006): H.264 High at the recorder policy bitrate,
  // source geometry at the source rate, independent of the viewer profile.
  // Created and configured outside mutex_ so the session setup never stalls
  // the capture queue; hardware only, failure surfaces as encoder_unavailable.
  const EncodeTarget target = selectRecordingTarget(signal.width, signal.height, signal.fpsNum, signal.fpsDen);
  std::shared_ptr<VideoEncoder> encoder;
  encoder = createHardwareEncoder();
  if (!encoder) {
    throw RpcFailure{"encoder_unavailable", "No hardware encoder on this platform."};
  }
  encoder->onAccessUnit = [this](EncodedAccessUnit &&unit) { onRecordingAccessUnit(std::move(unit)); };
  std::string code;
  std::string error;
  if (!encoder->configure(target, code, error)) {
    throw RpcFailure{code.empty() ? "encoder_unavailable" : code, error};
  }
  const uint32_t fps = target.fpsDen > 0 ? (target.fpsNum + target.fpsDen - 1) / target.fpsDen : 30;
  const auto codec = broadify::helper::RecordingCodec::H264;
  const RecordingVolumeLimits limits{broadify::helper::recorderMinFreeDiskBytes(codec, target.width, target.height, fps),
                                     broadify::helper::recorderStopFreeDiskBytes(codec, target.width, target.height, fps)};
  if (!recorder_.start(filePath, audio, limits, error)) {
    throw RpcFailure{recorder_.status().failure == kRecordingDiskFull ? "recording_disk_full" : "recording_failed", error};
  }
  std::string recordingJson;
  std::string encoderJson;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    recordingTarget_ = target;
    recordingSignal_ = signal;
    recordingGate_.arm(signal.width, signal.height, signal.pixelFormat, signal.fpsNum, signal.fpsDen);
    recordingFrames_.store(0);
    recordingBytes_.store(0);
    recordingDropped_.store(0);
    recordingAttempts_.store(0);
    recordingWatchdog_.arm(monotonicNowNs());
    recordingFps_ = 0.0;
    recordingKbps_ = 0.0;
    encoder->requestKeyframe();  // the file opens on this IDR
    recordingEncoder_ = std::move(encoder);
    encoderJson = recordingEncoderJsonLocked();
    recordingJson = recordingJsonLocked();
  }
  // Event fields mirror pgm_status.recording so the bridge can merge them without a status round trip.
  emitHelperEvent("{\"type\":\"pgm_recording\",\"active\":true,\"file_path\":\"" + jsonEscape(filePath) + "\"," +
                  encoderJson.substr(1));
  emitStatus();
  return recordingJson;
}

RecordingResult PgmEngine::finishRecording(const std::string &reason) {
  std::lock_guard<std::mutex> lifecycle(recordingLifecycleMutex_);
  std::shared_ptr<VideoEncoder> encoder;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    encoder = std::move(recordingEncoder_);
    recordingGate_.reset();
  }
  if (encoder) {
    // Synchronous: every pending access unit reaches the recorder before it closes the file.
    encoder->flush();
  }
  const RecordingStatus before = recorder_.status();
  if (!before.active) {
    return RecordingResult{};
  }
  const RecordingResult result = recorder_.stop();
  encoder.reset();
  const std::string error = before.failure.empty() ? result.error : before.error;
  emitHelperEvent(std::string("{\"type\":\"pgm_recording\",\"active\":false,\"ok\":") + (result.ok ? "true" : "false") +
                  ",\"reason\":\"" + jsonEscape(before.failure.empty() ? reason : before.failure) + "\",\"file_path\":" +
                  (result.filePath.empty() ? "null" : "\"" + jsonEscape(result.filePath) + "\"") + ",\"error\":" +
                  (error.empty() ? "null" : "\"" + jsonEscape(error) + "\"") + "}");
  return result;
}

std::string PgmEngine::recordingStop() {
  const RecordingResult result = finishRecording("stopped");
  emitStatus();
  if (!result.ok) {
    throw RpcFailure{"recording_failed", result.error};
  }
  std::lock_guard<std::mutex> lock(mutex_);
  return recordingJsonLocked();
}

std::string PgmEngine::recordingStatusJson() {
  std::lock_guard<std::mutex> lock(mutex_);
  return recordingJsonLocked();
}

std::string PgmEngine::snapshotJson(double quality) {
  std::shared_ptr<const RetainedFrame> frame;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    frame = latestFrame_;
  }
  if (!frame) {
    throw RpcFailure{"pgm_no_signal", "No frame has arrived yet."};
  }
  uint32_t width = 0;
  uint32_t height = 0;
  const double clamped = quality < 0.3 ? 0.3 : (quality > 0.95 ? 0.95 : quality);
  const std::string base64 = jpegBase64FromFrame(frame->frame(), clamped, width, height);
  frame.reset();
  if (base64.empty()) {
    throw RpcFailure{"snapshot_failed", "The frame could not be encoded as JPEG."};
  }
  return "{\"jpeg_base64\":\"" + base64 + "\",\"width\":" + std::to_string(width) + ",\"height\":" + std::to_string(height) +
         ",\"captured_at_ms\":" + std::to_string(std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::system_clock::now().time_since_epoch()).count()) + "}";
}

void PgmEngine::housekeeping() {
  uint64_t lastPerf = monotonicNowNs();
  uint64_t lastCaptured = 0;
  uint64_t lastEncoded = 0;
  uint64_t lastBytes = 0;
  uint64_t lastRecordingFrames = 0;
  uint64_t lastRecordingBytes = 0;
  while (running_.load()) {
    std::this_thread::sleep_for(std::chrono::milliseconds(500));
    bool changed = false;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      if (hasInput_ && tracker_.onTick(monotonicNowNs())) {
        emitHelperEvent("{\"type\":\"pgm_signal\",\"signal\":" + signalJsonLocked() + "}");
        changed = true;
      }
    }
    if (publisher_->reapDead() > 0) {
      changed = true;
    }
    endFailedRecording();
    const uint64_t now = monotonicNowNs();
    if (now - lastPerf >= 1'000'000'000ULL) {
      const double seconds = static_cast<double>(now - lastPerf) / 1e9;
      const uint64_t captured = capturedFrames_.load();
      const uint64_t encoded = encodedFrames_.load();
      const uint64_t bytes = encodedBytes_.load();
      const uint64_t recordingFrames = recordingFrames_.load();
      const uint64_t recordingBytes = recordingBytes_.load();
      {
        std::lock_guard<std::mutex> lock(mutex_);
        captureFps_ = static_cast<double>(captured - lastCaptured) / seconds;
        encodeFps_ = static_cast<double>(encoded - lastEncoded) / seconds;
        bitrateKbps_ = static_cast<double>(bytes - lastBytes) * 8.0 / 1000.0 / seconds;
        // Counters restart at zero with every recording; a lower value means a new recording began.
        recordingFps_ = recordingFrames >= lastRecordingFrames ? static_cast<double>(recordingFrames - lastRecordingFrames) / seconds : 0.0;
        recordingKbps_ = recordingBytes >= lastRecordingBytes ? static_cast<double>(recordingBytes - lastRecordingBytes) * 8.0 / 1000.0 / seconds : 0.0;
      }
      lastCaptured = captured;
      lastEncoded = encoded;
      lastBytes = bytes;
      lastRecordingFrames = recordingFrames;
      lastRecordingBytes = recordingBytes;
      lastPerf = now;
      if (config_.logPerf) {
        emitHelperEvent("{\"type\":\"pgm_perf\",\"perf\":" + perfJson() + "}");
      }
    }
    if (changed) {
      emitStatus();
    }
  }
}

std::string PgmEngine::viewerOffer(const ViewerOfferRequest &request) {
  bool audio = false;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    if (!hasInput_) {
      throw RpcFailure{"pgm_no_signal", "No program source is selected."};
    }
    audio = audioRunning_;
    if (!request.profile.empty()) {
      profile_ = parseEncodeProfile(request.profile);
    }
  }
  const std::string answer = publisher_->addViewer(request, audio);
  emitStatus();
  return answer;
}

void PgmEngine::viewerClose(const std::string &viewerId) {
  publisher_->removeViewer(viewerId);
  emitStatus();
}

}  // namespace broadify::pgm
