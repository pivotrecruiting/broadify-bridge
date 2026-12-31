# Bridge – Dokumentation

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Lokal starten
Voraussetzungen, Installation, `.env` und `npm run dev` stehen im Root-`README.md`. Für die nativen Teile:
- Meeting-Helper: `docs/bridge/dev/meeting-helper-dev-setup.md`
- FrameBus-Addon: `docs/bridge/dev/framebus-dev-setup.md`
- Virtuelle Kamera: `docs/bridge/dev/vcam-local-commands.md`

## Einstieg
- Architektur & Struktur: `docs/bridge/architecture-overview.md`
- Globale Dataflows: `docs/bridge/dataflows.md`
- Architektur-Dokumente (FrameBus, Renderer- und Helper-Verträge, Relay, Timeouts, Meeting): `docs/bridge/architecture/README.md`
- Entscheidungen (ADR): `docs/bridge/architecture/adr/README.md`

## Subsysteme
- Graphics: `docs/bridge/subsystems/graphics.md`
- Relay & Command Router: `docs/bridge/subsystems/relay-command-router.md`
- Device Discovery: `docs/bridge/subsystems/device-discovery.md`
- Renderer & IPC: `docs/bridge/subsystems/renderer-ipc.md`
- Server & Routes: `docs/bridge/subsystems/server-routes.md`
- Output & Helper: `docs/bridge/subsystems/output-helper.md`
- Config & Logging: `docs/bridge/subsystems/config-logging.md`

## Features
- Relay-Protokoll: `docs/bridge/features/relay-protocol.md`
- Verbindungsliste (ADR-0014): `docs/bridge/features/connection-list.md`
- Engine Connection Lifecycle: `docs/bridge/features/engine-connection-lifecycle.md`
- Mode-Aktivierung (`mode_activate`; Restore läuft seit ADR-0014 beim Bridge-Start): `docs/bridge/features/mode-activation.md`
- Bitfocus Companion (Tasten auslösen und einlesen, eigene Verbindung neben dem Mischer): `docs/bridge/features/companion.md`
- Graphics Commands & Payloads: `docs/bridge/features/graphics-commands.md`
- Output-Konfiguration & Pixel-Policy: `docs/bridge/features/output-config.md`
- Assets & Template-Security: `docs/bridge/features/assets-and-template-security.md`
- Renderer Bindings & Animations: `docs/bridge/features/renderer-bindings-animations.md`
- macOS Display Output Detection: `docs/bridge/features/display-output-detection-macos.md`
- Meeting Status Contract: `docs/bridge/features/meeting-status-contract.md`
- Meeting Continuity Contract: `docs/bridge/features/meeting-continuity-contract.md`
- Meeting Camera Lifecycle (warmer Wechsel, Wiederherstellung, ADR-0012): `docs/bridge/features/meeting-camera-lifecycle.md`
- Meeting Screen Sharing: `docs/bridge/features/meeting-screen-sharing.md`
- Meeting-Aufnahme: `docs/bridge/features/meeting-recording.md`
- Meeting-Keyer unter Windows: `docs/bridge/features/meeting-keyer-windows.md`
- Meeting-Performance unter Windows: `docs/bridge/features/meeting-windows-performance.md`
- Meeting-Checkliste für den Feldtest: `docs/bridge/features/meeting-field-checklist.md`
- Virtuelle Kamera (macOS): `docs/bridge/features/virtual-camera-macos.md`
- Virtuelle Kamera (Windows): `docs/bridge/features/virtual-camera-windows.md`
- Session-Event-Log für die Post-Production (standardmäßig aus): `docs/bridge/features/session-event-log.md`
- Live-PGM-Vorschau (Studio, Meeting-Programm): `docs/bridge/features/pgm-live-preview.md`
- Live-PGM-Vorschau unter Windows (in RC-Builds an, in stabilen Builds aus; Runbook für den Gerätetest): `docs/bridge/features/pgm-live-preview-windows.md`

## Support
- macOS: Freigabe "Lokales Netzwerk" (ATEM nicht erreichbar): `docs/bridge/support/macos-local-network-runbook.md`
- Relay hinter TLS-Inspection (Firmennetz): `docs/bridge/support/relay-tls-trust-runbook.md`
- Bildqualität in Teams und Zoom: `docs/bridge/support/meeting-apps-teams-zoom.md`
- Virtuelle Kamera: `docs/bridge/support/vcam-runbook.md`
- Windows Display-Helper: Loader-Diagnose: `docs/bridge/support/windows-display-helper-loader-diagnostics.md`

## Dev & Betrieb
- TLS-Inspection nachstellen (Pförtner-Testkit): `docs/bridge/dev/tls-inspection-replica.md`
- Benutzerdaten bei Neuinstallation: `docs/bridge/USERDATA_ON_REINSTALL.md`
- LibreOffice-Bundle unter Windows: `docs/bridge/windows-libreoffice-bundle.md`

## Status
- Architektur/Subsysteme/Features: laufend gepflegt
