# Bridge – Architektur & Struktur

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Kurzüberblick
Die Bridge ist ein lokaler Dienst, der Geräte erkennt, Graphics rendert und Outputs (z. B. SDI/HDMI/Display) bedient. Sie stellt eine HTTP-API und WebSocket-Snapshots bereit und kann über einen Relay-Server externe Commands empfangen. Die Bridge ist die Single Source of Truth für Output-Konfiguration und Device-Status.

Neben Geräteerkennung und Graphics gehören zur Bridge:
- Mischer-Anbindung (ATEM, vMix, TriCaster, RØDECaster): `apps/bridge/src/services/engine`
- Meeting-Engine mit nativem Helper: `apps/bridge/src/services/meeting`, `apps/bridge/native/meeting-helper`
- Live-Programm/PGM: `apps/bridge/src/services/pgm`, `apps/bridge/native/pgm-helper`
- Virtuelle Kamera: `apps/bridge/src/modules/vcam`, `apps/bridge/native/vcam-helper`
- Verbindungsliste (ADR-0014): `apps/bridge/src/services/connections`
- Companion, Stream Deck, Canon XC: `apps/bridge/src/services/{companion,streamdeck,canon-xc}`
- Session-Event-Log: `apps/bridge/src/services/session-log`
- Conversation Intelligence: `apps/bridge/src/services/intelligence`

## Hauptkomponenten (Runtime)
- Fastify Server: HTTP-Routen, WebSocket-Endpoint
- Relay Client: Empfang von Commands (WebSocket outbound)
- Command Router: zentrale Command-Dispatch-Logik
- Graphics Manager: Layer, Presets, Renderer-/Output-Orchestrierung
- Renderer: separater Electron-Offscreen-Prozess (Single-Window) oder Stub
- FrameBus Session: Shared-Memory-Konfiguration (Data-Plane)
- Output Adapter: DeckLink/Display/Stub, startet und überwacht den Helper; der Helper liest den FrameBus
- Device Module Registry: Device-Detection + Watcher
- Engine Adapter: Verbindung zum Mischer
- Meeting-, PGM- und VCam-Dienste mit ihren nativen Helpern
- Native Teile unter `apps/bridge/native/`: `atem-usb-helper`, `decklink-helper`, `display-helper`, `display-info-helper`, `framebus`, `helper-common`, `live-stream`, `meeting-helper`, `pgm-helper`, `vcam-helper`

## Architekturdiagramm (Mermaid)
Das Diagramm zeigt den Graphics- und Device-Pfad. Meeting, PGM und Engine sind nicht eingezeichnet.

```mermaid
flowchart LR
  Relay[Relay Server] -->|WS command| RelayClient
  RelayClient --> CommandRouter
  StreamDeck --> CommandRouter
  CommandRouter --> DeviceCache
  CommandRouter --> GraphicsManager

  GraphicsManager --> RendererClient
  RendererClient -->|spawn IPC| ElectronRenderer
  RendererClient -->|control-plane| GraphicsManager
  ElectronRenderer -->|FrameBus write| FrameBus
  GraphicsManager --> OutputAdapter
  OutputAdapter -->|spawn| DecklinkHelper
  OutputAdapter -->|spawn| DisplayHelper
  FrameBus --> DecklinkHelper
  FrameBus --> DisplayHelper

  DeviceCache --> ModuleRegistry
  ModuleRegistry --> DecklinkModule
  ModuleRegistry --> DisplayModule
  ModuleRegistry --> USBCaptureModule
  DecklinkModule --> DecklinkHelper
  DisplayModule --> OSDisplays

  ClientHTTP[HTTP Client] --> Fastify
  Fastify --> DeviceCache
  Fastify --> MeetingRoutes
  Fastify --> WebSocket
```

Die HTTP-Routen nutzen den Command Router nicht. `handleCommand` wird nur vom Relay Client und von Stream Deck aufgerufen.

## Zentrale Datenflüsse
### 1) Graphics Command-Flow (Relay)
1. Relay Client empfängt `command`-Messages.
2. Command Router validiert und dispatcht `graphics_*`.
3. Graphics Manager validiert Payloads und steuert Renderer/Output.
4. Renderer rendert im Single-Window und schreibt RGBA in FrameBus.
5. Die nativen Output-Helper lesen den FrameBus und geben aus.

### 2) Output/Device-Flow (HTTP)
1. UI/Client ruft `/outputs` ab.
2. Device Cache fragt Module Registry.
3. Module Registry erkennt DeckLink/Display/USB-Capture (plattformabhängig).
4. Outputs werden als UI-Format zurückgegeben.

### 3) Renderer-IPC
1. Bridge startet Electron Renderer Prozess.
2. IPC-Handshake via Token.
3. Kommandos: `renderer_configure`, `set_assets`, `create_layer`, `update_values`, `update_layout`, `remove_layer`.
4. IPC ist Control-Plane (`ready`/`error`), Frames laufen über FrameBus.

Details zu Relay-Commands: `docs/bridge/features/relay-protocol.md`.

## Security-Boundaries
- Netzwerk: Relay-Commands sind untrusted → Zod-Validierung + Sanitizing.
- Relay-Commands: Signaturprüfung (Ed25519), TTL, JTI und Allowlist vor der Ausführung (`apps/bridge/src/services/relay-command-security.ts`, `relay-command-allowlist.ts`).
- Renderer IPC: lokal auf `127.0.0.1`, Token-Handshake, Payload-Limits.
- HTTP/WS-Routen: lokal oder Token (`x-bridge-auth` / `Authorization Bearer`); zusätzlich Origin-/Host-Prüfung (`apps/bridge/src/routes/origin-allowlist.ts`).
- Helper: native Binary mit festen Args, `X_OK`-Checks.

## Projektstruktur (relevant)
- Bridge Entry: `apps/bridge/src/index.ts`
- Server/Routen: `apps/bridge/src/server.ts`, `apps/bridge/src/routes/*`
- Commands: `apps/bridge/src/services/command-router.ts`
- Graphics: `apps/bridge/src/services/graphics/*`
- Renderer: `apps/bridge/src/services/graphics/renderer/*`
- Output Adapter: `apps/bridge/src/services/graphics/output-adapters/*`
- Weitere Dienste: `apps/bridge/src/services/{engine,meeting,pgm,connections,companion,streamdeck,session-log,intelligence,mode}`
- Devices: `apps/bridge/src/modules/*`
- Helper: `apps/bridge/native/*`
- Gemeinsame Contracts: `packages/protocol`
