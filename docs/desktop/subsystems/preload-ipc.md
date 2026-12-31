# Desktop Subsystem – Preload & IPC

Stand: 2026-12-31 (gegen Code geprueft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Zweck
Das Preload‑Subsystem definiert die API‑Oberfläche (`window.electron`) und kapselt alle IPC‑Aufrufe für den Renderer.

## Verantwortlichkeiten
- Whitelist der erlaubten IPC‑Calls
- IPC‑Invoke und Event‑Subscriptions: typisiert sind Kanalnamen und Rueckgaben (`EventPayloadMapping` in `types.ts`); Argumente laufen als `...args: any[]`
- Isolierung des Renderer vom Main Process
- Keine direkten Node/Electron APIs im UI-Code ausserhalb von `window.electron`

## Hauptkomponenten
- `src/electron/preload.cts`
- `src/electron/types.ts`

## Ablauf (Mermaid)
```mermaid
sequenceDiagram
  participant UI as Renderer UI
  participant Preload as preload.cts
  participant Main as main.ts (ipcMainHandle)

  UI->>Preload: window.electron.bridgeStart()
  Preload->>Main: ipcRenderer.invoke("bridgeStart")
  Main-->>Preload: result
  Preload-->>UI: result

  Main-->>Preload: ipcWebContentsSend("bridgeStatus")
  Preload-->>UI: callback(status)
```

## IPC‑API
- `appGetVersion()`
- `bridgeGetProfile()` / `bridgeAcceptTerms()` / `bridgeSetName(name)`
- `bridgeStart(config)` / `bridgeStop()`
- `bridgeGetLaunchAtLogin()` / `bridgeSetLaunchAtLogin(enabled)` – Start mit der Anmeldung (nur installierte App)
- `bridgeGetStatus()` / `subscribeBridgeStatus(cb)`
- `getNetworkConfig()` / `detectNetworkInterfaces()` / `getNetworkBindingOptions()`
- `checkPortAvailability()` / `checkPortsAvailability()`
- `bridgeGetLogs()` / `bridgeClearLogs()`
- `appGetLogs()` / `appClearLogs()`
- `updaterGetStatus()` / `updaterCheckForUpdates()`
- `updaterDownloadUpdate()` / `updaterQuitAndInstall()`
- `subscribeUpdaterStatus(cb)`
- `openExternal(url)`

Ungenutzt (kein lebender Aufrufer in der UI), Kandidaten zum Entfernen:
- `engineConnect()` / `engineDisconnect()` / `engineGetStatus()` / `engineGetMacros()` / `engineRunMacro()` / `engineStopMacro()`
- `bridgeGetOutputs()`
- `subscribeStatistics(cb)` / `getStaticData()`

Die Engine-Bedienung erfolgt ueber die WebApp.

Events (Main → Renderer): `bridgeStatus`, `updaterStatus`, `statistics` (nur im Dev gesendet).

## Security‑Hinweise
- Renderer hat keinen Node‑Zugriff; Preload ist die einzige Brücke.
- Nur whitelisted Channels werden exposed.
- Main prueft je Aufruf den Sender-Frame (`validateEventFrame` in `util.ts`). Die Pruefung laeuft nur, wenn `event.senderFrame` gesetzt ist; bei `senderFrame === null` entfaellt sie.
- Argumente werden im Main ueberwiegend nicht validiert (Ausnahme: `bridgeSetName` per zod).

## Relevante Dateien
- `src/electron/preload.cts`
- `src/electron/main.ts`
- `src/electron/types.ts`
- `src/electron/util.ts`
- `src/ui/ipc-globals.d.ts` (dritte Kopie des IPC-Vertrags)
