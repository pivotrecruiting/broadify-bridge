#include "capture/camera_synthetic.h"

#include "capture/camera_set_plan.h"
#include "capture/camera_startup_grace.h"
#include "capture/camera_warm_switch.h"
#include "util/helper_event_log.h"
#include "util/json_utils.h"

#include <algorithm>
#include <limits>
#include <sstream>
#include <thread>
#include <utility>

namespace broadify::meeting {
namespace {

using std::chrono::steady_clock;

uint64_t timePointNs(steady_clock::time_point at) {
  return static_cast<uint64_t>(
      std::chrono::duration_cast<std::chrono::nanoseconds>(at.time_since_epoch()).count());
}

steady_clock::duration frameInterval(uint32_t fps) {
  return std::chrono::duration_cast<steady_clock::duration>(
      std::chrono::nanoseconds(1'000'000'000ll / (fps == 0u ? 30 : fps)));
}

// The macOS backend's event of a camera session (camera_set_controller.cpp).
void emitCameraSessionEvent(const char *type, int cameraIndex, const std::string &reason) {
  std::ostringstream event;
  event << "{\"type\":\"" << type << "\",\"camera_index\":" << cameraIndex;
  if (!reason.empty()) {
    event << ",\"reason\":\"" << jsonEscape(reason) << "\"";
  }
  event << "}";
  emitHelperEvent(event.str());
}

// A colour of its own (FNV-1a of the key) for a device plugged in by script.
std::array<uint8_t, 3> colorForKey(const std::string &stableKey) {
  uint32_t hash = 2166136261u;
  for (const char ch : stableKey) {
    hash = (hash ^ static_cast<uint8_t>(ch)) * 16777619u;
  }
  return {static_cast<uint8_t>(hash), static_cast<uint8_t>(hash >> 8u),
          static_cast<uint8_t>(hash >> 16u)};
}

}  // namespace

std::vector<SyntheticCameraDevice> SyntheticCameraSource::defaultDevices() {
  SyntheticCameraDevice first;
  first.stableKey = "synthetic-camera-1";
  first.label = "Synthetic Camera 1";
  first.color = {200, 40, 40};
  SyntheticCameraDevice second;
  second.stableKey = "synthetic-camera-2";
  second.label = "Synthetic Camera 2";
  second.color = {40, 160, 60};
  return {first, second};
}

SyntheticCameraSource::SyntheticCameraSource(std::vector<SyntheticCameraDevice> devices,
                                             Clock clock)
    : clock_(clock ? std::move(clock) : Clock([] { return steady_clock::now(); })) {
  for (SyntheticCameraDevice &device : devices) {
    order_.push_back(device.stableKey);
    devices_[device.stableKey] = std::move(device);
  }
}

// --- Script -------------------------------------------------------------------

void SyntheticCameraSource::setDeviceOrder(const std::vector<std::string> &stableKeys) {
  std::lock_guard<std::mutex> lock(mutex_);
  changeScriptLocked([&] {
    for (const std::string &key : stableKeys) {
      if (devices_.count(key) == 0u) {
        SyntheticCameraDevice device;
        device.stableKey = key;
        device.label = key;
        device.color = colorForKey(key);
        devices_[key] = std::move(device);
      }
    }
    order_ = stableKeys;
  });
}

bool SyntheticCameraSource::updateDevice(
    const std::string &stableKey,
    const std::function<void(SyntheticCameraDevice &)> &change) {
  std::lock_guard<std::mutex> lock(mutex_);
  const auto device = devices_.find(stableKey);
  if (device == devices_.end()) {
    return false;
  }
  changeScriptLocked([&] {
    change(device->second);
    device->second.stableKey = stableKey;
  });
  return true;
}

void SyntheticCameraSource::setMicrophonePermission(const std::string &status) {
  std::lock_guard<std::mutex> lock(mutex_);
  microphoneStatus_ = status;
}

SyntheticCameraCounters SyntheticCameraSource::counters() const {
  SyntheticCameraCounters counters;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    counters = counters_;
  }
  for (const auto &[stableKey, sessions] : cameraSessions()) {
    if (sessions.opens > 0u) {
      counters.opens[stableKey] = static_cast<int>(sessions.opens);
    }
    if (sessions.closes > 0u) {
      counters.closes[stableKey] = static_cast<int>(sessions.closes);
    }
  }
  return counters;
}

bool SyntheticCameraSource::audioLevelsEnabled() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return audioLevelsEnabled_;
}

std::string SyntheticCameraSource::applyFaultRequest(const std::string &request,
                                                     std::string &error) {
  const std::string stableKey = extractStringField(request, "stable_key");
  const bool changesScript = hasField(request, "delivering") ||
                             hasField(request, "open_delay_ms") ||
                             hasField(request, "open_fails") ||
                             hasField(request, "first_frame_delay_ms") ||
                             hasField(request, "startup_gap_ms");
  if (changesScript && stableKey.empty()) {
    error = "stable_key is required to change a device script.";
    return "";
  }
  if (hasField(request, "devices")) {
    setDeviceOrder(extractStringArrayField(request, "devices"));
  }
  if (changesScript &&
      !updateDevice(stableKey, [&request](SyntheticCameraDevice &device) {
        device.delivering = extractBoolField(request, "delivering", device.delivering);
        device.openDelay = std::chrono::milliseconds(std::max(
            0, extractIntField(request, "open_delay_ms",
                               static_cast<int>(device.openDelay.count()))));
        device.openFails = extractBoolField(request, "open_fails", device.openFails);
        device.firstFrameDelay = std::chrono::milliseconds(std::max(
            0, extractIntField(request, "first_frame_delay_ms",
                               static_cast<int>(device.firstFrameDelay.count()))));
        device.startupGap = std::chrono::milliseconds(std::max(
            0, extractIntField(request, "startup_gap_ms",
                               static_cast<int>(device.startupGap.count()))));
      })) {
    error = "Unknown synthetic camera: " + stableKey;
    return "";
  }
  std::lock_guard<std::mutex> lock(mutex_);
  return "{\"devices\":" + devicesJsonLocked() + "}";
}

// --- CameraSource -------------------------------------------------------------

std::vector<CameraInfo> SyntheticCameraSource::listCameras() {
  std::lock_guard<std::mutex> lock(mutex_);
  ++counters_.listCalls;
  settlePendingProgramLocked(now());
  std::vector<CameraInfo> cameras;
  for (size_t index = 0; index < order_.size(); ++index) {
    const SyntheticCameraDevice &device = devices_.at(order_[index]);
    CameraInfo info;
    info.cameraIndex = static_cast<int>(index);
    info.label = device.label;
    info.cameraId = device.stableKey;
    info.displayName = device.label;
    info.stableKey = device.stableKey;
    info.backend = "synthetic";
    info.deviceName = device.label;
    info.available = true;
    info.active = running_ && programIndex_ == info.cameraIndex;
    info.uhdFps = device.uhdFps;
    info.hasUhdMode = device.hasUhdMode;
    cameras.push_back(std::move(info));
  }
  // Like the macOS backend: a successful enumeration clears the live error.
  lastError_.clear();
  return cameras;
}

bool SyntheticCameraSource::selectCamera(int cameraIndex) {
  std::lock_guard<std::mutex> lock(mutex_);
  settlePendingProgramLocked(now());
  if (listedDeviceLocked(cameraIndex) == nullptr) {
    lastError_ = "Requested camera index is not available.";
    return false;
  }
  if (running_ && streams_.count(cameraIndex) == 0u) {
    lastError_ = "Requested camera is not open; start it instead of selecting it.";
    return false;
  }
  cancelPendingProgramLocked();
  programIndex_ = cameraIndex;
  lastError_.clear();
  return true;
}

bool SyntheticCameraSource::start(int cameraIndex, uint32_t width, uint32_t height,
                                  uint32_t fps) {
  WarmStartTarget target;
  WarmStartAction action = WarmStartAction::OpenFresh;
  int resolvedIndex = cameraIndex;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    ++counters_.startCalls;
    counters_.startedIndices.push_back(cameraIndex);
    if (resolvedIndex < 0) {
      resolvedIndex = programIndex_;
    }
    const SyntheticCameraDevice *device = listedDeviceLocked(resolvedIndex);
    if (device == nullptr) {
      lastError_ = "Requested camera index is not available.";
      return false;
    }
    const TimePoint at = now();
    // A new start replaces a pending switch.
    settlePendingProgramLocked(at);
    cancelPendingProgramLocked();
    const auto open = streams_.find(resolvedIndex);
    if (open != streams_.end()) {
      Stream &stream = open->second;
      advanceLocked(stream, at);
      target.open = true;
      target.isProgram = programIndex_ == resolvedIndex;
      target.sameSize = stream.stableKey == device->stableKey && stream.width == width &&
                        stream.height == height && stream.fps == fps;
      target.hasFrame = stream.frames > 0u;
      target.lastFrameNs = timePointNs(stream.lastFrameAt);
      target.starting = at < cameraStartupGraceEnd(stream.openedAt, stream.firstFrameAt);
    }
    action = decideWarmStart(running_, target, timePointNs(at));
    if (action == WarmStartAction::SwitchPointer) {
      programIndex_ = resolvedIndex;
      lastError_.clear();
      return true;
    }
    if (action == WarmStartAction::SwitchOnFrame) {
      awaitProgramLocked(resolvedIndex, open->second);
      lastError_.clear();
      return true;
    }
    if (action == WarmStartAction::CloseAndOpen) {
      closeStreamLocked(open->second);
      streams_.erase(open);
    }
  }
  switch (action) {
    case WarmStartAction::OpenFresh:
      return applySet({resolvedIndex}, width, height, fps);
    case WarmStartAction::OpenAndSwap:
      return openAndTakeProgram(resolvedIndex, width, height, fps, /*awaitFirstFrame=*/true);
    case WarmStartAction::CloseAndOpen:
      // Nothing to protect when the stale camera was the program itself.
      return openAndTakeProgram(resolvedIndex, width, height, fps,
                                /*awaitFirstFrame=*/!target.isProgram);
    case WarmStartAction::SwitchPointer:
    case WarmStartAction::SwitchOnFrame:
      break;
  }
  return false;
}

bool SyntheticCameraSource::startSet(const std::vector<int> &cameraIndices, uint32_t width,
                                     uint32_t height, uint32_t fps) {
  {
    std::lock_guard<std::mutex> lock(mutex_);
    ++counters_.startSetCalls;
    counters_.lastStartSetIndices = cameraIndices;
  }
  return applySet(cameraIndices, width, height, fps);
}

bool SyntheticCameraSource::reopen(uint32_t width, uint32_t height, uint32_t fps) {
  std::vector<int> indices;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    ++counters_.reopenCalls;
    if (!running_) {
      lastError_ = "No active camera to reopen.";
      return false;
    }
    indices.push_back(programIndex_);
    for (const auto &entry : streams_) {
      if (entry.first != programIndex_) {
        indices.push_back(entry.first);
      }
    }
  }
  return applySet(indices, width, height, fps);
}

bool SyntheticCameraSource::recoverCamera(int cameraIndex, uint32_t width, uint32_t height,
                                          uint32_t fps) {
  std::lock_guard<std::mutex> lock(mutex_);
  ++counters_.recoverCalls;
  // A frame before the reopen still settles a pending switch; the reopen
  // gives up one that still waits (the next read).
  settlePendingProgramLocked(now());
  const auto open = streams_.find(cameraIndex);
  if (!running_ || open == streams_.end()) {
    lastError_ = "Requested camera is not open.";
    return false;
  }
  const std::string stableKey = open->second.stableKey;
  closeStreamLocked(open->second);
  streams_.erase(open);
  std::optional<Stream> stream = openStreamLocked(stableKey, width, height, fps, now());
  if (!stream) {
    setStickyErrorLocked();
    return false;
  }
  streams_.emplace(cameraIndex, std::move(*stream));
  return true;
}

void SyntheticCameraSource::stop() {
  std::lock_guard<std::mutex> lock(mutex_);
  cancelPendingProgramLocked();
  for (const auto &entry : streams_) {
    closeStreamLocked(entry.second);
  }
  streams_.clear();
  running_ = false;
  stickyError_.clear();
  stickyErrorAtMs_ = 0u;
}

bool SyntheticCameraSource::isRunning() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return running_;
}

int SyntheticCameraSource::activeCameraIndex() const {
  std::lock_guard<std::mutex> lock(mutex_);
  settlePendingProgramLocked(now());
  return running_ ? programIndex_ : -1;
}

std::vector<int> SyntheticCameraSource::activeCameraSet() const {
  std::lock_guard<std::mutex> lock(mutex_);
  std::vector<int> indices;
  for (const auto &entry : streams_) {
    indices.push_back(entry.first);
  }
  return indices;
}

bool SyntheticCameraSource::setProgramCamera(int cameraIndex) {
  std::lock_guard<std::mutex> lock(mutex_);
  ++counters_.programSelectCalls;
  counters_.lastProgramSelectIndex = cameraIndex;
  settlePendingProgramLocked(now());
  if (streams_.count(cameraIndex) == 0u) {
    lastError_ = "Requested program camera is not open.";
    return false;
  }
  cancelPendingProgramLocked();
  programIndex_ = cameraIndex;
  lastError_.clear();
  return true;
}

bool SyntheticCameraSource::copyLatestFrame(VideoFrame &frame) {
  std::lock_guard<std::mutex> lock(mutex_);
  settlePendingProgramLocked(now());
  return copyFrameLocked(programIndex_, std::numeric_limits<uint64_t>::max(), frame);
}

bool SyntheticCameraSource::copyLatestFrameIfNew(uint64_t lastTimestampNs, VideoFrame &frame) {
  std::lock_guard<std::mutex> lock(mutex_);
  settlePendingProgramLocked(now());
  return copyFrameLocked(programIndex_, lastTimestampNs, frame);
}

bool SyntheticCameraSource::copyLatestFrameFrom(int cameraIndex, uint64_t lastTimestampNs,
                                                VideoFrame &frame) {
  std::lock_guard<std::mutex> lock(mutex_);
  return copyFrameLocked(cameraIndex, lastTimestampNs, frame);
}

std::string SyntheticCameraSource::lastError() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return lastError_;
}

std::string SyntheticCameraSource::stickyLastError() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return stickyError_;
}

uint64_t SyntheticCameraSource::stickyLastErrorAtMs() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return stickyErrorAtMs_;
}

std::optional<CameraCaptureFormat> SyntheticCameraSource::programCaptureFormat() const {
  std::lock_guard<std::mutex> lock(mutex_);
  settlePendingProgramLocked(now());
  const auto program = streams_.find(programIndex_);
  if (!running_ || program == streams_.end()) {
    return std::nullopt;
  }
  const Stream &stream = program->second;
  const SyntheticCameraDevice &device = devices_.at(stream.stableKey);
  if (device.activeFormat) {
    return device.activeFormat;
  }
  return CameraCaptureFormat{stream.width, stream.height, static_cast<double>(stream.fps),
                             stream.fps, "exact", std::nullopt};
}

std::string SyntheticCameraSource::cameraPermissionStatus() const {
  return "authorized";
}

std::string SyntheticCameraSource::requestCameraPermission() {
  return "authorized";
}

std::string SyntheticCameraSource::microphonePermissionStatus() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return microphoneStatus_;
}

void SyntheticCameraSource::setAudioLevelsEnabled(bool enabled) {
  std::lock_guard<std::mutex> lock(mutex_);
  audioLevelsEnabled_ = enabled;
}

std::string SyntheticCameraSource::activeCameraStableKey() const {
  std::lock_guard<std::mutex> lock(mutex_);
  settlePendingProgramLocked(now());
  const auto program = streams_.find(programIndex_);
  return running_ && program != streams_.end() ? program->second.stableKey : "";
}

std::vector<CameraStreamStatus> SyntheticCameraSource::openCameraStatus() const {
  std::lock_guard<std::mutex> lock(mutex_);
  const TimePoint at = now();
  settlePendingProgramLocked(at);
  std::vector<CameraStreamStatus> result;
  for (auto &entry : streams_) {
    Stream &stream = entry.second;
    advanceLocked(stream, at);
    CameraStreamStatus status;
    status.cameraIndex = entry.first;
    status.stableKey = stream.stableKey;
    status.frames = stream.frames;
    status.lastFrameAgeMs =
        stream.frames == 0u
            ? -1
            : static_cast<int64_t>(std::chrono::duration_cast<std::chrono::milliseconds>(
                                       at - stream.lastFrameAt)
                                       .count());
    status.latestFrameNs = stream.frames == 0u ? 0u : timePointNs(stream.lastFrameAt);
    status.sessionId = stream.sessionId;
    status.sessionStartedAt = stream.openedAt;
    result.push_back(std::move(status));
  }
  return result;
}

int SyntheticCameraSource::pendingProgramCameraIndex() const {
  std::lock_guard<std::mutex> lock(mutex_);
  settlePendingProgramLocked(now());
  return pendingProgram_ ? pendingProgram_->cameraIndex : -1;
}

bool SyntheticCameraSource::cancelPendingProgramSwitch() {
  std::lock_guard<std::mutex> lock(mutex_);
  // A frame that already came has moved the program.
  settlePendingProgramLocked(now());
  const bool pending = pendingProgram_.has_value();
  cancelPendingProgramLocked();
  return pending;
}

std::map<int, float> SyntheticCameraSource::cameraAudioLevels() const {
  std::lock_guard<std::mutex> lock(mutex_);
  const TimePoint at = now();
  settlePendingProgramLocked(at);
  std::map<int, float> levels;
  for (auto &entry : streams_) {
    Stream &stream = entry.second;
    advanceLocked(stream, at);
    const bool awaited = pendingProgram_ && pendingProgram_->cameraIndex == entry.first;
    if (cameraHeardByAutoDirector(running_ && entry.first == programIndex_, stream.frames > 0u,
                                  awaited)) {
      levels[entry.first] =
          audioLevelsEnabled_ ? devices_.at(stream.stableKey).audioLevel : 0.0f;
    }
  }
  return levels;
}

// --- Internals ----------------------------------------------------------------

SyntheticCameraSource::TimePoint SyntheticCameraSource::now() const {
  return clock_();
}

// The macOS startSet (CameraSetController::openCameraSet) without devices:
// streams whose size or device changed are closed first, the missing ones
// are opened (one wait for the slowest), the ones no longer requested are
// closed in every case, and the call succeeds when any requested camera is
// open.
bool SyntheticCameraSource::applySet(const std::vector<int> &cameraIndices, uint32_t width,
                                     uint32_t height, uint32_t fps) {
  CameraSetPlan plan;
  std::vector<std::pair<int, std::string>> requested;
  std::vector<int> toOpen;
  std::string missing;
  int programBefore = -1;
  std::chrono::milliseconds delay{0};
  {
    std::lock_guard<std::mutex> lock(mutex_);
    // A set (or a re-plan) defines the program: it replaces a pending switch.
    settlePendingProgramLocked(now());
    cancelPendingProgramLocked();
    if (cameraIndices.empty()) {
      lastError_ = "No cameras requested.";
      return false;
    }
    for (const int index : cameraIndices) {
      const SyntheticCameraDevice *device = listedDeviceLocked(index);
      if (device == nullptr) {
        missing = "Requested camera index is not available.";
        continue;
      }
      requested.emplace_back(index, device->stableKey);
    }
    if (requested.empty()) {
      lastError_ = missing;
      return false;
    }
    std::map<int, OpenCameraStream> openStreams;
    for (const auto &entry : streams_) {
      openStreams[entry.first] = OpenCameraStream{entry.second.stableKey, entry.second.width,
                                                  entry.second.height, entry.second.fps};
    }
    programBefore = running_ ? programIndex_ : -1;
    plan = planCameraSet(openStreams, requested, width, height, fps);
    for (const int index : plan.reopen) {
      closeStreamLocked(streams_.at(index));
      streams_.erase(index);
    }
    toOpen = plan.reopen;
    toOpen.insert(toOpen.end(), plan.open.begin(), plan.open.end());
    delay = openDelayLocked(toOpen);
  }
  if (delay.count() > 0) {
    std::this_thread::sleep_for(delay);
  }

  std::lock_guard<std::mutex> lock(mutex_);
  const TimePoint at = now();
  std::string openError;
  for (const int index : toOpen) {
    const SyntheticCameraDevice *device = listedDeviceLocked(index);
    std::optional<Stream> stream =
        device == nullptr ? std::nullopt
                          : openStreamLocked(device->stableKey, width, height, fps, at);
    if (!stream) {
      openError = device == nullptr ? "Requested camera index is not available." : lastError_;
      continue;
    }
    streams_.insert_or_assign(index, std::move(*stream));
  }
  for (const int index : plan.close) {
    const auto open = streams_.find(index);
    if (open != streams_.end()) {
      closeStreamLocked(open->second);
      streams_.erase(open);
    }
  }
  std::vector<int> openIndices;
  for (const auto &entry : streams_) {
    openIndices.push_back(entry.first);
  }
  programIndex_ = resolveProgramIndexAfterSet(plan, openIndices, programBefore);
  running_ = !streams_.empty();
  const bool anyRequestedOpen =
      std::any_of(requested.begin(), requested.end(), [this](const auto &entry) {
        return streams_.count(entry.first) > 0u;
      });
  if (anyRequestedOpen) {
    stickyError_.clear();
    stickyErrorAtMs_ = 0u;
    lastError_ = !openError.empty() ? openError : missing;
  } else {
    lastError_ = !openError.empty() ? openError
                 : !missing.empty() ? missing
                                    : "No requested camera could be opened.";
    if (!running_) {
      setStickyErrorLocked();
    }
  }
  return anyRequestedOpen;
}

bool SyntheticCameraSource::openAndTakeProgram(int cameraIndex, uint32_t width,
                                               uint32_t height, uint32_t fps,
                                               bool awaitFirstFrame) {
  std::chrono::milliseconds delay{0};
  {
    std::lock_guard<std::mutex> lock(mutex_);
    delay = openDelayLocked({cameraIndex});
  }
  if (delay.count() > 0) {
    std::this_thread::sleep_for(delay);
  }
  std::lock_guard<std::mutex> lock(mutex_);
  const SyntheticCameraDevice *device = listedDeviceLocked(cameraIndex);
  if (device == nullptr) {
    lastError_ = "Requested camera index is not available.";
    setStickyErrorLocked();
    return false;
  }
  std::optional<Stream> stream =
      openStreamLocked(device->stableKey, width, height, fps, now());
  if (!stream) {
    setStickyErrorLocked();
    return false;
  }
  // The frame the macOS switch waits for comes within its wait. A program
  // pointer that already holds this index (the program camera's session was
  // gone) leaves no other camera to protect: no switch to wait for.
  const bool takesProgramNow =
      !awaitFirstFrame || programIndex_ == cameraIndex ||
      (deliversLocked(device->stableKey) &&
       device->firstFrameDelay <= kWarmStartFirstFrameTimeout);
  const auto replaced = streams_.find(cameraIndex);
  if (replaced != streams_.end()) {
    closeStreamLocked(replaced->second);
  }
  streams_.insert_or_assign(cameraIndex, std::move(*stream));
  running_ = true;
  lastError_.clear();
  if (!takesProgramNow) {
    // Open as a standby; the program moves to it on its first frame.
    awaitProgramLocked(cameraIndex, streams_.at(cameraIndex));
    return true;
  }
  programIndex_ = cameraIndex;
  stickyError_.clear();
  stickyErrorAtMs_ = 0u;
  return true;
}

void SyntheticCameraSource::awaitProgramLocked(int cameraIndex, const Stream &stream) {
  PendingProgram pending;
  pending.cameraIndex = cameraIndex;
  pending.stableKey = stream.stableKey;
  pending.sessionId = stream.sessionId;
  pending.framesBefore = stream.frames;
  pending.until =
      warmSwitchDeadline(cameraStartupGraceEnd(stream.openedAt, stream.firstFrameAt), now());
  pendingProgram_ = pending;
  emitCameraSessionEvent("camera_program_switch_pending", cameraIndex, "first_frame");
}

void SyntheticCameraSource::cancelPendingProgramLocked() {
  if (!pendingProgram_) {
    return;
  }
  const int cameraIndex = pendingProgram_->cameraIndex;
  pendingProgram_.reset();
  emitCameraSessionEvent("camera_program_switch_cancelled", cameraIndex, "replaced");
}

void SyntheticCameraSource::settlePendingProgramLocked(TimePoint at) const {
  if (!pendingProgram_) {
    return;
  }
  const PendingProgram pending = *pendingProgram_;
  const auto open = streams_.find(pending.cameraIndex);
  const std::string label = devices_.count(pending.stableKey) > 0u
                                ? devices_.at(pending.stableKey).label
                                : pending.stableKey;
  if (!running_ || open == streams_.end() || open->second.sessionId != pending.sessionId) {
    // The session ended before its frame (a stall reopen after its grace).
    pendingProgram_.reset();
    emitCameraSessionEvent("camera_first_frame_timeout", pending.cameraIndex, label);
    return;
  }
  // Only a frame by the end of the grace moves the program.
  Stream &stream = open->second;
  advanceLocked(stream, std::min(at, pending.until));
  if (stream.frames > pending.framesBefore) {
    pendingProgram_.reset();
    programIndex_ = pending.cameraIndex;
    emitCameraSessionEvent("camera_program_switched", pending.cameraIndex, "first_frame");
  } else if (at >= pending.until) {
    pendingProgram_.reset();
    emitCameraSessionEvent("camera_first_frame_timeout", pending.cameraIndex, label);
  }
}

const SyntheticCameraDevice *SyntheticCameraSource::listedDeviceLocked(int cameraIndex) const {
  if (cameraIndex < 0 || static_cast<size_t>(cameraIndex) >= order_.size()) {
    return nullptr;
  }
  return &devices_.at(order_[static_cast<size_t>(cameraIndex)]);
}

bool SyntheticCameraSource::deliversLocked(const std::string &stableKey) const {
  return devices_.at(stableKey).delivering &&
         std::find(order_.begin(), order_.end(), stableKey) != order_.end();
}

void SyntheticCameraSource::changeScriptLocked(const std::function<void()> &change) {
  const TimePoint at = now();
  settlePendingProgramLocked(at);
  std::map<int, bool> deliveredBefore;
  for (auto &entry : streams_) {
    advanceLocked(entry.second, at);
    deliveredBefore[entry.first] = deliversLocked(entry.second.stableKey);
  }
  change();
  for (auto &entry : streams_) {
    // Colour or active format may have changed: the picture is rebuilt.
    entry.second.picture.clear();
    if (!deliveredBefore[entry.first] && deliversLocked(entry.second.stableKey)) {
      // A session without a frame still waits for its slow first frame.
      entry.second.nextFrameAt =
          entry.second.frames == 0u
              ? std::max(at, entry.second.openedAt +
                                 devices_.at(entry.second.stableKey).firstFrameDelay)
              : at;
    }
  }
}

// Frames arrive every 1/fps from the session's first frame on while the device
// delivers; a reader that comes late finds the newest one. A slow start
// (firstFrameDelay, startupGap) delays the first frame and the second.
void SyntheticCameraSource::advanceLocked(Stream &stream, TimePoint at) const {
  if (!deliversLocked(stream.stableKey) || at < stream.nextFrameAt) {
    return;
  }
  if (stream.frames == 0u) {
    stream.firstFrameAt = stream.nextFrameAt;
  }
  const std::chrono::milliseconds startupGap = devices_.at(stream.stableKey).startupGap;
  if (stream.frames == 0u && startupGap.count() > 0) {
    stream.frames = 1u;
    stream.lastFrameAt = stream.nextFrameAt;
    stream.nextFrameAt = stream.lastFrameAt + startupGap;
    if (at < stream.nextFrameAt) {
      return;
    }
  }
  const steady_clock::duration interval = frameInterval(stream.fps);
  const auto missed = (at - stream.nextFrameAt) / interval;
  stream.frames += static_cast<uint64_t>(missed) + 1u;
  stream.lastFrameAt = stream.nextFrameAt + missed * interval;
  stream.nextFrameAt = stream.lastFrameAt + interval;
}

std::optional<SyntheticCameraSource::Stream> SyntheticCameraSource::openStreamLocked(
    const std::string &stableKey, uint32_t width, uint32_t height, uint32_t fps,
    TimePoint at) {
  counters_.lastOpenWidth = width;
  counters_.lastOpenHeight = height;
  counters_.lastOpenFps = fps;
  const SyntheticCameraDevice &device = devices_.at(stableKey);
  if (device.openFails ||
      std::find(device.openFailsAtWidths.begin(), device.openFailsAtWidths.end(), width) !=
          device.openFailsAtWidths.end()) {
    std::ostringstream message;
    message << "Synthetic camera " << stableKey << " failed to open at " << width << "x"
            << height << ".";
    lastError_ = message.str();
    return std::nullopt;
  }
  Stream stream;
  stream.stableKey = stableKey;
  stream.sessionId = ++nextSessionId_;
  stream.openedAt = at;
  stream.width = width;
  stream.height = height;
  stream.fps = fps;
  stream.nextFrameAt = at + device.firstFrameDelay;
  noteCameraSessionOpened(stableKey);
  return stream;
}

void SyntheticCameraSource::closeStreamLocked(const Stream &stream) {
  noteCameraSessionClosed(stream.stableKey);
}

std::chrono::milliseconds SyntheticCameraSource::openDelayLocked(
    const std::vector<int> &cameraIndices) const {
  std::chrono::milliseconds delay{0};
  for (const int index : cameraIndices) {
    if (const SyntheticCameraDevice *device = listedDeviceLocked(index)) {
      delay = std::max(delay, device->openDelay);
    }
  }
  return delay;
}

bool SyntheticCameraSource::copyFrameLocked(int cameraIndex, uint64_t lastTimestampNs,
                                            VideoFrame &frame) {
  const auto open = streams_.find(cameraIndex);
  if (open == streams_.end()) {
    return false;
  }
  Stream &stream = open->second;
  advanceLocked(stream, now());
  const uint64_t timestampNs = timePointNs(stream.lastFrameAt);
  if (stream.frames == 0u || timestampNs == lastTimestampNs) {
    return false;
  }
  const SyntheticCameraDevice &device = devices_.at(stream.stableKey);
  const uint32_t width = device.activeFormat ? device.activeFormat->width : stream.width;
  const uint32_t height = device.activeFormat ? device.activeFormat->height : stream.height;
  const size_t size = static_cast<size_t>(width) * height * 4u;
  if (size == 0u) {
    return false;
  }
  if (stream.picture.size() != size) {
    stream.picture.resize(size);
    for (size_t offset = 0; offset < size; offset += 4u) {
      stream.picture[offset] = device.color[0];
      stream.picture[offset + 1u] = device.color[1];
      stream.picture[offset + 2u] = device.color[2];
      stream.picture[offset + 3u] = 255u;
    }
  }
  frame.width = width;
  frame.height = height;
  frame.timestampNs = timestampNs;
  frame.captureQpc = 0u;
  frame.rgba = stream.picture;
  return true;
}

void SyntheticCameraSource::setStickyErrorLocked() {
  stickyError_ = lastError_;
  stickyErrorAtMs_ = timePointNs(now()) / 1'000'000u;
}

std::string SyntheticCameraSource::devicesJsonLocked() const {
  const std::map<std::string, CameraSessionCounts> sessions = cameraSessions();
  std::ostringstream out;
  out << "[";
  bool first = true;
  for (const auto &entry : devices_) {
    const SyntheticCameraDevice &device = entry.second;
    const auto listed = std::find(order_.begin(), order_.end(), device.stableKey);
    const auto counted = sessions.find(device.stableKey);
    const CameraSessionCounts counts =
        counted == sessions.end() ? CameraSessionCounts{} : counted->second;
    out << (first ? "" : ",") << "{\"stable_key\":\"" << jsonEscape(device.stableKey)
        << "\",\"camera_index\":"
        << (listed == order_.end() ? std::string("null")
                                   : std::to_string(listed - order_.begin()))
        << ",\"delivering\":" << (device.delivering ? "true" : "false")
        << ",\"open_delay_ms\":" << device.openDelay.count()
        << ",\"open_fails\":" << (device.openFails ? "true" : "false")
        << ",\"first_frame_delay_ms\":" << device.firstFrameDelay.count()
        << ",\"startup_gap_ms\":" << device.startupGap.count()
        << ",\"opens\":" << counts.opens << ",\"closes\":" << counts.closes << "}";
    first = false;
  }
  out << "]";
  return out.str();
}

}  // namespace broadify::meeting
