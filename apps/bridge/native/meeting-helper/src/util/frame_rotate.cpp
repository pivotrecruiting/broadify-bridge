#include "util/frame_rotate.h"

#include <algorithm>
#include <cstring>
#include <utility>

#if defined(__APPLE__)
#include <Accelerate/Accelerate.h>
#endif

namespace broadify::meeting {

std::optional<CameraRotation> cameraRotationFromDegrees(int64_t degrees) {
  switch (degrees) {
    case 0:
      return CameraRotation::None;
    case 90:
      return CameraRotation::Clockwise90;
    case 180:
      return CameraRotation::Clockwise180;
    case 270:
      return CameraRotation::Clockwise270;
    default:
      return std::nullopt;
  }
}

void rotateRgbaPixelsScalar(const uint8_t *src, uint32_t width, uint32_t height,
                            CameraRotation rotation, uint8_t *dst) {
  if (src == nullptr || dst == nullptr || width == 0u || height == 0u) {
    return;
  }
  const bool swap = cameraRotationSwapsEdges(rotation);
  const uint32_t outWidth = swap ? height : width;
  const uint32_t outHeight = swap ? width : height;
  if (rotation == CameraRotation::None) {
    std::memcpy(dst, src, static_cast<size_t>(width) * height * 4u);
    return;
  }
  // Output-ordered tiles: each tile writes a 32x32 block of the output and
  // reads a 32x32 block of the input, so both stay cache resident.
  constexpr uint32_t kTile = 32u;
  const auto *srcPixels = reinterpret_cast<const uint32_t *>(src);
  auto *dstPixels = reinterpret_cast<uint32_t *>(dst);
  for (uint32_t tileY = 0; tileY < outHeight; tileY += kTile) {
    const uint32_t endY = std::min(outHeight, tileY + kTile);
    for (uint32_t tileX = 0; tileX < outWidth; tileX += kTile) {
      const uint32_t endX = std::min(outWidth, tileX + kTile);
      for (uint32_t oy = tileY; oy < endY; ++oy) {
        uint32_t *row = dstPixels + static_cast<size_t>(oy) * outWidth;
        for (uint32_t ox = tileX; ox < endX; ++ox) {
          uint32_t sx = 0;
          uint32_t sy = 0;
          switch (rotation) {
            case CameraRotation::Clockwise90:
              // Output (ox, oy) shows input (oy, height - 1 - ox).
              sx = oy;
              sy = height - 1u - ox;
              break;
            case CameraRotation::Clockwise180:
              sx = width - 1u - ox;
              sy = height - 1u - oy;
              break;
            case CameraRotation::Clockwise270:
              sx = width - 1u - oy;
              sy = ox;
              break;
            case CameraRotation::None:
              sx = ox;
              sy = oy;
              break;
          }
          std::memcpy(&row[ox], &srcPixels[static_cast<size_t>(sy) * width + sx],
                      sizeof(uint32_t));
        }
      }
    }
  }
}

bool rotateRgbaFrame(const VideoFrame &in, CameraRotation rotation,
                     VideoFrame &out) {
  if (rotation == CameraRotation::None || in.width == 0u || in.height == 0u ||
      in.rgba.size() < static_cast<size_t>(in.width) * in.height * 4u) {
    return false;
  }
  const bool swap = cameraRotationSwapsEdges(rotation);
  out.width = swap ? in.height : in.width;
  out.height = swap ? in.width : in.height;
  out.timestampNs = in.timestampNs;
  out.captureQpc = in.captureQpc;
  out.rgba.resize(static_cast<size_t>(in.width) * in.height * 4u);
#if defined(__APPLE__)
  vImage_Buffer source;
  source.data = const_cast<uint8_t *>(in.rgba.data());
  source.width = in.width;
  source.height = in.height;
  source.rowBytes = static_cast<size_t>(in.width) * 4u;
  vImage_Buffer destination;
  destination.data = out.rgba.data();
  destination.width = out.width;
  destination.height = out.height;
  destination.rowBytes = static_cast<size_t>(out.width) * 4u;
  const uint8_t rotationConstant =
      rotation == CameraRotation::Clockwise90    ? kRotate90DegreesClockwise
      : rotation == CameraRotation::Clockwise180 ? kRotate180DegreesClockwise
                                                 : kRotate270DegreesClockwise;
  const Pixel_8888 background = {0, 0, 0, 0};
  if (vImageRotate90_ARGB8888(&source, &destination, rotationConstant,
                              background, kvImageNoFlags) == kvImageNoError) {
    return true;
  }
#endif
  rotateRgbaPixelsScalar(in.rgba.data(), in.width, in.height, rotation,
                         out.rgba.data());
  return true;
}

CameraRotation cameraRotationForIndex(
    const std::map<int, uint32_t> &rotationByIndex, int cameraIndex) {
  const auto entry = rotationByIndex.find(cameraIndex);
  if (entry == rotationByIndex.end()) {
    return CameraRotation::None;
  }
  return cameraRotationFromDegrees(entry->second).value_or(CameraRotation::None);
}

bool turnCameraFrameInPlace(VideoFrame &frame, CameraRotation rotation,
                            VideoFrame &scratch) {
  if (!rotateRgbaFrame(frame, rotation, scratch)) {
    return false;
  }
  std::swap(frame, scratch);
  return true;
}

}  // namespace broadify::meeting
