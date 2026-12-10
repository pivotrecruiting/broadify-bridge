#include "preview/preview_frame_store.h"

#include <chrono>
#include <cstdint>
#include <iostream>
#include <vector>

using broadify::meeting::PreviewFrame;
using broadify::meeting::PreviewFrameStore;

namespace {

bool expect(bool condition, const char *what) {
  if (!condition) {
    std::cerr << "preview_frame_store_test failed: " << what << std::endl;
  }
  return condition;
}

}  // namespace

// The store hands out the program frame as last published, or nothing. A
// retired frame (clear) is never handed out again, which is what keeps the
// picture of a stopped camera away from a reader that connects later.
int main() {
  bool ok = true;
  PreviewFrameStore store;
  PreviewFrame frame;
  const std::vector<uint8_t> first(2u * 2u * 4u, 10u);
  const std::vector<uint8_t> second(2u * 2u * 4u, 20u);

  store.clear();
  ok &= expect(store.sequence() == 0u && !store.copyLatest(frame),
               "clearing a fresh store changes nothing");

  store.publish(2u, 2u, first.data(), first.size());
  const uint64_t firstSequence = store.sequence();
  ok &= expect(store.copyLatestIfNew(0u, frame) && frame.rgba == first &&
                   frame.sequence == firstSequence,
               "a published frame is handed out");

  store.clear();
  const uint64_t retiredSequence = store.sequence();
  bool visited = false;
  ok &= expect(retiredSequence != firstSequence,
               "retiring a frame is a new sequence for readers that wait for a change");
  ok &= expect(!store.copyLatest(frame) && !store.copyLatestIfNew(0u, frame) &&
                   !store.visitLatestIfNew(
                       0u, [&](const PreviewFrame &) { visited = true; }) &&
                   !visited,
               "a retired frame is not handed out again");

  // The pipeline retires on every live tick nobody reads: that must not look
  // like news to a reader that has just connected and waits for its frame.
  store.clear();
  ok &= expect(store.sequence() == retiredSequence &&
                   !store.waitForNewFrame(retiredSequence,
                                          std::chrono::steady_clock::now()),
               "clearing an empty store is no new sequence and wakes no reader");

  store.publish(2u, 2u, second.data(), second.size());
  ok &= expect(store.copyLatestIfNew(retiredSequence, frame) &&
                   frame.rgba == second,
               "the first frame after a retired one is the newly published frame");

  if (ok) {
    std::cout << "preview_frame_store_test passed" << std::endl;
  }
  return ok ? 0 : 1;
}
