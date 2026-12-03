#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <string>

namespace broadify::meeting {

// Source-pixel -> canvas-pixel factor of the keyed presenter layer, before the
// speaker-layout scale. Uniform "height fit": the camera height fills the
// canvas height and the same factor applies to both axes, so the presenter is
// never squeezed and - being anchored at the bottom - never loses the head.
// - Camera and canvas share an aspect ratio: the former per-axis factor.
// - Camera wider than the canvas (1920x1080 on 1080x1920): the sides are
//   cropped around the speaker position.
// - Camera narrower than the canvas (640x480 on 1920x1080): the background
//   stays visible left and right of the camera picture.
inline double keyedPresenterHeightFitScale(uint32_t canvasHeight,
                                           uint32_t sourceHeight) {
  if (canvasHeight == 0u || sourceHeight == 0u) {
    return 1.0;
  }
  return static_cast<double>(canvasHeight) / static_cast<double>(sourceHeight);
}

// How the camera picture is laid onto the program canvas (engine.camera_format
// `fit`, ADR-0010 addendum 2026-11-26).
enum class CameraFit {
  // Fills the canvas, cropped to its aspect (the un-keyed camera).
  Cover,
  // Shown whole, centered, the program background beside it.
  Contain,
  // The keyed presenter: scaled by the canvas height (see above).
  HeightFit,
};

inline const char *cameraFitName(CameraFit fit) {
  switch (fit) {
    case CameraFit::Contain:
      return "contain";
    case CameraFit::HeightFit:
      return "height_fit";
    case CameraFit::Cover:
      break;
  }
  return "cover";
}

// Fit of the un-keyed camera picture, given the edges as drawn (after the
// camera rotation): a portrait picture (a camera mounted upright, turned back)
// in a landscape program is shown whole with columns left and right, instead
// of being cropped to a 1080x607 strip and enlarged 1.78x. Everything else
// fills the program, including a landscape picture in a portrait program.
inline CameraFit cameraFitMode(uint32_t sourceWidth, uint32_t sourceHeight,
                               uint32_t canvasWidth, uint32_t canvasHeight) {
  if (sourceHeight > sourceWidth && canvasWidth > canvasHeight) {
    return CameraFit::Contain;
  }
  return CameraFit::Cover;
}

// Program pixels per camera pixel of the drawn picture (edges after the
// rotation), before the speaker-layout scale: cover max(cw/sw, ch/sh),
// contain min(...), height fit ch/sh. 1080p camera in 1080x1920: 1.778; 4K
// in 1080x1920: 0.889; turned 1080p in 1080x1920: 1.0; turned 1080p in
// 1920x1080: 0.5625; 1080p in 3840x2160: 2.0; 720p in 1080p: 1.5.
inline double cameraDrawScale(uint32_t sourceWidth, uint32_t sourceHeight,
                              uint32_t canvasWidth, uint32_t canvasHeight,
                              CameraFit fit) {
  if (sourceWidth == 0u || sourceHeight == 0u || canvasWidth == 0u ||
      canvasHeight == 0u) {
    return 1.0;
  }
  const double scaleX =
      static_cast<double>(canvasWidth) / static_cast<double>(sourceWidth);
  const double scaleY =
      static_cast<double>(canvasHeight) / static_cast<double>(sourceHeight);
  switch (fit) {
    case CameraFit::Contain:
      return std::min(scaleX, scaleY);
    case CameraFit::HeightFit:
      return scaleY;
    case CameraFit::Cover:
      break;
  }
  return std::max(scaleX, scaleY);
}

// A drawn camera picture counts as enlarged above this factor (status
// `upscaled`, web-app hint, sharpening): small factors such as 1080 -> 1088
// lines are not worth a warning.
inline constexpr double kCameraUpscaleThreshold = 1.05;

// Destination rectangle of a contained camera picture, centered on the
// canvas, in canvas pixels. Rotated 1080x1920 in 1920x1080: 607.5x1080 at
// x 656.25.
struct CameraContainRect {
  double x = 0.0;
  double y = 0.0;
  double width = 0.0;
  double height = 0.0;
};

inline CameraContainRect cameraContainRect(uint32_t sourceWidth,
                                           uint32_t sourceHeight,
                                           uint32_t canvasWidth,
                                           uint32_t canvasHeight) {
  CameraContainRect rect;
  const double scale = cameraDrawScale(sourceWidth, sourceHeight, canvasWidth,
                                       canvasHeight, CameraFit::Contain);
  rect.width = static_cast<double>(sourceWidth) * scale;
  rect.height = static_cast<double>(sourceHeight) * scale;
  rect.x = (static_cast<double>(canvasWidth) - rect.width) / 2.0;
  rect.y = (static_cast<double>(canvasHeight) - rect.height) / 2.0;
  return rect;
}

// Camera scaler of the GPU compositor (ADR-0010 addendum 2026-11-26). Test
// switches for the device A/B, forwarded to the helper by the bridge:
// BROADIFY_MEETING_CAMERA_SCALER=bilinear|bicubic (default bicubic) and
// BROADIFY_MEETING_CAMERA_SHARPEN=0..0.5 (default 0.2).
struct CameraScalerSettings {
  bool bicubic = true;
  float sharpen = 0.2f;
};

inline constexpr float kCameraSharpenMax = 0.5f;

// The settings for the two switch values (nullptr or empty = default; an
// unknown scaler name or an unreadable strength keeps the default; the
// strength is clamped to 0..kCameraSharpenMax).
inline CameraScalerSettings parseCameraScalerSettings(const char *scaler,
                                                      const char *sharpen) {
  CameraScalerSettings settings;
  if (scaler != nullptr && std::string(scaler) == "bilinear") {
    settings.bicubic = false;
  }
  if (sharpen != nullptr && sharpen[0] != '\0') {
    char *end = nullptr;
    const double value = std::strtod(sharpen, &end);
    if (end != sharpen && std::isfinite(value)) {
      settings.sharpen = static_cast<float>(
          std::clamp(value, 0.0, static_cast<double>(kCameraSharpenMax)));
    }
  }
  return settings;
}

// How the camera texture is sampled for one frame: Catmull-Rom whenever the
// picture is scaled (up or down, e.g. 0.889 from 4K), the plain bilinear
// path at factor 1 (camera pixels land on program pixels). Light sharpening
// only when enlarging beyond kCameraUpscaleThreshold, and never for the keyed
// presenter: its mask stays bilinear, so sharpening would steepen the
// camera's own background next to the hair edge into a halo (not tested on a
// device yet). The bilinear switch restores the former picture (no
// Catmull-Rom, no sharpening).
struct CameraSampling {
  bool bicubic = false;
  float sharpen = 0.0f;
};

inline CameraSampling cameraSamplingFor(double drawScale,
                                        const CameraScalerSettings &settings,
                                        bool keyed) {
  CameraSampling sampling;
  if (!settings.bicubic || !std::isfinite(drawScale) ||
      std::abs(drawScale - 1.0) < 1e-3) {
    return sampling;
  }
  sampling.bicubic = true;
  if (drawScale > kCameraUpscaleThreshold && !keyed) {
    sampling.sharpen = settings.sharpen;
  }
  return sampling;
}

// Placement of the conference camera picture-in-picture inset (bottom-right
// corner of the program frame).
struct CameraPipInsetGeometry {
  // False when the inset would not fit; nothing is drawn then.
  bool visible = false;
  uint32_t x = 0;
  uint32_t y = 0;
  uint32_t width = 0;
  uint32_t height = 0;
  uint32_t margin = 0;
  uint32_t border = 0;
};

// Inset width: 28% of the long canvas edge, capped at 45% of the canvas width
// so a portrait canvas does not lose half its width to the inset; the height
// follows the PiP camera's aspect ratio. Margin and border scale with the
// short edge. On a 16:9 canvas this is the former width-relative geometry
// (28% width, margin width/80, border width/480).
inline CameraPipInsetGeometry cameraPipInsetGeometry(uint32_t canvasWidth,
                                                     uint32_t canvasHeight,
                                                     uint32_t pipWidth,
                                                     uint32_t pipHeight) {
  CameraPipInsetGeometry geometry;
  if (canvasWidth == 0u || canvasHeight == 0u || pipWidth == 0u ||
      pipHeight == 0u) {
    return geometry;
  }
  const uint32_t longEdge = std::max(canvasWidth, canvasHeight);
  const uint32_t shortEdge = std::min(canvasWidth, canvasHeight);
  geometry.width = std::max<uint32_t>(
      1u, std::min<uint32_t>(
              static_cast<uint32_t>((static_cast<uint64_t>(canvasWidth) * 45u) / 100u),
              static_cast<uint32_t>((static_cast<uint64_t>(longEdge) * 28u) / 100u)));
  geometry.height = std::max<uint32_t>(
      1u, static_cast<uint32_t>(
              (static_cast<uint64_t>(geometry.width) * pipHeight) / pipWidth));
  geometry.margin = std::max<uint32_t>(8u, shortEdge / 45u);
  geometry.border = std::max<uint32_t>(2u, shortEdge / 270u);
  if (geometry.width + geometry.margin >= canvasWidth ||
      geometry.height + geometry.margin >= canvasHeight) {
    return geometry;
  }
  geometry.x = canvasWidth - geometry.width - geometry.margin;
  geometry.y = canvasHeight - geometry.height - geometry.margin;
  geometry.visible = true;
  return geometry;
}

}  // namespace broadify::meeting
