# ADR-0013: Kamera-Kontinuitaet – Regeln und Nachweis

- Status: akzeptiert (Regeln und Nachweisverfahren; die Umsetzung folgt in Stufen, Stand je Ausloeser im Vertrag)
- Datum: 2026-12-10

## Kontext
Der Auftrag des Owners: Eine Kamera bleibt verbunden, auch bei Format- und Codec-Wechsel, ohne
Unterbrueche, vor allem mit mehreren Kameras. Ein lesendes Audit ueber Bridge, Web-App und Relay
fand acht Ursachen fuer Unterbrueche:

1. Ein Formatwechsel ist ein Neustart des Helfers; jede Kamera schliesst, Teams/Zoom und die
   Live-Kachel verlieren die Verbindung.
2. Kameras werden ueber ihren Listenplatz angesprochen; nach dem Umstecken trifft ein Befehl die
   falsche Kamera.
3. Es gibt keine Regel "erst die neue Kamera, dann die alte loslassen"; Keying und Drehung oeffnen
   neu, Windows schliesst bei jedem Start alle Kameras.
4. Die Wiederherstellung einer haengenden Kamera griff nie.
5. Niemand besitzt die Sitzung; jeder Browser-Tab startet seine Kamera und schiebt seine Szene.
6. Ein einziger Befehlskanal; ein langsames Oeffnen blockiert Schnitt und Status.
7. Zeitlimits stehen von Hand in vier Tabellen und widersprechen sich.
8. Die Ausgaenge ueberbruecken keine Luecke.

Bis jetzt gab es keine Zahl, ob eine Kamera offen blieb. Ein Klicktest zeigt nur einen Eindruck.

## Entscheidung
### Regeln
- **R1 Kamera bleibt offen.** Geoeffnet oder geschlossen wird nur durch ausdrueckliches
  Oeffnen/Schliessen, Wiederherstellung nach Geraetefehler oder Klick auf "Kamera neu starten".
  Nie durch Formatwechsel, Keying, Drehung, Aufnahme, Codec, virtuelle Kamera, Live-Kachel,
  Schnitt, Bild-in-Bild, Seite neu laden, zweites Geraet oder Relay-Abbruch.
- **R2 Das Aufnahmeformat der Kamera steht beim Oeffnen fest.**
- **R3 Erst die neue, dann die alte.** Der Schnitt wechselt erst, wenn die neue Kamera ein Bild
  liefert. Ein Fehlschlag aendert nichts am laufenden Bild.
- **R4 Nie Schwarz.** Solange es ein Programmbild gibt, bekommt kein Ausgang ein leeres Bild.
- **R5 Formatwechsel im laufenden Helfer.** Gleicher Prozess, gleiche Kamera-Sitzungen.
  Teams/Zoom und Kachel bleiben verbunden.
- **R6 Kameras heissen ueberall nach Geraet** (stable key), nie nach Listenplatz.
- **R7 Uebernehmen statt starten.** Wer sich verbindet, liest zuerst den Stand und sendet nichts,
  wenn eine Kamera laeuft.
- **R8 Die Bridge besitzt die Sitzung** und stellt sie nach einem Helfer-Absturz selbst wieder
  her, ohne Browser.
- **R9 Kamera-Oeffnen blockiert nichts.** Schnitt und Status antworten sofort.
- **R10 Alt und Neu arbeiten zusammen.** Neue Befehle und Felder nur, wenn die Bridge die
  Faehigkeit meldet.

### Nachweis
Jede Regel wird durch Zaehler und Tests belegt, nicht durch Eindruck.

1. **Zaehler.** Der Helfer zaehlt in `state.get` (`engine.continuity`) Kamera-Sitzungen je
   Geraet mit Token, das Alter des Kamerabilds auf Sendung, Verbindungen der virtuellen Kamera
   und Takte ohne Kamerabild. Die Bridge zaehlt Helfer-Starts und -Enden nach Grund
   (`continuity`). Die lokale Route `GET /meeting/continuity` liefert beides. Alle Zaehler steigen
   nur; Lesen setzt nichts zurueck.
2. **Test-Kamera.** Eine skriptbare Kamera (`capture/camera_synthetic.h`) faehrt in ctest die
   echte Programmschleife und den Steuerserver. Fuer jeden bestaetigten Fehler haelt ein Test das
   heutige Verhalten fest; der Fix dreht ihn um. Wo die Test-Kamera nur das macOS-Backend
   nachbildet, sagt der Vertrag das ("CI, nur Test-Kamera").
3. **Geraetesitzungen.** Was Code nicht zeigt, wird am Geraet gemessen: mit dem Messskript
   `scripts/measure-meeting-continuity.cjs` (Zaehler vor und nach jedem Ausloeser) und dem
   Kamera-Labor `--camera-lab` (Geraeteliste, erstes Bild, Formatwechsel in der laufenden
   Sitzung, zweiter Leser, Schlaf und Aufwachen). Nur nach dem Go des Owners, mit geschlossener
   installierter App. Die Ergebnisse liegen ausserhalb des Repositorys.
4. **Vertrag.** `docs/bridge/features/meeting-continuity-contract.md` nennt je Ausloeser die
   erlaubten Zaehler-Deltas, den Beleg (CI echter Code, CI nur Test-Kamera, nur Geraet; "kein
   Beleg", wo es nur Code-Lesen gibt), den Test und den Stand heute. Eine Zeile ohne Test oder
   Messung ist ungeprueft. Jeder PR einer Stufe aktualisiert den Stand. Ein PR, der eine Zeile
   verschlechtert, wird nicht gemergt.

## Alternativen
- **Klicktest und Eindruck:** nicht wiederholbar, zeigt keine kurzen Luecken. Verworfen.
- **Geraetepark oder automatisierte UI-Tests von Teams und Zoom:** kein Budget; was Teams und Zoom
  mit einer Kamera tun, ist deren Verhalten. Verworfen; Test-Kamera, Kamera-Labor und Zaehler
  ersetzen sie.
- **Messwerte im Repository:** das Repository ist oeffentlich, Messwerte tragen Geraetenamen und
  -IDs. Verworfen; nur zusammengefasste Zahlen ohne Geraetenamen kommen spaeter als Nachtrag
  hierher.
- **Zaehler nur in der Bridge:** die Bridge sieht keine Kamera-Sitzung. Verworfen.

## Folgen
- Bewusst nicht gemacht: kein Aufteilen des Helfers in zwei Prozesse. Erst, wenn die Zaehler
  zeigen, dass es noetig ist.
- Geaendert am 2026-12-12 (Entscheidung des Owners, siehe ADR-0014 Stufe 8): Die Sitzung liegt
  jetzt auf der Platte, und eine Sitzung mit Kamera kommt nach einem Bridge-Neustart oder Update
  von selbst zurueck, auch ohne Browser. Urspruenglich stand hier "keine Sitzung auf der Platte,
  keine Wiederkehr nach einem Bridge-Neustart". Ein Stopp durch den Bediener loescht die Sitzung;
  eine Engine ohne Kamera wird nicht wiederhergestellt.
- Bewusst nicht gemacht: kein automatischer Schnitt, wenn die Kamera auf Sendung ausfaellt (das
  letzte Bild steht mit Warnung); kein automatisches Umschalten der Kamera in einen besseren Modus
  nach einem Formatwechsel (nur per Klick "Kamera neu starten").
- Ein Formatwechsel waehrend einer Aufnahme bleibt gesperrt: eine Datei hat ein Format.
- Grenzen, die bleiben: ein Formatwechsel haelt das Bild ein bis zwei Bilder lang, zu oder von
  4K eventuell laenger; eine haengende Kamera steht etwa 3 s; ein Helfer-Absturz nimmt kurz alles
  im Prozess mit. Die Zahlen dazu liefert die Messung.
- Windows-Code wird auf dem Mac nicht gebaut; er laeuft zuerst in der CI und dann am Geraet des
  Owners. Der Formatwechsel bleibt unter Windows in der ersten Runde beim Neustart.
- Das Kamera-Labor oeffnet echte Kameras und aendert ihr Format, das unter macOS fuer alle Apps
  gilt. Es laeuft nie in der CI und nie durch die Bridge.

## Nachtrag 2026-12-13: eine Klasse fuer die Kamera-Logik (Paket 3c)

**Entscheidung.** Die Kamera-Logik liegt in einer plattformneutralen Klasse,
`CameraSetController` (`capture/camera_set_controller.{h,cpp}`), ueber einer kleinen
Sitzungs-Schnittstelle, `CameraSessionBackend` (Zugriff, Geraeteliste, oeffnen, binden,
starten, schliessen; zurueck kommen Start, Bild und Pegel je Sitzungs-Token). Ein Backend
liefert nur Geraete-Ein- und -Ausgabe und entscheidet nichts ueber Satz, Programm, Wechsel
oder Reopen. `camera_avfoundation.mm` ist das erste Backend. Die Sitzungen zaehlt die Klasse
im selben Zaehlwerk wie bisher (`CameraSource` gibt es dafuer nach innen frei).

**Warum.** Bisher lief diese Logik in keinem Test; die Test-Kamera bildete sie nach, und ein
Fix im Backend musste die Nachbildung von Hand mitziehen. Jetzt faehrt ctest die echte Logik
(`camera_set_controller_test`), und derselbe Test haelt die Nachbildung an ihr fest.

**Bewusst so.**
- Kein geaendertes Verhalten in diesem Schritt. Die bekannten Verstoesse (gleicher Satz
  erneut, gescheiterter Satz, Index statt Geraet) sind in der Klasse dieselben und im neuen
  Test als heutiger Stand festgehalten; die Pakete 3a, 3b und 3d aendern sie dort.
- Die Test-Kamera bleibt eine eigene Nachbildung. Ihre Tests fahren eine Uhr von Hand, die
  Klasse wartet in Echtzeit; sie umzuziehen haette die bestehenden Szenario-Tests veraendert.
- Die Klasse wartet in Echtzeit auf denselben Fristen wie vorher. Nur zwei Wartezeiten sind
  fuer Tests einstellbar (`CameraSetTiming`), mit den Produktwerten als Vorgabe.
- Windows faehrt die Klasse noch nicht. `camera_mediafoundation.cpp` zieht in Windows-Paket 1
  um, mit Geraetesitzung. Der neue Test wird auch auf Windows gebaut; dort wurde er bisher
  weder kompiliert noch ausgefuehrt.

**Grenze des Nachweises.** Der Test zeigt die Logik, nicht die Geraete-Seite: Oeffnen,
Format, Bilder und Systemmeldungen von AVFoundation bleiben "nur Geraet".

## Nachtrag 2026-12-14: Kameras nach Geraet (Paket 3b, macOS)

**Entscheidung.** Regel R6 gilt im Helper: Sitzungen, Programmkamera, ausstehender Wechsel und
die Uebernahme eines Reopens liegen nach Geraete-ID (`CameraSetController`, Test-Kamera). Der
Listenindex ist kein Schluessel mehr. Er wird aus der zuletzt gelesenen Geraeteliste abgeleitet
und gemeldet, und ein Befehl, der nur einen Index traegt, wird am Eingang des Backends einmal zu
dem Geraet an dieser Stelle aufgeloest.

**Die Schnittstelle.** `CameraSource` bekommt Aufrufe mit einer Kamera-Referenz (`CameraRef`:
stable key und der Index, der mitreist) fuer Wahl, Start, Satz, Programmkamera, Bild einer
Kamera und Wiederherstellung. Steuerserver und Programmschleife rufen nur noch diese. Ihre
Vorgaben gehen ueber den Index: ein Backend, das seine Sitzungen nach Listenplatz haelt
(Windows bis zu seinem Paket, der Stub), verhaelt sich wie vorher, ohne eine geaenderte Zeile.
Die Aufrufe nach Index bleiben, bis Windows umgezogen ist.

**Regeln, die damit gelten.**
- Mit stable key zaehlt das Geraet. Ein Schluessel, der nicht gelistet ist, wird abgelehnt und
  nie durch die Kamera am mitgeschickten Index ersetzt.
- Ein Kamerasatz bestimmt, welche Kameras offen sind, nicht, welche auf Sendung ist: das
  Programm bleibt bei einer Kamera, die offen bleibt. Oeffnet keine angefragte Kamera, wird
  nichts geschlossen. Enthaelt der Satz die Kamera auf Sendung nicht mehr, bleibt sie bis zum
  ersten Bild ihrer Nachfolgerin, hoechstens die Wartezeit des warmen Wechsels.
- Bild-in-Bild haelt ein Geraet. Der Einsatz einer Kamera, die nicht mehr offen ist, wird nicht
  gezeichnet.
- Alt und Neu (R10): die Bridge meldet `capabilities.meeting.camera_keys` (macOS). Der Index
  reist in jedem Befehl mit, solange es Bridges ohne das Flag gibt; alle neuen Felder in
  Antworten und Status sind zusaetzlich. Die Bridge merkt sich Kamera-Aufrufe fuer das
  Wiedereinspielen nach einem Helfer-Absturz mit dem stable key aus der Antwort des Helpers,
  auch wenn der Befehl nur einen Index trug.

**Bewusst so.**
- `camera_keys` nur unter macOS. Unter Windows wuerde der Steuerserver einen Schluessel zwar
  beim Aufruf zum Index aufloesen, aber die Sitzungen liegen dort nach Listenplatz und der
  Status nennt keine Geraete. Das Flag kommt dort mit dem Windows-Paket, nach der
  Geraetesitzung.
- Ein Befehl nur mit Index meint die Liste, die der Helper zuletzt gelesen hat, nicht eine
  neu gelesene: das ist die Liste, aus der die gemeldeten Indizes stammen. Sicher gegen eine
  geaenderte Liste ist nur der stable key.
- Die Tabellen nach Index im Zustand (Drehung, Plan-Grund) bleiben fuer Backends ohne
  Geraete-Namen bestehen und werden mit dem Windows-Paket geloescht.
- Nicht Teil dieses Schritts: ein Schnitt auf eine offene Kamera, die noch kein Bild geliefert
  hat, bewegt den Zeiger weiter sofort (Paket 3d), und ein Satz in anderer Groesse schliesst
  weiter zuerst (Paket 3a).

**Grenze des Nachweises.** ctest zeigt die Regeln mit umsortierter Liste an der Klasse, an
der Test-Kamera, am Steuerserver und in der Programmschleife. Nicht gezeigt ist, ob die
Geraete-ID einer echten Kamera ueber Abziehen, einen anderen Anschluss und Aufwachen gleich
bleibt (Messung M5 im Kamera-Labor); davon haengt ab, ob der stable key allein reicht. Der
Windows-Code wurde nicht gebaut.

## Nachtrag 2026-12-14: Kamera-Oeffnen blockiert nichts (Paket 3d, macOS)

**Entscheidung.** Regel R9 gilt im Helper: ein Befehl, der Kameras oeffnet (`camera.start`,
`camera.select`, `camera.open_set`), laeuft als Auftrag neben dem Steuer-Thread und wird
sofort beantwortet (`open_pending`, `open_job`). Den Ausgang liefert der Status
(`camera.open.status`, `camera_opens` in `state.get`). Die Bridge wartet darauf und
antwortet der Web-App weiter am Ende, mit denselben Ergebnissen, Fehlern und Zeitlimits.

**Wie.**
- Der Auftrag fuehrt den Code des Befehls unveraendert aus, nur auf einem Worker
  (`capture/camera_open_jobs.{h,cpp}`). Das Oeffnen selbst bleibt, was es seit ADR-0012 ist:
  die neue Kamera oeffnet neben der Kamera auf Sendung und uebernimmt mit ihrem ersten Bild.
  Moeglich ist das, weil die gemeinsame Kamera-Logik beim Oeffnen keine Sperre haelt
  (`CameraSetController`); ein Backend sagt selbst, ob es das kann
  (`CameraSource::opensBesideControl`).
- Ein Worker, eine Reihenfolge: die Auftraege laufen nacheinander, wie vorher die Befehle.
  Je Befehl und Kamera gibt es einen ausstehenden Auftrag; ein neuer ersetzt ihn.
- Der letzte Schnitt gilt. Ein Schnitt, der nach der Anfrage eines Starts kommt, haelt das
  Programm, auch wenn das Oeffnen spaeter fertig wird; die Kamera bleibt dann als Standby
  offen. Ohne diese Regel haette der Schnitt, der jetzt sofort antwortet, Sekunden spaeter
  wieder verloren.

**Alt und Neu (R10).**
- Der Helper antwortet nur dann sofort, wenn der Befehl `open_async: true` traegt. Eine
  aeltere Bridge sendet das Feld nicht und bekommt die Antwort am Ende, wie bisher.
- Die Bridge sendet das Feld immer. Ein aelterer Helper und ein Backend, das im
  Steuer-Thread oeffnet (Windows), uebergehen es und antworten am Ende; die Antwort sagt
  selbst, ob sie endgueltig ist (`open_pending`). Eine Versionspruefung gibt es nicht.
- Fuer die Web-App aendert sich an den Befehlen nichts. Neu sind nur zusaetzliche
  Statusfelder (`engine.camera_opens`) hinter `capabilities.meeting.camera_opens` (macOS).

**Bewusst so.**
- Kein zweiter Steuerkanal und keine parallelen Auftraege. Ein zweiter Kanal haette das
  Symptom behandelt (Gegenpruefung zum Plan); parallele Oeffnen haetten Faelle geschaffen,
  die kein Test heute abdeckt (zwei Saetze zugleich).
- Ein Oeffnen, das im Backend laeuft, wird nicht abgebrochen. "Ersetzt" heisst: sein
  Ergebnis zaehlt nicht mehr, der neue Auftrag laeuft danach. Nur `camera.stop` beendet ein
  laufendes Oeffnen.
- `camera_opens` nur unter macOS. Das Windows-Backend oeffnet im Steuer-Thread und ist auf
  Gleichzeitigkeit nicht geprueft; es kommt mit dem Windows-Paket dazu.
- Die Zeitlimits der Bridge zaehlen ab dem Beginn des Auftrags im Helper, nicht ab der
  Anfrage: so wie vorher die Wartezeit in der Warteschlange der Bridge nicht zaehlte.

**Was offen bleibt.**
- Ueber den Relay wartet ein Schnitt weiter hinter einem Kamerastart: alle
  `meeting_camera_*`-Befehle laufen in der Bridge in einer Spur (`meeting.camera`), und der
  Relay hat eigene Warte-Budgets. Die Spur zu teilen aendert die Befehls-Policy, die Relay
  und Web-App von Hand spiegeln; das gehoert zu Stufe 8 und braucht dort die Zustimmung des
  Owners. Bis dahin gilt R9 fuer den Status, die Zuschauer-Angebote, Stream-Deck-Tasten und
  alles, was lokal an die Bridge geht.
- Keying an und eine Drehung koennen selbst Kameras neu oeffnen und warten deshalb im
  Steuer-Thread auf ein laufendes Oeffnen. Das Neuoeffnen faellt mit Paket 3a weg.
- "Eine Kamera gilt erst nach ihrem ersten Bild als offen" (Schnitt auf eine Kamera ohne
  Bild, Audit MAC-9) ist nicht Teil dieses Schritts.

**Die Reihenfolge, in der verlangt wurde, gilt auch in der Bridge** (Review Runde 2).
Vor diesem Paket hielt die eine Warteschlange der Bridge die Reihenfolge; seit ein Oeffnen
daneben laeuft, muss sie an zwei Stellen ausdruecklich gehalten werden.
- Senden: ein Befehl darf an einem laufenden Oeffnen vorbei, nie an einem Befehl, der vor
  ihm verlangt wurde und noch auf ein Oeffnen wartet (`cameraCallInOrder`). Programm
  (Schnitt, Start, Wahl, Satz, Stopp) und Bild-in-Bild haben je eine eigene Reihenfolge und
  halten einander nicht auf. Verworfen: den wartenden Schnitt fallen lassen, sobald eine
  neuere Wahl kommt. Die Bridge muesste ihm dann eine Antwort erfinden, die der Helper nie
  gegeben hat.
- Stopp: geht sofort hinaus, wie seit diesem Paket; warten Befehle, die vor ihm verlangt
  wurden, folgt ihnen ein zweiter Stopp. Verworfen: den Stopp hinter die wartenden Befehle
  stellen. Er haette dann so lange gewartet wie das Oeffnen, auf das sie warten.
- Merken fuer das Wiedereinspielen nach einem Helper-Absturz: nach dem Platz in der
  Reihenfolge, in der verlangt wurde (`nextCameraCallOrder`), nicht nach der Reihenfolge
  der Antworten. Verworfen: die Antwort von Start und Wahl um die Programmkamera erweitern.
  Das haette den Helper und den gemeinsamen Steuerserver geaendert und einen aelteren Helper
  nicht abgedeckt; die Reihenfolge kennt die Bridge selbst.
- Die Programmkamera aus der Antwort eines Kamerasatzes (Review Runde 3): gemerkt mit dem
  Platz ihres Satzes oder, wenn neben dem Satz geschnitten wurde, mit dem Platz dieses
  Schnitts, den sie ersetzt. Sie ist der Stand des Moments, in dem der Satz stand. Was nach
  dem Satz antwortet und einen spaeteren Platz hat (ein Schnitt, der in der Bridge auf den
  Satz gewartet hat, ein Start oder eine Wahl als naechster Auftrag), ist die neuere Wahl;
  ein Start, der vor dem Schnitt neben dem Satz verlangt wurde, loescht sie nicht, weil er
  im Helper Standby bleibt. Verworfen: ein neuer Platz zum Zeitpunkt der Antwort (Runde 2).
  Der Schnitt, der auf den Satz gewartet hat, hatte dann den aelteren Platz und wurde nicht
  gemerkt; nach einem Helper-Absturz kam die falsche Kamera auf Sendung. Verworfen: immer
  der Platz des Satzes. Ein Schnitt auf eine Kamera, die der Satz geschlossen hat, waere die
  gemerkte Wahl geblieben, oder ein Start, der Standby blieb, haette die Programmkamera
  geloescht.

**Grenze des Nachweises.** ctest zeigt es mit einer Test-Kamera, die Sekunden zum Oeffnen
braucht, am Steuerserver ueber seinen Socket, an der Klasse und an der Test-Kamera; jest
zeigt die Bridge-Seite gegen einen nachgestellten Helper. Kein Geraet wurde geoeffnet: wie
lange ein echtes Oeffnen dauert und ob AVFoundation ein Oeffnen neben einem Schnitt ohne
Bildluecke uebersteht, ist nicht gemessen. Der Windows-Code wurde nicht gebaut.
