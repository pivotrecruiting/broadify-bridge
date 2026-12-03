// Covers the pure capture-format selector the macOS camera backend feeds with
// AVCaptureDevice.formats. Field finding (Nov 2026): an Elgato Cam Link 4K
// reports its 30 fps mode as the range 30.00003-30.00003, so the former exact
// `min <= target <= max` test never matched, nothing was configured and the
// device stayed at its 25 fps default (preview judder in a 30 fps stream).

#include "capture/capture_format_selection.h"

#include <cmath>
#include <cstdint>
#include <iostream>
#include <string>
#include <vector>

using broadify::meeting::CaptureFormatCandidate;
using broadify::meeting::CaptureFormatMatch;
using broadify::meeting::CaptureFormatSelection;
using broadify::meeting::CaptureFormatTarget;
using broadify::meeting::cameraHasUhdMode;
using broadify::meeting::cameraUhdFrameRates;
using broadify::meeting::captureFormatMatchName;
using broadify::meeting::kFpsTolerance;
using broadify::meeting::selectCaptureFormat;

namespace {

bool expect(bool condition, const char *what) {
  if (!condition) {
    std::cerr << "capture_format_selection_test failed: " << what << std::endl;
  }
  return condition;
}

bool near(double a, double b, double epsilon = 1e-9) {
  return std::fabs(a - b) <= epsilon;
}

CaptureFormatCandidate candidate(uint32_t width, uint32_t height,
                                 const char *pixelFormat,
                                 std::vector<std::pair<double, double>> ranges) {
  CaptureFormatCandidate out;
  out.width = width;
  out.height = height;
  out.pixelFormat = pixelFormat;
  for (const auto &range : ranges) {
    out.frameRateRanges.push_back({range.first, range.second});
  }
  return out;
}

// The Cam Link 4K ladder as AVFoundation reports it (every resolution lists
// the same four single-rate ranges).
std::vector<CaptureFormatCandidate> camLinkFormats() {
  const std::vector<std::pair<double, double>> rates{
      {25.0, 25.0},
      {30.00003000003, 30.00003000003},
      {50.0, 50.0},
      {60.00024000096, 60.00024000096},
  };
  return {
      candidate(640, 480, "420v", rates),
      candidate(1280, 720, "420v", rates),
      candidate(1920, 1080, "420v", rates),
      candidate(3840, 2160, "420v", rates),
  };
}

std::string describe(const CaptureFormatSelection &selection) {
  return std::string("index=") + std::to_string(selection.candidateIndex) +
         " range=" + std::to_string(selection.rangeIndex) +
         " fps=" + std::to_string(selection.fps) +
         " match=" + captureFormatMatchName(selection.match);
}

}  // namespace

int main() {
  bool ok = true;

  // Cam Link 4K: 30.00003 lies within the tolerance of the requested 30 and
  // the 1080p format is chosen with the device's own rate (not a synthetic 30).
  {
    const CaptureFormatSelection selection =
        selectCaptureFormat(camLinkFormats(), {1920, 1080, 30.0});
    ok &= expect(selection.candidateIndex == 2,
                 ("Cam Link picks 1920x1080: " + describe(selection)).c_str());
    ok &= expect(selection.rangeIndex == 1,
                 ("Cam Link picks the 30.00003 range: " + describe(selection)).c_str());
    ok &= expect(near(selection.fps, 30.00003000003),
                 ("Cam Link rate is the range's own 30.00003: " + describe(selection)).c_str());
    ok &= expect(selection.match == CaptureFormatMatch::Tolerant,
                 ("Cam Link match kind is tolerant: " + describe(selection)).c_str());
  }

  // A 720p request on the same ladder still lands on the device rate.
  {
    const CaptureFormatSelection selection =
        selectCaptureFormat(camLinkFormats(), {1280, 720, 30.0});
    ok &= expect(selection.candidateIndex == 1 && selection.rangeIndex == 1 &&
                     selection.match == CaptureFormatMatch::Tolerant,
                 ("Cam Link 720p request picks 1280x720 @ 30.00003 tolerant: " +
                  describe(selection))
                     .c_str());
  }

  // Portrait engine (1080x1920 canvas): the helper requests the landscape
  // equivalent (captureRequestSize -> 1920x1080), which lands on the same
  // 1080p mode as a landscape engine. The un-transposed canvas size would
  // penalise every mode below 1920 rows and drag the camera to 4K.
  {
    const CaptureFormatSelection transposed =
        selectCaptureFormat(camLinkFormats(), {1920, 1080, 30.0});
    ok &= expect(transposed.candidateIndex == 2 && transposed.rangeIndex == 1,
                 ("portrait engine request picks 1920x1080: " +
                  describe(transposed))
                     .c_str());
    const CaptureFormatSelection naive =
        selectCaptureFormat(camLinkFormats(), {1080, 1920, 30.0});
    ok &= expect(naive.candidateIndex == 3,
                 ("un-transposed portrait target would pick 3840x2160: " +
                  describe(naive))
                     .c_str());
  }

  // Exact 30.0 device: match kind exact, rate exactly the target.
  {
    const std::vector<CaptureFormatCandidate> formats{
        candidate(1280, 720, "2vuy", {{30.0, 30.0}}),
        candidate(1920, 1080, "2vuy", {{30.0, 30.0}}),
    };
    const CaptureFormatSelection selection =
        selectCaptureFormat(formats, {1920, 1080, 30.0});
    ok &= expect(selection.candidateIndex == 1 && near(selection.fps, 30.0) &&
                     selection.match == CaptureFormatMatch::Exact,
                 ("exact 30 fps device reports exact: " + describe(selection)).c_str());
  }

  // FaceTime-like continuous range 1..30: the target is inside the range, so
  // the match is exact and the rate is the requested 30.
  {
    const std::vector<CaptureFormatCandidate> formats{
        candidate(1280, 720, "420v", {{1.0, 30.0}}),
        candidate(1920, 1080, "420v", {{1.0, 30.0}}),
    };
    const CaptureFormatSelection selection =
        selectCaptureFormat(formats, {1920, 1080, 30.0});
    ok &= expect(selection.candidateIndex == 1 && selection.rangeIndex == 0 &&
                     near(selection.fps, 30.0) &&
                     selection.match == CaptureFormatMatch::Exact,
                 ("continuous 1-30 range matches 30 exactly: " + describe(selection)).c_str());
  }

  // 25/50-only device asked for 30: no tolerant match, nearest rate wins.
  // |25-30| = 5 beats |50-30| = 20, so 25 is chosen (not the higher 50).
  {
    const std::vector<CaptureFormatCandidate> formats{
        candidate(1920, 1080, "420v", {{25.0, 25.0}, {50.0, 50.0}}),
    };
    const CaptureFormatSelection selection =
        selectCaptureFormat(formats, {1920, 1080, 30.0});
    ok &= expect(selection.candidateIndex == 0 && selection.rangeIndex == 0 &&
                     near(selection.fps, 25.0) &&
                     selection.match == CaptureFormatMatch::Nearest,
                 ("25/50 device asked for 30 gets nearest 25: " + describe(selection)).c_str());
  }

  // Tie rule for nearest: equal distance prefers the HIGHER rate
  // (24/36 asked for 30 -> 36).
  {
    const std::vector<CaptureFormatCandidate> formats{
        candidate(1920, 1080, "420v", {{24.0, 24.0}, {36.0, 36.0}}),
    };
    const CaptureFormatSelection selection =
        selectCaptureFormat(formats, {1920, 1080, 30.0});
    ok &= expect(selection.rangeIndex == 1 && near(selection.fps, 36.0) &&
                     selection.match == CaptureFormatMatch::Nearest,
                 ("nearest tie prefers the higher rate: " + describe(selection)).c_str());
  }

  // 29.97 (NTSC) is a genuinely different rate: outside the tolerance, so it
  // is reported as nearest (and still chosen when it is the closest rate).
  {
    const std::vector<CaptureFormatCandidate> formats{
        candidate(1920, 1080, "420v", {{29.97, 29.97}, {59.94, 59.94}}),
    };
    const CaptureFormatSelection selection =
        selectCaptureFormat(formats, {1920, 1080, 30.0});
    ok &= expect(kFpsTolerance < 0.03, "tolerance stays below the 29.97/30 gap");
    ok &= expect(selection.rangeIndex == 0 && near(selection.fps, 29.97) &&
                     selection.match == CaptureFormatMatch::Nearest,
                 ("29.97 is nearest, not tolerant: " + describe(selection)).c_str());
  }

  // Nearest mode clamps into a continuous range: a 5..25 range asked for 30
  // yields 25 (the range end closest to the target).
  {
    const std::vector<CaptureFormatCandidate> formats{
        candidate(1920, 1080, "420v", {{5.0, 25.0}}),
    };
    const CaptureFormatSelection selection =
        selectCaptureFormat(formats, {1920, 1080, 30.0});
    ok &= expect(near(selection.fps, 25.0) &&
                     selection.match == CaptureFormatMatch::Nearest,
                 ("continuous range clamps to its nearest end: " + describe(selection)).c_str());
  }

  // Resolution scoring parity with the former inline rule: a format below the
  // target in either dimension carries a 1e6 penalty, so the nearest format
  // at-or-above the target wins even when a smaller one is closer in pixels.
  {
    const std::vector<CaptureFormatCandidate> formats{
        candidate(1600, 900, "420v", {{30.0, 30.0}}),    // below target (penalty)
        candidate(2560, 1440, "420v", {{30.0, 30.0}}),   // above, delta 640+360
        candidate(3840, 2160, "420v", {{30.0, 30.0}}),   // above, delta 1920+1080
    };
    const CaptureFormatSelection selection =
        selectCaptureFormat(formats, {1920, 1080, 30.0});
    ok &= expect(selection.candidateIndex == 1,
                 ("below-target penalty prefers the nearest format above: " +
                  describe(selection))
                     .c_str());
  }

  // Resolution scoring applies within the nearest tier too: among 25 fps
  // formats the 1080p one wins for a 1080p request.
  {
    const std::vector<CaptureFormatCandidate> formats{
        candidate(1280, 720, "420v", {{25.0, 25.0}}),
        candidate(1920, 1080, "420v", {{25.0, 25.0}}),
        candidate(3840, 2160, "420v", {{25.0, 25.0}}),
    };
    const CaptureFormatSelection selection =
        selectCaptureFormat(formats, {1920, 1080, 30.0});
    ok &= expect(selection.candidateIndex == 1 &&
                     selection.match == CaptureFormatMatch::Nearest,
                 ("nearest tier still scores resolution: " + describe(selection)).c_str());
  }

  // Rate distance beats resolution in the nearest tier: a 720p@25 beats a
  // 1080p@15 for a 1080p30 request.
  {
    const std::vector<CaptureFormatCandidate> formats{
        candidate(1920, 1080, "420v", {{15.0, 15.0}}),
        candidate(1280, 720, "420v", {{25.0, 25.0}}),
    };
    const CaptureFormatSelection selection =
        selectCaptureFormat(formats, {1920, 1080, 30.0});
    ok &= expect(selection.candidateIndex == 1 && near(selection.fps, 25.0),
                 ("nearest tier ranks rate distance before resolution: " +
                  describe(selection))
                     .c_str());
  }

  // Tolerant matches always beat nearest ones regardless of resolution.
  {
    const std::vector<CaptureFormatCandidate> formats{
        candidate(1920, 1080, "420v", {{25.0, 25.0}}),
        candidate(1280, 720, "420v", {{30.00003, 30.00003}}),
    };
    const CaptureFormatSelection selection =
        selectCaptureFormat(formats, {1920, 1080, 30.0});
    ok &= expect(selection.candidateIndex == 1 &&
                     selection.match == CaptureFormatMatch::Tolerant,
                 ("tolerant match beats nearest regardless of size: " +
                  describe(selection))
                     .c_str());
  }

  // 50/60 fps program, camera delivers the rate at the requested size: the
  // full rate is taken (Cam Link: 60.00024 tolerant, 50 exact).
  {
    const CaptureFormatSelection at60 =
        selectCaptureFormat(camLinkFormats(), {1920, 1080, 60.0});
    ok &= expect(at60.candidateIndex == 2 && at60.rangeIndex == 3 &&
                     near(at60.fps, 60.00024000096) &&
                     at60.match == CaptureFormatMatch::Tolerant,
                 ("60 fps request picks 1920x1080 @ 60.00024: " + describe(at60)).c_str());
    const CaptureFormatSelection at50 =
        selectCaptureFormat(camLinkFormats(), {1920, 1080, 50.0});
    ok &= expect(at50.candidateIndex == 2 && at50.rangeIndex == 2 &&
                     near(at50.fps, 50.0) && at50.match == CaptureFormatMatch::Exact,
                 ("50 fps request picks 1920x1080 @ 50: " + describe(at50)).c_str());
  }

  // Resolution wins over rate: a webcam with 1080p30 and 720p60 stays at
  // 1080p for a 60 fps program and runs at half the rate (each frame is shown
  // twice) instead of dropping to 720p60.
  {
    const std::vector<CaptureFormatCandidate> formats{
        candidate(1280, 720, "420v", {{1.0, 60.0}}),
        candidate(1920, 1080, "420v", {{1.0, 30.0}}),
    };
    const CaptureFormatSelection selection =
        selectCaptureFormat(formats, {1920, 1080, 60.0});
    ok &= expect(selection.candidateIndex == 1 && selection.rangeIndex == 0 &&
                     near(selection.fps, 30.0) &&
                     selection.match == CaptureFormatMatch::HalfRate,
                 ("60 fps request keeps 1080p at half rate: " + describe(selection)).c_str());
  }

  // 50 fps program on a 25/30-only 1080p camera: half rate is 25, not the
  // nearer 30 (a clean 2:1 cadence).
  {
    const std::vector<CaptureFormatCandidate> formats{
        candidate(1280, 720, "420v", {{25.0, 25.0}, {30.0, 30.0}, {50.0, 50.0}}),
        candidate(1920, 1080, "420v", {{25.0, 25.0}, {30.0, 30.0}}),
    };
    const CaptureFormatSelection selection =
        selectCaptureFormat(formats, {1920, 1080, 50.0});
    ok &= expect(selection.candidateIndex == 1 && selection.rangeIndex == 0 &&
                     near(selection.fps, 25.0) &&
                     selection.match == CaptureFormatMatch::HalfRate,
                 ("50 fps request keeps 1080p at 25: " + describe(selection)).c_str());
  }

  // Half rate honours the device's own rate within the tolerance (30.00003).
  {
    const std::vector<CaptureFormatCandidate> formats{
        candidate(1920, 1080, "420v", {{30.00003000003, 30.00003000003}}),
    };
    const CaptureFormatSelection selection =
        selectCaptureFormat(formats, {1920, 1080, 60.0});
    ok &= expect(near(selection.fps, 30.00003000003) &&
                     selection.match == CaptureFormatMatch::HalfRate,
                 ("half rate takes the range's own 30.00003: " + describe(selection)).c_str());
  }

  // Half rate is taken at or above the requested size only, with the usual
  // resolution score: 1080p30 beats 4K30 for a 1080p60 request.
  {
    const std::vector<CaptureFormatCandidate> formats{
        candidate(3840, 2160, "420v", {{30.0, 30.0}}),
        candidate(1920, 1080, "420v", {{30.0, 30.0}}),
        candidate(1280, 720, "420v", {{60.0, 60.0}}),
    };
    const CaptureFormatSelection selection =
        selectCaptureFormat(formats, {1920, 1080, 60.0});
    ok &= expect(selection.candidateIndex == 1 &&
                     selection.match == CaptureFormatMatch::HalfRate,
                 ("half rate scores resolution: " + describe(selection)).c_str());
  }

  // No format at the requested size has the rate or half of it: the requested
  // rate at a smaller size is taken, as before (720p60 over 1080p24).
  {
    const std::vector<CaptureFormatCandidate> formats{
        candidate(1920, 1080, "420v", {{24.0, 24.0}}),
        candidate(1280, 720, "420v", {{60.0, 60.0}}),
    };
    const CaptureFormatSelection selection =
        selectCaptureFormat(formats, {1920, 1080, 60.0});
    ok &= expect(selection.candidateIndex == 1 && near(selection.fps, 60.0) &&
                     selection.match == CaptureFormatMatch::Exact,
                 ("smaller size at the requested rate comes third: " + describe(selection)).c_str());
  }

  // Neither the rate nor half of it anywhere: nearest rate, as before.
  {
    const std::vector<CaptureFormatCandidate> formats{
        candidate(1920, 1080, "420v", {{24.0, 24.0}, {48.0, 48.0}}),
    };
    const CaptureFormatSelection selection =
        selectCaptureFormat(formats, {1920, 1080, 60.0});
    ok &= expect(near(selection.fps, 48.0) &&
                     selection.match == CaptureFormatMatch::Nearest,
                 ("60 fps request without 60 or 30 gets nearest 48: " + describe(selection)).c_str());
  }

  // 50 fps program on a 1080p30 + 720p60 webcam: the camera has neither 50
  // nor 25, and the nearest rate is taken at the requested size (1080p30),
  // not at the nearer rate of the smaller one (720p60).
  {
    const std::vector<CaptureFormatCandidate> formats{
        candidate(1920, 1080, "420v", {{30.0, 30.0}}),
        candidate(1280, 720, "420v", {{60.0, 60.0}}),
    };
    const CaptureFormatSelection selection =
        selectCaptureFormat(formats, {1920, 1080, 50.0});
    ok &= expect(selection.candidateIndex == 0 && near(selection.fps, 30.0) &&
                     selection.match == CaptureFormatMatch::Nearest,
                 ("50 fps request keeps 1080p at nearest 30: " + describe(selection)).c_str());
  }

  // Above 30 fps without any format at the requested size: the nearest rate
  // across the smaller ones, as before.
  {
    const std::vector<CaptureFormatCandidate> formats{
        candidate(1280, 720, "420v", {{30.0, 30.0}}),
        candidate(640, 480, "420v", {{48.0, 48.0}}),
    };
    const CaptureFormatSelection selection =
        selectCaptureFormat(formats, {1920, 1080, 50.0});
    ok &= expect(selection.candidateIndex == 1 && near(selection.fps, 48.0) &&
                     selection.match == CaptureFormatMatch::Nearest,
                 ("nearest rate among smaller sizes: " + describe(selection)).c_str());
  }

  // Up to 30 fps there is no half-rate tier: a 30 fps request on a 1080p15 +
  // 720p30 camera takes 720p30 (unchanged), never 1080p15.
  {
    const std::vector<CaptureFormatCandidate> formats{
        candidate(1920, 1080, "420v", {{15.0, 15.0}}),
        candidate(1280, 720, "420v", {{30.0, 30.0}}),
    };
    const CaptureFormatSelection selection =
        selectCaptureFormat(formats, {1920, 1080, 30.0});
    ok &= expect(selection.candidateIndex == 1 &&
                     selection.match == CaptureFormatMatch::Exact,
                 ("no half-rate tier at 30 fps: " + describe(selection)).c_str());
  }

  // Degenerate candidates (zero dimensions, no ranges) are skipped; no usable
  // candidate at all reports none with no index.
  {
    const std::vector<CaptureFormatCandidate> formats{
        candidate(0, 0, "420v", {{30.0, 30.0}}),
        candidate(1920, 1080, "420v", {}),
    };
    const CaptureFormatSelection selection =
        selectCaptureFormat(formats, {1920, 1080, 30.0});
    ok &= expect(selection.candidateIndex == -1 &&
                     selection.match == CaptureFormatMatch::None,
                 ("degenerate candidates yield none: " + describe(selection)).c_str());
  }
  {
    const CaptureFormatSelection selection =
        selectCaptureFormat({}, {1920, 1080, 30.0});
    ok &= expect(selection.candidateIndex == -1 && selection.rangeIndex == -1 &&
                     selection.match == CaptureFormatMatch::None &&
                     selection.fps == 0.0,
                 ("no candidates yield none: " + describe(selection)).c_str());
  }

  // An invalid target (0 fps or 0 size) selects nothing, mirroring the former
  // early return.
  {
    const CaptureFormatSelection selection =
        selectCaptureFormat(camLinkFormats(), {1920, 1080, 0.0});
    ok &= expect(selection.match == CaptureFormatMatch::None,
                 ("zero target fps yields none: " + describe(selection)).c_str());
  }

  // 4K frame rates for the camera list (ADR-0010, addendum "4K nur ohne
  // Keying"): the program rates a camera delivers at 3840x2160 or more.
  {
    using Rates = std::vector<uint32_t>;
    // A 4K60 USB camera with one continuous range per format.
    ok &= expect(cameraUhdFrameRates({
                     candidate(1920, 1080, "420v", {{1.0, 60.0}}),
                     candidate(3840, 2160, "420v", {{1.0, 60.0}}),
                 }) == Rates({25u, 30u, 50u, 60u}),
                 "4K60 camera delivers every program rate in 4K");
    // The Cam Link 4K: discrete 25 / 30.00003 / 50 / 60.00024, within the
    // selection's tolerance.
    ok &= expect(cameraUhdFrameRates(camLinkFormats()) == Rates({25u, 30u, 50u, 60u}),
                 "Cam Link 4K float noise counts as the nominal rates");
    // A 4K30 capture card that reports 30 with float noise and 25.
    ok &= expect(cameraUhdFrameRates({
                     candidate(1920, 1080, "420v", {{25.0, 25.0}, {30.0, 60.0}}),
                     candidate(3840, 2160, "420v",
                               {{25.0, 25.0}, {30.00003000003, 30.00003000003}}),
                 }) == Rates({25u, 30u}),
                 "4K30 card: 50/60 only below 4K do not count");
    // 29.97 is outside the tolerance, as in the selection.
    ok &= expect(cameraUhdFrameRates({candidate(3840, 2160, "420v",
                                                {{29.97002997, 29.97002997}})})
                     .empty(),
                 "29.97 in 4K is not 30");
    // A DCI 4K mode counts (at least 3840x2160); a 1440p mode does not.
    ok &= expect(cameraUhdFrameRates({candidate(4096, 2160, "420v", {{24.0, 30.0}})}) ==
                     Rates({25u, 30u}),
                 "4096x2160 counts as 4K");
    ok &= expect(cameraUhdFrameRates({candidate(2560, 1440, "420v", {{1.0, 60.0}}),
                                      candidate(3840, 1600, "420v", {{1.0, 60.0}})})
                     .empty(),
                 "modes smaller than 3840x2160 in either edge do not count");
    // A 1080p-only camera (built-in FaceTime HD) and an empty list.
    ok &= expect(cameraUhdFrameRates({candidate(1280, 720, "420v", {{1.0, 30.0}}),
                                      candidate(1920, 1080, "420v", {{1.0, 30.0}})})
                     .empty(),
                 "a 1080p camera has no 4K rates");
    ok &= expect(cameraUhdFrameRates({}).empty(), "no formats, no 4K rates");

    // Any 4K mode, also at a rate no program uses: the plan then names the
    // frame rate, not the size, as the reason.
    ok &= expect(cameraHasUhdMode({candidate(3840, 2160, "420v",
                                             {{29.97002997, 29.97002997}})}),
                 "4K at 29.97 is a 4K mode");
    ok &= expect(cameraHasUhdMode(camLinkFormats()), "the Cam Link 4K has a 4K mode");
    ok &= expect(!cameraHasUhdMode({candidate(2560, 1440, "420v", {{1.0, 60.0}}),
                                    candidate(1920, 1080, "420v", {{1.0, 60.0}})}),
                 "1440p is no 4K mode");
    ok &= expect(!cameraHasUhdMode({candidate(3840, 2160, "420v", {})}),
                 "a 4K format without a frame rate is no 4K mode");
    ok &= expect(!cameraHasUhdMode({}), "no formats, no 4K mode");
  }

  ok &= expect(std::string(captureFormatMatchName(CaptureFormatMatch::Exact)) == "exact" &&
                   std::string(captureFormatMatchName(CaptureFormatMatch::Tolerant)) == "tolerant" &&
                   std::string(captureFormatMatchName(CaptureFormatMatch::HalfRate)) == "half_rate" &&
                   std::string(captureFormatMatchName(CaptureFormatMatch::Nearest)) == "nearest" &&
                   std::string(captureFormatMatchName(CaptureFormatMatch::None)) == "none",
               "match names are the event tokens");

  if (!ok) {
    return 1;
  }
  std::cout << "capture_format_selection_test passed" << std::endl;
  return 0;
}
