#include "capture/camera_set_controller.h"

#include "capture/camera_frame_recycler.h"
#include "capture/camera_set_plan.h"
#include "capture/camera_startup_grace.h"
#include "util/helper_event_log.h"
#include "util/json_utils.h"

#include <algorithm>
#include <iterator>
#include <sstream>
#include <utility>

namespace broadify::meeting {

namespace {

uint64_t steadyAgeMs(std::chrono::steady_clock::time_point since,
                     std::chrono::steady_clock::time_point now) {
  return static_cast<uint64_t>(
      std::chrono::duration_cast<std::chrono::milliseconds>(now - since).count());
}

const CameraInfo *findCamera(const std::vector<CameraInfo> &cameras, int cameraIndex) {
  const auto it = std::find_if(cameras.begin(), cameras.end(),
                               [cameraIndex](const CameraInfo &info) {
                                 return info.cameraIndex == cameraIndex;
                               });
  return it == cameras.end() ? nullptr : &*it;
}

// The listed camera a device id names. A backend reports the id as its
// stable key too (CameraSessionBackend::listDevices); both are matched.
const CameraInfo *findCameraById(const std::vector<CameraInfo> &cameras,
                                 const std::string &cameraId) {
  const auto it = std::find_if(cameras.begin(), cameras.end(),
                               [&cameraId](const CameraInfo &info) {
                                 return info.cameraId == cameraId || info.stableKey == cameraId;
                               });
  return it == cameras.end() ? nullptr : &*it;
}

constexpr const char *kCameraIndexNotAvailable = "Requested camera index is not available.";
constexpr const char *kCameraNotAvailable = "Requested camera is not available.";

}  // namespace

void emitCameraSessionEvent(const char *type, int cameraIndex, const std::string &reason) {
  std::ostringstream event;
  event << "{\"type\":\"" << type << "\",\"camera_index\":" << cameraIndex;
  if (!reason.empty()) {
    event << ",\"reason\":\"" << jsonEscape(reason) << "\"";
  }
  event << "}";
  emitHelperEvent(event.str());
}

CameraSetController::CameraSetController(CameraSessionBackend &backend,
                                         CameraSessionLedger &ledger, CameraSetTiming timing)
    : backend_(backend), ledger_(ledger), timing_(timing) {}

CameraSetController::~CameraSetController() {
  stop();
}

// --- ControlOpen ------------------------------------------------------------------

CameraSetController::ControlOpen::ControlOpen(CameraSetController &owner, CameraControlHold hold)
    : owner_(owner), hold_(std::move(hold)) {
  std::unique_lock<std::mutex> lock(owner_.mutex_);
  owner_.reopenJobs_.beginControl(hold_);
  owner_.reopenCv_.wait(lock, [this] { return !owner_.reopenJobs_.mustJoin(hold_); });
}

CameraSetController::ControlOpen::~ControlOpen() {
  std::lock_guard<std::mutex> lock(owner_.mutex_);
  owner_.reopenJobs_.endControl(hold_);
  owner_.reopenCv_.notify_all();
}

// --- Control calls ----------------------------------------------------------------

std::vector<CameraInfo> CameraSetController::listCameras() {
  return enumerateCameras(/*controlCall=*/true);
}

std::vector<CameraInfo> CameraSetController::enumerateCameras(bool controlCall) {
  if (!backend_.ensureAccess()) {
    if (controlCall) {
      setError("Camera permission was not granted.", "denied");
    } else {
      setPermissionStatus("denied");
    }
    return {};
  }
  std::vector<CameraInfo> cameras = backend_.listDevices();
  {
    std::lock_guard<std::mutex> lock(mutex_);
    refreshListLocked(cameras);
    for (CameraInfo &info : cameras) {
      info.active = running_ && info.cameraId == programCameraId_;
    }
  }
  if (controlCall) {
    setError("", "authorized");
  } else {
    setPermissionStatus("authorized");
  }
  return cameras;
}

// The list index is a property of the list, not of a session: every stream
// and the program camera take the index their device has in `cameras`. A
// device that is not listed (unplugged) keeps the index it had last, and no
// index names it any more. Caller holds mutex_.
void CameraSetController::refreshListLocked(const std::vector<CameraInfo> &cameras) {
  listedIds_.clear();
  for (const CameraInfo &info : cameras) {
    listedIds_[info.cameraIndex] = info.cameraId;
  }
  for (const auto &entry : streamsByToken_) {
    if (const CameraInfo *info = findCameraById(cameras, entry.second->cameraId)) {
      entry.second->cameraIndex = info->cameraIndex;
    }
  }
  const std::string &pointer = running_ ? programCameraId_ : selectedCameraId_;
  if (const CameraInfo *info = findCameraById(cameras, pointer)) {
    programIndex_ = info->cameraIndex;
  }
}

std::shared_ptr<CameraSetController::Stream> CameraSetController::committedLocked(
    const CameraRef &camera) const {
  std::string cameraId = camera.stableKey;
  if (cameraId.empty()) {
    const auto listed = listedIds_.find(camera.cameraIndex);
    if (listed == listedIds_.end()) {
      return nullptr;
    }
    cameraId = listed->second;
  }
  const auto it = streams_.find(cameraId);
  return it == streams_.end() ? nullptr : it->second;
}

void CameraSetController::setProgramLocked(const Stream &stream) {
  programCameraId_ = stream.cameraId;
  selectedCameraId_ = stream.cameraId;
  programIndex_ = stream.cameraIndex;
}

std::shared_ptr<CameraSetController::Stream> CameraSetController::commitLocked(
    const std::shared_ptr<Stream> &stream) {
  std::shared_ptr<Stream> &slot = streams_[stream->cameraId];
  std::shared_ptr<Stream> replaced = slot != stream ? slot : nullptr;
  slot = stream;
  return replaced;
}

bool CameraSetController::selectCamera(int cameraIndex) {
  const std::vector<CameraInfo> cameras = listCameras();
  const CameraInfo *camera = findCamera(cameras, cameraIndex);
  if (camera == nullptr) {
    setError(kCameraIndexNotAvailable);
    return false;
  }
  return selectListedCamera(*camera);
}

bool CameraSetController::selectCameraDevice(const CameraRef &ref) {
  if (ref.stableKey.empty()) {
    return selectCamera(ref.cameraIndex);
  }
  const std::vector<CameraInfo> cameras = listCameras();
  const CameraInfo *camera = findCameraById(cameras, ref.stableKey);
  if (camera == nullptr) {
    // Never the camera at the index that travels along: it may be another
    // device by now.
    setError(kCameraNotAvailable);
    return false;
  }
  return selectListedCamera(*camera);
}

bool CameraSetController::selectListedCamera(const CameraInfo &camera) {
  PendingProgramEnd cancelled;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    if (running_ && streams_.count(camera.cameraId) == 0u) {
      setErrorLocked("Requested camera is not open; start it instead of selecting it.");
      return false;
    }
    cancelled = takePendingProgramLocked();
    selectedCameraId_ = camera.cameraId;
    programIndex_ = camera.cameraIndex;
    if (running_) {
      programCameraId_ = camera.cameraId;
      ++programChoices_;
    }
    lastError_.clear();
  }
  emitPendingProgramEnd(cancelled);
  return true;
}

bool CameraSetController::start(int cameraIndex, uint32_t width, uint32_t height,
                                uint32_t fps) {
  return startResolved(CameraRef{"", cameraIndex}, width, height, fps, programChoiceCount());
}

bool CameraSetController::startCameraDevice(const CameraRef &ref, uint32_t width,
                                            uint32_t height, uint32_t fps) {
  return startResolved(ref, width, height, fps, programChoiceCount());
}

bool CameraSetController::startCameraDeviceAsOf(const CameraRef &ref, uint32_t width,
                                                uint32_t height, uint32_t fps,
                                                uint64_t programChoices) {
  return startResolved(ref, width, height, fps, programChoices);
}

bool CameraSetController::startResolved(const CameraRef &ref, uint32_t width, uint32_t height,
                                        uint32_t fps, uint64_t programChoices) {
  if (!backend_.ensureAccess()) {
    setError("Camera permission was not granted.", "denied");
    return false;
  }
  const std::vector<CameraInfo> cameras = listCameras();
  const CameraInfo *camera = nullptr;
  if (!ref.stableKey.empty()) {
    camera = findCameraById(cameras, ref.stableKey);
    if (camera == nullptr) {
      setError(kCameraNotAvailable);
      return false;
    }
  } else if (ref.cameraIndex < 0) {
    // No camera named: the one selected or on air last, where its device is
    // listed, else the camera at the index it had.
    std::string selected;
    int lastIndex = 0;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      selected = selectedCameraId_;
      lastIndex = programIndex_;
    }
    camera = selected.empty() ? nullptr : findCameraById(cameras, selected);
    if (camera == nullptr) {
      camera = findCamera(cameras, lastIndex);
    }
  } else {
    camera = findCamera(cameras, ref.cameraIndex);
  }
  if (camera == nullptr) {
    setError(kCameraIndexNotAvailable);
    return false;
  }
  return startListedCamera(cameras, *camera, width, height, fps, programChoices);
}

// A camera that is open and delivering only gets the program pointer; a
// closed one is opened beside the running program camera and takes over on
// its first frame; an open standby that is still starting is kept and takes
// over on its next frame; the program camera itself, when stale or at
// another size, is closed and opened again. A camera that has not delivered
// within the call's wait stays open and the switch stays pending.
//
// `programChoices`: the count of program choices when the start was asked
// for. After a later choice (a cut beside this call, or before a job's call
// began) the camera opens, or stays open, as a standby and the program stays
// where that choice put it; the pending switch that choice may have left for
// another camera is not this call's to end.
bool CameraSetController::startListedCamera(const std::vector<CameraInfo> &cameras,
                                            const CameraInfo &camera, uint32_t width,
                                            uint32_t height, uint32_t fps,
                                            uint64_t programChoices) {
  // Holds this device only: a reopen attempt of another camera neither
  // delays this call nor is stopped by it. (The end of this device's own
  // attempt, once its session delivered, waits while the one reopen worker
  // opens another camera; this call waits for that end.)
  const ControlOpen control(*this, {{camera.cameraId}, /*wholeSet=*/false});

  WarmStartTarget target;
  bool running = false;
  bool choiceMade = false;
  std::shared_ptr<Stream> targetStream;
  uint64_t generation = 0;
  PendingProgramEnd cancelled;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    choiceMade = running_ && programChoices_ != programChoices;
    if (!choiceMade) {
      // A new start replaces a pending warm switch.
      cancelled = takePendingProgramLocked();
    }
    running = running_;
    generation = sessionGeneration_;
    const auto it = streams_.find(camera.cameraId);
    if (it != streams_.end()) {
      const Stream &stream = *it->second;
      targetStream = it->second;
      target.open = true;
      target.isProgram = programCameraId_ == camera.cameraId;
      target.sameSize = stream.requestedWidth == width && stream.requestedHeight == height &&
                        stream.requestedFps == fps;
      target.hasFrame = stream.hasFrame;
      target.lastFrameNs = stream.latestFrame.timestampNs;
      target.starting = startingLocked(stream, Clock::now());
    }
  }
  emitPendingProgramEnd(cancelled);
  switch (decideWarmStart(running, target, nowNs())) {
    case WarmStartAction::OpenFresh:
      return openCameraSet(cameras, {camera}, "", width, height, fps, CameraSetCall::Set);
    case WarmStartAction::SwitchPointer: {
      std::lock_guard<std::mutex> lock(mutex_);
      lastError_.clear();
      if (programChoices_ != programChoices) {
        // Open already, and a later choice holds the program: nothing to do.
        return true;
      }
      setProgramLocked(*targetStream);
      emitCameraSessionEvent("camera_program_switched", camera.cameraIndex, "warm");
      return true;
    }
    case WarmStartAction::OpenAndSwap:
      return openAndTakeProgram(camera, width, height, fps, /*awaitFirstFrame=*/true,
                                programChoices);
    case WarmStartAction::SwitchOnFrame:
      return awaitProgramSwitch(camera, targetStream, generation, programChoices);
    case WarmStartAction::CloseAndOpen: {
      std::shared_ptr<Stream> old;
      {
        std::lock_guard<std::mutex> lock(mutex_);
        const auto it = streams_.find(camera.cameraId);
        if (it != streams_.end()) {
          old = it->second;
          streams_.erase(it);
        }
      }
      closeStream(old);
      // Nothing to protect when the stale camera was the program itself;
      // another running program camera keeps the air until the frame.
      return openAndTakeProgram(camera, width, height, fps,
                                /*awaitFirstFrame=*/!target.isProgram, programChoices);
    }
  }
  return false;
}

bool CameraSetController::startSet(const std::vector<int> &cameraIndices, uint32_t width,
                                   uint32_t height, uint32_t fps) {
  std::vector<CameraRef> cameras;
  cameras.reserve(cameraIndices.size());
  for (const int cameraIndex : cameraIndices) {
    cameras.push_back(CameraRef{"", cameraIndex});
  }
  return startCameraDeviceSet(cameras, width, height, fps);
}

bool CameraSetController::startCameraDeviceSet(const std::vector<CameraRef> &refs,
                                               uint32_t width, uint32_t height, uint32_t fps) {
  if (refs.empty()) {
    setError("No cameras requested.");
    return false;
  }
  if (!backend_.ensureAccess()) {
    setError("Camera permission was not granted.", "denied");
    return false;
  }
  // Every reference is resolved to its device here, once, against one list.
  const std::vector<CameraInfo> cameras = listCameras();
  std::vector<CameraInfo> requested;
  std::string missing;
  for (const CameraRef &ref : refs) {
    const CameraInfo *camera = ref.stableKey.empty() ? findCamera(cameras, ref.cameraIndex)
                                                     : findCameraById(cameras, ref.stableKey);
    if (camera == nullptr) {
      missing = ref.stableKey.empty() ? kCameraIndexNotAvailable : kCameraNotAvailable;
      continue;
    }
    requested.push_back(*camera);
  }
  return openCameraSet(cameras, requested, missing, width, height, fps, CameraSetCall::Set);
}

// Additive set (camera_set_plan.h): open streams that already run as
// requested stay untouched (the program camera never stops while it stays in
// the set), missing cameras are opened beside them, cameras that are no
// longer requested are closed once the set stands, and a stream whose size
// changed is closed first and opened again. New sessions start in parallel,
// so the call takes as long as the slowest camera, not the sum.
//
// The set decides which cameras are open, not which one is on air: the
// program stays on its camera while that camera stays open
// (resolveProgramAfterSet). When the set drops the camera on air, that
// camera stays on air until its successor delivered a frame, at most the
// warm switch's wait, and is closed then. A set of which no requested camera
// runs fails and closes nothing; its reopen jobs stay as they were.
//
// A camera set (startSet) ends the reopen jobs of the present devices it
// does not ask for; a re-plan (reopen) ends none. The jobs that stay open at
// this call's size (CameraReopenJobs::beginCameraSet).
bool CameraSetController::openCameraSet(const std::vector<CameraInfo> &cameras,
                                        const std::vector<CameraInfo> &requested,
                                        const std::string &missing, uint32_t width,
                                        uint32_t height, uint32_t fps, CameraSetCall call) {
  if (requested.empty()) {
    setError(missing.empty() ? "No requested camera is available." : missing);
    return false;
  }
  std::vector<std::string> requestedIds;
  for (const CameraInfo &camera : requested) {
    requestedIds.push_back(camera.cameraId);
  }
  const ControlOpen control(*this, {requestedIds, /*wholeSet=*/true});

  std::map<std::string, OpenCameraStream> openStreams;
  uint64_t generation = 0;
  PendingProgramEnd cancelled;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    // A set or a re-plan replaces a pending switch.
    cancelled = takePendingProgramLocked();
    for (const auto &entry : streams_) {
      OpenCameraStream open;
      open.width = entry.second->requestedWidth;
      open.height = entry.second->requestedHeight;
      open.fps = entry.second->requestedFps;
      openStreams[entry.first] = open;
    }
    generation = sessionGeneration_;
  }
  emitPendingProgramEnd(cancelled);
  const CameraSetPlan plan = planCameraSet(openStreams, requestedIds, width, height, fps);

  // Reopen: the same device must not run twice with different formats, so
  // these are closed before they are opened again.
  std::vector<std::shared_ptr<Stream>> closing;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    for (const std::string &cameraId : plan.reopen) {
      const auto it = streams_.find(cameraId);
      if (it != streams_.end()) {
        closing.push_back(it->second);
        streams_.erase(it);
      }
    }
  }
  const bool closedForReopen = !closing.empty();
  for (const auto &stream : closing) {
    closeStream(stream);
  }
  closing.clear();

  std::vector<std::string> toOpen = plan.reopen;
  toOpen.insert(toOpen.end(), plan.open.begin(), plan.open.end());
  std::vector<std::shared_ptr<Stream>> opened;
  std::string openError;
  for (const std::string &cameraId : toOpen) {
    const CameraInfo *camera = findCameraById(cameras, cameraId);
    std::string error;
    auto stream = camera == nullptr ? nullptr
                                    : openStream(camera->cameraIndex, camera->cameraId, width,
                                                 height, fps, error);
    if (stream == nullptr) {
      openError = camera == nullptr ? kCameraNotAvailable : error;
      continue;
    }
    opened.push_back(stream);
  }
  startStreams(opened);

  std::vector<std::shared_ptr<Stream>> dropped;
  bool anyRequestedOpen = false;
  bool stopped = false;
  {
    std::unique_lock<std::mutex> lock(mutex_);
    // The cameras that run once the set stands: the committed ones it keeps
    // and the ones it just opened.
    std::vector<std::string> openIds;
    for (const auto &entry : streams_) {
      if (std::find(plan.close.begin(), plan.close.end(), entry.first) == plan.close.end()) {
        openIds.push_back(entry.first);
      }
    }
    for (const auto &stream : opened) {
      openIds.push_back(stream->cameraId);
    }
    anyRequestedOpen =
        std::any_of(requestedIds.begin(), requestedIds.end(), [&openIds](const std::string &id) {
          return std::find(openIds.begin(), openIds.end(), id) != openIds.end();
        });
    stopped = sessionGeneration_ != generation;
    if (stopped) {
      // camera.stop beside this call closed every session, the new ones too.
      lastError_ = "The camera was stopped before it delivered a frame.";
    } else if (anyRequestedOpen) {
      // The program as it is now, not as it was when the call began: a cut
      // beside the opens (they run without the lock) stays.
      const std::string programBefore = running_ ? programCameraId_ : "";
      std::string programAfter = resolveProgramAfterSet(plan, openIds, programBefore);
      const auto onAir = streams_.find(programBefore);
      if (programAfter != programBefore && onAir != streams_.end() &&
          onAir->second->hasFrame) {
        // The set drops the camera on air. Its successor counts as open with
        // its first frame: until then, at most the warm switch's wait, the
        // camera on air stays committed and keeps the program.
        std::shared_ptr<Stream> successor;
        for (const auto &stream : opened) {
          if (stream->cameraId == programAfter) {
            successor = stream;
          }
        }
        if (successor == nullptr) {
          const auto kept = streams_.find(programAfter);
          successor = kept == streams_.end() ? nullptr : kept->second;
        }
        if (successor != nullptr && !successor->hasFrame) {
          frameCv_.wait_for(lock, timing_.warmFirstFrameWait, [&] {
            return successor->hasFrame || sessionGeneration_ != generation;
          });
          stopped = sessionGeneration_ != generation;
          if (!stopped && running_ && programCameraId_ != programBefore) {
            // A cut during the wait: the program stays where it put it, when
            // that camera stays open.
            programAfter = resolveProgramAfterSet(plan, openIds, programCameraId_);
          }
        }
      }
      if (stopped) {
        lastError_ = "The camera was stopped before it delivered a frame.";
      } else {
        std::vector<std::string> presentIds;
        for (const CameraInfo &camera : cameras) {
          presentIds.push_back(camera.cameraId);
        }
        reopenJobs_.beginCameraSet(call, requestedIds, presentIds, width, height, fps);
        for (const std::string &cameraId : plan.close) {
          const auto it = streams_.find(cameraId);
          if (it != streams_.end()) {
            dropped.push_back(it->second);
            streams_.erase(it);
          }
        }
        for (const auto &stream : opened) {
          // Nothing to replace: a stream of this device at another size was
          // closed before the open.
          (void)commitLocked(stream);
          reopenJobs_.end(stream->cameraId);
        }
        running_ = true;
        const auto program = streams_.find(programAfter);
        if (program != streams_.end()) {
          setProgramLocked(*program->second);
        }
        permissionStatus_ = "authorized";
        stickyError_.clear();
        stickyErrorAtMs_ = 0;
        lastError_ = !openError.empty() ? openError : missing;
      }
    } else {
      // No requested camera runs: the set fails, and what runs stays as it
      // is. Only a camera this call itself closed to open it at another
      // size is gone; when nothing is left, nothing runs.
      lastError_ = openError.empty()
                       ? (missing.empty() ? "No requested camera could be opened." : missing)
                       : openError;
      if (running_ && closedForReopen && streams_.empty()) {
        running_ = false;
      }
      if (!running_) {
        programCameraId_.clear();
        stickyError_ = lastError_;
        stickyErrorAtMs_ = nowNs() / 1000000ull;
        ++sessionGeneration_;
        reopenJobs_.clear();
        reopenCv_.notify_all();
      }
    }
  }
  if (stopped) {
    for (const auto &stream : opened) {
      closeStream(stream);
    }
    return false;
  }
  for (const auto &stream : dropped) {
    closeStream(stream);
  }
  return anyRequestedOpen;
}

// The additive set reopens exactly the streams whose size differs and is a
// no-op when nothing changed. Program camera first, so it takes the program
// again when nothing else is left of it. The set is read after a running
// reopen attempt ended, so a camera it just brought back stays; a camera
// whose attempt failed has no session to re-plan and keeps its job, which
// now opens at the new size.
bool CameraSetController::reopen(uint32_t width, uint32_t height, uint32_t fps) {
  const ControlOpen control(*this, {{}, /*wholeSet=*/true});
  std::vector<std::string> cameraIds;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    if (!running_) {
      setErrorLocked("No active camera to reopen.");
      return false;
    }
    cameraIds.push_back(programCameraId_);
    for (const auto &entry : streams_) {
      if (entry.first != programCameraId_) {
        cameraIds.push_back(entry.first);
      }
    }
  }
  if (!backend_.ensureAccess()) {
    setError("Camera permission was not granted.", "denied");
    return false;
  }
  const std::vector<CameraInfo> cameras = listCameras();
  std::vector<CameraInfo> requested;
  std::string missing;
  for (const std::string &cameraId : cameraIds) {
    if (const CameraInfo *camera = findCameraById(cameras, cameraId)) {
      requested.push_back(*camera);
    } else {
      missing = kCameraNotAvailable;
    }
  }
  return openCameraSet(cameras, requested, missing, width, height, fps, CameraSetCall::Replan);
}

// The same path the runtime-error and disconnect notifications take. The
// program camera counts as open also while its session is gone (a failed
// reopen or switch closed it): it gets a job again, so it is never left
// without one.
bool CameraSetController::recoverCamera(int cameraIndex, uint32_t width, uint32_t height,
                                        uint32_t fps) {
  return recoverCameraDevice(CameraRef{"", cameraIndex}, width, height, fps);
}

bool CameraSetController::recoverCameraDevice(const CameraRef &ref, uint32_t width,
                                              uint32_t height, uint32_t fps) {
  std::string cameraId;
  int lastIndex = ref.cameraIndex;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    if (running_) {
      if (const std::shared_ptr<Stream> stream = committedLocked(ref)) {
        cameraId = stream->cameraId;
        lastIndex = stream->cameraIndex;
      } else if (!ref.stableKey.empty() ? ref.stableKey == programCameraId_
                                        : ref.cameraIndex == programIndex_) {
        cameraId = programCameraId_;
        lastIndex = programIndex_;
      }
    }
    if (cameraId.empty()) {
      // No lastError_ here: the caller is the program loop, and this path
      // must not overwrite the error of a control call beside it.
      return false;
    }
  }
  scheduleReopen(cameraId, lastIndex, width, height, fps, "stalled");
  return true;
}

void CameraSetController::stop() {
  std::vector<std::shared_ptr<Stream>> streams;
  std::thread reopenThread;
  PendingProgramEnd cancelled;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    for (auto &entry : streamsByToken_) {
      streams.push_back(entry.second);
    }
    cancelled = takePendingProgramLocked();
    streams_.clear();
    running_ = false;
    programCameraId_.clear();
    stickyError_.clear();
    stickyErrorAtMs_ = 0;
    ++sessionGeneration_;
    reopenJobs_.clear();
    reopenThread = std::move(reopenThread_);
    reopenCv_.notify_all();
    frameCv_.notify_all();
  }
  emitPendingProgramEnd(cancelled);
  if (reopenThread.joinable()) {
    reopenThread.join();
  }
  for (const auto &stream : streams) {
    closeStream(stream);
  }
}

bool CameraSetController::setProgramCamera(int cameraIndex) {
  return setProgramCameraDevice(CameraRef{"", cameraIndex});
}

bool CameraSetController::setProgramCameraDevice(const CameraRef &ref) {
  PendingProgramEnd cancelled;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    const std::shared_ptr<Stream> stream = committedLocked(ref);
    if (stream == nullptr) {
      setErrorLocked("Requested program camera is not open.");
      return false;
    }
    // Seamless: all cameras are already running; only the program pointer moves.
    cancelled = takePendingProgramLocked();
    setProgramLocked(*stream);
    ++programChoices_;
    lastError_.clear();
  }
  emitPendingProgramEnd(cancelled);
  return true;
}

bool CameraSetController::cancelPendingProgramSwitch() {
  PendingProgramEnd cancelled;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    cancelled = takePendingProgramLocked();
  }
  emitPendingProgramEnd(cancelled);
  return cancelled.cancelledIndex >= 0;
}

// --- Status -----------------------------------------------------------------------

bool CameraSetController::isRunning() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return running_;
}

uint64_t CameraSetController::programChoiceCount() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return programChoices_;
}

int CameraSetController::activeCameraIndex() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return running_ ? programIndex_ : -1;
}

std::vector<int> CameraSetController::activeCameraSet() const {
  std::lock_guard<std::mutex> lock(mutex_);
  std::vector<int> indices;
  indices.reserve(streams_.size());
  for (const auto &entry : streams_) {
    indices.push_back(entry.second->cameraIndex);
  }
  std::sort(indices.begin(), indices.end());
  return indices;
}

std::string CameraSetController::activeCameraStableKey() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return running_ ? programCameraId_ : "";
}

CameraRef CameraSetController::programCamera() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return running_ ? CameraRef{programCameraId_, programIndex_} : CameraRef{};
}

CameraRef CameraSetController::pendingProgramCamera() const {
  PendingProgramEnd expired;
  CameraRef pending;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    expired = expirePendingProgramLocked(Clock::now());
    if (pendingProgramToken_ != 0u) {
      const auto stream = streamsByToken_.find(pendingProgramToken_);
      if (stream != streamsByToken_.end()) {
        pending = CameraRef{stream->second->cameraId, stream->second->cameraIndex};
      }
    }
  }
  emitPendingProgramEnd(expired);
  return pending;
}

std::vector<CameraStreamStatus> CameraSetController::openCameraStatus() const {
  std::unique_lock<std::mutex> lock(mutex_);
  const auto now = Clock::now();
  // The program loop reads this every tick: a pending switch whose deadline
  // passed ends here at the latest.
  const PendingProgramEnd expired = expirePendingProgramLocked(now);
  std::vector<CameraStreamStatus> result;
  for (const auto &entry : streamsByToken_) {
    const Stream &stream = *entry.second;
    CameraStreamStatus status;
    status.cameraIndex = stream.cameraIndex;
    status.stableKey = stream.cameraId;
    status.frames = stream.frames;
    status.lastFrameAgeMs =
        stream.hasFrame ? static_cast<int64_t>(steadyAgeMs(stream.lastFrameAt, now)) : -1;
    status.latestFrameNs = stream.hasFrame ? stream.latestFrame.timestampNs : 0u;
    status.sessionId = stream.token;
    // Its start has not been reported yet: its grace has not begun, up to
    // kCameraSessionStartBudget after the open.
    status.sessionStartedAt = graceStartLocked(stream, now);
    const auto committed = streams_.find(stream.cameraId);
    status.pending = committed == streams_.end() || committed->second.get() != &stream;
    result.push_back(status);
  }
  std::sort(result.begin(), result.end(),
            [](const CameraStreamStatus &a, const CameraStreamStatus &b) {
              return a.cameraIndex != b.cameraIndex ? a.cameraIndex < b.cameraIndex
                                                    : a.pending < b.pending;
            });
  lock.unlock();
  emitPendingProgramEnd(expired);
  return result;
}

std::vector<std::string> CameraSetController::pendingCameraOpens() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return reopenJobs_.pendingOpens();
}

int CameraSetController::pendingProgramCameraIndex() const {
  return pendingProgramCamera().cameraIndex;
}

std::optional<CameraCaptureFormat> CameraSetController::programCaptureFormat() const {
  std::lock_guard<std::mutex> lock(mutex_);
  const auto it = streams_.find(programCameraId_);
  if (!running_ || it == streams_.end()) {
    return std::nullopt;
  }
  return it->second->reportedFormat;
}

// A committed stream without a picture yet, or the one a pending warm switch
// waits for, is left out although its microphone already runs.
std::map<int, float> CameraSetController::cameraAudioLevels() const {
  std::lock_guard<std::mutex> lock(mutex_);
  std::map<int, float> levels;
  for (const auto &entry : streams_) {
    const Stream &stream = *entry.second;
    const bool awaited = pendingProgramToken_ != 0u && stream.token == pendingProgramToken_;
    if (cameraHeardByAutoDirector(entry.first == programCameraId_, stream.hasFrame, awaited)) {
      levels[stream.cameraIndex] = stream.audioLevel;
    }
  }
  return levels;
}

std::string CameraSetController::lastError() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return lastError_;
}

std::string CameraSetController::stickyLastError() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return stickyError_;
}

uint64_t CameraSetController::stickyLastErrorAtMs() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return stickyErrorAtMs_;
}

std::string CameraSetController::permissionStatus() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return permissionStatus_;
}

// --- Frames -----------------------------------------------------------------------

bool CameraSetController::copyLatestFrame(VideoFrame &frame) {
  std::lock_guard<std::mutex> lock(mutex_);
  const auto it = streams_.find(programCameraId_);
  if (it == streams_.end() || !it->second->hasFrame) {
    return false;
  }
  frame = it->second->latestFrame;
  return true;
}

// Checks the timestamp before copying: a copy of the full frame (~3.7 MB at
// 1080p) on every poll where no new frame arrived would be wasted.
bool CameraSetController::copyLatestFrameIfNew(uint64_t lastTimestampNs, VideoFrame &frame) {
  std::lock_guard<std::mutex> lock(mutex_);
  const auto it = streams_.find(programCameraId_);
  if (it == streams_.end() || !it->second->hasFrame ||
      it->second->latestFrame.timestampNs == lastTimestampNs) {
    return false;
  }
  frame = it->second->latestFrame;
  return true;
}

bool CameraSetController::copyLatestFrameFrom(int cameraIndex, uint64_t lastTimestampNs,
                                              VideoFrame &frame) {
  return copyLatestFrameFromDevice(CameraRef{"", cameraIndex}, lastTimestampNs, frame);
}

bool CameraSetController::copyLatestFrameFromDevice(const CameraRef &camera,
                                                    uint64_t lastTimestampNs,
                                                    VideoFrame &frame) {
  std::lock_guard<std::mutex> lock(mutex_);
  const std::shared_ptr<Stream> stream = committedLocked(camera);
  if (stream == nullptr || !stream->hasFrame ||
      stream->latestFrame.timestampNs == lastTimestampNs) {
    return false;
  }
  frame = stream->latestFrame;
  return true;
}

// --- From the backend -------------------------------------------------------------

void CameraSetController::setPermissionStatus(const std::string &status) {
  std::lock_guard<std::mutex> lock(mutex_);
  permissionStatus_ = status;
}

void CameraSetController::setError(const std::string &error,
                                   const std::string &permissionStatus) {
  std::lock_guard<std::mutex> lock(mutex_);
  lastError_ = error;
  if (!permissionStatus.empty()) {
    permissionStatus_ = permissionStatus;
  }
}

void CameraSetController::noteSessionStarted(uint64_t token,
                                             const std::optional<CameraCaptureFormat> &format) {
  std::lock_guard<std::mutex> lock(mutex_);
  std::shared_ptr<Stream> stream;
  const auto open = streamsByToken_.find(token);
  if (open != streamsByToken_.end()) {
    stream = open->second;
  } else {
    const auto starting =
        std::find_if(starting_.begin(), starting_.end(),
                     [token](const std::shared_ptr<Stream> &entry) {
                       return entry->token == token;
                     });
    if (starting != starting_.end()) {
      stream = *starting;
    }
  }
  if (stream == nullptr) {
    return;  // Closed, and no start call waits for it.
  }
  stream->reportedFormat = format;
  stream->sessionStarted = true;
  stream->startedAt = Clock::now();
}

bool CameraSetController::takeFrameBuffer(uint64_t token, std::size_t bytes,
                                          std::vector<uint8_t> &buffer) {
  // The buffer of the frame before last: a steady stream allocates and
  // zero-fills nothing (CameraFrameRecycler).
  std::lock_guard<std::mutex> lock(mutex_);
  const auto stream = streamsByToken_.find(token);
  if (stream == streamsByToken_.end()) {
    return false;  // Stream was torn down before delivery.
  }
  buffer = CameraFrameRecycler::takeBuffer(stream->second->spareRgba, bytes);
  return true;
}

void CameraSetController::publishFrame(uint64_t token, VideoFrame &&frame) {
  bool switched = false;
  bool givenUp = false;
  int cameraIndex = -1;
  std::string label;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    const auto it = streamsByToken_.find(token);
    if (it == streamsByToken_.end()) {
      return;  // Stream was torn down between delivery and lock.
    }
    Stream &stream = *it->second;
    CameraFrameRecycler::publish(stream.latestFrame, stream.spareRgba, std::move(frame));
    stream.lastFrameAt = Clock::now();
    ++stream.frames;
    if (!stream.hasFrame) {
      stream.hasFrame = true;
      stream.firstFrameAt = stream.lastFrameAt;
      // A warm switch or a reopen waits for exactly this.
      frameCv_.notify_all();
      reopenCv_.notify_all();
    }
    if (pendingProgramToken_ == token) {
      // The frame a pending warm switch waits for: it moves the program by
      // the switch's deadline (warmSwitchDeadline); a later one gives the
      // switch up and the program stays.
      pendingProgramToken_ = 0;
      const auto committed = streams_.find(stream.cameraId);
      switched = running_ && committed != streams_.end() &&
                 committed->second.get() == &stream &&
                 stream.lastFrameAt <= pendingProgramUntil_;
      givenUp = !switched;
      if (switched) {
        setProgramLocked(stream);
        stickyError_.clear();
        stickyErrorAtMs_ = 0;
      }
      cameraIndex = stream.cameraIndex;
      label = stream.label;
      frameCv_.notify_all();
    }
  }
  if (switched) {
    emitCameraSessionEvent("camera_program_switched", cameraIndex, "first_frame");
  }
  if (givenUp) {
    emitCameraSessionEvent("camera_first_frame_timeout", cameraIndex, label);
  }
}

void CameraSetController::noteAudioLevel(uint64_t token, float rms) {
  std::lock_guard<std::mutex> lock(mutex_);
  const auto it = streamsByToken_.find(token);
  if (it == streamsByToken_.end()) {
    return;
  }
  // Exponential smoothing so brief transients do not dominate.
  it->second->audioLevel = 0.6f * it->second->audioLevel + 0.4f * rms;
}

void CameraSetController::resetAudioLevel(uint64_t token) {
  std::lock_guard<std::mutex> lock(mutex_);
  const auto it = streamsByToken_.find(token);
  if (it != streamsByToken_.end()) {
    it->second->audioLevel = 0.0f;
  }
}

std::vector<std::shared_ptr<CameraDeviceSession>> CameraSetController::setAudioLevelsEnabled(
    bool enabled) {
  std::lock_guard<std::mutex> lock(mutex_);
  audioLevelsEnabled_ = enabled;
  std::vector<std::shared_ptr<CameraDeviceSession>> sessions;
  for (const auto &entry : streams_) {
    sessions.push_back(entry.second->session);
  }
  return sessions;
}

bool CameraSetController::audioLevelsEnabled() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return audioLevelsEnabled_;
}

std::vector<std::shared_ptr<CameraDeviceSession>> CameraSetController::sessionsWantingAudio()
    const {
  std::lock_guard<std::mutex> lock(mutex_);
  std::vector<std::shared_ptr<CameraDeviceSession>> sessions;
  if (!audioLevelsEnabled_) {
    return sessions;
  }
  for (const auto &entry : streams_) {
    sessions.push_back(entry.second->session);
  }
  return sessions;
}

void CameraSetController::noteDeviceDisconnected(const std::string &cameraId,
                                                 const std::string &label) {
  std::shared_ptr<Stream> stream;
  int cameraIndex = -1;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    const auto open = streams_.find(cameraId);
    if (open == streams_.end()) {
      return;  // Not one of ours.
    }
    stream = open->second;
    cameraIndex = stream->cameraIndex;
  }
  std::ostringstream event;
  event << "{\"type\":\"camera_disconnected\",\"camera_index\":" << cameraIndex
        << ",\"device_name\":\"" << jsonEscape(label) << "\"}";
  emitHelperEvent(event.str());
  scheduleReopen(cameraId, cameraIndex, stream->requestedWidth, stream->requestedHeight,
                 stream->requestedFps, "device_disconnected");
}

void CameraSetController::noteDeviceConnected(const std::string &cameraId,
                                              const std::string &label) {
  bool pending = false;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    pending = reopenJobs_.wake(cameraId, Clock::now());
    if (pending) {
      reopenCv_.notify_all();
    }
  }
  std::ostringstream event;
  event << "{\"type\":\"camera_connected\",\"device_name\":\"" << jsonEscape(label)
        << "\",\"reopen_pending\":" << (pending ? "true" : "false") << "}";
  emitHelperEvent(event.str());
}

// --- Internals --------------------------------------------------------------------

// The device has a committed stream or is the program camera: a reopen of it
// is wanted. A session that was never committed (a failed switch) belongs to
// the call that opened it.
bool CameraSetController::reopenWantedLocked(const std::string &cameraId) const {
  if (running_ && programCameraId_ == cameraId) {
    return true;
  }
  return streams_.count(cameraId) > 0u;
}

void CameraSetController::setErrorLocked(const std::string &error) {
  lastError_ = error;
}

void CameraSetController::setStickyErrorLocked(const std::string &error) {
  stickyError_ = error;
  stickyErrorAtMs_ = nowNs() / 1000000ull;
}

// Gives a pending warm switch up once its deadline passed (warmSwitchExpired).
// publishFrame only judges frames that come: a session that delivers nothing
// would keep the switch for good, and every select or start of its camera
// would answer switch_pending without opening it (with stall recovery off
// nothing would ever close it). Called wherever the switch is read. Caller
// holds mutex_.
CameraSetController::PendingProgramEnd CameraSetController::expirePendingProgramLocked(
    Clock::time_point now) const {
  PendingProgramEnd end;
  if (pendingProgramToken_ == 0u || !warmSwitchExpired(pendingProgramUntil_, now)) {
    return end;
  }
  const auto stream = streamsByToken_.find(pendingProgramToken_);
  pendingProgramToken_ = 0;
  if (stream != streamsByToken_.end()) {
    end.givenUpIndex = stream->second->cameraIndex;
    end.givenUpLabel = stream->second->label;
  }
  return end;
}

// Ends a pending warm switch for an explicit program choice: the camera it
// waited for in `cancelledIndex`, or, when its deadline had passed, in
// `givenUpIndex`. The caller emits emitPendingProgramEnd once mutex_ is
// released. Caller holds mutex_.
CameraSetController::PendingProgramEnd CameraSetController::takePendingProgramLocked() {
  PendingProgramEnd end = expirePendingProgramLocked(Clock::now());
  if (pendingProgramToken_ == 0u) {
    return end;
  }
  const auto stream = streamsByToken_.find(pendingProgramToken_);
  cancelledProgramToken_ = pendingProgramToken_;
  pendingProgramToken_ = 0;
  if (stream != streamsByToken_.end()) {
    end.cancelledIndex = stream->second->cameraIndex;
  }
  // A control call may wait for this switch (awaitProgramSwitch): it ends
  // now, not at the end of its wait.
  frameCv_.notify_all();
  return end;
}

void CameraSetController::emitPendingProgramEnd(const PendingProgramEnd &end) {
  if (end.cancelledIndex >= 0) {
    emitCameraSessionEvent("camera_program_switch_cancelled", end.cancelledIndex, "replaced");
  }
  if (end.givenUpIndex >= 0) {
    emitCameraSessionEvent("camera_first_frame_timeout", end.givenUpIndex, end.givenUpLabel);
  }
}

// Where the startup grace of `stream` counts from at `now`
// (camera_startup_grace.h): its start, the read time while that has not been
// reported, kCameraSessionStartBudget after its open at the latest. Caller
// holds mutex_.
CameraSetController::Clock::time_point CameraSetController::graceStartLocked(
    const Stream &stream, Clock::time_point now) {
  return cameraStartupGraceStart(
      stream.openedAt,
      stream.sessionStarted ? std::optional<Clock::time_point>(stream.startedAt) : std::nullopt,
      now);
}

// The session of `stream` is in its startup grace at `now`; one whose start
// has not been reported is too, until its budget runs out. Caller holds
// mutex_.
bool CameraSetController::startingLocked(const Stream &stream, Clock::time_point now) {
  return now < cameraStartupGraceEnd(graceStartLocked(stream, now), stream.firstFrameAt);
}

// Opens a camera device into a new stream. The stream receives frames from
// now on (registered by token) but is not part of streams_ until the caller
// commits it. A failure returns nullptr with its reason in `error` and
// leaves lastError_ alone: control calls and the reopen worker open
// concurrently (per-device holds), so each caller reports its own error.
std::shared_ptr<CameraSetController::Stream> CameraSetController::openStream(
    int cameraIndex, const std::string &cameraId, uint32_t width, uint32_t height,
    uint32_t fps, std::string &error) {
  CameraSessionRequest request;
  request.cameraIndex = cameraIndex;
  request.cameraId = cameraId;
  request.width = width;
  request.height = height;
  request.fps = fps;
  std::shared_ptr<CameraDeviceSession> session = backend_.openSession(request, error);
  if (session == nullptr) {
    return nullptr;
  }

  auto stream = std::make_shared<Stream>();
  stream->cameraIndex = cameraIndex;
  stream->cameraId = cameraId;
  stream->label = session->label;
  stream->session = session;
  stream->requestedWidth = width;
  stream->requestedHeight = height;
  stream->requestedFps = fps;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    stream->token = ++nextStreamToken_;
    stream->openedAt = Clock::now();
    streamsByToken_[stream->token] = stream;
    ledger_.noteOpened(cameraId);
  }
  backend_.bindSession(*session, stream->token);
  return stream;
}

// Starts every stream at once: the call returns when the slowest session
// runs (or kCameraSessionStartBudget passed; a late session keeps starting
// and is reported by camera_session_start_timeout).
void CameraSetController::startStreams(const std::vector<std::shared_ptr<Stream>> &streams) {
  if (streams.empty()) {
    return;
  }
  std::vector<std::shared_ptr<CameraDeviceSession>> sessions;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    for (const auto &stream : streams) {
      sessions.push_back(stream->session);
      starting_.push_back(stream);
    }
  }
  const bool allStarted = backend_.startSessions(sessions);
  if (!allStarted) {
    for (const auto &stream : streams) {
      bool started = false;
      int cameraIndex = -1;
      {
        std::lock_guard<std::mutex> lock(mutex_);
        started = stream->sessionStarted;
        cameraIndex = stream->cameraIndex;
      }
      if (!started) {
        emitCameraSessionEvent("camera_session_start_timeout", cameraIndex, stream->label);
      }
    }
  }
  std::lock_guard<std::mutex> lock(mutex_);
  for (const auto &stream : streams) {
    const auto entry = std::find(starting_.begin(), starting_.end(), stream);
    if (entry != starting_.end()) {
      starting_.erase(entry);
    }
  }
}

// Opens `camera` beside whatever runs and makes it the program: at once, or
// (`awaitFirstFrame`) as an open standby that takes the program on its first
// frame (awaitProgramSwitch); the running program camera stays on air
// meanwhile. Other open cameras stay open as warm standbys. After a program
// choice later than `programChoices` the camera is only opened: it stays a
// standby, and the call answers success.
bool CameraSetController::openAndTakeProgram(const CameraInfo &camera, uint32_t width,
                                             uint32_t height, uint32_t fps,
                                             bool awaitFirstFrame, uint64_t programChoices) {
  uint64_t generation = 0;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    generation = sessionGeneration_;
  }
  std::string openError;
  auto stream = openStream(camera.cameraIndex, camera.cameraId, width, height, fps, openError);
  if (stream == nullptr) {
    std::lock_guard<std::mutex> lock(mutex_);
    lastError_ = openError;
    setStickyErrorLocked(openError);
    return false;
  }
  startStreams({stream});
  std::shared_ptr<Stream> replaced;
  bool stopped = false;
  bool standby = false;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    stopped = sessionGeneration_ != generation;
    // The program pointer already holds this device (the program camera's
    // session was gone): no other camera to protect, no switch to wait for.
    const bool holdsProgram = programCameraId_ == camera.cameraId;
    awaitFirstFrame = awaitFirstFrame && !holdsProgram;
    if (!stopped) {
      // A program choice made after this start was asked for (a cut beside
      // the open) keeps the program: the camera is open as a standby.
      standby = running_ && !holdsProgram && programChoices_ != programChoices;
      // Committed now, also while it waits for its first frame: a session
      // that is still starting is never closed for being late.
      replaced = commitLocked(stream);
      reopenJobs_.end(camera.cameraId);
      running_ = true;
      permissionStatus_ = "authorized";
      if (standby) {
        lastError_.clear();
      } else if (!awaitFirstFrame) {
        setProgramLocked(*stream);
        lastError_.clear();
        stickyError_.clear();
        stickyErrorAtMs_ = 0;
      }
    }
  }
  if (stopped) {
    // Stopped meanwhile: the new session goes away too.
    closeStream(stream);
    std::lock_guard<std::mutex> lock(mutex_);
    lastError_ = "The camera was stopped before it delivered a frame.";
    return false;
  }
  closeStream(replaced);
  if (standby) {
    emitCameraSessionEvent("camera_program_switch_cancelled", camera.cameraIndex,
                           "program_choice");
    return true;
  }
  if (!awaitFirstFrame) {
    emitCameraSessionEvent("camera_program_switched", camera.cameraIndex, "reopened");
    return true;
  }
  return awaitProgramSwitch(camera, stream, generation, programChoices);
}

// Moves the program to `stream`, an open (committed) standby, on its next
// frame: publishFrame moves the pointer. Waits
// CameraSetTiming::warmFirstFrameWait for that frame; without it the switch
// stays pending until its deadline (warmSwitchDeadline), and the call
// answers true (state: switch pending). True also when an explicit choice
// beside it (an auto-director cut) ends the switch first: the camera is
// open, the program is where that choice put it; and at once, without a
// switch, when such a choice was made after `programChoices`. False when the
// session or the source went away meanwhile.
bool CameraSetController::awaitProgramSwitch(const CameraInfo &camera,
                                             const std::shared_ptr<Stream> &stream,
                                             uint64_t generation, uint64_t programChoices) {
  {
    std::unique_lock<std::mutex> lock(mutex_);
    const auto committed = streams_.find(camera.cameraId);
    if (!running_ || sessionGeneration_ != generation || committed == streams_.end() ||
        committed->second != stream) {
      lastError_ = "The camera was closed before it delivered a frame.";
      return false;
    }
    if (programChoices_ != programChoices) {
      // A later program choice holds the program: the camera stays an open
      // standby and no switch waits for it.
      lastError_.clear();
      return true;
    }
    const uint64_t token = stream->token;
    pendingProgramToken_ = token;
    const auto now = Clock::now();
    // Never before this call's own wait ends: a frame within it always
    // moves the program, also for a standby late in its grace.
    pendingProgramUntil_ = warmSwitchDeadline(
        cameraStartupGraceEnd(graceStartLocked(*stream, now), stream->firstFrameAt), now);
    frameCv_.wait_for(lock, timing_.warmFirstFrameWait, [&] {
      return pendingProgramToken_ != token || sessionGeneration_ != generation;
    });
    const auto after = streams_.find(camera.cameraId);
    const bool committedAfter = running_ && sessionGeneration_ == generation &&
                                after != streams_.end() && after->second == stream;
    const bool switched = committedAfter && programCameraId_ == camera.cameraId;
    if (switched) {
      lastError_.clear();
      return true;
    }
    if (committedAfter && pendingProgramToken_ != token && cancelledProgramToken_ == token) {
      // An explicit program choice beside this call (an auto-director cut of
      // the program loop) ended the switch: the camera is open as a standby,
      // and the program is where that choice put it. No failure, no sticky
      // error; the cancel has its own event.
      lastError_.clear();
      return true;
    }
    if (pendingProgramToken_ != token || sessionGeneration_ != generation) {
      // Given up meanwhile (the session ended: a stall reopen closed it) or
      // stopped: the program stays where it was.
      if (pendingProgramToken_ == token) {
        pendingProgramToken_ = 0;
      }
      if (!running_ || sessionGeneration_ != generation) {
        // camera.stop cleared the sticky error; the stop is no camera fault.
        lastError_ = "The camera was stopped before it delivered a frame.";
        return false;
      }
      std::ostringstream message;
      message << "Camera \"" << camera.label
              << "\" delivered no frame; the program stays on the current camera.";
      lastError_ = message.str();
      setStickyErrorLocked(lastError_);
      return false;
    }
    lastError_.clear();
  }
  emitCameraSessionEvent("camera_program_switch_pending", camera.cameraIndex, "first_frame");
  return true;
}

// Tears one stream down. Called without mutex_ held (the backend's close
// blocks).
void CameraSetController::closeStream(const std::shared_ptr<Stream> &stream) {
  if (stream == nullptr) {
    return;
  }
  bool givenUp = false;
  int cameraIndex = -1;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    cameraIndex = stream->cameraIndex;
    // Counted once: stop() and a reopen job can both close one stream.
    if (streamsByToken_.erase(stream->token) > 0u) {
      ledger_.noteClosed(stream->cameraId);
    }
    if (pendingProgramToken_ == stream->token) {
      // The session ends before the frame a warm switch waits for (a stall
      // reopen after its grace): the switch is given up. Control calls
      // replace a pending switch before they close anything.
      pendingProgramToken_ = 0;
      givenUp = true;
      frameCv_.notify_all();
    }
  }
  if (givenUp) {
    emitCameraSessionEvent("camera_first_frame_timeout", cameraIndex, stream->label);
  }
  backend_.closeSession(*stream->session);
}

// --- Recovery ---------------------------------------------------------------------

// A repeated failure only refreshes the sticky error. The error stays sticky
// until the reopen succeeds or the camera is stopped. Only for a wanted
// device (reopenWantedLocked).
void CameraSetController::scheduleReopen(const std::string &cameraId, int lastIndex,
                                         uint32_t width, uint32_t height, uint32_t fps,
                                         const std::string &reason) {
  std::thread finished;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    if (!running_ || !reopenWantedLocked(cameraId)) {
      return;
    }
    setStickyErrorLocked(reason);
    CameraReopenJob job;
    job.cameraId = cameraId;
    job.lastIndex = lastIndex;
    job.width = width;
    job.height = height;
    job.fps = fps;
    job.reason = reason;
    if (!reopenJobs_.schedule(std::move(job), Clock::now())) {
      return;
    }
    std::ostringstream event;
    event << "{\"type\":\"camera_reopen_scheduled\",\"camera_index\":" << lastIndex
          << ",\"reason\":\"" << jsonEscape(reason) << "\",\"backoff_ms\":"
          << kCameraReopenBackoffs[0].count() << "}";
    emitHelperEvent(event.str());
    if (reopenThreadRunning_) {
      reopenCv_.notify_all();
      return;
    }
    if (reopenThread_.joinable()) {
      finished = std::move(reopenThread_);
    }
    reopenThreadRunning_ = true;
    const uint64_t generation = sessionGeneration_;
    reopenThread_ = std::thread([this, generation] { runReopenWorker(generation); });
  }
  if (finished.joinable()) {
    finished.join();
  }
}

// One worker for all pending reopens: sleeps until the earliest job is due
// or a waiting session's first frame or deadline comes (or a device connect,
// stop, new job or the end of a control call wakes it). It opens one session
// at a time; a session that waits for its first frame does so beside the
// attempts of other devices (camera_reopen_policy.h). Each attempt either
// commits its new session or leaves its job with the next backoff.
void CameraSetController::runReopenWorker(uint64_t generation) {
  while (true) {
    std::optional<CameraReopenJob> job;
    std::vector<ReopenWait> ended;
    {
      std::unique_lock<std::mutex> lock(mutex_);
      while (true) {
        const bool stopped = !running_ || sessionGeneration_ != generation;
        const auto now = Clock::now();
        // Waits that ended: a first frame, the deadline or a stop.
        for (auto wait = reopenWaits_.begin(); wait != reopenWaits_.end();) {
          if (stopped || wait->stream->hasFrame || now >= wait->deadline) {
            ended.push_back(std::move(*wait));
            wait = reopenWaits_.erase(wait);
          } else {
            ++wait;
          }
        }
        if (!ended.empty()) {
          break;
        }
        const bool noJobs = stopped || reopenJobs_.empty();
        if (noJobs && reopenWaits_.empty()) {
          reopenThreadRunning_ = false;
          return;
        }
        if (!noJobs) {
          if (std::optional<CameraReopenJob> due = reopenJobs_.takeDue(now)) {
            job = std::move(due);
            break;
          }
        }
        std::optional<Clock::time_point> wakeAt;
        if (!noJobs) {
          wakeAt = reopenJobs_.nextDueAt();
        }
        for (const ReopenWait &wait : reopenWaits_) {
          if (!wakeAt || wait.deadline < *wakeAt) {
            wakeAt = wait.deadline;
          }
        }
        if (wakeAt) {
          reopenCv_.wait_until(lock, *wakeAt);
        } else {
          reopenCv_.wait(lock);
        }
      }
    }
    for (const ReopenWait &wait : ended) {
      finishReopenWait(wait, generation);
    }
    if (job) {
      attemptReopen(*job, generation);
    }
  }
}

// Ends the attempt on `cameraId` (camera_reopen_policy.h): reopened ends the
// job, a failure leaves it with the next backoff and its error as the sticky
// error (lastError_ is not touched here).
void CameraSetController::finishReopenAttempt(const std::string &cameraId, bool reopened,
                                              const std::string &error) {
  std::lock_guard<std::mutex> lock(mutex_);
  reopenJobs_.finishAttempt(cameraId, reopened, Clock::now());
  if (!error.empty()) {
    setStickyErrorLocked(error);
  }
  reopenCv_.notify_all();
}

// A failed attempt: its event, and its job keeps the next backoff.
void CameraSetController::failReopenAttempt(const CameraReopenJob &job, int cameraIndex,
                                            const std::string &error) {
  std::ostringstream failure;
  failure << "{\"type\":\"camera_reopen_failure\",\"camera_index\":" << cameraIndex
          << ",\"attempt\":" << (job.attempt + 1) << ",\"error\":\"" << jsonEscape(error)
          << "\"}";
  emitHelperEvent(failure.str());
  finishReopenAttempt(job.cameraId, /*reopened=*/false,
                      error.empty() ? "Could not reopen the camera." : error);
}

void CameraSetController::attemptReopen(const CameraReopenJob &job, uint64_t generation) {
  {
    // Delivering again since the job was scheduled: nothing to reopen.
    std::lock_guard<std::mutex> lock(mutex_);
    const auto open = streams_.find(job.cameraId);
    if (open != streams_.end() && cameraReopenJobObsolete(job, open->second->lastFrameAt)) {
      reopenJobs_.finishAttempt(job.cameraId, /*reopened=*/true, Clock::now());
      stickyError_.clear();
      stickyErrorAtMs_ = 0;
      reopenCv_.notify_all();
      return;
    }
  }
  const std::vector<CameraInfo> cameras = enumerateCameras(/*controlCall=*/false);
  const CameraInfo *camera = findCameraById(cameras, job.cameraId);
  if (camera == nullptr) {
    // Unplugged: wait for the connect notification (or the next backoff).
    finishReopenAttempt(job.cameraId, /*reopened=*/false, "");
    return;
  }
  std::ostringstream attemptEvent;
  attemptEvent << "{\"type\":\"camera_reopen_attempt\",\"camera_index\":" << camera->cameraIndex
               << ",\"attempt\":" << (job.attempt + 1) << ",\"reason\":\""
               << jsonEscape(job.reason) << "\",\"device_name\":\"" << jsonEscape(camera->label)
               << "\"}";
  emitHelperEvent(attemptEvent.str());

  // The failed session of the same device goes first: the device must not
  // run twice with different formats, and a dead session holds no picture
  // anyway. The program pointer keeps the device id, so the new session of
  // the program camera is the program again once it is committed.
  std::shared_ptr<Stream> previous;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    const auto open = streams_.find(job.cameraId);
    if (open != streams_.end()) {
      previous = open->second;
      streams_.erase(open);
    }
  }
  closeStream(previous);

  // The new session applies the planned format again (the backend's open:
  // device format and frame rate for the job's size), so a camera another
  // app switched to another mode comes back in ours. It gets the full
  // first-frame wait from its start (a camera may need several seconds after
  // each stream start); the worker goes on with other devices meanwhile.
  std::string error;
  auto stream = openStream(camera->cameraIndex, camera->cameraId, job.width, job.height,
                           job.fps, error);
  if (stream == nullptr) {
    failReopenAttempt(job, camera->cameraIndex, error);
    return;
  }
  startStreams({stream});
  {
    std::lock_guard<std::mutex> lock(mutex_);
    if (!stream->hasFrame && running_ && sessionGeneration_ == generation) {
      ReopenWait wait;
      wait.job = job;
      wait.cameraIndex = camera->cameraIndex;
      wait.label = camera->label;
      wait.stream = stream;
      wait.deadline = Clock::now() + timing_.reopenFirstFrameWait;
      reopenWaits_.push_back(std::move(wait));
      return;
    }
  }
  // Delivered during its start (or stopped meanwhile): ends at once.
  ReopenWait immediate;
  immediate.job = job;
  immediate.cameraIndex = camera->cameraIndex;
  immediate.label = camera->label;
  immediate.stream = stream;
  finishReopenWait(immediate, generation);
}

// Ends an attempt whose session waited for its first frame: commits it, or
// closes it and leaves the job with its next backoff. After a stop the
// session goes away without an event.
void CameraSetController::finishReopenWait(const ReopenWait &wait, uint64_t generation) {
  const CameraReopenJob &job = wait.job;
  std::shared_ptr<Stream> stream = wait.stream;
  bool stopped = false;
  bool delivered = false;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    stopped = !running_ || sessionGeneration_ != generation;
    delivered = stream->hasFrame;
  }
  if (stopped || !delivered) {
    closeStream(stream);
    if (stopped) {
      finishReopenAttempt(job.cameraId, /*reopened=*/false, "");
      return;
    }
    failReopenAttempt(
        job, wait.cameraIndex,
        "Camera delivered no frame within " +
            std::to_string(std::chrono::duration_cast<std::chrono::seconds>(
                               timing_.reopenFirstFrameWait)
                               .count()) +
            " s of the reopen.");
    return;
  }

  std::shared_ptr<Stream> old;
  int cameraIndex = wait.cameraIndex;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    if (!running_ || sessionGeneration_ != generation) {
      old = stream;  // Stopped meanwhile: the new session goes away too.
    } else {
      // The session is committed under its device: it replaces at most a
      // session of the same device, never the one of another camera that
      // had this list index before. A reopened standby or PiP camera does
      // not take the program; the program camera is the program again,
      // since the pointer names the device.
      old = commitLocked(stream);
      cameraIndex = stream->cameraIndex;
      if (job.cameraId == programCameraId_) {
        programIndex_ = cameraIndex;
      }
      // lastError_ stays: the reopen worker never writes it.
      stickyError_.clear();
      stickyErrorAtMs_ = 0;
    }
    reopenJobs_.finishAttempt(job.cameraId, /*reopened=*/true, Clock::now());
    reopenCv_.notify_all();
  }
  closeStream(old);
  std::ostringstream success;
  success << "{\"type\":\"camera_reopen_success\",\"camera_index\":" << cameraIndex
          << ",\"device_name\":\"" << jsonEscape(wait.label) << "\"}";
  emitHelperEvent(success.str());
}

}  // namespace broadify::meeting
