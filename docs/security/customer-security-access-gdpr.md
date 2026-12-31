# Broadify Sicherheits-, Zugriffs- und DSGVO-Dokumentation

Stand: 2026-12-31 (gegen Code geprueft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## 1. Ziel und Scope

Diese Dokumentation fasst den aktuellen technischen Stand zu Sicherheit, Zugriff, Fremdzugriff (Remote Access), DSGVO/GDPR, Drittanbietern und Schutzmechanismen zusammen.

Analysierter Scope:

- Bridge Desktop + lokale Bridge (`broadify-bridge`)
- Webapp (`broadify-webapp`, Next.js)
- Relay Server (`broadify-relay`)
- Datenbank/Auth (Supabase Projekt `https://%%%.supabase.co`)
- Hosting/Plattformen: Vercel, Fly.io, Supabase; Sentry nur in der Desktop-App

Hinweis: Keine Rechtsberatung. Diese Bewertung ist technisch-organisatorisch.

## 2. Gesamtarchitektur (Sicherheitsrelevanz)

- Desktop-App (Electron) startet die lokale Bridge, verwaltet Pairing-Code, zeigt Status, pollt Health.
- Bridge (Fastify + WS) steuert Engine/Outputs/Graphics lokal und verbindet sich outbound zum Relay.
- Webapp (Next.js) sendet Commands serverseitig an Relay und nutzt Relay-WS fuer Statusupdates (Graphics, Engine, Meeting).
- Relay (Fly.io) vermittelt Commands zwischen Webapp und Bridge, signiert Commands und stellt JWKS bereit. Wartende Commands legt er samt Payload in Supabase ab (`relay_pending_commands`).
- Supabase liefert Auth, Session, Org-Zuordnung und RLS-gesicherte Datenhaltung.

## 3. Verbindungswege: Polling, WebSocket, Command-Flow

### 3.1 Desktop <-> Bridge (lokal)

- Polling Health: `src/electron/services/bridge-health-check.ts` (2s Intervall, 5s Timeout).
- Desktop ruft Bridge-HTTP Endpoints lokal auf (z. B. `/status`, `/engine/*`, `/outputs`, `/relay/status`).

### 3.2 Webapp -> Relay -> Bridge (Commands)

- Webapp API Route: `/api/bridges/[bridgeId]/command` in `broadify-webapp/app/api/bridges/[bridgeId]/command/route.ts`.
- Route erzwingt Org-Kontext und Org-Bridge-Mapping vor Relay-Forward und prueft das Recht `bridges:command` bzw. `bridges:view_program` (Programmbild ansehen).
- Relay Endpoint: `POST /relay/command` in `broadify-relay/src/index.ts`.
- Bridge empfängt per WS `command`, validiert Signatur/TTL/Replay, verarbeitet via `command-router`.

### 3.3 Webapp <-> Relay WebSocket (Status)

- Hooks `broadify-webapp/hooks/use-relay-graphics-updates.ts`, `use-relay-engine-updates.ts` und `use-relay-meeting-updates.ts`:
  - holen Supabase `access_token`
  - senden `webapp_subscribe { bridgeId, accessToken }`
  - erhalten `bridge_event` (z. B. `graphics_status`)

### 3.4 Pairing

- Desktop generiert 8-stelligen Pairing-Code mit 10 Minuten TTL (`src/electron/services/bridge-pairing.ts`).
- Webapp-Pairing erfolgt manuell (Bridge ID + Pairing Code);
- Pairing-Validation läuft über Relay-Command `bridge_pair_validate`.
- Bei Erfolg verknuepft Webapp die Bridge mit Organisation in Supabase (`organization_bridges`) und registriert den Bridge-Enrollment-Public-Key in `bridge_enrollment_keys`.

## 4. Implementierte Sicherheitsmechanismen

### 4.1 Relay -> Bridge Command-Schutz

- Signierte Commands (EdDSA) im Relay: `broadify-relay/src/index.ts`.
- Bridge-Validierung von `meta`, `scope`, `iat/exp`, `jti` Replay-Schutz: `apps/bridge/src/services/relay-command-security.ts`.
- JWKS-Unterstützung und URL-Härtung (HTTPS, keine privaten IPs fuer JWKS): `apps/bridge/src/services/relay-client.ts`.
- Command-Allowlist: `apps/bridge/src/services/relay-command-allowlist.ts`.

### 4.2 Payload-/Transportschutz

- HTTP body limits und WS payload limits: 2 MB in Bridge und Relay.
- Timeout-Budgets je Command: Relay wartet 5 s auf die Empfangsbestaetigung der Bridge, schnelle Commands haben dort 12 s (`broadify-relay/src/command-timeouts.ts`). Die Webapp rechnet mit mindestens 20 s je API-Aufruf, 22 s Relay-Budget fuer schnelle Commands, 43 s fuer `engine_connect`, 35 s fuer Grafik-Commands (`broadify-webapp/lib/bridge-command-timeouts.ts`).

### 4.2a Bridge -> Relay Auth (Device Enrollment)

- Bridge erzeugt ein lokales Ed25519-Keypair fuer Relay-Authentisierung (`apps/bridge/src/services/relay-bridge-identity.ts`).
- Relay authentisiert enrolled Bridges beim `bridge_hello` per Challenge-Response (Signatur gegen `bridge_enrollment_keys` in Supabase).
- Die Auth greift nur fuer enrolled Bridges. Das globale Erzwingen fuer alle Bridges ist per Default aus (`RELAY_REQUIRE_BRIDGE_HELLO_AUTH=true` schaltet es ein; `broadify-relay/src/index.ts:92-93`).
- Ungepairte Bridges koennen im `pairing-only` Bootstrap-Modus verbinden (nur `bridge_pair_validate`), damit Erst-Pairing auch bei aktiviertem Hard-Enforcement moeglich bleibt.

### 4.2b Webapp -> Relay Auth (Caller-Assertion)

- Die Webapp signiert jeden Command-Request mit einer kurzlebigen Assertion (30 s, Ed25519); der Relay prueft Signatur, TTL, Replay und Payload-Hash. In Produktion per Default verlangt. Einrichtung: `docs/security/relay-caller-auth-setup.md`.
- Die Assertion enthaelt die Rolle des Nutzers. Der Relay leitet daraus keine Rechte ab; die Rechtepruefung liegt in der Webapp-Route.

### 4.3 Lokale Zugriffsschranken

- Route-Guard `local-or-token`: `apps/bridge/src/routes/route-guards.ts`.
  - Ein gesetzter `Origin`-Header muss auf der Allowlist stehen (`apps/bridge/src/routes/origin-allowlist.ts`, erweiterbar ueber `BRIDGE_ALLOWED_ORIGINS`), auch bei Loopback.
  - Loopback-Zugriffe brauchen einen lokalen `Host`-Header (Schutz gegen DNS-Rebinding).
  - Alle anderen Zugriffe brauchen `BRIDGE_API_TOKEN`; der Vergleich ist konstantzeitig. Das Token wird nirgends erzeugt oder gesetzt; ohne Token ist jeder Nicht-Loopback-Zugriff gesperrt.
- Aktiv auf: `/engine/*`, `/ws`, `/logs`, `/config*`, `/status`, `/devices`, `/outputs`, `/video/status`, `/relay/status`, `/graphics/browser-input*`, `/meeting/*`.

### 4.4 Pairing-Secret Handling

- Pairing-Daten werden ueber ENV statt CLI Args an Bridge-Prozess gegeben (`src/electron/services/bridge-process-manager.ts`).

### 4.5 Supabase Auth + RLS

- Webapp nutzt Supabase Session + Org-Kontext fuer Bridge-Operationen.
- Public-Tabellen haben RLS (Row-Level Security Policies) aktiviert.
- Policies fuer Org-Mitgliedschaft/Org-Admin sind vorhanden (u. a. `organization_bridges`, `bridges`, `graphic_*`, `control_*`).

## 5. Weitere Datenfluesse (Meeting, Aufnahme, KI)

Kurzfassung; eine eigene Datenfluss-Doku fehlt noch (Tracker WS-09). Die Rechtstexte unter `docs/legal/` beschreiben diese Verarbeitungen nicht.

### 5.1 Meeting, Kamera, Keying

- Der meeting-helper erfasst das Kamerabild auf dem Bridge-Rechner (macOS-Kamera-Berechtigung), stellt die Person frei und setzt das Programmbild zusammen. Die Verarbeitung laeuft lokal.
- Das Programmbild geht an die virtuelle Kamera (fuer Meeting-Programme), an eine lokale Vorschau und, wenn Zuschauer verbunden sind, als WebRTC-Strom (H.264) an die Webapp. Die TURN-Zugangsdaten dafuer stellt die Webapp aus (`broadify-webapp/services/server/turn-credentials.ts`).
- Gesteuert wird ueber `meeting_*`- und `pgm_*`-Commands auf dem signierten Relay-Weg; Bild und Ton laufen nicht ueber den Relay.

### 5.2 Aufnahme, Upload, Videoeditor

- Der meeting-helper zeichnet Programmbild und Mikrofon lokal auf.
- Nach Opt-in in der Webapp laedt die Bridge fertige Aufnahmen per tus in Supabase Storage. Die Requests an die Webapp sind mit der Bridge-Identitaet signiert (`apps/bridge/src/services/postpro/recording-upload-service.ts`).
- Ein externer Postpro-Worker (ausserhalb der drei Repos) verarbeitet die Aufnahmen fuer den Videoeditor (Transkription, Render).

### 5.3 KI-Funktionen

- Die Webapp ruft Claude auf: direkt bei Anthropic, alternativ ueber Vertex oder Bedrock (`broadify-webapp/services/server/claude-model.ts`).
- An den Anbieter gehen je nach Funktion Chatnachrichten und das aktuelle Template, hochgeladene PDFs, Seitenkontext und Transkripttext.
- Conversation Intelligence: Die Bridge erkennt laufende Calls an der Nutzung der virtuellen Kamera (`apps/bridge/src/services/intelligence/call-detector.ts`) und laedt Nutzungsprotokolle auf die Plattform.

## 6. Drittanbieter und Datenfluesse

Diese Tabelle ist die Arbeitsgrundlage fuer die Subprozessorenliste; der Inhalt ist mit der Rechtspruefung abzustimmen.

| Anbieter | Zweck | Potentielle Datenarten | Relevanz |
| --- | --- | --- | --- |
| Supabase | Auth, DB, REST, RLS, Storage | User-/Org-Daten, Bridge-Zuordnungen, Presets/Configs, wartende Relay-Commands samt Payload (`relay_pending_commands`, Loeschung nach 1 Stunde), hochgeladene Aufnahmen | Kernsystem |
| Fly.io | Hosting Relay | Bridge-IDs, orgId, Command-Metadaten, Payloads | Remote-Steuerpfad |
| Vercel | Hosting Webapp | Session-Cookies/Tokens (serverseitig), API-Traffic | Frontend/Backend |
| Sentry (nur Electron, EU-Ingest) | Error Monitoring der Desktop-App | Fehlerkontext, potenziell technische Metadaten; immer aktiv, keine Scrubbing-Konfiguration, kein Opt-in/Opt-out | Observability |
| Stripe | Abo und Zahlung | Kunden-, Abo- und Zahlungsdaten | Billing |
| Anthropic (alternativ Google Vertex oder AWS Bedrock) | KI-Funktionen (Claude) | Chatnachrichten, Templates, PDFs, Seitenkontext, Transkripttext | KI |
| Cloudflare TURN (alternativ eigener TURN-Dienst per TURN-REST) | WebRTC-Verbindungsaufbau fuer den Programmstrom | IP-Adressen, weitergeleiteter Medienstrom | Live-Vorschau |
| Resend | E-Mail-Versand | E-Mail-Adressen, Mail-Inhalte | Kommunikation |
| Pushover | interne Alarme (z. B. "Nutzer online") | Inhalt der Alarmmeldung | Betrieb |
| GitHub | Release-Infos (Webapp-Endpoint) und Update-Pruefung der Desktop-App (15 s nach Start, danach alle 6 Stunden) | Versions-/Artifact-Metadaten, IP-Adresse des Bridge-Rechners | Nebenpfad |
| Postpro-Worker (extern) | Transkription und Render fuer den Videoeditor | Aufnahmen, Transkripte | Videoeditor |

Hinweis: Fuer Auftragsverarbeitung (Art. 28), Drittlandtransfer (Art. 44), TOMs und SCC ist ein separates juristisch abgestimmtes AV-/Transfer-Paket erforderlich.
