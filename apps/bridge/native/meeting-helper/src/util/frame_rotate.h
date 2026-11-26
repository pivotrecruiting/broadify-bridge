#pragma once

#include "capture/camera_source.h"

#include <cstdint>
#include <optional>

namespace broadify::meeting {

// Clockwise quarter turns of a camera picture (MeetingCameraRotationT in the
// bridge protocol): a camera mounted upright delivers a landscape signal whose
// picture is turned by 90 or 270 degrees; the pipeline turns it back before
// keyer and compositor (ADR-0010, addendum 2026-11-26).
enum class CameraRotation : uint32_t {
  None = 0,
  Clockwise90 = 90,
  Clockwise180 = 180,
  Clockwise270 = 270,
};

// The rotation for 0/90/180/270 degrees; nullopt for anything else.
std::optional<CameraRotation> cameraRotationFromDegrees(int64_t degrees);

inline uint32_t cameraRotationDegrees(CameraRotation rotation) {
  return static_cast<uint32_t>(rotation);
}

// True for 90 and 270 degrees: width and height of the picture swap.
inline bool cameraRotationSwapsEdges(CameraRotation rotation) {
  return rotation == CameraRotation::Clockwise90 ||
         rotation == CameraRotation::Clockwise270;
}

// Turns `in` (tightly packed 4-byte pixels, channel order irrelevant) by
// `rotation` clockwise into `out`: size, pixels and the timestamps of `in`;
// width and height are swapped for 90/270. `out` keeps its capacity, so a
// buffer reused across frames does not allocate. Returns false (and leaves
// `out` untouched) for an empty or inconsistent input and for None, where the
// caller simply keeps using `in`. macOS uses vImageRotate90_ARGB8888, every
// other platform the scalar path.
bool rotateRgbaFrame(const VideoFrame &in, CameraRotation rotation,
                     VideoFrame &out);

// Scalar reference of rotateRgbaFrame (32x32 tiles): `dst` must hold
// width * height * 4 bytes. Exposed so the test compares both paths.
void rotateRgbaPixelsScalar(const uint8_t *src, uint32_t width, uint32_t height,
                            CameraRotation rotation, uint8_t *dst);

}  // namespace broadify::meeting
