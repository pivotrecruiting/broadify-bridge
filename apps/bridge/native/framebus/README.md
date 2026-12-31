# FrameBus Native Addon

Stand: 2026-12-31 (gegen Code geprueft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

Dieses Verzeichnis enthält das N-API-Addon für den FrameBus. Der FrameBus ist die Data Plane der Grafik-Pipeline: Der Renderer schreibt Frames in ein Shared-Memory-Segment, die nativen Helper (DeckLink-Helper, Display-Helper) lesen daraus.

## Status
- N-API Addon für `createWriter()` / `openReader()`, produktiv im Einsatz.
- Shared Memory Backends:
  - macOS/Linux: POSIX `shm_open` + `mmap`
  - Windows: `CreateFileMapping` / `OpenFileMapping`
- Beim Schließen eines Writers wird das Segment bewusst nicht entfernt (kein `shm_unlink`): Leser bleiben über Writer-Neustarts hinweg verbunden (`src/framebus-addon.cc`).
- Architektur: `docs/bridge/architecture/graphics-realtime-architecture.md`, ADR-0003 (`docs/bridge/architecture/adr/0003-framebus-v2-yuv-capture-ring.md`)
- C-Header: `include/framebus.h`

## Build
- `npm run build:framebus` (`scripts/build-framebus.sh`, nutzt `node-gyp`). Der Build ist Teil von `dev:electron` und der `dist:*`-Ketten.
