# Meeting-Kamera: Lebenszyklus, warmer Wechsel und Wiederherstellung

Stand 2026-12-09 (Branch `feature/camera-warm-switch`, ADR-0012). Beschreibt, wie der
Meeting-Helper Kameras oeffnet, zwischen ihnen wechselt und sie nach einem Ausfall
zurueckholt. Die Windows-Aufnahme (MediaFoundation) ist in
`docs/bridge/subsystems/output-helper.md` beschrieben und hier unveraendert.

## Begriffe

- **Programmkamera**: die Kamera, deren Bild `copyLatestFrame` liefert (`active_camera_index`,
  `active_camera_stable_key`).
- **Offene Kamera**: eine Kamera mit laufender Capture-Session (`activeCameraSet()`,
  `cameras_open`). Die Programmkamera ist immer offen; weitere offene Kameras sind
  PiP- oder warme Standby-Kameras.
- **Stable key**: unter macOS die `uniqueID` des AVFoundation-Geraets, unter Windows der
  MediaFoundation-Symbolic-Link. Indizes verschieben sich beim Umstecken; der Schluessel nicht.

## Additiver Kamerasatz (`camera.open_set`, macOS)

`startSet` stoppt nicht mehr alle Kameras, um den Satz neu zu oeffnen. Der Planer
(`camera_set_plan.h`, Unit-Test `camera_set_plan_test`) teilt die Anforderung auf:

| Zustand der offenen Session | Ergebnis |
|---|---|
| gleiches Geraet, gleiche angeforderte Groesse/Bildrate | `keep` – bleibt unberuehrt, kein Bildstand |
| nicht offen | `open` – wird neben den laufenden Kameras geoeffnet |
| gleiche Position, aber andere Groesse oder anderes Geraet | `reopen` – erst schliessen, dann oeffnen (ein Geraet darf nicht zweimal mit verschiedenen Formaten laufen) |
| offen, nicht mehr angefordert | `close` – wird geschlossen, sobald die neuen Sessions laufen |

Die neuen Sessions starten parallel (`dispatch_group` um `startRunning`); der Aufruf dauert
so lange wie die langsamste Kamera (Obergrenze 20 s, danach Event
`camera_session_start_timeout` je Kamera, die noch startet). Programmkamera nach dem Satz: die erste angeforderte
Kamera, wenn sie offen ist, sonst die bisherige, sonst die erste offene. PiP einschalten
(`open_set [A, B]` bei laufender A, dann `pip_set B`) laesst A durchlaufen.

## Warmer Programmwechsel (`camera.start`, `camera.select`, macOS)

`camera_warm_switch.h` (Unit-Test `camera_warm_switch_test`) entscheidet pro Ziel:

| Lage | Aktion |
|---|---|
| keine Kamera laeuft | `OpenFresh` – normales Oeffnen |
| Ziel offen, gleiche Groesse, liefert Bilder (juengstes Bild < 2 s) | `SwitchPointer` – nur der Programmzeiger wandert, kein Geraetezugriff |
| Ziel nicht offen | `OpenAndSwap` – neben der laufenden Programmkamera oeffnen; der Zeiger wandert mit dem ersten Bild (Wartezeit hoechstens 4 s) |
| Ziel ist die Programmkamera selbst und steht (keine Bilder) oder hat eine andere Groesse | `CloseAndOpen` – schliessen und neu oeffnen |

Schlaegt der warme Wechsel fehl (kein Bild innerhalb von 4 s, Geraet nicht zu oeffnen),
bleibt die bisherige Programmkamera auf Sendung; die Antwort ist `camera_start_failed`
(bzw. `camera_select_failed`) mit dem Grund, der Helper meldet
`camera_first_frame_timeout`, die Bridge gibt einen Fehler-Event aus, und `state.get`
behaelt `camera_running: true` mit dem alten `active_camera_index`. Andere offene Kameras
bleiben als warme Standbys offen; `camera.stop` schliesst alle.

### `camera.select` (ADR-0012)

- Keine Kamera laeuft: merkt die Programmkamera fuer den naechsten `camera.start`;
  Antwort `{ ok, camera_index, selection_source: "native_helper", opened: false }`.
- Eine Kamera laeuft: zeigt die gewaehlte Kamera sofort. Ist sie nicht offen, wird sie
  wie bei `camera.start` warm geoeffnet (`opened: true`). Der Programmzeiger zeigt nie auf
  eine Kamera ohne Session; ein folgendes `camera.start` derselben Kamera ist idempotent
  (`reopened: false`).

## Mikrofon nur fuer den Auto-Director

Das gepaarte Kameramikrofon wird nur angehaengt, solange `camera.auto_director`
`enabled: true` ist (auch nachtraeglich an laufende Sessions), und beim Ausschalten wieder
geloest. Die Mikrofon-Freigabe blockiert das Oeffnen nie: bei `not_determined` wird der
Dialog asynchron angefordert (`microphone_permission_completed`), die Kamera oeffnet ohne
Mikrofon, `state.get.microphone_permission_status` ist `prompt_requested`. Bei `denied`
oder `restricted` antwortet `camera.auto_director { enabled: true }` mit
`auto_director_microphone_denied`; der Director laeuft dann nicht.

## Wiederherstellung (macOS)

Drei Ausloeser fuehren in denselben Pfad (Reopen derselben Kamera ueber ihren stable key,
Backoff 0,5 s / 1 s / 2 s / danach 5 s, unbegrenzt solange die Kamera laufen soll, durch
`camera.stop` sofort abgebrochen):

1. `AVCaptureSessionRuntimeErrorNotification` → Event `camera_runtime_error`.
2. `AVCaptureDeviceWasDisconnectedNotification` einer offenen Kamera → Event
   `camera_disconnected`. `AVCaptureDeviceWasConnectedNotification` (`camera_connected`,
   `reopen_pending`) weckt einen wartenden Reopen sofort.
3. Bildstand: die Programmschleife (`isCameraFrameStalled`, 1,5-s-Fenster, zweites Fenster
   loest aus, `shouldReopenStalledCamera`) ruft `recoverCamera` fuer die Programmkamera;
   die PiP-Kamera hat unter macOS ihren eigenen Watchdog (`camera_stalled` mit
   `role: "pip"`, `state.get.pip_camera_stalled`, `camera_recovered` mit `role: "pip"`).
   **Heute greift das nicht** (Audit MAC-4): die Schleife fragt das Tor bei jedem
   Takt, jeder Takt ohne neues Fenster setzt den Zaehler zurueck, das zweite Fenster
   wird nie erreicht. Es kommt nur `camera_stalled`, kein `recoverCamera`, auch nicht
   fuer die PiP-Kamera. Festgehalten in `frame_pipeline_stall_test` und
   `frame_pipeline_loop_test` (Abschnitt "Test-Kamera").

Jeder Versuch schliesst zuerst die tote Session desselben Geraets, oeffnet eine neue,
wartet auf das erste Bild und uebernimmt sie dann; eine Programmkamera folgt dem
Programmplatz (`camera_reopen_policy.h`), eine PiP-Kamera uebernimmt das Programm nie.
Events wie unter Windows: `camera_reopen_scheduled`, `camera_reopen_attempt`,
`camera_reopen_success`, `camera_reopen_failure`. Der Fehler steht bis zum Erfolg oder zum
Stopp sticky in `state.get.camera_last_error` / `camera_last_error_at`.

Unter Windows bleibt `recoverCamera` auf dem bestehenden `reopen()` der
Capture-Verwaltung; der Pfad ist dort unveraendert.

## Events erreichen die Bridge auch unter macOS

Unter macOS startet die Bridge den Helper ueber `/usr/bin/open`; sein stdout ist nicht
verbunden. Der Helper haelt deshalb einen Ring seiner letzten 64 Event-Zeilen
(`helper_common/helper_event_log.h`). `state.get` nimmt `events_after_seq` an und liefert
`helper_events: { seq, events: [{ seq, line }] }`; die Bridge fragt in jedem Status-Poll
(2 s) nur die noch nicht gesehenen Zeilen ab und fuehrt sie durch denselben Pfad wie
stdout-Zeilen – nur wenn stdout nicht verbunden ist, damit Windows/Dev-Starts nichts
doppelt sehen. So erzwingen `camera_runtime_error`, `camera_disconnected`, Bildstaende und
Reopen-Ergebnisse auch unter macOS einen Status-Push und (je Episode einmal) einen
`meeting_error`.

## Felder in `state.get` (additiv)

```jsonc
{
  "active_camera_stable_key": "0x1420000046d0825", // string|null: Geraete-ID der Programmkamera
  "cameras_open": [                                 // jede offene (und noch nicht uebernommene) Session
    { "camera_index": 0, "stable_key": "…", "frames": 1842, "last_frame_age_ms": 31, "pending": false }
  ],
  "pip_camera_stalled": false,
  "microphone_permission_status": "not_determined", // authorized|denied|restricted|not_determined|prompt_requested|unsupported
  "helper_events": { "seq": 12, "events": [ { "seq": 12, "line": { "type": "camera_reopen_success", "camera_index": 1 } } ] }
}
```

Windows meldet `cameras_open: []` und `microphone_permission_status: "unsupported"`,
`active_camera_stable_key` ist dort `null`, bis das Backend es liefert.

## Replay nach einem Helper-Absturz

Die Bridge spielt die letzten Kamera-Aufrufe in fester Reihenfolge ein (`cameraOpenSet`,
`cameraStart`, `cameraSelect`, `cameraProgramSelect`, `cameraPipSet`, `cameraAutoDirector`).
Ein neuer Aufruf macht aeltere Programm-Entscheidungen ungueltig
(`RESTORABLE_CAMERA_METHODS_CLEARED_BY`): `cameraStart` loescht `cameraSelect` und
`cameraProgramSelect`; `cameraOpenSet` loescht zusaetzlich `cameraStart`; `cameraSelect` und
`cameraProgramSelect` ersetzen einander; `camera.stop` loescht alles.

## Test-Kamera (ctest und `--synthetic-cameras`)

Eine einzige skriptbare `CameraSource` ohne Geraet: `capture/camera_synthetic.h`.
ctest nutzt sie (`control_server_test`, `program_stream_rpc_test`,
`frame_pipeline_loop_test`, eigener Test `camera_synthetic_test`); der Helper nimmt
sie mit `--synthetic-cameras` (siehe `docs/bridge/dev/meeting-helper-dev-setup.md`).

Sie folgt den macOS-Regeln ueber dieselben reinen Planer: Sessions unter dem Index,
unter dem sie geoeffnet wurden; additiver Satz (`planCameraSet`); warmer Wechsel
(`decideWarmStart`); `reopen()` als Satz in der neuen Groesse; ein gescheiterter Satz
schliesst die Kameras, die er loslassen soll. Skriptbar je Kamera: Bilder ja/nein
(Haenger), langsames Oeffnen, Fehlschlag beim Oeffnen (immer oder nur bei einer
Breite), gemeldetes Format, Listenreihenfolge (Umsortieren, Abziehen, Anstecken).
Sie zaehlt Aufrufe und geoeffnete/geschlossene Sessions je Kamera und meldet je
Session Bildzahl und Bildalter.

Nicht nachgebildet: Wiederoeffnen im Hintergrund mit Backoff (`recoverCamera` oeffnet
sofort neu), noch startende Sessions (`pending`), das 20-s-Limit, Mikrofone und jede
Media-Foundation-Regel (Windows schliesst heute bei jedem Start alle Kameras). Der
Code in `camera_avfoundation.mm` und `camera_mediafoundation.cpp` laeuft in keinem
Test; die CI kompiliert ihn nur.

`frame_pipeline_loop_test` faehrt die echte Programmschleife (`runFramePipeline`) auf
einem Thread mit der Test-Kamera, der Stub-Bildschirmquelle und dem Stub-Recorder,
gesteuert ueber `handleRpc`, ohne Port und ohne Geraet, CPU-Compositor, etwa 5 s.
Geprueft: Programmbild nach `open_set` und nach einem Schnitt, die Speicher-Regel ohne
Leser, ein Formatwechsel der Programmkamera mitten im Strom (andere Bildgroesse, das
Programm zeigt die neuen Bilder), der Haenger von Programm- und PiP-Kamera und die
Kontinuitaets-Zaehler von `state.get` (Bildalter ueber Haenger, Neuoeffnen und Schnitt,
Takte ohne Kamerabild, keine Takte waehrend eines blockierenden `camera.stop`; siehe
`meeting-status-contract.md`).

### Festgehaltene Fehler (heutiges Verhalten)

Diese Tests pruefen das heutige, falsche Verhalten ausdruecklich. Das Fix-Paket dreht
den jeweiligen Test um.

Spalte "Beleg": "echter Code" heisst, der Test faehrt den Produkt-Code (Planer,
Steuerserver, Programmschleife). "Nachbildung" heisst, der Test prueft die Nachbildung
von `camera_avfoundation.mm` in der Test-Kamera, nicht das Backend selbst. Ein Fix im
Backend muss dann `camera_synthetic.cpp` im selben PR mitziehen, sonst bleibt der Test
gruen.

| Befund | Heute | Test | Beleg |
|---|---|---|---|
| MAC-4, WIN-V1, CTRL-3, PIPE-1, OUT-V1, S-MULTI-8 | Haengende Kamera wird nie neu geoeffnet (25/30/50/60 Bilder/s; Programm- und PiP-Kamera, PiP nur macOS) | `frame_pipeline_stall_test`, `frame_pipeline_loop_test` | echter Code (Tor `shouldReopenStalledCamera`, Programmschleife) |
| MAC-V6, CTRL-V2, S-MULTI-4 | Wiederholtes `open_set` nach einem Schnitt schneidet zur ersten Kamera zurueck | `control_server_test` | echter Code (Steuerserver, `camera_set_plan.h`) |
| CTRL-10, MAC-V3 | Gescheitertes `open_set` schliesst die laufende Kamera bzw. meldet sie als aus | `control_server_test` | "als aus gemeldet": echter Code (Steuerserver); Schliessen bzw. Behalten der laufenden Kamera: Nachbildung |
| CTRL-12, MAC-2 | Nach Umsortieren der Liste trifft ein Schnitt per stable key die andere Kamera | `control_server_test` | Schluessel auf den neuen Index: echter Code (Steuerserver); Session unter dem alten Index: Nachbildung |
| S-KEYER-2, S-KEYER-5, CTRL-5 | `keyer.configure` und `camera.rotation.set` oeffnen die Kamera neu | `control_server_test` | echter Code (Steuerserver, `camera_warm_switch.h`, `camera_set_plan.h`) |
| CTRL-V1, MGR-2, MAC-V4, CTRL-4 | `camera.reopen` erreicht das Backend trotz frischer Bilder und oeffnet bei geaendertem Plan neu | `control_server_test` | echter Code (Steuerserver, `camera_set_plan.h`) |

## Grenzen

- Der warme Wechsel und die parallele Session-Startzeit wurden in diesem Stand nicht am
  Geraet gemessen (kein Helper-Start in der Entwicklungsumgebung); Pruefung am MacBook
  mit interner und externer USB-Kamera steht aus.
- Ein Reopen unter verschobenem Index laesst `pip_camera_index` auf dem alten Index; die
  Web-App setzt PiP dann neu (wie unter Windows).
