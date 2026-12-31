# Desktop Subsystem – Logging & Diagnostics

Stand: 2026-12-31 (gegen Code geprueft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Zweck
Beschreibt Logging‑Pfad und Log‑Abruf für App und Bridge.

## Ablauf (Mermaid)
```mermaid
sequenceDiagram
  participant UI as Renderer UI
  participant Main as Main Process
  participant AppLogs as app-logs.ts
  participant Bridge as Bridge HTTP

  UI->>Main: appGetLogs()
  Main->>AppLogs: read app.log
  AppLogs-->>Main: app logs
  Main-->>UI: app logs

  UI->>Main: bridgeGetLogs()
  Main->>Bridge: GET /logs
  Bridge-->>Main: logs
  Main-->>UI: logs
```

## Komponenten
- `src/electron/services/app-logger.ts`
- `src/electron/services/app-logs.ts`
- `src/electron/services/bridge-logs.ts`
- `src/electron/services/bridge-process-manager.ts` (Production Spawn-Log)

## Dateien und Verhalten
- `userData/logs/app.log`: rotiert ab 5 MB; es bleiben hoechstens 5 rotierte Dateien (`app-<timestamp>.log`).
- `userData/bridge-process.log`: nur im gepackten Build, im Append-Modus, ohne Rotation. Die Datei waechst unbegrenzt.
- `userData/logs/bridge.log`: Log der Bridge selbst (`apps/bridge/src/services/log-file.ts`), siehe `docs/bridge/subsystems/config-logging.md`.
- Stop durch den Anwender (`bridgeStop`) ruft `POST /logs/clear` und leert damit das Bridge-Log. Fuer Support: Logs vor dem Stop sichern.
- Renderer-Konsole und Renderer-Abstuerze landen in `app.log`, Abstuerze zusaetzlich in Sentry. Sentry startet in Main und Renderer ohne Abschalter.

## Debug‑Flags
- Bridge‑Stdout im Main Process nur im Dev-Modus und nur bei `BRIDGE_LOG_BRIDGE_STDOUT=1`.
- Output‑Fetch Debug nur bei `BRIDGE_LOG_OUTPUTS=1`.
- Preload‑Pfad‑Check nur bei `BRIDGE_LOG_PRELOAD_PATH=1`.

## Relevante Dateien
- `src/electron/services/app-logger.ts`
- `src/electron/services/app-logs.ts`
- `src/electron/services/bridge-logs.ts`
- `src/electron/services/bridge-process-manager.ts`
