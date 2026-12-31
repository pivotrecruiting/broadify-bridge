# Graphics Realtime – Architektur

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Leitprinzip
Trennung von Control-Plane und Data-Plane. Die Bridge steuert, die Frame-Daten laufen außerhalb der Bridge über Shared Memory direkt zum Output-Helper.

## Komponenten und Verantwortung
### Bridge (Control-Plane)
- Validierung von Commands und Payloads.
- Preset-Lifecycle und Status-Publishing.
- Renderer-Commands (`create_layer`, `update_values`, `update_layout`).
- Keine Frames, kein Compositing, kein FPS-Ticker.

### Renderer (Electron)
- Ein einzelnes Render-Window pro Session.
- Layer-Komposition im DOM.
- Offscreen Rendering und Frame-Write in FrameBus.

### FrameBus (Shared Memory)
- Lock-free, latest-frame-wins.
- Keine TCP-IPC für Frames.
- Leser sind die Output-Helper; die Meeting-Ebenen liest der Meeting-Helper.

### Output-Helper
- DeckLink Helper liest Frames aus FrameBus und tickt im Ziel-FPS.
- Display Helper liest Frames aus FrameBus und rendert per GPU.

## Architektur-Entscheidungen
- Ein Output je `GraphicsManager`. Es gibt drei Manager: Studio und die zwei Meeting-Ebenen (`bfy-meet-gfx-back`, `bfy-meet-gfx-front`, siehe `graphics-realtime-framebus.md`).
- Frame-Transport über Shared Memory.
- CSS-Isolation über Shadow DOM je Layer (Best Practice, echte Isolation).

## Abgeleitete Prinzipien
- Renderer ist die einzige Instanz, die Layer-HTML/CSS versteht.
- Die Bridge sendet nur strukturierte Commands und keine Frames.
- Output-Helper sind reine Frame-Consumer ohne Template-Wissen.
- Es gibt nur diesen einen Pfad. Der frühere Legacy-Fallback (IPC-Framefluss, Compositing/Ticker in der Bridge, stdin-Frames) ist entfernt (`apps/bridge/src/services/graphics/graphics-manager.ts`, Klassenkommentar von `GraphicsManager`).

## Renderer-Client
- `renderer_configure` als verpflichtender Session-Handshake vor `create_layer`.
- Payload: `configId`, `width`, `height`, `fps`, `pixelFormat`, `framebusName`, `framebusSlotCount`, `framebusSize`, `backgroundMode`, `clearColor`, `framebusReattach` (`apps/bridge/src/services/graphics/renderer/renderer-config-schema.ts`).
- `ready` Event erst nach erfolgreichem `renderer_configure` (FrameBus-Writer gebunden).
- Bridge-API: `configureSession()` im Renderer-Client (vor Layer-Erzeugung).

## FrameBus API
- Header Flags bleiben `0` (reserviert), keine Slot-Timestamps.
- FrameBus akzeptiert nur RGBA8 (`pixelFormat = 1`).
- `framebusSlotCount` wird explizit übergeben (Default 3, `apps/bridge/src/services/graphics/framebus/framebus-config.ts`). Nur wenn er fehlt, rechnet der Renderer ihn aus `framebusSize` zurück (Header 128 + FrameSize * N).
- Writer `close()` hängt nur ab und unlinkt das Shared-Memory Segment nicht (`apps/bridge/native/framebus/src/framebus-addon.cc`). Regionen bleiben bestehen, bis ein Writer sie mit `forceRecreate` neu anlegt.
