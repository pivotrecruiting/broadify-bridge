#pragma once

#include "capture/camera_startup_grace.h"

#include <algorithm>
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
  // The target is not open: open it beside the running program camera and
  // move the pointer on its first frame; the program keeps running meanwhile.
  OpenAndSwap,
  // The target is open but stale after its startup grace, or open at another
  // size: close it and open it again (a standby then takes the program on
  // its first frame, like OpenAndSwap; the program camera itself at once).
  // Two sessions on the same device with different formats are not safe, so
  // no overlap here.
  CloseAndOpen,
  // The target is an open standby (not the program) at the requested size
  // that is still in its startup grace (no frame yet, or a pause of its first
  // seconds): its session is kept and the pointer moves on its next frame.
  // Closing it would restart the stream it is waiting for.
  SwitchOnFrame,
};

// Facts about the target camera's open stream, if any.
struct WarmStartTarget {
  bool open = false;
  bool isProgram = false;
  bool sameSize = false;
  bool hasFrame = false;
  uint64_t lastFrameNs = 0;
  // Its session is in its startup grace (camera_startup_grace.h).
  bool starting = false;
};

// A stream counts as delivering while its newest frame is younger than this.
constexpr uint64_t kWarmFrameMaxAgeNs = 2'000'000'000ull;

// How long the control call of a warm switch (OpenAndSwap, SwitchOnFrame, or
// CloseAndOpen of a camera that is not the program) waits for the frame that
// moves the program. It blocks the control channel meanwhile, so this stays
// short. A camera that has not delivered by then keeps its session as an
// open standby and the switch stays pending: the program moves to it on its
// next frame until the switch's deadline (warmSwitchDeadline). A frame after
// that, the deadline itself without a frame, or the end of the session (a
// stall reopen after the grace) gives the switch up
// (camera_first_frame_timeout) and the program stays. Every later explicit
// program choice ends a pending switch (camera_program_switch_cancelled): a
// select of any camera, also of the one on air, a start that opens or
// restarts a camera, a set, a re-plan, a program select, an auto-director
// cut, a stop. A start of the camera on air that opens nothing is none
// (connection flows of other clients repeat it). A select or start of the
// awaited camera opens nothing and leaves it pending.
inline constexpr auto kWarmStartFirstFrameTimeout = std::chrono::seconds(4);

// The deadline of a warm switch asked for at `askedAt`: the end of the
// awaited session's startup grace (`graceEnd`, cameraStartupGraceEnd), but
// never before the control call's own wait (kWarmStartFirstFrameTimeout)
// ends. A frame within that wait always moves the program, also for a
// standby chosen in the last seconds of its grace.
inline CameraStartupClock::time_point warmSwitchDeadline(
    CameraStartupClock::time_point graceEnd, CameraStartupClock::time_point askedAt) {
  return std::max(graceEnd, askedAt + kWarmStartFirstFrameTimeout);
}

// A pending switch is given up once its deadline has passed without the
// frame it waits for, also when no frame ever comes: from then on the
// camera is no longer awaited, and choosing it again opens it again. A
// frame at the deadline itself still moves the program.
inline bool warmSwitchExpired(CameraStartupClock::time_point deadline,
                              CameraStartupClock::time_point now) {
  return now > deadline;
}

// Whether the auto-director hears an open camera
// (CameraSource::cameraAudioLevels): the program camera always, any other
// only once it delivered a picture and while no pending warm switch waits for
// it. Its microphone runs from the open, its picture may take seconds: a cut
// to it before would keep the last picture of the camera before on air (and
// end the switch), while the awaited camera takes the program with its frame
// anyway.
inline bool cameraHeardByAutoDirector(bool isProgram, bool hasFrame, bool awaitedBySwitch) {
  return isProgram || (hasFrame && !awaitedBySwitch);
}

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
  if (target.sameSize && target.starting && !target.isProgram) {
    return WarmStartAction::SwitchOnFrame;
  }
  // Open but stale or at another size: the same device must not be opened a
  // second time while its first session runs. Whether a stalled program
  // camera is restarted at all is the control server's call (camera.start
  // spares one in its startup grace).
  return WarmStartAction::CloseAndOpen;
}

}  // namespace broadify::meeting
