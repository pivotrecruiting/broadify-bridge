# Task: A network change is noticed within seconds (`fix/relay-link-network-change`)

## Raw request
Gabriel (2026-12-12), on the list of what is still missing for "richtig stabil": "ja dann bau wenn das fehlt
und was bringt". This is point 2 of that list: after a network change without a sleep (Wi-Fi to cable, another
Wi-Fi, a hotspot) the bridge's link to the relay is dead, but the socket looks open until the heartbeat missed
twice (up to 45 s). Buttons and display are dead for that time; the devices stay connected.

Local commits only; nothing is pushed; no bridge is started; the relay service is not touched.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `connection-stats`, `fix/relay-link-network-change`, stacked on
  `fix/relay-link-reconnect`
- Base branch: dev (20729e65 = v0.27.3-rc.32)
- Zones touched: `apps/bridge/src/services/relay-client.ts` (the watch that already finds a sleep), new
  `apps/bridge/src/services/shared/network-fingerprint.ts`, tests, `docs/bridge/features/relay-protocol.md`.
- Not touched: Electron (no new IPC), handshake, command handling, heartbeat and idle watchdog, the relay
  service.

## Plan
1. `getNetworkFingerprint(os.networkInterfaces())`: every routable address with its interface, sorted.
   Loopback and link-local addresses are left out: they come and go without a network change (`awdl0`, VPN
   tunnels, a port without DHCP).
2. The 5 s watch of the relay client (so far: pause watch) compares the fingerprint on every tick. On a change
   it does what it does after a pause: an open link is probed (ping, 5 s for a sign of life, else terminate
   and reconnect), a bridge waiting for its next attempt tries at once.
3. When the last network went away, a waiting bridge keeps its wait: there is no way to the relay.
4. The watch is the bridge process's own, so it also works without the desktop app around it.

## Acceptance criteria
1. A changed address on an open link leads to a ping within 5 s; without a sign of life the socket is
   terminated 5 s later and reconnected after 1 s; a relay that answers keeps its link.
2. One check per change, none while the network stays the same, none for link-local or loopback changes.
3. A bridge waiting 60 s tries at once when a network appears, and keeps waiting when the last one went away.
4. A system that cannot list its interfaces does not disturb the link; nothing happens after a disconnect.
5. Every existing test of the relay client passes; `npm run lint` and the bridge's jest suite pass.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking):
  - The watch and its probe were renamed from "pause" to "link" (they now serve two causes); the probe's log
    line is "Relay did not answer the link check, terminating socket".
  - An IPv6 address that rotates (privacy addresses, about once a day) counts as a change. It costs one ping.
  - A change is found at the next tick, so up to 5 s after it happened, plus 5 s for the relay to answer:
    about 11 s in the worst case instead of 45 s. Where the system resets the socket itself when its address
    goes away, the reconnect starts earlier.
  - Not seen on a machine: the switch from Wi-Fi to cable with the bridge running needs a look in the device
    session.
- Handoff to human (if any): in the device session: turn the Mac's Wi-Fi off while a cable is plugged in (or
  switch to a hotspot) and watch how long the web app needs until buttons work again.

## Verification
- [x] Tests pass: `npm run test:jest`: 261 suites, 3721 tests passed.
- [x] Lint pass: `npm run lint`: exit code 0. `tsc --noEmit -p apps/bridge` reports nothing in
  `relay-client.ts`, `relay-client.link.test.ts` and the new fingerprint files.
- [x] New behaviour red before, green after: with the tests written and the production code unchanged, 5 of
  the 8 new link tests failed (ping after a change, kept link, once per change, try at once) and the
  fingerprint suite could not load; the other 3 describe what stays. With the change all 26 pass.
- Not run: no bridge started, no relay contacted, no real network switched.
