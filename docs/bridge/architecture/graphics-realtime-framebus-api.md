# Graphics Realtime – FrameBus API (Spec)

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Zweck
Definiert die API und Speicherstruktur für den Shared-Memory FrameBus. Der Bus transportiert Frames zwischen Renderer und Output-Helper ohne IPC-Serialisierung. Er ist nicht Zero-Copy: Writer und Leser kopieren je einmal.

## SSOT Referenzen
- Output-Format Payload: `apps/bridge/src/services/graphics/graphics-schemas.ts`
- Output-Policy (Pixel-Formate): `apps/bridge/src/services/graphics/output-format-policy.ts`
- C/C++ Header Spec: `docs/bridge/architecture/graphics-realtime-framebus-c-header.md`
- TS-Typen und Addon-Loader: `apps/bridge/src/services/graphics/framebus/framebus-client.ts`
- Addon: `apps/bridge/native/framebus/src/framebus-addon.cc`

## Naming & Versioning
- FrameBus hat eine `version` im Header (aktuell 1).
- `magic` dient zur Validierung (`BRGF`).

## Shared Memory Layout
### Endianness
- Alle Integer sind **Little Endian**.

### Header (fixed size = 128 bytes)
| Offset | Size | Type | Name | Beschreibung |
| --- | --- | --- | --- | --- |
| 0 | 4 | u32 | magic | ASCII `BRGF` |
| 4 | 2 | u16 | version | Header-Version |
| 6 | 2 | u16 | flags | Reserviert |
| 8 | 4 | u32 | headerSize | Muss 128 sein |
| 12 | 4 | u32 | width | Frame-Width |
| 16 | 4 | u32 | height | Frame-Height |
| 20 | 4 | u32 | fps | Ziel-FPS |
| 24 | 4 | u32 | pixelFormat | enum, siehe unten |
| 28 | 4 | u32 | frameSize | width * height * 4 |
| 32 | 4 | u32 | slotCount | Default 3, per `BRIDGE_FRAMEBUS_SLOT_COUNT` überschreibbar |
| 36 | 4 | u32 | slotStride | i. d. R. = frameSize |
| 40 | 8 | u64 | seq | Atomic, monoton |
| 48 | 8 | u64 | lastWriteNs | Zeitstempel des letzten Writes. Der Renderer schreibt Wanduhrzeit (`Date.now()` in ns), keinen monotonen Zähler |
| 56 | 72 | bytes | reserved | Zukünftige Felder |

### Slots (variable)
- `slot[0..slotCount-1]`: raw frame bytes
- Es gibt keine Zeitstempel pro Slot.

## N-API Typen (TS)
Das Addon (`framebus.node`) wird per Pfad geladen (`loadFrameBusModule()`, Override `BRIDGE_FRAMEBUS_NATIVE_PATH`); es gibt kein npm-Modul.

```ts
type FrameBusPixelFormatT = 1 | 2 | 3; // RGBA8=1, BGRA8=2, ARGB8=3

type FrameBusHeaderT = {
  magic: number;
  version: number;
  flags: number;
  headerSize: number;
  width: number;
  height: number;
  fps: number;
  pixelFormat: FrameBusPixelFormatT;
  frameSize: number;
  slotCount: number;
  slotStride: number;
  seq: bigint;
  lastWriteNs: bigint;
};

type FrameBusWriterT = {
  name: string;
  size: number;
  header: FrameBusHeaderT;
  writeFrame(buffer: Buffer, timestampNs?: bigint): void;
  close(): void;
};

type FrameBusReaderT = {
  name: string;
  header: FrameBusHeaderT;
  readLatest(): { buffer: Buffer; timestampNs: bigint; seq: bigint } | null;
  close(): void;
};
```

Beispiel:

```ts
const framebus = loadFrameBusModule();

const writer = framebus.createWriter({
  name: "broadify-framebus-<hex>",
  width: 1920,
  height: 1080,
  fps: 50,
  pixelFormat: 1,
  slotCount: 3,
});
writer.writeFrame(rgbaBuffer, BigInt(Date.now()) * 1_000_000n);
writer.close();

const reader = framebus.openReader({ name: "broadify-framebus-<hex>" });
const frame = reader.readLatest();
reader.close();
```

## Writer-API (Renderer)
- `createWriter({ name, width, height, fps, pixelFormat, slotCount, forceRecreate? })`. `slotCount` wird übergeben, nicht aus einer Größe berechnet.
- Eine bestehende Region gleichen Namens wird wiederverwendet. `forceRecreate: true` legt sie neu an (Lifecycle-Regel: `graphics-realtime-framebus.md`).
- `writeFrame(buffer, timestampNs)` schreibt das aktuellste Frame (latest-frame-wins).
- `close()` hängt den Writer ab und unlinkt die Region nicht.

## Reader-API (Output-Helper)
- `openReader({ name })`
- `readLatest()` -> `{ buffer, timestampNs, seq }` oder `null`
- `close()` unmappt nur.

Die nativen Helper nutzen nicht das N-API-Addon, sondern lesen die Region direkt über den C-Header.

## Errors
Fehler des Addons werden im TS-Wrapper auf drei Klassen abgebildet (`apps/bridge/src/services/graphics/framebus/framebus-errors.ts`): `InvalidHeaderError`, `FrameSizeError`, `OpenError`.

## Concurrency Regeln
- Single Writer, mehrere Leser (Output-Helper; der Meeting-Helper liest die Meeting-Ebenen). Der DeckLink-Helper prüft `seq` nach der Kopie und verwirft überschriebene Kopien.
- Latest-frame-wins; keine FIFO-Garantien.

## Pixel-Format
- FrameBus transportiert RGBA.
- Pixel-Format-Prioritäten der Outputs:
  - Video: `VIDEO_PIXEL_FORMAT_PRIORITY = ["10bit_yuv", "8bit_yuv"]`
  - Key/Fill: `KEY_FILL_PIXEL_FORMAT_PRIORITY = ["8bit_argb"]` (ARGB8-only, kein BGRA-Fallback)
- Quelle: `apps/bridge/src/services/graphics/output-format-policy.ts`
- Key/Fill-Outputs werden im Helper von RGBA8 nach ARGB8 konvertiert.

### PixelFormat Enum (FrameBus)
- `1 = RGBA8` (aktuell, verpflichtend)
- `2 = BGRA8` (reserved, derzeit nicht genutzt)
- `3 = ARGB8` (reserved, derzeit nicht genutzt)

## Memory Size
- `totalSize = headerSize + slotStride * slotCount`

## Plattformen
- macOS: POSIX `shm_open` + `mmap` (0600).
- Windows: Named File Mapping.
- Linux: nicht unterstützt.
