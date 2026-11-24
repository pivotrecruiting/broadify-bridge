#include "recorder/recording_probe.h"

#if defined(__APPLE__)
#import <CoreFoundation/CoreFoundation.h>
#import <CoreMedia/CoreMedia.h>
#import <VideoToolbox/VideoToolbox.h>

#include <cstdint>
#include <optional>
#include <utility>

namespace broadify::meeting {
namespace {

std::optional<RecordingCodec> recordingCodecForType(CMVideoCodecType type) {
  switch (type) {
    case kCMVideoCodecType_H264:
      return RecordingCodec::H264;
    case kCMVideoCodecType_HEVC:
      return RecordingCodec::Hevc;
    case kCMVideoCodecType_AppleProRes422LT:
      return RecordingCodec::ProRes422Lt;
    case kCMVideoCodecType_AppleProRes422:
      return RecordingCodec::ProRes422;
    case kCMVideoCodecType_AppleProRes422HQ:
      return RecordingCodec::ProRes422Hq;
    default:
      return std::nullopt;
  }
}

std::string stringFromCFString(CFStringRef value) {
  if (value == nullptr) {
    return {};
  }
  const CFIndex capacity =
      CFStringGetMaximumSizeForEncoding(CFStringGetLength(value),
                                        kCFStringEncodingUTF8) +
      1;
  std::string text(static_cast<size_t>(capacity), '\0');
  if (!CFStringGetCString(value, text.data(), capacity,
                          kCFStringEncodingUTF8)) {
    return {};
  }
  text.resize(std::char_traits<char>::length(text.c_str()));
  return text;
}

// Size of the 4K meeting program (ADR-0010, addendum "4K nur ohne Keying").
constexpr int32_t kUhdWidth = 3840;
constexpr int32_t kUhdHeight = 2160;

// Whether this hardware encoder takes a 3840x2160 picture: VideoToolbox
// builds the encoder named by its ID for that size, with hardware required,
// and reports its properties. That briefly instantiates the encoder; no
// compression session is created and no frame is encoded. A hardware
// encoder that cannot take the size fails here, and the codec is then not
// offered for a 4K program.
bool encoderTakesUhd(CFStringRef encoderId, CMVideoCodecType codecType) {
  if (encoderId == nullptr) {
    return false;
  }
  const void *keys[] = {
      kVTVideoEncoderSpecification_EncoderID,
      kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder,
  };
  const void *values[] = {encoderId, kCFBooleanTrue};
  CFDictionaryRef specification = CFDictionaryCreate(
      kCFAllocatorDefault, keys, values, 2, &kCFTypeDictionaryKeyCallBacks,
      &kCFTypeDictionaryValueCallBacks);
  if (specification == nullptr) {
    return false;
  }
  CFDictionaryRef properties = nullptr;
  const OSStatus status = VTCopySupportedPropertyDictionaryForEncoder(
      kUhdWidth, kUhdHeight, codecType, specification, nullptr, &properties);
  CFRelease(specification);
  if (properties != nullptr) {
    CFRelease(properties);
  }
  return status == noErr;
}

}  // namespace

// The VideoToolbox encoder list, reduced to the hardware-accelerated encoders
// of the recording codecs. The list is a static registry read; for each
// encoder kept, encoderTakesUhd asks VideoToolbox whether it takes
// 3840x2160. No compression session is created and no frame is encoded.
RecordingProbeResult probeRecordingEncoders() {
  RecordingProbeResult result;
  result.backend = "videotoolbox";
  CFArrayRef encoders = nullptr;
  if (VTCopyVideoEncoderList(nullptr, &encoders) != noErr ||
      encoders == nullptr) {
    return result;
  }
  result.ok = true;
  const CFIndex count = CFArrayGetCount(encoders);
  for (CFIndex index = 0; index < count; ++index) {
    const auto *entry = static_cast<CFDictionaryRef>(
        CFArrayGetValueAtIndex(encoders, index));
    if (entry == nullptr ||
        CFDictionaryGetValue(entry,
                             kVTVideoEncoderList_IsHardwareAccelerated) !=
            kCFBooleanTrue) {
      continue;
    }
    const auto *typeNumber = static_cast<CFNumberRef>(
        CFDictionaryGetValue(entry, kVTVideoEncoderList_CodecType));
    SInt32 type = 0;
    if (typeNumber == nullptr ||
        !CFNumberGetValue(typeNumber, kCFNumberSInt32Type, &type)) {
      continue;
    }
    const std::optional<RecordingCodec> codec =
        recordingCodecForType(static_cast<CMVideoCodecType>(type));
    if (!codec) {
      continue;
    }
    RecordingEncoderInfo info;
    info.codec = *codec;
    info.name = stringFromCFString(static_cast<CFStringRef>(
        CFDictionaryGetValue(entry, kVTVideoEncoderList_DisplayName)));
    info.uhd = encoderTakesUhd(
        static_cast<CFStringRef>(
            CFDictionaryGetValue(entry, kVTVideoEncoderList_EncoderID)),
        static_cast<CMVideoCodecType>(type));
    result.encoders.push_back(std::move(info));
  }
  CFRelease(encoders);
  return result;
}

}  // namespace broadify::meeting
#endif
