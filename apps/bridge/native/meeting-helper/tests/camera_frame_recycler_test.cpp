// Camera frame buffers circulate between the published frame and a spare
// instead of being allocated and zero-filled per frame (review 2026-11-26:
// 33 MB per 4K frame, about 1 GB/s at 4K30).
#include "capture/camera_frame_recycler.h"

#include <cstdint>
#include <cstdlib>
#include <iostream>
#include <vector>

using broadify::meeting::CameraFrameRecycler;
using broadify::meeting::VideoFrame;

#define CHECK(expr)                                                     \
  do {                                                                  \
    if (!(expr)) {                                                       \
      std::cerr << "CHECK failed at " << __FILE__ << ":" << __LINE__    \
                << ": " << #expr << "\n";                              \
      std::exit(1);                                                      \
    }                                                                   \
  } while (0)

namespace {

// One camera frame as handleSampleBuffer builds it: buffer from the spare,
// pixels written, published.
const uint8_t *deliver(VideoFrame &latest, std::vector<uint8_t> &spare,
                       uint32_t width, uint32_t height, uint8_t value,
                       uint64_t timestampNs) {
  VideoFrame frame;
  frame.width = width;
  frame.height = height;
  frame.timestampNs = timestampNs;
  frame.rgba = CameraFrameRecycler::takeBuffer(spare, static_cast<std::size_t>(width) * height * 4u);
  for (uint8_t &byte : frame.rgba) {
    byte = value;
  }
  const uint8_t *written = frame.rgba.data();
  CameraFrameRecycler::publish(latest, spare, std::move(frame));
  return written;
}

}  // namespace

int main() {
  VideoFrame latest;
  std::vector<uint8_t> spare;

  const uint8_t *first = deliver(latest, spare, 8u, 4u, 1u, 10u);
  CHECK(latest.rgba.data() == first && latest.timestampNs == 10u);
  CHECK(spare.empty());  // the stream had no frame before
  const uint8_t *second = deliver(latest, spare, 8u, 4u, 2u, 20u);
  CHECK(second != first);
  CHECK(latest.rgba.data() == second && spare.data() == first);

  // From the third frame on, the two buffers alternate: no allocation.
  const uint8_t *third = deliver(latest, spare, 8u, 4u, 3u, 30u);
  CHECK(third == first);
  CHECK(spare.data() == second);
  const uint8_t *fourth = deliver(latest, spare, 8u, 4u, 4u, 40u);
  CHECK(fourth == second);

  // The published frame is the newest, whole and with its own pixels.
  CHECK(latest.width == 8u && latest.height == 4u && latest.timestampNs == 40u);
  CHECK(latest.rgba.size() == 8u * 4u * 4u);
  for (const uint8_t byte : latest.rgba) {
    CHECK(byte == 4u);
  }

  // A copy taken by the pipeline is not touched by the next frame.
  const VideoFrame copied = latest;
  (void)deliver(latest, spare, 8u, 4u, 5u, 50u);
  for (const uint8_t byte : copied.rgba) {
    CHECK(byte == 4u);
  }

  // A smaller frame (format change) reuses the spare's capacity; a larger
  // one gets a buffer of its size.
  (void)deliver(latest, spare, 4u, 2u, 6u, 60u);
  CHECK(latest.rgba.size() == 4u * 2u * 4u);
  (void)deliver(latest, spare, 16u, 8u, 7u, 70u);
  CHECK(latest.rgba.size() == 16u * 8u * 4u);
  for (const uint8_t byte : latest.rgba) {
    CHECK(byte == 7u);
  }

  std::cout << "camera_frame_recycler_test passed\n";
  return 0;
}
