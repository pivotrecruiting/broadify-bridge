# Bridge Subsystem – Output Adapter & Helper

## Zweck
Dieses Subsystem liefert gerenderte Frames an die jeweilige Ausgabe. Die Data-Plane ist FrameBus (Shared Memory). Je nach Output-Modus werden passende native Helper genutzt.

## Verantwortlichkeiten
- Auswahl des Output‑Adapters (Key/Fill, Video, Display, Stub)
- Start/Stop von Helper‑Prozessen
- FrameBus-basierter Output für DeckLink und Display
- Validierung von Port‑IDs und Output‑Konfiguration
- Handshake, Ready-Timeouts, stderr-Diagnostics und Lifecycle-Events für Helper

## Hauptkomponenten
- Adapter Interface: `apps/bridge/src/services/graphics/output-adapter.ts`
- DeckLink Video: `apps/bridge/src/services/graphics/output-adapters/decklink-video-output-adapter.ts`
- DeckLink Key/Fill: `apps/bridge/src/services/graphics/output-adapters/decklink-key-fill-output-adapter.ts`
- Display Output: `apps/bridge/src/services/graphics/output-adapters/display-output-adapter.ts`
- Stub: `apps/bridge/src/services/graphics/output-adapters/stub-output-adapter.ts`
- Helper Resolve: `apps/bridge/src/modules/decklink/decklink-helper.ts`
- Display Helper Resolve: `apps/bridge/src/modules/display/display-helper.ts`
- Native Display Helper (macOS/Windows): `apps/bridge/native/display-helper/src/display-helper.cpp`

## Ablauf (Mermaid)
```mermaid
sequenceDiagram
  participant GM as GraphicsManager
  participant OA as OutputAdapter
  participant FB as FrameBus
  participant DH as DeckLink Helper
  participant EH as Display Helper (native)

  GM->>OA: configure/start
  alt DeckLink Output
    OA->>FB: read RGBA frames
    OA->>DH: configure/start output session
    DH-->>OA: ready/logs
  else Display Output
    OA->>EH: spawn + args/env (FrameBus params)
    EH->>FB: read RGBA frames
    EH-->>OA: ready/logs
  end
```

## Plattformstatus
| Output-Pfad | macOS | Windows | Linux |
| --- | --- | --- | --- |
| DeckLink | Unterstützt (DeckLink Helper, FrameBus) | Nicht implementiert | Nicht implementiert |
| Display Output | Unterstützt (nativer `display-helper`, SDL2, FrameBus) | Unterstützt (nativer `display-helper.exe`, SDL2, FrameBus) | Nicht implementiert |

Der Display-Output ist auch der Zuspielweg für externe Mischer mit
Chroma-/Luma-Key am HDMI-Eingang (z. B. RØDECaster Video), siehe
`docs/integration/rodecaster-video-integration.md`.

## HelperProcessSession
DeckLink- und Display-Adapter nutzen eine gemeinsame
`HelperProcessSession`. Sie startet den Child-Process, parst stdout zeilenweise
als JSON, haelt die letzten stderr-Zeilen als Ringpuffer und begrenzt den
Ready-Handshake. DeckLink-Helper muessen innerhalb von 12s `{"type":"ready"}`
senden, Display-Helper innerhalb von 8s (Konstanten
`DECKLINK_OUTPUT_HELPER_READY_TIMEOUT_MS` / `DISPLAY_OUTPUT_HELPER_READY_TIMEOUT_MS`
in `apps/bridge/src/services/graphics/output-adapters/output-helper-timeouts.ts`;
Budget-Kette siehe `docs/bridge/architecture/production-timeout-dataflows.md`).
Bei Spawn-, Exit- oder Timeout-Fehlern
enthaelt die configure()-Fehlermeldung die letzten stderr-Zeilen und, falls ein
Helper sie vorher gesendet hat, den `fatal.code`.

stderr wird zeilenweise gepuffert: ein Rest ohne Zeilenende wartet auf den
naechsten Chunk und wird beim Exit bzw. Ende der Pipe geloggt, damit Zeilen
nicht mitten im Text auf zwei Log-Eintraege verteilt werden. Der Log-Level pro
Zeile kommt aus `stderrLineLevel` (DeckLink:
`classifyDeckLinkHelperStderrLine` in `decklink-helper-stderr.ts`):
`Playback stats:` und `Buffered video frame count:` → debug, als
`(tolerated)` markierte Zeilen → info, Zeilen mit Fehlervokabular
(`failed`, `error`, `not found`, `invalid`, `not supported`, `mismatch`,
`stale`, ...) → warn, alles andere → info. Harte Fehler meldet der Helper
zusaetzlich als `fatal`-Event auf stdout; nur dieser Pfad landet auf error.
Ohne `stderrLineLevel` gilt weiterhin der feste `stderrLogLevel`
(Display-Helper: warn).

Nach `ready` werden unerwartete Exits als Adapter-Lifecycle an den
`GraphicsManager` weitergereicht. Ein angeforderter `stop()` unterdrueckt dieses
Recovery-Signal. Helper duerfen additiv `playback_started`, `fatal` und
`helperVersion` senden; alte Helper, die nur `ready` und `metrics` ausgeben,
bleiben kompatibel. Unbekannte JSON-Events werden toleriert. DeckLink `fatal`
enthaelt einen stabilen `code` wie `device_busy`, `framebus_open_failed`,
`start_scheduled_playback_failed`, `playback_stopped` oder
`schedule_frame_failed`; wenn DeckLink ein HRESULT liefert, wird es im Event
mitgegeben.

DeckLink `ready` behaelt seine Semantik und wird nach Output-Setup und
FrameBus-Validierung gesendet. `playback_started` folgt erst nach erfolgreichem
`StartScheduledPlayback`. `--list --with-diagnostics` liefert eine
Diagnose-Huelle mit API-Verfuegbarkeit, DeckLink-API-Version, Helper-Version und
optionalem Fehlertext; plain `--list` bleibt die alte Device-Array-Form.

Der DeckLink-Helper kann einen SDK-Display-Mode per `--display-mode <id>`
erzwingen. Wenn die ID nicht gefunden oder fuer Verbindung/Pixel-Format nicht
unterstuetzt wird, sendet der Helper `warning.display_mode_id_not_found` und
nutzt die bestehende Breite/Hoehe/FPS-Auswahl. Der FrameBus-Reader oeffnet eine
stale Shared-Memory-Region nach 2s ohne `seq`-Fortschritt erneut und zaehlt
verworfene potentielle Torn Reads in `metrics.tornFrames`.

## Meeting-Helper Kamera- und VCam-Lifecycle

Der Meeting-Helper fuehrt Kameraaufnahme, Program-Compositing und den
Raw-Frame-Stream fuer die virtuelle Kamera getrennt von der Bridge UI aus.
`camera.list` exportiert neben `camera_index` einen stabilen `stable_key`
(Windows: MediaFoundation symbolic link). `camera.start` und `camera.select`
akzeptieren diesen `stable_key`; wenn er vorhanden ist, gewinnt er gegen den
Index. Ein zweites `camera.start` fuer dieselbe aufgeloeste Kamera und dieselbe
Helper-Geometrie ist idempotent und antwortet mit `reopened:false`.

Auf Windows behandelt die MediaFoundation-Aufnahme Reader-Fehler,
`MEVideoCaptureDeviceRemoved` und End-of-stream nicht mehr als stilles Ende.
Der Callback emittiert `camera_capture_error` und plant einen Reopen auf der
Capture-Management-Seite. Die Backoff-Stufen sind 500 ms, 1 s, 2 s und danach
5 s; die Versuche laufen unbegrenzt, solange die Kamera laufen soll. Reopen
nutzt wieder dieselbe stabile Device Identity.

Zusaetzlich beobachtet die Programmschleife jede offene Kamera
(`pipeline/camera_stall_watch.h`). Kommt bei laufender Kamera 1,5 s lang kein
neuer Frame (gezaehlt nur, solange die Schleife taktet), setzt sie
`camera_stalled:true` in `state.get` und emittiert einmal `camera_stalled` mit
`age_ms`. Der naechste Kameraframe loescht den Zustand und emittiert
`camera_recovered`; nur die Schleife schreibt diese Flagge. Unter Windows ist
die Wiederherstellung aus diesem Bildstand standardmaessig aus
(`BROADIFY_MEETING_STALL_RECOVERY=1` schaltet sie ein): die Schleife meldet den
Stillstand nur, wie bisher. Unter Windows sieht sie nur die Programmkamera.

Das Event `camera_stalled` traegt `recovery: true|false`; die Bridge verspricht
im Fehlertext nur mit `recovery: true` eine Wiederherstellung.

Unter macOS (ADR-0012) ist die Wiederherstellung an: nach zwei Fenstern ohne
Bild (3 s) ruft die Schleife `recoverCamera`, danach mit Backoff 5/10/20/30 s.
Eine frisch geoeffnete Session (Steuerbefehl oder Reopen) zaehlt die ersten 15 s
nach ihrem Start und bis 8 s nach ihrem ersten Bild nicht (Anlauf-Schonfrist):
eine Kamera darf so lange fuer ihr erstes Bild brauchen und in den ersten
Sekunden Pausen machen. Ein Start, der nicht zurueckkehrt, haelt die Frist
hoechstens 20 s nach dem Oeffnen auf. Ein Reopen-Versuch wartet bis zu 15 s auf das erste
Bild und setzt dabei das geplante Format erneut; die Versuche anderer Kameras
laufen derweil weiter.
Die AVFoundation-Aufnahme oeffnet die betroffene Kamera ueber ihre `uniqueID`
mit denselben Backoff-Stufen wie unter Windows neu, ebenso nach
`AVCaptureSessionRuntimeErrorNotification` (`camera_runtime_error`) und nach
dem Abziehen des Geraets (`camera_disconnected`; `camera_connected` weckt den
wartenden Reopen). PiP- und Standby-Kameras melden sich mit `role:"pip"` bzw.
`role:"standby"` (`pip_camera_stalled`). `camera.open_set` ist additiv, `camera.start`/`camera.select` wechseln warm (die laufende
Programmkamera bleibt bis zum ersten Bild der neuen auf Sendung; jede andere
Programmwahl beendet einen ausstehenden Wechsel, `camera_program_switch_cancelled`, nicht
aber ein `camera.start` der Kamera auf Sendung; der Auto-Director hoert nur Kameras mit
Bild); Details in
`docs/bridge/features/meeting-camera-lifecycle.md`.

## Security‑Hinweise
- Helper‑Binary wird per Pfad‑Check validiert (`X_OK` auf POSIX, `F_OK` auf Windows).
- Keine Shell‑Execution; feste Argumente.
- Frame‑Payloads sind lokal und nicht extern exponiert.
- Display‑Helper nutzt festen Binary-Pfad (Override via `BRIDGE_DISPLAY_HELPER_PATH`) und whitelisted Env‑Variablen.
- Windows-Discovery nutzt denselben festen Helper mit `--list-displays`; die Antwort
  ist größenbegrenzt und wird strikt validiert. Der Output-Start erhält ausschließlich
  den intern registrierten `\\.\DISPLAYn`-Selector.
- Windows-Spawnfehler werden mit `code`, `errno`, `syscall`, sanitisiertem
  Ressourcenpfad, Dateigröße und der festen Argumentliste strukturiert protokolliert.
- `--self-test` bestätigt, dass der Windows-Loader inklusive `SDL2.dll` bis `main()`
  gelangt. Release-Smokes führen ihn aus Build, `win-unpacked`, MSI und NSIS je drei
  Mal aus; `SDL2.dll` und `onnxruntime.dll` werden signiert und explizit verifiziert.
- `key_fill_ndi` hat aktuell keinen nativen Adapterpfad und landet im Stub-Adapter.

## Fehlerbilder
- Helper nicht vorhanden/kein Execute‑Bit → configure() Fehler
- Port‑ID ungültig → parseDecklinkPortId() Fehler
- Helper exit vor Ready oder Ready-Timeout → configure() schlägt fehl, inklusive stderr-Kontext
- Helper exit nach Ready → `output_helper_error` und Output-Supervisor-Recovery
- Display‑Output auf nicht unterstützter Plattform → `Display output is only supported on macOS and Windows`
- Display‑Helper fehlt/nicht ausführbar → configure() Fehler
- `BRIDGE_FRAMEBUS_NAME` fehlt → configure() Fehler

## Relevante Dateien
- `apps/bridge/src/services/graphics/output-adapter.ts`
- `apps/bridge/src/services/graphics/output-adapters/*`
- `apps/bridge/src/modules/decklink/decklink-helper.ts`
- `apps/bridge/native/decklink-helper/src/decklink-helper.cpp`
- `apps/bridge/src/services/graphics/output-adapters/display-output-adapter.ts`
- `apps/bridge/src/modules/display/display-helper.ts`
- `apps/bridge/native/display-helper/src/display-helper.cpp`
