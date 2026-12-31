# FrameBus Dev Setup (macOS)

Stand: 2026-12-31 (gegen Code geprueft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

Diese Anleitung beschreibt macOS. Das Addon wird auch unter Windows gebaut (`dist:win` ruft `npm run build:framebus`); Windows-Setup siehe `docs/windows-build-guide.md`.

**Ziel**
FrameBus im Development zuverlässig starten, ohne Production-Builds.

**Voraussetzungen**
- Node >= 22
- Xcode Command Line Tools
- Python 3 (das Projekt nutzt `node-gyp` >= 10; `scripts/build-framebus.sh` wählt
  automatisch eine kompatible Python-Version, analog zu CI mit Python 3.11)

**Hinweis zu Homebrew/Python**
- Ein `brew upgrade` kann `python3` auf 3.12+ setzen. Das Build-Skript umgeht das
  lokal per Fallback (`/usr/bin/python3` oder `python@3.11`).
- Override nur bei Bedarf: `PYTHON=/pfad/zu/python3 npm run dev`

**Einmalig**
- Native Addon bauen (für aktuelle Electron-Version):
```bash
npm run build:framebus
```
Alternativ manuell:
```bash
cd apps/bridge/native/framebus
npx node-gyp rebuild
```

**Bei Änderungen an Renderer oder Output-Helper**
- Renderer neu bauen:
```bash
npm --prefix apps/bridge run build:graphics-renderer
```
- Ausgabe-Helper (nativ) neu bauen:
```bash
npm run build:display-helper
```
`npm --prefix apps/bridge run build` baut dagegen nur den TypeScript-Teil der Bridge.

**Umgebungsvariablen (Beispiel)**
```bash
BRIDGE_FRAMEBUS_NAME=broadify-framebus-dev
```
FrameBus wird immer genutzt (keine Flags). `BRIDGE_GRAPHICS_RENDERER=stub` schaltet den Renderer und damit die Frames ab.
Ohne Override nutzt der Studio-FrameBus 3 Slots; bei Bedarf kann
`BRIDGE_FRAMEBUS_SLOT_COUNT` explizit gesetzt werden.

**Display Native Helper bauen** (für Display Output)
```bash
cd apps/bridge/native/display-helper
./build.sh
```
Voraussetzung: SDL2, entweder per `brew install sdl2` oder per `npm run ensure:sdl2-macos` (gepinntes Bundle bzw. Build aus Source, wie in der Release-Kette).

**Optional**
- Falls das Addon an einem anderen Ort liegt:
```bash
BRIDGE_FRAMEBUS_NATIVE_PATH=<repo>/apps/bridge/native/framebus/build/Release/framebus.node
```

**Start**

Es gibt zwei voneinander unabhaengige Wege. Nicht beide zugleich starten, sonst laufen zwei Bridges.

- Normalweg, Desktop-App mit Bridge: baut Helper, FrameBus und Renderer selbst und startet Electron, das die Bridge als Kindprozess startet.
```bash
npm run dev
```
- Alternative, Bridge ohne Desktop-App:
```bash
npm --prefix apps/bridge run dev
```

**Git**
- Build-Artefakte nicht committen.
- Beispiele: `dist/`, `dist-electron/`, `apps/bridge/native/framebus/build/`.
