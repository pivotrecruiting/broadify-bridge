# Task: The answer to a command survives a lost link (`fix/relay-result-redelivery`)

## Raw request
Gabriel (2026-12-12), on the list of what is still missing for "richtig stabil": "ja dann bau wenn das fehlt
und was bringt". This is point 4 of that list (audit finding D3, and the bridge's part of D7): a command runs
in the bridge whether or not the link to the relay holds. When the link is down as the command finishes, the
answer was thrown away ("Cannot send message: not connected to relay"). The web app then reported a timeout
for a click that did work, and a lost `operation_result` kept the operation's lock in the relay until its
timeout.

Local commits only; nothing is pushed; no bridge is started; the relay service is not touched.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: worktree `connection-stats`, `fix/relay-result-redelivery`, stacked on
  `fix/relay-link-network-change`
- Base branch: dev (20729e65 = v0.27.3-rc.32)
- Zones touched: `apps/bridge/src/services/relay-client.ts` (where answers are written, sign-in, link end),
  new `apps/bridge/src/services/relay-result-outbox.ts`, tests, `docs/bridge/features/relay-protocol.md`.
- Not touched: the relay service, message formats, signatures, the dedupe cache, command execution, events.

## What the relay does today (read in `broadify-relay` main ed40a09, not run)
- A bridge disconnect does not reject its open requests: they are marked and kept for a resume window of
  30 s (`RELAY_PENDING_RESUME_WINDOW_MS`), each at most until its own time budget.
- On the next registration the relay sends a command again only when the bridge never acknowledged it and has
  not processed its sequence. For every other open request it just waits for the answer.
- A `command_result` is accepted from whatever socket is registered for that bridge id. After the request's
  timeout it is dropped and the web app is asked to resync (`late_command_result`); for a request the relay
  does not know it writes one log line.
- A late `operation_result` is accepted and releases the operation; a second one would be announced again.

So the missing piece sits in the bridge alone: keep the answer and hand it in on the next link.

## Plan
1. `RelayResultOutbox` (no socket, no timer): `hold` an answer that could not be written; remember answers
   that were `written` until the relay gives a sign of life; on `linkLost` hold those too, when a second copy
   is safe (`command_result`, `operation_accepted`; never `operation_result`); `takeAll` in order; bounded by
   100 entries and 5 minutes; `claimForReplay` so that a relay replay is answered exactly once.
2. Relay client: `send` reports whether it wrote; every answer goes through `deliverAnswer`; held answers go
   out on `bridge_auth_ok`, before the status snapshots; the link's end and every relay activity are passed
   to the outbox.

## Acceptance criteria
1. A command that finishes while the link is down is answered on the next link after `bridge_auth_ok`, not
   before, once, and before the snapshots; after 5 minutes it is dropped.
2. An answer written into a link that ended without a sign of life from the relay is written again on the
   next link; one the relay was heard after is not.
3. A relay replay of the command leads to exactly one answer, whether it is read before or together with the
   sign-in; the command does not run again.
4. An operation that finished while the link was down reports its result on the next link; acceptance and
   result keep their order; a result that was written is never repeated.
5. Every existing test of the relay client passes; `npm run lint` and the bridge's jest suite pass.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking):
  - "The relay was heard after the write" is taken as "the answer arrived". That is not a proof (the relay's
    own traffic does not acknowledge the bridge's), but the other direction is the safe one: an answer is
    written twice rather than not at all, and only where the relay drops the second copy.
  - A relay restart right after an answer was written leads to that answer being sent to a relay that does
    not know the request: one warn line there, nothing else.
  - With two relay machines the bridge may sign in at the other one; it does not know the open request and
    drops the answer. The benefit is there where request and new link meet on one machine (dev: always).
  - A relay without bridge auth (rollout fallback, no `bridge_auth_ok`) gets nothing handed in; behaviour
    there is as before.
  - Not seen against a relay. Whether the relay really resolves the waiting click was read from its code
    (`index.ts` has no tests); the device session shows it.
- Handoff to human (if any): in the device session: start a mixer connect to a device that answers slowly
  (or any command that takes seconds), cut the bridge's network for two seconds while it runs, and see that
  the web app shows the result instead of a timeout.

## Verification
- [x] Tests pass: `npm run test:jest`: 263 suites, 3746 tests passed; the relay client's three suites
  together: 82 passed.
- [x] Lint pass: `npm run lint`: exit code 0. `tsc --noEmit -p apps/bridge` reports nothing in
  `relay-client.ts`, the outbox and the new test files.
- [x] New behaviour red before, green after: with the client tests written and the production code
  unchanged, 6 of 11 failed (answer on the next link, once, before the snapshots, written again after a
  silent link, operation result, order of acceptance and result); the other 5 describe what stays (no second
  answer, no repeat of a written operation result, replay answered once, expiry). With the change all pass.
- Not run: no bridge started, no relay contacted.
