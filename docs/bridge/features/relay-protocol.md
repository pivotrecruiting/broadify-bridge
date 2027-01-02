# Bridge Feature – Relay‑Protokoll

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Zweck
Beschreibt das Relay‑Protokoll (Message‑Typen, Command‑Envelope, Resultate, Reconnect‑Strategie).

## Komponenten
- Relay Client: `apps/bridge/src/services/relay-client.ts`
- Command Router: `apps/bridge/src/services/command-router.ts`

## Message‑Typen
### bridge_hello
Wird direkt nach Verbindungsaufbau gesendet.
```json
{
  "type": "bridge_hello",
  "bridgeId": "<id>",
  "protocolVersion": 2,
  "sessionId": "<session-id>",
  "lastProcessedSequence": 41,
  "version": "<semver>",
  "bridgeName": "<optional>",
  "auth": { "bridgeKeyId": "<key-id>", "algorithm": "ed25519" }
}
```
`lastProcessedSequence` ist die höchste `sequence`, die die Bridge bisher verarbeitet hat.

### bridge_auth_challenge / bridge_auth_response
Relay authentisiert enrolled Bridges nach `bridge_hello` per Challenge‑Response.

Relay -> Bridge:
```json
{
  "type": "bridge_auth_challenge",
  "bridgeId": "<id>",
  "challengeId": "<uuid>",
  "nonce": "<uuid>",
  "iat": 1712345678,
  "exp": 1712345693,
  "bridgeKeyId": "<key-id>",
  "algorithm": "ed25519"
}
```

Bridge -> Relay:
```json
{
  "type": "bridge_auth_response",
  "bridgeId": "<id>",
  "challengeId": "<uuid>",
  "bridgeKeyId": "<key-id>",
  "algorithm": "ed25519",
  "signature": "<base64url>"
}
```

Relay -> Bridge (Ergebnis):
```json
{ "type": "bridge_auth_ok", "bridgeId": "<id>" }
```
oder
```json
{ "type": "bridge_auth_error", "bridgeId": "<id>", "error": "string" }
```

### command
Command‑Envelope vom Relay an die Bridge.
```json
{
  "type": "command",
  "requestId": "<uuid>",
  "sequence": 42,
  "command": "graphics_send",
  "payload": { ... },
  "meta": {
    "bridgeId": "<uuid>",
    "orgId": "<uuid>",
    "scope": ["command:graphics_send"],
    "iat": 1712345678,
    "exp": 1712345708,
    "jti": "<uuid>",
    "kid": "<key-id>",
    "sentAtMs": 1712345678123,
    "deliverWithinMs": 5000,
    "startWithinMs": 10000
  },
  "signature": "<base64url>"
}
```

#### Fristen: ein gemeldeter Timeout heisst "nicht ausgefuehrt"
`sentAtMs`, `deliverWithinMs` und `startWithinMs` schickt der Relay seit Januar
2027 mit. Sie sind Teil der signierten `meta`; aeltere Bridges ignorieren sie,
und ohne sie gilt keine Frist.

- **Zustellung:** War ein Command laenger unterwegs als `deliverWithinMs`
  (abzueglich 500 ms fuer den Rueckweg), fuehrt die Bridge ihn nicht aus. Der
  Relay hat dann schon `delivery_timeout` gemeldet.
- **Warteschlange:** Kommt ein synchroner Command erst nach `startWithinMs` an
  die Reihe, wird er ebenfalls verworfen (`queue_timeout` im Relay). Lesende
  Commands und async-Commands sind ausgenommen.
- Antwort in beiden Faellen: `command_result` mit `success: false`,
  `code: "command_too_late"`.
- Ob ein Command verspaetet ist, misst die Bridge ohne ihre eigene Uhrzeit
  (`relay-delivery-clock.ts`): Die Pings des Relay tragen dessen Zeit in ms.
  Die schnellste Nachricht der letzten 10 Minuten ist der Massstab, was
  laenger braucht, ist verspaetet. Eine falsch gestellte Uhr aendert daran
  nichts.

Ein `execution_timeout` ist davon nicht erfasst: Der Command laeuft dann noch.

### command_received
Die Bridge sendet `command_received` erst, nachdem Signatur, TTL/JTI und
Allowlist-Pruefung bestanden sind und der Command zur Ausfuehrung angenommen
wurde. Unbekannte oder nicht signierte Commands erhalten kein Ack, sondern ein
fachliches `command_result` mit Fehler.

Pruefreihenfolge in `verifySignedRelayCommand`: Metadaten → `bridgeId` → Scope
→ Zeitfenster (`iat`/`exp` ± 60 s Skew) → Signatur → Anti-Replay (`jti`). Der
`jti`-Check laeuft damit nur auf authentifizierter Eingabe; ein beobachteter
`jti` kann keinen legitimen Command blockieren.

- Ein `jti` wird fuer das gesamte Akzeptanzfenster gemerkt (`exp` + 60 s),
  nicht nur bis `exp`.
- Liefert der Relay denselben signierten Command erneut zu (Ack verloren,
  identische `requestId`/`jti`/Signatur), antwortet die Bridge aus dem
  Ergebnis-Cache bzw. mit dem noch laufenden Ergebnis: erneut
  `command_received`, dann das gecachte `command_result`. Der Command wird
  nicht erneut ausgefuehrt. Voraussetzung ist eine gueltige Signatur und eine
  der Bridge bekannte `requestId` mit gleichem Command/Payload-Hash; andernfalls
  `command_result` mit `error: "Replay detected"`.

```json
{
  "type": "command_received",
  "requestId": "<uuid>",
  "bridgeId": "<id>",
  "sequence": 42
}
```

#### bridge_pair_validate
Validiert einen Pairing‑Code gegen die Bridge‑Context‑Daten (Code + Ablaufzeit).
```json
{
  "type": "command",
  "requestId": "<uuid>",
  "command": "bridge_pair_validate",
  "payload": { "pairingCode": "ABCD1234" },
  "meta": {
    "bridgeId": "<uuid>",
    "orgId": "<uuid>",
    "scope": ["command:bridge_pair_validate"],
    "iat": 1712345678,
    "exp": 1712345708,
    "jti": "<uuid>",
    "kid": "<key-id>"
  },
  "signature": "<base64url>"
}
```

Antwort (success):
```json
{
  "type": "command_result",
  "requestId": "<uuid>",
  "success": true,
  "data": {
    "bridgeId": "<id>",
    "bridgeName": "<name|null>",
    "relayEnrollment": {
      "keyId": "<key-id>",
      "algorithm": "ed25519",
      "publicKeyPem": "-----BEGIN PUBLIC KEY-----..."
    }
  }
}
```

#### get_status
Antwortdaten enthalten neben Laufzeit, Engine und Graphics-Status auch die
lokale Plattform und Output-Fähigkeiten:

```json
{
  "running": true,
  "version": "0.27.1",
  "platform": "darwin",
  "outputCapabilities": { "decklink": true }
}
```

`outputCapabilities.decklink` ist nur auf macOS `true`; Windows/Linux können
damit "keine DeckLink-Outputs" von "DeckLink nicht unterstützt" unterscheiden.

`data.capabilities` ist additiv: `canonXC`, `live_program`, `meeting` und
`mode_activation: true` (Bridge unterstützt `mode_activate`; fehlt auf älteren
Bridges). Aktuelle Bridges stellen Studio-Zustand seit ADR-0014 ebenfalls beim
eigenen Start wieder her; welche Verbindungen das sind, nennt
`capabilities.connections.connects_on_start` (`docs/bridge/features/connection-list.md`).

`capabilities.meeting` (`MeetingCapabilitiesT`, fehlt auf älteren Bridges):
`program_portrait` – `meeting_engine_start` akzeptiert eine Hochformat-Leinwand
(`height > width`, z. B. 1080×1920). `true` auf macOS, `false` auf Windows, bis
der Pfad dort am Gerät geprüft ist. Fehlercodes und `program_format`:
`docs/bridge/features/meeting-status-contract.md`, Entscheidung: ADR-0007.
`layer_canvas` – `graphics_send` wertet das optionale `canvas { width, height }`
aus (Größe der Ebenen-Box, siehe `docs/bridge/features/graphics-commands.md`).
`true` auf allen Plattformen und unabhängig von `program_portrait`; ohne das
Flag ist die Box immer 1920×1080.
`program_formats` (optional) – größte Leinwand und zulässige Bildraten für
`meeting_engine_start` (25 und 30 fps überall, unter macOS auch 50 und 60);
außerhalb davon antwortet die Bridge mit
`meeting_program_format_unsupported`. Darin `keyer_max_fps` (optional) – die
höchste Programm-Bildrate, bei der Keying läuft (heute 30);
`meeting_keyer_configure` mit `enabled: true` auf einem schnelleren Programm
wird mit `meeting_keyer_fps_unsupported` und
`data { program_fps, keyer_max_fps }` abgelehnt. Darin außerdem
`keyer_max_height` (optional, 1080) – die längste kurze Programmkante, bei der
Keying läuft; darüber antwortet `meeting_keyer_configure` mit `enabled: true`
mit `meeting_keyer_resolution_unsupported` und
`data { program_height, keyer_max_height }` (vor der Bildraten-Prüfung) – und
`uhd` (optional, nur macOS auf Apple Silicon mit mindestens 16 GB; seit
2026-12-09 ohne Schalter freigegeben)
– das 4K-Programm `{ width: 3840, height: 2160, fps: [25, 30] }`, nur
Querformat, nie mit Keying. `recording_probe` (optional) – Zustand
der Encoder-Probe des Helpers: `pending`, `done` oder `failed`. `recording`
(optional) – Codecs, die der Meeting-Recorder auf diesem Rechner mit
Hardware-Encoder schreiben kann; steht genau bei `recording_probe: "done"`.
`meeting_recording_pick_path`, `meeting_recording_start` und
`meeting_recording_toggle` nehmen ein optionales `codec` aus dieser Liste
(ohne: `h264`); ein Codec, der nicht gemeldet ist oder das laufende Programm
nicht abdeckt, wird mit `meeting_recording_codec_unsupported` und
`data { codec, reason }` abgelehnt – die Aufnahme weicht nie auf einen anderen
Codec aus. Alle drei Felder:
`docs/bridge/features/meeting-status-contract.md`, Entscheidung: ADR-0010.
`recording_upload` (optional, ADR-0011) – die Bridge kann fertige
H.264/HEVC-Aufnahmen zur Plattform hochladen; nur dann sendet die Web-App
`meeting_recording_upload_configure` (Payload strikt `{ enabled }`).
`engine_stop_guard` (optional, seit Dez 2026, alle Plattformen) –
`meeting_engine_stop` nimmt `refuse_if_recording`; nur dann sendet die Web-App
das Feld (siehe [meeting_engine_stop](#meeting_engine_stop)).
`camera_set` (optional, seit Dez 2026) – `"additive"` unter macOS: eine
Änderung des Kamerasatzes lässt Kameras, die im Satz bleiben, weiterlaufen
(ADR-0012). Fehlt unter Windows, wo jede Änderung alle Kameras schließt und
neu öffnet, und auf älteren Bridges. Die Plattform dazu steht in
`data.platform` (oben), nicht in `capabilities.meeting`.
`camera_keys` (optional, seit Dez 2026) – unter macOS: die Kamera-Befehle
(`meeting_camera_program_select`, `meeting_camera_pip_set`,
`meeting_camera_open_set`) nehmen stable keys neben dem Index, und der Status
nennt Programm- und PiP-Kamera nach Gerät. Fehlt unter Windows und auf älteren
Bridges; dort gilt der Index. Den Index immer mitsenden.
`camera_opens` (optional, seit Dez 2026) – unter macOS: der Helper öffnet
Kameras neben seinen Steuerbefehlen, und der Status listet die Aufträge in
`engine.camera_opens` (ausstehend, fertig, gescheitert, ersetzt).
`meeting_camera_start`, `meeting_camera_select` und `meeting_camera_open_set`
antworten unverändert am Ende. Fehlt unter Windows und auf älteren Bridges.

#### mode_activate
Die Web-App meldet den gewählten Modus; die Bridge stellt Studio-Verbindungen
(persistierte Engine, persistierte Graphics-Output-Config) nur für `studio`
und `conference` wieder her. Idempotent, von mehreren Clients sendbar.
Seit ADR-0014 stellt die Bridge beides schon beim eigenen Start wieder her
(`startServer()` in `apps/bridge/src/server.ts`); der Command ist dann ein No-op.
`conference` senden nur noch ältere Web-Apps (Conference entfernt 2026-12); der
Wert bleibt gültig und wirkt wie `studio`.
Details: `docs/bridge/features/mode-activation.md`.

```json
{
  "type": "command",
  "requestId": "<uuid>",
  "command": "mode_activate",
  "payload": { "mode": "studio" }
}
```

Antwort (success):
```json
{
  "type": "command_result",
  "requestId": "<uuid>",
  "success": true,
  "data": { "mode": "studio", "restored": ["engine_autoconnect", "graphics_output"] }
}
```

`mode` ∈ `studio | meeting | conference`; `meeting` liefert `restored: []`.
`restored` nennt, was angestoßen wurde; Ergebnisse kommen über
`engine_status`/`engine_error` und `graphics_status`/`graphics_error`.
Ungültiger Modus oder zusätzliche Keys → `success: false`,
`error: "Invalid payload for mode_activate: …"`.

#### list_outputs
Antwortdaten enthalten `output1`, `output2` und additive Diagnostics:

```json
{
  "output1": [],
  "output2": [],
  "diagnostics": {
    "platform": "win32",
    "decklink": { "state": "unsupported_platform" }
  }
}
```

Mögliche DeckLink-Zustände: `ok`, `unsupported_platform`, `helper_missing`,
`api_unavailable`, `no_devices`.

#### meeting_engine_stop
Beendet die Meeting-Engine. Eine laufende Aufnahme wird dabei abgeschlossen.
Policy unverändert: Side Effect, Klasse Fast, Lane `meeting.engine`.

Payload strikt. Bis Dez 2026 war sie leer; jede ältere Bridge lehnt ein
unbekanntes Feld mit `Invalid payload for meeting_engine_stop` ab. Seit
`capabilities.meeting.engine_stop_guard` gibt es ein optionales Feld:

```json
{ "type": "command", "requestId": "<uuid>", "command": "meeting_engine_stop", "payload": { "refuse_if_recording": true } }
```

- Ohne Feld oder mit `false`: Verhalten wie bisher, kein Unterschied.
- Mit `true`: Die Bridge fragt den Helper, ob er aufnimmt, und stoppt nur,
  wenn er das verneint. Läuft keine Engine, stoppt sie wie bisher.

Abgelehnt (`success: false`, die Engine läuft weiter) mit `errorCode`:
- `meeting_recording_active` – der Helper nimmt auf.
- `meeting_recording_unknown` – der Helper hat nicht geantwortet.

Die Web-App fragt nach einer Ablehnung nach und sendet den Stopp dann ohne
das Feld. Details und Grenze:
[Meeting Status Contract](./meeting-status-contract.md#meeting_engine_stop-mit-refuse_if_recording).

#### meeting_get_state / meeting_status: `engine_stale`
Jeder Meeting-Status trägt seit Dez 2026 `engine_stale` (boolean, additiv).
`true` heißt: Die Engine läuft, aber der Helper ließ sich für diesen Snapshot
nicht lesen. `engine`, `framebus`, `keyer`, `recording` und `virtualCamera`
sind dann die des letzten gelesenen Stands, `engineError` nennt den Grund.
Sie sind leer, wenn seit dem Lesen ein Befehl oder ein Helper-Ereignis den
Zustand geändert hat, und nach 15 s ab dem ersten Lesefehler. Vorher meldete
die Bridge in diesem Fall `engine: null`. `engine: null` mit
`engine_stale: false` heißt: keine Engine.
Details: [Meeting Status Contract](./meeting-status-contract.md#stand-unbekannt-engine_stale).

#### meeting_media_delete
Löscht einen Inhalt (Präsentation oder Video) aus der lokalen Medienbibliothek
der Bridge (`<userDataDir>/meeting-media/<asset_id>/`), also das, was
`meeting_media_fetch` abgelegt hat und `meeting_media_list` zeigt. Payload
strikt `{ asset_id }` wie bei `meeting_media_get`. Policy: Side Effect, Klasse
Fast, Lane `meeting.graphics` (die Lane von `meeting_content_video_set`, damit
die On-Air-Prüfung nicht mit dem Einspielen desselben Videos konkurriert),
invalidiert `meeting.media`.

```json
{ "type": "command", "requestId": "<uuid>", "command": "meeting_media_delete", "payload": { "asset_id": "1765100000000-ab12cd34ef" } }
```

Antwort (success): `data: { "asset_id": "…", "deleted": true }`.

Abgelehnt (`success: false`) mit `errorCode`:
- `meeting_media_asset_not_found` – unter der ID liegt kein Inhalt (auch beim
  zweiten Löschen derselben ID).
- `meeting_media_asset_on_air` – der Inhalt ist im Programm: das Video der
  Content-Ebene (`content_source.video.asset_id`) oder die Präsentation der
  Media-Ebene des Helpers (`program.media_layer` mit `enabled`, nicht
  `source: "screen"`, gleiche `asset_id`). Die Bridge nimmt nichts selbst aus
  dem Programm; das Programm ändert sich nur über die Content-Commands. Der
  Client nimmt den Inhalt zuerst heraus und löscht dann. Den Helper fragt die
  Bridge nur, wenn die Engine läuft, und nur best effort: antwortet er nicht,
  gilt die Präsentation als nicht im Programm.

Ungültige Payload oder eine ID in falscher Form → `success: false` mit
`Invalid payload for meeting_media_delete: …` bzw.
`Invalid meeting media asset ID.` (ohne `errorCode`). Ältere Bridges kennen den
Command nicht und antworten `error: "Unknown command"`. Ein Rendering, das
beim Löschen noch läuft, schreibt den Inhalt nicht zurück.

#### meeting_program_offer / meeting_program_status
Live-Vorschau des Meeting-Programms (WebRTC, Medien nie über den Relay, ADR-0004;
Details `pgm-live-preview.md`). `meeting_program_offer` nimmt die Payload von
`pgm_webrtc_offer` plus optional `profile: "auto" | "lan" | "remote"` (additiv,
Standard `auto` = LAN-Stufe bis 1080p; `remote` = 720p30, ~2,5 Mbit/s für
TURN-Pfade und dünne Uplinks). Der erste Zuschauer wählt die Stufe des
Encoders, spätere steigen auf diesen Encoder ein. `pgm_webrtc_offer` bleibt
strikt ohne `profile` (die Stufe des Mischer-PGM gehört zu `pgm_source_select`).

`meeting_program_status.data` reicht den Helper-Status unverändert durch und
ergänzt `enabled`, `engine_running`, `bridge_viewers`, `max_viewers`. Zur
Diagnose eines eingefrorenen Zuschauers aus dem Web: `viewers`,
`encoded_frames`, `dropped_frames`, `encoder_restarts` (Encoder, die der
Helper nach fortlaufend fehlgeschlagenem `encode()` abgebaut und neu
eingerichtet hat), `encoder` (null ohne Encoder) und `last_error`. Dieselben
drei Zähler stehen in `pgm_status` des Mischer-PGM. Bei verbundenem Zuschauer
liefert der Meeting-Helper auch ein stehendes Programm mindestens einmal pro
Sekunde als Bild (Heartbeat), damit der Stall-Watchdog des Web-Viewers (~5 s)
nicht anspringt und ein Keyframe-Wunsch (PLI) beantwortet wird.

#### Entfernte Commands
Mit dem Conference-Service wurden 2026-12 seine acht Commands entfernt:
`conference_display_start`, `conference_display_stop`,
`conference_display_status`, `conference_director_configure`,
`conference_director_start`, `conference_director_stop`,
`conference_director_status`, `conference_director_inject`. Sie stehen nicht
mehr in der Allowlist. Sendet eine ältere Web-App einen davon, antwortet die
Bridge wie auf jeden unbekannten Command: kein `command_received`, sondern
`command_result` mit `success: false`, `error: "Unknown command"`, und eine
Log-Zeile `Rejected unknown command: <command>`. Multi-Kamera
(`meeting_camera_open_set`, `meeting_camera_program_select`,
`meeting_camera_pip_set`, `meeting_camera_auto_director`) ist davon nicht
betroffen.

#### Kamerawechsel (ADR-0012)
`meeting_camera_select` bei laufender Kamera oeffnet eine nicht offene Kamera
auf Verlangen (Ergebnis zusaetzlich `opened: boolean`); `meeting_camera_start`
wechselt unter macOS warm, und ein fehlgeschlagener Wechsel laesst die
bisherige Kamera auf Sendung (`camera_start_failed` / `camera_select_failed`
mit Grund). `meeting_camera_open_set` ist unter macOS additiv
(`capabilities.meeting.camera_set: "additive"`); unter Windows schliesst es
alle Kameras und oeffnet den Satz neu. `meeting_camera_pip_set` und
`meeting_camera_open_set` loesen jetzt einen Status-Push aus. Mit
`capabilities.meeting.camera_keys` (macOS, seit Dez 2026) nehmen
`meeting_camera_program_select` und `meeting_camera_pip_set` `stable_key`,
`meeting_camera_open_set` `camera_stable_keys`; der Index reist mit, der
Schluessel gilt. Ein unbekannter Schluessel wird abgelehnt
(`camera_pip_set_failed` ist neu), `meeting_camera_open_set` bewegt das
Programm nicht mehr und schliesst bei einem Fehlschlag nichts; neues
Statusfeld `engine.pip_camera_stable_key`. Neue Fehlercodes:
`auto_director_microphone_denied` (`meeting_camera_auto_director`). Neue
additive Felder in `meeting_status.engine`: `active_camera_stable_key`,
`cameras_open`, `pip_camera_stalled`, `microphone_permission_status`
(Details im [Meeting Status Contract](./meeting-status-contract.md) und in
[meeting-camera-lifecycle.md](./meeting-camera-lifecycle.md)).

### command_result
Antwort der Bridge.
```json
{ "type": "command_result", "requestId": "<uuid>", "success": true, "data": { ... } }
```
Fehlerform: `success: false`, `error` (Text) und optional `code` (z. B.
`request_id_conflict`, `resource_busy` oder der `errorCode` des Handlers).
```json
{ "type": "command_result", "requestId": "<uuid>", "success": false, "error": "string", "code": "<optional>" }
```

### command_queued / command_started
Nach `command_received` meldet die Bridge, in welcher Lane der Command wartet
und wann er startet. `concurrencyKey` ist die Lane, `invalidates` die
betroffenen Zustandsbereiche aus der Command-Policy.
```json
{ "type": "command_queued", "requestId": "<uuid>", "bridgeId": "<id>", "sequence": 42, "concurrencyKey": "graphics", "queuePosition": 0, "invalidates": ["graphics"] }
```
```json
{ "type": "command_started", "requestId": "<uuid>", "bridgeId": "<id>", "sequence": 42, "concurrencyKey": "graphics", "invalidates": ["graphics"], "operationId": "<optional>" }
```

### operation_accepted / operation_result
Async-Commands (in der Policy als `async` markiert, z. B. `meeting_engine_start`,
`meeting_camera_start`, `engine_vmix_ensure_browser_input`) antworten sofort mit
`operation_accepted` und später mit `operation_result`. `operationId` ist die
`requestId` des auslösenden Commands. Läuft in derselben Lane bereits derselbe
Command mit gleichem Payload, erhält der zweite Aufrufer dessen `operationId`
(`join_existing`); sonst `command_result` mit `code: "resource_busy"`.
```json
{ "type": "operation_accepted", "requestId": "<uuid>", "operationId": "<uuid>", "bridgeId": "<id>", "command": "meeting_engine_start", "status": "queued|running", "concurrencyKey": "meeting.engine", "invalidates": ["meeting.engine"] }
```
```json
{ "type": "operation_result", "operationId": "<uuid>", "requestId": "<uuid>", "bridgeId": "<id>", "command": "meeting_engine_start", "success": true, "data": { ... }, "error": "<optional>", "code": "<optional>", "invalidates": ["meeting.engine"] }
```

### ci_* / ci_result
Conversation Intelligence: die Bridge sendet Broker-Anfragen (`ci_call_start`,
`ci_call_end`, `ci_upload_request`, `ci_upload_complete`), das Relay antwortet
mit `ci_result` (`op`, `callId`, `success`, optional `accepted`, `reason`,
`uploadUrl`, `storagePath`, `error`). Nur Steuernachrichten; Dateien gehen
direkt in den Storage. Vertrag: `docs/integration/conversation-intelligence-contract.md`.

## Timeout- und Ausfuehrungsmodell

Transport-Liveness und fachliche Command-SLAs sind getrennt:

- WebSocket Heartbeat/Idle-Watchdog erkennt tote Relay-Verbindungen.
- Command-Timeouts werden vom Relay/WebApp-Layer entschieden.
- Die Bridge bricht lokale Commands nicht pauschal ab, sondern loggt
  `command_sla_exceeded` und spaeter `command_completed_after_sla`, falls die
  darunterliegende Library nicht abortbar ist.
- Jeder Befehl mit Seiteneffekt schreibt nach dem Ende eine Zeile
  `command_completed` auf `info` (Befehl, `requestId`, `success`, Dauer, nie der
  Payload), lesende Befehle auf `debug`. Dieselbe `requestId` steht in der
  Zeile des Relays.

Timeout-Policy der Bridge-SSOT: `apps/bridge/src/services/relay-command-policy.ts`. Auszug fuer Relay und Webapp: `packages/protocol/relay-commands.json` (per Test aktuell gehalten, beide Repos halten eine Kopie und pruefen ihre Tabellen dagegen).

| Command-Klasse | Relay-Timeout | Bridge lokale SLA |
| --- | ---: | ---: |
| Fast commands | 12s | 8s |
| `engine_connect`, `connection_set_desired`, `mode_activate` | 18s | 17s |
| `list_outputs` | 15s | 11s |
| Graphics configure/send/update/remove | 20s | 16s |
| Helper-start Commands | 35s | 30s |
| `meeting_media_fetch` | 120s | 115s |
| Speicherdialoge (`meeting_recording_pick_path`, `pgm_recording_pick_path`) | 130s | 125s |

Side-effecting Commands laufen pro Lane seriell; verschiedene Lanes laufen
unabhaengig voneinander; je Lane warten hoechstens 8 Commands, weitere werden
mit `queue_overflow` abgelehnt. Die Lane ist der `concurrencyKey` der Command-Policy,
mit einer Ausnahme: `graphics_send`, `graphics_update_values`,
`graphics_update_layout` und `graphics_remove` fuer eine Meeting-Ebene
(`layerId` beginnt mit `meeting-`) laufen in der Lane `meeting.graphics` statt
`graphics` (`resolveRelayCommandLane`), damit ein Studio-Output-Wechsel keine
Meeting-Grafik aufhaelt. Das ist die Lane, in der auch die Meeting-Planes
konfiguriert werden. `command_queued`/`command_started` melden als
`concurrencyKey` die Lane, in der der Command wirklich wartet und laeuft.
`connection_set_desired` fuer die Verbindung `companion` laeuft in der Lane
`companion` statt `engine`, damit ein Mischer-Connect Companion nicht aufhaelt
(`docs/bridge/features/companion.md`).
Read-only Commands laufen
parallel, aber begrenzt (`BRIDGE_RELAY_READ_ONLY_COMMAND_CONCURRENCY`, Default
`4`). Doppelte `requestId`s werden auch waehrend laufender Ausfuehrung auf das
in-flight Result dedupliziert und nicht erneut ausgefuehrt.

### bridge_event
Asynchrones Event der Bridge an das Relay. Wird fuer Live-Status und Resync-Snapshots genutzt.

```json
{
  "type": "bridge_event",
  "bridgeId": "<id>",
  "event": "engine_macro_execution",
  "data": {
    "reason": "execution_changed",
    "execution": {
      "runId": "<uuid>",
      "macroId": 1,
      "macroName": "Macro 1",
      "engineType": "atem",
      "status": "running",
      "triggeredAt": 1712345678000,
      "startedAt": 1712345678100,
      "waitingAt": null,
      "completedAt": null,
      "actualDurationMs": null,
      "loop": false,
      "stopRequestedAt": null
    },
    "lastCompletedExecution": null
  },
  "timestamp": 1712345678123
}
```

Wichtige Bridge-Events:

- `engine_status`: Engine-Snapshot inklusive Macro-Katalog und Runtime.
- `engine_macro_execution`: Lifecycle-Update fuer `pending`, `running`, `waiting`, `completed`, `stopped`, `failed`.
- `engine_error`: Engine-Fehler, auf den der Anwender reagieren muss: ein
  fehlgeschlagener manueller Connect. Hintergrund-Versuche (Startup-Restore,
  Wiederverbinden nach einem Abbruch) senden kein `engine_error`; sie bleiben
  auf `engine_status` mit `status: connecting` und dem Grund in `error` /
  `reconnect.lastError`.
- `engine_status_snapshot`: Snapshot beim Resync nach `bridge_auth_ok`.
- `connections_status`: die Verbindungsliste der Bridge (ADR-0014): je Verbindung Soll (`desired`), Ist (`phase`),
  nächster Versuch und letzter Fehler. Immer die ganze Liste. Siehe [Connection list](./connection-list.md).
- `connections_status_snapshot`: dieselbe Liste beim Resync nach `bridge_auth_ok`.
- `meeting_status`: autoritativer Meeting-Live-Zustand; Envelope und Status-Form siehe [Meeting Status Contract](./meeting-status-contract.md).
- `meeting_error`: Meeting-/Helper-Fehler mit stabilem Fehlercode.
- `graphics_status`: Graphics-Live-Zustand inklusive `source` (`studio`, `meeting-back`, `meeting-front`).
- `graphics_meeting_snapshot`: Resync-Snapshot der Meeting-Graphics-Planes nach `bridge_auth_ok`.
- `meeting_status_snapshot`: Resync-Snapshot von `meeting_get_state` nach `bridge_auth_ok`; Payload `{ reason, snapshot, at }`.
- `streamdeck_error`: Ein Tastendruck am Stream Deck ist gescheitert; Payload
  `{ key_index, command, error, error_code? }`. `error` ist der englische Text
  der Bridge, `error_code` der stabile Fehlercode des Befehls, wenn er einen
  hat (z. B. `meeting_recording_codec_unsupported` bei einer REC-Taste, deren
  eingestellter Codec gerade nicht aufgenommen werden kann, oder
  `meeting_keyer_fps_unsupported` bei einer Taste, die Keying bei 50/60 fps
  einschaltet, `meeting_keyer_resolution_unsupported` bei einer Taste, die
  Keying bei einem 4K-Programm einschaltet). Die Web-App
  übersetzt nach `error_code`, wo sie ihn kennt. Fehlt auf älteren Bridges.
  Eine Taste, die in einem früher gespeicherten Mapping noch an einen
  entfernten `conference_*`-Command gebunden ist, meldet
  `error: "Unknown command: <command>"`; das Deck bleibt bedienbar, die Taste
  zeigt statt eines eigenen Symbols die Broadify-Marke.

## Ablauf (Mermaid)
```mermaid
sequenceDiagram
  participant Relay as Relay Server
  participant Bridge as RelayClient
  participant Router as CommandRouter

  Bridge->>Relay: bridge_hello
  Relay->>Bridge: bridge_auth_challenge (enrolled bridge)
  Bridge->>Relay: bridge_auth_response
  Relay->>Bridge: bridge_auth_ok
  Relay->>Bridge: command
  Bridge-->>Relay: command_received
  Bridge->>Router: handleCommand
  Router-->>Bridge: result
  Bridge-->>Relay: command_result
```

## Reconnect‑Strategie
- Abstand zwischen den Versuchen: 1 s, verdoppelnd bis 60 s, ohne Ende, mit ±20 % Streuung (`ReconnectScheduler`,
  derselbe Baustein wie bei den Geraeteverbindungen). Die Streuung verhindert, dass nach einem Relay‑Deploy alle
  Bridges im selben Moment zurueckkommen.
- Der Abstand beginnt erst wieder beim kuerzesten, wenn eine Verbindung mindestens 30 s gehalten hat. Ein Relay, das
  die Bridge direkt nach jedem Verbinden abweist (`bridge_auth_error`), wird so mit wachsendem Abstand versucht statt
  im Sekundentakt.
- Verbindungsaufbau mit Zeitgrenze (15 s, `BRIDGE_RELAY_WS_CONNECT_TIMEOUT_MS`): Ein Aufbau, der weder oeffnet noch
  scheitert, wird aufgegeben und neu versucht. Ein Socket, der sein Ende spaet oder nie meldet, beruehrt die neue
  Verbindung nicht.
- Pause erkannt (Rechner hat geschlafen, Ereignisschleife stand): Feuert ein 5‑s‑Takt 15 s oder mehr zu spaet, prueft
  die Bridge die Verbindung sofort statt erst beim naechsten Heartbeat (bis zu 45 s): Ping, 5 s Zeit fuer ein
  Lebenszeichen, sonst Socket beenden und neu verbinden. Wartet sie gerade auf den naechsten Versuch, versucht sie es
  sofort.
- Netzwechsel erkannt (WLAN zu Kabel, anderes WLAN, Hotspot): Derselbe 5‑s‑Takt vergleicht die Netze des Rechners
  (`os.networkInterfaces()`: alle routbaren Adressen samt Schnittstelle; Loopback und Link‑Local zaehlen nicht, sie
  kommen und gehen ohne Netzwechsel). Aendert sich etwas, prueft die Bridge die Verbindung wie nach einer Pause.
  Wartet sie auf den naechsten Versuch, versucht sie es sofort, ausser das letzte Netz ist gerade weggefallen.
  Ein Netz, das dazukommt, kostet einen Ping; die bestehende Verbindung bleibt.
- Heartbeat (15 s, zwei verpasste Antworten) und Leerlauf‑Waechter (90 s) erkennen tote Verbindungen im Betrieb.
- Reconnect nur wenn nicht shutting down

## Antworten ueber einen Abbruch hinweg
Ein Befehl laeuft in der Bridge zu Ende, auch wenn die Verbindung zum Relay waehrenddessen abbricht. Seine Antwort
(`command_result`, `operation_accepted`, `operation_result`) ging frueher verloren; Relay und Web‑App liefen in einen
Zeitablauf, obwohl der Befehl gelaufen war, und ein verlorenes `operation_result` hielt die Sperre der Operation im
Relay bis zu deren Zeitablauf. Die Bridge hebt solche Antworten jetzt auf (`RelayResultOutbox`):

- Antwort liess sich nicht schreiben (keine Verbindung): Sie wartet auf die naechste Verbindung.
- Antwort wurde geschrieben, danach kam vom Relay kein Lebenszeichen mehr, und die Verbindung endete: Sie steckt
  moeglicherweise im Puffer eines toten Sockets und wird ebenfalls aufgehoben. Das gilt nur fuer `command_result` und
  `operation_accepted`; eine zweite Kopie davon verwirft das Relay (Anfrage unbekannt, nur eine Protokollzeile). Ein
  `operation_result` wuerde das Relay ein zweites Mal verkuenden, es wird deshalb nie auf Verdacht wiederholt.
- Nach `bridge_auth_ok` der naechsten Verbindung gehen die aufgehobenen Antworten in ihrer Reihenfolge hinaus, vor den
  Status‑Snapshots. Das Relay haelt eine offene Anfrage ueber einen Abbruch hinweg (Resume‑Fenster 30 s, hoechstens
  bis zum Zeitbudget des Befehls) und nimmt die Antwort von der neu angemeldeten Bridge an. Kommt sie nach dem
  Zeitablauf, verwirft das Relay sie und fordert die Web‑App zum Abgleich auf (`bridge_resync_required`,
  `late_command_result`).
- Schickt das Relay denselben Befehl auf der neuen Verbindung noch einmal (Replay), wird er wie bisher aus dem
  Ergebnis‑Cache beantwortet; die Antwort geht dabei genau einmal hinaus.
- Grenzen: hoechstens 100 Antworten, hoechstens 5 Minuten. Ein Relay ohne Bridge‑Auth (Rollout‑Rueckfall, kein
  `bridge_auth_ok`) bekommt nichts nachgeliefert; das Verhalten ist dort wie zuvor.
- Meldet sich die Bridge nach dem Abbruch an einer anderen Relay‑Maschine an, kennt diese die offene Anfrage nicht
  und verwirft die Antwort. Der Nutzen besteht also dort, wo Anfrage und neue Verbindung auf derselben Maschine
  liegen (Dev: immer).

## Security
- Payloads sind untrusted → Zod-Validierung im `CommandRouter`
  (`relay-command-schemas.ts`) und im `GraphicsManager`
- Commands sind signiert (Ed25519) und enthalten `meta` + `signature`
- Bridge validiert Signatur, TTL und Replay‑Schutz (jti‑Cache); Signatur vor
  Anti-Replay, `jti` gemerkt fuer `exp` + 60 s, identische Redelivery wird aus
  dem Ergebnis-Cache beantwortet (siehe `command_received`)
- Bridge authentisiert sich gegen Relay per lokalem Ed25519-Keypair + Challenge‑Response (`bridge_hello`-Pfad)
- Fuer ungepairte Bridges erlaubt das Relay einen `pairing-only` Bootstrap-Pfad (nur `bridge_pair_validate`)

## Transport-Trust (TLS)
- Der Relay-Client nutzt `ws` ohne eigene CA-Optionen; die Zertifikatsprüfung
  folgt dem Trust Store des Node-Prozesses.
- Der Desktop-Prozess startet die Bridge mit `NODE_USE_SYSTEM_CA=1`
  (`bridge-process-contract.ts`), damit Node zusätzlich zur eingebauten
  Mozilla-Liste die Root-CAs des Betriebssystems lädt. Nur so ist das Relay
  hinter Firmen-TLS-Inspection erreichbar. Ein extern gesetzter Wert wird
  respektiert; `NODE_EXTRA_CA_CERTS` wird durchgereicht.
- Startdiagnose: `[RuntimeDiagnostics] TLS trust store {...}`
  (`tls-trust-store.ts`). Socket-Fehler werden mit Node-Fehlercode und, bei
  nicht vertrauter Kette, mit Handlungshinweis geloggt
  (`relay-socket-error.ts`).
- Die Erweiterung gilt prozessweit für alle TLS-Clients der Bridge (Relay,
  JWKS-Abruf, HTTPS zu Geräten); die Zertifikatsprüfung selbst bleibt
  unverändert streng, es wächst nur die Menge vertrauter Root-CAs.
- Kein Certificate Pinning (Browser-Trust-Modell): Ein Proxy mit einer im OS
  vertrauten CA kann mitlesen, aber keine Bridge fälschen, weil die
  Bridge-Identität per Ed25519 signiert ist.
- Gegenrichtung: Commands sind vom Relay signiert (siehe Security). Ein
  mitlesender Proxy kann deshalb auch keine Commands einschleusen, solange die
  Bridge den Signaturschlüssel nicht über denselben Kanal bezieht. Mit
  `BRIDGE_RELAY_SIGNING_PUBLIC_KEY` (PEM) ist das erfüllt; mit
  `BRIDGE_RELAY_JWKS_URL` holt die Bridge den Schlüssel per HTTPS, also über
  denselben Trust Store.
- Support: `docs/bridge/support/relay-tls-trust-runbook.md`

## Key Distribution
- Relay stellt Public Keys via `/.well-known/jwks.json` bereit (`kid` fuer Rotation).
- Bridge erwartet `BRIDGE_RELAY_SIGNING_PUBLIC_KEY` (PEM) oder `BRIDGE_RELAY_JWKS_URL`.
- `.env` wird nur im Dev-Modus geladen (`apps/bridge/src/index.ts`);
  in Produktion muessen Env‑Variablen vom Launcher gesetzt werden.

## Relevante Dateien
- `apps/bridge/src/services/relay-client.ts`
- `apps/bridge/src/services/command-router.ts`
- `apps/bridge/src/services/relay-command-allowlist.ts`
- `apps/bridge/src/services/relay-command-policy.ts`
- `apps/bridge/src/services/relay-command-security.ts`
- `apps/bridge/src/services/relay-result-outbox.ts`
- `apps/bridge/src/services/relay-bridge-identity.ts`
