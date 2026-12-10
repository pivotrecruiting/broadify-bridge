#pragma once

#include <algorithm>
#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <optional>

namespace broadify::meeting {

// Age of the camera picture the program shows (state.get
// continuity.program_camera). The program loop reports every tick (the only
// writer); state.get reads it without a lock. A reopen or a cut only changes
// which picture is shown: the maxima and the sum go on, and reading resets
// nothing. Times are steady-clock nanoseconds, as in VideoFrame::timestampNs.
class ProgramCameraAgeMeter {
 public:
  // A shown picture older than this counts as held (staleTotalMs).
  static constexpr uint64_t kStaleAfterNs = 250'000'000u;
  // Window of maxRecentMs, in one-second buckets.
  static constexpr size_t kRecentSeconds = 10u;

  struct Snapshot {
    // Age of the picture shown at the time of the read; nullopt while the
    // program shows no camera picture.
    std::optional<uint64_t> currentMs;
    // As of the last tick: the highest age a shown picture reached, ever and
    // within the last 10 s, and the time a shown picture was older than
    // kStaleAfterNs, summed.
    uint64_t maxMs = 0u;
    uint64_t maxRecentMs = 0u;
    uint64_t staleTotalMs = 0u;
  };

  // Program tick at `tickNs`: from now on the program shows the camera
  // picture captured at `capturedNs`, or none (0).
  void noteTick(uint64_t tickNs, uint64_t capturedNs) {
    const uint64_t shown = shownCapturedNs_.load(std::memory_order_relaxed);
    if (shown != 0u && lastTickNs_ != 0u && tickNs > lastTickNs_) {
      // The picture of the last tick was on air until this one.
      const uint64_t staleFrom = std::max(lastTickNs_, shown + kStaleAfterNs);
      if (tickNs > staleFrom) {
        staleNs_.fetch_add(tickNs - staleFrom, std::memory_order_relaxed);
      }
      notePeak(tickNs, tickNs - shown);
    }
    const uint64_t next = capturedNs == 0u ? 0u : std::min(capturedNs, tickNs);
    if (next != 0u) {
      notePeak(tickNs, tickNs - next);
    }
    shownCapturedNs_.store(next, std::memory_order_relaxed);
    lastTickNs_ = std::max(lastTickNs_, tickNs);
  }

  Snapshot snapshot(uint64_t nowNs) const {
    Snapshot result;
    const uint64_t shown = shownCapturedNs_.load(std::memory_order_relaxed);
    if (shown != 0u) {
      result.currentMs = (nowNs > shown ? nowNs - shown : 0u) / kNsPerMs;
    }
    result.maxMs = maxMs_.load(std::memory_order_relaxed);
    const uint64_t nowSecond = nowNs / kNsPerSecond;
    for (const std::atomic<uint64_t> &bucket : recent_) {
      const uint64_t packed = bucket.load(std::memory_order_relaxed);
      if ((packed >> 32u) + kRecentSeconds > nowSecond) {
        result.maxRecentMs = std::max(result.maxRecentMs, packed & kLow32);
      }
    }
    result.staleTotalMs = staleNs_.load(std::memory_order_relaxed) / kNsPerMs;
    return result;
  }

 private:
  static constexpr uint64_t kNsPerMs = 1'000'000u;
  static constexpr uint64_t kNsPerSecond = 1'000'000'000u;
  static constexpr uint64_t kLow32 = 0xffffffffu;

  void notePeak(uint64_t atNs, uint64_t ageNs) {
    const uint64_t ageMs = std::min(ageNs / kNsPerMs, kLow32);
    if (ageMs > maxMs_.load(std::memory_order_relaxed)) {
      maxMs_.store(ageMs, std::memory_order_relaxed);
    }
    // One bucket per second: the second (upper half) and its maximum (lower
    // half) in one word, so a reader never pairs a second with another
    // second's maximum.
    const uint64_t second = atNs / kNsPerSecond;
    std::atomic<uint64_t> &bucket = recent_[second % kRecentSeconds];
    const uint64_t packed = bucket.load(std::memory_order_relaxed);
    if ((packed >> 32u) != second || (packed & kLow32) < ageMs) {
      bucket.store((second << 32u) | ageMs, std::memory_order_relaxed);
    }
  }

  std::atomic<uint64_t> shownCapturedNs_{0u};
  std::atomic<uint64_t> maxMs_{0u};
  std::atomic<uint64_t> staleNs_{0u};
  std::array<std::atomic<uint64_t>, kRecentSeconds> recent_{};
  // Writer only.
  uint64_t lastTickNs_ = 0u;
};

// The helper's continuity counters of state.get, besides the camera sessions
// (CameraSource::cameraSessions). Lock-free, monotonic, never reset.
struct ContinuityCounters {
  ProgramCameraAgeMeter programCamera;
  // Raw-stream clients of the virtual camera that got the stream header
  // (raw_frame_server.cpp). Readers of the Windows shared memory are not
  // counted.
  std::atomic<uint64_t> vcamRawConnects{0u};
  // Program ticks without a camera picture while a camera is wanted
  // (MeetingState::cameraWanted) and the program's camera layer is on. A tick
  // is one pass of the program loop: one per frame while a source runs, else
  // at most every 100 ms (every second without a consumer).
  std::atomic<uint64_t> ticksWithoutCameraLayer{0u};
};

}  // namespace broadify::meeting
