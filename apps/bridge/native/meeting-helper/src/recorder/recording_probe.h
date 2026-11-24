#pragma once

#include "recorder/recording_codec.h"

#include <cstdint>
#include <string>
#include <vector>

namespace broadify::meeting {

// Hardware video encoders of this machine for the meeting recorder, reported
// by `meeting-helper --probe-recording` (ADR-0010). The bridge runs the probe
// once and derives `get_status.capabilities.meeting.recording` from it.
//
// Hardware only, like the encoders of the program stream and the PGM
// recording (ADR-0002/0006/0009): a software encoder is never listed, so a
// codec without a hardware encoder is not offered instead of silently falling
// back to the CPU.

struct RecordingEncoderInfo {
  RecordingCodec codec = RecordingCodec::H264;
  // Product name the platform reports for the encoder.
  std::string name;
  // "nvidia" | "amd" | "intel" | "unknown" on Windows (the rule the program
  // stream ranks its encoders with); empty on macOS, where VideoToolbox has
  // no vendor notion.
  std::string vendor;
  // The encoder takes a 3840x2160 picture with hardware required (ADR-0010,
  // addendum "4K nur ohne Keying"). Checked on macOS only; false elsewhere,
  // where the meeting program has no 4K.
  bool uhd = false;
};

struct RecordingProbeResult {
  // "videotoolbox" | "mediafoundation" | "none" (no recorder backend).
  std::string backend = "none";
  // False when the platform enumeration itself failed: the encoder list is
  // then unknown, which is not the same as "no hardware encoder". Where the
  // platform enumerates per codec (Windows), one codec's failure only leaves
  // that codec out; false means that no enumeration worked.
  bool ok = false;
  // One entry per enumerated hardware encoder, in the platform's order of
  // preference; a codec can appear more than once (two GPUs on Windows).
  std::vector<RecordingEncoderInfo> encoders;
};

// The probe line: one single-line JSON object,
//   {"type":"recording_probe","backend":"...","ok":true,
//    "encoders":[{"codec":"h264","name":"...","vendor":"...","uhd":true}]}
// with "vendor" only where the platform reports one; "uhd" always.
std::string recordingProbeJson(const RecordingProbeResult &result);

// Whether the enumeration found a hardware encoder for the codec.
bool recordingProbeHasEncoder(const RecordingProbeResult &result,
                              RecordingCodec codec);

// Whether the enumeration found a hardware encoder for the codec that takes
// a 3840x2160 picture (RecordingEncoderInfo::uhd).
bool recordingProbeHasUhdEncoder(const RecordingProbeResult &result,
                                 RecordingCodec codec);

// Platform enumeration (VideoToolbox, Media Foundation, or the empty result of
// a platform without a recorder backend). No compression session is created,
// no frame is encoded and no device is opened. On macOS each hardware encoder
// found is additionally asked whether it takes 3840x2160
// (VTCopySupportedPropertyDictionaryForEncoder, which briefly instantiates
// the encoder). Meant for `--probe-recording`, once per bridge run.
RecordingProbeResult probeRecordingEncoders();

#if defined(__APPLE__)
// The VideoToolbox encoder list of probeRecordingEncoders without its 4K
// check: every entry reports uhd false and no encoder is instantiated (a
// registry read, well under a millisecond). The recorder's start gate uses
// this; the 4K check of all five encoders took 74 to 150 ms on an M1 Pro and
// would slow down every recording start, 1080p included (review 2026-11-24).
RecordingProbeResult listRecordingEncoders();

// Whether a hardware encoder of the codec takes a picture of this size
// (the check of probeRecordingEncoders for one codec and any size). Stops at
// the first encoder that does, so it instantiates one encoder in the usual
// case. The recorder asks it only for a recording above 1080 lines.
bool recordingEncoderTakesSize(RecordingCodec codec, uint32_t width,
                               uint32_t height);
#endif

}  // namespace broadify::meeting
