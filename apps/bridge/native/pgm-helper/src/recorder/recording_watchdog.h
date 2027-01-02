#pragma once

#include <cstdint>

namespace broadify::pgm {

/** Frames reach the recording, but none has been written for this long: the recording is over. */
constexpr uint64_t kRecordingStallNs = 10'000'000'000ULL;

/**
 * Notices a recording that no longer grows although frames arrive: an encoder
 * that cannot be rebuilt, one that takes frames and returns none, a volume
 * that does not answer. Without frames (no signal, a source with another
 * geometry) nothing is expected and nothing is reported.
 * Pure; the engine calls it about twice a second with its counters.
 */
class RecordingWatchdog {
 public:
  void arm(uint64_t nowNs) {
    written_ = 0;
    attempted_ = 0;
    progressAtNs_ = nowNs;
  }

  /** True when `attempted` keeps growing and `written` has not for kRecordingStallNs. */
  bool onTick(uint64_t nowNs, uint64_t attempted, uint64_t written) {
    const bool idle = attempted == attempted_;
    attempted_ = attempted;
    if (written != written_ || idle) {
      written_ = written;
      progressAtNs_ = nowNs;
      return false;
    }
    return nowNs > progressAtNs_ && nowNs - progressAtNs_ >= kRecordingStallNs;
  }

 private:
  uint64_t written_ = 0;
  uint64_t attempted_ = 0;
  uint64_t progressAtNs_ = 0;
};

}  // namespace broadify::pgm
