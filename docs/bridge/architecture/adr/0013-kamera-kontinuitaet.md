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
