// Pins the compositor geometry that changed for portrait programs: on a 16:9
// canvas with a 16:9 camera the keyed-presenter scale and the camera PiP
// inset must be exactly the former width-relative values; the presenter is
// always scaled uniformly by the canvas height (never squeezed, never cropped
// vertically) and the inset is sized against the short edge on a 9:16 canvas.
#include "compose/program_geometry.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <iostream>
#include <string>

#define CHECK(expr)                                                     \
  do {                                                                  \
    if (!(expr)) {                                                       \
      std::cerr << "CHECK failed at " << __FILE__ << ":" << __LINE__    \
                << ": " << #expr << "\n";                              \
      std::abort();                                                      \
    }                                                                   \
  } while (0)

namespace {

using broadify::meeting::cameraPipInsetGeometry;
using broadify::meeting::CameraPipInsetGeometry;
using broadify::meeting::keyedPresenterHeightFitScale;

// The geometry drawCameraPipInset used before the portrait change.
struct LegacyPipInset {
  bool visible = false;
  uint32_t x = 0;
  uint32_t y = 0;
  uint32_t width = 0;
  uint32_t height = 0;
  uint32_t margin = 0;
  uint32_t border = 0;
};

LegacyPipInset legacyPipInset(uint32_t width, uint32_t height,
                              uint32_t pipWidth, uint32_t pipHeight) {
  LegacyPipInset inset;
  inset.width = std::max<uint32_t>(1u, (width * 28u) / 100u);
  inset.height = std::max<uint32_t>(
      1u, static_cast<uint32_t>(
              (static_cast<uint64_t>(inset.width) * pipHeight) / pipWidth));
  inset.margin = std::max<uint32_t>(8u, width / 80u);
  inset.border = std::max<uint32_t>(2u, width / 480u);
  if (inset.width + inset.margin >= width ||
      inset.height + inset.margin >= height) {
    return inset;
  }
  inset.x = width - inset.width - inset.margin;
  inset.y = height - inset.height - inset.margin;
  inset.visible = true;
  return inset;
}

void expectPipParity(uint32_t width, uint32_t height, uint32_t pipWidth,
                     uint32_t pipHeight) {
  const LegacyPipInset legacy =
      legacyPipInset(width, height, pipWidth, pipHeight);
  const CameraPipInsetGeometry current =
      cameraPipInsetGeometry(width, height, pipWidth, pipHeight);
  CHECK(current.visible == legacy.visible);
  CHECK(current.width == legacy.width);
  CHECK(current.height == legacy.height);
  CHECK(current.margin == legacy.margin);
  CHECK(current.border == legacy.border);
  CHECK(current.x == legacy.x);
  CHECK(current.y == legacy.y);
}

struct PresenterCase {
  uint32_t canvasWidth, canvasHeight, sourceWidth, sourceHeight;
};

// The per-axis factors drawKeyedPresenterLayer / the GPU plan used before the
// portrait change (independent stretch on X and Y).
double legacyKx(const PresenterCase &entry) {
  return static_cast<double>(entry.canvasWidth) /
         static_cast<double>(entry.sourceWidth);
}

double legacyKy(const PresenterCase &entry) {
  return static_cast<double>(entry.canvasHeight) /
         static_cast<double>(entry.sourceHeight);
}

bool nearlyEqual(double left, double right) {
  return std::abs(left - right) <= 1e-9;
}

void testKeyedPresenterScale() {
  // Matching aspect: exactly the former per-axis factors (kx == ky).
  const PresenterCase sameAspect[] = {
      {1920, 1080, 1920, 1080}, {1920, 1080, 1280, 720},
      {1920, 1080, 3840, 2160}, {1920, 1080, 960, 540},
      {1280, 720, 1920, 1080},  {1280, 720, 1280, 720},
  };
  for (const auto &entry : sameAspect) {
    const double scale =
        keyedPresenterHeightFitScale(entry.canvasHeight, entry.sourceHeight);
    CHECK(scale == legacyKx(entry));
    CHECK(scale == legacyKy(entry));
  }

  // Camera at least as wide as the canvas aspect - every landscape camera on
  // the 9:16 canvas, an ultrawide camera on the 16:9 canvas: the height fit
  // is the uniform cover factor max(kx, ky). The camera height fills the
  // canvas height and the sides are cropped (no squeeze).
  const PresenterCase widerThanCanvas[] = {
      {1080, 1920, 1920, 1080}, {1080, 1920, 1280, 720},
      {1080, 1920, 3840, 2160}, {1080, 1920, 640, 480},
      {1080, 1920, 1280, 960},  {1920, 1080, 2560, 1080},
  };
  for (const auto &entry : widerThanCanvas) {
    const double scale =
        keyedPresenterHeightFitScale(entry.canvasHeight, entry.sourceHeight);
    CHECK(scale == std::max(legacyKx(entry), legacyKy(entry)));
    CHECK(nearlyEqual(scale * entry.sourceHeight, entry.canvasHeight));
    CHECK(scale * entry.sourceWidth >= entry.canvasWidth);
  }
  CHECK(keyedPresenterHeightFitScale(1920, 1080) == 1920.0 / 1080.0);

  // Camera narrower than the canvas (4:3 on 16:9): complete and undistorted,
  // with the background left and right of the 1440x1080 camera picture. The
  // cover factor max(kx, ky) (3.0 / 1.5) would scale the camera to 1440 rows
  // and cut the head off the bottom-anchored presenter.
  const struct {
    PresenterCase geometry;
    double expectedScale;
  } narrowerThanCanvas[] = {
      {{1920, 1080, 640, 480}, 2.25},
      {{1920, 1080, 1280, 960}, 1.125},
  };
  for (const auto &entry : narrowerThanCanvas) {
    const PresenterCase &geometry = entry.geometry;
    const double scale = keyedPresenterHeightFitScale(geometry.canvasHeight,
                                                      geometry.sourceHeight);
    CHECK(scale == entry.expectedScale);
    CHECK(scale == legacyKy(geometry));
    CHECK(scale < legacyKx(geometry));
    CHECK(scale * geometry.sourceHeight == 1080.0);
    CHECK(scale * geometry.sourceWidth == 1440.0);
    CHECK((geometry.canvasWidth - scale * geometry.sourceWidth) / 2.0 == 240.0);
  }

  // Degenerate input never divides by zero.
  CHECK(keyedPresenterHeightFitScale(1080, 0) == 1.0);
  CHECK(keyedPresenterHeightFitScale(0, 1080) == 1.0);
}

void testCameraPipInset() {
  // 16:9 canvases: unchanged against the former width-relative geometry, for
  // 16:9 and 4:3 PiP cameras.
  const uint32_t canvases[][2] = {
      {1920, 1080}, {1280, 720}, {3840, 2160}, {960, 540}, {640, 360}};
  for (const auto &canvas : canvases) {
    expectPipParity(canvas[0], canvas[1], 1920, 1080);
    expectPipParity(canvas[0], canvas[1], 1280, 720);
    expectPipParity(canvas[0], canvas[1], 640, 480);
  }
  const CameraPipInsetGeometry fullHd =
      cameraPipInsetGeometry(1920, 1080, 1920, 1080);
  CHECK(fullHd.visible);
  CHECK(fullHd.width == 537u && fullHd.height == 302u);
  CHECK(fullHd.margin == 24u && fullHd.border == 4u);
  CHECK(fullHd.x == 1359u && fullHd.y == 754u);

  // Portrait canvas: capped at 45% of the width, same margin/border as the
  // landscape canvas with the same short edge.
  const CameraPipInsetGeometry portrait =
      cameraPipInsetGeometry(1080, 1920, 1920, 1080);
  CHECK(portrait.visible);
  CHECK(portrait.width == 486u && portrait.height == 273u);
  CHECK(portrait.margin == 24u && portrait.border == 4u);
  CHECK(portrait.x == 1080u - 486u - 24u);
  CHECK(portrait.y == 1920u - 273u - 24u);
  CHECK(portrait.x >= portrait.border && portrait.y >= portrait.border);

  // Degenerate input draws nothing.
  CHECK(!cameraPipInsetGeometry(0, 0, 1920, 1080).visible);
  CHECK(!cameraPipInsetGeometry(1920, 1080, 0, 0).visible);
  // An inset taller than the canvas is skipped, as before.
  CHECK(!cameraPipInsetGeometry(1920, 200, 100, 1000).visible);
}

bool near(double a, double b) { return std::abs(a - b) < 1e-6; }

// Camera fit and draw scale (ADR-0010 addendum 2026-11-26): a turned camera
// in a landscape program is contained, everything else keeps cover; the
// factors of the status examples.
void testCameraFit() {
  using broadify::meeting::CameraFit;
  using broadify::meeting::cameraContainRect;
  using broadify::meeting::cameraDrawScale;
  using broadify::meeting::cameraFitMode;
  using broadify::meeting::cameraFitName;

  // Portrait picture (turned 1080p) in a landscape program: contain.
  CHECK(cameraFitMode(1080, 1920, 1920, 1080) == CameraFit::Contain);
  CHECK(cameraFitMode(2160, 3840, 3840, 2160) == CameraFit::Contain);
  // Landscape picture in a portrait program stays cover (as before), as do
  // equal orientations.
  CHECK(cameraFitMode(1920, 1080, 1080, 1920) == CameraFit::Cover);
  CHECK(cameraFitMode(1920, 1080, 1920, 1080) == CameraFit::Cover);
  CHECK(cameraFitMode(1080, 1920, 1080, 1920) == CameraFit::Cover);
  CHECK(cameraFitMode(640, 480, 1920, 1080) == CameraFit::Cover);

  CHECK(near(cameraDrawScale(1920, 1080, 1080, 1920, CameraFit::Cover), 1920.0 / 1080.0));
  CHECK(near(cameraDrawScale(3840, 2160, 1080, 1920, CameraFit::Cover), 1920.0 / 2160.0));
  CHECK(near(cameraDrawScale(1080, 1920, 1080, 1920, CameraFit::Cover), 1.0));
  CHECK(near(cameraDrawScale(1080, 1920, 1920, 1080, CameraFit::Contain), 0.5625));
  CHECK(near(cameraDrawScale(1920, 1080, 3840, 2160, CameraFit::Cover), 2.0));
  CHECK(near(cameraDrawScale(1280, 720, 1920, 1080, CameraFit::Cover), 1.5));
  CHECK(near(cameraDrawScale(1920, 1080, 1920, 1080, CameraFit::Cover), 1.0));
  // Keyed presenter: by the canvas height.
  CHECK(near(cameraDrawScale(1920, 1080, 1080, 1920, CameraFit::HeightFit), 1920.0 / 1080.0));
  CHECK(near(cameraDrawScale(1080, 1920, 1920, 1080, CameraFit::HeightFit), 0.5625));
  CHECK(near(cameraDrawScale(0, 0, 1920, 1080, CameraFit::Cover), 1.0));

  const auto rect = cameraContainRect(1080, 1920, 1920, 1080);
  CHECK(near(rect.width, 607.5));
  CHECK(near(rect.height, 1080.0));
  CHECK(near(rect.x, 656.25));
  CHECK(near(rect.y, 0.0));

  CHECK(std::string(cameraFitName(CameraFit::Cover)) == "cover");
  CHECK(std::string(cameraFitName(CameraFit::Contain)) == "contain");
  CHECK(std::string(cameraFitName(CameraFit::HeightFit)) == "height_fit");
}

// Scaler switches and per-frame sampling: Catmull-Rom only when the picture
// is scaled, sharpening only when enlarged, bilinear switch = former picture.
void testCameraSampling() {
  using broadify::meeting::CameraScalerSettings;
  using broadify::meeting::cameraSamplingFor;
  using broadify::meeting::parseCameraScalerSettings;

  const CameraScalerSettings defaults = parseCameraScalerSettings(nullptr, nullptr);
  CHECK(defaults.bicubic);
  CHECK(near(defaults.sharpen, 0.2));
  CHECK(!parseCameraScalerSettings("bilinear", nullptr).bicubic);
  CHECK(parseCameraScalerSettings("bicubic", nullptr).bicubic);
  CHECK(parseCameraScalerSettings("lanczos", nullptr).bicubic);
  CHECK(near(parseCameraScalerSettings(nullptr, "0").sharpen, 0.0));
  CHECK(near(parseCameraScalerSettings(nullptr, "0.4").sharpen, 0.4f));
  CHECK(near(parseCameraScalerSettings(nullptr, "3").sharpen, 0.5));
  CHECK(near(parseCameraScalerSettings(nullptr, "-1").sharpen, 0.0));
  CHECK(near(parseCameraScalerSettings(nullptr, "x").sharpen, 0.2f));
  CHECK(near(parseCameraScalerSettings(nullptr, "").sharpen, 0.2f));

  // Factor 1 (turned camera in portrait, 1080p in 1080p): today's path.
  CHECK(!cameraSamplingFor(1.0, defaults, false).bicubic);
  CHECK(cameraSamplingFor(1.0, defaults, false).sharpen == 0.0f);
  // Enlarged 1.78x: Catmull-Rom + sharpening.
  CHECK(cameraSamplingFor(1920.0 / 1080.0, defaults, false).bicubic);
  CHECK(near(cameraSamplingFor(1920.0 / 1080.0, defaults, false).sharpen, 0.2f));
  // Reduced 0.889x (4K portrait) and contained 0.5625x: Catmull-Rom, no sharpening.
  CHECK(cameraSamplingFor(1920.0 / 2160.0, defaults, false).bicubic);
  CHECK(cameraSamplingFor(1920.0 / 2160.0, defaults, false).sharpen == 0.0f);
  CHECK(cameraSamplingFor(0.5625, defaults, false).sharpen == 0.0f);
  // Slightly enlarged (below the threshold): Catmull-Rom without sharpening.
  CHECK(cameraSamplingFor(1.04, defaults, false).bicubic);
  CHECK(cameraSamplingFor(1.04, defaults, false).sharpen == 0.0f);
  // The keyed presenter enlarged (9:16 keyed 1.78x, a speaker layout above
  // 1.05, a 720p camera): Catmull-Rom, but no sharpening (halo at the edge).
  CHECK(cameraSamplingFor(1920.0 / 1080.0, defaults, true).bicubic);
  CHECK(cameraSamplingFor(1920.0 / 1080.0, defaults, true).sharpen == 0.0f);
  CHECK(cameraSamplingFor(1.5, parseCameraScalerSettings(nullptr, "0.4"), true).sharpen == 0.0f);
  CHECK(!cameraSamplingFor(1.0, defaults, true).bicubic);
  // Bilinear switch: the former sampling at every factor.
  const CameraScalerSettings bilinear = parseCameraScalerSettings("bilinear", "0.4");
  CHECK(!cameraSamplingFor(1.778, bilinear, false).bicubic);
  CHECK(cameraSamplingFor(1.778, bilinear, false).sharpen == 0.0f);
}

}  // namespace

int main() {
  testCameraSampling();
  testKeyedPresenterScale();
  testCameraPipInset();
  testCameraFit();
  std::cout << "program_geometry_test passed\n";
  return 0;
}
