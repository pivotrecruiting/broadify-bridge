# Integration Flow – Device Discovery (E2E)

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Ziel
Beschreibt den End‑to‑End‑Flow von Device‑Erkennung bis zur UI‑Ausgabe der verfügbaren Outputs.

## Ablauf (Mermaid)
```mermaid
sequenceDiagram
  participant UI as Desktop UI
  participant Main as Electron Main
  participant Bridge as Bridge HTTP
  participant Outputs as /outputs
  participant Cache as DeviceCache
  participant Registry as ModuleRegistry
  participant Decklink as DecklinkModule
  participant Display as DisplayModule
  participant USB as USBCaptureModule
  participant Helper as DeckLink Helper

  UI->>Main: bridgeGetOutputs()
  Main->>Bridge: GET /outputs
  Bridge->>Outputs: handle request
  Outputs->>Cache: getDevices(forceRefresh?, Output-Module)
  Cache->>Registry: detectAll()
  Registry->>Decklink: detect()
  Decklink->>Helper: list devices + modes
  Registry->>Display: detect()
  Registry-->>Cache: combined devices
  Cache-->>Outputs: devices
  Outputs-->>Main: { output1, output2 }
  Main-->>UI: outputs
```

Registriert sind USB‑Capture (alle Plattformen), DeckLink (nur macOS) und Display (macOS, Windows) (`apps/bridge/src/modules/index.ts`). `/outputs` fragt nur die Output‑Module `display` und `decklink` ab (`OUTPUT_DEVICE_MODULE_NAMES`); `?refresh=1` umgeht den Cache.

Zweiter Weg: Die Web‑App holt die Liste nicht über HTTP. Sie erhält sie über den Relay, als Command `list_outputs` bzw. als Bridge‑Event `outputs_snapshot` nach einem Resync.

Hotplug: DeckLink über den Helper im Modus `--watch`, Display über Polling (`apps/bridge/src/modules/polling-device-watch.ts`).

## Komponenten
- Desktop IPC: `src/electron/preload.cts`, `src/electron/main.ts`
- Bridge Outputs Route: `apps/bridge/src/routes/outputs.ts`
- Device Cache: `apps/bridge/src/services/device-cache.ts`
- Module Registry: `apps/bridge/src/modules/module-registry.ts`
- DeckLink Module/Helper: `apps/bridge/src/modules/decklink/*`
- Display Module: `apps/bridge/src/modules/display/*` (inklusive `windows-display-helper.ts`)
- USB Capture Module: `apps/bridge/src/modules/usb-capture/*`

## Security
- `/outputs` ist nur lokal oder mit Token erreichbar (`enforceLocalOrToken`).
- Helper‑Output wird geparst/validiert (Zod).
- Bridge liefert nur Output‑Metadaten, keine Secrets.

## Fehlerbilder
- Keine Geräte → leere Output‑Listen
- Helper fehlt → DeckLink‑Devices leer
- Rate‑Limit bei Refresh → 429 in `/outputs`

## Relevante Dateien
- `apps/bridge/src/routes/outputs.ts`
- `apps/bridge/src/services/device-cache.ts`
- `apps/bridge/src/modules/module-registry.ts`
- `apps/bridge/src/modules/decklink/decklink-detector.ts`
- `apps/bridge/src/modules/decklink/decklink-helper.ts`
- `apps/bridge/src/modules/display/display-module.ts`
- `apps/bridge/src/modules/usb-capture/usb-capture-detector.ts`
