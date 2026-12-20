# Engine Connection Lifecycle

## ATEM IP: library self-heal → status connecting → connected

The ATEM IP adapter lets the `atem-connection` library handle short network
outages on an already connected switcher. When the library emits
`disconnected` after a working connection, Bridge reports the engine as
`connecting` and keeps the current macro list instead of clearing it.

When the same library instance emits `connected` again, Bridge reports
`connected`, clears the transient error fields, and refreshes macros from the
current ATEM state. This keeps relay commands and UI state aligned with the
switcher after the library has recovered its socket.

The initial connect attempt still fails on real `Error` instances and on the
configured connect timeout. Library-internal string error events during the
connect phase are treated as parser/runtime noise and do not reject the connect
promise; once connected, runtime error events continue to update the engine
error message without forcing a disconnect.

Disconnect and failed connect cleanup destroy the ATEM library instance so the
threaded worker and UDP socket are released.

## ATEM USB helper liveness

The USB adapter feature-detects the native helper protocol from the `ready`
event. Helpers without `protocol_version` are treated as v1 and keep the legacy
fire-and-forget macro path so old release assets remain compatible.

Protocol v2 starts a heartbeat after `connected`: the bridge writes
`{"command":"ping","seq":N}` every 5 seconds and expects `pong`. Two missed
pongs mark the adapter `disconnected` and stop the helper; the supervisor then
owns reconnect. Protocol v2 macro runs include `req` and complete the adapter
promise only after helper `ack`; `nack` and 2 second ack timeouts fail the
macro execution with a protocol error.

Connect diagnostics preserve the helper HRESULT and SDK fail reason. A busy
USB switcher, for example when ATEM Software Control owns it, is mapped to
`DEVICE_BUSY` / HTTP 409 instead of the generic no-switcher path.

## Bridge supervisor

`EngineAdapterService` keeps the engine connected through the general
`ConnectionSupervisor` (`services/connections/connection-supervisor.ts`,
ADR-0014). The same supervisor is meant for every connection the bridge owns;
the engine provides only a driver (open, close, release) and tells the
supervisor what happens to a working session.

What should be and what is are separate:

- **desired**: a config exists from a connect until a disconnect of the
  operator or the shutdown. While it exists the supervisor never gives up.
- **phase**: `connected`, `connecting` (an attempt is under way), `waiting`
  (desired, not connected, the next attempt is scheduled), `off` (not desired).
  An error is not a phase: `lastError` says why it is not connected or why the
  last attempt failed.

Retries: after a failed attempt and after a lost session the supervisor waits
1 s, doubling up to 30 s, with 20 % jitter, and tries again, without an end.
`RETRY_BASE_DELAY_MS`, `RETRY_MAX_DELAY_MS`, `RETRY_JITTER_RATIO`. `attempt`
counts the failed attempts since the connection last worked.

What the engine tells the supervisor (from the adapter's state, once the
session came up):
- `disconnected` or `error` → `sessionLost`: the adapter is released, a fresh
  one is opened after the wait.
- `connecting` → `sessionImpaired`: ATEM over IP reconnects inside its library.
  The supervisor reports `connecting` and waits `SELF_HEAL_GRACE_MS` (30 s).
- `connected` again → `sessionRestored`: the grace ends, nothing was reopened.
- No word within the grace → the supervisor takes over as for a lost session.

What an adapter reports while an attempt is still connecting is ignored; the
attempt's result reaches the supervisor through its connect promise.

The supervisor can do two more things the engine does not use yet: a cheap
check before an attempt (`canAttempt`, "is the device there"), and `wake()` to
try at once (a device was plugged in).

Join semantics of `EngineAdapterService.connect`:
- Manual while manual connect with different config is in flight:
  `ALREADY_CONNECTING`.
- Manual while startup/auto connect with the same config is in flight: joins the
  in-flight attempt.
- Manual while startup/auto connect with a different config is in flight:
  replaces it; the attempt in flight is closed.
- Manual connect while the supervisor waits for another engine: replaces it.
- An open that a newer open overtook before it created its adapter creates
  none (`sessionSeq`): two sessions never connect side by side.
- Manual disconnect ends the desire and stops every pending attempt.

## Manual connect that fails

- To the engine that worked before (the persisted choice): the command returns
  its error, and the connection stays desired and goes to `waiting`: that
  engine is probably just switched off. No `error` status, no `engine_error`.
  The choice becomes the engine to restore again.
- To a config that never worked: the connection is `off` with `lastError`
  (engine status `error`, `engine_error` published), no retry. It may be a
  typo, and a bridge that tries a wrong address for ever helps nobody.

## Disconnect by the operator

`engine_disconnect` (relay command and local route) ends the desired config and
is remembered: `engine-connection.json` keeps the choice and gets
`desired: false`. `startPersistedAutoConnect()` restores nothing until the
operator connects again; a successful manual connect writes the file without
the key. A file without the key is desired, so files of older bridges behave
as before, and older bridges ignore the key.

The disconnect of the bridge shutdown (`disconnect("shutdown")`) is not
remembered: the engine is restored after the next start.

## The engine status, derived from the connection state

`engine_status`, `GET /engine/status` and `engine_get_status` carry the older
engine status (`connected`, `connecting`, `disconnected`, `error`). It is
derived from the supervisor's state in one place
(`EngineAdapterService.statusFields`), for everything that does not read the
connection state yet (ADR-0014, decision 7):

| Connection | Engine status |
|---|---|
| `connected` | `connected` |
| desired, `connecting` or `waiting`, fewer than `LEGACY_ACTIVE_ATTEMPTS` (5) failed attempts | `connecting`, with `reconnect` once a retry is announced |
| desired, `connecting` or `waiting`, 5 or more failed attempts | `disconnected` with `reconnect.probing: true` and an empty macro list |
| `off` without an error | `disconnected` |
| `off` with `lastError` (the operator's connect failed) | `error` |

The switch to `disconnected` after five failed attempts exists only for web
apps that read this status alone: they lock their engine controls while it is
`connecting`, and an engine that is gone for good would hold the operator
there. The bridge keeps trying all the same.

`reconnect` carries `attempt` (the number of the attempt that waits or runs),
`nextRetryAt`, `lastError` and `probing`.

Background attempts publish no `engine_error` and broadcast no `engine.error`:
their failures are `lastError` of a desired connection, never the status
`error`. `error` is left for a manual `engine_connect` that failed to a target
that is not retried.

A manual disconnect during a connect that is still in flight wins: when the
abandoned attempt fails later (for example the ATEM adapter's 10 s connect
timeout), its error is not written into the state and counts as no failed
attempt. The `engine_connect` command that started the attempt still returns
that late error to its caller.

`connectedSince` is cleared whenever the status is not `connected`, so a
recovered session starts a new timestamp.

## Restore at bridge start

The bridge restores the engine the operator left connected at its own start,
without a web app (ADR-0014): `startServer()` calls
`engineAdapter.startPersistedAutoConnect()`, which waits 3 s and then connects
the persisted choice as a restore. An engine the operator disconnected
(`desired: false` in `engine-connection.json`) is not restored.

The restore is quiet. Its attempts change the connection state
(`connecting`, `waiting`) and publish no `engine_error`, whatever the web app
is doing; that is what makes a restore at start acceptable while an operator
is in a meeting (the field finding of rc.19 was the error events, not the
attempts).

`mode_activate` for `studio` and `conference` still calls
`startPersistedAutoConnect()`, for web apps that send it; `meeting` still does
nothing (see `docs/bridge/features/mode-activation.md`).

`startPersistedAutoConnect()` is idempotent: no-op while a startup timer is
pending, while any connect is in flight, while the engine is not
`disconnected`, or while the supervisor already keeps an engine. Repeated
calls (the start, an activation, a reload, a second client, a relay replay)
therefore never arm a second restore.

## Liveness of the HTTP engines (vMix, TriCaster)

Both adapters poll every 2 s with a 5 s request timeout, and the poll is their
only liveness check. Two polls in a row without an answer move the adapter to
`error`; the supervisor then reconnects.

- **TriCaster:** a poll asks `/api/macros`, then `/api/macro`. Any HTTP answer,
  even 404, proves the system is there and resets the count; only a poll in
  which no request was answered at all counts as a failure. A TriCaster that
  is switched off is therefore reported about 20 to 25 s later (two polls of
  two requests that time out). Before, a dead TriCaster stayed `connected` for
  ever.
- **vMix:** the macro list is loaded before the adapter reports `connected`. A
  vMix whose macro list fails during the connect was never connected: the
  connect fails with `error`, and nothing looks like a session that dropped.
- **Both:** a poll that is still waiting for its answer blocks the next one,
  so a slow or dead system no longer collects overlapping requests. A poll
  that is answered after a disconnect writes nothing into the state.

## Connection counters

The supervisor counts what the engine connection does since the bridge
started (`services/shared/connection-stats.ts`): connects, drops, recoveries,
failed attempts, the time of the last drop, how long the last and the longest
recovery took, and since when the engine is down.

- A **drop** is a connected engine that stops being connected without
  `disconnect()`. A manual disconnect and the shutdown disconnect count none.
- A **recovery** is a drop that ends in `connected` again, by the library's
  self-heal or by the supervisor. An outage the operator ends with a
  disconnect is over, not recovered.
- A **failed attempt** is an attempt that did not come up, manual or in the
  background. An attempt that a disconnect or a newer connect took away counts
  none.

`GET /engine/status` and the relay command `engine_get_status` return the
snapshot as `stats` next to `state`. Each drop logs one warn line
(`[Engine] Connection dropped (<type>, <transport>): <error>`), each recovery
one info line with its duration and the failed attempts it took. The counters
are not persisted and not published as events.
