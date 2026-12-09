// Bounded ring of recent helper events: monotonic seq, after-seq filtering,
// capacity, and the state.get JSON shape.
#include "helper_common/helper_event_log.h"

#include <cstdlib>
#include <iostream>
#include <string>
#include <vector>

namespace {

#define CHECK(expr)                                                     \
  do {                                                                  \
    if (!(expr)) {                                                       \
      std::cerr << "CHECK failed at " << __FILE__ << ":" << __LINE__    \
                << ": " << #expr << "\n";                              \
      std::abort();                                                      \
    }                                                                   \
  } while (0)

bool contains(const std::string &value, const std::string &needle) {
  return value.find(needle) != std::string::npos;
}

}  // namespace

int main() {
  using broadify::helper::emitHelperEvent;
  using broadify::helper::kRecentHelperEventCapacity;
  using broadify::helper::latestHelperEventSeq;
  using broadify::helper::RecentHelperEvent;
  using broadify::helper::recentHelperEvents;
  using broadify::helper::recentHelperEventsJson;
  using broadify::helper::resetRecentHelperEventsForTesting;

  resetRecentHelperEventsForTesting();
  CHECK(latestHelperEventSeq() == 0u);
  CHECK(recentHelperEvents(0).empty());
  CHECK(recentHelperEventsJson(0) == "{\"seq\":0,\"events\":[]}");

  // Every emitted line gets the next seq; the filter is strictly "after".
  emitHelperEvent("{\"type\":\"camera_stalled\",\"age_ms\":1500}");
  emitHelperEvent("{\"type\":\"camera_runtime_error\",\"camera_index\":1}");
  emitHelperEvent("{\"type\":\"camera_recovered\"}");
  CHECK(latestHelperEventSeq() == 3u);
  {
    const std::vector<RecentHelperEvent> all = recentHelperEvents(0);
    CHECK(all.size() == 3u);
    CHECK(all[0].seq == 1u && contains(all[0].line, "camera_stalled"));
    CHECK(all[2].seq == 3u && contains(all[2].line, "camera_recovered"));
    const std::vector<RecentHelperEvent> tail = recentHelperEvents(2);
    CHECK(tail.size() == 1u && tail[0].seq == 3u);
    CHECK(recentHelperEvents(3).empty());
    CHECK(recentHelperEvents(99).empty());
  }

  // JSON: the lines are embedded as objects, commas only between entries.
  {
    const std::string json = recentHelperEventsJson(1);
    CHECK(json ==
          "{\"seq\":3,\"events\":["
          "{\"seq\":2,\"line\":{\"type\":\"camera_runtime_error\",\"camera_index\":1}},"
          "{\"seq\":3,\"line\":{\"type\":\"camera_recovered\"}}]}");
  }

  // Capacity: the oldest events fall out, seq keeps counting.
  for (size_t i = 0; i < kRecentHelperEventCapacity + 10; ++i) {
    emitHelperEvent("{\"type\":\"tick\",\"n\":" + std::to_string(i) + "}");
  }
  CHECK(latestHelperEventSeq() == 3u + kRecentHelperEventCapacity + 10u);
  {
    const std::vector<RecentHelperEvent> kept = recentHelperEvents(0);
    CHECK(kept.size() == kRecentHelperEventCapacity);
    CHECK(kept.front().seq == latestHelperEventSeq() - kRecentHelperEventCapacity + 1u);
    CHECK(kept.back().seq == latestHelperEventSeq());
  }

  // A line that is not a JSON object never breaks the document.
  resetRecentHelperEventsForTesting();
  emitHelperEvent("not json");
  emitHelperEvent("{\"type\":\"ok\"}");
  CHECK(recentHelperEventsJson(0) ==
        "{\"seq\":2,\"events\":[{\"seq\":2,\"line\":{\"type\":\"ok\"}}]}");

  std::cout << "helper_event_ring_test passed" << std::endl;
  return 0;
}
