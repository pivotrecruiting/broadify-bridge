# Broadify auf Windows: Entwicklungs-Setup Schritt für Schritt

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586) · Arbeitsbranch `dev`.

Diese Anleitung bringt den **Meeting-Mode** auf einem Windows-Entwicklungsrechner zum Laufen:
native Kamera, MODNet-Keyer und eine **virtuelle Kamera** für Teams/Zoom.

> **Wichtigste Regel vorweg:** Erst lesen, dann Schritt für Schritt. Keinen Schritt
> überspringen. Bei Fehlern → Abschnitt **12. Troubleshooting**.

---

## 0. Was auf Windows läuft

- Bridge (TypeScript) + Webapp, identisch zum Mac.
- **Kamera** nativ über MediaFoundation (`capture/camera_mediafoundation.cpp`), auch mit
  mehreren Kameras gleichzeitig (`startSet`, `setProgramCamera`: Umschalten ohne Neu-Öffnen, PiP).
- **Keyer** über ONNX Runtime **DirectML** (GPU) mit CPU-Fallback (`keyer/modnet_keyer.cpp`)
  und über das OpenVINO-Backend (`keyer/openvino_keyer.cpp`), das `dist:win` immer
  einkompiliert (`MEETING_HELPER_ENABLE_OPENVINO=1`).
- **Virtuelle Kamera** über `MFCreateVirtualCamera` (Win11): „Broadify Camera" in Teams/Zoom.
- **Compositor** auf der GPU (D3D11) und ein Governor für die fusionierte Windows-Pipeline;
  Schalter `BROADIFY_MEETING_GPU_COMPOSITOR_D3D11` und `BROADIFY_MEETING_AUTO_DEGRADE`
  siehe `docs/bridge/dev/meeting-helper-dev-setup.md`.
- **Meeting-Aufnahme** (MP4) über Media Foundation (`recorder/meeting_recorder_mediafoundation.cpp`).
- **Call-Control** (Teams/Zoom-Shortcuts) über `meeting-call-control-win32`.
- Grafik-Bild-Decoder, MJPEG-Preview, Named-Pipe-Steuerung, FrameBus.

**Zur Performance:** Die Geschwindigkeit des Keyers hängt stark von der GPU ab. Auf einer
dedizierten GPU (NVIDIA/AMD/Intel Arc) läuft er flüssig; auf schwacher integrierter Grafik
kann er drosseln. Hebel dazu in **Abschnitt 10**.

---

## 1. Systemvoraussetzungen (bitte zuerst prüfen)

| Punkt | Anforderung | Prüfen |
|---|---|---|
| **Windows-Version** | **Windows 11** x64 (jede Build-Nr.) | `Win + R` → `winver` |
| **GPU (Grundfunktion)** | DirectX-12-fähig (praktisch jede GPU ab ~2016) | `dxdiag` → Anzeige |
| **GPU (guter Keyer!)** | **stark**: dediziert (NVIDIA/AMD) oder Intel **Iris Xe / Arc**. Alte integrierte Grafik (z. B. Intel **UHD 620**) ist für Echtzeit-MODNet **zu schwach** → Keyer langsam/Passthrough | `dxdiag` |
| **RAM** | ≥ 8 GB (16 GB empfohlen) | |
| **Festplatte** | ~5 GB frei für Code + Build | |

> ⚠️ **Windows 10 geht NICHT** für die virtuelle Kamera: die API `MFCreateVirtualCamera`
> gibt es erst ab Windows 11. Auf Win10 läuft alles außer der virtuellen Kamera.

---

## 2. Werkzeuge

Öffne **PowerShell** und prüfe jede Zeile (jede sollte eine Version ausgeben):

```powershell
git --version
node --version      # 22 (CI baut mit Node 22)
npm --version
cmake --version     # oder von VS mitgeliefert (siehe unten)
```

Falls etwas fehlt:
1. **Git for Windows**: https://git-scm.com/download/win  *(bringt „Git Bash" mit, die mehrere Skripte brauchen)*
2. **Node.js 22**: https://nodejs.org
3. **Visual Studio 2022 Community**: https://visualstudio.microsoft.com
   - Installer → Workload **„Desktopentwicklung mit C++"** anhaken.
   - Rechts unter „Installationsdetails" sicherstellen: **Windows 11 SDK** (≥ 10.0.22621)
     und **C++-CMake-Tools für Windows**.
4. **Python 3.11**: https://python.org  *(für node-gyp, u. a. `build:framebus`; beim Installieren „Add to PATH" anhaken.)*

> **CMake-Tipp:** Wenn `cmake` in PowerShell nicht gefunden wird, öffne stattdessen die
> **„Developer PowerShell for VS 2022"** (Startmenü): dort sind CMake + Compiler im PATH.
> **Alle Build-Schritte unten am besten in dieser Developer-PowerShell ausführen.**

---

## 3. Code auf den Windows-Rechner bringen

Beide Repos normal von GitHub klonen, Branch `dev` (kurze Pfade unter `C:\dev\`!):

```powershell
git clone https://github.com/pivotrecruiting/broadify-bridge.git C:\dev\broadify-bridge
cd C:\dev\broadify-bridge
git checkout dev

git clone https://github.com/pivotrecruiting/broadify.git C:\dev\broadify
cd C:\dev\broadify
git checkout dev
```

Im Repo getrackt sind der Quellcode, die ORT+DirectML-DLLs
(`apps/bridge/native/meeting-helper/deps/onnxruntime/windows-x64`), alle `*.ps1` und `CMakeLists.txt`.
Nicht im Repo und separat bzw. per Skript:
- `node_modules` → Schritt 4 (`npm install`).
- `.env`-Dateien (Secrets) → Schritt 5.
- `modnet.onnx` (KI-Modell) → Schritt 6 (`npm run download:modnet-model`).
- OpenVINO-Runtime (nur für Builds mit `MEETING_HELPER_ENABLE_OPENVINO=1`, z. B. `dist:win`)
  → `scripts\prepare-windows-openvino-deps.ps1`.

> Kurze Pfade wie `C:\dev\...` sind wichtig: Windows hat ein Pfadlängen-Limit.

---

## 4. Abhängigkeiten installieren (`npm install`)

**Drei** `npm install` nötig (`apps/bridge` ist ein **eigenständiges Paket ohne
Workspace-Verknüpfung** und braucht ein separates Install):

```powershell
cd C:\dev\broadify-bridge
npm install

cd C:\dev\broadify-bridge\apps\bridge
npm install

cd C:\dev\broadify
npm install
```

> **Falls `npm install` im Bridge-Repo bei `node-hid` oder `@napi-rs/canvas` abbricht**
> (native Pakete fürs Stream Deck): Meist ziehen die fertige Windows-Builds.
> Wenn nicht, brauchen sie die VS-C++-Tools + Python (Schritt 2).

---

## 5. Umgebungsdateien (`.env`)

Zwei Dateien mit Secrets, die nicht im Repo liegen. Die Inhalte kommen über einen sicheren
Kanal aus dem Team und gehören weder ins Repo noch in Chats oder KI-Werkzeuge:

```
C:\dev\broadify\.env.local                       (Webapp)
C:\dev\broadify-bridge\apps\bridge\.env          (Bridge)
```

> In einer vom Mac übernommenen Bridge-`.env` können **Mac-Pfade** stehen (z. B. `/Users/...`).
> Auf Windows-Pfade (`C:\...`) anpassen bzw. weglassen. `BRIDGE_ID` (Relay-Identität) und
> `BRIDGE_USER_DATA_DIR` (z. B. `C:\dev\broadify-bridge-data`) gelten nur für den Start der
> Bridge ohne Desktop-App (Abschnitt 9). Startet die Desktop-App die Bridge, vergibt der
> Main-Prozess ID und Datenordner selbst (`src/electron/services/bridge-process-contract.ts`).

---

## 6. KI-Modell holen (MODNet)

Der Windows-Keyer braucht `modnet.onnx` (nicht im Git, wird hash-verifiziert geladen).
**In „Git Bash"** (nicht PowerShell, das Skript ist ein Bash-Skript):

Das Skript braucht die Download-URL in der Umgebungsvariable **`MODNET_MODEL_URL`** (ist
sie nicht gesetzt, bricht es ab) und prüft danach die **SHA-256 gegen
`apps/bridge/native/meeting-helper/models/manifest.json`**. Der Sollwert steht nur dort.

```bash
cd /c/dev/broadify-bridge
export MODNET_MODEL_URL="<URL zum modnet.onnx-Asset>"   # SHA muss zum Manifest passen
npm run download:modnet-model
```

Das lädt das Modell nach `apps/bridge/native/meeting-helper/models/modnet.onnx`. Danach kurz kontrollieren:
```powershell
dir C:\dev\broadify-bridge\apps\bridge\native\meeting-helper\models\
```
→ `modnet.onnx` **und** `manifest.json` müssen da sein.

---

## 7. Meeting-Helper bauen (`meeting-helper.exe`)

In der **Developer-PowerShell for VS 2022**:

```powershell
cd C:\dev\broadify-bridge\apps\bridge\native\meeting-helper
.\build.ps1
```

Das macht alles automatisch:
1. `cmake` konfiguriert + baut `meeting-helper.exe` (Release).
2. Kopiert die Exe nach `native\meeting-helper\meeting-helper.exe`.
3. Kopiert die Laufzeit-DLLs daneben: mindestens `onnxruntime.dll`,
   `onnxruntime_providers_shared.dll`, `DirectML.dll` (aus `deps\onnxruntime\windows-x64\lib`);
   mit `MEETING_HELPER_ENABLE_OPENVINO=1` zusätzlich die OpenVINO- und TBB-DLLs.

**Erfolg =** am Ende liegt `meeting-helper.exe` im Ordner. Kontrolle:
```powershell
dir C:\dev\broadify-bridge\apps\bridge\native\meeting-helper\*.exe
dir C:\dev\broadify-bridge\apps\bridge\native\meeting-helper\*.dll   # mindestens 3 DLLs
```

> Wenn die Exe „gelockt" ist (Neubau schlägt fehl): läuft noch eine alte Instanz. Bridge
> stoppen bzw. den Helfer per Named-Pipe `control.shutdown` beenden, dann neu bauen.

### 7.1 MSVC-Runtime neben den Helfern (nur für `dist:win`)

`display-helper.exe` und `meeting-helper.exe` sind `/MD`-Builds: sie laden
`vcruntime140.dll`/`msvcp140.dll` zur Laufzeit. Auf einem PC **ohne** installiertes
VC++-Redistributable startet der Helfer sonst mit `0xC0000135` (`STATUS_DLL_NOT_FOUND`) gar
nicht erst, HDMI-Ausgänge bleiben unsichtbar. Deshalb packt das Release den kompletten
`Microsoft.VC143.CRT`-Satz aus dem Visual-Studio-Redist-Ordner **neben beide Helfer**
(Windows sucht DLLs zuerst im Ordner der Exe; die Dopplung pro Helfer-Ordner ist Absicht):

`concrt140.dll`, `msvcp140.dll`, `msvcp140_1.dll`, `msvcp140_2.dll`,
`msvcp140_atomic_wait.dll`, `msvcp140_codecvt_ids.dll`, `vccorlib140.dll`,
`vcruntime140.dll`, `vcruntime140_1.dll`
(Single Source of Truth: `scripts/lib/windows-vc-runtime.cjs`).

- `npm run dist:win` ruft nach dem Meeting-Helper-Build `npm run prepare:vc-runtime:windows`
  (`scripts/prepare-windows-vc-runtime.ps1`) auf. Das Skript liest den Redist-Ordner aus
  `$env:VCToolsRedistDir` (gesetzt von der **Developer PowerShell for VS 2022** bzw.
  `vcvars64`; alternativ `-RedistDir <…\VC\Redist\MSVC\14.xx.xxxxx>`), Fallback ist
  `vswhere`. Es kopiert die DLLs nach `build\windows-vc-runtime\` (gitignored) und bricht ab,
  sobald eine fehlt.
- `scripts/verify-release-artifacts.sh --arch x64` verlangt die gestagten DLLs,
  `electron-builder.config.cjs` packt sie nach `resources\native\display-helper\` und
  `resources\native\meeting-helper\`.
- Ein lokaler `dist:win` **außerhalb** einer Developer PowerShell schlägt mit einer
  klaren Meldung fehl (`VCToolsRedistDir is not set …`). Nicht ersetzen durch
  `/MT` oder `vc_redist.exe` im Installer: das MSI-Ziel bliebe kaputt und die Smoke-Tests
  blind.
- Gate auf dem CI-Runner (der das Redistributable installiert hat und das Problem sonst
  nicht sieht): `node scripts/verify-windows-native-dependencies.cjs` prüft per
  `dumpbin /DEPENDENTS`, dass jeder Import der gepackten Helfer-Exe/-DLLs entweder eine
  Windows-System-DLL ist oder im selben Ordner liegt.

---

## 8. Virtuelle Kamera bauen + registrieren (nur Windows 11)

Die virtuelle Kamera ist eine DLL (`broadify-vcam.dll`), die Windows als Kamera anmeldet.

**8.1 Bauen** (Developer-PowerShell):
```powershell
cd C:\dev\broadify-bridge\apps\bridge\native\vcam-helper\windows
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build --config Release
```
→ erzeugt `build\Release\broadify-vcam.dll`.

**8.2 Registrieren** in einer PowerShell **als Administrator** (Rechtsklick → „Als Administrator"):
```powershell
cd C:\dev\broadify-bridge\apps\bridge\native\vcam-helper\windows
.\deploy-vcam.ps1 -SourceDll .\build\Release\broadify-vcam.dll
```
Das Skript kopiert die DLL in den Ordner aus `-InstallDir` (Standard `C:\dev\broadify-vcam`)
und registriert sie (HKLM, `regsvr32`). `-SourceDll` zeigt auf die eben gebaute DLL. Bei einem
Neubau-Zyklus deregistriert das Skript zuerst die alte Kopie und registriert neu;
`-Unregister` entfernt die Registrierung.

**8.3 Prüfen:** Öffne die Windows-**Kamera-App**. Sobald der Meeting-Helfer läuft und ein
Programmbild produziert (Schritt 9 und 10), erscheint dort **„Broadify Camera"** mit Livebild.

> Die virtuelle Kamera liest die Bilder standardmäßig über **Shared Memory**
> (`shm_frame_reader.cpp`, Gegenstück `preview/vcam_shm_publisher.cpp` im Meeting-Helfer).
> Loopback-TCP `127.0.0.1:18787` ist der Rückfall. Diagnose: `docs/bridge/support/vcam-runbook.md`.

---

## 8.5 Display-Helper bauen (HDMI-Ausgang)

Der `display-helper` wird für den Studio-HDMI-Ausgang gebaut und nutzt **SDL2**. Das
Build-Skript sucht SDL2 unter `$env:SDL2_DIR` und unter `C:\SDL2`.

```powershell
cd C:\dev\broadify-bridge
npm run build:display-helper:windows
```
→ `display-helper.exe` mit `SDL2.dll` daneben.

---

## 9. Starten (Bridge + Webapp)

Der Normalweg auf dem Mac ist `npm run dev` im Repo-Root: die Electron-App startet die
Bridge als Kindprozess. **Unter Windows läuft dieses Root-Skript so nicht**: `dev:electron`
ruft macOS-Schritte auf (`prepare:presentation-runtime:macos`, `verify:vcam-helper`,
`build:display-helper` per bash) und setzt einen macOS-Pfad. Unter Windows wird die Bridge
deshalb direkt aus `apps/bridge` gestartet (zweiter Weg, Bridge ohne Desktop-App).

Zwei Terminals offen lassen.

**Terminal A: Bridge** (aus `apps/bridge`):
```powershell
cd C:\dev\broadify-bridge\apps\bridge
npm run dev
```
→ Bridge läuft auf `:8787` und verbindet sich mit dem Relay (mit der `BRIDGE_ID` aus der `.env`).

Der echte Grafik-Renderer braucht das FrameBus-Addon und den gebauten Renderer
(im Repo-Root: `npm run build:framebus` in Git Bash, `npm run build:graphics-renderer`).
Ohne diese Builds lässt sich der Renderer mit `$env:BRIDGE_GRAPHICS_RENDERER="stub"`
abschalten; gerenderte Templates sind dann unsichtbar.

**Terminal B: Webapp:**
```powershell
cd C:\dev\broadify
npm run dev
```
→ Webapp auf `http://localhost:3000`.

Im Browser die Webapp öffnen → sie sollte die Bridge als **verbunden** zeigen.

---

## 10. Testen + Performance

**10.1 Grundfunktion (Meeting):**
1. Webapp → **Meeting → Connections** → Engine/Kamera starten.
2. Kamera erscheint, Keyer greift → im Vorschaubild bist du freigestellt.
3. **Virtuelle Kamera:** Windows-Kamera-App öffnen → „Broadify Camera" zeigt dein
   gekeytes Bild. Dann in **Teams/Zoom** unter Kamera „Broadify Camera" wählen.

**10.2 Performance-Hebel (Keyer flüssig + sauber):**
- **GPU nutzen:** DirectML läuft automatisch auf der GPU; kein Schalter nötig. Prüfe im
  Task-Manager (Leistung → GPU), dass beim Keying GPU-Last entsteht.
- **Auflösung/Qualität** wird über den Performance-Modus gesteuert (`high_quality`=512,
  `balanced`=320, `performance`=256). Standard ist `balanced`. Bei einer starken GPU
  kannst du auf `high_quality` gehen (schärfere Kante), bei schwacher auf `performance`.
- **Wichtig: Auflösungswechsel kosten.** DirectML kompiliert seine Kernel pro Auflösung
  neu (~mehrere Sekunden Kaltstart beim ersten Frame nach einem Wechsel). Nach einem
  Wechsel ein paar Sekunden warten, bis es sich einpegelt. Nicht ständig zwischen Modi
  springen.
- **Realistische Erwartung:** Auf guter GPU flüssig + scharf. Auf schwacher integrierter
  Grafik kann `mask_age` über das Limit steigen → der Keyer schaltet zum Schutz auf
  Passthrough (dein echter Hintergrund wird sichtbar). Dann `performance`-Modus nehmen
  oder eine bessere GPU.

---

## 11. Installer und Signierung

Lokaler Installer: `npm run dist:win` (electron-builder, NSIS und MSI). Signierung,
unsignierter Entwicklungs-Build (`BROADIFY_ALLOW_UNSIGNED_WINDOWS_BUILD=1`) und die
Registrierung der virtuellen Kamera durch den Installer: `docs/signing/windows-signing.md`.
`deploy-vcam.ps1` bleibt der Dev-Workflow für lokale Builds.

---

## 12. Troubleshooting (dokumentierte Ursachen)

| Symptom | Ursache / Lösung |
|---|---|
| `cmake` nicht gefunden | **Developer PowerShell for VS 2022** benutzen (CMake + Compiler im PATH). |
| `npm run download:modnet-model` schlägt fehl | In **Git Bash** ausführen (Bash-Skript), nicht PowerShell. `MODNET_MODEL_URL` gesetzt? Internet nötig. |
| Helfer baut nicht neu / „locked" | Alte Instanz läuft → Bridge/Helfer beenden (`control.shutdown`), dann neu bauen. |
| „Broadify Camera" schwarz | Normal ohne laufenden Helfer. Erst Engine/Kamera in der Webapp starten. |
| „Broadify Camera" fehlt in Teams/Zoom | VCam nicht registriert (Schritt 8.2 als **Admin**) **oder** Windows 10 (nicht unterstützt). Zoom ggf. neu starten. |
| Kamera kein Bild | Kamera-Datenschutz in den Windows-Einstellungen für Desktop-Apps erlauben. |
| Keyer dauerhaft Passthrough | GPU zu schwach/gedrosselt → `performance`-Modus; Task-Manager-GPU-Last prüfen; nach Auflösungswechsel einpegeln lassen. |
| Grafiken/Bauchbinden unsichtbar | `BRIDGE_GRAPHICS_RENDERER=stub` gesetzt → Renderer ist abgeschaltet (Abschnitt 9). Hochgeladene Bilder/Logos gehen trotzdem. |
| Helfer endet mit `0xC0000135` / HDMI unsichtbar auf fremdem PC | `STATUS_DLL_NOT_FOUND`: VC++-Runtime fehlt neben der Exe. Release-Build packt sie mit (Abschnitt 7.1); Dev-Rechner: `vc_redist.x64.exe` installieren oder `npm run prepare:vc-runtime:windows`. |
| `prepare-windows-vc-runtime.ps1`: `VCToolsRedistDir is not set` | `dist:win` aus der **Developer PowerShell for VS 2022** starten oder `-RedistDir` setzen (Abschnitt 7.1). |

---

## 13. Kurz-Referenz (die wichtigsten Befehle)

```powershell
# Einmalig
cd C:\dev\broadify-bridge;             npm install
cd C:\dev\broadify-bridge\apps\bridge; npm install
cd C:\dev\broadify;                    npm install

# Modell (Git Bash!)
cd /c/dev/broadify-bridge; npm run download:modnet-model

# Meeting-Helper bauen (Developer PowerShell)
cd C:\dev\broadify-bridge\apps\bridge\native\meeting-helper; .\build.ps1

# VCam bauen + registrieren (Admin-PowerShell)
cd C:\dev\broadify-bridge\apps\bridge\native\vcam-helper\windows
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release; cmake --build build --config Release
.\deploy-vcam.ps1 -SourceDll .\build\Release\broadify-vcam.dll

# Starten
cd C:\dev\broadify-bridge\apps\bridge; npm run dev   # Terminal A
cd C:\dev\broadify;                    npm run dev   # Terminal B
```

Bei Problemen ist die Terminal-Ausgabe (Bridge + Helfer-stdout) die Wahrheitsquelle.
