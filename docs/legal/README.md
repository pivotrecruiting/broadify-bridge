# Broadify Legal Docs (Desktop App + Relay) - Entwurfsset

Stand: 2026-12-31 (gegen Code geprueft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

Hinweis: Dieses Set ist ein technisch abgestimmter Entwurf und keine Rechtsberatung. Die finale Freigabe sollte durch einen IT-/Medienrechtsanwalt erfolgen.

## Welche Fassung gilt

Es gibt drei Fassungen derselben Rechtstexte. Veroeffentlicht ist nur Fassung C.

| Fassung | Ort | Stand | Rolle |
| --- | --- | --- | --- |
| A | dieses Verzeichnis (`docs/legal/*.md`), mit Platzhaltern wie `[LEGAL_ENTITY_NAME]` | 2026-02-25 | Ur-Entwurf, nie veroeffentlicht |
| B | `broadify-webapp/content/legal/*.md`, mit Firmendaten | 2026-03-08 (Datenschutzhinweise: 2026-12-23) | Zwischenstand, wird von keinem Code gelesen |
| C | `broadify-webapp/public/assets/legals/*.docx`, "Version 1.0, Stand 24.03.2026" | 2026-03-24 | wird ueber `/recht` ausgeliefert |

- Die Webapp liefert drei Dokumente als DOCX-Download aus: EULA, Datenschutzhinweise, Security & Remote Control (`broadify-webapp/app/(pages)/recht/_lib/legal-documents.ts`, Route `/recht/download/<slug>`).
- Der Technische Anhang ist dort nicht eingetragen. Der Link `/recht/technischer-anhang-broadify-bridge` aus dem Desktop-Onboarding (`src/ui/components/OnboardingDialog.tsx`) und dem Download-Dialog der Webapp hat deshalb kein Ziel.
- Aenderungen an den Markdown-Fassungen A und B erreichen die Nutzer nicht.
- Keine der drei Fassungen bildet den heutigen Datenfluss vollstaendig ab (siehe "Wichtige technische Fakten"). Welche Fassung als einzige Quelle bestehen bleibt, ist offen und gehoert in die Rechtspruefung. Bis dahin bleiben die vier Texte dieses Verzeichnisses unveraendert.

## Zweck

Dieses Verzeichnis trennt die rechtlich relevanten Texte fuer die installierbare Broadify-Desktop-Software (Electron + lokale Bridge + Relay-Remote-Steuerung) von den bestehenden Webseiten-/WebApp-Dokumenten.

Die Entwuerfe basieren auf:

- `docs/security/customer-security-access-gdpr.md`
- `docs/security/relay-data-traffic.md`
- `docs/security/formale-risikodokumentation-dpia-retention.md`
- dem Code-Stand vom Februar 2026 in `src/electron/*` und `apps/bridge/src/*`

## Dokumentenmatrix

1. `software-nutzungsbedingungen-eula-broadify-bridge.md`
   - Eigene Software-Nutzungsbedingungen (EULA / Software-AGB)
   - Deckt Installation, lokale Services, Remote-Steuerung, Haftung, Sicherheitspflichten ab

2. `datenschutzerklaerung-desktop-app-und-relay.md`
   - Datenschutztext fuer Desktop-App + lokale Bridge + Relay-Verarbeitung

3. `security-und-remote-control-transparenz.md`
   - Technischer Transparenztext fuer Kunden (kein Ersatz fuer EULA/Datenschutz)
   - Beschreibt Remote-Command-Architektur, Sicherheitsmechanismen, Restrisiken, Pflichten des Nutzers

4. `technischer-anhang-verbindungsmechanismen-systemzugriffe-und-lokale-speicherung.md`
   - Technischer Transparenzanhang mit Verbindungsmechanismen, System-/Hardwareabfragen, lokalen Dateien und Hilfsprozessen
   - Stand Februar 2026; Routen, Kanaele, Hilfsprozesse und lokale Dateien sind seitdem gewachsen. Eine inhaltsgleiche Kopie liegt in `broadify-webapp/content/legal/technischer-anhang-broadify-bridge.md`.

Nicht vorhanden: eine AVV-Pruefmatrix (AVV/DPA, TOMs, Subprozessoren, SCC). Die Aufgabe steht im Tracker (`docs/security/gdpr-refactoring-tracker.md`, WS-10).

Die frueheren Textbausteine fuer Download und Onboarding wurden entfernt. Die gueltigen Texte stehen im Code (`src/ui/components/OnboardingDialog.tsx`, `broadify-webapp/components/get-app-button.tsx`); die nicht umgesetzten Vorschlaege stehen im Tracker (WS-09).

## Wichtige technische Fakten (aus dem Code)

- Desktop-App startet lokal eine Bridge (Fastify + WebSocket).
- Default-Bind ist lokal (`127.0.0.1`), LAN-Modi sind optional konfigurierbar.
- Relay-Remote-Steuerung ist Teil des Produktmodells (WebApp -> Relay -> Bridge).
- Relay-Commands sind signiert; Bridge validiert Signatur, TTL und Replay-Schutz.
- Der Relay speichert wartende Commands samt Payload in Supabase (`relay_pending_commands`); ein Job loescht Zeilen nach einer Stunde.
- Pairing-Code ist kurzlebig (8 Zeichen, 10 Minuten) und wird lokal generiert/angezeigt.
- Lokale Logs werden gespeichert. Sentry ist im Desktop Main + Renderer immer initialisiert (EU-Ingest, ohne Scrubbing-Konfiguration, ohne Opt-in/Opt-out). Die Webapp nutzt kein Sentry.
- Die App speichert lokale Identifikatoren/Profile (u. a. Bridge-ID, Bridge-Name, Terms-Accepted-Timestamp ohne Dokumentversion).
- Die Bridge nutzt mehrere Verbindungsmechanismen (lokales HTTP/WS, Relay-WSS, lokales TCP-IPC fuer Graphics, Shared-Memory FrameBus, direkte Engine-Verbindungen).
- Die Software liest system- und hardwarebezogene Informationen (z. B. Netzwerkinterfaces, Ports, Displays, USB-/Capture-Geraete) fuer Betrieb und Konfiguration.

Seit Februar 2026 hinzugekommen und in den Texten dieses Verzeichnisses nicht beschrieben:

- Kamera-Erfassung und Keying auf dem Bridge-Rechner (meeting-helper mit Kamera-Berechtigung) und eine virtuelle Kamera fuer Meeting-Programme.
- WebRTC-Programmstrom an Zuschauer, mit TURN-Zugangsdaten aus der Webapp.
- Aufnahmen auf dem Bridge-Rechner und deren Upload auf die Plattform nach Opt-in in der Webapp (`apps/bridge/src/services/postpro/recording-upload-service.ts`).
- Conversation Intelligence: Erkennung laufender Calls ueber die Nutzung der virtuellen Kamera (`apps/bridge/src/services/intelligence/call-detector.ts`) und Upload von Nutzungsprotokollen.
- Update-Pruefung gegen GitHub Releases (15 s nach Start, danach alle 6 Stunden; `src/electron/services/app-updater.ts`).
- Autostart bei Anmeldung (`src/electron/services/launch-at-login.ts`).
- macOS-Berechtigung "Lokales Netzwerk" (`electron-builder.json`).

## Offene Pflichtangaben vor produktiver Nutzung (Legal/Privacy)

Die Firmendaten sind in Fassung B und C gesetzt (broadify GmbH, Bahnhofweg 7, 78333 Stockach, `office@broadify.de`); in Fassung A stehen weiter Platzhalter.

Weiter offen:

- B2B/B2C-Zielgruppe und passende Klauselvariante
- konkrete Subprozessorenliste inkl. Standorte (Arbeitsgrundlage: `docs/security/customer-security-access-gdpr.md` Abschnitt 6)
- Rechtsgrundlagen je Verarbeitung (Art. 6 DSGVO) final abstimmen
- Aufbewahrungsfristen final (Backend/Logs/Audits) mit Betrieb abgleichen
- Sentry-Konfiguration (Scrubbing, Opt-in/Opt-out)
- Incident/Breach-Prozess, Support-SLA, Security-Kontakte
- Exportkontrolle / sanktionierte Nutzung (falls relevant)

## Rollout-Stand

1. EULA finalisieren (inkl. B2B/B2C-Variante): offen, Rechtspruefung.
2. Datenschutztext fuer App/Relay finalisieren: offen, Rechtspruefung.
3. Download-Modal und App-Onboarding auf die neuen Dokumente umstellen: Desktop-Onboarding erledigt (Links auf `/recht/*` und Checkbox in `src/ui/components/OnboardingDialog.tsx`). Der Download-Dialog der Webapp hat Links, aber keine Zustimmungs-Checkbox.
4. AVV/TOMs/Subprozessorenpaket vorbereiten (B2B): offen.
5. Security-Transparenzseite veroeffentlichen und in Support/Onboarding verlinken: als DOCX unter `/recht` verfuegbar; die Seite bezeichnet die Dokumente dort als "Vorlaeufiger Entwurf".
