# Desktop App – Dataflows (Aktueller Stand)

Stand: 2026-12-31 (gegen Code geprueft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Zweck
Diese Datei beschreibt die aktuellen End-to-End Flows der Electron Desktop App (Renderer, Preload, Main, Bridge).

## 1) App-Startup und Main-Initialisierung
```mermaid
sequenceDiagram
  participant App as Electron Runtime
  participant Main as main.ts
  participant Win as BrowserWindow
  participant UI as Renderer UI

  Main->>Main: app-bootstrap (App-Name + userData je Kanal)
  Main->>Main: Env laden, Aux-Mode-Weiche (--graphics-renderer)
  App->>Main: app ready
  Main->>Main: single-instance lock + Sentry init
  Main->>Win: create BrowserWindow(preload)
  Main->>UI: loadURL/loadFile
  Main->>Main: register IPC handlers
  Main->>Main: controller.startOnLaunch()
```

Wesentliche Punkte:
- Reihenfolge: zuerst `app-bootstrap` (erster Import in `main.ts`), dann Env-Laden, dann die Aux-Mode-Weiche; nach den IPC-Handlern startet `controller.startOnLaunch()` den Bridge-Dienst, sofern er schon einmal gestartet wurde und Terms und Name vorliegen.
- `main.ts` hat einen separaten Aux-Mode fuer `--graphics-renderer` (Renderer-Subprozess).
- Desktop-Hauptprozess verwendet Single-Instance-Lock und fokussiert existierende Fenster bei Zweitstart.

## 2) Bridge Start -> Health -> Status Events
```mermaid
sequenceDiagram
  participant UI as React UI
  participant Preload as preload.cts
  participant Main as main.ts
  participant BPM as BridgeProcessManager
  participant Bridge as Bridge HTTP
  participant Browser as System-Browser

  UI->>Preload: bridgeStart(config)
  Preload->>Main: ipc invoke bridgeStart
  Main->>Main: terms/name checks + pairing create
  Main->>BPM: start(config,...)
  BPM-->>Main: success/actualPort
  Main->>Bridge: start health polling (/status + /relay/status)
  Main-->>Preload: bridgeStatus event
  Preload-->>UI: subscribeBridgeStatus callback
  Main-->>Preload: result {success, actualPort?, webAppUrl?}
  Preload-->>UI: result (webAppUrl nur fuer den Link)
  Main->>Browser: shell.openExternal(webAppUrl) nach erstem Status running && reachable && relayConnected, spaetestens nach 15 s
```

Wesentliche Punkte:
- Terms-Akzeptanz und Bridge-Name werden im Main Process erzwungen.
- Die WebApp oeffnet der Main-Prozess ueber das Gate (`web-app-open-gate.ts`) anhand des Health-Status; die UI oeffnet nichts. Das `bridgeStart`-Ergebnis traegt `webAppUrl` nur fuer den Link in der UI (Details: `architecture-overview.md`, Abschnitt Bridge Start/Stop).
- Neustart: beendet sich der Bridge-Prozess ungefragt, startet ihn der Controller ueber den Exit-Listener neu, mit Backoff 1 s bis 30 s (`bridge-restart-policy.ts`).
- Pairing-Code wird pro Start erzeugt und als Status-Info an UI uebergeben.
- Bei Host `0.0.0.0` werden lokale HTTP-Checks gegen `127.0.0.1` ausgefuehrt.

## 3) Logs & Diagnose
```mermaid
sequenceDiagram
  participant UI as React UI
  participant Main as Electron Main
  participant AppLog as app-logs.ts
  participant Bridge as Bridge /logs API

  UI->>Main: appGetLogs / appClearLogs
  Main->>AppLog: read/clear app.log
  AppLog-->>Main: response
  Main-->>UI: app logs response

  UI->>Main: bridgeGetLogs / bridgeClearLogs
  Main->>Bridge: GET /logs | POST /logs/clear
  Bridge-->>Main: response
  Main-->>UI: bridge logs response
```

Wesentliche Punkte:
- App-Logs liegen unter `userData/logs/app.log`.
- In Production schreibt der Bridge-Spawn-Pfad zusaetzlich `bridge-process.log`; die Datei wird nur angehaengt, ohne Rotation.

## 4) Port-/Netzwerk-Flow
```mermaid
sequenceDiagram
  participant UI as React UI
  participant Main as main.ts
  participant NIC as network-interface-detector.ts
  participant Port as port-checker.ts

  UI->>Main: getNetworkBindingOptions()
  Main->>NIC: detectNetworkInterfaces(...)
  NIC-->>Main: resolved binding options
  Main-->>UI: options

  UI->>Main: checkPortsAvailability(...)
  Main->>Port: check ports
  Port-->>Main: availability map
  Main-->>UI: availability result
```

## 5) Updater-Flow (electron-updater)
```mermaid
sequenceDiagram
  participant UI as React UI
  participant Main as main.ts
  participant Updater as app-updater.ts

  Updater->>Updater: Check 15 s nach Start, danach alle 6 h
  UI->>Main: updaterCheckForUpdates()
  Main->>Updater: checkForUpdates()
  Updater-->>Main: status transitions
  Main-->>UI: updaterStatus event
  UI->>Main: updaterDownloadUpdate() (nur auf Klick)
  Main->>Updater: downloadUpdate()
  UI->>Main: updaterQuitAndInstall()
  Main->>Updater: Shutdown-Hook (Budget 35 s), dann quitAndInstall
```

Wesentliche Punkte:
- Kein automatischer Download: geladen wird erst auf Klick. Vor der Installation laeuft der Shutdown-Hook mit hoechstens 35 s (`INSTALL_CLEANUP_TIMEOUT_MS`).
- Auto-Update ist in Dev deaktiviert und wird nur in unterstuetzten packaged Setups aktiviert.
- Status wird als Snapshot + Event-Stream (`subscribeUpdaterStatus`) bereitgestellt.
