// The cornerbug (logo) scaled once and blended per tick (compose/fitted_image)
// against the per-frame drawImageFit it replaces in drawCornerbug: the frames
// must be the same byte for byte, also where the logo is clipped at the frame
// edges, and the per-tick cost at 4K must drop well below the former one
// (review 2026-11-24: 25.8 ms per tick for a logo at 40 % of a 4K program).
#include "compose/fitted_image.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <iostream>
#include <memory>
#include <random>
#include <string>
#include <vector>

using broadify::meeting::FittedImage;
using broadify::meeting::FittedImageCache;
using broadify::meeting::blendFittedImage;
using broadify::meeting::fitImage;
using broadify::meeting::fittedImageSize;

namespace {

bool expect(bool condition, const std::string &what) {
  if (!condition) {
    std::cerr << "fitted_image_test failed: " << what << std::endl;
  }
  return condition;
}

// --- Reference: drawImageFit and blendPixel as in compositor.cpp before the
// cornerbug moved to FittedImage (copied verbatim, only renamed). ---

uint8_t referenceClampByte(int value) {
  return static_cast<uint8_t>(std::clamp(value, 0, 255));
}

uint32_t referenceDiv255(uint32_t value) {
  return (value + 128u + ((value + 128u) >> 8u)) >> 8u;
}

void referenceBlendPixel(std::vector<uint8_t> &frame, uint32_t width, uint32_t height, int x, int y, uint8_t r, uint8_t g, uint8_t b, uint8_t a) {
  if (a == 0u) {
    return;
  }
  if (x < 0 || y < 0 || x >= static_cast<int>(width) || y >= static_cast<int>(height)) {
    return;
  }
  const size_t offset = (static_cast<size_t>(y) * width + static_cast<uint32_t>(x)) * 4u;
  if (a == 255u) {
    frame[offset + 0] = r;
    frame[offset + 1] = g;
    frame[offset + 2] = b;
    frame[offset + 3] = 255u;
    return;
  }
  const uint32_t inverseAlpha = 255u - a;
  frame[offset + 0] = static_cast<uint8_t>(referenceDiv255(r * a + frame[offset + 0] * inverseAlpha));
  frame[offset + 1] = static_cast<uint8_t>(referenceDiv255(g * a + frame[offset + 1] * inverseAlpha));
  frame[offset + 2] = static_cast<uint8_t>(referenceDiv255(b * a + frame[offset + 2] * inverseAlpha));
  frame[offset + 3] = 255u;
}

struct Image {
  uint32_t width = 0;
  uint32_t height = 0;
  std::vector<uint8_t> rgba;  // premultiplied
};

struct Box {
  int x = 0;
  int y = 0;
  int width = 0;
  int height = 0;
};

void referenceDrawImageFit(std::vector<uint8_t> &frame, uint32_t width, uint32_t height, const Box &target, const Image &image) {
  if (target.width <= 0 || target.height <= 0 || image.rgba.empty()) {
    return;
  }

  const double scale = std::min(
      static_cast<double>(target.width) / static_cast<double>(image.width),
      static_cast<double>(target.height) / static_cast<double>(image.height));
  const int drawWidth = std::max(1, static_cast<int>(std::round(image.width * scale)));
  const int drawHeight = std::max(1, static_cast<int>(std::round(image.height * scale)));
  const int drawX = target.x + (target.width - drawWidth) / 2;
  const int drawY = target.y + (target.height - drawHeight) / 2;

  for (int y = 0; y < drawHeight; ++y) {
    const double sourceY = ((static_cast<double>(y) + 0.5) * image.height / drawHeight) - 0.5;
    const uint32_t y0 = static_cast<uint32_t>(std::clamp(static_cast<int>(std::floor(sourceY)), 0, static_cast<int>(image.height) - 1));
    const uint32_t y1 = std::min(y0 + 1u, image.height - 1u);
    const double yWeight = std::clamp(sourceY - std::floor(sourceY), 0.0, 1.0);
    for (int x = 0; x < drawWidth; ++x) {
      const double sourceX = ((static_cast<double>(x) + 0.5) * image.width / drawWidth) - 0.5;
      const uint32_t x0 = static_cast<uint32_t>(std::clamp(static_cast<int>(std::floor(sourceX)), 0, static_cast<int>(image.width) - 1));
      const uint32_t x1 = std::min(x0 + 1u, image.width - 1u);
      const double xWeight = std::clamp(sourceX - std::floor(sourceX), 0.0, 1.0);
      const size_t topLeftOffset = (static_cast<size_t>(y0) * image.width + x0) * 4u;
      const size_t topRightOffset = (static_cast<size_t>(y0) * image.width + x1) * 4u;
      const size_t bottomLeftOffset = (static_cast<size_t>(y1) * image.width + x0) * 4u;
      const size_t bottomRightOffset = (static_cast<size_t>(y1) * image.width + x1) * 4u;
      const auto sample = [&](size_t channel) {
        const double top = image.rgba[topLeftOffset + channel] * (1.0 - xWeight) + image.rgba[topRightOffset + channel] * xWeight;
        const double bottom = image.rgba[bottomLeftOffset + channel] * (1.0 - xWeight) + image.rgba[bottomRightOffset + channel] * xWeight;
        return referenceClampByte(static_cast<int>(std::round(top * (1.0 - yWeight) + bottom * yWeight)));
      };
      const uint8_t alpha = sample(3u);
      if (alpha == 0u) {
        continue;
      }
      uint8_t r = sample(0u);
      uint8_t g = sample(1u);
      uint8_t b = sample(2u);
      if (alpha > 0u && alpha < 255u) {
        r = referenceClampByte((static_cast<int>(r) * 255) / alpha);
        g = referenceClampByte((static_cast<int>(g) * 255) / alpha);
        b = referenceClampByte((static_cast<int>(b) * 255) / alpha);
      }
      referenceBlendPixel(frame, width, height, drawX + x, drawY + y, r, g, b, alpha);
    }
  }
}

// --- End of reference. ---

// The new path as drawCornerbug uses it.
void drawFitted(std::vector<uint8_t> &frame, uint32_t width, uint32_t height,
                const Box &target, const Image &image) {
  int drawWidth = 0;
  int drawHeight = 0;
  if (image.rgba.empty() ||
      !fittedImageSize(image.width, image.height, target.width, target.height,
                       drawWidth, drawHeight)) {
    return;
  }
  const FittedImage fitted =
      fitImage(image.rgba.data(), image.width, image.height, drawWidth, drawHeight);
  blendFittedImage(frame.data(), width, height,
                   target.x + (target.width - drawWidth) / 2,
                   target.y + (target.height - drawHeight) / 2, fitted);
}

// A logo-like premultiplied image: transparent margin, an opaque body, soft
// (partly transparent) edges and random colors, so every alpha class and
// run boundary occurs.
Image makeLogo(uint32_t width, uint32_t height, uint32_t seed) {
  Image image;
  image.width = width;
  image.height = height;
  image.rgba.resize(static_cast<size_t>(width) * height * 4u);
  std::mt19937 random(seed);
  std::uniform_int_distribution<int> byte(0, 255);
  const double cx = width / 2.0;
  const double cy = height / 2.0;
  const double radius = std::min(width, height) * 0.42;
  for (uint32_t y = 0; y < height; ++y) {
    for (uint32_t x = 0; x < width; ++x) {
      const double distance = std::hypot(x + 0.5 - cx, y + 0.5 - cy);
      int alpha = 0;
      if (distance < radius - 6.0) {
        alpha = (x / 7u + y / 5u) % 9u == 0u ? byte(random) : 255;
      } else if (distance < radius) {
        alpha = static_cast<int>(255.0 * (radius - distance) / 6.0);
      }
      uint8_t *pixel = image.rgba.data() + (static_cast<size_t>(y) * width + x) * 4u;
      pixel[3] = static_cast<uint8_t>(alpha);
      for (int channel = 0; channel < 3; ++channel) {
        pixel[channel] = static_cast<uint8_t>(byte(random) * alpha / 255);
      }
    }
  }
  return image;
}

std::vector<uint8_t> makeBackground(uint32_t width, uint32_t height, uint32_t seed) {
  std::vector<uint8_t> frame(static_cast<size_t>(width) * height * 4u);
  std::mt19937 random(seed);
  std::uniform_int_distribution<int> byte(0, 255);
  for (uint8_t &value : frame) {
    value = static_cast<uint8_t>(byte(random));
  }
  return frame;
}

bool sameAsReference(uint32_t frameWidth, uint32_t frameHeight,
                     const Image &image, const Box &target,
                     const std::string &label) {
  std::vector<uint8_t> expected = makeBackground(frameWidth, frameHeight, 7u);
  std::vector<uint8_t> actual = expected;
  referenceDrawImageFit(expected, frameWidth, frameHeight, target, image);
  drawFitted(actual, frameWidth, frameHeight, target, image);
  size_t differing = 0;
  for (size_t index = 0; index < expected.size(); ++index) {
    differing += expected[index] != actual[index] ? 1u : 0u;
  }
  return expect(differing == 0u,
                label + ": byte-identical to drawImageFit (" +
                    std::to_string(differing) + " bytes differ)");
}

double medianMs(std::vector<double> samples) {
  std::sort(samples.begin(), samples.end());
  return samples[samples.size() / 2];
}

}  // namespace

int main() {
  bool ok = true;

  // Byte-identical to the per-frame path: down- and upscaled logos, wide and
  // tall boxes, and boxes hanging over every frame edge.
  const Image square = makeLogo(300, 300, 1u);
  const Image wide = makeLogo(512, 200, 2u);
  const Image tall = makeLogo(90, 260, 3u);
  const Image tiny = makeLogo(3, 2, 4u);
  ok &= sameAsReference(640, 360, square, {400, 20, 115, 115}, "square, downscaled");
  ok &= sameAsReference(640, 360, wide, {10, 200, 300, 140}, "wide, letterboxed");
  ok &= sameAsReference(640, 360, tall, {300, 40, 200, 300}, "tall, pillarboxed");
  ok &= sameAsReference(640, 360, tiny, {100, 100, 180, 180}, "tiny, upscaled");
  ok &= sameAsReference(640, 360, square, {-60, -40, 150, 150}, "clipped top left");
  ok &= sameAsReference(640, 360, square, {560, 300, 150, 150}, "clipped bottom right");
  ok &= sameAsReference(640, 360, wide, {-700, 100, 300, 100}, "fully outside");
  ok &= sameAsReference(1080, 1920, wide, {200, 1500, 432, 432}, "portrait program");
  // drawCornerbug's box at the slider's ends, on a 4K program.
  ok &= sameAsReference(3840, 2160, square,
                        {3840 * 82 / 100 - 307 / 2, 2160 * 12 / 100 - 307 / 2, 307, 307},
                        "4K, 8 %");
  ok &= sameAsReference(3840, 2160, wide,
                        {1920 - 1536 / 2, 1080 - 1536 / 2, 1536, 1536}, "4K, 40 %");

  // Empty inputs draw nothing.
  int drawWidth = -1;
  int drawHeight = -1;
  ok &= expect(!fittedImageSize(0, 10, 100, 100, drawWidth, drawHeight) &&
                   !fittedImageSize(10, 10, 0, 100, drawWidth, drawHeight),
               "an empty image or box has no drawn size");
  ok &= expect(fitImage(nullptr, 10, 10, 5, 5).rgba.empty(),
               "no pixels, nothing fitted");

  // The cache scales once per source and size.
  {
    FittedImageCache cache;
    auto owner = std::make_shared<Image>(square);
    const auto first =
        cache.get(owner, owner->rgba.data(), owner->width, owner->height, 120, 120);
    const auto again =
        cache.get(owner, owner->rgba.data(), owner->width, owner->height, 120, 120);
    ok &= expect(first == again, "cache: same source and size reuse the scaled image");
    const auto resized =
        cache.get(owner, owner->rgba.data(), owner->width, owner->height, 140, 140);
    ok &= expect(resized != first && resized->width == 140u,
                 "cache: a new size scales again");
    auto other = std::make_shared<Image>(wide);
    const auto replaced =
        cache.get(other, other->rgba.data(), other->width, other->height, 140, 140);
    ok &= expect(replaced != resized && replaced->rgba != resized->rgba,
                 "cache: a new logo scales again");
  }

  // Per-tick cost at 4K with the logo at 40 % of the width (1536 px box):
  // the former per-frame sampling against the blend of the cached image.
  {
    constexpr uint32_t kWidth = 3840;
    constexpr uint32_t kHeight = 2160;
    const Image logo = makeLogo(1024, 1024, 5u);
    const Box box{1920 - 768, 1080 - 768, 1536, 1536};
    std::vector<uint8_t> frame = makeBackground(kWidth, kHeight, 9u);
    int fittedWidth = 0;
    int fittedHeight = 0;
    fittedImageSize(logo.width, logo.height, box.width, box.height, fittedWidth,
                    fittedHeight);
    const FittedImage fitted =
        fitImage(logo.rgba.data(), logo.width, logo.height, fittedWidth, fittedHeight);
    std::vector<double> referenceMs;
    std::vector<double> blendMs;
    for (int run = 0; run < 5; ++run) {
      auto start = std::chrono::steady_clock::now();
      referenceDrawImageFit(frame, kWidth, kHeight, box, logo);
      referenceMs.push_back(std::chrono::duration<double, std::milli>(
                                std::chrono::steady_clock::now() - start)
                                .count());
      start = std::chrono::steady_clock::now();
      blendFittedImage(frame.data(), kWidth, kHeight,
                       box.x + (box.width - fittedWidth) / 2,
                       box.y + (box.height - fittedHeight) / 2, fitted);
      blendMs.push_back(std::chrono::duration<double, std::milli>(
                            std::chrono::steady_clock::now() - start)
                            .count());
    }
    const double reference = medianMs(referenceMs);
    const double blend = medianMs(blendMs);
    std::cout << "fitted_image_test: 4K logo at 40 %: per-frame sampling "
              << reference << " ms, cached blend " << blend << " ms"
              << std::endl;
    ok &= expect(blend * 4.0 < reference,
                 "the cached blend costs a fraction of the per-frame sampling");
  }

  if (!ok) {
    return 1;
  }
  std::cout << "fitted_image_test passed" << std::endl;
  return 0;
}
