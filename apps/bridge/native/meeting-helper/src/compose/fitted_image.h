#pragma once

#include <cstdint>
#include <memory>
#include <mutex>
#include <vector>

namespace broadify::meeting {

// An image scaled once to the size it is drawn at, for an overlay the
// compositor blends on the CPU on every program tick at the same size: the
// cornerbug (logo). Sampling and alpha handling are those of the per-frame
// drawImageFit in compositor.cpp (bilinear on premultiplied RGBA, rounded to
// bytes, then un-premultiplied), so the blended frame is the same byte for
// byte; only the sampling moves out of the tick. Review 2026-11-24: drawn
// per frame, the logo at 40 % of a 4K program took 25.8 ms per tick (18 %,
// the default: about 5 ms), most of the 33.3 ms budget at 30 fps.
struct FittedImage {
  // Size the image is drawn at.
  uint32_t width = 0;
  uint32_t height = 0;
  // Straight (un-premultiplied) RGBA, width x height.
  std::vector<uint8_t> rgba;
  // Pixels that are not fully transparent, as runs within a row; a run is
  // either all opaque (copied) or all partly transparent (blended).
  struct Run {
    uint32_t y = 0;
    uint32_t x = 0;
    uint32_t length = 0;
    bool opaque = false;
  };
  std::vector<Run> runs;
};

// Drawn size of an image fitted (contain) into a target box, by
// drawImageFit's rule: scale = min(target / image) per axis, rounded, at
// least one pixel. False when the box or the image is empty.
bool fittedImageSize(uint32_t imageWidth, uint32_t imageHeight,
                     int targetWidth, int targetHeight, int &drawWidth,
                     int &drawHeight);

// Scales premultiplied RGBA (imageWidth x imageHeight, tightly packed) to
// drawWidth x drawHeight.
FittedImage fitImage(const uint8_t *premultipliedRgba, uint32_t imageWidth,
                     uint32_t imageHeight, int drawWidth, int drawHeight);

// Blends a fitted image with its top-left corner at (x, y) into an RGBA frame
// (tightly packed), clipped to the frame. Opaque pixels are written with
// alpha 255, partly transparent ones blended over the frame (alpha 255),
// fully transparent ones leave it as it is: blendPixel in compositor.cpp.
void blendFittedImage(uint8_t *frame, uint32_t frameWidth,
                      uint32_t frameHeight, int x, int y,
                      const FittedImage &image);

// One fitted image, scaled again only when its source or its drawn size
// changes. The source is held by its owner pointer, so a new image at the
// address of a released one is never mistaken for it. Thread-safe.
class FittedImageCache {
 public:
  std::shared_ptr<const FittedImage> get(
      const std::shared_ptr<const void> &source,
      const uint8_t *premultipliedRgba, uint32_t imageWidth,
      uint32_t imageHeight, int drawWidth, int drawHeight);

 private:
  std::mutex mutex_;
  std::shared_ptr<const void> source_;
  int drawWidth_ = 0;
  int drawHeight_ = 0;
  std::shared_ptr<const FittedImage> fitted_;
};

}  // namespace broadify::meeting
