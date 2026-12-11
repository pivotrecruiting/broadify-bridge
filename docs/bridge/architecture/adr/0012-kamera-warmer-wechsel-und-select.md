# ADR-0012: Meeting-Kamera – additiver Satz, warmer Wechsel, `camera.select` oeffnet

- Status: akzeptiert (Umsetzung macOS; Windows-Aufnahmepfad unveraendert)
- Datum: 2026-12-09

## Kontext
Der Klicktest des Product Owners (MacBook M1 Pro, interne plus externe USB-Kamera) zeigte zwei Dinge: Bild-in-Bild
einschalten und zwischen Kameras wechseln friert das Programm sekundenlang ein, und eine abgestuerzte externe Webcam
kam trotz Banner „Verbindung wird wiederhergestellt“ nie zurueck.

Ursache im macOS-Backend (`camera_avfoundation.mm`): `startSet` stoppte jede Session – auch die laufende
Programmkamera –, zaehlte alle Geraete und Formate neu auf und oeffnete die Kameras nacheinander, jede mit Mikrofon.
`camera.start` tat dasselbe fuer eine Kamera. `camera.select` setzte den Programmzeiger auf eine Kamera ohne Session;
schlug der folgende Start fehl, blieb das letzte Bild eingefroren auf Sendung. Laufzeitfehler und Geraeteabzug wurden
nur protokolliert, `reopen()` war nicht implementiert, der Bildstand-Reopen lief nur unter Windows, und die
Helper-Events erreichten die Bridge unter macOS nie (Start ueber `/usr/bin/open`).

## Entscheidung
1. **Der Kamerasatz ist additiv.** `startSet` behaelt jede offene Session mit gleichem Geraet und gleicher Groesse,
   oeffnet nur fehlende Kameras (parallel), schliesst nur nicht mehr angeforderte – und das erst, wenn die neuen laufen.
   Eine Session mit anderer Groesse oder anderem Geraet wird erst geschlossen, dann geoeffnet: ein Geraet laeuft nie
   zweimal mit verschiedenen Formaten. Die Programmkamera stoppt nie, solange sie im Satz bleibt.
2. **Der Programmwechsel ist warm.** Eine offene Kamera, die Bilder liefert, bekommt nur den Zeiger. Eine geschlossene
   wird neben der laufenden Programmkamera geoeffnet; der Zeiger wandert mit dem ersten Bild (hoechstens 4 s). Schlaegt
   das fehl, bleibt die alte Kamera auf Sendung, die Antwort ist ein sichtbarer Fehlercode mit Grund, der Zustand folgt
   dem Backend (kein `camera_running: false`, kein `-1`). Andere offene Kameras bleiben warm; `camera.stop` schliesst alle.
3. **Der Programmzeiger zeigt nie auf eine Kamera ohne Session.** `camera.select` bei laufender Kamera oeffnet die
   gewaehlte Kamera auf Verlangen wie `camera.start` (Antwort `opened: true`) statt nur den Zeiger zu bewegen; ohne
   laufende Kamera merkt es wie bisher die Kamera fuer den naechsten Start (`opened: false`). Die Alternative – `select`
   bei laufender Kamera abzulehnen – haette den Ablauf „select, dann start“ der Web-App gebrochen; die Alternative, den
   Zeiger weiter blind zu setzen, war der Fehler.
4. **Wiederherstellung unter macOS ueber den stable key mit Backoff** (0,5/1/2/5 s, unbegrenzt bis `camera.stop`) nach
   Laufzeitfehler, Geraeteabzug oder Bildstand; der Geraete-Connect weckt den Reopen sofort. Jede offene Kamera wird
   ueberwacht (Programm, PiP, Standby; Nachtrag 2026-12-10). Der Fehler steht sticky in `state.get`, bis der Reopen
   gelingt. Der Windows-Pfad bleibt, wie er ist (`recoverCamera` leitet dort auf das bestehende `reopen()`; die
   Bildstand-Wiederherstellung ist dort standardmaessig aus).
5. **Helper-Events erreichen die Bridge auch ohne stdout.** Der Helper haelt einen Ring der letzten Event-Zeilen und
   liefert sie in `state.get` (`events_after_seq` → `helper_events`); die Bridge liest ihn nur, wenn stdout nicht
   verbunden ist, und behandelt die Zeilen wie stdout-Zeilen.
6. **Mikrofon nur fuer den Auto-Director**, nie blockierend auf die Freigabe; `denied`/`restricted` lehnt den Director
   sichtbar ab (`auto_director_microphone_denied`).
7. **Replay nach Absturz** loescht veraltete Programm-Entscheidungen: ein `cameraStart` loescht `cameraSelect` und
   `cameraProgramSelect`, ein `cameraOpenSet` zusaetzlich `cameraStart`; `select` und `program_select` ersetzen einander.
8. **Kontrakt bleibt additiv**: `state.get` bekommt `active_camera_stable_key`, `cameras_open`, `pip_camera_stalled`,
   `microphone_permission_status`, `helper_events`; `camera.select` bekommt `opened`. Nichts Bestehendes aendert Form.

## Nachtrag 2026-12-10: Bildstand-Wiederherstellung, Auftraege, Aufwachen
Das Audit zeigte: der Bildstand-Reopen aus Punkt 4 griff nie. Die Schleife setzte den Fensterzaehler bei jedem Takt
ohne neues Fenster zurueck (Audit MAC-4). Steuerbefehle loeschten `camera_stalled`, waehrend das Bild stand, und der
Reopen-Worker oeffnete Geraete ohne Absprache mit den Steuerbefehlen.

- **Eine Ueberwachung je offener Kamera** (`pipeline/camera_stall_watch.h`). Nur ein echtes Bild beendet einen
  Stillstand. Gezaehlt wird nur Zeit, in der die Schleife taktet. Schwellen wie zuvor: 1,5 s gemeldet, Reopen nach zwei
  Fenstern, dann 5/10/20/30 s. Kein Zaehlen, solange fuer die Kamera ein Oeffnen ansteht.
- **Die Schleife ist der einzige Schreiber** von `camera_stalled` und `pip_camera_stalled`.
- **Eine Regel fuer Auftraege** (`capture/camera_reopen_policy.h`, macOS): ein Auftrag je Geraet; Steuerbefehle warten
  einen laufenden Versuch ihres Geraets ab (ein Kamerasatz oder ein Neuplanen: jeden) und oeffnen dann allein; eine
  uebernommene Session beendet den Auftrag; ein Fehlschlag hinterlaesst immer den naechsten Versuch.
- **Aufwachen und Entsperren** oeffnen nichts mehr neu (`camera.wake` statt `camera.reopen`): nur eine Schonfrist von
  3 s fuer die Ueberwachung.
- **Schalter fuer das erste Release**: `BROADIFY_MEETING_STALL_RECOVERY` (`--stall-recovery`), an unter macOS, aus
  unter Windows bis zum Umbau des Windows-Backends nach einer Messung am Geraet.

Details: `docs/bridge/features/meeting-camera-lifecycle.md`, Abschnitt "Wiederherstellung". Nicht am Geraet gemessen.

## Nachtrag 2026-12-11: Anlauf-Schonfrist und laengeres Warten des Reopens
Am Geraet zeigte sich: eine USB-Kamera kann nach jedem Start ihres Bildstroms mehrere Sekunden bis zum ersten Bild
brauchen und in den ersten Sekunden Pausen machen. Die Ueberwachung meldete sie 1,5 s nach dem Oeffnen als haengend
und oeffnete sie nach 3 s neu; der Reopen wartete 4 s auf das erste Bild und startete den Strom danach von vorn. So
kam die Kamera nie. Ohne Wiederherstellung lief sie.

- **Anlauf-Schonfrist** (`capture/camera_startup_grace.h`): jede neue Session wird fuer sich beurteilt; bis 15 s nach
  ihrem Start (der Strom laeuft im geplanten Format, nicht das Oeffnen davor) und mindestens bis 8 s nach ihrem ersten
  Bild zaehlt die Ueberwachung nicht, und `camera.start` startet sie nicht neu. Danach gelten die Schwellen oben. Ein
  Start, der nicht zurueckkehrt, haelt die Frist hoechstens 20 s nach dem Oeffnen auf (`kCameraSessionStartBudget`).
  Nur fuer Backends, die ihre Sessions melden (macOS); Windows bleibt unveraendert.
- **Reopen wartet 15 s** auf das erste Bild (`kCameraReopenFirstFrameTimeout`), je Geraet: die Versuche anderer Kameras
  laufen derweil weiter.
- **Warmer Wechsel mit ausstehendem Umschalten:** der Steuerbefehl wartet weiter hoechstens 4 s, weil er den
  Steuerkanal haelt. Kommt das erste Bild spaeter, bleibt die neue Session als offene Standby-Kamera bestehen, die
  Antwort traegt `switch_pending: true`, und das Programm wechselt mit dem ersten Bild bis zum Ende der Schonfrist
  (mindestens bis zum Ende der 4 s des Befehls) von selbst; sonst wird der Wechsel aufgegeben
  (`camera_first_frame_timeout`), auch ohne jedes Bild. Eine offene Standby-Kamera, die noch
  anlaeuft, wird beim Waehlen nicht mehr geschlossen (`SwitchOnFrame`). Vorher schloss der Wechsel die Session nach
  4 s, und jedes erneute Waehlen startete die Kamera neu. Jede andere ausdrueckliche Programmwahl beendet den
  ausstehenden Wechsel, auch `camera.select` und `camera.start` der Kamera auf Sendung
  (`camera_program_switch_cancelled`): Die Web-App waehlt mit `camera.start`, und Abbrechen ist die sichere Richtung.
  Ein aelterer Web-Stand, der `camera.start` in Verbindungsablaeufen wiederholt, kann einen Wechsel abbrechen; dann
  bleibt das Programm, und der Bediener waehlt erneut. Bis zum
  Wechsel bleibt der Erfassungsplan der Kamera auf Sendung der Programmplan; Keying prueft auch den wartenden Plan
  (4K nur ohne Keying). Der Auto-Director hoert eine Kamera erst, wenn sie ein Bild hat und kein Wechsel auf sie
  wartet.
- **Die Wiederherstellung bleibt an.** Sie ist der Weg, eine Kamera zurueckzuholen, die eine andere App umgestellt hat:
  der Reopen setzt unser Format erneut.
- **Ehrlicher Fehlertext:** ist die Wiederherstellung aus, verspricht der Fehler zu `camera_stalled` keine mehr.

## Alternativen
- `camera.select` bei laufender Kamera ablehnen (`camera_select_not_open`): klar, aber bricht den bestehenden
  Web-Ablauf; verworfen.
- Beim warmen Wechsel die alte Kamera schliessen: spart USB-Bandbreite, kostet beim Zurueckwechseln wieder Sekunden;
  verworfen, da genau dieser Wechsel langsam war. Bei Bedarf kann die Web-App den Satz mit `camera.open_set`
  verkleinern.
- Event-Log-Datei der Bridge tailen statt Ring in `state.get`: zweiter Leser auf einer Datei, Rotation und
  Zeilenpuffer in der Bridge; der Ring fuellt die bestehende Poll-Schleife ohne neue Fehlerwege.

## Folgen
- Mehr offene Sessions gleichzeitig (zwei bis drei Kameras) kosten USB-Bandbreite und etwas CPU; dafuer kein
  Bildstand beim Wechsel und beim Einschalten von PiP.
- Zwei Sessions auf einem Geraet gibt es nur im Fall „anderes Geraet, gleicher Index“ nicht; die Groessenaenderung
  (Keying an/aus) friert die Programmkamera weiterhin kurz ein – bewusst.
- Nicht am Geraet gemessen: der warme Wechsel und der parallele Start wurden nur gebaut und per Unit-Test geprueft
  (kein Helper-Start in der Entwicklungsumgebung); Test am MacBook mit externer USB-Kamera steht aus.
- Doku: `docs/bridge/features/meeting-camera-lifecycle.md`, Status-Kontrakt, Relay-Protokoll, `output-helper.md`.
