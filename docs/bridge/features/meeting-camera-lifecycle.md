# Meeting-Kamera: Lebenszyklus, warmer Wechsel und Wiederherstellung

Stand: 2026-12-31 (gegen Code geprueft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586); Inhalt
bis 2026-12-14 (ADR-0012). Beschreibt, wie der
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

## Kameras nach Geraet, nicht nach Listenplatz (Paket 3b, macOS)

Regel R6 des Aufraeum-Plans: eine Kamera heisst ueberall nach ihrem Geraet (stable key).
Der Listenindex wird angenommen und gemeldet, aber nichts haengt mehr an ihm.

- **Im Helper.** Die gemeinsame Kamera-Logik (`CameraSetController`) und die Test-Kamera
  halten Sitzungen, Programmkamera, ausstehenden Wechsel und die Uebernahme eines Reopens
  nach Geraete-ID. Den Listenindex einer Kamera leiten sie aus der zuletzt gelesenen
  Geraeteliste ab; er wird bei jedem Lesen der Liste nachgezogen. Eine abgezogene Kamera
  behaelt den Index, den sie zuletzt hatte; kein Index benennt sie mehr.
- **Am Eingang.** Der Steuerserver loest jeden Kamera-Befehl einmal zu einer Referenz auf
  (`CameraRef`: stable key und der Index, der mitreist) und reicht nur sie weiter. Mit
  stable key zaehlt das Geraet; ein Schluessel, der nicht gelistet ist, wird abgelehnt und
  nie durch die Kamera am mitgeschickten Index ersetzt. Ohne Schluessel meint der Index die
  Kamera an dieser Stelle der zuletzt gelesenen Liste; das Backend loest ihn dort einmal zum
  Geraet auf.
- **Antworten und Status (additiv).** `camera.start`, `camera.select` und
  `camera.program_select` antworten zusaetzlich mit `stable_key`, `camera.open_set` mit
  `program_stable_key` und `camera_stable_keys` (je angefragtem Eintrag das Geraet, `""` fuer
  einen Eintrag ohne gelistete Kamera), `camera.pip_set` mit `pip_stable_key` und `pip_open`.
  `state.get` meldet `pip_camera_stable_key`; `active_camera_index`, `pip_camera_index` und
  `cameras_open[].camera_index` sind die Indizes der zuletzt gelesenen Liste.
- **Bild-in-Bild.** `camera.pip_set` nimmt `stable_key`; der Index bleibt erlaubt (`-1` ohne
  Schluessel schaltet aus) und meint die offene Kamera an dieser Stelle. Gehalten wird das
  Geraet: nach einem Umsortieren zeigt der Einsatz dieselbe Kamera. `pip_open` sagt, ob die
  Kamera offen ist; gezeichnet wird der Einsatz nur, solange sie es ist (das letzte Bild
  einer Kamera, die ein Satz geschlossen hat, steht nicht mehr im Bild; eine Kamera, die ein
  Reopen gerade zurueckholt, behaelt es).
- **Drehung und Plan-Grund** einer Kamera liest die Programmschleife nach stable key.
- **Windows und der Stub** sind unveraendert: die neuen Aufrufe von `CameraSource` gehen dort
  ueber den Index, die Sitzungen liegen weiter nach Listenplatz. Die Bridge meldet
  `capabilities.meeting.camera_keys` deshalb nur unter macOS.

Belegt in ctest mit umsortierter Liste der Test-Kamera und des Sitzungs-Backends ohne
Geraet: `control_server_test`, `camera_set_controller_test`, `camera_synthetic_test`,
`frame_pipeline_loop_test`. Am Geraet nicht gesehen.

## Additiver Kamerasatz (`camera.open_set`, macOS)

`startSet` stoppt nicht mehr alle Kameras, um den Satz neu zu oeffnen. Der Planer
(`camera_set_plan.h`, Unit-Test `camera_set_plan_test`) teilt die Anforderung auf:

| Zustand der offenen Session | Ergebnis |
|---|---|
| gleiches Geraet, gleiche angeforderte Groesse/Bildrate | `keep` – bleibt unberuehrt, kein Bildstand |
| nicht offen | `open` – wird neben den laufenden Kameras geoeffnet |
| gleiches Geraet, andere Groesse oder Bildrate | `reopen` – erst schliessen, dann oeffnen (ein Geraet darf nicht zweimal mit verschiedenen Formaten laufen) |
| offen, nicht mehr angefordert | `close` – wird geschlossen, sobald der Satz steht |

Der Planer rechnet nach Geraete-ID. Die Reihenfolge der Anfrage und die Reihenfolge der
Geraeteliste spielen keine Rolle: derselbe Satz in anderer Reihenfolge plant nichts.

Die neuen Sessions starten parallel (`dispatch_group` um `startRunning`); der Aufruf dauert
so lange wie die langsamste Kamera (Obergrenze 20 s, danach Event
`camera_session_start_timeout` je Kamera, die noch startet). PiP einschalten
(`open_set [A, B]` bei laufender A, dann `pip_set B`) laesst A durchlaufen.

Der Satz bestimmt, welche Kameras offen sind, nicht, welche auf Sendung ist (seit Paket 3b):

- **Das Programm bleibt.** Solange die Kamera auf Sendung im Satz offen bleibt, bleibt sie
  das Programm, egal an welcher Stelle der Anfrage sie steht. Derselbe Satz noch einmal
  (Neuladen, zweites Geraet, Wiedereinspielen) schneidet nicht mehr zur ersten Kamera zurueck.
  Nur wenn keine Kamera lief oder der Satz die Kamera auf Sendung nicht mehr enthaelt,
  uebernimmt die erste angefragte Kamera, die laeuft.
- **Erst das Bild, dann der Wechsel.** Enthaelt der Satz die Kamera auf Sendung nicht mehr,
  bleibt sie auf Sendung, bis ihre Nachfolgerin ihr erstes Bild geliefert hat, hoechstens die
  Wartezeit des warmen Wechsels (4 s); erst danach wechselt das Programm und die alte Kamera
  wird geschlossen. Liefert die Nachfolgerin in dieser Zeit nichts, gilt der Satz trotzdem.
- **Ein Fehlschlag aendert nichts.** Oeffnet keine angefragte Kamera, scheitert der Befehl
  (`camera_start_failed` mit Grund) und schliesst nichts: die laufenden Kameras behalten
  Sitzung und Programm, `camera_running` bleibt `true`, die Reopen-Auftraege bleiben. Oeffnet
  ein Teil, steht der Satz mit diesem Teil, und der Fehler der anderen steht in `last_error`.
  Ausnahme wie bisher: eine Kamera, die der Befehl selbst fuer eine andere Groesse geschlossen
  hat, ist zu, wenn sie danach nicht oeffnet.

Offen: eine neue Standby-Kamera des Satzes zaehlt sofort als offen (`frames: 0`), und ein
`camera.program_select` auf sie vor ihrem ersten Bild bewegt den Zeiger sofort (Audit MAC-9);
das loest Paket 3d (Oeffnen blockiert nichts).

## Warmer Programmwechsel (`camera.start`, `camera.select`, macOS)

`camera_warm_switch.h` (Unit-Test `camera_warm_switch_test`) entscheidet pro Ziel:

| Lage | Aktion |
|---|---|
| keine Kamera laeuft | `OpenFresh` – normales Oeffnen |
| Ziel offen, gleiche Groesse, liefert Bilder (juengstes Bild < 2 s) | `SwitchPointer` – nur der Programmzeiger wandert, kein Geraetezugriff |
| Ziel nicht offen | `OpenAndSwap` – neben der laufenden Programmkamera oeffnen; der Zeiger wandert mit dem ersten Bild |
| Ziel ist eine offene Standby-Kamera in gleicher Groesse, die noch anlaeuft (Anlauf-Schonfrist, noch kein Bild oder eine Pause ihrer ersten Sekunden) | `SwitchOnFrame` – die Session bleibt; der Zeiger wandert mit ihrem naechsten Bild |
| Ziel ist offen und steht nach seiner Schonfrist, oder hat eine andere Groesse | `CloseAndOpen` – schliessen und neu oeffnen (eine Standby-Kamera uebernimmt dann wie bei `OpenAndSwap` mit dem ersten Bild, die Programmkamera selbst sofort) |

Der Befehl wartet hoechstens 4 s auf das Bild, das den Zeiger bewegt
(`kWarmStartFirstFrameTimeout`); so lange haelt er den Steuerkanal, ausser er laeuft als
Auftrag (Abschnitt "Kamera-Oeffnen blockiert nichts"). Kommt es in dieser
Zeit, antwortet er wie bisher. Kommt es nicht, bleibt die neue Session als offene
Standby-Kamera bestehen und der Wechsel steht aus: der Bild-Handler bewegt den Zeiger mit
dem naechsten Bild dieser Session bis zur Frist des Wechsels (`warmSwitchDeadline`): das
Ende ihrer Anlauf-Schonfrist (`camera_startup_grace.h`, 15 s ab ihrem Start, mindestens
8 s nach ihrem ersten Bild), aber nie vor dem Ende der 4 s des Befehls. Ein Bild in diesen
4 s bewegt den Zeiger also immer, auch bei einer Standby-Kamera, die in den letzten
Sekunden ihrer Schonfrist gewaehlt wird.
Die Antwort ist dann `ok` mit `switch_pending: true`; `camera_index` und
`state.get.active_camera_index` zeigen weiter die bisherige Kamera, die auf Sendung
bleibt. Events: `camera_program_switch_pending`, dann `camera_program_switched`
(`reason: "first_frame"`) oder, wenn der Wechsel aufgegeben wird,
`camera_first_frame_timeout` (die Bridge gibt dazu einen Fehler-Event aus). Aufgegeben
wird er, sobald seine Frist ohne Bild verstrichen ist (`warmSwitchExpired`; unter macOS
beim naechsten Lesen, spaetestens im naechsten Takt der Programmschleife), wenn das Bild
erst danach kommt oder wenn die Session vorher endet (ein Reopen nach der Schonfrist). Das
Programm bleibt dann, die Kamera bleibt offen. Ein
erneutes `camera.select` oder `camera.start` dieser Kamera oeffnet nichts und antwortet
wieder mit `switch_pending: true`, solange der Wechsel aussteht; danach oeffnet es sie neu.
Jede andere ausdrueckliche Programmwahl beendet einen ausstehenden Wechsel:
`camera.select` einer anderen Kamera, auch der Kamera auf Sendung (sie oeffnet nichts, der
Steuerserver ruft `cancelPendingProgramSwitch`), ein `camera.start`, das eine Kamera
oeffnet oder neu startet, `camera.program_select`, ein Schnitt des Auto-Directors,
`camera.open_set`, Neuplanen und `camera.stop`. Event: `camera_program_switch_cancelled`
mit dem `camera_index` der Kamera, auf die der Wechsel wartete; das Programm bleibt, wo die
Wahl es hinsetzt, und ein spaeteres Bild dieser Kamera bewegt es nicht mehr. Auch ein
`camera.start` der Kamera auf Sendung, das nichts oeffnet, beendet ihn: Die Web-App waehlt
Kameras mit `camera.start`, also ist das der Weg zurueck. Abbrechen ist die sichere Richtung
(das Programm bleibt). Die Web-App sendet in ihren Verbindungsablaeufen kein `camera.start`,
solange eine Kamera laeuft (seit 2026-12-11); ein aelterer Web-Stand kann einen ausstehenden
Wechsel so abbrechen, dann waehlt der Bediener die Kamera erneut. Beendet ein Schnitt des
Auto-Directors den Wechsel, waehrend der Befehl noch auf das Bild wartet, antwortet der
Befehl sofort `ok` (die neue Kamera ist offen, `camera_index` nennt die Kamera auf
Sendung), ohne Fehler und ohne bleibenden Fehler.

Bis der Wechsel vollzogen ist, bleiben Erfassungsplan und Oeffnungszeit der Kamera auf
Sendung die des Programms (Reopen-Groesse, Drehung, `recapture` richten sich danach).
Der Plan der neuen Kamera wartet daneben (`MeetingState::pendingProgramCameraPlan`); die
Programmschleife macht ihn zum Programmplan, sobald die Kamera das Programm hat, und
verwirft ihn, sobald der Wechsel anders endet. Hat ein Schnitt des Auto-Directors das
Programm, wenn der Befehl zurueckkehrt, bleibt der Plan der Kamera auf Sendung, und kein
Plan wartet. `keyer.configure` mit `enabled: true` prueft beide Plaene: wartet der
Wechsel auf eine Kamera mit 4K-Plan, plant es den Satz in 1080p neu wie bei einer
4K-Programmkamera. Das Neuplanen beendet den Wechsel (wie jedes Neuplanen); die Kamera auf
Sendung bleibt, und keine Kamera kommt mit Keying in 4K auf Sendung (ADR-0010).

Zeigt der Programmzeiger schon auf die Kamera, deren Session fehlt (ihr Reopen konnte sie
nicht oeffnen), ist `camera.start` dieser Kamera kein Wechsel: die neue Session hat das
Programm sofort, ohne `switch_pending`.

Fehlt das Geraet oder laesst es sich nicht oeffnen, bleibt die bisherige Programmkamera
auf Sendung; die Antwort ist `camera_start_failed` (bzw. `camera_select_failed`) mit dem
Grund, und `state.get` behaelt `camera_running: true` mit dem alten
`active_camera_index`. Andere offene Kameras bleiben als warme Standbys offen;
`camera.stop` schliesst alle.

Ob eine stehende Programmkamera neu geoeffnet wird, entscheidet der Steuerserver
(`camera.start`, siehe Bildstand-Ueberwachung); `decideWarmStart` schont nur
Standby-Kameras.

### `camera.select` (ADR-0012)

- Keine Kamera laeuft: merkt die Programmkamera fuer den naechsten `camera.start`;
  Antwort `{ ok, camera_index, selection_source: "native_helper", opened: false }`.
- Eine Kamera laeuft: zeigt die gewaehlte Kamera sofort. Ist sie nicht offen, wird sie
  wie bei `camera.start` warm geoeffnet (`opened: true`, bei ausstehendem Wechsel dazu
  `switch_pending: true`). Der Programmzeiger zeigt nie auf eine Kamera ohne Session; ein
  folgendes `camera.start` derselben Kamera ist idempotent (`reopened: false`).
- Die Bridge wartet bis zu 11 s auf die Antwort (`MEETING_HELPER_RPC_TIMEOUTS_MS`), knapp
  unter dem Relay-Limit von 12 s des schnellen Befehls `meeting_camera_select`.

## Kamera-Oeffnen blockiert nichts (Paket 3d, macOS)

Regel R9 des Aufraeum-Plans. Der Steuerkanal des Helpers ist ein Thread, der eine
Verbindung nach der anderen bedient. Bisher lief ein Kamera-Oeffnen (Geraet oeffnen, Strom
starten, bis zu 4 s auf das erste Bild warten) in diesem Thread, und alles andere wartete:
Status, Schnitt, Bild-in-Bild, Zuschauer-Angebote. In der Bridge wartete es noch einmal,
weil alle Helper-Aufrufe durch eine Warteschlange gehen.

**Im Helper.** `camera.start`, `camera.select` und `camera.open_set` mit
`open_async: true` laufen als Auftrag (`capture/camera_open_jobs.{h,cpp}`,
`CameraOpenJobs`), wenn das Backend neben seinen Steuerbefehlen oeffnen kann
(`CameraSource::opensBesideControl`: macOS und die Test-Kamera). Der Befehl antwortet
sofort:

```jsonc
{ "ok": true, "open_pending": true, "open_job": 3, "state": "queued", "stable_key": "…", "camera_index": 1 }
```

Ein Worker fuehrt die Auftraege in der Reihenfolge aus, in der sie kamen, mit demselben
Code wie der Befehl im Steuer-Thread. Das Oeffnen selbst ist unveraendert: die neue Kamera
oeffnet neben der Kamera auf Sendung und uebernimmt mit ihrem ersten Bild (warmer Wechsel).
Den Stand liefert `camera.open.status` (`{ "open_job": 3 }`) und `camera_opens` in
`state.get`, fuer ausstehende Auftraege und die der letzten 10 s:

| `state` | Bedeutung |
|---|---|
| `queued` | wartet hinter einem anderen Oeffnen |
| `running` | die Kamera oeffnet (`run_ms` zaehlt) |
| `done` | fertig; `result` ist das Ergebnis, mit dem der Befehl sonst antwortet |
| `failed` | fertig; `error: { code, message }` ist der Fehler des Befehls |
| `replaced` | ein neuerer Auftrag fuer dieselbe Kamera hat ihn ersetzt (`replaced_by`) |

Ohne `open_async`, und auf einem Backend, das im Steuer-Thread oeffnet (Windows, Stub),
antwortet der Befehl wie bisher am Ende. Die Antwort sagt selbst, was sie ist.

**Ein Auftrag je Kamera.** Auftraege desselben Befehls fuer dieselbe Kamera (stable key,
sonst Index; der Kamerasatz als Ganzes) ersetzen einander. Ein wartender faellt weg. Einer,
der schon oeffnet, laesst sich nicht zuruecknehmen: er gilt sofort als ersetzt, sein
Ergebnis wird nicht gemeldet, und der neue laeuft, wenn sein Aufruf zurueck ist, und findet
vor, was der alte hinterlassen hat (meist die offene Kamera, also kein zweites Oeffnen).
Wer auf den ersetzten wartet, folgt `replaced_by`.

**Der letzte Schnitt gilt.** Weil ein Schnitt nicht mehr hinter dem Oeffnen wartet, kann er
jetzt vor dessen Ende kommen. Das Backend zaehlt die Programmwahlen, die nichts oeffnen
(`programChoiceCount`: Schnitt auf eine offene Kamera, auch der des Auto-Directors, und die
Wahl einer offenen Kamera). Ein Start merkt sich den Zaehler von dem Moment, in dem er
angefragt wurde (`startCameraDeviceAsOf`). Kam danach ein Schnitt, auch waehrend der
Auftrag noch wartete, nimmt die geoeffnete Kamera das Programm nicht: sie ist offen
(Standby), der Befehl antwortet mit Erfolg, und das Event
`camera_program_switch_cancelled` (Grund `program_choice`) sagt es. Ein Kamerasatz liest
die Programmkamera erst, wenn er steht: ein Schnitt neben seinem Oeffnen bleibt.

**`camera.stop`** wartet nicht. Wartende Auftraege enden mit ihrem Fehlercode und "The
camera was stopped before it delivered a frame."; das laufende Oeffnen bricht das Backend
ab (derselbe Text). Oeffnet ein Aufruf doch noch eine Kamera, nachdem der Stopp kam,
schliesst der Auftrag sie selbst wieder.

**Was im Steuer-Thread bleibt.** Ein Befehl ohne `open_async`, Keying an und eine Drehung
koennen selbst Kameras neu oeffnen. Sie nehmen dieselbe Sperre wie ein Auftrag
(`CameraOpenJobs::exclusive`) und warten deshalb auf ein laufendes Oeffnen, wie bisher.
Solange einer von ihnen wartet, antwortet auch der Status nicht. Das Neuoeffnen bei Keying
und Drehung faellt mit Paket 3a weg.

**In der Bridge.** `MeetingHelperClient` sendet die drei Befehle mit `open_async` und liest
den Auftrag, bis er fertig ist (`openCameras`): alle 25 bis 250 ms `camera.open.status`.
Dazwischen ist die Warteschlange frei. `meeting_camera_start`, `meeting_camera_select` und
`meeting_camera_open_set` antworten der Web-App erst am Ende, mit demselben Ergebnis und
denselben Fehlern. Die Zeitlimits bleiben (20 s, 11 s, 25 s) und zaehlen ab dem Moment, in
dem der Helper den Auftrag beginnt (vorher: ab dem Moment, in dem der Aufruf an der Reihe
war); danach `timeout` mit demselben Text. Ein Helper, der wegfaellt, ergibt
`connection_closed` wie bei einem Aufruf, der auf seine Antwort wartet. Ein Schnitt oder
Bild-in-Bild auf genau die Kamera, die gerade oeffnet, wartet in der Bridge auf dieses
Oeffnen (wie bisher, als alles in einer Schlange stand); auf jede andere Kamera geht er
sofort hinaus. Beginnt ein Auftrag, publiziert die Bridge den Status
(`camera_open_pending`). Die Bridge meldet `capabilities.meeting.camera_opens` (macOS).

**Die Reihenfolge der Befehle bleibt** (`MeetingHelperClient.cameraCallInOrder`). Ein Befehl
darf an einem laufenden Oeffnen vorbei: diese Reihenfolge regelt der Helper selbst (der
letzte Schnitt gilt). Er darf nicht an einem Befehl vorbei, der vor ihm verlangt wurde und
in der Bridge noch auf ein Oeffnen wartet, sonst kaeme der aeltere Befehl spaeter beim
Helper an und gewaenne. Zwei Reihenfolgen, die einander nicht aufhalten, weil der Helper
Programm und Bild-in-Bild getrennt fuehrt:

| Reihenfolge | Befehle | Beispiel |
| --- | --- | --- |
| Programm | `camera.program_select`, `camera.start`, `camera.select`, `camera.open_set`, `camera.stop` | B oeffnet; Schnitt auf B (wartet), dann Schnitt auf A: A geht nach dem Schnitt auf B hinaus und bleibt auf Sendung. Ein Start oder Satz, der nach dem wartenden Schnitt verlangt wurde, geht ebenfalls erst danach hinaus |
| Bild-in-Bild | `camera.pip_set` | B oeffnet; Bild-in-Bild auf B (wartet), dann Bild-in-Bild aus: aus geht danach hinaus, Bild-in-Bild bleibt aus |

Wartet nichts, geht jeder Befehl sofort hinaus: ein Schnitt auf eine andere offene Kamera
waehrend eines Oeffnens wartet also nur dann, wenn vor ihm ein Schnitt auf die oeffnende
Kamera verlangt wurde. `meeting_camera_stop` geht immer sofort an den Helper und beendet
das Oeffnen. Warten dabei noch Befehle der Programm-Reihenfolge, gehen sie danach hinaus
(ein Schnitt auf die nicht mehr offene Kamera scheitert, ein Start wuerde wieder oeffnen);
deshalb folgt ihnen ein zweites `camera.stop`, und dessen Antwort ist die Antwort des
Befehls.

**Grenzen.**
- Ueber den Relay laufen alle `meeting_camera_*`-Befehle in der Bridge in einer Spur
  (`meeting.camera`, `relay-command-policy.ts`, `relay-client.ts`). Ein Schnitt aus der
  Web-App wartet dort weiter hinter einem laufenden Kamerastart; der Relay hat dafuer
  eigene Warte-Budgets. Diese Spur zu teilen ist eine Aenderung der Befehls-Policy (Plan,
  Stufe 8) und nicht Teil dieses Pakets. Nicht mehr hinter einem Oeffnen warten: der Status
  (auch der regelmaessige der Bridge), Zuschauer-Angebote und Stream-Deck-Tasten.
- Die Auftraege laufen nacheinander. Ein Oeffnen wartet hinter einem anderen, wie bisher.
- Der Fehlertext eines gescheiterten Oeffnens ist der letzte Fehler des Backends. Ein
  Aufruf im Steuer-Thread kann ihn in dem Augenblick zwischen Fehlschlag und Lesen leeren;
  der Auftrag meldet dann "The camera could not be opened." mit dem richtigen Code.
- Nichts davon wurde am Geraet gesehen.

## Mikrofon nur fuer den Auto-Director

Das gepaarte Kameramikrofon wird nur angehaengt, solange `camera.auto_director`
`enabled: true` ist (auch nachtraeglich an laufende Sessions), und beim Ausschalten wieder
geloest. Der Director hoert die Programmkamera immer, jede andere offene Kamera erst, wenn
sie ein Bild geliefert hat und kein ausstehender Wechsel auf sie wartet
(`cameraHeardByAutoDirector`). Ihr Mikrofon laeuft ab dem Oeffnen, ihr Bild kann Sekunden
brauchen; ein Schnitt davor liesse das letzte Bild der Kamera davor auf Sendung. Die Mikrofon-Freigabe blockiert das Oeffnen nie: bei `not_determined` wird der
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
wartet bis zu 15 s ab ihrem Start auf das erste Bild (`kCameraReopenFirstFrameTimeout`) und
uebernimmt sie dann unter ihrem Geraet: sie ersetzt hoechstens eine Sitzung desselben
Geraets, nie die einer anderen Kamera, die ihren neuen Listenindex vorher hatte. Die
Programmkamera ist danach wieder das Programm (der Zeiger nennt das Geraet), eine
PiP-Kamera uebernimmt das Programm nie. Die neue Session setzt das geplante Format erneut
(`openStream`: Geraeteformat und Bildrate fuer die Groesse des Auftrags, nach
`startRunning` geprueft). Eine Kamera, die eine andere App in einen anderen Modus
geschaltet hat, laeuft danach wieder in unserem. Eine Kamera kann nach jedem Start ihres
Bildstroms mehrere Sekunden bis zum ersten Bild brauchen. Mit 4 s Wartezeit schloss jeder
Versuch die Session kurz vor dem ersten Bild, und der naechste startete den Strom von
vorn; so kam eine solche Kamera nie zurueck. Waehrend ein Versuch auf sein erstes Bild
wartet, laufen die Auftraege anderer Kameras weiter (ein Versuch je Geraet, siehe unten).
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
`openCameraStatus` (Zeit des neuesten Bilds, dazu die Session mit Kennung und Startzeit;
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
- Anlauf-Schonfrist (`capture/camera_startup_grace.h`), nur fuer Backends, die ihre
  Sessions melden (macOS, Test-Kamera): Jede neue Session (ein Steuerbefehl oder ein
  Reopen hat die Kamera geoeffnet) wird fuer sich beurteilt. Kein Takt zaehlt bis 15 s nach
  ihrem Start (`kCameraStartupGrace`) und mindestens bis 8 s nach ihrem ersten Bild
  (`kCameraFirstFrameGrace`). Der Start ist der Moment, ab dem der Strom im geplanten
  Format laeuft: unter macOS, wenn `startRunning` und das erneute Setzen des Formats
  zurueckgekehrt sind (beides kann den Strom neu starten), nicht das Oeffnen davor. Eine
  Session, deren Start noch laeuft, meldet die Lesezeit als Start, aber hoechstens bis
  20 s nach ihrem Oeffnen (`kCameraSessionStartBudget`, `cameraStartupGraceStart`); ein
  Start, der spaeter oder nie zurueckkehrt, zaehlt ab dort. Eine Session, deren Start nie
  zurueckkehrt, ist so spaetestens 35 s nach dem Oeffnen nicht mehr in der Schonfrist
  (gemeldet nach etwa 36,5 s, neu geoeffnet nach etwa 38 s), und `camera.start` startet
  sie wieder neu. Eine Kamera kann nach
  dem Start mehrere Sekunden bis zum ersten Bild brauchen und in den ersten Sekunden Pausen
  von einigen Sekunden machen. Ein Bildstand oder ein Reopen in dieser Zeit wuerde den
  Strom neu starten, auf den sie gerade wartet; ein spaetes erstes Bild behaelt so auch die
  Pausen danach. Danach gelten die Regeln oben: Eine Kamera, die nie
  ein Bild lieferte, ist 1,5 s spaeter gemeldet und wird nach zwei Fenstern neu geoeffnet,
  mit dem Backoff, den sie schon hat. Eine Kamera, die laenger lief und dann stehen
  bleibt (eine andere App hat sie umgestellt), ist wie bisher nach 1,5 s gemeldet und
  nach 3 s neu geoeffnet. Eine schon gemeldete Kamera bleibt durch die Schonfrist ihrer
  neuen Session gemeldet, bis ein Bild kommt.
- Die Schleife ist der einzige Schreiber von `camera_stalled` und `pip_camera_stalled`.
  Kein Steuerbefehl loescht sie mehr. Das naechste Bild der Kamera (`camera_recovered`)
  oder "keine Kamera laeuft" loescht sie. Ein `camera.start` auf die stehende
  Programmkamera bleibt der Neustart durch den Nutzer; die Flagge bleibt, bis ein Bild
  kommt. Eine Session, die noch anlaeuft, startet `camera.start` nicht neu: weder in den
  ersten 1,5 s nach dem Oeffnen durch einen Steuerbefehl (bevor die Schleife die neue
  Session sieht) noch, solange die Schleife ihre Anlauf-Schonfrist meldet
  (`MeetingState::programCameraStarting`, auch fuer eine Session aus einem Reopen). Ein
  zweites `camera.start` direkt nach dem Neustart antwortet idempotent und oeffnet nicht
  noch einmal. Unter Windows gibt es keine Schonfrist; dort gilt nur die 1,5-s-Regel. Ein `camera.open_set`, das die laufende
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
- Hoechstens ein Versuch je Geraet; Versuche verschiedener Geraete laufen nebeneinander.
  Der Worker oeffnet eine Session nach der anderen. Eine Session, die auf ihr erstes Bild
  wartet, tut das neben den anderen Auftraegen: der Worker wacht beim ersten Bild, bei
  ihrer Frist oder beim naechsten faelligen Auftrag auf. Eine Kamera, die nicht liefert,
  haelt so den Reopen einer anderen (auch der Programmkamera) nicht auf.
- `camera.start` und `camera.select` (`start`) halten nur ihr Geraet: dessen Auftrag
  beginnt keinen Versuch mehr, ein laufender Versuch dieses Geraets wird abgewartet. Ein
  Versuch einer anderen Kamera laeuft weiter und haelt den Befehl nicht auf. Nur das Ende
  des Versuchs des eigenen Geraets kann sich verzoegern, solange der eine Worker gerade
  eine andere Kamera oeffnet (siehe Grenzen).
- Ein Kamerasatz (`camera.open_set`) und ein Neuplanen in anderer Groesse (`reopen`:
  `keyer.configure`, `camera.rotation.set`, `camera.start` mit `recapture`) halten alle
  Geraete und warten jeden laufenden Versuch ab, auch einen, der auf sein erstes Bild
  wartet. Das Neuplanen liest die offenen Kameras erst danach; eine eben zurueckgeholte
  Kamera bleibt so im Satz.
- So bekommt ein Geraet nie eine zweite Session neben einem Reopen. Das Warten dauert
  hoechstens einen Versuch (Start der Session plus bis zu 15 s auf das erste Bild).
- Ein Versuch wartet bis zu 15 s ab dem Start seiner Session auf das erste Bild; erst dann
  gilt er als gescheitert und schliesst seine Session. Der naechste Versuch startet also
  nie einen Strom neu, der noch anlaeuft.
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
  "camera_opens": [                                 // Kamera-Oeffnen als Auftraege (seit Paket 3d): ausstehende und die der letzten 10 s
    { "job": 3, "method": "camera.start", "state": "running", "age_ms": 412, "run_ms": 398, "stable_key": "…", "camera_index": 1 }
  ],
  "pip_camera_stalled": false,
  "pip_camera_stable_key": null,                    // string|null: Geraete-ID der PiP-Kamera (seit Paket 3b)
  "microphone_permission_status": "not_determined", // authorized|denied|restricted|not_determined|prompt_requested|unsupported
  "helper_events": { "seq": 12, "events": [ { "seq": 12, "line": { "type": "camera_reopen_success", "camera_index": 1 } } ] }
}
```

Windows meldet `cameras_open: []`, `camera_opens: []` und `microphone_permission_status: "unsupported"`,
`active_camera_stable_key` ist dort `null`, bis das Backend es liefert.
`pip_camera_stable_key` nennt dort nur den Schluessel, mit dem `camera.pip_set` gerufen
wurde. Unter macOS sind `active_camera_index`, `pip_camera_index` und
`cameras_open[].camera_index` die Indizes der zuletzt gelesenen Geraeteliste.

## Replay nach einem Helper-Absturz

Die Bridge spielt die letzten Kamera-Aufrufe in fester Reihenfolge ein (`cameraOpenSet`,
`cameraStart`, `cameraSelect`, `cameraProgramSelect`, `cameraPipSet`, `cameraAutoDirector`).
Ein neuer Aufruf macht aeltere Programm-Entscheidungen ungueltig
(`RESTORABLE_CAMERA_METHODS_CLEARED_BY`): `cameraStart` loescht `cameraSelect` und
`cameraProgramSelect`; `cameraOpenSet` loescht zusaetzlich `cameraStart`; `cameraSelect` und
`cameraProgramSelect` ersetzen einander; `camera.stop` loescht alles.

Gemerkt wird in der Reihenfolge, in der die Befehle verlangt wurden, nicht in der, in der
sie antworten (`nextCameraCallOrder`, seit Paket 3d). Ein Start antwortet erst, wenn seine
Kamera offen ist; ein Schnitt, der waehrenddessen kam, hat dann laengst geantwortet, und
der Helper hat ihn behalten (der letzte Schnitt gilt, die geoeffnete Kamera ist Standby).
Jeder Kamera-Befehl nimmt deshalb seinen Platz, bevor sein Aufruf an den Helper-Client
geht, und wird mit diesem Platz gemerkt: er loescht nur, was vor ihm verlangt wurde, und
wird selbst nicht gemerkt, wenn ein Stopp, ein Befehl derselben Art oder ein Befehl, der ihn
ungueltig macht, nach ihm verlangt und schon gemerkt wurde. Beispiel: A und C offen, A auf
Sendung; Start von B, waehrenddessen Schnitt auf C. Gemerkt sind Satz, Start B und Schnitt
C; das Wiedereinspielen oeffnet B und endet auf C. Ein Start, dessen Antwort die Bridge
erst nach einem spaeter verlangten Stopp liest, wird nicht gemerkt.

Die Programmkamera aus der Antwort eines Satzes (`program_stable_key`, siehe unten) ist die
Kamera, die auf Sendung war, als der Satz stand: der Helper liest sie in diesem Moment, also
nach jedem Schnitt, der ihn neben dem Satz erreicht hat. Sie wird nicht mit einem neuen Platz
gemerkt (`noteCameraSetProgram`): sie bekommt den Platz ihres Satzes, oder, wenn neben dem
Satz geschnitten wurde, den Platz dieses Schnitts, den sie ersetzt.

| Befehl, waehrend der Satz oeffnet | Was der Helper tut | Was gemerkt ist |
| --- | --- | --- |
| Schnitt auf eine offene Kamera, die nicht im Satz ist | schneidet sofort; der Satz schliesst diese Kamera danach | der Schnitt hat vor dem Satz geantwortet: die Programmkamera des Satzes ersetzt ihn und uebernimmt seinen Platz |
| Schnitt auf eine Kamera des Satzes | bekommt ihn erst, wenn der Satz steht (er wartet in der Bridge), und schneidet dann | der Schnitt antwortet nach dem Satz und ersetzt dessen Programmkamera |
| Start oder Wahl einer weiteren Kamera | fuehrt ihn als naechsten Auftrag nach dem Satz aus; ein Start nimmt das Programm nur, wenn seit seiner Anfrage nicht geschnitten wurde | Start oder Wahl antworten nach dem Satz. Wurde nach ihrer Anfrage nicht geschnitten, loeschen sie die Programmkamera des Satzes (sie hat den aelteren Platz). Wurde danach neben dem Satz geschnitten, hat die Programmkamera den Platz dieses Schnitts und bleibt: die gestartete Kamera ist Standby |

Beispiele, A auf Sendung, der Satz [A, C] oeffnet:
- Schnitt auf C waehrenddessen. Der Satz steht mit A, dann schneidet der Helper auf C.
  Gemerkt sind der Satz und der Schnitt auf C; das Wiedereinspielen endet auf C.
- Start von D waehrenddessen. Der Satz steht mit A, dann oeffnet D und geht auf Sendung.
  Gemerkt sind der Satz und der Start von D; das Wiedereinspielen endet auf D.
- Start von B, danach Schnitt auf die offene Kamera D, die nicht im Satz ist. Der Satz
  schliesst D und steht mit A; B oeffnet als Standby, weil nach seiner Anfrage geschnitten
  wurde. Gemerkt sind der Satz, der Start von B und A als Programmkamera; das
  Wiedereinspielen oeffnet B und endet auf A.

Nicht gemerkt wird die Programmkamera, wenn ihr Satz nicht (mehr) der gemerkte ist (ein
Stopp oder ein neuerer Satz wurde nach ihm verlangt) oder wenn ein Start oder eine Wahl mit
einem spaeteren Platz schon gemerkt ist (zwei Auftraege, zwei Statusabfragen: die Antwort
des zweiten kann vor der des Satzes gelesen werden).

Offen bleibt ein Fenster von hoechstens einer Statusabfrage (250 ms): ein Schnitt, der den
Helper erreicht, nachdem der Satz stand und bevor die Bridge das gelesen hat, antwortet vor
dem Satz und wird von dessen Programmkamera ersetzt, obwohl er der neuere ist. Die Antwort
des Satzes sagt nicht, wie viele Schnitte der Helper bis dahin gesehen hat.

Seit Paket 3b nennt der gemerkte Aufruf das Geraet (`meeting-camera-keys.ts`): kam ein
Befehl nur mit Index (aeltere Web-App, Stream-Deck-Taste), merkt sich die Bridge ihn mit dem
stable key, den der Helper geantwortet hat; der Index reist mit. Nach `cameraOpenSet` merkt
sie sich zusaetzlich die Programmkamera aus der Antwort (`program_stable_key`) als
`cameraProgramSelect`: der Satz bewegt das Programm nicht mehr, ein neuer Helper beginnt aber
auf der ersten Kamera des Satzes, also schneidet das Wiedereinspielen danach auf die Kamera,
die auf Sendung war. Nennt der Helper kein Geraet (aelterer Helper, Windows), bleibt der
gemerkte Aufruf, wie er gesendet wurde.

## Gemeinsame Kamera-Logik (`CameraSetController`)

Seit Paket 3c des Aufraeum-Plans liegt die Kamera-Logik des macOS-Backends in einer Klasse
ohne Plattform-Code: `capture/camera_set_controller.{h,cpp}`. Sie haelt den offenen Satz
und den Programmzeiger nach Geraete-ID (seit Paket 3b; der Listenindex wird aus der zuletzt
gelesenen Liste abgeleitet), den warmen Wechsel samt ausstehendem
Wechsel, den additiven Satz, das Neuplanen, `stop`, die Bild-Buchhaltung (erstes Bild,
Zaehler, Bildspeicher), die Reopen-Auftraege mit ihrem Arbeiter, das Warten auf das erste
Bild und die Uebernahme einer wiedergeoeffneten Sitzung, dazu Fehlertexte und Status. Die
reinen Regeln bleiben, wo sie waren (`camera_set_plan.h`, `camera_warm_switch.h`,
`camera_reopen_policy.h`, `camera_startup_grace.h`); die Klasse fuehrt sie aus.

Mit Geraeten spricht sie nur ueber `CameraSessionBackend`: Zugriff pruefen, Geraete listen,
Sitzung oeffnen, binden (ab dann tragen Start, Bilder und Pegel der Sitzung ihr Token),
starten, schliessen. Das Backend meldet zurueck: Sitzung laeuft (`noteSessionStarted`), Bild
(`takeFrameBuffer`, `publishFrame`), Pegel, Laufzeitfehler (`scheduleReopen`), Geraet weg
oder wieder da. Ein Backend entscheidet nichts ueber Satz, Programm, Wechsel oder Reopen.

`camera_avfoundation.mm` ist dieses Backend fuer macOS und reicht jeden `CameraSource`-Aufruf
an die Klasse weiter. Es behaelt Berechtigung, Geraetesuche, Capture-Session, Format,
Bildumwandlung, Mikrofon-Kopplung und Systemmeldungen. Das Verhalten ist unveraendert
gewollt; am Geraet gesehen wurde der Umbau nicht.

`camera_set_controller_test` faehrt die Klasse in ctest ueber ein Sitzungs-Backend ohne
Geraet, das mit den Geraeten der Test-Kamera (`SyntheticCameraDevice`) geskriptet ist und
Bilder in Echtzeit liefert: Satz (behalten, dazu, weg, andere Groesse), ein gescheitertes
Oeffnen aendert nichts Laufendes, warmer Wechsel (erstes Bild, ausstehend, Abbruch),
Abschluss eines Reopens (auch unter verschobenem Index und nach Abziehen), ein Auftrag je
Geraet, ein neuerer Befehl fuer dasselbe Geraet beendet den aelteren Auftrag, ein Befehl
wartet einen laufenden Versuch seines Geraets ab, dazu Kameras nach Geraet (Schnitt, Bild
einer Kamera, Satz und Reopen bleiben nach dem Umsortieren der Liste beim selben Geraet; eine
Kamera, die unter dem frueheren Index einer anderen zurueckkommt, schliesst diese nicht) und
der Satz ohne die Kamera auf Sendung (sie bleibt bis zum ersten Bild der Nachfolgerin). Dieselben Aufrufe laufen dort auch auf der
Test-Kamera; Ergebnis, Satz, Programmkamera, Fehlertexte und Sitzungen muessen gleich sein.

Die Test-Kamera bleibt eine eigene Nachbildung: ihre Tests fahren eine Uhr von Hand, die
Klasse wartet in Echtzeit. Das Windows-Backend (`camera_mediafoundation.cpp`) faehrt die
Klasse noch nicht; das ist Windows-Paket 1. Der Test der Klasse wird auf jeder Plattform
gebaut, auf Windows aber bisher nie kompiliert oder ausgefuehrt.

## Test-Kamera (ctest und `--synthetic-cameras`)

Eine einzige skriptbare `CameraSource` ohne Geraet: `capture/camera_synthetic.h`.
ctest nutzt sie (`control_server_test`, `program_stream_rpc_test`,
`frame_pipeline_loop_test`, eigener Test `camera_synthetic_test`); der Helper nimmt
sie mit `--synthetic-cameras` (siehe `docs/bridge/dev/meeting-helper-dev-setup.md`).

Sie folgt den macOS-Regeln ueber dieselben reinen Planer: Sessions, Programmkamera und
ausstehender Wechsel nach Geraet (stable key), der Listenindex aus der zuletzt gelesenen
Liste; additiver Satz (`planCameraSet`, `resolveProgramAfterSet`: das Programm bleibt bei
einer Kamera, die offen bleibt); warmer Wechsel (`decideWarmStart`); `reopen()` als Satz in
der neuen Groesse; ein Satz, von dem keine angefragte Kamera oeffnet, schliesst nichts. Das
Warten eines Satzes ohne die Kamera auf Sendung auf das erste Bild der Nachfolgerin bildet
sie nicht nach (das Programm wechselt sofort). Wie das macOS-Backend oeffnet sie neben den
Steuerbefehlen (`opensBesideControl`): ein langsames Oeffnen wartet in Echtzeit ohne ihre
Sperre, ein Stopp daneben beendet es, und der letzte Schnitt gilt (`programChoiceCount`,
`startCameraDeviceAsOf`). Skriptbar je Kamera: Bilder ja/nein
(Haenger), langsames Oeffnen, Fehlschlag beim Oeffnen (immer oder nur bei einer
Breite), gemeldetes Format, Listenreihenfolge (Umsortieren, Abziehen, Anstecken),
langsamer Anlauf (erstes Bild jeder Session erst nach `firstFrameDelay`, danach eine
Pause von `startupGap`). Sie zaehlt Aufrufe und geoeffnete/geschlossene Sessions je
Kamera und meldet je Session Kennung, Startzeit (ihr Strom laeuft ab dem Oeffnen),
Bildzahl und Bildalter. Den warmen Wechsel bildet sie ohne die Wartezeit nach: eine Kamera,
deren erstes Bild innerhalb von 4 s kommt, uebernimmt sofort; eine spaetere bleibt offen,
und der Wechsel steht aus, bis ihr erstes Bild bis zur Frist des Wechsels kommt (geprueft,
sobald die Kamera gelesen wird; nach der Frist endet er). Ebenso eine offene
Standby-Kamera, die noch anlaeuft. Jede
ausdrueckliche Programmwahl beendet den ausstehenden Wechsel wie unter macOS. Je Kamera
ist ein Mikrofonpegel skriptbar (`audioLevel`); der Auto-Director hoert ihn nach derselben
Regel wie unter macOS. Sie gibt
dieselben Events aus wie macOS (`camera_program_switch_pending`,
`camera_program_switched`, `camera_first_frame_timeout`,
`camera_program_switch_cancelled`).

Nicht nachgebildet: Wiederoeffnen im Hintergrund mit Backoff und Warten auf das erste
Bild (`recoverCamera` oeffnet sofort neu und uebernimmt die Session vor ihrem ersten
Bild) und damit die Auftragsregeln von `camera_reopen_policy.h` (die prueft der
reine Test `camera_reopen_policy_test`), noch startende Sessions (`pending`), das
20-s-Limit, die 4 s Wartezeit des Befehls, echte Mikrofone und jede Media-Foundation-Regel
(Windows schliesst heute bei jedem
Start alle Kameras). Was die Test-Kamera nicht nachbildet, prueft fuer macOS
`camera_set_controller_test` an der echten Logik (Abschnitt davor). Der Geraete-Code in
`camera_avfoundation.mm` und alles in `camera_mediafoundation.cpp` laeuft in keinem Test;
die CI kompiliert ihn nur.

`frame_pipeline_loop_test` faehrt die echte Programmschleife (`runFramePipeline`) auf
einem Thread mit der Test-Kamera, der Stub-Bildschirmquelle und dem Stub-Recorder,
gesteuert ueber `handleRpc`, ohne Port und ohne Geraet, CPU-Compositor, etwa 56 s.
Die Test-Kamera meldet dort keine Sessions (wie Windows, ohne Schonfrist), damit die
Pruefungen nach einem Haenger sie nicht absitzen muessen; die Pruefungen des langsamen
Anlaufs, des warmen Wechsels und der Sessions schalten das ein.
Geprueft: Programmbild nach `open_set` und nach einem Schnitt, die Speicher-Regel ohne
Leser, ein Formatwechsel der Programmkamera mitten im Strom (andere Bildgroesse, das
Programm zeigt die neuen Bilder), die Bildstand-Wiederherstellung ohne Sessions
(Programm- und PiP-Kamera genau einmal nach 3 s und wieder nach 5 s, eine Standby-Kamera
erst nach dem Ende ihres anstehenden Oeffnens, das letzte Bild bleibt), dieselbe mit
Sessions (Schonfrist auf 4 s verkuerzt: Meldung und Reopen erst nach der Schonfrist, in
Groesse und Bildrate eines Plans, der von der Leinwand abweicht; die neue Session hat
ihre eigene Schonfrist, `camera.start` startet sie darin nicht neu, der naechste Reopen
kommt erst danach), ein langsamer Anlauf (erstes Bild nach 5 s, dann 3,5 s Pause: kein
Bildstand, kein Reopen, die Kamera kommt von selbst auf Sendung), der warme Wechsel auf
eine langsame Kamera (als anlaufende Standby-Kamera und als geschlossene: ausstehender
Wechsel, die alte Kamera bleibt bis zum ersten Bild der neuen, eine Session je Kamera,
kein Bildstand; die Schleife macht den wartenden Plan zum Programmplan), der
Auto-Director neben einem solchen Wechsel (die laute, langsam anlaufende Kamera wird nicht
vor ihrem ersten Bild geschnitten, sie kommt mit dem Wechsel), die ausgeschaltete Wiederherstellung samt `recovery: false` im Event,
die Aufwach-Schonfrist, ein `camera.start`, das die Flagge einer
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
| S-KEYER-2, S-KEYER-5, CTRL-5 | `keyer.configure` und `camera.rotation.set` oeffnen die Kamera neu | `control_server_test` | echter Code (Steuerserver, `camera_warm_switch.h`, `camera_set_plan.h`) |

Behoben und umgedreht in `feature/camera-device-keys` (Paket 3b): ein wiederholtes
`open_set` nach einem Schnitt laesst das Programm, wo es ist (MAC-V6, CTRL-V2, S-MULTI-4);
ein gescheitertes `open_set` schliesst nichts und meldet die Kamera nicht als aus (CTRL-10,
MAC-V3, S-MULTI-3); nach dem Umsortieren der Liste trifft ein Schnitt per stable key die
angefragte Kamera (CTRL-12, MAC-2); der PiP-Einsatz einer geschlossenen Kamera steht nicht
mehr im Bild (CTRL-9). Tests: `control_server_test` (Steuerserver: echter Code; Sitzungen
nach Geraet, Programm ueber einen Satz, gescheiterter Satz: Nachbildung),
`camera_set_controller_test` (dieselben Regeln an der echten Klasse), `camera_set_plan_test`,
`frame_pipeline_loop_test`.

Behoben und umgedreht in `fix/camera-stall-recovery`: die haengende Kamera wird
wiederhergestellt (MAC-4, WIN-V1, CTRL-3, PIPE-1, OUT-V1, S-MULTI-8;
`frame_pipeline_stall_test`, `frame_pipeline_loop_test`), und Aufwachen oder Entsperren
oeffnet nichts mehr neu (CTRL-V1, MGR-2, MAC-V4, CTRL-4; `control_server_test`).
Behoben in `fix/camera-stall-slow-start`: eine Kamera, die nach dem Start Sekunden bis zum
ersten Bild braucht, wird nicht mehr als haengend gemeldet und neu geoeffnet
(`frame_pipeline_stall_test`, `frame_pipeline_loop_test`); der Reopen wartet 15 s auf das
erste Bild, ohne die Auftraege anderer Kameras aufzuhalten, und der warme Wechsel behaelt
eine langsam anlaufende Kamera und wechselt mit ihrem ersten Bild
(`camera_warm_switch_test`, `camera_synthetic_test`, `control_server_test`,
`frame_pipeline_loop_test`, `camera_reopen_policy_test`; das macOS-Backend nur gebaut,
nicht am Geraet geprueft).

Welche Zaehler sich je Ausloeser aendern duerfen und wie weit das heute stimmt, fuehrt
`meeting-continuity-contract.md`; dort stehen auch die Messung am Geraet (Messskript,
Kamera-Labor `--camera-lab`).

## Grenzen

- Der warme Wechsel und die parallele Session-Startzeit wurden (Stand 2026-12-09) nicht am
  Geraet gemessen (kein Helper-Start in der Entwicklungsumgebung); Pruefung am MacBook
  mit interner und externer USB-Kamera steht aus.
- Kameras nach Geraet (Paket 3b) wurden nicht am Geraet gesehen. Offen ist dort vor allem,
  ob die Geraete-ID einer Kamera ueber Abziehen, Einstecken an einem anderen Anschluss und
  Aufwachen gleich bleibt (Messung M5, Kamera-Labor `devices`); zwei baugleiche Kameras
  haengen daran.
- Ein Befehl nur mit Index meint die Kamera an dieser Stelle der Liste, die der Helper
  zuletzt gelesen hat. Hat sich die Liste geaendert, seit die Seite sie gelesen hat, ist das
  eine andere Kamera; sicher ist nur der stable key (`capabilities.meeting.camera_keys`).
- Bild-in-Bild nur mit Index auf eine Kamera, die nicht offen ist, bleibt am Listenplatz
  haengen (ohne Geraet), bis es neu gesetzt wird.
- Unter Windows liegen die Sitzungen weiter nach Listenplatz (Audit WIN-1, CTRL-12 dort
  offen); `camera.pip_set` mit stable key wird dort beim Aufruf zum Index aufgeloest.
- Bildstand-Wiederherstellung, Aufwach-Schonfrist und die Auftragsregeln im
  macOS-Backend wurden nicht am Geraet geprueft. In ctest laufen die echte
  Programmschleife mit der Test-Kamera, die reinen Regeln und die gemeinsame Kamera-Logik
  (`camera_set_controller_test`); der Geraete-Code in `camera_avfoundation.mm` wird nur
  gebaut. Dazu gehoert, dass `reopen` die Regel "Neuplanen" waehlt
  (`CameraSetCall::Replan`) und dass der Fehler eines Oeffnens beim eigenen Aufruf bleibt.
- Ein Kamerasatz oder ein Neuplanen wartet einen laufenden Reopen-Versuch jeder Kamera
  ab, `camera.start` und `camera.select` nur einen Versuch derselben Kamera. Ein Versuch
  dauert bis zu 20 s (`startRunning`) plus bis zu 15 s auf das erste Bild. So lange steht
  der Steuerkanal (auch `state.get`), wenn der Befehl im Steuer-Thread laeuft: ein Befehl
  ohne `open_async` (aeltere Bridge), Keying an, eine Drehung. Als Auftrag (Paket 3d, Bridge
  seit 2026-12-14) wartet nur der Auftrag; die Zeitlimits unten gelten fuer ihn
  weiter. Mit der laengeren Wartezeit des Reopens (vorher 4 s)
  warten diese Befehle bis zu etwa 11 s laenger als vorher. Ein `camera.start` derselben
  Kamera, das einen Versuch abwartet, der nie ein Bild bekommt, und danach selbst 4 s auf
  ein Bild wartet, kann sein Zeitlimit von 20 s ueberschreiten; ein `camera.select` in
  derselben Lage sein Zeitlimit von 11 s (die Bridge meldet dann einen Fehler, der Helper
  fuehrt den Wechsel trotzdem zu Ende). `camera.open_set` (25 s) und
  `camera.rotation.set` (20 s) koennen es ebenso, wenn eine Kamera gerade zurueckgeholt
  wird, und `keyer.configure` (15 s, schneller Relay-Befehl mit 12 s), wenn es eine
  4K-Kamera fuer das Keying neu planen muss. Der Steuerserver beantwortet einen Befehl nach
  dem anderen; die Status-Abfragen (`state.get`, 5 s) laufen in dieser Zeit ab, und die
  Bridge zaehlt sie zu den Fehlern, nach denen sie den Helper neu startet (5 in Folge). Je
  Status-Abfrage zaehlt nur ein Fehler, und ihre Anfragen laufen nacheinander (macOS vier,
  Windows fuenf, je 5 s Timeout): zwischen zwei gezaehlten Fehlern liegen rund 20 s unter
  macOS und 25 s unter Windows, der Neustart kommt also erst nach rund 85 s bzw. 105 s
  Stillstand (aus den Zeitlimits gerechnet, nicht am Geraet gemessen). Abhilfe braeuchte ein
  Neuplanen, das eine anlaufende Reopen-Session uebernimmt statt auf sie zu warten; das gibt
  es (Stand 2026-12-11) nicht. Die Versuche anderer Kameras halten `camera.start` und `camera.select` nicht auf.
- Ein Worker schliesst alle Reopen-Versuche ab. Hat die Session eines Versuchs ihr erstes
  Bild, wird sie erst uebernommen, wenn der Worker wieder frei ist: oeffnet und startet er
  gerade eine andere Kamera (`startRunning`, bis zu 20 s), wartet sie so lange, und solange
  bleibt ihr Geraet belegt (ein `camera.start` oder `camera.select` dieser Kamera wartet
  mit) und eine zurueckgeholte Programmkamera haelt ihr letztes Bild. Das Warten auf das
  erste Bild selbst haelt andere Kameras nicht auf.
- Die Anlauf-Schonfrist verzoegert auch einen echten Haenger in den ersten 15 s nach dem
  Start: eine Kamera, die kurz nach dem Oeffnen stehen bleibt, wird erst nach der Frist
  gemeldet (16,5 s) und neu geoeffnet (18 s), nach einem ersten Bild spaet in der Frist
  bis zu 8 s spaeter. Windows meldet keine Sessions; dort gilt keine Schonfrist, das
  Verhalten ist unveraendert.
- Ein ausstehender warmer Wechsel zeigt sich in `state.get` nicht; nur die Antwort
  (`switch_pending`) und die Events nennen ihn (auch sein Ende durch eine andere Wahl,
  `camera_program_switch_cancelled`). Bis zum Wechsel bleibt die neue Kamera
  eine offene Standby-Kamera, auch wenn der Wechsel spaeter aufgegeben oder beendet wird;
  die Ueberwachung behandelt sie dann wie jede Standby-Kamera. Liefert sie nie ein Bild,
  wird sie nach ihrer Schonfrist mit Backoff neu geoeffnet, ohne Ende, bis ein Kamerasatz
  ohne sie oder `camera.stop` kommt; jeder Versuch belegt das Geraet bis zu 15 s, setzt das
  Format erneut und setzt den bleibenden Kamerafehler, waehrend die Programmkamera laeuft.
  Vor dem 2026-12-11 schloss der Wechsel eine solche Kamera nach 4 s. Sie beim Aufgeben zu
  schliessen braeuchte ein `stopRunning` ausserhalb von Programmschleife und Bild-Handler
  (es blockiert); das gibt es (Stand 2026-12-11) nicht.
- Laesst sich bei `CloseAndOpen` einer Standby-Kamera (andere Groesse, oder sie steht nach
  ihrer Schonfrist) das Geraet nicht wieder oeffnen, fehlt sie danach im Satz, wie vor
  dem 2026-12-11.
- Jedes Oeffnen unter macOS startet den Bildstrom mehr als einmal: `startRunning` setzt das
  Geraet auf seinen Standard, danach setzt `verifyAppliedCaptureFormat` das gewaehlte Format
  erneut (`reapplied: true` in `camera_format_selected`). Bei einer langsam anlaufenden
  Kamera kostet jeder dieser Neustarts Sekunden. Das zu aendern betrifft den Oeffnungspfad
  und braucht einen Geraetetest; es ist (Stand 2026-12-11) nicht umgesetzt.
- Ein abgezogenes Geraet behaelt seinen Auftrag auch, wenn ein Kamerasatz es nicht mehr
  anfordert: steckt man es wieder ein, kommt es als Standby-Kamera zurueck (wie vor
  dem 2026-12-10).
