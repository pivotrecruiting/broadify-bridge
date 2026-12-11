#pragma once

#include <cstdint>
#include <iomanip>
#include <map>
#include <mutex>
#include <random>
#include <sstream>
#include <string>

namespace broadify::meeting {

// Capture sessions of one device since the helper started (state.get
// continuity.camera_sessions).
struct CameraSessionCounts {
  // Names the device's newest session: a new value for every session, also
  // across helper processes.
  std::string sessionToken;
  uint64_t opens = 0;
  uint64_t closes = 0;
};

// Counts the capture sessions of every device, by stable key. A session
// counts from the moment a backend holds it until it lets it go, so opens
// minus closes is the number of sessions the backend holds for the device.
// Nothing is reset or removed, and reading changes nothing: any number of
// pollers see the same monotonic counts. Backends report a session when they
// create or drop it (control or reopen thread, never per frame), so a mutex
// is enough here.
class CameraSessionLedger {
 public:
  CameraSessionLedger() {
    std::random_device random;
    std::ostringstream prefix;
    prefix << std::hex << std::setw(8) << std::setfill('0') << random();
    tokenPrefix_ = prefix.str();
  }

  void noteOpened(const std::string &stableKey) {
    std::lock_guard<std::mutex> lock(mutex_);
    CameraSessionCounts &counts = devices_[stableKey];
    counts.sessionToken = tokenPrefix_ + "-" + std::to_string(++sessions_);
    ++counts.opens;
  }

  void noteClosed(const std::string &stableKey) {
    std::lock_guard<std::mutex> lock(mutex_);
    ++devices_[stableKey].closes;
  }

  std::map<std::string, CameraSessionCounts> snapshot() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return devices_;
  }

 private:
  // Random per helper process: a restarted helper never repeats a token.
  std::string tokenPrefix_;
  mutable std::mutex mutex_;
  uint64_t sessions_ = 0;
  std::map<std::string, CameraSessionCounts> devices_;
};

}  // namespace broadify::meeting
