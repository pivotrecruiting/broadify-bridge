#include "compose/fitted_image.h"

#include <algorithm>
#include <cmath>
#include <cstring>

namespace broadify::meeting {
namespace {

uint8_t clampByte(int value) {
  return static_cast<uint8_t>(std::clamp(value, 0, 255));
}

uint32_t div255(uint32_t value) {
  return (value + 128u + ((value + 128u) >> 8u)) >> 8u;
}

}  // namespace

bool fittedImageSize(uint32_t imageWidth, uint32_t imageHeight,
                     int targetWidth, int targetHeight, int &drawWidth,
                     int &drawHeight) {
  if (targetWidth <= 0 || targetHeight <= 0 || imageWidth == 0 ||
      imageHeight == 0) {
    return false;
  }
  const double scale =
      std::min(static_cast<double>(targetWidth) / static_cast<double>(imageWidth),
               static_cast<double>(targetHeight) / static_cast<double>(imageHeight));
  drawWidth = std::max(1, static_cast<int>(std::round(imageWidth * scale)));
  drawHeight = std::max(1, static_cast<int>(std::round(imageHeight * scale)));
  return true;
}

FittedImage fitImage(const uint8_t *premultipliedRgba, uint32_t imageWidth,
                     uint32_t imageHeight, int drawWidth, int drawHeight) {
  FittedImage fitted;
  if (premultipliedRgba == nullptr || imageWidth == 0 || imageHeight == 0 ||
      drawWidth <= 0 || drawHeight <= 0) {
    return fitted;
  }
  fitted.width = static_cast<uint32_t>(drawWidth);
  fitted.height = static_cast<uint32_t>(drawHeight);
  fitted.rgba.assign(static_cast<size_t>(drawWidth) * drawHeight * 4u, 0u);
  // The sampling of drawImageFit (compositor.cpp), unchanged: same
  // coordinates, weights, rounding and un-premultiplication.
  for (int y = 0; y < drawHeight; ++y) {
    const double sourceY =
        ((static_cast<double>(y) + 0.5) * imageHeight / drawHeight) - 0.5;
    const uint32_t y0 = static_cast<uint32_t>(std::clamp(
        static_cast<int>(std::floor(sourceY)), 0, static_cast<int>(imageHeight) - 1));
    const uint32_t y1 = std::min(y0 + 1u, imageHeight - 1u);
    const double yWeight = std::clamp(sourceY - std::floor(sourceY), 0.0, 1.0);
    for (int x = 0; x < drawWidth; ++x) {
      const double sourceX =
          ((static_cast<double>(x) + 0.5) * imageWidth / drawWidth) - 0.5;
      const uint32_t x0 = static_cast<uint32_t>(std::clamp(
          static_cast<int>(std::floor(sourceX)), 0, static_cast<int>(imageWidth) - 1));
      const uint32_t x1 = std::min(x0 + 1u, imageWidth - 1u);
      const double xWeight = std::clamp(sourceX - std::floor(sourceX), 0.0, 1.0);
      const size_t topLeft = (static_cast<size_t>(y0) * imageWidth + x0) * 4u;
      const size_t topRight = (static_cast<size_t>(y0) * imageWidth + x1) * 4u;
      const size_t bottomLeft = (static_cast<size_t>(y1) * imageWidth + x0) * 4u;
      const size_t bottomRight = (static_cast<size_t>(y1) * imageWidth + x1) * 4u;
      const auto sample = [&](size_t channel) {
        const double top = premultipliedRgba[topLeft + channel] * (1.0 - xWeight) +
                           premultipliedRgba[topRight + channel] * xWeight;
        const double bottom =
            premultipliedRgba[bottomLeft + channel] * (1.0 - xWeight) +
            premultipliedRgba[bottomRight + channel] * xWeight;
        return clampByte(static_cast<int>(
            std::round(top * (1.0 - yWeight) + bottom * yWeight)));
      };
      const uint8_t alpha = sample(3u);
      if (alpha == 0u) {
        continue;  // stays transparent (all zero)
      }
      uint8_t r = sample(0u);
      uint8_t g = sample(1u);
      uint8_t b = sample(2u);
      if (alpha < 255u) {
        r = clampByte((static_cast<int>(r) * 255) / alpha);
        g = clampByte((static_cast<int>(g) * 255) / alpha);
        b = clampByte((static_cast<int>(b) * 255) / alpha);
      }
      uint8_t *out =
          fitted.rgba.data() + (static_cast<size_t>(y) * drawWidth + x) * 4u;
      out[0] = r;
      out[1] = g;
      out[2] = b;
      out[3] = alpha;
    }
  }
  // Runs of visible pixels per row, split where opacity changes class.
  for (uint32_t y = 0; y < fitted.height; ++y) {
    const uint8_t *row = fitted.rgba.data() + static_cast<size_t>(y) * fitted.width * 4u;
    uint32_t x = 0;
    while (x < fitted.width) {
      const uint8_t alpha = row[x * 4u + 3u];
      if (alpha == 0u) {
        ++x;
        continue;
      }
      const bool opaque = alpha == 255u;
      const uint32_t start = x;
      while (x < fitted.width) {
        const uint8_t next = row[x * 4u + 3u];
        if (next == 0u || (next == 255u) != opaque) {
          break;
        }
        ++x;
      }
      fitted.runs.push_back({y, start, x - start, opaque});
    }
  }
  return fitted;
}

void blendFittedImage(uint8_t *frame, uint32_t frameWidth,
                      uint32_t frameHeight, int x, int y,
                      const FittedImage &image) {
  if (frame == nullptr || image.rgba.empty()) {
    return;
  }
  const int64_t frameW = static_cast<int64_t>(frameWidth);
  const int64_t frameH = static_cast<int64_t>(frameHeight);
  for (const FittedImage::Run &run : image.runs) {
    const int64_t frameY = static_cast<int64_t>(y) + run.y;
    if (frameY < 0 || frameY >= frameH) {
      continue;
    }
    // Clip the run to the frame's columns.
    int64_t begin = static_cast<int64_t>(x) + run.x;
    int64_t end = begin + run.length;
    const int64_t skipped = begin < 0 ? -begin : 0;
    begin = std::max<int64_t>(begin, 0);
    end = std::min<int64_t>(end, frameW);
    if (begin >= end) {
      continue;
    }
    const uint8_t *source = image.rgba.data() +
                            (static_cast<size_t>(run.y) * image.width + run.x +
                             static_cast<size_t>(skipped)) *
                                4u;
    uint8_t *target =
        frame + (static_cast<size_t>(frameY) * frameWidth + static_cast<size_t>(begin)) * 4u;
    const size_t count = static_cast<size_t>(end - begin);
    if (run.opaque) {
      // Straight RGBA with alpha 255: exactly what blendPixel writes.
      std::memcpy(target, source, count * 4u);
      continue;
    }
    for (size_t index = 0; index < count; ++index, source += 4, target += 4) {
      const uint32_t alpha = source[3];
      const uint32_t inverseAlpha = 255u - alpha;
      target[0] = static_cast<uint8_t>(div255(source[0] * alpha + target[0] * inverseAlpha));
      target[1] = static_cast<uint8_t>(div255(source[1] * alpha + target[1] * inverseAlpha));
      target[2] = static_cast<uint8_t>(div255(source[2] * alpha + target[2] * inverseAlpha));
      target[3] = 255u;
    }
  }
}

std::shared_ptr<const FittedImage> FittedImageCache::get(
    const std::shared_ptr<const void> &source, const uint8_t *premultipliedRgba,
    uint32_t imageWidth, uint32_t imageHeight, int drawWidth, int drawHeight) {
  std::lock_guard<std::mutex> lock(mutex_);
  if (fitted_ != nullptr && source_ == source && drawWidth_ == drawWidth &&
      drawHeight_ == drawHeight) {
    return fitted_;
  }
  fitted_ = std::make_shared<const FittedImage>(
      fitImage(premultipliedRgba, imageWidth, imageHeight, drawWidth, drawHeight));
  source_ = source;
  drawWidth_ = drawWidth;
  drawHeight_ = drawHeight;
  return fitted_;
}

}  // namespace broadify::meeting
