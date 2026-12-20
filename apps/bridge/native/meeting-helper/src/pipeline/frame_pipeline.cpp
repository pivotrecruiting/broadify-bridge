#include "pipeline/frame_pipeline.h"

#include "common/output_rate.h"
#include "compose/compositor.h"
#include "director/auto_director.h"
#include "framebus_reader.h"
#include "framebus_writer.h"
#include "keyer/coreml_keyer.h"
#include "keyer/inference_provider.h"
#include "keyer/keyer_chain.h"
#include "keyer/keyer_governor.h"
#include "keyer/matting_backend.h"
#include "keyer/modnet_keyer.h"
#include "pipeline/camera_stall_watch.h"
#include "pipeline/framebus_reader_log_gate.h"
#include "pipeline/compositor_input_selection.h"
#include "pipeline/frame_pipeline_gating.h"
#include "pipeline/guided_mask_refine.h"
#include "pipeline/guided_work_size.h"
#include "pipeline/keyer_cadence.h"
#include "pipeline/retained_mask_selection.h"
#include "pipeline/subject_presence.h"
#if defined(_WIN32)
#include "compose/d3d11_compositor.h"
#include "pipeline/budget_overrun_reporter.h"
#include "pipeline/mask_retention.h"
#include "pipeline/tier_handover.h"
#include "preview/vcam_shm_publisher.h"
#endif
#include "recorder/meeting_recorder.h"
#include "util/frame_fit.h"
#include "util/frame_rotate.h"
#include "util/helper_event_log.h"
#include "util/json_utils.h"
#include "util/win_qos.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstring>
#include <cstdlib>
#include <deque>
#include <iostream>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <utility>
#include <vector>

namespace broadify::meeting {
namespace {

constexpr uint32_t kSlotCount = 3;
constexpr uint32_t kMaxAlphaDilateRadiusPx = 8;
constexpr uint32_t kMaxAlphaFeatherRadiusPx = 3;
// Morphological close (dilate then erode, same radius) run first in
// postprocessing: fills small background pinholes inside the foreground
// silhouette ("holes in the background") without net-growing the outline.
constexpr uint32_t kMaskCloseRadiusPx = 2;
constexpr uint32_t kTemporalProtectionRadiusPx = 10;
constexpr uint8_t kTemporalProtectionAlphaThreshold = 32;
constexpr uint64_t kTemporalAlphaMaxAgeNs = 250000000u;
constexpr double kStaleMaskAgeMs = 140.0;
// Live-snap age gate (Auto mode): a mask older than this snapped onto the
// current frame produces a visible ghost/edge-jitter (field finding: at
// ~96ms async mask age the snap pulses and lags). Above it, compositing the
// mask's own paired frame is stabler; below it the snap still removes motion
// edge-lag as intended.
constexpr double kLiveSnapMaxAgeMs = 40.0;
// Softened low cutoff: 0.12 discarded faint hair/edge alpha before it ever
// reached the compositor. 0.08 keeps more of the soft band (Fix 4).
constexpr float kSmoothstepLow = 0.08f;
constexpr float kSmoothstepHigh = 0.88f;
constexpr float kQuietPreviousWeight = 0.85f;
constexpr float kMotionPreviousWeight = 0.35f;
constexpr float kStalePreviousWeight = 0.12f;
constexpr uint8_t kEdgeStabilizationAlphaLow = 24u;
constexpr uint8_t kEdgeStabilizationAlphaHigh = 220u;
constexpr float kEdgeStabilizationMaxMotion = 0.55f;
constexpr double kEdgeStabilizationFreshAgeMs = 40.0;
constexpr double kEdgeStabilizationFadeOutAgeMs = 75.0;
constexpr float kEdgeStabilizationMinAgeFactor = 0.12f;
constexpr const char *kMeetingBackGraphicsFrameBusName = "bfy-meet-gfx-back";
constexpr const char *kMeetingFrontGraphicsFrameBusName = "bfy-meet-gfx-front";
constexpr double kMetricsWindowMs = 1000.0;
constexpr size_t kMaskAgeWindowSize = 30u;
// Joint bilateral upsampling of coarse segmentation masks: only masks below
// this width get refined (Vision "fast" delivers 256px; "balanced" 512px
// masks are already fine and would double the refinement cost).
constexpr uint32_t kMaskRefineMaxSourceWidthPx = 400u;
constexpr int kMaskRefineRadiusPx = 2;
constexpr float kMaskRefineSpatialSigmaPx = 1.0f;
constexpr float kMaskRefineRangeSigmaLuma = 14.0f;
constexpr auto kIdleSleep = std::chrono::milliseconds(1000);
constexpr auto kStaticPollInterval = std::chrono::milliseconds(100);
constexpr auto kStaticHeartbeatInterval = std::chrono::milliseconds(1000);
// Duty-cycle guard: only when one keyer pass clearly exceeds a camera frame
// interval (1.5x, i.e. the machine sustains at most ~20fps anyway) insert a
// cooldown of this fraction of the pass duration, so weak machines keep ~20%
// idle headroom instead of running at full load. Borderline machines that
// almost keep camera rate must not be penalized.
constexpr double kKeyerCooldownTriggerFactor = 1.5;
constexpr double kKeyerCooldownFraction = 0.25;
constexpr double kKeyerMaxCooldownMs = 50.0;
constexpr double kWarmupRetainedMaskAgeMs = 5000.0;

// Mask-collapse guard: Apple Vision intermittently returns a (near-)empty mask
// under backlight / bad contrast, which would key the whole person out. We
// measure the raw foreground coverage and, if a mask collapses, keep serving
// the last good mask instead of publishing the broken one. The program loop's
// mask-age limit bounds this hold, so a genuinely absent person still falls
// back to the un-keyed camera rather than freezing forever.
constexpr uint8_t kCoverageAlphaThreshold = 64u;   // counts as "foreground"
constexpr double kMinForegroundCoverage = 0.006;   // below = essentially empty
constexpr double kHealthyCoverage = 0.05;          // last mask was a real person
constexpr double kCollapseDropRatio = 0.28;        // sudden drop below this = collapse
// Upper guard (symmetric to the empty-mask guard): a low-confidence frame can
// make Vision emit a near-full-frame foreground mask ("whole background stops
// keying"). Above this coverage the mask is treated as a dropout and the last
// good pair is held instead. Set high so a subject genuinely filling the frame
// is not misclassified. The keyer also resets its temporal state on this event
// so the next frame re-converges.
#if defined(_WIN32)
constexpr double kMaxForegroundCoverage = 0.98;
#else
constexpr double kMaxForegroundCoverage = 0.92;
#endif

// Motion-adaptive temporal EMA: the current frame's weight scales with how much
// the mask changed since the last frame. When the subject is still we lean on
// the previous mask (strong smoothing, kills flicker); when they move we nearly
// pass the current mask through (minimal lag). This removes the trailing latency
// a fixed low weight caused while keeping the anti-flicker/region-restore
// benefit. meanDiff is the mean absolute alpha change (0..255) vs the previous.
constexpr float kEmaWeightStatic = 0.55f;   // still subject -> smooth
constexpr float kEmaWeightMotion = 0.9f;    // moving subject -> low latency
constexpr double kEmaMotionLow = 6.0;       // meanDiff below this = static
constexpr double kEmaMotionHigh = 30.0;     // meanDiff above this = clear motion

// True full-frame temporal EMA: mask = w*current + (1-w)*previous. Unlike the
// edge-gated blend it mixes the whole frame, so it both suppresses flicker and
// restores regions the current frame dropped. Resamples the previous mask
// (nearest) when the quality tier changed its resolution, so smoothing is not
// skipped at tier transitions.
void blendAlphaEma(AlphaMask &mask, const AlphaMask &previous,
                   float staticWeight = kEmaWeightStatic,
                   float motionWeight = kEmaWeightMotion) {
  if (mask.alpha.empty() || previous.alpha.empty() || mask.width == 0u ||
      mask.height == 0u) {
    return;
  }
  const bool sameSize =
      previous.width == mask.width && previous.height == mask.height;
  // Reads the previous mask at the current mask's (x,y), resampling (nearest)
  // when the quality tier changed the resolution.
  const auto prevAt = [&](uint32_t x, uint32_t y) -> int {
    size_t index;
    if (sameSize) {
      index = static_cast<size_t>(y) * mask.width + x;
    } else {
      const uint32_t py = static_cast<uint32_t>(
          (static_cast<uint64_t>(y) * previous.height) / mask.height);
      const uint32_t px = static_cast<uint32_t>(
          (static_cast<uint64_t>(x) * previous.width) / mask.width);
      index = static_cast<size_t>(py) * previous.width + px;
    }
    return index < previous.alpha.size() ? previous.alpha[index] : 0;
  };

  // 1) Motion metric: mean absolute alpha change vs the previous mask.
  double sumDiff = 0.0;
  size_t count = 0;
  for (uint32_t y = 0; y < mask.height; ++y) {
    for (uint32_t x = 0; x < mask.width; ++x) {
      const size_t di = static_cast<size_t>(y) * mask.width + x;
      if (di >= mask.alpha.size()) {
        continue;
      }
      sumDiff += std::abs(static_cast<int>(mask.alpha[di]) - prevAt(x, y));
      ++count;
    }
  }
  const double meanDiff = count > 0 ? sumDiff / static_cast<double>(count) : 0.0;

  // 2) Adaptive current-frame weight: smooth when static, responsive on motion.
  const double t = std::clamp(
      (meanDiff - kEmaMotionLow) / (kEmaMotionHigh - kEmaMotionLow), 0.0, 1.0);
  const float wCur = static_cast<float>(
      staticWeight + t * (motionWeight - staticWeight));
  const float wPrev = 1.0f - wCur;

  // 3) Blend.
  for (uint32_t y = 0; y < mask.height; ++y) {
    for (uint32_t x = 0; x < mask.width; ++x) {
      const size_t di = static_cast<size_t>(y) * mask.width + x;
      if (di >= mask.alpha.size()) {
        continue;
      }
      mask.alpha[di] = static_cast<uint8_t>(
          wCur * mask.alpha[di] + wPrev * prevAt(x, y) + 0.5f);
    }
  }
}

// Fraction of the mask that is confidently foreground (raw, pre-postprocessing).
double computeMaskCoverage(const AlphaMask &mask) {
  if (mask.alpha.empty()) {
    return 0.0;
  }
  size_t foreground = 0u;
  for (const uint8_t a : mask.alpha) {
    if (a >= kCoverageAlphaThreshold) {
      ++foreground;
    }
  }
  return static_cast<double>(foreground) / static_cast<double>(mask.alpha.size());
}

// Empty-subject handling kill-switch (default ON). When enabled, a coverage
// collapse that persists across acceptAfterMs of SUCCESSFUL inference is
// accepted as "the person left the frame": the empty mask is passed through
// flagged as valid so the composited background stays up (Option A). Set
// BROADIFY_MEETING_EMPTY_SUBJECT=0 to restore the previous behavior
// end-to-end (hold/oscillate; compositor falls back to the un-keyed camera).
// Read once, like gpuPipelineEnabled.
bool emptySubjectEnabled() {
  static const bool enabled = [] {
    const char *raw = std::getenv("BROADIFY_MEETING_EMPTY_SUBJECT");
    return raw == nullptr || raw[0] != '0';
  }();
  return enabled;
}

SubjectPresenceConfig subjectPresenceConfigFromEnv() {
  SubjectPresenceConfig config;
  config.enabled = emptySubjectEnabled();
  return config;
}

// Presence tracker for the fused (synchronous) keyer paths. Program-loop
// thread only, like the other fused statics; reset together with the fused
// path state on Windows path transitions.
SubjectPresenceTracker &fusedSubjectPresenceTracker() {
  static SubjectPresenceTracker tracker(subjectPresenceConfigFromEnv());
  return tracker;
}

double steadyNowMs() {
  return std::chrono::duration<double, std::milli>(
             std::chrono::steady_clock::now().time_since_epoch())
      .count();
}

// Mutable temporal state of stabilizeFusedMask, hoisted out of the function
// so keyer path transitions can reset it: as function-locals these survived
// tier transitions, letting the collapse guard compare against - and
// substitute, for up to kMaxFusedCollapseHold frames - a minutes-old mask
// after e.g. a lite->fused step-up. Program-loop thread only, like the other
// fused statics.
struct FusedStabilizerState {
  AlphaMask prevMask;
  double prevCoverage = 0.0;
  int collapseHold = 0;
  int overCoverageHold = 0;
  void reset() {
    prevMask = AlphaMask{};
    prevCoverage = 0.0;
    collapseHold = 0;
    overCoverageHold = 0;
  }
};

FusedStabilizerState &fusedStabilizerState() {
  static FusedStabilizerState state;
  return state;
}

// Temporal stabilization for the fused (mask-age-0) matte, shared by the
// macOS and Windows fused paths (KEY-03 - this used to live only in the
// Windows branch). The collapse guard bridges model dropouts for a bounded
// number of frames ("person briefly gone" stays invisible); the optional
// motion-adaptive EMA smooths per-frame confidence flicker. macOS passes
// applyEma=false so its tuned raw-matte look stays unchanged while still
// gaining the dropout protection. Only called from the program-loop thread.
//
// The hold limits count keyer runs. holdScale (fusedKeyerHoldScale) keeps
// them the same length in time when the keyer runs more than 30 times per
// second.
void stabilizeFusedMask(AlphaMask &fusedMask, bool applyEma, int holdScale) {
  AlphaMask &prevFusedMask = fusedStabilizerState().prevMask;
  double &prevFusedCoverage = fusedStabilizerState().prevCoverage;
  int &fusedCollapseHold = fusedStabilizerState().collapseHold;
  int &fusedOverCoverageHold = fusedStabilizerState().overCoverageHold;
#if defined(_WIN32)
  const int maxFusedCollapseHold = 12 * holdScale;  // ~0.4s at 30fps
  const int maxFusedOverCoverageHold = 12 * holdScale;
#else
  const int maxFusedCollapseHold = 45 * holdScale;  // ~1.5s at 30fps
  const int maxFusedOverCoverageHold = 90 * holdScale;  // ~3s at 30fps
#endif
  const double fusedCoverage = computeMaskCoverage(fusedMask);
  const bool fusedOverCoverage = fusedCoverage > kMaxForegroundCoverage;
#if !defined(_WIN32)
  const uint64_t currentMaskTimestampNs = fusedMask.timestampNs;
  if (fusedOverCoverage && !prevFusedMask.alpha.empty() &&
      fusedOverCoverageHold < maxFusedOverCoverageHold) {
    fusedMask = prevFusedMask;
    fusedMask.timestampNs = currentMaskTimestampNs;
    ++fusedOverCoverageHold;
    return;
  }
#endif
  if (!fusedOverCoverage) {
    fusedOverCoverageHold = 0;
  }
  // Subject-presence tracking (Option A): only ever called on SUCCESSFUL
  // fused inference, so every feed counts towards the empty streak. When the
  // person verifiably left (confirmed over acceptAfterMs), pass the empty
  // matte through flagged as valid instead of the bounded hold expiring into
  // an anchor-less mask (which flapped to the un-keyed camera). Shared with
  // macOS BY DESIGN: the same latent bug exists there - macOS only ever
  // "worked" via residual matte noise keeping the anchor alive.
  const SubjectPresence presence = fusedSubjectPresenceTracker().feed(
      fusedCoverage, /*inferenceSucceeded=*/true, steadyNowMs());
  if (presence == SubjectPresence::ConfirmedEmpty &&
      fusedCoverage < kMinForegroundCoverage) {
    fusedMask.emptyValid = true;
    fusedCollapseHold = 0;
    prevFusedMask = fusedMask;
    prevFusedCoverage = fusedCoverage;
    return;
  }
  const bool fusedCollapsed =
      fusedCoverage < kMinForegroundCoverage ||
      (fusedOverCoverage &&
       fusedOverCoverageHold < maxFusedOverCoverageHold) ||
      (prevFusedCoverage > kHealthyCoverage &&
       fusedCoverage < prevFusedCoverage * kCollapseDropRatio);
  if (fusedCollapsed && !prevFusedMask.alpha.empty() &&
      fusedCollapseHold < maxFusedCollapseHold) {
    fusedMask = prevFusedMask;
    ++fusedCollapseHold;
    return;
  }
  fusedCollapseHold = 0;
  if (applyEma && !prevFusedMask.alpha.empty() &&
      fusedCoverage >= kMinForegroundCoverage &&
      fusedCoverage <= kMaxForegroundCoverage) {
    // Lighter EMA than the async path: the fused matte is age-0, so it needs
    // less smoothing -> less body trail while still killing the per-frame
    // flicker. Env-tunable to dial the flicker/ghost trade-off without a
    // rebuild (higher = crisper/less ghost).
    static const float fusedEmaStatic = [] {
      const char *raw = std::getenv("BROADIFY_MEETING_FUSED_EMA_STATIC");
#if defined(_WIN32)
      return raw != nullptr ? static_cast<float>(std::atof(raw)) : 0.92f;
#else
      return raw != nullptr ? static_cast<float>(std::atof(raw)) : 0.85f;
#endif
    }();
    static const float fusedEmaMotion = [] {
      const char *raw = std::getenv("BROADIFY_MEETING_FUSED_EMA_MOTION");
      return raw != nullptr ? static_cast<float>(std::atof(raw)) : 0.96f;
    }();
    blendAlphaEma(fusedMask, prevFusedMask, fusedEmaStatic, fusedEmaMotion);
  }
  prevFusedMask = fusedMask;
  prevFusedCoverage = fusedCoverage;
}

// Set by the fused keyer blocks in the program loop: true while the fused GPU
// keyer reports fallback (model missing/compile failed/...). While degraded,
// the loop feeds the async worker again so the Vision/async fallback actually
// receives frames - previously the submit guard starved it and a fused
// failure froze the keyer silently (K-03). Program-loop thread only.
bool g_fusedKeyerDegraded = false;

// True while the Windows fused path is bridging a step-down Overlap (the
// fused keyer stays ON AIR while the async worker warms up). Mirrored from
// TierHandover::phase() at the end of the fused section each frame; the async
// telemetry blocks run EARLIER in the loop iteration (and cannot see the
// fused section's static handover), so they read the previous frame's phase
// here and skip their per-frame telemetry writes while it is set — otherwise
// UI polls could sample degradationStage "passthrough"/keyerFps from the
// warming worker while the fused keyer is what actually composites.
// Program-loop thread only, like g_fusedKeyerDegraded.
bool g_fusedStepDownOverlapActive = false;
bool g_fusedKeyerOffReducedActive = false;
#if defined(_WIN32)
struct FusedWarmupThreadHolder {
  std::thread thread;
  ~FusedWarmupThreadHolder() {
    if (thread.joinable()) {
      thread.detach();
    }
  }
};
FusedWarmupThreadHolder g_fusedWarmupThreadHolder;
std::atomic<bool> g_fusedWarmupBusy{false};
std::atomic<int> g_fusedWarmupOutcome{0};
#endif

// Live-frame edge-snap toggle. The keyer publishes a mask paired with the OLD
// frame it was computed on; compositing that old frame is the source of the
// visible latency on motion. When active, the program loop instead composites
// the LIVE camera frame and snaps the (slightly old) mask onto its real edges
// with the guided filter — removing the motion edge-lag. But snapping a STALE
// mask (field finding: ~96ms async age) onto a much newer frame instead
// produces a ghost + per-frame edge jitter ("pulsing"). So the default is now
// age-gated (Auto): snap only while the mask is fresh (<= kLiveSnapMaxAgeMs),
// otherwise composite the mask's own paired frame. Env BROADIFY_MEETING_LIVE_SNAP:
// unset = Auto, "1" = always snap, "0" = never snap. Read once.
enum class LiveSnapMode { Auto, ForceOn, ForceOff };

LiveSnapMode liveSnapMode() {
  static const LiveSnapMode mode = [] {
    const char *raw = std::getenv("BROADIFY_MEETING_LIVE_SNAP");
    if (raw == nullptr || raw[0] == '\0') {
      return LiveSnapMode::Auto;
    }
    if (raw[0] == '1') {
      return LiveSnapMode::ForceOn;
    }
    if (raw[0] == '0') {
      return LiveSnapMode::ForceOff;
    }
    return LiveSnapMode::Auto;
  }();
  return mode;
}

// Whether to snap the mask onto the live frame this frame. ForceOff/ForceOn
// ignore the age; Auto gates on the mask age so a stale mask is never snapped.
bool liveSnapActive(double maskAgeMs) {
  switch (liveSnapMode()) {
    case LiveSnapMode::ForceOff:
      return false;
    case LiveSnapMode::ForceOn:
      return true;
    case LiveSnapMode::Auto:
      break;
  }
  return maskAgeMs <= kLiveSnapMaxAgeMs;
}

// Fused synchronous GPU keyer path (default OFF). When enabled the program loop
// computes the mask on the CURRENT frame via the native CoreML keyer instead of
// consuming the async worker's older mask, driving mask age to zero (kills the
// motion edge-lag). Falls back to the async path on any failure.
bool gpuPipelineEnabled() {
#if defined(__APPLE__)
  static const bool enabled = [] {
    // Default ON: the fused synchronous native-CoreML/GPU keyer is the production
    // path (mask age 0 -> motion edges track exactly). Kill-switch: set
    // BROADIFY_MEETING_GPU_PIPELINE=0 to fall back to the async Vision keyer.
    const char *raw = std::getenv("BROADIFY_MEETING_GPU_PIPELINE");
    return raw == nullptr || raw[0] != '0';
  }();
  return enabled;
#elif defined(_WIN32)
  // Fused synchronous DirectML keyer: key the CURRENT frame every program frame
  // (mask age 0 -> the mask body tracks motion, no edge lag). Default ON -- the
  // Windows production keyer, matching the macOS fused path. Kill-switch:
  // BROADIFY_MEETING_GPU_PIPELINE=0 falls back to the async MODNet worker (older
  // mask, edge lag on motion). The worker self-parks when ON (submit guard
  // below). NOTE: fused locks program fps to inference fps; on a very weak GPU
  // the async path (=0) can be smoother.
  static const bool enabled = [] {
    const char *raw = std::getenv("BROADIFY_MEETING_GPU_PIPELINE");
    return raw == nullptr || raw[0] != '0';
  }();
  return enabled;
#else
  return false;
#endif
}

#if defined(_WIN32)
// Auto-degradation governor kill-switch (default ON). Set
// BROADIFY_MEETING_AUTO_DEGRADE=0 to keep the pre-governor behavior: the fused
// input resolution follows the webapp performance mode and the fused path
// never self-demotes to async/off. Read once, like gpuPipelineEnabled.
bool autoDegradeEnabled() {
  static const bool enabled = [] {
    const char *raw = std::getenv("BROADIFY_MEETING_AUTO_DEGRADE");
    return raw == nullptr || raw[0] != '0';
  }();
  return enabled;
}

// Governor step-down on sustained program-loop budget overrun.
// BROADIFY_MEETING_OVERRUN_STEPDOWN:
// - unset / anything else (default): Measured - step one fused tier down only
//   when the measured-cost projection says the lower tier brings the program
//   frame into budget; otherwise keep the tier and emit
//   keyer_overrun_stepdown_skipped.
// - "always": the pre-2026-10-17 unconditional one-tier step-down.
// - "0": off, a keyer_budget_overrun only logs and never demotes a tier
//   (same '0'-prefix test as the other kill-switches in this file).
// Read once.
enum class OverrunStepDownMode { Off, Measured, Always };

OverrunStepDownMode overrunStepDownMode() {
  static const OverrunStepDownMode mode = [] {
    const char *raw = std::getenv("BROADIFY_MEETING_OVERRUN_STEPDOWN");
    if (raw == nullptr) {
      return OverrunStepDownMode::Measured;
    }
    if (raw[0] == '0') {
      return OverrunStepDownMode::Off;
    }
    return std::string(raw) == "always" ? OverrunStepDownMode::Always
                                        : OverrunStepDownMode::Measured;
  }();
  return mode;
}

// Warm handover on governor tier transitions (default ON). Make-before-break
// between the fused synchronous keyer and the async worker: a step-up warms
// the fused DirectML session on a background thread before the cutover, and a
// step-down keeps the fused keyer on air until the worker publishes its first
// pair. Motivation: the DirectML session build for a new shape costs 0.25s on
// an idle dGPU and up to ~12s on an iGPU under load — with immediate cutover
// that was seconds of un-keyed program output on every tier transition.
// Kill-switch: BROADIFY_MEETING_WARM_HANDOVER=0 restores the immediate
// cutover. Read once, like gpuPipelineEnabled.
bool warmHandoverEnabled() {
  static const bool enabled = [] {
    const char *raw = std::getenv("BROADIFY_MEETING_WARM_HANDOVER");
    return raw == nullptr || raw[0] != '0';
  }();
  return enabled;
}

// Fused-path postprocess parity (default ON): run the same user-facing mask
// postprocess chain the async worker applies (morphological close ->
// smoothstep remap -> edge stabilization -> erode/dilate -> feather), so
// mask_erode_px / mask_dilate_px / mask_feather_px / dynamic_dilation /
// edge_stabilization_* stop being silently ignored on the fused path (they
// were only ever applied inside the worker's postprocessAlpha call - the
// cause of the flickery coarse edges at fused@256). Kill-switch:
// BROADIFY_MEETING_FUSED_POSTPROCESS=0 restores the previous fused output.
// Read once, like gpuPipelineEnabled.
bool fusedPostprocessEnabled() {
  static const bool enabled = [] {
    const char *raw = std::getenv("BROADIFY_MEETING_FUSED_POSTPROCESS");
    return raw == nullptr || raw[0] != '0';
  }();
  return enabled;
}

bool fusedSmootherEmaEnabled() {
  static const bool enabled = [] {
    const char *raw = std::getenv("BROADIFY_MEETING_FUSED_SMOOTHER");
    return raw == nullptr || raw[0] == '\0' || std::string(raw) != "edge";
  }();
  return enabled;
}

void emitKeyerNotReadyEvent(const char *reason) {
  static std::string lastReason;
  const std::string current = reason == nullptr ? std::string() : std::string(reason);
  if (current == lastReason) {
    return;
  }
  lastReason = current;
  emitHelperEvent("{\"type\":\"keyer_not_ready\",\"reason\":\"" +
                  jsonEscape(current) + "\"}");
}

// fused and fused_cadence are the SAME active path for transition-reset
// purposes (the cadence merely skips inferences within the fused path).
std::string canonicalKeyerPathLabel(const std::string &label) {
  return label == "fused_cadence" ? std::string("fused") : label;
}

#if defined(_WIN32)
const char *governorTierLabel(GovernorTier tier) {
  switch (tier) {
    case GovernorTier::Full512:
      return "full512";
    case GovernorTier::Balanced320:
      return "balanced320";
    case GovernorTier::Performance256:
      return "performance256";
    case GovernorTier::Lite256:
      return "lite256";
    case GovernorTier::Off:
      return "off";
  }
  return "unknown";
}
#endif

// BROADIFY_MEETING_KEYER_CADENCE: unset/"auto" -> auto-derive the fused
// inference interval N from the smoothed inference cost; "0" -> cadence inert
// (infer every frame); integer N >= 1 -> pin N (1 = every frame).
struct FusedCadenceEnv {
  bool enabled = true;
  int pinnedN = 0;
};

FusedCadenceEnv fusedCadenceEnv() {
  static const FusedCadenceEnv parsed = [] {
    FusedCadenceEnv env;
    const char *raw = std::getenv("BROADIFY_MEETING_KEYER_CADENCE");
    if (raw == nullptr || raw[0] == '\0' || std::string(raw) == "auto") {
      return env;
    }
    const int value = std::atoi(raw);
    if (value <= 0) {
      env.enabled = false;
      return env;
    }
    env.pinnedN = std::min(value, 30);
    return env;
  }();
  return parsed;
}

// BROADIFY_MEETING_KEYER_MAX_INFERENCE_MS: testing override for the governor's
// step-down threshold (replaces stepDownFactor * frame budget when > 0).
double keyerMaxInferenceOverrideMs() {
  static const double value = [] {
    const char *raw = std::getenv("BROADIFY_MEETING_KEYER_MAX_INFERENCE_MS");
    return raw != nullptr ? std::atof(raw) : 0.0;
  }();
  return value;
}

// Same validation as readKeyerPerformanceOverride in keyer_chain.cpp: the
// validated BROADIFY_MEETING_KEYER_PERFORMANCE pin (empty when unset or
// invalid). When the resolution is pinned via env for A/B testing, the fused
// path runs at the pinned mode and the governor must not fight it (it keeps
// sampling, but stops driving performanceMode). Read once.
const std::string &fusedKeyerPerformancePin() {
  static const std::string pin = [] {
    const char *raw = std::getenv("BROADIFY_MEETING_KEYER_PERFORMANCE");
    if (raw == nullptr) {
      return std::string();
    }
    const std::string v(raw);
    return (v == "high_quality" || v == "balanced" || v == "performance")
               ? v
               : std::string();
  }();
  return pin;
}

bool fusedKeyerPerformanceOverrideActive() {
  return !fusedKeyerPerformancePin().empty();
}

bool fusedPipelineDepthEnabled() {
  static const bool enabled = [] {
    const char *raw = std::getenv("BROADIFY_MEETING_FUSED_PIPELINE_DEPTH");
    return raw == nullptr || raw[0] != '0';
  }();
  return enabled;
}

KeyerGovernorConfig makeFusedGovernorConfig(uint32_t fps) {
  KeyerGovernorConfig config;
  config.frameBudgetMs = 1000.0 / static_cast<double>(fps == 0u ? 30u : fps);
  config.stepDownOverrideMs = keyerMaxInferenceOverrideMs();
  config.tierFirstPolicy = true;
  // Warm handover: defer the Lite256 -> Performance256 step-up until the
  // background session warmup succeeded (make-before-break). With the
  // kill-switch off this stays the historical immediate step-up.
  config.deferLiteStepUp = warmHandoverEnabled();
  // BROADIFY_MEETING_OVERRUN_STEPDOWN=always is the full rollback: area cost
  // ratios everywhere and no program-frame step-up guard (pre-2026-10-17).
  config.measuredCostPolicy =
      overrunStepDownMode() != OverrunStepDownMode::Always;
  return config;
}

FusedCadenceConfig makeFusedCadenceConfig(uint32_t fps) {
  FusedCadenceConfig config;
  config.frameBudgetMs = 1000.0 / static_cast<double>(fps == 0u ? 30u : fps);
  const FusedCadenceEnv env = fusedCadenceEnv();
  config.enabled = env.enabled;
  config.pinnedN = env.pinnedN;
  return config;
}
#endif  // _WIN32

// Edge-live mode (default OFF = the proven path). When ON, MODNet's edge cleanup
// moves OUT of the keyer worker (where the joint-bilateral refine ages the mask)
// INTO the program loop's live-frame snap: the mask publishes fresher (less
// latency) and the edge is aligned+sharpened against the CURRENT frame (better on
// motion). Opt in with BROADIFY_MEETING_EDGE_LIVE=1 to A/B without ever leaving
// the known-good default.
bool edgeLiveEnabled() {
  static const bool enabled = [] {
    const char *raw = std::getenv("BROADIFY_MEETING_EDGE_LIVE");
    return raw != nullptr && raw[0] == '1';
  }();
  return enabled;
}

bool asyncPreTemporalBlendEnabled() {
#if defined(_WIN32)
  return false;
#else
  return true;
#endif
}

// Half-width of the alpha band (around 0.5) that gets stretched to a crisp
// transition by sharpenAlphaEdge. Smaller = harder edge. Overridable for tuning.
double edgeSharpenHalfWidth() {
  static const double w = [] {
    const char *raw = std::getenv("BROADIFY_MEETING_EDGE_SHARPEN");
    if (raw == nullptr || raw[0] == '\0') return 0.30;
    const double v = std::atof(raw);
    return (v > 0.02 && v <= 0.5) ? v : 0.30;
  }();
  return w;
}

// Tighten the soft edge the guided filter leaves: stretch the mid-alpha band
// around 0.5 into a crisp smoothstep transition. This kills the background bleed
// of a purely-aligned soft edge without moving the boundary the snap locked onto
// the live frame.
void sharpenAlphaEdge(AlphaMask &mask) {
  if (mask.alpha.empty()) {
    return;
  }
  const float halfWidth = static_cast<float>(edgeSharpenHalfWidth());
  const float invSpan = 1.0f / (2.0f * halfWidth);
  for (uint8_t &alpha : mask.alpha) {
    const float centered = (static_cast<float>(alpha) / 255.0f - 0.5f) * invSpan + 0.5f;
    const float t = std::clamp(centered, 0.0f, 1.0f);
    alpha = static_cast<uint8_t>(t * t * (3.0f - 2.0f * t) * 255.0f + 0.5f);
  }
}

struct PairedKeyerFrame {
  VideoFrame frame;
  AlphaMask mask;
  uint64_t publishedAtNs = 0u;
  // GPU/runtime session cost of the pass that produced this mask, captured at
  // publish time under the worker mutex. Governor samples read THIS instead of
  // total inferenceMs; CPU tensor/postprocess work must not drive tiering.
  // Program-loop overhead is tracked separately and shrinks the budget
  // threshold; it is never fed into addSample().
  // <= 0 means unknown (no sample is fed).
  double sessionRunMs = -1.0;
};

struct KeyerRuntimeStats {
  double keyerFps = -1.0;
  double droppedFramesPerSec = -1.0;
  uint64_t droppedFramesTotal = 0;
  uint64_t skippedFramesTotal = 0;
};

struct PipelineRuntimeState {
  bool cameraRunning = false;
  // MeetingState::cameraWanted.
  bool cameraWanted = false;
  bool screenRunning = false;
  bool keyerEnabled = false;
  bool framebusRunning = false;
  int previewClients = 0;
  // WebRTC program stream viewers (part of previewClients): they get the
  // preview heartbeat, MJPEG-only consumers do not.
  int programStreamClients = 0;
  int vcamClients = 0;
  int vcamTcpClients = 0;
  int vcamShmReaders = 0;
  bool vcamRawRunning = false;
  std::string vcamTransport = "tcp";
  bool programDirty = false;
  bool graphicsDirty = false;
  uint64_t programRevision = 0;
  // The PiP camera (MeetingState::pipCameraStableKey / pipCameraIndex); an
  // invalid reference while PiP is off.
  CameraRef pipCamera;
  // MeetingState::cameraStallGraceUntil.
  std::chrono::steady_clock::time_point cameraStallGraceUntil{};
  bool autoDirectorEnabled = false;
  float autoDirectorThreshold = 0.02f;
  // Clockwise rotation (degrees) of each camera, copied once per tick: by
  // stable key (MeetingState::cameraRotations) for a camera the backend
  // names by its device, by list index (MeetingState::cameraRotationByIndex)
  // for one it does not.
  std::map<std::string, uint32_t> cameraRotations;
  std::map<int, uint32_t> cameraRotationByIndex;
  std::string mode = "idle";
};

// Rotation of `camera` for this tick: by its device where the reference
// names one (the rotation stays with the camera when the list changes its
// order), else by its list index.
CameraRotation runtimeCameraRotation(const PipelineRuntimeState &runtime,
                                     const CameraRef &camera) {
  if (camera.stableKey.empty()) {
    return cameraRotationForIndex(runtime.cameraRotationByIndex, camera.cameraIndex);
  }
  const auto stored = runtime.cameraRotations.find(camera.stableKey);
  if (stored == runtime.cameraRotations.end()) {
    return CameraRotation::None;
  }
  return cameraRotationFromDegrees(stored->second).value_or(CameraRotation::None);
}

bool hasActiveOutputConsumer(const PipelineRuntimeState &runtime) {
  return runtime.framebusRunning || runtime.previewClients > 0 ||
      runtime.vcamClients > 0 ||
      (runtime.vcamRawRunning && runtime.vcamTransport == "shm");
}

using FramebusWriterPtr =
    std::unique_ptr<framebus_writer_t, decltype(&framebus_writer_close)>;

// The program FrameBus segment exists only while its output is on
// (output.framebus.start): opened at the first tick with the output on,
// closed at the first tick with it off. A failed open is reported as a
// helper error event and switches the output off again, so the next
// output.framebus.start tries anew; the picture loop keeps running (audit
// CTRL-V8, PIPE-11).
void followFramebusOutput(FramebusWriterPtr &writer,
                          PipelineRuntimeState &runtime,
                          MeetingState &state,
                          const Options &options) {
  if (!runtime.framebusRunning) {
    writer.reset();
    return;
  }
  if (writer) {
    return;
  }
  writer.reset(framebus_writer_open(options.framebusName.c_str(),
                                    options.width, options.height,
                                    options.fps, kSlotCount));
  if (writer) {
    return;
  }
  runtime.framebusRunning = false;
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    state.framebusRunning = false;
  }
  emitHelperEvent(
      "{\"type\":\"error\",\"code\":\"framebus_open_failed\","
      "\"message\":\"Could not create FrameBus segment.\"}");
}

bool isGraphicsOutputActive(const CompositorSnapshot &snapshot) {
  return snapshot.graphics.enabled ||
      !snapshot.graphics.graphicId.empty() ||
      !snapshot.graphics.templateName.empty() ||
      !snapshot.graphics.source.empty();
}

std::string determinePipelineMode(const PipelineRuntimeState &runtime,
                                  const CompositorSnapshot &snapshot) {
  if (runtime.cameraRunning) {
    return runtime.keyerEnabled ? "keyer_live" : "live";
  }
  if (runtime.screenRunning) {
    return "live";
  }
  if (isGraphicsOutputActive(snapshot)) {
    return "live";
  }
  if (hasActiveOutputConsumer(runtime)) {
    return "static_output";
  }
  return "idle";
}

// Every open camera as the stall watch sees it on this tick, with its capture
// session where the backend reports one (the startup grace). A backend
// without per-camera status (Windows, stub) gives only the program camera, by
// the newest frame the loop read from it and without a session; so does a
// program camera whose session a reopen job has closed (macOS).
// `reportsStreams`: the backend reported at least one stream of its own.
std::vector<CameraStallStream> openCameraStallStreams(const CameraSource &camera,
                                                      const CameraRef &pipCamera,
                                                      uint64_t programFrameNs,
                                                      bool &reportsStreams) {
  // Roles by device where the backend names it, else by list index
  // (sameCamera).
  const CameraRef programCamera = camera.programCamera();
  const int programIndex = programCamera.cameraIndex;
  std::vector<CameraStallStream> streams;
  bool programListed = false;
  reportsStreams = false;
  for (const CameraStreamStatus &status : camera.openCameraStatus()) {
    reportsStreams = true;
    if (status.pending) {
      continue;  // Opening beside the committed cameras, not drawn yet.
    }
    const CameraRef open{status.stableKey, status.cameraIndex};
    CameraStallStream stream;
    stream.stableKey = status.stableKey;
    stream.cameraIndex = status.cameraIndex;
    stream.role = sameCamera(open, programCamera) ? CameraStallRole::Program
                  : sameCamera(open, pipCamera)   ? CameraStallRole::Pip
                                                  : CameraStallRole::Standby;
    stream.latestFrameNs = status.latestFrameNs;
    stream.sessionId = status.sessionId;
    stream.sessionStartedAt = status.sessionStartedAt;
    programListed = programListed || stream.role == CameraStallRole::Program;
    streams.push_back(std::move(stream));
  }
  if (!programListed && programIndex >= 0) {
    CameraStallStream program;
    program.stableKey = programCamera.stableKey;
    program.cameraIndex = programIndex;
    program.role = CameraStallRole::Program;
    program.latestFrameNs = programFrameNs;
    streams.push_back(std::move(program));
  }
  return streams;
}

// Whether the PiP camera has no capture session and none is on its way: only
// a backend that reports its streams by device can say so (macOS, the test
// camera; `reportsStreams`); for any other the PiP camera counts as open.
bool pipCameraClosed(const CameraRef &pipCamera, bool reportsStreams,
                     const std::vector<CameraStallStream> &streams,
                     const std::vector<std::string> &pendingOpens) {
  if (pipCamera.stableKey.empty() || !reportsStreams) {
    return false;
  }
  const bool open = std::any_of(streams.begin(), streams.end(),
                                [&pipCamera](const CameraStallStream &stream) {
                                  return stream.stableKey == pipCamera.stableKey;
                                });
  const bool pending = std::find(pendingOpens.begin(), pendingOpens.end(),
                                 pipCamera.stableKey) != pendingOpens.end();
  return !open && !pending;
}

// The events of one camera's stall step and, where it is due, its reopen.
// The program camera keeps the event lines it always had; a PiP or standby
// camera names its index and role. `recovery` says whether the loop will
// reopen it (the switch --stall-recovery), so the bridge promises a recovery
// only when one comes.
void reportCameraStall(const CameraStallReport &report, CameraSource &camera,
                       MeetingState &state, const Options &options) {
  const std::string which =
      report.role == CameraStallRole::Program
          ? std::string()
          : ",\"camera_index\":" + std::to_string(report.cameraIndex) + ",\"role\":\"" +
                cameraStallRoleName(report.role) + "\"";
  if (report.step.recovered) {
    emitHelperEvent("{\"type\":\"camera_recovered\"" + which + "}");
  }
  if (report.step.stalled) {
    emitHelperEvent("{\"type\":\"camera_stalled\"" + which + ",\"age_ms\":" +
                    std::to_string(report.withoutFrameMs) + ",\"recovery\":" +
                    (options.stallRecovery ? "true" : "false") + "}");
  }
  if (!report.step.reopenDue) {
    return;
  }
  emitHelperEvent("{\"type\":\"camera_stalled\",\"event\":\"reopen\"" + which +
                  ",\"reopen_count_lifetime\":" + std::to_string(report.reopens) + "}");
  // The size the program camera was last opened with (its capture plan), the
  // landscape canvas equivalent before that.
  CaptureRequestSize size = captureRequestSize(options);
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    if (state.programCameraPlanned) {
      size.width = state.programCameraPlan.width;
      size.height = state.programCameraPlan.height;
    }
  }
  // Windows: the backend's capture-management reopen of the program camera
  // (recoverCamera's default, by its list index); macOS: a reopen job for
  // this camera by device id (camera_reopen_policy.h).
  camera.recoverCameraDevice(CameraRef{report.stableKey, report.cameraIndex}, size.width,
                             size.height, options.fps);
}

class RateMeter {
 public:
  void tick(const std::chrono::steady_clock::time_point now) {
    if (windowStart_ == std::chrono::steady_clock::time_point{}) {
      windowStart_ = now;
    }
    ++currentCount_;
    update(now);
  }

  double value(const std::chrono::steady_clock::time_point now) {
    update(now);
    return currentValue_;
  }

 private:
  void update(const std::chrono::steady_clock::time_point now) {
    if (windowStart_ == std::chrono::steady_clock::time_point{}) {
      return;
    }
    const double elapsedMs = std::chrono::duration<double, std::milli>(now - windowStart_).count();
    if (elapsedMs < kMetricsWindowMs) {
      return;
    }
    currentValue_ = static_cast<double>(currentCount_) * 1000.0 / std::max(1.0, elapsedMs);
    currentCount_ = 0u;
    windowStart_ = now;
  }

  std::chrono::steady_clock::time_point windowStart_{};
  uint64_t currentCount_ = 0u;
  double currentValue_ = -1.0;
};

class RollingAverage {
 public:
  void add(double value) {
    if (value < 0.0) {
      return;
    }
    samples_.push_back(value);
    sum_ += value;
    while (samples_.size() > kMaskAgeWindowSize) {
      sum_ -= samples_.front();
      samples_.pop_front();
    }
  }

  double value() const {
    if (samples_.empty()) {
      return -1.0;
    }
    return sum_ / static_cast<double>(samples_.size());
  }

  void clear() {
    samples_.clear();
    sum_ = 0.0;
  }

 private:
  std::deque<double> samples_;
  double sum_ = 0.0;
};

double elapsedMs(std::chrono::steady_clock::time_point start,
                 std::chrono::steady_clock::time_point end) {
  return std::chrono::duration<double, std::milli>(end - start).count();
}

float clamp01(float value) {
  return std::clamp(value, 0.0f, 1.0f);
}

float lerp(float start, float end, float amount) {
  return start + (end - start) * amount;
}

float smoothstep(float edge0, float edge1, float value) {
  const float t = clamp01((value - edge0) / (edge1 - edge0));
  return t * t * (3.0f - 2.0f * t);
}

const std::array<uint8_t, 256> &smoothstepAlphaLut() {
  static const std::array<uint8_t, 256> lut = [] {
    std::array<uint8_t, 256> table{};
    for (size_t index = 0; index < table.size(); ++index) {
      const float normalizedAlpha = static_cast<float>(index) / 255.0f;
      table[index] =
          static_cast<uint8_t>(std::round(smoothstep(kSmoothstepLow, kSmoothstepHigh, normalizedAlpha) * 255.0f));
    }
    return table;
  }();
  return lut;
}

void remapAlphaSmoothstep(AlphaMask &mask) {
  if (mask.alpha.empty()) {
    return;
  }

  const std::array<uint8_t, 256> &lut = smoothstepAlphaLut();
  for (uint8_t &alpha : mask.alpha) {
    alpha = lut[alpha];
  }
}

constexpr int kMaskRefineTapCount = 2 * kMaskRefineRadiusPx + 1;

const std::array<uint16_t, 256> &maskRefineRangeLut() {
  static const std::array<uint16_t, 256> lut = [] {
    std::array<uint16_t, 256> table{};
    for (size_t diff = 0; diff < table.size(); ++diff) {
      const float weight = std::exp(
          -static_cast<float>(diff * diff) /
          (2.0f * kMaskRefineRangeSigmaLuma * kMaskRefineRangeSigmaLuma));
      table[diff] = static_cast<uint16_t>(std::round(weight * 64.0f));
    }
    return table;
  }();
  return lut;
}

// Spatial weights per output-pixel parity: with 2x upsampling, even/odd output
// pixels sit a quarter source pixel left/right (up/down) of their base tap.
const std::array<std::array<uint16_t, kMaskRefineTapCount>, 2> &maskRefineSpatialLut() {
  static const std::array<std::array<uint16_t, kMaskRefineTapCount>, 2> lut = [] {
    std::array<std::array<uint16_t, kMaskRefineTapCount>, 2> table{};
    for (int parity = 0; parity < 2; ++parity) {
      const float offset = parity == 0 ? -0.25f : 0.25f;
      for (int tap = 0; tap < kMaskRefineTapCount; ++tap) {
        const float distance = static_cast<float>(tap - kMaskRefineRadiusPx) - offset;
        const float weight = std::exp(
            -(distance * distance) /
            (2.0f * kMaskRefineSpatialSigmaPx * kMaskRefineSpatialSigmaPx));
        table[parity][tap] = static_cast<uint16_t>(std::round(weight * 64.0f));
      }
    }
    return table;
  }();
  return lut;
}

// Edge-guided smoothing at mask resolution for mid-size masks (Vision
// "balanced"): same joint-bilateral kernel as the 2x upsampling path, but
// without scaling - the mask snaps to real image contours and flickers less.
void smoothAlphaMaskEdgesGuided(AlphaMask &mask, const VideoFrame &frame) {
  const uint32_t width = mask.width;
  const uint32_t height = mask.height;
  std::vector<uint8_t> luma(static_cast<size_t>(width) * height);
  for (uint32_t y = 0; y < height; ++y) {
    const uint32_t frameY = std::min<uint32_t>(
        frame.height - 1u,
        static_cast<uint32_t>(((2ull * y + 1ull) * frame.height) / (2ull * height)));
    const size_t frameRowOffset = static_cast<size_t>(frameY) * frame.width;
    const size_t lumaRowOffset = static_cast<size_t>(y) * width;
    for (uint32_t x = 0; x < width; ++x) {
      const uint32_t frameX = std::min<uint32_t>(
          frame.width - 1u,
          static_cast<uint32_t>(((2ull * x + 1ull) * frame.width) / (2ull * width)));
      const size_t pixelOffset = (frameRowOffset + frameX) * 4u;
      luma[lumaRowOffset + x] = static_cast<uint8_t>(
          (77u * frame.rgba[pixelOffset] +
           150u * frame.rgba[pixelOffset + 1u] +
           29u * frame.rgba[pixelOffset + 2u]) >> 8u);
    }
  }

  static const uint16_t kCenteredSpatial[kMaskRefineTapCount] = {9, 39, 64, 39, 9};
  const std::array<uint16_t, 256> &rangeLut = maskRefineRangeLut();
  std::vector<uint8_t> smoothed(mask.alpha.size());
  for (uint32_t y = 0; y < height; ++y) {
    const uint8_t *guideRow = luma.data() + static_cast<size_t>(y) * width;
    uint8_t *outputRow = smoothed.data() + static_cast<size_t>(y) * width;
    for (uint32_t x = 0; x < width; ++x) {
      const uint8_t guide = guideRow[x];
      uint32_t weightedAlpha = 0u;
      uint32_t weightSum = 0u;
      for (int tapY = 0; tapY < kMaskRefineTapCount; ++tapY) {
        const int sampleY = std::clamp(static_cast<int>(y) + tapY - kMaskRefineRadiusPx, 0, static_cast<int>(height) - 1);
        const size_t rowOffset = static_cast<size_t>(sampleY) * width;
        const uint32_t wy = kCenteredSpatial[tapY];
        for (int tapX = 0; tapX < kMaskRefineTapCount; ++tapX) {
          const int sampleX = std::clamp(static_cast<int>(x) + tapX - kMaskRefineRadiusPx, 0, static_cast<int>(width) - 1);
          const size_t sampleOffset = rowOffset + static_cast<size_t>(sampleX);
          const uint32_t lumaDiff = static_cast<uint32_t>(
              std::abs(static_cast<int>(luma[sampleOffset]) - static_cast<int>(guide)));
          const uint32_t weight = wy * kCenteredSpatial[tapX] * rangeLut[lumaDiff];
          weightedAlpha += weight * mask.alpha[sampleOffset];
          weightSum += weight;
        }
      }
      outputRow[x] = weightSum > 0u
          ? static_cast<uint8_t>((weightedAlpha + weightSum / 2u) / weightSum)
          : mask.alpha[static_cast<size_t>(y) * width + x];
    }
  }
  mask.alpha = std::move(smoothed);
}

// The 2x joint-bilateral upsample quadruples the pixel count of every
// downstream postprocess pass (close/erode/feather/temporal). The compositor
// samples the mask bilinearly at any resolution, so by default small masks
// keep their native size and get the edge-guided smoothing instead. Opt back
// into the old upscale path with BROADIFY_MEETING_MASK_UPSCALE_2X=1.
bool maskUpscale2xEnabled() {
  static const bool enabled = [] {
    const char *raw = std::getenv("BROADIFY_MEETING_MASK_UPSCALE_2X");
    return raw != nullptr && raw[0] == '1';
  }();
  return enabled;
}

// Joint bilateral 2x upsampling: coarse masks (e.g. Vision "fast", 256x192)
// are refined along the luminance edges of the camera frame before
// postprocessing, so cheap masks produce smooth, image-aligned edges instead
// of the blocky gradients a plain bilinear upscale would give.
void refineAlphaMaskEdges(AlphaMask &mask, const VideoFrame &frame) {
  if (mask.alpha.empty() || mask.width == 0u || mask.height == 0u ||
      frame.rgba.empty() || frame.width == 0u || frame.height == 0u) {
    return;
  }
  if (mask.width >= kMaskRefineMaxSourceWidthPx) {
    // Mid-size (balanced) masks: edge-guided smoothing without upscaling.
    if (mask.width < 640u) {
      smoothAlphaMaskEdgesGuided(mask, frame);
    }
    return;
  }
  if (!maskUpscale2xEnabled()) {
    smoothAlphaMaskEdgesGuided(mask, frame);
    return;
  }

  const uint32_t refinedWidth = mask.width * 2u;
  const uint32_t refinedHeight = mask.height * 2u;

  // Guide luma at refined resolution; the mask spans the full frame, so
  // sample the camera frame at matching normalized positions.
  std::vector<uint8_t> lumaHigh(static_cast<size_t>(refinedWidth) * refinedHeight);
  for (uint32_t y = 0; y < refinedHeight; ++y) {
    const uint32_t frameY = std::min<uint32_t>(
        frame.height - 1u,
        static_cast<uint32_t>(((2ull * y + 1ull) * frame.height) / (2ull * refinedHeight)));
    const size_t frameRowOffset = static_cast<size_t>(frameY) * frame.width;
    const size_t lumaRowOffset = static_cast<size_t>(y) * refinedWidth;
    for (uint32_t x = 0; x < refinedWidth; ++x) {
      const uint32_t frameX = std::min<uint32_t>(
          frame.width - 1u,
          static_cast<uint32_t>(((2ull * x + 1ull) * frame.width) / (2ull * refinedWidth)));
      const size_t pixelOffset = (frameRowOffset + frameX) * 4u;
      lumaHigh[lumaRowOffset + x] = static_cast<uint8_t>(
          (77u * frame.rgba[pixelOffset] +
           150u * frame.rgba[pixelOffset + 1u] +
           29u * frame.rgba[pixelOffset + 2u]) >> 8u);
    }
  }

  // Guide luma at mask resolution (2x2 box of the refined guide).
  std::vector<uint8_t> lumaLow(static_cast<size_t>(mask.width) * mask.height);
  for (uint32_t y = 0; y < mask.height; ++y) {
    const size_t rowTop = static_cast<size_t>(y) * 2u * refinedWidth;
    const size_t rowBottom = rowTop + refinedWidth;
    for (uint32_t x = 0; x < mask.width; ++x) {
      const size_t left = static_cast<size_t>(x) * 2u;
      const uint32_t sum =
          static_cast<uint32_t>(lumaHigh[rowTop + left]) + lumaHigh[rowTop + left + 1u] +
          lumaHigh[rowBottom + left] + lumaHigh[rowBottom + left + 1u];
      lumaLow[static_cast<size_t>(y) * mask.width + x] = static_cast<uint8_t>(sum / 4u);
    }
  }

  const std::array<uint16_t, 256> &rangeLut = maskRefineRangeLut();
  const auto &spatialLut = maskRefineSpatialLut();
  std::vector<uint8_t> refinedAlpha(lumaHigh.size());
  for (uint32_t oy = 0; oy < refinedHeight; ++oy) {
    const int baseY = static_cast<int>(oy >> 1u);
    const std::array<uint16_t, kMaskRefineTapCount> &spatialY = spatialLut[oy & 1u];
    const uint8_t *guideRow = lumaHigh.data() + static_cast<size_t>(oy) * refinedWidth;
    uint8_t *outputRow = refinedAlpha.data() + static_cast<size_t>(oy) * refinedWidth;
    for (uint32_t ox = 0; ox < refinedWidth; ++ox) {
      const int baseX = static_cast<int>(ox >> 1u);
      const std::array<uint16_t, kMaskRefineTapCount> &spatialX = spatialLut[ox & 1u];
      const uint8_t guideLuma = guideRow[ox];
      uint32_t weightedAlpha = 0u;
      uint32_t weightSum = 0u;
      for (int tapY = 0; tapY < kMaskRefineTapCount; ++tapY) {
        const int sampleY = std::clamp(baseY + tapY - kMaskRefineRadiusPx, 0, static_cast<int>(mask.height) - 1);
        const size_t sampleRowOffset = static_cast<size_t>(sampleY) * mask.width;
        const uint32_t spatialWeightY = spatialY[tapY];
        for (int tapX = 0; tapX < kMaskRefineTapCount; ++tapX) {
          const int sampleX = std::clamp(baseX + tapX - kMaskRefineRadiusPx, 0, static_cast<int>(mask.width) - 1);
          const size_t sampleOffset = sampleRowOffset + static_cast<size_t>(sampleX);
          const uint32_t lumaDiff = static_cast<uint32_t>(
              std::abs(static_cast<int>(lumaLow[sampleOffset]) - static_cast<int>(guideLuma)));
          const uint32_t weight = spatialWeightY * spatialX[tapX] * rangeLut[lumaDiff];
          weightedAlpha += weight * mask.alpha[sampleOffset];
          weightSum += weight;
        }
      }
      outputRow[ox] = weightSum > 0u
          ? static_cast<uint8_t>((weightedAlpha + weightSum / 2u) / weightSum)
          : mask.alpha[static_cast<size_t>(baseY) * mask.width + static_cast<size_t>(baseX)];
    }
  }

  mask.width = refinedWidth;
  mask.height = refinedHeight;
  mask.alpha = std::move(refinedAlpha);
}

struct WedgeEntry {
  size_t index = 0u;
  uint8_t value = 0u;
};

// Sliding-window extremum (monotonic wedge): for every position the min or
// max over the clamped window [i - radius, i + radius] in amortized O(1) per
// pixel, independent of the radius. Results match a brute-force clamped
// window scan exactly.
void slidingExtremaLine(const uint8_t *source,
                        uint8_t *destination,
                        size_t count,
                        size_t stride,
                        size_t radius,
                        bool takeMax,
                        std::vector<WedgeEntry> &wedge) {
  if (count == 0u) {
    return;
  }

  wedge.clear();
  size_t head = 0u;
  size_t next = 0u;
  const auto push = [&](size_t index) {
    const uint8_t candidate = source[index * stride];
    while (wedge.size() > head &&
           (takeMax ? wedge.back().value <= candidate : wedge.back().value >= candidate)) {
      wedge.pop_back();
    }
    wedge.push_back(WedgeEntry{index, candidate});
  };

  for (size_t index = 0; index < count; ++index) {
    const size_t upper = std::min(count - 1u, index + radius);
    while (next <= upper) {
      push(next);
      ++next;
    }
    const size_t lower = index > radius ? index - radius : 0u;
    while (wedge[head].index < lower) {
      ++head;
    }
    destination[index * stride] = wedge[head].value;
  }
}

void slidingExtrema2d(const std::vector<uint8_t> &source,
                      std::vector<uint8_t> &destination,
                      uint32_t width,
                      uint32_t height,
                      uint32_t radius,
                      bool takeMax) {
  // Reused across the several morphology passes per frame; sized to the source
  // and fully overwritten each call (every row/column is written), so it never
  // heap-allocates after the first frame. Single-threaded keyer post-process;
  // thread_local keeps it correct if ever driven from another thread.
  static thread_local std::vector<uint8_t> horizontal;
  horizontal.resize(source.size());
  std::vector<WedgeEntry> wedge;
  wedge.reserve(static_cast<size_t>(radius) * 2u + 2u);
  for (uint32_t y = 0; y < height; ++y) {
    const size_t rowOffset = static_cast<size_t>(y) * width;
    slidingExtremaLine(source.data() + rowOffset, horizontal.data() + rowOffset, width, 1u, radius, takeMax, wedge);
  }
  destination.resize(source.size());
  for (uint32_t x = 0; x < width; ++x) {
    slidingExtremaLine(horizontal.data() + x, destination.data() + x, height, width, radius, takeMax, wedge);
  }
}

void dilateAlpha(AlphaMask &mask, uint32_t radius) {
  if (mask.alpha.empty() || mask.width == 0u || mask.height == 0u || radius == 0u) {
    return;
  }

  // Swap the computed result into mask.alpha and keep the old buffer as reusable
  // scratch — no per-frame allocation, no copy.
  static thread_local std::vector<uint8_t> dilatedAlpha;
  slidingExtrema2d(mask.alpha, dilatedAlpha, mask.width, mask.height, radius, true);
  std::swap(mask.alpha, dilatedAlpha);
}

std::vector<uint8_t> erodedAlphaForRadius(const AlphaMask &mask, uint32_t radius) {
  std::vector<uint8_t> erodedAlpha;
  slidingExtrema2d(mask.alpha, erodedAlpha, mask.width, mask.height, radius, false);
  return erodedAlpha;
}

void erodeAlpha(AlphaMask &mask, double radius) {
  if (mask.alpha.empty() || mask.width == 0u || mask.height == 0u || radius <= 0.0) {
    return;
  }

  const double clampedRadius = std::clamp(radius, 0.0, 3.0);
  const uint32_t lowerRadius = static_cast<uint32_t>(std::floor(clampedRadius));
  const uint32_t upperRadius = static_cast<uint32_t>(std::ceil(clampedRadius));
  const double upperWeight = clampedRadius - static_cast<double>(lowerRadius);

  if (upperRadius == 0u) {
    return;
  }

  // Only copy the untouched alpha when the lower radius is a no-op; otherwise the
  // eroded result is the buffer we need, and copying mask.alpha first was waste.
  std::vector<uint8_t> lowerAlpha = lowerRadius == 0u ? mask.alpha : erodedAlphaForRadius(mask, lowerRadius);
  if (upperWeight <= 0.0 || lowerRadius == upperRadius) {
    mask.alpha = std::move(lowerAlpha);
    return;
  }

  const std::vector<uint8_t> upperAlpha = erodedAlphaForRadius(mask, upperRadius);
  const double lowerWeight = 1.0 - upperWeight;
  for (size_t index = 0; index < mask.alpha.size(); ++index) {
    const double blendedAlpha =
        static_cast<double>(lowerAlpha[index]) * lowerWeight + static_cast<double>(upperAlpha[index]) * upperWeight;
    mask.alpha[index] = static_cast<uint8_t>(std::round(std::clamp(blendedAlpha, 0.0, 255.0)));
  }
}

// Running-sum box average over the clamped window [i - radius, i + radius];
// same integer arithmetic as a brute-force window scan, but O(1) per pixel.
void slidingBoxAverageLine(const uint8_t *source,
                           uint8_t *destination,
                           size_t count,
                           size_t stride,
                           size_t radius) {
  if (count == 0u) {
    return;
  }

  uint32_t sumAlpha = 0u;
  uint32_t sampleCount = 0u;
  const size_t initialUpper = std::min(count - 1u, radius);
  for (size_t index = 0; index <= initialUpper; ++index) {
    sumAlpha += source[index * stride];
    ++sampleCount;
  }

  for (size_t index = 0; index < count; ++index) {
    destination[index * stride] = static_cast<uint8_t>(sumAlpha / std::max(1u, sampleCount));
    const size_t incoming = index + radius + 1u;
    if (incoming < count) {
      sumAlpha += source[incoming * stride];
      ++sampleCount;
    }
    if (index >= radius) {
      sumAlpha -= source[(index - radius) * stride];
      --sampleCount;
    }
  }
}

void featherAlpha(AlphaMask &mask, uint32_t radius) {
  if (mask.alpha.empty() || mask.width == 0u || mask.height == 0u || radius == 0u) {
    return;
  }

  const size_t pixelCount = static_cast<size_t>(mask.width) * mask.height;
  // Both buffers are fully rewritten each frame; reuse them and swap the result
  // into mask.alpha so feathering allocates nothing on the hot path.
  static thread_local std::vector<uint8_t> horizontalAlpha;
  static thread_local std::vector<uint8_t> featheredAlpha;
  horizontalAlpha.resize(pixelCount);
  featheredAlpha.resize(pixelCount);

  for (uint32_t y = 0; y < mask.height; ++y) {
    const size_t rowOffset = static_cast<size_t>(y) * mask.width;
    slidingBoxAverageLine(mask.alpha.data() + rowOffset, horizontalAlpha.data() + rowOffset, mask.width, 1u, radius);
  }
  for (uint32_t x = 0; x < mask.width; ++x) {
    slidingBoxAverageLine(horizontalAlpha.data() + x, featheredAlpha.data() + x, mask.height, mask.width, radius);
  }

  std::swap(mask.alpha, featheredAlpha);
}

std::vector<uint8_t> alphaProtectionMask(const AlphaMask &mask, uint32_t radius) {
  const size_t pixelCount = static_cast<size_t>(mask.width) * mask.height;
  // Binary source is rebuilt in full every call; reuse the buffer.
  static thread_local std::vector<uint8_t> sourceMask;
  sourceMask.resize(pixelCount);
  for (size_t index = 0; index < pixelCount; ++index) {
    sourceMask[index] = mask.alpha[index] >= kTemporalProtectionAlphaThreshold ? 1u : 0u;
  }

  std::vector<uint8_t> protectionMask;
  slidingExtrema2d(sourceMask, protectionMask, mask.width, mask.height, radius, true);
  return protectionMask;
}

void blendAlphaTemporal(AlphaMask &mask, const AlphaMask &previousMask, double maskAgeMs) {
  if (mask.alpha.empty() ||
      previousMask.alpha.empty() ||
      mask.width == 0u ||
      mask.height == 0u ||
      mask.width != previousMask.width ||
      mask.height != previousMask.height ||
      mask.timestampNs <= previousMask.timestampNs ||
      mask.timestampNs - previousMask.timestampNs > kTemporalAlphaMaxAgeNs) {
    return;
  }

  const std::vector<uint8_t> protectionMask = alphaProtectionMask(mask, kTemporalProtectionRadiusPx);
  const float maxPreviousWeight = maskAgeMs >= kStaleMaskAgeMs ? kStalePreviousWeight : kQuietPreviousWeight;
  const size_t pixelCount = static_cast<size_t>(mask.width) * mask.height;
  for (size_t index = 0; index < pixelCount; ++index) {
    const uint8_t currentAlpha = mask.alpha[index];
    const uint8_t previousAlpha = previousMask.alpha[index];
    if (protectionMask[index] == 0u) {
      continue;
    }
    const float motion = static_cast<float>(std::abs(static_cast<int>(currentAlpha) - static_cast<int>(previousAlpha))) / 255.0f;
    const float previousWeight = lerp(maxPreviousWeight, kMotionPreviousWeight, motion);
    const float currentWeight = 1.0f - previousWeight;
    const float blendedAlpha =
        static_cast<float>(currentAlpha) * currentWeight +
        static_cast<float>(previousAlpha) * previousWeight;
    mask.alpha[index] = static_cast<uint8_t>(std::round(std::clamp(blendedAlpha, 0.0f, 255.0f)));
  }
}

void stabilizeAlphaEdges(AlphaMask &mask, const AlphaMask &previousMask, const KeyerSettings &settings, double maskAgeMs) {
  if (!settings.edgeStabilizationEnabled ||
      settings.edgeStabilizationStrength <= 0.0 ||
      mask.alpha.empty() ||
      previousMask.alpha.empty() ||
      mask.width == 0u ||
      mask.height == 0u ||
      mask.width != previousMask.width ||
      mask.height != previousMask.height ||
      mask.timestampNs <= previousMask.timestampNs ||
      mask.timestampNs - previousMask.timestampNs > kTemporalAlphaMaxAgeNs) {
    return;
  }

  const std::array<uint8_t, 256> &lut = smoothstepAlphaLut();
  const float strength = static_cast<float>(std::clamp(settings.edgeStabilizationStrength, 0.0, 1.0));
  float ageFactor = 1.0f;
  if (maskAgeMs >= kEdgeStabilizationFadeOutAgeMs) {
    ageFactor = kEdgeStabilizationMinAgeFactor;
  } else if (maskAgeMs > kEdgeStabilizationFreshAgeMs) {
    const double fadeProgress =
        (maskAgeMs - kEdgeStabilizationFreshAgeMs) /
        (kEdgeStabilizationFadeOutAgeMs - kEdgeStabilizationFreshAgeMs);
    ageFactor = lerp(1.0f, kEdgeStabilizationMinAgeFactor, static_cast<float>(fadeProgress));
  }
  const size_t pixelCount = static_cast<size_t>(mask.width) * mask.height;
  for (size_t index = 0; index < pixelCount; ++index) {
    const uint8_t currentAlpha = mask.alpha[index];
    if (currentAlpha <= kEdgeStabilizationAlphaLow || currentAlpha >= kEdgeStabilizationAlphaHigh) {
      continue;
    }

    const uint8_t previousAlpha = lut[previousMask.alpha[index]];
    const float motion = static_cast<float>(std::abs(static_cast<int>(currentAlpha) - static_cast<int>(previousAlpha))) / 255.0f;
    if (motion >= kEdgeStabilizationMaxMotion) {
      continue;
    }

    const float normalizedAlpha = static_cast<float>(currentAlpha) / 255.0f;
    const float edgeFactor = 1.0f - std::abs((normalizedAlpha - 0.5f) * 2.0f);
    const float motionFactor = 1.0f - (motion / kEdgeStabilizationMaxMotion);
    const float previousWeight = std::clamp(strength * edgeFactor * motionFactor * ageFactor, 0.0f, 0.65f);
    const float currentWeight = 1.0f - previousWeight;
    const float blendedAlpha =
        static_cast<float>(currentAlpha) * currentWeight + static_cast<float>(previousAlpha) * previousWeight;
    mask.alpha[index] = static_cast<uint8_t>(std::round(std::clamp(blendedAlpha, 0.0f, 255.0f)));
  }
}

uint32_t dynamicDilationRadius(const KeyerSettings &settings, double maskAgeMs) {
  uint32_t radius = std::min(settings.maskDilatePx, kMaxAlphaDilateRadiusPx);
  if (radius == 0u || !settings.dynamicDilation || maskAgeMs < 0.0) {
    return radius;
  }
  if (maskAgeMs >= 200.0) {
    radius += 4u;
  } else if (maskAgeMs >= 132.0) {
    radius += 3u;
  } else if (maskAgeMs >= 66.0) {
    radius += 2u;
  }
  return std::min(radius, kMaxAlphaDilateRadiusPx);
}

void postprocessAlpha(AlphaMask &mask,
                      const AlphaMask &previousMask,
                      const KeyerSettings &settings,
                      double maskAgeMs,
                      bool fusedPath,
                      KeyerMetrics &metrics) {
  const auto start = std::chrono::steady_clock::now();
  // Morphological close first: fill small holes the segmenter left inside the
  // foreground before smoothing/eroding shape the edge.
  if (kMaskCloseRadiusPx > 0u) {
    dilateAlpha(mask, kMaskCloseRadiusPx);
    erodeAlpha(mask, static_cast<double>(kMaskCloseRadiusPx));
  }
  const auto closeEnd = std::chrono::steady_clock::now();
  remapAlphaSmoothstep(mask);
  const auto remapEnd = std::chrono::steady_clock::now();
  KeyerSettings effectiveSettings = settings;
#if defined(_WIN32)
  if (fusedPath && fusedSmootherEmaEnabled()) {
    effectiveSettings.edgeStabilizationEnabled = false;
  }
#endif
  stabilizeAlphaEdges(mask, previousMask, effectiveSettings, maskAgeMs);
  const auto dilateStart = std::chrono::steady_clock::now();
  erodeAlpha(mask, settings.maskErodePx);
  dilateAlpha(mask, dynamicDilationRadius(settings, maskAgeMs));
  const auto dilateEnd = std::chrono::steady_clock::now();
  featherAlpha(mask, std::min(settings.maskFeatherPx, kMaxAlphaFeatherRadiusPx));
  const auto end = std::chrono::steady_clock::now();
  metrics.maskCloseMs = elapsedMs(start, closeEnd);
  metrics.maskRemapMs = elapsedMs(closeEnd, remapEnd);
  metrics.maskStabilizeMs = elapsedMs(remapEnd, dilateStart);
  metrics.maskDilateMs = elapsedMs(dilateStart, dilateEnd);
  metrics.maskFeatherMs = elapsedMs(dilateEnd, end);
  metrics.maskPostprocessMs = elapsedMs(start, end);
}

class AsyncKeyerWorker {
 public:
  AsyncKeyerWorker(const Options &options, MeetingState &state, std::atomic<bool> &running)
      : keyerChain_(options),
        state_(state),
        running_(running),
        frameIntervalMs_(1000.0 / static_cast<double>(options.fps == 0u ? 30u : options.fps)),
        thread_(&AsyncKeyerWorker::run, this) {}

  ~AsyncKeyerWorker() {
    stop();
  }

  // Adaptive pacing: every new camera frame is offered to the worker; while
  // the worker is busy the pending slot is replaced (counted as dropped) so
  // inference always runs back-to-back on the freshest frame. The effective
  // keyer rate is min(camera fps, 1 / inference time) without a fixed cap.
  void submit(const VideoFrame &frame) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (hasPendingFrame_) {
      ++droppedFrames_;
    }
    pendingFrame_ = frame;
    pendingGeneration_ = generation_;
    hasPendingFrame_ = true;
    cv_.notify_one();
  }

  // Returns the latest published pair without copying frame data; callers
  // share ownership of the immutable pair.
  std::shared_ptr<const PairedKeyerFrame> copyLatest() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return latestPair_;
  }

  // Governor floor pass-through (Windows async-lite): see KeyerChain.
  void setGovernorPerformanceFloor(bool active) {
    keyerChain_.setGovernorPerformanceFloor(active);
  }

  void clear() {
    std::lock_guard<std::mutex> lock(mutex_);
    ++generation_;
    hasPendingFrame_ = false;
    latestPair_.reset();
    lastPublishedCoverage_ = 0.0;
    collapseHoldResults_ = 0u;
    presenceTracker_.reset();
    droppedFrames_ = 0;
    skippedFrames_ = 0;
    keyerRate_ = RateMeter{};
    lastDropRateSample_ = std::chrono::steady_clock::now();
    lastPublishAt_ = std::chrono::steady_clock::time_point{};
    lastDropRateTotal_ = 0u;
    droppedFramesPerSec_ = -1.0;
  }

  uint64_t droppedFrames() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return droppedFrames_;
  }

  KeyerRuntimeStats stats() {
    std::lock_guard<std::mutex> lock(mutex_);
    const auto now = std::chrono::steady_clock::now();
    updateDropRateLocked(now);
    return KeyerRuntimeStats{keyerRate_.value(now), droppedFramesPerSec_, droppedFrames_, skippedFrames_};
  }

  bool alive() const {
    std::lock_guard<std::mutex> lock(mutex_);
    if (!thread_.joinable() || stopping_ || !running_.load()) {
      return false;
    }
    if (lastPublishAt_ == std::chrono::steady_clock::time_point{}) {
      return true;
    }
    const auto age = std::chrono::steady_clock::now() - lastPublishAt_;
    return age <= std::chrono::milliseconds(5000);
  }

  void stop() {
    {
      std::lock_guard<std::mutex> lock(mutex_);
      stopping_ = true;
      hasPendingFrame_ = false;
    }
    cv_.notify_one();
    if (thread_.joinable()) {
      thread_.join();
    }
  }

 private:
  void run() {
#if defined(_WIN32)
    // The async keyer worker is the pipeline's heaviest thread (ML matting plus
    // pre/post-processing). Register it with MMCSS so it is not descheduled
    // behind background work under load — the program/render thread already gets
    // the same class, and leaving the actual bottleneck unprioritized defeats
    // the purpose. RAII: reverted when the thread exits. No-op on non-Windows
    // and honours the shared BROADIFY_MEETING_WIN_QOS kill switch.
    const ScopedWinMmcss keyerThreadQos(L"Capture");
#endif
    while (running_.load()) {
      VideoFrame frame;
      uint64_t generation = 0;
      {
        std::unique_lock<std::mutex> lock(mutex_);
        cv_.wait(lock, [&]() {
          return stopping_ || !running_.load() || hasPendingFrame_;
        });
        if (stopping_ || !running_.load()) {
          return;
        }
        frame = std::move(pendingFrame_);
        generation = pendingGeneration_;
        hasPendingFrame_ = false;
      }

      const uint64_t keyerStartNs = nowNs();
      KeyerResult keyed = keyerChain_.process(frame, state_);
      // Measure coverage on the RAW mask, before postprocessing can zero out a
      // faint mask — this is what the collapse guard judges.
      const double rawCoverage = computeMaskCoverage(keyed.mask);
      const auto refineStart = std::chrono::steady_clock::now();
      // Edge-live mode moves MODNet's edge cleanup to the program loop's
      // live-frame snap, so skip the mask-ageing worker-side refine here.
      if (!(edgeLiveEnabled() && keyed.status.backend == "modnet")) {
        refineAlphaMaskEdges(keyed.mask, frame);
      }
      const double refineMs = elapsedMs(refineStart, std::chrono::steady_clock::now());
      AlphaMask previousMask;
      {
        std::lock_guard<std::mutex> lock(mutex_);
        if (latestPair_ != nullptr) {
          previousMask = latestPair_->mask;
        }
      }
      KeyerSettings settings;
      double maskAgeMs = -1.0;
      {
        std::lock_guard<std::mutex> stateLock(state_.mutex);
        settings.qualityMode = state_.qualityMode;
        settings.maskErodePx = state_.maskErodePx;
        settings.maskDilatePx = state_.maskDilatePx;
        settings.maskFeatherPx = state_.maskFeatherPx;
        settings.dynamicDilation = state_.dynamicDilation;
        settings.temporalBlendEnabled = state_.temporalBlendEnabled;
        settings.edgeStabilizationEnabled = state_.edgeStabilizationEnabled;
        settings.edgeStabilizationStrength = state_.edgeStabilizationStrength;
        settings.degradation = state_.degradationSettings;
        maskAgeMs = state_.keyerMetrics.maskAgeMs;
      }
      const auto temporalStart = std::chrono::steady_clock::now();
      if (settings.temporalBlendEnabled && asyncPreTemporalBlendEnabled()) {
        blendAlphaTemporal(keyed.mask, previousMask, maskAgeMs);
      }
      const double temporalPreMs =
          elapsedMs(temporalStart, std::chrono::steady_clock::now());
      postprocessAlpha(keyed.mask, previousMask, settings, maskAgeMs,
                       /*fusedPath=*/false, keyed.status.metrics);
      // Full-frame temporal EMA against the last published mask — the core
      // anti-flicker stabilizer. Skipped when the current mask collapsed (Fix 1
      // holds the last good pair instead), so a dropout is never smeared in.
      const auto emaStart = std::chrono::steady_clock::now();
      if (settings.temporalBlendEnabled && rawCoverage >= kMinForegroundCoverage &&
          rawCoverage <= kMaxForegroundCoverage) {
        blendAlphaEma(keyed.mask, previousMask);
      }
      keyed.status.metrics.maskTemporalMs =
          temporalPreMs + elapsedMs(emaStart, std::chrono::steady_clock::now());
      keyed.status.metrics.maskPostprocessMs += refineMs;
      keyed.status.metrics.maskWidth = keyed.mask.width;
      keyed.status.metrics.maskHeight = keyed.mask.height;
      bool shouldPublish = false;
      {
        std::lock_guard<std::mutex> lock(mutex_);
        shouldPublish = !stopping_ && running_.load() && generation == generation_;
        if (shouldPublish) {
          const auto now = std::chrono::steady_clock::now();
          const uint64_t publishNs = nowNs();
          keyerRate_.tick(now);
          lastPublishAt_ = now;
          updateDropRateLocked(now);
          keyed.status.metrics.droppedFrames = droppedFrames_;
          keyed.status.metrics.skippedFrames = skippedFrames_;
          keyed.status.metrics.keyerFps = keyerRate_.value(now);
          keyed.status.metrics.droppedFramesPerSec = droppedFramesPerSec_;
          keyed.status.metrics.keyerInputAgeMs = frame.timestampNs > 0u && keyerStartNs >= frame.timestampNs
              ? static_cast<double>(keyerStartNs - frame.timestampNs) / 1000000.0
              : -1.0;
          keyed.status.metrics.keyerProcessingMs = publishNs >= keyerStartNs
              ? static_cast<double>(publishNs - keyerStartNs) / 1000000.0
              : -1.0;
          // Collapse guard: a (near-)empty mask, or a mask whose coverage
          // suddenly collapses versus the last good one, is a Vision dropout —
          // keep the last good pair instead of keying the person out. The
          // program loop ages the held pair out after maxMaskAgeMs, so a truly
          // absent person still falls back to the un-keyed camera.
          const bool collapsed =
              rawCoverage < kMinForegroundCoverage ||
              rawCoverage > kMaxForegroundCoverage ||
              (lastPublishedCoverage_ > kHealthyCoverage &&
               rawCoverage < lastPublishedCoverage_ * kCollapseDropRatio);
          // Subject-presence tracking (Option A): a coverage collapse that
          // persists across acceptAfterMs of SUCCESSFUL inference is a person
          // who actually left the frame, not a dropout. PUBLISH that (empty)
          // mask flagged as valid - with fresh publish stamps the retention
          // stays in Apply and the compositor keeps the background up -
          // instead of holding the last pair forever (which ended in
          // stale_hold/passthrough, i.e. "the keyer turns off"). Inference
          // failures (empty result mask) never advance the streak, so the
          // dropout hold stays intact. Over-full and sudden-drop masks stay
          // dropouts (coverage above the floor resets the streak). Shared
          // with macOS BY DESIGN: there this worker only matters when CoreML
          // failed, where background-only is the desired Option-A behavior
          // as well.
          const SubjectPresence presence = presenceTracker_.feed(
              rawCoverage, !keyed.mask.alpha.empty(),
              std::chrono::duration<double, std::milli>(now.time_since_epoch())
                  .count());
          const bool confirmedEmpty =
              presence == SubjectPresence::ConfirmedEmpty &&
              rawCoverage < kMinForegroundCoverage;
          bool publishCollapsedMask = false;
#if defined(_WIN32)
          if (!keyed.mask.alpha.empty() && collapsed && !confirmedEmpty &&
              rawCoverage < kMinForegroundCoverage) {
            ++collapseHoldResults_;
            publishCollapsedMask = collapseHoldResults_ >= 12u;
          }
#endif
          if (!keyed.mask.alpha.empty() &&
              (!collapsed || confirmedEmpty || publishCollapsedMask)) {
            keyed.mask.emptyValid = confirmedEmpty;
            auto pair = std::make_shared<PairedKeyerFrame>();
            pair->frame = std::move(frame);
            pair->mask = std::move(keyed.mask);
            pair->publishedAtNs = publishNs;
            pair->sessionRunMs = keyed.status.metrics.sessionRunMs;
            latestPair_ = std::move(pair);
            lastPublishedCoverage_ = rawCoverage;
            collapseHoldResults_ = 0u;
          } else if (latestPair_ == nullptr) {
            // No good mask to fall back to yet (startup): reset so the program
            // loop shows the un-keyed camera rather than a stale frame.
            latestPair_.reset();
          }
          // else: hold the last good pair (skip publishing the broken mask).
        }
      }
      if (shouldPublish) {
        updateMeetingKeyerStatus(state_, keyed.status);
      }

      const double processingMs = static_cast<double>(nowNs() - keyerStartNs) / 1000000.0;
      // The duty-cycle cooldown leaves CPU headroom on machines where a keyer
      // pass is CPU-bound. When inference runs off-CPU (CoreML/DirectML/
      // OpenVINO GPU or NPU) the CPU is idle during the pass, so the cooldown
      // would only add mask-age latency without protecting anything — skip it
      // for GPU/NPU-backed keyers.
      const bool gpuInference = isGpuInferenceProvider(keyed.status.provider);
      if (running_.load() && !gpuInference &&
          processingMs > frameIntervalMs_ * kKeyerCooldownTriggerFactor) {
        const double cooldownMs = std::min(kKeyerMaxCooldownMs, processingMs * kKeyerCooldownFraction);
        std::this_thread::sleep_for(std::chrono::duration<double, std::milli>(cooldownMs));
      }
    }
  }

  void updateDropRateLocked(const std::chrono::steady_clock::time_point now) {
    if (lastDropRateSample_ == std::chrono::steady_clock::time_point{}) {
      lastDropRateSample_ = now;
      lastDropRateTotal_ = droppedFrames_;
      return;
    }
    const double elapsedMs = std::chrono::duration<double, std::milli>(now - lastDropRateSample_).count();
    if (elapsedMs < kMetricsWindowMs) {
      return;
    }
    const uint64_t droppedDelta = droppedFrames_ >= lastDropRateTotal_ ? droppedFrames_ - lastDropRateTotal_ : 0u;
    droppedFramesPerSec_ = static_cast<double>(droppedDelta) * 1000.0 / std::max(1.0, elapsedMs);
    lastDropRateTotal_ = droppedFrames_;
    lastDropRateSample_ = now;
  }

  KeyerChain keyerChain_;
  MeetingState &state_;
  std::atomic<bool> &running_;
  const double frameIntervalMs_;
  mutable std::mutex mutex_;
  std::condition_variable cv_;
  std::thread thread_;
  VideoFrame pendingFrame_;
  std::shared_ptr<const PairedKeyerFrame> latestPair_;
  double lastPublishedCoverage_ = 0.0;
  uint32_t collapseHoldResults_ = 0u;
  // Fed and reset under mutex_ only (feed in the publish section, reset in
  // clear()), so the program loop's clear() cannot race the worker thread.
  SubjectPresenceTracker presenceTracker_{subjectPresenceConfigFromEnv()};
  uint64_t generation_ = 0;
  uint64_t pendingGeneration_ = 0;
  uint64_t droppedFrames_ = 0;
  uint64_t skippedFrames_ = 0;
  RateMeter keyerRate_;
  std::chrono::steady_clock::time_point lastDropRateSample_{};
  std::chrono::steady_clock::time_point lastPublishAt_{};
  uint64_t lastDropRateTotal_ = 0u;
  double droppedFramesPerSec_ = -1.0;
  bool hasPendingFrame_ = false;
  bool stopping_ = false;
};

class GraphicsFrameBusReader {
 public:
  explicit GraphicsFrameBusReader(std::string name) : name_(std::move(name)) {}

  ~GraphicsFrameBusReader() {
    close();
  }

  // Returns the newest graphics frame, or nullptr when disabled / none read
  // yet. The returned pointer aliases the reader's cached frame: it is valid
  // only until the next latest() call on THIS reader and must not be retained
  // across iterations. Program-loop single-threaded use only (no mutex).
  const VideoFrame *latest(bool enabled) {
    if (!enabled) {
      close();
      hasLatestFrame_ = false;
      latestFrame_ = VideoFrame{};
      return nullptr;
    }
    ensureOpen();
    if (reader_ == nullptr) {
      return hasLatestFrame_ ? &latestFrame_ : nullptr;
    }
    if (lastProgressNs_ == 0u) {
      lastProgressNs_ = nowNs();
    }

    uint32_t width = 0;
    uint32_t height = 0;
    uint32_t fps = 0;
    if (framebus_reader_get_info(reader_, &width, &height, &fps) != 0 || width == 0u || height == 0u) {
      logReaderEvent("info_failed", width, height, fps, 0, 0);
      close();
      return hasLatestFrame_ ? &latestFrame_ : nullptr;
    }

    const size_t requiredSize = static_cast<size_t>(width) * height * 4u;
    if (scratch_.size() != requiredSize) {
      scratch_.assign(requiredSize, 0u);
    }
    const int result = framebus_reader_copy_latest_rgba(reader_, scratch_.data(), static_cast<size_t>(width) * 4u, &lastSeq_);
    if (result == -1) {
      logReaderEvent("copy_failed", width, height, fps, 0, 0);
      close();
      return hasLatestFrame_ ? &latestFrame_ : nullptr;
    }
    if (result == 1) {
      uint64_t nonTransparentPixels = 0;
      uint32_t maxAlpha = 0;
      const bool shouldSampleAlpha = lastSeq_ == 1u || lastSeq_ % 300u == 0u;
      if (shouldSampleAlpha) {
        for (size_t index = 3; index < scratch_.size(); index += 4u) {
          const uint32_t alpha = scratch_[index];
          if (alpha > 0u) {
            ++nonTransparentPixels;
            maxAlpha = std::max(maxAlpha, alpha);
          }
        }
      }
      latestFrame_.width = width;
      latestFrame_.height = height;
      latestFrame_.timestampNs = nowNs();
      // Swap instead of copy: the new frame moves into latestFrame_ and the
      // previous (same-size) buffer moves back into scratch_ for reuse, so the
      // steady state does no per-frame allocation and no per-frame RGBA copy.
      latestFrame_.rgba.swap(scratch_);
      hasLatestFrame_ = true;
      lastProgressNs_ = nowNs();
      if (shouldSampleAlpha) {
        logReaderEvent("frame_read", width, height, fps, nonTransparentPixels, maxAlpha);
      }
    } else if (result == 0) {
      // Self-heal a stale mapping: the graphics renderer recreates the shared
      // memory segment on restart/reconfigure (shm_unlink + create). A reader
      // that stays mapped to the orphaned segment would silently never see a
      // frame again, so after a quiet period re-open by name to attach to the
      // current segment. The cached last frame keeps displaying meanwhile.
      const uint64_t now = nowNs();
      if (now - lastProgressNs_ > kStaleReopenNs) {
        logReaderEvent("stale_reopen", width, height, fps, 0, 0);
        close();
        lastProgressNs_ = now;
      }
    }

    return hasLatestFrame_ ? &latestFrame_ : nullptr;
  }

 private:
  // Re-open a quiet reader after 2s so a renderer restart (which recreates
  // the shared memory segment) cannot orphan this reader permanently.
  static constexpr uint64_t kStaleReopenNs = 2'000'000'000ull;

  void ensureOpen() {
    if (reader_ != nullptr) {
      return;
    }
    reader_ = framebus_reader_open(name_.c_str());
    lastSeq_ = 0;
    if (reader_ == nullptr) {
      logReaderEvent("open_failed", 0, 0, 0, 0, 0);
    } else {
      logReaderEvent("opened", 0, 0, 0, 0, 0);
    }
  }

  void close() {
    if (reader_ != nullptr) {
      framebus_reader_close(reader_);
      reader_ = nullptr;
      logReaderEvent("closed", 0, 0, 0, 0, 0);
    }
    lastSeq_ = 0;
  }

  void logReaderEvent(const char *event,
                      uint32_t width,
                      uint32_t height,
                      uint32_t fps,
                      uint64_t nonTransparentPixels,
                      uint32_t maxAlpha) {
    // The gate suppresses the repeating idle stale-reopen cycle and rate
    // limits identical events; seq changes always pass through.
    if (!logGate_.shouldLog(event, lastSeq_, width, height, nowNs())) {
      return;
    }
    std::cout << "{\"type\":\"meeting_graphics_framebus\",\"event\":\"" << event
              << "\",\"name\":\"" << name_
              << "\",\"seq\":" << lastSeq_
              << ",\"width\":" << width
              << ",\"height\":" << height
              << ",\"fps\":" << fps
              << ",\"non_transparent_pixels\":" << nonTransparentPixels
              << ",\"max_alpha\":" << maxAlpha
              << "}" << std::endl;
  }

  framebus_reader_t *reader_ = nullptr;
  uint64_t lastSeq_ = 0;
  uint64_t lastProgressNs_ = 0;
  FramebusReaderLogGate logGate_;
  std::string name_;
  bool hasLatestFrame_ = false;
  VideoFrame latestFrame_;
  std::vector<uint8_t> scratch_;
};

}  // namespace

void runFramePipeline(const Options &options,
                      MeetingState &state,
                      CameraSource &camera,
                      ScreenCaptureSource &screen,
                      PreviewFrameStore &previewFrames,
                      VcamShmRingWin *vcamShm,
#if defined(_WIN32)
                      VcamShmPublisher *vcamShmPublisher,
#endif
                      MeetingRecorder &recorder,
                      std::atomic<bool> &running) {
#if defined(_WIN32)
  ScopedWinMmcss programThreadQos(L"Capture");
  std::unique_ptr<ScopedWinTimerResolution> liveTimerResolution;
#endif
  FramebusWriterPtr framebusWriter(nullptr, framebus_writer_close);

  const uint32_t targetFps = options.fps == 0 ? 30u : options.fps;
  const auto frameInterval = std::chrono::duration_cast<std::chrono::steady_clock::duration>(
      std::chrono::duration<double>(1.0 / static_cast<double>(targetFps)));
  auto nextFrameAt = std::chrono::steady_clock::now();
  PreviewPublishGate previewPublishGate(frameInterval, outputDivisor(targetFps));
  // What PreviewFrameStore carries (ADR-0010, addendum "4K nur ohne
  // Keying"): the program up to 1080 lines; the 4K program downscaled once,
  // exactly 2:1, into previewFrame, so the virtual camera, the WebRTC program
  // stream and the MJPEG preview get 1920x1080 as at 1080p. The recorder
  // still gets every program frame at full size.
  const FrameGeometry previewGeometry =
      previewOutputGeometry(options.width, options.height);
  const bool downscalePreview = previewGeometry.width != options.width ||
                                previewGeometry.height != options.height;
  std::vector<uint8_t> previewFrame(
      downscalePreview ? static_cast<size_t>(previewGeometry.width) *
                             previewGeometry.height * 4u
                       : 0u);
  // Wall time of the last preview downscale (-1 while there is none):
  // keyer.get metrics preview_downscale_ms.
  double lastPreviewDownscaleMs = -1.0;
  uint64_t frameIndex = 0;
  std::vector<uint8_t> programFrame;
#if defined(_WIN32)
  std::vector<uint8_t> vcamSubmitFrame;
#endif
  VideoFrame latestCameraFrame;
  VideoFrame latestPipFrame;
  VideoFrame latestScreenFrame;
  // Second buffer of the camera rotation: each new (program or PiP) camera
  // frame is turned into it and swapped in, so both keep their capacity.
  VideoFrame rotatedCameraScratch;
  uint64_t lastPipCameraTimestampNs = 0u;
  uint64_t lastCameraTimestampNs = 0u;
  uint64_t lastScreenTimestampNs = 0u;
  uint64_t lastProgramRevision = 0u;
  uint64_t lastUsedKeyerPublishedNs = 0u;
  uint64_t lastBackGraphicsTimestampNs = 0u;
  uint64_t lastFrontGraphicsTimestampNs = 0u;
  auto lastStaticHeartbeatAt = std::chrono::steady_clock::time_point{};
  // The stall watch over every open camera; the loop is the only writer of
  // camera_stalled and pip_camera_stalled.
  CameraStallWatches cameraStallWatches(options.stallRecovery);
  bool cameraStalledShown = false;
  bool pipCameraStalledShown = false;
  bool programCameraStartingShown = false;
  // Program camera frame rate: the virtual-camera rule of the stall watch.
  RateMeter cameraInputRate;
  AsyncKeyerWorker keyerWorker(options, state, running);
  GraphicsFrameBusReader backGraphicsReader(kMeetingBackGraphicsFrameBusName);
  GraphicsFrameBusReader frontGraphicsReader(kMeetingFrontGraphicsFrameBusName);
  RateMeter programRate;
  RollingAverage maskAgeAverage;
#if defined(_WIN32)
  // Async/lite mask retention (field fix 2026-08-09): the mask-age gate
  // adapts to the real publish cadence and holds a stale mask (age-faded)
  // instead of hard-expiring it, so a slow-but-healthy keyer no longer flaps
  // between keyed and un-keyed frames. Windows-scoped: macOS keeps the tuned
  // hard-expiry behavior byte-identically.
  MaskRetention asyncMaskRetention;
  AlphaMask lastGoodMask;
#endif
  AutoDirector autoDirector;
  uint64_t previousProgramStartNs = 0u;
  auto lastRenderStartAt = std::chrono::steady_clock::time_point{};
  bool lastScreenRunning = false;
  while (running.load()) {
    PipelineRuntimeState runtime;
    const ScreenCaptureStatus screenStatus = screen.status();
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      state.cameraRunning = camera.isRunning();
      state.cameraWanted =
          state.cameraWanted || (state.cameraRunning && !state.cameraStopping);
      // The plan a pending warm switch waits with becomes the program plan
      // once its camera is the program, and goes once the switch ended
      // otherwise (the pending camera read first, see the helper).
      const CameraRef pendingProgramCamera =
          state.pendingProgramCameraPlan ? camera.pendingProgramCamera() : CameraRef{};
      const CameraRef programCamera = camera.programCamera();
      state.activeCameraIndex = programCamera.cameraIndex;
      settlePendingProgramCameraPlanLocked(state, programCamera, pendingProgramCamera);
      state.screenCapture.running = screenStatus.running;
      state.screenCapture.pickerPending = screenStatus.pickerPending;
      state.screenCapture.sourceId = screenStatus.sourceId;
      state.screenCapture.kind = screenStatus.kind;
      state.screenCapture.title = screenStatus.title;
      state.screenCapture.appName = screenStatus.appName;
      state.screenCapture.width = screenStatus.width;
      state.screenCapture.height = screenStatus.height;
      state.screenCapture.capturedFrames = screenStatus.capturedFrames;
      if (screenStatus.running != lastScreenRunning) {
        state.programDirty = true;
        ++state.programRevision;
        lastScreenRunning = screenStatus.running;
      }
      runtime.cameraRunning = state.cameraRunning;
      runtime.cameraWanted = state.cameraWanted;
      runtime.screenRunning = screenStatus.running;
      runtime.keyerEnabled = state.keyerEnabled;
      runtime.framebusRunning = state.framebusRunning;
      // MJPEG clients and the WebRTC program stream both consume PreviewFrameStore.
      runtime.previewClients = state.previewClientCount + state.programStreamClientCount;
      runtime.programStreamClients = state.programStreamClientCount;
      runtime.vcamClients = state.vcamClientCount;
      runtime.vcamTcpClients = state.vcamTcpClientCount;
      runtime.vcamShmReaders = state.vcamShmReaderCount;
      runtime.vcamRawRunning = state.vcamRawRunning;
      runtime.vcamTransport = state.vcamTransport;
      runtime.programDirty = state.programDirty;
      runtime.graphicsDirty = state.graphicsDirty;
      runtime.programRevision = state.programRevision;
      runtime.pipCamera = CameraRef{state.pipCameraStableKey, state.pipCameraIndex};
      runtime.cameraStallGraceUntil = state.cameraStallGraceUntil;
      runtime.autoDirectorEnabled = state.autoDirectorEnabled;
      runtime.autoDirectorThreshold = state.autoDirectorThreshold;
      runtime.cameraRotations = state.cameraRotations;
      runtime.cameraRotationByIndex = state.cameraRotationByIndex;
    }
    followFramebusOutput(framebusWriter, runtime, state, options);

    // Conference auto-director: cut the program to the loudest camera. Runs
    // before rendering so a cut takes effect on this very frame. The evaluator
    // enforces its own dwell/hold hysteresis; toggling it off clears any
    // in-progress challenger so it starts fresh next time.
    if (runtime.autoDirectorEnabled && runtime.cameraRunning) {
      const int decided = autoDirector.evaluate(
          camera.cameraAudioLevels(), camera.activeCameraIndex(),
          runtime.autoDirectorThreshold, std::chrono::steady_clock::now());
      if (decided >= 0 && camera.setProgramCamera(decided)) {
        std::lock_guard<std::mutex> lock(state.mutex);
        state.activeCameraIndex = decided;
        state.programDirty = true;
      }
    } else {
      autoDirector.reset();
    }

    const CompositorSnapshot snapshot = copyCompositorSnapshot(state);
    runtime.mode = determinePipelineMode(runtime, snapshot);
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      state.pipelineMode = runtime.mode;
    }
#if defined(_WIN32)
    const bool liveTimerNeeded =
        runtime.mode == "live" || runtime.mode == "keyer_live";
    if (liveTimerNeeded && liveTimerResolution == nullptr) {
      liveTimerResolution = std::make_unique<ScopedWinTimerResolution>();
    } else if (!liveTimerNeeded && liveTimerResolution != nullptr) {
      liveTimerResolution.reset();
    }
#endif

    if (runtime.mode == "idle" && !runtime.programDirty && programFrame.empty()) {
      std::this_thread::sleep_for(kIdleSleep);
      nextFrameAt = std::chrono::steady_clock::now();
      continue;
    }

    const bool outputConsumerActive = hasActiveOutputConsumer(runtime);
    const bool previewConsumerActive =
        runtime.previewClients > 0 || runtime.vcamTcpClients > 0;
    const auto programStart = std::chrono::steady_clock::now();
    // Recorder tap wall time of this tick (both platforms): reported through
    // keyer.get metrics (recorder_ms) and, on Windows, the budget event.
    double stageRecorderMs = 0.0;
#if defined(_WIN32)
    static BudgetOverrunReporter fusedBudgetOverrunReporter;
    static double fusedOverheadEmaMs = 0.0;
    // Set at frame end when the reporter confirms a sustained overrun; consumed
    // by the governor at the top of the next frame (mirrors fusedOverheadEmaMs).
    static bool fusedProgramOverrunPending = false;
    // Evidence of that overrun, taken from the SAME frame that confirmed it;
    // consumed together with fusedProgramOverrunPending.
    static ProgramOverrunSample fusedProgramOverrunSample;
    // Tensor build time of the last frame that ran fused inference (-1 =
    // unknown): input of the governor's program-frame step-up guard.
    static double fusedLastInferenceTensorMs = -1.0;
    // Per-frame stage timings (wall ms) for the keyer_budget_overrun event.
    // Locals: they start at 0 on every program frame. guided refine and
    // postprocess are sub-parts of the keyer section.
    double stageKeyerSectionMs = 0.0;
    double stageGuidedRefineMs = 0.0;
    double stagePostprocessMs = 0.0;
    double stageGraphicsMs = 0.0;
    double stageRenderMs = 0.0;
    double stagePreviewMs = 0.0;
    double stageVcamMs = 0.0;
    bool fusedInferenceRanThisFrame = false;
    double fusedInferenceSessionRunMs = -1.0;
    double fusedInferenceTensorMs = -1.0;
    // Governor tier this frame's fused inference ran at (captured with the
    // session cost, before addSample() may step down): the overrun sample's
    // tierAtEvent tag. Off = no fused inference this frame.
    GovernorTier fusedInferenceTier = GovernorTier::Off;
    double fusedBudgetThresholdMs = -1.0;
    const double fusedReporterBudgetMs =
        1000.0 / static_cast<double>(targetFps == 0u ? 30u : targetFps);
    int fusedCadenceNForEvent = 1;
    const char *fusedTierForEvent = "unknown";
#endif
    const bool staticHeartbeatDue =
        lastStaticHeartbeatAt == std::chrono::steady_clock::time_point{} ||
        programStart - lastStaticHeartbeatAt >= kStaticHeartbeatInterval;
    const bool programChanged =
        runtime.programDirty || runtime.programRevision != lastProgramRevision ||
        programFrame.empty();
    bool shouldRenderProgram = programChanged;
    bool shouldPublishPreview = false;
    bool shouldWriteFramebus = false;

    {
      const uint64_t programStartNs = nowNs();
      const double programFrameIntervalMs = previousProgramStartNs > 0u && programStartNs >= previousProgramStartNs
          ? static_cast<double>(programStartNs - previousProgramStartNs) / 1000000.0
          : -1.0;
      previousProgramStartNs = programStartNs;
      const auto cameraCopyStart = std::chrono::steady_clock::now();
      // Time spent turning program and PiP camera pictures in this tick.
      double cameraRotateMs = 0.0;
      // Copy straight into latestCameraFrame: the intermediate local frame
      // cost an extra full-frame copy (~3.7 MB) per camera frame.
      const bool hasNewCameraFrame = runtime.cameraRunning &&
#if defined(_WIN32)
          camera.takeLatestFrameIfNew(lastCameraTimestampNs, latestCameraFrame) &&
#else
          camera.copyLatestFrameIfNew(lastCameraTimestampNs, latestCameraFrame) &&
#endif
          !latestCameraFrame.rgba.empty();
      if (hasNewCameraFrame) {
        // A camera mounted upright: turn its picture back once per new frame,
        // before keyer, compositor and every sink (ADR-0010 addendum
        // 2026-11-26). The timestamp is carried over. Timed apart from the
        // copy (camera_rotate_ms), so camera_copy_ms keeps its meaning.
        const auto rotateStart = std::chrono::steady_clock::now();
        if (turnCameraFrameInPlace(latestCameraFrame,
                                   runtimeCameraRotation(runtime, camera.programCamera()),
                                   rotatedCameraScratch)) {
          cameraRotateMs += elapsedMs(rotateStart, std::chrono::steady_clock::now());
        }
        lastCameraTimestampNs = latestCameraFrame.timestampNs;
        cameraInputRate.tick(programStart);
      } else if (!runtime.cameraRunning) {
        latestCameraFrame = VideoFrame{};
        lastCameraTimestampNs = 0u;
      }

      // Every open camera as the stall watch sees it on this tick, and the
      // devices an open is pending for (a reopen job, a control call).
      bool cameraReportsStreams = false;
      const std::vector<CameraStallStream> cameraStallStreams =
          runtime.cameraRunning
              ? openCameraStallStreams(camera, runtime.pipCamera, lastCameraTimestampNs,
                                       cameraReportsStreams)
              : std::vector<CameraStallStream>{};
      const std::vector<std::string> pendingCameraOpens =
          runtime.cameraRunning ? camera.pendingCameraOpens() : std::vector<std::string>{};

      // Conference PiP: a second open camera drawn as an inset, named by its
      // device (the inset stays on it when the camera list changes its
      // order). Read its newest frame if configured and distinct from the
      // program camera.
      const bool pipActive = runtime.cameraRunning && runtime.pipCamera.valid() &&
                             !sameCamera(runtime.pipCamera, camera.programCamera());
      if (pipActive) {
        const bool hasNewPipFrame = camera.copyLatestFrameFromDevice(
            runtime.pipCamera, lastPipCameraTimestampNs, latestPipFrame);
        if (hasNewPipFrame) {
          const auto rotateStart = std::chrono::steady_clock::now();
          if (turnCameraFrameInPlace(latestPipFrame,
                                     runtimeCameraRotation(runtime, runtime.pipCamera),
                                     rotatedCameraScratch)) {
            cameraRotateMs += elapsedMs(rotateStart, std::chrono::steady_clock::now());
          }
        } else if (!latestPipFrame.rgba.empty() &&
                   pipCameraClosed(runtime.pipCamera, cameraReportsStreams, cameraStallStreams,
                                   pendingCameraOpens)) {
          // The PiP camera is no longer open (a set dropped it): its last
          // picture is not drawn any more. A camera a reopen is bringing
          // back keeps its last picture, like the program camera.
          latestPipFrame = VideoFrame{};
          lastPipCameraTimestampNs = 0u;
        }
        if (!latestPipFrame.rgba.empty()) {
          lastPipCameraTimestampNs = latestPipFrame.timestampNs;
        }
      } else {
        latestPipFrame = VideoFrame{};
        lastPipCameraTimestampNs = 0u;
      }
      // Every open camera through its stall watch (camera_stall_watch.h):
      // events, a reopen where one is due, and the two stall flags.
      if (runtime.cameraRunning) {
        const bool vcamHoldsProgramPicture =
            runtime.vcamClients > 0 &&
            cameraInputRate.value(programStart) >= kCameraStallVcamUsableFps;
        for (const CameraStallReport &report : cameraStallWatches.tick(
                 programStart, cameraStallStreams, pendingCameraOpens,
                 programStart < runtime.cameraStallGraceUntil, vcamHoldsProgramPicture)) {
          reportCameraStall(report, camera, state, options);
        }
      } else {
        cameraStallWatches.clear();
      }
      if (cameraStallWatches.programStalled() != cameraStalledShown ||
          cameraStallWatches.pipStalled() != pipCameraStalledShown ||
          cameraStallWatches.programStarting() != programCameraStartingShown) {
        cameraStalledShown = cameraStallWatches.programStalled();
        pipCameraStalledShown = cameraStallWatches.pipStalled();
        programCameraStartingShown = cameraStallWatches.programStarting();
        std::lock_guard<std::mutex> lock(state.mutex);
        state.cameraStalled = cameraStalledShown;
        state.pipCameraStalled = pipCameraStalledShown;
        state.programCameraStarting = programCameraStartingShown;
      }
      const bool screenWanted = runtime.screenRunning &&
          snapshot.mediaLayer.enabled && snapshot.mediaLayer.source == "screen";
      bool hasNewScreenFrame = runtime.screenRunning &&
          screen.takeLatestFrameIfNew(lastScreenTimestampNs, latestScreenFrame) &&
          !latestScreenFrame.rgba.empty();
      if (hasNewScreenFrame) {
        lastScreenTimestampNs = latestScreenFrame.timestampNs;
      }
      if (!runtime.screenRunning && !latestScreenFrame.rgba.empty()) {
        latestScreenFrame = VideoFrame{};
        lastScreenTimestampNs = 0u;
      }
      const VideoFrame *screenFrameForCompositor =
          (screenWanted && !latestScreenFrame.rgba.empty()) ? &latestScreenFrame
                                                            : nullptr;
      hasNewScreenFrame = hasNewScreenFrame && screenWanted;
      const bool hasCameraFrame = runtime.cameraRunning && !latestCameraFrame.rgba.empty();
      const auto cameraCopyEnd = std::chrono::steady_clock::now();
      // Continuity (state.get): the camera picture this tick puts on air,
      // and a tick without one while a camera is wanted.
      const bool cameraPictureShown = hasCameraFrame && snapshot.cameraRender.enabled;
      state.continuity.programCamera.noteTick(
          nowNs(), cameraPictureShown ? latestCameraFrame.timestampNs : 0u);
      if (!cameraPictureShown && runtime.cameraWanted && snapshot.cameraRender.enabled) {
        state.continuity.ticksWithoutCameraLayer.fetch_add(1u, std::memory_order_relaxed);
      }
      const VideoFrame *frameForCompositor = nullptr;
      std::shared_ptr<const PairedKeyerFrame> selectedPair;
      KeyerSettings keyerSettings;
      bool keyerEnabled = false;
      {
        std::lock_guard<std::mutex> lock(state.mutex);
        keyerEnabled = state.keyerEnabled;
        keyerSettings.qualityMode = state.qualityMode;
        keyerSettings.maskErodePx = state.maskErodePx;
        keyerSettings.maskDilatePx = state.maskDilatePx;
        keyerSettings.maskFeatherPx = state.maskFeatherPx;
        keyerSettings.dynamicDilation = state.dynamicDilation;
        keyerSettings.temporalBlendEnabled = state.temporalBlendEnabled;
        keyerSettings.edgeStabilizationEnabled = state.edgeStabilizationEnabled;
        keyerSettings.edgeStabilizationStrength = state.edgeStabilizationStrength;
        keyerSettings.degradation = state.degradationSettings;
        keyerSettings.performanceMode = state.performanceMode;
      }
#if defined(_WIN32)
      keyerSettings.dynamicDilation = false;
      // Keyer section, part 1: async submit + async pair selection (ends
      // before the graphics readers, which are not keyer work).
      const auto stageKeyerSelectStart = std::chrono::steady_clock::now();
#endif
      // The fused path keys synchronously below; don't also run the async worker
      // (that would run the model twice per frame). While the fused keyer is
      // degraded, the async worker takes over - it must receive frames or the
      // fallback can never produce a mask (K-03).
      const bool asyncPathActive = !gpuPipelineEnabled() || g_fusedKeyerDegraded;
#if defined(_WIN32)
      const bool submitAsyncKeyerFrame = shouldSubmitAsyncKeyerFrame(
          hasNewCameraFrame, keyerEnabled, asyncPathActive,
          g_fusedWarmupBusy.load(std::memory_order_acquire),
          g_fusedKeyerOffReducedActive, frameIndex);
#else
      const bool submitAsyncKeyerFrame = shouldSubmitAsyncKeyerFrame(
          hasNewCameraFrame, keyerEnabled, asyncPathActive,
          /*fusedWarmupInFlight=*/false, /*governorOffReducedActive=*/false,
          frameIndex);
#endif
      if (submitAsyncKeyerFrame) {
        keyerWorker.submit(latestCameraFrame);
      }
      if (hasCameraFrame) {
        if (snapshot.keyerEnabled) {
          if (!asyncPathActive) {
            // The fused path owns the keyer this frame (same predicate as the
            // submit guard above): never consume or REPORT the parked async
            // worker's pair. Before this gate, the worker's last pair aged
            // unbounded across a lite->fused step-up and this block kept
            // overwriting the fused telemetry (mask age, keyer fps,
            // degradation stage, publish-to-program) every frame - the UI
            // sampled the stale values in the window before the blocking
            // fused inference corrected them. The fused block below sets the
            // compositor inputs; the un-keyed live camera is the safe default
            // should it fail this very frame. BROADIFY_MEETING_GPU_PIPELINE=0
            // restores the pure async behavior.
            frameForCompositor = &latestCameraFrame;
          } else if (const std::shared_ptr<const PairedKeyerFrame> latestPair = keyerWorker.copyLatest()) {
            double maskAgeMs = 0.0;
            if (latestCameraFrame.timestampNs >= latestPair->frame.timestampNs) {
              maskAgeMs = static_cast<double>(latestCameraFrame.timestampNs - latestPair->frame.timestampNs) / 1000000.0;
            }
            maskAgeAverage.add(maskAgeMs);
#if defined(_WIN32)
            // Adaptive retention instead of hard expiry: a mask over the gate
            // is HELD (stale_hold, age-faded) until the hard cap, so the keyer
            // no longer visibly turns off/on around the age gate.
            const MaskRetentionDecision retention = asyncMaskRetention.decide(
                latestCameraFrame.timestampNs, latestPair->publishedAtNs,
                maskAgeMs, std::max(0.0, keyerSettings.degradation.maxMaskAgeMs),
                keyerWorker.alive());
            const bool pairIsUsable = retention != MaskRetentionDecision::Passthrough;
#else
            const bool pairIsUsable = maskAgeMs <= std::max(0.0, keyerSettings.degradation.maxMaskAgeMs);
#endif
            if (pairIsUsable) {
              selectedPair = latestPair;
#if defined(_WIN32)
              lastGoodMask = selectedPair->mask;
              frameForCompositor =
                  selectAsyncKeyerCompositorFrame(runtime.vcamClients > 0,
                                                  pairIsUsable,
                                                  guidedRefineAvailable() &&
                                                      liveSnapActive(maskAgeMs)) ==
                          AsyncKeyerCompositorFrame::PairedFrame
                      ? &selectedPair->frame
                      : &latestCameraFrame;
#else
              frameForCompositor = &selectedPair->frame;
#endif
            } else {
              frameForCompositor = &latestCameraFrame;
            }
            const KeyerRuntimeStats keyerStats = keyerWorker.stats();
            // Step-down overlap mute: while the fused keyer bridges the
            // overlap (previous frame's phase, see the flag), the fused
            // section owns the published telemetry — these per-frame writes
            // would interleave warming-worker values (stage "passthrough",
            // near-zero keyerFps) into what UI polls sample. Submit and
            // copyLatest above still ran, so the worker keeps warming and
            // the cutover's first-pair detection is unaffected.
            if (!g_fusedStepDownOverlapActive) {
              std::lock_guard<std::mutex> lock(state.mutex);
              state.keyerMetrics.maskAgeMs = maskAgeMs;
              state.keyerMetrics.maskAgeAvgMs = maskAgeAverage.value();
              state.keyerMetrics.keyerPublishToProgramMs = latestPair->publishedAtNs > 0u && programStartNs >= latestPair->publishedAtNs
                  ? static_cast<double>(programStartNs - latestPair->publishedAtNs) / 1000000.0
                  : -1.0;
              state.keyerMetrics.programFrameIntervalMs = programFrameIntervalMs;
              state.keyerMetrics.droppedFrames = keyerStats.droppedFramesTotal;
              state.keyerMetrics.skippedFrames = keyerStats.skippedFramesTotal;
              state.keyerMetrics.droppedFramesPerSec = keyerStats.droppedFramesPerSec;
              state.keyerMetrics.keyerFps = keyerStats.keyerFps;
              if (pairIsUsable && latestPair->mask.emptyValid) {
                // Confirmed-empty subject (Option A): the background stays
                // composited on purpose - never report this as
                // passthrough/stale_hold.
                setMeetingDegradationStage(state, "no_subject");
                state.staleMaskActive = false;
              } else if (pairIsUsable) {
#if defined(_WIN32)
                if (retention == MaskRetentionDecision::StaleHold) {
                  setMeetingDegradationStage(state, "stale_hold");
                  state.staleMaskActive = true;
                } else {
                  setMeetingDegradationStage(
                      state, maskAgeMs < keyerSettings.degradation.freshMaskAgeMs
                                 ? "fresh"
                                 : "paired");
                  state.staleMaskActive = maskAgeMs >= keyerSettings.degradation.freshMaskAgeMs;
                }
#else
                setMeetingDegradationStage(
                    state, maskAgeMs < keyerSettings.degradation.freshMaskAgeMs
                               ? "fresh"
                               : "paired");
                state.staleMaskActive = maskAgeMs >= keyerSettings.degradation.freshMaskAgeMs;
#endif
              } else {
                setMeetingDegradationStage(state, "passthrough");
                state.staleMaskActive = true;
              }
            }
          } else {
            frameForCompositor = &latestCameraFrame;
            const KeyerRuntimeStats keyerStats = keyerWorker.stats();
            // Same step-down overlap mute as the pair branch above: the
            // worker has no pair yet exactly BECAUSE it is still warming —
            // reporting "passthrough" here while fused is on air is the bug.
            if (!g_fusedStepDownOverlapActive) {
              std::lock_guard<std::mutex> lock(state.mutex);
              setMeetingDegradationStage(state, "passthrough");
              state.staleMaskActive = false;
              state.keyerMetrics.droppedFrames = keyerStats.droppedFramesTotal;
              state.keyerMetrics.skippedFrames = keyerStats.skippedFramesTotal;
              state.keyerMetrics.droppedFramesPerSec = keyerStats.droppedFramesPerSec;
              state.keyerMetrics.keyerFps = keyerStats.keyerFps;
            }
          }
        } else {
          keyerWorker.clear();
          maskAgeAverage.clear();
#if defined(_WIN32)
          asyncMaskRetention.reset();
#endif
          frameForCompositor = &latestCameraFrame;
          {
            std::lock_guard<std::mutex> lock(state.mutex);
            setMeetingDegradationStage(state, "fresh");
            state.staleMaskActive = false;
            state.keyerMetrics.maskAgeAvgMs = -1.0;
          }
        }
      } else {
        keyerWorker.clear();
        maskAgeAverage.clear();
#if defined(_WIN32)
        asyncMaskRetention.reset();
#endif
        {
          std::lock_guard<std::mutex> lock(state.mutex);
          setMeetingDegradationStage(state, "passthrough");
          state.staleMaskActive = false;
          state.keyerMetrics.maskAgeAvgMs = -1.0;
        }
      }
#if defined(_WIN32)
      // End of keyer part 1 = start of the graphics span (graphics_ms): the
      // back/front graphics FrameBus readers and the work-trigger checks
      // between the two keyer spans.
      const auto stageGraphicsStart = std::chrono::steady_clock::now();
      stageKeyerSectionMs += elapsedMs(stageKeyerSelectStart, stageGraphicsStart);
#endif
      const bool graphicsOutputActive = isGraphicsOutputActive(snapshot);
      // Pointers alias each reader's cached frame; valid until the reader's
      // next latest() call, which does not happen again this iteration.
      const VideoFrame *backGraphicsFrameForCompositor =
          backGraphicsReader.latest(graphicsOutputActive);
      const VideoFrame *frontGraphicsFrameForCompositor =
          frontGraphicsReader.latest(graphicsOutputActive);
      const bool hasNewBackGraphicsFrame = backGraphicsFrameForCompositor != nullptr &&
          backGraphicsFrameForCompositor->timestampNs != 0u &&
          backGraphicsFrameForCompositor->timestampNs != lastBackGraphicsTimestampNs;
      const bool hasNewFrontGraphicsFrame = frontGraphicsFrameForCompositor != nullptr &&
          frontGraphicsFrameForCompositor->timestampNs != 0u &&
          frontGraphicsFrameForCompositor->timestampNs != lastFrontGraphicsTimestampNs;
      if (hasNewBackGraphicsFrame) {
        lastBackGraphicsTimestampNs = backGraphicsFrameForCompositor->timestampNs;
      }
      if (hasNewFrontGraphicsFrame) {
        lastFrontGraphicsTimestampNs = frontGraphicsFrameForCompositor->timestampNs;
      }
      const bool graphicsChanged = runtime.graphicsDirty ||
          hasNewBackGraphicsFrame || hasNewFrontGraphicsFrame;
      const PipelineWorkTriggers workTriggers{
          hasNewCameraFrame, programChanged, graphicsChanged, hasNewScreenFrame};
      const bool programWorkDue = shouldRunProgramWork(workTriggers);
      const bool fusedKeyerWorkDue = shouldRunFusedKeyerWork(workTriggers);
#if defined(_WIN32)
      // Keyer section, part 2: same-frame async re-evaluation, live-snap and
      // the whole fused section (ends at the end of the fused block below).
      // Its start closes the contiguous graphics span.
      const auto stageKeyerStart = std::chrono::steady_clock::now();
      stageGraphicsMs = elapsedMs(stageGraphicsStart, stageKeyerStart);
#endif
      // Same-frame re-evaluation only while the async path is the active
      // source (see the gate above): while fused owns the keyer this block
      // must neither consume the parked worker's pair nor write telemetry.
      if (hasCameraFrame && snapshot.keyerEnabled && asyncPathActive) {
        const std::shared_ptr<const PairedKeyerFrame> latestPair = keyerWorker.copyLatest();
        if (latestPair != nullptr &&
            (selectedPair == nullptr || latestPair->publishedAtNs > selectedPair->publishedAtNs)) {
          double maskAgeMs = 0.0;
          if (latestCameraFrame.timestampNs >= latestPair->frame.timestampNs) {
            maskAgeMs = static_cast<double>(latestCameraFrame.timestampNs - latestPair->frame.timestampNs) / 1000000.0;
          }
          maskAgeAverage.add(maskAgeMs);
#if defined(_WIN32)
          // Same-frame re-evaluation with the fresher pair; the retention
          // helper dedupes the passthrough streak by frame timestamp.
          const MaskRetentionDecision retention = asyncMaskRetention.decide(
              latestCameraFrame.timestampNs, latestPair->publishedAtNs,
              maskAgeMs, std::max(0.0, keyerSettings.degradation.maxMaskAgeMs),
              keyerWorker.alive());
          const bool pairIsUsable = retention != MaskRetentionDecision::Passthrough;
#else
          const bool pairIsUsable = maskAgeMs <= std::max(0.0, keyerSettings.degradation.maxMaskAgeMs);
#endif
          if (pairIsUsable) {
            selectedPair = latestPair;
#if defined(_WIN32)
            lastGoodMask = selectedPair->mask;
            frameForCompositor =
                selectAsyncKeyerCompositorFrame(runtime.vcamClients > 0,
                                                pairIsUsable,
                                                guidedRefineAvailable() &&
                                                    liveSnapActive(maskAgeMs)) ==
                        AsyncKeyerCompositorFrame::PairedFrame
                    ? &selectedPair->frame
                    : &latestCameraFrame;
#else
            frameForCompositor = &selectedPair->frame;
#endif
          } else {
            frameForCompositor = &latestCameraFrame;
            selectedPair.reset();
          }
          const KeyerRuntimeStats keyerStats = keyerWorker.stats();
          const uint64_t programUseNs = nowNs();
          // Step-down overlap mute, same as the first async block: the pair
          // selection above still runs (cutover freshness), only the
          // published telemetry stays with the fused on-air path.
          if (!g_fusedStepDownOverlapActive) {
            std::lock_guard<std::mutex> lock(state.mutex);
            state.keyerMetrics.maskAgeMs = maskAgeMs;
            state.keyerMetrics.maskAgeAvgMs = maskAgeAverage.value();
            state.keyerMetrics.keyerPublishToProgramMs = latestPair->publishedAtNs > 0u && programUseNs >= latestPair->publishedAtNs
                ? static_cast<double>(programUseNs - latestPair->publishedAtNs) / 1000000.0
                : -1.0;
            state.keyerMetrics.programFrameIntervalMs = programFrameIntervalMs;
            state.keyerMetrics.droppedFrames = keyerStats.droppedFramesTotal;
            state.keyerMetrics.skippedFrames = keyerStats.skippedFramesTotal;
            state.keyerMetrics.droppedFramesPerSec = keyerStats.droppedFramesPerSec;
            state.keyerMetrics.keyerFps = keyerStats.keyerFps;
            if (pairIsUsable && latestPair->mask.emptyValid) {
              // Confirmed-empty subject (Option A): see the first block.
              setMeetingDegradationStage(state, "no_subject");
              state.staleMaskActive = false;
            } else if (pairIsUsable) {
#if defined(_WIN32)
              if (retention == MaskRetentionDecision::StaleHold) {
                setMeetingDegradationStage(state, "stale_hold");
                state.staleMaskActive = true;
              } else {
                setMeetingDegradationStage(
                    state, maskAgeMs < keyerSettings.degradation.freshMaskAgeMs
                               ? "fresh"
                               : "paired");
                state.staleMaskActive = maskAgeMs >= keyerSettings.degradation.freshMaskAgeMs;
              }
#else
              setMeetingDegradationStage(
                  state, maskAgeMs < keyerSettings.degradation.freshMaskAgeMs
                             ? "fresh"
                             : "paired");
              state.staleMaskActive = maskAgeMs >= keyerSettings.degradation.freshMaskAgeMs;
#endif
            } else {
              setMeetingDegradationStage(state, "passthrough");
              state.staleMaskActive = true;
            }
          }
        }
      }

      const bool hasNewUsableKeyerPair = selectedPair != nullptr && selectedPair->publishedAtNs > lastUsedKeyerPublishedNs;
      shouldRenderProgram = shouldRenderProgram ||
          programWorkDue ||
          hasNewUsableKeyerPair;
      if (runtime.mode == "idle" && !outputConsumerActive && !shouldRenderProgram) {
        std::this_thread::sleep_for(kIdleSleep);
        nextFrameAt = std::chrono::steady_clock::now();
        continue;
      }
      if (staticTickMayIdle(runtime.mode, shouldRenderProgram, staticHeartbeatDue,
                            previewPublishGate)) {
        std::this_thread::sleep_for(kStaticPollInterval);
        nextFrameAt = std::chrono::steady_clock::now();
        continue;
      }

      // Live-frame edge-snap: the selected keyer pair carries the OLDER frame it
      // was computed on. Compositing that old frame is what the user sees as
      // latency on motion. Instead composite the LIVE camera frame and snap the
      // (slightly old) mask onto its real edges with the guided filter, so the
      // boundary is re-locked to the current frame every program frame. Only
      // runs when a genuinely fresher live frame exists (else it is a no-op);
      // the still path is untouched. Falls back to the paired mask on any issue.
      AlphaMask liveRefinedMask;
      AlphaMask fallbackKeyerMask;
      const AlphaMask *maskForCompositor =
          selectedPair != nullptr ? &selectedPair->mask : nullptr;
#if defined(_WIN32)
      if (maskForCompositor == nullptr && hasCameraFrame && snapshot.keyerEnabled &&
          asyncPathActive && !latestCameraFrame.rgba.empty() &&
          selectRetainedOrEmptyMaskForLiveKeyer(
              lastGoodMask, latestCameraFrame.timestampNs,
              latestCameraFrame.width, latestCameraFrame.height,
              fallbackKeyerMask)) {
        frameForCompositor = &latestCameraFrame;
        maskForCompositor = &fallbackKeyerMask;
      }
#endif
      // Confirmed-empty masks skip the snap entirely (refining zeros is
      // wasted work); the pair's flagged zero mask goes to the compositor.
      if (fusedKeyerWorkDue && runtime.vcamClients == 0 &&
          selectedPair != nullptr && snapshot.keyerEnabled && hasCameraFrame &&
          !latestCameraFrame.rgba.empty() && !selectedPair->mask.alpha.empty() &&
          !selectedPair->mask.emptyValid && guidedRefineAvailable()) {
        const bool fresherFrame =
            latestCameraFrame.timestampNs > selectedPair->frame.timestampNs;
        // Age of the mask relative to the frame we would composite: the mask's
        // timestamp is the frame it was computed on, so this matches the async
        // maskAgeMs above. Gates the Auto live-snap (stale mask -> no snap).
        const double maskAgeMs =
            fresherFrame
                ? static_cast<double>(latestCameraFrame.timestampNs -
                                      selectedPair->mask.timestampNs) /
                      1000000.0
                : 0.0;
        // Edge-live carries no worker-side refine, so it must clean the edge on
        // EVERY frame — otherwise the edge quality beats in and out as keyer and
        // program fps drift through phase (~1Hz). The plain live-snap only needs
        // to run when a fresher frame exists (else the paired mask already
        // carries the worker refine).
        const bool run =
            edgeLiveEnabled() ? true
                              : (liveSnapActive(maskAgeMs) && fresherFrame);
        if (run) {
          liveRefinedMask = selectedPair->mask;  // pair is shared/immutable
          // Guide with the live frame when we have a fresher one (motion-
          // aligned); otherwise the mask's own paired frame (still cleans the
          // edge, no beat).
          const VideoFrame &guide =
              fresherFrame ? latestCameraFrame : selectedPair->frame;
#if defined(_WIN32)
          // GPU guided refine (BROADIFY_MEETING_GPU_GUIDED=1): same math on
          // the D3D11 device; the CPU refine stays as fallback and reference.
          const auto guidedStart = std::chrono::steady_clock::now();
          if (!(d3d11GuidedRefineAvailable() &&
                guidedRefineMaskD3D11(liveRefinedMask, guide))) {
            guidedRefineMask(liveRefinedMask, guide);
          }
          stageGuidedRefineMs +=
              elapsedMs(guidedStart, std::chrono::steady_clock::now());
#else
          guidedRefineMask(liveRefinedMask, guide);
#endif
          // The guided snap aligns the edge but leaves it soft (bleed); sharpen
          // it into a crisp boundary in edge-live mode.
          if (edgeLiveEnabled()) {
            sharpenAlphaEdge(liveRefinedMask);
          }
          if (!liveRefinedMask.alpha.empty()) {
            if (fresherFrame) {
              // KEY-02: the refined mask belongs to the CURRENT frame now.
              // The GPU compositors cache mask uploads by timestampNs
              // (metal_compositor / d3d11_compositor) - with the old paired
              // stamp they would keep compositing the stale texture.
              liveRefinedMask.timestampNs = latestCameraFrame.timestampNs;
              frameForCompositor = &latestCameraFrame;
            }
            maskForCompositor = &liveRefinedMask;
          }
        }
      }

      // Fused synchronous GPU keyer: key the CURRENT frame now (mask age 0) via
      // the native CoreML keyer, overriding the async selection. Falls back to
      // whatever the async path chose on any failure.
      AlphaMask fusedMask;
#if defined(__APPLE__)
      static AlphaMask lastAppleFusedMask;
      static int lastAppleFusedCameraIndex = -1;
      static uint32_t lastAppleFusedSourceWidth = 0u;
      static uint32_t lastAppleFusedSourceHeight = 0u;
      const int currentAppleCameraIndex = camera.activeCameraIndex();
      const auto clearAppleFusedMask = [&] {
        lastAppleFusedMask = AlphaMask{};
        lastAppleFusedCameraIndex = currentAppleCameraIndex;
        lastAppleFusedSourceWidth =
            hasCameraFrame ? latestCameraFrame.width : 0u;
        lastAppleFusedSourceHeight =
            hasCameraFrame ? latestCameraFrame.height : 0u;
      };
      if (!snapshot.keyerEnabled || !gpuPipelineEnabled() ||
          (lastAppleFusedCameraIndex != -1 &&
           lastAppleFusedCameraIndex != currentAppleCameraIndex) ||
          (!lastAppleFusedMask.alpha.empty() && hasCameraFrame &&
           lastAppleFusedSourceWidth != 0u &&
           lastAppleFusedSourceHeight != 0u &&
           (lastAppleFusedSourceWidth != latestCameraFrame.width ||
            lastAppleFusedSourceHeight != latestCameraFrame.height))) {
        clearAppleFusedMask();
      }
      const double appleRetainedMaskAgeMs =
          (!lastAppleFusedMask.alpha.empty() &&
           latestCameraFrame.timestampNs >= lastAppleFusedMask.timestampNs)
              ? static_cast<double>(latestCameraFrame.timestampNs -
                                    lastAppleFusedMask.timestampNs) /
                    1000000.0
              : 0.0;
      if (gpuPipelineEnabled() &&
          shouldUseRetainedMaskWhenFusedSkipped(
              fusedKeyerWorkDue, hasCameraFrame, snapshot.keyerEnabled,
              !lastAppleFusedMask.alpha.empty(), maskForCompositor != nullptr) &&
          !latestCameraFrame.rgba.empty() &&
          selectRetainedOrEmptyMaskForLiveKeyer(
              lastAppleFusedMask, latestCameraFrame.timestampNs,
              latestCameraFrame.width, latestCameraFrame.height, fusedMask,
              kWarmupRetainedMaskAgeMs) &&
          appleRetainedMaskAgeMs <= kWarmupRetainedMaskAgeMs &&
          !(fusedMask.emptyValid && !lastAppleFusedMask.emptyValid)) {
        frameForCompositor = &latestCameraFrame;
        maskForCompositor = &fusedMask;
        shouldRenderProgram = true;
        std::lock_guard<std::mutex> lock(state.mutex);
        setMeetingDegradationStage(
            state, fusedMask.emptyValid ? "no_subject" : "fused_reused");
        state.staleMaskActive = !fusedMask.emptyValid &&
                                appleRetainedMaskAgeMs >
                                    keyerSettings.degradation.freshMaskAgeMs;
      } else if (!lastAppleFusedMask.alpha.empty() &&
                 appleRetainedMaskAgeMs > kWarmupRetainedMaskAgeMs) {
        clearAppleFusedMask();
      }
      if (gpuPipelineEnabled() && fusedKeyerWorkDue && hasCameraFrame && snapshot.keyerEnabled &&
          !latestCameraFrame.rgba.empty()) {
        static CoreMLKeyer fusedKeyer(options.modelsDir);
        KeyerResult fused = fusedKeyer.apply(latestCameraFrame, keyerSettings);
        if (!fused.status.fallbackActive && !fused.mask.alpha.empty()) {
          g_fusedKeyerDegraded = false;
          {
            // Fused keyer healthy again: stop reporting the Vision takeover.
            std::lock_guard<std::mutex> lock(state.mutex);
            state.fusedDegradedReason.clear();
          }
          fusedMask = std::move(fused.mask);
          // Dropout guard only (no EMA): keeps the tuned macOS look, but a
          // model dropout no longer blanks the presenter for a frame (KEY-03).
          const std::optional<CameraCaptureFormat> cameraFormat =
              camera.programCaptureFormat();
          stabilizeFusedMask(
              fusedMask, /*applyEma=*/false,
              static_cast<int>(fusedKeyerHoldScale(
                  targetFps, cameraFormat ? cameraFormat->fps : targetFps)));
          lastAppleFusedMask = fusedMask;
          lastAppleFusedCameraIndex = currentAppleCameraIndex;
          lastAppleFusedSourceWidth = latestCameraFrame.width;
          lastAppleFusedSourceHeight = latestCameraFrame.height;
          frameForCompositor = &latestCameraFrame;
          maskForCompositor = &fusedMask;
          shouldRenderProgram = true;
          updateMeetingKeyerStatus(state, fused.status);
          std::lock_guard<std::mutex> lock(state.mutex);
          state.keyerMetrics.maskAgeMs = 0.0;
          state.keyerMetrics.maskAgeAvgMs = 0.0;
          setMeetingDegradationStage(state, "fused");
          state.staleMaskActive = false;
        } else {
          // Publish the failure instead of freezing silently (K-03): the
          // status stream now reports fallback_active + reason, and the async
          // Vision fallback starts receiving frames (submit guard above).
          clearAppleFusedMask();
          g_fusedKeyerDegraded = true;
          {
            // Remember WHY the fused keyer is out so the async Vision takeover
            // is reported as a fallback instead of "all good" (B-11).
            std::lock_guard<std::mutex> lock(state.mutex);
            state.fusedDegradedReason = fused.status.fallbackReason.empty()
                                            ? "coreml_inference_failed"
                                            : fused.status.fallbackReason;
          }
          updateMeetingKeyerStatus(state, fused.status);
        }
      }
#elif defined(_WIN32)
      {
        // Auto-degradation governor + inference cadence for the fused path.
        // Program-loop-thread-only statics, like the fused keyer itself.
        // Retained between frames: the post-stabilize / pre-guided-refine
        // matte of the last real inference, its source frame timestamp, and a
        // luma thumbnail of that frame (motion reference for the cadence).
        static KeyerAutoGovernor fusedGovernor(makeFusedGovernorConfig(targetFps));
        static FusedCadenceController fusedCadence(makeFusedCadenceConfig(targetFps));
        static AlphaMask lastFusedRawMask;
        static uint64_t lastFusedInferredTsNs = 0u;
        static LumaThumb lastFusedInferredLuma;
        static LumaThumb currentFrameLuma;
        // Last PUBLISHED (post-postprocess) fused mask: the previous-mask
        // input for the fused postprocess parity (stabilizeAlphaEdges needs
        // temporal continuity). Reset wherever lastFusedRawMask is reset.
        static AlphaMask lastFusedPublishedMask;
        // Warm-handover state (make-before-break tier transitions, see
        // warmHandoverEnabled). The handover machine and the thread holder
        // are program-thread-only; the warmup worker thread communicates
        // exclusively through the two atomics below.
        static TierHandover fusedHandover;
        std::thread &fusedWarmupThread = g_fusedWarmupThreadHolder.thread;
        // true from just before the warmup thread spawns until the LAST
        // statement of its body; the program thread joins ONLY while false,
        // so join() always returns immediately and a running session build
        // (up to ~12s) can never block the program loop.
        std::atomic<bool> &fusedWarmupBusy = g_fusedWarmupBusy;
        // 1 = warmup succeeded, -1 = failed, 0 = none/in flight. Written by
        // the warmup thread before it clears the busy flag.
        std::atomic<int> &fusedWarmupOutcome = g_fusedWarmupOutcome;
        static AsyncModelLoadRetryGate fusedLoadRetryGate;
        // Path label reported last frame. Hoisted from the sticky-label block
        // below so the step-down overlap detection can read which path was on
        // air before the governor demoted.
        static std::string lastReportedPipelineMode;
        fusedGovernor.setFrameOverheadMs(fusedOverheadEmaMs);
        fusedCadence.setFrameOverheadMs(fusedOverheadEmaMs);
        fusedBudgetThresholdMs = fusedGovernor.budgetThresholdMs();
        fusedTierForEvent = governorTierLabel(fusedGovernor.tier());
        fusedCadence.setForceEveryFrame(runtime.vcamClients > 0);
        // Path-transition reset: invoked whenever the ACTIVE keyer path
        // changes between fused (fused_cadence counts as fused), async_lite
        // and off. Clears everything the previous path owned, so the new
        // path can never serve or report the old path's stale masks/metrics
        // (before this, a lite->fused step-up left the worker's last pair in
        // place and the async telemetry block kept reporting its unbounded
        // age). Metrics fields the new path does not own are parked at -1
        // (counters at 0) until it writes them. Governor learning
        // (tier/backoffs) survives on purpose - it caused the transition.
        // preserveWorkerPair: set on a clean make-before-break cutover
        // (fused -> async_lite with the worker's first pair already
        // published). That pair IS the new path's first output — clearing it
        // would re-open the exact un-keyed gap the overlap just bridged, so
        // only the fused-side and telemetry state is reset then.
        const auto resetKeyerPathState = [&](bool preserveWorkerPair = false) {
          if (!preserveWorkerPair) {
            keyerWorker.clear();
          }
          maskAgeAverage.clear();
          asyncMaskRetention.reset();
          fusedCadence.reset();
          lastFusedRawMask = AlphaMask{};
          lastFusedInferredTsNs = 0u;
          lastFusedInferredLuma = LumaThumb{};
          lastFusedPublishedMask = AlphaMask{};
#if defined(_WIN32)
          resetGuidedRefineD3D11History();
#endif
          fusedSubjectPresenceTracker().reset();
          fusedStabilizerState().reset();
          std::lock_guard<std::mutex> lock(state.mutex);
          state.keyerMetrics.keyerPublishToProgramMs = -1.0;
          state.keyerMetrics.maskAgeAvgMs = -1.0;
          state.keyerMetrics.keyerFps = -1.0;
          state.keyerMetrics.keyerProcessingMs = -1.0;
          state.keyerMetrics.keyerInputAgeMs = -1.0;
          state.keyerMetrics.droppedFramesPerSec = -1.0;
          state.keyerMetrics.droppedFrames = 0u;
          state.keyerMetrics.skippedFrames = 0u;
        };
        std::string fusedPipelineModeLabel;
        // Effective performance mode driving the keyer this frame (empty on
        // guard-skip frames; sticky in state like the pipeline label).
        std::string fusedActiveMode;
        // Set on the frame a step-down overlap cuts over with a fresh worker
        // pair: the path-transition reset below then keeps the worker state.
        bool preserveWorkerOnCutover = false;
        const auto selectLiveFusedFallbackMask =
            [&lastGoodMask, &latestCameraFrame](AlphaMask &selectedMask) {
          const AlphaMask &retained =
              !lastFusedPublishedMask.alpha.empty() ? lastFusedPublishedMask
                                                    : lastGoodMask;
          return selectRetainedOrEmptyMaskForLiveKeyer(
              retained, latestCameraFrame.timestampNs, latestCameraFrame.width,
              latestCameraFrame.height, selectedMask, kWarmupRetainedMaskAgeMs);
        };
        const auto refineLiveFusedFallbackMask =
            [&latestCameraFrame, &stageGuidedRefineMs](AlphaMask &selectedMask) {
          if (!selectedMask.alpha.empty() && !selectedMask.emptyValid) {
            const auto guidedStart = std::chrono::steady_clock::now();
            if (!(d3d11GuidedRefineAvailable() &&
                  guidedRefineMaskD3D11(selectedMask, latestCameraFrame))) {
              guidedRefineMask(selectedMask, latestCameraFrame);
            }
            stageGuidedRefineMs +=
                elapsedMs(guidedStart, std::chrono::steady_clock::now());
            selectedMask.timestampNs = latestCameraFrame.timestampNs;
          }
        };
        if (gpuPipelineEnabled() && !fusedKeyerWorkDue && hasCameraFrame &&
            snapshot.keyerEnabled && !asyncPathActive &&
            !latestCameraFrame.rgba.empty() &&
            maskForCompositor == nullptr &&
            selectLiveFusedFallbackMask(fusedMask)) {
          frameForCompositor = &latestCameraFrame;
          refineLiveFusedFallbackMask(fusedMask);
          maskForCompositor = &fusedMask;
        }
        if (gpuPipelineEnabled() && fusedKeyerWorkDue && hasCameraFrame && snapshot.keyerEnabled &&
            !latestCameraFrame.rgba.empty()) {
          // Synchronous keyer on the CURRENT frame -> mask age 0. The raw
          // MODNet matte carries no refine, so snap its edge onto the current
          // frame with the same GPU guided filter the live-snap path uses (CPU
          // guided as fallback). The async worker self-parks (submit guard above),
          // so this dedicated instance is the only live inference session.
          // Backend via the matting factory (DirectML MODNet, or OpenVINO on
          // Intel GPU/NPU when compiled in) - the SAME factory as KeyerChain's
          // async keyer, so both sites always run the same backend.
          static const std::unique_ptr<MattingKeyer> fusedKeyer = [&]() {
            MattingBackendOptions backendOptions =
                makeMattingBackendOptionsFromEnv(options.modelsDir);
            backendOptions.loadInApply = false;
            return createMattingKeyer(backendOptions);
          }();
          const auto fusedNow = std::chrono::steady_clock::now();
          if (!fusedWarmupBusy.load(std::memory_order_acquire) &&
              fusedWarmupThread.joinable()) {
            // The thread body finished (busy is cleared last): join returns
            // immediately and the outcome is stable. This is intentionally
            // independent of governor/warm-handover toggles because the same
            // thread also owns async first-load retries.
            fusedWarmupThread.join();
            if (fusedHandover.phase() == TierHandover::Phase::Warming) {
              fusedHandover.completeWarmup(
                  fusedWarmupOutcome.load(std::memory_order_relaxed) == 1);
            }
            fusedWarmupOutcome.store(0, std::memory_order_relaxed);
          }
          const bool governorAutoEnabled = autoDegradeEnabled();
          if (governorAutoEnabled) {
            // Program-frame state for the step-up guard: a fused climb that
            // would push an in-budget program frame over budget is not taken
            // (the measured overrun step-down would undo it).
            fusedGovernor.setProgramFrameState(fusedBudgetOverrunReporter.emaMs(),
                                               fusedReporterBudgetMs,
                                               fusedLastInferenceTensorMs);
            fusedGovernor.maybeStepUp(fusedNow);
            // Sustained program-loop budget overrun observed last frame: shed
            // one fused tier (CPU overload the GPU-cost samples cannot see).
            // Default (Measured): only when the measured-cost projection of
            // the lower tier fits the budget; "always" keeps the
            // unconditional step-down.
            if (fusedProgramOverrunPending) {
              fusedProgramOverrunPending = false;
              if (overrunStepDownMode() == OverrunStepDownMode::Always) {
                fusedGovernor.noteProgramBudgetOverrun(fusedNow);
              } else {
                const OverrunOutcome overrunOutcome =
                    fusedGovernor.noteProgramBudgetOverrun(
                        fusedNow, fusedProgramOverrunSample);
                if (overrunOutcome.decision == OverrunDecision::NotTierBound) {
                  // Tier unchanged by construction: report the tier the
                  // projection was made for.
                  emitHelperEvent(
                      "{\"type\":\"keyer_overrun_stepdown_skipped\",\"tier\":\"" +
                      std::string(governorTierLabel(fusedGovernor.tier())) +
                      "\",\"program_frame_ema_ms\":" +
                      std::to_string(fusedProgramOverrunSample.programFrameEmaMs) +
                      ",\"budget_ms\":" +
                      std::to_string(fusedProgramOverrunSample.budgetMs) +
                      ",\"session_run_ms\":" +
                      std::to_string(fusedProgramOverrunSample.sessionRunMs) +
                      ",\"tensor_ms\":" +
                      std::to_string(fusedProgramOverrunSample.tensorMs) +
                      ",\"estimated_savings_ms\":" +
                      std::to_string(overrunOutcome.estimatedSavingsMs) +
                      ",\"projected_ms\":" +
                      std::to_string(overrunOutcome.projectedMs) + "}");
                }
              }
            }
            // Seed once from the session-build warmup probe (median steady
            // inference cost at the 512 shape); available after the first
            // apply() loaded the session, so seeding lands one frame later.
            // Skipped while a warm-handover warmup is in flight: status()
            // takes the keyer mutex the warmup thread holds for the whole
            // session build — polling it here would block the program loop
            // for exactly the stall the warm handover exists to avoid.
            // fusedWarmupBusy — not the handover phase — is the true "the
            // warmup thread may still hold the keyer mutex" signal: a keyer
            // disable during warmup resets the handover to Idle (and the
            // governor, un-seeding it) while the thread keeps building the
            // session, so the phase check alone is not airtight.
            if (!fusedGovernor.seeded() &&
                fusedHandover.phase() != TierHandover::Phase::Warming &&
                !fusedWarmupBusy.load(std::memory_order_acquire)) {
              const KeyerStatus keyerStatus = fusedKeyer->status();
              // Tell the governor which fused tier sessions actually exist
              // (default prebuild is 512+256 - Balanced320 is usually a
              // phantom) so ladder moves and seeds skip unavailable tiers.
              fusedGovernor.setFusedTierAvailability(
                  keyerStatus.tierBuilt512, keyerStatus.tierBuilt320,
                  keyerStatus.tierBuilt256);
              if (keyerStatus.probeInferenceMs256 > 0.0) {
                fusedGovernor.seedMeasuredProbes(
                    keyerStatus.probeInferenceMs512,
                    keyerStatus.probeInferenceMs320,
                    keyerStatus.probeInferenceMs256);
              } else if (keyerStatus.probeInferenceMs > 0.0) {
                fusedGovernor.seedProbe(keyerStatus.probeInferenceMs);
              }
            }
            // The governor drives the fused input resolution unless the env
            // performance pin is set (applied right below). ModnetKeyer
            // rebuilds its DML session safely on a size change.
            if (fusedKeyerPerformancePin().empty()) {
              keyerSettings.performanceMode = fusedGovernor.performanceModeForTier();
            }
            setGuidedWorkWidthTierCap(
                guidedWorkWidthCapForTier(fusedGovernor.tier()));
          }
          // The env performance pin (A/B testing) wins over the governor AND
          // over the webapp mode, with or without auto-degradation. Applied
          // before the warmups below, so the fused apply(), the warmups and
          // the telemetry (fusedActiveMode, active_performance_mode) all
          // run/report the pinned mode.
          const std::string &performancePin = fusedKeyerPerformancePin();
          if (!performancePin.empty()) {
            keyerSettings.performanceMode = performancePin;
          }
          // Warm-handover step-up management (make-before-break): poll the
          // one-shot warmup thread, commit/cancel the governor's deferred
          // Lite -> fused step-up, and start a new warmup when the governor
          // approved one. While warming, the tier stays Lite256 and the async
          // worker stays on air untouched.
          if (governorAutoEnabled && warmHandoverEnabled()) {
            if (fusedHandover.consumeWarmupSuccess()) {
              // Perform the existing transition on the program thread: the
              // tier commit routes this very frame into the fused branch,
              // whose apply() now finds a warm session; the label change then
              // triggers the standard path-transition reset below.
              fusedGovernor.commitLiteStepUp(fusedNow);
            } else if (fusedHandover.consumeWarmupFailure()) {
              // Treat like a wrong estimate: step-up holdoff doubling + dwell
              // restart (the governor's existing backoff semantics).
              fusedGovernor.cancelLiteStepUp(fusedNow);
            }
            if (fusedGovernor.liteStepUpPending() &&
                fusedHandover.phase() == TierHandover::Phase::Idle &&
                !fusedWarmupBusy.load(std::memory_order_acquire) &&
                !fusedWarmupThread.joinable()) {
              // Warm the mode the fused tier will actually run: after a Lite
              // step-up the governor drives "performance"; an env performance
              // pin wins (the governor does not drive the mode then). The
              // fused keyer instance is idle in the Lite tier (apply() only
              // runs in the fused branch below), so the warmup thread has the
              // instance to itself under the keyer's internal mutex.
              const std::string warmupMode =
                  fusedKeyerPerformanceOverrideActive()
                      ? keyerSettings.performanceMode
                      : std::string("performance");
              fusedHandover.beginWarmup(fusedNow);
              fusedWarmupOutcome.store(0, std::memory_order_relaxed);
              fusedWarmupBusy.store(true, std::memory_order_release);
              MattingKeyer *const keyerForWarmup = fusedKeyer.get();
              try {
                fusedWarmupThread =
                    std::thread([keyerForWarmup, warmupMode]() {
                      bool warmupOk = false;
                      try {
                        warmupOk =
                            keyerForWarmup->warmupForPerformanceMode(warmupMode);
                      } catch (...) {
                        warmupOk = false;
                      }
                      g_fusedWarmupOutcome.store(warmupOk ? 1 : -1,
                                               std::memory_order_relaxed);
                      // MUST stay the last statement: the program thread only
                      // joins after observing busy == false.
                      g_fusedWarmupBusy.store(false, std::memory_order_release);
                    });
              } catch (...) {
                // Thread creation failed: treat as a failed warmup (the
                // wrong-estimate path fires on the next frame).
                fusedWarmupBusy.store(false, std::memory_order_release);
                fusedHandover.completeWarmup(false);
              }
            }
          }
          if (!fusedWarmupBusy.load(std::memory_order_acquire) &&
              !fusedWarmupThread.joinable()) {
            const KeyerStatus keyerStatus = fusedKeyer->status();
            if (fusedLoadRetryGate.shouldStartWarmup(
                    keyerStatus, fusedNow,
                    fusedWarmupBusy.load(std::memory_order_acquire),
                    fusedWarmupThread.joinable())) {
              fusedWarmupOutcome.store(0, std::memory_order_relaxed);
              fusedWarmupBusy.store(true, std::memory_order_release);
              MattingKeyer *const keyerForWarmup = fusedKeyer.get();
              const std::string warmupMode = keyerSettings.performanceMode;
              try {
                fusedWarmupThread = std::thread([keyerForWarmup, warmupMode]() {
                  bool warmupOk = false;
                  try {
                    warmupOk =
                        keyerForWarmup->warmupForPerformanceMode(warmupMode);
                  } catch (...) {
                    warmupOk = false;
                  }
                  g_fusedWarmupOutcome.store(warmupOk ? 1 : -1,
                                           std::memory_order_relaxed);
                  g_fusedWarmupBusy.store(false, std::memory_order_release);
                });
              } catch (...) {
                fusedWarmupBusy.store(false, std::memory_order_release);
                fusedWarmupOutcome.store(-1, std::memory_order_relaxed);
              }
            }
          }
          // The busy flag — not the handover phase — signals "the warmup
          // thread may still hold the fused keyer's mutex": a keyer disable
          // during an in-flight warmup resets the handover to Idle (and the
          // governor entirely) while the session build keeps running for up
          // to ~12 s. While set, any status()/apply() on the fused keyer
          // could block the program loop for the rest of that build, so the
          // frame is served exactly like a Warming frame below: async path
          // on air, no fused keyer calls. Read AFTER the join-poll above, so
          // a finished thread is reclaimed (and the flag observed cleared)
          // on this very frame.
          const bool fusedWarmupInFlight =
              fusedWarmupBusy.load(std::memory_order_acquire);
          // While the governor parks the keyer in async-lite, pin the fast
          // profile on the worker's chain: at ~11 reused masks/s the mask AGE
          // dominates perceived ghosting, so the younger 256-class mask beats
          // the finer 320 one. Cleared automatically outside the lite tier.
          // Lite256 AND Off pin the worker to the 256 session: Off is the tier
          // for machines too slow even for async 256, so running the webapp
          // mode there would make the reduced cadence slower, not faster.
          keyerWorker.setGovernorPerformanceFloor(
              governorAutoEnabled &&
              (fusedGovernor.wantsAsyncLite() || fusedGovernor.wantsOff()));
          // What actually drives the keyer now: the governor's tier (which is
          // also the async-lite floor, "performance"), the env pin when it is
          // active (applied above, with or without auto-degradation), or the
          // webapp mode when auto-degradation is off.
          fusedActiveMode = keyerSettings.performanceMode;
          if (governorAutoEnabled && fusedGovernor.wantsOff()) {
            // Even async 256 inference is too slow for normal cadence. Keep
            // it running at reduced cadence so Off is never a frozen hold.
            g_fusedKeyerDegraded = true;
            g_fusedKeyerOffReducedActive = true;
            // A Lite -> Off step-down aborts any step-down overlap in flight
            // (a Warming phase is left to the poll block above; its outcome
            // commits as a no-op because the step-down cleared the pending
            // step-up in the governor).
            if (fusedHandover.phase() == TierHandover::Phase::Overlap) {
              fusedHandover.finishOverlap();
            }
            selectedPair = keyerWorker.copyLatest();
            frameForCompositor = &latestCameraFrame;
            fusedMask = AlphaMask{};
            bool offPairUsable = false;
            double offMaskAgeMs = 0.0;
            MaskRetentionDecision offRetention = MaskRetentionDecision::Passthrough;
            if (selectedPair != nullptr) {
              if (latestCameraFrame.timestampNs >= selectedPair->frame.timestampNs) {
                offMaskAgeMs = static_cast<double>(
                    latestCameraFrame.timestampNs - selectedPair->frame.timestampNs) /
                    1000000.0;
              }
              offRetention = asyncMaskRetention.decide(
                  latestCameraFrame.timestampNs, selectedPair->publishedAtNs,
                  offMaskAgeMs,
                  std::max(0.0, keyerSettings.degradation.maxMaskAgeMs),
                  keyerWorker.alive());
              offPairUsable =
                  offRetention != MaskRetentionDecision::Passthrough;
            }
            if (offPairUsable) {
              fusedMask = selectedPair->mask;
              lastGoodMask = fusedMask;
            } else if (!lastGoodMask.alpha.empty()) {
              (void)selectRetainedOrEmptyMaskForLiveKeyer(
                  lastGoodMask, latestCameraFrame.timestampNs,
                  latestCameraFrame.width, latestCameraFrame.height,
                  fusedMask);
            }
            if (fusedMask.alpha.empty()) {
              (void)selectRetainedOrEmptyMaskForLiveKeyer(
                  AlphaMask{}, latestCameraFrame.timestampNs,
                  latestCameraFrame.width, latestCameraFrame.height,
                  fusedMask);
            }
            if (!fusedMask.alpha.empty() && !fusedMask.emptyValid) {
              const auto guidedStart = std::chrono::steady_clock::now();
              if (!(d3d11GuidedRefineAvailable() &&
                    guidedRefineMaskD3D11(fusedMask, latestCameraFrame))) {
                guidedRefineMask(fusedMask, latestCameraFrame);
              }
              stageGuidedRefineMs +=
                  elapsedMs(guidedStart, std::chrono::steady_clock::now());
              fusedMask.timestampNs = latestCameraFrame.timestampNs;
            }
            maskForCompositor = &fusedMask;
            KeyerStatus offStatus;
            offStatus.activeKeyer = "modnet";
            offStatus.backend = "modnet";
            offStatus.qualityMode = keyerSettings.qualityMode;
            offStatus.fallbackActive = true;
            offStatus.fallbackReason = "gpu_too_slow";
            updateMeetingKeyerStatus(state, offStatus);
            {
              std::lock_guard<std::mutex> lock(state.mutex);
              state.keyerDegraded = true;
              setMeetingDegradationStage(
                  state, fusedMask.emptyValid ? "background_only"
                                              : offRetention == MaskRetentionDecision::StaleHold
                                                    ? "stale_hold"
                                                    : "off_reduced");
              state.staleMaskActive = !fusedMask.emptyValid;
              state.keyerMetrics.maskAgeMs = offMaskAgeMs;
            }
            fusedPipelineModeLabel = fusedGovernor.pipelineModeLabel(false);
          } else if (governorAutoEnabled && fusedGovernor.wantsAsyncLite()) {
            g_fusedKeyerOffReducedActive = false;
            // Fused inference cannot hold frame rate even at 256: hand the
            // keyer to the async worker (mask reuse keeps the program at
            // frame rate) via the existing degradation mechanism. The flag
            // clears automatically once an estimate-based step-up leaves the
            // tier and the fused path runs (and succeeds) again.
            g_fusedKeyerDegraded = true;
            // Feed the async worker's measured inference cost into the
            // governor: the Lite256 EMA is what the estimate-based step-up
            // (and the Lite -> Off guard) judges — the LIVE cost under GPU
            // contention, not the isolated benchmark. One sample per
            // published pair (deduped by the monotonic publish stamp). The
            // cost travels ON the pair: reading state.inferenceMs here could
            // pair a fresh publish stamp with a stale pre-demotion value,
            // because the worker publishes the pair before it writes the
            // matching status.
            static uint64_t lastAsyncSampledPublishNs = 0u;
            uint64_t latestLitePublishNs = 0u;
            if (const std::shared_ptr<const PairedKeyerFrame> litePair =
                    keyerWorker.copyLatest()) {
              latestLitePublishNs = litePair->publishedAtNs;
              if (litePair->publishedAtNs != 0u &&
                  litePair->publishedAtNs != lastAsyncSampledPublishNs) {
                lastAsyncSampledPublishNs = litePair->publishedAtNs;
                if (litePair->sessionRunMs > 0.0) {
                  fusedGovernor.addSample(litePair->sessionRunMs, fusedNow);
                }
              }
            }
            // Make-before-break step-down: on the first async-lite frame
            // after a fused epoch, keep the fused keyer ON AIR until the
            // worker publishes its first pair (bounded overlap), then cut
            // over. Overlap frames keep reporting "fused" — honest (fused is
            // what composites) and it defers the sticky path-transition
            // reset below to the exact cutover frame.
            // !fusedWarmupInFlight: never start a bridge whose apply() could
            // block on the keyer mutex a leftover warmup thread holds
            // (unreachable by construction today — busy implies the fused
            // path did not run last frame — but kept airtight).
            if (runtime.vcamClients == 0 && warmHandoverEnabled() &&
                !fusedWarmupInFlight &&
                fusedHandover.phase() == TierHandover::Phase::Idle &&
                canonicalKeyerPathLabel(lastReportedPipelineMode) == "fused") {
              fusedHandover.beginOverlap(nowNs(), fusedNow);
            }
            bool overlapBridgesThisFrame = false;
            if (fusedHandover.phase() == TierHandover::Phase::Overlap) {
              if (fusedHandover.cutoverDue(latestLitePublishNs, fusedNow)) {
                // Cut over now. A fresh pair means the worker state is the
                // NEW path's first output and must survive the transition
                // reset; the timeout path keeps today's full reset.
                preserveWorkerOnCutover =
                    fusedHandover.pairArrivedSinceOverlapStart(
                        latestLitePublishNs);
                fusedHandover.finishOverlap();
              } else {
                overlapBridgesThisFrame = true;
              }
            }
            if (overlapBridgesThisFrame) {
              // Same chain as the fused branch (EMA stabilize -> guided
              // refine -> postprocess parity) while the async worker warms up
              // in parallel; g_fusedKeyerDegraded stays true so the worker
              // keeps receiving frames. The inference cost is NOT fed to the
              // governor: the Lite EMA must track the ASYNC worker's cost
              // (basis of the next step-up estimate), not the known-over-
              // budget fused cost that caused this demotion. The tier is
              // Lite256, so keyerSettings.performanceMode is "performance" =
              // the same 256 input the demoted fused tier ran -> apply()
              // never rebuilds the session here.
              KeyerResult fused =
                  fusedKeyer->apply(latestCameraFrame, keyerSettings);
              if (!fused.status.fallbackActive && !fused.mask.alpha.empty()) {
                fusedMask = std::move(fused.mask);
                stabilizeFusedMask(fusedMask, fusedSmootherEmaEnabled(),
                                   /*holdScale=*/1);
                lastGoodMask = fusedMask;
                const auto guidedStart = std::chrono::steady_clock::now();
                if (!(d3d11GuidedRefineAvailable() &&
                      guidedRefineMaskD3D11(fusedMask, latestCameraFrame))) {
                  guidedRefineMask(fusedMask, latestCameraFrame);
                }
                stageGuidedRefineMs +=
                    elapsedMs(guidedStart, std::chrono::steady_clock::now());
                if (fusedPostprocessEnabled() && !fusedMask.emptyValid) {
                  const auto postprocessStart = std::chrono::steady_clock::now();
                  postprocessAlpha(fusedMask, lastFusedPublishedMask,
                                   keyerSettings, 0.0, /*fusedPath=*/true,
                                   fused.status.metrics);
                  stagePostprocessMs += elapsedMs(
                      postprocessStart, std::chrono::steady_clock::now());
                  lastFusedPublishedMask = fusedMask;
                }
                frameForCompositor = &latestCameraFrame;
                maskForCompositor = &fusedMask;
                shouldRenderProgram = true;
                updateMeetingKeyerStatus(state, fused.status);
                fusedInferenceRanThisFrame =
                    fused.status.metrics.sessionRunMs > 0.0;
                fusedInferenceSessionRunMs = fused.status.metrics.sessionRunMs;
                fusedInferenceTensorMs = fused.status.metrics.tensorMs;
                fusedInferenceTier = fusedGovernor.tier();
                fusedPipelineModeLabel = "fused";
                std::lock_guard<std::mutex> lock(state.mutex);
                state.keyerMetrics.maskAgeMs = 0.0;
                state.keyerMetrics.maskAgeAvgMs = 0.0;
                state.keyerMetrics.keyerPublishToProgramMs = -1.0;
                // Async-owned rate: park it while fused bridges the overlap.
                // The async telemetry blocks are muted during Overlap (see
                // g_fusedStepDownOverlapActive), so nothing else keeps this
                // honest — a stale near-zero fps next to stage "fused" is
                // exactly the mixed sample this guards against.
                state.keyerMetrics.keyerFps = -1.0;
                setMeetingDegradationStage(
                    state, fusedMask.emptyValid ? "no_subject" : "fused");
                state.staleMaskActive = false;
              } else {
                // The fused keyer cannot bridge the overlap (inference
                // failed): cut over immediately — today's behavior — and let
                // the async block's output stand.
                fusedHandover.finishOverlap();
                updateMeetingKeyerStatus(state, fused.status);
                fusedPipelineModeLabel =
                    fusedGovernor.pipelineModeLabel(false);
              }
            } else {
              fusedPipelineModeLabel = fusedGovernor.pipelineModeLabel(false);
            }
          } else if (fusedWarmupInFlight) {
            g_fusedKeyerOffReducedActive = false;
            // Fused-branch entry gate (see fusedWarmupInFlight above): the
            // governor no longer wants async-lite (typically: it was reset by
            // a keyer disable while a warmup was in flight), but the first
            // fused apply() would block on the keyer mutex the leftover
            // warmup thread may still hold. Serve like a Warming frame: the
            // async worker stays on air (degraded flag keeps feeding it) and
            // the label reports the path that actually composites. No
            // governor samples are fed here — the freshly reset governor
            // must keep its probe seeding (addSample would permanently
            // disable seedProbe). Clears itself: the join-poll above reclaims
            // the thread the frame after its body finishes.
            g_fusedKeyerDegraded = true;
            selectedPair.reset();
            frameForCompositor = &latestCameraFrame;
            if (selectLiveFusedFallbackMask(fusedMask)) {
              refineLiveFusedFallbackMask(fusedMask);
            }
            maskForCompositor = &fusedMask;
            shouldRenderProgram = true;
            {
              std::lock_guard<std::mutex> lock(state.mutex);
              state.keyerReady = false;
              setMeetingDegradationStage(state, "keyer_loading");
              state.staleMaskActive = !fusedMask.emptyValid;
            }
            emitKeyerNotReadyEvent("loading");
            fusedPipelineModeLabel = "async_lite";
          } else {
            g_fusedKeyerOffReducedActive = false;
            downsampleLumaThumb(latestCameraFrame.rgba.data(),
                                latestCameraFrame.width,
                                latestCameraFrame.height, currentFrameLuma);
            const bool hasValidRetainedMask =
                lastFusedInferredTsNs != 0u && !lastFusedRawMask.alpha.empty();
            const double motionScore =
                hasValidRetainedMask && lastFusedInferredLuma.valid()
                    ? meanAbsLumaDiff(currentFrameLuma, lastFusedInferredLuma)
                    : 0.0;
            CadenceDecision cadenceDecision = fusedCadence.decide(
                latestCameraFrame.timestampNs, motionScore,
                hasValidRetainedMask, fusedNow);
            if (!fusedPipelineDepthEnabled()) {
              cadenceDecision.runInference = true;
              cadenceDecision.maskAgeMs = 0.0;
            }
            if (cadenceDecision.runInference) {
              KeyerResult fused = fusedKeyer->apply(latestCameraFrame, keyerSettings);
              if (!fused.status.fallbackActive && !fused.mask.alpha.empty()) {
                g_fusedKeyerDegraded = false;
                fusedMask = std::move(fused.mask);
                // Temporal stabilization FIRST, on the raw matte: the motion-adaptive
                // EMA smooths the per-frame confidence jitter and the collapse guard
                // holds through MODNet dropouts (no "person briefly gone"). The guided
                // refine BELOW then re-snaps the edge to the CURRENT frame, so the EMA
                // never softens the visible boundary -> stable body AND crisp edge
                // (mirrors the async worker's EMA -> live-snap order).
                stabilizeFusedMask(fusedMask, fusedSmootherEmaEnabled(),
                                   /*holdScale=*/1);
                // Retain the stabilized matte BEFORE the guided refine ties
                // its edge to this specific frame; cadence-reused frames
                // re-run the refine against their own (current) frame.
                lastFusedRawMask = fusedMask;
                lastGoodMask = fusedMask;
                lastFusedInferredTsNs = latestCameraFrame.timestampNs;
                lastFusedInferredLuma = currentFrameLuma;
                // Edge glue LAST: re-align the EMA-stabilized matte's edge to the
                // CURRENT frame so the visible boundary stays crisp on motion.
                const auto guidedStart = std::chrono::steady_clock::now();
                if (!(d3d11GuidedRefineAvailable() &&
                      guidedRefineMaskD3D11(fusedMask, latestCameraFrame))) {
                  guidedRefineMask(fusedMask, latestCameraFrame);
                }
                stageGuidedRefineMs +=
                    elapsedMs(guidedStart, std::chrono::steady_clock::now());
                // Postprocess parity with the async worker: apply the
                // user-facing erode/dilate/feather/edge-stabilization chain
                // to the fused matte too (it was silently ignored here).
                // Runs at the guided-refine working resolution (512x288,
                // ~1-3 ms, fits the 33.3 ms grid at fused@256). maskAgeMs=0:
                // this matte was inferred from the CURRENT frame. Skipped
                // for confirmed-empty mattes (nothing to shape).
                if (fusedPostprocessEnabled() && !fusedMask.emptyValid) {
                  const auto postprocessStart = std::chrono::steady_clock::now();
                  postprocessAlpha(fusedMask, lastFusedPublishedMask,
                                   keyerSettings, 0.0, /*fusedPath=*/true,
                                   fused.status.metrics);
                  stagePostprocessMs += elapsedMs(
                      postprocessStart, std::chrono::steady_clock::now());
                  lastFusedPublishedMask = fusedMask;
                }
                frameForCompositor = &latestCameraFrame;
                maskForCompositor = &fusedMask;
                shouldRenderProgram = true;
                updateMeetingKeyerStatus(state, fused.status);
                fusedInferenceRanThisFrame =
                    fused.status.metrics.sessionRunMs > 0.0;
                fusedInferenceSessionRunMs = fused.status.metrics.sessionRunMs;
                fusedInferenceTensorMs = fused.status.metrics.tensorMs;
                // Tier the costs were measured at, read BEFORE addSample()
                // can step down.
                fusedInferenceTier = fusedGovernor.tier();
                if (governorAutoEnabled) {
                  fusedGovernor.addSample(fused.status.metrics.sessionRunMs,
                                          fusedNow);
                }
                fusedCadence.onInferenceCompleted(
                    latestCameraFrame.timestampNs,
                    fused.status.metrics.sessionRunMs, fusedNow);
                fusedPipelineModeLabel =
                    fusedCadence.currentN() > 1 ? "fused_cadence" : "fused";
                std::lock_guard<std::mutex> lock(state.mutex);
                state.keyerMetrics.maskAgeMs = 0.0;
                state.keyerMetrics.maskAgeAvgMs = 0.0;
                // The fused path owns this field and has no publish hop;
                // never let the preserved-merge carry the async value.
                state.keyerMetrics.keyerPublishToProgramMs = -1.0;
                setMeetingDegradationStage(
                    state, fusedMask.emptyValid ? "no_subject" : "fused");
                state.staleMaskActive = false;
              } else {
                // Publish the failure instead of freezing silently (K-03): the
                // status stream now reports fallback_active + reason, and the async
                // fallback path starts receiving frames (submit guard above).
                frameForCompositor = &latestCameraFrame;
                if (selectLiveFusedFallbackMask(fusedMask)) {
                  refineLiveFusedFallbackMask(fusedMask);
                  maskForCompositor = &fusedMask;
                  shouldRenderProgram = true;
                }
                g_fusedKeyerDegraded = true;
                updateMeetingKeyerStatus(state, fused.status);
                if (fused.status.fallbackReason == "loading" ||
                    fused.status.fallbackReason == "not_loaded") {
                  std::lock_guard<std::mutex> lock(state.mutex);
                  state.keyerReady = false;
                  setMeetingDegradationStage(state, "keyer_loading");
                  emitKeyerNotReadyEvent(fused.status.fallbackReason.c_str());
                }
                // The async fallback is the active source until a retry
                // succeeds - report that instead of blanking the pipeline
                // mode to null.
                fusedPipelineModeLabel = "async_lite";
              }
            } else {
              // Cadence skip: reuse the retained raw matte, but still run the
              // per-frame guided refine so the visible edge is snapped to the
              // CURRENT frame. Booked honestly: the mask body is
              // maskAgeMs old ("fused_reused"), only the edge is fresh.
              fusedMask = lastFusedRawMask;
              const auto guidedStart = std::chrono::steady_clock::now();
              if (!(d3d11GuidedRefineAvailable() &&
                    guidedRefineMaskD3D11(fusedMask, latestCameraFrame))) {
                guidedRefineMask(fusedMask, latestCameraFrame);
              }
              stageGuidedRefineMs +=
                  elapsedMs(guidedStart, std::chrono::steady_clock::now());
              // The GPU compositors cache mask uploads by timestampNs; the
              // refined mask belongs to the CURRENT frame now (KEY-02).
              fusedMask.timestampNs = latestCameraFrame.timestampNs;
              // Postprocess parity on reused frames too, with the HONEST
              // mask age: dynamic dilation widens and the edge stabilization
              // age-fades exactly like the async path would for a mask this
              // old. Runs after the timestamp rebase so the temporal chain
              // sees monotonic stamps.
              KeyerMetrics reusedPostprocessMetrics;
              if (fusedPostprocessEnabled() && !fusedMask.emptyValid) {
                const auto postprocessStart = std::chrono::steady_clock::now();
                postprocessAlpha(fusedMask, lastFusedPublishedMask,
                                 keyerSettings, cadenceDecision.maskAgeMs,
                                 /*fusedPath=*/true,
                                 reusedPostprocessMetrics);
                stagePostprocessMs += elapsedMs(
                    postprocessStart, std::chrono::steady_clock::now());
                lastFusedPublishedMask = fusedMask;
              }
              frameForCompositor = &latestCameraFrame;
              maskForCompositor = &fusedMask;
              shouldRenderProgram = true;
              fusedPipelineModeLabel =
                  fusedCadence.currentN() > 1 ? "fused_cadence" : "fused";
              std::lock_guard<std::mutex> lock(state.mutex);
              state.keyerMetrics.maskAgeMs = cadenceDecision.maskAgeMs;
              // Owned by the fused path (see the inference branch).
              state.keyerMetrics.keyerPublishToProgramMs = -1.0;
              if (fusedPostprocessEnabled() && !fusedMask.emptyValid) {
                state.keyerMetrics.maskPostprocessMs =
                    reusedPostprocessMetrics.maskPostprocessMs;
              }
              setMeetingDegradationStage(
                  state, fusedMask.emptyValid ? "no_subject" : "fused_reused");
              state.staleMaskActive = !fusedMask.emptyValid &&
                                      cadenceDecision.maskAgeMs >=
                                          keyerSettings.degradation.freshMaskAgeMs;
            }
          }
        } else if (!snapshot.keyerEnabled) {
          // User disabled the keyer: forget the learned degradation state so
          // a re-enable starts from a clean probe (spec'd reset point). Not
          // reset on camera hiccups - those must not wipe governor learning.
          fusedGovernor.reset();
          setGuidedWorkWidthTierCap(
              guidedWorkWidthCapForTier(fusedGovernor.tier()));
          fusedCadence.reset();
          fusedBudgetOverrunReporter.reset();
          fusedProgramOverrunPending = false;
          fusedLastInferenceTensorMs = -1.0;
          fusedOverheadEmaMs = 0.0;
          lastFusedRawMask = AlphaMask{};
          lastGoodMask = AlphaMask{};
          lastFusedInferredTsNs = 0u;
          lastFusedInferredLuma = LumaThumb{};
          lastFusedPublishedMask = AlphaMask{};
          fusedSubjectPresenceTracker().reset();
          fusedStabilizerState().reset();
          g_fusedKeyerOffReducedActive = false;
          // Warm-handover cleanup: abort any transition; join the warmup
          // thread only when its body already finished (join is immediate
          // then). A still-running session build is left to complete in the
          // background — joining it here would block the program loop for
          // seconds; the busy flag keeps guarding single-flight reuse and
          // its late outcome is discarded (governor reset cleared pending).
          fusedHandover.reset();
          fusedLoadRetryGate.reset();
          if (!fusedWarmupBusy.load(std::memory_order_acquire) &&
              fusedWarmupThread.joinable()) {
            fusedWarmupThread.join();
            fusedWarmupOutcome.store(0, std::memory_order_relaxed);
          }
        }
        // The reported pipeline mode must never blank while the section is
        // active: the guard can skip on camera hiccups (and the failure
        // branch used to leave it empty), which flapped keyer_pipeline_mode
        // to null mid-session. Keep the last reported mode sticky instead;
        // a disabled keyer genuinely clears it (null = not reported).
        // (lastReportedPipelineMode is declared with the fused statics above
        // — the step-down overlap detection reads it.)
        if (fusedPipelineModeLabel.empty() && snapshot.keyerEnabled) {
          fusedPipelineModeLabel = lastReportedPipelineMode;
        }
        if (!snapshot.keyerEnabled) {
          lastReportedPipelineMode.clear();
        } else if (!fusedPipelineModeLabel.empty()) {
          if (fusedPipelineModeLabel != lastReportedPipelineMode) {
            emitHelperEvent(
                "{\"type\":\"keyer_policy_change\",\"pipeline_mode\":\"" +
                jsonEscape(fusedPipelineModeLabel) +
                "\",\"active_performance_mode\":\"" +
                jsonEscape(fusedActiveMode) + "\"}");
          }
          const bool pathChanged =
              !lastReportedPipelineMode.empty() &&
              canonicalKeyerPathLabel(fusedPipelineModeLabel) !=
                  canonicalKeyerPathLabel(lastReportedPipelineMode);
          if (pathChanged) {
            resetKeyerPathState(preserveWorkerOnCutover);
          }
          lastReportedPipelineMode = fusedPipelineModeLabel;
        }
        {
          std::lock_guard<std::mutex> lock(state.mutex);
          state.keyerPipelineMode = fusedPipelineModeLabel;
          if (!snapshot.keyerEnabled) {
            state.activePerformanceMode.clear();
          } else if (!fusedActiveMode.empty()) {
            state.activePerformanceMode = fusedActiveMode;
          }
        }
        // Mirror the overlap phase for the async telemetry blocks: they run
        // BEFORE this section in the next loop iteration and cannot see the
        // static fusedHandover, so they read the previous frame's phase via
        // this flag and mute their telemetry writes while it is set.
        g_fusedStepDownOverlapActive =
            fusedHandover.phase() == TierHandover::Phase::Overlap;
        fusedBudgetThresholdMs = fusedGovernor.budgetThresholdMs();
        fusedTierForEvent = governorTierLabel(fusedGovernor.tier());
        fusedCadenceNForEvent = fusedCadence.currentN();
        if (hasCameraFrame && snapshot.keyerEnabled &&
            maskForCompositor == nullptr && !latestCameraFrame.rgba.empty() &&
            selectLiveFusedFallbackMask(fusedMask)) {
          frameForCompositor = &latestCameraFrame;
          refineLiveFusedFallbackMask(fusedMask);
          maskForCompositor = &fusedMask;
        }
        stageKeyerSectionMs +=
            elapsedMs(stageKeyerStart, std::chrono::steady_clock::now());
      }
#else
      (void)fusedMask;
#endif  // __APPLE__

      if (shouldRenderProgram) {
#if defined(_WIN32)
        const auto stageRenderStart = std::chrono::steady_clock::now();
#endif
        renderProgramFrame(
            options,
            snapshot,
            frameForCompositor,
            maskForCompositor,
            backGraphicsFrameForCompositor,
            frontGraphicsFrameForCompositor,
            (pipActive && !latestPipFrame.rgba.empty()) ? &latestPipFrame
                                                        : nullptr,
            screenFrameForCompositor,
            frameIndex++,
            programFrame);
#if defined(_WIN32)
        stageRenderMs =
            elapsedMs(stageRenderStart, std::chrono::steady_clock::now());
#endif
        if (selectedPair != nullptr) {
          lastUsedKeyerPublishedNs = selectedPair->publishedAtNs;
        }
        lastProgramRevision = runtime.programRevision;
        {
          std::lock_guard<std::mutex> lock(state.mutex);
          state.programDirty = false;
          state.graphicsDirty = false;
          ++state.renderedFrames;
        }
      } else {
        std::lock_guard<std::mutex> lock(state.mutex);
        ++state.reusedFrames;
      }

      // Tap the composited program frame for recording. No-op unless a
      // recording is active; runs every tick so the file keeps a steady
      // timeline (and holds the last image) even during static periods.
      // Timed on every platform: on macOS the call is only the mailbox copy
      // (~0.2 ms at 1080p) since the encoder runs on the recorder's own
      // thread, so recorder_ms in keyer_budget_overrun flags a regression.
      if (!programFrame.empty()) {
        const auto stageRecorderStart = std::chrono::steady_clock::now();
        recorder.appendVideoFrame(programFrame.data(), options.width,
                                  options.height);
        stageRecorderMs =
            elapsedMs(stageRecorderStart, std::chrono::steady_clock::now());
      }

      shouldWriteFramebus = shouldWriteFramebusFrame(
          runtime.framebusRunning, !programFrame.empty(), shouldRenderProgram,
          staticHeartbeatDue);
      if (shouldWriteFramebus) {
        framebus_writer_write_rgba(
            framebusWriter.get(),
            programFrame.data(),
            programFrame.size(),
            hasCameraFrame ? latestCameraFrame.timestampNs : nowNs());
        {
          std::lock_guard<std::mutex> lock(state.mutex);
          ++state.writtenFramebusFrames;
        }
        lastStaticHeartbeatAt = programStart;
      }

      // Above 30 fps the preview consumers (virtual camera, WebRTC program
      // stream, MJPEG) get every second program frame; the recorder tap above
      // got this one regardless. Without a consumer the store still follows
      // the program (frame_pipeline_gating.h): a frame rendered for a still
      // program is published, in a live program the stored frame is retired.
      shouldPublishPreview = settlePreviewStore(
          previewPublishGate, previewFrames, runtime.mode,
          !programFrame.empty(), shouldRenderProgram, previewConsumerActive,
          programStart);
      // WebRTC program stream heartbeat (frame_pipeline_gating.h): with a
      // viewer and a still program the cached frame goes out again once per
      // second, so the viewer keeps receiving frames and a keyframe request is
      // answered. Advances the heartbeat clock itself: without a running
      // framebus nothing else does.
      if (shouldPublishPreviewHeartbeat(runtime.programStreamClients,
                                        !programFrame.empty(),
                                        shouldPublishPreview,
                                        staticHeartbeatDue)) {
        shouldPublishPreview = true;
        lastStaticHeartbeatAt = programStart;
      }
      double downscaleRanMs = -1.0;
      if (shouldPublishPreview && downscalePreview) {
        // Only when the gate publishes: at most 30 downscales per second.
        const auto downscaleStart = std::chrono::steady_clock::now();
        const bool downscaled =
            programFrame.size() ==
                static_cast<size_t>(options.width) * options.height * 4u &&
            downscaleRgbaHalf(programFrame.data(), options.width,
                              options.height,
                              static_cast<size_t>(options.width) * 4u,
                              previewFrame.data(),
                              static_cast<size_t>(previewGeometry.width) * 4u);
        downscaleRanMs =
            elapsedMs(downscaleStart, std::chrono::steady_clock::now());
        // A program frame of another size cannot be halved; it is not
        // published rather than handed out at a size the consumers were
        // not set up for.
        shouldPublishPreview = downscaled;
      }
      lastPreviewDownscaleMs = previewDownscaleMetric(
          lastPreviewDownscaleMs, previewConsumerActive, downscaleRanMs);
      if (shouldPublishPreview) {
#if defined(_WIN32)
        const auto stagePreviewStart = std::chrono::steady_clock::now();
#endif
        if (downscalePreview) {
          previewFrames.publish(previewGeometry.width, previewGeometry.height,
                                previewFrame.data(), previewFrame.size());
        } else {
          previewFrames.publish(options.width, options.height,
                                programFrame.data(), programFrame.size());
        }
#if defined(_WIN32)
        stagePreviewMs =
            elapsedMs(stagePreviewStart, std::chrono::steady_clock::now());
#endif
        std::lock_guard<std::mutex> lock(state.mutex);
        ++state.publishedPreviewFrames;
      }

      if (vcamShm != nullptr &&
#if defined(_WIN32)
          vcamShmPublisher != nullptr &&
#endif
          runtime.vcamTransport == "shm" &&
          runtime.vcamRawRunning && shouldRenderProgram && !programFrame.empty()) {
#if defined(_WIN32)
        const auto stageVcamStart = std::chrono::steady_clock::now();
        vcamSubmitFrame.resize(programFrame.size());
        std::memcpy(vcamSubmitFrame.data(), programFrame.data(),
                    programFrame.size());
        vcamShmPublisher->submitRgba(
            options.width, options.height, vcamSubmitFrame,
            hasCameraFrame ? latestCameraFrame.captureQpc : 0u);
        stageVcamMs =
            elapsedMs(stageVcamStart, std::chrono::steady_clock::now());
#else
        (void)vcamShm;
#endif
      }

      const auto programEnd = std::chrono::steady_clock::now();
      const double programFrameMs = elapsedMs(programStart, programEnd);
      const double cameraCopyMs =
          std::max(0.0, elapsedMs(cameraCopyStart, cameraCopyEnd) - cameraRotateMs);
#if defined(_WIN32)
      const double cameraUploadMs = d3d11CompositorCameraUploadMs();
      if (fusedInferenceRanThisFrame && fusedInferenceSessionRunMs > 0.0) {
        const double frameOverheadMs =
            std::max(0.0, programFrameMs - fusedInferenceSessionRunMs);
        fusedOverheadEmaMs = 0.2 * frameOverheadMs + 0.8 * fusedOverheadEmaMs;
        fusedLastInferenceTensorMs = fusedInferenceTensorMs;
        const BudgetOverrunEvent budgetEvent =
            fusedBudgetOverrunReporter.update(programFrameMs,
                                              fusedReporterBudgetMs,
                                              programEnd);
        if (budgetEvent == BudgetOverrunEvent::Overrun) {
          // Stage breakdown of THIS frame. guided refine and postprocess are
          // sub-parts of the keyer section, so they are not subtracted again;
          // other_ms covers camera copy, FrameBus write and the remaining
          // loop overhead.
          const double stageOtherMs = std::max(
              0.0, programFrameMs - (stageKeyerSectionMs + stageGraphicsMs +
                                     stageRenderMs + stageRecorderMs +
                                     stagePreviewMs + stageVcamMs));
          emitHelperEvent(
              "{\"type\":\"keyer_budget_overrun\",\"program_frame_ms\":" +
              std::to_string(programFrameMs) + ",\"session_run_ms\":" +
              std::to_string(fusedInferenceSessionRunMs) +
              ",\"tensor_ms\":" + std::to_string(fusedInferenceTensorMs) +
              ",\"camera_copy_ms\":" + std::to_string(cameraCopyMs) +
              ",\"camera_upload_ms\":" + std::to_string(cameraUploadMs) +
              ",\"tier\":\"" + fusedTierForEvent + "\",\"cadence_n\":" +
              std::to_string(fusedCadenceNForEvent) +
              ",\"keyer_section_ms\":" + std::to_string(stageKeyerSectionMs) +
              ",\"guided_refine_ms\":" + std::to_string(stageGuidedRefineMs) +
              ",\"postprocess_ms\":" + std::to_string(stagePostprocessMs) +
              ",\"graphics_ms\":" + std::to_string(stageGraphicsMs) +
              ",\"render_ms\":" + std::to_string(stageRenderMs) +
              ",\"recorder_ms\":" + std::to_string(stageRecorderMs) +
              ",\"preview_ms\":" + std::to_string(stagePreviewMs) +
              ",\"vcam_ms\":" + std::to_string(stageVcamMs) +
              ",\"other_ms\":" + std::to_string(stageOtherMs) + "}");
          // Ask the governor to shed one fused tier: the program frame is over
          // budget even though the inference EMA (sessionRunMs) still fits, so
          // the GPU-only addSample() path would never demote. Consumed next
          // frame. The reporter's 30-frame + 10s debounce rate-limits this.
          // The sample travels with the request so the default (Measured)
          // mode judges the step-down on THIS frame's costs.
          if (overrunStepDownMode() != OverrunStepDownMode::Off) {
            fusedProgramOverrunPending = true;
            fusedProgramOverrunSample.programFrameEmaMs =
                fusedBudgetOverrunReporter.emaMs();
            fusedProgramOverrunSample.budgetMs = fusedReporterBudgetMs;
            fusedProgramOverrunSample.sessionRunMs = fusedInferenceSessionRunMs;
            fusedProgramOverrunSample.tensorMs = fusedInferenceTensorMs;
            // Stale-sample guard: the governor ignores the sample when its
            // tier differs from this tag on the consuming frame.
            fusedProgramOverrunSample.tierAtEvent = fusedInferenceTier;
          }
        } else if (budgetEvent == BudgetOverrunEvent::Recovered) {
          emitHelperEvent("{\"type\":\"keyer_budget_recovered\"}");
        }
      }
#endif
      programRate.tick(programEnd);
      if (shouldRenderProgram) {
        lastRenderStartAt = programStart;
      }
      nextFrameAt += frameInterval;
      {
        std::lock_guard<std::mutex> lock(state.mutex);
        state.compositorBackend = lastCompositorBackend();
#if defined(_WIN32)
        state.compositorAdapter = d3d11CompositorAdapterStatus();
        state.keyerMetrics.cameraTextureUploads = d3d11CompositorCameraUploadCount();
        state.keyerMetrics.stagingReadbackDepth =
            d3d11CompositorStagingReadbackDepth();
#endif
        state.keyerMetrics.programFrameMs = programFrameMs;
        state.keyerMetrics.recorderMs = stageRecorderMs;
        state.keyerMetrics.previewDownscaleMs = lastPreviewDownscaleMs;
        state.keyerMetrics.cameraCopyMs = cameraCopyMs;
        state.keyerMetrics.cameraRotateMs =
            runtime.cameraRotationByIndex.empty() ? -1.0 : cameraRotateMs;
        state.keyerMetrics.programFps = programRate.value(programEnd);
        state.keyerMetrics.programFrameIntervalMs = programFrameIntervalMs;
#if defined(_WIN32)
        state.keyerMetrics.cameraUploadMs = cameraUploadMs;
        state.keyerMetrics.frameOverheadMs = fusedOverheadEmaMs;
        state.keyerMetrics.budgetThresholdMs = fusedBudgetThresholdMs;
        state.keyerMetrics.prepassGpu = false;
        if (vcamShmPublisher != nullptr) {
          const VcamShmPublisherMetrics metrics = vcamShmPublisher->metrics();
          state.keyerMetrics.vcamPublishDropped = metrics.droppedFrames;
          state.keyerMetrics.vcamPublishMs = metrics.publishMs;
        }
#endif
      }
    }
    const auto now = std::chrono::steady_clock::now();
#if defined(_WIN32)
    nextFrameAt = clampFramePacingDeadline(nextFrameAt, now, frameInterval);
    if (nextFrameAt > now) {
      if (runtime.cameraRunning) {
        const bool wokeForCamera =
            camera.waitForFrameOrTimeout(lastCameraTimestampNs, nextFrameAt);
        const auto wokeAt = std::chrono::steady_clock::now();
        if (wokeForCamera) {
          nextFrameAt = earlyCameraWakeRenderDeadline(
              wokeAt, lastRenderStartAt, nextFrameAt, frameInterval);
          if (nextFrameAt > wokeAt) {
            std::this_thread::sleep_until(nextFrameAt);
          }
        }
      } else if (runtime.screenRunning) {
        screen.waitForFrameOrTimeout(lastScreenTimestampNs, nextFrameAt);
      } else {
        std::this_thread::sleep_until(nextFrameAt);
      }
    } else {
      nextFrameAt = now;
    }
#else
    if (nextFrameAt > now) {
      if (runtime.cameraRunning) {
        camera.waitForFrameOrTimeout(lastCameraTimestampNs, nextFrameAt);
      } else if (runtime.screenRunning) {
        screen.waitForFrameOrTimeout(lastScreenTimestampNs, nextFrameAt);
      } else {
        std::this_thread::sleep_until(nextFrameAt);
      }
    } else {
      nextFrameAt = now;
    }
#endif
  }
}

}  // namespace broadify::meeting
