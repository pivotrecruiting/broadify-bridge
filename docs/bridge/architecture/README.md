# Bridge – Architektur-Dokumente

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Zweck
Dieser Ordner enthält die Architektur-Dokumente der Bridge: Entscheidungen (ADR), die Graphics-Pipeline (Renderer, FrameBus, Output-Helper), Relay und Timeouts sowie die Meeting-Entwürfe. Die Graphics-Pipeline trennt strikt Control-Plane (Bridge) und Data-Plane (Frame-Transport über FrameBus).

Subsysteme und Features sind unter `docs/bridge/subsystems/*` und `docs/bridge/features/*` beschrieben, die globalen Abläufe in `docs/bridge/dataflows.md`.

## SSOT (Single Source of Truth)
- Output-Format Payload: `apps/bridge/src/services/graphics/graphics-schemas.ts`
- Output-Validierung: `apps/bridge/src/services/graphics/graphics-output-validation-service.ts`
- Output-Policy (Pixel-Formate): `apps/bridge/src/services/graphics/output-format-policy.ts`
- Device/Port-Modell: `packages/protocol/src/index.ts`
- Display-Output Helper: `apps/bridge/src/services/graphics/output-adapters/display-output-adapter.ts` (startet den nativen Helper unter `apps/bridge/native/display-helper/`)

## Entscheidungen (ADR)
- Index: `docs/bridge/architecture/adr/README.md`

## Dokumente
### Graphics-Pipeline
- Architektur: `docs/bridge/architecture/graphics-realtime-architecture.md`
- FrameBus (Shared Memory): `docs/bridge/architecture/graphics-realtime-framebus.md`
- FrameBus API Spec (inkl. N-API-Typen): `docs/bridge/architecture/graphics-realtime-framebus-api.md`
- FrameBus C/C++ Header: `docs/bridge/architecture/graphics-realtime-framebus-c-header.md`
- Renderer-Design: `docs/bridge/architecture/graphics-realtime-renderer.md`
- Renderer Command Contract: `docs/bridge/architecture/graphics-realtime-renderer-command-contract.md`
- Output Helper Contract: `docs/bridge/architecture/graphics-realtime-output-helper-contract.md`

### Relay und Timeouts
- Relay Enterprise Architektur: `docs/bridge/architecture/relay-enterprise-architecture.md`
- Timeout-Kette und Dataflows (Browser, WebApp, Relay, Bridge): `docs/bridge/architecture/production-timeout-dataflows.md`

### Meeting
- Keyer und Compositor: `docs/bridge/architecture/meeting-keyer-rendering-dataflow.md`
- Keyer Auto-Degradation: `docs/bridge/architecture/meeting-keyer-auto-degradation.md`
- 4K-Programm ohne Keying (Anhang zu ADR-0010): `docs/bridge/architecture/meeting-4k-program-design.md`
- Grafik-Formatwächter und Hochformat (Anhang zu ADR-0010): `docs/bridge/architecture/meeting-portrait-camera-design.md`
- Windows Stage B (VCam-Shared-Memory): `docs/bridge/architecture/meeting-windows-stage-b-design.md`
- Lokales Rendern von Präsentationen: `docs/bridge/architecture/local-presentation-rendering.md`

## Status
- Der Graphics-Realtime-Refactor ist abgeschlossen; die Legacy-Pfade sind entfernt.
- Plattformen: macOS und Windows (FrameBus und Display-Helper). Linux nicht.

## Festgelegte Entscheidungen
- CSS-Isolation: Shadow DOM pro Layer.
- Legacy-Pfade sind vollständig entfernt.
- Key/Fill ist ARGB8-only. BGRA ist nicht erlaubt.
