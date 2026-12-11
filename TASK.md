# Task: The link to the relay comes back fast and does not hammer (`fix/relay-link-reconnect`)

## Raw request
Gabriel (2026-12-11): "Haben wir alles schon gebaut dass es so richtig stabil ist?" Not yet: the link between
bridge and relay carries every click and every status, and audit finding D4 was still open in the bridge's
relay client:

- A connect that neither opens nor fails had no time limit and blocked every further attempt.
- After the computer slept, a dead link looked open until the heartbeat missed twice (up to 45 s); a bridge
  waiting for its next attempt waited out up to 60 s.
- The backoff was reset as soon as a socket opened, so a relay that rejected the bridge right after every
  connect (an auth error) was tried every second.
- No jitter: after a relay deploy all bridges came back in the same instant.
- The close handler of an old socket could clear the reference to a newer one.

The devices stay connected through all of that (the bridge owns them), but buttons and display are dead for
that time.

Local commits only; nothing is pushed; no bridge is started; the relay service is not touched.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `connection-stats`, `fix/relay-link-reconnect`, stacked on
  `feature/pgm-connection`
- Base branch: dev (20729e65 = v0.27.3-rc.32)
- Zones touched: `apps/bridge/src/services/relay-client.ts` (connect, close, reconnect), its tests,
  `docs/bridge/features/relay-protocol.md`.
- Not touched: the handshake (`bridge_hello`, auth challenge), command handling, signatures, dedupe, resync,
  heartbeat and idle watchdog (their numbers stay), the relay service.

## Plan
1. Connect timeout (15 s, `BRIDGE_RELAY_WS_CONNECT_TIMEOUT_MS`): terminate and try again; the link is released
   directly, because a socket that never opened may not report its end.
2. Every socket's handlers act only while it is the current one.
3. Reconnect through the shared `ReconnectScheduler`: 1 s doubling to 60 s, 20 % jitter. Reset only after a
   link that held 30 s, judged when it ends.
4. Pause watch: a 5 s tick that fires 15 s or more late means the process did not run. An open link is probed
   at once (ping, 5 s for any sign of life, else terminate); a pending wait is cut short.
5. `disconnect()` releases the link itself instead of relying on the socket's later `close`.

## Acceptance criteria
1. A connect that hangs is terminated after 15 s and tried again after 1 s, also when the socket never reports
   its end; a socket that opened in time is left alone; a late end of the old socket does not touch the new
   link.
2. Links lost right after they opened are retried after 1, 2, 4, 8, 16, 32, 60, 60 s; after a link that held
   30 s the next wait is 1 s; a relay that cannot be reached is retried after 1, 2, 4 s.
3. With the jitter at its ends the first wait is 0.8 s and 1.2 s.
4. After a pause: an open link is pinged at once and terminated 5 s later without a sign of life, then
   reconnected; a link whose relay answers is kept; a bridge waiting 60 s tries at once; nothing after a
   disconnect.
5. Every existing test of the relay client passes; `npm run lint` and the bridge's jest suite pass.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking):
  - One existing test (`schedules a reconnect after close`) asserts the first wait to the millisecond; it got
    the jitter pinned to its middle. Its assertions are unchanged.
  - No timeout for the auth step: a relay may run without bridge auth during a rollout (`bridge_hello`
    without `auth`), so "no `bridge_auth_ok`" is not a failure by itself. A relay that goes silent after the
    open is found by the heartbeat as before.
  - A network change without a sleep (Wi-Fi to cable) is still found by the heartbeat only (up to 45 s). The
    bridge process has no signal for it; Electron could hand one in, as it does for the camera wake.
  - The pause watch also fires after a long stall of the event loop without a sleep. It then costs one ping;
    the verdict is taken after pending socket data was read, so a relay that did answer is not dropped.
  - Not seen against a relay: sleep and wake of the Mac with the bridge running needs a look.
- Handoff to human (if any): in the device session: close the lid for a minute, open it, and watch how long
  the web app needs until buttons work again.

## Verification
- [x] Tests pass: `npm run test:jest`: 260 suites, 3707 tests passed; the relay client's two suites three
  more times in a row, each 63 passed
- [x] Lint pass: `npm run lint`: exit code 0. `tsc --noEmit -p apps/bridge` reports nothing in
  `relay-client.ts` and the new test file; it reports errors in the existing `relay-client.test.ts` (its fake
  socket), as on dev.
- [x] New behaviour red before, green after: before the production change 6 of the 12 new tests failed (the
  connect timeout, the late end of an old socket, the growing wait after rejected links, the jitter, the probe
  after a pause); the other 6 describe what stays. With the change all pass.
- Not run: no bridge started, no relay contacted.
