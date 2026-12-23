# Task: Bitfocus Companion as a connection of the bridge (`feature/companion`)

## Raw request
The owner (2026-12-23): control an installed Bitfocus Companion on the same network from broadify, "read the macros
and trigger them". Stage 1 (press a Companion button by page/row/column, host entered by hand) and stage 2 (read the
buttons with label and colours for a picker, a persistent connection that comes back by itself) were approved with
"bau companion stufe 1+2". Stage 3 (a live mirror of a Companion page) is not part of this task.

## Context
- Customer / project: broadify bridge, web app follows in its own branch (`feature-companion`).
- Worktree / branch: `../broadify-bridge-worktrees/companion`, `feature/companion`.
- Base branch: `dev` (55233b86).
- Companion facts (source of Companion 5.1.5, MIT):
  - HTTP remote control is on by default: `POST /api/location/<page>/<row>/<column>/press` on the admin port (8000).
    `200 ok` pressed, `204` no control at that location, `403` HTTP API switched off.
  - Satellite API on TCP 16622, always on. Lines `NAME [OK|ERROR] KEY=VALUE …`, quoted values with `\` escapes.
    Server sends `BEGIN CompanionVersion=… ApiVersion=…` and, from API 1.10, `CAPS SUBSCRIPTIONS=0|1 …`. `PING x` is
    answered with `PONG x`.
  - Subscriptions (API 1.10, Companion 4.3) read any location without registering a surface:
    `ADD-SUB SUBID=… LOCATION=p/r/c TEXT=1 COLORS=hex` → `ADD-SUB OK SUBID=…` and `SUB-STATE SUBID=… TYPE=…
    PRESSED=… COLOR=#rrggbb TEXTCOLOR=#rrggbb TEXT=<base64>`; `REMOVE-SUB SUBID=…`. Off by default
    (`satellite_subscriptions_enabled`); then every `ADD-SUB` answers `ERROR MESSAGE="Subscriptions not enabled"`.
  - Default grid 4 rows × 8 columns (rows 0–3, columns 0–7). An empty location renders as empty text on black.

## Plan
1. **Protocol** (`packages/protocol`): connection kind `companion`, target `{ kind: "companion", host, http_port,
   satellite_port }`; `CompanionStatusT`, `CompanionButtonT`, `CompanionButtonsT`, `CompanionCapabilitiesT`.
   Rebuild `dist/index.d.ts`.
2. **Module** `apps/bridge/src/services/companion/`:
   - `companion-errors.ts`: stable codes (below).
   - `companion-schemas.ts`: strict relay payloads; host is a hostname or IP literal, never a URL.
   - `companion-satellite-codec.ts`: pure line buffer, parser and formatter (Companion's rules, tested).
   - `companion-http-client.ts`: the press with a 3 s timeout and mapped errors.
   - `companion-satellite-client.ts`: one session: connect (3 s), handshake (`BEGIN`, `CAPS` from 1.10), `PING`
     every 2 s and loss after 6 s without any line, `QUIT` on close; no reconnect of its own.
   - `companion-connection-store.ts`: `<userData>/companion/companion-connection.json`, atomic, `desired:false`
     marker, `worked` flag for "retry after a failed manual connect".
   - `companion-button-scanner.ts`: subscribes one page at a time (rows × columns), collects `SUB-STATE`, removes
     the subscriptions, stops after 3 empty pages in a row or at `max_pages`, within a time budget of 6 s.
   - `companion-service.ts`: owns a `ConnectionSupervisor` (never gives up, `stableAfterMs` 10 s), the persisted
     choice, restore on boot, shutdown, press, list, status.
   - `companion-connection.ts`: switchable registry entry (`connection_set_desired`).
   - `companion-command-handler.ts`: every `companion_*` command.
3. **Wiring**: register the entry; router delegation; `capabilities.companion = { version: 1 }`;
   `connects_on_start` gains `companion`; allowlist, policies (lane `companion`; `connection_set_desired` with id
   `companion` runs in that lane, not the engine lane), schemas; restore after `listen`, shutdown in `server.ts`.
4. **Docs**: `docs/bridge/features/companion.md`, connection list, relay protocol, userData table, ADR-0014 stage row.

### Contract (bridge ⇄ web app, snake_case)
| Command | Payload | Answer `data` |
|---|---|---|
| `companion_configure` | `{ host, http_port?=8000, satellite_port?=16622 }` | `CompanionStatusT` after the first attempt (manual connect) |
| `companion_disconnect` | `{}` | `CompanionStatusT` (operator disconnect, remembered) |
| `companion_get_status` | `{}` | `CompanionStatusT` |
| `companion_list_buttons` | `{ max_pages?=10 (1–99), rows?=4 (1–32), columns?=8 (1–32) }` | `CompanionButtonsT` |
| `companion_press` | `{ page (1–999), row (0–99), column (0–99) }` | `{ pressed: true }` |

`CompanionStatusT = { configured, host, http_port, satellite_port, desired, phase, companion_version, api_version,
subscriptions (true|false|null), last_error }`. `CompanionButtonT = { page, row, column, type
("button"|"pageup"|"pagedown"|"pagenum"), text, color, text_color }`; only non-empty locations are listed.
`CompanionButtonsT = { buttons, rows, columns, pages_scanned, complete, at }`.

Error codes: `companion_not_configured`, `companion_unreachable`, `companion_timeout`, `companion_http_disabled`,
`companion_no_button`, `companion_not_connected`, `companion_subscriptions_disabled`, `companion_protocol_error`,
`companion_invalid_payload`.

The connection list gains `{ id: "companion", kind: "companion" }`; it is switched with `connection_set_desired`.
Pressing works over HTTP whatever the Satellite session does; reading needs the session and subscriptions.

## Acceptance criteria
1. Codec: parses and formats lines like Companion (quotes, escapes, flags, `=` inside values, CRLF, overflow).
2. Satellite client against a fake Companion TCP server: handshake with and without `CAPS`; PING keeps it up; a
   silent or closed server is reported as lost; `QUIT` on close.
3. Scanner against the fake server: lists the non-empty buttons with decoded text and colours, removes its
   subscriptions, stops after 3 empty pages, reports `companion_subscriptions_disabled` when Companion refuses.
4. Press against a fake HTTP server: 200 → pressed, 204 → `companion_no_button`, 403 → `companion_http_disabled`,
   refused/timeout → `companion_unreachable`/`companion_timeout`; the path is built only from validated integers.
5. Service: configure persists and connects; a target that never worked is not retried after a failed manual
   connect, one that worked is; disconnect is remembered; restore on boot connects a desired choice; a lost session
   is reconnected by the supervisor.
6. Router/policy: every new command has an allowlist entry, a policy and a strict schema (tests enforce it);
   `get_status` advertises `capabilities.companion` and `connects_on_start` includes `companion`;
   `connection_set_desired` for `companion` uses the `companion` lane.
7. `npm run lint`, `npm run build:protocol`, the touched tests and `npm run test:jest` pass.

## Review
- Round: 1/3
- Verdict: PASS (own review of the whole diff)
- Must-fix (open): none
- Notes (non-blocking):
  - A page whose subscriptions answer slower than 1.5 s ends the scan with `complete: false`; the web app can
    read again.
  - An empty location is "no text on black"; a button with only an image and a black background counts as empty
    (no images are requested). Such a button can still be pressed by entering its location.
  - `subscriptions` in the status is the last one Companion reported, also after a disconnect.
- Handoff to human (if any): the test against a real Companion needs a time window from the owner.

## Verification
- [x] Tests pass: Companion tests 6 suites / 82 tests; full `npm run test:jest` 276 suites / 4048 tests
- [x] Lint / type-check pass: `npm run lint` clean, `npm run build:protocol` and `npm run build:bridge` pass
      (`tsc -p apps/bridge/tsconfig.json` still shows the errors in unrelated test files that are on `dev`; none in
      the touched files)
- [ ] Browser-verified (if UI-affecting) — not applicable on the bridge alone
- [ ] Against a real Companion — only in a time window the owner sets
