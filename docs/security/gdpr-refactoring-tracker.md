# GDPR Refactoring Tracker (Bridge + Relay + WebApp)

Stand: 2026-12-31 (gegen Code geprueft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)
Status: Arbeitsliste der offenen Sicherheits- und DSGVO-Arbeiten

Hinweis: Technischer Refaktorisierungs- und Haertungsplan (keine Rechtsberatung). Diese Datei ist die einzige Arbeitsliste fuer offene Punkte; der fruehere Phasenplan (`gdpr-implementation-plan.md`) und die Annahme-Bewertung (`gdpr-compliance-bewertung-annahme.md`) wurden am 2026-12-31 entfernt. Erledigte Workstreams stehen nur noch als Kurzliste in Abschnitt 3.

Repos: `broadify-bridge` (Desktop + Bridge), `broadify-relay`, `broadify-webapp`.

## 1. Festgelegte Entscheidungen (verbindlich)

Diese Punkte sind fuer den Refactor gesetzt:

- Pairing-Token wird nur in der Bridge angezeigt (lokal), nicht ueber WebApp-Links/URL-Parameter transportiert.
- WebApp Pairing erfolgt manuell: User kopiert `bridgeId` und `pairingCode` in die WebApp.
- Bridge-Authentisierung gegen Relay erfolgt mit Bridge-Keypair (kein PSK).
- Audit-Events duerfen in Supabase gespeichert werden.
- Security-Massnahmen duerfen keine wahrnehmbare Latenz im Command-Flow verursachen.
- Read-only Bridge-Endpoints werden geschuetzt, wenn das ohne Funktionsverlust/Performance-Einbruch moeglich ist (Loopback-Betrieb darf unveraendert bleiben).

## 2. Best-Practice Entscheidung: Audit-Store (Supabase)

Gilt fuer WS-06 (offen).

Empfehlung:

- Supabase als append-only Audit-Store (eigene Tabelle, minimierte Metadaten, keine Payloads).
- Asynchrones Schreiben (non-blocking) aus dem Relay:
  - Command-Response wird nicht auf Audit-Insert warten.
  - Audit-Events werden in In-Memory Queue gesammelt und gebatcht geschrieben.
- Bei Insert-Fehlern: Retry + Fehler-Metrik + degradierter Betrieb ohne Command-Blockade.

Warum:

- Gute Auditierbarkeit mit vorhandener Infrastruktur.
- Kein Einfluss auf die User-Latenz im Command-Flow.
- Nachvollziehbare Retention/Purge-Strategie in derselben Plattform moeglich.

## 3. Verifizierter Ist-Stand

### Umgesetzt (im Code belegt)

- Relay Caller-Assertion (WebApp-Server -> Relay): Signatur, TTL, Replay (`jti`) und Payload-Hash. In Produktion per Default verlangt (`NODE_ENV=production` und `RELAY_REQUIRE_CALLER_ASSERTION` nicht `false`): `broadify-relay/src/index.ts:94-97`, `broadify-webapp/services/server/relay-caller-assertion.ts:9-12`. Einrichtung: `docs/security/relay-caller-auth-setup.md`.
- Relay -> Bridge Command-Signatur, Scope, TTL, Replay-Schutz: `apps/bridge/src/services/relay-command-security.ts`.
- Bridge Command-Allowlist: `apps/bridge/src/services/relay-command-allowlist.ts`.
- Device Enrollment: Bridge-Keypair (Ed25519), Registrierung des Public Keys beim Pairing (`bridge_enrollment_keys`), `bridge_hello` Challenge-Response fuer enrolled Bridges.
- Pairing nur manuell (Bridge ID + Pairing Code), kein Pairing-Secret in URLs; Pairing-Secret wird Bridge-seitig per ENV statt argv uebergeben.
- Bridge-HTTP/WS-Endpoints hinter `enforceLocalOrToken()`. Der Guard prueft zusaetzlich den `Origin`-Header gegen eine Allowlist und bei Loopback den `Host`-Header (DNS-Rebinding-Schutz); der Token-Vergleich ist konstantzeitig: `apps/bridge/src/routes/route-guards.ts:15-19, 45-77`, `apps/bridge/src/routes/origin-allowlist.ts`.
- Payload-Limits (2 MB) und Timeout-Budgets je Command.
- Caller-Assertion enthaelt `role` (`broadify-webapp/services/server/relay-caller-assertion.ts`).
- Loeschpfad fuer Konten mit eigenem Protokoll (`internal.account_deletion_events`, Migration `broadify-webapp/supabase/migrations/20260803120200_add_account_deletion_audit_log.sql`).
- `relay_pending_commands`: Aufraeum-Job per pg_cron alle 15 Minuten, loescht Zeilen aelter als 1 Stunde (`broadify-webapp/supabase/migrations/20261027090000_relay_pending_commands_table_cleanup.sql`).

### Offene Gaps

- Globales Erzwingen der Bridge-Auth beim `bridge_hello` ist per Default aus (`RELAY_REQUIRE_BRIDGE_HELLO_AUTH`, `broadify-relay/src/index.ts:92-93`); die Auth greift nur fuer enrolled Bridges.
- `BRIDGE_API_TOKEN` wird nur gelesen, nirgends erzeugt oder provisioniert. Ohne Token ist jeder Nicht-Loopback-Zugriff gesperrt (`route-guards.ts:66-69`).
- Der Relay prueft `role` nur auf den Typ String (`broadify-relay/src/index.ts:441-457`) und leitet daraus keine Rechte ab. Die Rechtepruefung liegt allein in der Webapp-Route (`broadify-webapp/app/api/bridges/[bridgeId]/command/route.ts`, Rechte `bridges:command` und `bridges:view_program`).
- Nicht alle Relay-Commands sind per Zod validiert: `streamdeck_set_page`, `streamdeck_press` und `power_socket_*` lesen das Payload per Hand (`apps/bridge/src/services/command-router.ts`).
- Keine allgemeine Audit-Tabelle (WS-06).
- Sentry in der Desktop-App: immer aktiv, ohne `beforeSend`/Scrubbing-Konfiguration, ohne Opt-in/Opt-out (`src/electron/main.ts:122-125`, `src/ui/main.tsx:7-9`).

## 4. Zielbild (dieser Refactor)

1. Kein Pairing-Secret in URLs, Browser-History oder Share-Links. (erreicht)
2. Relay signiert Commands nur fuer kryptografisch authentisierte WebApp-Server-Caller. (erreicht, in Produktion per Default)
3. Bridge kann sich am Relay kryptografisch als enrolled Device ausweisen (Keypair). (erreicht fuer enrolled Bridges; globales Erzwingen offen)
4. Bridge-HTTP/WS Endpoints sind standardisiert klassifiziert und geschuetzt (local-or-token). (Schutz erreicht, Klassifizierungs-Doku offen)
5. Audit-Events sind minimal, strukturiert, querybar und retention-faehig (Supabase), ohne Payloads. (offen)
6. Alle neuen Sicherheitschecks bleiben latenzneutral (lokale Verifikation, asynchrones Audit).

## 5. Latenz- und Performance-Gelaender (verbindlich)

Diese Grenzen gelten fuer alle Umsetzungen:

- Keine zusaetzlichen externen Netzwerk-Calls im hot path pro Relay-Command zur Caller-Authentisierung.
- Keine synchrone Audit-DB-Schreibpflicht vor Command-Response.
- Signaturpruefungen nur lokal im Prozess (Relay/Bridge).
- Bridge Loopback-Requests bleiben ohne Zusatzkosten funktional.

Messbare Guardrails (Zielwerte):

- Relay Caller-Assertion Verifikation: p95 < 1 ms pro Request (ohne DB-Check).
- Bridge `bridge_hello` Challenge-Verify: nur beim Connect/Reconnect, nicht pro Command.
- Audit-Insert: asynchron, kein Einfluss auf HTTP-Response-Zeit.

## 6. Workstreams und Tracker (nur offene Punkte)

Status-Legende:

- `TODO` noch offen
- `IN_PROGRESS` in Arbeit
- `DONE` umgesetzt/verifiziert
- `BLOCKED` blockiert

Erledigt und hier gestrichen: WS-00 (Doku-Korrektur), der Kern von WS-01 (Pairing ohne URL-Parameter), WS-03 (Relay Caller Authentication) und WS-04 (Device Enrollment + `bridge_hello` Auth). Reste daraus stehen unten.

### WS-01 Pairing UX (Reste)

#### WebApp (`broadify-webapp`)

- [ ] Optional: Paste-UX verbessern (z. B. "Bridge ID" und "Pairing Code" getrennte Inputs bleiben)
- [ ] Tests fuer Pairing-Dialog / manuelles Pairing (kein Auto-Open via URL)

#### Bridge Desktop (`broadify-bridge`)

- [ ] Pairing-Dialog/Bridge-UI Texte explizit auf "manuell kopieren" anpassen
- [ ] Sicherstellen, dass keine Share-Link-Generierung mit Parametern existiert (falls vorhanden/alt)

### WS-02 Bridge Endpoint Hardening (Reste)

Erledigt: alle Routen hinter `enforceLocalOrToken()`, timing-safe Token-Vergleich, Origin-Allowlist und Host-Pruefung (`apps/bridge/src/routes/route-guards.ts`).

- [ ] Route-Schutz als wiederverwendbares Muster definieren (pro Route-Gruppe statt Copy/Paste)
- [ ] `BRIDGE_API_TOKEN` Erzeugung/Provisionierung definieren (aktuell nur gelesen, nicht gesetzt)
- [ ] Doku-Tabelle "Endpoint-Klassifizierung" (read/write + Schutzlevel) erstellen

Akzeptanz:

- Lokale Electron-Desktop-Nutzung bleibt unveraendert schnell/funktional.
- LAN-/Remote-Zugriffe auf geschuetzte Endpoints nur mit Token.

### WS-03 / WS-04 Schluesselverwaltung (Reste)

- [ ] Key-Management fuer WebApp-Signing-Key definieren (private key nur serverseitig)
- [ ] Key Rotation Strategie fuer Bridge-Enrollment-Keys definieren
- [ ] Entscheidung: `RELAY_REQUIRE_BRIDGE_HELLO_AUTH=true` global setzen (ungepairte Bridges nutzen dann den `pairing-only` Bootstrap-Pfad, nur `bridge_pair_validate`)

### WS-05 Rollenmodell fuer Bridge-Commands (RBAC -> Scopes)

Ziel: Rollen wirken auf Remote-Commands technisch durchgaengig.

- [ ] Command-Matrix definieren (`viewer/member/admin/owner`); heute unterscheidet die Webapp-Route nur `bridges:command` und `bridges:view_program`
- [x] WebApp Server liefert `role` in Caller-Assertion
- [ ] Relay mappt Rolle auf erlaubte Commands/Scopes (heute nur Typpruefung des Claims)
- [ ] Bridge Scope-Checks ggf. erweitern (falls feinere Scopes eingefuehrt werden)
- [ ] Negativtests fuer unerlaubte Rollen pflegen

Empfohlene Start-Matrix:

- `viewer`: `get_status`, `engine_get_status`, `engine_get_macros`, `graphics_list`
- `member`: plus `graphics_send/update/remove`
- `admin/owner`: plus `engine_connect/disconnect`, `graphics_configure_outputs`, Pairing/Admin-Aktionen

Die Matrix stammt vom Februar und deckt die seither hinzugekommenen Command-Gruppen (`meeting_*`, `pgm_*`, `canon_*`, `streamdeck_*`, `companion_*`, `power_*`) nicht ab.

Akzeptanz:

- Unerlaubte Commands werden vor Signierung (Relay) abgelehnt.
- Bridge akzeptiert nur Scopes passend zum Command.

### WS-06 Audit Logging (Supabase, append-only, non-blocking)

Ziel: Auditierbarkeit fuer Remote Access ohne Payload-Leak und ohne Latenzaufschlag.

Ist-Stand: In `broadify-webapp/supabase/migrations` gibt es nur das Protokoll der Kontoloeschung (`20260803120200_add_account_deletion_audit_log.sql`), keine allgemeine Audit-Tabelle.

#### Datenmodell

- [ ] `audit_events` Tabelle in Supabase entwerfen (append-only)
- [ ] Minimale Felder definieren:
  - `event_type`
  - `timestamp`
  - `request_id`
  - `session_id` (optional / Phase 2 JIT)
  - `actor_user_id`
  - `org_id`
  - `bridge_id`
  - `command`
  - `result` (success/failure)
  - `error_code` (optional)
  - `source` (`relay`, `webapp`, `bridge`)
  - `metadata` (streng minimiert)
- [ ] Keine Payloads, keine Pairing-Secrets, keine Access Tokens speichern

#### Schreibpfad (Relay)

- [ ] In-Memory Queue + Batch Insert implementieren
- [ ] Retry/Backoff fuer Insert-Fehler
- [ ] Queue-Overflow Verhalten definieren (droppen + alert statt Command blocken)
- [ ] Metriken/Logs fuer Audit-Pipeline-Health

#### Zugriff / Governance

- [ ] Strenge RLS/Service-Role-only Insert Strategie definieren
- [ ] Read-Pfade fuer Admin/Audit nur ueber serverseitige APIs
- [ ] Retention/Purge Job planen

Akzeptanz:

- Audit-Events querybar nach `org_id`, `bridge_id`, `actor_user_id`, `request_id`.
- Kein Payload-Leak in Audit-Tabelle.
- Relay-Response wartet nicht auf Audit-Insert.

### WS-07 Retention / DSAR / Compliance-Betrieb (operationalisieren)

Ziel: Dokumentierte Regeln in technische und organisatorische Prozesse ueberfuehren.

Vorhanden: Loeschpfad fuer Konten (`internal.account_deletion_events`), Aufraeum-Job fuer `relay_pending_commands` (siehe Abschnitt 3).

- [ ] Retention-Matrix aus `formale-risikodokumentation-dpia-retention.md` in umsetzbare Jobs/Runbooks uebertragen
- [ ] Purge-Jobs definieren (Audit, Betriebslogs, Security-Logs)
- [ ] Legal-Hold / Incident-Hold Prozess definieren
- [ ] DSAR Export-Prozess (Supabase + App-Daten + Audit-Nachweise) spezifizieren
- [ ] DSAR Loesch-/Anonymisierungsstrategie pro Datenklasse definieren
- [ ] Backup/Restore Runbook inkl. Re-Deletion nach Restore dokumentieren
- [ ] Speicherdauer von `relay_pending_commands` (heute 1 Stunde per Cron, Payload inklusive) und der lokalen Logs in die Retention-Regeln und Rechtstexte uebernehmen

Akzeptanz:

- Test-DSAR innerhalb SLA durchfuehrbar.
- Retention/Purge nachweisbar (Reports/Logs).

### WS-08 Phase-2 Backlog (spaeter, aber vorbereiten)

Ziel: Enterprise-Hardening.

- [ ] mTLS Bridge <-> Relay (mit Rotation) planen
- [ ] Just-in-Time Remote Access mit lokaler Zustimmung planen
- [ ] Rate Limits pro Org/Bridge/Command planen
- [ ] Fine-grained Response Minimization planen

### WS-09 Sentry, Datenfluss-Doku, Zustimmung (neu, 2026-12-31)

- [ ] Sentry in der Desktop-App: Scrubbing (`beforeSend`) konfigurieren und Opt-in/Opt-out entscheiden
- [ ] Datenfluss-Doku fuer Meeting, Kamera, Keying, Aufnahme, Upload und KI-Funktionen schreiben (heute nur Kurzfassung in `customer-security-access-gdpr.md` Abschnitt 5)
- [ ] Download-Dialog der Webapp: Zustimmungs-Checkbox (heute nur Links, `broadify-webapp/components/get-app-button.tsx`); mit der Rechtspruefung abstimmen
- [ ] Serverseitiger Zustimmungsnachweis (Zeitstempel, Dokumentversion, Nutzer) und erneute Zustimmung bei wesentlichen Aenderungen; heute speichert nur die Desktop-App `termsAcceptedAt` lokal, ohne Dokumentversion
- [ ] In-App-Hinweis "Remote-Steuerung aktiv" in der Desktop-App pruefen (Vorschlag aus den entfernten Textbausteinen, nicht umgesetzt)

### WS-10 Fehlende Dokumente (uebernommen aus dem entfernten Phasenplan)

- [ ] Threat Model (Assets, Entry Points, Trust Boundaries)
- [ ] Data Retention Policy
- [ ] Incident Response Plan (inkl. Breach-Meldung nach Art. 33)
- [ ] AV-Vertrag + Subprozessorenliste (Grundlage: Tabelle in `customer-security-access-gdpr.md` Abschnitt 6)
- [ ] Verzeichnis der Verarbeitungstaetigkeiten (Art. 30)
- [ ] Bewertung Drittlandtransfer (Art. 44, SCC/TIA)
- [ ] Security Test Plan (PenTest, SAST/DAST)

## 7. Tracking-Tabelle (Kurzstatus)

| ID    | Thema                                        | Prioritaet | Status | Repo(s)                                          | Abhaengigkeiten    |
| ----- | -------------------------------------------- | ---------- | ------ | ------------------------------------------------ | ------------------ |
| WS-03 | Relay Caller Auth                            | P0         | DONE   | `broadify-webapp`, `broadify-relay`              | Rest: Key mgmt     |
| WS-04 | Bridge Keypair + `bridge_hello` Auth         | P0         | DONE   | `broadify-bridge`, `broadify-relay`, `broadify-webapp` | Rest: Rotation, globales Erzwingen |
| WS-01 | Pairing URL Removal + manual UX              | P1         | DONE   | `broadify-webapp`, `broadify-bridge`             | Reste siehe oben   |
| WS-02 | Bridge Endpoint Hardening                    | P1         | DONE   | `broadify-bridge`                                | Rest: Token provisioning, Klassifizierung |
| WS-06 | Audit Logging in Supabase                    | P1         | TODO   | `broadify-relay`, `broadify-webapp`, Supabase    | Audit schema       |
| WS-09 | Sentry, Datenfluss-Doku, Zustimmung          | P1         | TODO   | alle                                             | Rechtspruefung     |
| WS-05 | Rollen -> Scopes                             | P2         | TODO   | `broadify-webapp`, `broadify-relay`, `broadify-bridge` | Command-Matrix |
| WS-07 | Retention/DSAR Betrieb                       | P2         | TODO   | `broadify-webapp`, ops/docs, Supabase            | Audit + policy     |
| WS-10 | Fehlende Dokumente                           | P2         | TODO   | docs                                             | Rechtspruefung     |
| WS-08 | Enterprise Hardening (mTLS/JIT/Rate limits)  | P3         | TODO   | alle                                             | WS-03/WS-04        |

## 8. Test- und Abnahmeplan (kompakt)

Abgleich mit den vorhandenen automatischen Tests am 2026-12-31. Ein Haken heisst: Es gibt einen Test, der genau diesen Fall prueft. Die Tests wurden fuer diesen Abgleich gelesen, nicht ausgefuehrt.

### Security Tests

- [ ] Relay lehnt `/relay/command` ohne Assertion ab (`401`); kein Test in `broadify-relay/src/*.test.ts` gefunden
- [ ] Relay lehnt Replay-Assertion (`jti`) ab; kein Test gefunden
- [ ] Relay lehnt `payload_hash`-Mismatch ab; kein Test gefunden
- [ ] Relay lehnt `bridge_hello` ohne gueltigen Signatur-Proof ab (nach Aktivierung globales Hard-Enforcement oder fuer enrolled Bridges); kein Test gefunden
- [x] Bridge lehnt unbekannte Commands ab (`apps/bridge/src/services/relay-command-allowlist.test.ts`)
- [x] Bridge lehnt ungueltige Scopes, abgelaufene und wiederholte Commands ab (`apps/bridge/src/services/relay-command-security.test.ts`)
- [x] Nicht-lokaler Zugriff ohne bzw. mit falschem Token wird blockiert; fremder `Origin` und fremder `Host` werden abgelehnt (`apps/bridge/src/routes/route-guards.test.ts`)

### Regression / UX

- [ ] Manuelles Pairing funktioniert weiterhin end-to-end
- [ ] Keine Pairing-Daten in URL/Hash werden verarbeitet
- [x] Loopback-Zugriff ohne Token bleibt erlaubt (`apps/bridge/src/routes/route-guards.test.ts`)
- [ ] Keine merkbare Verlangsamung im Remote-Command-Flow

### Observability / Audit

- [ ] Audit-Event pro Remote-Command vorhanden (minimal, ohne Payload)
- [ ] Query nach `request_id` korreliert Command-Flow
- [ ] Audit-Insert-Fehler erzeugen Alert/Metrik, blockieren aber keinen Command

## 9. Offene Architekturentscheidungen (nur wenn waehrend Umsetzung noetig)

Bereits entschieden:

- Bridge Keypair
- Manuelles Pairing ohne URL-Parameter
- Supabase als Audit-Store

Nur noch bei Bedarf klaeren:

- [ ] Audit-Queue persistieren (optional) oder In-Memory + Telemetrie ausreichend
- [ ] Key Rotation UX fuer Bridge (transparent vs admin-initiiert)
