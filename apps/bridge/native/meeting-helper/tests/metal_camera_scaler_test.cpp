// Camera scaler of the Metal compositor (ADR-0010 addendum 2026-11-26), on a
// synthetic texture (no camera): at factor 1 the picture is copied exactly
// (bilinear and Catmull-Rom alike), the bilinear setting is the former
// sampling, Catmull-Rom matches a CPU reference of the same kernel, and the
// unsharp mask leaves flat areas alone while it steepens an edge. Skipped on
// a machine without a Metal device.
#include "compose/metal_compositor.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <iostream>
#include <vector>

using broadify::meeting::MetalComposePlan;
using broadify::meeting::VideoFrame;
using broadify::meeting::metalCompositorAvailable;
using broadify::meeting::renderProgramFrameMetal;

#define CHECK(expr)                                                     \
  do {                                                                  \
    if (!(expr)) {                                                       \
      std::cerr << "CHECK failed at " << __FILE__ << ":" << __LINE__    \
                << ": " << #expr << "\n";                              \
      std::abort();                                                      \
    }                                                                   \
  } while (0)

namespace {

constexpr uint32_t kSourceWidth = 48u;
constexpr uint32_t kSourceHeight = 27u;

// Smooth gradients, a hard vertical edge, a thin bright line and a checker
// block: the structures a scaler gets wrong.
VideoFrame patternFrame() {
  VideoFrame frame;
  frame.width = kSourceWidth;
  frame.height = kSourceHeight;
  frame.timestampNs = 99u;
  frame.rgba.resize(static_cast<size_t>(kSourceWidth) * kSourceHeight * 4u);
  for (uint32_t y = 0; y < kSourceHeight; ++y) {
    for (uint32_t x = 0; x < kSourceWidth; ++x) {
      uint8_t *pixel = &frame.rgba[(static_cast<size_t>(y) * kSourceWidth + x) * 4u];
      const uint8_t gradient = static_cast<uint8_t>((x * 255u) / (kSourceWidth - 1u));
      pixel[0] = gradient;
      pixel[1] = x < 24u ? 30u : 220u;  // hard edge
      pixel[2] = static_cast<uint8_t>((y * 255u) / (kSourceHeight - 1u));
      if (y == 13u) {
        pixel[2] = 250u;  // thin line
      }
      if (x >= 36u && y >= 18u) {
        pixel[0] = ((x + y) % 2u) ? 240u : 15u;  // checker
      }
      pixel[3] = 255u;
    }
  }
  return frame;
}

float texel(const VideoFrame &frame, int x, int y, int channel) {
  x = std::clamp(x, 0, static_cast<int>(frame.width) - 1);
  y = std::clamp(y, 0, static_cast<int>(frame.height) - 1);
  return frame.rgba[(static_cast<size_t>(y) * frame.width + x) * 4u + channel] / 255.0f;
}

void catmullRomWeights(float f, float w[4]) {
  w[0] = f * (-0.5f + f * (1.0f - 0.5f * f));
  w[1] = 1.0f + f * f * (-2.5f + 1.5f * f);
  w[2] = f * (0.5f + f * (2.0f - 1.5f * f));
  w[3] = f * f * (-0.5f + 0.5f * f);
}

// CPU reference: 16-point Catmull-Rom, clamp-to-edge, clamped result.
float catmullRom(const VideoFrame &frame, float sx, float sy, int channel) {
  const float bx = std::floor(sx);
  const float by = std::floor(sy);
  float wx[4];
  float wy[4];
  catmullRomWeights(sx - bx, wx);
  catmullRomWeights(sy - by, wy);
  float sum = 0.0f;
  for (int j = 0; j < 4; ++j) {
    for (int i = 0; i < 4; ++i) {
      sum += wx[i] * wy[j] *
             texel(frame, static_cast<int>(bx) - 1 + i, static_cast<int>(by) - 1 + j, channel);
    }
  }
  return std::clamp(sum, 0.0f, 1.0f);
}

float bilinear(const VideoFrame &frame, float sx, float sy, int channel) {
  const float bx = std::floor(sx);
  const float by = std::floor(sy);
  const float fx = sx - bx;
  const float fy = sy - by;
  const int x0 = static_cast<int>(bx);
  const int y0 = static_cast<int>(by);
  const float top = texel(frame, x0, y0, channel) * (1.0f - fx) + texel(frame, x0 + 1, y0, channel) * fx;
  const float bottom =
      texel(frame, x0, y0 + 1, channel) * (1.0f - fx) + texel(frame, x0 + 1, y0 + 1, channel) * fx;
  return top * (1.0f - fy) + bottom * fy;
}

MetalComposePlan scalePlan(const VideoFrame &camera, uint32_t width, uint32_t height,
                           float step) {
  MetalComposePlan plan;
  plan.width = width;
  plan.height = height;
  plan.backgroundMode = 4;  // transparent: black outside the picture
  plan.cameraFrame = &camera;
  plan.camera.present = true;
  plan.camera.keyed = false;
  plan.camera.mirror = false;
  // src = (dest + 0.5) * step - 0.5: pixel centers line up at the origin.
  plan.camera.scaleX = step;
  plan.camera.scaleY = step;
  plan.camera.biasX = -0.5f;
  plan.camera.biasY = -0.5f;
  plan.camera.mirrorConst = static_cast<float>(camera.width) - 1.0f;
  return plan;
}

std::vector<uint8_t> render(const MetalComposePlan &plan) {
  std::vector<uint8_t> output;
  CHECK(renderProgramFrameMetal(plan, output));
  CHECK(output.size() == static_cast<size_t>(plan.width) * plan.height * 4u);
  return output;
}

struct Difference {
  int max = 0;
  double mean = 0.0;
};

template <typename Reference>
Difference compare(const std::vector<uint8_t> &output, const MetalComposePlan &plan,
                   const VideoFrame &camera, Reference reference) {
  Difference difference;
  size_t count = 0;
  for (uint32_t y = 0; y < plan.height; ++y) {
    for (uint32_t x = 0; x < plan.width; ++x) {
      const float sx = (x + 0.5f) * plan.camera.scaleX + plan.camera.biasX;
      const float sy = (y + 0.5f) * plan.camera.scaleY + plan.camera.biasY;
      // The picture extent of the shader: texel centers plus half a texel.
      const bool inside = sx >= -0.5f && sx < camera.width - 0.5f && sy >= -0.5f &&
                          sy < camera.height - 0.5f;
      for (int channel = 0; channel < 3; ++channel) {
        const float expected = inside ? reference(camera, sx, sy, channel) : 0.0f;
        const int expectedByte = static_cast<int>(expected * 255.0f + 0.5f);
        const int actual = output[(static_cast<size_t>(y) * plan.width + x) * 4u + channel];
        const int delta = std::abs(actual - expectedByte);
        difference.max = std::max(difference.max, delta);
        difference.mean += delta;
        ++count;
      }
    }
  }
  difference.mean /= static_cast<double>(std::max<size_t>(1u, count));
  return difference;
}

}  // namespace

int main() {
  if (!metalCompositorAvailable()) {
    std::cout << "metal_camera_scaler_test skipped: no Metal device\n";
    return 0;
  }
  const VideoFrame camera = patternFrame();

  // Factor 1: both samplers copy the picture exactly.
  for (const bool bicubic : {false, true}) {
    MetalComposePlan plan = scalePlan(camera, kSourceWidth, kSourceHeight, 1.0f);
    plan.cameraBicubic = bicubic;
    const std::vector<uint8_t> output = render(plan);
    for (size_t i = 0; i < output.size(); i += 4u) {
      CHECK(output[i + 0] == camera.rgba[i + 0]);
      CHECK(output[i + 1] == camera.rgba[i + 1]);
      CHECK(output[i + 2] == camera.rgba[i + 2]);
    }
  }

  // Enlarged 1.78x (607.5 -> 1080 in the real program): 85x48 from 48x27.
  const float step = 27.0f / 48.0f;
  MetalComposePlan bilinearPlan = scalePlan(camera, 85u, 48u, step);
  const std::vector<uint8_t> bilinearOutput = render(bilinearPlan);
  const Difference bilinearDifference = compare(bilinearOutput, bilinearPlan, camera, bilinear);
  std::cout << "bilinear vs CPU: max " << bilinearDifference.max << " mean "
            << bilinearDifference.mean << "\n";
  CHECK(bilinearDifference.max <= 1);

  MetalComposePlan bicubicPlan = bilinearPlan;
  bicubicPlan.cameraBicubic = true;
  const std::vector<uint8_t> bicubicOutput = render(bicubicPlan);
  const Difference bicubicDifference = compare(bicubicOutput, bicubicPlan, camera, catmullRom);
  std::cout << "catmull-rom vs CPU: max " << bicubicDifference.max << " mean "
            << bicubicDifference.mean << "\n";
  CHECK(bicubicDifference.max <= 1);
  CHECK(bicubicOutput != bilinearOutput);

  // Reduced 0.889x (1215 -> 1080 from 4K): Catmull-Rom as well.
  MetalComposePlan reducedPlan = scalePlan(camera, 42u, 24u, 2160.0f / 1920.0f);
  reducedPlan.cameraBicubic = true;
  const Difference reducedDifference =
      compare(render(reducedPlan), reducedPlan, camera, catmullRom);
  std::cout << "catmull-rom reduced vs CPU: max " << reducedDifference.max << "\n";
  CHECK(reducedDifference.max <= 1);

  // Sharpening: a flat area keeps its value, the hard edge gets steeper.
  MetalComposePlan sharpenPlan = bicubicPlan;
  sharpenPlan.cameraSharpen = 0.2f;
  const std::vector<uint8_t> sharpened = render(sharpenPlan);
  CHECK(sharpened != bicubicOutput);
  {
    // Green is flat (30) left of the edge at x < 24 source, i.e. dest x < ~40.
    const size_t flat = (static_cast<size_t>(10u) * sharpenPlan.width + 10u) * 4u + 1u;
    CHECK(sharpened[flat] == bicubicOutput[flat]);
    // Around the edge (source x 23.5 -> dest x ~41.7) the step is larger.
    const auto rowValue = [&](const std::vector<uint8_t> &frame, uint32_t x) {
      return static_cast<int>(frame[(static_cast<size_t>(10u) * sharpenPlan.width + x) * 4u + 1u]);
    };
    int plainStep = 0;
    int sharpStep = 0;
    for (uint32_t x = 38u; x < 46u; ++x) {
      plainStep = std::max(plainStep, rowValue(bicubicOutput, x + 1u) - rowValue(bicubicOutput, x));
      sharpStep = std::max(sharpStep, rowValue(sharpened, x + 1u) - rowValue(sharpened, x));
    }
    CHECK(sharpStep > plainStep);
  }

  std::cout << "metal_camera_scaler_test passed\n";
  return 0;
}
