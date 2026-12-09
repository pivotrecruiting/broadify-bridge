#include "helper_common/helper_event_log.h"
#include "helper_common/path_utf8.h"

#include <deque>
#include <fstream>
#include <iostream>
#include <mutex>
#include <sstream>

namespace broadify::helper {
namespace {

std::mutex g_mutex;
std::string g_path;
std::string g_exitReason;
std::ofstream g_file;
std::deque<RecentHelperEvent> g_recent;
uint64_t g_seq = 0;

void rememberEventLocked(const std::string &jsonLine) {
  g_recent.push_back({++g_seq, jsonLine});
  while (g_recent.size() > kRecentHelperEventCapacity) {
    g_recent.pop_front();
  }
}

}  // namespace

void setHelperEventLogPath(const std::string &path) {
  std::lock_guard<std::mutex> lock(g_mutex);
  if (g_file.is_open()) {
    g_file.close();
  }
  g_path = path;
  if (!g_path.empty()) {
    // Truncate: one file per helper run keeps the post-mortem unambiguous.
    // The path is UTF-8 (argv/env are decoded as UTF-8 by the helpers), so
    // it is opened through the UTF-8 helper - plain std::ofstream would use
    // the ANSI code page on Windows and miss user names with umlauts.
    g_file = openOutputFileUtf8(g_path, std::ios::out | std::ios::trunc);
  }
}

void emitHelperEvent(const std::string &jsonLine) {
  std::lock_guard<std::mutex> lock(g_mutex);
  rememberEventLocked(jsonLine);
  std::cout << jsonLine << std::endl;
  if (g_path.empty()) {
    return;
  }
  if (!g_file.is_open()) {
    g_file = openOutputFileUtf8(g_path, std::ios::out | std::ios::app);
  }
  if (g_file) {
    g_file << jsonLine << '\n';
    g_file.flush();
  }
}

std::vector<RecentHelperEvent> recentHelperEvents(uint64_t afterSeq) {
  std::lock_guard<std::mutex> lock(g_mutex);
  std::vector<RecentHelperEvent> events;
  for (const RecentHelperEvent &event : g_recent) {
    if (event.seq > afterSeq) {
      events.push_back(event);
    }
  }
  return events;
}

uint64_t latestHelperEventSeq() {
  std::lock_guard<std::mutex> lock(g_mutex);
  return g_seq;
}

std::string recentHelperEventsJson(uint64_t afterSeq) {
  const std::vector<RecentHelperEvent> events = recentHelperEvents(afterSeq);
  std::ostringstream out;
  out << "{\"seq\":" << latestHelperEventSeq() << ",\"events\":[";
  bool first = true;
  for (const RecentHelperEvent &event : events) {
    // Every emitted line is a JSON object; a line that is not one (defensive)
    // is dropped rather than breaking the state.get document.
    const std::string &line = event.line;
    if (line.empty() || line.front() != '{' || line.back() != '}') {
      continue;
    }
    out << (first ? "" : ",") << "{\"seq\":" << event.seq
        << ",\"line\":" << line << "}";
    first = false;
  }
  out << "]}";
  return out.str();
}

void resetRecentHelperEventsForTesting() {
  std::lock_guard<std::mutex> lock(g_mutex);
  g_recent.clear();
  g_seq = 0;
}

void noteHelperExitReason(const std::string &reason) {
  std::lock_guard<std::mutex> lock(g_mutex);
  g_exitReason = reason;
}

std::string helperExitReason() {
  std::lock_guard<std::mutex> lock(g_mutex);
  return g_exitReason;
}

}  // namespace broadify::helper
