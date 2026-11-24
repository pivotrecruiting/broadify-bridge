# Meeting: 4K-Programm ohne Keying (macOS), Entwurf

Status: Entwurf vom 2026-11-24; Bridge-Seite umgesetzt am 2026-11-24 (Branch `feature/meeting-recording-4k`, nicht
gepusht), `uhd` nur mit `BRIDGE_MEETING_UHD=1`, am Gerät nicht gemessen. Abweichungen vom Entwurf: Abschnitt 11.
Entscheidungen: ADR-0010, Nachtrag „4K nur ohne Keying, macOS".
Basis: der Stapel Fähigkeiten → Codecs → 50/60 fps → Aufnahme-Upload (ADR-0010, ADR-0011). Gegenstück in der Web-App:
`docs/meeting/recording-format.md`, Abschnitt „4K (macOS, nur ohne Keying)".

## 1. Ziel und Grenzen

- Programm und Aufnahme in 3840×2160 unter macOS, nur Querformat, nur ohne Keying.
- Mit Keying höchstens 1080p (und wie bisher höchstens 30 fps, `keyer_max_fps`).
- Virtuelle Kamera (Teams, Zoom), WebRTC-Vorschau und MJPEG bleiben 1080p.
- Windows meldet kein 4K (Kamera dort auf 1080p begrenzt). Conference läuft nie in 4K.
- Nicht in v1: 4K im Hochformat, Keying in 4K, 4K mit 50/60 fps (bis zur Messung, Abschnitt 8).

## 2. Vertrag Bridge ↔ Web-App

### 2.1 `get_status.capabilities.meeting.program_formats`

```ts
program_formats?: {
  max_width: number;        // unverändert 1920: Grundrahmen (Hochformat und Keying gelten nur hier)
  max_height: number;       // unverändert 1080
  fps: number[];            // unverändert (macOS 25/30/50/60, sonst 25/30)
  keyer_max_fps?: number;   // unverändert 30
  keyer_max_height?: number;                          // NEU: 1080, jede Plattform
  uhd?: { width: number; height: number; fps: number[] }; // NEU: nur macOS, nur Querformat, nie mit Keying
};
```

Beispiel macOS (nach Freischaltung, Abschnitt 2.6):

```json
{ "max_width": 1920, "max_height": 1080, "fps": [25, 30, 50, 60], "keyer_max_fps": 30,
  "keyer_max_height": 1080, "uhd": { "width": 3840, "height": 2160, "fps": [25, 30] } }
```

Windows: wie bisher plus `"keyer_max_height": 1080`, ohne `uhd`.

- `uhd` hängt nicht an der Encoder-Probe (Begründung im ADR). Quelle ist die Tabelle
  `MEETING_PROGRAM_FORMAT_LIMITS` in `services/meeting/meeting-capabilities.ts` (Eintrag `darwin`).
- `keyer_max_height` ist die kurze Kante. Es wird auch ohne `uhd` gemeldet, damit die Web-App eine ältere Bridge
  („Benötigt eine neuere Bridge") von einem Rechner ohne 4K („Auf diesem Rechner nicht unterstützt") unterscheiden kann.

### 2.2 `capabilities.meeting.recording.codecs[].max_height`

2160, wenn die Plattform `uhd` meldet **und** die Probe für den Codec `uhd: true` gefunden hat; sonst 1080 wie bisher.
`max_fps` bleibt unverändert (es gilt bis `max_height`; 4K mit 50/60 fps verhindert der Programmrahmen `uhd.fps`).

### 2.3 Encoder-Probe (`meeting-helper --probe-recording`, intern Helper → Bridge)

Je Encoder ein neues Feld `uhd: boolean`:

```json
{"type":"recording_probe","backend":"videotoolbox","ok":true,
 "encoders":[{"codec":"h264","name":"Apple H.264 (HW)","uhd":true}, ...]}
```

- macOS: Nach der Encoder-Liste (unverändert) je gefundenem Hardware-Encoder
  `VTCopySupportedPropertyDictionaryForEncoder(3840, 2160, codecType, spec, …)` mit
  `kVTVideoEncoderSpecification_EncoderID` und `RequireHardwareAcceleratedVideoEncoder`. `noErr` → `uhd: true`.
  Das legt kurz eine Encoder-Instanz an (keine Bilder, keine Kamera); die Kommentarzeile „no compression session is
  created" in `recording_probe_videotoolbox.mm` ist dann anzupassen. Die Dauer der Probe wird gemessen (heute rund
  1,4 s kalt, Timeout 5 s).
- Windows und Stub: `uhd: false`.
- Bridge: zod-Schema in `meeting-recording-probe.ts` bekommt `uhd: z.boolean().optional()` (fehlt = `false`).

### 2.4 Kameraliste (`meeting_camera_list`, Helper `camera.list`, unverändert durchgereicht)

Je Kamera neu und optional `uhd_fps: number[]`: die Programm-Bildraten (Teilmenge von 25/30/50/60), die die Kamera in
mindestens 3840×2160 liefert, aufsteigend; `[]` = kein 4K-Modus. Nur macOS, fehlt sonst.

- Ermittelt in `listCameras()` aus `device.formats` und `videoSupportedFrameRateRanges` mit derselben Toleranz wie die
  Formatwahl (`kFpsTolerance`, `capture_format_selection`). Nur lesende Eigenschaftszugriffe: keine
  `AVCaptureSession`, kein `lockForConfiguration`, kein `activeFormat`. Die Sitzung der laufenden Programmkamera bleibt
  unberührt, die Kamera-LED ändert sich nicht.
- Läuft im laufenden Helper, nicht in der Probe: `listCameras()` hat dort die Kamera-Berechtigung schon
  (`ensureAuthorization`), und Kameras werden umgesteckt; die Probe läuft einmal je Bridge-Lauf.
- Reine Funktion für den Test: `cameraUhdFrameRates(candidates)` in `capture_format_selection.{h,cpp}`.

### 2.5 Fehlercode

`meeting_keyer_resolution_unsupported`, `data { program_height, keyer_max_height }`: `meeting_keyer_configure` mit
`enabled: true` bei kurzer Programmkante über `keyer_max_height`. Wird vor der Bildraten-Grenze geprüft (ein 4K-Programm
mit zu hoher Bildrate meldet diesen Code). Nichts aus dem Patch wird übernommen, wie bei
`meeting_keyer_fps_unsupported`.

### 2.6 Freischaltung

`uhd` wird nur gemeldet, wenn `BRIDGE_MEETING_UHD=1` gesetzt ist (gelesen in `getMeetingProgramFormatLimits`), bis der
Gerätetest trägt; danach entfällt der Schalter und der `darwin`-Eintrag trägt `uhd` fest. Ohne Schalter verhält sich
die Bridge bis auf `keyer_max_height`, das Probe-Feld `uhd`, die Kameraliste und die Datenraten-Tabelle wie heute.

### 2.7 Verträglichkeit

| Paar | Ergebnis |
|---|---|
| Web-App bis #338 + neue Bridge | sieht nur den Grundrahmen, bietet 4K nie an; `keyer_max_height`, `uhd`, `uhd_fps` werden ignoriert |
| neue Web-App + Bridge ohne `keyer_max_height` | 4K „Benötigt eine neuere Bridge" |
| neue Web-App + neue Bridge unter Windows | 4K „Auf diesem Rechner nicht unterstützt" |
| neue Web-App + neue Bridge unter macOS | wie in Abschnitt 3 |

Keine neue Befehls-Payload: Engine-Start, Keyer, Grafik und Aufnahme behalten ihre Felder; neu sind nur Felder von
der Bridge zur Web-App. Eine feste Reihenfolge der Auslieferung ist deshalb nicht nötig.

## 3. Regeln und Bedienung (Spiegel von 50/60 fps + Keying)

| | 50/60 fps (heute) | 4K (neu) |
|---|---|---|
| Grenze im Vertrag | `keyer_max_fps: 30` | `keyer_max_height: 1080` |
| Schiedsrichter | Bridge, `gateKeyerEnable` | dieselbe Stelle, Auflösung zuerst |
| Ablehnung | `meeting_keyer_fps_unsupported` | `meeting_keyer_resolution_unsupported` |
| Absturz-Wiederherstellung | Keying aus, Warnung | dasselbe (`resolveKeyerRestoreConfig`) |
| Engine-Start | keine Keyer-Prüfung | keine Keyer-Prüfung |
| Seite Aufnahmeformat | 50/60 ausgegraut bei Keying `on`/`pending` | 2160p ausgegraut, gleiche Gründe |
| Keying einschalten | Web-App senkt Bildrate (Formatwechsel), dann Keying, bleibender Hinweis | Web-App stellt auf 1080p (Bildrate falls nötig mit), ein Formatwechsel, dann Keying, Hinweis |
| während Aufnahme | Keying bleibt aus, Meldung | dasselbe |
| Start mit Keyer an im Builder | gespeicherte 50/60 werden gesenkt (nur Präferenz) | gespeichertes 4K wird 1080p (nur Präferenz) |
| Keying aus | hebt nichts an | hebt nichts an |
| Stream Deck | Taste blinkt rot, `error_code` | dasselbe |
| Erste Inbetriebnahme | 1080p30 | 1080p30 |

Zusätzlich für 4K:

- **Nur Querformat.** Bridge lehnt 2160×3840 ab (`meeting_program_format_unsupported`). Web-App: 2160p im Hochformat
  ausgegraut, Hochformat auf der Setup-Seite bei 4K ausgegraut, jeweils mit Grund.
- **Bildraten in 4K** aus `uhd.fps` (v1: 25/30). Bei 4K sind 50/60 ausgegraut, bei 50/60 ist 2160p ausgegraut, mit
  Grund. Kein automatischer Wechsel.
- **Neustart.** Ein Auflösungswechsel ist ein Engine-Neustart: `isSameProgramFormat` vergleicht auf beiden Seiten
  Breite, Höhe und Bildrate (unverändert). Die Web-App wechselt über `switchMeetingProgramFormat` mit Rückfrage bei
  laufender virtueller Kamera, Sperre während einer Aufnahme und Rückabwicklung.
- **Conference** tritt einem laufenden 4K-Programm nicht bei, sondern startet es in 1080p neu wie ein Hochformat-
  Programm, nie während einer Aufnahme (Web-App, `startLandscapeMeetingEngine`).
- **Kamera ohne 4K:** nichts wird abgelehnt; Hinweis vor dem Wechsel (`uhd_fps`) und im Betrieb
  (`engine.camera_format` kleiner als das Programm). Offene Frage 1.
- **Codec ohne 4K-Encoder:** ausgegraut „Bei dieser Auflösung und Bildrate nicht verfügbar", Aufnahme startet nicht
  (vorhandene Codec-Prüfung).

## 4. Pipeline im Helper

| Stufe | Heute (1080p) | 4K | Änderung |
|---|---|---|---|
| Kamera | `captureRequestSize` = Programmgröße | fordert 3840×2160 an; ohne 4K-Modus wählt `selectCaptureFormat` die nächste Größe (Stufe 3) | Preset-Zeile in `camera_avfoundation.mm`: ab 2160 Zeilen `AVCaptureSessionPreset3840x2160`, wenn möglich (das danach gesetzte `activeFormat` gewinnt ohnehin) |
| Bildschirm | `captureRequestSize` | Aufnahme in 3840×2160 | keine; Last messen |
| Compositor | Metal, Ausgabe in gemeinsamen Speicher | gleicher Kernel, 33 MB je Bild | keine; Gerätetest prüft `compositor_backend: metal` |
| Keyer | läuft bis 30 fps | nie aktiv (Bridge-Prüfung) | keine im Helper |
| Hintergrundbild | nur mit Keying | nie sichtbar | keine |
| Grafik-Ebenen | 1920×1080, im Renderer 2× gezeichnet und herunterskaliert | 3840×2160, Renderer ohne Supersampling (`resolveRenderScale` → 1) | Vorwärmen mit Programmgröße; Layout-Regel Abschnitt 4.1 |
| Aufnahme | jedes Bild, Postfach 2 Plätze bei 30 fps | jedes Bild in voller Größe | Datenraten Abschnitt 5 |
| Vorschau-Speicher | Programmbild | 1920×1080, einmal herunterskaliert | Abschnitt 4.2 |
| Virtuelle Kamera | Programmbild (Hochformat: eingepasst in 1080p) | 1920×1080 | `vcamOutputGeometry` |
| WebRTC-Vorschau | Leiter begrenzt auf 1080p | bekommt 1080p | Konfiguration mit Vorschaugröße |
| MJPEG | Programmbild | 1080p | keine (bekommt 1080p) |
| Programm-FrameBus | 3 Plätze in Programmgröße, geschrieben nur bei Conference-Ausgabe | 3 × 33 MB angelegt, nie geschrieben | keine |

### 4.1 Grafik: Ebenen in Programmgröße, Gestaltungsraum 1080p

- Die Web-App sendet `meeting_graphics_configure_outputs` schon heute mit dem Programmformat; bei 4K also 3840×2160.
  `resolveMeetingGraphicsPlaneSize` lässt eine Anfrage in Programm-Ausrichtung durch (unverändert).
- Vorwärmen beim Engine-Start: heute 1920×1080 (Hochformat: Engine-Größe). Neu: die Programmgröße, sonst startet der
  Renderer beim ersten Konfigurieren der Web-App ein zweites Mal kalt.
- Gestaltungsraum: Die Box einer Ebene (`canvas`) bleibt die 1080p-Fläche der Ausrichtung, das Layout skaliert sie
  mit k = kurze Programmkante / 1080 (4K: 2). Das ist dieselbe Transformation (`scale(2)`), mit der der Renderer
  1080p-Meeting-Ebenen heute schon zeichnet (`GRAPHICS_RENDER_SCALE`); Text wird also so scharf wie heute vor dem
  Herunterrechnen. Preset-Ebenen tun das bereits (`composePresetLayout`, fit Stage → Programm). Neu:
  - Web-App: Hintergrund- und Inhalts-Vorlage (`programCanvas`, `templateLayout`), siehe Web-Doku.
  - Bridge: interne Inhalts-Ebenen (Videodatei, Browser-Quelle). `resolveMeetingContentStageSize` liefert die
    1080p-Fläche der Ausrichtung, und `sendInternalLayer` bekommt `layout: { x: 0, y: 0, scale: k }`. Hochformat
    (k = 1) und 1080p bleiben unverändert.
- Speicher: zwei Ebenen × 3 Plätze × 33,2 MB = 199 MB gemeinsamer Speicher statt 50 MB.

### 4.2 Vorschau: einmal herunterrechnen

- In der Programmschleife direkt vor `previewFrames.publish`: Ist die kurze Programmkante größer als 1080, wird das
  Bild mit einem exakten 2:1-Kastenfilter in einen festen 1920×1080-Puffer gerechnet und dieser veröffentlicht. Nur
  wenn ein Vorschau-Verbraucher aktiv ist und das Tor (`PreviewPublishGate`) veröffentlicht, also höchstens 30-mal je
  Sekunde.
- Neue Funktion `downscaleRgbaHalf` in `util/frame_fit.{h,cpp}` (gerade Kanten, sonst `false`); neue Metrik
  `preview_downscale_ms` in `keyer.get.metrics`.
- Gemessen am 2026-11-24 auf einem M1 Pro (eigenständiges Messprogramm, nur CPU, kein Gerät):

  | Schritt (3840×2160 RGBA) | Median |
  |---|---|
  | `vImageScale_ARGB8888` auf 1920×1080 (Lanczos, Weg von `fitContainRgba`) | 12,1 ms |
  | 2:1-Kastenfilter, skalar, `-O3` | 1,7 ms |
  | `memcpy` 33 MB | 0,74 ms |
  | `vImagePermuteChannels` RGBA→BGRA | 0,53 ms |

- `vcamOutputGeometry(w, h)`: Querformat mit mehr als 1080 Zeilen → 1920×1080 (eingepasst). Der Rohbild-Server meldet
  damit 1920×1080 im Handshake; sein `fitContainRgba`-Zweig bleibt als Sicherung für ein Bild, das doch größer
  ankommt. Die macOS-Erweiterung bleibt unverändert (fest 1920×1080 bei 30 Hz).
- `main.cpp`: `ProgramStreamConfig` und `RawFrameStreamGeometry` mit der Vorschaugröße statt der Programmgröße.

### 4.3 Zeitbudget je Takt (Schätzung, nicht am Gerät gemessen)

Aus den Teilmessungen oben: Kamerabild kopieren und hochladen, Komposition, Auslesen 0,74 ms, Kopie ins
Aufnahme-Postfach 0,74 ms, Vorschau 1,7 ms: zusammen grob 6 bis 9 ms je Takt bei 4K30 (Budget 33,3 ms). 4K60 hätte
16,7 ms; ungemessen sind dort vor allem Kamera und Bildschirm in 4K60 und Grafik-Ebenen, die sich jedes Bild ändern.

### 4.4 Speicher (Schätzung)

Ein 4K-Bild sind 33,2 MB. Zusätzlich gegenüber 1080p: Grafik-FrameBus +149 MB, Programm-FrameBus +75 MB,
Arbeitsbilder und Metal-Texturen im Helper rund +300 MB, Aufnahme-Postfach und Pixelpuffer +100 MB: zusammen rund
0,6 bis 0,8 GB. Am Gerät messen (Abschnitt 8).

## 5. Datenraten und Speicherplatz

Regel in `helper_common/recording_encode_policy.h`, Spiegel in der Web-App (`estimateRecordingGigabytesPerHour`):

- H.264: 0,35 bit/px; Deckel `40 Mbit/s × Pixel / (1920×1080)`, aber nur über 1080 Zeilen (kurze Kante,
  `recorderMaxBitrateBps`); jedes Bild bis 1080 Zeilen behält 40 Mbit/s, auch ein breiteres (2560×1080). Die
  PGM-Aufnahme bleibt unverändert, weil `selectRecordingTarget` auf 1080 Zeilen begrenzt (Test als Gegenprobe).
- HEVC: 60 % von H.264 (unverändert).
- ProRes: unverändert linear in Pixeln und Bildrate aus Apples 1080p-Zielraten. Geprüft gegen das Apple ProRes
  White Paper (April 2022, „Target Data Rates", 3840 x 2160): bei 30p LT 410, 422 589, HQ 884 Mbit/s; linear ergibt
  408/588/880. Die im ersten Entwurf genannten 328/471/707 sind die **24p**-Zeile der Tabelle; ein eigener UHD-Anker
  entfällt.
- Encoder-Einstellungen: H.264 High `AutoLevel` (4K30 → Level 5.1, 4K60 → 5.2), HEVC Main `AutoLevel`, `hvc1`;
  unverändert in `recorder_writer_factory.mm`.

Video-Datenrate und Datenmenge je Stunde (GB = 10⁹ Byte; 50/60 nur nach Freigabe):

| Codec | 4K25 | 4K30 | 4K50 | 4K60 |
|---|---|---|---|---|
| H.264 | 72,6 Mbit/s · 33 GB | 87,1 · 39 | 145,2 · 65 | 160 (Deckel) · 72 |
| HEVC | 43,5 · 20 | 52,3 · 24 | 87,1 · 39 | 96,0 · 43 |
| ProRes 422 LT | 340 · 153 | 408 · 184 | 680 · 306 | 816 · 367 |
| ProRes 422 | 490 · 221 | 588 · 265 | 980 · 441 | 1176 · 529 |
| ProRes 422 HQ | 733 · 330 | 880 · 396 | 1467 · 660 | 1760 · 792 |

Zum Vergleich 1080p30: H.264 21,8 Mbit/s (10 GB/h), ProRes 422 HQ 220 Mbit/s (99 GB/h).

- Freier Speicher beim Start (fünf Minuten zur erwarteten Rate, unverändert): 4K30 H.264 3,3 GB, HEVC 2,0 GB,
  ProRes 422 HQ 33 GB.
- Schreibrate: ProRes 422 HQ 4K30 rund 110 MB/s. Interne SSD unkritisch; eine externe Festplatte kann das nicht halten
  (Risiko, Abschnitt 9).
- Upload (ADR-0011): Grenze 50 GiB je Aufnahme (`MAX_RECORDING_BYTES`, Bridge und Plattform). H.264 4K30 erreicht sie
  nach rund 1 h 22 min, HEVC 4K30 nach rund 2 h 17 min; danach `recording_too_large`. Offene Frage 3.

## 6. Dateiliste für die Umsetzung (Bridge)

Protokoll und Bridge (TypeScript):

- `packages/protocol/src/index.ts`: `MeetingCapabilitiesT.program_formats` um `keyer_max_height?` und `uhd?`, mit
  JSDoc wie im Abschnitt 2.
- `apps/bridge/src/services/meeting/meeting-capabilities.ts` (+ `.test.ts`): `keyer_max_height: 1080` im Grundrahmen;
  `uhd` im `darwin`-Eintrag hinter `BRIDGE_MEETING_UHD` (bis zur Freigabe); `getMeetingProgramFormatLimits` kopiert
  `uhd`; `isSupportedProgramFormat` nimmt Grundrahmen oder genau `uhd` im Querformat mit `uhd.fps` an;
  `resolveRecordingCapability` setzt `max_height` je Codec aus `encoder.uhd`; `findKeyerResolutionExcess` neben
  `findKeyerFpsExcess`; Konstante `MEETING_KEYER_RESOLUTION_UNSUPPORTED_CODE`.
- `apps/bridge/src/services/meeting/meeting-command-handler.ts` (+ `.test.ts`): `gateKeyerEnable` prüft die Auflösung
  vor der Bildrate; Vorwärmen mit der Programmgröße; `resolveMeetingContentStageSize` liefert die 1080p-Fläche, die
  beiden `sendInternalLayer`-Aufrufe für Videodatei und Browser-Quelle bekommen `layout.scale = k`.
- `apps/bridge/src/services/meeting/meeting-helper-manager.ts` (+ `.test.ts`): `resolveKeyerRestoreConfig` mit
  Auflösungsgrenze.
- `apps/bridge/src/services/meeting/meeting-recording-probe.ts` (+ `.test.ts`): Feld `uhd`.
- `apps/bridge/src/services/graphics/renderer/electron-renderer-entry.ts` (+ `.test.ts`): nur `resolveRenderScale`
  für den Test exportieren und festhalten, dass eine Meeting-Ebene in 3840×2160 mit Faktor 1 gezeichnet wird; keine
  Verhaltensänderung.

Helper (nativ):

- `apps/bridge/native/helper-common/include/helper_common/recording_encode_policy.h` (+
  `helper-common/tests/recording_encode_policy_test.cpp`): Deckel wächst mit der Pixelzahl; ProRes-UHD-Anker.
- `apps/bridge/native/meeting-helper/src/recorder/recording_probe.{h,cpp}`, `recording_probe_videotoolbox.mm`,
  `recording_probe_mediafoundation.cpp`, `recording_probe_stub.cpp` (+ `tests/recording_probe_test.cpp`):
  `RecordingEncoderInfo.uhd`, JSON-Feld, 4K-Prüfung unter macOS.
- `apps/bridge/native/meeting-helper/src/util/frame_fit.{h,cpp}` (+ `tests/frame_fit_test.cpp`):
  `vcamOutputGeometry` für Querformat über 1080 Zeilen, `downscaleRgbaHalf`.
- `apps/bridge/native/meeting-helper/src/pipeline/frame_pipeline.cpp`: Herunterrechnen vor `previewFrames.publish`,
  Metrik.
- `apps/bridge/native/meeting-helper/src/state/meeting_state.h`, `src/control/control_server.cpp`: Metrik
  `preview_downscale_ms`.
- `apps/bridge/native/meeting-helper/src/main.cpp`: Vorschaugröße für `ProgramStreamConfig` und
  `RawFrameStreamGeometry`.
- `apps/bridge/native/meeting-helper/src/preview/raw_frame_server.h` (Kommentar) (+ `tests/raw_frame_server_test.cpp`:
  Handshake 1920×1080 bei 3840×2160, ein 4K-Bild wird eingepasst).
- `apps/bridge/native/meeting-helper/src/capture/capture_format_selection.{h,cpp}` (+
  `tests/capture_format_selection_test.cpp`): `cameraUhdFrameRates`.
- `apps/bridge/native/meeting-helper/src/capture/camera_source.{h,cpp}`: `CameraInfo.uhdFps`, JSON `uhd_fps` (nur wenn
  ermittelt).
- `apps/bridge/native/meeting-helper/src/capture/camera_avfoundation.mm`: `uhdFps` in `listCameras()`; Preset-Zeile ab
  2160 Zeilen.
- `apps/bridge/native/meeting-helper/tests/meeting_recorder_writer_test.mm`: je Codec eine kurze 4K-Datei aus
  synthetischen Bildern (Hardware-Encoder, keine Kamera).
- Nicht anfassen: `BroadifyVCamExtension`, Compositor, Recorder-Writer (Größe kommt aus der Anfrage),
  `live-stream`-Leiter (begrenzt schon auf 1080p).

Doku (mit der Umsetzung): `docs/bridge/features/meeting-status-contract.md` (Fähigkeit, Kameraliste, Fehlercode),
`meeting-recording.md` (Datenraten, Vorschau), `virtual-camera-macos.md` (4K-Programm → 1080p),
`meeting-field-checklist.md` (Gerätetest), ADR-0010 (Status), dieses Dokument (Status).

## 7. Tests ohne Gerät

- Jest: `meeting-capabilities.test.ts` (macOS mit und ohne Schalter, Windows; 3840×2160 bei 30 angenommen, bei 60
  abgelehnt; 2160×3840 abgelehnt; `max_height` je Codec aus `uhd`; Codec ohne 4K → `program_format_exceeded`;
  Auflösungs-Überschreitung), `meeting-command-handler.test.ts` (Engine-Start 4K/Hochformat/Windows; Keyer an bei 4K
  abgelehnt mit Code und `data`, Helper nicht gefragt; Keyer aus läuft durch; Vorwärmen 3840×2160; interne Ebene mit
  `scale: 2`), `meeting-helper-manager.test.ts` (Wiederherstellung bei 4K mit Keying aus),
  `meeting-recording-probe.test.ts`, `electron-renderer-entry.test.ts`.
- ctest: `recording_encode_policy_test` (1080p-Werte als feste Erwartung unverändert, 4K-Tabelle aus Abschnitt 5),
  `recording_probe_test`, `frame_fit_test` (Geometrie; Kastenfilter exakt; Laufzeit als Ausgabe, nicht als Schranke),
  `capture_format_selection_test` (4K60-Kamera, 4K30-Capture-Karte mit 30,00003, nur 1080p → `[]`),
  `raw_frame_server_test`, `meeting_recorder_writer_test` (4K je Codec). Gegenprobe unverändert:
  `bitrate_ladder`-Tests der PGM-Aufnahme.
- Befehle: `npm run lint`, `npm run test:jest`, `npm run build:protocol`, `npm run build:bridge`,
  `npm run build:meeting-helper` mit ctest.

## 8. Gerätetest (später, nur nach Go des Auftraggebers)

Voraussetzungen: Go und Zeitfenster; RC-App geschlossen und eigene Bridge-Identität (die Dev-Bridge teilt sonst
Bridge-ID, Relay und virtuelle Kamera mit der installierten App); Kamera, die wirklich 3840×2160 liefert (USB-Kamera
mit 4K-Modus oder Kamera über eine 4K-Capture-Karte); interne SSD mit mindestens 60 GB frei; Teams oder Zoom; Bridge
mit `BRIDGE_MEETING_UHD=1`. Dauer rund 60 bis 75 Minuten.

| Schritt | Auftraggeber tut | Wir messen |
|---|---|---|
| 1 | Bridge starten | `capabilities.meeting`: `uhd`, `keyer_max_height`, `max_height` 2160 je Codec; Dauer der Probe im Log |
| 2 | Kameras anschließen | `meeting_camera_list`: `uhd_fps` der 4K-Kamera, `[]` der eingebauten |
| 3 | Seite Aufnahmeformat, Keying aus, 4K wählen | Neustart; `program_format` 3840×2160@30; `engine.camera_format` 3840×2160, `match`; `compositor_backend: metal` |
| 4 | 5 Minuten laufen lassen, Grafik-Animation an | `keyer.get.metrics`: `program_fps` ≥ 29,9, `program_frame_ms` Median/Spitze, `recorder_ms`, `preview_downscale_ms`, `vcam_publish_ms`, `dropped_frames_per_sec`; Speicher von Helper und Renderer (`footprint`) gegen 1080p |
| 5 | je Codec 2 Minuten aufnehmen, Kamera auf laufende Stoppuhr | `ffprobe -v error -select_streams v:0 -show_entries stream=codec_name,codec_tag_string,profile,level,width,height,r_frame_rate,avg_frame_rate,nb_frames,bit_rate -of json`; `nb_frames` ≈ Dauer × 30; Datenrate gegen Abschnitt 5 (± 20 %); Standbilder mit `ffmpeg -i <datei> -vf freezedetect=n=0.003:d=0.2 -f null -`; Status `video_frames`, `dropped_frames` = 0 |
| 6 | Bauchbinde und Inhalts-Vorlage zeigen | Einzelbild (`ffmpeg -ss 30 -i <datei> -frames:v 1`): Schrift scharf, Lage wie bei 1080p |
| 7 | Teams/Zoom mit „Broadify Camera" | Bild 1080p, ruhig; `vcam_publish_dropped` steigt nicht |
| 8 | Web-Vorschau öffnen | WebRTC 1080p, ruhig |
| 9 | Keying bei 4K einschalten; dasselbe während einer Aufnahme; Stream-Deck-Keyer-Taste | Neustart auf 1080p + Hinweis; Ablehnung mit Meldung; Taste blinkt rot, Toast |
| 10 | Kamera ohne 4K wählen | Hinweis; `camera_format` 1920×1080, kein Fehler |
| 11 | 30 Minuten H.264 4K30 | Datei spielt in QuickTime; Abschluss < 15 s; Größe ≈ 20 GB |
| 12 | nur mit 4K60-Kamera: 4K50/60 mit Schalter für den Test | wie 4 und 5; Grundlage für die Entscheidung über `uhd.fps` |

Ergebnis in ADR-0010 (Status) und `meeting-recording.md`; danach entfällt `BRIDGE_MEETING_UHD`.

## 9. Risiken

- Kamera in 4K: AVFoundation liefert BGRA; je nach Kamera (MJPEG/H.264 über USB) kostet die Wandlung CPU. Messen
  (`camera_copy_ms`).
- CPU-Compositor als Rückfall ist bei 4K nicht tragbar. Auf unterstützten Macs ist Metal immer da; der Gerätetest
  prüft `compositor_backend`.
- Schreibrate bei ProRes auf externen Platten (Abschnitt 5): sichtbar als `dropped_frames`.
- Speicher auf Macs mit 8 GB: rund 0,7 GB mehr.
- Grafik-Schärfe hängt daran, dass Chromium die Ebene bei `scale(2)` in Endgröße rastert; heute ist das der
  Supersampling-Weg und sieht scharf aus. Gerätetest Schritt 6.

## 10. Offene Fragen an den Auftraggeber

1. Kamera ohne 4K: 4K trotzdem wählbar mit Hinweis (Vorschlag, wie bei 50/60) oder sperren, solange die gewählte
   Kamera kein 4K liefert?
2. 4K mit 50/60 fps: zunächst nur 25/30 (Vorschlag) und 50/60 nach dem Gerätetest mit einer 4K60-Kamera freigeben?
3. Upload-Grenze 50 GiB: bei 4K mit H.264 nach rund 1 h 20 min erreicht. So lassen und bei 4K + Upload einen Hinweis
   zeigen (Vorschlag), oder Grenze anheben (Speicher- und Kostenfrage)?
4. 4K im Hochformat nicht in v1: bestätigen.
5. Welche 4K-Kamera steht für den Gerätetest bereit?

## 11. Umsetzung (2026-11-24) und Abweichungen

Bridge-Seite umgesetzt in kleinen Commits auf `feature/meeting-recording-4k` (Protokoll, Fähigkeiten und
Keying-Grenze, Grafik, Datenraten, Probe, Vorschau, Kamera, Writer-Test, Doku). Ohne Gerät geprüft: jest, ctest des
Meeting-Helpers, Typprüfung, Lint. Abweichungen vom Entwurf:

- **ProRes:** kein UHD-Anker, siehe Abschnitt 5 (der Entwurf hatte die 24p-Zeile gelesen). Die Tabellen in Abschnitt 5
  sind korrigiert.
- **H.264-Deckel:** wächst nur über 1080 Zeilen kurzer Kante, damit „bis 1080 Zeilen unverändert" auch für breitere
  Bilder gilt.
- **Renderer:** `resolveRenderScale` wird nicht exportiert. Der vorhandene Test-Aufbau von
  `electron-renderer-entry.test.ts` startet den Renderer mit einer 3840×2160-Meeting-Ebene und prüft Fenstergröße,
  Bildgröße und `renderScale: 1`; der Renderer bleibt unverändert.
- **Vorwärmen:** nur über 1080 Zeilen mit der Programmgröße; bis 1080 Zeilen bleibt die bisherige Regel (1920×1080,
  Hochformat: Engine-Größe), damit sich dort nichts ändert.
- **Vorschau:** Ein Programmbild, das sich nicht exakt halbieren lässt, wird nicht veröffentlicht (kann bei geraden
  Kanten nicht auftreten). `previewOutputGeometry` halbiert nur bei geraden Kanten über 1080 Zeilen.
- **Kamera-Preset:** bei einer 4K-Anfrage `AVCaptureSessionPreset3840x2160`, sonst `1920x1080` (vorher immer
  `1920x1080`); `activeFormat` gewinnt wie bisher.
- **Metrik:** `preview_downscale_ms` steht in `KeyerMetrics` (`keyer/keyer.h`), nicht in `meeting_state.h`, und wird
  wie die übrigen Programm-Metriken in `applyKeyerStatus` (`keyer_chain.cpp`) über die Keyer-Werte gelegt.
- **Writer-Test:** die 4K-Fälle bieten die Bilder im Programmtakt an; ohne Takt fand der Worker den H.264-Encoder bei
  4K gelegentlich belegt und verwarf ein Bild (Testartefakt). Mit Takt: 60 von 60 Bildern je Codec, drei Läufe.

Gemessen ohne Gerät (M1 Pro): Probe mit 4K-Prüfung 0,2 bis 0,6 s, alle fünf Codecs `uhd: true`; die Prüfung lehnt
nicht unterstützte Größen ab (8192×8192 für H.264 und ProRes: −12903). `downscaleRgbaHalf` 3840×2160 → 1920×1080:
Median 1,7 ms.
