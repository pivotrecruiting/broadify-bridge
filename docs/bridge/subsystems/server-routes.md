# Bridge Subsystem – Server & Routes

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Zweck
Dieses Subsystem stellt die HTTP‑/WebSocket‑API der Bridge bereit, registriert Routen und initialisiert die Laufzeit‑Services.

## Verantwortlichkeiten
- Fastify‑Server erstellen und konfigurieren
- Plugins (CORS, WebSocket) registrieren
- Routen registrieren (Status, Devices, Outputs, Config, Engine, Video, Browser-Input, Meeting, Relay, Logs, WS)
- Relay‑Client und Module initialisieren

## Hauptkomponenten
- `apps/bridge/src/server.ts`
- `apps/bridge/src/server-registration.ts` (Plugins und Routen registrieren)
- `apps/bridge/src/routes/status.ts`
- `apps/bridge/src/routes/devices.ts`
- `apps/bridge/src/routes/outputs.ts`
- `apps/bridge/src/routes/config.ts`
- `apps/bridge/src/routes/engine.ts`
- `apps/bridge/src/routes/video.ts`
- `apps/bridge/src/routes/graphics-browser-input.ts`
- `apps/bridge/src/routes/meeting-camera.ts`
- `apps/bridge/src/routes/meeting-media.ts`
- `apps/bridge/src/routes/relay.ts`
- `apps/bridge/src/routes/logs.ts`
- `apps/bridge/src/routes/websocket.ts`
- `apps/bridge/src/routes/route-guards.ts`
- `apps/bridge/src/routes/origin-allowlist.ts`

## Ablauf (Mermaid)
```mermaid
flowchart LR
  Server[createServer] --> CORS
  Server --> WebSocket
  Server --> Modules
  Server --> RelayClient
  Server --> Routes

  Routes --> Status[/status]
  Routes --> Devices[/devices]
  Routes --> Outputs[/outputs]
  Routes --> Config[/config]
  Routes --> Engine[/engine/*]
  Routes --> Video[/video/status]
  Routes --> BrowserInput[/graphics/browser-input*]
  Routes --> Meeting[/meeting/*]
  Routes --> Relay[/relay/status]
  Routes --> Logs[/logs]
  Routes --> WS[/ws]
```

## Routen (Auszug)
- `GET /status` – Laufzeit‑Status, Version, Engine‑Status, optionaler `bridgeName`
- `GET /devices` – Rohes Device/Port-Inventar
- `GET /outputs` – UI‑kompatible Output‑Liste
- `POST /config` – Runtime‑Config (Outputs/Engine)
- `POST /config/clear` – Runtime‑Config zurücksetzen
- `POST /engine/connect` – Engine‑Connect
- `POST /engine/disconnect` – Engine‑Disconnect
- `GET /engine/status` – Engine‑Status
- `GET /engine/macros` – Engine-Makros, 503 wenn keine Engine verbunden ist
- `POST /engine/macros/:id/run` / `stop` – Makro ausfuehren/stoppen; `EngineError`
  Antworten nutzen die strukturierte Form `{ code, message, details }`
- `POST /engine/vmix/actions/run` – dokumentierte vMix-Aktion ausfuehren; `EngineError`
  Antworten nutzen ebenfalls `{ code, message, details }`
- `GET /video/status` – Video-Status (aktuell Placeholder)
- `GET /graphics/browser-input` – lokale Browser-Input-Seite fuer HTML5-Grafiken
- `GET /graphics/browser-input/state` – Snapshot fuer Browser-Input-Recover/Initialzustand
- `GET /graphics/browser-input/assets/:assetId` – Asset-Auslieferung fuer Browser-Input-Seite
- `GET /graphics/browser-input/ws` – Browser-Input-Live-Updates per WebSocket
- `POST /meeting/camera/wake` – Wake-Hinweis der Desktop-App nach Resume/Unlock (öffnet keine Kamera, der Helper pausiert nur seine Stall-Überwachung)
- `GET /meeting/continuity` – Continuity-Diagnose (Helper-Starts und -Exits, Kamera-Sitzungen, Bildalter, VCam-Verbindungen)
- `GET /meeting/media/rendering-status` – Zustand des Präsentations-Renderings
- `POST /meeting/media/assets` – Präsentation oder Video in die Meeting-Medienbibliothek laden
- `GET /meeting/media/assets` / `GET /meeting/media/assets/:assetId` – Medienliste bzw. einzelnes Asset
- `GET /meeting/media/assets/:assetId/video` – Video-Auslieferung mit Range-Support
- `GET /meeting/media/assets/:assetId/pages/:page/image.png` – gerenderte Präsentationsseite
- `POST /meeting/background-image` – Keyer-Hintergrundbild speichern
- `GET /relay/status` – Relay-Verbindungsstatus
- `GET /logs` – Bridge‑Logs (Tail + Filter)
- `POST /logs/clear` – Log-Datei leeren
- `GET /ws` – WebSocket Topic‑Subscription

## Security‑Hinweise
- CORS spiegelt nur Origins aus der Allowlist (`routes/origin-allowlist.ts`, registriert in `server-registration.ts`), nie `origin: true`. Standard: `https://app.broadify.de`, `http://localhost:3000`, `http://127.0.0.1:3000`; weitere über `BRIDGE_ALLOWED_ORIGINS` (kommagetrennt). Requests ohne `Origin`-Header (native Clients, curl) sind von CORS nicht betroffen.
- Routen sind lokal oder token-geschützt (`BRIDGE_API_TOKEN`, Header `x-bridge-auth` / `Authorization`).
- Payload‑Validierung via Zod in den jeweiligen Routen.
- Der Browser-Input-Pfad ist fuer `v1` same-machine-first modelliert: die Bridge liefert in Status-Metadaten bewusst Loopback-URLs (`127.0.0.1`) aus, auch wenn die HTTP-Bindung im LAN weiter gefasst ist.
- Die Browser-Input-Routen liefern den Zustand der geteilten `browserInputRuntime` aus. Nur der Studio-`graphicsManager` schreibt in sie; die Meeting-Planes haben eigene, private Runtimes und veraendern die Seite nicht.
- Remote-Zugriff auf Browser-Input-Routen ist nur ueber den bestehenden local-or-token Guard erlaubt; unautorisierte WebSocket-Clients werden sofort mit Policy-Violation geschlossen.
- `GET /graphics/browser-input/ws` nimmt neben der Allowlist den eigenen Origin der Bridge an (`isBridgeOwnOrigin`): Die Seite kommt von der Bridge selbst, und ein Browser sendet beim WebSocket immer einen `Origin`-Header. Alle anderen Routen bleiben bei der Allowlist.

## Start und Wiederherstellung
`startServer()` (`apps/bridge/src/server.ts`) stellt nach `listen()` wieder her, was die Bridge zuletzt gehalten hat (ADR-0014), ohne Web-App und vor dem Relay-Connect:
1. PGM-Quelle (`pgmHelperManager.restoreOnBoot()`)
2. Mischer (`engineAdapter.startPersistedAutoConnect()`)
3. Studio-Grafikausgang (`graphicsManager.restoreOutputOnStart()`)
4. Meeting-Sitzung mit Kamera (`meetingHelperManager.restoreOnBoot()`)
5. Companion (`companionService.restoreOnBoot()`)
6. Verbindungsliste laden (`connectionRegistry.loadStatus()`)
7. Relay-Connect (`relayClient.connect()`)

Die Timer- und Retry-Logik des Engine-Reconnects liegt im `EngineAdapterService`, nicht in `server.ts`.

## Shutdown-Reihenfolge
- Alle Auslöser laufen über `requestShutdown()` (`services/shared/shutdown-request.ts`), der Ablauf startet dadurch
  genau einmal: `SIGTERM`/`SIGINT`, die Zeile `shutdown` auf stdin (nur mit `BRIDGE_STDIN_CONTROL=1`, das setzt die
  Desktop-App), ein fataler Fehler und das Ende der Desktop-App (`index.ts`). Die Bridge schickt sich selbst kein
  Signal, weil das unter Windows den Prozess sofort beendet.
- `engineAdapter.beginShutdown()` ist das erste Statement im Shutdown-Handler.
  Dadurch werden Engine-Reconnects unterdrückt, bevor weitere Stop-Schritte
  laufen.
- Direkt danach setzen `meetingHelperManager.beginShutdown()` und
  `pgmHelperManager.beginShutdown()` ihr Shutdown-Flag:
  Das Prozessgruppen-SIGTERM kann den Meeting-Helper töten, bevor der
  Meeting-Stop-Schritt läuft; ohne das Flag würde dieser Exit als Crash
  klassifiziert und mitten im Shutdown ein Restart-Timer gestellt.
- Nach `stopCommandRouter()` wird `engineAdapter.disconnect()` mit 7 s Budget
  ausgeführt, bevor der Relay-Client getrennt wird (2 s Budget). So kann der finale
  `engine_status disconnected` noch über Relay gesendet werden.
- Fail-safe: nach 30 s beendet sich der Prozess in jedem Fall.

## Relevante Dateien
- `apps/bridge/src/server.ts`
- `apps/bridge/src/server-registration.ts`
- `apps/bridge/src/routes/*`
