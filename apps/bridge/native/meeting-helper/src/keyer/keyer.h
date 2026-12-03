#pragma once

#include "capture/camera_source.h"

#include <cstdint>
#include <optional>
#include <string>
#include <vector>

namespace broadify::meeting {

struct KeyerMetrics {
  double cameraCopyMs = -1.0;
  // Turning the camera pictures of the last program tick (camera mounted
  // upright); -1 while no open camera has a rotation. Not in cameraCopyMs.
  double cameraRotateMs = -1.0;
  // Windows D3D path: duration of the last camera texture upload.
  double cameraUploadMs = -1.0;
  double frameOverheadMs = -1.0;
  double budgetThresholdMs = -1.0;
  double tensorMs = -1.0;
  double sessionRunMs = -1.0;
  double maskApplyMs = -1.0;
  double maskDilateMs = -1.0;
  double maskCloseMs = -1.0;
  double maskRemapMs = -1.0;
  double maskStabilizeMs = -1.0;
  double maskFeatherMs = -1.0;
  double maskTemporalMs = -1.0;
  double maskPostprocessMs = -1.0;
  double maskAgeMs = -1.0;
  double maskAgeAvgMs = -1.0;
  double keyerInputAgeMs = -1.0;
  double keyerProcessingMs = -1.0;
  double keyerPublishToProgramMs = -1.0;
  double programFrameIntervalMs = -1.0;
  double programFrameMs = -1.0;
  // Wall time of the recorder tap in the last program tick (both platforms;
  // on macOS this is the mailbox copy only, the encoder runs on its thread).
  double recorderMs = -1.0;
  // Wall time of the last 2:1 preview downscale of a program above 1080
  // lines (the 4K program); -1 while the program is not downscaled.
  double previewDownscaleMs = -1.0;
  double mjpegEncodeMs = -1.0;
  double vcamPublishMs = -1.0;
  double keyerFps = -1.0;
  double programFps = -1.0;
  double droppedFramesPerSec = -1.0;
  uint32_t maskWidth = 0;
  uint32_t maskHeight = 0;
  // MODNet input size the session ACTUALLY ran at. Can differ from the size
  // the requested performance mode implies when that tier session was never
  // prebuilt (apply() then keeps the existing session instead of hitting the
  // per-Run DML recompile trap) - telemetry must report the real size.
  uint32_t sessionInputSize = 0;
  uint64_t droppedFrames = 0;
  uint64_t skippedFrames = 0;
  uint64_t vcamPublishDropped = 0;
  uint64_t cameraTextureUploads = 0;
  uint32_t stagingReadbackDepth = 0;
  bool prepassGpu = false;
};

struct KeyerDegradationSettings {
  double freshMaskAgeMs = 60.0;
  double maxMaskAgeMs = 220.0;
};

struct KeyerStatus {
  std::string activeKeyer = "passthrough";
  bool fallbackActive = true;
  std::string fallbackReason = "keyer_disabled";
  std::string backend = "passthrough";
  std::string qualityMode = "realtime";
  std::string provider;
  std::string modelPath;
  double inferenceMs = -1.0;
  // Median of the timed Windows warmup runs at session build: a steady-state
  // inference-cost sample used to seed the fused auto-degradation governor.
  // 0.0 = no probe ran (macOS, ONNX disabled, load failure).
  double probeInferenceMs = 0.0;
  double probeInferenceMs512 = 0.0;
  double probeInferenceMs320 = 0.0;
  double probeInferenceMs256 = 0.0;
  // Which fused tier sessions were actually prebuilt (Windows prebuild
  // policy, default 512+256). The governor skips unavailable tiers instead
  // of requesting a phantom size (probeMs alone is not a reliable signal:
  // a session can exist with probeMs 0.0 after a warmup exception).
  bool tierBuilt512 = false;
  bool tierBuilt320 = false;
  bool tierBuilt256 = false;
  // Tri-state model integrity flag: true/false = the backend verified the model
  // file against the manifest hash (Windows ONNX/OpenVINO MODNet);
  // std::nullopt = no hash check performed by this backend, e.g. CoreML on
  // macOS. Serialized as true/false/null ("model_hash_ok") so a backend that
  // never checks does not look like a hash mismatch.
  std::optional<bool> modelHashOk;
  std::string gpuAdapter;
  // Windows/DirectML diagnostics: which command queue the session uses and
  // which of the append paths actually attached the provider. Field debugging
  // of a slow keyer was blind without these (100ms inference on a GTX 1660 Ti
  // with no way to see adapter/queue/path from a log line).
  std::string dmlQueue;
  std::string dmlPath;
  KeyerMetrics metrics;
};

struct AlphaMask {
  uint32_t width = 0;
  uint32_t height = 0;
  uint64_t timestampNs = 0;
  // Confirmed-empty subject (Option A): the (all-zero) mask is VALID - the
  // person verifiably left the frame - and the compositor must keep the keyed
  // composite (background stays up) instead of falling back to the un-keyed
  // camera. Helper-local ABI; default false = legacy behavior.
  bool emptyValid = false;
  std::vector<uint8_t> alpha;
};

struct KeyerResult {
  AlphaMask mask;
  KeyerStatus status;
};

struct KeyerSettings {
  std::string qualityMode = "balanced";
  std::string performanceMode = "high_quality";
  uint32_t maxInputWidth = 1280;
  uint32_t maxInputHeight = 720;
  double maskErodePx = 0.0;
  uint32_t maskDilatePx = 0;
  uint32_t maskFeatherPx = 0;
  bool dynamicDilation = false;
  bool temporalBlendEnabled = true;
  bool edgeStabilizationEnabled = true;
  double edgeStabilizationStrength = 0.35;
  KeyerDegradationSettings degradation;
};

class Keyer {
 public:
  virtual ~Keyer() = default;
  virtual KeyerResult apply(const VideoFrame &input, const KeyerSettings &settings) = 0;
};

}  // namespace broadify::meeting
