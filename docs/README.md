# Broadify Bridge: Dokumentation (intern)

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

Einstiegsseite für das Engineering. Jede App hat eine eigene Doku, die Integrations-Doku erklärt die Verbindungen dazwischen.

## Schnellstart
- Setup, Env-Variablen und Skripte: `README.md` im Repo-Root
- Node 22, drei Installationen (Root, `apps/bridge`, `packages/protocol`), dann `npm run dev`
- Regeln für Mitarbeitende und Coding-Agenten: `AGENTS.md`

## Hauptbereiche
- Desktop App: `docs/desktop/README.md`
- Bridge: `docs/bridge/README.md` (Architektur, Subsysteme, Features)
- Integration (Desktop, Bridge, Helper, Relay, Web-App): `docs/integration/README.md`
- Architekturentscheidungen (ADR): `docs/bridge/architecture/adr/README.md`

## Entwicklung
- Meeting-Helper: `docs/bridge/dev/meeting-helper-dev-setup.md`
- FrameBus: `docs/bridge/dev/framebus-dev-setup.md`
- Virtuelle Kamera (macOS): `docs/bridge/dev/vcam-local-commands.md`
- TLS-Inspection nachstellen: `docs/bridge/dev/tls-inspection-replica.md`
- Windows-Build und Windows-Entwicklung: `docs/windows-build-guide.md`
- LibreOffice-Bundle für Windows: `docs/bridge/windows-libreoffice-bundle.md`
- MODNet für OpenVINO quantisieren: `scripts/quantize-modnet-openvino.md`
- Native Helper: `README.md` und `DEPLOY.md` unter `apps/bridge/native/*/`

## Release und Signierung
- Release-Prozess (verbindlich): `docs/RELEASE_PROCESS.md`
- Spickzettel der Befehle: `docs/SHORT_RELEASE_PROCESS.md`
- Signierung macOS: `docs/signing/apple-signing.md`
- Signierung Windows: `docs/signing/windows-signing.md`

## Support
- ATEM am Mac nicht erreichbar (Lokales Netzwerk): `docs/bridge/support/macos-local-network-runbook.md`
- Relay und TLS-Zertifikate: `docs/bridge/support/relay-tls-trust-runbook.md`
- Virtuelle Kamera: `docs/bridge/support/vcam-runbook.md`
- Teams und Zoom: `docs/bridge/support/meeting-apps-teams-zoom.md`
- Display-Helper unter Windows startet nicht: `docs/bridge/support/windows-display-helper-loader-diagnostics.md`
- Fehlerkatalog: `docs/integration/error-catalog.md`
- Verhalten der Nutzerdaten bei Neuinstallation: `docs/bridge/USERDATA_ON_REINSTALL.md`
- Mindestanforderungen (Kundentext): `docs/desktop/reference/minimum-system-requirements-macos.md`, `docs/desktop/reference/minimum-system-requirements-windows.md`

## Sicherheit, Datenschutz und Recht
- Caller-Auth am Relay einrichten: `docs/security/relay-caller-auth-setup.md`
- Datenverkehr über das Relay: `docs/security/relay-data-traffic.md`
- Sicherheit und Zugriff für Kunden: `docs/security/customer-security-access-gdpr.md`
- DSGVO: `docs/security/gdpr-compliance-bewertung-annahme.md`, `docs/security/gdpr-implementation-plan.md`, `docs/security/gdpr-refactoring-tracker.md`
- Risikodokumentation: `docs/security/formale-risikodokumentation-dpia-retention.md`
- Rechtstexte: `docs/legal/README.md`

## Konventionen
- Sprache: Deutsch
- Diagramme: Mermaid
- Security: Risiken und Mitigationen explizit dokumentieren
- Stand-Zeile oben in der Datei, sobald sie gegen den Code geprüft wurde
