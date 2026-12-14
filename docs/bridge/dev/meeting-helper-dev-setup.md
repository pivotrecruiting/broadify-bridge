# Meeting Helper Dev Setup

Der Meeting-Pfad verwendet keinen Python-Sidecar mehr. Die Bridge startet den
nativen C++ `meeting-helper`; Frames laufen über FrameBus, Steuerung über
JSON-RPC auf einem lokalen Control-Socket.

## Build

MODNet ist im nativen Helper der Hauptpfad. macOS baut CoreML und Apple Vision
ohne ONNX Runtime. Windows erwartet ONNX Runtime DirectML und `modnet.onnx`.

```bash
npm run build:meeting-helper
```

Direkt:

```bash
bash apps/bridge/native/meeting-helper/build.sh
```

Windows:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File apps\bridge\native\meeting-helper\build.ps1
```

### OpenVINO-Backend (Windows, optional)

Das OpenVINO-Matting-Backend (MODNet auf Intel GPU/NPU, siehe
`docs/bridge/architecture/meeting-keyer-auto-degradation.md`, Abschnitt
"Matting Backends") ist ein Build-Opt-in; `dist:win` aktiviert es immer.

```powershell
# 1. Vendored Runtime holen (gepinnte Version + SHA256-Verifikation):
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\prepare-windows-openvino-deps.ps1

# 2. Helper mit OpenVINO bauen (kopiert die Runtime-DLLs neben die exe):
$env:MEETING_HELPER_ENABLE_OPENVINO = "1"
powershell -NoProfile -ExecutionPolicy Bypass -File apps\bridge\native\meeting-helper\build.ps1
```

A/B-Benchmark DirectML vs. OpenVINO in einem Kommando (der Self-Test
benchmarkt bei einkompiliertem OpenVINO BEIDE Backends, Felder `backend` +
`provider` unterscheiden die Sektionen):

```powershell
apps\bridge\native\meeting-helper\meeting-helper.exe --keyer-self-test --models-dir apps\bridge\native\meeting-helper\models
# oder: npm run test:meeting-helper-keyer-hardware
```

INT8-IR (optional, offline): `scripts/quantize-modnet-openvino.md`.

### Bildschirmfreigabe (Windows)

Der Windows-Helper verwendet Windows.Graphics.Capture (WGC) fuer
Bildschirm- und Fensterquellen. Mindestversion ist Windows 10 1903 (Build
18362) fuer `CreateForWindow`/`CreateForMonitor`; der Cursor-Schalter wird nur
gesetzt, wenn Windows 10 2004 (Build 19041) die Eigenschaft
`IsCursorCaptureEnabled` meldet. Es gibt keinen Permission-Prompt. Der gelbe
Systemrahmen ist Windows-Verhalten und wird im Helper nicht abgeschaltet.

Manueller Smoke-Test ueber die Control-Pipe:

```json
{"id":"screen-list","method":"screen.list","params":{}}
{"id":"screen-start","method":"screen.start","params":{"source_id":"monitor:0x...","include_cursor":true}}
{"id":"media","method":"program.update","section":"media_layer","values":{"enabled":true,"source":"screen","mode":"fullscreen"}}
```

Danach die lokale MJPEG-Preview (`/preview.mjpg`) oder VCam-Ausgabe pruefen.
`screen_capture_metrics` erscheint ungefaehr alle 300 Capture-Frames und
berichtet `map_swizzle_ms`, `content_width`, `content_height` und `mip_level`;
diese Werte dienen dem Windows-Spike fuer FrameArrived-/Readback-Spitzen.

### Spike-Skript fuer Bildschirmfreigabe (macOS + Windows)

`apps/bridge/native/meeting-helper/tools/spike-screen-share.py` startet einen
Helper-Build, spricht den Control-Kanal direkt an (Unix-Socket bzw. Named Pipe)
und misst den Screen-Share-Pfad. Es braucht nur Python 3 (keine Pakete).

```bash
# Nur Kontrakt pruefen (kein UI, keine Aufnahme):
python3 tools/spike-screen-share.py --list-only --helper <helper-binary> --out ./list1
# macOS: System-Picker, danach 60 s Messung mit automatischer Bewegung:
python3 tools/spike-screen-share.py --full --motion --helper "<.app>/Contents/MacOS/BroadifyMeetingHelper" --out ./full1
# Windows: Quelle aus screen.list waehlen und messen:
python tools\spike-screen-share.py --full --motion --source monitor:0x10001 --helper .\meeting-helper.exe --out .\full1
```

Ausgabe: `SUMMARY render_fps/capture_fps/cpu`, `screen_capture_metrics`-Events
(Windows), `share-fullscreen.jpg` und `share-pip.jpg` aus der MJPEG-Preview.
Go-Kriterien des Stage-0-Spikes stehen in
`docs/bridge/features/meeting-screen-sharing.md`.

## Runtime-Vertrag

Die Bridge spawnt:

```bash
apps/bridge/native/meeting-helper/meeting-helper \
  --run \
  --parent-pid <bridge-pid> \
  --preview-port <port> \
  --control-socket <path> \
  --framebus-name broadify-meeting-framebus \
  --models-dir <path> \
  --width 1280 \
  --height 720 \
  --fps 30
```

Wichtige Env-Fallbacks:

| Variable | Zweck |
| --- | --- |
| `BRIDGE_MEETING_HELPER_PATH` | Bridge-Override für das Helper-Binary |
| `BRIDGE_MEETING_CONTROL_SOCKET` | Bridge-Override für den Control-Socket |
| `BRIDGE_MEETING_FRAMEBUS_NAME` | FrameBus-Segmentname |
| `BRIDGE_MEETING_MODELS_DIR` | Bridge-Override für das Modellverzeichnis |
| `MEETING_MODELS_DIR` | Modellverzeichnis im Helper |
| `BROADIFY_MEETING_GPU_COMPOSITOR=0` | Metal-Compositor deaktivieren |
| `BROADIFY_MEETING_GPU_COMPOSITOR_D3D11=0` | D3D11-Compositor deaktivieren |
| `BROADIFY_MEETING_GPU_PIPELINE=0` | Fused CoreML-Pipeline deaktivieren |
| `BROADIFY_MEETING_GPU_REFINE=0` | MPS-Maskenverfeinerung deaktivieren |
| `BROADIFY_MEETING_GPU_GUIDED=0` | D3D11 Guided Refine deaktivieren |
| `BROADIFY_MEETING_LIVE_SNAP` | Live-Edge-Snap: unset = Auto (age-gated, Snap nur bei frischer Maske), `1` = immer an, `0` = immer aus (kein Ghost/Jitter bei alter Maske) |
| `BROADIFY_MEETING_GPU_RADIUS` | Radius des MPS Guided Filters |
| `BROADIFY_MEETING_GPU_EPSILON` | Epsilon des MPS Guided Filters |
| `BROADIFY_MEETING_GPU_REFINE_BUDGET_MS` | macOS-Budget fuer automatische Refine-Stepdowns |
| `BROADIFY_MEETING_GPU_REFINE_WIDTH` | Zielbreite der MPS-Maske |
| `BROADIFY_MEETING_GPU_EMA` | EMA-Staerke der MPS-Koeffizienten |
| `BROADIFY_MEETING_COREML_UNITS` | CoreML Compute Units waehlen |
| `BROADIFY_MEETING_GUIDED_RADIUS` | Radius des portablen Guided Filters |
| `BROADIFY_MEETING_GUIDED_EPSILON` | Epsilon des portablen Guided Filters |
| `BROADIFY_MEETING_KEYER_DML_LEGACY=1` | DirectML Device 0 erzwingen |
| `BROADIFY_MEETING_AUTO_DEGRADE=0` | Auto-Degradation-Governor (Windows fused) deaktivieren |
| `BROADIFY_MEETING_KEYER_CADENCE` | Inferenz-Kadenz: `auto`/`0`/`N` (siehe `meeting-keyer-auto-degradation.md`) |
| `BROADIFY_MEETING_KEYER_MAX_INFERENCE_MS` | Test-Override fuer die Step-Down-Schwelle des Governors |
| `BROADIFY_MEETING_KEYER_BACKEND` | `modnet`/`openvino_modnet` erzwingt das Matting-Backend (Windows-Factory) |
| `BROADIFY_MEETING_KEYER_OPENVINO=0` | OpenVINO-Kill-Switch: immer ONNX Runtime/DirectML |
| `BROADIFY_MEETING_KEYER_FP16=1` | Halbpraezises MODNet-Modell laden (Windows/DirectML; wirkt nur mit deploytem `modnet-fp16`, siehe `meeting-windows-performance.md`) |
| `BROADIFY_MEETING_KEYER_IO_BINDING=1` | DirectML-Inferenz ueber ORT-IoBinding (A/B-Experiment, siehe `meeting-windows-performance.md`) |
| `BROADIFY_MEETING_KEYER_ZEROCOPY=1` | Zero-Copy-Device-Input: MODNet-Tensor per D3D12-Compute auf der GPU bauen (Windows/DirectML, siehe `meeting-windows-performance.md`) |
| `BROADIFY_MEETING_KEYER_LETTERBOX=1` | Windows-Kill-Switch: MODNet-Eingang wieder als Letterbox mit grauen Balken statt Fill (ganzer Frame auf den N x N-Tensor gestreckt, Default); einmal pro Helper-Prozess gelesen. Erreicht den Windows-Helper ueber die geerbte Umgebung (z. B. Zeile in `%APPDATA%\Broadify Bridge RC\.env`, wirkt nach Neustart von Broadify Bridge, da die `.env` beim App-Start gelesen wird); aktive Geometrie: `keyer_input_geometry` in `meeting-helper-events.log`. Nicht-Windows-Builds ignorieren ihn. Siehe `meeting-keyer-windows.md` |
| `BROADIFY_MEETING_OPENVINO_DEVICE` | `AUTO` (Default, expandiert zu `AUTO:NPU,GPU,CPU`)/`NPU`/`GPU`/`CPU` |
| `BROADIFY_MEETING_STALL_RECOVERY` | `1` = eine Kamera ohne Bilder nach 3 s automatisch neu oeffnen, `0` = nur melden. Ohne Wert: an unter macOS, aus unter Windows. Die Bridge reicht ihn als `--stall-recovery 0\|1` weiter, nicht als `--env`. Siehe `meeting-camera-lifecycle.md` |

Beim Start des macOS-App-Bundles reicht die Bridge ausschließlich diese
dokumentierten `BROADIFY_MEETING_*`-Variablen als validierte `--env`-Argumente
weiter. Die Werte werden in Lifecycle-Logs nicht ausgegeben. `--parent-pid`
aktiviert den Orphan-Watchdog, damit der Helper nach einem Bridge-Absturz Kamera
und VCam nicht weiter belegt.

### Test-Kameras (`--synthetic-cameras`)

Nur fuer Tests und Dauerlaeufe; die Bridge setzt den Schalter nie. Mit
`--synthetic-cameras` nimmt der Helper statt AVFoundation bzw. Media Foundation
die skriptbare Test-Kamera (`capture/camera_synthetic.h`). Kein Geraet wird
geoeffnet. Die Liste hat zwei Kameras (`synthetic-camera-1`, `synthetic-camera-2`),
jede liefert ein einfarbiges Bild in der angeforderten Groesse und Bildrate.
Bildschirmfreigabe, Aufnahme und virtuelle Kamera bleiben die echten.

Nur in diesem Modus gibt es den Fehler-Befehl `camera.synthetic.fault`
(sonst `unknown_method`):

```json
{"id":"f1","method":"camera.synthetic.fault","stable_key":"synthetic-camera-2","delivering":false}
{"id":"f2","method":"camera.synthetic.fault","stable_key":"synthetic-camera-1","open_delay_ms":1500,"open_fails":false}
{"id":"f3","method":"camera.synthetic.fault","devices":["synthetic-camera-2","synthetic-camera-1","usb-neu"]}
{"id":"f4","method":"camera.synthetic.fault","stable_key":"synthetic-camera-1","first_frame_delay_ms":8000,"startup_gap_ms":4000}
```

- `delivering: false` laesst die Kamera haengen (keine Bilder, kein Fehler).
- `open_delay_ms` macht jedes Oeffnen langsam, `open_fails: true` laesst es scheitern.
  Ein langsames Oeffnen laeuft im Helper als Auftrag (`camera_opens` in `state.get`): Status
  und Schnitt auf eine andere offene Kamera antworten waehrenddessen.
- `first_frame_delay_ms` laesst jede Session erst so lange nach dem Oeffnen ihr erstes
  Bild liefern, `startup_gap_ms` danach einmal so lange pausieren (langsamer Anlauf).
- `devices` setzt die Liste neu: Reihenfolge, abgezogene Kamera (fehlt), neue
  Kamera (neuer Schluessel).

Die Antwort listet jede bekannte Kamera mit Skript, Listenplatz und der Zahl der
geoeffneten und geschlossenen Sessions. Regeln und Grenzen der Test-Kamera:
`docs/bridge/features/meeting-camera-lifecycle.md`, Abschnitt "Test-Kamera".

### Kamera-Labor (`--camera-lab`)

Nur fuer Messungen am Geraet und nur nach dem Go des Owners; die Bridge setzt den Schalter nie.
Der Helfer oeffnet ohne Bridge die echten Kameras ueber dieselben Backends wie im Meeting
(AVFoundation bzw. Media Foundation), fuehrt durch die Schritte und schreibt JSON-Zeilen
(`"type":"camera_lab"`) auf stdout. Fragen gehen auf stderr. Enter geht weiter, Ctrl+C beendet
sofort.

Vorher die Bridge und jede andere App beenden, die eine Kamera nutzt: Das Labor oeffnet jede
Kamera mehrmals und aendert unter macOS ihr Format, das fuer alle Apps gilt.

```bash
# macOS: das Binary im Bundle direkt starten (ueber `open` fehlt stdout).
# Das Terminal braucht die Kamera-Freigabe.
apps/bridge/native/meeting-helper/build/BroadifyMeetingHelper.app/Contents/MacOS/BroadifyMeetingHelper \
  --camera-lab --event-log ~/broadify-messungen/kamera-labor-mac.jsonl
# Windows
meeting-helper.exe --camera-lab --event-log %USERPROFILE%\broadify-messungen\kamera-labor-win.jsonl
```

`--event-log` schreibt dieselben Zeilen in eine Datei; der Ordner muss schon existieren.
`--width`, `--height` und `--fps` setzen
das Format beim Oeffnen (Standard 1920x1080 bei 30 fps). Mit `--synthetic-cameras` laeuft das
Labor auf den Test-Kameras, ohne Formatwechsel, zweiten Leser und Benachrichtigungen; es oeffnet
dann kein Geraet:

```bash
printf '\nn\n\n' | apps/bridge/native/meeting-helper/build/BroadifyMeetingHelper.app/Contents/MacOS/BroadifyMeetingHelper \
  --camera-lab --synthetic-cameras
```

| Schritt | Zeilen | Was sie zeigen |
| --- | --- | --- |
| Start | `start` | Format, ob Formatwechsel und zweiter Leser auf dieser Plattform gehen. Erst Enter oeffnet etwas |
| Geraeteliste | `devices` (Runde 0, 1, ...), `devices_compare` | stable keys und Reihenfolge. Nach jedem Umstecken (gleicher oder anderer Port, iPhone dazu) Enter fuer eine neue Runde, verglichen mit Runde 0; `n` und Enter listet ein letztes Mal und geht weiter. Gemessen werden die Kameras dieser letzten Runde |
| Erstes Bild | `first_frame` (drei je Kamera), `first_frame_summary` | Dauer von `start()` (`open_ms`), Zeit bis zum ersten Bild (`first_frame_ms`, Grenze 10 s), gemeldetes Format. `not listed`: die Kamera fehlt inzwischen in der Liste |
| Formatwechsel (macOS) | `format_change` je Wechsel | in der laufenden Sitzung: 1080p mit 25, 50, 60 und 30 fps, dann 4K und zurueck. Groesste Luecke (`max_gap_ms`), normale Luecke davor (`baseline_gap_ms`), Zeit bis zum ersten Bild in der neuen Groesse (`first_new_size_ms`, `null` ohne Groessenwechsel), Dauer des Aufrufs. Gelesen wird mindestens 3 s, laenger solange der Aufruf laeuft oder eine Luecke offen ist, hoechstens 10 s; eine dann noch offene Luecke steht in `open_gap_ms` (untere Grenze). Laeuft der Aufruf an der Grenze noch, wartet das Labor auf ihn und liest keine Bilder; diese Wartezeit zaehlt nicht als Luecke, und der naechste Wechsel beginnt beim ersten Bild danach. `sessions_opened` / `sessions_closed` (vom Ende der vorigen Zeile an, also mit der 1 s Vorlauf): hat das Backend die Kamera dabei neu geoeffnet, ist die Luecke kein Wechsel in der Sitzung |
| Zweiter Leser (Windows) | `second_reader` | HRESULTs von Quelle, Leser und erstem Lesen des zweiten Lesers; was der erste Leser waehrenddessen und danach lieferte; Sitzungen auf und zu |
| Beobachtung | `observe` (Benachrichtigungen, Luecken ueber 250 ms), `observe_summary` | alle Kameras offen. Deckel zu, Sperre, Aufwachen, dann Enter. Je Kamera: groesste Luecke, Zeit bis zum ersten Bild nach der letzten Benachrichtigung, Sitzungen auf und zu |

- Formatwechsel nur unter macOS: Das Labor setzt Format und Bilddauer des Geraets wie das Backend
  beim Oeffnen (`applyCaptureFormat`). Das Format gilt fuer den ganzen Prozess, die laufende
  Sitzung wechselt also mit.
- Zweiter Leser nur unter Windows: eine zweite Quelle mit asynchronem Leser im nativen Format,
  ein Bild, Grenze 5 s.
- Benachrichtigungen nur unter macOS: Schlaf, Aufwachen, Bildschirm aus und an, Sitzungswechsel,
  Sperre, Fehler, Unterbrechung, Start und Stopp jeder Capture-Sitzung, Kameras an und ab. Unter
  Windows stehen nur die eigenen Fehlerzeilen des Backends (`camera_capture_error`) dazwischen.
- Das Labor oeffnet jede Kamera ueber ihren stable key: die Position kommt aus einer frischen
  Liste, und wo das Backend die laufende Kamera nennt (macOS), wird sie geprueft
  (`another camera streams: ...`). Die Beobachtung oeffnet die Kameras an ihren Positionen von
  jetzt und prueft danach ebenso, welche Geraete laufen: `not opened` fuer einen angefragten
  Schluessel ohne Sitzung, `opened, not requested` fuer ein Geraet, das statt seiner lief. Die
  Proben (Formatwechsel, zweiter Leser) bekommen den Listeneintrag, unter dem die Kamera eben
  geoeffnet wurde.
- Das Backend arbeitet wie im Meeting. macOS oeffnet eine Kamera nach einem Laufzeitfehler selbst
  wieder; das zeigen `sessions_opened` und `sessions_closed` bei Formatwechsel, zweitem Leser und
  Beobachtung. Die Bildstand-Wiederherstellung der Programmschleife laeuft im Labor nicht.
- Die Zeilen enthalten Geraetenamen und Geraete-IDs. Sie bleiben auf dem Rechner und kommen nie
  ins Repository.
- Stand: Das Labor ist nie an einem Geraet gelaufen, nur einmal mit `--synthetic-cameras`. Die
  Logik laeuft in ctest (`camera_lab_test`) auf der Test-Kamera; die Windows-Datei kompiliert nur
  die CI.

### Messskript Kontinuitaet

```bash
node scripts/measure-meeting-continuity.cjs                      # Ergebnisse in ~/broadify-messungen
node scripts/measure-meeting-continuity.cjs --out <Ordner> --bridge http://127.0.0.1:8787
```

Misst gegen die laufende Bridge (`GET /meeting/continuity`, nur lokal). Vorbereitung: Meeting
laeuft, zwei Kameras offen, Teams oder Zoom zeigt die Broadify-Kamera, Web-App offen. Sechs
Schritte mit je einem Enter: `camera_switch`, `keying_on_off`, `format_switch`, `web_reload`,
`helper_kill`, `static_picture_60s`. Waehrend eines Schritts liest das Skript die Route jede
Sekunde. Nach jedem Schritt schreibt es `kontinuitaet-<Zeit>-<Plattform>.json` und `.md`. Ein
Ordner im Repository wird abgelehnt. Die Markdown-Tabelle zeigt nur Summen; Geraete-IDs stehen
nur im JSON. Erlaubte Werte je Schritt: `docs/bridge/features/meeting-continuity-contract.md`.
Tests: `npm run test:measure-continuity`.

## Refine-Width-Messung (vor Default-Flip)

Vor einer Anhebung der Defaults muss das Feldprotokoll auf mindestens diesen
Geraeten laufen: Apple Silicon Mac, Intel-Mac und Windows-iGPU.

Messpins:

| Plattform | Pin |
| --- | --- |
| macOS | `BROADIFY_MEETING_GPU_REFINE_WIDTH=1920` |
| Windows | `BROADIFY_MEETING_MASK_WORK_WIDTH=960` |

Pro Messung: 2 Minuten stabile Meeting-Helper-Nutzung mit Keyer und Program
Output. Gate fuer den Default-Flip:

- `program_fps >= 29.5`
- `program_frame_ms` p95 < 25
- macOS: `mask_apply_ms` p95 < 8
- `mask_width x mask_height` = 1920x1080 auf macOS und 960x540 auf Windows
- Windows: keine Tier-Wechsel-Events waehrend des Messfensters

Der macOS-VCam-Reader verwendet denselben Standardnamen:
`broadify-meeting-framebus`. Wenn `BRIDGE_MEETING_FRAMEBUS_NAME` gesetzt wird,
muss die Camera Extension entsprechend gebaut bzw. angepasst werden.

FrameBus-Namen werden plattformspezifisch normalisiert. macOS/Linux verwenden
POSIX Shared Memory mit fuehrendem `/`. Windows verwendet native File Mappings
im `Local\` Namespace und entfernt `/` sowie `\` aus dem Segmentnamen. Der
native Meeting Helper nutzt dieselbe Normalisierung wie das FrameBus N-API
Addon, damit Renderer-, Meeting- und VCam-Pfade dieselben Segmente oeffnen.

## Kamera-Freigabe macOS

Auf macOS laeuft der Kamera-Capture in `Broadify Bridge Meeting Helper.app`.
Die Bridge startet dieses Bundle ueber LaunchServices, nicht direkt ueber das
Executable, damit macOS TCC den Prozess als App-Bundle mit Kamera-Usage-String
bewerten kann. Die TCC-Identitaet bleibt
`com.broadify.bridge.meeting-helper`; der sichtbare Name in System Settings >
Datenschutz & Sicherheit > Kamera ist `Broadify Meeting`.

Nach `meeting_engine_start` ruft die Bridge den Helper-RPC
`camera.permission.request` fire-and-forget auf. Wenn der Status noch
`not_determined` ist, zeigt macOS den Kamera-Freigabe-Dialog. Der Meeting-Start
blockiert nicht auf die Nutzerentscheidung. `camera.list` und `camera.start`
bleiben permission-gated und liefern bei fehlender oder eingeschraenkter
Freigabe den stabilen Fehlercode `camera_permission_denied`.

## Bildschirmfreigabe

Die Bildschirmfreigabe laeuft ueber die Helper-RPCs `screen.list`,
`screen.start`, `screen.stop` und `screen.pick`. Die Bridge reicht sie als
`meeting_screen_list`, `meeting_screen_start`, `meeting_screen_stop` und
`meeting_screen_pick` weiter. Der Status liegt unter
`engine.screen_capture`; die aktive Programmebene meldet
`engine.program.media_layer.source: "screen"`.

macOS 14+ nutzt den ScreenCaptureKit-Systempicker (Backend in PR2/PR3). Dieser
Picker-Pfad benoetigt keinen klassischen Screen-Recording-TCC-Dialog. macOS 13
meldet `unsupported_os` ueber `screen_capture.capabilities.unsupported_reason`;
der alte TCC-Capture-Pfad ist bewusst nicht Teil dieses PRs.

Windows nutzt Windows Graphics Capture (Backend in PR2/PR3) und erwartet
Windows 10 1903 oder neuer. `include_cursor` ist ab Windows 10 2004
plattformseitig verfuegbar.

Manueller Smoke-Test gegen den Control-Socket:

```json
{"id":"req-1","method":"screen.list","params":{}}
{"id":"req-2","method":"screen.pick","params":{"include_cursor":true}}
```

Danach die MJPEG-Preview oeffnen und `meeting_get_state` pruefen:
`engine.screen_capture.running` muss nach Auswahl `true` werden und
`engine.program.media_layer.source` muss `screen` melden.

## Bildschirmfreigabe macOS

Die Bildschirmfreigabe nutzt auf macOS 14+ den System-Picker von
ScreenCaptureKit (`SCContentSharingPicker`). Dieser Picker braucht keine
Screen-Recording-Freigabe in System Settings und soll deshalb keinen TCC-Dialog
fuer Bildschirmaufnahme ausloesen. Auf macOS 13 meldet der Helper
`unsupported_os`; Enumeration ist in dieser Stufe nicht aktiv.

Manueller Test ueber den Control-Socket:

1. `screen.pick` senden und im System-Picker Display, Fenster oder App waehlen.
2. `program.update` fuer `media_layer` senden:

   ```json
   {"section":"media_layer","values":{"enabled":true,"source":"screen","mode":"fullscreen"}}
   ```

3. MJPEG-Preview oeffnen und pruefen, dass die Freigabe im Program-Bild
   sichtbar ist.

Relevante Events:

- `screen_capture_picker` mit `event: "presented"`, `"cancelled"` oder
  `"failed"`.
- `screen_capture_started` mit `kind`, `width`, `height` und `fps`.
- `screen_capture_source_changed`, wenn der Nutzer die Auswahl ueber den
  Picker-Menueleistenpfad aendert.
- `screen_capture_stopped` mit `reason: "user_stop"`, `"stream_stopped"` oder
  `"item_closed"`.
- `screen_capture_error` mit stabilem Fehlercode und Diagnose-Message.

## Virtuelle Kamera macOS

Die virtuelle Kamera ist eine CoreMediaIO Camera Extension unter
`apps/bridge/native/vcam-helper`. Sie stellt `broadify Camera` fuer Zoom, Meet
und Teams bereit. Wegen macOS-SystemExtension-Sandboxing konsumiert die
Extension den fertigen Program-Frame ueber den lokalen Raw-Frame-Stream des
Meeting-Helpers (TCP 18787), nicht ueber den FrameBus.

Der Helper kennt deshalb zwei voneinander unabhaengige Program-Outputs:

| Output | RPC | Leser |
| --- | --- | --- |
| FrameBus (Shared Memory) | `output.framebus.start/stop/status` | kein Leser in der Bridge mehr (das Display-Fenster wurde 2026-12 entfernt); Start nur ueber `meeting_output_configure` mit `target: framebus` |
| Raw-Frame-Stream (TCP) | `output.vcam.raw.start/stop` | macOS-Extension, Windows-Media-Source-DLL |

`virtualCameraStart()` armiert nur den Raw-Frame-Stream und liefert den
FrameBus-Status read-only als `framebus_output` mit; es startet den FrameBus
nicht mehr (das kopierte sonst jeden 1080p-Frame, ~250 MB/s, in ein Segment
ohne Leser). `virtualCameraStop()` stoppt entsprechend nur den Raw-Frame-Stream
und laesst einen laufenden FrameBus unangetastet.

Das FrameBus-Segment existiert nur, solange der Ausgang an ist: Die Bildschleife
legt es im ersten Takt nach `output.framebus.start` an und entfernt es im ersten
Takt nach `output.framebus.stop`. Scheitert das Anlegen, meldet der Helper ein
Event `{"type":"error","code":"framebus_open_failed"}` (ueber `emitHelperEvent`,
auf macOS also auch ueber `state.get.helper_events`), setzt `framebus_running`
wieder auf `false` und rechnet das Bild weiter. Ein neues `output.framebus.start`
versucht es erneut. Vorher legte die Schleife das Segment beim Start an und
endete still, wenn das scheiterte: kein Programmbild, keine virtuelle Kamera,
keine Live-Kachel (Audit CTRL-V8, PIPE-11). Auf Windows scheitert das Anlegen
auch, wenn ein Mapping dieses Namens noch gehalten wird (`ERROR_ALREADY_EXISTS`);
POSIX uebernimmt den Namen wie bisher mit einem neuen Segment.

```bash
npm run build:vcam-helper
```

Danach:

1. `apps/bridge/native/vcam-helper/build/Release/BroadifyVCam.app` nach
   `/Applications` kopieren.
2. `meeting_engine_start` ausloesen. Die Bridge armiert die virtuelle Kamera
   automatisch mit (Auto-Arm); alternativ manuell
   `meeting_output_configure` mit `target: "virtual_camera"`,
   `action: "start"` senden. Die Bridge oeffnet die App. Ein FrameBus-Start
   ist dafuer nicht noetig.
3. macOS-Freigabe in System Settings bestaetigen und in der Meeting-App
   `broadify Camera` auswaehlen.

`npm run dev` installiert die VCam-System-Extension nicht automatisch. Der Dev-
Start prueft nur mit `verify:vcam-helper`, ob die bereits aktivierte Extension
zur installierten App passt und ob AVFoundation `broadify Camera` listet.

Wenn `/Applications/BroadifyVCam.app` fehlt oder der VCam-Helper bewusst neu
installiert werden soll, fuehre zuerst aus:

```bash
npm run setup:vcam-helper
```

Wenn `BroadifyVCam.app` zwar startet, aber kein Kamera-Device erscheint, pruefe
danach:

- `npm run verify:vcam-helper`
- `systemextensionsctl list | grep broadify`
- `log show --last 2h --predicate 'eventMessage CONTAINS[c] "com.apple.developer.system-extension.install" OR eventMessage CONTAINS[c] "com.broadify.vcam"'`

Wenn die aktivierte System-Extension-Version nicht zur installierten App passt
oder AVFoundation `broadify Camera` nicht listet, bricht `npm run dev` ab,
statt mit einer kaputten VCam-Annahme weiterzulaufen.

Ein typischer Fehlfall ist ein Provisioning-/Signing-Problem der Container-App.
Dann erscheint im Log `Unsatisfied entitlements: com.apple.developer.system-extension.install`
und die Extension wird von macOS nicht aktiviert.

## IPC

JSON-RPC Requests sind newline-delimited:

```json
{"id":"req-1","method":"control.ping","params":{}}
```

Responses:

```json
{"id":"req-1","ok":true,"result":{"pong":true}}
```

Der Helper schreibt Async-Events auf stdout:

```json
{"type":"ready","framebus":"broadify-meeting-framebus","preview_port":9123}
{"type":"metrics","fps":30,"keyer":"passthrough","inference_ms":null,"drops":0}
{"type":"error","code":"model_missing","message":"modnet.onnx not found"}
{"type":"screen_capture_started","source_id":"display:1"}
{"type":"screen_capture_stopped","reason":"item_closed"}
{"type":"screen_capture_source_changed","source_id":"display:2"}
{"type":"screen_capture_picker","event":"opened"}
{"type":"screen_capture_error","code":"screen_start_failed","message":"Could not start screen sharing."}
```

Bei einem Launch ueber macOS LaunchServices wird Helper-stdout nicht
zuverlaessig an den Bridge-Prozess weitergereicht. Deshalb fragt die Bridge den
Keyer-Status ueber `keyer.get` ab und protokolliert Backend-Wechsel als
`[Meeting] Runtime keyer status`. `meeting_get_state` liefert neben dem
Engine-Status auch den aktuellen `keyer`-Status.

Der erwartete macOS-Lauf mit automatischer WebApp-Konfiguration enthaelt:

```json
{
  "active_keyer": "coreml_modnet",
  "provider": "coreml",
  "fallback_active": false,
  "keyer_pipeline_mode": "fused_coreml",
  "compositor": "metal",
  "model_hash_ok": true,
  "mask_age_ms": 0
}
```

### Control-Channel: Ready-Handshake und Robustheit

Der Helper ist der Server des Control-Kanals (Unix-Socket auf macOS, Named
Pipe `\\.\pipe\broadify-meeting-<pid>-<ts>` auf Windows); die Bridge
oeffnet pro RPC eine neue Verbindung und serialisiert alle RPCs ueber eine
Queue. `ready` wird erst gesendet, wenn der Kanal tatsaechlich erreichbar ist:

- macOS: nach `bind` + `listen`.
- Windows: nach der ersten erfolgreichen `CreateNamedPipeA`. Schlaegt das
  Anlegen dauerhaft fehl (200 Versuche x 50 ms), meldet der Helper
  `{"type":"error","code":"control_pipe_failed","win32_error":<GetLastError>}`
  und sendet KEIN `ready`; der Bridge-Start laeuft dann mit sichtbarer Ursache
  in den Timeout.

Windows haelt immer eine freie Pipe-Instanz bereit (`PIPE_UNLIMITED_INSTANCES`,
naechste Instanz wird direkt nach `ConnectNamedPipe` angelegt, bevor der
aktuelle Request bearbeitet wird). Damit gibt es kein Fenster mehr, in dem die
Pipe nicht existiert und ein paralleler Connect mit `ENOENT` scheitert.
Transiente `CreateNamedPipeA`-Fehler (z. B. `ERROR_PIPE_BUSY`, waehrend libuv
das alte Client-Handle noch schliesst) werden als
`{"type":"control_pipe_retry","win32_error":..,"attempt":..}` protokolliert und
wiederholt statt den Control-Thread zu beenden. Die RPC-Verarbeitung bleibt
sequentiell (ein Thread, ein Request nach dem anderen).

Bridge-Seite (`meeting-helper-client.ts`): Connect-Fehler (`ENOENT`, `EPIPE`,
`ECONNREFUSED`) werden nur auf Windows und nur in der Connect-Phase bis zu
5x mit Backoff 20/40/80/160 ms innerhalb des RPC-Timeouts wiederholt. Fehler
nach dem Schreiben des Requests werden nie wiederholt (RPCs sind nicht
idempotent). Jeder Connect-Fehler wird zu `MeetingHelperRequestError` mit Code
`helper_not_reachable` (Message enthaelt den Systemcode), damit
Command-Antworten einen stabilen `errorCode` statt eines rohen `ENOENT`
tragen.

Liveness (`meeting-helper-manager.ts`): Laeuft der Helper-Prozess, aber der
2-s-Status-Poll scheitert 5x in Folge mit `helper_not_reachable`, gilt der
Kanal als verloren: Warn-Log mit PID, Event `helper_control_channel_lost`,
Prozess wird beendet und ueber den normalen Crash-Restart (max. 3 Versuche)
neu gestartet. Jeder erfolgreiche Snapshot setzt den Zaehler zurueck.

Fehlercodes des Control-Kanals:

| Code | Bedeutung | Massnahme |
| --- | --- | --- |
| `helper_not_reachable` | Socket/Pipe konnte nicht verbunden werden (Systemcode in der Message, z. B. `ENOENT`). Einzelner RPC, evtl. nach Retries. | Bei Haeufung Helper-Event-Log pruefen (`control_pipe_retry`, `control_pipe_failed`); Engine neu starten. |
| `helper_control_channel_lost` | 5 Polls in Folge `helper_not_reachable` bei lebendem Prozess; Bridge startet den Helper automatisch neu. | Tail des Helper-Event-Logs im Bridge-Log lesen; `helper_restart_exhausted` meldet, dass die drei schnellen Neustarts nicht geholfen haben; die Bridge versucht es danach jede Minute weiter, bis der Helper laeuft oder die Engine gestoppt wird. Bleibt er aus: Windows-Ereignisanzeige/AV-Software auf Pipe-Blocker pruefen. |
| `helper_ping_failed` | `ready` kam, aber 15 Pings (100 ms) blieben ohne `pong`; letzter Ping-Fehler steht im Debug-Log. | Debug-Log lesen (`control.ping failed ... last error`). |
| `control_pipe_failed` / `control_socket_failed` / `control_bind_failed` | Helper konnte den Kanal nicht anlegen; kein `ready`. | `win32_error` bzw. errno auswerten; Bridge-Start laeuft in den 20-s-Timeout. |

### Status-Poll und Publish-Kadenz

Die Bridge pollt den laufenden Helper alle `STATUS_POLL_INTERVAL_MS` (2000 ms)
und publiziert das Ergebnis als `bridge_event` `meeting_status`
(`reason: "status_poll"`). Der vollstaendige Relay-Vertrag steht im
[Meeting Status Contract](../features/meeting-status-contract.md). Zwei Schutzregeln
(`apps/bridge/src/services/meeting/meeting-helper-manager.ts`,
`apps/bridge/src/services/meeting/status-publish-policy.ts`):

- **In-flight-Guard:** Laeuft der vorherige Poll noch (langsamer RPC), wird
  der Tick uebersprungen statt gestapelt; ein Debug-Log alle
  `STATUS_POLL_SKIP_LOG_EVERY` (10) Skips.
- **Dedupe ueber stabile Projektion:** Verglichen wird der Snapshot ohne
  Per-Frame-Zaehler (`rendered_frames`, `reused_frames`,
  `published_preview_frames`, `written_framebus_frames`, `inference_ms`,
  `elapsed_seconds`, `video_frames`, `updated_at`, `captured_frames`,
  `program_dirty`,
  `graphics_dirty`) und ohne `keyer.status.metrics`.
  `published_preview_frames` steigt nur fuer MJPEG/TCP-Preview-Consumer; bei
  reinen SHM-VCam-Readern stoppt der Zaehler.
  Publiziert wird sofort bei `force` (Lifecycle, Recording-Wechsel), immer
  solange `recording.active` (Timer in der WebApp), bei jeder Aenderung der
  Projektion (Kamera, Provider, Fallback, Fehler, VCam), und sonst
  mindestens alle `STATUS_METRICS_PUBLISH_INTERVAL_MS` (6000 ms), damit
  Performance-Panels weiterlaufen. Es werden also nie Updates stillgelegt,
  nur reine Zaehler-Aenderungen gedrosselt.
- **Push-on-Write:** Schreibende Meeting-Kommandos rufen nach erfolgreicher
  Mutation `requestStatusPublish(reason)` auf. Die Bridge sammelt diese
  Forced-Reasons fuer `STATUS_PUBLISH_COALESCE_MS` (120 ms), verbindet sie mit
  `+` und serialisiert die resultierenden Publishes.

### Company-Background-Fetch (`meeting_background_image_fetch`)

Die Bridge laedt Cloud-Hintergruende selbst (guarded HTTPS-Downloader:
nur HTTPS/443, oeffentliche Adressen, 8 MB Cap, PNG/JPEG/WebP) und cached
sie unter `<userDataDir>/meeting-backgrounds/<sha256>.<ext>` mit einem
`index.json` daneben (`apps/bridge/src/services/meeting/background-image-store.ts`):

- Cache-Key = Origin + Pfad der URL ohne Query, d. h. neu signierte
  Supabase-URLs treffen denselben Eintrag.
- Treffer mit vorhandener Datei: Conditional GET (`If-None-Match` mit dem
  gespeicherten ETag, sonst `If-Modified-Since`). `304` liefert den
  gecachten Pfad; `200` speichert neu (Datei wird nur geschrieben, wenn der
  Hash noch nicht existiert). Nur bei Transport-Fehlern (DNS, Connect,
  Reset, Timeout, TLS) wird die gecachte Datei mit Warn-Log genutzt;
  HTTP-Status-Antworten (401/403/404/410) und Guard-Ablehnungen sind
  autoritativ und werden weitergereicht, 404/410 entfernen den Eintrag.
- Cleanup: LRU-Eviction ueber `BACKGROUND_CACHE_MAX_FILES` (20) bzw.
  `BACKGROUND_CACHE_MAX_TOTAL_BYTES` (200 MB); lokale Uploads ueber die
  HTTP-Route werden unter `upload:<hash>` mitindiziert.
- Antwort: `{ path, cached }` (`cached: true` bei 304/Offline-Fallback).

## Kamera-Spiegelung

Die Kamera wird im Compositor standardmaessig horizontal gespiegelt, damit die
Person im virtuellen Kamera-Output wie in einer Self-View wirkt. Das Spiegeln
passiert nur in `drawCamera`; Backgrounds, Graphics, Lower Thirds und Schriften
bleiben ungespiegelt.

Die VCam-Extension gibt den fertigen Program-Frame unveraendert aus. Sie darf
den Frame nicht nochmals horizontal spiegeln, weil sonst Grafiken und Text fuer
Remote-Teilnehmer gespiegelt erscheinen.

Zur Laufzeit kann das Verhalten ueber die Program-Section `camera` gesetzt
werden:

```json
{"section":"camera","values":{"mirror":true}}
```

Fuer Debugging oder einen bewusst ungespiegelten Kameralayer:

```json
{"section":"camera","values":{"mirror":false}}
```

## Modelle

Modelle liegen unter:

```text
apps/bridge/native/meeting-helper/models/
```

Im lokalen macOS-Build liegt das App-Bundle direkt neben diesem Ordner. Die
Bridge loest deshalb bei
`Broadify Bridge Meeting Helper.app/Contents/MacOS/BroadifyMeetingHelper` das
Modellverzeichnis neben dem App-Bundle auf. Sie startet den Helper nicht, wenn
`MODNet.mlpackage` dort fehlt. `BRIDGE_MEETING_MODELS_DIR` bleibt der explizite
Override fuer Sonderfaelle.

Windows nutzt `manifest.json` und `modnet.onnx`. macOS nutzt
`coreml-manifest.json` und `MODNet.mlpackage`. Beide Artefakte werden vor einem
Release per SHA-256 verifiziert.

Hash-Helfer:

```bash
bash scripts/hash-meeting-model.sh modnet.onnx
```

ONNX Runtime liegt vendored unter:

```text
apps/bridge/native/meeting-helper/deps/onnxruntime/windows-x64/
├── include/
└── lib/
    ├── onnxruntime.lib
    ├── onnxruntime.dll
    ├── onnxruntime_providers_shared.dll
    └── DirectML.dll
```

CoreML-Modell vorbereiten:

```bash
MODNET_COREML_MODEL_SOURCE=/path/to/model-parent npm run prepare:modnet-coreml-model
```

Temporärer Build ohne MODNet, nur für Compiler-/Bridge-Arbeit:

```bash
MEETING_HELPER_ENABLE_MODNET=0 npm run build:meeting-helper
```

Native Tests:

```bash
npm run test:meeting-helper-native
npm run test:meeting-helper-gpu
npm run test:meeting-helper-keyer
```

`test:meeting-helper-native` baut das Helper-Build-Verzeichnis und fuehrt die
ctest-Suite aus (stdlib-only, keine ONNX-/Metal-/MediaFoundation-Abhaengigkeit):
`guided_mask_refine_test`, `framebus_reader_log_gate_test`,
`keyer_governor_test`, `keyer_cadence_test`. Abschaltbar ueber
`MEETING_HELPER_BUILD_TESTS=0` (Default an, analog zu
`MEETING_HELPER_ENABLE_MODNET`).

`test:meeting-helper-keyer` ruft den Helper mit `--keyer-self-test` auf:
20 getimte MODNet-Inferenzen pro Input-Groesse (512/320/256) auf einem
deterministischen synthetischen Frame, eine JSON-Zeile pro Groesse
(`mean_ms`, `p95_ms`, `probe_inference_ms`) plus `keyer_self_test_summary`.
Exit 0 nur, wenn das Modell geladen und Masken erzeugt wurden; ein Build ohne
ONNX Runtime meldet `{"ok":false,"reason":"onnxruntime_disabled"}` und Exit 1.
Direktaufruf:

```bash
"apps/bridge/native/meeting-helper/Broadify Bridge Meeting Helper.app/Contents/MacOS/BroadifyMeetingHelper" \
  --keyer-self-test --models-dir apps/bridge/native/meeting-helper/models
```

`--probe-recording` gibt die Hardware-Video-Encoder des Rechners als eine
JSON-Zeile aus (`recording_probe`, siehe
`docs/bridge/features/meeting-recording.md`, Abschnitt "Recording
capabilities") und beendet sich; weder Engine noch Geraete werden gestartet,
`--run` und `--control-socket` sind nicht noetig:

```bash
"apps/bridge/native/meeting-helper/Broadify Bridge Meeting Helper.app/Contents/MacOS/BroadifyMeetingHelper" \
  --probe-recording
```

`BROADIFY_MEETING_KEYER_SELF_TEST_PROVIDER=cpu` erzwingt dabei den reinen
CPU-Provider (CI-Timings ohne GPU); die `-hardware`-Varianten lassen die
Variable weg.

## Nicht Mehr Vorhanden

- kein `apps/meeting-engine`
- kein FastAPI/Uvicorn
- kein Python venv im Release-Paket
- keine Demo-, Canon-, Wake-on-LAN- oder Session-Prototyp-Endpunkte
