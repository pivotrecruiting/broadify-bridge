# ADR-0010: Meeting: Aufnahmeformat und Fähigkeiten

- Status: akzeptiert (Fähigkeitsmodell, Probe, Neustart-Regel, die Codecs des macOS-Recorders und 50/60 fps unter
  macOS umgesetzt; HEVC unter Windows, 4K und 50/60 fps unter Windows folgen in eigenen Schritten; der Windows-Teil
  von Probe und Recorder ist nicht auf Windows-Hardware geprüft, 50/60 fps sind am Gerät noch nicht gemessen; 4K ohne
  Keying unter macOS ist umgesetzt und seit 2026-12-09 ohne Schalter freigegeben, am Gerät nicht gemessen, siehe
  Nachtrag vom 2026-11-24 und Nachtrag „Freigabe des 4K-Programms" vom 2026-12-09; Grafik-Formatwächter umgesetzt,
  siehe Nachtrag „Grafik-Formatwächter" vom 2026-11-26;
  4K-Kamerabild im Hochformat und Kameradrehung sind unter macOS umgesetzt, am Gerät nicht gemessen, siehe Nachtrag
  vom 2026-11-26 und `docs/bridge/architecture/meeting-portrait-camera-design.md`, Abschnitt 13)
- Datum: 2026-11-22
- Nachtrag: Conference removed 2026-12 – den unten erwähnten Conference-Modus gibt es nicht mehr.

## Kontext
Das Meeting-Programm und seine Aufnahme sind heute fest: Programm 1920×1080 (oder 1080×1920, ADR-0007) mit 30 fps,
Aufnahme H.264 in `.mp4`. Bildrate, Auflösung und Codec sollen einstellbar werden (H.264, HEVC, ProRes; 25/30/50/60 fps;
bis 4K). Was davon geht, hängt am Rechner: ProRes- und HEVC-Hardware gibt es nicht überall, unter Windows gibt es keinen
lizenzierten ProRes-Encoder, und die Windows-Kamera ist auf 1080p und 30 fps begrenzt
(`capture/camera_mediafoundation.cpp`, `clampCameraCaptureRequest`). Die Web-App kann das nicht aus Plattform oder
Versionsnummer erraten.

Zwei Lücken im bisherigen Vertrag kamen dazu:

- `meeting_engine_start` verglich bei laufender Engine nur Breite und Höhe (ADR-0007: „Verglichen werden Breite und
  Höhe, nicht die Bildrate"). Ein Start mit anderer Bildrate war erfolgreich und ließ die alte Bildrate stehen – solange
  die Web-App immer 30 fps sendet, fällt das nicht auf; mit einstellbarer Bildrate wäre es ein stiller Fehler.
- Das Start-Schema nimmt jede Größe bis 7680×4320 und jede Bildrate bis 240 an, auch wenn dahinter kein geprüfter Pfad
  steht.

## Entscheidung
- **Fähigkeiten statt Plattform-Weichen.** `get_status.capabilities.meeting` (`MeetingCapabilitiesT`,
  `packages/protocol`) bekommt zwei optionale Felder; Vorbild ist `LiveProgramCapabilitiesT.recording`:
  - `program_formats { max_width, max_height, fps[] }` – was `meeting_engine_start` annimmt. Die Grenzen gelten für das
    Querformat; ein Hochformat wird mit vertauschten Kanten gemessen und braucht weiter `program_portrait`.
  - `recording { codecs[{ codec, container, max_height, max_fps }], upload_copy }` – was der Recorder auf diesem Rechner
    schreiben kann. `codec` ist `MeetingRecordingCodecT` (`h264`, `hevc`, `prores_422_lt`, `prores_422`,
    `prores_422_hq`), `container` folgt aus dem Codec (`mp4` oder `mov`).

  Beide Felder sind optional: ältere Bridges liefern sie nicht, ältere Web-Apps ignorieren sie. Die Web-App behandelt
  ein fehlendes Feld als „nicht unterstützt" und sendet neue Parameter nur, wenn die Fähigkeit gemeldet ist.
- **Gemeldet wird die Schnittmenge aus „kann der Recorder" und „kann der Rechner".** Eine benannte Liste
  (`MEETING_RECORDER_SUPPORTED_CODECS`, `services/meeting/meeting-capabilities.ts`) hält je Plattform fest, welche
  Codecs der Recorder schreibt: unter macOS H.264, HEVC und ProRes 422 LT/422/HQ, unter Windows nur H.264. Ein Codec
  erscheint nur, wenn er dort steht **und** die Probe einen Hardware-Encoder dafür gefunden hat. Die Liste wächst mit
  dem Recorder (siehe „Nachtrag: Codecs und Container").
- **Nur Hardware-Encoder, kein stiller Software-Rückfall** – dieselbe Doktrin wie beim Live-Programm und der
  PGM-Aufnahme (ADR-0002/0006/0009), jetzt auch für den Meeting-Recorder. Ein Codec ohne Hardware-Encoder wird nicht
  angeboten, statt auf der CPU zu laufen und Keyer und Programm das Zeitbudget zu nehmen. Die Doktrin gilt für das,
  was gemeldet wird, und unter macOS auch für den Recorder selbst: er verlangt für jeden Codec einen Hardware-Encoder
  und lehnt sonst mit Fehlercode ab (Nachtrag). Unter Windows schreibt der Recorder H.264 weiter über den Sink Writer
  mit `MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS` und wählt seinen Encoder noch nicht ausdrücklich; das kommt mit dem
  Windows-Schritt.
- **Eine Probe im Helper, ein Ergebnis je Bridge-Lauf.** `meeting-helper --probe-recording` gibt eine JSON-Zeile aus
  (`recording_probe`: `backend`, `ok`, `encoders[{ codec, name, vendor? }]`) und beendet sich, ohne Engine oder Gerät zu
  starten – nach dem Vorbild von `pgm-helper --probe`. macOS liest die VideoToolbox-Encoder-Liste und behält die
  hardwarebeschleunigten Encoder für H.264, HEVC und ProRes 422 LT/422/HQ. Windows zählt mit `MFTEnumEx`
  (`MFT_ENUM_FLAG_HARDWARE`) die Encoder-MFTs für H.264 und HEVC auf, in der Reihenfolge von
  `live_stream/mf_encoder_policy.h`; ProRes wird dort nie gemeldet. Der plattformneutrale Teil (Ergebnis, JSON) liegt
  in `recorder/recording_probe.{h,cpp}` und ist per ctest abgedeckt. `ok: false` heißt „Enumeration gescheitert", eine
  leere Liste mit `ok: true` heißt „kein Hardware-Encoder". Windows zählt H.264 und HEVC unabhängig voneinander auf:
  scheitert die Enumeration eines Codecs, fehlt nur dieser Codec; `ok: false` gibt es erst, wenn beide scheitern.
  `MeetingHelperManager.probeRecordingEncoders()` startet die Probe beim ersten `get_status` als eigenen Prozess mit 5 s
  Timeout und prüft die Zeile mit zod. Ein Ergebnis und ein endgültiges Scheitern (Helper fehlt, unlesbare oder zu
  lange Ausgabe, Enumeration gescheitert) gelten für den ganzen Bridge-Lauf. Ein vorübergehendes Scheitern (Timeout,
  Startfehler) wird wiederholt, insgesamt höchstens drei Läufe (`MEETING_RECORDING_PROBE_MAX_ATTEMPTS`): nur der erste
  `get_status` wartet auf die Probe; spätere Aufrufe stoßen die Wiederholung im Hintergrund an, antworten sofort ohne
  `recording`, und der Aufruf nach einer geglückten Wiederholung trägt das Feld. Solange kein Ergebnis vorliegt, fehlt
  `recording`, und die Bridge schreibt je gescheitertem Lauf eine Warnung mit dem Grund. Die Probe kann `get_status`
  nicht scheitern lassen. Sie ist nie Teil von `start()`: dieser Pfad muss ohne `await` bleiben (ADR-0007).
- **`program_formats` meldet den geprüften Rahmen, nicht das technisch Mögliche:** 1920×1080 mit 25 und 30 fps, auf
  allen Plattformen (`MEETING_PROGRAM_FORMAT_LIMITS`). 1080p ist die Größe, für die virtuelle Kamera und Windows-Kamera
  gebaut sind; 25 und 30 fps liegen innerhalb der 30-fps-Grenze der Windows-Kamera, und alle Takte der Pipeline
  (Programm, Keyer-Budget, Recorder, Keyframe-Abstand) leiten sich aus der Start-Bildrate ab. 4K und 50/60 fps werden
  erst gemeldet, wenn sie am Gerät gemessen sind. `program_formats` hängt nicht an der Probe und wird immer gemeldet.
- **Der Engine-Start prüft gegen `program_formats`.** Ein Start außerhalb wird mit dem neuen, stabilen Fehlercode
  `meeting_program_format_unsupported` abgelehnt – nach der Hochformat-Prüfung, vor jeder Änderung und unabhängig davon,
  ob eine Engine läuft (ein Neustart würde das Format nicht möglich machen).
- **Die Bildrate erzwingt einen Neustart.** Das löst die Aussage aus ADR-0007 ab: verglichen werden Breite, Höhe **und
  Bildrate** (`isSameProgramFormat`, vorher `isSameProgramGeometry`). Ein Start mit anderer Bildrate bei laufender
  Engine – oder während ein Start mit anderer Bildrate noch läuft – wird mit `meeting_engine_restart_required`
  abgelehnt. Alles Übrige aus ADR-0007 bleibt: die Bridge startet nie selbst neu, eine Ablehnung ändert nichts, läuft
  eine Aufnahme, nennt die Fehlermeldung das.

## Nachtrag: Codecs und Container (2026-11-22)
Der macOS-Recorder schreibt jetzt alle Codecs des Vertrags; der Codec wird je Aufnahme gewählt.

- **Der Codec bestimmt Container und Ton.** H.264 (High) und HEVC (Main, Sample-Entry `hvc1`, damit QuickTime und
  Apple-Player die Datei öffnen) gehen mit AAC in `.mp4`; ProRes 422 LT/422/HQ geht mit 24-Bit-PCM in `.mov`. Je Seite
  hält genau eine Tabelle das fest – `MEETING_RECORDING_CODEC_FORMATS` (`services/meeting/meeting-recording-codecs.ts`)
  und `kRecordingCodecFormats` (`recorder/recording_codec.h`) –, und ein Test vergleicht beide Zeile für Zeile.
  Pfadprüfung, Standardpfad und Speichern-Dialog lesen die Endung aus der Bridge-Tabelle; die Endung muss zum Codec
  passen.
- **`codec` ist ein optionaler Parameter** von `meeting_recording_start`, `meeting_recording_toggle` und
  `meeting_recording_pick_path`. Ohne ihn bleibt es bei H.264 in `.mp4`: so starten ältere Web-Apps und die
  REC-Taste des Stream Decks, wie die Web-App sie heute einrichtet (ohne Codec in der Payload; eine Tastenbelegung mit
  `codec` würde wie ein Start geprüft und befolgt). Ein angegebener Codec muss in
  `capabilities.meeting.recording.codecs` stehen, sonst lehnt die Bridge mit `meeting_recording_codec_unsupported` ab,
  bevor der Dialog aufgeht oder der Helper gefragt wird – auch bei einem Namen, den diese Bridge nicht kennt. Ein
  Start ohne `codec` wird nicht an den Fähigkeiten geprüft, damit die Aufnahme nicht von der Probe abhängt. Ein Toggle
  liest die Payload nur, wenn er eine Aufnahme startet: stoppen kann er immer.
- **Der macOS-Recorder verlangt Hardware und fällt nicht zurück.** Er fragt vor dem Anlegen der Datei die
  VideoToolbox-Encoder-Liste (dieselbe Enumeration wie die Probe) und setzt an jedem Video-Eingang
  `kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder`. Gemessen (M1 Pro): `AVAssetWriter` wertet die
  Vorgabe in `startWriting` aus und scheitert dort mit `kVTCouldNotFindVideoEncoderErr`, wenn sie nicht erfüllbar ist –
  für H.264, HEVC und ProRes. Beides führt zu `meeting_recording_codec_unsupported`. Das gilt auch für den Start
  ohne `codec`: auf einem Mac ohne H.264-Hardware (praktisch nur virtuelle Maschinen) wird er jetzt abgelehnt, wo der
  Writer vorher in Software encodiert hätte. Grenze: `AVAssetWriter` nennt den
  benutzten Encoder nicht; geprüft ist, dass die Vorgabe durchgesetzt wird, nicht der Name des Encoders.
- **Datenrate je Codec** in der gemeinsamen Policy (`helper_common/recording_encode_policy.h`): H.264 unverändert
  (0,35 bit/px, 2–40 Mbit/s; die PGM-Aufnahme nutzt dieselbe Funktion und bekommt dieselben Werte), HEVC 60 % davon,
  ProRes nach Apples veröffentlichten Zielraten (102/147/220 Mbit/s bei 1080p29,97, skaliert mit Pixeln und Bildrate;
  der Encoder bekommt keine Bitrate). 60 % statt der oft genannten 50 %, weil der Recorder in Echtzeit, in Hardware und
  ohne Bild-Umsortierung encodiert. Die 40-Mbit/s-Grenze bleibt, bis 4K gemeldet wird.
- **Freier Speicher im Verhältnis zur Datenrate:** ein Start braucht Platz für fünf Minuten zur erwarteten Datenrate
  des Codecs (H.264 1080p30 rund 0,8 GB, ProRes 422 HQ rund 8,3 GB) statt fest 500 MB; sonst
  `recording_disk_space_low` mit benötigten und freien Bytes. Der Code ersetzt `disk_full`; als Meldung (`error`)
  bleibt `disk_full` stehen, weil Web-Apps vor diesem Code nur dieses Wort kennen und es auch in der Meldung suchen.
- **Stopp-Zeiten:** `meeting_recording_stop` ist in der Bridge-Policy mit 35 s Relay-Timeout und 30 s lokaler SLA
  deklariert wie `pgm_recording_stop`. Vorher (12 s / 8 s) lag beides unter dem Abschluss der Datei (bis 15 s) und dem
  RPC (20 s). Die Bridge bricht selbst keinen Befehl ab (die SLA löst nur eine Warnung im Log aus); wirksam wird die
  Zeit erst mit passenden Einträgen für `meeting_recording_stop` und `meeting_recording_toggle` in den Tabellen des
  Relay-Dienstes und der Web-App.
- **Windows:** der Recorder nimmt dieselbe Anfrage (`RecordingRequest`) entgegen, schreibt nur H.264 und lehnt jeden
  anderen Codec mit `meeting_recording_codec_unsupported` ab. ProRes wird es dort nicht geben.

Verworfen: **der Stream-Deck-Taste den zuletzt in der Web-App gewählten Codec geben** – die Wahl liegt in der Web-App
und nicht in der Bridge; die Bridge müsste sie speichern oder erraten. (Abgelöst durch den Nachtrag „Jede Aufnahme ist,
was eingestellt ist": die Web-App schreibt den Codec in die Tastenbelegung, die die Bridge ohnehin speichert.) **Jede Endung annehmen und den Container aus
der Endung ableiten** – dann hätten Endung und Codec zwei Quellen. **Software-ProRes auf Macs ohne ProRes-Hardware**
– siehe Doktrin.

## Nachtrag: Jede Aufnahme ist, was eingestellt ist; 50/60 fps unter macOS (2026-11-22)
Vorgabe des Auftraggebers: Eine Aufnahme muss das sein, was eingestellt ist – egal, wie sie gestartet wird. Dazu 50 und
60 fps für das Meeting-Programm (und damit die Aufnahme) unter macOS.

- **Ablehnen, nie ausweichen.** Kann der eingestellte Codec in diesem Moment nicht aufgenommen werden, wird der Start
  mit `meeting_recording_codec_unsupported` abgelehnt. Kein Auslöser nimmt je einen anderen Codec auf als den
  eingestellten; es gibt keinen Rückfall auf H.264. Begründung: Ein Hinweis lässt sich am Stream Deck nicht
  garantieren (die Taste hat keinen Text, die Web-App kann geschlossen sein) – ein Rückfall wäre dort still. Eine
  Ablehnung ist mit dem Vorhandenen sofort sichtbar (Taste blinkt rot, REC geht nicht an, Fehlerzeile bzw. Meldung in
  der Web-App). Eine Datei im falschen Codec fällt erst Stunden später auf und ist nicht reparierbar; ein abgelehnter
  Start ist mit einem Klick auf der Format-Seite behoben.
- **Eine Quelle, ein Schiedsrichter.** Quelle ist der auf der Format-Seite der Web-App gespeicherte Codec; die Bridge
  speichert keine Aufnahme-Einstellung. Es gibt zwei Auslöser: den Aufnahme-Knopf der Web-App (`codec` in
  `meeting_recording_pick_path` und `meeting_recording_start`) und die REC-Taste des Stream Decks
  (`meeting_recording_toggle`, läuft in der Bridge ohne Web-App). Für die Taste schreibt die Web-App den Codec in die
  Payload der Tastenbelegung und überträgt die Belegung (`streamdeck_configure`); die Bridge speichert die Belegung
  ohnehin, die Taste nimmt also auch bei geschlossener Web-App und nach einem Bridge-Neustart den eingestellten Codec.
  Kein neuer Befehl, keine neue Ablage. Schiedsrichter für alle drei Befehle ist die Codec-Prüfung der Bridge
  (`gateRequestedRecordingCodec`): Der Codec muss gemeldet sein **und** das laufende Programm abdecken
  (`max_height`, `max_fps`). Die Ablehnung trägt `data { codec, reason }` mit `encoder_unavailable`,
  `program_format_exceeded` oder `encoders_unknown`. Ist die Probe noch nicht entschieden, wartet die Prüfung auf den
  laufenden Versuch (höchstens 5 s) und stößt ihn an, wenn keiner läuft. Ohne `codec` bleibt es bei ungeprüftem
  H.264. Bekannte Grenze: Die Kopie in der Tastenbelegung erneuert nur eine Web-Sitzung, die mit dieser Bridge
  verbunden ist.
- **Zustand der Probe im Vertrag.** `capabilities.meeting.recording_probe` ist `pending`, `done` oder `failed`; bisher
  hieß ein fehlendes `recording` beides, „prüft noch" und „gescheitert". `recording` steht genau bei `done`. Eine
  Plattform ohne Recorder meldet `done` mit leerer Liste. `streamdeck_error` trägt zusätzlich `error_code`.
- **50 und 60 fps unter macOS, Windows bleibt bei 25/30.** `program_formats.fps` ist je Plattform
  (`MEETING_PROGRAM_FORMAT_LIMITS`): macOS `[25, 30, 50, 60]`, sonst `[25, 30]`. `max_fps` je Codec ist das Minimum aus
  Plattform-Höchstwert und einer eigenen Grenze je Codec (`MEETING_RECORDER_CODEC_MAX_FPS`, macOS überall 60, Windows
  `h264` 30). Hält ein Codec eine Rate am Gerät nicht, wird genau dort ein Wert gesenkt. Die Ebenen-Renderer werden
  beim Engine-Start mit der angeforderten Bildrate vorgewärmt statt fest mit 30.
- **Die 40-Mbit/s-Grenze bleibt.** `recorderVideoBitrateBps` wird nicht angefasst (die PGM-Aufnahme nutzt sie und
  darf sich nicht ändern). H.264 1080p50 liegt mit 36,3 Mbit/s darunter, 1080p60 wird auf 40 Mbit/s gehalten statt
  43,5 (0,32 statt 0,35 bit/px); HEVC 21,8 / 24 Mbit/s; ProRes skaliert linear (HQ 1080p60 rund 440 Mbit/s, rund
  198 GB je Stunde). Begründung: Die lineare Regel teilt bei hohen Bildraten zu viel zu, weil sich aufeinanderfolgende
  Bilder weniger unterscheiden; 8 % unter dem Regelwert sind nicht sichtbar. Keyframe-Abstand bleibt 2 s, die
  Speicherplatz-Regel bleibt fünf Minuten zur erwarteten Datenrate (ProRes HQ 1080p60: rund 16,5 GB).
- **Virtuelle Kamera und Vorschauen bekommen über 30 fps jedes zweite Bild** (60 → 30, 50 → 25; `outputDivisor`). Die
  macOS-Erweiterung gibt fest 30 Hz aus, Teams und Zoom begrenzen ohnehin auf 30. Ausgedünnt wird an der einen Stelle,
  die `PreviewFrameStore` füllt – das trifft Rohbild-Strom der virtuellen Kamera, WebRTC-Programmstrom (Encoder mit
  der halben Rate) und MJPEG-Vorschau; der Recorder bekommt jedes Bild. 50 → 25 statt 50 → 30, weil jedes zweite Bild
  gleichmäßige 40-ms-Schritte ergibt (das, was ein 25-fps-Programm der Erweiterung heute schon liefert); 50 → 30
  bräuchte ein ungleichmäßiges 20/40-ms-Muster, das der freilaufende Takt der Erweiterung noch einmal abtastet. Die
  Regel ist zeitbasiert, nicht „jeder zweite Takt": Mit einer 30-fps-Kamera im 60-fps-Programm können alle neuen
  Bilder auf ungerade Takte fallen.
- **Auflösung vor Bildrate bei der Kamera; das Programm behält seine Rate.** Liefert die Kamera die Rate nicht in der
  angeforderten Größe, nimmt die Auswahl über 30 fps die halbe Rate in dieser Größe (60 → 30, 50 → 25, `half_rate`),
  bevor sie auf eine kleinere Größe mit voller Rate ausweicht. Hat die Kamera
  auch die halbe Rate nicht (1080p30 + 720p60 im 50-fps-Programm), bleibt sie bei der nächstliegenden Rate in der
  angeforderten Größe (1080p30) statt auf 720p60 zu wechseln; die Bildwiederholung ist dann ungleichmäßig. Jedes Kamerabild steht dann zweimal im Programm;
  Grafik, Bildschirm und Medien laufen mit voller Rate. Nichts wird abgelehnt. Der Helper meldet das Format der
  Programmkamera als `engine.camera_format`, die Web-App zeigt einen Hinweis.
- **Keyer:** keine Änderung an Stufen oder Budget (die Regelung dazu gibt es nur unter Windows). Die Haltezeiten bei
  Masken-Aussetzern zählen Keyer-Läufe und werden verdoppelt, wenn der Keyer öfter als 30-mal je Sekunde läuft, damit
  sie gleich lang bleiben. Ob der Keyer 16,7 ms je Bild hält, ist eine Messung am Gerät (Ergebnis: nein, siehe
  Nachtrag „Keying nur bis 30 fps").

Verworfen: **H.264 mit Hinweis statt Ablehnung** – siehe oben. **Den Codec in der Bridge speichern** – zweite Quelle
neben der Web-Datenbank. **Die Bitraten-Grenze für 1080p60 anheben** – ändert die gemeinsame Funktion und damit die
PGM-Aufnahme. **50 → 30 für die virtuelle Kamera** – ungleichmäßiges Muster. **Bei einer Kamera ohne 50/60 fps das
Programm ablehnen oder die Programmrate senken** – die Aufnahme soll die eingestellte Rate haben, Grafik und
Bildschirminhalte profitieren auch ohne schnelle Kamera.

Nur am Gerät prüfbar; Stand nach dem Gerätetest im Nachtrag „Keying nur bis 30 fps": Keyer bei 60 fps, je Codec eine
Aufnahme mit 1080p50 und 1080p60 aus der laufenden Engine, das 16,7-ms-Raster der Programmschleife unter Last,
virtuelle Kamera in Teams/Zoom bei 50/60 fps.

## Nachtrag: Keying nur bis 30 fps (2026-11-22)
Gerätetest auf einem M1 Pro: Ein Lauf des Keyers (fused CoreML MODNet) dauert rund 22 ms. Ein 60-fps-Programm hat
16,7 ms je Takt; mit Keyer erreichte es rund 31 Takte je Sekunde (27 bis 31 über die Läufe), und die Aufnahme enthielt
doppelte Bilder. Ohne Keyer hielt dasselbe Programm 59,97 fps. Die Aufnahme selbst hatte in allen Codecs bei 25, 30,
50 und 60 fps die eingestellte Bildrate.

Entscheidung des Auftraggebers: **50 und 60 fps gibt es nicht zusammen mit Keying.** Wird Keying bei 50/60 fps
eingeschaltet, wird die Bildrate automatisch gesenkt und der Nutzer bekommt eine Meldung. Der Standard bei der ersten
Inbetriebnahme bleibt 30 fps (`DEFAULT_MEETING_PROGRAM_FORMAT`).

- **Eine Grenze im Vertrag.** `capabilities.meeting.program_formats.keyer_max_fps`, heute 30 auf jeder Plattform. Die
  Web-App liest die Grenze von dort und rechnet nicht mit einer festen 30. Fehlt das Feld (ältere Bridge), ist keine
  Grenze bekannt.
- **Die Bridge ist der Schiedsrichter, die Web-App drosselt.** „Keying aktiv" ist `keyer.settings.enabled` im Helper;
  einen zweiten Schalter gibt es nicht, und ein frisch gestarteter Helper hat Keying aus. `meeting_keyer_configure`
  mit `enabled: true` auf einem Programm über `keyer_max_fps` wird mit `meeting_keyer_fps_unsupported` und
  `data { program_fps, keyer_max_fps }` abgelehnt, bevor der Helper gefragt wird. Ausschalten und Durchreichen ohne
  Keying bleiben bei 50/60 fps erlaubt. Das Senken der Bildrate braucht einen Engine-Neustart (beendet Aufnahme, Kamera
  und virtuelle Kamera) und bleibt deshalb bei der Web-App: Sie stellt das Programm zuerst auf die halbe Rate (60 → 30,
  50 → 25), schaltet dann Keying ein und zeigt die Meldung; während einer Aufnahme schaltet sie Keying nicht ein. Die
  gedrosselte Rate ist danach das gespeicherte Programmformat. Beim Ausschalten wird nichts automatisch erhöht.
- **`meeting_engine_start` braucht keine eigene Prüfung.** Der Zustand „Keying aktiv über der Grenze" kann über den
  Start nicht entstehen: Eine laufende Engine mit anderer Bildrate antwortet `meeting_engine_restart_required`; ein
  Start, der einen Helper erzeugt, beginnt mit Keying aus, und die Bridge spielt dabei keine Keyer-Einstellung ein.
  Nur der Absturz-Neustart spielt sie selbst wieder ein – mit der Bildrate von vorher. Dieser Weg hält sich an
  dieselbe Grenze: Stammt die gemerkte Einstellung von einer langsameren Engine, wird sie mit Keying aus eingespielt.
- **Stream Deck: Ablehnung, kein Neustart aus der Bridge.** Eine Taste, die Keying bei 50/60 fps einschaltet, blinkt
  rot; `streamdeck_error` trägt `error_code: "meeting_keyer_fps_unsupported"`, eine offene Web-App zeigt ihre Meldung
  dazu. Bekannte Grenze: Ohne Web-App gibt es an der Taste keinen Text.

Verworfen: **Den Keyer nur für jedes zweite Bild rechnen** (Maske für das Zwischenbild wiederverwenden) – eigenes
Paket, müsste mit einer 50/60-fps-Kamera gemessen werden; die Grenze steht an einer Stelle und lässt sich danach
anheben. **50/60 fps vorerst gar nicht anbieten** – ohne Keying hält das Programm die Rate. **Die Bildrate in der
Bridge senken** – der Neustart beendet eine Aufnahme und gehört zu einer Entscheidung, die der Nutzer sieht.
**Die Prüfung nur in der Web-App** – Stream Deck und ein zweiter Tab gehen an ihr vorbei.

Nicht gemessen: der Keyer mit einer echten 50/60-fps-Kamera, die Encoder unter voller Last (das Bild im Test war fast
schwarz), die virtuelle Kamera in Teams und Zoom.

## Nachtrag: 4K nur ohne Keying, macOS (Entwurf, 2026-11-24)
Status: **umgesetzt (Bridge, 2026-11-24), am Gerät nicht gemessen; freigegeben am 2026-12-09 ohne Schalter** (Nachtrag
„Freigabe des 4K-Programms"). Pipeline, Datenraten, Dateiliste, Testplan und die Abweichungen der Umsetzung stehen
in `docs/bridge/architecture/meeting-4k-program-design.md` (Abschnitt 11); offene Fragen an den Auftraggeber stehen
dort in Abschnitt 10.

Vorgabe des Auftraggebers (2026-11-24): 4K gibt es im Meeting-Modus nur für Programm und Aufnahme **ohne Keying**. Mit
Keying bleibt das Programm bei höchstens 1080p (und wie bisher bei höchstens 30 fps). Teams und Zoom bekommen weiter
1080p. In v1 nur unter macOS; die Windows-Kamera ist auf 1080p begrenzt (Plan-Tabelle).

- **Ein eigener 4K-Rahmen im Vertrag, der Grundrahmen bleibt.** `program_formats.max_width`/`max_height` bleiben
  1920×1080: der Rahmen, in dem Hochformat und Keying gelten und den jede Web-App versteht. Neu und optional:
  - `program_formats.uhd { width: 3840, height: 2160, fps[] }`: ein 4K-Programm, nur Querformat, nie mit Keying. Nur
    unter macOS; zunächst `fps: [25, 30]` (50/60 erst nach Messung, siehe Entwurf).
  - `program_formats.keyer_max_height`: die längste kurze Programmkante, bei der Keying läuft (1080), Gegenstück zu
    `keyer_max_fps`. Jede Bridge mit diesem Stand meldet es auf jeder Plattform; die Web-App unterscheidet daran
    „ältere Bridge" von „dieser Rechner kann kein 4K".

  Begründung: Die Web-App seit #338 liest `max_height` und würde ein dort gemeldetes 2160 sofort anbieten, auch im
  Hochformat (2160×3840) und mit Keying, ohne die Auflösung für das Keying senken zu können. Im eigenen Feld sieht sie
  4K nie.
- **Engine-Start.** Angenommen wird ein Format im Grundrahmen (wie bisher) oder genau `uhd.width × uhd.height` im
  Querformat mit einer Bildrate aus `uhd.fps`; alles andere, auch 2160×3840, wird mit
  `meeting_program_format_unsupported` abgelehnt. Größe und Bildrate erzwingen weiter einen Neustart
  (`isSameProgramFormat`, unverändert).
- **Encoder je Codec.** Die Probe prüft für jeden gefundenen Hardware-Encoder zusätzlich, ob VideoToolbox ihn für
  3840×2160 mit Hardware-Pflicht anlegen kann (Feld `uhd` in der Probe-Zeile). `recording.codecs[].max_height` ist
  2160 nur für solche Codecs auf einer Plattform mit `uhd`, sonst 1080. Die vorhandene Codec-Prüfung
  (`program_format_exceeded`) deckt damit „Codec kann kein 4K" ab; eine Aufnahme ist weiter, was eingestellt ist.
- **`uhd` hängt nicht an der Probe** (wie `program_formats` seit dem ersten Teil dieses ADR): sonst startete ein
  gespeichertes 4K nach jedem Bridge-Start, solange die Probe noch läuft, als 1080p. Ein Rechner ohne 4K-fähigen
  Hardware-Encoder zeigt 4K, aber jeden Codec dort als nicht verfügbar.
- **Kamera.** Die Bridge lehnt ein 4K-Programm nicht ab, wenn die Kamera kein 4K liefert (wie bei 50/60 fps: die
  Aufnahme hat das eingestellte Format, Grafik und Bildschirm profitieren). Die Kamera fordert die Programmgröße an
  (`captureRequestSize`, unverändert), `engine.camera_format` meldet, was sie liefert. Neu in der Kameraliste:
  `uhd_fps[]` je Kamera, gelesen aus `AVCaptureDevice.formats` ohne Capture-Sitzung, ohne `lockForConfiguration` und
  ohne `activeFormat` zu ändern; eine laufende Engine wird davon nicht berührt. Damit kann die Web-App vor dem Wechsel
  sagen, ob die Kamera 4K liefert.
- **Keying: ablehnen, nie ausweichen, wie bei 50/60 fps.** `meeting_keyer_configure` mit `enabled: true` auf einem
  Programm, dessen kurze Kante über `keyer_max_height` liegt, wird mit `meeting_keyer_resolution_unsupported` und
  `data { program_height, keyer_max_height }` abgelehnt, bevor der Helper gefragt wird und vor der Bildraten-Prüfung.
  Die Wiederherstellung nach einem Absturz hält sich an dieselbe Grenze. `meeting_engine_start` braucht keine
  Prüfung (Begründung wie im Nachtrag „Keying nur bis 30 fps"). Die Auflösung senkt nur die Web-App: Beim Einschalten
  des Keyings stellt sie das Programm in einem Formatwechsel auf 1080p (und die Bildrate auf die Hälfte, falls sie über
  `keyer_max_fps` liegt), schaltet dann Keying ein und zeigt die Meldung; während einer Aufnahme schaltet sie Keying
  nicht ein. Ausschalten hebt nichts an. Stream Deck: Ablehnung, Taste blinkt rot, `streamdeck_error.error_code`.
- **Virtuelle Kamera und Vorschauen bleiben 1080p.** Über 1080 Zeilen rechnet die Programmschleife das Bild einmal auf
  1920×1080 herunter (exakt 2:1, Kastenfilter), bevor es in `PreviewFrameStore` geht; virtuelle Kamera,
  WebRTC-Programmstrom und MJPEG bekommen dasselbe wie bei 1080p. `vcamOutputGeometry` meldet für ein Querformat über
  1080 Zeilen 1920×1080. Gemessen (M1 Pro, nur CPU, ohne Gerät): Kastenfilter 4K→1080p 1,7 ms je Bild,
  `vImageScale_ARGB8888` (Lanczos, der Weg von `fitContainRgba`) 12 ms. Die Aufnahme bekommt jedes Bild in voller
  Größe.
- **Grafik-Ebenen in Programmgröße, Gestaltungsraum bleibt 1080p.** Die Ebenen sind 3840×2160, das Vorwärmen beim
  Engine-Start nutzt die Programmgröße. Der Renderer zeichnet 4K-Ebenen ohne Supersampling (1080p-Meeting-Ebenen
  zeichnet er heute doppelt so groß und rechnet herunter), sein Aufwand bleibt damit etwa gleich; die
  FrameBus-Bereiche werden viermal so groß. Vorlagen sind für 1920×1080 gebaut: Die Box einer Ebene bleibt die
  1080p-Fläche, das Layout skaliert sie mit k = 2 auf das Programm (Web-App: Hintergrund und Inhalt; Bridge: interne
  Inhalts-Ebenen). Bei 1080p ändert sich nichts.
- **Datenrate.** H.264 bleibt bei 0,35 bit/px; der Deckel von 40 Mbit/s wächst über 1080 Zeilen (kurze Kante) mit
  der Pixelzahl (4K: 160 Mbit/s). Bis 1080 Zeilen ändert sich nichts, auch nicht für breitere Bilder und die
  PGM-Aufnahme (ohnehin auf 1080 Zeilen begrenzt). HEVC bleibt bei 60 %. ProRes bleibt linear in Pixeln und Bildrate:
  Apples Tabelle für 3840 x 2160 bei 30p (410/589/884 Mbit/s für LT/422/HQ) bestätigt die Regel (408/588/880); die
  im Entwurf zunächst genannten Werte 328/471/707 sind die 24p-Zeile.
- **Freischaltung.** Zunächst meldete die Bridge `uhd` nur mit dem Schalter `BRIDGE_MEETING_UHD=1`, der nach dem
  Gerätetest entfallen sollte. Seit 2026-12-09 ist er entfallen, ohne Gerätetest (Nachtrag „Freigabe des
  4K-Programms"); `uhd` steht unter macOS auf jedem Rechner, der das Host-Tor passiert.
- **Nur auf dem Rechner, für den es gedacht ist.** `uhd` je Rechner, nicht je Plattform: nur Apple Silicon (`arm64`)
  mit mindestens 16 GB Arbeitsspeicher (`isMeetingUhdHost`). Ein Intel-Mac (`dist:mac:x64`) und ein 8-GB-Mac bekommen
  kein 4K, bis eines davon gemessen ist: 4K30 kopiert je Sekunde rund 15 GB Bilddaten, und die Probe sagt nur, dass
  der Encoder die Größe annimmt, nicht dass der Rechner mithält (Review 2026-11-24).

Verworfen: **4K in `max_width`/`max_height` melden** (wie 50/60 in `fps`): siehe Begründung oben. **`uhd` an das
Ergebnis der Probe koppeln**: Kaltstart. **4K nur melden, wenn die angeschlossene Kamera 4K liefert**: Fähigkeiten
sind ein Abbild des Rechners je Bridge-Lauf, Kameras werden umgesteckt und bei laufender Engine gewechselt; ob die
Web-App 4K bei einer Kamera ohne 4K sperrt, ist eine Frage an den Auftraggeber (Entwurf, Abschnitt 10). **Grafik-Ebenen
bei 1080p lassen und hochskalieren**: unscharfe Schrift in einer 4K-Aufnahme bei kaum geringerem Renderer-Aufwand.
**Jeden Vorschau-Verbraucher selbst herunterrechnen lassen**: 12 ms je Verbraucher und Bild und 33-MB-Kopien unter der
Sperre von `PreviewFrameStore`. **Keying bei 4K auf einer kleineren Kopie**: eigenes Paket; der Keyer schafft schon
bei 1080p nur 30 fps. **4K im Hochformat**: Kameras liefern Querformat, 2160×3840 wäre hochgerechnet.

Nur am Gerät prüfbar (Gerätetest im Entwurf, Abschnitt 8): Kamera mit 4K, Programmtakt und Speicher bei 4K, jede
Aufnahme in 4K mit bewegtem Bild, Schärfe der Grafiken, virtuelle Kamera in Teams/Zoom bei einem 4K-Programm, Dauer
der Probe mit 4K-Prüfung.

## Nachtrag: Grafik-Formatwächter, Hochformat aus 4K, Kameradrehung (Entwurf, 2026-11-26)
Status: **umgesetzt (Bridge, 2026-11-26), am Gerät nicht gemessen** (Statuszeile nachgezogen am 2026-12-31; Umsetzung
und Abweichungen: Abschnitt 13 des Entwurfs). Vertrag, Pipeline, Kosten, Dateiliste, Tests, Gerätetest und Gerätefakten stehen
in `docs/bridge/architecture/meeting-portrait-camera-design.md`.

Anlass: Dev-Test vom 2026-11-25. Ein zweites Gerät (Tablet als Fernbedienung) sendete nach dem Wechsel 9:16 → 16:9
Presets, die für das alte Programmformat berechnet waren; die Bridge warnte nur und zeichnete sie. Und ein 9:16-Programm
aus einer 1080p-Kamera ist 1,78-fach vergrößert. Vorgabe des Auftraggebers (2026-11-26): Bug 1 „in welcher Konstellation
auch immer" beheben; für 9:16 das 4K-Bild nehmen, wenn es kommt, und eine hochkant montierte Kamera unterstützen.

- **Die Bridge weist Meeting-Grafik im falschen Format ab, wenn der Client es verlangt.** Neu
  `capabilities.meeting.graphics_format_guard` und in `graphics_send` das Feld `rejectFormatMismatch`. Mit dem Feld
  wird eine Meeting-Ebene, deren `bundle.manifest.render` in Breite oder Höhe vom laufenden `program_format` abweicht,
  mit `graphics_program_format_mismatch` und `data { expected, got, plane }` abgelehnt, bevor sie gezeichnet wird; die
  Web-App liest den Zustand neu und sendet genau einmal neu. Ohne das Feld (ältere Web-App) bleibt es bei Warnung und
  Angleichung von `render`. Maßstab ist `program_format` der Engine, nicht die Größe der Ebene (die beiden Ebenen werden
  beim Neustart nacheinander umgestellt). Begründung: Die Bridge kann ein falsch eingepasstes Layout nicht
  zurückrechnen (sie kennt die Bühne des Presets nicht); verwerfen ist besser als falsch zeigen, aber nur ein Client,
  der neu senden kann, darf eine Ablehnung bekommen.
- **`meeting_graphics_configure_outputs` folgt der laufenden Engine** in Breite, Höhe und Bildrate, nicht nur bei
  anderer Ausrichtung. Ebenen in anderer Größe als das Programm gibt es in keinem Fall; ein veralteter Client stellt
  sie damit nicht mehr um.
- **Kamera im Hochformat: 4K, wenn es geht.** Ein 9:16-Programm fordert bei Drehung 0°/180° 3840×2160 an, wenn die
  Kamera das in der Programm-Bildrate liefert (`uhd_fps`), Keying aus ist und `capabilities.meeting.camera_uhd_portrait`
  die Bildrate freigibt; sonst 1920×1080 wie heute. Nie 4K mit halber Rate für ein 50/60-fps-Programm. Freigabe wie das
  4K-Programm: macOS, Apple Silicon mit mindestens 16 GB (seit 2026-12-09 ohne Schalter), v1 bis
  30 fps. Keying einschalten senkt das Kamerabild vorher auf 1080p (kurzes Stehenbild); Ausschalten hebt nichts an,
  `meeting_camera_start` mit `recapture: true` holt das 4K-Bild zurück.
- **Kameradrehung je Kamera, gespeichert in der Bridge.** `capabilities.meeting.camera_rotation`, Befehl
  `meeting_camera_rotation_set { stable_key, rotation: 0|90|180|270 }`, Kameraliste mit `rotation`. Gedreht wird im
  Helper direkt nach dem Kopieren des Kamerabilds, vor Keyer und Compositor. Eine Drehung ist eine Eigenschaft des
  Aufbaus am Bridge-Rechner; in den Präferenzen der Web-App (je Tab zwischengespeichert) würde ein Gerät mit altem Stand
  sie zurückstellen. Ein Hochkant-Bild in einem Querformat-Programm wird ganz gezeigt (Säulen links und rechts), sonst
  füllt die Kamera das Programm wie bisher.
- **Status statt Raten.** `engine.camera_format` sagt zusätzlich, was angefordert war, welche Drehung und Passung gilt,
  um welchen Faktor gezeichnet wird und warum vergrößert wird (`scale_factor`, `upscaled`, `upscale_reason`). Kein
  eigenes Objekt: es wäre eine zweite Quelle für Größe und Bildrate.
- **Skalierer:** Catmull-Rom statt bilinear für das Kamerabild, wenn der Faktor nicht 1 ist, beim Vergrößern mit
  leichtem Nachschärfen; gemessen rund 0,3 ms GPU-Zeit je 1080×1920-Bild mehr.

Verworfen: **Das Layout in der Bridge korrigieren** – nicht umkehrbar (siehe oben). **Immer ablehnen, auch ohne Flag** –
eine ältere Web-App bekäme Fehler, die sie nicht beheben kann. **Format-Prüfung nur in der Web-App** – das Stream Deck
lässt einen beliebigen Tab ausführen, und ein Socket kann still sterben. **4K mit halber Rate für 50/60 fps** – scharf,
aber ruckelnd, das widerspricht der gewählten Bildrate. **Keying auf einer verkleinerten Kopie des 4K-Bilds** – eigenes
Paket (wie im 4K-Nachtrag). **Drehung in den Präferenzen der Web-App** – siehe oben. **Das Hochkant-Bild im Querformat
füllend beschneiden** – zeigt nur einen Streifen des Gesichts.

Nur am Gerät prüfbar: alles in Abschnitt 9 des Entwurfs; mit der Kette des Auftraggebers (Pocket Cinema Camera 6K,
HDMI höchstens 1080p, über Cam Link 4K) kommt kein 4K-Bild an, dort ist die Drehung der Weg zu scharfem 9:16.

## Alternativen
- **Plattform-Weiche in der Web-App** („macOS kann ProRes, Windows nicht"): verworfen. Ob HEVC- oder ProRes-Hardware da
  ist, hängt am einzelnen Rechner (ProRes-Hardware haben nur manche Apple-Chips, HEVC unter Windows nur manche GPUs und
  Treiber), und die Web-App müsste bei jeder Recorder-Änderung mitgezogen werden.
- **Encoder in der Bridge (Node) ermitteln**, etwa über Systemwerkzeuge: verworfen. Die Auskunft muss von derselben API
  kommen, über die der Recorder später encodiert, und der Helper hat diese Abhängigkeiten schon.
- **Probe als RPC des laufenden Helpers**: verworfen. Die Fähigkeiten werden vor dem Engine-Start gebraucht (die
  Einstellungsseite zeigt sie ohne laufende Engine), und der Start-Pfad soll keine weitere Wartezeit bekommen.
- **Probe bei jedem `get_status`** oder unbegrenzte Wiederholung nach einem Scheitern: verworfen. Die Encoder ändern
  sich während eines Bridge-Laufs praktisch nicht, und ein hängender Helper würde sonst jede Statusabfrage um das
  Timeout verzögern.
- **Jedes Scheitern für den Bridge-Lauf behalten**: verworfen. Ein einzelner langsamer Kaltstart des Helpers (unter
  Windows mit seinen DLLs und einem möglichen Virenscan nicht gemessen) hätte `recording` bis zum nächsten Bridge-Start
  versteckt. Deshalb die begrenzte Wiederholung im Hintergrund, nur für vorübergehende Gründe.
- **Software-Encoder als Rückfall melden**: verworfen, siehe Doktrin. ProRes in Software kostet mehrere CPU-Kerne, die
  der Keyer braucht.
- **Alle Codecs der Probe sofort melden**: verworfen. Die Web-App würde Formate anbieten, die der Recorder noch nicht
  schreiben kann.
- **Bildrate im laufenden Helper wechseln**: verworfen aus demselben Grund wie der Formatwechsel in ADR-0007 – Takt der
  Pipeline, Encoder, Recorder und die Ringe der virtuellen Kamera sind auf eine feste Bildrate angelegt.
- **Bildraten-Wechsel weiter still annehmen**: verworfen. Die Web-App bekäme „Erfolg" und eine Aufnahme mit der falschen
  Bildrate.

## Folgen
- Neue Vertragsteile (additiv): `capabilities.meeting.program_formats`, `capabilities.meeting.recording`, die Typen
  `MeetingRecordingCodecT`, `MeetingRecordingContainerT`, `MeetingRecordingFormatT` und der Fehlercode
  `meeting_program_format_unsupported`. Beschrieben in `docs/bridge/features/meeting-status-contract.md` und
  `meeting-recording.md`.
- **Verhaltensänderung für bestehende Clients:** `meeting_engine_start` mit einer anderen Bildrate als der laufenden
  liefert jetzt `meeting_engine_restart_required` statt Erfolg, und ein Start außerhalb von 1920×1080 / 25 / 30 fps wird
  abgelehnt. Die heutige Web-App sendet immer 30 fps und höchstens 1920×1080 bzw. 1080×1920 und behandelt
  `meeting_engine_restart_required` bereits (ADR-0007); ihr Vergleich in `lib/meeting/meeting-engine-start.ts`
  (`acceptsGeometry`) muss die Bildrate mit aufnehmen, sobald sie eine andere Bildrate senden kann. Der Crash-Restart
  wiederholt die Optionen des laufenden Starts und ist nicht betroffen; der Conference-Modus startet die Engine nicht
  selbst.
- Der erste `get_status` eines Bridge-Laufs startet einen kurzlebigen Helper-Prozess (auf einem M1 Pro gemessen: rund
  1,4 s kalt) und wartet höchstens 5 s darauf. Nach einem Timeout oder Startfehler starten spätere `get_status` bis zu
  zwei weitere Läufe, ohne darauf zu warten; `recording` erscheint dann erst in der Statusabfrage nach dem geglückten
  Lauf. Der lokale Status (`GET /video/status`) startet die Probe nie und zeigt
  `recording` erst danach.
- Mit jedem Codec, den ein Recorder lernt, wächst `MEETING_RECORDER_SUPPORTED_CODECS`; mit jeder Messung am Gerät wachsen
  `MEETING_PROGRAM_FORMAT_LIMITS` – seit dem Nachtrag zu 50/60 fps je Plattform, mit `MEETING_RECORDER_CODEC_MAX_FPS`
  auch je Codec verschieden (`max_height`/`max_fps` je Eintrag stehen dafür im Vertrag).
- Auf Macs ohne ProRes-Hardware wird ProRes unter dieser Doktrin nicht angeboten. Das ist so entschieden (2026-11-22):
  ProRes gibt es nur, wo die Probe ProRes-Hardware meldet.
- Die virtuelle Kamera unter macOS liefert fest 30 fps (`VCamDeviceSource.swift`); bei einem 25-fps-Programm – und
  bei einem 50-fps-Programm, das ihr 25 Bilder je Sekunde liefert – wiederholt sie Bilder ungleichmäßig. Die Aufnahme
  ist davon nicht betroffen.
- Nur am Gerät prüfbar: der gesamte Windows-Teil der Probe und des Recorders (`recording_probe_mediafoundation.cpp`
  und `meeting_recorder_mediafoundation.cpp` sind auf macOS nicht übersetzbar), ein 25-fps-Programm mit echter Kamera,
  virtueller Kamera und Aufnahme auf beiden Plattformen, und eine Aufnahme je Codec aus der laufenden Engine mit
  Mikrofon (die Codecs sind mit dem eigenständigen Writer-Test geprüft, nicht im Helper-Betrieb).

## Nachtrag: Grafik-Formatwächter (2026-11-26)
Status: **umgesetzt** (Bridge-Code ohne Gerätetest). Dieser Branch trägt nur den Formatwächter und die
Ebenen-Regel aus dem Entwurf `meeting-portrait-camera-design.md` (Abschnitt 2, auf `feature/meeting-recording-4k`), damit
sie ohne das 4K-Kamerabild ausgeliefert werden können.

Anlass: Dev-Test vom 2026-11-25. Ein zweites Gerät (Tablet als Fernbedienung) sendete nach dem Wechsel 9:16 → 16:9
Presets, die für das alte Programmformat berechnet waren; die Bridge warnte nur und zeichnete sie.

- **Die Bridge weist Meeting-Grafik im falschen Format ab, wenn der Client es verlangt.**
  `capabilities.meeting.graphics_format_guard` und in `graphics_send` das Feld `rejectFormatMismatch`. Mit dem Feld
  wird eine Meeting-Ebene, deren `bundle.manifest.render` in Breite oder Höhe vom `program_format` der laufenden Engine
  abweicht (während eines Starts: vom Format dieses Starts), mit `graphics_program_format_mismatch` und
  `data { expected, got, plane }` abgelehnt, bevor sie gezeichnet wird; die Web-App liest den Zustand neu und sendet
  genau einmal neu. Ohne das Feld (ältere Web-App) bleibt es bei Warnung und Angleichung von `render`. Begründung: Die
  Bridge kann ein falsch eingepasstes Layout nicht zurückrechnen (sie kennt die Bühne des Presets nicht); verwerfen ist
  besser als falsch zeigen, aber nur ein Client, der neu senden kann, darf eine Ablehnung bekommen.
- **`meeting_graphics_configure_outputs` folgt der laufenden Engine** in Breite, Höhe und Bildrate, nicht nur bei
  anderer Ausrichtung; ein veralteter Client stellt die Ebenen nicht mehr um. Der Vorwärm-Lauf beim Engine-Start nutzt
  dasselbe Format.

Verworfen: **Das Layout in der Bridge korrigieren** – nicht umkehrbar. **Immer ablehnen, auch ohne Flag** – eine ältere
Web-App bekäme Fehler, die sie nicht beheben kann. **Format-Prüfung nur in der Web-App** – das Stream Deck lässt einen
beliebigen Tab ausführen, und ein Socket kann still sterben.

## Nachtrag: Freigabe des 4K-Programms ohne Gerätetest (2026-12-09)

Status: **freigegeben (Entscheidung des Auftraggebers, 2026-12-09), am Gerät nicht gemessen.**

Der Nachtrag vom 2026-11-24 sah vor, `program_formats.uhd` bis zum Gerätetest nur mit dem Schalter
`BRIDGE_MEETING_UHD=1` zu melden und den Schalter nach bestandenem Test zu entfernen. Der Auftraggeber hat das
4K-Programm am 2026-12-09 ohne den geplanten Gerätetest freigegeben. Damit:

- **Der Schalter entfällt.** `isMeetingUhdReleased` und jede Lesung von `BRIDGE_MEETING_UHD` sind aus Bridge, Tests und
  Doku entfernt. `program_formats.uhd` und `capabilities.meeting.camera_uhd_portrait` hängen nur noch am Host-Tor
  (`isMeetingUhdHost`: Apple Silicon, mindestens 16 GB) und an der Plattform (macOS); die Aufnahmehöhen je Codec
  weiter an der Encoder-Probe (`encoder.uhd`).
- **Das Host-Tor bleibt.** Ein Intel-Mac und ein 8-GB-Mac bekommen weiter kein 4K, bis eines davon gemessen ist.
- **Der Gerätetest bleibt der Abnahmetest.** Der Plan in `docs/bridge/architecture/meeting-4k-program-design.md`,
  Abschnitt 8, ist unverändert der Test, der noch zu fahren ist; sein Ergebnis gehört in diesen Status und in
  `meeting-recording.md`. Bis dahin gilt: 4K ist auf keinem Gerät gemessen, das Risiko trägt die Freigabe.
