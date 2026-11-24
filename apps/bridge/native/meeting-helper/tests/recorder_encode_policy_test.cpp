#include "recorder/recorder_encode_policy.h"

#include <cmath>
#include <cstdint>
#include <iostream>

using broadify::meeting::kRecorderFinalizeTimeoutMs;
using broadify::meeting::RecorderAudioRebase;
using broadify::meeting::RecorderFrameClock;
using broadify::meeting::RecordingCodec;
using broadify::meeting::recorderKeyframeInterval;
using broadify::meeting::recorderMinFreeDiskBytes;
using broadify::meeting::recorderVideoBitrateBps;
using broadify::meeting::recorderVideoDataRateBps;

// The bridge gives recording.stop 20 s (meeting-helper-timeouts.ts); the
// helper-side finalize bound must leave headroom below it, otherwise the
// bridge reports failure while the helper is still finalizing.
static_assert(kRecorderFinalizeTimeoutMs > 0,
              "finalize timeout must be positive");
static_assert(kRecorderFinalizeTimeoutMs < 20'000,
              "finalize timeout must stay below the recording.stop RPC timeout");

namespace {

bool expect(bool condition, const char *what) {
  if (!condition) {
    std::cerr << "recorder_encode_policy_test failed: " << what << std::endl;
  }
  return condition;
}

uint64_t nsForFrame(uint64_t frame, uint32_t fps) {
  return static_cast<uint64_t>(
      std::llround((static_cast<long double>(frame) * 1'000'000'000.0L) /
                   static_cast<long double>(fps)));
}

}  // namespace

int main() {
  bool ok = true;

  const uint64_t bitrate1080 = recorderVideoBitrateBps(1920, 1080, 30);
  ok &= expect(bitrate1080 >= 21'000'000ull &&
                   bitrate1080 <= 22'500'000ull,
               "1080p30 bitrate is about 0.35 bpp");
  ok &= expect(recorderVideoBitrateBps(1280, 720, 30) == 9'676'800ull,
               "720p30 bitrate is 0.35 bpp");
  ok &= expect(recorderVideoBitrateBps(3840, 2160, 30) == 87'091'200ull,
               "4K30 bitrate is 0.35 bpp under the 4K cap");
  ok &= expect(recorderVideoBitrateBps(160, 90, 30) == 2'000'000ull,
               "tiny bitrate clamps to min");
  ok &= expect(recorderKeyframeInterval(30) == 60,
               "keyframe interval is two seconds");
  // The per-codec policy is re-exported from helper-common, where its values
  // are pinned (recording_encode_policy_test).
  ok &= expect(recorderVideoDataRateBps(RecordingCodec::H264, 1920, 1080, 30) ==
                   bitrate1080,
               "H.264 data rate is the H.264 bitrate");
  ok &= expect(recorderVideoDataRateBps(RecordingCodec::Hevc, 1920, 1080, 30) <
                   bitrate1080,
               "HEVC needs less than H.264");
  ok &= expect(recorderMinFreeDiskBytes(RecordingCodec::ProRes422Hq, 1920,
                                        1080, 30) >
                   recorderMinFreeDiskBytes(RecordingCodec::H264, 1920, 1080,
                                            30),
               "the free-disk floor grows with the codec's data rate");

  {
    RecorderFrameClock clock(30);
    auto plan = clock.plan(nsForFrame(0, 30));
    ok &= expect(plan.firstIndex == 0 && plan.count == 1 &&
                     !plan.discontinuity,
                 "first on-grid tick writes one frame");
    clock.commit(1);
    plan = clock.plan(nsForFrame(1, 30));
    ok &= expect(plan.firstIndex == 1 && plan.count == 1 &&
                     !plan.discontinuity,
                 "next on-grid tick writes one frame");
  }

  {
    RecorderFrameClock clock(30);
    auto plan = clock.plan(nsForFrame(2, 30));
    ok &= expect(plan.firstIndex == 0 && plan.count == 3 &&
                     !plan.discontinuity,
                 "three-frame gap is filled");
  }

  {
    RecorderFrameClock clock(30);
    auto plan = clock.plan(nsForFrame(5, 30));
    ok &= expect(plan.firstIndex == 0 && plan.count == 4 &&
                     !plan.discontinuity,
                 "six-frame gap caps first batch at four");
    clock.commit(4);
    plan = clock.plan(nsForFrame(5, 30));
    ok &= expect(plan.firstIndex == 4 && plan.count == 2 &&
                     !plan.discontinuity,
                 "six-frame gap fills the remainder next");
  }

  {
    RecorderFrameClock clock(30);
    auto plan = clock.plan(nsForFrame(45, 30));
    ok &= expect(plan.firstIndex == 45 && plan.count == 1 &&
                     plan.discontinuity,
                 "gap above one second jumps with discontinuity");
  }

  {
    RecorderFrameClock clock(30);
    auto plan = clock.plan(nsForFrame(1, 30));
    ok &= expect(plan.count == 2, "initial two-slot plan");
    clock.commit(2);
    plan = clock.plan(nsForFrame(1, 30));
    ok &= expect(plan.count == 0, "earlier tick writes no frame");
  }

  {
    RecorderFrameClock clock(30);
    auto plan = clock.plan(nsForFrame(3, 30));
    ok &= expect(plan.count == 4, "four slots planned");
    clock.commit(2);
    plan = clock.plan(nsForFrame(3, 30));
    ok &= expect(plan.firstIndex == 2 && plan.count == 2,
                 "uncommitted slots are planned again");
  }

  ok &= expect(kRecorderFinalizeTimeoutMs == 15'000,
               "finalize timeout is 15 s on both platforms");

  {
    // Default policy: samples captured before the writer session start are
    // dropped (and counted), everything at/after start is written rebased.
    RecorderAudioRebase rebase;
    const int64_t sessionStart = 1'000'000;
    const RecorderAudioRebase::Decision early =
        rebase.decide(sessionStart, sessionStart - 1);
    ok &= expect(!early.write, "sample before session start is dropped");
    ok &= expect(rebase.droppedBeforeStart() == 1 && rebase.written() == 0,
                 "dropped sample is counted");

    const RecorderAudioRebase::Decision atStart =
        rebase.decide(sessionStart, sessionStart);
    ok &= expect(atStart.write && atStart.timestamp == 0,
                 "sample at session start is written at t=0");

    const RecorderAudioRebase::Decision later =
        rebase.decide(sessionStart, sessionStart + 250'000);
    ok &= expect(later.write && later.timestamp == 250'000,
                 "sample after session start is rebased to the session");
    ok &= expect(rebase.written() == 2 && rebase.droppedBeforeStart() == 1,
                 "written samples are counted separately from dropped ones");

    ok &= expect(RecorderAudioRebase::rebase(sessionStart,
                                             sessionStart - 40'000) ==
                     -40'000,
                 "rebase helper reports the negative offset before start");

    rebase.reset();
    ok &= expect(rebase.written() == 0 && rebase.droppedBeforeStart() == 0,
                 "reset clears both counters");
  }

  if (!ok) {
    return 1;
  }
  std::cout << "recorder_encode_policy_test passed" << std::endl;
  return 0;
}
