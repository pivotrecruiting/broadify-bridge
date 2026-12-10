#include "preview/preview_frame_store.h"

#include <chrono>
#include <cstdint>
#include <iostream>
#include <thread>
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

  // The pipeline retires on every live tick nobody reads.
  store.clear();
  ok &= expect(store.sequence() == retiredSequence,
               "clearing an empty store is no new sequence");

  // An emptied store is nothing to wait for: a reader that has just connected
  // (sequence 0) or that holds the retired frame waits for the next publish
  // instead of returning at once to find no frame, again and again.
  const auto shortly = std::chrono::milliseconds(50);
  ok &= expect(!store.waitForNewFrame(0u, std::chrono::steady_clock::now() + shortly) &&
                   !store.waitForNewFrame(firstSequence,
                                          std::chrono::steady_clock::now() + shortly),
               "a reader waits through an emptied store until its deadline");

  std::thread publisher([&] {
    std::this_thread::sleep_for(shortly);
    store.publish(2u, 2u, second.data(), second.size());
  });
  const auto waitStart = std::chrono::steady_clock::now();
  const bool woken = store.waitForNewFrame(
      0u, waitStart + std::chrono::milliseconds(900));
  const auto waited = std::chrono::steady_clock::now() - waitStart;
  publisher.join();
  ok &= expect(woken && waited < std::chrono::milliseconds(800),
               "the next publish wakes a reader waiting on an emptied store");
  ok &= expect(store.copyLatestIfNew(retiredSequence, frame) &&
                   frame.rgba == second,
               "the first frame after a retired one is the newly published frame");

  if (ok) {
    std::cout << "preview_frame_store_test passed" << std::endl;
  }
  return ok ? 0 : 1;
}
