# Bridge Subsystem – Relay & Command Router

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Zweck
Dieses Subsystem nimmt Commands aus dem Relay (WebSocket) entgegen, prüft sie und dispatcht sie an die internen Services. Der Command Router bedient alle 101 Commands der Allowlist (Engine, Graphics, Meeting, PGM, Companion, Verbindungen, Stream Deck, Steckdosen, Canon XC). Aufrufer sind der RelayClient und der Stream-Deck-Manager (Tastendruck löst einen Command aus); die HTTP-Routen nutzen den Router nicht.

## Verantwortlichkeiten
- WebSocket‑Verbindung zum Relay (Outbound)
- Empfang, Parsing und Fehlerbehandlung von Relay‑Messages
- Signatur-, Allowlist- und Replay-Prüfung vor der Ausführung
- Einreihen in Lanes, Dedup über `requestId`, Async-Operationen, Outbox für Antworten nach einem Verbindungsabbruch
- Logging von Command-Name, `requestId` und Laufzeit (keine Payloads)
- Dispatch auf den Command Router
- Einheitliches Command‑Result an den Relay zurücksenden

## Hauptkomponenten
- `apps/bridge/src/services/relay-client.ts`
- `apps/bridge/src/services/command-router.ts`
- `apps/bridge/src/services/relay-command-schemas.ts`
- `apps/bridge/src/services/relay-command-allowlist.ts` (101 Commands)
- `apps/bridge/src/services/relay-command-policy.ts` (Timeout-Klasse, Lane, Replay-Regel je Command)
- `apps/bridge/src/services/relay-command-security.ts` (Signaturprüfung)
- `apps/bridge/src/services/relay-result-outbox.ts`
- `apps/bridge/src/services/relay-bridge-identity.ts`

## Ablauf (Mermaid)
```mermaid
sequenceDiagram
  participant Relay as Relay Server
  participant RC as RelayClient
  participant CR as CommandRouter
  participant SVC as Services

  Relay->>RC: {type: "command", requestId, sequence, command, payload, meta, signature}
  RC->>RC: Signatur, TTL/jti, Allowlist
  RC-->>Relay: command_received
  RC-->>Relay: command_queued (Lane, queuePosition)
  RC-->>Relay: command_started
  RC->>CR: handleCommand(command, payload)
  CR->>SVC: Engine, Graphics, Meeting, PGM, ...
  CR-->>RC: {success, data|error, errorCode}
  RC-->>Relay: {type: "command_result", ...}
```

Ergänzungen zum Ablauf (Einzelheiten in `docs/bridge/features/relay-protocol.md`):
- Unbekannte oder nicht gültig signierte Commands erhalten kein `command_received`, sondern ein `command_result` mit Fehler.
- Side-effecting Commands laufen je Lane seriell, höchstens 8 wartende Commands je Lane (sonst `queue_overflow`); Read-only Commands laufen begrenzt parallel.
- Eine doppelte `requestId` wird aus dem Ergebnis-Cache bzw. mit dem laufenden Ergebnis beantwortet und nicht erneut ausgeführt.
- Async-Commands antworten mit `operation_accepted` und später `operation_result`.
- Antworten, die wegen eines Verbindungsabbruchs nicht hinausgingen, hält die Outbox bis zur nächsten Verbindung.

## Security & Risiken
- **Untrusted Payloads:** Relay ist extern. Payloads werden downstream via Zod validiert
  (non-graphics im `CommandRouter`, graphics im `GraphicsManager`). Ausnahme:
  `streamdeck_set_page`, `streamdeck_press` und `power_socket_*` lesen ihre Felder
  mit einfachen Typprüfungen ohne Zod-Schema.
- **Signatur:** Commands sind signiert; Bridge verifiziert Signatur, TTL und Replay‑Schutz.
- **Transport:** Relay‑Verbindung ist WebSocket; Reconnect mit Backoff.
- **Pairing:** `bridge_pair_validate` prüft Code + Ablaufzeit aus dem Bridge‑Context (keine Secrets loggen).

## Fehlerbehandlung
- JSON Parse Errors werden geloggt und verworfen.
- Unbekannte Message‑Types führen zu Warnungen.
- Command‑Errors führen zu `command_result` mit `success=false`.

## Commands
Quelle ist die Allowlist `apps/bridge/src/services/relay-command-allowlist.ts`. Gruppen nach Präfix:
`meeting_*` (44), `pgm_*` (11), `graphics_*` (9), `engine_*` (8), `canon_xc_*` (7),
`streamdeck_*` (6), `companion_*` (5), `power_socket_*` (5), dazu `bridge_pair_validate`,
`get_status`, `list_outputs`, `mode_activate`, `connections_get`, `connection_set_desired`.

## Relevante Dateien
- `apps/bridge/src/services/relay-client.ts`
- `apps/bridge/src/services/command-router.ts`
