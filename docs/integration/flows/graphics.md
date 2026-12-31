# Integration Flow – Graphics (End‑to‑End)

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Ziel
Kurzer End‑to‑End‑Überblick über den Graphics‑Datenfluss vom Command‑Ingress bis zur Ausgabe: SDI über den DeckLink‑Helper, HDMI über den Display‑Helper. Details stehen in `docs/bridge/subsystems/graphics.md`.

Sonderfälle: `browser_input` erzeugt keine Renderer‑Frames (die Bridge liefert eine Seite für einen vMix Browser Input aus), und die Meeting‑Ebenen (`meeting-back`, `meeting-front`) haben eigene Renderer. Beides ist in `docs/bridge/subsystems/graphics.md` beschrieben.

## Ablauf (High‑Level)
1. Command kommt über den Relay. Eine lokale HTTP‑Route für `graphics_*` gibt es nicht.
2. Bridge validiert und rendert Layer über den Offscreen‑Renderer.
3. Der Renderer schreibt die Frames in den FrameBus (Shared Memory). Die Bridge compositet nicht.
4. Der Output‑Adapter startet und überwacht den nativen Helper (`sendFrame` ist ein No‑op).
5. Der Helper liest aus dem FrameBus und gibt die Frames auf der Hardware aus.

## End‑to‑End Sequenz (Mermaid)
```mermaid
sequenceDiagram
  participant Cloud as Relay/Client
  participant Bridge as Bridge Server
  participant GM as GraphicsManager
  participant R as Renderer (Electron)
  participant FB as FrameBus
  participant OA as OutputAdapter
  participant HW as Helper (DeckLink/Display)

  Cloud->>Bridge: graphics_* command
  Bridge->>GM: validate + sanitize
  GM->>R: create/update layer
  OA->>HW: spawn + ready/metrics
  R->>FB: write
  HW->>FB: read
```

## Schnittstellen
- Relay Command: `command` Message mit `graphics_*`
- Bridge Internal: `graphicsManager.*` Methoden
- Renderer IPC: lokal, token‑auth, Control Plane (keine Frames)
- Helper IO: `--framebus-name`, stdout‑Events `ready`, `playback_started`, `metrics`, `warning`, `fatal` (`apps/bridge/native/decklink-helper/README.md`)

## Sicherheit
- Untrusted Commands: Zod + Sanitizing
- Renderer IPC: localhost + Token + Payload‑Limits
- Helper: binäre Ausführung mit festen Args

## Debug‑Punkte
- Relay Logs: Command‑Name + requestId (keine Payload‑Dumps)
- Renderer Logs: Debug frames + DOM‑State
- Output Adapter: Pixel‑Format + Ready‑Handshake
- Helper: stdout/stderr parsing

## Relevante Dateien (Auszug)
- `apps/bridge/src/services/relay-client.ts`
- `apps/bridge/src/services/command-router.ts`
- `apps/bridge/src/services/graphics/graphics-manager.ts`
- `apps/bridge/src/services/graphics/renderer/electron-renderer-client.ts`
- `apps/bridge/src/services/graphics/renderer/electron-renderer-entry.ts`
- `apps/bridge/src/services/graphics/output-adapters/*`
- `apps/bridge/native/decklink-helper/src/decklink-helper.cpp`
