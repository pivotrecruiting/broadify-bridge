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
adapter. The supervisor keeps the operator's desired config in memory while the
session is active and only reconnects when that desired config still exists and
shutdown has not begun.

State machine (adapter status as the supervisor sees it):
- `connected -> disconnected|error`: unsolicited drop. Bridge releases the old
  adapter first, creates a fresh adapter, then reconnects with exponential
  backoff.
- `connected -> connecting`: passive self-heal window. ATEM IP can recover
  inside the underlying library; Bridge waits `SELF_HEAL_GRACE_MS` (30 s).
- `connected -> connecting -> connected`: self-heal succeeded; Bridge clears
  reconnect metadata.
- `connected -> connecting` for more than 30 s: Bridge takes over, closes the
  old adapter, and enters the session reconnect loop.
- `disconnected -> disconnected`: ignored, so duplicate USB drop events do not
  arm duplicate retries.

Constants:
- Startup auto-connect delay: 3 s after `mode_activate` (studio/conference);
  there is no auto-connect at bridge start any more.
- Startup attempts: 5 total attempts, then quiet give-up.
- Session reconnect: 1 s base, exponential, capped at 30 s, with 20% jitter.
- Self-heal grace: 30 s.

Join semantics:
- Manual while manual connect with different config is in flight:
  `ALREADY_CONNECTING`.
- Manual while startup/auto connect with the same config is in flight: joins the
  in-flight attempt.
- Manual while startup/auto connect with a different config is in flight:
  cancels the auto attempt and starts the manual config.
- Manual disconnect cancels pending startup, self-heal, and reconnect timers.

`engine_status` includes additive `reconnect` metadata while retries are armed:
`attempt`, `nextRetryAt`, and optional `lastError`. Auto-reconnect failures stay
on `connecting` plus `reconnect.lastError`; they do not emit `engine_error`.

## Reported status while the supervisor recovers

What the bridge reports is not always what the adapter says. While the
supervisor owns the recovery, the engine is `connecting`: the bridge is working
on it and the operator has nothing to do.

- A background attempt (startup restore, session reconnect) that fails: the
  adapters report `error` before their connect rejects. The bridge reports
  `connecting` and puts the reason in `error` and `reconnect.lastError`.
- A session that came up and is lost (`disconnected` or `error` from the
  adapter): reported as `connecting` with the reason of the loss in `error`,
  then with `reconnect` once the first retry is scheduled. There is no
  `disconnected` between two attempts: the supervisor releases the adapter
  without resetting the state.
- Neither publishes `engine_error` nor broadcasts `engine.error`.

`error` as a status remains for what the operator has to act on: a manual
`engine_connect` that failed. `disconnected` remains for a manual disconnect
and for a startup restore that gave up.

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
pending, while any connect is in flight, or while the engine is not
`disconnected`. Repeated activations (reload, second client, relay replay)
therefore never arm a second restore.

A failed restore attempt publishes no `engine_error`, whatever mode is active:
it is a background attempt and stays on `connecting` (see above). A manual
`engine_connect` is the operator's own action, so its failure is always
published.

The same supervisor also observes vMix adapter drops. vMix polling failures that
move the adapter to `error` are therefore auto-reconnected through the same
fresh-adapter path.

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
