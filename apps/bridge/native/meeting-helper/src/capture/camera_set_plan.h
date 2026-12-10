#pragma once

#include <algorithm>
#include <cstdint>
#include <map>
#include <string>
#include <vector>

namespace broadify::meeting {

// One open camera stream as the set planner sees it: which device it holds
// (stable id) and the size it was opened with.
struct OpenCameraStream {
  std::string cameraId;
  uint32_t width = 0;
  uint32_t height = 0;
  uint32_t fps = 0;
};

// What `startSet` has to do to turn the open streams into the requested set
// without touching a camera that already runs as requested. Pure and
// platform-neutral so the AVFoundation-free unit test covers it.
struct CameraSetPlan {
  // Open and unchanged: same device id and the same requested size.
  std::vector<int> keep;
  // Requested but not open: open while the kept cameras keep running.
  std::vector<int> open;
  // Open but with another size, or holding another device than the index
  // resolves to now: close first, then open again (two sessions on one device
  // with different formats are not safe; one index holds one stream).
  std::vector<int> reopen;
  // Open but no longer requested: close once the new sessions run.
  std::vector<int> close;
  // The program camera after the set is applied: the first requested camera
  // when it is in the set, else the current program camera when it stays,
  // else the first camera of the resulting set (-1 for an empty set).
  int programIndex = -1;
};

// `openStreams` is keyed by camera index; `requested` keeps the request order
// (the first entry is the wanted program camera) with the device id each index
// resolves to in the current enumeration. Indices shift on re-enumeration, so
// an open stream whose device id differs from the id the same index resolves
// to now is reopened: closed and the requested device opened under the index.
inline CameraSetPlan planCameraSet(
    const std::map<int, OpenCameraStream> &openStreams,
    const std::vector<std::pair<int, std::string>> &requested, uint32_t width,
    uint32_t height, uint32_t fps) {
  CameraSetPlan plan;
  std::vector<int> requestedIndices;
  for (const auto &entry : requested) {
    const int index = entry.first;
    if (std::find(requestedIndices.begin(), requestedIndices.end(), index) !=
        requestedIndices.end()) {
      continue;  // Duplicate request: one stream per camera.
    }
    requestedIndices.push_back(index);
    const auto open = openStreams.find(index);
    if (open == openStreams.end()) {
      plan.open.push_back(index);
      continue;
    }
    const bool unchanged = open->second.cameraId == entry.second &&
                           open->second.width == width &&
                           open->second.height == height &&
                           open->second.fps == fps;
    (unchanged ? plan.keep : plan.reopen).push_back(index);
  }
  for (const auto &entry : openStreams) {
    if (std::find(requestedIndices.begin(), requestedIndices.end(),
                  entry.first) == requestedIndices.end()) {
      plan.close.push_back(entry.first);
    }
  }
  if (!requestedIndices.empty()) {
    plan.programIndex = requestedIndices.front();
  }
  return plan;
}

// The program camera once the set is applied and `openedIndices` are the
// cameras that actually run: the planned program camera when it opened, else
// the current program camera when it is still open, else the first open one.
inline int resolveProgramIndexAfterSet(const CameraSetPlan &plan,
                                       const std::vector<int> &openedIndices,
                                       int currentProgramIndex) {
  const auto isOpen = [&openedIndices](int index) {
    return std::find(openedIndices.begin(), openedIndices.end(), index) !=
           openedIndices.end();
  };
  if (plan.programIndex >= 0 && isOpen(plan.programIndex)) {
    return plan.programIndex;
  }
  if (currentProgramIndex >= 0 && isOpen(currentProgramIndex)) {
    return currentProgramIndex;
  }
  return openedIndices.empty() ? -1 : openedIndices.front();
}

}  // namespace broadify::meeting
