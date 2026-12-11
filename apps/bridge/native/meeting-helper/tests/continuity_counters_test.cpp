// The continuity counters of state.get without a program loop: capture
// sessions per device (CameraSessionLedger) and the age of the program's
// camera picture (ProgramCameraAgeMeter) on a hand-made tick sequence.
#include "capture/camera_session_ledger.h"
#include "state/continuity_counters.h"

#include <cstdint>
#include <cstdlib>
#include <iostream>
#include <string>

#define CHECK(expr)                                                     \
  do {                                                                  \
    if (!(expr)) {                                                      \
      std::cerr << "CHECK failed at " << __FILE__ << ":" << __LINE__    \
                << ": " << #expr << "\n";                               \
      std::exit(1);                                                     \
    }                                                                   \
  } while (0)

namespace {

using broadify::meeting::CameraSessionLedger;
using broadify::meeting::ProgramCameraAgeMeter;

constexpr uint64_t ms(uint64_t value) { return value * 1'000'000ull; }

// Steady-clock origin of the tick sequence (any time well after boot).
constexpr uint64_t kT0 = ms(1'000'000);
constexpr uint64_t kTick = 33u;

void ledgerCountsSessionsPerDevice() {
  CameraSessionLedger ledger;
  CHECK(ledger.snapshot().empty());

  ledger.noteOpened("camera-a");
  const std::string first = ledger.snapshot().at("camera-a").sessionToken;
  CHECK(!first.empty());
  CHECK(ledger.snapshot().at("camera-a").opens == 1u);
  CHECK(ledger.snapshot().at("camera-a").closes == 0u);

  // Closing keeps the token of the newest session; reading resets nothing.
  ledger.noteClosed("camera-a");
  CHECK(ledger.snapshot().at("camera-a").sessionToken == first);
  CHECK(ledger.snapshot().at("camera-a").closes == 1u);
  CHECK(ledger.snapshot().at("camera-a").closes == 1u);

  // A new session of the same device gets a new token.
  ledger.noteOpened("camera-a");
  const std::string second = ledger.snapshot().at("camera-a").sessionToken;
  CHECK(second != first);
  CHECK(ledger.snapshot().at("camera-a").opens == 2u);

  ledger.noteOpened("camera-b");
  CHECK(ledger.snapshot().at("camera-b").sessionToken != second);
  CHECK(ledger.snapshot().size() == 2u);

  // Another helper process starts its sessions with other tokens.
  CameraSessionLedger restarted;
  restarted.noteOpened("camera-a");
  CHECK(restarted.snapshot().at("camera-a").sessionToken != first);
}

// Ticks every 33 ms from `from` (exclusive) to `to` (inclusive), each one
// showing a picture captured `captureLagMs` before the tick (0 = none).
uint64_t healthyTicks(ProgramCameraAgeMeter &meter, uint64_t from, uint64_t to,
                      uint64_t captureLagMs = 10u) {
  uint64_t tick = from;
  while (tick + ms(kTick) <= to) {
    tick += ms(kTick);
    meter.noteTick(tick, captureLagMs == 0u ? 0u : tick - ms(captureLagMs));
  }
  return tick;
}

// The same picture (captured at `capturedNs`) on every tick until `to`.
uint64_t heldTicks(ProgramCameraAgeMeter &meter, uint64_t from, uint64_t to,
                   uint64_t capturedNs) {
  uint64_t tick = from;
  while (tick + ms(kTick) <= to) {
    tick += ms(kTick);
    meter.noteTick(tick, capturedNs);
  }
  return tick;
}

void ageMeterFollowsTheShownPicture() {
  ProgramCameraAgeMeter meter;
  ProgramCameraAgeMeter::Snapshot snapshot = meter.snapshot(kT0);
  CHECK(!snapshot.currentMs.has_value());
  CHECK(snapshot.maxMs == 0u && snapshot.maxRecentMs == 0u && snapshot.staleTotalMs == 0u);

  // A camera at the loop's rate: every tick shows a picture 10 ms old, the
  // oldest one on air is 43 ms old just before the next replaces it.
  meter.noteTick(kT0, kT0 - ms(10));
  uint64_t tick = healthyTicks(meter, kT0, kT0 + ms(1947));
  CHECK(tick == kT0 + ms(1947));
  snapshot = meter.snapshot(tick + ms(5));
  CHECK(snapshot.currentMs == 15u);
  CHECK(snapshot.maxMs == 43u);
  CHECK(snapshot.maxRecentMs == 43u);
  CHECK(snapshot.staleTotalMs == 0u);

  // The camera stalls: the last picture (captured at T0+1937) stays on air.
  // Older than 250 ms from T0+2187 on, so 3960 - 2187 ms are held.
  const uint64_t lastCaptured = tick - ms(10);
  tick = heldTicks(meter, tick, kT0 + ms(3960), lastCaptured);
  CHECK(tick == kT0 + ms(3960));
  snapshot = meter.snapshot(tick);
  CHECK(snapshot.currentMs == 2023u);
  CHECK(snapshot.maxMs == 2023u);
  CHECK(snapshot.staleTotalMs == 1773u);
  // The current age is taken at the read; maxima and sum as of the last tick.
  snapshot = meter.snapshot(tick + ms(500));
  CHECK(snapshot.currentMs == 2523u);
  CHECK(snapshot.maxMs == 2023u);
  CHECK(snapshot.staleTotalMs == 1773u);

  // A reopen of the stalled camera does not change the shown picture: the
  // held time goes on.
  tick = heldTicks(meter, tick, kT0 + ms(3993), lastCaptured);
  CHECK(meter.snapshot(tick).staleTotalMs == 1806u);

  // A cut to a camera whose newest picture is old (captured at T0+1000):
  // its age counts from the first tick, the held time goes on.
  tick = heldTicks(meter, tick, kT0 + ms(4323), kT0 + ms(1000));
  CHECK(tick == kT0 + ms(4323));
  snapshot = meter.snapshot(tick);
  CHECK(snapshot.currentMs == 3323u);
  CHECK(snapshot.maxMs == 3323u);
  CHECK(snapshot.staleTotalMs == 2136u);

  // Fresh pictures again: the age drops, the held time stops growing, the
  // maxima stay. Reading twice changes nothing.
  tick = healthyTicks(meter, tick, kT0 + ms(5346));
  snapshot = meter.snapshot(tick);
  CHECK(snapshot.currentMs == 10u);
  CHECK(snapshot.maxMs == 3356u);
  CHECK(snapshot.maxRecentMs == 3356u);
  CHECK(snapshot.staleTotalMs == 2169u);
  const ProgramCameraAgeMeter::Snapshot again = meter.snapshot(tick);
  CHECK(again.currentMs == snapshot.currentMs && again.maxMs == snapshot.maxMs &&
        again.maxRecentMs == snapshot.maxRecentMs &&
        again.staleTotalMs == snapshot.staleTotalMs);

  // No camera picture on air (camera gone): no age, no held time.
  tick = healthyTicks(meter, tick, tick + ms(1000), /*captureLagMs=*/0u);
  snapshot = meter.snapshot(tick + ms(2000));
  CHECK(!snapshot.currentMs.has_value());
  CHECK(snapshot.staleTotalMs == 2169u);
  CHECK(snapshot.maxMs == 3356u);

  // Ten seconds later only the recent maximum has forgotten the held picture.
  tick = healthyTicks(meter, tick, tick + ms(11'000));
  snapshot = meter.snapshot(tick);
  CHECK(snapshot.maxMs == 3356u);
  CHECK(snapshot.maxRecentMs == 43u);
  CHECK(snapshot.staleTotalMs == 2169u);
}

}  // namespace

int main() {
  ledgerCountsSessionsPerDevice();
  ageMeterFollowsTheShownPicture();
  std::cout << "continuity_counters_test passed" << std::endl;
  return 0;
}
