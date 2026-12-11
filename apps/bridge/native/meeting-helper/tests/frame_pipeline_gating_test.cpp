#include "pipeline/frame_pipeline_gating.h"

#include "preview/preview_frame_store.h"

#include <chrono>
#include <cstdint>
#include <iostream>
#include <string>
#include <vector>

using broadify::meeting::previewDownscaleMetric;
using broadify::meeting::PipelineWorkTriggers;
using broadify::meeting::PreviewFrame;
using broadify::meeting::PreviewFrameStore;
using broadify::meeting::PreviewPublishGate;
using broadify::meeting::PreviewStoreAction;
using broadify::meeting::settlePreviewStore;
using broadify::meeting::staticTickMayIdle;
using broadify::meeting::clampFramePacingDeadline;
using broadify::meeting::earlyCameraWakeRenderDeadline;
using broadify::meeting::framePacingDeadlineReached;
using broadify::meeting::fusedKeyerHoldScale;
using broadify::meeting::shouldPublishPreviewHeartbeat;
using broadify::meeting::shouldRenderEarlyCameraWake;
using broadify::meeting::shouldRunFusedKeyerWork;
using broadify::meeting::shouldRunProgramWork;
using broadify::meeting::shouldSubmitAsyncKeyerFrame;
using broadify::meeting::shouldWriteFramebusFrame;

namespace {

bool expect(bool condition, const char *what) {
  if (!condition) {
    std::cerr << "frame_pipeline_gating_test failed: " << what << std::endl;
  }
  return condition;
}

// Runs the gate over `ticks` program ticks of a program at `fps` and returns
// the tick indices it published on. `rendered(tick)` says whether the program
// rendered a new frame on that tick; `jitterMs(tick)` shifts its start.
template <typename Rendered, typename Jitter>
std::vector<int> publishedTicks(uint32_t fps, uint32_t divisor, int ticks,
                                Rendered rendered, Jitter jitterMs) {
  const auto interval =
      std::chrono::duration_cast<std::chrono::steady_clock::duration>(
          std::chrono::duration<double>(1.0 / fps));
  PreviewPublishGate gate(interval, divisor);
  const auto start = std::chrono::steady_clock::time_point{} +
                     std::chrono::hours(1);
  std::vector<int> published;
  for (int tick = 0; tick < ticks; ++tick) {
    const auto at =
        start + interval * tick +
        std::chrono::duration_cast<std::chrono::steady_clock::duration>(
            std::chrono::duration<double, std::milli>(jitterMs(tick)));
    if (gate.decide(rendered(tick), /*consumerActive=*/true,
                    /*programLive=*/true, at) == PreviewStoreAction::Publish) {
      published.push_back(tick);
    }
  }
  return published;
}

const auto kAlways = [](int) { return true; };
const auto kNoJitter = [](int) { return 0.0; };

}  // namespace

int main() {
  bool ok = true;

  // Preview publish gate. Up to 30 fps every rendered frame is published and
  // nothing else (today's behaviour).
  ok &= expect(publishedTicks(30, 1, 6, kAlways, kNoJitter) ==
                   std::vector<int>({0, 1, 2, 3, 4, 5}),
               "30 fps publishes every rendered frame");
  ok &= expect(publishedTicks(25, 1, 6, [](int tick) { return tick % 3 == 0; },
                              kNoJitter) == std::vector<int>({0, 3}),
               "25 fps publishes rendered frames only, no carry-over");
  // 60 -> 30 and 50 -> 25: every second program frame.
  ok &= expect(publishedTicks(60, 2, 8, kAlways, kNoJitter) ==
                   std::vector<int>({0, 2, 4, 6}),
               "60 fps publishes every second frame");
  ok &= expect(publishedTicks(50, 2, 8, kAlways, kNoJitter) ==
                   std::vector<int>({0, 2, 4, 6}),
               "50 fps publishes every second frame");
  // Tick jitter of a few milliseconds does not change the cadence.
  ok &= expect(publishedTicks(60, 2, 8, kAlways,
                              [](int tick) { return tick % 2 == 0 ? 4.0 : -4.0; }) ==
                   std::vector<int>({0, 2, 4, 6}),
               "60 fps cadence survives tick jitter");
  // A 30 fps camera in a 60 fps program renders on every other tick; when
  // those are the odd ticks, every one of them is still published.
  ok &= expect(publishedTicks(60, 2, 8, [](int tick) { return tick % 2 == 1; },
                              kNoJitter) == std::vector<int>({1, 3, 5, 7}),
               "renders on odd ticks only are all published");
  // The picture goes static right after a held-back frame: that last frame
  // is published on the next tick, then nothing more.
  ok &= expect(publishedTicks(60, 2, 8, [](int tick) { return tick <= 3; },
                              kNoJitter) == std::vector<int>({0, 2, 4}),
               "the last rendered frame is published after the picture goes static");
  ok &= expect(publishedTicks(60, 2, 8, [](int tick) { return tick <= 2; },
                              kNoJitter) == std::vector<int>({0, 2}),
               "a static picture publishes nothing further");
  {
    // Without a consumer the store still follows the program, so that a reader
    // connecting later never starts on a picture the program has left behind.
    const auto interval = std::chrono::milliseconds(20);
    const auto start =
        std::chrono::steady_clock::time_point{} + std::chrono::hours(1);
    const bool kLive = true;
    const bool kStill = false;
    for (const uint32_t divisor : {1u, 2u}) {
      // Live program (camera running, the virtual camera was stopped): a frame
      // nobody reads is not copied; the stored one is retired instead.
      PreviewPublishGate live(interval, divisor);
      ok &= expect(live.decide(true, true, kLive, start) ==
                       PreviewStoreAction::Publish,
                   "a consumer gets the rendered frame");
      ok &= expect(live.decide(false, false, kLive, start + interval) ==
                       PreviewStoreAction::Keep,
                   "the stored frame stays while the program has not moved on");
      ok &= expect(live.decide(true, false, kLive, start + interval * 2) ==
                       PreviewStoreAction::Retire,
                   "a live frame nobody reads retires the stored frame");
      ok &= expect(live.decide(false, true, kLive, start + interval * 7) ==
                       PreviewStoreAction::Keep,
                   "a frame rendered without a consumer is not published later");
      ok &= expect(live.decide(true, true, kLive, start + interval * 8) ==
                       PreviewStoreAction::Publish,
                   "the next rendered frame is published once a consumer is there");

      // Still program (camera stopped, nothing else running): the one frame
      // rendered for the change is published although nobody is connected.
      PreviewPublishGate still(interval, divisor);
      ok &= expect(still.decide(true, false, kStill, start) ==
                       PreviewStoreAction::Publish,
                   "a still program publishes its rendered frame without a consumer");
      ok &= expect(still.decide(true, false, kStill, start + interval) ==
                       PreviewStoreAction::Publish,
                   "without a consumer the decimation does not hold a still frame back");
      ok &= expect(still.decide(false, false, kStill, start + interval * 2) ==
                       PreviewStoreAction::Keep,
                   "nothing rendered, nothing to do");
    }
    // Above 30 fps a rendered frame can be held back for the next tick. When
    // the last consumer leaves before that tick, the frame never reached the
    // store: it is published (still) or the stored one retired (live).
    for (const bool programLive : {kLive, kStill}) {
      PreviewPublishGate gate(interval, 2u);
      ok &= expect(gate.decide(true, true, programLive, start) ==
                       PreviewStoreAction::Publish,
                   "first frame is published");
      ok &= expect(!gate.hasPendingFrame(), "nothing is held back after a publish");
      ok &= expect(gate.decide(true, true, programLive, start + interval) ==
                       PreviewStoreAction::Keep,
                   "the frame right after it is held back");
      ok &= expect(gate.hasPendingFrame(),
                   "a held-back frame is reported, so the loop does not sleep on it");
      ok &= expect(gate.decide(false, false, programLive, start + interval * 2) ==
                       (programLive ? PreviewStoreAction::Retire
                                    : PreviewStoreAction::Publish),
                   "a held-back frame is not lost when the last consumer leaves");
      ok &= expect(!gate.hasPendingFrame() &&
                       gate.decide(false, false, programLive, start + interval * 3) ==
                           PreviewStoreAction::Keep,
                   "the held-back frame is settled once");
    }
  }

  {
    // The loop's store step with a real store (settlePreviewStore): what a
    // reader that connects later finds. 60 fps, so the decimation is on.
    const auto interval = std::chrono::milliseconds(16);
    const auto start =
        std::chrono::steady_clock::time_point{} + std::chrono::hours(1);
    const std::vector<uint8_t> person(2u * 2u * 4u, 10u);
    const std::vector<uint8_t> withoutCamera(2u * 2u * 4u, 20u);
    for (const char *liveMode : {"live", "keyer_live"}) {
      PreviewPublishGate gate(interval, 2u);
      PreviewFrameStore store;
      PreviewFrame stored;
      // One rendered tick; publishes `picture` where the loop would.
      const auto tick = [&](const std::string &mode, int index, bool consumer,
                            const std::vector<uint8_t> &picture) {
        if (!settlePreviewStore(gate, store, mode, /*hasProgramFrame=*/true,
                                /*programRendered=*/true, consumer,
                                start + interval * index)) {
          return false;
        }
        store.publish(2u, 2u, picture.data(), picture.size());
        return true;
      };
      ok &= expect(tick(liveMode, 0, true, person) && store.copyLatest(stored) &&
                       stored.rgba == person,
                   "a consumer gets the live frame");
      // The virtual camera is switched off while the camera runs.
      ok &= expect(!tick(liveMode, 2, false, person) && !store.copyLatest(stored),
                   "a live frame nobody reads empties the store");
      // The camera is stopped and nobody reads: the program is idle and
      // renders once without the camera.
      ok &= expect(tick("idle", 4, false, withoutCamera) &&
                       store.copyLatest(stored) && stored.rgba == withoutCamera,
                   "the frame without the camera is stored for the next reader");
      ok &= expect(!settlePreviewStore(gate, store, liveMode,
                                       /*hasProgramFrame=*/false, true, false,
                                       start + interval * 6) &&
                       store.copyLatest(stored) && stored.rgba == withoutCamera,
                   "without a program frame the store is left as it is");
    }

    // The camera is stopped above 30 fps while a consumer reads: the frame
    // without the camera is rendered right after a published one and held
    // back. The static loop must not idle on it until its next heartbeat.
    PreviewPublishGate gate(interval, 2u);
    PreviewFrameStore store;
    ok &= expect(settlePreviewStore(gate, store, "keyer_live", true, true, true,
                                    start),
                 "the live frame is published");
    ok &= expect(!settlePreviewStore(gate, store, "static_output", true, true,
                                     true, start + interval),
                 "the frame right after it is held back");
    ok &= expect(!staticTickMayIdle("static_output", false, false, gate),
                 "a static tick does not idle on a held-back frame");
    ok &= expect(settlePreviewStore(gate, store, "static_output", true, false,
                                    true, start + interval * 2),
                 "the held-back frame goes out on the next tick");
    ok &= expect(staticTickMayIdle("static_output", false, false, gate),
                 "then the static tick idles");
    ok &= expect(!staticTickMayIdle("static_output", true, false, gate) &&
                     !staticTickMayIdle("static_output", false, true, gate) &&
                     !staticTickMayIdle("live", false, false, gate),
                 "no idling with a render or a heartbeat due, or outside static_output");
  }

  // Program stream heartbeat. A still program publishes nothing through the
  // gate; with a program stream viewer the cached frame goes out again on the
  // pipeline's 1 s heartbeat, so over a still second the viewer gets exactly
  // one frame. Without a viewer (MJPEG-only consumers included) nothing.
  {
    const auto interval = std::chrono::milliseconds(33);
    const auto heartbeat = std::chrono::milliseconds(1000);
    const auto start =
        std::chrono::steady_clock::time_point{} + std::chrono::hours(1);
    for (const int viewers : {0, 1, 2}) {
      PreviewPublishGate gate(interval, 1u);
      auto lastHeartbeatAt = start;
      int published = 0;
      int heartbeats = 0;
      // One rendered frame, then 60 still ticks (two seconds of program).
      for (int tick = 0; tick <= 60; ++tick) {
        const auto at = start + interval * tick;
        const bool heartbeatDue = at - lastHeartbeatAt >= heartbeat;
        const bool rendered = tick == 0;
        bool publish = gate.decide(rendered, /*consumerActive=*/true,
                                   /*programLive=*/false, at) ==
                       PreviewStoreAction::Publish;
        if (shouldPublishPreviewHeartbeat(viewers, /*hasProgramFrame=*/true,
                                          publish, heartbeatDue)) {
          publish = true;
          lastHeartbeatAt = at;
          ++heartbeats;
        }
        published += publish ? 1 : 0;
      }
      if (viewers == 0) {
        ok &= expect(heartbeats == 0 && published == 1,
                     "a still program without a stream viewer publishes the rendered frame only");
      } else {
        // Tick 31 (1.023 s) is due; the next one (2.023 s) lies beyond the
        // 60 ticks: one heartbeat after the render, never two in one second.
        ok &= expect(heartbeats == 1 && published == 2,
                     "a still program with a stream viewer publishes once per heartbeat");
      }
    }
    ok &= expect(!shouldPublishPreviewHeartbeat(1, false, false, true),
                 "heartbeat needs a program frame");
    ok &= expect(!shouldPublishPreviewHeartbeat(1, true, true, true),
                 "a tick that publishes anyway is no heartbeat");
    ok &= expect(!shouldPublishPreviewHeartbeat(1, true, false, false),
                 "no heartbeat before it is due");
    ok &= expect(shouldPublishPreviewHeartbeat(1, true, false, true),
                 "heartbeat due with a viewer, a frame and nothing published");
  }

  // Fused keyer hold scale: doubled only when the keyer runs above 30 times
  // per second, i.e. program AND camera above 30 fps.
  ok &= expect(fusedKeyerHoldScale(30, 30.0) == 1u && fusedKeyerHoldScale(25, 25.0) == 1u,
               "25 and 30 fps keep the hold limits");
  ok &= expect(fusedKeyerHoldScale(60, 60.00024) == 2u && fusedKeyerHoldScale(50, 50.0) == 2u,
               "50 and 60 fps double the hold limits");
  ok &= expect(fusedKeyerHoldScale(60, 30.00003) == 1u && fusedKeyerHoldScale(50, 25.0) == 1u,
               "a half-rate camera keeps the hold limits");
  ok &= expect(fusedKeyerHoldScale(30, 60.0) == 1u,
               "a faster camera cannot run the keyer above the program rate");
  ok &= expect(!shouldRunProgramWork({}), "idle reused frame does not run");
  ok &= expect(shouldRunProgramWork({true, false, false}), "new camera runs");
  ok &= expect(shouldRunProgramWork({false, true, false}), "program change runs");
  ok &= expect(shouldRunProgramWork({false, false, true}), "graphics change runs");
  ok &= expect(shouldRunProgramWork({false, false, false, true}),
               "new screen frame runs program work");

  ok &= expect(shouldRunFusedKeyerWork({true, false, false}),
               "fused keyer runs on new camera");
  ok &= expect(!shouldRunFusedKeyerWork({false, true, true}),
               "fused keyer does not run on reused camera");
  ok &= expect(!shouldRunFusedKeyerWork({false, false, false, true}),
               "fused keyer ignores screen-only frames");

  ok &= expect(!shouldWriteFramebusFrame(false, true, true, true),
               "framebus kill switch blocks writes");
  ok &= expect(!shouldWriteFramebusFrame(true, false, true, true),
               "framebus needs a frame");
  ok &= expect(shouldWriteFramebusFrame(true, true, true, false),
               "framebus writes changed program");
  ok &= expect(shouldWriteFramebusFrame(true, true, false, true),
               "framebus writes heartbeat");
  ok &= expect(!shouldWriteFramebusFrame(true, true, false, false),
               "framebus skips idle non-heartbeat");

  ok &= expect(shouldSubmitAsyncKeyerFrame(true, true, true, false, false, 1),
               "async submit runs on active async path");
  ok &= expect(!shouldSubmitAsyncKeyerFrame(true, true, true, true, false, 1),
               "fused warmup gates async first load");
  ok &= expect(!shouldSubmitAsyncKeyerFrame(true, true, false, false, false, 1),
               "parked async path does not submit");
  ok &= expect(!shouldSubmitAsyncKeyerFrame(true, true, true, false, true, 1),
               "off reduced cadence skips non-cadence frame");
  ok &= expect(shouldSubmitAsyncKeyerFrame(true, true, true, false, true, 4),
               "off reduced cadence submits every fourth frame");

  using Clock = std::chrono::steady_clock;
  const auto epoch = Clock::time_point{};
  const auto interval = std::chrono::milliseconds(33);
  ok &= expect(clampFramePacingDeadline(epoch + interval,
                                        epoch + std::chrono::milliseconds(16),
                                        interval) == epoch + interval,
               "early camera wake keeps the fps floor");
  ok &= expect(clampFramePacingDeadline(epoch + std::chrono::milliseconds(100),
                                        epoch, interval) == epoch + interval,
               "far future deadline clamps to one interval");
  ok &= expect(clampFramePacingDeadline(epoch + std::chrono::milliseconds(10),
                                        epoch + std::chrono::milliseconds(20),
                                        interval) ==
                   epoch + std::chrono::milliseconds(20),
               "overrun skips catch-up bursts");
  ok &= expect(!framePacingDeadlineReached(epoch + std::chrono::milliseconds(16),
                                           epoch + interval),
               "early camera wake does not pass the floor");
  ok &= expect(framePacingDeadlineReached(epoch + interval, epoch + interval),
               "deadline passes at the floor");
  const auto priorRender = epoch + std::chrono::milliseconds(100);
  ok &= expect(!shouldRenderEarlyCameraWake(
                   priorRender + std::chrono::milliseconds(24), priorRender,
                   interval),
               "camera wake before 75 percent skips");
  ok &= expect(shouldRenderEarlyCameraWake(
                   priorRender + std::chrono::milliseconds(25), priorRender,
                   interval),
               "camera wake after 75 percent renders immediately");
  ok &= expect(shouldRenderEarlyCameraWake(
                   epoch + std::chrono::milliseconds(1),
                   Clock::time_point{}, interval),
               "first camera wake renders without prior start");
  const auto earlyWake = priorRender + std::chrono::milliseconds(16);
  const auto nextFrame = priorRender + interval;
  const auto earlyWakeDeadline = earlyCameraWakeRenderDeadline(
      earlyWake, priorRender, nextFrame, interval);
  ok &= expect(earlyWakeDeadline > priorRender + std::chrono::milliseconds(24) &&
                   earlyWakeDeadline < priorRender + std::chrono::milliseconds(25),
               "early camera wake waits until the 75 percent floor");
  ok &= expect(earlyWakeDeadline > earlyWake,
               "early camera wake iteration waits instead of spinning");
  ok &= expect(earlyCameraWakeRenderDeadline(
                   priorRender + std::chrono::milliseconds(25), priorRender,
                   nextFrame, interval) ==
                   priorRender + std::chrono::milliseconds(25),
               "late camera wake renders immediately");

  const auto fps60CameraInterval = std::chrono::milliseconds(16);
  const auto fps60Start = epoch + std::chrono::milliseconds(200);
  auto lastRenderAt = fps60Start;
  auto scheduledFrameAt = fps60Start + interval;
  auto cameraArrival = fps60Start + fps60CameraInterval;
  int rendered60FpsCameraFrames = 0;
  for (int cameraFrame = 1; cameraFrame <= 4; cameraFrame += 2) {
    const auto renderAt = earlyCameraWakeRenderDeadline(
        cameraArrival, lastRenderAt, scheduledFrameAt, interval);
    ok &= expect(renderAt > cameraArrival,
                 "60 fps camera waits while inference is still running");
    ok &= expect(shouldRunFusedKeyerWork({true, false, false}),
                 "60 fps camera render still runs fused inference");
    ++rendered60FpsCameraFrames;
    lastRenderAt = renderAt;
    scheduledFrameAt = renderAt + interval;
    cameraArrival = fps60Start + fps60CameraInterval * (cameraFrame + 2);
  }
  ok &= expect(rendered60FpsCameraFrames == 2,
               "60 fps camera is throttled to the 0.75-interval render floor");

  const auto fps30CameraArrival = epoch + interval;
  ok &= expect(earlyCameraWakeRenderDeadline(
                   fps30CameraArrival, epoch, epoch + interval, interval) ==
                   fps30CameraArrival,
               "30 fps camera renders on arrival");

  // preview_downscale_ms (review 2026-11-24): the time of a downscale that
  // ran; the last one while a consumer is active and the gate skips a tick;
  // -1 once no preview consumer is active, not the last value.
  ok &= expect(previewDownscaleMetric(-1.0, true, 1.8) == 1.8,
               "preview downscale metric: a downscale that ran");
  ok &= expect(previewDownscaleMetric(1.8, true) == 1.8,
               "preview downscale metric: kept while the gate skips a tick");
  ok &= expect(previewDownscaleMetric(1.8, false) == -1.0,
               "preview downscale metric: -1 once the consumers stopped");
  ok &= expect(previewDownscaleMetric(-1.0, false) == -1.0,
               "preview downscale metric: -1 without consumers (1080p, no preview)");

  return ok ? 0 : 1;
}
