# Display Helper Deploy

Stand: 2026-12-31 (gegen Code geprueft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Ziel

Build und Deployment des Display Helper Binaries für macOS und Windows. Der Helper wird vom Display Video Output Adapter gestartet (immer, kein Electron-Fallback mehr).

## Voraussetzungen (macOS)

- macOS Build-Maschine
- clang++
- SDL2 (`brew install sdl2`) oder ein eigener SDL2-Runtime-Pfad via `SDL2_DYLIB_PATH`
- Kein proprietäres SDK (im Gegensatz zum DeckLink Helper)

## Ablauf (arm64)

### 1) Build

```bash
cd apps/bridge/native/display-helper
DISPLAY_HELPER_MACOSX_DEPLOYMENT_TARGET=13.0 ./build.sh
```

Alternativ als gepinntes Release-Bundle vom Repo-Root:

```bash
npm run prepare:sdl2-macos-release
```

Wenn die lokale SDL2-Runtime bereits auf ein neueres `minos` gebaut ist, fuer Release-Builds zusaetzlich strikt pruefen:

```bash
SDL2_STRICT_MINOS=1 DISPLAY_HELPER_MACOSX_DEPLOYMENT_TARGET=13.0 ./build.sh
```

### 2) Binary für Architektur kennzeichnen (optional)

```bash
mv display-helper display-helper-arm64
```

### 3) SHA256 erzeugen

```bash
shasum -a 256 display-helper-arm64
```

### 4) Code-Signing (Release / CI)

Für Notarization muss das Binary signiert sein. Manuell oder via Script:

```bash
# Manuell
codesign --force --sign "Developer ID Application: <Team>" libSDL2-2.0.0.dylib
codesign --force --sign "Developer ID Application: <Team>" display-helper

# Oder: Script (wird von build-display-helper.sh automatisch aufgerufen)
APPLE_SIGNING_IDENTITY="Developer ID Application: <Team>" ./scripts/sign-display-helper.sh
```

Ohne konfigurierte Identity verwendet das Script lokal automatisch Ad-hoc-Signing, damit der nach `install_name_tool` umgeschriebene SDL2-Bundle-Pfad auf macOS weiterhin ladbar bleibt.

### 5) electron-builder Integration

Die Plattform-spezifische Einbindung erfolgt über `electron-builder.config.cjs`:
- macOS: `native/display-helper/display-helper` + `native/display-helper/libSDL2-2.0.0.dylib`
- Windows: `native/display-helper/display-helper.exe` plus `native/display-helper/SDL2.dll`

Die Pfad-Auflösung in `display-helper.ts` nutzt:
- Dev: `apps/bridge/native/display-helper/display-helper`
- Prod: `${process.resourcesPath}/native/display-helper/display-helper`

## x64 Build

Auf einem x86_64 Mac denselben Ablauf ausführen. Offene Frage: Der Release-Workflow baut beide Architekturen auf `macos-15`; ob dieser Abschnitt für Releases noch gebraucht wird, ist aus dem Code nicht abschließend entscheidbar.

```bash
./build.sh
mv display-helper display-helper-x64
shasum -a 256 display-helper-x64
```

## Windows (x64)

### 1) Build (Developer PowerShell / VS Build Tools)

```powershell
cd apps/bridge/native/display-helper
./build.ps1
```

Voraussetzungen:
- `cl.exe` im PATH (Visual Studio Developer Shell)
- SDL2 über `SDL2_DIR` oder `VCPKG_ROOT`

Artefakte:
- `display-helper.exe`
- `SDL2.dll` (wird vom Build-Script zwingend neben die EXE kopiert)

### 2) Packaging

- `npm run dist:win` ruft `build.ps1` über `build:display-helper:windows` vor `electron-builder` auf.
- `electron-builder.config.cjs` nimmt `display-helper.exe` und `SDL2.dll` zwingend in `extraResources` auf.
- `win.signExts: [".dll"]` signiert neben EXEs auch `SDL2.dll` und `onnxruntime.dll`.
- Release- und Test-Release-Workflow prüfen die Signaturen beider DLLs explizit.
- `--self-test` läuft je drei Mal direkt nach dem Build, im `win-unpacked`-Bundle,
  nach der MSI-Installation und nach der NSIS-Installation unter
  `%LOCALAPPDATA%\Programs`.

## Release-Weg

Der Helper selbst wird nicht als Release-Asset bereitgestellt, sondern im Release-Build gebaut (`build:display-helper` bzw. `build:display-helper:windows` in den `dist:*`-Skripten). Vorab gebaut und gepinnt ist nur die SDL2-Laufzeit für macOS:

- Secrets im Release-Workflow: `SDL2_MACOS_URL_ARM64`, `SDL2_MACOS_SHA256_ARM64`, `SDL2_MACOS_URL_X64`, `SDL2_MACOS_SHA256_X64`
- Workflow zum Bauen des Assets: `.github/workflows/build-sdl2-macos-asset.yml`
- Skripte: `npm run prepare:sdl2-macos-release`, `npm run download:sdl2-macos`, `npm run ensure:sdl2-macos`

## Hinweise

- SDL2 ist die einzige externe Abhängigkeit; kein proprietäres SDK.
- Für Notarization (macOS) muessen Runtime-Dylib und Binary signiert sein.
- Homebrew-SDL2 von neueren macOS-Versionen kann selbst Ventura-inkompatibel sein. Fuer Release-Builds sollte deshalb ein gepinntes SDL2-Bundle via `SDL2_BUNDLE_DIR` bzw. CI-Download verwendet werden.
- Auf Windows wird `SDL2.dll` zwingend neben `display-helper.exe` verpackt.
- Vor RC-Promotion das Kunden-PC-Runbook unter
  `docs/bridge/analysis/windows-display-helper-loader-diagnostics.md` ausführen.
- Binary-Pfad muss fix bleiben; Override nur via `BRIDGE_DISPLAY_HELPER_PATH`.
- Build-Artefakte (`display-helper`, `libSDL2-2.0.0.dylib`, `display-helper.exe`, `SDL2.dll`) sind in `.gitignore`; nicht committen.
