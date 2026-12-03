#pragma once

#include <cstddef>
#include <cstdint>

namespace broadify::meeting {

// Host-side GPU uniform ABI. MSL and HLSL declarations must match this layout.
struct GpuComposeUniforms {
  uint32_t width;
  uint32_t height;
  uint32_t backgroundMode;
  uint32_t frameIndex96;
  uint32_t cameraPresent;
  uint32_t cameraKeyed;
  uint32_t cameraMirror;
  uint32_t backPresent;
  float camScaleX;
  float camScaleY;
  float camBiasX;
  float camBiasY;
  float camMirrorConst;
  float camTexWidth;
  float camTexHeight;
  float backMirrorConst;
  float backScaleX;
  float backScaleY;
  float backBiasX;
  float backBiasY;
  uint32_t frontPresent;
  float frontScaleX;
  float frontScaleY;
  float frontBiasX;
  float frontBiasY;
  // Camera sampling (Metal): 1 = Catmull-Rom, 0 = bilinear; unsharp-mask
  // strength. The HLSL declaration keeps them as padding (D3D11 samples
  // bilinear in v1, ADR-0010 addendum 2026-11-26).
  float cameraBicubic;
  float cameraSharpen;
  float pad2;
  uint32_t maskPresent;
  uint32_t padK0;
  uint32_t padK1;
  uint32_t padK2;
  // Uploaded company background image (cover-fitted below all layers).
  uint32_t bgImagePresent;
  float bgImgScaleX;
  float bgImgScaleY;
  float bgImgBiasX;
  float bgImgBiasY;
  float padBG0;
  float padBG1;
  float padBG2;
};

static_assert(sizeof(GpuComposeUniforms) == 160u);
static_assert(offsetof(GpuComposeUniforms, maskPresent) == 112u);
static_assert(offsetof(GpuComposeUniforms, bgImagePresent) == 128u);

}  // namespace broadify::meeting
