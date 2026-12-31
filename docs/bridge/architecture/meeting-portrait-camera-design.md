# Meeting: Grafik nie im falschen Format, scharfes Hochformat (Entwurf)

Status: Entwurf vom 2026-11-26, Bridge-Seite am selben Tag umgesetzt (Abschnitt 13), nichts am Gerät gemessen. Branch
`feature/meeting-recording-4k` (baut auf dem 4K-Stand auf: Kameraliste `uhd_fps`, Host-Tor, Vorschau 2:1).
Entscheidungen: ADR-0010, Nachtrag „Grafik-Formatwächter, Hochformat aus 4K, Kameradrehung" (2026-11-26).
Gegenstücke in der Web-App: `webapp:docs/meeting/graphics-format-sync.md` (Branch `fix-meeting-graphics-format-sync`, eigener
Web-Deploy) und `webapp:docs/meeting/portrait-camera-quality.md` (Branch `feature/meeting-recording-4k`).

## 1. Anlass und Vorgaben

Dev-Test vom 2026-11-25, zwei Befunde (Diagnose nur lesend, Bridge rc.25 + Web-App dev):

- **Bug 1: Grafik nach dem Wechsel 9:16 → 16:9 „minimiert" oder abgeschnitten.** Die Bridge hatte Engine, beide
  Meeting-Grafik-Ebenen und den Renderer korrekt auf 1920×1080 umgestellt. Die Presets kamen aber von einem Client mit
  veraltetem Programmformat (ein Tablet als Fernbedienung, also ein zweites Gerät): `bundle.manifest.render`
  1080×1920 und Layouts, die in eine 1080×1920-Fläche eingepasst waren (Skala 0,5625, y + 656,25). Die Bridge hat das
  bemerkt (`[Graphics] Bundle manifest render format mismatch`, `graphics-manager.ts` `sendLayer`), `render`
  überschrieben und das falsche Layout trotzdem gezeichnet. Die Bridge kann das Layout nicht selbst korrigieren: Sie
  kennt die Bühne des Presets nicht, und eine Einpassung in das falsche Programm lässt sich nicht zurückrechnen.
- **Bug 2: Hochformat-Bild matschig.** Kein rc.25-Fehler. Für 1080×1920 fordert der Helper die Kamera in 1920×1080 an
  (`captureRequestSize`), schneidet einen 607,5×1080-Streifen aus und zieht ihn bilinear 1,78-fach auf
  (`coverMapping`, `kLayerSampler`). Dazu: Die Kamera lief im 17:9-Modus (34 schwarze Zeilen oben und unten im
  1080p-Signal), Keying war aus (50/60 fps), die Kamera lief mit 50 fps im 60-fps-Programm (Doppelbilder).

Vorgaben des Auftraggebers (2026-11-26):

1. Bug 1 wird „in welcher Konstellation auch immer" behoben: zweiter Tab, zweites Fenster, zweites Gerät, Stream Deck.
2. Scharfes 9:16: „4K ist am besten, wenn wir das 4K-Bild bekommen. Dann haben Nutzer alle Möglichkeiten:
   hochkant montierte Kamera → sauberes 1080×1920; oder 16:9-Kamera in 4K, umgerechnet."

Daraus vier Bausteine: Formatwächter (Abschnitt 2), Hochformat aus 4K (3), Kameradrehung (4), besserer Skalierer (5),
dazu ein Status, der sagt, wie stark vergrößert wird und warum (6).

## 2. Bug 1: Kein Layout für ein anderes Programmformat

### 2.1 Schichten

| Schicht | Wo | Was sie abfängt | Braucht neue Bridge |
|---|---|---|---|
| a) Format zum Sendezeitpunkt, frisch gelesen | Web-App | Tab/Gerät mit totem Socket, veralteter Wert aus einem früheren Render | nein |
| b) Lebendigkeit des Status-Kanals | Web-App | Socket, der nichts mehr liefert (Tablet im Ruhezustand, WLAN-Wechsel, halb offene Verbindung) | nein |
| c) Formatwächter | Bridge | alles, was a) und b) durchlässt (Wechsel in den letzten Sekunden, Stream-Deck-Ausführung in einem alten Tab) | ja |
| d) `meeting_graphics_configure_outputs` folgt der laufenden Engine | Bridge | ein veralteter Client stellt die Ebenen auf eine falsche Größe gleicher Ausrichtung (1080p auf einem 4K-Programm) | ja |

a) und b) sind in `webapp:docs/meeting/graphics-format-sync.md` beschrieben (Konstanten, Dateien, Tests). Kurz: Die Web-App
baut `manifest.render`, Layout und `canvas` aus dem Format, das der Store **beim Senden** für die laufende Engine hat,
und liest den Zustand vorher neu (`meeting_get_state`), wenn seit 12 s (2 × `STATUS_METRICS_PUBLISH_INTERVAL_MS`)
kein `meeting_status` über den Socket kam. Bleibt der Socket 12 s stumm, liest sie neu; nach 24 s baut sie ihn neu
auf. Außerdem vergleicht sie Bridge- und Browser-Uhr nicht mehr direkt (ein Tablet mit vorgehender Uhr verwarf bisher
nach jedem eigenen Lesen die Pushes der Bridge, `lastStatusAt`).

Die Bridge garantiert die Grundlage dafür schon: Solange die Engine läuft, veröffentlicht sie `meeting_status`
spätestens alle 6 s (`status-publish-policy.ts`, Regel 4), plus höchstens 2 s Abfragetakt.

### 2.2 Vertrag des Formatwächters

Fähigkeit (`get_status.capabilities.meeting`, `MeetingCapabilitiesT`):

```ts
/**
 * graphics_send honours `rejectFormatMismatch: true` on meeting layers: a
 * layer whose bundle.manifest.render differs in width or height from the
 * running program is refused with `graphics_program_format_mismatch` instead
 * of being drawn. True on every platform; absent on older bridges.
 */
graphics_format_guard?: boolean;
```

`graphics_send` (`GraphicsSendSchema`, `layer-schemas.ts`), neues optionales Feld, camelCase wie die übrigen Felder
dieses Befehls:

```ts
/** Refuse instead of normalizing when manifest.render does not match the running meeting program. */
rejectFormatMismatch: z.boolean().optional(),
```

Ablehnung (`command_result`, kein Wurf):

```jsonc
{
  "success": false,
  "error": "The graphic was laid out for 1080x1920, the meeting program runs at 1920x1080.",
  "errorCode": "graphics_program_format_mismatch",
  "data": {
    "expected": { "width": 1920, "height": 1080, "fps": 50 }, // program_format der laufenden Engine
    "got": { "width": 1080, "height": 1920, "fps": 50 },       // bundle.manifest.render; fps null, wenn nicht gesendet
    "plane": "front"                                            // "back" | "front"
  }
}
```

Protokoll-Typ (`packages/protocol`, Spiegel in der Web-App `types/bridge-types.ts`):

```ts
export type GraphicsProgramFormatMismatchDataT = {
  expected: MeetingProgramFormatT;
  got: { width: number; height: number; fps: number | null };
  plane: "back" | "front";
};
```

Regeln:

- Geprüft in `command-router.ts`, Fall `graphics_send`, **vor** `sendLayer`, nur für Meeting-Ebenen
  (`isMeetingLayerId` in `services/graphics/meeting-layer-id.ts`; beim Entwurf noch `isMeetingGraphicsLayerPayload`).
  Neue reine Funktion `findMeetingGraphicsFormatMismatch(payload, program)` in
  `services/meeting/meeting-graphics-format-guard.ts`, Konstante `GRAPHICS_PROGRAM_FORMAT_MISMATCH_CODE`.
- Maßstab ist `meetingHelperManager.getProgramFormat()`: derselbe Wert, den `meeting_get_state` als `program_format`
  meldet und den die Web-App zum Rechnen nimmt. Nicht `outputConfig.format` der Ebene: Während eines Neustarts werden
  die beiden Ebenen nacheinander umgestellt (vordere rund 30 ms nach der hinteren); ein Client mit dem neuen, richtigen
  Format würde sonst in diesem Fenster abgelehnt.
- Abgelehnt wird nur, wenn **alle** zutreffen: Flag `true`; Engine läuft (`getProgramFormat()` nicht `null`) oder
  startet (dann gilt das Format des laufenden Starts, `getPendingStart().format`: Neustart eines Formatwechsels,
  Absturz-Neustart; Nachtrag nach dem Review 2026-11-26);
  `manifest.render.width` und `.height` sind Zahlen; eine davon weicht ab. Nur Bildrate verschieden: keine Ablehnung
  (das Layout hängt nicht an der Bildrate), weiter Warnung und Angleichung wie heute.
- Ohne Flag (ältere Web-App, Stream-Deck-Ausführung eines alten Tabs, Studio): unverändert, Warnung + Angleichung von
  `render` (`graphics-manager.ts`, der vorhandene Test bleibt).
- Nichts aus der abgelehnten Ebene wird übernommen: kein `rememberMeetingGraphicsPlane`, keine Nutzungszählung, keine
  Ebene im Renderer. Log-Zeile `warn` mit `expected`, `got`, `layerId`, `category` (keine Inhalte).
- Die Web-App liest bei diesem Code den Zustand neu und sendet **genau einmal** neu (Abschnitt in der Web-Doku). Bleibt
  das Format gleich, sendet sie nicht noch einmal und meldet „Sync fehlgeschlagen".

### 2.3 Stream Deck und andere Wege

- Grafik-Tasten des Stream Decks sind `webapp:`-Aktionen: Die Bridge sendet `streamdeck_action` an alle Tabs, der erste
  Tab, der sie beansprucht (`claimWebappAction`), führt sie aus. Das kann ein Tablet mit altem Stand sein. Der Tab setzt
  das Preset im Builder-Store, gesendet wird über denselben Weg wie ein Klick (`pushPresetGraphics`), also mit a), b)
  und c). Eine Ablehnung, die auch nach dem einen erneuten Senden bleibt, landet als Toast in dem ausführenden Tab; die
  Taste selbst meldet den Erfolg der Aktion (Store gesetzt), nicht den des Sendens. Bekannte Grenze, wie bisher.
- `graphics_update_layout` / `graphics_update_values` nutzt der Meeting-Weg nicht (geprüft); sie tragen kein `render`
  und bleiben ungeprüft.
- Studio-Grafik (`graphicsManager`, `graphics_configure_outputs`) ist nicht Teil dieses Entwurfs.

### 2.4 `meeting_graphics_configure_outputs` folgt der laufenden Engine

Heute übernimmt `resolveMeetingGraphicsPlaneSize` die Engine-Größe nur, wenn die **Ausrichtung** der Anfrage abweicht.
Ein veralteter Client gleicher Ausrichtung (1920×1080 an einem 3840×2160-Programm, Abschnitt 2.7 des 4K-Entwurfs)
stellt die Ebenen auf 1080p um. Neu: Läuft die Engine, nehmen die Ebenen immer Breite, Höhe **und** Bildrate von
`getProgramFormat()`; die Antwort nennt wie bisher, was konfiguriert ist (`data.width`, `data.height`, neu auch
`data.fps`). Ohne laufende Engine gilt die Anfrage. Kein Flag nötig: Ebenen in einer anderen Größe als das Programm
gibt es heute in keinem Fall (1080p, Hochformat, 4K: Ebene = Programm).

### 2.5 Verträglichkeit

| Paar | Ergebnis |
|---|---|
| alte Web-App + neue Bridge | kein Flag → Warnung wie heute; d) schützt die Ebenengröße |
| neue Web-App + alte Bridge | Flag nur bei `graphics_format_guard`, also nicht gesendet (Feld würde ohnehin von `.strip()` verworfen); a) und b) wirken |
| neue Web-App + neue Bridge | a) + b) + c) + d) |
| Tablet mit neuer Web-App, Laptop mit alter | das Tablet ist geschützt, der Laptop sendet wie heute |

## 3. Hochformat aus 4K

### 3.1 Regel für die Aufnahmegröße der Kamera

Neue reine Funktion `planCameraCapture` (`capture/camera_capture_plan.{h,cpp}`), ersetzt `captureRequestSize` an
allen Kamera-Stellen (`camera.start`, `camera.reopen`, Kamera-Satz der Conference, Wiederöffnen nach Stillstand in
`frame_pipeline.cpp`). Bildschirmaufnahme behält `captureRequestSize`.

| Programm | Drehung | Bedingung | Anforderung | Bild im Programm |
|---|---|---|---|---|
| Querformat (1080p, 4K) | jede | – | Programmgröße (wie heute) | Abschnitt 4.4 |
| Hochformat 1080×1920 | 90°/270° | – | 1920×1080 | gedreht 1080×1920, Faktor 1,0 |
| Hochformat 1080×1920 | 0°/180° | `camera_uhd_portrait` frei, Programm-Bildrate in `camera_uhd_portrait.fps`, Kamera hat 4K bei dieser Rate (`uhd_fps`), Keying aus | 3840×2160 | Streifen 1215×2160 → 1080×1920, Faktor 0,889 |
| Hochformat 1080×1920 | 0°/180° | sonst | 1920×1080 | Streifen 607,5×1080, Faktor 1,778, Grund nach 3.2 |

- „Kamera hat 4K bei dieser Rate" heißt: `CameraInfo.uhdFps` enthält die Programm-Bildrate (dieselbe Toleranz wie die
  Formatwahl). Damit greift in `selectCaptureFormat` Stufe 1 (4K in der Programmrate); eine Kamera mit 4K nur bei 30
  wird für ein 60-fps-Programm **nicht** in 4K angefragt (sonst wählte Stufe 2 4K30 mit Doppelbildern: Bewegung
  verliert, das will der Nutzer bei 50/60 nicht).
- Ein 4K-Programm im Hochformat gibt es weiter nicht (Programm bleibt 1080×1920).

### 3.2 Gründe, wenn vergrößert wird (`upscale_reason`)

Geprüft in dieser Reihenfolge, der erste zutreffende gilt:

| Code | Bedeutung | Was der Nutzer tun kann |
|---|---|---|
| `camera_size` | Die Kamera hat keinen ausreichend großen Modus (kein 4K; oder 720p in einem 1080p-Programm) | Kamera hochkant + Drehung, oder Kamera mit 4K-Ausgang |
| `host` | Dieser Rechner/diese Bridge holt kein 4K (Windows, Intel-Mac, < 16 GB, nicht freigeschaltet) | – |
| `camera_fps` | Die Kamera liefert 4K, aber nicht in der Programm-Bildrate (Cam Link 4K: 4K nur bis 30) | Programm auf eine Rate aus `uhd_fps` |
| `program_fps` | 4K-Kamerabild ist für diese Programm-Bildrate nicht freigegeben (v1: bis 30) | Programm auf 25/30 |
| `keyer` | Keying lief, als die Kamera geöffnet wurde (Keying arbeitet bis 1080p) | Keying aus, dann „Kamera neu starten" |
| `device` | 4K angefragt, das Gerät läuft kleiner (`match` `none`/`nearest` oder kleinere Größe zurückgelesen) | Kamera prüfen |

### 3.3 Keying

- Keying mit 4K-Kamerabild ist nicht gemessen: MODNet skaliert jedes Bild auf 512×512 (`coreml_keyer.mm`,
  `vImageScale`, bei 4K rund 12 ms), die Verfeinerung läuft in Kameragröße. Mit dem heutigen Keyer (rund 22 ms) passt
  das nicht in 33 ms. Deshalb (wie „4K nur ohne Keying"): Ist Keying an, plant die Kamera 1080p.
- `keyer.configure` mit `enabled: true`, während die Programmkamera über 1080 Zeilen läuft: Der Helper öffnet die
  Kamera zuerst nach Plan neu (1080p), dann schaltet er Keying ein. Antwort `camera_reopened: true`, Ereignis
  `camera_capture_lowered` `{ "reason": "keyer" }`. Das Kamerabild steht dabei kurz (Dauer im Gerätetest messen); eine
  Aufnahme läuft weiter und wiederholt das letzte Bild.
- Keying aus öffnet nichts neu (keine Überraschung während einer Sendung). `upscale_reason` bleibt `keyer`, die
  Web-App bietet „Kamera neu starten" an: `meeting_camera_start` für die laufende Kamera mit `recapture: true` → der
  Helper plant neu und öffnet nur, wenn sich die Anforderung ändert (`reopened: true|false`). Ohne `recapture` bleibt
  ein Start derselben Kamera wie heute ohne Neuöffnen (Verbindungsabläufe anderer Clients starten die Kamera erneut).
- Die Bridge-Prüfung `gateKeyerEnable` bleibt unverändert (sie prüft das Programm, nicht die Kamera).

### 3.4 Freischaltung und Host-Tor

- Fähigkeit `camera_uhd_portrait?: { fps: number[] }` (v1 `[25, 30]`), nur unter macOS, nur wenn `isMeetingUhdHost`
  (Apple Silicon, ≥ 16 GB): dasselbe Tor wie das 4K-Programm (bis zur Freigabe am 2026-12-09 zusätzlich dessen
  Schalter `BRIDGE_MEETING_UHD=1`; ein Gerätetest für beide 4K-Kamerawege, noch offen). Fehlt sonst. Setzt
  `program_portrait` voraus.
- Helper-Option `--camera-uhd-portrait-max-fps <n>` (`common/options.{h,cpp}`), von der Bridge auf das Maximum von
  `camera_uhd_portrait.fps` gesetzt, sonst nicht übergeben (= aus). Der Helper erfährt so nicht die Gründe des Tors,
  nur ob und bis wohin; `upscale_reason: "host"` heißt „Option fehlt" und deckt alle Tor-Gründe ab.
- Begründung für dasselbe Tor: Der teure Teil ist derselbe Weg wie beim 4K-Programm (AVFoundation-Sitzung in 4K,
  BGRA-Wandlung, Kopie, Textur-Upload je Kamerabild) und am Gerät nicht gemessen. Nach dem Gerätetest kann das Tor für
  diesen Weg allein gelockert werden (Kosten rund ein Viertel des 4K-Programms, 3.5); offene Frage 3.

### 3.5 Kosten (je Kamerabild, M1 Pro)

| Schritt | 1080p-Kamera (heute) | 4K-Kamera, Hochformat | Quelle |
|---|---|---|---|
| BGRA→RGBA beim Aufnehmen (Kamera-Thread) | ≈ 0,2 ms | ≈ 0,8 ms | 4K-Entwurf 4.3 (4K), 1080p ≈ ¼ |
| Kopie in die Pipeline (Programm-Thread) | ≈ 0,2 ms | 0,85 ms | 4K-Entwurf 4.3 |
| Kamera-Textur hochladen | ≈ 0,8 ms | 3,1 ms | 4K-Entwurf 4.3 |
| GPU: Kamera abtasten 1080×1920, bilinear / Catmull-Rom | 0,14 / 0,47 ms | 0,15 / 0,47 ms | gemessen 2026-11-26 (Abschnitt 5) |
| Rest (Grafik-Ebenen, Aufnahme, Vorschau, virtuelle Kamera) | 1080×1920 | unverändert 1080×1920 | – |

- Mehr je Kamerabild: rund 3,5 ms auf dem Programm-Thread, rund 0,6 ms auf dem Kamera-Thread. Bei 30 fps rund 105 ms
  je Sekunde. Speicherverkehr der Kamera rund 130 MB je Bild statt 33, bei 30 fps rund 4 GB/s zusätzlich (das
  1080p30-Programm braucht heute rund 3,7 GB/s; das 4K-Programm 14,6 GB/s).
- Gemessen nach dem Review (2026-11-26, M1 Pro, Wanduhr über `renderProgramFrameMetal`, GPU-Takt nicht festgesetzt):
  1080p-Kamera in einem 3840×2160-Programm (Faktor 2) mit Catmull-Rom und Schärfen rund 0,6 bis 3 ms mehr je Bild als
  bilinear; Catmull-Rom und Schärfen bei 1080×1920 0,1 bis 0,4 ms mehr. Das 4K-Programm läuft bis 30 fps, das passt
  ins Budget; es ist der Fall, für den der Skalierer gedacht ist (Vergrößern), deshalb bleibt er dort an.
- Spätere Option (nicht v1, erst messen): Ohne Keying und ohne Sprecher-Layout ist nur der mittlere Streifen sichtbar;
  `replaceRegion` nur für 1215 der 3840 Spalten senkt den Upload auf rund 1 ms.
- 4K-Kamerabild bei 50/60 fps (USB-Kamera mit 4K60): v1 nicht freigegeben (`program_fps`), erst nach Messung.

### 3.6 Windows

Kein Hochformat-Programm unter Windows (`program_portrait: false`), Kamera auf 1080p30 begrenzt
(`clampCameraCaptureRequest`, `BROADIFY_MEETING_CAMERA_MAX_HEIGHT`). `camera_uhd_portrait` fehlt, `camera_rotation`
ist in v1 `false` (nicht auf Windows-Hardware geprüft, der Code ist plattformneutral). Das Kamera-Backend meldet kein
`camera_format` (`null`), deshalb zeigt die Web-App unter Windows keinen Vergrößerungs-Hinweis (unverändert).

## 4. Kameradrehung

### 4.1 Vertrag: Drehung gehört der Kamera an der Bridge, nicht dem Browser

Die Drehung ist eine Eigenschaft des Aufbaus am Bridge-Rechner (diese Kamera ist hochkant montiert). Sie wird deshalb
in der Bridge gespeichert und nicht in den Verbindungs-Präferenzen der Web-App: Diese sind je Tab zwischengespeichert,
ein Tablet mit altem Stand würde die Drehung beim nächsten Kamerastart zurückstellen (dieselbe Fehlerklasse wie Bug 1).

```ts
/** Clockwise turn applied to the camera picture before keyer and compositor. */
export type MeetingCameraRotationT = 0 | 90 | 180 | 270;
```

- Fähigkeit `camera_rotation?: boolean` (`MeetingCapabilitiesT`), v1 `true` unter macOS, sonst fehlt/`false`.
- Neuer Befehl `meeting_camera_rotation_set`, Payload strikt `{ stable_key: string (1..1024), rotation: 0|90|180|270 }`,
  Ergebnis `{ stable_key, rotation, applied: boolean, reopened: boolean }` (`applied`: der laufende Helper hat sie
  übernommen; `false` ohne laufende Engine, sie gilt dann ab dem nächsten Start). Allowlist, Befehls-Policy
  (`sideEffect`, Bereich `meeting`, `invalidates: ["meeting.state", "meeting.cameras"]`), Status-Publish
  `camera_rotation_set`.
- Gespeichert in `<userDataDir>/meeting/camera-rotations.json` (`MeetingCameraRotationStore`, Muster
  `PgmSourceStore`): `{ version: 1, rotations: { [stable_key]: 90|180|270 } }`, 0 entfernt den Eintrag, höchstens 32
  Einträge (älteste fallen heraus). `stable_key` sind lokale Geräte-Kennungen; sie verlassen den Rechner nur in der
  Kameraliste wie heute.
- Kameraliste `meeting_camera_list`: jede Kamera trägt `rotation` (aus dem Speicher, sonst 0); fehlt auf älteren
  Bridges (= 0).
- Helper-RPC `camera.rotation.set { stable_key, rotation }`: setzt die Drehung im Helper (Karte je `stable_key` in
  `MeetingState`). Betrifft sie die Programmkamera, gilt sie ab dem nächsten Kamerabild; ändert sich dadurch die
  Anforderung (Hochformat: 4K → 1080p oder umgekehrt), öffnet der Helper die Kamera nach Plan neu (`reopened: true`).
- Die Bridge spielt alle gespeicherten Drehungen in jeden neuen Helper ein, bevor sie ihn als `running` meldet (Start
  und Absturz-Neustart), also vor jedem Kamerastart eines Clients. Bild-Vorschau-Rahmen, PiP und Conference-Kameras
  nutzen dieselbe Karte.

### 4.2 Wo gedreht wird

- In `frame_pipeline.cpp` direkt nach `copyLatestFrameIfNew` / `takeLatestFrameIfNew` (vor Keyer, Compositor,
  Auto-Director, Stillstands-Überwachung), einmal je **neuem** Kamerabild, in einen zweiten Puffer, danach getauscht.
  Alles dahinter (Keyer, Maske, Compositor Metal/D3D11/CPU, Vorschau, virtuelle Kamera, Aufnahme) sieht ein Bild mit
  getauschten Kanten und braucht keine eigene Drehlogik.
- Neue Funktion `rotateRgbaFrame(const VideoFrame &in, MeetingCameraRotation, VideoFrame &out)` in
  `util/frame_rotate.{h,cpp}`: macOS `vImageRotate90_ARGB8888` (kanal-agnostisch), sonst skalar in 32×32-Kacheln.
- Gemessen 2026-11-26 (eigenständiges Messprogramm, M1 Pro, kein Gerät): 1920×1080 um 90° 0,37 ms, um 180° 0,10 ms;
  3840×2160 um 90° 3,1 ms; skalar gekachelt 1920×1080 0,85 ms.
- `engine.camera_format.width/height` bleiben die Gerätewerte (ungedreht), `rotation` steht daneben.

### 4.3 Aufnahmegröße mit Drehung

Siehe 3.1: Im Hochformat fordert eine um 90°/270° gedrehte Kamera 1920×1080 an; gedreht sind das genau 1080×1920,
Faktor 1,0, kein Neuberechnen der Bildpunkte (Catmull-Rom und bilinear sind an ganzzahligen Positionen exakt; der
Skalierer wird bei Faktor 1 trotzdem umgangen). Mit 4K-Programm im Querformat und gedrehter Kamera bleibt die
Anforderung 3840×2160 (Programmgröße). Nach dem Review bewusst so belassen: Die Drehung kostet dort 3,1 ms je Bild
(p90 4,9 ms) auf dem Programm-Thread und einen zweiten 33-MB-Puffer, gezeigt wird eine 1215×2160-Säule mit Faktor
0,5625 (Catmull-Rom ohne Vorfilter, leichtes Aliasing möglich). Eine 1080p-Anforderung bräuchte 1,125-faches
Vergrößern und meldete dafür einen Grund (`camera_size`), der für eine 4K-Kamera falsch wäre; das 4K-Programm läuft bis
30 fps, die Kosten passen. Erst nach dem Gerätetest neu entscheiden.

### 4.4 Querformat mit gedrehter Kamera: Säulen links und rechts

- Heute füllt die Kamera das Programm immer (`coverMapping`). Ein Hochkant-Bild (1080×1920) in einem 16:9-Programm würde
  dabei auf einen 1080×607-Streifen beschnitten und 1,78-fach vergrößert.
- Neue Regel `cameraFitMode(source, canvas)` in `compose/program_geometry.h`: **Hochkant-Bild in Querformat-Programm →
  `contain`** (ganzes Bild, mittig, Programmhintergrund links und rechts); alles andere bleibt `cover` (auch das
  bisherige 16:9-Bild im 9:16-Programm). 1080p-Programm: Faktor 0,5625, Bild 607,5×1080 bei x = 656,25.
- Umsetzung: `cameraLayerMapping` neben `coverMapping` in `compositor.cpp` (Metal und D3D11 teilen den Plan); der
  Shader braucht nichts Neues, die Grenzprüfung `src.x ∈ [0, camTexWidth − 1]` lässt außerhalb den Hintergrund stehen.
  CPU-Weg: `drawCamera` bekommt dieselbe Wahl (`containSourceRect`/Zielrechteck).
- Ohne Keying ist der Hintergrund der Programmhintergrund (heute fast schwarz); das Firmen-Hintergrundbild bleibt wie
  seit rc.25 nur mit Keying sichtbar.

### 4.5 Keying mit Drehung

Der Keyer bekommt das gedrehte Bild: gleiche Pixelzahl, gleiche Kosten. MODNet bekommt ein Hochkant-Bild auf 512×512
gestaucht statt eines Querformat-Bilds (heute schon nicht seitentreu). Die Maske liegt in Koordinaten des gedrehten
Bilds, die Platzierung (`keyedPresenterHeightFitScale`, Anker unten) passt ohne Änderung: Hochformat Faktor 1,0,
Querformat 0,5625 (Person in voller Höhe, Hintergrund daneben). Qualität des Keyings im Hochkant-Bild: Gerätetest.

## 5. Skalierer für das Kamerabild

- Metal: neue Abtastfunktion `sampleCameraCatmullRom` (Catmull-Rom, 9 bilineare Abgriffe statt 16 Punkte) im
  Kamera-Zweig von `composeProgram`, für das Kamerabild ohne und mit Keying (die Maske bleibt bilinear). Aktiv, wenn
  der Faktor nicht 1 ist (Vergrößern und Verkleinern, z. B. 0,889 aus 4K); bei Faktor 1 der heutige Weg.
- Leichtes Nachschärfen nur beim Vergrößern (Faktor > 1,05): Unschärfemaske im Quellraum, 4 bilineare Abgriffe mehr,
  Stärke 0,2 (fest in v1). Schärfen hebt auch Rauschen, MJPEG-Blöcke und Moiré an; der Wert wird im Gerätetest
  per A/B bestätigt.
- Uniforms: `GpuComposeUniforms` (`gpu_compositor_uniforms.h`, MSL und HLSL müssen gleich bleiben) nutzt die Füllfelder
  `pad0`/`pad1` als `cameraBicubic` (0/1) und `cameraSharpen`; HLSL liest sie in v1 nicht (Windows bilinear wie heute,
  dort gibt es kein Hochformat).
- CPU-Rückfall (macOS ohne Metal, praktisch nie): heute nächster Nachbar. Neu bei Faktor ≠ 1: Ausschnitt einmal mit
  `vImageScale_ARGB8888` (`kvImageHighQualityResampling`, Lanczos) auf Zielgröße, dann 1:1 zeichnen.
- Schalter für den Gerätetest (an den Helper durchgereicht, `MEETING_HELPER_FORWARDED_ENV_KEYS`):
  `BROADIFY_MEETING_CAMERA_SCALER=bilinear|bicubic` (Standard `bicubic`), `BROADIFY_MEETING_CAMERA_SHARPEN=0..0.5`
  (Standard 0,2).
- Gemessen 2026-11-26 (eigenständiger Compute-Kernel, M1 Pro, GPU-Zeit je Bild, Median aus 120; der GPU-Takt war
  nicht festgesetzt, also eher obere Schranken):

  | Abtastung → 1080×1920 | bilinear | Catmull-Rom | Catmull-Rom + Schärfen |
  |---|---|---|---|
  | 607,5×1080 aus 1080p (×1,78) | 0,14 ms | 0,47 ms | 0,64 ms |
  | 1215×2160 aus 4K (×0,89) | 0,15 ms | 0,47 ms | – |

  Bei 1080×1920@60 also rund 20 ms GPU-Zeit je Sekunde mehr (mit Schärfen rund 30 ms), rund 2–3 %.
  CPU-Rückfall mit vImage (mehrere Kerne): 607,5×1080 → 1080×1920 2,95 ms, 1216×2160 → 1080×1920 5,4 ms.
- Skalieren ersetzt keine Auflösung: Aus 608 echten Spalten werden keine 1080. Der Gewinn ist eine ruhigere, etwas
  schärfere Kante; der echte Gewinn sind Drehung und 4K.

## 6. Status: wie stark und warum vergrößert wird

`engine.camera_format` (Helper `state.get`, unverändert durchgereicht; `CameraCaptureFormat` in
`capture/camera_source.h`, JSON `cameraCaptureFormatToJson`) bekommt optionale Felder. Ein eigenes Objekt
(`camera_capture`) wäre eine zweite Quelle für Breite, Höhe und Bildrate, die von `camera_format` abweichen könnte.

```jsonc
{
  "width": 1920, "height": 1080, "fps": 50.0, "requested_fps": 50, "match": "tolerant", // wie bisher (Gerätewerte, ungedreht)
  "requested_width": 1920,   // number, neu: angeforderte Größe (Plan, 3.1), z. B. 3840
  "requested_height": 1080,  // number, neu
  "rotation": 0,             // 0|90|180|270, neu: angewandte Drehung
  "fit": "cover",            // "cover" | "contain" | "height_fit" (Keying), neu
  "scale_factor": 1.778,     // number, neu: Programm-Pixel je Kamera-Pixel des gezeichneten (gedrehten) Bilds, ohne Sprecher-Layout, 3 Stellen
  "upscaled": true,          // boolean, neu: scale_factor > 1.05
  "upscale_reason": "camera_size" // Code aus 3.2 oder null, neu
}
```

```ts
export type MeetingCameraUpscaleReasonT =
  | "camera_size" | "camera_fps" | "host" | "program_fps" | "keyer" | "device";
```

- `scale_factor` aus einer reinen Funktion `cameraDrawScale(capture, rotation, program, fit)` in
  `compose/program_geometry.h`: cover `max(pw/cw, ph/ch)`, contain `min(...)`, height_fit `ph/ch` (gedrehte Kanten).
  Beispiele: 1080p-Kamera → 1080×1920: 1,778; 4K → 1080×1920: 0,889; gedrehte 1080p → 1080×1920: 1,0; gedrehte 1080p
  → 1920×1080: 0,5625; 1080p → 3840×2160: 2,0; 720p → 1080p: 1,5.
- `upscale_reason` steht nur, wenn `upscaled` `true` ist; sonst `null`. Der Grund kommt aus dem Plan beim Öffnen, `device`
  aus dem zurückgelesenen Format.
- Ältere Bridges liefern nur die fünf bisherigen Felder; die Web-App rechnet dann selbst (cover, ungedreht).
- Doku bei der Umsetzung: `docs/bridge/features/meeting-status-contract.md` (`engine.camera_format`, Kameraliste,
  Fähigkeiten, Fehlercode), `graphics-commands.md` (`rejectFormatMismatch`), `meeting-field-checklist.md`.

## 7. Dateiliste

### 7.1 Builder A: Formatwächter (TypeScript, ohne Helper)

- `packages/protocol/src/index.ts`: `graphics_format_guard?` in `MeetingCapabilitiesT`,
  `GraphicsProgramFormatMismatchDataT` (+ `dist` über `npm run build:protocol`).
- `apps/bridge/src/services/graphics/schemas/layer-schemas.ts`: `rejectFormatMismatch` (optional, Boolean).
- `apps/bridge/src/services/meeting/meeting-graphics-format-guard.ts` (neu, + `.test.ts`):
  `findMeetingGraphicsFormatMismatch`, `GRAPHICS_PROGRAM_FORMAT_MISMATCH_CODE`.
- `apps/bridge/src/services/command-router.ts` (+ `command-router.test.ts`): Prüfung im Fall `graphics_send`.
- `apps/bridge/src/services/meeting/meeting-capabilities.ts` (+ Test): `graphics_format_guard: true`.
- `apps/bridge/src/services/meeting/meeting-command-handler.ts` (+ Test): `meeting_graphics_configure_outputs` folgt der
  laufenden Engine (2.4), `data.fps`.
- Doku: `docs/bridge/features/graphics-commands.md`, `meeting-status-contract.md`.

### 7.2 Builder B: Hochformat aus 4K, Drehung, Skalierer, Status

TypeScript:

- `packages/protocol/src/index.ts`: `camera_rotation?`, `camera_uhd_portrait?`, `MeetingCameraRotationT`,
  `MeetingCameraUpscaleReasonT`, neu `MeetingCameraFormatT` für `engine.camera_format` (heute nicht getippt, das
  Helper-JSON wird durchgereicht).
- `apps/bridge/src/services/meeting/meeting-capabilities.ts` (+ Test): beide Fähigkeiten, Tor wie 3.4
  (`MEETING_CAMERA_UHD_PORTRAIT_FPS = [25, 30]`).
- `apps/bridge/src/services/meeting/meeting-camera-rotation-store.ts` (neu, + Test).
- `apps/bridge/src/services/meeting/meeting-command-schemas.ts`: `MeetingCameraRotationSetSchema` (strikt),
  `recapture: z.boolean().optional()` in `MeetingCameraSelectionSchema`.
- `apps/bridge/src/services/meeting/meeting-command-handler.ts` (+ Test): `meeting_camera_rotation_set`; `rotation` je
  Kamera in `meeting_camera_list`.
- `apps/bridge/src/services/meeting/meeting-helper-manager.ts` (+ Test): Option `--camera-uhd-portrait-max-fps`;
  Drehungen vor `running` einspielen (Start und Absturz-Neustart); neue Schlüssel in
  `MEETING_HELPER_FORWARDED_ENV_KEYS`.
- `apps/bridge/src/services/meeting/meeting-helper-client.ts`: `cameraRotationSet`.
- `apps/bridge/src/services/relay-command-allowlist.ts`, `relay-command-policy.ts` (+ Tests): neuer Befehl.

Helper (nativ, `apps/bridge/native/meeting-helper`):

- `src/capture/camera_capture_plan.{h,cpp}` (neu) + `tests/camera_capture_plan_test.cpp`.
- `src/common/options.{h,cpp}` (+ `tests/options_test.cpp`): `--camera-uhd-portrait-max-fps`.
- `src/control/control_server.cpp` (+ `tests/control_server_test.cpp`): Plan statt `captureRequestSize`;
  `camera.rotation.set`; `recapture`; `keyer.configure` öffnet bei 4K-Kamerabild zuerst auf 1080p;
  neue Felder in `camera_format`.
- `src/capture/camera_source.{h,cpp}`: `CameraCaptureFormat` (Anforderung, Drehung, Passung, Faktor, Grund), JSON.
- `src/capture/camera_avfoundation.mm`: `reportedFormat` mit Anforderung; Preset-Zeile unverändert (4K-Anfrage →
  `AVCaptureSessionPreset3840x2160`).
- `src/state/meeting_state.h`: Drehungen je `stable_key`, aktueller Plan der Programmkamera.
- `src/util/frame_rotate.{h,cpp}` (neu) + `tests/frame_rotate_test.cpp`.
- `src/pipeline/frame_pipeline.cpp`: Drehen nach dem Kopieren; Wiederöffnen nach Stillstand mit dem Plan.
- `src/compose/program_geometry.h` (+ `tests/program_geometry_test.cpp`): `cameraFitMode`, `cameraDrawScale`.
- `src/compose/compositor.cpp` (+ `tests/compositor_input_selection_test.cpp` oder neuer Plan-Test):
  `cameraLayerMapping` (cover/contain), Skalierer-Uniforms, CPU-Weg contain + vImage.
- `src/compose/metal_compositor.mm`, `src/compose/gpu_compositor_uniforms.h`: Catmull-Rom, Schärfen.
- `tests/metal_camera_scaler_test.mm` (neu, nur macOS mit Metal-Gerät, keine Kamera): synthetische Textur.
- `CMakeLists.txt`: neue Quellen und Tests.
- Nicht anfassen: `BroadifyVCamExtension`, Recorder, `live-stream`-Leiter, D3D11-Shader (v1).

## 8. Tests ohne Gerät (jede Änderung mit einem Test, der vorher scheitert)

| Änderung | Test | Heute |
|---|---|---|
| Formatwächter | `command-router.test.ts`: Engine 1920×1080@50, Meeting-Ebene mit `render` 1080×1920@50 und Flag → `success: false`, Code, `data` wie 2.2, `sendLayer` nicht aufgerufen | Erfolg |
| Wächter nur mit Flag | gleicher Fall ohne Flag → Erfolg und Warnung (vorhandener Test `graphics-manager.test.ts` bleibt) | Erfolg (Gegenprobe) |
| nur Bildrate | Flag, 1920×1080@60 an 1920×1080@50 → Erfolg | Erfolg (Gegenprobe) |
| ohne Engine | Flag, Engine gestoppt → Erfolg | Erfolg (Gegenprobe) |
| Ebenen folgen der Engine | `meeting-command-handler.test.ts`: Engine 3840×2160@30, `meeting_graphics_configure_outputs` 1920×1080@30 → Ebenen 3840×2160@30, `data` sagt es | 1920×1080 |
| Fähigkeiten | `meeting-capabilities.test.ts`: `graphics_format_guard` überall; `camera_rotation` nur darwin; `camera_uhd_portrait` nur darwin + Host (bis zur Freigabe am 2026-12-09 auch Schalter) | Felder fehlen |
| Plan | `camera_capture_plan_test.cpp`: Tabelle 3.1 und jeder Grund aus 3.2 (u. a. 1080×1920@30, `uhd_fps [25,30]` → 3840×2160; @60 → 1920×1080 `camera_fps`; `[]` → `camera_size`; ohne Option → `host`; Keying → `keyer`; Drehung 90 → 1920×1080 ohne Grund; Querformat → Programmgröße) | Funktion fehlt |
| Plan im Helper | `control_server_test.cpp` mit Stub-Kamera (meldet `uhdFps [30]`): `camera.start` bei 1080×1920@30 und Option 30 fordert 3840×2160 an | fordert 1920×1080 an |
| Keying senkt die Kamera | `control_server_test.cpp`: Stub läuft in 4K, `keyer.configure enabled:true` → `camera.reopen` mit 1920×1080 vor dem Einschalten, `camera_reopened: true` | kein Neuöffnen |
| `recapture` | Stub in 1080p wegen Keying, Keying aus, `camera.start` gleiche Kamera mit `recapture` → Neuöffnen 4K; ohne `recapture` → kein Neuöffnen | kein Neuöffnen |
| Status | `control_server_test.cpp`: `camera_format` trägt `requested_width/height`, `rotation`, `fit`, `scale_factor`, `upscaled`, `upscale_reason` | Felder fehlen |
| Drehung | `frame_rotate_test.cpp`: 4×2-Muster um 90/180/270 exakt, ungerade Kanten, vImage-Weg = skalarer Weg | Funktion fehlt |
| Drehung im Helper | `control_server_test.cpp`: `camera.rotation.set` 45 → `invalid_request`; 90 → Karte gesetzt, Programmkamera mit Plan neu | Methode fehlt |
| Passung | `program_geometry_test.cpp`: Hochkant in Querformat → contain 0,5625, x 656,25; Querformat in Hochformat → cover 1,778; gleiche Seiten → 1,0; Faktoren aus 6 | Funktion fehlt; Plan-Test: heute cover für Hochkant-Bild |
| Skalierer | `metal_camera_scaler_test.mm`: Faktor 1 identisch zum heutigen Weg; Faktor 1,78 gleich einer CPU-Referenz (Catmull-Rom) bis 1/255; Schalter `bilinear` gibt das heutige Bild | bilinear |
| Speicher der Drehung | `meeting-camera-rotation-store.test.ts`: Laden/Speichern, 0 entfernt, 32 Einträge, kaputte Datei → leer | – |
| Drehung einspielen | `meeting-helper-manager.test.ts`: Start mit gespeicherter Drehung ruft `camera.rotation.set` vor `running`; Absturz-Neustart ebenso; Option `--camera-uhd-portrait-max-fps 30` nur mit Host (bis zur Freigabe am 2026-12-09 auch Schalter) | fehlt |
| Befehl | `relay-command-allowlist.test.ts`, `relay-command-policy.test.ts`, Handler: `meeting_camera_rotation_set` strikt, ungültige Drehung abgelehnt, ohne Engine `applied: false` | Befehl fehlt |

Befehle: `npm run lint`, `npm run test:jest`, `npm run build:protocol`, `npm run build:bridge`,
`npm run build:meeting-helper` mit ctest.

## 9. Gerätetest (erst nach Go des Auftraggebers)

Voraussetzungen wie im 4K-Entwurf (Abschnitt 8): Zeitfenster, RC-App geschlossen, eigene Bridge-Identität (für C ist
seit der Freigabe am 2026-12-09 kein Schalter mehr nötig). Kamera-Projekt-Bildrate gleich Programm-Bildrate (50 zu
50), sonst Doppelbilder.

| Teil | Aufbau | Auftraggeber tut | Wir messen |
|---|---|---|---|
| A1 | Laptop (Setup) und Tablet (Buttons) an derselben Bridge, neue Web-App, neue Bridge | am Laptop 9:16 → 16:9; am Tablet innerhalb von 5 s Bauchbinde und Overlay | Bild richtig; `bridge.log` ohne „format mismatch", höchstens eine Ablehnung mit Code, danach richtige Sendung |
| A2 | wie A1, Tablet 60 s gesperrt | Wechsel am Laptop, Tablet entsperren, sofort Presets | Tablet liest beim Sichtbarwerden neu (Konsole), Bild richtig |
| A3 | wie A1, Tablet-WLAN 30 s aus und wieder an | Wechsel am Laptop, nach 15 s Presets am Tablet | Neu-Lesen nach 12 s, Neuaufbau nach 24 s, Bild richtig |
| A4 | Stream Deck an der Bridge | Preset-Tasten mehrfach in beiden Ausrichtungen | Bild richtig, egal welcher Tab die Aktion beansprucht |
| A5 | Tablet mit alter Web-App | Wechsel, Presets | wie heute (Warnung), Ebenengröße bleibt richtig (2.4) |
| B | Pocket hochkant (Käfig/L-Winkel oder Stativkopf 90°) | Drehung 90° (oder 270°) wählen, 9:16 bei 50 fps, Aufnahme 2 min; dann 16:9; dann Keying an bei 25/30 | `camera_format`: `rotation` 90, `scale_factor` 1,0, `upscaled` false; Standbild scharf (Laplace-Varianz und `blurdetect` gegen die 9:16-Aufnahmen vom 21.11.); 16:9: `contain`, 0,5625, Säulen; Keying-Qualität hochkant |
| C | 4K-Quelle: USB-Kamera mit 4K-Modus oder Kamera mit 4K-HDMI-Ausgang über die Cam Link 4K in 2160p30 | Kameraliste prüfen, 9:16 bei 30, 5 min, Aufnahme; Keying an, Keying aus, „Kamera neu starten"; 9:16 bei 60 | `uhd_fps` enthält 30; `camera_format` 3840×2160, `scale_factor` 0,889; `program_fps` ≥ 29,9, `program_frame_ms`, `camera_copy_ms`; Standbild; Keying an: Standzeit des Kamerabilds, `upscale_reason` `keyer`; neu starten: 4K; bei 60: 1920×1080, `camera_fps` |
| D | Pocket + Cam Link wie am 25.11., ungedreht | 9:16 bei 50; Skalierer-A/B mit `BROADIFY_MEETING_CAMERA_SCALER` und `..._SHARPEN` 0 / 0,2 / 0,4 | Hinweis in Setup und Aufnahmeformat (de/en), `scale_factor` 1,778, `camera_size`; Standbilder je Einstellung (`blurdetect`, Laplace, Rauschen in Flächen) |
| E | Pocket auf eine 16:9-Aufnahmeauflösung | 9:16 und 16:9 kurz aufnehmen | `ffmpeg -vf cropdetect`: keine Balken |

## 10. Gerätefakten (Kette des Auftraggebers)

- **Blackmagic Pocket Cinema Camera 6K:** HDMI-Ausgang höchstens 1080p. Blackmagic nennt für 6K G2 und 6K Pro
  „1 x HDMI up to 1080p60" ([Tech Specs](https://www.blackmagicdesign.com/products/blackmagicpocketcinemacamera/techspecs/W-CIN-12));
  für das ursprüngliche 6K: HDMI 1920×1080 bei 23,98 bis 60 fps, 10 Bit 4:2:2
  ([Datenblatt einer Hochschul-Ausleihe](https://luc.edu/its/dms/equipmentloan/browseequipment/cameras/blackmagicdesignpocketcinemacamera6k)),
  kein 4K über HDMI auch laut Blackmagic-Forum
  ([Thread](https://forum.blackmagicdesign.com/viewtopic.php?p=1007557)). In 17:9-Aufnahmeformaten zeigt der
  HDMI-Ausgang das Bild mit Balken im 16:9-Signal (die 34 Zeilen vom 25.11.).
- **Elgato Cam Link 4K:** 4K30, 1080p60, 1080p30, 720p60 …; 4K60 nur als MJPEG und nur mit dem neuesten Modell und
  passender Kamera ([Elgato Produktseite](https://www.elgato.com/us/en/p/cam-link-4k),
  [Technische Daten](https://help.elgato.com/hc/en-us/articles/360027963272-Cam-Link-4K-Technical-Specifications)).
  Annahme (nicht belegt, im Gerätetest über `uhd_fps` prüfbar): Sie bietet nur Modi bis zur Größe des HDMI-Signals an,
  rechnet also nicht hoch.
- **Folgerung:** Mit Pocket 6K + Cam Link 4K kommt nie ein 4K-Bild an; `uhd_fps` ist `[]`, `upscale_reason`
  `camera_size`. Für diese Kette ist die **Drehung** der Weg zu scharfem 9:16 (1080×1920 nativ, bis 60 fps). 9:16 aus
  4K braucht eine andere Quelle (USB-Kamera mit 4K-Modus oder Kamera mit 4K-HDMI-Ausgang an der Cam Link, dann bei
  25/30 fps). Möglich mit der vorhandenen Kette: Teile A, B, D, E; Teil C nur mit einer 4K-Quelle.

## 11. Risiken

- Kurzes Stehenbleiben des Kamerabilds beim Senken für das Keying (3.3) und bei `recapture`; Dauer messen.
- 4K-Kamera über USB als MJPEG: Wandlung auf der CPU (`camera_copy_ms`), wie im 4K-Entwurf.
- Schärfen verstärkt Moiré und Rauschen (am 25.11. lag ein Moiré-Muster im Hintergrund); Standard erst nach A/B.
- Hochkant-Montage: Wärmeabfuhr und Halterung der Kamera sind Sache des Aufbaus; HDMI liefert weiter Querformat.
- Ein Formatwechsel innerhalb von Millisekunden vor einer Sendung kann eine richtige Ebene einmal abweisen; die Web-App
  liest neu und sendet einmal neu (2.2).

## 12. Offene Fragen an den Auftraggeber

1. Keying aus nach 4K-Kamerabild: nur „Kamera neu starten" anbieten (Vorschlag, kein Neuöffnen ohne Klick) oder
   automatisch neu öffnen, wenn keine Aufnahme läuft?
2. Schärfen: fest 0,2 nach A/B (Vorschlag) oder als Regler im Setup?
3. Tor für das 4K-Kamerabild im Hochformat: nach dem Gerätetest auch für Macs mit 8 GB freigeben (Kosten rund ein
   Viertel des 4K-Programms)?
4. Drehung unter Windows: erst nach einem Test auf Windows-Hardware (Vorschlag)?
5. Welche 4K-Quelle steht für Teil C bereit?

## 13. Umsetzung (Bridge, 2026-11-26)

Umgesetzt auf `feature/meeting-recording-4k`, nur lokal, ohne Gerätetest (Teil 9 wartet auf das Go). Abweichungen vom
Entwurf:

- `rotation` in `meeting_camera_list` setzt der Bridge-Handler aus dem Speicher (`withStoredCameraRotations`), nicht
  der Helper: die Bridge besitzt den Speicher, und die Liste trägt das Feld auch, wenn der Helper älter ist.
- `camera_avfoundation.mm` bleibt unverändert: `requested_width/height` kommen aus dem Plan, den der Control-Server je
  Programmkamera hält (`MeetingState::programCameraPlan`); unter Windows meldet das Backend weiter kein
  `camera_format`.
- Ohne Fähigkeit `camera_rotation` lehnt die Bridge `meeting_camera_rotation_set` mit dem neuen Code
  `meeting_camera_rotation_unsupported` ab (Windows in v1). Der Helper-Code der Drehung ist plattformneutral
  (skalarer Weg), unter Windows nicht gebaut und nicht geprüft.
- Relay-Policy: `invalidates: ["meeting.state", "meeting.camera"]` (der bestehende Schlüssel heißt `meeting.camera`),
  Zeitklasse `helper_start` wie `meeting_camera_start`, Helper-RPC-Timeout 20 s.
- Der Vorwärm-Lauf beim Engine-Start nutzt jetzt das Programmformat (2.4 gilt auch dort), damit der spätere
  `meeting_graphics_configure_outputs` ein Cache-Treffer bleibt.
- Metal: Die Grenzprüfung des Kamerabilds deckt jetzt die ganze Bildfläche ab (Texelmitten plus ein halbes Texel).
  Die engere Prüfung `[0, n − 1]` ließ beim Vergrößern die äußerste Programmzeile als Hintergrund stehen, also eine
  dunkle Linie oben und unten im 9:16-Programm. Der D3D11-Shader bleibt unverändert.
- Der Metal-Skalierer-Test heißt `tests/metal_camera_scaler_test.cpp` (reines C++ gegen `renderProgramFrameMetal`).
  Gemessen: Catmull-Rom gegen CPU-Referenz höchstens 1/255 (Mittel 0,03), bilinear gegen CPU-Referenz höchstens 1/255.
  Dazu `compositor_camera_fit_test` (GPU und CPU über `renderProgramFrame`).
- Keying an mit 4K-Kamerabild: geöffnet wird nur, wenn der Plan mit Keying kleiner ist als der laufende; die Antwort
  von `keyer.configure` trägt immer `camera_reopened` (true/false).

### 13.1 Nachtrag nach dem Review (2026-11-26)

- **Drehungen beim Helper-Start:** `camera.rotation.set` ohne laufende Kamera speichert nur die Karte und zählt keine
  Kameras auf. Vorher listete jeder eingespielte Eintrag (bis 32) die Kameras, bevor die Bridge `running` meldete; unter
  macOS kann das an der Kamera-Rückfrage hängen (`not_determined`, `DISPATCH_TIME_FOREVER`), also genau am Weg, den
  `listCamerasWithPermissionGate` vermeidet. Jeder Kamerastart baut die Index-Karte ohnehin neu.
- **Eine Aufzählung je RPC** (`CameraListOnce` im Control-Server): `camera.start` der laufenden Kamera ohne
  `recapture` zählt per Index gar nicht, per `stable_key` einmal auf (vorher bis zu dreimal, einmal für einen Plan,
  den der Kurzweg nie nutzte); `camera.open_set` einmal statt einmal je Schlüssel.
- **Keying an, Senken scheitert:** `keyer.configure` antwortet `camera_reopen_failed`, lässt Keying aus und öffnet
  dieselben Kameras in der vorherigen Größe wieder; die Meldung sagt, ob das gelang („runs at its former size again"
  bzw. „and is off", dann meldet der Zustand die Kamera aus). Vorher kam `ok` mit `camera_reopened: false` über einer
  dunklen Kamera.
- **Absturz-Neustart:** Die Bridge spielt die Keyer-Einstellung vor den Kamera-Aufrufen ein; eine aufrecht montierte
  4K-Kamera im Hochformat mit Keying öffnet so einmal in 1080p statt in 4K und gleich wieder in 1080p.
- **Kein Schärfen beim gekeyten Sprecher:** `cameraSamplingFor(..., keyed)` gibt für den gekeyten Weg Catmull-Rom ohne
  Schärfen (die Maske bleibt bilinear, Schärfen würde den echten Hintergrund der Kamera an der Haarkante steiler
  machen, Halo-Gefahr). Bis zum Gerätetest so.
- **Conference-Satz:** Der Satz öffnet weiter in einer Größe, geplant für die erste Kamera. `state.get` nennt aber den
  Grund der Kamera im Programm aus ihrem eigenen Plan (`cameraPlanReasonByIndex`): Eine 1080p-Kamera, die nach einer
  4K-Kamera ins Programm geschnitten wird, ist `camera_size`, nicht `device`. Eine gedrehte zweite Kamera in einem für
  4K geplanten Satz wird weiter in 4K angefordert und gedreht (rund 3 ms je Bild); seltener Aufbau, nicht geändert.
- **4K nur bei einer anderen Rate** (29,97, 59,94, 24): `CameraInfo.hasUhdMode` (nur intern, nicht im JSON), der Plan
  nennt dann `camera_fps` statt `camera_size`. Die Web-App hat dafür den Satz `reason.camera_fps_other`.
- **Metrik:** `camera_copy_ms` enthält die Drehung nicht mehr; sie steht in `keyer.get.metrics.camera_rotate_ms`
  (-1, solange keine offene Kamera gedreht ist). Die Verdrahtung (Index-Karte, ein gemeinsamer Zwischenpuffer für
  Programm- und PiP-Kamera, Tausch) ist als `cameraRotationForIndex` + `turnCameraFrameInPlace` in `util/frame_rotate`
  getestet.
- **Kamerapuffer unter macOS:** `handleSampleBuffer` schreibt jedes Bild in den Puffer des vorletzten Bilds
  (`CameraFrameRecycler`) statt je Bild 33 MB (4K) neu anzulegen und zu nullen; rund 1 GB/s weniger frischer Speicher
  bei 4K30.
- **Drehung gespeichert, Neu-Öffnen gescheitert:** Die Bridge veröffentlicht den Zustand auch dann
  (`camera_rotation_set`); die Web-App zeigt den gespeicherten Wert, liest die Kameraliste neu und sagt „gespeichert,
  Kamera neu starten" statt „nicht gespeichert". Der Rotationsspeicher schreibt Änderungen nacheinander (zwei
  gleichzeitige Drehungen behalten beide Einträge).
- **Formatwächter beim Start:** Während ein Start läuft (Neustart eines Formatwechsels, Absturz-Neustart), prüft der
  Wächter gegen das Format dieses Starts (`getPendingStart().format`); vorher ließ er in diesem Fenster alles durch.
- **Auslieferung des Wächters ohne 4K:** Branch `fix/meeting-graphics-format-guard` (von `origin/dev` rc.25) trägt nur
  Wächter, Ebenen-Regel, Start-Fenster und einen ADR-Nachtrag (Cherry-Picks mit aufgelösten Konflikten), damit der
  zweite Schutz im nächsten RC kommen kann, ohne das 4K-Kamerabild mitzunehmen.
- **Nicht geändert, bewusst:** Hochkant-Quellen, die selbst Hochformat liefern (Handy-Webcam 1080×1920), werden im
  Querformat ebenfalls ganz gezeigt (`contain`) statt auf einen 1,78-fach vergrößerten Mittelstreifen beschnitten
  (der Kopf fiele heraus); der D3D11-Shader behält die enge Randprüfung (dunkle Randzeile beim Vergrößern unter Windows,
  wie in rc.25; ohne Windows-Gerät nicht prüfbar); die gemeinsamen Native-Dateien sind unter Windows nicht gebaut
  (`pgm-windows-native.yml` baut sie beim Push).

