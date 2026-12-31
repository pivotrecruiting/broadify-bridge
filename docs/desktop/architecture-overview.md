# Desktop App – Architektur & Struktur

Stand: 2026-12-31 (gegen Code geprueft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Kurzüberblick
Die Desktop-App ist eine Electron-Anwendung, die die Bridge lokal startet/stoppt, Status/Logs anzeigt, Netzwerk-/Port-Optionen bereitstellt und Updater-Status verwaltet. Sie besteht aus Main Process, Preload und React-Renderer.

## Hauptkomponenten (Runtime)
- Main Process: App-Lifecycle, Fenster, IPC-Handlers, Bridge-Start/Stop, Updater
- Preload: sichere API-Expose via `contextBridge`
- Renderer UI: React UI, Hook-basierte State-Logik
- Bridge Process Manager: startet Bridge (dev: `npx tsx`, prod: `process.execPath` + `ELECTRON_RUN_AS_NODE=1`)
- Bridge Service Controller (`services/bridge-service-controller.ts`): startet den Dienst beim App-Start und nach einem Absturz neu (Backoff)
- Web-App-Open-Gate (`services/web-app-open-gate.ts`): oeffnet die WebApp, sobald die Bridge erreichbar und am Relay angemeldet ist
- Env-Loader (`services/env-loader.ts`): laedt die Env-Dateien vor allem anderen
- Aux-Mode `--graphics-renderer`: dasselbe Binary laeuft als Renderer-Subprozess der Bridge
- Health/Status: Polling gegen `/status` und `/relay/status`
- Logs/Diagnostics: App-Logdatei + Bridge-Log-Proxy

Details: `subsystems/main-process.md`, `subsystems/bridge-integration.md`.

## Architekturdiagramm (Mermaid)
```mermaid
flowchart LR
  UI[Renderer UI React] -->|window.electron.*| Preload
  Preload -->|ipcRenderer invoke/on| Main
  Main --> BSC[BridgeServiceController]
  BSC --> BPM[BridgeProcessManager]
  BPM --> BridgeProc[Bridge Process]
  Main --> HC[Health Check]
  HC -->|HTTP /status,/relay/status| BridgeProc
  Main --> Logs[App/Bridge Logs]
  Main --> Updater[app-updater]
  Main -->|bridgeStatus/updaterStatus events| UI
```

## Zentrale Datenflüsse
### 1) Bridge Start/Stop
1. UI ruft `window.electron.bridgeStart(config)`.
2. Main validiert Terms-Akzeptanz und Bridge-Name.
3. Main erstellt Pairing-Code und resolved Host/Port-Binding.
4. Bridge Process wird gestartet, danach startet Health-Polling.
5. `bridgeStatus` Events werden an die UI gepusht.
6. Das `bridgeStart`-Ergebnis enthaelt bei Erfolg zusaetzlich `webAppUrl` (nur fuer den UI-Link); die WebApp oeffnet der **Main Process** ueber `web-app-open-gate.ts`, nicht die UI.

Nach dem ersten Start durch den Anwender laeuft der Dienst auch ohne Klick: beim App-Start startet `controller.startOnLaunch()` ihn mit der letzten Start-Konfiguration (nicht, solange Terms oder Name fehlen). Beendet sich der Bridge-Prozess ungefragt, startet der Controller ihn neu: 1 s nach dem ersten Exit, verdoppelnd bis 30 s (`services/bridge-restart-policy.ts`).

Hinweis zum Oeffnen der WebApp: Das `bridgeStart`-Ergebnis liegt bereits vor, wenn der Bridge-Prozess nur gespawnt ist – der HTTP-Server lauscht noch nicht, die Relay-Authentifizierung fehlt. Ein Oeffnen zu diesem Zeitpunkt liess die Programm-Vorschau der WebApp beim ersten Versuch scheitern. Deshalb armt `bridgeStart` ein Gate mit der URL, und der Health-Polling-Callback oeffnet genau einmal beim ersten Status mit `running && reachable && relayConnected`; bleibt der Relay-Connect laenger als 15 s aus (kein Internet), oeffnet das Gate trotzdem. `bridgeStop`, Start-Fehler und App-Shutdown verwerfen ein ausstehendes Oeffnen. Details: `subsystems/main-process.md` („Web-App-Oeffnung").

### 2) Status & Logs
1. UI subscribed auf `bridgeStatus`.
2. Main sendet Status via `ipcWebContentsSend`.
3. Logs werden via `bridgeGetLogs`/`appGetLogs` geladen und optional geloescht.

### 3) Engine-Commands
1. Der Desktop-Main-/Preload-Slice kann Engine-Calls an die Bridge weiterreichen.
2. Die produktive Engine-Steuerung liegt jedoch in der WebApp; das Desktop-Fenster ist **nicht** die zweite Engine-Konfigurationsoberflaeche. Die `engine*`-Kanaele und `bridgeGetOutputs` nutzt keine lebende UI-Komponente (`use-engine-status.ts`, `use-engine-macros.ts`, `use-bridge-outputs.ts`, `MacroList.tsx`, `OutputsSection.tsx` haben keinen Importeur).
3. Main führt die entsprechenden HTTP Requests an Bridge `/engine/*` aus, wenn dieser Pfad genutzt wird.

## Security-Boundaries
- Renderer ↔ Main: nur via Preload-API; Renderer nutzt keine Node-APIs.
- IPC-Sender-Validierung: `validateEventFrame` in `util.ts` blockiert untrusted Frames; die Pruefung laeuft nur, wenn `event.senderFrame` gesetzt ist.
- Main ↔ Bridge: lokale HTTP-Calls mit Timeouts/AbortController.
- BrowserWindow: Preload gesetzt; `contextIsolation: true` und `nodeIntegration: false` sind explizit gesetzt (`main.ts`). `sandbox` ist nicht gesetzt.
- Es gibt kein Tray: Fenster schliessen beendet App und Dienst.
- Pairing-Secret wird nicht per CLI, sondern per Env an Bridge uebergeben.

## Projektstruktur (relevant)
- Main: `src/electron/main.ts`
- Preload: `src/electron/preload.cts`
- Services: `src/electron/services/*`
- UI: `src/ui/*`

## Offene Punkte
- Der IPC-Vertrag steht an drei Stellen (`src/electron/types.ts`, `src/electron/preload.cts`, `src/ui/ipc-globals.d.ts`) und kann auseinanderlaufen.
