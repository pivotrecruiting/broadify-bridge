#pragma once

#include "live_stream/video_frame.h"

#if defined(__APPLE__)
#include <CoreMedia/CoreMedia.h>
#endif
#include "live_stream/bitrate_ladder.h"
#include "live_stream/h264_annexb.h"

#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <vector>

namespace broadify::live {

/** One encoded H.264 access unit in Annex B (SPS/PPS prepended on keyframes). */
struct EncodedAccessUnit {
  std::vector<uint8_t> annexB;
  bool keyframe = false;
  uint64_t captureNs = 0;
#if defined(__APPLE__)
  /** The encoder's own sample (AVCC) for passthrough recording; retained, released by the receiver. */
  CMSampleBufferRef sample = nullptr;
#endif
};

/** Releases the unit's retained platform sample, if it carries one; the receiver calls it once it is done with the unit. */
inline void releaseEncodedSample(EncodedAccessUnit &unit) {
#if defined(__APPLE__)
  if (unit.sample != nullptr) {
    CFRelease(unit.sample);
    unit.sample = nullptr;
  }
#else
  (void)unit;
#endif
}

struct EncoderInfo {
  std::string backend;  // "videotoolbox" | "mediafoundation"
  bool hardware = false;
  std::string name;      // encoder product name where the platform reports one (Windows: MFT friendly name)
  std::string vendorId;  // hardware vendor id where the platform reports one (Windows: MFT_ENUM_HARDWARE_VENDOR_ID_Attribute)
  std::string settings;  // JSON object with the encoder settings that took effect (Windows: one entry per ICodecAPI setting); empty elsewhere
};

/**
 * Hardware H.264 encoder abstraction. `encode` is called on the capture thread
 * and must not block; `onAccessUnit` fires on the encoder's thread. No software
 * fallback: `configure` fails with `encoder_unavailable` when no hardware
 * encoder exists (surfaced to the bridge, never hidden).
 */
class VideoEncoder {
 public:
  virtual ~VideoEncoder() = default;
  virtual bool configure(const EncodeTarget &target, std::string &errorCode, std::string &error) = 0;
  virtual bool encode(const CapturedFrame &frame, bool forceKeyframe) = 0;
  virtual void setBitrate(uint32_t bitrateKbps, uint32_t maxBitrateKbps) = 0;
  virtual void requestKeyframe() = 0;
  virtual void flush() = 0;
  virtual EncoderInfo info() const = 0;
  /**
   * The encoder knows it cannot encode any more (VideoToolbox: the session was
   * invalidated, kVTInvalidSessionErr; Media Foundation: the session failed
   * after repeated MFT errors). Every encode() fails from then on; the owner
   * tears it down and configures a new one. False while nothing is known.
   */
  virtual bool broken() const { return false; }
  std::function<void(EncodedAccessUnit &&)> onAccessUnit;
};

/**
 * The platform's hardware H.264 encoder (macOS: VideoToolbox, Windows: Media
 * Foundation), or nullptr where none is implemented; callers report that as
 * `encoder_unavailable`. Defined in the platform encoder source of `live_stream`.
 */
std::unique_ptr<VideoEncoder> createHardwareEncoder();

#if defined(__APPLE__)
std::unique_ptr<VideoEncoder> createVideoToolboxEncoder();
#endif

}  // namespace broadify::live
