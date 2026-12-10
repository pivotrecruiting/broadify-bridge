#pragma once

#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace broadify::helper {

// Sets the sidecar file that mirrors every helper JSON event (empty disables
// mirroring). The file is truncated on set - one file per helper run.
void setHelperEventLogPath(const std::string &path);

// Emits one JSON event line to stdout AND appends it to the sidecar file.
// On macOS the bridge launches the helper through /usr/bin/open, which
// swallows stdio - the sidecar file is the only channel that survives, and
// the bridge dumps its tail into the process log when the helper dies.
void emitHelperEvent(const std::string &jsonLine);

// One recent helper event: its sequence number (monotonic per helper run,
// starts at 1) and the JSON line as emitted.
struct RecentHelperEvent {
  uint64_t seq = 0;
  std::string line;
};

// The last kRecentHelperEventCapacity event lines are kept in memory so a
// control client that cannot read stdout (macOS: launched through
// /usr/bin/open) can poll them: `state.get` returns the events with a seq
// above the client's last seen one.
constexpr size_t kRecentHelperEventCapacity = 64;

// Events with seq > afterSeq, oldest first. An afterSeq below the oldest kept
// event returns only what is still kept (the client sees the gap in seq).
std::vector<RecentHelperEvent> recentHelperEvents(uint64_t afterSeq);

// The seq of the newest emitted event (0 before the first).
uint64_t latestHelperEventSeq();

// `{"seq":<latest>,"events":[{"seq":n,"line":{...}}, ...]}` for state.get:
// the event lines are embedded as JSON objects, not re-escaped strings.
std::string recentHelperEventsJson(uint64_t afterSeq);

// Test hook: forgets every kept event and resets the seq counter.
void resetRecentHelperEventsForTesting();

// Records why the helper is about to exit deliberately (e.g.
// "control_shutdown"); read back by the main teardown for the final
// shutdown event. Last writer wins.
void noteHelperExitReason(const std::string &reason);

// The recorded exit reason, or an empty string when none was noted.
std::string helperExitReason();

}  // namespace broadify::helper
