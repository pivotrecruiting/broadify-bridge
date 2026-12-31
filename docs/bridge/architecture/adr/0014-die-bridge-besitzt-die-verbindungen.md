# ADR-0014: Die Bridge besitzt die Verbindungen

- Status: akzeptiert (Umsetzung in Stufen; Stand je Stufe unten)
- Datum: 2026-12-11

## Kontext
Das Audit der Geräteverbindungen vom 2026-12-11 (ATEM über IP und USB, vMix, TriCaster, RØDECaster, Grafik-Ausgang
über DeckLink/UltraStudio, Programmquelle der Live-Vorschau) fand keine instabilen Geräteverbindungen, sondern eine
instabile Zuständigkeit:

- Was verbunden sein soll, stand an drei Stellen: in Dateien der Bridge, in den Kontoeinstellungen der Web-App und im
  `localStorage` des Browsers. Die Web-App verlor dabei die USB-Wahl des ATEM.
- Verbunden wurde erst auf ein Signal der Web-App (`mode_activate`), das an Bedingungen des Browsers hing (sichtbarer
  Tab, Buttons der gewählten Session) und bei Verlust nicht wiederholt wurde.
- Jede Verbindungsart hatte ihre eigene Wiederherstellung mit eigenen Regeln: der Mischer gab beim Start nach fünf
  Versuchen auf, der Ausgang nach sechs, die Programmquelle versuchte es einmal.
- Der gemeldete Status mischte „soll verbunden sein“ und „ist verbunden“. Die Bridge musste ihn verbiegen
  (`disconnected`, während sie still weiterprüft), damit die Web-App bedienbar blieb, die ihre Bedienung an
  `connecting` sperrt.

Der Product Owner verlangt Verbindungen wie bei Bitfocus Companion: Sie stehen, sobald die Bridge läuft, unabhängig
davon, ob eine Web-App geöffnet, sichtbar oder mehrfach geöffnet ist.

## Entscheidung
1. **Die Bridge besitzt die Verbindungen.** Sie führt die Liste der Verbindungen (heute je eine für Mischer,
   Grafik-Ausgang und Programmquelle; die Liste ist für mehrere je Art gebaut) und hält zu jeder fest, womit sie sich
   verbindet und ob sie verbunden sein soll. Beides liegt auf der Bridge und überlebt ihren Neustart.
2. **Soll und Ist sind getrennt.** `desired` entsteht durch ein Verbinden und endet nur durch ein Trennen des
   Anwenders. Die Phase sagt, was gerade ist: `connected`, `connecting` (ein Versuch läuft), `waiting` (soll verbunden
   sein, ist es nicht, der nächste Versuch ist geplant), `off` (soll nicht verbunden sein). Ein Fehler ist keine Phase,
   sondern eine Auskunft (`last_error`).
3. **Eine Überwachung für alle Verbindungsarten** (`ConnectionSupervisor`). Solange `desired` gilt, gibt sie nie auf:
   Versuche mit wachsendem Abstand bis 30 s, ohne Ende. Sie kennt einen billigen Vorab-Check („ist das Gerät da?“) und
   lässt sich wecken (Gerät angesteckt). Die Verbindungsart liefert nur einen Treiber: öffnen, schließen, „verloren“.
   Der Abstand beginnt erst wieder beim kürzesten, wenn eine Verbindung eine Mindestzeit gehalten hat
   (`stableAfterMs`: Mischer 10 s, Ausgang 30 s). Ein Gerät, das die Bridge direkt nach jedem Verbinden wieder
   hinauswirft, oder ein Hilfsprogramm, das beim Start abstürzt, wird so mit wachsendem Abstand versucht statt im
   Sekundentakt ohne Ende.
4. **Hintergrundversuche sind still.** Sie ändern den Zustand der Verbindung, erzeugen aber keine Fehler-Events und
   keine Hinweise. Ein Fehler-Event bleibt dem vorbehalten, was der Anwender selbst ausgelöst hat.
5. **Die Bridge verbindet beim eigenen Start**, was `desired` ist, ohne Web-App. `mode_activate` bleibt als Befehl für
   ältere Web-Apps erhalten und stößt nichts mehr an, was nicht ohnehin läuft.
6. **Ein Vertrag für den Zustand.** `ConnectionStateT` im Protokollpaket, das Event `connections_status`, der Befehl
   `connections_get`, und `connection_set_desired`, um eine eingerichtete Verbindung ohne erneute Angabe des Ziels
   ein- oder auszuschalten. Die Web-App zeigt diesen Zustand an und ändert `desired`; sie speichert keine eigenen
   Verbindungsdaten mehr.
7. **Die alten Events bleiben für ältere Web-Apps.** `engine_status` wird aus dem neuen Zustand abgeleitet: `waiting`
   erscheint dort nach den ersten Versuchen als `disconnected`, damit eine alte Web-App bedienbar bleibt.

## Folgen
- Ein Anwender, der einen Mischer oder Ausgang eingerichtet hat und ihn nicht mehr will, muss ihn einmal trennen.
  Ohne Trennen versucht die Bridge es weiter, auch in einem Meeting, still und ohne Hinweis. Für Geräte mit nur einem
  Nutzer gleichzeitig (ATEM über USB, UltraStudio) heißt das: Die Bridge belegt sie, sobald sie erreichbar sind.
- Die Web-App wird einfacher: ein Zustand, eine Quelle. Ihre Kontoeinstellungen für Mischer und Ausgang entfallen als
  Quelle der Wahrheit.
- Mehrere Mischer gleichzeitig sind im Zustand und in der Liste vorgesehen, aber nicht freigeschaltet: Buttons,
  Sessions und Stream Deck gehen weiter von einem Mischer aus.
- Der Klickweg bleibt über Relay und Cloud. Ein rein lokaler Befehlsweg ist nicht Teil dieser Entscheidung.

## Verworfen
- **Den Status weiter in der Bridge verbiegen** (Stufe 1 des Audits: aktive Versuche als `connecting`, danach
  `disconnected` mit `reconnect.probing`). Es hält die heutige Web-App bedienbar, sagt dem Anwender aber nicht, dass
  die Bridge weiterarbeitet. Bleibt nur als Ableitung für ältere Web-Apps (Punkt 7).
- **Die Web-App als Besitzer** (sie merkt sich das Soll und stellt es bei jedem Öffnen her). Das ist der heutige
  Zustand und die Ursache der Befunde: Ohne Browser steht nichts, und mehrere Browser konkurrieren.
- **Je Verbindungsart die eigene Überwachung behalten.** Jede hätte dieselben Fehler einzeln behoben bekommen.

## Umsetzung in Stufen
| Stufe | Inhalt | Stand |
|---|---|---|
| 1 | Zustandsmodell im Protokoll, diese ADR | umgesetzt |
| 2 | `ConnectionSupervisor`; der Mischer läuft darüber | umgesetzt |
| 3 | Verbindungsliste, `connections_status`, `connections_get`, `connection_set_desired`, Fähigkeit | umgesetzt für den Mischer |
| 4 | Verbinden beim Bridge-Start | umgesetzt für Mischer, Grafik-Ausgang und Programmquelle |
| 5 | Programmquelle und Grafik-Ausgang über dieselbe Überwachung (Ausgang mit Gerätesitzung) | umgesetzt für beide (nicht am Gerät geprüft) |
| 6 | Bridge-Dienst startet mit der App, startet nach Absturz neu, Schalter „Beim Anmelden starten“ | umgesetzt (Desktop-App; nicht an einer laufenden App geprüft) |
| 7 | Web-App liest den neuen Zustand; Relay stellt Events an jeden Browser zu | Web-App umgesetzt (auf `dev` seit 2026-12-11); Relay offen (Stand 2026-12-31: Events erreichen nur Browser auf derselben Fly-Maschine, Relay-PR #16 nicht gemergt) |
| 8 | Meeting-Kamera in der Liste; der Helfer wird nach einem Absturz ohne Ende neu gestartet, eine nicht geöffnete Kamera erneut versucht; eine Sitzung mit Kamera kommt nach einem Bridge-Neustart von selbst zurück (Entscheidung des Owners vom 2026-12-12; ändert ADR-0013) | umgesetzt (nicht am Gerät geprüft). Die Kamera bleibt beim Helfer-Manager; die Liste liest mit (`MeetingCameraConnectionTracker`) |
| 9 | Virtuelle Kamera in der Liste (`virtual_camera`): gewollt ab dem Scharfschalten, verbunden, wenn das System sie anbietet; gemeinsamer Baustein `DerivedConnectionTracker` für Einträge, deren Besitzer kein `ConnectionSupervisor` ist | gebaut (lokal), nicht am Gerät gesehen |
| 10 | Bitfocus Companion als eigene Verbindung neben dem Mischer (`companion`): Satellite-Sitzung über `ConnectionSupervisor`, beim Start wiederhergestellt, Auslösen über HTTP unabhängig davon (`docs/bridge/features/companion.md`) | gebaut (lokal), gegen einen nachgebauten Companion getestet, nicht gegen einen echten |

## Verweise
- Audit und Befunde: Bericht „Verbindungs-Audit 2026-12-11“ (nicht im Repo).
- `docs/bridge/features/engine-connection-lifecycle.md`, `docs/bridge/features/mode-activation.md`.
- Vertrag: `packages/protocol/src/index.ts` (`ConnectionStateT` und Nachbarn).
