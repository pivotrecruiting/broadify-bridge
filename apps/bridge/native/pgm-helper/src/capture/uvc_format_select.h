#pragma once

#include <cstdint>
#include <optional>
#include <vector>

namespace broadify::pgm {

/** Pixel layouts the Windows UVC backend can hand to the encoder path. */
enum class UvcSubtype { Nv12, Yuy2, Uyvy, Mjpg, Other };

/** One native mode a UVC device announces (Media Foundation native media type). */
struct UvcFormatCandidate {
  uint32_t width = 0;
  uint32_t height = 0;
  uint32_t fpsNum = 0;
  uint32_t fpsDen = 0;
  UvcSubtype subtype = UvcSubtype::Other;
};

/** Modes above this line count are never selected (same limit as the macOS backend). */
constexpr uint32_t kUvcMaxLines = 1080;

/**
 * Picks the device mode: largest geometry up to 1080 lines, then the highest
 * frame rate, then the subtype NV12 > YUY2 > UYVY > MJPG, so MJPG is only
 * chosen when the highest mode is not offered uncompressed. Ties keep the
 * device's own order. `allowMjpg` false leaves MJPG modes out (no decoder).
 * Returns the index into `candidates`, or -1 when no mode is usable.
 */
int selectUvcFormat(const std::vector<UvcFormatCandidate> &candidates, bool allowMjpg = true);

/** A frame duration exactly as a device states it (a CMTime's value and timescale on macOS). */
struct UvcFrameDuration {
  int64_t value = 0;
  int32_t timescale = 0;
};

/** One frame rate range of a mode, as the device announces it. */
struct UvcFrameRateRange {
  double maxFrameRate = 0.0;
  UvcFrameDuration minFrameDuration;
};

/**
 * The frame duration the macOS backend locks a mode to: the shortest one the
 * device announces (its highest rate), exactly as announced. A duration built
 * again from the rate as a decimal misses it for the NTSC rates: 29.97 fps
 * gives 1000/29970 s where the device states 1001/30000 s, and AVFoundation
 * refuses a duration outside the announced ranges by throwing. Ranges with no
 * usable duration are skipped; nullopt when none is left.
 */
std::optional<UvcFrameDuration> fastestFrameDuration(const std::vector<UvcFrameRateRange> &ranges);

/** "nv12" | "yuy2" | "uyvy" | "mjpg" | "other". */
const char *uvcSubtypeName(UvcSubtype subtype);

/**
 * Error code for a failed open or a failed first read, from the HRESULT. Same
 * codes as the macOS backend: `camera_permission_denied` (privacy gate),
 * `unsupported_format` (no media type could be negotiated), and
 * `device_in_use` for everything else, since a camera another application
 * holds is by far the usual reason a device that enumerates cannot start.
 */
const char *uvcOpenErrorCode(uint32_t hresult);

}  // namespace broadify::pgm
