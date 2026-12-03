// Camera fit through the production renderProgramFrame (ADR-0010 addendum
// 2026-11-26): a portrait camera picture (a camera mounted upright, turned
// back by the pipeline) in a landscape program is shown whole between columns
// of the program background instead of being cropped and enlarged; every
// other pairing still fills the frame. An enlarged picture on the CPU path is
// resampled (vImage on macOS), not drawn nearest-neighbour. ctest runs this
// binary twice: GPU compositor (when the machine has one) and
// BROADIFY_MEETING_GPU_COMPOSITOR=0 for the CPU path.
#include "compose/compositor.h"

#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <string>
#include <vector>

using broadify::meeting::CompositorSnapshot;
using broadify::meeting::Options;
using broadify::meeting::VideoFrame;
using broadify::meeting::lastCompositorBackend;
using broadify::meeting::renderProgramFrame;

#define CHECK(expr)                                                     \
  do {                                                                  \
    if (!(expr)) {                                                       \
      std::cerr << "CHECK failed at " << __FILE__ << ":" << __LINE__    \
                << ": " << #expr << "\n";                              \
      std::abort();                                                      \
    }                                                                   \
  } while (0)

namespace {

VideoFrame solidFrame(uint32_t width, uint32_t height, uint8_t r, uint8_t g,
                      uint8_t b) {
  VideoFrame frame;
  frame.width = width;
  frame.height = height;
  frame.timestampNs = 1000u + width * 7u + height;
  frame.rgba.resize(static_cast<size_t>(width) * height * 4u);
  for (size_t i = 0; i < frame.rgba.size(); i += 4u) {
    frame.rgba[i + 0] = r;
    frame.rgba[i + 1] = g;
    frame.rgba[i + 2] = b;
    frame.rgba[i + 3] = 255u;
  }
  return frame;
}

std::vector<uint8_t> render(const Options &options, const VideoFrame &camera) {
  CompositorSnapshot snapshot;
  snapshot.backgroundMode = "dark";
  snapshot.keyerEnabled = false;
  snapshot.cameraRender.enabled = true;
  snapshot.cameraRender.mirror = false;
  std::vector<uint8_t> output;
  renderProgramFrame(options, snapshot, &camera, nullptr, nullptr, nullptr,
                     nullptr, nullptr, 0u, output);
  CHECK(output.size() == static_cast<size_t>(options.width) * options.height * 4u);
  return output;
}

const uint8_t *pixelAt(const std::vector<uint8_t> &frame, const Options &options,
                       uint32_t x, uint32_t y) {
  return &frame[(static_cast<size_t>(y) * options.width + x) * 4u];
}

bool isRed(const std::vector<uint8_t> &frame, const Options &options, uint32_t x,
           uint32_t y) {
  const uint8_t *pixel = pixelAt(frame, options, x, y);
  return pixel[0] > 200u && pixel[1] < 60u && pixel[2] < 60u;
}

bool isBackground(const std::vector<uint8_t> &frame, const Options &options,
                  uint32_t x, uint32_t y) {
  const uint8_t *pixel = pixelAt(frame, options, x, y);
  return pixel[0] < 30u && pixel[1] < 30u && pixel[2] < 30u;
}

}  // namespace

int main() {
  // Portrait picture (90x160) in a 320x180 program: contained, scale 1.125,
  // 101.25 px wide at x 109.375; background left and right.
  {
    Options options;
    options.width = 320u;
    options.height = 180u;
    const std::vector<uint8_t> frame = render(options, solidFrame(90u, 160u, 255u, 0u, 0u));
    CHECK(isRed(frame, options, 160u, 90u));
    CHECK(isRed(frame, options, 115u, 5u));
    CHECK(isRed(frame, options, 205u, 175u));
    CHECK(isBackground(frame, options, 10u, 90u));
    CHECK(isBackground(frame, options, 100u, 90u));
    CHECK(isBackground(frame, options, 220u, 90u));
    CHECK(isBackground(frame, options, 310u, 90u));
  }

  // Landscape picture in a landscape program and in a portrait program:
  // cover, the whole frame is camera (unchanged behaviour).
  {
    Options landscape;
    landscape.width = 320u;
    landscape.height = 180u;
    const std::vector<uint8_t> wide = render(landscape, solidFrame(160u, 90u, 255u, 0u, 0u));
    CHECK(isRed(wide, landscape, 0u, 0u));
    CHECK(isRed(wide, landscape, 319u, 179u));
    Options portrait;
    portrait.width = 180u;
    portrait.height = 320u;
    const std::vector<uint8_t> tall = render(portrait, solidFrame(160u, 90u, 255u, 0u, 0u));
    CHECK(isRed(tall, portrait, 0u, 0u));
    CHECK(isRed(tall, portrait, 179u, 319u));
    // A turned camera in a portrait program fills it as well.
    const std::vector<uint8_t> turned = render(portrait, solidFrame(90u, 160u, 255u, 0u, 0u));
    CHECK(isRed(turned, portrait, 0u, 0u));
    CHECK(isRed(turned, portrait, 179u, 319u));
  }

  // An enlarged picture is resampled: a hard black/white edge in a 16x9
  // camera drawn at 20x into 320x180 shows intermediate values next to the
  // edge (nearest-neighbour would only have 0 and 255).
  {
    Options options;
    options.width = 320u;
    options.height = 180u;
    VideoFrame edge = solidFrame(16u, 9u, 0u, 0u, 0u);
    for (uint32_t y = 0; y < edge.height; ++y) {
      for (uint32_t x = edge.width / 2u; x < edge.width; ++x) {
        uint8_t *pixel = &edge.rgba[(static_cast<size_t>(y) * edge.width + x) * 4u];
        pixel[0] = pixel[1] = pixel[2] = 255u;
      }
    }
    const std::vector<uint8_t> frame = render(options, edge);
    int intermediate = 0;
    for (uint32_t x = 140u; x < 180u; ++x) {
      const uint8_t value = pixelAt(frame, options, x, 90u)[1];
      if (value > 30u && value < 225u) {
        ++intermediate;
      }
    }
    CHECK(intermediate >= 4);
    CHECK(pixelAt(frame, options, 20u, 90u)[1] < 30u);
    CHECK(pixelAt(frame, options, 300u, 90u)[1] > 225u);
  }

  std::cout << "compositor_camera_fit_test backend=" << lastCompositorBackend()
            << "\n";
  return 0;
}
