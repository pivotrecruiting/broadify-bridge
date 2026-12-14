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

"Stand heute" ist der Stand dieses Zweigs: Stufe 0a bis 0e, 1a bis 1d, 3c (gemeinsame
Kamera-Logik, ohne Verhaltensaenderung), 3b (Kameras nach Geraet: die Zeilen "Gleicher
Kamerasatz erneut", "Kamerasatz scheitert", "Geraeteliste umsortiert", "Bild-in-Bild" und
"abgezogen und wieder eingesteckt") und 3d (Kamera-Oeffnen blockiert nichts: die vier
Zeilen "Kamera oeffnet langsam ..."). "verletzt" mit Pin heisst: ein Test haelt das falsche
Verhalten fest, der Fix dreht ihn um.

| Ausloeser | Erlaubt (Ziel) | Beleg | Test | Stand heute |
|---|---|---|---|---|
| Schnitt auf eine offene Kamera (`camera.program_select`) | Null-Regel (R1, R3) | CI, echter Code; Zeigerwechsel im Backend: nur Test-Kamera; Zaehler: nur Geraet | `frame_pipeline_loop_test` (Schnitt erreicht das Programm, Bildalter laeuft ueber den Schnitt weiter); Geraet: `camera_switch` | erfuellt im Test, solange die Zielkamera liefert. Ein Schnitt auf eine stehende Kamera wird nicht verhindert (Audit MAC-9, CTRL-11). Seit Stufe 3d wartet er im Helper nicht mehr hinter einem Kamera-Oeffnen (Zeile "Kamera oeffnet langsam"). Am Geraet nicht gemessen |
| Wechsel auf eine nicht offene Kamera (`camera.start`, `camera.select`) | neue Kamera +1 / +0, alte +0 / +0, Bildalter unter 250 ms: die alte bleibt bis zum ersten Bild der neuen (R3) | macOS: CI, gemeinsame Logik und Test-Kamera; Windows: nur Geraet | `camera_set_controller_test` (Wechsel mit dem ersten Bild, ausstehender Wechsel, erneutes Waehlen, Abbruch durch eine ausdrueckliche Wahl; ein gescheitertes Oeffnen laesst Kamera und Programm, wie sie sind), `control_server_test` (warmer Wechsel; ein ausstehender Wechsel laesst die alte Kamera auf Sendung, erneutes Waehlen oeffnet nichts, `camera.select` und `camera.start` der Kamera auf Sendung beenden ihn; nach seiner Frist oeffnet erneutes Waehlen neu), `camera_warm_switch_test`, `camera_synthetic_test`, `frame_pipeline_loop_test` (Wechsel auf eine langsam anlaufende Kamera, offen oder geschlossen; Auto-Director daneben) | macOS: erfuellt in der Nachbildung, auch fuer eine Kamera, die mehr als 4 s fuer ihr erstes Bild braucht: sie bleibt offen (+1 / +0), der Wechsel steht aus und kommt mit ihrem ersten Bild; erneutes Waehlen +0 / +0; `camera.select` oder `camera.start` der alten Kamera beendet den Wechsel, das Programm bleibt; der Auto-Director schneidet nicht vorher auf sie. Am Geraet nicht geprueft. Windows: verletzt, `startSet` schliesst zuerst alle Kameras (Audit WIN-1, CTRL-2); kein Test |
| Kamera oeffnet langsam: Status, Schnitt auf eine andere offene Kamera, Bild-in-Bild, Zuschauer-Angebot waehrenddessen | jeder dieser Befehle antwortet sofort, nicht nach dem Oeffnen (R9); Kamera auf Sendung und Standby-Kameras +0 / +0; der Befehl, der oeffnet, antwortet der Web-App am Ende wie bisher | Helper (Steuerkanal, Auftrag, Status): CI, echter Code ueber der Test-Kamera mit langsamem Oeffnen; dass das Backend beim Oeffnen keine Sperre haelt: CI, gemeinsame Logik; Bridge (wartet auf den Auftrag, gleiche Ergebnisse, Fehler und Zeitlimits): CI, echter Code; Dauer eines echten Oeffnens: nur Geraet | `control_server_test` (Test-Kamera braucht 2,5 s zum Oeffnen: `camera.start` mit `open_async`, `state.get`, `camera.program_select`, `camera.pip_set`, `program.viewer.offer` antworten je unter 0,5 s, ueber den Socket des Steuerservers; `camera_opens` nennt den Auftrag; das Ergebnis des Auftrags gleicht der Antwort im Steuer-Thread), `camera_open_jobs_test`, `camera_set_controller_test` (Schnitt, Bild und Status neben einem Oeffnen, das im Backend wartet), `meeting-helper-client.test.ts`, `meeting-command-handler.test.ts` ("camera opens the helper answers at once") | macOS: erfuellt im Test fuer Helper und Bridge-Client (seit Stufe 3d). Offen: ueber den Relay wartet ein Schnitt in der Bridge weiter in der Spur `meeting.camera` hinter einem Kamerastart (Befehls-Policy, Stufe 8); Keying an und eine Drehung warten im Helper weiter auf ein laufendes Oeffnen (Stufe 3a). Am Geraet nicht gesehen. Windows: verletzt, jedes Oeffnen laeuft im Steuer-Thread; kein Test |
| Kamera oeffnet langsam, Schnitt auf eine andere Kamera waehrenddessen | der Schnitt bleibt (der letzte Schnitt gilt); die geoeffnete Kamera ist danach offen, nicht auf Sendung: +1 / +0, alle anderen +0 / +0 (R3, R9) | CI, gemeinsame Logik und Test-Kamera; Steuerserver: CI, echter Code | `camera_set_controller_test` (Schnitt neben einem Start und neben einem Satz; ein Start, der vor einem Schnitt angefragt wurde und danach laeuft), `camera_synthetic_test`, `control_server_test` (Schnitt neben dem Auftrag eines Starts und eines Satzes, und vor einem wartenden Start) | macOS: erfuellt im Test (seit Stufe 3d). Am Geraet nicht gesehen |
| Kamera oeffnet langsam und scheitert | laufende Kameras +0 / +0, Programm und `camera_running` unveraendert; der Fehler steht im Status des Auftrags und in der Antwort an die Web-App, mit Code und Text wie bisher (R3) | CI, echter Code ueber der Test-Kamera; Bridge: CI, echter Code | `control_server_test` (gescheiterter Auftrag: Sitzungen +0 / +0, Programm bleibt, `failed` mit `camera_start_failed` und dem Text des Befehls im Steuer-Thread), `meeting-helper-client.test.ts`, `meeting-command-handler.test.ts` (jeder Fehlerfall kommt als `errorCode` und `error` an) | macOS: erfuellt im Test (seit Stufe 3d) |
| Kamera oeffnet langsam: zweiter Start derselben Kamera, `camera.stop` | zweiter Start: ein Auftrag je Kamera, die Kamera +1 / +0 (einmal geoeffnet), beide Befehle bekommen das Endergebnis. Stopp: antwortet sofort, beendet das laufende und jedes wartende Oeffnen, danach laeuft keine Kamera; jede Sitzung, die dabei noch aufging, ist wieder zu (R9) | CI, echter Code ueber der Test-Kamera; Stopp neben einem Oeffnen im Backend: CI, gemeinsame Logik | `control_server_test` (der erste Auftrag meldet `replaced` und nennt den zweiten, die Kamera oeffnet einmal; `camera.stop` neben einem laufenden und einem wartenden Auftrag), `camera_open_jobs_test`, `camera_set_controller_test` (Stopp neben einem Start), `meeting-helper-client.test.ts` (folgt `replaced_by`) | macOS: erfuellt im Test (seit Stufe 3d). Ein Oeffnen, das im Backend schon laeuft, wird nicht abgebrochen, sondern laeuft zu Ende; der zweite Auftrag findet die Kamera dann offen |
| Gleicher Kamerasatz erneut (`camera.open_set` nach einem Schnitt) | Null-Regel, das Programm bleibt (R7) | Steuerserver und Planer: CI, echter Code; Sitzungen und Programm: CI, gemeinsame Logik und Test-Kamera | `control_server_test` (derselbe Satz nach einem Schnitt, auch mit den Indizes einer alten Liste); `camera_set_controller_test`, `camera_set_plan_test` (das Programm bleibt bei der Kamera auf Sendung, an welcher Stelle der Anfrage sie auch steht) | macOS: erfuellt im Test (seit Stufe 3b). Am Geraet nicht gesehen. Windows: verletzt, `startSet` schliesst zuerst alle Kameras; kein Test |
| Kamerasatz scheitert (eine Kamera oeffnet nicht) | laufende Kamera +0 / +0, Status unveraendert (R3) | Status: CI, echter Code; Sitzungen: CI, gemeinsame Logik und Test-Kamera | `control_server_test` (die einzige angefragte Kamera oeffnet nicht; eine von dreien oeffnet nicht; kein Schluessel loest auf: jedes Mal laufende Kamera +0 / +0, `camera_running: true`, Programm unveraendert); `camera_set_controller_test` (dasselbe an der Klasse; die Sticky-Meldung wird nicht geschrieben) | macOS: erfuellt im Test (seit Stufe 3b). Ausnahme: eine Kamera, die derselbe Befehl fuer eine andere Groesse geschlossen hat, bleibt zu, wenn sie nicht wieder oeffnet (Stufe 3a). Windows: unveraendert, kein Test |
| Kamerasatz ohne die Kamera auf Sendung | die Kamera auf Sendung bleibt, bis die Nachfolgerin ihr erstes Bild liefert; danach alte Kamera +0 / +1, neue +1 / +0 (R3) | CI, gemeinsame Logik | `camera_set_controller_test` (waehrend des Wartens laeuft die alte Kamera und hat das Programm; Wechsel mit dem ersten Bild; ohne Bild gilt der Satz nach der Wartezeit von 4 s) | macOS: erfuellt im Test (seit Stufe 3b), hoechstens 4 s. Die Test-Kamera bildet das Warten nicht nach. Am Geraet nicht gesehen |
| Geraeteliste umsortiert (Umstecken), dann Schnitt, Start, Satz, Bild-in-Bild | derselbe stable key = dasselbe Geraet; Sitzungen +0 / +0, wo nichts zu oeffnen ist (R6) | Aufloesen am Eingang, Antworten, Status: CI, echter Code; Sitzungen nach Geraet: CI, gemeinsame Logik und Test-Kamera; Programmschleife: CI, echter Code; Reihenfolge und Geraete-ID nach Umstecken: nur Geraet | `control_server_test` (Schnitt per Schluessel; alter Index neben dem Schluessel: der Schluessel gilt; unbekannter Schluessel wird abgelehnt; Index allein = Stelle der zuletzt gelesenen Liste; `camera.start` und `camera.select` oeffnen nichts; Satz erneut +0 / +0; Drehung bleibt beim Geraet), `camera_set_controller_test`, `camera_synthetic_test`, `frame_pipeline_loop_test` (Programm und Einsatz zeigen nach dem Umsortieren die verlangte Kamera; die Wiederherstellung oeffnet nur die haengende Kamera neu); Geraet: Kamera-Labor `devices` | macOS: erfuellt im Test (seit Stufe 3b). Ob die Geraete-ID ueber Umstecken und Aufwachen gleich bleibt, ist nicht gemessen (M5). Windows: verletzt, Sitzungen nach Listenplatz; kein Test |
| Keying an und aus (`keyer.configure`) | Null-Regel (R1, R2) | CI, echter Code; Geraet: Formatzwang ueber die Web-App | `control_server_test` Pin S-KEYER-2; Geraet: `keying_on_off` | verletzt, sobald Keying den Kameraplan aendert: Programmkamera +1 / +1 (Pin: 4K-Kamera auf 1080p). Ein Programm ueber den Keying-Grenzen startet die Web-App heute per Formatwechsel neu (Audit S-KEYER-1) |
| Kameradrehung (`camera.rotation.set`) | Null-Regel (R1, R2) | CI, echter Code | `control_server_test` Pin S-KEYER-5 | verletzt, sobald die Drehung den Kameraplan aendert: +1 / +1 |
| Formatwechsel (Ausrichtung, Aufloesung, Bildrate) | Null-Regel (R5); zu oder von 4K wird ein laengeres Bild gemessen | Bridge: CI, echter Code; Dauer: nur Geraet | `meeting-command-handler.test.ts` ("requires a restart when the running engine has a different geometry" / "... frame rate"); Geraet: `format_switch`, Kamera-Labor `format_change` | verletzt: Neustart des Helfers. Helfer +1, Ende `stopped` +1, alle Sitzungen neu, VCam neu verbunden |
| Aufnahme starten, stoppen, Codec waehlen | Null-Regel (R1) | Kamera unberuehrt: kein Beleg; Mikrofon der Aufnahme am selben Geraet: nur Geraet | kein Test, kein Messschritt | ungeprueft. Laut Audit ruft die Aufnahme keine `CameraSource` auf; die Wirkung des Aufnahme-Mikrofons auf die Kamera ist nicht gemessen |
| Virtuelle Kamera aus (`output.vcam.raw.stop`) | Sitzungen +0 / +0, der Bildspeicher der anderen Ausgaenge bleibt (R1, R4) | CI, echter Code | `control_server_test` ("output.vcam.raw.stop blanked the frame store other outputs read") | erfuellt |
| Standbild 60 s mit virtueller Kamera | VCam +0, Sitzungen +0 / +0, Helfer +0 (R4) | Herzschlag 250 ms: CI, echter Code; Mac-Erweiterung: nur Geraet | `raw_frame_server_test` ("a still program must be re-sent about four times per second"); Geraet: `static_picture_60s` | Helfer-Seite erfuellt. Ob die Mac-Erweiterung nicht mehr trennt, ist nicht gemessen (Audit OUT-1). Windows: VCam zaehlt dort nicht |
| Live-Kachel: Zuschauer kommt oder geht | Null-Regel (R1) | kein Beleg | kein Zaehler-Test | ungeprueft. Laut Audit beruehren Zuschauer keine Kamera |
| Bild-in-Bild an oder aus (`camera.pip_set`, offene Kamera) | Null-Regel (R1); der Einsatz zeigt das verlangte Geraet (R6) | PiP-Bild und Zaehler: CI, echter Code ueber der Test-Kamera | `frame_pipeline_loop_test` (PiP einer offenen Kamera, auch beim Bildstand; per stable key nach dem Umsortieren: Sitzungen +0 / +0, der Einsatz zeigt die verlangte Kamera; der Einsatz einer Kamera, die ein Satz geschlossen hat, verschwindet und kommt mit ihr zurueck), `control_server_test` (`pip_open`, `pip_camera_stable_key`, unbekannter Schluessel abgelehnt, `-1` schaltet aus) | macOS: erfuellt im Test (seit Stufe 3b). Am Geraet nicht gesehen. Windows: nach Index wie bisher |
| Web-App neu laden | Null-Regel, kein Kamera-Befehl (R7) | Web: nicht in diesem Repository; Helfer-Haelfte: CI, echter Code; Ablauf: nur Geraet | Helfer-Haelfte: `control_server_test` (derselbe Satz und `camera.start` der Kamera auf Sendung aendern nichts, auch nach einem Umsortieren der Liste); Geraet: `web_reload` | Helfer-Haelfte erfuellt im Test (seit Stufe 3b). Web: verletzt laut Audit: jeder Tab startet seine gespeicherte Kamera und schiebt seine Szene (Audit WCAM-1, WFMT-V1) |
| Zweites Geraet verbindet sich | Null-Regel (R7) | nur Geraet | kein Test | verletzt laut Audit, wie Neuladen (Audit S-MULTI-5, WFMT-V1) |
| Relay-Abbruch | Null-Regel (R1) | kein Beleg | kein Test | ungeprueft. Laut Audit beruehrt der Abbruch keine Kamera |
| Kamera haengt (liefert ohne Fehler nichts) | gemeldet nach 1,5 s; nur diese Kamera +1 / +1 nach etwa 3 s; das letzte Bild bleibt; Helfer +0, VCam +0. In den ersten 15 s nach dem Oeffnen einer Session (Anlauf-Schonfrist) erst 1,5 s bzw. 3 s nach deren Ende | Schleife und Regeln: CI, echter Code; Auftraege und ihr Abschluss: CI, gemeinsame Logik; Geraete-Seite des macOS-Backends: nur Geraet | `frame_pipeline_loop_test`, `frame_pipeline_stall_test`, `camera_reopen_policy_test`, `camera_set_controller_test` (alte Sitzung zuerst zu, neue mit ihrem ersten Bild uebernommen, Programm bleibt beim Geraet, eine Standby-Kamera nimmt das Programm nicht, ohne Bild bleibt der Auftrag) | macOS: erfuellt im Test (seit Stufe 1b). Windows: nur gemeldet, die Wiederherstellung ist dort aus; der Fehlertext verspricht dann keine Wiederherstellung (`recovery: false`) |
| Kamera laeuft langsam an (erstes Bild erst Sekunden nach dem Oeffnen, Pausen in den ersten Sekunden) | kein Bildstand gemeldet, kein Reopen in den ersten 15 s nach dem Start der Session und bis 8 s nach ihrem ersten Bild; Sitzungen +1 / +0 durch das Oeffnen selbst, danach +0 / +0, auch bei einem `camera.start` in dieser Zeit; Helfer +0, VCam +0. Muss ein Reopen sie zurueckholen, wartet sein Versuch bis zu 15 s auf das erste Bild, ohne die Versuche anderer Kameras aufzuhalten | Schleife und Regeln: CI, echter Code; Anlauf der Kamera: CI, nur Test-Kamera; 15 s Wartezeit des Reopens im macOS-Backend: nur Geraet | `frame_pipeline_loop_test` (langsamer Anlauf nach `camera.open_set`, Schonfrist samt Reopen mit Sessions), `frame_pipeline_stall_test`, `camera_reopen_policy_test`, `control_server_test`; Geraet: Kamera-Labor `observe` | macOS: erfuellt im Test (seit `fix/camera-stall-slow-start`), am Geraet nicht geprueft. Windows: keine Sessions gemeldet, keine Schonfrist; unveraendert |
| Aufwachen, Entsperren | Sitzungen +0 / +0 durch den Haken; was das System mit offenen Sitzungen macht, wird gemessen | Haken: CI, echter Code; System: nur Geraet | `control_server_test` (`camera.wake` beruehrt keine Kamera); Geraet: Kamera-Labor `observe` | Haken erfuellt (seit Stufe 1c). Benachrichtigungen und Bildluecke je Kameratyp nicht gemessen |
| Helfer-Absturz | Helfer +1, Ende `crashed` +1; danach dieselben Kameras offen, dieselbe Programmkamera; Bildalter bis zur Wiederherstellung, Ziel hoechstens 10 s (R8) | Neustart und Wiedereinspielen: CI, echter Code; Dauer und Teams/Zoom: nur Geraet | `meeting-helper-manager.test.ts` (Neustart nach Absturz, Wiedereinspielen samt stable keys, Ende `crashed`), `meeting-command-handler.test.ts` (der gemerkte Aufruf nennt das Geraet, auch wenn der Befehl nur einen Index trug; nach einem Satz die Programmkamera aus der Antwort); Geraet: `helper_kill` | teilweise: die Bridge startet neu und spielt die letzten Kamera-Befehle ein, seit Stufe 3b nach stable key (macOS); die Liste ist unvollstaendig (Audit MGR-7). Dauer nicht gemessen |
| Kamera abgezogen und wieder eingesteckt | kein Umschnitt, das letzte Bild steht; beim Einstecken dieselbe Kamera per stable key +1 / +0 | Auftragsregeln: CI, echter Code; Auftrag bis zur Rueckkehr, neuer Index: CI, gemeinsame Logik; Geraeteliste und Ereignisse: nur Geraet | `camera_reopen_policy_test`, `camera_set_controller_test` (abgezogen: kein Oeffnen, der Auftrag wartet; wieder da: dieselbe Kamera unter ihrem neuen Index, das Programm folgt dem Geraet; kommt sie unter dem frueheren Index einer anderen offenen Kamera zurueck, behaelt diese ihre Sitzung); Geraet: Kamera-Labor `devices`, `observe` | macOS: ein Auftrag je Geraet (seit Stufe 1b); die zurueckgekehrte Kamera schliesst keine andere mehr (seit Stufe 3b). Am Geraet nicht geprueft. Windows: nicht gemessen |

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
