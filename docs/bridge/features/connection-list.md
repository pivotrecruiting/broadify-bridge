# Connection list

The bridge owns its connections (ADR-0014). The connection list is where that
shows: one entry per connection, with what it should be and what it is.

Code: `apps/bridge/src/services/connections/` (`connection-supervisor.ts`,
`connection-registry.ts`, `bridge-connections.ts`). Contract:
`packages/protocol/src/index.ts` (`ConnectionStateT` and neighbours).

## Entries

| id | kind | Since |
|---|---|---|
| `engine` | `engine` | stage 3 |
| `graphics_output` | `graphics_output` | stage 5 |

The program source follows. One connection per kind today, with the kind as
its id; the list and the state are built for several.

The graphics output is desired while an output on a device is up, is being
brought back, or waits for its device; a stub output and "nothing configured"
are `off`. Its entry is read-only: `connection_set_desired` answers
`connection_not_switchable`, because the output is configured and reset with
`graphics_configure_outputs`, which validates ports and formats.

## State of one connection

| Field | Meaning |
|---|---|
| `desired` | The bridge should keep it connected. Set by a connect, cleared by a disconnect of the operator; survives a bridge restart. |
| `phase` | `connected`, `connecting` (an attempt is under way), `waiting` (desired, not connected, next attempt at `next_attempt_at`), `off` (not desired). |
| `since` | When the phase began. |
| `target` | What it connects to, for display. For a connection that is off: the operator's last choice. Null when nothing was ever set up. |
| `attempt` | Failed attempts since it last worked; 0 while connected. |
| `next_attempt_at` | Set in `waiting`, else null. |
| `last_error` | Why it is not connected or why the last attempt failed: `code` (if the kind has one), `message`, `at`. Null while connected. |
| `stats` | Counters since the bridge started: connects, drops, recoveries, failed attempts, last and longest recovery. |

An error is not a phase. A connection that is `off` with `last_error` is one
whose connect the operator asked for and that failed to a target the bridge
does not retry.

## Event `connections_status`

Published whenever a connection changes: `{ connections, at, reason }`, always
the whole list. Several changes in one turn of the event loop become one event.
While a connection waits, one event per attempt carries the new
`next_attempt_at` (at most every second at first, every 30 s later).

After `bridge_auth_ok` the bridge publishes `connections_status_snapshot`
with the other resync snapshots (`{ reason, snapshot, at }`).

## In `get_status`

`get_status.data.connections_status` carries the same payload as the event
(`{ connections, at }`) as it is in memory (no disk read); `at` lets a reader
tell which of a poll answer and an event is newer. The web app polls `get_status` every few seconds for its bridge link, so
the connection state is right there within one poll even when a
`connections_status` event did not arrive. The bridge reads what the
connections keep on disk once at its start, so the target of a connection that
is off is there from the first poll on.

## Commands

| Command | Payload | Answer |
|---|---|---|
| `connections_get` | none | `{ connections, at }`, after every connection read what it keeps on disk |
| `connection_set_desired` | `{ id, desired }` (strict) | `{ connection }`: the state after the change |

`connection_set_desired`:
- `desired: true` connects the connection's persisted target and keeps it
  connected. It answers once the connection is desired, not once it is
  connected: an engine that is off right now goes to `waiting`, and the
  command still succeeds. Already desired: nothing happens.
- `desired: false` is a disconnect of the operator: the session is closed and
  the bridge does not restore it until it is turned on again.
- Errors: `connection_unknown` (no such id), `connection_not_configured`
  (turned on without a target), `connection_not_switchable` (the graphics
  output).

The commands that carry a target stay what they are (`engine_connect`,
`engine_disconnect`): they set and clear `desired` as well.

## Capability

`get_status.capabilities.connections`: `{ state_model: 1, connects_on_start }`.
Absent on older bridges; a web app then reads the older engine status.
`connects_on_start` lists the kinds whose desired connections the bridge
connects at its own start, without `mode_activate`: `["engine",
"graphics_output"]`. A kind that is missing there is restored only on
`mode_activate`.

## Tests
- `services/connections/connection-supervisor.test.ts`
- `services/connections/connection-registry.test.ts`
- `services/engine/engine-connection.test.ts`
- `services/graphics/graphics-output-connection.test.ts`,
  `graphics-output-supervisor.test.ts`, `graphics-manager.test.ts`
- `services/engine-adapter.test.ts`
- `services/command-router.test.ts` (`connections_get`, `connection_set_desired`, capability)
- `services/relay-client.test.ts` (resync snapshot)
