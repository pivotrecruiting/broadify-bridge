# Desktop Subsystem – Renderer UI

Stand: 2026-12-31 (gegen Code geprueft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Zweck
Die Renderer‑UI ist die React‑basierte Oberfläche zur Konfiguration und Steuerung der Bridge.

## Verantwortlichkeiten
- UI‑State (Network, Ports, Bridge‑Status)
- Start/Stop‑Flows
- Darstellung von Logs/Status/Fehlern
- Anzeigen von Bridge‑Identität und Pairing‑Code
- Updater-Status anzeigen und Aktionen ausloesen
- Web-App-Link anzeigen; das Oeffnen der WebApp macht der Main-Prozess

## Hauptkomponenten
- `src/ui/App.tsx`
- `src/ui/hooks/*`
- `src/ui/components/*`
- `src/ui/utils/*`
- `src/ui/components/BridgeIdentitySection.tsx`
- `src/ui/components/OnboardingDialog.tsx` (Bedingungen, Bridge-Name)
- `src/ui/components/PairingDialog.tsx`
- `src/ui/components/UpdaterDialog.tsx`
- `src/ui/components/LaunchAtLoginToggle.tsx`
- `src/ui/components/LogsDialog.tsx`
- Hooks `src/ui/hooks/use-app-updater.ts`, `src/ui/hooks/use-launch-at-login.ts`

Ungenutzt (kein Importeur ausserhalb der eigenen Tests), Kandidaten zum Entfernen: `AboutDialog.tsx`, `OutputsSection.tsx`, `MacroList.tsx`, `BridgeNameDialog.tsx`, `use-engine-status.ts`, `use-engine-macros.ts`, `use-bridge-outputs.ts`.

## Ablauf (Mermaid)
```mermaid
sequenceDiagram
  participant UI as App.tsx
  participant Preload as window.electron
  participant Main as Main Process

  UI->>Preload: bridgeStart(config)
  Preload->>Main: IPC invoke
  Main-->>Preload: result
  Preload-->>UI: result
  Main-->>UI: bridgeStatus (event)
  Main-->>UI: updaterStatus (event)
  UI->>UI: UpdaterDialog oeffnet, sobald ein Update neu erkannt wird
```

## Relevante Dateien
- `src/ui/App.tsx`
- `src/ui/hooks/use-bridge-status.ts`
- `src/ui/components/BridgeControlButton.tsx`
