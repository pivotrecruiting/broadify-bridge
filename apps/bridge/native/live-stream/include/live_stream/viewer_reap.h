#pragma once

#include <cstdint>

namespace broadify::live {

/** A viewer's PeerConnection as WebRtcPublisher::reapDead judges it (failed and closed are Ended). */
enum class ViewerConnection { Connecting, Connected, Disconnected, Ended };

/** A viewer that has not connected this long after its offer is closed. */
constexpr uint64_t kViewerConnectTimeoutNs = 15'000'000'000ULL;

/**
 * A disconnected viewer is closed this long after it became disconnected,
 * never counted from its creation. Longer than the web app's own wait for a
 * `disconnected` connection to recover (8 s, LIVE_PROGRAM_DISCONNECTED_RESTART_MS
 * in hooks/use-live-program-session.ts), so the helper does not close a
 * viewer the browser still waits for.
 */
constexpr uint64_t kViewerDisconnectedGraceNs = 15'000'000'000ULL;

/**
 * True when reapDead closes the viewer: an ended connection at once, a
 * connecting one 15 s after its creation, a disconnected one 15 s after it
 * became disconnected. A time stamp after `nowNs` (written by another thread
 * meanwhile) counts as no time passed.
 */
constexpr bool viewerReapDue(ViewerConnection connection, uint64_t createdNs, uint64_t connectionSinceNs, uint64_t nowNs) {
  switch (connection) {
    case ViewerConnection::Ended:
      return true;
    case ViewerConnection::Connecting:
      return nowNs > createdNs && nowNs - createdNs > kViewerConnectTimeoutNs;
    case ViewerConnection::Disconnected:
      return nowNs > connectionSinceNs && nowNs - connectionSinceNs > kViewerDisconnectedGraceNs;
    case ViewerConnection::Connected:
      return false;
  }
  return false;
}

}  // namespace broadify::live
