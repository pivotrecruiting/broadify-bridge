#include "lab/camera_lab.h"

#include "util/json_utils.h"

#include <algorithm>
#include <cctype>
#include <cstdio>
#include <iterator>
#include <limits>
#include <mutex>
#include <sstream>
#include <utility>

namespace broadify::meeting {
namespace {

using std::chrono::milliseconds;
using std::chrono::steady_clock;

constexpr int kOpenRuns = 3;
constexpr milliseconds kPauseBetweenOpens{1000};
// Longer than the backend's own first-frame wait (4 s), so a slow camera
// still gets a number.
constexpr milliseconds kFirstFrameTimeout{10000};
constexpr milliseconds kFramePoll{2};
constexpr milliseconds kFormatLead{1000};
constexpr milliseconds kFormatWindow{3000};
constexpr milliseconds kSecondReaderTimeout{5000};
constexpr milliseconds kFirstReaderWatch{2000};
constexpr milliseconds kObservePoll{10};
// The continuity counters call a camera picture stale from this age on.
constexpr uint64_t kLongGapNs = 250'000'000u;
constexpr uint64_t kNoLimitNs = std::numeric_limits<uint64_t>::max();

constexpr const char *kStartPrompt =
    "Camera lab: it opens every camera of this computer several times and changes its "
    "format.\nQuit Broadify Bridge and every other app that uses a camera first.\n"
    "Press Enter to start (Ctrl+C cancels).";
constexpr const char *kDevicesPrompt =
    "The camera list is printed. Unplug a camera, plug it into the same or another port, "
    "or connect an iPhone, then press Enter to list again.\n"
    "Type n and press Enter to go on with the measurements.";
constexpr const char *kObservePrompt =
    "All cameras are open and observed. Close the lid or lock the screen now, wait, "
    "then wake and unlock the computer.\nPress Enter to end the observation.";

uint64_t toNs(steady_clock::time_point at) {
  return static_cast<uint64_t>(
      std::chrono::duration_cast<std::chrono::nanoseconds>(at.time_since_epoch()).count());
}

int64_t msBetween(steady_clock::time_point from, steady_clock::time_point to) {
  return static_cast<int64_t>(std::chrono::duration_cast<milliseconds>(to - from).count());
}

int64_t nsToMs(uint64_t fromNs, uint64_t toNs) {
  return toNs > fromNs ? static_cast<int64_t>((toNs - fromNs) / 1'000'000u) : 0;
}

std::string quoted(const std::string &value) {
  return "\"" + jsonEscape(value) + "\"";
}

std::string quotedOrNull(const std::string &value) {
  return value.empty() ? "null" : quoted(value);
}

std::string msOrNull(int64_t ms) {
  return ms < 0 ? "null" : std::to_string(ms);
}

std::string hrHex(uint32_t hr) {
  char text[11];
  std::snprintf(text, sizeof(text), "0x%08x", hr);
  return text;
}

std::string modeJson(const CameraLabMode &mode) {
  std::ostringstream out;
  out << "{\"width\":" << mode.width << ",\"height\":" << mode.height
      << ",\"fps\":" << mode.fps << "}";
  return out.str();
}

std::ostringstream beginLine(const char *step) {
  std::ostringstream line;
  line << "{\"type\":\"camera_lab\",\"step\":\"" << step << "\"";
  return line;
}

template <typename T>
bool isReady(const std::future<T> &future) {
  return future.wait_for(std::chrono::seconds(0)) == std::future_status::ready;
}

template <typename T>
std::future<T> readyFuture(T value) {
  std::promise<T> promise;
  promise.set_value(std::move(value));
  return promise.get_future();
}

// Position of the camera with this stable key in `list`, -1 when it is not
// listed.
int positionOf(const std::vector<CameraInfo> &list, const std::string &stableKey) {
  const auto found = std::find_if(list.begin(), list.end(), [&stableKey](const CameraInfo &camera) {
    return camera.stableKey == stableKey;
  });
  return found == list.end() ? -1 : static_cast<int>(found - list.begin());
}

// `sessions_opened` and `sessions_closed` of one device between two snapshots
// of the session ledger: a reopen by the backend while the lab measured.
std::string sessionDeltaJson(const std::map<std::string, CameraSessionCounts> &before,
                             const std::map<std::string, CameraSessionCounts> &after,
                             const std::string &stableKey) {
  const auto count = [&stableKey](const std::map<std::string, CameraSessionCounts> &sessions,
                                  uint64_t CameraSessionCounts::*field) {
    const auto found = sessions.find(stableKey);
    return found == sessions.end() ? uint64_t{0} : found->second.*field;
  };
  std::ostringstream out;
  out << ",\"sessions_opened\":"
      << count(after, &CameraSessionCounts::opens) - count(before, &CameraSessionCounts::opens)
      << ",\"sessions_closed\":"
      << count(after, &CameraSessionCounts::closes) - count(before, &CameraSessionCounts::closes);
  return out.str();
}

bool isNextAnswer(const std::string &answer) {
  std::string word;
  for (const char ch : answer) {
    if (!std::isspace(static_cast<unsigned char>(ch))) {
      word.push_back(static_cast<char>(std::tolower(static_cast<unsigned char>(ch))));
    }
  }
  return word == "n";
}

// Notifications arrive on any thread; the lab drains them while it polls.
class NotificationQueue {
 public:
  struct Entry {
    std::string name;
    std::string stableKey;
    std::string detail;
    uint64_t ns = 0;
  };

  void push(Entry entry) {
    std::lock_guard<std::mutex> lock(mutex_);
    entries_.push_back(std::move(entry));
  }

  std::vector<Entry> take() {
    std::lock_guard<std::mutex> lock(mutex_);
    return std::exchange(entries_, {});
  }

 private:
  std::mutex mutex_;
  std::vector<Entry> entries_;
};

}  // namespace

std::vector<CameraLabMode> defaultCameraLabFormatChanges() {
  return {{1920, 1080, 25}, {1920, 1080, 50}, {1920, 1080, 60},
          {1920, 1080, 30}, {3840, 2160, 30}, {1920, 1080, 30}};
}

std::future<CameraLabFormatChange> CameraLabProbes::changeFormatInPlace(
    const CameraInfo &camera, CameraLabMode mode) {
  (void)camera;
  (void)mode;
  CameraLabFormatChange unsupported;
  unsupported.failure = "unsupported";
  return readyFuture(std::move(unsupported));
}

std::future<CameraLabSecondReader> CameraLabProbes::openSecondReader(
    const CameraInfo &camera, std::chrono::milliseconds firstFrameTimeout) {
  (void)camera;
  (void)firstFrameTimeout;
  return readyFuture(CameraLabSecondReader{});
}

#if !defined(__APPLE__) && !defined(_WIN32)
std::unique_ptr<CameraLabProbes> createCameraLabProbes() {
  return std::make_unique<CameraLabProbes>();
}
#endif

int64_t longestFrameGapMs(const std::vector<CameraLabFrame> &frames, uint64_t afterNs,
                          uint64_t untilNs) {
  int64_t longest = -1;
  for (size_t index = 1; index < frames.size(); ++index) {
    const uint64_t at = frames[index].ns;
    if (at > afterNs && at <= untilNs) {
      longest = std::max(longest, nsToMs(frames[index - 1].ns, at));
    }
  }
  return longest;
}

CameraListChange compareCameraLists(const std::vector<CameraInfo> &before,
                                    const std::vector<CameraInfo> &after) {
  CameraListChange change;
  for (size_t index = 0; index < before.size(); ++index) {
    const int to = positionOf(after, before[index].stableKey);
    if (to < 0) {
      change.removed.push_back(before[index].stableKey);
    } else if (to != static_cast<int>(index)) {
      change.moved.push_back({before[index].stableKey, static_cast<int>(index), to});
    }
  }
  for (const CameraInfo &camera : after) {
    if (positionOf(before, camera.stableKey) < 0) {
      change.added.push_back(camera.stableKey);
    }
  }
  change.sameOrder = change.moved.empty() && change.added.empty() && change.removed.empty();
  return change;
}

std::string cameraKind(const CameraInfo &camera) {
  if (camera.virtualCandidate) {
    return "virtual";
  }
  if (camera.continuityCandidate) {
    return "continuity";
  }
  return camera.builtinCandidate ? "builtin" : "external";
}

CameraLab::CameraLab(CameraSource &camera, CameraLabProbes &probes, CameraLabIo io,
                     CameraLabMode mode, std::vector<CameraLabMode> formatChanges)
    : camera_(camera),
      probes_(probes),
      io_(std::move(io)),
      mode_(mode),
      formatChanges_(std::move(formatChanges)) {}

int CameraLab::run() {
  std::ostringstream start = beginLine("start");
  start << ",\"mode\":" << modeJson(mode_)
        << ",\"format_in_place\":" << (probes_.canChangeFormatInPlace() ? "true" : "false")
        << ",\"second_reader\":" << (probes_.canOpenSecondReader() ? "true" : "false") << "}";
  io_.emit(start.str());
  if (!io_.ask(kStartPrompt).get()) {
    io_.emit("{\"type\":\"camera_lab\",\"step\":\"end\",\"completed\":false}");
    return 2;
  }
  const std::vector<CameraInfo> cameras = listDevices();
  measureFirstFrames(cameras);
  measureFormatChanges(cameras);
  probeSecondReaders(cameras);
  observe(cameras);
  io_.emit("{\"type\":\"camera_lab\",\"step\":\"end\",\"completed\":true}");
  return 0;
}

std::vector<CameraInfo> CameraLab::listDevices() {
  const auto emitDevices = [this](int round, const std::vector<CameraInfo> &cameras) {
    std::ostringstream line = beginLine("devices");
    line << ",\"round\":" << round << ",\"devices\":[";
    for (size_t index = 0; index < cameras.size(); ++index) {
      const CameraInfo &camera = cameras[index];
      line << (index == 0 ? "" : ",") << "{\"index\":" << camera.cameraIndex
           << ",\"stable_key\":" << quoted(camera.stableKey)
           << ",\"label\":" << quoted(camera.label) << ",\"kind\":\"" << cameraKind(camera)
           << "\"}";
    }
    line << "]}";
    io_.emit(line.str());
  };

  const std::vector<CameraInfo> first = camera_.listCameras();
  emitDevices(0, first);
  // Every answer lists again, `n` too: the last round is the list measured.
  for (int round = 1;; ++round) {
    const std::optional<std::string> answer = io_.ask(kDevicesPrompt).get();
    const std::vector<CameraInfo> latest = camera_.listCameras();
    emitDevices(round, latest);
    const CameraListChange change = compareCameraLists(first, latest);
    std::ostringstream line = beginLine("devices_compare");
    line << ",\"round\":" << round
         << ",\"same_order\":" << (change.sameOrder ? "true" : "false") << ",\"moved\":[";
    for (size_t index = 0; index < change.moved.size(); ++index) {
      const CameraListChange::Move &move = change.moved[index];
      line << (index == 0 ? "" : ",") << "{\"stable_key\":" << quoted(move.stableKey)
           << ",\"from\":" << move.from << ",\"to\":" << move.to << "}";
    }
    const auto keys = [&line](const std::vector<std::string> &values) {
      line << "[";
      for (size_t index = 0; index < values.size(); ++index) {
        line << (index == 0 ? "" : ",") << quoted(values[index]);
      }
      line << "]";
    };
    line << "],\"added\":";
    keys(change.added);
    line << ",\"removed\":";
    keys(change.removed);
    line << "}";
    io_.emit(line.str());
    if (!answer || isNextAnswer(*answer)) {
      return latest;
    }
  }
}

void CameraLab::measureFirstFrames(const std::vector<CameraInfo> &cameras) {
  for (const CameraInfo &camera : cameras) {
    std::vector<int64_t> firstFrameMs;
    for (int run = 1; run <= kOpenRuns; ++run) {
      if (run > 1) {
        io_.sleep(kPauseBetweenOpens);
      }
      const Opened opened = open(camera);
      const std::optional<CameraCaptureFormat> format =
          opened.first ? camera_.programCaptureFormat() : std::nullopt;
      const TimePoint stopAt = io_.now();
      camera_.stop();
      const int64_t closeMs = msBetween(stopAt, io_.now());
      if (opened.first) {
        firstFrameMs.push_back(opened.firstFrameMs);
      }
      std::ostringstream line = beginLine("first_frame");
      line << ",\"stable_key\":" << quoted(camera.stableKey) << ",\"run\":" << run
           << ",\"opened\":" << (opened.opened ? "true" : "false")
           << ",\"open_ms\":" << msOrNull(opened.openMs)
           << ",\"first_frame_ms\":" << msOrNull(opened.firstFrameMs)
           << ",\"close_ms\":" << closeMs << ",\"format\":";
      if (format) {
        line << "{\"width\":" << format->width << ",\"height\":" << format->height
             << ",\"fps\":" << format->fps << ",\"match\":" << quoted(format->match) << "}";
      } else {
        line << "null";
      }
      line << ",\"error\":" << quotedOrNull(opened.error) << "}";
      io_.emit(line.str());
    }
    const auto range = std::minmax_element(firstFrameMs.begin(), firstFrameMs.end());
    std::ostringstream summary = beginLine("first_frame_summary");
    summary << ",\"stable_key\":" << quoted(camera.stableKey) << ",\"runs\":" << kOpenRuns
            << ",\"with_frame\":" << firstFrameMs.size()
            << ",\"min_ms\":" << (firstFrameMs.empty() ? "null" : std::to_string(*range.first))
            << ",\"max_ms\":" << (firstFrameMs.empty() ? "null" : std::to_string(*range.second))
            << "}";
    io_.emit(summary.str());
  }
}

void CameraLab::measureFormatChanges(const std::vector<CameraInfo> &cameras) {
  if (!probes_.canChangeFormatInPlace()) {
    io_.emit("{\"type\":\"camera_lab\",\"step\":\"format_change\",\"skipped\":\"platform\"}");
    return;
  }
  for (const CameraInfo &camera : cameras) {
    const Opened opened = open(camera);
    if (!opened.first) {
      std::ostringstream line = beginLine("format_change");
      line << ",\"stable_key\":" << quoted(camera.stableKey)
           << ",\"error\":" << quoted(opened.error) << "}";
      io_.emit(line.str());
      camera_.stop();
      continue;
    }
    // Each change starts from the newest frame so far, so a gap that spans
    // two changes is still counted.
    CameraLabFrame last = *opened.first;
    uint64_t lastNs = last.ns;
    CameraLabMode from = mode_;
    // Each line counts the sessions from where the line before ended, so a
    // backend reopen during a lead is in the next line, not in none.
    std::map<std::string, CameraSessionCounts> sessionsBefore = camera_.cameraSessions();
    for (const CameraLabMode &to : formatChanges_) {
      std::vector<CameraLabFrame> frames{last};
      recordFrames(frames, lastNs, io_.now() + kFormatLead);
      const TimePoint changeAt = io_.now();
      const uint64_t changeNs = toNs(changeAt);
      std::future<CameraLabFormatChange> pending =
          probes_.changeFormatInPlace(opened.camera, to);
      // The whole window, and longer while the call runs or a gap is still
      // open, up to the first-frame limit.
      recordFrames(frames, lastNs, changeAt + kFirstFrameTimeout, [&] {
        const TimePoint now = io_.now();
        return now >= changeAt + kFormatWindow && isReady(pending) &&
               toNs(now) < frames.back().ns + kLongGapNs;
      });
      // The window ends where the lab stopped reading frames. A call still
      // running at the limit blocks the lab in get(); that wait is no gap.
      const TimePoint endAt = io_.now();
      const uint64_t endNs = toNs(endAt);
      const CameraLabFormatChange change = pending.get();
      const auto firstAfter = std::partition_point(
          frames.begin(), frames.end(),
          [changeNs](const CameraLabFrame &frame) { return frame.ns <= changeNs; });
      const CameraLabFrame &before =
          firstAfter == frames.begin() ? frames.front() : *std::prev(firstAfter);
      // Only a change of size has a first frame in the new size.
      const bool sizeChanges = change.width != before.width || change.height != before.height;
      const auto firstNewSize =
          sizeChanges ? std::find_if(firstAfter, frames.end(),
                                     [&change](const CameraLabFrame &frame) {
                                       return frame.width == change.width &&
                                              frame.height == change.height;
                                     })
                      : frames.end();
      const std::map<std::string, CameraSessionCounts> sessionsAfter = camera_.cameraSessions();
      std::ostringstream line = beginLine("format_change");
      line << ",\"stable_key\":" << quoted(camera.stableKey) << ",\"from\":" << modeJson(from)
           << ",\"to\":" << modeJson(to) << ",\"applied\":" << (change.applied ? "true" : "false")
           << ",\"match\":" << quotedOrNull(change.match) << ",\"active\":{\"width\":"
           << change.width << ",\"height\":" << change.height << ",\"fps\":" << change.fps
           << "},\"call_ms\":" << change.callMs << ",\"baseline_gap_ms\":"
           << msOrNull(longestFrameGapMs(frames, 0u, changeNs)) << ",\"max_gap_ms\":"
           << msOrNull(longestFrameGapMs(frames, changeNs, kNoLimitNs))
           << ",\"first_new_size_ms\":"
           << (firstNewSize == frames.end() ? "null"
                                            : std::to_string(nsToMs(changeNs, firstNewSize->ns)))
           << ",\"frames_after\":" << (frames.end() - firstAfter)
           // A gap still open at the limit: its length so far, a lower bound.
           << ",\"open_gap_ms\":"
           << (endNs < frames.back().ns + kLongGapNs
                   ? "null"
                   : std::to_string(nsToMs(frames.back().ns, endNs)))
           << sessionDeltaJson(sessionsBefore, sessionsAfter, camera.stableKey)
           << ",\"error\":" << quotedOrNull(change.failure) << "}";
      io_.emit(line.str());
      sessionsBefore = sessionsAfter;
      last = frames.back();
      // The lab read no frame while it waited in get(). A frame that came
      // meanwhile starts the next change, so the wait does not show up in its
      // baseline; without one, the camera's own gap goes on from `last`.
      if (io_.now() > endAt + kFramePoll && camera_.copyLatestFrameIfNew(lastNs, scratch_)) {
        lastNs = scratch_.timestampNs;
        last = {scratch_.timestampNs, scratch_.width, scratch_.height};
      }
      from = to;
    }
    camera_.stop();
  }
}

void CameraLab::probeSecondReaders(const std::vector<CameraInfo> &cameras) {
  if (!probes_.canOpenSecondReader()) {
    io_.emit("{\"type\":\"camera_lab\",\"step\":\"second_reader\",\"skipped\":\"platform\"}");
    return;
  }
  for (const CameraInfo &camera : cameras) {
    const Opened opened = open(camera);
    if (!opened.first) {
      std::ostringstream line = beginLine("second_reader");
      line << ",\"stable_key\":" << quoted(camera.stableKey)
           << ",\"error\":" << quoted(opened.error) << "}";
      io_.emit(line.str());
      camera_.stop();
      continue;
    }
    uint64_t lastNs = opened.first->ns;
    std::vector<CameraLabFrame> frames{*opened.first};
    const std::map<std::string, CameraSessionCounts> sessionsBefore = camera_.cameraSessions();
    const TimePoint openAt = io_.now();
    std::future<CameraLabSecondReader> pending =
        probes_.openSecondReader(opened.camera, kSecondReaderTimeout);
    recordFrames(frames, lastNs, openAt + 2 * kSecondReaderTimeout,
                 [&pending] { return isReady(pending); });
    const CameraLabSecondReader second = pending.get();
    const size_t framesDuring = frames.size() - 1u;
    recordFrames(frames, lastNs, io_.now() + kFirstReaderWatch);
    std::ostringstream line = beginLine("second_reader");
    line << ",\"stable_key\":" << quoted(camera.stableKey)
         << ",\"source_hr\":" << quoted(hrHex(second.sourceHr))
         << ",\"reader_hr\":" << quoted(hrHex(second.readerHr))
         << ",\"read_hr\":" << quoted(hrHex(second.readHr))
         << ",\"second_first_frame_ms\":" << msOrNull(second.firstFrameMs)
         << ",\"first_reader_frames_during\":" << framesDuring
         << ",\"first_reader_frames_after\":" << frames.size() - 1u - framesDuring
         << ",\"first_reader_max_gap_ms\":"
         << msOrNull(longestFrameGapMs(frames, toNs(openAt), kNoLimitNs))
         << sessionDeltaJson(sessionsBefore, camera_.cameraSessions(), camera.stableKey) << "}";
    io_.emit(line.str());
    camera_.stop();
  }
}

void CameraLab::observe(const std::vector<CameraInfo> &measured) {
  // The measured cameras at their positions now (R6).
  const std::vector<CameraInfo> listed = camera_.listCameras();
  std::vector<CameraInfo> cameras;
  std::vector<int> indices;
  for (const CameraInfo &camera : measured) {
    const int position = positionOf(listed, camera.stableKey);
    if (position < 0) {
      std::ostringstream line = beginLine("observe");
      line << ",\"stable_key\":" << quoted(camera.stableKey) << ",\"error\":\"not listed\"}";
      io_.emit(line.str());
      continue;
    }
    cameras.push_back(listed[static_cast<size_t>(position)]);
    indices.push_back(cameras.back().cameraIndex);
  }
  if (cameras.empty()) {
    io_.emit("{\"type\":\"camera_lab\",\"step\":\"observe\",\"skipped\":\"no_camera\"}");
    return;
  }
  copiedFrameNs_.clear();
  if (!camera_.startSet(indices, mode_.width, mode_.height, mode_.fps)) {
    std::ostringstream line = beginLine("observe");
    line << ",\"error\":" << quoted(camera_.lastError()) << "}";
    io_.emit(line.str());
    return;
  }
  // The devices that stream, where the backend names them (as open() does):
  // the list can change between the lab's lookup and the backend's own.
  std::vector<std::string> streaming;
  for (const CameraStreamStatus &stream : camera_.openCameraStatus()) {
    if (std::find(streaming.begin(), streaming.end(), stream.stableKey) == streaming.end()) {
      streaming.push_back(stream.stableKey);
    }
  }
  if (!streaming.empty()) {
    const auto mismatch = [this](const std::string &stableKey, const char *error) {
      std::ostringstream line = beginLine("observe");
      line << ",\"stable_key\":" << quoted(stableKey) << ",\"error\":\"" << error << "\"}";
      io_.emit(line.str());
    };
    for (const CameraInfo &camera : cameras) {
      if (std::find(streaming.begin(), streaming.end(), camera.stableKey) == streaming.end()) {
        mismatch(camera.stableKey, "not opened");
      }
    }
    for (const std::string &stableKey : streaming) {
      if (positionOf(cameras, stableKey) < 0) {
        mismatch(stableKey, "opened, not requested");
      }
    }
  }
  const TimePoint openedAt = io_.now();
  std::map<std::string, uint64_t> latest = latestFrameTimes(cameras);
  while (latest.size() < cameras.size() && io_.now() < openedAt + kFirstFrameTimeout) {
    io_.sleep(kObservePoll);
    latest = latestFrameTimes(cameras);
  }

  struct Watch {
    uint64_t lastNs = 0;
    uint64_t framesSeen = 0;
    int64_t maxGapMs = -1;
    int longGaps = 0;
    bool awaitingResume = false;
    int64_t resumedMs = -1;
  };
  std::map<std::string, Watch> watches;
  for (const CameraInfo &camera : cameras) {
    const auto found = latest.find(camera.stableKey);
    watches[camera.stableKey].lastNs = found == latest.end() ? 0u : found->second;
  }
  const std::map<std::string, CameraSessionCounts> sessionsBefore = camera_.cameraSessions();
  const auto queue = std::make_shared<NotificationQueue>();
  const bool watching = probes_.startWatching(
      [queue, now = io_.now](const std::string &name, const std::string &stableKey,
                             const std::string &detail) {
        queue->push({name, stableKey, detail, toNs(now())});
      });
  const TimePoint startAt = io_.now();
  const uint64_t startNs = toNs(startAt);
  std::ostringstream begin = beginLine("observe");
  begin << ",\"phase\":\"start\",\"cameras\":[";
  for (size_t index = 0; index < cameras.size(); ++index) {
    begin << (index == 0 ? "" : ",") << quoted(cameras[index].stableKey);
  }
  begin << "],\"notifications\":" << (watching ? "true" : "false") << "}";
  io_.emit(begin.str());

  std::optional<uint64_t> lastNotificationNs;
  const auto drainNotifications = [&] {
    for (const NotificationQueue::Entry &entry : queue->take()) {
      std::ostringstream line = beginLine("observe");
      line << ",\"event\":\"notification\",\"name\":" << quoted(entry.name)
           << ",\"stable_key\":" << quotedOrNull(entry.stableKey)
           << ",\"detail\":" << quotedOrNull(entry.detail)
           << ",\"at_ms\":" << nsToMs(startNs, entry.ns) << "}";
      io_.emit(line.str());
      lastNotificationNs = entry.ns;
      for (auto &entryWatch : watches) {
        entryWatch.second.awaitingResume = true;
        entryWatch.second.resumedMs = -1;
      }
    }
  };
  std::future<std::optional<std::string>> end = io_.ask(kObservePrompt);
  while (!isReady(end)) {
    drainNotifications();
    for (const auto &[stableKey, ns] : latestFrameTimes(cameras)) {
      Watch &watch = watches[stableKey];
      if (ns == watch.lastNs) {
        continue;
      }
      if (watch.lastNs != 0u && ns > watch.lastNs) {
        const int64_t gapMs = nsToMs(watch.lastNs, ns);
        watch.maxGapMs = std::max(watch.maxGapMs, gapMs);
        if (ns - watch.lastNs > kLongGapNs) {
          ++watch.longGaps;
          std::ostringstream line = beginLine("observe");
          line << ",\"event\":\"frame_gap\",\"stable_key\":" << quoted(stableKey)
               << ",\"gap_ms\":" << gapMs << ",\"from_ms\":" << nsToMs(startNs, watch.lastNs)
               << ",\"to_ms\":" << nsToMs(startNs, ns) << "}";
          io_.emit(line.str());
        }
      }
      if (watch.awaitingResume && lastNotificationNs && ns > *lastNotificationNs) {
        watch.awaitingResume = false;
        watch.resumedMs = nsToMs(*lastNotificationNs, ns);
      }
      ++watch.framesSeen;
      watch.lastNs = ns;
    }
    io_.sleep(kObservePoll);
  }
  (void)end.get();
  probes_.stopWatching();
  drainNotifications();

  const uint64_t endNs = toNs(io_.now());
  const std::map<std::string, CameraSessionCounts> sessionsAfter = camera_.cameraSessions();
  for (const CameraInfo &camera : cameras) {
    const Watch &watch = watches[camera.stableKey];
    std::ostringstream line = beginLine("observe_summary");
    line << ",\"stable_key\":" << quoted(camera.stableKey)
         << ",\"frames_seen\":" << watch.framesSeen
         << ",\"max_gap_ms\":" << msOrNull(watch.maxGapMs)
         << ",\"gaps_over_250ms\":" << watch.longGaps << ",\"last_frame_age_ms\":"
         << (watch.lastNs == 0u ? "null" : std::to_string(nsToMs(watch.lastNs, endNs)))
         << ",\"resumed_after_last_notification_ms\":" << msOrNull(watch.resumedMs)
         << sessionDeltaJson(sessionsBefore, sessionsAfter, camera.stableKey) << "}";
    io_.emit(line.str());
  }
  camera_.stop();
}

CameraLab::Opened CameraLab::open(const CameraInfo &camera) {
  Opened result;
  // By stable key (R6): its position now, outside the measured open, and
  // the device that streams is checked where the backend names it.
  const std::vector<CameraInfo> listed = camera_.listCameras();
  const int position = positionOf(listed, camera.stableKey);
  if (position < 0) {
    result.error = "not listed";
    return result;
  }
  result.camera = listed[static_cast<size_t>(position)];
  const TimePoint openAt = io_.now();
  result.opened = camera_.start(result.camera.cameraIndex, mode_.width, mode_.height, mode_.fps);
  result.openMs = msBetween(openAt, io_.now());
  if (!result.opened) {
    result.error = camera_.lastError();
    return result;
  }
  const std::string streaming = camera_.activeCameraStableKey();
  if (!streaming.empty() && streaming != camera.stableKey) {
    result.error = "another camera streams: " + streaming;
    return result;
  }
  std::vector<CameraLabFrame> frames;
  uint64_t lastNs = 0u;
  recordFrames(frames, lastNs, openAt + kFirstFrameTimeout, [&frames] { return !frames.empty(); });
  if (frames.empty()) {
    result.error = "no frame within " + std::to_string(kFirstFrameTimeout.count()) + " ms";
    return result;
  }
  result.first = frames.front();
  result.firstFrameMs = nsToMs(toNs(openAt), frames.front().ns);
  return result;
}

void CameraLab::recordFrames(std::vector<CameraLabFrame> &frames, uint64_t &lastNs,
                             TimePoint until, const std::function<bool()> &done) {
  for (;;) {
    if (camera_.copyLatestFrameIfNew(lastNs, scratch_)) {
      lastNs = scratch_.timestampNs;
      frames.push_back({scratch_.timestampNs, scratch_.width, scratch_.height});
    }
    if ((done && done()) || io_.now() >= until) {
      return;
    }
    io_.sleep(kFramePoll);
  }
}

std::map<std::string, uint64_t> CameraLab::latestFrameTimes(
    const std::vector<CameraInfo> &cameras) {
  std::map<std::string, uint64_t> latest;
  const std::vector<CameraStreamStatus> streams = camera_.openCameraStatus();
  for (const CameraStreamStatus &stream : streams) {
    if (stream.latestFrameNs != 0u) {
      uint64_t &newest = latest[stream.stableKey];
      newest = std::max(newest, stream.latestFrameNs);
    }
  }
  if (!streams.empty()) {
    return latest;
  }
  // Backends without per-camera status (Windows): each camera's newest frame.
  for (const CameraInfo &camera : cameras) {
    uint64_t &copied = copiedFrameNs_[camera.stableKey];
    if (camera_.copyLatestFrameFrom(camera.cameraIndex, copied, scratch_)) {
      copied = scratch_.timestampNs;
    }
    if (copied != 0u) {
      latest[camera.stableKey] = copied;
    }
  }
  return latest;
}

}  // namespace broadify::meeting
