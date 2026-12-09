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

## Grenzen

- Der warme Wechsel und die parallele Session-Startzeit wurden in diesem Stand nicht am
  Geraet gemessen (kein Helper-Start in der Entwicklungsumgebung); Pruefung am MacBook
  mit interner und externer USB-Kamera steht aus.
- Ein Reopen unter verschobenem Index laesst `pip_camera_index` auf dem alten Index; die
  Web-App setzt PiP dann neu (wie unter Windows).
