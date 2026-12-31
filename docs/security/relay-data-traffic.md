# Relay Data Traffic Documentation (WebApp -> Relay -> Bridge)

Status: 2026-12-31 (checked against code, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Scope
This document describes the data traffic that flows between the WebApp, the Relay server, and the Bridge: which data is sent, where it is processed and stored, and how sensitive it is.

The message formats below are a summary. The protocol itself is maintained in `docs/bridge/features/relay-protocol.md` and `docs/integration/flows/relay-flow.md`; when they differ from this file, the code and those two documents win.

## Sources (code of record)
WebApp (Next.js, repo: broadify-webapp):
- app/api/bridges/[bridgeId]/command/route.ts
- app/api/bridges/pair/route.ts
- lib/bridge-commands.ts
- lib/bridge-command-timeouts.ts
- stores/graphics-store.bridge.ts
- services/server/relay-caller-assertion.ts

Relay server (repo: broadify-relay):
- src/index.ts
  - JWKS: `/.well-known/jwks.json`
- src/command-timeouts.ts

Bridge (repo: broadify-bridge):
- apps/bridge/src/services/relay-client.ts
- apps/bridge/src/services/relay-command-allowlist.ts
- apps/bridge/src/services/relay-command-policy.ts
- apps/bridge/src/services/relay-command-security.ts
- apps/bridge/src/services/relay-command-schemas.ts
- apps/bridge/src/services/command-router.ts
- apps/bridge/src/services/graphics/graphics-manager.ts
- apps/bridge/src/services/graphics/graphics-schemas.ts
- apps/bridge/src/services/graphics/template-sanitizer.ts
- apps/bridge/src/server.ts

## Components
- WebApp: Next.js app that sends commands to the Relay via API routes and subscribes to bridge status over a Relay WebSocket.
- Relay server: Fastify HTTP endpoint + WebSocket broker for bridge connections. Stores pending commands and bridge sessions in Supabase.
- Bridge: Local service that connects outbound to the Relay and executes commands.

## Transport flow (end-to-end)
```mermaid
sequenceDiagram
  participant WebApp as WebApp (Next.js)
  participant Api as Next.js API
  participant Relay as Relay Server
  participant Bridge as Bridge (RelayClient)
  participant Router as CommandRouter

  WebApp->>Api: POST /api/bridges/[bridgeId]/command
  Api->>Relay: POST /relay/command { bridgeId, orgId, command, payload, callerAuth }
  Relay->>Bridge: WS message { type: "command", requestId, sequence, command, payload, meta, signature }
  Bridge-->>Relay: WS message { type: "command_received", requestId }
  Bridge->>Router: handleCommand(command, payload)
  Router-->>Bridge: result { success, data|error }
  Bridge-->>Relay: WS message { type: "command_result", requestId, success, data|error }
  Relay-->>Api: HTTP 200 { success, data|error }
  Api-->>WebApp: HTTP 200 { success, data|error }
```

Pairing flow:
```mermaid
sequenceDiagram
  participant WebApp as WebApp (Next.js)
  participant Api as Next.js API
  participant Relay as Relay Server
  participant Bridge as Bridge (RelayClient)
  participant Router as CommandRouter

  WebApp->>Api: POST /api/bridges/pair { bridgeId, pairingCode }
  Api->>Relay: POST /relay/command { bridgeId, orgId, command: "bridge_pair_validate", payload: { pairingCode } }
  Relay->>Bridge: WS command bridge_pair_validate
  Bridge->>Router: handleCommand
  Router-->>Bridge: { success, data|error }
  Bridge-->>Relay: command_result
  Relay-->>Api: HTTP 200 { success, data|error }
  Api-->>WebApp: HTTP 200 { success, data|error }
```

## Message formats
### WebApp -> Next.js API
`POST /api/bridges/[bridgeId]/command`
```json
{ "command": "string", "payload": {} }
```

`POST /api/bridges/pair`
```json
{ "bridgeId": "uuid", "pairingCode": "string", "displayName": "string?" }
```

### Next.js API -> Relay (HTTP)
`POST /relay/command`
```json
{
  "bridgeId": "string",
  "orgId": "string",
  "command": "string",
  "payload": {},
  "callerAuth": {
    "claims": {
      "iss": "broadify-webapp",
      "sub": "user:<uuid>",
      "actor_user_id": "uuid",
      "org_id": "uuid",
      "role": "owner|admin|member|viewer",
      "bridge_id": "uuid",
      "command": "string",
      "payload_hash": "base64url",
      "iat": 1712345678,
      "exp": 1712345708,
      "jti": "uuid",
      "kid": "string"
    },
    "signature": "base64url"
  }
}
```

### Bridge <-> Relay (WebSocket)
```json
{
  "type": "bridge_hello",
  "bridgeId": "string",
  "protocolVersion": 2,
  "sessionId": "string",
  "lastProcessedSequence": 0,
  "version": "string?",
  "bridgeName": "string?",
  "auth": { "bridgeKeyId": "string", "algorithm": "ed25519" }
}
```
```json
{
  "type": "bridge_auth_challenge",
  "bridgeId": "string",
  "challengeId": "uuid",
  "nonce": "uuid",
  "iat": 1712345678,
  "exp": 1712345693,
  "bridgeKeyId": "string",
  "algorithm": "ed25519"
}
```
```json
{
  "type": "bridge_auth_response",
  "bridgeId": "string",
  "challengeId": "uuid",
  "bridgeKeyId": "string",
  "algorithm": "ed25519",
  "signature": "base64url"
}
```
```json
{ "type": "bridge_auth_ok", "bridgeId": "string" }
```
```json
{ "type": "bridge_auth_error", "bridgeId": "string?", "error": "string" }
```
```json
{
  "type": "command",
  "requestId": "uuid",
  "sequence": 1,
  "command": "string",
  "payload": {},
  "meta": {
    "bridgeId": "uuid",
    "orgId": "uuid",
    "scope": ["command:<name>"],
    "iat": 1712345678,
    "exp": 1712345708,
    "jti": "uuid",
    "kid": "string"
  },
  "signature": "base64url"
}
```
```json
{ "type": "command_result", "requestId": "uuid", "success": true, "data": {} }
```
```json
{ "type": "command_result", "requestId": "uuid", "success": false, "error": "string", "code": "string?" }
```

Further Bridge -> Relay messages (types in `apps/bridge/src/services/relay-client.ts`):
- `command_received`, `command_queued`, `command_started`: delivery and queue progress of a command (request id, sequence, concurrency key; no payload).
- `operation_accepted`, `operation_result`: long-running commands; `operation_result` carries `data` or `error` and `code`.
- `bridge_event`: status events (`event`, `data`, `timestamp`) that the Relay forwards to subscribed browsers.
- `ci_call_start`, `ci_call_end`, `ci_upload_request`, `ci_upload_complete` and the answer `ci_result` (Conversation Intelligence control messages) are defined in the Bridge client. Relay main ed40a09 contains no handler for them.

### Browser <-> Relay (WebSocket, status channel)
```json
{ "type": "webapp_subscribe", "bridgeId": "uuid", "accessToken": "supabase access token" }
```
```json
{ "type": "webapp_subscribed", "bridgeId": "uuid", "success": true, "error": "string?" }
```
After a successful subscription the browser receives `bridge_event` messages of that bridge. The Supabase access token of the user is sent to the Relay in this message.

## Command catalog
The authoritative list is the Bridge allowlist (`apps/bridge/src/services/relay-command-allowlist.ts`) together with the policy table (`relay-command-policy.ts`). It holds 101 commands:

| Group | Count |
| --- | --- |
| `meeting_*` | 44 |
| `pgm_*` | 11 |
| `graphics_*` | 9 |
| `engine_*` | 8 |
| `canon_*` | 7 |
| `streamdeck_*` | 6 |
| `companion_*` | 5 |
| `power_*` | 5 |
| `bridge_pair_validate`, `get_status`, `list_outputs`, `mode_*`, `connection_set_desired`, `connections_*` | 6 |

Only the payloads that matter for data protection are described below.

Note: `lib/bridge-commands.ts` in the WebApp still contains a legacy `configure_outputs` helper that is not on the Bridge allowlist.

## Payload details (high-signal)
### graphics_send
The WebApp builds and sends a full rendering bundle:
- bundle.manifest (render config)
- bundle.html (template markup)
- bundle.css (template styles)
- bundle.schema / defaults (data schema)
- bundle.assets (asset metadata)
- values (dynamic content, can contain PII)

This is full content payload and not just metadata.

### engine_connect
The payload is `{ type, ip, port }` or, for USB transport (ATEM only), `{ type, transport }`. `type` is one of `atem`, `tricaster`, `vmix`, `rodecaster`. IP and port are network-relevant data (can be used for lateral movement if not controlled).

### list_outputs
Returns device and port metadata (names, ids, formats, roles).

## Command processing on the Bridge
Source: apps/bridge/src/services/command-router.ts

- get_status: returns version, runtime state, outputsConfigured, engine state.
- bridge_pair_validate: validates pairing code and expiry. Returns bridgeId/bridgeName on success.
- list_outputs: returns devices/ports from device cache. Only `refresh: true`
  starts output-module discovery; an omitted or false flag is cache-only.
- engine_*: connects/disconnects and fetches macro/status data.
- graphics_*: validated and executed by GraphicsManager (Zod schemas + sanitization).

## Data categories and sensitivity
Identifiers:
- bridgeId (UUID)
- orgId (server-side only, WebApp)
- requestId (relay internal)
- actor_user_id and role (caller assertion, WebApp -> Relay)

Secrets:
- pairingCode (short-lived, sent over the Relay to the Bridge during validation)
- Supabase access token of the user (`webapp_subscribe`, Browser -> Relay)
- TURN credentials for the WebRTC program stream (issued by the WebApp, short-lived; part of the `pgm_webrtc_offer` payload)

Content payloads:
- HTML/CSS templates (graphics_send)
- values (dynamic content; can contain PII)
- meeting media commands (`meeting_media_*`)

Network data:
- engine_connect ip/port
- hosts and URLs of switchable power sockets (`power_socket_save`)

Device data:
- device ids, display names, port formats and roles
- Stream Deck key mapping

Operational data:
- status, engine macros, outputsConfigured, version
- meeting and camera control data, recording control

Camera pictures, program video and audio do not travel through the Relay; only the signalling does.

## Storage in the Relay
The Relay does not only transport data:
- Pending commands are persisted with the complete signed message, including the payload, in the Supabase table `relay_pending_commands` (default backend `supabase`; `broadify-relay/src/index.ts`, `toDurablePendingRecord`). A pg_cron job deletes rows older than one hour every 15 minutes (`broadify-webapp/supabase/migrations/20261027090000_relay_pending_commands_table_cleanup.sql`).
- Bridge sessions are kept in `relay_bridge_sessions` (which bridge is connected to which machine).

## Logging behavior (data exposure)
WebApp:
- bridge-commands.ts logs summaries only (no payload dumps).
- Debug logging is optional (`NEXT_PUBLIC_BRIDGE_DEBUG=true`) and reduced to summaries.

Relay:
- Logs contain no payloads, only message types.

Bridge:
- relay-client logs command name + requestId only (no payload dumps).
- The /logs endpoint is protected (loopback or token).

## Validation and sanitization points
- WebApp API: validates only that command is a string; does not validate payload structure. The route maps each command to a permission (`bridges:command`, or `bridges:view_program` for watching the program picture) and rejects callers without it.
- Relay: verifies WebApp caller assertion (signature + TTL + replay + payload hash), then signs Relay->Bridge commands (Ed25519) and forwards payload as-is. The `role` claim is only type-checked.
- Relay: enforces org↔bridge binding (Supabase `organization_bridges`).
- Bridge:
  - Graphics payloads validated by Zod schemas and template sanitization.
  - Most non-graphics commands are validated with Zod (`relay-command-schemas.ts`). Exceptions: `streamdeck_set_page`, `streamdeck_press` and the `power_socket_*` commands read their payload fields by hand in `command-router.ts`.
  - Signature/scope/TTL/replay validation for relay commands (`relay-command-security.ts`).
  - Public key source: `BRIDGE_RELAY_SIGNING_PUBLIC_KEY` (key id `BRIDGE_RELAY_SIGNING_KID`) or `BRIDGE_RELAY_JWKS_URL`; fallbacks `RELAY_SIGNING_PUBLIC_KEY`, `RELAY_SIGNING_KID`, `RELAY_JWKS_URL`.

## Security observations relevant to data traffic
- The Relay transports full payloads and responses and stores pending commands including payload (see "Storage in the Relay"). Content stays sensitive.
- Pairing is a separate command and does not gate other commands.
- The caller assertion on `POST /relay/command` is required by default in production (`NODE_ENV=production` and `RELAY_REQUIRE_CALLER_ASSERTION` not `false`).
- The Relay verifies `bridge_hello` via challenge-response for enrolled bridges (bridge keypair / enrollment public key). Enforcing it for all bridges needs `RELAY_REQUIRE_BRIDGE_HELLO_AUTH=true`; the default is off.
- Unpaired bridges can connect in a `pairing-only` bootstrap mode (only `bridge_pair_validate`), so first pairing still works with `RELAY_REQUIRE_BRIDGE_HELLO_AUTH=true`.

## Payload limits and timeouts
- Bridge HTTP bodyLimit: 2 MB
- Bridge WS maxPayload: 2 MB
- Bridge Relay inbound WS message drop: 2 MB
- Relay HTTP bodyLimit: 2 MB
- Relay WS maxPayload: 2 MB
- Relay: 5 s for the Bridge to acknowledge a command (`command_received`), 12 s relay budget for fast commands (`broadify-relay/src/command-timeouts.ts`)
- WebApp: at least 20 s per API call; relay budget 22 s for fast commands, 43 s for `engine_connect`, 35 s for graphics commands (`broadify-webapp/lib/bridge-command-timeouts.ts`)
