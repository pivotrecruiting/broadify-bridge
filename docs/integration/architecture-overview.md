# Integration – Architektur & Struktur

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Systemüberblick
Das System besteht aus einer Desktop-App (Electron), einer lokalen Bridge (Fastify + Renderer + Output) und nativen Helpern unter `apps/bridge/native/`: DeckLink, Display, Display-Info, Meeting, PGM, ATEM-USB, VCam (macOS-Extension, Windows-DLL) sowie dem FrameBus-Addon. Optional verbindet sich die Bridge mit einem Relay-Server, der Commands aus der Cloud zustellt.

## Gesamtarchitektur (Mermaid)
```mermaid
flowchart LR
  UI[Desktop UI] --> Preload
  Preload --> Main
  Main --> BridgeProc[Bridge Process]

  BridgeProc --> Fastify
  BridgeProc --> GraphicsManager
  GraphicsManager --> RendererClient
  RendererClient --> ElectronRenderer
  ElectronRenderer -- write --> FrameBus[(FrameBus Shared Memory)]
  GraphicsManager -- spawn + ready/metrics --> OutputAdapter
  OutputAdapter --> DecklinkHelper
  OutputAdapter --> DisplayHelper
  DecklinkHelper -- read --> FrameBus
  DisplayHelper -- read --> FrameBus

  Relay[Relay Server] --> RelayClient
  RelayClient --> CommandRouter
  CommandRouter --> GraphicsManager
  CommandRouter --> EngineAdapter[Engine-Adapter: ATEM, vMix, Tricaster, RØDECaster]
  CommandRouter --> MeetingHelper
  CommandRouter --> PgmHelper
  CommandRouter --> Companion
  CommandRouter --> StreamDeck[Stream Deck]

  Fastify --> DeviceCache
  DeviceCache --> ModuleRegistry
  ModuleRegistry --> DecklinkModule
  ModuleRegistry --> DisplayModule
  ModuleRegistry --> USBCaptureModule
  DecklinkModule --> DecklinkHelper
```

## End-to-End Flow (Graphics)
1. Command kommt via Relay in die Bridge.
2. Command Router validiert und dispatcht an Graphics Manager.
3. Der Renderer (Electron Offscreen) rendert HTML/CSS und schreibt die Frames in den FrameBus (Shared Memory).
4. Der Output-Adapter startet und überwacht den Helper; er transportiert keine Frames (`sendFrame` ist ein No-op).
5. DeckLink- bzw. Display-Helper lesen aus dem FrameBus und geben auf der Hardware aus.

Ein Compositing in der Bridge gibt es nicht (siehe `AGENTS.md`, Graphics-Regeln).

## Verbindungen und Medienwege
- Die Bridge besitzt die Verbindungen (ADR-0014): Engine und Grafik-Output stellt sie beim Start selbst wieder her, ohne Web-App (`apps/bridge/src/server.ts`, `startServer`).
- PGM-Medien (Live-Vorschau) laufen per WebRTC direkt und nie über den Relay; über den Relay läuft nur die Signalisierung (ADR-0004).

## Security-Boundaries
- Desktop ↔ Bridge: lokale IPC + HTTP, keine direkten Node-APIs im Renderer.
- Bridge ↔ Renderer: lokale IPC mit Token-Handshake und Payload-Limits.
- Bridge ↔ Helper: native Binary, feste Args, X_OK-Check; Frames über Shared Memory (FrameBus), Steuerung über JSON-Zeilen auf stdout/stdin, beim Meeting-Helper JSON-RPC über Unix-Socket bzw. Named Pipe.
- Relay ↔ Bridge: untrusted Commands; Ed25519-Signatur, TTL, Replay-Schutz, Allowlist (`apps/bridge/src/services/relay-command-allowlist.ts`), Zod + Template-Sanitizing. Details: `docs/integration/flows/relay-flow.md`, `docs/bridge/features/relay-protocol.md`.
