# Bitfocus Companion

The bridge talks to a Bitfocus Companion on the same network: it presses
Companion's buttons and reads them (text and colours) for the web app's
button picker. Companion sits beside the mixer as its own connection of the
list (ADR-0014); it never takes the mixer's slot.

Code: `apps/bridge/src/services/companion/`. Contract:
`packages/protocol/src/index.ts` (`CompanionStatusT`, `CompanionButtonT`,
`CompanionButtonsT`, `CompanionCapabilitiesT`, connection kind `companion`).

## Two ways into Companion

| Path | Used for | Companion default |
|---|---|---|
| HTTP remote control, `POST /api/location/<page>/<row>/<column>/press` on the admin port (8000) | pressing | on (`http_api_enabled`) |
| Satellite API, TCP 16622 | the connection (session), reading buttons | the API is always on; button subscriptions are **off** (`satellite_subscriptions_enabled`) |

So pressing works out of the box; reading buttons needs the operator to switch
on "Button Subscriptions API" in Companion (Settings → Protocols → Satellite;
Companion 5.1). The web app shows that
hint when `subscriptions` is `false`. A press does not need the Satellite
session.

Companion version: subscriptions exist from Satellite API 1.10 (Companion 4.3).
An older Companion connects (the session is up) but cannot list buttons
(`companion_subscriptions_disabled`); pressing works from Companion 3.0.

## The connection

`CompanionService` owns a `ConnectionSupervisor`: while the connection is
desired it keeps the Satellite session up without an end (1 s doubling to
30 s; a session that lasted 10 s starts the waits short again). The session
(`CompanionSatelliteSession`):

- connects within 3 s and waits up to 3 s for `BEGIN` (and `CAPS` from API
  1.10, which says whether subscriptions are allowed);
- sends `PING` every 2 s; a session that hears nothing for 6 s is lost;
- has no reconnect of its own: a loss goes to the supervisor;
- says `QUIT` when it is closed on purpose.

Persisted in `<userData>/companion/companion-connection.json`:
`{ host, http_port, satellite_port, desired, worked }`. `desired: false` is the
operator's disconnect (kept across restarts). `worked` says a session with this
target came up once: a failed manual set-up of such a target is retried in the
background (it is probably just off); one that never worked is not (it may be a
typo), and it is not connected at the next start either.

At the bridge's start a desired target is connected without a web app
(`restoreOnBoot`, quiet); at shutdown the session is closed and what is desired
stays.

## Reading buttons

`companion_list_buttons` subscribes one page at a time (`rows` × `columns`,
default 4 × 8 as Companion's default grid): `ADD-SUB SUBID=broadify-p-r-c
LOCATION=p/r/c TEXT=1 COLORS="hex"`, takes the first `SUB-STATE` of each,
then removes every subscription of the page. No images are asked for. A
location with no text on black is empty and not listed. The scan ends after
three empty pages in a row, at `max_pages` (default 10), or when its budget of
6 s runs out (`complete: false`). One scan at a time; a second caller gets the
running one.

## Commands

| Command | Payload (strict) | Answer `data` | Lane / replay |
|---|---|---|---|
| `companion_configure` | `{ host, http_port?=8000, satellite_port?=16622 }` | `CompanionStatusT` after the first attempt | `companion`, after state check |
| `companion_disconnect` | `{}` | `CompanionStatusT` | `companion`, after state check |
| `companion_get_status` | `{}` | `CompanionStatusT` | read-only |
| `companion_list_buttons` | `{ max_pages?=10 (1–99), rows?=4 (1–32), columns?=8 (1–32) }` | `CompanionButtonsT` | read-only |
| `companion_press` | `{ page (1–999), row (0–99), column (0–99) }` | `{ pressed: true }` | `companion.press`, never replayed |

`companion_configure` takes `host` as the operator types it: a bare host, or
the address Companion's launcher shows (`http://127.0.0.1:8000`), also
`host:port`, a path, or an IPv6 literal in brackets. The bridge keeps the host
only; a port in the address is the one of Companion's web interface and
replaces `http_port`. Only `http`/`https` count as a scheme; user info, spaces
or another scheme are refused (`companion_invalid_payload`). What the bridge
stores and reports is always an IP literal or a DNS name, never a URL.
All of them are in the fast class (relay 12 s, bridge 8 s).
`connection_set_desired` with `id: "companion"` switches the connection and
runs in the `companion` lane, not behind a mixer connect.

Error codes: `companion_not_configured`, `companion_unreachable`,
`companion_timeout`, `companion_http_disabled` (HTTP 403, or 404 from a
Companion before 3.0), `companion_no_button` (HTTP 204),
`companion_not_connected`, `companion_subscriptions_disabled`,
`companion_protocol_error`, `companion_invalid_payload`.

A Stream Deck key can bind `companion_press` like any relay command; the
bridge runs it itself.

## Capability

`get_status.capabilities.companion`: `{ version: 1 }`. Absent on older
bridges, which answer `companion_*` as unknown commands. `connects_on_start`
includes `companion`.

## Not checked
- Against a real Companion: the fake server in the tests answers as
  Companion 5.1.5's source does (`SatelliteApi.ts`, `HttpApi.ts`), and the line
  format is checked against Companion's own conformance cases.
- macOS asks for the Local Network permission before the bridge may reach
  another machine on the LAN; Companion on the same machine (`127.0.0.1`) does
  not need it.

## Tests
- `companion-satellite-codec.test.ts` (Companion's conformance cases)
- `companion-satellite-client.test.ts`, `companion-button-scanner.test.ts`
  (fake Companion over TCP, `companion-fake-server.test-helper.ts`)
- `companion-http-client.test.ts`, `companion-service.test.ts`,
  `companion-command-handler.test.ts` (handler, schemas, connection entry)
- `relay-command-policy.test.ts` (lanes, no replay of a press),
  `command-router.test.ts` (capability)
