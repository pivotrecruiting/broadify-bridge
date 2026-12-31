# Connection list

As of 2026-12-31 (checked against code, bridge v0.27.3-rc.36 / relay main ed40a09 / web app dev 40fbb586)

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
| `program_source` | `program_source` | stage 5 |
| `meeting_camera` | `meeting_camera` | stage 8 |
| `virtual_camera` | `virtual_camera` | stage 9 |
| `companion` | `companion` | Companion (`docs/bridge/features/companion.md`) |

One connection per kind today, with the kind as its id; the list and the
state are built for several.

The graphics output is desired while an output on a device is up, is being
brought back, or waits for its device; a stub output and "nothing configured"
are `off`. Its entry is read-only: `connection_set_desired` answers
`connection_not_switchable`, because the output is configured and reset with
`graphics_configure_outputs`, which validates ports and formats.

The program source (live program preview) is desired from the moment the
operator selects it until they clear it. Its entry is read-only too
(`connection_not_switchable`): it is selected with `pgm_source_select` and
cleared with `pgm_source_clear`, and clearing forgets it. `connected` means
the helper runs with this source selected; whether the source delivers a
picture is in the PGM status (`signal`), not in the phase. `waiting` means the
helper is being started again or the source's device is not listed.

The meeting camera is desired from a successful `meeting_camera_start`,
`meeting_camera_open_set` or `meeting_camera_select` until
`meeting_camera_stop` or a stop of the engine by the operator. Its entry is
read-only (`connection_not_switchable`): those commands also name the device.
Unlike the other kinds it is not held by a `ConnectionSupervisor`: the
meeting helper manager keeps owning the helper and the camera, and
`MeetingCameraConnectionTracker` turns what the manager knows into the list's
vocabulary (no timer, no call to the helper):

| Phase | When |
|---|---|
| `connected` | the helper runs and its status reports the camera as running and not stalled |
| `connecting` | the helper starts or restarts; its status is not read yet; the helper reopens a camera that hangs (`last_error.code: camera_stalled`); an open is under way |
| `waiting` | the helper crashed and its restart is scheduled (`helper_crashed`; three quick attempts, then one a minute without an end); or the helper runs again and the camera could not be opened yet (`camera_not_running`; tried again after 2 s doubling to 30 s) |
| `off` | no camera is wanted |

`attempt` counts the failed helper restarts, or the failed attempts to open
the camera in a running helper. The target carries what the operator's
command named (`stable_key`, `camera_index`). Whether the camera delivers a
picture at this moment is in the meeting status (`camera_stalled`, the
continuity counters), which stays the source for the meeting UI; the list
entry is the same fact for the place that shows all connections.

The session survives a bridge restart: what the manager replays into a helper
(start options, the last camera calls, the merged keyer configuration, whether
the virtual camera ran) is written to `<userData>/meeting/meeting-session.json`
while an engine session runs. At its start the bridge brings a session back
that had a camera on air, without a web app; a helper that does not start is
tried again like after a crash. A stop by the operator removes the file, the
bridge's own shutdown keeps it. An engine that ran without a camera is not
started. Screen sharing and recording are never restored.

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
  output, the program source).

The commands that carry a target stay what they are (`engine_connect`,
`engine_disconnect`): they set and clear `desired` as well.

### The virtual camera

The virtual camera ("Broadify Camera", what Teams or Zoom read) is desired
from the moment it is armed: by the engine start, which arms it in the
background, or by `meeting_output_configure` (target `virtual_camera`, action
`start`), until `stop` or a stop of the engine by the operator. It comes back
with the helper after a crash and with the bridge after a restart, like the
camera (the session on disk carries it). Its entry is read-only
(`connection_not_switchable`): `meeting_output_configure` also carries the
helper's guidance when the system does not offer the camera yet.
`MeetingVirtualCameraConnectionTracker` turns what the manager knows into the
list's vocabulary; the status of the virtual camera comes with every status
read of the running helper (macOS: the camera extension, `running` with
`code` and `message`; Windows: the helper's own camera, `active`,
`supported`, `last_error`):

| Phase | When |
|---|---|
| `connected` | it is armed, the helper runs and the status says the system offers it |
| `connecting` | the helper starts or restarts; its status is not read yet; or it is armed and the system does not offer it (`last_error` carries the helper's code, for example `user_activation_required`, and its text). Nothing tries on a timer in that case: the operator's step or the next start ends it |
| `waiting` | the helper crashed and its restart is scheduled (`last_error.code: helper_crashed`, `next_attempt_at`) |
| `off` | it is not armed |

`connected` does not say that a program reads the camera; that is
`engine.vcam_clients` of the meeting status. An arm in the background that
fails leaves the entry `off` (the failure is published as a meeting error
event, as before).

Both entries of the meeting helper (camera, virtual camera) share
`DerivedConnectionTracker` (`services/connections/`): the times, the kept
error, the counters and the change detection of a list entry whose owner is
not a `ConnectionSupervisor`.

### Companion

The Satellite session with a Bitfocus Companion on the network
(`services/companion/`). Desired from `companion_configure` until the operator
disconnects (`companion_disconnect` or `connection_set_desired`), which is
remembered across restarts. Switchable like the mixer; `connection_set_desired`
for it runs in the `companion` lane. Target: `{ kind: "companion", host,
http_port, satellite_port }`. Pressing a Companion button goes over HTTP and
does not depend on this connection.

## Capability

`get_status.capabilities.connections`: `{ state_model: 1, connects_on_start }`.
Absent on older bridges; a web app then reads the older engine status.
`connects_on_start` lists the kinds whose desired connections the bridge
connects at its own start, without `mode_activate`: `["engine",
"graphics_output", "program_source", "meeting_camera", "virtual_camera",
"companion"]`. A kind that is missing there is
restored only on `mode_activate` (the program source never was: an older
bridge selects it once at its start and does not keep trying).

## Tests
- `services/connections/connection-supervisor.test.ts`
- `services/connections/connection-registry.test.ts`
- `services/engine/engine-connection.test.ts`
- `services/graphics/graphics-output-connection.test.ts`,
  `graphics-output-supervisor.test.ts`, `graphics-manager.test.ts`
- `services/pgm/program-source-connection.test.ts`, `pgm-helper-manager.test.ts`
- `services/meeting/meeting-camera-connection.test.ts`,
  `meeting-helper-manager.session.test.ts`, `meeting-session-store.test.ts`
- `services/engine-adapter.test.ts`
- `services/command-router.test.ts` (`connections_get`, `connection_set_desired`, capability)
- `services/relay-client.test.ts` (resync snapshot)
- `services/companion/companion-service.test.ts`, `companion-command-handler.test.ts` (Companion entry)
