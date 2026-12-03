// Camera rotation (ADR-0010, addendum 2026-11-26): rotateRgbaFrame turns the
// camera picture clockwise; the platform path (vImage on macOS) and the
// scalar path agree pixel for pixel, also across tile borders and with odd
// edges.
#include "util/frame_rotate.h"

#include <cstdint>
#include <cstdlib>
#include <iostream>
#include <map>
#include <vector>

using broadify::meeting::CameraRotation;
using broadify::meeting::VideoFrame;
using broadify::meeting::cameraRotationForIndex;
using broadify::meeting::cameraRotationFromDegrees;
using broadify::meeting::cameraRotationSwapsEdges;
using broadify::meeting::rotateRgbaFrame;
using broadify::meeting::rotateRgbaPixelsScalar;
using broadify::meeting::turnCameraFrameInPlace;

#define CHECK(expr)                                                     \
  do {                                                                  \
    if (!(expr)) {                                                       \
      std::cerr << "CHECK failed at " << __FILE__ << ":" << __LINE__    \
                << ": " << #expr << "\n";                              \
      std::exit(1);                                                      \
    }                                                                   \
  } while (0)

namespace {

// Pixel value that encodes its source position, distinct per channel.
uint32_t pixelId(uint32_t x, uint32_t y) {
  return (x & 0xffu) | ((y & 0xffu) << 8u) | (((x >> 8u) & 0xffu) << 16u) |
         (static_cast<uint32_t>(0xa0u + ((y >> 8u) & 0x0fu)) << 24u);
}

VideoFrame patternFrame(uint32_t width, uint32_t height) {
  VideoFrame frame;
  frame.width = width;
  frame.height = height;
  frame.timestampNs = 4242u;
  frame.captureQpc = 77u;
  frame.rgba.resize(static_cast<size_t>(width) * height * 4u);
  for (uint32_t y = 0; y < height; ++y) {
    for (uint32_t x = 0; x < width; ++x) {
      const uint32_t id = pixelId(x, y);
      uint8_t *pixel = &frame.rgba[(static_cast<size_t>(y) * width + x) * 4u];
      pixel[0] = static_cast<uint8_t>(id);
      pixel[1] = static_cast<uint8_t>(id >> 8u);
      pixel[2] = static_cast<uint8_t>(id >> 16u);
      pixel[3] = static_cast<uint8_t>(id >> 24u);
    }
  }
  return frame;
}

uint32_t pixelAt(const VideoFrame &frame, uint32_t x, uint32_t y) {
  const uint8_t *pixel = &frame.rgba[(static_cast<size_t>(y) * frame.width + x) * 4u];
  return static_cast<uint32_t>(pixel[0]) | (static_cast<uint32_t>(pixel[1]) << 8u) |
         (static_cast<uint32_t>(pixel[2]) << 16u) |
         (static_cast<uint32_t>(pixel[3]) << 24u);
}

// Where output pixel (ox, oy) comes from, straight from the definition of a
// clockwise turn (independent of the implementation's index math).
void expectedSource(CameraRotation rotation, uint32_t width, uint32_t height,
                    uint32_t ox, uint32_t oy, uint32_t &sx, uint32_t &sy) {
  switch (rotation) {
    case CameraRotation::Clockwise90:  // top-left goes to top-right
      sx = oy;
      sy = height - 1u - ox;
      return;
    case CameraRotation::Clockwise180:
      sx = width - 1u - ox;
      sy = height - 1u - oy;
      return;
    case CameraRotation::Clockwise270:  // top-left goes to bottom-left
      sx = width - 1u - oy;
      sy = ox;
      return;
    case CameraRotation::None:
      sx = ox;
      sy = oy;
      return;
  }
}

void checkRotation(uint32_t width, uint32_t height, CameraRotation rotation) {
  const VideoFrame in = patternFrame(width, height);
  VideoFrame out;
  CHECK(rotateRgbaFrame(in, rotation, out));
  const bool swap = cameraRotationSwapsEdges(rotation);
  CHECK(out.width == (swap ? height : width));
  CHECK(out.height == (swap ? width : height));
  CHECK(out.timestampNs == in.timestampNs);
  CHECK(out.captureQpc == in.captureQpc);
  for (uint32_t oy = 0; oy < out.height; ++oy) {
    for (uint32_t ox = 0; ox < out.width; ++ox) {
      uint32_t sx = 0;
      uint32_t sy = 0;
      expectedSource(rotation, width, height, ox, oy, sx, sy);
      CHECK(pixelAt(out, ox, oy) == pixelId(sx, sy));
    }
  }
  // The platform path (vImage on macOS) equals the scalar reference.
  std::vector<uint8_t> scalar(in.rgba.size());
  rotateRgbaPixelsScalar(in.rgba.data(), width, height, rotation, scalar.data());
  CHECK(scalar == out.rgba);
}

}  // namespace

int main() {
  CHECK(cameraRotationFromDegrees(0) == CameraRotation::None);
  CHECK(cameraRotationFromDegrees(90) == CameraRotation::Clockwise90);
  CHECK(cameraRotationFromDegrees(180) == CameraRotation::Clockwise180);
  CHECK(cameraRotationFromDegrees(270) == CameraRotation::Clockwise270);
  CHECK(!cameraRotationFromDegrees(45).has_value());
  CHECK(!cameraRotationFromDegrees(-90).has_value());
  CHECK(!cameraRotationFromDegrees(360).has_value());

  // 4x2 pattern, by hand: a b c d / e f g h.
  {
    const VideoFrame in = patternFrame(4u, 2u);
    VideoFrame out;
    CHECK(rotateRgbaFrame(in, CameraRotation::Clockwise90, out));
    CHECK(out.width == 2u && out.height == 4u);
    // Clockwise: e a / f b / g c / h d.
    CHECK(pixelAt(out, 0, 0) == pixelId(0, 1) && pixelAt(out, 1, 0) == pixelId(0, 0));
    CHECK(pixelAt(out, 0, 3) == pixelId(3, 1) && pixelAt(out, 1, 3) == pixelId(3, 0));
    CHECK(rotateRgbaFrame(in, CameraRotation::Clockwise270, out));
    // Counter-clockwise: d h / c g / b f / a e.
    CHECK(pixelAt(out, 0, 0) == pixelId(3, 0) && pixelAt(out, 1, 0) == pixelId(3, 1));
    CHECK(pixelAt(out, 0, 3) == pixelId(0, 0) && pixelAt(out, 1, 3) == pixelId(0, 1));
    CHECK(rotateRgbaFrame(in, CameraRotation::Clockwise180, out));
    CHECK(out.width == 4u && out.height == 2u);
    CHECK(pixelAt(out, 0, 0) == pixelId(3, 1) && pixelAt(out, 3, 1) == pixelId(0, 0));
  }

  for (const CameraRotation rotation :
       {CameraRotation::Clockwise90, CameraRotation::Clockwise180,
        CameraRotation::Clockwise270}) {
    checkRotation(4u, 2u, rotation);
    checkRotation(1u, 1u, rotation);
    checkRotation(33u, 17u, rotation);   // odd edges across 32x32 tiles
    checkRotation(65u, 96u, rotation);   // taller than wide
    checkRotation(320u, 180u, rotation);
  }

  // No turn and empty or short input: nothing to do, `out` stays untouched.
  {
    const VideoFrame in = patternFrame(4u, 2u);
    VideoFrame out;
    out.width = 7u;
    CHECK(!rotateRgbaFrame(in, CameraRotation::None, out));
    CHECK(!rotateRgbaFrame(VideoFrame{}, CameraRotation::Clockwise90, out));
    VideoFrame shortFrame = in;
    shortFrame.rgba.resize(8u);
    CHECK(!rotateRgbaFrame(shortFrame, CameraRotation::Clockwise90, out));
    CHECK(out.width == 7u);
  }

  // A reused output buffer keeps its capacity (no allocation per frame).
  {
    const VideoFrame in = patternFrame(64u, 36u);
    VideoFrame out;
    CHECK(rotateRgbaFrame(in, CameraRotation::Clockwise90, out));
    const uint8_t *data = out.rgba.data();
    CHECK(rotateRgbaFrame(in, CameraRotation::Clockwise270, out));
    CHECK(out.rgba.data() == data);
  }

  // Pipeline wiring: the rotation comes from the per-index map the pipeline
  // copies each tick; unknown index or a stray value is no turn.
  {
    const std::map<int, uint32_t> byIndex = {{0, 90u}, {1, 270u}, {2, 45u}};
    CHECK(cameraRotationForIndex(byIndex, 0) == CameraRotation::Clockwise90);
    CHECK(cameraRotationForIndex(byIndex, 1) == CameraRotation::Clockwise270);
    CHECK(cameraRotationForIndex(byIndex, 2) == CameraRotation::None);
    CHECK(cameraRotationForIndex(byIndex, 3) == CameraRotation::None);
    CHECK(cameraRotationForIndex({}, -1) == CameraRotation::None);

    // Program camera (index 0) and PiP camera (index 1) share one scratch
    // frame in a tick, as in the pipeline: each is turned in place by its own
    // rotation, and the buffers circulate instead of being allocated.
    const VideoFrame programIn = patternFrame(4u, 2u);
    const VideoFrame pipIn = patternFrame(2u, 4u);  // same pixel count
    VideoFrame program = programIn;
    VideoFrame pip = pipIn;
    VideoFrame scratch;
    const uint8_t *programBuffer = program.rgba.data();
    CHECK(turnCameraFrameInPlace(program, cameraRotationForIndex(byIndex, 0), scratch));
    CHECK(program.width == 2u && program.height == 4u);
    CHECK(program.timestampNs == programIn.timestampNs);
    CHECK(pixelAt(program, 0, 0) == pixelId(0, 1) && pixelAt(program, 1, 0) == pixelId(0, 0));
    CHECK(scratch.rgba.data() == programBuffer);  // the former buffer is the next scratch
    const uint8_t *pipBuffer = pip.rgba.data();
    CHECK(turnCameraFrameInPlace(pip, cameraRotationForIndex(byIndex, 1), scratch));
    CHECK(pip.width == 4u && pip.height == 2u);
    CHECK(pip.rgba.data() == programBuffer);      // written into the shared scratch
    CHECK(scratch.rgba.data() == pipBuffer);
    for (uint32_t oy = 0; oy < pip.height; ++oy) {
      for (uint32_t ox = 0; ox < pip.width; ++ox) {
        uint32_t sx = 0;
        uint32_t sy = 0;
        expectedSource(CameraRotation::Clockwise270, 2u, 4u, ox, oy, sx, sy);
        CHECK(pixelAt(pip, ox, oy) == pixelId(sx, sy));
      }
    }
    // The program picture is still the turned program picture.
    CHECK(pixelAt(program, 0, 3) == pixelId(3, 1) && pixelAt(program, 1, 3) == pixelId(3, 0));

    // A camera without a rotation is left alone, scratch included.
    VideoFrame upright = patternFrame(4u, 2u);
    const uint8_t *uprightBuffer = upright.rgba.data();
    CHECK(!turnCameraFrameInPlace(upright, cameraRotationForIndex(byIndex, 3), scratch));
    CHECK(upright.width == 4u && upright.rgba.data() == uprightBuffer);
    CHECK(scratch.rgba.data() == pipBuffer);
  }

  std::cout << "frame_rotate_test passed\n";
  return 0;
}
