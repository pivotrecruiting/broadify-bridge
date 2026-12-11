// The reaper rule of WebRtcPublisher::reapDead (audit OUT-V4, PGM-V9): a
// disconnected viewer gets its grace from the moment it became disconnected,
// not from its creation, and that grace outlasts the web app's 8 s wait.
#include "live_stream/viewer_reap.h"

#include <cstdint>
#include <cstdlib>
#include <iostream>

using namespace broadify::live;

static void fail(const char *m) { std::cerr << "viewer_reap_test failed: " << m << std::endl; std::exit(1); }

namespace {

constexpr uint64_t kSecond = 1'000'000'000ULL;
// The web app restarts a connection that stays `disconnected` this long (LIVE_PROGRAM_DISCONNECTED_RESTART_MS).
constexpr uint64_t kWebDisconnectedWait = 8 * kSecond;

}  // namespace

int main() {
  const uint64_t created = 100 * kSecond;

  // An ended connection goes at once; a connected one never.
  if (!viewerReapDue(ViewerConnection::Ended, created, created, created)) fail("ended viewer kept");
  if (viewerReapDue(ViewerConnection::Connected, created, created, created + 3600 * kSecond)) fail("connected viewer reaped");

  // Never connected: 15 s after the offer.
  if (viewerReapDue(ViewerConnection::Connecting, created, created, created + 15 * kSecond)) fail("connecting viewer reaped at 15 s");
  if (!viewerReapDue(ViewerConnection::Connecting, created, created, created + 15 * kSecond + 1)) fail("connecting viewer kept after 15 s");

  // A viewer connected for a minute drops: the grace starts at the drop.
  const uint64_t dropped = created + 60 * kSecond;
  if (viewerReapDue(ViewerConnection::Disconnected, created, dropped, dropped + kSecond)) fail("disconnected viewer reaped by its age since creation");
  if (viewerReapDue(ViewerConnection::Disconnected, created, dropped, dropped + kWebDisconnectedWait + kSecond)) fail("disconnected viewer reaped while the web app still waits");
  if (kViewerDisconnectedGraceNs <= kWebDisconnectedWait) fail("grace not longer than the web app's wait");
  if (viewerReapDue(ViewerConnection::Disconnected, created, dropped, dropped + kViewerDisconnectedGraceNs)) fail("disconnected viewer reaped at the end of its grace");
  if (!viewerReapDue(ViewerConnection::Disconnected, created, dropped, dropped + kViewerDisconnectedGraceNs + 1)) fail("disconnected viewer kept after its grace");

  // A state change stamped after the reaper read its clock is no time passed (no unsigned wrap).
  if (viewerReapDue(ViewerConnection::Disconnected, created, dropped + 1, dropped)) fail("disconnect stamped after now reaped");
  if (viewerReapDue(ViewerConnection::Connecting, created + 1, created + 1, created)) fail("offer stamped after now reaped");

  std::cout << "viewer_reap_test passed" << std::endl;
  return 0;
}
