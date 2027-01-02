# Graphics Realtime – Renderer Command Contract

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Zweck
Definiert die Control-Plane Nachrichten zwischen Bridge und Renderer für das Single-Window Rendering mit Shadow DOM je Layer.

## SSOT Referenzen
- Renderer Interface: `apps/bridge/src/services/graphics/renderer/graphics-renderer.ts`
- Renderer Client (Bridge-Seite): `apps/bridge/src/services/graphics/renderer/electron-renderer-client.ts`
- Renderer Entry: `apps/bridge/src/services/graphics/renderer/electron-renderer-entry.ts`
- `renderer_configure`-Schema: `apps/bridge/src/services/graphics/renderer/renderer-config-schema.ts`
- Template Bindings: `apps/bridge/src/services/graphics/template-bindings.ts`
- IPC-Framing und Limits: `docs/bridge/subsystems/renderer-ipc.md`

## Session-Setup
### `renderer_configure`
- Zweck: Session-Parameter setzen, bevor Layers erstellt werden.
- Payload:
  - `configId` (optional)
  - `width`, `height`, `fps`
  - `pixelFormat` (FrameBus PixelFormat Enum, nur `1` = RGBA8)
  - `framebusName`
  - `framebusSlotCount`
  - `framebusSize`
  - `backgroundMode`
  - `clearColor` (optional, `{ r, g, b, a }`, r/g/b 0-255, a 0-1)
  - `framebusReattach` (optional): der Renderer verwirft seinen FrameBus-Writer und hängt sich per Name neu an, auch bei unverändertem Namen und Format. Nötig, nachdem die Bridge die Region neu angelegt hat.
  - `layersActive` (optional, Standard `false`): ob Layer on air sind, die der Client nach dem `ready` erneut sendet. Ohne Layer ersetzt der Renderer ein Bild, das die Region noch trägt, durch das Idle-Frame.

## Asset-Handling
### `set_assets`
- Payload: `{ assets: { [assetId]: { filePath, mime } } }`
- SSOT: `asset-registry.ts`

## Layer Commands
### `create_layer`
- Payload:
  - `layerId`
  - `html`
  - `css`
  - `values`
  - `bindings`
  - `layout`
  - `backgroundMode`
  - `width`, `height`, `fps`
  - `zIndex`
  - `canvas` (optional)

Der JSON-Header einer IPC-Nachricht ist auf 8 MiB begrenzt (`docs/bridge/subsystems/renderer-ipc.md`). Das liegt über dem, was der Relay durchlässt (2 MiB). Passt ein Befehl nicht hinein oder lässt er sich nicht kodieren, antwortet `graphics_send` mit `graphics_error`, und die Ebene gilt als nicht gesendet.

### `update_values`
- Payload:
  - `layerId`
  - `values`
  - `bindings`

### `update_layout`
- Payload:
  - `layerId`
  - `layout`
  - `zIndex` (optional)

### `remove_layer`
- Payload:
  - `layerId`

Der Renderer setzt bei `remove_layer` den Root-State auf `state-exit`, spielt die Exit-Animation gemäß CSS aus und entfernt den Layer danach.

### `shutdown`
- Payload: none

## Events (Renderer -> Bridge)
### `hello`
- Zweck: Token-Handshake nach dem Verbindungsaufbau. Die Bridge vergleicht `token` mit dem IPC-Token, markiert die Verbindung als authentifiziert und sendet erst danach die wartenden Commands.

### `ready`
- Zweck: Renderer ist konfiguriert, FrameBus verbunden.
- Payload:
  - `configId`
  - `width`, `height`, `fps`
  - `pixelFormat`
  - `framebusName`
  - `framebusSize`
  - `framebusSlotCount`
  - `rendererConfigGeneration`

### `error`
- Payload:
  - `message`

## Renderer-Verhalten (Shadow DOM)
- Pro `create_layer` wird ein Host-Element erstellt.
- `host.attachShadow({ mode: "closed" })`
- CSS + Animationen werden in Shadow DOM injiziert.
- Bindings werden auf den Layer-Host angewendet.

## Regeln
- Frames laufen ausschließlich über den FrameBus; es gibt keinen Frame-Transport über IPC und keinen Legacy-Fallback.
- Der Renderer sendet `ready` erst nach `renderer_configure`.
- `renderer_configure` wird im Renderer strikt per Zod validiert (`RendererConfigureSchema`).
