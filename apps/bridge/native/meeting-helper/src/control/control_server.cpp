#include "control/control_server.h"

#include "capture/camera_capture_plan.h"
#include "capture/camera_open_jobs.h"
#include "capture/camera_synthetic.h"
#include "compose/program_geometry.h"
#include "live/program_stream.h"
#include "live_stream/viewer_offer_parse.h"

#include "output/vcam_controller.h"
#include "pipeline/camera_stall_watch.h"
#include "preview/preview_frame_store.h"
#include "preview/vcam_shm_ring_win.h"
#include "preview/vcam_writer_generation.h"
#include "recorder/meeting_recorder.h"
#include "util/frame_rotate.h"
#include "util/helper_event_log.h"
#include "util/json_utils.h"

#include "helper_common/rpc_transport.h"

#include <algorithm>
#include <cctype>
#include <cerrno>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <functional>
#include <iostream>
#include <iterator>
#include <memory>
#include <mutex>
#include <optional>
#include <sstream>
#include <vector>

namespace broadify::meeting {
namespace {

std::string programSectionJson(const MeetingState &state, const std::string &section) {
  if (section == "speaker_layout") {
    return state.speakerLayout.rawJson;
  }
  if (section == "cornerbug") {
    return state.cornerbug.rawJson;
  }
  if (section == "media_layer") {
    return state.mediaLayer.rawJson;
  }
  if (section == "graphics") {
    return state.graphics.rawJson;
  }
  if (section == "camera") {
    return state.cameraRender.rawJson;
  }
  return "{\"enabled\":false}";
}

std::string jsonNumber(double value) {
  if (!std::isfinite(value)) {
    return "0";
  }
  std::ostringstream out;
  out << value;
  return out.str();
}

std::string nullableJsonString(const std::string &value) {
  return value.empty() ? "null" : "\"" + jsonEscape(value) + "\"";
}

// Tri-state boolean: unset = null (e.g. "no check performed").
std::string nullableJsonBool(const std::optional<bool> &value) {
  if (!value.has_value()) {
    return "null";
  }
  return *value ? "true" : "false";
}

// continuity of state.get (docs/bridge/features/meeting-status-contract.md):
// capture sessions per device, the age of the program's camera picture,
// raw-stream connects of the virtual camera and ticks without a camera
// picture. All monotonic; read without the state lock.
std::string continuityJson(const CameraSource &camera, const ContinuityCounters &counters) {
  static_assert(ProgramCameraAgeMeter::kRecentSeconds == 10u, "max_10s_ms");
  std::ostringstream out;
  out << "{\"camera_sessions\":{";
  bool first = true;
  for (const auto &[stableKey, sessions] : camera.cameraSessions()) {
    out << (first ? "" : ",") << "\"" << jsonEscape(stableKey) << "\":{\"session_token\":\""
        << jsonEscape(sessions.sessionToken) << "\",\"opens\":" << sessions.opens
        << ",\"closes\":" << sessions.closes << "}";
    first = false;
  }
  const ProgramCameraAgeMeter::Snapshot age = counters.programCamera.snapshot(nowNs());
  out << "},\"program_camera\":{\"current_ms\":"
      << (age.currentMs ? std::to_string(*age.currentMs) : std::string("null"))
      << ",\"max_ms\":" << age.maxMs << ",\"max_10s_ms\":" << age.maxRecentMs
      << ",\"stale_total_ms\":" << age.staleTotalMs
      << "},\"vcam_raw_connects\":" << counters.vcamRawConnects.load(std::memory_order_relaxed)
      << ",\"ticks_without_camera_layer\":"
      << counters.ticksWithoutCameraLayer.load(std::memory_order_relaxed) << "}";
  return out.str();
}

// Compact projection of the active program state for the meeting_status push:
// only the parsed on/off + identity fields that other control clients need to
// mirror "which button is active" and geometry. Deliberately excludes
// heavy/volatile data (cornerbug image_data_url, media rendered_page_path) —
// those stay retrievable via program.get so the 2s status push stays small.
std::string programSummaryJson(const MeetingState &state) {
  std::ostringstream out;
  out << "{"
      << "\"media_layer\":{\"enabled\":"
      << (state.mediaLayer.enabled ? "true" : "false") << ",\"mode\":\""
      << jsonEscape(state.mediaLayer.mode) << "\",\"source\":\""
      << jsonEscape(state.mediaLayer.source) << "\",\"page\":" << state.mediaLayer.page
      << ",\"page_count\":" << state.mediaLayer.pageCount << ",\"asset_id\":"
      << nullableJsonString(state.mediaLayer.assetId)
      << ",\"template_id\":" << nullableJsonString(state.mediaLayer.templateId)
      << ",\"render_status\":"
      << nullableJsonString(state.mediaLayer.renderStatus)
      << ",\"x\":" << jsonNumber(state.mediaLayer.x)
      << ",\"y\":" << jsonNumber(state.mediaLayer.y)
      << ",\"width\":" << jsonNumber(state.mediaLayer.width)
      << ",\"height\":" << jsonNumber(state.mediaLayer.height)
      << ",\"rotation\":" << jsonNumber(state.mediaLayer.rotation)
      << ",\"rotation_x\":" << jsonNumber(state.mediaLayer.rotationX)
      << ",\"rotation_y\":" << jsonNumber(state.mediaLayer.rotationY)
      << "},"
      << "\"camera_render\":{\"enabled\":"
      << (state.cameraRender.enabled ? "true" : "false") << ",\"mirror\":"
      << (state.cameraRender.mirror ? "true" : "false") << "},"
      << "\"speaker_layout\":{\"enabled\":"
      << (state.speakerLayout.enabled ? "true" : "false") << ",\"layout\":\""
      << jsonEscape(state.speakerLayout.layout) << "\",\"scale\":"
      << jsonNumber(state.speakerLayout.scale) << "},"
      << "\"cornerbug\":{\"enabled\":"
      << (state.cornerbug.enabled ? "true" : "false") << ",\"has_image\":"
      << (state.cornerbug.hasImage ? "true" : "false")
      << ",\"x\":" << jsonNumber(state.cornerbug.x)
      << ",\"y\":" << jsonNumber(state.cornerbug.y)
      << ",\"size\":" << jsonNumber(state.cornerbug.size)
      << ",\"logo_asset_id\":" << nullableJsonString(state.cornerbug.logoAssetId)
      << "},"
      << "\"graphics\":{\"enabled\":"
      << (state.graphics.enabled ? "true" : "false") << ",\"graphic_id\":"
      << nullableJsonString(state.graphics.graphicId)
      << ",\"template\":"
      << nullableJsonString(state.graphics.templateName)
      << ",\"source\":"
      << nullableJsonString(state.graphics.source)
      << ",\"handoff_target\":"
      << nullableJsonString(state.graphics.handoffTarget)
      << "}}";
  return out.str();
}

bool isProgramSection(const std::string &section) {
  return section == "speaker_layout" || section == "cornerbug" || section == "media_layer" || section == "graphics" || section == "camera";
}

std::string metricNumber(double value) {
  return value >= 0.0 ? std::to_string(value) : "null";
}

std::string normalizedQualityMode(const std::string &qualityMode) {
  if (qualityMode == "fast" || qualityMode == "accurate") {
    return qualityMode;
  }
  return "balanced";
}

std::string normalizedPerformanceMode(const std::string &performanceMode) {
  if (performanceMode == "high_quality" || performanceMode == "quality" ||
      performanceMode == "balanced" || performanceMode == "performance") {
    return performanceMode;
  }
  return "high_quality";
}

uint32_t clampedPixelRadius(int value, uint32_t maxValue) {
  return static_cast<uint32_t>(std::clamp(value, 0, static_cast<int>(maxValue)));
}

double clampedDouble(double value, double minValue, double maxValue) {
  return std::clamp(value, minValue, maxValue);
}

KeyerDegradationSettings normalizedDegradationSettings(KeyerDegradationSettings settings) {
  settings.freshMaskAgeMs = clampedDouble(settings.freshMaskAgeMs, 0.0, 500.0);
  settings.maxMaskAgeMs = clampedDouble(settings.maxMaskAgeMs, settings.freshMaskAgeMs, 2000.0);
  return settings;
}

// Signature over every keyer.configure-relevant field; used to skip the
// disruptive status reset (passthrough/pending) when a configure call does
// not actually change anything (idempotent re-sends from the web app).
std::string keyerConfigSignature(const MeetingState &state) {
  std::ostringstream signature;
  // Identity metadata does not change rendering and must not trigger the signature-driven keyer reset.
  signature << state.keyerEnabled << '|' << state.requestedKeyerModel << '|'
            << state.backgroundMode << '|' << state.backgroundImagePath << '|'
            << state.qualityMode << '|' << state.performanceMode << '|'
            << state.maskErodePx << '|' << state.maskDilatePx << '|'
            << state.maskFeatherPx << '|' << state.dynamicDilation << '|'
            << state.temporalBlendEnabled << '|' << state.edgeStabilizationEnabled << '|'
            << state.edgeStabilizationStrength << '|'
            << state.degradationSettings.freshMaskAgeMs << '|'
            << state.degradationSettings.maxMaskAgeMs;
  return signature.str();
}

// The camera list of one RPC, enumerated on first use and at most once: an
// enumeration is a device query (on macOS it can reach the camera permission
// check), and connection flows of other clients repeat camera.start often.
class CameraListOnce {
 public:
  explicit CameraListOnce(CameraSource &camera) : camera_(camera) {}

  const std::vector<CameraInfo> &get() {
    if (!cameras_) {
      cameras_ = camera_.listCameras();
    }
    return *cameras_;
  }

 private:
  CameraSource &camera_;
  std::optional<std::vector<CameraInfo>> cameras_;
};

// The camera a call names (rule R6: by device, not by list position),
// resolved once against the camera list of this call. With a stable key the
// reference names that device and carries its index in this list; a key that
// is not listed names no camera (an invalid reference), never the camera at
// the index sent beside it, which may be another device by now. Without a
// key the reference carries the index alone and nothing is enumerated here:
// a backend that names its cameras by device resolves it to the device at
// that position at its entry, a backend that keys its sessions by list
// position takes it as it is.
CameraRef resolveCameraRef(CameraListOnce &listed, const std::string &stableKey,
                           int fallbackIndex) {
  if (stableKey.empty()) {
    return CameraRef{"", fallbackIndex};
  }
  const std::vector<CameraInfo> &cameras = listed.get();
  const auto match = std::find_if(
      cameras.begin(), cameras.end(), [&stableKey](const CameraInfo &info) {
        return info.stableKey == stableKey || info.cameraId == stableKey;
      });
  if (match == cameras.end()) {
    return CameraRef{};
  }
  return CameraRef{match->stableKey.empty() ? match->cameraId : match->stableKey,
                   match->cameraIndex};
}

// `,"<name>":"<key>"` for an answer that names a camera by its device, else
// nothing (a backend that does not name its cameras: the answer stays as it
// was).
std::string stableKeyField(const char *name, const std::string &stableKey) {
  return stableKey.empty() ? std::string()
                           : ",\"" + std::string(name) + "\":\"" + jsonEscape(stableKey) + "\"";
}

// The device a call addressed, for its answer: the key it sent, else the key
// of the camera it reached where the backend names it (the camera a switch
// now waits for, or the program camera).
std::string addressedStableKey(const CameraSource &camera, const CameraRef &target) {
  if (!target.stableKey.empty()) {
    return target.stableKey;
  }
  const CameraRef pending = camera.pendingProgramCamera();
  if (sameCamera(pending, target)) {
    return pending.stableKey;
  }
  const CameraRef program = camera.programCamera();
  return sameCamera(program, target) ? program.stableKey : std::string();
}

bool activeCameraMatches(CameraSource &camera, CameraListOnce &listed,
                         const CameraRef &target) {
  if (!camera.isRunning()) {
    return false;
  }
  const CameraRef program = camera.programCamera();
  if (!program.stableKey.empty()) {
    // The backend names its program camera by device: the camera on air is
    // the requested one when they are the same device (or, for a call
    // without a key, when it has the requested list index) and it has a
    // committed capture session. A program camera without a session (a
    // reopen closed it) is opened again by the call.
    const std::vector<CameraStreamStatus> streams = camera.openCameraStatus();
    const bool hasSession =
        std::any_of(streams.begin(), streams.end(), [&program](const CameraStreamStatus &stream) {
          return !stream.pending && stream.stableKey == program.stableKey;
        });
    return hasSession && sameCamera(program, target);
  }
  const int activeIndex = program.cameraIndex;
  // camera.select moves the program pointer (activeCameraIndex) WITHOUT opening
  // a capture session for it. Trusting the pointer alone made camera.start's
  // idempotency guard short-circuit a select()-then-start() switch to a
  // not-yet-opened camera — the session was never opened and the feed stayed
  // black (external webcams, both platforms). Only treat the camera as already
  // active when a live capture session actually exists for the program index;
  // activeCameraSet() reports the truly-open cameras (keys of the backend's
  // session/stream map), unlike activeCameraIndex().
  const std::vector<int> openCameras = camera.activeCameraSet();
  if (std::find(openCameras.begin(), openCameras.end(), activeIndex) ==
      openCameras.end()) {
    return false;
  }
  if (target.stableKey.empty()) {
    return activeIndex == target.cameraIndex;
  }
  const std::vector<CameraInfo> &cameras = listed.get();
  const auto match = std::find_if(
      cameras.begin(), cameras.end(), [activeIndex](const CameraInfo &info) {
        return info.cameraIndex == activeIndex;
      });
  return match != cameras.end() &&
         (match->stableKey == target.stableKey || match->cameraId == target.stableKey);
}

void markProgramDirty(MeetingState &state, bool graphicsDirty = false) {
  state.programDirty = true;
  state.graphicsDirty = state.graphicsDirty || graphicsDirty;
  ++state.programRevision;
}

// --- Camera capture plan and rotation (ADR-0010 addendum 2026-11-26) -------

const CameraInfo *findCameraByIndex(const std::vector<CameraInfo> &cameras,
                                    int cameraIndex) {
  const auto match = std::find_if(
      cameras.begin(), cameras.end(), [cameraIndex](const CameraInfo &info) {
        return info.cameraIndex == cameraIndex;
      });
  return match == cameras.end() ? nullptr : &*match;
}

// The listed camera a reference names: by its device, else by its index.
const CameraInfo *findCameraByRef(const std::vector<CameraInfo> &cameras,
                                  const CameraRef &camera) {
  if (camera.stableKey.empty()) {
    return findCameraByIndex(cameras, camera.cameraIndex);
  }
  const auto match = std::find_if(
      cameras.begin(), cameras.end(), [&camera](const CameraInfo &info) {
        return info.stableKey == camera.stableKey || info.cameraId == camera.stableKey;
      });
  return match == cameras.end() ? nullptr : &*match;
}

// The cameras that are open, as references: by device where the backend
// reports its streams (macOS, the test camera), else by the list indices of
// its open set.
std::vector<CameraRef> openCameraRefs(const CameraSource &camera) {
  std::vector<CameraRef> open;
  for (const CameraStreamStatus &stream : camera.openCameraStatus()) {
    if (!stream.pending) {
      open.push_back(CameraRef{stream.stableKey, stream.cameraIndex});
    }
  }
  if (open.empty()) {
    for (const int cameraIndex : camera.activeCameraSet()) {
      open.push_back(CameraRef{"", cameraIndex});
    }
  }
  return open;
}

// Rotation stored for a camera (by stable_key, else by camera_id); caller
// holds state.mutex.
uint32_t storedCameraRotationLocked(const MeetingState &state,
                                    const CameraInfo &camera) {
  auto match = state.cameraRotations.find(camera.stableKey);
  if (match == state.cameraRotations.end() && !camera.cameraId.empty()) {
    match = state.cameraRotations.find(camera.cameraId);
  }
  return match == state.cameraRotations.end() ? 0u : match->second;
}

// Rebuilds the index -> rotation map the pipeline reads for a backend that
// does not name its cameras by device (it never enumerates cameras itself;
// where the backend names the device, the pipeline reads the rotation by its
// stable key and this map is not used).
void refreshCameraRotationIndex(MeetingState &state,
                                const std::vector<CameraInfo> &cameras) {
  std::lock_guard<std::mutex> lock(state.mutex);
  state.cameraRotationByIndex.clear();
  for (const CameraInfo &camera : cameras) {
    const uint32_t rotation = storedCameraRotationLocked(state, camera);
    if (rotation != 0u) {
      state.cameraRotationByIndex[camera.cameraIndex] = rotation;
    }
  }
}

// Capture size for `cameraIndex` as the program camera: program format,
// the camera's rotation and 4K modes, keying (now, or `keyerEnabled` when the
// caller is about to change it) and the host's release (planCameraCapture).
CameraCapturePlan planProgramCamera(MeetingState &state, const Options &options,
                                    const std::vector<CameraInfo> &cameras,
                                    int cameraIndex,
                                    std::optional<bool> keyerEnabled = std::nullopt) {
  CameraCapturePlanInput input;
  input.programWidth = options.width;
  input.programHeight = options.height;
  input.programFps = options.fps;
  input.uhdPortraitMaxFps = options.cameraUhdPortraitMaxFps;
  const CameraInfo *info = findCameraByIndex(cameras, cameraIndex);
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    input.keyerEnabled = keyerEnabled.value_or(state.keyerEnabled);
    input.rotationDegrees = info != nullptr ? storedCameraRotationLocked(state, *info) : 0u;
  }
  if (info != nullptr) {
    input.cameraUhdFps = info->uhdFps;
    input.cameraHasUhdMode = info->hasUhdMode;
  }
  return planCameraCapture(input);
}

// A control call left the program camera running with `plan` (camera.start,
// camera.select, camera.open_set, a re-plan): the plan, and when it opened
// the camera unless `opened` is false (an additive camera.open_set kept the
// running program session as it was).
void rememberProgramCameraPlan(MeetingState &state, const CameraCapturePlan &plan,
                               bool opened = true) {
  std::lock_guard<std::mutex> lock(state.mutex);
  state.programCameraPlanned = true;
  state.programCameraPlan = plan;
  // A plan recorded for the program replaces the one a pending switch
  // waited with (the backend ended that switch).
  state.pendingProgramCameraPlan.reset();
  if (opened) {
    state.programCameraOpenedAt = std::chrono::steady_clock::now();
  }
}

// Whether the program camera's device has another capture session than in
// `sessionsBefore` (the backend's session ledger, camera_session_ledger.h):
// the call in between opened it. True when the backend names no program
// camera, since nothing then tells a kept session apart.
bool programCameraSessionChanged(
    const CameraSource &camera,
    const std::map<std::string, CameraSessionCounts> &sessionsBefore) {
  const std::string key = camera.activeCameraStableKey();
  if (key.empty()) {
    return true;
  }
  const std::map<std::string, CameraSessionCounts> sessionsAfter = camera.cameraSessions();
  const auto before = sessionsBefore.find(key);
  const auto after = sessionsAfter.find(key);
  return before == sessionsBefore.end() || after == sessionsAfter.end() ||
         before->second.sessionToken != after->second.sessionToken;
}

// The reason each camera of an open set gives on its own (its own plan), for
// the status of whichever camera is in the program: a conference set is
// opened at one size, planned for its first camera, and a 1080p-only camera
// cut to the program after a 4K one has `camera_size`, not `device`.
// Recorded for every open camera, by its device and by its list index (the
// index for a backend that does not name its cameras by device).
void rememberCameraPlanReasons(MeetingState &state, const Options &options,
                               const CameraSource &camera,
                               const std::vector<CameraInfo> &cameras) {
  std::map<std::string, CameraUpscaleReason> byStableKey;
  std::map<int, CameraUpscaleReason> byIndex;
  for (const CameraRef &open : openCameraRefs(camera)) {
    const CameraInfo *info = findCameraByRef(cameras, open);
    if (info == nullptr) {
      continue;
    }
    const CameraUpscaleReason reason =
        planProgramCamera(state, options, cameras, info->cameraIndex).reason;
    byIndex[info->cameraIndex] = reason;
    if (!open.stableKey.empty()) {
      byStableKey[open.stableKey] = reason;
    }
  }
  std::lock_guard<std::mutex> lock(state.mutex);
  state.cameraPlanReasonByStableKey = std::move(byStableKey);
  state.cameraPlanReasonByIndex = std::move(byIndex);
}

// The tallest capture plan on air or about to come on air: the program plan
// and the plan a pending warm switch waits with (the awaited camera's first
// frame brings it on air). 0 before the first plan. Caller holds
// state.mutex.
uint32_t plannedCameraHeightLocked(const MeetingState &state) {
  uint32_t height = state.programCameraPlanned ? state.programCameraPlan.height : 0u;
  if (state.pendingProgramCameraPlan) {
    height = std::max(height, state.pendingProgramCameraPlan->plan.height);
  }
  return height;
}

// Whether the program camera was opened with another size than `plan` asks
// for (nothing to compare before the first plan).
bool programCameraPlanChanges(MeetingState &state, const CameraCapturePlan &plan) {
  std::lock_guard<std::mutex> lock(state.mutex);
  return !state.programCameraPlanned ||
         state.programCameraPlan.width != plan.width ||
         state.programCameraPlan.height != plan.height;
}

// Opens the cameras that are open again in the size of `plan`, program camera
// first so it stays the program feed. The backend's reopen where it has one
// (Windows), a fresh start of the same set otherwise (macOS).
// The open cameras, program camera first (it stays the program feed of a
// fresh startSet).
std::vector<CameraRef> openCamerasProgramFirst(CameraSource &camera) {
  std::vector<CameraRef> openSet = openCameraRefs(camera);
  const CameraRef programCamera = camera.programCamera();
  const auto program =
      std::find_if(openSet.begin(), openSet.end(), [&programCamera](const CameraRef &open) {
        return sameCamera(open, programCamera);
      });
  if (program != openSet.end()) {
    std::rotate(openSet.begin(), program, program + 1);
  }
  return openSet;
}

// Opens `openSet` (program camera first) in the size of `plan`: the
// backend's reopen where it has one (Windows), a fresh start of the set
// otherwise (macOS, which stops the set first).
bool reopenCameraSetWithPlan(CameraSource &camera, MeetingState &state,
                             const std::vector<CameraRef> &openSet,
                             const CameraCapturePlan &plan, uint32_t fps) {
  if (openSet.empty()) {
    return false;
  }
  const bool reopened = camera.reopen(plan.width, plan.height, fps) ||
                        camera.startCameraDeviceSet(openSet, plan.width, plan.height, fps);
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    state.cameraRunning = camera.isRunning();
    state.activeCameraIndex = state.cameraRunning ? camera.activeCameraIndex() : -1;
    markProgramDirty(state);
  }
  if (reopened) {
    rememberProgramCameraPlan(state, plan);
  }
  return reopened;
}

bool reopenCamerasWithPlan(CameraSource &camera, MeetingState &state,
                           const CameraCapturePlan &plan, uint32_t fps) {
  return reopenCameraSetWithPlan(camera, state, openCamerasProgramFirst(camera),
                                 plan, fps);
}

// Opens `target` as the program camera in the size of its plan and records
// plan, reasons and rotations. Shared by camera.start and by
// camera.select while a camera runs (ADR-0012: the program pointer never
// moves to a camera without a session; selecting a closed one opens it).
// On macOS the backend keeps the running program camera on air until the new
// one delivers (warm switch); a failed switch therefore leaves the previous
// camera running, and the state follows the backend instead of declaring the
// camera stopped. A camera that has not delivered within the switch's wait
// stays open and the switch is pending (`switch_pending` in the answer): the
// program moves to it on its first frame (camera_warm_switch.h). The camera on
// air keeps the program plan and open time until then; the new camera's plan
// waits beside it (MeetingState::pendingProgramCameraPlan).
struct ProgramCameraStart {
  bool started = false;
  bool switchPending = false;
  // The call's error when the camera did not start.
  CameraOpenOutcome error;
};

// `,"switch_pending":true` for an answer whose switch is pending, else
// nothing (the answers without a pending switch stay as they were).
std::string switchPendingField(bool pending) {
  return pending ? ",\"switch_pending\":true" : "";
}

// The operator chose the camera on air: a pending switch to another camera
// ends, and the plan it waited with goes with it.
void cancelPendingProgramSwitch(CameraSource &camera, MeetingState &state) {
  camera.cancelPendingProgramSwitch();
  std::lock_guard<std::mutex> lock(state.mutex);
  state.pendingProgramCameraPlan.reset();
}

// `programChoices`: set for a call that runs as a job, the backend's count of
// program choices when it was asked for (CameraSource::startCameraDeviceAsOf):
// after a later cut the camera opens as a standby and the program stays.
ProgramCameraStart openProgramCamera(const char *failureCode, MeetingState &state,
                                     CameraSource &camera, const Options &options,
                                     const std::vector<CameraInfo> &cameras,
                                     const CameraRef &target,
                                     std::optional<uint64_t> programChoices) {
  // Capture size from the plan (planCameraCapture): the program size in
  // landscape; in portrait 1920x1080, or 3840x2160 from an upright camera
  // with 4K at the program rate where the host allows it.
  const CameraCapturePlan plan = planProgramCamera(state, options, cameras, target.cameraIndex);
  const bool started =
      programChoices
          ? camera.startCameraDeviceAsOf(target, plan.width, plan.height, options.fps,
                                         *programChoices)
          : camera.startCameraDevice(target, plan.width, plan.height, options.fps);
  // The pending camera first, then the program (as the loop settles them),
  // so a switch made between the two reads still counts as made.
  const CameraRef pending = started ? camera.pendingProgramCamera() : CameraRef{};
  const bool switchPending = started && sameCamera(pending, target);
  const bool onAir = started && !switchPending && sameCamera(camera.programCamera(), target);
  if (switchPending) {
    // Held by the device the backend names, so the plan stays with the
    // camera when the list changes its order before the first frame.
    std::lock_guard<std::mutex> lock(state.mutex);
    state.pendingProgramCameraPlan = MeetingState::PendingProgramCameraPlan{pending, plan};
  } else if (onAir) {
    rememberProgramCameraPlan(state, plan);
  } else if (started) {
    // Opened, but an explicit choice beside this call (a cut on the control
    // thread while this call opened, an auto-director cut of the program
    // loop) holds the program: the plan of the camera on air stays, and no
    // switch waits any more.
    std::lock_guard<std::mutex> lock(state.mutex);
    state.pendingProgramCameraPlan.reset();
  }
  if (started) {
    rememberCameraPlanReasons(state, options, camera, cameras);
    refreshCameraRotationIndex(state, cameras);
  }
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    state.cameraRunning = camera.isRunning();
    state.activeCameraIndex = state.cameraRunning ? camera.activeCameraIndex() : -1;
    markProgramDirty(state);
  }
  ProgramCameraStart result;
  result.started = started;
  result.switchPending = switchPending;
  if (!started) {
    const std::string permissionStatus = camera.cameraPermissionStatus();
    const std::string code = permissionStatus == "denied" || permissionStatus == "restricted"
        ? "camera_permission_denied"
        : failureCode;
    result.error = CameraOpenOutcome::failure(code, camera.lastError());
  }
  return result;
}

// camera_format of state.get with how the program draws it; caller holds
// state.mutex.
std::optional<CameraCaptureFormat> programCaptureFormatLocked(
    const MeetingState &state, const CameraSource &camera, const Options &options) {
  std::optional<CameraCaptureFormat> format = camera.programCaptureFormat();
  if (!format || format->width == 0u || format->height == 0u) {
    return format;
  }
  CameraCapturePlan plan = state.programCameraPlan;
  if (!state.programCameraPlanned) {
    CameraCapturePlanInput input;
    input.programWidth = options.width;
    input.programHeight = options.height;
    input.programFps = options.fps;
    plan = planCameraCapture(input);
  }
  // The program camera by its device where the backend names it, else by
  // the list index the state holds for it.
  CameraRef program = camera.programCamera();
  if (program.stableKey.empty()) {
    program.cameraIndex = state.activeCameraIndex;
  }
  // Another camera of the set in the program: its own reason first (the set
  // was planned for the first camera).
  const CameraUpscaleReason ownReason = cameraPlanReasonLocked(state, program);
  if (ownReason != CameraUpscaleReason::None) {
    plan.reason = ownReason;
  }
  const uint32_t rotation = cameraRotationDegreesLocked(state, program);
  const bool swap = rotation == 90u || rotation == 270u;
  const uint32_t drawnWidth = swap ? format->height : format->width;
  const uint32_t drawnHeight = swap ? format->width : format->height;
  const CameraFit fit = state.keyerEnabled
                            ? CameraFit::HeightFit
                            : cameraFitMode(drawnWidth, drawnHeight, options.width,
                                            options.height);
  const double scale =
      cameraDrawScale(drawnWidth, drawnHeight, options.width, options.height, fit);
  CameraCaptureDraw draw;
  draw.requestedWidth = plan.width;
  draw.requestedHeight = plan.height;
  draw.rotation = rotation;
  draw.fit = cameraFitName(fit);
  draw.scaleFactor = std::round(scale * 1000.0) / 1000.0;
  draw.upscaled = scale > kCameraUpscaleThreshold;
  const char *reason = cameraUpscaleReasonName(resolveCameraUpscaleReason(
      plan, format->width, format->height, draw.upscaled));
  draw.upscaleReason = reason != nullptr ? reason : "";
  format->draw = draw;
  return format;
}

std::string keyerMetricsJson(const KeyerMetrics &metrics) {
  std::ostringstream result;
  result << "{\"camera_copy_ms\":" << metricNumber(metrics.cameraCopyMs)
#if defined(_WIN32)
         << ",\"camera_upload_ms\":" << metricNumber(metrics.cameraUploadMs)
         << ",\"frame_overhead_ms\":" << metricNumber(metrics.frameOverheadMs)
         << ",\"budget_threshold_ms\":" << metricNumber(metrics.budgetThresholdMs)
         << ",\"prepass_gpu\":" << (metrics.prepassGpu ? "true" : "false")
#endif
         << ",\"tensor_ms\":" << metricNumber(metrics.tensorMs)
         << ",\"session_run_ms\":" << metricNumber(metrics.sessionRunMs)
         << ",\"mask_apply_ms\":" << metricNumber(metrics.maskApplyMs)
         << ",\"mask_dilate_ms\":" << metricNumber(metrics.maskDilateMs)
         << ",\"mask_close_ms\":" << metricNumber(metrics.maskCloseMs)
         << ",\"mask_remap_ms\":" << metricNumber(metrics.maskRemapMs)
         << ",\"mask_stabilize_ms\":" << metricNumber(metrics.maskStabilizeMs)
         << ",\"mask_feather_ms\":" << metricNumber(metrics.maskFeatherMs)
         << ",\"mask_temporal_ms\":" << metricNumber(metrics.maskTemporalMs)
         << ",\"mask_postprocess_ms\":" << metricNumber(metrics.maskPostprocessMs)
         << ",\"mask_age_ms\":" << metricNumber(metrics.maskAgeMs)
         << ",\"mask_age_avg_ms\":" << metricNumber(metrics.maskAgeAvgMs)
         << ",\"keyer_input_age_ms\":" << metricNumber(metrics.keyerInputAgeMs)
         << ",\"keyer_processing_ms\":" << metricNumber(metrics.keyerProcessingMs)
         << ",\"keyer_publish_to_program_ms\":" << metricNumber(metrics.keyerPublishToProgramMs)
         << ",\"program_frame_interval_ms\":" << metricNumber(metrics.programFrameIntervalMs)
         << ",\"program_frame_ms\":" << metricNumber(metrics.programFrameMs)
         << ",\"recorder_ms\":" << metricNumber(metrics.recorderMs)
         << ",\"preview_downscale_ms\":" << metricNumber(metrics.previewDownscaleMs)
         << ",\"mjpeg_encode_ms\":" << metricNumber(metrics.mjpegEncodeMs)
         << ",\"vcam_publish_ms\":" << metricNumber(metrics.vcamPublishMs)
         << ",\"keyer_fps\":" << metricNumber(metrics.keyerFps)
         << ",\"program_fps\":" << metricNumber(metrics.programFps)
         << ",\"dropped_frames_per_sec\":" << metricNumber(metrics.droppedFramesPerSec)
         << ",\"mask_width\":" << metrics.maskWidth
         << ",\"mask_height\":" << metrics.maskHeight
         << ",\"refine_width\":" << metrics.maskWidth
         << ",\"session_input_size\":" << metrics.sessionInputSize
         << ",\"dropped_frames\":" << metrics.droppedFrames
         << ",\"skipped_frames\":" << metrics.skippedFrames
         << ",\"vcam_publish_dropped\":" << metrics.vcamPublishDropped
         << ",\"camera_texture_uploads\":" << metrics.cameraTextureUploads
         << ",\"staging_readback_depth\":" << metrics.stagingReadbackDepth
         << ",\"camera_rotate_ms\":" << metricNumber(metrics.cameraRotateMs)
         << "}";
  return result.str();
}

void updateProgramSection(MeetingState &state, const std::string &section, const std::string &values) {
  const std::string safeValues = values.empty() ? "{\"enabled\":false}" : values;
  if (section == "speaker_layout") {
    state.speakerLayout.enabled = extractBoolField(safeValues, "enabled", state.speakerLayout.enabled);
    state.cameraRender.enabled = extractBoolField(safeValues, "camera_enabled", state.cameraRender.enabled);
    const std::string layout = extractStringField(safeValues, "layout");
    if (!layout.empty()) {
      state.speakerLayout.layout = layout;
    }
    state.speakerLayout.scale = extractDoubleField(safeValues, "scale", state.speakerLayout.scale);
    state.speakerLayout.rawJson = safeValues;
    return;
  }
  if (section == "cornerbug") {
    state.cornerbug.enabled = extractBoolField(safeValues, "enabled", state.cornerbug.enabled);
    state.cornerbug.x = extractDoubleField(safeValues, "x", state.cornerbug.x);
    state.cornerbug.y = extractDoubleField(safeValues, "y", state.cornerbug.y);
    state.cornerbug.size = extractDoubleField(safeValues, "size", state.cornerbug.size);
    state.cornerbug.logoAssetId = extractStringField(safeValues, "logo_asset_id");
    // Presence-guarded logo image: while the webapp re-fetches the logo's
    // data URL (signed URLs refresh after reconnects) it omits the field —
    // carry the current image over instead of wiping the on-air logo. An
    // explicit null/empty image_data_url still clears it. Data URLs contain
    // no quotes, so splicing the old value into the new JSON is safe.
    std::string nextRawJson = safeValues;
    if (nextRawJson.find("\"image_data_url\"") == std::string::npos) {
      const std::string previousImage =
          extractStringField(state.cornerbug.rawJson, "image_data_url");
      if (!previousImage.empty() && nextRawJson.size() >= 2 && nextRawJson.front() == '{') {
        nextRawJson.insert(1, "\"image_data_url\":\"" + previousImage + "\",");
      }
    }
    state.cornerbug.hasImage =
        !extractStringField(nextRawJson, "image_data_url").empty();
    state.cornerbug.rawJson = nextRawJson;
    return;
  }
  if (section == "media_layer") {
    state.mediaLayer.enabled = extractBoolField(safeValues, "enabled", state.mediaLayer.enabled);
    const std::string mode = extractStringField(safeValues, "mode");
    if (!mode.empty()) {
      state.mediaLayer.mode = mode;
    }
    const std::string source = extractStringField(safeValues, "source");
    state.mediaLayer.source = source == "screen" ? "screen" : "page";
    state.mediaLayer.assetId = extractStringField(safeValues, "asset_id");
    state.mediaLayer.templateId = extractStringField(safeValues, "template_id");
    state.mediaLayer.renderedPagePath = extractStringField(safeValues, "rendered_page_path");
    state.mediaLayer.renderStatus = extractStringField(safeValues, "render_status");
    state.mediaLayer.page = extractIntField(safeValues, "page", state.mediaLayer.page);
    state.mediaLayer.pageCount = extractIntField(safeValues, "page_count", state.mediaLayer.pageCount);
    state.mediaLayer.x = extractDoubleField(safeValues, "x", state.mediaLayer.x);
    state.mediaLayer.y = extractDoubleField(safeValues, "y", state.mediaLayer.y);
    state.mediaLayer.width = extractDoubleField(safeValues, "width", state.mediaLayer.width);
    state.mediaLayer.height = extractDoubleField(safeValues, "height", state.mediaLayer.height);
    state.mediaLayer.rotation = extractDoubleField(safeValues, "rotation", state.mediaLayer.rotation);
    state.mediaLayer.rotationX = extractDoubleField(safeValues, "rotation_x", state.mediaLayer.rotationX);
    state.mediaLayer.rotationY = extractDoubleField(safeValues, "rotation_y", state.mediaLayer.rotationY);
    state.mediaLayer.rawJson = safeValues;
    return;
  }
  if (section == "graphics") {
    state.graphics.enabled = extractBoolField(safeValues, "enabled", state.graphics.enabled);
    state.graphics.graphicId = extractStringField(safeValues, "graphic_id");
    state.graphics.templateName = extractStringField(safeValues, "template");
    state.graphics.source = extractStringField(safeValues, "source");
    state.graphics.handoffTarget = extractStringField(safeValues, "handoff_target");
    state.graphics.rawJson = safeValues;
    return;
  }
  if (section == "camera") {
    state.cameraRender.enabled = extractBoolField(safeValues, "enabled", state.cameraRender.enabled);
    state.cameraRender.mirror = extractBoolField(safeValues, "mirror", state.cameraRender.mirror);
    state.cameraRender.rawJson = std::string("{\"enabled\":") + (state.cameraRender.enabled ? "true" : "false") +
        ",\"mirror\":" + (state.cameraRender.mirror ? "true" : "false") + "}";
  }
}

std::string optionalCounterJson(const std::optional<uint64_t> &value) {
  return value.has_value() ? std::to_string(*value) : std::string("null");
}

std::string quotedOrNull(const char *value) {
  return value != nullptr ? "\"" + std::string(value) + "\"" : std::string("null");
}

std::string recordingCodecJson(const std::optional<RecordingCodec> &codec) {
  return quotedOrNull(codec ? recordingCodecName(*codec) : nullptr);
}

std::string recordingContainerJson(const std::optional<RecordingCodec> &codec) {
  return quotedOrNull(
      codec ? recordingContainerName(recordingCodecFormat(*codec).container)
            : nullptr);
}

std::string diskSpaceLowJson(const std::optional<RecordingDiskSpace> &space) {
  if (!space) {
    return "null";
  }
  return "{\"required_bytes\":" + std::to_string(space->requiredBytes) +
         ",\"free_bytes\":" + std::to_string(space->freeBytes) + "}";
}

}  // namespace

std::string recordingStatusJson(const RecordingStatus &s) {
  std::ostringstream out;
  out << "{\"ok\":true,\"recording\":{"
      << "\"active\":" << (s.active ? "true" : "false") << ","
      << "\"file_path\":\"" << jsonEscape(s.filePath) << "\","
      // Codec and container of the current or last recording (ADR-0010);
      // null before the first start.
      << "\"codec\":" << recordingCodecJson(s.codec) << ","
      << "\"container\":" << recordingContainerJson(s.codec) << ","
      << "\"elapsed_seconds\":" << s.elapsedSeconds << ","
      << "\"video_frames\":" << s.videoFrames << ","
      // Frames the recorder could not encode / frames waiting for the macOS
      // recorder worker (Nov 2026, additive counters).
      << "\"dropped_frames\":" << s.droppedFrames << ","
      << "\"queued_frames\":" << s.queuedFrames << ","
      // Additive audio diagnostics (Windows fills them, macOS/stub: null).
      << "\"audio_samples_written\":"
      << optionalCounterJson(s.audioSamplesWritten) << ","
      << "\"audio_samples_dropped\":"
      << optionalCounterJson(s.audioSamplesDroppedBeforeStart) << ","
      // What a start refused with recording_disk_space_low needed and found.
      << "\"disk_space_low\":" << diskSpaceLowJson(s.diskSpaceLow) << ","
      << "\"last_error\":\"" << jsonEscape(s.lastError) << "\"}}";
  return out.str();
}

namespace {

// keyer.get body (also the answer of keyer.configure).
std::string keyerGetJson(MeetingState &state, VcamShmRingWin *vcamShm) {
  std::lock_guard<std::mutex> lock(state.mutex);
  std::ostringstream result;
  result << "{\"settings\":{\"enabled\":" << (state.keyerEnabled ? "true" : "false")
         << ",\"model\":\"" << jsonEscape(state.requestedKeyerModel) << "\",\"background_type\":\"mode\",\"background_mode\":\""
         << jsonEscape(state.backgroundMode)
         << "\",\"background_asset_id\":" << nullableJsonString(state.backgroundAssetId)
         << ",\"background_template_id\":" << nullableJsonString(state.backgroundTemplateId)
         << ",\"background_image_set\":" << (state.backgroundImagePath.empty() ? "false" : "true")
         << ",\"quality_mode\":\"" << jsonEscape(state.qualityMode)
         << "\",\"performance_mode\":\"" << jsonEscape(state.performanceMode)
         << "\",\"mask_erode_px\":" << state.maskErodePx
         << ",\"mask_dilate_px\":" << state.maskDilatePx
         << ",\"mask_feather_px\":" << state.maskFeatherPx
         << ",\"dynamic_dilation\":" << (state.dynamicDilation ? "true" : "false")
         << ",\"temporal_blend_enabled\":" << (state.temporalBlendEnabled ? "true" : "false")
         << ",\"edge_stabilization_enabled\":" << (state.edgeStabilizationEnabled ? "true" : "false")
         << ",\"edge_stabilization_strength\":" << state.edgeStabilizationStrength
         << ",\"fresh_mask_age_ms\":" << state.degradationSettings.freshMaskAgeMs
         << ",\"max_mask_age_ms\":" << state.degradationSettings.maxMaskAgeMs << "},"
         << "\"status\":{\"active_keyer\":\"" << jsonEscape(state.activeKeyer)
         << "\",\"fallback_active\":" << (state.fallbackActive ? "true" : "false")
         << ",\"keyer_degraded\":" << (state.keyerDegraded ? "true" : "false")
         << ",\"keyer_ready\":" << (state.keyerReady ? "true" : "false")
         << ",\"fallback_reason\":" << (state.fallbackReason.empty() ? "null" : "\"" + jsonEscape(state.fallbackReason) + "\"")
         << ",\"degradation_stage\":\"" << jsonEscape(state.degradationStage)
         << "\",\"empty_valid\":"
         << (state.degradationStage == "no_subject" ||
                     state.degradationStage == "background_only"
                 ? "true"
                 : "false")
         << ",\"no_subject\":"
         << (state.degradationStage == "no_subject" ? "true" : "false")
         << ",\"compositor\":\"" << jsonEscape(state.compositorBackend)
         << "\",\"gpu_adapter\":" << (state.gpuAdapter.empty() ? "null" : "\"" + jsonEscape(state.gpuAdapter) + "\"")
         << ",\"compositor_adapter\":" << (state.compositorAdapter.empty() ? "null" : "\"" + jsonEscape(state.compositorAdapter) + "\"")
         << ",\"stale_mask_active\":" << (state.staleMaskActive ? "true" : "false")
         << ",\"model\":\"" << jsonEscape(state.requestedKeyerModel)
         << "\",\"backend\":\"" << jsonEscape(state.keyerBackend)
         << "\",\"quality_mode\":\"" << jsonEscape(state.activeQualityMode)
         << "\",\"performance_mode\":\"" << jsonEscape(state.performanceMode)
         << "\",\"active_performance_mode\":" << (state.activePerformanceMode.empty() ? "null" : "\"" + jsonEscape(state.activePerformanceMode) + "\"")
         << ",\"provider\":" << (state.provider.empty() ? "null" : "\"" + jsonEscape(state.provider) + "\"")
         << ",\"inference_ms\":" << (state.inferenceMs >= 0.0 ? std::to_string(state.inferenceMs) : "null")
         << ",\"model_hash_ok\":" << nullableJsonBool(state.modelHashOk)
         << ",\"model_path\":" << (state.modelPath.empty() ? "null" : "\"" + jsonEscape(state.modelPath) + "\"")
         << ",\"pipeline_mode\":\"" << jsonEscape(state.pipelineMode)
         << "\",\"keyer_pipeline_mode\":" << (state.keyerPipelineMode.empty() ? "null" : "\"" + jsonEscape(state.keyerPipelineMode) + "\"")
         << ",\"preview_clients\":" << state.previewClientCount
         << ",\"vcam_clients\":" << state.vcamClientCount
         << ",\"vcam_transport_status\":\""
         << jsonEscape(state.vcamTransport == "shm" && vcamShm != nullptr &&
                               !vcamShm->active()
                           ? "shm_pending"
                           : state.vcamTransport)
         << "\""
         << ",\"program_dirty\":" << (state.programDirty ? "true" : "false")
         << ",\"graphics_dirty\":" << (state.graphicsDirty ? "true" : "false")
         << ",\"rendered_frames\":" << state.renderedFrames
         << ",\"reused_frames\":" << state.reusedFrames
         << ",\"published_preview_frames\":" << state.publishedPreviewFrames
         << ",\"written_framebus_frames\":" << state.writtenFramebusFrames
         << ",\"metrics\":" << keyerMetricsJson(state.keyerMetrics) << "}}";
  return result.str();
}

std::string recordingStatusResponse(MeetingRecorder &recorder) {
  return recordingStatusJson(recorder.status());
}


// --- Opens beside control (camera cleanup plan, rule R9) ---------------------
//
// A call that opens cameras (camera.start, camera.select, camera.open_set)
// can take seconds: the device open, the stream start, the wait for a first
// frame. On the control thread it kept every other call waiting. Sent with
// `open_async: true` to a backend that opens beside its control calls
// (CameraSource::opensBesideControl), the call runs as a job
// (camera_open_jobs.h) and is answered at once with `open_pending`; its
// outcome is in camera.open.status and in `camera_opens` of state.get, as
// the result or the error the call would have answered with. Without the
// field, and on any other backend, the call runs on the control thread and
// answers at the end, as before.

// The text a camera call fails with when camera.stop ended it (the backend's
// text for a stop beside an open).
constexpr const char *kCameraStoppedBeforeFrame =
    "The camera was stopped before it delivered a frame.";

// A flat JSON array of integers ("field":[0,1,2]); entries that are no
// number are left out.
std::vector<int> intArrayField(const std::string &line, const std::string &field) {
  std::vector<int> values;
  const size_t keyPos = line.find("\"" + field + "\"");
  if (keyPos == std::string::npos) {
    return values;
  }
  const size_t open = line.find('[', keyPos);
  const size_t close = open == std::string::npos ? std::string::npos : line.find(']', open);
  if (open == std::string::npos || close == std::string::npos) {
    return values;
  }
  std::stringstream entries(line.substr(open + 1, close - open - 1));
  std::string token;
  while (std::getline(entries, token, ',')) {
    try {
      values.push_back(std::stoi(token));
    } catch (...) {
    }
  }
  return values;
}

// The open jobs of this helper, created with the first job.
CameraOpenJobs &cameraOpenJobs(MeetingState &state) {
  std::lock_guard<std::mutex> lock(state.mutex);
  if (!state.cameraOpenJobs) {
    state.cameraOpenJobs = std::make_shared<CameraOpenJobs>();
  }
  return *state.cameraOpenJobs;
}

// The same without creating them: null while no call ever ran as a job.
std::shared_ptr<CameraOpenJobs> existingCameraOpenJobs(MeetingState &state) {
  std::lock_guard<std::mutex> lock(state.mutex);
  return state.cameraOpenJobs;
}

// For a control call that opens, closes or re-plans cameras on the control
// thread itself (a call without `open_async`, keying on, a rotation): it
// waits for the job whose call runs and keeps the next one waiting, so two
// calls never open at the same time. Nothing to wait for while no job ever
// ran (every backend that does not open beside control).
std::unique_lock<std::mutex> exclusiveCameraControl(MeetingState &state) {
  const std::shared_ptr<CameraOpenJobs> jobs = existingCameraOpenJobs(state);
  return jobs ? jobs->exclusive() : std::unique_lock<std::mutex>();
}

// camera.stop: no camera is wanted from here on, the cameras close, and the
// stored frame of the camera that was on air is retired. Also the end of a
// job whose call opened a camera after the stop was asked for.
void stopCameras(MeetingState &state, CameraSource &camera, PreviewFrameStore &previewFrames) {
  {
    // No camera is wanted from here on, also while the backend blocks in
    // its stop (MeetingState::cameraStopping).
    std::lock_guard<std::mutex> lock(state.mutex);
    state.cameraWanted = false;
    state.cameraStopping = true;
  }
  camera.stop();
  // The stored frame shows the camera that was just stopped: retire it at
  // once, whoever reads the store. The pipeline renders the program without
  // the camera on its next tick and publishes it, also when no consumer is
  // connected (PreviewPublishGate), so a later reader starts on that frame.
  previewFrames.clear();
  std::lock_guard<std::mutex> lock(state.mutex);
  state.cameraStopping = false;
  state.cameraRunning = false;
  state.activeCameraIndex = -1;
  markProgramDirty(state);
}

// What jobs of the same kind replace each other by: the call and the camera
// it names (its device, else its list index); the camera set as a whole.
std::string cameraOpenJobKey(const std::string &method, const std::string &line) {
  if (method == "camera.open_set") {
    return method;
  }
  const std::string stableKey = extractStringField(line, "stable_key");
  if (!stableKey.empty()) {
    return method + "|key:" + stableKey;
  }
  return hasField(line, "camera_index")
             ? method + "|index:" + std::to_string(extractIntField(line, "camera_index", -1))
             : method + "|default";
}

// How the call named its cameras, as JSON members for the job's status.
std::string cameraOpenJobTarget(const std::string &method, const std::string &line) {
  std::string target;
  const auto add = [&target](const std::string &member) {
    target += (target.empty() ? "" : ",") + member;
  };
  if (method == "camera.open_set") {
    if (hasField(line, "camera_indices")) {
      std::string indices;
      for (const int index : intArrayField(line, "camera_indices")) {
        indices += (indices.empty() ? "" : ",") + std::to_string(index);
      }
      add("\"camera_indices\":[" + indices + "]");
    }
    const std::vector<std::string> stableKeys =
        extractStringArrayField(line, "camera_stable_keys");
    if (!stableKeys.empty()) {
      std::string keys;
      for (const std::string &stableKey : stableKeys) {
        keys += (keys.empty() ? "" : ",") + ("\"" + jsonEscape(stableKey) + "\"");
      }
      add("\"camera_stable_keys\":[" + keys + "]");
    }
    return target;
  }
  const std::string stableKey = extractStringField(line, "stable_key");
  if (!stableKey.empty()) {
    add("\"stable_key\":\"" + jsonEscape(stableKey) + "\"");
  }
  if (hasField(line, "camera_index")) {
    add("\"camera_index\":" + std::to_string(extractIntField(line, "camera_index", -1)));
  }
  return target;
}

// camera.select: records the program camera while nothing runs; while a
// camera runs the pointer moves to an open camera, and a closed one is opened
// (warm switch).
CameraOpenOutcome cameraSelectCall(const std::string &line, MeetingState &state,
                                   CameraSource &camera, const Options &options,
                                   std::optional<uint64_t> programChoices) {
  const std::string stableKey = extractStringField(line, "stable_key");
  CameraListOnce listed(camera);
  const CameraRef target =
      resolveCameraRef(listed, stableKey, extractIntField(line, "camera_index", 0));
  if (!target.valid()) {
    return CameraOpenOutcome::failure("camera_select_failed",
                                      "Requested camera stable_key is not available.");
  }
  if (!camera.isRunning()) {
    // Nothing on air: record the program camera for the next camera.start.
    const bool selected = camera.selectCameraDevice(target);
    if (!selected) {
      return CameraOpenOutcome::failure("camera_select_failed", camera.lastError());
    }
    return CameraOpenOutcome::success("{\"ok\":true,\"camera_index\":" + std::to_string(target.cameraIndex) +
                                      ",\"selection_source\":\"native_helper\",\"opened\":false" +
                                      stableKeyField("stable_key", target.stableKey) + "}");
  }
  // A camera runs: the program pointer only ever moves to an open camera
  // (ADR-0012), so a closed one is opened on demand - warm on macOS (the
  // running camera stays on air until the new one delivers its first frame).
  if (activeCameraMatches(camera, listed, target)) {
    // The camera on air is the operator's choice: a pending switch to
    // another camera ends, its first frame no longer moves the program.
    cancelPendingProgramSwitch(camera, state);
    return CameraOpenOutcome::success("{\"ok\":true,\"camera_index\":" + std::to_string(target.cameraIndex) +
                                      ",\"selection_source\":\"native_helper\",\"opened\":false" +
                                      stableKeyField("stable_key", addressedStableKey(camera, target)) +
                                      "}");
  }
  // The camera a pending switch already waits for: it is open and takes
  // the program on its next frame; opening it again would restart it.
  if (sameCamera(camera.pendingProgramCamera(), target)) {
    return CameraOpenOutcome::success("{\"ok\":true,\"camera_index\":" +
                                      std::to_string(camera.activeCameraIndex()) +
                                      ",\"selection_source\":\"native_helper\",\"opened\":false" +
                                      switchPendingField(true) +
                                      stableKeyField("stable_key", addressedStableKey(camera, target)) +
                                      "}");
  }
  const ProgramCameraStart opened = openProgramCamera(
      "camera_select_failed", state, camera, options, listed.get(), target, programChoices);
  if (!opened.started) {
    return opened.error;
  }
  return CameraOpenOutcome::success("{\"ok\":true,\"camera_index\":" + std::to_string(camera.activeCameraIndex()) +
                                    ",\"selection_source\":\"native_helper\",\"opened\":true" +
                                    switchPendingField(opened.switchPending) +
                                    stableKeyField("stable_key", addressedStableKey(camera, target)) +
                                    "}");
}

// camera.start: the camera on air again answers without an open (unless it
// is stalled, or `recapture` finds another plan); any other camera is opened
// as the program camera (warm switch while a camera runs).
CameraOpenOutcome cameraStartCall(const std::string &line, MeetingState &state,
                                  CameraSource &camera, const Options &options,
                                  std::optional<uint64_t> programChoices) {
  const std::string stableKey = extractStringField(line, "stable_key");
  CameraListOnce listed(camera);
  CameraRef target = resolveCameraRef(
      listed, stableKey, extractIntField(line, "camera_index", camera.activeCameraIndex()));
  if (!target.valid() && stableKey.empty()) {
    // Defensive fallback for an index-less start: a fresh machine's setup
    // page can issue camera.start before any camera is selected
    // (activeCameraIndex() is -1 when nothing runs), which used to fail to a
    // black preview. Degrade to the first available camera (the built-in on
    // most machines) instead of camera_start_failed. A concrete stable_key
    // that does not resolve is still a hard error (below) — never silently
    // open a different camera than the one that was asked for.
    const std::vector<CameraInfo> &cameras = listed.get();
    const auto firstAvailable = std::find_if(
        cameras.begin(), cameras.end(),
        [](const CameraInfo &info) { return info.available; });
    if (firstAvailable != cameras.end()) {
      target = CameraRef{firstAvailable->stableKey, firstAvailable->cameraIndex};
      std::cout << "{\"type\":\"meeting_camera\",\"event\":"
                   "\"camera_start_default_fallback\",\"camera_index\":"
                << target.cameraIndex << "}" << std::endl;
    }
  }
  if (!target.valid()) {
    return CameraOpenOutcome::failure("camera_start_failed",
                                      "Requested camera stable_key is not available.");
  }
  // A stalled program camera (the program loop's flag, set until it
  // delivers a frame again) is opened again: camera.start is the restart.
  // Not while its session is starting: a restart answers before the new
  // session's first frame, the flag of a stall before that session stays
  // until a frame comes, and a repeated camera.start (other clients'
  // connection flows) must not restart the session it waits for. Starting
  // means within one stall window of a control call's open (before the
  // loop has seen the new session) and, where the backend reports its
  // sessions (macOS), while the loop reports the session's startup grace,
  // also for a session a reopen opened.
  bool cameraStalled = false;
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    const auto openedFor = std::chrono::steady_clock::now() - state.programCameraOpenedAt;
    cameraStalled = state.cameraStalled && !state.programCameraStarting &&
                    openedFor >= kCameraStallWindow;
  }
  if (!cameraStalled && activeCameraMatches(camera, listed, target)) {
    // Same camera again: no reopen (connection flows of other clients
    // start it repeatedly), and no enumeration for the plan either.
    // `recapture` (e.g. "Restart camera" after keying was turned off) opens
    // it again when the plan asks for another size. Like camera.select of
    // it, the choice ends a pending switch to another camera.
    cancelPendingProgramSwitch(camera, state);
    const std::string addressed =
        stableKeyField("stable_key", addressedStableKey(camera, target));
    if (extractBoolField(line, "recapture", false)) {
      const CameraCapturePlan plan =
          planProgramCamera(state, options, listed.get(), target.cameraIndex);
      if (programCameraPlanChanges(state, plan)) {
        if (!reopenCamerasWithPlan(camera, state, plan, options.fps)) {
          return CameraOpenOutcome::failure("camera_start_failed", camera.lastError());
        }
        rememberCameraPlanReasons(state, options, camera, listed.get());
        refreshCameraRotationIndex(state, listed.get());
        return CameraOpenOutcome::success("{\"ok\":true,\"camera_index\":" + std::to_string(camera.activeCameraIndex()) + ",\"backend\":\"native\",\"reopened\":true" + addressed + "}");
      }
    }
    std::lock_guard<std::mutex> lock(state.mutex);
    state.cameraRunning = true;
    state.activeCameraIndex = target.cameraIndex;
    return CameraOpenOutcome::success("{\"ok\":true,\"camera_index\":" + std::to_string(target.cameraIndex) + ",\"backend\":\"native\",\"reopened\":false" + addressed + "}");
  }
  // The camera a pending switch already waits for (camera.select opened
  // it): it takes the program on its next frame; no second open.
  if (sameCamera(camera.pendingProgramCamera(), target)) {
    return CameraOpenOutcome::success("{\"ok\":true,\"camera_index\":" +
                                      std::to_string(camera.activeCameraIndex()) +
                                      ",\"backend\":\"native\",\"reopened\":false" +
                                      switchPendingField(true) +
                                      stableKeyField("stable_key", addressedStableKey(camera, target)) +
                                      "}");
  }
  const ProgramCameraStart opened = openProgramCamera(
      "camera_start_failed", state, camera, options, listed.get(), target, programChoices);
  if (!opened.started) {
    return opened.error;
  }
  return CameraOpenOutcome::success("{\"ok\":true,\"camera_index\":" + std::to_string(camera.activeCameraIndex()) + ",\"backend\":\"native\",\"reopened\":true" + switchPendingField(opened.switchPending) + stableKeyField("stable_key", addressedStableKey(camera, target)) + "}");
}

// camera.open_set: the additive camera set. It names no program camera, so
// it needs no count of program choices: the backend keeps the program where
// it is when the set stands.
CameraOpenOutcome cameraOpenSetCall(const std::string &line, MeetingState &state,
                                    CameraSource &camera, const Options &options,
                                    std::optional<uint64_t> programChoices) {
  (void)programChoices;
  CameraListOnce listed(camera);
  const std::vector<int> indices = intArrayField(line, "camera_indices");
  // Each camera of the set by its device where the call names it
  // (camera_stable_keys, position-matched to camera_indices): a stable key
  // survives a list that changed its order, a positional index does not.
  // An entry without a key goes by its index; a key that is not listed is
  // dropped, never replaced by the index beside it.
  const std::vector<std::string> stableKeys =
      extractStringArrayField(line, "camera_stable_keys");
  std::vector<CameraRef> requested;
  // With keys the request has as many entries as keys; without, the
  // indices as they came.
  const size_t requestedCount = stableKeys.empty() ? indices.size() : stableKeys.size();
  const auto requestedEntry = [&](size_t i) {
    return resolveCameraRef(listed, i < stableKeys.size() ? stableKeys[i] : "",
                            i < indices.size() ? indices[i] : -1);
  };
  requested.reserve(requestedCount);
  for (size_t i = 0; i < requestedCount; ++i) {
    const CameraRef entry = requestedEntry(i);
    if (entry.valid() || stableKeys.empty()) {
      requested.push_back(entry);
    }
  }
  // One size for the whole set, planned for its first camera.
  const std::vector<CameraInfo> &cameras = listed.get();
  const CameraCapturePlan plan = planProgramCamera(
      state, options, cameras, requested.empty() ? -1 : requested.front().cameraIndex);
  // The set is additive: a program camera it keeps running was not opened
  // by this call, so its stall stays judged by camera.start (a user
  // restart right after the set is not swallowed).
  const std::map<std::string, CameraSessionCounts> sessionsBefore = camera.cameraSessions();
  const bool started = camera.startCameraDeviceSet(requested, plan.width, plan.height, options.fps);
  if (started) {
    rememberProgramCameraPlan(state, plan, programCameraSessionChanged(camera, sessionsBefore));
    rememberCameraPlanReasons(state, options, camera, cameras);
    refreshCameraRotationIndex(state, cameras);
  }
  {
    // The state follows the backend: a set that failed leaves what ran
    // before on air where the backend keeps it (macOS, the test camera).
    std::lock_guard<std::mutex> lock(state.mutex);
    state.cameraRunning = camera.isRunning();
    state.activeCameraIndex = state.cameraRunning ? camera.activeCameraIndex() : -1;
    markProgramDirty(state);
  }
  if (!started) {
    const std::string permissionStatus = camera.cameraPermissionStatus();
    const std::string code =
        permissionStatus == "denied" || permissionStatus == "restricted"
            ? "camera_permission_denied"
            : "camera_start_failed";
    return CameraOpenOutcome::failure(code, camera.lastError());
  }
  const std::vector<int> openSet = camera.activeCameraSet();
  std::ostringstream result;
  result << "{\"ok\":true,\"program_index\":" << camera.activeCameraIndex()
         << ",\"open\":[";
  for (size_t i = 0; i < openSet.size(); ++i) {
    result << (i ? "," : "") << openSet[i];
  }
  result << "]";
  // Additive, where the backend names its cameras by device: the program
  // camera after the set, and the device each requested entry resolved to
  // (position-matched to the request, "" for an entry that named no listed
  // camera), so a caller that sent indices can repeat the set by device.
  const std::string programStableKey = camera.activeCameraStableKey();
  if (!programStableKey.empty()) {
    result << stableKeyField("program_stable_key", programStableKey)
           << ",\"camera_stable_keys\":[";
    for (size_t i = 0; i < requestedCount; ++i) {
      const CameraRef entry = requestedEntry(i);
      const CameraInfo *info = entry.valid() ? findCameraByRef(cameras, entry) : nullptr;
      result << (i ? "," : "") << "\""
             << jsonEscape(info == nullptr ? std::string() : info->stableKey) << "\"";
    }
    result << "]";
  }
  result << "}";
  return CameraOpenOutcome::success(result.str());
}

std::string outcomeResponse(const std::string &id, const CameraOpenOutcome &outcome) {
  return outcome.ok ? okResponse(id, outcome.result)
                    : errorResponse(id, outcome.errorCode, outcome.errorMessage);
}

using CameraOpenCall = CameraOpenOutcome (*)(const std::string &line, MeetingState &state,
                                             CameraSource &camera, const Options &options,
                                             std::optional<uint64_t> programChoices);

// Answers a call that may open cameras: at the end, from the control thread,
// or at once with a job that runs it (see above).
std::string answerCameraOpenCall(const std::string &id, const std::string &line,
                                 const char *method, const char *failureCode,
                                 CameraOpenCall call, MeetingState &state,
                                 CameraSource &camera, const Options &options,
                                 PreviewFrameStore &previewFrames) {
  if (!extractBoolField(line, "open_async", false) || !camera.opensBesideControl()) {
    const std::unique_lock<std::mutex> exclusive = exclusiveCameraControl(state);
    return outcomeResponse(id, call(line, state, camera, options, std::nullopt));
  }
  CameraOpenJobs::Request request;
  request.method = method;
  request.key = cameraOpenJobKey(method, line);
  request.target = cameraOpenJobTarget(method, line);
  request.whenStopped = CameraOpenOutcome::failure(failureCode, kCameraStoppedBeforeFrame);
  // The program choices as of now: a cut made from here on, also before the
  // job's call begins, is later than this call and keeps the program.
  const uint64_t programChoices = camera.programChoiceCount();
  request.work = [line, call, failureCode, programChoices, &state, &camera, &options,
                  &previewFrames](const CameraOpenRun &run) {
    CameraOpenOutcome outcome = call(line, state, camera, options, programChoices);
    if (run.stopped() && camera.isRunning()) {
      // camera.stop came while this call ran, and the call opened a camera
      // after it: that camera goes again.
      stopCameras(state, camera, previewFrames);
      return CameraOpenOutcome::failure(failureCode, kCameraStoppedBeforeFrame);
    }
    if (!outcome.ok && outcome.errorMessage.empty()) {
      // The backend's error text is the one of its last control call: a
      // call on the control thread can have cleared it in between.
      outcome.errorMessage = "The camera could not be opened.";
    }
    return outcome;
  };
  const std::string target = request.target;
  const CameraOpenJobStatus job = cameraOpenJobs(state).submit(std::move(request));
  return okResponse(id, "{\"ok\":true,\"open_pending\":true,\"open_job\":" +
                            std::to_string(job.id) + ",\"state\":\"" +
                            cameraOpenJobStateName(job.state) + "\"" +
                            (target.empty() ? std::string() : "," + target) + "}");
}

}  // namespace

std::string handleRpc(const std::string &line,
                      MeetingState &state,
                      CameraSource &camera,
                      ScreenCaptureSource &screen,
                      PreviewFrameStore &previewFrames,
                      MeetingRecorder &recorder,
                      VcamShmRingWin *vcamShm,
                      const Options &options,
                      std::atomic<bool> &running,
                      ProgramStream *programStream) {
  const std::string id = extractStringField(line, "id");
  const std::string method = extractStringField(line, "method");
  if (method.empty()) {
    return errorResponse(id, "invalid_request", "Missing JSON-RPC method.");
  }

  // WebRTC program stream (the composited picture, for the web app's floating viewer).
  if (method == "program.stream.status") {
    return okResponse(id, programStream != nullptr
                              ? programStream->statusJson()
                              : std::string("{\"supported\":false,\"active\":false,\"viewers\":0,\"encoder\":null,\"encoded_frames\":0,\"dropped_frames\":0}"));
  }
  if (method == "program.sessions.list") {
    return okResponse(id, "{\"sessions\":" + (programStream != nullptr ? programStream->sessionsJson() : std::string("[]")) + "}");
  }
  if (method == "program.viewer.offer") {
    const std::string params = extractObjectField(line, "params");
    broadify::live::ViewerOfferRequest request;
    request.viewerId = extractStringField(params, "viewer_id");
    request.sdp = extractStringField(params, "sdp");
    request.profile = extractStringField(params, "profile");
    request.iceServers = broadify::live::parseIceServers(params);
    if (request.viewerId.empty() || request.sdp.empty()) {
      return errorResponse(id, "invalid_params", "viewer_id and sdp are required");
    }
    if (programStream == nullptr || !programStream->supported()) {
      return errorResponse(id, "program_stream_unavailable", "The program stream is not available on this helper.");
    }
    try {
      const std::string answer = programStream->viewerOffer(request);
      return okResponse(id, "{\"sdp\":\"" + jsonEscape(answer) + "\"}");
    } catch (const broadify::live::RpcFailure &failure) {
      return errorResponse(id, failure.code, failure.message);
    }
  }
  if (method == "program.viewer.close") {
    const std::string params = extractObjectField(line, "params");
    const std::string viewerId = extractStringField(params, "viewer_id");
    if (viewerId.empty()) {
      return errorResponse(id, "invalid_params", "viewer_id is required");
    }
    if (programStream != nullptr) {
      programStream->viewerClose(viewerId);
    }
    return okResponse(id, "{\"closed\":true}");
  }

  if (method == "control.ping") {
    return okResponse(id, "{\"pong\":true}");
  }

  if (method == "control.shutdown") {
    previewFrames.clear();
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      state.framebusRunning = false;
      state.vcamRawRunning = false;
    }
    if (const std::shared_ptr<CameraOpenJobs> openJobs = existingCameraOpenJobs(state)) {
      // No queued camera open starts while the helper goes down.
      openJobs->stop();
    }
    stopVirtualCamera();
    // Finalize an in-flight recording while the RPC caller is still waiting:
    // the main() exit path also stops the recorder, but only after this
    // response has been sent and the bridge may already be killing us. stop()
    // is a no-op when nothing is recording.
    recorder.stop();
    noteHelperExitReason("control_shutdown");
    running.store(false);
    return okResponse(id, "{\"ok\":true}");
  }

  if (method == "state.get") {
    const ScreenCaptureStatus screenStatus = screen.status();
    const ScreenCaptureCapabilities screenCapabilities = screen.capabilities();
    const std::string screenLastError = screen.stickyLastError();
    const uint64_t screenLastErrorAtMs = screen.stickyLastErrorAtMs();
    const std::string continuity = continuityJson(camera, state.continuity);
    const std::vector<CameraStreamStatus> camerasOpen = camera.openCameraStatus();
    // The calls that open cameras as jobs: pending ones and those that ended
    // in the last seconds, with their outcome (additive; [] where none ran).
    const std::shared_ptr<CameraOpenJobs> openJobs = existingCameraOpenJobs(state);
    const std::string cameraOpens =
        openJobs ? cameraOpenJobsJson(openJobs->shown()) : std::string("[]");
    std::lock_guard<std::mutex> lock(state.mutex);
    // The PiP camera's list index follows its device: the index its open
    // stream has in the newest camera list, else the one camera.pip_set
    // resolved it to.
    int pipCameraIndex = state.pipCameraIndex;
    if (!state.pipCameraStableKey.empty()) {
      for (const CameraStreamStatus &stream : camerasOpen) {
        if (!stream.pending && stream.stableKey == state.pipCameraStableKey) {
          pipCameraIndex = stream.cameraIndex;
        }
      }
    }
    std::ostringstream result;
    result << "{\"bridge_running\":true,"
           << "\"camera_running\":" << (state.cameraRunning ? "true" : "false") << ","
           << "\"camera_stalled\":" << (state.cameraStalled ? "true" : "false") << ","
           // What the program camera delivers; below the program rate each
           // of its frames is shown more than once (the web app says so).
           << "\"camera_format\":" << cameraCaptureFormatToJson(programCaptureFormatLocked(state, camera, options)) << ","
           << "\"preview_running\":true,"
           << "\"active_camera_index\":" << (state.activeCameraIndex >= 0 ? std::to_string(state.activeCameraIndex) : "null") << ","
           << "\"pip_camera_index\":" << (pipCameraIndex >= 0 ? std::to_string(pipCameraIndex) : "null") << ","
           // The PiP camera by its device (additive); null while off and
           // for a camera that was named by index only and is not open.
           << "\"pip_camera_stable_key\":" << nullableJsonString(state.pipCameraStableKey) << ","
           << "\"pip_camera_stalled\":" << (state.pipCameraStalled ? "true" : "false") << ","
           // Verifiable active camera: the device id the program feed comes
           // from and every open stream with its frame counters (additive).
           << "\"active_camera_stable_key\":" << nullableJsonString(camera.activeCameraStableKey()) << ","
           << "\"cameras_open\":" << cameraStreamStatusToJson(camerasOpen) << ","
           << "\"camera_opens\":" << cameraOpens << ","
           << "\"continuity\":" << continuity << ","
           << "\"auto_director_enabled\":" << (state.autoDirectorEnabled ? "true" : "false") << ","
           << "\"keyer_enabled\":" << (state.keyerEnabled ? "true" : "false") << ","
           << "\"pipeline_mode\":\"" << jsonEscape(state.pipelineMode) << "\","
           << "\"keyer_provider\":" << (state.provider.empty() ? "null" : "\"" + jsonEscape(state.provider) + "\"") << ","
           << "\"gpu_adapter\":" << (state.gpuAdapter.empty() ? "null" : "\"" + jsonEscape(state.gpuAdapter) + "\"") << ","
           << "\"dml_queue\":" << (state.dmlQueue.empty() ? "null" : "\"" + jsonEscape(state.dmlQueue) + "\"") << ","
           << "\"dml_path\":" << (state.dmlPath.empty() ? "null" : "\"" + jsonEscape(state.dmlPath) + "\"") << ","
           << "\"compositor_adapter\":" << (state.compositorAdapter.empty() ? "null" : "\"" + jsonEscape(state.compositorAdapter) + "\"") << ","
           << "\"preview_clients\":" << state.previewClientCount << ","
           << "\"vcam_clients\":" << state.vcamClientCount << ","
           << "\"framebus_running\":" << (state.framebusRunning ? "true" : "false") << ","
           << "\"program_dirty\":" << (state.programDirty ? "true" : "false") << ","
           << "\"graphics_dirty\":" << (state.graphicsDirty ? "true" : "false") << ","
           << "\"program_revision\":" << state.programRevision << ","
           << "\"program\":" << programSummaryJson(state) << ","
           << "\"rendered_frames\":" << state.renderedFrames << ","
           << "\"reused_frames\":" << state.reusedFrames << ","
           << "\"published_preview_frames\":" << state.publishedPreviewFrames << ","
           << "\"written_framebus_frames\":" << state.writtenFramebusFrames << ","
           << "\"camera_permission_status\":\"" << jsonEscape(camera.cameraPermissionStatus()) << "\","
           // camera_last_error is the STICKY error (survives a camera list so
           // the UI can keep showing "camera stopped delivering frames");
           // last_error stays live (cleared by listCameras) for existing
           // consumers of the transient value.
           << "\"camera_last_error\":" << (camera.stickyLastError().empty() ? "null" : "\"" + jsonEscape(camera.stickyLastError()) + "\"") << ","
           << "\"camera_last_error_at\":" << (camera.stickyLastErrorAtMs() == 0 ? "null" : std::to_string(camera.stickyLastErrorAtMs())) << ","
           << "\"microphone_permission_status\":\"" << jsonEscape(camera.microphonePermissionStatus()) << "\","
           // Recent helper events for a control client that cannot read stdout
           // (macOS: launched through /usr/bin/open): only those after the
           // client's last seen seq (events_after_seq), newest seq alongside.
           << "\"helper_events\":" << recentHelperEventsJson(static_cast<uint64_t>(
                  std::max(0LL, static_cast<long long>(extractIntField(line, "events_after_seq", 0))))) << ","
           << "\"screen_capture\":{"
           << "\"running\":" << (screenStatus.running ? "true" : "false")
           << ",\"picker_pending\":" << (screenStatus.pickerPending ? "true" : "false")
           << ",\"source_id\":" << nullableJsonString(screenStatus.sourceId)
           << ",\"kind\":" << nullableJsonString(screenStatus.kind)
           << ",\"title\":" << nullableJsonString(screenStatus.title)
           << ",\"app_name\":" << nullableJsonString(screenStatus.appName)
           << ",\"width\":" << screenStatus.width
           << ",\"height\":" << screenStatus.height
           << ",\"captured_frames\":" << screenStatus.capturedFrames
           << ",\"last_error\":" << nullableJsonString(screenLastError)
           << ",\"last_error_at\":"
           << (screenLastErrorAtMs == 0u ? "null" : std::to_string(screenLastErrorAtMs))
           << ",\"capabilities\":" << screenCapabilitiesToJson(screenCapabilities)
           << "},"
           << "\"last_error\":" << (camera.lastError().empty() ? "null" : "\"" + jsonEscape(camera.lastError()) + "\"") << "}";
    return okResponse(id, result.str());
  }

  if (method == "camera.list") {
    const std::vector<CameraInfo> cameras = camera.listCameras();
    const std::string lastError = camera.lastError();
    const std::string permissionStatus = camera.cameraPermissionStatus();
    if (cameras.empty() && !lastError.empty()) {
      const std::string code = permissionStatus == "denied" || permissionStatus == "restricted"
          ? "camera_permission_denied"
          : "camera_discovery_failed";
      return errorResponse(id, code, lastError);
    }
    return okResponse(id, camerasToJson(cameras));
  }

  if (method == "camera.permission.request") {
    const std::string permissionStatus = camera.requestCameraPermission();
    return okResponse(id, "{\"camera_permission_status\":\"" + jsonEscape(permissionStatus) + "\"}");
  }

  if (method == "camera.select") {
    return answerCameraOpenCall(id, line, "camera.select", "camera_select_failed",
                                &cameraSelectCall, state, camera, options, previewFrames);
  }

  if (method == "camera.start") {
    return answerCameraOpenCall(id, line, "camera.start", "camera_start_failed",
                                &cameraStartCall, state, camera, options, previewFrames);
  }

  // The machine woke or was unlocked (the desktop app's power hook). No
  // camera is touched: the stall watch only pauses for kCameraWakeGrace, so a
  // session the system resumes by itself is not reopened, and one that stays
  // without frames is reopened by the watch afterwards.
  if (method == "camera.wake") {
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      state.cameraStallGraceUntil = std::chrono::steady_clock::now() + kCameraWakeGrace;
    }
    return okResponse(id, "{\"ok\":true,\"grace_ms\":" +
                              std::to_string(kCameraWakeGrace.count()) + "}");
  }

  // Clockwise rotation of one camera's picture (a camera mounted upright),
  // applied by the pipeline before keyer and compositor. Takes effect with
  // the next camera frame; a program camera whose capture size changes with
  // it (portrait: 4K upright vs 1080p turned) is opened again.
  if (method == "camera.rotation.set") {
    const std::string stableKey = extractStringField(line, "stable_key");
    const double degrees = hasField(line, "rotation")
                               ? extractDoubleField(line, "rotation", -1.0)
                               : -1.0;
    const std::optional<CameraRotation> rotation =
        stableKey.empty() || degrees != std::floor(degrees)
            ? std::nullopt
            : cameraRotationFromDegrees(static_cast<int64_t>(degrees));
    if (!rotation) {
      return errorResponse(id, "invalid_request",
                           "camera.rotation.set requires stable_key and a rotation of 0, 90, 180 or 270.");
    }
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      if (*rotation == CameraRotation::None) {
        state.cameraRotations.erase(stableKey);
      } else {
        state.cameraRotations[stableKey] = cameraRotationDegrees(*rotation);
      }
      markProgramDirty(state);
    }
    bool reopened = false;
    // May open the program camera again: not beside a job's call.
    const std::unique_lock<std::mutex> exclusive = exclusiveCameraControl(state);
    // Without a running camera only the map changes: the bridge replays every
    // stored rotation into a new helper before it reports it running, and an
    // enumeration there could wait on the camera permission prompt (macOS,
    // not yet determined). Every camera start rebuilds the index map.
    if (camera.isRunning()) {
      const std::vector<CameraInfo> cameras = camera.listCameras();
      refreshCameraRotationIndex(state, cameras);
      rememberCameraPlanReasons(state, options, camera, cameras);
      const CameraInfo *program = findCameraByRef(cameras, camera.programCamera());
      if (program != nullptr &&
          (program->stableKey == stableKey || program->cameraId == stableKey)) {
        const CameraCapturePlan plan =
            planProgramCamera(state, options, cameras, program->cameraIndex);
        if (programCameraPlanChanges(state, plan)) {
          reopened = reopenCamerasWithPlan(camera, state, plan, options.fps);
          if (!reopened) {
            return errorResponse(id, "camera_reopen_failed", camera.lastError());
          }
        }
      }
    }
    return okResponse(id, "{\"ok\":true,\"stable_key\":\"" + jsonEscape(stableKey) +
                              "\",\"rotation\":" +
                              std::to_string(cameraRotationDegrees(*rotation)) +
                              ",\"reopened\":" + (reopened ? "true" : "false") + "}");
  }

  if (method == "camera.stop") {
    // Not behind an open: the queued open jobs end here, the one whose call
    // runs is ended by the backend's stop (and stops again, should its call
    // open a camera after it).
    if (const std::shared_ptr<CameraOpenJobs> openJobs = existingCameraOpenJobs(state)) {
      openJobs->stop();
    }
    stopCameras(state, camera, previewFrames);
    return okResponse(id, "{\"ok\":true}");
  }

  // The outcome of a call that runs as a job (`open_pending` in its answer):
  // queued, running, done with the result the call answers with, failed with
  // its error, or replaced by a newer job for the same camera.
  if (method == "camera.open.status") {
    const std::shared_ptr<CameraOpenJobs> openJobs = existingCameraOpenJobs(state);
    const int requested = extractIntField(line, "open_job", 0);
    const std::optional<CameraOpenJobStatus> job =
        openJobs && requested > 0 ? openJobs->status(static_cast<uint64_t>(requested))
                                  : std::nullopt;
    if (!job) {
      return errorResponse(id, "camera_open_job_unknown",
                           "No camera open job with this id.");
    }
    return okResponse(id, cameraOpenJobJson(*job));
  }

  if (method == "screen.list") {
    const ScreenCaptureCapabilities caps = screen.capabilities();
    std::vector<ScreenSourceInfo> sources;
    if (caps.enumeration) {
      sources = screen.listSources();
      const std::string lastError = screen.lastError();
      if (sources.empty() && !lastError.empty()) {
        return errorResponse(id, "screen_discovery_failed", lastError);
      }
    }
    return okResponse(id, "{\"sources\":" + screenSourcesToJson(sources) +
                              ",\"capabilities\":" +
                              screenCapabilitiesToJson(caps) + "}");
  }

  if (method == "screen.start") {
    const ScreenCaptureCapabilities caps = screen.capabilities();
    if (!caps.supported) {
      return errorResponse(id, "screen_capture_unsupported",
                           caps.unsupportedReason);
    }
    if (!caps.enumeration) {
      return errorResponse(id, "screen_capture_unsupported",
                           "source_ids_unavailable_use_picker");
    }
    const std::string sourceId = extractStringField(line, "source_id");
    if (sourceId.empty()) {
      return errorResponse(id, "invalid_request",
                           "screen.start requires source_id.");
    }
    const ScreenCaptureStatus beforeStatus = screen.status();
    const bool reopened =
        beforeStatus.running && beforeStatus.sourceId != sourceId;
    const CaptureRequestSize captureSize = captureRequestSize(options);
    const bool started = screen.start(
        sourceId,
        ScreenCaptureStartOptions{
            captureSize.width, captureSize.height, options.fps,
            extractBoolField(line, "include_cursor", true)});
    if (!started) {
      const std::string lastError = screen.lastError();
      return errorResponse(
          id, lastError == "source_not_found" ? "screen_source_not_found"
                                              : "screen_start_failed",
          lastError);
    }
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      markProgramDirty(state);
    }
    const ScreenCaptureStatus status = screen.status();
    std::ostringstream result;
    result << "{\"ok\":true,\"source_id\":\"" << jsonEscape(status.sourceId)
           << "\",\"kind\":\"" << jsonEscape(status.kind)
           << "\",\"width\":" << status.width
           << ",\"height\":" << status.height
           << ",\"reopened\":"
           << (reopened ? "true" : "false")
           << "}";
    return okResponse(id, result.str());
  }

  if (method == "screen.stop") {
    screen.stop();
    std::lock_guard<std::mutex> lock(state.mutex);
    markProgramDirty(state);
    return okResponse(id, "{\"ok\":true}");
  }

  if (method == "screen.pick") {
    const ScreenCaptureCapabilities caps = screen.capabilities();
    if (!caps.systemPicker) {
      return errorResponse(
          id, "screen_capture_unsupported",
          caps.unsupportedReason.empty() ? "system_picker_unavailable"
                                         : caps.unsupportedReason);
    }
    const CaptureRequestSize captureSize = captureRequestSize(options);
    const bool picked = screen.presentPicker(
        ScreenCaptureStartOptions{
            captureSize.width, captureSize.height, options.fps,
            extractBoolField(line, "include_cursor", true)});
    if (!picked) {
      const std::string lastError = screen.lastError();
      return errorResponse(id,
                           lastError == "picker_busy" ? "screen_picker_busy"
                                                      : "screen_picker_failed",
                           lastError);
    }
    return okResponse(id, "{\"ok\":true,\"picker_pending\":true}");
  }

  if (method == "recording.microphones") {
    const std::vector<MicrophoneInfo> mics = recorder.listMicrophones();
    std::ostringstream out;
    out << "{\"ok\":true,\"microphones\":[";
    for (size_t i = 0; i < mics.size(); ++i) {
      if (i > 0) {
        out << ",";
      }
      out << "{\"device_id\":\"" << jsonEscape(mics[i].deviceId) << "\","
          << "\"label\":\"" << jsonEscape(mics[i].label) << "\","
          << "\"is_default\":" << (mics[i].isDefault ? "true" : "false")
          << "}";
    }
    out << "]}";
    return okResponse(id, out.str());
  }

  if (method == "recording.start") {
    const std::string filePath = extractStringField(line, "file_path");
    const std::string micDeviceId = extractStringField(line, "mic_device_id");
    if (filePath.empty()) {
      return errorResponse(id, "invalid_request",
                           "recording.start requires file_path.");
    }
    // Absent codec = H.264, the only codec before the recording format
    // became selectable (ADR-0010). A codec that is present must be a name
    // this helper knows: anything else (unknown name, empty string, not a
    // string) is refused like a codec the machine cannot encode, never
    // recorded as H.264.
    const std::optional<RecordingCodec> codec =
        hasField(line, "codec")
            ? recordingCodecFromName(extractStringField(line, "codec"))
            : RecordingCodec::H264;
    if (!codec) {
      return errorResponse(id, "recording_start_failed",
                           kRecordingCodecUnsupportedError);
    }
    RecordingRequest request;
    request.filePath = filePath;
    request.micDeviceId = micDeviceId;
    request.width = options.width;
    request.height = options.height;
    request.fps = options.fps;
    request.codec = *codec;
    switch (recorder.start(request)) {
      case RecordingStartOutcome::Started:
        return okResponse(id, recordingStatusResponse(recorder));
      case RecordingStartOutcome::AlreadyRecording:
        // The status belongs to the recording that runs; the refusal is
        // reported here only.
        return errorResponse(id, "recording_start_failed",
                             kRecordingAlreadyRecordingError);
      case RecordingStartOutcome::Failed:
        break;
    }
    return errorResponse(id, "recording_start_failed",
                         recorder.status().lastError);
  }

  if (method == "recording.stop") {
    recorder.stop();
    return okResponse(id, recordingStatusResponse(recorder));
  }

  if (method == "recording.status") {
    return okResponse(id, recordingStatusResponse(recorder));
  }

  // Conference: open several cameras at once. Payload
  // "camera_indices":[0,1,2], with "camera_stable_keys" beside it where the
  // caller has them. The set decides which cameras are open, not which one
  // is on air: the first becomes the program feed only when no camera runs
  // (or the set no longer holds the camera on air); otherwise the program
  // stays. The others stay running so program_select can cut between them
  // with no reopen.
  if (method == "camera.open_set") {
    return answerCameraOpenCall(id, line, "camera.open_set", "camera_start_failed",
                                &cameraOpenSetCall, state, camera, options, previewFrames);
  }

  // Conference: cut the program feed to an already-open camera (seamless).
  if (method == "camera.program_select") {
    const std::string stableKey = extractStringField(line, "stable_key");
    CameraListOnce listed(camera);
    const CameraRef target =
        resolveCameraRef(listed, stableKey, extractIntField(line, "camera_index", 0));
    if (!target.valid()) {
      return errorResponse(id, "camera_program_select_failed",
                           "Requested camera stable_key is not available.");
    }
    if (!camera.setProgramCameraDevice(target)) {
      return errorResponse(id, "camera_program_select_failed",
                           camera.lastError());
    }
    std::lock_guard<std::mutex> lock(state.mutex);
    state.activeCameraIndex = camera.activeCameraIndex();
    markProgramDirty(state);
    return okResponse(
        id, "{\"ok\":true,\"program_index\":" + std::to_string(target.cameraIndex) +
                stableKeyField("stable_key", addressedStableKey(camera, target)) + "}");
  }

  // Conference: draw an open camera as picture-in-picture. The camera is
  // named by `stable_key`, or by `camera_index` (-1 without a key = off): an
  // index names the open camera at that position of the current list, and
  // the PiP is held by that camera's device from then on, so it stays on it
  // when the list changes its order. `pip_open` says whether the camera is
  // open; the inset is drawn only while it is. A stable key that is not
  // listed is refused.
  if (method == "camera.pip_set") {
    const std::string stableKey = extractStringField(line, "stable_key");
    const int requestedIndex = extractIntField(line, "camera_index", -1);
    CameraRef pip;
    bool pipOpen = false;
    const bool off = stableKey.empty() && requestedIndex < 0;
    if (!off) {
      // Among the open cameras first: no enumeration for a camera that runs.
      const std::vector<CameraStreamStatus> streams = camera.openCameraStatus();
      for (const CameraStreamStatus &stream : streams) {
        const bool named = stableKey.empty() ? stream.cameraIndex == requestedIndex
                                             : stream.stableKey == stableKey;
        if (named && !stream.pending) {
          pip = CameraRef{stream.stableKey, stream.cameraIndex};
          pipOpen = true;
          break;
        }
      }
      if (!pipOpen) {
        CameraListOnce listed(camera);
        pip = resolveCameraRef(listed, stableKey, requestedIndex);
        if (!pip.valid()) {
          return errorResponse(id, "camera_pip_set_failed",
                               "Requested camera stable_key is not available.");
        }
        // A backend that reports its streams has none for this camera. One
        // that reports none (Windows) says by index which cameras are open.
        const std::vector<int> openSet = camera.activeCameraSet();
        pipOpen = streams.empty() && std::find(openSet.begin(), openSet.end(),
                                               pip.cameraIndex) != openSet.end();
      }
    }
    std::lock_guard<std::mutex> lock(state.mutex);
    state.pipCameraIndex = off ? -1 : pip.cameraIndex;
    state.pipCameraStableKey = pip.stableKey;
    markProgramDirty(state);
    return okResponse(
        id, "{\"ok\":true,\"pip_index\":" + std::to_string(state.pipCameraIndex) +
                (off ? std::string()
                     : stableKeyField("pip_stable_key", pip.stableKey) +
                           ",\"pip_open\":" + (pipOpen ? "true" : "false")) +
                "}");
  }

  // Conference auto-director: per-camera microphone level (0..1) of the open
  // cameras, for the loudest-speaker switching logic.
  if (method == "camera.audio_levels") {
    const std::map<int, float> levels = camera.cameraAudioLevels();
    std::ostringstream result;
    result << "{\"ok\":true,\"levels\":{";
    bool first = true;
    for (const auto &entry : levels) {
      result << (first ? "" : ",") << "\"" << entry.first
             << "\":" << entry.second;
      first = false;
    }
    result << "}}";
    return okResponse(id, result.str());
  }

  // Conference auto-director on/off (+ optional speech threshold). The pipeline
  // loop reads these flags and cuts the program to the loudest camera.
  if (method == "camera.auto_director") {
    bool enabled = false;
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      enabled = extractBoolField(line, "enabled", state.autoDirectorEnabled);
    }
    // The microphones are paired only while the director needs their levels.
    // A denied or restricted microphone cannot drive the director: refuse
    // visibly instead of running a director that never hears anyone.
    camera.setAudioLevelsEnabled(enabled);
    const std::string microphoneStatus = camera.microphonePermissionStatus();
    if (enabled && (microphoneStatus == "denied" || microphoneStatus == "restricted")) {
      camera.setAudioLevelsEnabled(false);
      return errorResponse(id, "auto_director_microphone_denied",
                           "Microphone permission is " + microphoneStatus +
                               "; the auto-director needs the camera microphones.");
    }
    std::lock_guard<std::mutex> lock(state.mutex);
    state.autoDirectorEnabled = enabled;
    const double threshold =
        extractDoubleField(line, "threshold", state.autoDirectorThreshold);
    if (threshold > 0.0 && threshold < 1.0) {
      state.autoDirectorThreshold = static_cast<float>(threshold);
    }
    std::ostringstream result;
    result << "{\"ok\":true,\"auto_director\":"
           << (state.autoDirectorEnabled ? "true" : "false")
           << ",\"threshold\":" << state.autoDirectorThreshold
           << ",\"microphone_permission_status\":\"" << jsonEscape(microphoneStatus) << "\"}";
    return okResponse(id, result.str());
  }

  if (method == "keyer.get") {
    return okResponse(id, keyerGetJson(state, vcamShm));
  }

  if (method == "keyer.configure") {
    // Keying runs up to 1080p: turning it on while the program camera runs
    // in 4K (portrait from an upright 4K camera) first opens the camera
    // again at the plan's 1080p, then turns keying on. The picture stands
    // still for the reopen; a running recording repeats the last frame.
    // The same holds while a pending warm switch waits for a camera planned
    // in 4K: its first frame would bring that plan on air keyed. The re-plan
    // opens it at 1080p too and, like every re-plan, ends the switch
    // (camera_program_switch_cancelled); the camera on air stays.
    bool cameraReopened = false;
    bool cameraAboveKeyerSize = false;
    // Turning keying on may open the cameras again: not beside a job's call
    // (the plan it has to look at is the one that call leaves).
    const std::unique_lock<std::mutex> exclusive =
        hasField(line, "enabled") && extractBoolField(line, "enabled", false)
            ? exclusiveCameraControl(state)
            : std::unique_lock<std::mutex>();
    {
      // Only a camera opened above 1080 lines can need it; this keeps the
      // device enumeration off every other (idempotent) keyer patch.
      std::lock_guard<std::mutex> lock(state.mutex);
      cameraAboveKeyerSize = plannedCameraHeightLocked(state) > 1080u;
    }
    if (cameraAboveKeyerSize && hasField(line, "enabled") &&
        extractBoolField(line, "enabled", false) && camera.isRunning()) {
      // The list first: the program camera's index is the one in this list.
      const std::vector<CameraInfo> keyedCameras = camera.listCameras();
      const CameraInfo *keyedProgram = findCameraByRef(keyedCameras, camera.programCamera());
      const CameraCapturePlan keyedPlan = planProgramCamera(
          state, options, keyedCameras,
          keyedProgram != nullptr ? keyedProgram->cameraIndex : camera.activeCameraIndex(),
          true);
      bool lowers = false;
      {
        std::lock_guard<std::mutex> lock(state.mutex);
        lowers = keyedPlan.height < plannedCameraHeightLocked(state);
      }
      if (lowers) {
        CameraCapturePlan runningPlan;
        {
          std::lock_guard<std::mutex> lock(state.mutex);
          runningPlan = state.programCameraPlan;
        }
        const std::vector<CameraRef> openSet = openCamerasProgramFirst(camera);
        if (!reopenCameraSetWithPlan(camera, state, openSet, keyedPlan, options.fps)) {
          // The set could not be opened at 1080p (macOS stops it first).
          // Keying stays off and the same cameras go back to the size they
          // ran at; the caller gets an error instead of `ok` over a dark
          // camera.
          const std::string reopenError = camera.lastError();
          const bool restored = reopenCameraSetWithPlan(camera, state, openSet,
                                                        runningPlan, options.fps);
          // Not restored: the state says the camera is off (cameraRunning
          // false), the web app offers to start it again.
          return errorResponse(
              id, "camera_reopen_failed",
              "The camera could not be opened at 1080p for keying" +
                  std::string(restored ? "; it runs at its former size again"
                                       : " and is off") +
                  (reopenError.empty() ? std::string(".") : ": " + reopenError));
        }
        cameraReopened = true;
        emitHelperEvent("{\"type\":\"camera_capture_lowered\",\"reason\":\"keyer\"}");
      }
    }
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      const std::string signatureBefore = keyerConfigSignature(state);
      state.keyerEnabled = extractBoolField(line, "enabled", state.keyerEnabled);
      const std::string model = extractStringField(line, "model");
      if (!model.empty()) {
        state.requestedKeyerModel = model;
      }
      const std::string backgroundMode = extractStringField(line, "background_mode");
      if (!backgroundMode.empty()) {
        state.backgroundMode = backgroundMode;
      }
      // Sent with every keyer configure (empty string clears the image).
      // Presence-guarded: several callers (builder live-test start, the
      // connections/buttons pages, conference safety nets) send keyer patches
      // WITHOUT this field — that must keep the current background, otherwise
      // every such patch silently wipes it back to default. Only an explicit
      // empty string clears the image.
      if (line.find("\"background_image_path\"") != std::string::npos) {
        state.backgroundImagePath = extractStringField(line, "background_image_path");
      }
      if (line.find("\"background_asset_id\"") != std::string::npos) {
        state.backgroundAssetId = extractStringField(line, "background_asset_id");
      }
      if (line.find("\"background_template_id\"") != std::string::npos) {
        state.backgroundTemplateId = extractStringField(line, "background_template_id");
      }
      const std::string qualityMode = extractStringField(line, "quality_mode");
      if (!qualityMode.empty()) {
        state.qualityMode = normalizedQualityMode(qualityMode);
        state.activeQualityMode = state.qualityMode;
      }
      const std::string performanceMode = extractStringField(line, "performance_mode");
      if (!performanceMode.empty()) {
        state.performanceMode = normalizedPerformanceMode(performanceMode);
      }
      state.maskErodePx = clampedDouble(extractDoubleField(line, "mask_erode_px", state.maskErodePx), 0.0, 3.0);
      state.maskDilatePx = clampedPixelRadius(
          extractIntField(line, "mask_dilate_px", static_cast<int>(state.maskDilatePx)), 8u);
      state.maskFeatherPx = clampedPixelRadius(
          extractIntField(line, "mask_feather_px", static_cast<int>(state.maskFeatherPx)), 3u);
      state.dynamicDilation = extractBoolField(line, "dynamic_dilation", state.dynamicDilation);
      state.temporalBlendEnabled = extractBoolField(line, "temporal_blend_enabled", state.temporalBlendEnabled);
      state.edgeStabilizationEnabled =
          extractBoolField(line, "edge_stabilization_enabled", state.edgeStabilizationEnabled);
      state.edgeStabilizationStrength =
          clampedDouble(extractDoubleField(line, "edge_stabilization_strength", state.edgeStabilizationStrength), 0.0, 1.0);
      KeyerDegradationSettings degradation = state.degradationSettings;
      degradation.freshMaskAgeMs = extractDoubleField(line, "fresh_mask_age_ms", degradation.freshMaskAgeMs);
      degradation.maxMaskAgeMs = extractDoubleField(line, "max_mask_age_ms", degradation.maxMaskAgeMs);
      state.degradationSettings = normalizedDegradationSettings(degradation);
      if (keyerConfigSignature(state) != signatureBefore) {
        state.activeKeyer = "passthrough";
        state.fallbackActive = true;
        state.fallbackReason = state.keyerEnabled ? state.requestedKeyerModel + "_pending" : "keyer_disabled";
        state.keyerBackend = "passthrough";
        state.degradationStage = "fresh";
        state.staleMaskActive = false;
        state.provider.clear();
        state.inferenceMs = -1.0;
        state.keyerMetrics = KeyerMetrics{};
        markProgramDirty(state);
      }
    }
    // keyer.get plus whether the camera was opened again for keying.
    std::string body = keyerGetJson(state, vcamShm);
    body.insert(1u, std::string("\"camera_reopened\":") +
                        (cameraReopened ? "true" : "false") + ",");
    return okResponse(id, body);
  }

  if (method == "keyer.reset") {
    std::lock_guard<std::mutex> lock(state.mutex);
    state.keyerEnabled = false;
    state.activeKeyer = "passthrough";
    state.fallbackActive = true;
    state.fallbackReason = "keyer_disabled";
    state.keyerBackend = "passthrough";
    state.qualityMode = "balanced";
    state.activeQualityMode = "balanced";
    state.backgroundImagePath.clear();
    state.backgroundAssetId.clear();
    state.backgroundTemplateId.clear();
    state.performanceMode = kDefaultKeyerPerformanceMode;
    state.maskErodePx = 0.0;
    state.maskDilatePx = 0u;
    state.maskFeatherPx = 0u;
    state.dynamicDilation = false;
    state.temporalBlendEnabled = true;
    state.edgeStabilizationEnabled = true;
    state.edgeStabilizationStrength = 0.35;
    state.degradationSettings = KeyerDegradationSettings{};
    state.degradationStage = "fresh";
    state.staleMaskActive = false;
    state.provider.clear();
    state.inferenceMs = -1.0;
    state.keyerMetrics = KeyerMetrics{};
    markProgramDirty(state);
    return okResponse(id, "{\"ok\":true,\"active_keyer\":\"passthrough\"}");
  }

  if (method == "program.get") {
    const std::string section = extractStringField(line, "section");
    if (!isProgramSection(section)) {
      return errorResponse(id, "invalid_program_section", "Unknown program section: " + section);
    }
    std::lock_guard<std::mutex> lock(state.mutex);
    return okResponse(id, programSectionJson(state, section));
  }

  if (method == "program.update") {
    const std::string section = extractStringField(line, "section");
    const std::string values = extractObjectField(line, "values");
    if (!isProgramSection(section)) {
      return errorResponse(id, "invalid_program_section", "Unknown program section: " + section);
    }
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      updateProgramSection(state, section, values);
      markProgramDirty(state, section == "graphics");
    }
    return okResponse(id, "{\"ok\":true,\"section\":\"" + jsonEscape(section) + "\"}");
  }

  if (method == "output.framebus.status") {
    std::lock_guard<std::mutex> lock(state.mutex);
    std::ostringstream result;
    result << "{\"enabled\":true,\"running\":" << (state.framebusRunning ? "true" : "false")
           << ",\"name\":\"" << jsonEscape(options.framebusName) << "\",\"last_error\":null}";
    return okResponse(id, result.str());
  }

  // The FrameBus output (shared memory, read by the conference display
  // output) and the raw-frame TCP stream (read by the virtual-camera
  // consumers) are independent outputs: toggling one must not black out the
  // other.
  if (method == "output.framebus.start") {
    std::lock_guard<std::mutex> lock(state.mutex);
    state.framebusRunning = true;
    markProgramDirty(state);
    return okResponse(id, "{\"enabled\":true,\"running\":true}");
  }

  if (method == "output.framebus.stop") {
    std::lock_guard<std::mutex> lock(state.mutex);
    state.framebusRunning = false;
    markProgramDirty(state);
    return okResponse(id, "{\"enabled\":true,\"running\":false}");
  }

  if (method == "output.vcam.raw.start") {
    std::string transport;
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      state.vcamRawRunning = true;
#if defined(_WIN32)
      if (state.vcamTransport == "shm") {
        if (state.vcamWriterGeneration == 0u) {
          state.vcamWriterGeneration = initialVcamWriterGeneration();
        } else {
          ++state.vcamWriterGeneration;
        }
      }
#else
      if (state.vcamTransport == "shm") {
        ++state.vcamWriterGeneration;
      }
#endif
      transport = state.vcamTransport;
      markProgramDirty(state);
    }
    return okResponse(id, std::string("{\"enabled\":true,\"running\":true,\"transport\":\"") +
                              jsonEscape(transport) + "\"}");
  }

  // PreviewFrameStore is not touched here: the WebRTC program stream and the
  // MJPEG preview read the same store. The raw-frame clients stop reading
  // (vcamRawRunning), and once nobody reads any more the pipeline keeps the
  // store from holding an outdated picture (PreviewPublishGate).
  if (method == "output.vcam.raw.stop") {
    std::lock_guard<std::mutex> lock(state.mutex);
    state.vcamRawRunning = false;
    (void)vcamShm;
    markProgramDirty(state);
    return okResponse(id, std::string("{\"enabled\":true,\"running\":false,\"transport\":\"") +
                              jsonEscape(state.vcamTransport) + "\"}");
  }

  if (method == "output.framebus.configure") {
    return okResponse(id, "{\"ok\":true}");
  }

  if (method == "output.vcam.start") {
    std::string vcamError;
    if (startVirtualCamera(vcamError)) {
      return okResponse(id, "{\"ok\":true,\"active\":true}");
    }
    return errorResponse(id, "vcam_start_failed", vcamError);
  }

  if (method == "output.vcam.stop") {
    stopVirtualCamera();
    return okResponse(id, "{\"ok\":true,\"active\":false}");
  }

  if (method == "output.vcam.status") {
    const VcamStatus vcam = virtualCameraStatus();
    std::ostringstream result;
    result << "{\"active\":" << (vcam.active ? "true" : "false")
           << ",\"supported\":" << (vcam.supported ? "true" : "false")
           << ",\"transport\":\"" << jsonEscape(vcam.transport) << "\""
           << ",\"last_error\":"
           << (vcam.lastError.empty() ? "null"
                                      : "\"" + jsonEscape(vcam.lastError) + "\"")
           << "}";
    return okResponse(id, result.str());
  }

  // Fault injection of the test cameras: only in a helper started with
  // --synthetic-cameras, an unknown method everywhere else.
  if (method == "camera.synthetic.fault" && options.syntheticCameras) {
    if (auto *synthetic = dynamic_cast<SyntheticCameraSource *>(&camera)) {
      std::string error;
      const std::string result = synthetic->applyFaultRequest(line, error);
      return error.empty() ? okResponse(id, result)
                           : errorResponse(id, "invalid_params", error);
    }
  }

  return errorResponse(id, "unknown_method", "Unknown meeting-helper method: " + method);
}

// The socket / named-pipe accept loop lives in helper-common (shared with the
// PGM helper); this keeps the meeting-specific dispatch and the transport apart.
void runControlServer(const std::string &socketPath,
                      MeetingState &state,
                      CameraSource &camera,
                      ScreenCaptureSource &screen,
                      PreviewFrameStore &previewFrames,
                      MeetingRecorder &recorder,
                      const Options &options,
                      std::atomic<bool> &running,
                      const std::function<void()> &onListening,
                      VcamShmRingWin *vcamShm,
                      ProgramStream *programStream) {
  broadify::helper::RpcTransportCallbacks callbacks;
  callbacks.handle = [&](const std::string &line) {
    return handleRpc(line, state, camera, screen, previewFrames, recorder, vcamShm, options, running, programStream);
  };
  callbacks.emitEvent = [](const std::string &jsonLine) { emitHelperEvent(jsonLine); };
  callbacks.onListening = onListening;
  broadify::helper::runLineRpcServer(socketPath, running, callbacks);
}

}  // namespace broadify::meeting
