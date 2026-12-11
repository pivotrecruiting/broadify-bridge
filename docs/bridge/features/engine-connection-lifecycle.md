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

`EngineAdapterService` owns an `EngineConnectionSupervisor` around the current
adapter. The supervisor keeps the operator's desired config in memory from a
connect until a disconnect or the shutdown. While it exists the supervisor
never gives up; it recovers in two phases.

- **Active:** five retries with exponential backoff (1, 2, 4, 8, 16 s, 20 %
  jitter). The engine is reported as `connecting`. With the 10 s connect
  timeout of an ATEM this phase lasts about a minute and a half.
- **Probing:** one quiet attempt every 30 s (20 % jitter), without an end. The
  engine is reported as `disconnected` with `reconnect.probing: true`, the last
  error in `error` and an empty macro list. A probe changes nothing anyone sees
  unless it comes up; then the engine is `connected` as after any connect.

The probing phase is why "never give up" is safe: an engine that is gone for
good (another venue, a typo that once worked) does not hold the operator on
`connecting`. They see `disconnected`, can connect something else, which
replaces the desired config, and the old engine still comes back by itself
when it is switched on again.

Both phases apply to the startup restore, to a reconnect after a drop and to a
manual connect to the last known engine that failed (see below). A new drop
after a recovery starts with the active phase again.

State machine (adapter status as the supervisor sees it):
- `connected -> disconnected|error`: unsolicited drop. Bridge releases the old
  adapter first, creates a fresh adapter, then reconnects with exponential
  backoff.
- `connected -> connecting`: passive self-heal window. ATEM IP can recover
  inside the underlying library; Bridge waits `SELF_HEAL_GRACE_MS` (30 s).
- `connected -> connecting -> connected`: self-heal succeeded; Bridge clears
  reconnect metadata.
- `connected -> connecting` for more than 30 s: Bridge takes over, releases the
  old adapter, and starts the active phase.
- `disconnected -> disconnected`: ignored, so duplicate USB drop events do not
  arm duplicate retries.

Constants:
- Startup auto-connect delay: 3 s after `mode_activate` (studio/conference);
  there is no auto-connect at bridge start any more.
- Active retries: `ACTIVE_RETRY_ATTEMPTS` (5), 1 s base, exponential, capped at
  30 s, with 20% jitter. A startup restore makes one immediate attempt first.
- Probe interval: `PROBE_INTERVAL_MS` (30 s), with 20% jitter.
- Self-heal grace: 30 s.

## Manual connect that fails

- To the engine that worked before (the persisted choice): the command returns
  its error and the state is `error` for a moment, as for every manual
  failure. Then the supervisor retries it in the two phases, because that
  engine is probably just switched off. The choice becomes the engine to
  restore again.
- To a config that never worked: `error`, no retry, no desired config. It may
  be a typo, and a bridge that probes a wrong address for ever helps nobody.

## Disconnect by the operator

`engine_disconnect` (relay command and local route) ends the desired config and
is remembered: `engine-connection.json` keeps the choice and gets
`desired: false`. `startPersistedAutoConnect()` restores nothing until the
operator connects again; a successful manual connect writes the file without
the key. A file without the key is desired, so files of older bridges behave
as before, and older bridges ignore the key.

The disconnect of the bridge shutdown (`disconnect("shutdown")`) is not
remembered: the engine is restored after the next start.

Join semantics:
- Manual while manual connect with different config is in flight:
  `ALREADY_CONNECTING`.
- Manual while startup/auto connect with the same config is in flight: joins the
  in-flight attempt.
- Manual while startup/auto connect with a different config is in flight:
  cancels the auto attempt and starts the manual config.
- Manual disconnect cancels pending startup, self-heal, retry and probe timers.
- Manual connect while the supervisor probes another engine: replaces it.

`engine_status` includes additive `reconnect` metadata while retries are armed:
`attempt`, `nextRetryAt`, optional `lastError`, and `probing` (false in the
active phase, true in the probing phase). Auto-reconnect failures stay on
`connecting` plus `reconnect.lastError` in the active phase and on
`disconnected` in the probing phase; they do not emit `engine_error`.

## Reported status while the supervisor recovers

What the bridge reports is not always what the adapter says. While the
supervisor owns the recovery, the engine is `connecting`: the bridge is working
on it and the operator has nothing to do.

- A background attempt of the active phase (startup restore, session
  reconnect) that fails: the adapters report `error` before their connect
  rejects. The bridge reports `connecting` and puts the reason in `error` and
  `reconnect.lastError`.
- A probe: nothing the adapter says is reported until it says `connected`.
- A session that came up and is lost (`disconnected` or `error` from the
  adapter): reported as `connecting` with the reason of the loss in `error`,
  then with `reconnect` once the first retry is scheduled. There is no
  `disconnected` between two attempts: the supervisor releases the adapter
  without resetting the state.
- Neither publishes `engine_error` nor broadcasts `engine.error`.

`error` as a status remains for what the operator has to act on: a manual
`engine_connect` that failed. `disconnected` remains for a manual disconnect
and for the probing phase.

A manual disconnect during a connect that is still in flight wins: when the
abandoned attempt fails later (for example the ATEM adapter's 10 s connect
timeout), its error is not written into the state and counts as no failed
attempt. The `engine_connect` command that started the attempt still returns
that late error to its caller.

`connectedSince` is cleared whenever the reported status is not `connected`,
so a recovered session starts a new timestamp.

## Mode-driven startup restore

The persisted startup connect is no longer scheduled in `startServer()`. The
web app announces its mode with `mode_activate`; for `studio` and `conference`
the command calls `engineAdapter.startPersistedAutoConnect()`, for `meeting`
nothing happens (see `docs/bridge/features/mode-activation.md`).

`startPersistedAutoConnect()` is idempotent: no-op while a startup timer is
pending, while any connect is in flight, while the engine is not
`disconnected`, or while the supervisor is recovering or probing an engine.
Repeated activations (reload, second client, relay replay) therefore never arm
a second restore and never pull a probing engine back to `connecting`.

A failed restore attempt publishes no `engine_error`, whatever mode is active:
it is a background attempt and stays on `connecting` (see above). A manual
`engine_connect` is the operator's own action, so its failure is always
published.

The same supervisor also observes vMix adapter drops. vMix polling failures that
move the adapter to `error` are therefore auto-reconnected through the same
fresh-adapter path.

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

`EngineAdapterService` counts what the engine connection does since the bridge
started (`services/shared/connection-stats.ts`): connects, drops, recoveries,
failed attempts, the time of the last drop, how long the last and the longest
recovery took, and since when the engine is down.

- A **drop** is a connected engine that stops being connected without
  `disconnect()`. A manual disconnect and the shutdown disconnect count none.
- A **recovery** is a drop that ends in `connected` again, by the library's
  self-heal or by the supervisor. An outage the operator ends with a
  disconnect is over, not recovered.
- A **failed attempt** is an `openSession` that threw, manual or supervised.

`GET /engine/status` and the relay command `engine_get_status` return the
snapshot as `stats` next to `state`. Each drop logs one warn line
(`[Engine] Connection dropped (<type>, <transport>): <error>`), each recovery
one info line with its duration and the failed attempts it took. The counters
are not persisted and not published as events.
