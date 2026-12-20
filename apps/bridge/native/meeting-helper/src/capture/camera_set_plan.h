#pragma once

#include <algorithm>
#include <cstdint>
#include <map>
#include <string>
#include <vector>

namespace broadify::meeting {

// One open camera stream as the set planner sees it: the size it was opened
// with. The device it holds is its key in the planner's map.
struct OpenCameraStream {
  uint32_t width = 0;
  uint32_t height = 0;
  uint32_t fps = 0;
};

// What `startSet` has to do to turn the open streams into the requested set
// without touching a camera that already runs as requested. Cameras are named
// by device id throughout: a list index is resolved to its device before the
// planner is asked, so a list that changed its order plans nothing. Pure and
// platform-neutral so the AVFoundation-free unit test covers it.
struct CameraSetPlan {
  // Open and unchanged: the same requested size.
  std::vector<std::string> keep;
  // Requested but not open: open while the kept cameras keep running.
  std::vector<std::string> open;
  // Open but with another size: close first, then open again (two sessions on
  // one device with different formats are not safe).
  std::vector<std::string> reopen;
  // Open but no longer requested: close once the set stands.
  std::vector<std::string> close;
  // The requested devices in request order, each once.
  std::vector<std::string> requested;
};

// `openStreams` is keyed by device id; `requestedIds` keeps the request order
// (the first entry takes the program when no camera runs).
inline CameraSetPlan planCameraSet(const std::map<std::string, OpenCameraStream> &openStreams,
                                   const std::vector<std::string> &requestedIds, uint32_t width,
                                   uint32_t height, uint32_t fps) {
  CameraSetPlan plan;
  for (const std::string &cameraId : requestedIds) {
    if (std::find(plan.requested.begin(), plan.requested.end(), cameraId) !=
        plan.requested.end()) {
      continue;  // Duplicate request: one stream per camera.
    }
    plan.requested.push_back(cameraId);
    const auto open = openStreams.find(cameraId);
    if (open == openStreams.end()) {
      plan.open.push_back(cameraId);
      continue;
    }
    const bool unchanged = open->second.width == width && open->second.height == height &&
                           open->second.fps == fps;
    (unchanged ? plan.keep : plan.reopen).push_back(cameraId);
  }
  for (const auto &entry : openStreams) {
    if (std::find(plan.requested.begin(), plan.requested.end(), entry.first) ==
        plan.requested.end()) {
      plan.close.push_back(entry.first);
    }
  }
  return plan;
}

// The program camera once the set is applied and `openIds` are the cameras
// that run. A set changes which cameras are open, not which one is on air:
// the current program camera stays when it is still open, whatever its place
// in the request. Only when no camera was on air, or the set no longer holds
// the camera on air, the first requested camera that runs takes the program.
// Empty when no requested camera runs.
inline std::string resolveProgramAfterSet(const CameraSetPlan &plan,
                                          const std::vector<std::string> &openIds,
                                          const std::string &currentProgramId) {
  const auto isOpen = [&openIds](const std::string &cameraId) {
    return std::find(openIds.begin(), openIds.end(), cameraId) != openIds.end();
  };
  if (!currentProgramId.empty() && isOpen(currentProgramId)) {
    return currentProgramId;
  }
  for (const std::string &cameraId : plan.requested) {
    if (isOpen(cameraId)) {
      return cameraId;
    }
  }
  return "";
}

}  // namespace broadify::meeting
