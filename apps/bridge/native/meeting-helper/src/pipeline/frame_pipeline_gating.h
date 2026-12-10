#pragma once

#include <chrono>
#include <cstdint>
#include <string>

namespace broadify::meeting {

class PreviewFrameStore;

struct PipelineWorkTriggers {
  bool hasNewCameraFrame = false;
  bool programChanged = false;
  bool graphicsChanged = false;
  bool hasNewScreenFrame = false;
};

bool shouldRunProgramWork(const PipelineWorkTriggers &triggers);
bool shouldRunFusedKeyerWork(const PipelineWorkTriggers &triggers);
bool shouldWriteFramebusFrame(bool framebusExplicitlyRunning,
                              bool hasProgramFrame,
                              bool programWorkRan,
                              bool heartbeatDue);

bool shouldSubmitAsyncKeyerFrame(bool hasNewCameraFrame,
                                 bool keyerEnabled,
                                 bool asyncPathActive,
                                 bool fusedWarmupInFlight,
                                 bool governorOffReducedActive,
                                 uint64_t frameIndex,
                                 uint32_t reducedCadenceFrames = 4u);

std::chrono::steady_clock::time_point clampFramePacingDeadline(
    std::chrono::steady_clock::time_point nextFrameAt,
    std::chrono::steady_clock::time_point now,
    std::chrono::steady_clock::duration frameInterval);

bool framePacingDeadlineReached(std::chrono::steady_clock::time_point now,
                                std::chrono::steady_clock::time_point nextFrameAt);

bool shouldRenderEarlyCameraWake(
      std::chrono::steady_clock::time_point now,
      std::chrono::steady_clock::time_point lastRenderStartAt,
      std::chrono::steady_clock::duration frameInterval,
      double minIntervalFactor = 0.75);

std::chrono::steady_clock::time_point earlyCameraWakeRenderDeadline(
    std::chrono::steady_clock::time_point now,
    std::chrono::steady_clock::time_point lastRenderStartAt,
    std::chrono::steady_clock::time_point nextFrameAt,
    std::chrono::steady_clock::duration frameInterval,
    double minIntervalFactor = 0.75);

// What a program tick does to PreviewFrameStore.
enum class PreviewStoreAction {
  Keep,     // leave the store as it is
  Publish,  // store the current program frame
  Retire,   // empty the store: its frame is outdated and nobody reads it
};

// Decides on every program tick what happens to PreviewFrameStore, which feeds
// the virtual camera's raw stream, the WebRTC program stream and the MJPEG
// preview. The store holds the program frame as last rendered, or nothing: a
// reader that connects later never gets a picture the program has left behind
// (a stopped camera, the person as of the moment the last reader left).
//
// With a consumer, up to 30 fps (divisor 1) every rendered frame is published.
// Above it the consumers get every second program frame (outputDivisor,
// ADR-0010). The decimation is time based, not tick parity: with a 30 fps
// camera in a 60 fps program every render can fall on an odd tick. A rendered
// frame that was held back stays pending, so the last picture is still
// published when the program goes static.
//
// Without a consumer nothing is copied per tick. A still program (no camera,
// screen or graphics running) renders only when something changed: that frame
// is published, so the next reader gets the current picture at once. A live
// program renders all the time: the store is emptied instead, and the next
// reader gets its first frame within one tick.
class PreviewPublishGate {
 public:
  PreviewPublishGate(std::chrono::steady_clock::duration frameInterval,
                     uint32_t outputDivisor);

  // Call once per program tick with the tick's start time. `programLive`:
  // the loop runs at frame rate (pipeline mode live / keyer_live).
  PreviewStoreAction decide(bool programRendered, bool consumerActive,
                            bool programLive,
                            std::chrono::steady_clock::time_point tickStart);

  // A rendered frame is held back for the next tick.
  bool hasPendingFrame() const { return pending_; }

 private:
  // Half a frame interval short of the output interval (25 ms at 60 fps,
  // 30 ms at 50 fps): tolerant of tick jitter, never two ticks in a row.
  const std::chrono::steady_clock::duration minPublishInterval_;
  const bool decimate_;
  bool pending_ = false;
  std::chrono::steady_clock::time_point lastPublishAt_{};
};

// The program loop's PreviewFrameStore step, once per tick: decides with
// `gate` for the program in `pipelineMode` (determinePipelineMode; live and
// keyer_live render at frame rate) and empties `store` when the gate retires
// its frame. Returns whether the program frame is to be published; the loop
// publishes it itself, downscaled where needed. Without a program frame the
// store is left as it is.
bool settlePreviewStore(PreviewPublishGate &gate, PreviewFrameStore &store,
                        const std::string &pipelineMode, bool hasProgramFrame,
                        bool programRendered, bool consumerActive,
                        std::chrono::steady_clock::time_point tickStart);

// Whether a static_output tick may idle for the static poll interval instead
// of running: nothing to render, no heartbeat due, and no frame the gate holds
// back for the next tick (after a camera stop that is the first picture
// without the camera; idling on it would delay it until the next heartbeat).
bool staticTickMayIdle(const std::string &pipelineMode, bool renderDue,
                       bool heartbeatDue, const PreviewPublishGate &gate);

// Heartbeat of the WebRTC program stream: while a viewer is connected the last
// program frame is published again on the pipeline's static heartbeat (once per
// second, kStaticHeartbeatInterval) even when the program is still (camera off,
// static slide), so the viewer keeps receiving frames and a keyframe request
// (PLI, new viewer) is answered within a second instead of on the next change
// of the picture. Nothing is rendered for it: the cached frame goes out again.
// Not for a tick that publishes anyway, never without a frame, and not for
// MJPEG-only consumers (they poll the store themselves).
bool shouldPublishPreviewHeartbeat(int programStreamClients, bool hasProgramFrame,
                                   bool publishedThisTick, bool heartbeatDue);

// keyer.get metrics preview_downscale_ms for this tick: the time of the
// downscale that ran (downscaleRanMs), otherwise the last value while a
// preview consumer is active (the gate skips ticks above 30 fps), and -1
// once no preview consumer is active, when no downscale runs at all. Review
// 2026-11-24: the last value stayed after the consumers stopped.
double previewDownscaleMetric(double lastMs, bool previewConsumerActive,
                              double downscaleRanMs = -1.0);

// Factor for the fused keyer's dropout holds, which count keyer runs: one per
// new camera frame the program takes, so at most the program rate. Above
// 30 runs per second the limits double (outputDivisor), which makes 50 and
// 60 fps hold as long as 25 and 30 fps do. A camera at half the program rate
// (30 fps in a 60 fps program) keeps the factor 1. The camera rate is rounded
// first: devices report 30 fps as 30.00003.
uint32_t fusedKeyerHoldScale(uint32_t programFps, double cameraFps);

}  // namespace broadify::meeting
