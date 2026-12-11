#pragma once

#include <chrono>
#include <cstdint>
#include <optional>

namespace broadify::meeting {

// What `start(cameraIndex)` does with the program while another camera may be
// on air. Pure so the AVFoundation-free unit test covers it.
enum class WarmStartAction {
  // Nothing is on air: open the camera, no frame to protect.
  OpenFresh,
  // The target is open at the requested size and delivering frames: only the
  // program pointer moves (seamless cut, no device work).
  SwitchPointer,
  // The target is not open (or open at another size while a different
  // camera is the program): open it beside the running program camera and
  // move the pointer on its first frame; the program keeps running meanwhile.
  OpenAndSwap,
  // The target is the program camera itself and stale (no fresh frames, or
  // another size): close it and open it again. Two sessions on the same
  // device with different formats are not safe, so no overlap here.
  CloseAndOpen,
};

// Facts about the target camera's open stream, if any.
struct WarmStartTarget {
  bool open = false;
  bool isProgram = false;
  bool sameSize = false;
  bool hasFrame = false;
  uint64_t lastFrameNs = 0;
};

// A stream counts as delivering while its newest frame is younger than this.
constexpr uint64_t kWarmFrameMaxAgeNs = 2'000'000'000ull;

// How long a camera opened by a warm switch (OpenAndSwap, or CloseAndOpen of
// a camera that is not the program) may take to deliver its first frame
// before the switch is given up: its session is closed and the program stays
// on the old camera. The control call blocks the control channel meanwhile,
// so this stays short; a reopen after a stall waits longer
// (kCameraReopenFirstFrameTimeout).
inline constexpr auto kWarmStartFirstFrameTimeout = std::chrono::seconds(4);

inline WarmStartAction decideWarmStart(bool running, const WarmStartTarget &target,
                                       uint64_t nowNs,
                                       uint64_t maxFrameAgeNs = kWarmFrameMaxAgeNs) {
  if (!running) {
    return WarmStartAction::OpenFresh;
  }
  if (!target.open) {
    return WarmStartAction::OpenAndSwap;
  }
  const bool fresh = target.hasFrame && nowNs >= target.lastFrameNs &&
                     nowNs - target.lastFrameNs < maxFrameAgeNs;
  if (target.sameSize && fresh) {
    return WarmStartAction::SwitchPointer;
  }
  // Open but stale or at another size: the same device must not be opened a
  // second time while its first session runs.
  return WarmStartAction::CloseAndOpen;
}

}  // namespace broadify::meeting
