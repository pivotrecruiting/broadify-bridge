# Meeting-Kamera: Lebenszyklus, warmer Wechsel und Wiederherstellung

Stand 2026-12-11 (Branch `fix/camera-stall-slow-start`, ADR-0012). Beschreibt, wie der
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

Die Session der neuen Kamera wird nach den 4 s geschlossen (`kWarmStartFirstFrameTimeout`);
das Programm wechselt danach nicht mehr von selbst. Ein spaeterer Wechsel kommt nur von einem
neuen `camera.start` oder `camera.select`, das die Kamera erneut oeffnet. Die 4 s bleiben
kurz, weil der Befehl den Steuerkanal so lange haelt. Eine offene Standby-Kamera, die noch
kein Bild hat, ist fuer `decideWarmStart` "steht": waehlt man sie, wird sie geschlossen und
neu geoeffnet (`CloseAndOpen`).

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

## Wiederherstellung

Unter macOS fuehren drei Ausloeser in denselben Pfad: ein Reopen-Auftrag je Geraet ueber
seinen stable key, Backoff 0,5 s / 1 s / 2 s / danach 5 s, unbegrenzt solange die Kamera
laufen soll, durch `camera.stop` sofort beendet.

1. `AVCaptureSessionRuntimeErrorNotification` → Event `camera_runtime_error`.
2. `AVCaptureDeviceWasDisconnectedNotification` einer offenen Kamera → Event
   `camera_disconnected`. `AVCaptureDeviceWasConnectedNotification` (`camera_connected`,
   `reopen_pending`) weckt einen wartenden Reopen sofort.
3. Bildstand: die Ueberwachung der Programmschleife ruft `recoverCamera` (naechster
   Abschnitt).

Jeder Versuch schliesst zuerst die tote Session desselben Geraets, oeffnet eine neue,
wartet bis zu 15 s auf das erste Bild (`kCameraReopenFirstFrameTimeout`) und uebernimmt sie
dann; eine Programmkamera folgt dem Programmplatz (`camera_reopen_policy.h`), eine
PiP-Kamera uebernimmt das Programm nie. Die neue Session setzt das geplante Format erneut
(`openStream`: Geraeteformat und Bildrate fuer die Groesse des Auftrags, nach
`startRunning` geprueft). Eine Kamera, die eine andere App in einen anderen Modus
geschaltet hat, laeuft danach wieder in unserem. Eine Kamera kann nach jedem Start ihres
Bildstroms mehrere Sekunden bis zum ersten Bild brauchen. Mit 4 s Wartezeit schloss jeder
Versuch die Session kurz vor dem ersten Bild, und der naechste startete den Strom von
vorn; so kam eine solche Kamera nie zurueck.
Events wie unter Windows: `camera_reopen_scheduled`, `camera_reopen_attempt`,
`camera_reopen_success`, `camera_reopen_failure`. Der Fehler steht bis zum Erfolg oder zum
Stopp sticky in `state.get.camera_last_error` / `camera_last_error_at`. Der Reopen-Worker
schreibt nur diesen Sticky-Fehler, nie `lastError_` (`state.get.last_error`, Fehlerantwort
eines Steuerbefehls); auch `recoverCamera` aus der Programmschleife schreibt ihn nicht. Ein
gescheitertes `camera.start` antwortet so mit dem Fehler seines eigenen Oeffnens, auch wenn
daneben ein Versuch einer anderen Kamera laeuft. Ein Schreiber ausserhalb der Steuerbefehle
bleibt: der Schnitt der automatischen Regie in der Programmschleife ruft `setProgramCamera`,
das `lastError_` bei einer nicht offenen Kamera setzt und bei einem Schnitt leert. Er faellt
mit der automatischen Regie weg (Stufe 9c des Aufraeum-Plans).

### Bildstand-Ueberwachung (`pipeline/camera_stall_watch.h`)

Die Programmschleife fuehrt jede offene Kamera einmal je Takt durch eine eigene
Ueberwachung: Programm-, PiP- und Standby-Kamera, je Geraet. Ob ein neues Bild kam, steht in
`openCameraStatus` (Zeit des neuesten Bilds, dazu die Session mit Kennung und Oeffnungszeit;
nicht im JSON). Backends ohne diese Angabe (Windows, Stub) liefern nur die Programmkamera,
ueber das Bild, das die Schleife liest, und ohne Session.

- Nur ein echtes Bild beendet einen Stillstand. Ein Takt ohne Bild setzt nie zurueck
  (der alte Fehler, Audit MAC-4).
- Gezaehlt wird nur Zeit, in der die Schleife taktet. Zwischen zwei Takten zaehlen
  hoechstens 250 ms. Schlaf oder ein blockierter Bild-Thread sind kein Stillstand.
- Nach 1,5 s ohne Bild: einmal `camera_stalled`, dazu `state.get.camera_stalled` bzw.
  `pip_camera_stalled`. Eine Standby-Kamera meldet `camera_stalled` mit
  `camera_index` und `role: "standby"`, ohne eigenes Statusfeld.
- Nach zwei Fenstern (3 s) ist der Reopen faellig: `camera_stalled` mit
  `event: "reopen"`, dann `recoverCamera`. Der naechste kommt fruehestens 5 s spaeter,
  dann 10, 20 und 30 s, jeweils wieder nach zwei Fenstern. Der Backoff gilt je Kamera,
  solange sie offen ist.
- Liest ein Client die virtuelle Kamera und lieferte die Programmkamera im letzten
  Ratenfenster mindestens 10 Bilder/s, zaehlt ein beginnendes Fenster nicht. Praktisch
  kommt der Reopen dann nach 4,5 statt 3 s.
- Kein Zaehlen, solange fuer die Kamera ein Oeffnen ansteht (`pendingCameraOpens`: ein
  Reopen-Auftrag wartet oder laeuft, ein Steuerbefehl oeffnet sie) und waehrend der
  Aufwach-Schonfrist.
- Anlauf-Schonfrist (`kCameraStallStartupGrace`, 15 s), nur fuer Backends, die ihre
  Sessions melden (macOS, Test-Kamera): Jede neue Session (ein Steuerbefehl oder ein
  Reopen hat die Kamera geoeffnet) wird fuer sich beurteilt. Bis 15 s nach ihrem Oeffnen
  zaehlt kein Takt, vor und nach ihrem ersten Bild. Eine Kamera kann nach dem Start mehrere
  Sekunden bis zum ersten Bild brauchen und in den ersten Sekunden Pausen von einigen
  Sekunden machen. Ein Bildstand oder ein Reopen in dieser Zeit wuerde den Strom neu
  starten, auf den sie gerade wartet. Danach gelten die Regeln oben: Eine Kamera, die nie
  ein Bild lieferte, ist 1,5 s spaeter gemeldet und wird nach zwei Fenstern neu geoeffnet,
  mit dem Backoff, den sie schon hat. Eine Kamera, die laenger lief und dann stehen
  bleibt (eine andere App hat sie umgestellt), ist wie bisher nach 1,5 s gemeldet und
  nach 3 s neu geoeffnet. Eine schon gemeldete Kamera bleibt durch die Schonfrist ihrer
  neuen Session gemeldet, bis ein Bild kommt.
- Die Schleife ist der einzige Schreiber von `camera_stalled` und `pip_camera_stalled`.
  Kein Steuerbefehl loescht sie mehr. Das naechste Bild der Kamera (`camera_recovered`)
  oder "keine Kamera laeuft" loescht sie. Ein `camera.start` auf die stehende
  Programmkamera bleibt der Neustart durch den Nutzer; die Flagge bleibt, bis ein Bild
  kommt. Eine Kamera, die ein Steuerbefehl vor weniger als 1,5 s geoeffnet hat, beurteilt
  `camera.start` noch nicht: ein zweites `camera.start` direkt nach dem Neustart antwortet
  idempotent und oeffnet nicht noch einmal. Ein `camera.open_set`, das die laufende
  Programmkamera unveraendert laesst (additiv), zaehlt nicht als Oeffnen: ein `camera.start`
  der stehenden Programmkamera direkt danach startet sie neu.
- Waehrend der Wiederherstellung haelt die Schleife das letzte Bild. Die Kamera bleibt
  `camera_running`, die Kamera-Ebene verschwindet nicht
  (`continuity.ticks_without_camera_layer` bleibt 0), nur
  `continuity.program_camera.current_ms` waechst.

Schalter: `--stall-recovery 0|1`, von der Bridge aus `BROADIFY_MEETING_STALL_RECOVERY`
gesetzt. Standard: an unter macOS, aus unter Windows. Aus heisst: der Stillstand wird
gemeldet, aber nie neu geoeffnet. Unter Windows ist das das bisherige Verhalten; das
Windows-Backend wird erst nach einer Messung am Geraet umgebaut. Das Event
`camera_stalled` traegt `recovery: true|false`. Die Bridge verspricht im Fehlertext nur
dann eine Wiederherstellung, wenn eine folgt ("Camera stopped delivering frames;
attempting automatic recovery."). Mit `recovery: false` lautet er "Camera stopped
delivering frames; restart the camera if it does not come back."; der Code bleibt
`camera_stalled`. Ein aelterer Helper ohne das Feld behaelt den alten Text.

### Reopen-Auftraege und Steuerbefehle (macOS, `capture/camera_reopen_policy.h`)

- Hoechstens ein Auftrag je Geraet.
- `camera.start` und `camera.select` (`start`) halten nur ihr Geraet: dessen Auftrag
  beginnt keinen Versuch mehr, ein laufender Versuch dieses Geraets wird abgewartet. Ein
  Versuch einer anderen Kamera laeuft weiter und haelt den Befehl nicht auf.
- Ein Kamerasatz (`camera.open_set`) und ein Neuplanen in anderer Groesse (`reopen`:
  `keyer.configure`, `camera.rotation.set`, `camera.start` mit `recapture`) halten alle
  Geraete und warten jeden laufenden Versuch ab. Das Neuplanen liest die offenen Kameras
  erst danach; eine eben zurueckgeholte Kamera bleibt so im Satz.
- So bekommt ein Geraet nie eine zweite Session neben einem Reopen. Das Warten dauert
  hoechstens einen Versuch (Start der Session plus bis zu 15 s auf das erste Bild).
- Ein Versuch wartet bis zu 15 s auf das erste Bild; erst dann gilt er als gescheitert und
  schliesst seine Session. Der naechste Versuch startet also nie einen Strom neu, der noch
  anlaeuft.
- Uebernimmt ein Steuerbefehl eine Session fuer das Geraet, endet dessen Auftrag. Ein
  Kamerasatz beendet die Auftraege der angeschlossenen Geraete, die er nicht anfordert.
  Ein abgezogenes Geraet behaelt seinen Auftrag, denn kein Satz kann es benennen. Ein
  Neuplanen beendet keinen Auftrag. Jeder Auftrag, der bleibt, oeffnet in der Groesse des
  letzten Satzes oder Neuplanens (z. B. 1080p, sobald Keying an ist); das Format waehlt der
  Versuch beim Oeffnen.
- Ein gescheiterter Versuch hinterlaesst immer den Auftrag mit dem naechsten Backoff. Die
  Kamera bleibt laufend gemeldet, ihr letztes Bild bleibt im Programm.
- Hat die Kamera seit dem Auftrag wieder ein Bild geliefert, endet der Auftrag ohne
  Versuch. Eine frische Session wird nie von einer Wiederherstellung geschlossen.
- `recoverCamera` der Programmkamera legt auch dann einen Auftrag an, wenn ihre Session
  fehlt (gescheiterter Versuch oder Wechsel). Ein Laufzeitfehler einer nie uebernommenen
  Session (gescheiterter warmer Wechsel) legt keinen an.

Unter Windows bleibt `recoverCamera` auf dem bestehenden `reopen()` der
Capture-Verwaltung; dieser Pfad ist unveraendert, und mit dem Standard-Schalter ruft die
Schleife ihn nicht.

### Aufwachen und Entsperren

Der Electron-Haken (`powerMonitor` `resume` und `unlock-screen`) sendet
`POST /meeting/camera/wake` (nur lokal), die Bridge ruft `camera.wake`. Der Helper oeffnet
und plant nichts neu. Er setzt nur eine Schonfrist von 3 s, in der die Ueberwachung nicht
zaehlt. Eine Kamera, die das System selbst fortsetzt, bleibt unberuehrt. Eine, die tot
bleibt, meldet die Ueberwachung nach 4,5 s und oeffnet sie nach 6 s neu, gerechnet ab dem
Aufwachen. `camera.reopen` und `/meeting/camera/reopen` gibt es nicht mehr; der Haken war
ihr einziger Aufrufer.

Unter Windows oeffnet das Entsperren damit die Programmkamera nicht mehr neu. Eine Kamera,
die nach dem Aufwachen still tot bleibt, steht dort, bis der Nutzer sie neu startet oder
der Reader einen Fehler meldet (Wiederherstellung aus, siehe Schalter).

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
Breite), gemeldetes Format, Listenreihenfolge (Umsortieren, Abziehen, Anstecken),
langsamer Anlauf (erstes Bild jeder Session erst nach `firstFrameDelay`, danach eine
Pause von `startupGap`). Sie zaehlt Aufrufe und geoeffnete/geschlossene Sessions je
Kamera und meldet je Session Kennung, Oeffnungszeit, Bildzahl und Bildalter. Ein warmer
Wechsel lehnt eine Kamera ab, deren erstes Bild spaeter kommt, als er wartet (4 s), und
schliesst ihre Session, ohne die Wartezeit abzusitzen.

Nicht nachgebildet: Wiederoeffnen im Hintergrund mit Backoff und Warten auf das erste
Bild (`recoverCamera` oeffnet sofort neu und uebernimmt die Session vor ihrem ersten
Bild) und damit die Auftragsregeln von `camera_reopen_policy.h` (die prueft der
reine Test `camera_reopen_policy_test`), noch startende Sessions (`pending`), das
20-s-Limit, Mikrofone und jede Media-Foundation-Regel (Windows schliesst heute bei jedem
Start alle Kameras). Der Code in `camera_avfoundation.mm` und
`camera_mediafoundation.cpp` laeuft in keinem Test; die CI kompiliert ihn nur.

`frame_pipeline_loop_test` faehrt die echte Programmschleife (`runFramePipeline`) auf
einem Thread mit der Test-Kamera, der Stub-Bildschirmquelle und dem Stub-Recorder,
gesteuert ueber `handleRpc`, ohne Port und ohne Geraet, CPU-Compositor, etwa 25 s.
Die Sessions der Test-Kamera gelten dort als vor einer Minute geoeffnet, damit die
Anlauf-Schonfrist die Pruefungen nach einem Haenger nicht aufhaelt; nur die Pruefung des
langsamen Anlaufs schaltet das ab.
Geprueft: Programmbild nach `open_set` und nach einem Schnitt, die Speicher-Regel ohne
Leser, ein Formatwechsel der Programmkamera mitten im Strom (andere Bildgroesse, das
Programm zeigt die neuen Bilder), die Bildstand-Wiederherstellung (Programm- und
PiP-Kamera genau einmal nach 3 s und wieder nach 5 s, in der Groesse und Bildrate des
Satzes, eine Standby-Kamera erst nach dem Ende ihres anstehenden Oeffnens, das letzte Bild
bleibt), ein langsamer Anlauf (erstes Bild nach 5 s, dann 3,5 s Pause: kein Bildstand,
kein Reopen, die Kamera kommt von selbst auf Sendung), die ausgeschaltete
Wiederherstellung samt `recovery: false` im Event, die Aufwach-Schonfrist, ein
`camera.start`, das die Flagge einer
stehenden Kamera nicht loescht, und die Kontinuitaets-Zaehler von `state.get`
(Bildalter ueber Haenger, Neuoeffnen und Schnitt, Takte ohne Kamerabild, keine Takte
waehrend eines blockierenden `camera.stop`; siehe `meeting-status-contract.md`).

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
| MAC-V6, CTRL-V2, S-MULTI-4 | Wiederholtes `open_set` nach einem Schnitt schneidet zur ersten Kamera zurueck | `control_server_test` | echter Code (Steuerserver, `camera_set_plan.h`) |
| CTRL-10, MAC-V3 | Gescheitertes `open_set` schliesst die laufende Kamera bzw. meldet sie als aus | `control_server_test` | "als aus gemeldet": echter Code (Steuerserver); Schliessen bzw. Behalten der laufenden Kamera: Nachbildung |
| CTRL-12, MAC-2 | Nach Umsortieren der Liste trifft ein Schnitt per stable key die andere Kamera | `control_server_test` | Schluessel auf den neuen Index: echter Code (Steuerserver); Session unter dem alten Index: Nachbildung |
| S-KEYER-2, S-KEYER-5, CTRL-5 | `keyer.configure` und `camera.rotation.set` oeffnen die Kamera neu | `control_server_test` | echter Code (Steuerserver, `camera_warm_switch.h`, `camera_set_plan.h`) |

Behoben und umgedreht in `fix/camera-stall-recovery`: die haengende Kamera wird
wiederhergestellt (MAC-4, WIN-V1, CTRL-3, PIPE-1, OUT-V1, S-MULTI-8;
`frame_pipeline_stall_test`, `frame_pipeline_loop_test`), und Aufwachen oder Entsperren
oeffnet nichts mehr neu (CTRL-V1, MGR-2, MAC-V4, CTRL-4; `control_server_test`).
Behoben in `fix/camera-stall-slow-start`: eine Kamera, die nach dem Start Sekunden bis zum
ersten Bild braucht, wird nicht mehr als haengend gemeldet und neu geoeffnet
(`frame_pipeline_stall_test`, `frame_pipeline_loop_test`); der Reopen wartet 15 s auf das
erste Bild (nur gebaut, nicht am Geraet geprueft).

Welche Zaehler sich je Ausloeser aendern duerfen und wie weit das heute stimmt, fuehrt
`meeting-continuity-contract.md`; dort stehen auch die Messung am Geraet (Messskript,
Kamera-Labor `--camera-lab`).

## Grenzen

- Der warme Wechsel und die parallele Session-Startzeit wurden in diesem Stand nicht am
  Geraet gemessen (kein Helper-Start in der Entwicklungsumgebung); Pruefung am MacBook
  mit interner und externer USB-Kamera steht aus.
- Ein Reopen unter verschobenem Index laesst `pip_camera_index` auf dem alten Index; die
  Web-App setzt PiP dann neu (wie unter Windows).
- Bildstand-Wiederherstellung, Aufwach-Schonfrist und die Auftragsregeln im
  macOS-Backend wurden nicht am Geraet geprueft. In ctest laufen die echte
  Programmschleife mit der Test-Kamera und die reinen Regeln; `camera_avfoundation.mm`
  wird nur gebaut. Dazu gehoert, dass `reopen` die Regel "Neuplanen" waehlt
  (`CameraSetCall::Replan`) und dass der Fehler eines Oeffnens beim eigenen Aufruf bleibt.
- Ein Kamerasatz oder ein Neuplanen wartet einen laufenden Reopen-Versuch jeder Kamera
  ab, `camera.start` und `camera.select` nur einen Versuch derselben Kamera. Ein Versuch
  dauert bis zu 20 s (`startRunning`) plus bis zu 15 s auf das erste Bild. So lange steht
  der Steuerkanal (auch `state.get`), und der Befehl kann sein Zeitlimit von 20 s
  ueberschreiten. Mit der laengeren Wartezeit des Reopens wird das wahrscheinlicher: ein
  `camera.start` derselben Kamera, das einen Versuch abwartet, der nie ein Bild bekommt,
  und danach selbst 4 s auf ein erstes Bild wartet, kommt auf gut 20 s.
- Die Anlauf-Schonfrist verzoegert auch einen echten Haenger in den ersten 15 s nach dem
  Oeffnen: eine Kamera, die kurz nach dem Oeffnen stehen bleibt, wird erst nach der Frist
  gemeldet (16,5 s) und neu geoeffnet (18 s). Windows meldet keine Sessions; dort gilt
  keine Schonfrist, das Verhalten ist unveraendert.
- Der warme Wechsel (`camera.start`, `camera.select` neben einer laufenden Programmkamera)
  wartet weiter 4 s und schliesst danach die neue Session. Eine Kamera, die laenger fuer
  ihr erstes Bild braucht, kommt auf diesem Weg nicht auf Sendung; jedes erneute Waehlen
  startet ihren Strom von vorn. `camera.open_set` wartet nicht auf das erste Bild: die
  Kamera bleibt offen, laeuft unter der Schonfrist an und ist danach per `camera.start`
  sofort waehlbar (`SwitchPointer`). Den warmen Wechsel so zu aendern, dass er nach der
  Wartezeit offen bleibt und beim ersten Bild wechselt, ist ein eigener Schritt mit
  Geraetetest.
- Jedes Oeffnen unter macOS startet den Bildstrom mehr als einmal: `startRunning` setzt das
  Geraet auf seinen Standard, danach setzt `verifyAppliedCaptureFormat` das gewaehlte Format
  erneut (`reapplied: true` in `camera_format_selected`). Bei einer langsam anlaufenden
  Kamera kostet jeder dieser Neustarts Sekunden. Das zu aendern betrifft den Oeffnungspfad
  und braucht einen Geraetetest; es ist nicht Teil dieses Stands.
- Ein abgezogenes Geraet behaelt seinen Auftrag auch, wenn ein Kamerasatz es nicht mehr
  anfordert: steckt man es wieder ein, kommt es als Standby-Kamera zurueck (wie vor
  diesem Stand).
