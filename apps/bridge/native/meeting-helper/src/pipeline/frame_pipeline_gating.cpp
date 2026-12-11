#include "pipeline/frame_pipeline_gating.h"

#include "common/output_rate.h"
#include "preview/preview_frame_store.h"

#include <algorithm>
#include <cmath>

namespace broadify::meeting {

bool shouldRunProgramWork(const PipelineWorkTriggers &triggers) {
  return triggers.hasNewCameraFrame || triggers.programChanged ||
         triggers.graphicsChanged || triggers.hasNewScreenFrame;
}

bool shouldRunFusedKeyerWork(const PipelineWorkTriggers &triggers) {
  return triggers.hasNewCameraFrame;
}

bool shouldWriteFramebusFrame(bool framebusExplicitlyRunning,
                              bool hasProgramFrame,
                              bool programWorkRan,
                              bool heartbeatDue) {
  return framebusExplicitlyRunning && hasProgramFrame &&
         (programWorkRan || heartbeatDue);
}

bool shouldSubmitAsyncKeyerFrame(bool hasNewCameraFrame,
                                 bool keyerEnabled,
                                 bool asyncPathActive,
                                 bool fusedWarmupInFlight,
                                 bool governorOffReducedActive,
                                 uint64_t frameIndex,
                                 uint32_t reducedCadenceFrames) {
  if (!hasNewCameraFrame || !keyerEnabled || !asyncPathActive ||
      fusedWarmupInFlight) {
    return false;
  }
  if (!governorOffReducedActive) {
    return true;
  }
  const uint32_t cadence = reducedCadenceFrames == 0u ? 1u : reducedCadenceFrames;
  return frameIndex % cadence == 0u;
}

std::chrono::steady_clock::time_point clampFramePacingDeadline(
    std::chrono::steady_clock::time_point nextFrameAt,
    std::chrono::steady_clock::time_point now,
    std::chrono::steady_clock::duration frameInterval) {
  if (nextFrameAt > now + frameInterval) {
    return now + frameInterval;
  }
  if (nextFrameAt <= now) {
    return now;
  }
  return nextFrameAt;
}

bool framePacingDeadlineReached(std::chrono::steady_clock::time_point now,
                                std::chrono::steady_clock::time_point nextFrameAt) {
  return now >= nextFrameAt;
}

bool shouldRenderEarlyCameraWake(
    std::chrono::steady_clock::time_point now,
    std::chrono::steady_clock::time_point lastRenderStartAt,
    std::chrono::steady_clock::duration frameInterval,
    double minIntervalFactor) {
  if (lastRenderStartAt == std::chrono::steady_clock::time_point{}) {
    return true;
  }
  const auto minElapsed =
      std::chrono::duration_cast<std::chrono::steady_clock::duration>(
          std::chrono::duration<double>(frameInterval) * minIntervalFactor);
  return now - lastRenderStartAt >= minElapsed;
}

std::chrono::steady_clock::time_point earlyCameraWakeRenderDeadline(
    std::chrono::steady_clock::time_point now,
    std::chrono::steady_clock::time_point lastRenderStartAt,
    std::chrono::steady_clock::time_point nextFrameAt,
    std::chrono::steady_clock::duration frameInterval,
    double minIntervalFactor) {
  if (shouldRenderEarlyCameraWake(now, lastRenderStartAt, frameInterval,
                                  minIntervalFactor)) {
    return now;
  }
  const auto minElapsed =
      std::chrono::duration_cast<std::chrono::steady_clock::duration>(
          std::chrono::duration<double>(frameInterval) * minIntervalFactor);
  const auto earliestRenderAt = lastRenderStartAt + minElapsed;
  return earliestRenderAt < nextFrameAt ? earliestRenderAt : nextFrameAt;
}

PreviewPublishGate::PreviewPublishGate(
    std::chrono::steady_clock::duration frameInterval, uint32_t outputDivisor)
    : minPublishInterval_(frameInterval * (2u * outputDivisor - 1u) / 2u),
      decimate_(outputDivisor > 1u) {}

PreviewStoreAction PreviewPublishGate::decide(
    bool programRendered, bool consumerActive, bool programLive,
    std::chrono::steady_clock::time_point tickStart) {
  if (!consumerActive) {
    // A frame the decimation held back never reached the store either.
    const bool storeOutdated = programRendered || pending_;
    pending_ = false;
    if (!storeOutdated) {
      return PreviewStoreAction::Keep;
    }
    return programLive ? PreviewStoreAction::Retire
                       : PreviewStoreAction::Publish;
  }
  if (!decimate_) {
    return programRendered ? PreviewStoreAction::Publish
                           : PreviewStoreAction::Keep;
  }
  pending_ = pending_ || programRendered;
  if (!pending_ || tickStart - lastPublishAt_ < minPublishInterval_) {
    return PreviewStoreAction::Keep;
  }
  pending_ = false;
  lastPublishAt_ = tickStart;
  return PreviewStoreAction::Publish;
}

bool settlePreviewStore(PreviewPublishGate &gate, PreviewFrameStore &store,
                        const std::string &pipelineMode, bool hasProgramFrame,
                        bool programRendered, bool consumerActive,
                        std::chrono::steady_clock::time_point tickStart) {
  if (!hasProgramFrame) {
    return false;
  }
  const bool programLive =
      pipelineMode == "live" || pipelineMode == "keyer_live";
  switch (gate.decide(programRendered, consumerActive, programLive, tickStart)) {
    case PreviewStoreAction::Publish:
      return true;
    case PreviewStoreAction::Retire:
      store.clear();
      return false;
    case PreviewStoreAction::Keep:
      return false;
  }
  return false;
}

bool staticTickMayIdle(const std::string &pipelineMode, bool renderDue,
                       bool heartbeatDue, const PreviewPublishGate &gate) {
  return pipelineMode == "static_output" && !renderDue && !heartbeatDue &&
         !gate.hasPendingFrame();
}

bool shouldPublishPreviewHeartbeat(int programStreamClients, bool hasProgramFrame,
                                   bool publishedThisTick, bool heartbeatDue) {
  return programStreamClients > 0 && hasProgramFrame && !publishedThisTick &&
         heartbeatDue;
}

uint32_t fusedKeyerHoldScale(uint32_t programFps, double cameraFps) {
  return outputDivisor(
      std::min(static_cast<double>(programFps), std::round(cameraFps)));
}

double previewDownscaleMetric(double lastMs, bool previewConsumerActive,
                              double downscaleRanMs) {
  if (downscaleRanMs >= 0.0) {
    return downscaleRanMs;
  }
  return previewConsumerActive ? lastMs : -1.0;
}

}  // namespace broadify::meeting
