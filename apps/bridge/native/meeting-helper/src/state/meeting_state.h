#pragma once

#include "capture/camera_capture_plan.h"
#include "capture/camera_source.h"
#include "keyer/keyer.h"
#include "state/continuity_counters.h"

#include <chrono>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <string>

namespace broadify::meeting {

class CameraOpenJobs;

// Zero-config default: "balanced" is the auto profile — the keyer chain picks
// the best Vision tier the machine sustains and steps down on its own. Users
// should never need to tune keyer performance manually.
inline constexpr const char *kDefaultKeyerPerformanceMode = "balanced";

struct SpeakerLayoutState {
  bool enabled = false;
  std::string layout = "right";
  double scale = 1.0;
  std::string rawJson = "{\"enabled\":false,\"layout\":\"right\",\"scale\":1}";
};

struct CornerbugState {
  bool enabled = false;
  bool hasImage = false;
  double x = 0.84;
  double y = 0.08;
  double size = 0.12;
  std::string logoAssetId;
  std::string rawJson = "{\"enabled\":false,\"x\":0.84,\"y\":0.08,\"size\":0.12}";
};

struct MediaLayerState {
  bool enabled = false;
  std::string mode = "pip";
  std::string source = "page";
  std::string assetId;
  std::string templateId;
  std::string renderedPagePath;
  std::string renderStatus;
  int page = 0;
  int pageCount = 0;
  double x = 0.58;
  double y = 0.12;
  double width = 0.34;
  double height = 0.28;
  // Rotation in degrees; matches the builder preview's CSS
  // rotateX() rotateY() rotateZ() order without perspective (orthographic).
  double rotation = 0.0;
  double rotationX = 0.0;
  double rotationY = 0.0;
  std::string rawJson = "{\"enabled\":false,\"mode\":\"pip\",\"x\":0.58,\"y\":0.12,\"width\":0.34,\"height\":0.28,\"rotation\":0}";
};

struct ScreenCaptureState {
  bool running = false;
  bool pickerPending = false;
  std::string sourceId;
  std::string kind;
  std::string title;
  std::string appName;
  uint32_t width = 0;
  uint32_t height = 0;
  uint64_t capturedFrames = 0;
};

struct GraphicsState {
  bool enabled = false;
  std::string graphicId;
  std::string templateName;
  std::string source;
  std::string handoffTarget;
  std::string rawJson = "{\"enabled\":false}";
};

struct CameraRenderState {
  bool enabled = true;
  bool mirror = true;
  std::string rawJson = "{\"enabled\":true,\"mirror\":true}";
};

struct MeetingState {
  mutable std::mutex mutex;
  // Clockwise rotation per camera (ADR-0010 addendum 2026-11-26), keyed by
  // stable_key as camera.rotation.set received it; 0 is not stored. The
  // bridge owns the persistent copy and replays it into every new helper.
  std::map<std::string, uint32_t> cameraRotations;
  // The same rotations by camera index of the enumeration the control server
  // last made for a start or a rotation change: only for a backend that does
  // not name its cameras by device (Windows until its package). Where the
  // backend names the device, cameraRotations is read by its stable key
  // (cameraRotationDegreesLocked).
  std::map<int, uint32_t> cameraRotationByIndex;
  // Capture plan of the program camera as last opened (planCameraCapture);
  // `planned` false until the first camera start. Read by state.get for
  // requested_width/height and upscale_reason, and by the Windows stall
  // reopen for the size to ask for again.
  bool programCameraPlanned = false;
  CameraCapturePlan programCameraPlan;
  // The plan of the camera a pending warm switch waits for
  // (camera_warm_switch.h; macOS and the test camera). programCameraPlan
  // stays the plan of the camera on air until that camera takes the
  // program; then the program loop makes this the program plan, and drops
  // it when the switch ends otherwise (settlePendingProgramCameraPlanLocked).
  // A control call that records a program plan, or ends the switch, drops it.
  struct PendingProgramCameraPlan {
    // The awaited camera: by device where the backend names it, with the
    // list index it had when the switch was asked for.
    CameraRef camera;
    CameraCapturePlan plan;
  };
  std::optional<PendingProgramCameraPlan> pendingProgramCameraPlan;
  // The reason each camera of the open set gives on its own plan
  // (rememberCameraPlanReasons): state.get names it for the camera in the
  // program; the requested size stays the one the set was opened at. By
  // stable key, and by camera index for a backend that does not name its
  // cameras by device (cameraPlanReasonLocked).
  std::map<std::string, CameraUpscaleReason> cameraPlanReasonByStableKey;
  std::map<int, CameraUpscaleReason> cameraPlanReasonByIndex;
  bool cameraRunning = false;
  // A camera was on air and no camera.stop followed: set by the program loop
  // when it sees a running camera, cleared when camera.stop begins. While it
  // is set, a tick without a camera picture counts in continuity.
  bool cameraWanted = false;
  // camera.stop is closing the cameras: the loop does not set cameraWanted
  // meanwhile. The device backends stop running before they block in their
  // stop (stopRunning, capture-thread joins), and that wait is no gap.
  bool cameraStopping = false;
  // The program camera delivers no frames (camera_stall_watch.h); written by
  // the program loop only, cleared by the camera's next frame or when no
  // camera runs. state.get: camera_stalled.
  bool cameraStalled = false;
  // When a control call last opened the program camera: camera.start judges
  // its stall only from kCameraStallWindow on.
  std::chrono::steady_clock::time_point programCameraOpenedAt{};
  // The program camera's capture session is in its startup grace
  // (camera_stall_watch.h; backends that report sessions, macOS): written by
  // the program loop only. camera.start does not restart the camera
  // meanwhile, although camera_stalled from before that session still shows.
  bool programCameraStarting = false;
  int activeCameraIndex = -1;
  // Conference: a second open camera drawn as picture-in-picture. Named by
  // its device (camera.pip_set with a stable key, or the open camera its
  // index named); the index is the one the call resolved to and is what a
  // backend without device names goes by. Off: empty key and index -1.
  int pipCameraIndex = -1;
  std::string pipCameraStableKey;
  // The same for the PiP camera (macOS; Windows reports no per-camera
  // frames); state.get: pip_camera_stalled.
  bool pipCameraStalled = false;
  // Until then the stall watch does not count (camera.wake: the machine woke
  // or was unlocked).
  std::chrono::steady_clock::time_point cameraStallGraceUntil{};
  // Conference auto-director ("Auto-Regie"): when enabled, the program feed
  // automatically follows the loudest camera microphone, with hysteresis so a
  // brief cough or door slam does not trigger a cut. Manual program selection
  // stays available and simply competes with the next auto evaluation.
  bool autoDirectorEnabled = false;
  // Minimum smoothed RMS (0..1) for a camera to be considered "someone
  // speaking". Below this the auto-director holds the current program.
  float autoDirectorThreshold = 0.02f;
  bool keyerEnabled = false;
  bool framebusRunning = false;
  bool vcamRawRunning = true;
  std::string vcamTransport = "tcp";
  uint64_t vcamWriterGeneration = 0;
  int previewClientCount = 0;
  // 1 while the WebRTC program stream (ProgramStream) has viewers: the pipeline then publishes preview frames.
  int programStreamClientCount = 0;
  int vcamShmReaderCount = 0;
  int vcamTcpClientCount = 0;
  int vcamClientCount = 0;
  bool graphicsDirty = true;
  bool programDirty = true;
  std::string pipelineMode = "idle";
  uint64_t programRevision = 1;
  uint64_t renderedFrames = 0;
  uint64_t reusedFrames = 0;
  uint64_t publishedPreviewFrames = 0;
  uint64_t writtenFramebusFrames = 0;
  std::string backgroundMode = "transparent";
  // Absolute file path of an uploaded company background image; empty = none.
  std::string backgroundImagePath;
  std::string backgroundAssetId;
  std::string backgroundTemplateId;
  std::string activeKeyer = "passthrough";
  // Default backend: Apple Vision runs hardware-accelerated on every Mac and
  // needs no model download; MODNet stays available as an opt-in high-quality
  // backend (and remains the default where Vision is unavailable).
#if defined(__APPLE__)
  std::string requestedKeyerModel = "vision_person_segmentation";
#else
  std::string requestedKeyerModel = "modnet";
#endif
  std::string fallbackReason = "native_keyers_not_configured";
  std::string keyerBackend = "passthrough";
  std::string qualityMode = "balanced";
  std::string activeQualityMode = "balanced";
  std::string performanceMode = kDefaultKeyerPerformanceMode;
  double maskErodePx = 0.0;
  uint32_t maskDilatePx = 0;
  uint32_t maskFeatherPx = 0;
  bool dynamicDilation = false;
  bool temporalBlendEnabled = true;
  bool edgeStabilizationEnabled = true;
  double edgeStabilizationStrength = 0.35;
  KeyerDegradationSettings degradationSettings;
  std::string degradationStage = "fresh";
  // Windows fused-path pipeline mode set by the auto-degradation governor
  // wiring: "fused" | "fused_cadence" | "async_lite" | "off". Empty = not
  // reported (macOS, fused path inactive, legacy failure fallback); the
  // bridge reads it as "keyer_pipeline_mode" from keyer.get.
  std::string keyerPipelineMode;
  // Effective performance mode actually driving the keyer right now: the
  // governor's active tier on the Windows fused path (also the async-lite
  // floor), or the webapp-selected mode when auto-degradation is off. Empty =
  // not reported (macOS, keyer disabled); serialized additively as
  // "active_performance_mode" next to the requested "performance_mode".
  std::string activePerformanceMode;
  // Which compositor produced the last program frame: "cpu", "d3d11", "metal".
  std::string compositorBackend = "cpu";
  std::string gpuAdapter;
  std::string dmlQueue;
  std::string dmlPath;
  std::string compositorAdapter;
  bool staleMaskActive = false;
  std::string provider;
  std::string modelPath;
  double inferenceMs = -1.0;
  bool fallbackActive = true;
  bool keyerDegraded = false;
  bool keyerReady = false;
  // Mirrors KeyerStatus::modelHashOk (true/false/nullopt = no hash check).
  std::optional<bool> modelHashOk;
  // macOS fused path (guarded by `mutex`): the fallback reason of the last
  // failed fused CoreML inference while g_fusedKeyerDegraded is set, empty
  // once the fused keyer recovers. updateMeetingKeyerStatus() uses it to
  // report the async Vision takeover as fallback_active + reason instead of
  // "all good" (projectFusedDegradation). Windows governor degradations carry
  // their own reasons and never write this.
  std::string fusedDegradedReason;
  KeyerMetrics keyerMetrics;
  SpeakerLayoutState speakerLayout;
  CornerbugState cornerbug;
  MediaLayerState mediaLayer;
  // Written only by the pipeline mirror; read by state.get.
  ScreenCaptureState screenCapture;
  GraphicsState graphics;
  CameraRenderState cameraRender;
  // state.get continuity; lock-free, so `mutex` is not needed for it.
  ContinuityCounters continuity;
  // The control calls that open cameras, run as jobs off the control thread
  // (capture/camera_open_jobs.h, rule R9); created by the control server with
  // the first one. Last member: it is destroyed first, and that waits for
  // the job whose call still runs, which uses this state.
  std::shared_ptr<CameraOpenJobs> cameraOpenJobs;
};

// Settles MeetingState::pendingProgramCameraPlan against the backend: once
// its camera is the program (`program`, CameraSource::programCamera) its plan
// becomes the program plan; once no switch waits for that camera (`pending`,
// CameraSource::pendingProgramCamera) it is dropped. Cameras are compared by
// device where both sides name one, else by list index (sameCamera). Read
// `pending` before `program`, so a switch made between the two reads still
// counts as made. Caller holds state.mutex.
inline void settlePendingProgramCameraPlanLocked(MeetingState &state, const CameraRef &program,
                                                 const CameraRef &pending) {
  if (!state.pendingProgramCameraPlan) {
    return;
  }
  const CameraRef &awaited = state.pendingProgramCameraPlan->camera;
  if (sameCamera(program, awaited)) {
    state.programCameraPlanned = true;
    state.programCameraPlan = state.pendingProgramCameraPlan->plan;
    state.pendingProgramCameraPlan.reset();
  } else if (!sameCamera(pending, awaited)) {
    state.pendingProgramCameraPlan.reset();
  }
}

// The same by list index only (a backend that does not name its cameras).
inline void settlePendingProgramCameraPlanLocked(MeetingState &state, int programIndex,
                                                 int pendingIndex) {
  settlePendingProgramCameraPlanLocked(state, CameraRef{"", programIndex},
                                       CameraRef{"", pendingIndex});
}

// Clockwise rotation (degrees) stored for `camera`: by its device where the
// reference names one, else by its list index. Caller holds state.mutex.
inline uint32_t cameraRotationDegreesLocked(const MeetingState &state, const CameraRef &camera) {
  if (!camera.stableKey.empty()) {
    const auto byKey = state.cameraRotations.find(camera.stableKey);
    return byKey == state.cameraRotations.end() ? 0u : byKey->second;
  }
  const auto byIndex = state.cameraRotationByIndex.find(camera.cameraIndex);
  return byIndex == state.cameraRotationByIndex.end() ? 0u : byIndex->second;
}

// The reason `camera` gives on its own capture plan, None when none is
// recorded: by its device where the reference names one, else by its list
// index. Caller holds state.mutex.
inline CameraUpscaleReason cameraPlanReasonLocked(const MeetingState &state,
                                                  const CameraRef &camera) {
  if (!camera.stableKey.empty()) {
    const auto byKey = state.cameraPlanReasonByStableKey.find(camera.stableKey);
    return byKey == state.cameraPlanReasonByStableKey.end() ? CameraUpscaleReason::None
                                                            : byKey->second;
  }
  const auto byIndex = state.cameraPlanReasonByIndex.find(camera.cameraIndex);
  return byIndex == state.cameraPlanReasonByIndex.end() ? CameraUpscaleReason::None
                                                        : byIndex->second;
}

}  // namespace broadify::meeting
