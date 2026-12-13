# Meeting: Kontinuitaets-Vertrag der Kamera

Dieser Vertrag sagt je Ausloeser, welche Zaehler sich aendern duerfen. Die Regeln R1 bis R10 und
das Nachweisverfahren stehen in ADR-0013. Die Zaehler selbst beschreibt
`meeting-status-contract.md`, Abschnitt "Kontinuitaets-Zaehler".

Eine Zeile ist erst erfuellt, wenn ihr Test sie zeigt oder die Messung am Geraet. Jeder PR einer
Stufe des Aufraeum-Plans aktualisiert die Spalte "Stand heute". Ein PR, der eine Zeile
verschlechtert, wird nicht gemergt.

## Zaehler

| Kurz | Feld | Bedeutung |
|---|---|---|
| Sitzungen | `engine.continuity.camera_sessions[key].opens` / `.closes` | Kamera-Sitzungen je Geraet, auf / zu |
| Token | `engine.continuity.camera_sessions[key].session_token` | wechselt mit jeder neuen Sitzung |
| Helfer | `continuity.helper_process.starts`, `.exits.*` | Helfer-Starts und -Enden nach Grund |
| VCam | `engine.continuity.vcam_raw_connects` | Verbindungen der virtuellen Kamera (Mac; Windows-Leser zaehlen nicht) |
| Takte | `engine.continuity.ticks_without_camera_layer` | Programm-Takte ohne Kamerabild, obwohl eine Kamera gewuenscht ist |
| Bildalter | `engine.continuity.program_camera` | Alter des Kamerabilds auf Sendung (`max_10s_ms`, Zuwachs von `stale_total_ms`) |

**Null-Regel:** Sitzungen +0 / +0, Token gleich, Helfer +0, VCam +0, Takte +0, Bildalter unter
250 ms (`stale_total_ms` +0).

## Vertrag

Spalte "Beleg":

- **CI, echter Code:** der Test faehrt den Produkt-Code (Planer, Steuerserver, Programmschleife,
  Bridge).
- **CI, nur Test-Kamera:** der Test prueft die Nachbildung der Kamera-Logik in
  `camera_synthetic.cpp`, nicht das Backend.
- **CI, gemeinsame Logik:** `camera_set_controller_test` faehrt die Kamera-Logik des
  macOS-Backends selbst (`capture/camera_set_controller.{h,cpp}`: Satz, warmer Wechsel, Reopen-
  Auftraege und ihr Abschluss) ueber ein Sitzungs-Backend ohne Geraet. Derselbe Test faehrt die
  gleichen Aufrufe auf der Test-Kamera und vergleicht Ergebnis, Satz, Programmkamera und
  Sitzungen. Nicht gezeigt wird damit die Geraete-Seite (`camera_avfoundation.mm`: Oeffnen,
  Format, Bilder, Systemmeldungen); die bleibt "nur Geraet". Windows faehrt die Klasse noch
  nicht (Windows-Paket 1).
- **nur Geraet:** kein Test kann es zeigen. Gemessen wird mit dem Messskript (Schritt-Kennung in
  der Spalte "Test") oder dem Kamera-Labor.
- **kein Beleg:** nur Code-Lesen (Audit). Eine solche Zeile ist nie erfuellt; "Stand heute" sagt
  "ungeprueft".

"Stand heute" ist der Stand dieses Zweigs: Stufe 0a bis 0e, 1a bis 1d und 3c (gemeinsame
Kamera-Logik, ohne Verhaltensaenderung: keine Zeile aendert ihren Stand, mehrere bekommen einen
staerkeren Beleg). "verletzt" mit Pin heisst: ein Test haelt das falsche Verhalten fest, der Fix
dreht ihn um.

| Ausloeser | Erlaubt (Ziel) | Beleg | Test | Stand heute |
|---|---|---|---|---|
| Schnitt auf eine offene Kamera (`camera.program_select`) | Null-Regel (R1, R3) | CI, echter Code; Zeigerwechsel im Backend: nur Test-Kamera; Zaehler: nur Geraet | `frame_pipeline_loop_test` (Schnitt erreicht das Programm, Bildalter laeuft ueber den Schnitt weiter); Geraet: `camera_switch` | erfuellt im Test, solange die Zielkamera liefert. Ein Schnitt auf eine stehende Kamera wird nicht verhindert (Audit MAC-9, CTRL-11). Am Geraet nicht gemessen |
| Wechsel auf eine nicht offene Kamera (`camera.start`, `camera.select`) | neue Kamera +1 / +0, alte +0 / +0, Bildalter unter 250 ms: die alte bleibt bis zum ersten Bild der neuen (R3) | macOS: CI, gemeinsame Logik und Test-Kamera; Windows: nur Geraet | `camera_set_controller_test` (Wechsel mit dem ersten Bild, ausstehender Wechsel, erneutes Waehlen, Abbruch durch eine ausdrueckliche Wahl; ein gescheitertes Oeffnen laesst Kamera und Programm, wie sie sind), `control_server_test` (warmer Wechsel; ein ausstehender Wechsel laesst die alte Kamera auf Sendung, erneutes Waehlen oeffnet nichts, `camera.select` und `camera.start` der Kamera auf Sendung beenden ihn; nach seiner Frist oeffnet erneutes Waehlen neu), `camera_warm_switch_test`, `camera_synthetic_test`, `frame_pipeline_loop_test` (Wechsel auf eine langsam anlaufende Kamera, offen oder geschlossen; Auto-Director daneben) | macOS: erfuellt in der Nachbildung, auch fuer eine Kamera, die mehr als 4 s fuer ihr erstes Bild braucht: sie bleibt offen (+1 / +0), der Wechsel steht aus und kommt mit ihrem ersten Bild; erneutes Waehlen +0 / +0; `camera.select` oder `camera.start` der alten Kamera beendet den Wechsel, das Programm bleibt; der Auto-Director schneidet nicht vorher auf sie. Am Geraet nicht geprueft. Windows: verletzt, `startSet` schliesst zuerst alle Kameras (Audit WIN-1, CTRL-2); kein Test |
| Gleicher Kamerasatz erneut (`camera.open_set` nach einem Schnitt) | Null-Regel, das Programm bleibt (R7) | CI, echter Code; Sitzungen: CI, gemeinsame Logik | `control_server_test` Pin MAC-V6; `camera_set_controller_test` (Sitzungen +0 / +0, derselbe Pin fuer das Programm) | verletzt: das Programm springt auf die erste Kamera zurueck (Sitzungen bleiben +0 / +0) |
| Kamerasatz scheitert (eine Kamera oeffnet nicht) | laufende Kamera +0 / +0, Status unveraendert (R3) | Status: CI, echter Code; Schliessen: CI, gemeinsame Logik und Test-Kamera | `control_server_test` Pin CTRL-10, MAC-V3; `camera_set_controller_test` (ein Satz mit laufender und scheiternder Kamera laesst die laufende, wie sie ist; der Pin: ein Satz nur aus der scheiternden Kamera schliesst die laufende) | verletzt: die laufende Kamera wird geschlossen bzw. als aus gemeldet |
| Geraeteliste umsortiert (Umstecken), dann Schnitt per stable key | Programmkamera = angeforderter stable key (R6) | Schluessel: CI, echter Code; Sitzung unter altem Index: CI, nur Test-Kamera; Reihenfolge nach Umstecken: nur Geraet | `control_server_test` Pin CTRL-12; Geraet: Kamera-Labor `devices` | verletzt: der Schnitt trifft die andere Kamera |
| Keying an und aus (`keyer.configure`) | Null-Regel (R1, R2) | CI, echter Code; Geraet: Formatzwang ueber die Web-App | `control_server_test` Pin S-KEYER-2; Geraet: `keying_on_off` | verletzt, sobald Keying den Kameraplan aendert: Programmkamera +1 / +1 (Pin: 4K-Kamera auf 1080p). Ein Programm ueber den Keying-Grenzen startet die Web-App heute per Formatwechsel neu (Audit S-KEYER-1) |
| Kameradrehung (`camera.rotation.set`) | Null-Regel (R1, R2) | CI, echter Code | `control_server_test` Pin S-KEYER-5 | verletzt, sobald die Drehung den Kameraplan aendert: +1 / +1 |
| Formatwechsel (Ausrichtung, Aufloesung, Bildrate) | Null-Regel (R5); zu oder von 4K wird ein laengeres Bild gemessen | Bridge: CI, echter Code; Dauer: nur Geraet | `meeting-command-handler.test.ts` ("requires a restart when the running engine has a different geometry" / "... frame rate"); Geraet: `format_switch`, Kamera-Labor `format_change` | verletzt: Neustart des Helfers. Helfer +1, Ende `stopped` +1, alle Sitzungen neu, VCam neu verbunden |
| Aufnahme starten, stoppen, Codec waehlen | Null-Regel (R1) | Kamera unberuehrt: kein Beleg; Mikrofon der Aufnahme am selben Geraet: nur Geraet | kein Test, kein Messschritt | ungeprueft. Laut Audit ruft die Aufnahme keine `CameraSource` auf; die Wirkung des Aufnahme-Mikrofons auf die Kamera ist nicht gemessen |
| Virtuelle Kamera aus (`output.vcam.raw.stop`) | Sitzungen +0 / +0, der Bildspeicher der anderen Ausgaenge bleibt (R1, R4) | CI, echter Code | `control_server_test` ("output.vcam.raw.stop blanked the frame store other outputs read") | erfuellt |
| Standbild 60 s mit virtueller Kamera | VCam +0, Sitzungen +0 / +0, Helfer +0 (R4) | Herzschlag 250 ms: CI, echter Code; Mac-Erweiterung: nur Geraet | `raw_frame_server_test` ("a still program must be re-sent about four times per second"); Geraet: `static_picture_60s` | Helfer-Seite erfuellt. Ob die Mac-Erweiterung nicht mehr trennt, ist nicht gemessen (Audit OUT-1). Windows: VCam zaehlt dort nicht |
| Live-Kachel: Zuschauer kommt oder geht | Null-Regel (R1) | kein Beleg | kein Zaehler-Test | ungeprueft. Laut Audit beruehren Zuschauer keine Kamera |
| Bild-in-Bild an oder aus (`camera.pip_set`, offene Kamera) | Null-Regel (R1) | PiP-Bild: CI, echter Code; Zaehler: kein Beleg | `frame_pipeline_loop_test` (PiP einer offenen Kamera, auch beim Bildstand); kein Zaehler-Test | ungeprueft fuer die Zaehler. Der Test zeigt nur das PiP-Bild einer offenen Kamera; der PiP-Index wird nicht geprueft (Audit CTRL-9) |
| Web-App neu laden | Null-Regel, kein Kamera-Befehl (R7) | Web: nicht in diesem Repository; Helfer-Haelfte: CI, echter Code; Ablauf: nur Geraet | Helfer-Haelfte: `control_server_test` Pin MAC-V6; Geraet: `web_reload` | verletzt laut Audit: jeder Tab startet seine gespeicherte Kamera und schiebt seine Szene (Audit WCAM-1, WFMT-V1) |
| Zweites Geraet verbindet sich | Null-Regel (R7) | nur Geraet | kein Test | verletzt laut Audit, wie Neuladen (Audit S-MULTI-5, WFMT-V1) |
| Relay-Abbruch | Null-Regel (R1) | kein Beleg | kein Test | ungeprueft. Laut Audit beruehrt der Abbruch keine Kamera |
| Kamera haengt (liefert ohne Fehler nichts) | gemeldet nach 1,5 s; nur diese Kamera +1 / +1 nach etwa 3 s; das letzte Bild bleibt; Helfer +0, VCam +0. In den ersten 15 s nach dem Oeffnen einer Session (Anlauf-Schonfrist) erst 1,5 s bzw. 3 s nach deren Ende | Schleife und Regeln: CI, echter Code; Auftraege und ihr Abschluss: CI, gemeinsame Logik; Geraete-Seite des macOS-Backends: nur Geraet | `frame_pipeline_loop_test`, `frame_pipeline_stall_test`, `camera_reopen_policy_test`, `camera_set_controller_test` (alte Sitzung zuerst zu, neue mit ihrem ersten Bild uebernommen, Programm bleibt beim Geraet, eine Standby-Kamera nimmt das Programm nicht, ohne Bild bleibt der Auftrag) | macOS: erfuellt im Test (seit Stufe 1b). Windows: nur gemeldet, die Wiederherstellung ist dort aus; der Fehlertext verspricht dann keine Wiederherstellung (`recovery: false`) |
| Kamera laeuft langsam an (erstes Bild erst Sekunden nach dem Oeffnen, Pausen in den ersten Sekunden) | kein Bildstand gemeldet, kein Reopen in den ersten 15 s nach dem Start der Session und bis 8 s nach ihrem ersten Bild; Sitzungen +1 / +0 durch das Oeffnen selbst, danach +0 / +0, auch bei einem `camera.start` in dieser Zeit; Helfer +0, VCam +0. Muss ein Reopen sie zurueckholen, wartet sein Versuch bis zu 15 s auf das erste Bild, ohne die Versuche anderer Kameras aufzuhalten | Schleife und Regeln: CI, echter Code; Anlauf der Kamera: CI, nur Test-Kamera; 15 s Wartezeit des Reopens im macOS-Backend: nur Geraet | `frame_pipeline_loop_test` (langsamer Anlauf nach `camera.open_set`, Schonfrist samt Reopen mit Sessions), `frame_pipeline_stall_test`, `camera_reopen_policy_test`, `control_server_test`; Geraet: Kamera-Labor `observe` | macOS: erfuellt im Test (seit `fix/camera-stall-slow-start`), am Geraet nicht geprueft. Windows: keine Sessions gemeldet, keine Schonfrist; unveraendert |
| Aufwachen, Entsperren | Sitzungen +0 / +0 durch den Haken; was das System mit offenen Sitzungen macht, wird gemessen | Haken: CI, echter Code; System: nur Geraet | `control_server_test` (`camera.wake` beruehrt keine Kamera); Geraet: Kamera-Labor `observe` | Haken erfuellt (seit Stufe 1c). Benachrichtigungen und Bildluecke je Kameratyp nicht gemessen |
| Helfer-Absturz | Helfer +1, Ende `crashed` +1; danach dieselben Kameras offen, dieselbe Programmkamera; Bildalter bis zur Wiederherstellung, Ziel hoechstens 10 s (R8) | Neustart und Wiedereinspielen: CI, echter Code; Dauer und Teams/Zoom: nur Geraet | `meeting-helper-manager.test.ts` (Neustart nach Absturz, Wiedereinspielen, Ende `crashed`); Geraet: `helper_kill` | teilweise: die Bridge startet neu und spielt die letzten Kamera-Befehle ein; die Liste ist unvollstaendig (Audit MGR-7). Dauer nicht gemessen |
| Kamera abgezogen und wieder eingesteckt | kein Umschnitt, das letzte Bild steht; beim Einstecken dieselbe Kamera per stable key +1 / +0 | Auftragsregeln: CI, echter Code; Auftrag bis zur Rueckkehr, neuer Index: CI, gemeinsame Logik; Geraeteliste und Ereignisse: nur Geraet | `camera_reopen_policy_test`, `camera_set_controller_test` (abgezogen: kein Oeffnen, der Auftrag wartet; wieder da: dieselbe Kamera unter ihrem neuen Index, das Programm folgt dem Geraet); Geraet: Kamera-Labor `devices`, `observe` | macOS: ein Auftrag je Geraet (seit Stufe 1b), am Geraet nicht geprueft. Windows: nicht gemessen |

Nicht Teil des Vertrags: Bridge-Neustart oder Update. Dann endet alles, nichts kommt von selbst
zurueck (Plan, "Ehrliche Grenzen").

## Messung am Geraet

Zwei Werkzeuge, beide nur nach dem Go des Owners. Bedienung:
`docs/bridge/dev/meeting-helper-dev-setup.md`, Abschnitte "Kamera-Labor" und "Messskript
Kontinuitaet".

- **Messskript** `scripts/measure-meeting-continuity.cjs`, gegen die laufende Bridge: fuehrt
  durch die Schritte `camera_switch`, `keying_on_off`, `format_switch`, `web_reload`,
  `helper_kill` und `static_picture_60s`. Es liest vor und nach jedem Schritt
  `GET /meeting/continuity` und schreibt JSON und eine Markdown-Tabelle in einen Ordner ausserhalb
  des Repositorys.
- **Kamera-Labor** `--camera-lab`, der Meeting-Helfer ohne Bridge; die Bridge und jede andere App
  mit Kamera sind beendet: Geraeteliste vor und nach dem Umstecken, Zeit vom Oeffnen bis zum
  ersten Bild, Bildluecke beim Formatwechsel in einer laufenden Sitzung (macOS), zweiter Leser auf
  einem laufenden Geraet (Windows), Benachrichtigungen und Bildluecken um Schlaf, Aufwachen und
  Sperre.

Messwerte, Geraetenamen und Geraete-IDs kommen nie ins Repository. Nach der Abnahme kommt eine
Vorher-/Nachher-Tabelle mit zusammengefassten Zahlen als Nachtrag in ADR-0013.
