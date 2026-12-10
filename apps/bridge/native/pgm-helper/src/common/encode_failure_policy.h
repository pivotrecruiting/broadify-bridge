#pragma once

#include <cstdint>

namespace broadify::pgm {

/**
 * Consecutive failed encode() calls of a configured preview encoder before it
 * is torn down and set up again. A hardware encoder that fails once (a dropped
 * sample, a busy driver) is left alone; one that fails frame after frame has
 * lost its session (VideoToolbox kVTInvalidSessionErr, a Media Foundation MFT
 * after MEError) and never comes back by itself: without a rebuild the viewer
 * sees a frozen picture while `dropped_frames` grows. Five frames are 170 ms at
 * 30 fps: fast enough that the web viewer's stall watchdog (5 s) never fires
 * for an encoder the helper can rebuild, long enough that a single hiccup does
 * not cost a keyframe.
 */
constexpr uint32_t kMaxConsecutiveEncodeFailures = 5;

/**
 * Decides, per failed encode() call, whether the encoder is rebuilt: after
 * kMaxConsecutiveEncodeFailures failures in a row, or at once when the encoder
 * itself reports that it is broken. A successful encode() resets the count.
 * Pure; the caller holds its own lock and performs the rebuild (teardown,
 * counter, event; the next frame configures a new encoder through the usual
 * set-up path, which forces a keyframe).
 */
class EncodeFailurePolicy {
 public:
  /**
   * One encode() call failed. `encoderBroken` is what the encoder reports about
   * itself (VideoEncoder::broken()). Returns true when the encoder is to be
   * rebuilt now; the count then starts over.
   */
  bool onFailure(bool encoderBroken = false) {
    ++consecutive_;
    if (!encoderBroken && consecutive_ < kMaxConsecutiveEncodeFailures) {
      return false;
    }
    consecutive_ = 0;
    return true;
  }

  /** One encode() call succeeded: the failures before it were a hiccup. */
  void onSuccess() { consecutive_ = 0; }

  /** A new encoder was set up or the old one went away: start from zero. */
  void reset() { consecutive_ = 0; }

  uint32_t consecutiveFailures() const { return consecutive_; }

 private:
  uint32_t consecutive_ = 0;
};

}  // namespace broadify::pgm
