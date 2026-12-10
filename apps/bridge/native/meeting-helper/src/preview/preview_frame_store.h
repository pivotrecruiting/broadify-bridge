#pragma once

#include <cstdint>
#include <functional>
#include <condition_variable>
#include <chrono>
#include <mutex>
#include <vector>

namespace broadify::meeting {

struct PreviewFrame {
  uint32_t width = 0;
  uint32_t height = 0;
  uint64_t sequence = 0;
  uint64_t captureNs = 0;
  std::vector<uint8_t> rgba;
};

class PreviewFrameStore {
 public:
  void publish(uint32_t width, uint32_t height, const uint8_t *rgba, size_t rgbaSize);
  /**
   * Retires the stored frame: no reader gets it any more, readers that already
   * have it keep what they hold. For a picture that must not be handed out
   * again (a stopped camera) or that the program has left behind while nobody
   * was reading. Does nothing on an empty store. Wakes no reader: an empty
   * store is nothing to wait for (waitForNewFrame).
   */
  void clear();
  bool copyLatest(PreviewFrame &frame) const;
  bool copyLatestIfNew(uint64_t lastSequence, PreviewFrame &frame) const;
  /**
   * Calls `visitor` with the latest frame while holding the store lock, if its
   * sequence differs from `lastSequence`. For consumers that convert the frame
   * in place (one pass) instead of copying it first; keep the visitor short,
   * the pipeline's publish() waits on the same lock. Returns whether it ran.
   */
  bool visitLatestIfNew(uint64_t lastSequence, const std::function<void(const PreviewFrame &)> &visitor) const;
  /**
   * Waits until the store holds a frame other than `lastSequence`, or until
   * `deadline`. Returns whether there is one. An emptied store is nothing to
   * wait for: a reader keeps waiting through clear() for the next publish
   * instead of returning to find no frame.
   */
  bool waitForNewFrame(uint64_t lastSequence,
                       std::chrono::steady_clock::time_point deadline) const;
  uint64_t sequence() const;

 private:
  mutable std::mutex mutex_;
  mutable std::condition_variable cv_;
  PreviewFrame frame_;
};

}  // namespace broadify::meeting
