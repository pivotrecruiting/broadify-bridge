#pragma once

#include "capture/camera_source.h"

#include <cstddef>
#include <cstdint>
#include <utility>
#include <vector>

namespace broadify::meeting {

// Pixel buffers of one camera stream, recycled between frames: the stream
// keeps the frame it last published (`latest`, copied out by the pipeline)
// and the buffer of the frame before (`spare`), which the next frame is
// written into. Without it every camera frame allocated and zero-filled a
// fresh buffer (33 MB at 4K, about 1 GB/s at 4K30) and freed the one it
// replaced. The caller holds the stream's lock for both calls and writes the
// pixels between them without it.
struct CameraFrameRecycler {
  // The buffer for the next frame of `bytes` bytes, taken out of `spare`:
  // the same size again neither allocates nor fills; anything else is
  // resized (growing beyond the capacity allocates once).
  static std::vector<uint8_t> takeBuffer(std::vector<uint8_t> &spare,
                                         std::size_t bytes) {
    std::vector<uint8_t> buffer = std::move(spare);
    spare.clear();
    buffer.resize(bytes);
    return buffer;
  }

  // Publishes `frame` as the stream's latest; the buffer it replaces becomes
  // the spare.
  static void publish(VideoFrame &latest, std::vector<uint8_t> &spare,
                      VideoFrame &&frame) {
    std::swap(latest, frame);
    spare = std::move(frame.rgba);
  }
};

}  // namespace broadify::meeting
