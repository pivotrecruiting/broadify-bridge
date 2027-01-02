# Live-PGM-Vorschau (Studio)

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

Status: Phase 1 (macOS) umgesetzt und standardmäßig an; `BRIDGE_PGM_PREVIEW=0` ist der Notaus je Rechner (siehe
„Betrieb“), die Web-App schaltet zusätzlich über das Entitlement `feature_live_program` frei. Windows: in RC-Builds an
(ADR-0015, ab v0.27.3-rc.34), in stabilen Builds aus. Die Bridge entscheidet zur Laufzeit über `BRIDGE_PGM_WINDOWS`,
ohne Wert über den Kanal `BROADIFY_UPDATER_CHANNEL=rc` (`apps/bridge/src/services/pgm/pgm-env.ts`). Einzelheiten:
`docs/bridge/features/pgm-live-preview-windows.md` (ADR-0009).

## Ziel
Programmbild des Mischers (UVC: ATEM Mini, RØDECaster Video, Elgato; DeckLink-Eingänge) live in broadifyStudio,
per WebRTC mit Hardware-H.264 und Opus, kleinste Latenz, macOS und Windows. Entscheidungen: ADR-0002 bis 0006,
für Windows ADR-0009.

## Verträge
- Typen: `packages/protocol/src/index.ts` (`VideoSignalT`, `VideoInputDescriptorT`, `PgmStatusT`,
  `LiveProgramCapabilitiesT`), snake_case.
- Befehle (`apps/bridge/src/services/pgm/pgm-command-schemas.ts`): `pgm_get_status`, `pgm_inputs_list`,
  `pgm_source_select {input_id, profile?}`, `pgm_source_clear`, `pgm_session_list`,
  `pgm_webrtc_offer {session_id, sdp, viewer_user_id, ice_servers, label?}`, `pgm_webrtc_close {session_id, viewer_user_id}`,
  `pgm_snapshot {quality?}`, `pgm_recording_pick_path`, `pgm_recording_start {file_path?}`, `pgm_recording_stop`.
- Fehlercodes: `apps/bridge/src/services/pgm/pgm-errors.ts`.
- Capability: `get_status.capabilities.live_program`.

## Stand je Phase
- Phase 0: Gate, Verträge, Befehlsgerüst, Neustart-Policy geteilt (fertig).
- Phase 1 (macOS, umgesetzt): nativer Helper `apps/bridge/native/pgm-helper` (UVC per AVFoundation in NV12,
  Formatwahl bis 1080p mit der Bilddauer genau so, wie das Gerät sie nennt (`fastestFrameDuration`; eine aus der
  Kommazahl neu gebaute Dauer verfehlt 29,97/59,94 fps, AVFoundation wirft dann; der Wurf wird abgefangen und als
  `pgm_format_apply_failed` gemeldet, das Gerät behält seine eigene Rate),
  Hot-Plug, Signalmessung aus echten Frames mit Snap auf Broadcast-Raten und 10 %-Hysterese,
  VideoToolbox-H.264 ohne B-Frames mit Keyframe auf PLI/neuen Zuschauer, gepaartes Audio als Opus 48 kHz/20 ms,
  libdatachannel-Publisher mit einer PeerConnection je Zuschauer), Bridge-Manager
  (`apps/bridge/src/services/pgm/pgm-helper-manager.ts`: Start bei Bedarf, Ready/Ping, Event-Log-Tail auf macOS,
  Neustart nach Absturz mit Re-Selektion, Sessions mit Zuschauergrenze, persistierte Quelle), Packaging als signierte
  App `Broadify Bridge PGM Helper.app`.
- Zuschauer-Sessions: Die Bridge reserviert je Offer einen Platz (Grenze `BRIDGE_PGM_MAX_VIEWERS`). Browser, die neu
  laden oder Strom verlieren, schicken kein `pgm_webrtc_close`; deshalb gibt die Bridge den Platz frei, sobald der
  Helper `pgm_viewer_state` mit `closed`/`failed` meldet, gleicht alle 10 s gegen `pgm.sessions.list` ab und fragt
  vor einer `pgm_viewer_limit`-Ablehnung noch einmal nach. Ohne diesen Abgleich sperrte ein paar Mal Neuladen alle
  Zuschauer aus (Befund 2026-10-24).
- Der Helper räumt selbst (`WebRtcPublisher::reapDead`, Regel `viewerReapDue` in `live_stream/viewer_reap.h`):
  `failed`/`closed` sofort, nie verbunden nach 15 s, `disconnected` 15 s nach der Trennung. Die Frist zählt ab der
  Trennung, nicht ab dem Anlegen; vorher hatte ein Zuschauer, der länger als 10 s lief, gar keine Frist (Audit
  OUT-V4, PGM-V9). 15 s ist länger als die 8 s, die die Web-App selbst auf eine `disconnected`-Verbindung wartet.
- libdatachannel 0.22.6 meldet `disconnected` nur, wenn die Gegenseite die Verbindung beendet (Tab zu), und
  schließt sie gleich danach (`closed`). Der Platz eines geschlossenen Tabs wird also sofort frei
  (`webrtc_loopback_test`). Bei einer kurzen Netzstörung bleibt die Verbindung im Helper `connected`, bis der
  ICE-Consent nach 30 s abläuft; die Frist greift erst, wenn eine Bibliothek ein erholbares `disconnected` meldet.
- An der Grenze ersetzt ein neues Offer den ältesten Zuschauer, den der Helper als `disconnected` meldet; die
  Bridge schließt ihn im Helper. Ein Offer trägt keine Tab-Kennung: die Session-ID ist je Versuch neu, die
  Nutzer-ID gilt für alle Tabs eines Nutzers. Den eigenen alten Zuschauer schließt die Web-App vor jedem neuen
  Offer und beim Verlassen der Seite selbst. Ein Tab, der ohne Abmeldung verschwindet, hält seinen Platz bis zum
  ICE-Consent-Ablauf (30 s).
- Meeting-Programm im selben Viewer (ADR-0005): Encoder, Annex B, Bitraten-Leiter und WebRTC-Publisher liegen in
  `apps/bridge/native/live-stream` (`broadify::live`), genutzt vom PGM-Helper und vom Meeting-Helper. Der Meeting-
  Helper streamt sein zusammengesetztes Kamerabild über `ProgramStream` (`src/live/program_stream.cpp`, der
  macOS-Teil dahinter ist `program_frame_converter_vt.mm`): eigener
  Thread am `PreviewFrameStore`, ohne Zuschauer keine Kopie und kein Encoder, mit Zuschauern ein Durchgang
  RGBA→BGRA in einen gepoolten IOSurface-`CVPixelBuffer` und asynchrone VideoToolbox-Kodierung; die Frame-Pipeline
  (virtuelle Kamera, Aufnahme) wartet nie auf den Encoder. Der Pool hat die Größe des Programmbilds, nicht die des
  Encode-Ziels (`src/live/program_frame_converter_vt.mm`): VideoToolbox skaliert auf die Session-Größe (Profil
  `remote` → 1280×720), die Kopie ist an Breite, Höhe und Zeilenlänge des Puffers gebunden, ein nicht passendes
  Bild wird verworfen und gezählt (`dropped_frames`). Ist der Store geleert (Kamera-Stopp), wartet der Thread auf
  das nächste Bild, statt im Kreis zu laufen. Die Leiter deckelt die kurze Kante, Hochkant bleibt Hochkant
  (1080×1920 → `lan` 1080×1920, `remote` 720×1280). Heartbeat: Solange ein Zuschauer verbunden ist
  (`programStreamClientCount`), veröffentlicht die Frame-Pipeline auch ein stehendes Programm (Kamera aus,
  stehende Folie) einmal pro Sekunde erneut in den `PreviewFrameStore` (`shouldPublishPreviewHeartbeat`,
  `frame_pipeline_gating.h`, am 1-s-Heartbeat der Pipeline) – kein neues Rendern, das gepufferte Bild geht noch
  einmal raus. So bekommt der Viewer weiter Bilder (sein Stall-Watchdog ~5 s bleibt still) und ein
  Keyframe-Wunsch (PLI, neuer Zuschauer) wird binnen einer Sekunde beantwortet statt erst bei der nächsten
  Bildänderung. Reine MJPEG-Clients bekommen keinen Heartbeat. Encoder-Erholung: lehnt der Encoder
  `kMaxConsecutiveEncodeFailures` (5) Bilder in Folge ab oder meldet er sich selbst als defekt
  (`VideoEncoder::broken()`: VideoToolbox nach `kVTInvalidSessionErr`, Media Foundation nach gescheiterter
  Session), baut der Worker ihn ab und richtet beim nächsten Bild einen neuen ein (gemeinsame Regel
  `pgm-helper/src/common/encode_failure_policy.h`, auch im PGM-Helper); der Keyframe-Wunsch überlebt das
  fehlgeschlagene Bild, der neue Encoder startet mit Keyframe. Zähler `encoder_restarts` im Status, Ereignis
  `meeting_program_stream {event:"encoder_restarted", reason:"encode_failed"|"encoder_broken"}` bzw.
  `pgm_encoder_restarted`. RPC `program.viewer.offer/close`,
  `program.sessions.list`, `program.stream.status` (`viewers`, `encoded_frames`, `dropped_frames`,
  `encoder_restarts`, `encoded_bytes`, `encoder`, `last_error`); Bridge-Befehle
  `meeting_program_offer/close/sessions/status` (Schemata wie `pgm_webrtc_*`; `meeting_program_offer` zusätzlich
  optional `profile: "auto"|"lan"|"remote"`, Standard `auto`, der erste Zuschauer wählt die Stufe; Mode-Gate
  Meeting, `bridges:view_program`, Sessions in
  `services/meeting/meeting-program-stream.ts` mit Grenze, Nutzerbindung und Abgleich). Fähigkeit
  `get_status.capabilities.live_program.meeting_preview`. Web: das schwebende Fenster wählt die Quelle je Modus
  (Studio/Postproduction → Mischer-PGM, Meeting → Meeting-Programm) und startet die Session beim
  Moduswechsel einmal neu. Windows: ohne den Build-Schalter `BROADIFY_PGM_WINDOWS=1` (die Release-Pipeline setzt ihn für RC-Tags) oder
  ohne den Laufzeit-Schalter `BRIDGE_PGM_WINDOWS` bzw. den RC-Kanal `program_stream_unavailable`;
  mit beiden derselbe Worker mit NV12-Konverter (`pgm-live-preview-windows.md`, „Meeting-Programm (D8)“).
- Quelle: `<userData>/pgm/pgm-source.json` wird beim Wählen/Entfernen geschrieben. Der Store entsteht erst beim
  ersten Zugriff, weil der Manager-Singleton vor dem Bridge-Kontext (userDataDir) importiert wird.
- Die gewählte Quelle ist eine Verbindung, die die Bridge hält (ADR-0014, `ConnectionSupervisor`; Eintrag
  `program_source` der Verbindungsliste, `program-source-connection.ts`):
  - Gewünscht ist sie ab dem Wählen durch den Anwender, bis er sie entfernt. Beim Bridge-Start wählt die Bridge
    die gespeicherte Quelle selbst (`restoreOnBoot`) und versucht es ohne Ende weiter (1 s, verdoppelnd bis 30 s),
    wenn der Helper nicht startet oder die Quelle fehlt.
  - Stürzt der Helper ab, startet die Bridge ihn neu und wählt die Quelle erneut, ohne Ende. Stürzt er direkt nach
    jedem Start wieder ab, wächst der Abstand (erst nach 30 s Laufzeit beginnt er wieder beim kürzesten). Ohne
    gewählte Quelle wird der Helper nicht neu gestartet; er startet bei Bedarf.
  - Quelle abgezogen: Meldet der Helper `pgm_inputs_changed`, prüft die Bridge 1,5 s später (die Zeit fasst
    mehrere Meldungen zusammen und lässt die Geräte zur Ruhe kommen). Eine verbundene Quelle ohne Bild (sie ist
    nicht die laufende, oder sie läuft mit `no_signal`) gilt dann als verloren. Solange ihr Gerät nicht gelistet
    und verfügbar ist, wird nichts gewählt (die Verbindung wartet); sobald es wieder da ist, wählt die Bridge
    sie erneut, auf die nächste Meldung hin oder spätestens beim nächsten Nachsehen. Schlägt das Wählen fehl
    (Gerät belegt), versucht sie es von selbst weiter.
  - Eine Quelle, die Bild liefert oder gerade erst gewählt wurde und noch kein Signal gemeldet hat, bleibt
    unberührt. Ebenso eine gewählte Quelle ohne Bild, solange nichts an- oder abgesteckt wurde (Capture-Box ohne
    Eingangssignal): Das ist ein Zustand der Quelle, keine verlorene Verbindung.
  - Die eigenen Versuche der Bridge sind still: Sie ändern Status und Verbindungszustand und erzeugen kein
    `pgm_error`. Ein Helper, der nicht startet, steht einmal im Status, nicht bei jedem Versuch. `pgm_error`
    bleibt dem vorbehalten, was der Anwender selbst ausgelöst hat.
- Web: Das schwebende Fenster (`components/live-program/live-program-dock.tsx`, im App-Layout) ist der einzige
  Viewer: standardmäßig sichtbar, sobald der Nutzer das Live-Programm sehen darf und eine Bridge konfiguriert ist,
  per Navbar-Knopf ein-/ausblendbar, frei verschiebbar, Position je Browser gemerkt; Bridge-Probleme erscheinen als
  Overlay statt das Fenster abzubauen. Eine WebRTC-Verbindung je Browser, Freigabe erst 5 s nach dem letzten
  Konsumenten (Seitenwechsel, kurzes Schließen) und Berechtigungen einmal je Seitenladung gecacht. Die
  Signalcheck-Karte auf der Verbindungsseite wählt Eingang, Standbild und Aufnahme; natives Bild-im-Bild aus dem
  Fenster. Erster Durchlauf mit der eingebauten FaceTime-Kamera am 2026-10-24 erfolgreich.
- Aufnahme (vorgezogen aus Phase 6, ADR-0006): eigener VideoToolbox-H.264-**High**-Hardware-Encoder nur für die Datei
  (Policy aus `helper-common/include/helper_common/recording_encode_policy.h`: 0,35 Bit/px, Klammer 2–40 Mbit/s,
  GOP 2 s, CABAC, keine Umsortierung; Quellauflösung bis 1080p bei Quell-fps, `selectRecordingTarget` in
  `live-stream`), Samples im Passthrough in den MP4-Container (AVAssetWriter, Ton als AAC 48 kHz), Start am ersten
  Keyframe, `<datei>.mp4.part` bis zum sauberen Stopp. Die Aufnahme ist unabhängig von Zuschauern, PLI und
  Zuschauer-Profil (`remote` wirkt nur auf die Vorschau); ohne zweiten Hardware-Encoder-Slot scheitert der Start
  sichtbar mit `encoder_unavailable`, ohne gemessenes Signal mit `pgm_no_signal`. Signalwechsel während der
  Aufnahme: Frames mit anderer Geometrie (Breite/Höhe/Pixelformat) werden übersprungen, bis die Start-Geometrie
  wieder anliegt (dann Keyframe und weiter; Ereignis `pgm_recording_signal_mismatch {phase: started|ended}` je
  Episode); ein reiner fps-Wechsel wird toleriert und nur gemeldet (`pgm_recording_fps_changed`). Plattenbedarf ≈ 10 GB/h bei 1080p30, ≈ 18 GB/h bei 1080p60.
  Befehle `pgm_recording_pick_path` (Speicherdialog auf dem Bridge-Rechner), `pgm_recording_start {file_path?}`
  (Standard `~/Movies/Broadify/Broadify-PGM-<zeit>.mp4`, unter Windows `~/Videos/Broadify`; derselbe Ordner wie die
  Meeting-Aufnahme, Quelle `apps/bridge/src/services/shared/recording-paths.ts`), `pgm_recording_stop`; Status in
  `pgm_status.recording` (bei laufender Aufnahme zusätzlich `profile: "high"`, `bitrate_kbps`, `width`, `height`,
  `fps_num`, `fps_den`, `frames`), Capability `capabilities.live_program.recording_profile = "high"`. Das Ereignis
  `pgm_recording` (`active:true` mit denselben Encoder-Feldern, `active:false` mit `ok`/`error`) wird in der Bridge in
  `pgm_status.recording` gemergt, damit ein helperseitiger Stopp (Quelle entfernt) ohne Status-Roundtrip ankommt.
  Mit `BRIDGE_LOG_PERF=1` enthält `pgm_perf` zusätzlich `recording_fps`, `recording_kbps`, `recording_dropped`.
  Ende der Aufnahme: `pgm_status.last_recording {reason, ok, file_path, ended_at_ms, error}` sagt, wie die letzte
  Aufnahme seit dem Start der Bridge ausging. `reason`: `stopped` und `source_changed` (Bediener), `source_lost` (die Bridge
  musste die Quelle neu wählen), `disk_full`, `write_failed`, `stalled`, `helper_exited`, `shutdown`. `ok: false` heißt, die
  Datei wurde nicht abgeschlossen; `file_path` zeigt dann auf die `.part`. Der Helper prüft das alle 500 ms selbst und
  beendet die Aufnahme: Start nur mit Platz für 5 Minuten (`recording_disk_full`), Ende unter der Untergrenze aus
  `recorderStopFreeDiskBytes` (die Datei ist dann spielbar), bei einem Fehler des Writers sofort und nach 10 s, in denen
  Bilder kommen und keines geschrieben wird (`recorder/recording_watchdog.h`). Verliert der Aufnahme-Encoder seine Sitzung,
  richtet der Helper ihn im selben File neu ein (`pgm_recording_encoder_restarted`, höchstens ein Versuch je 3 s).
  Während einer Aufnahme lehnen `pgm_source_select` und `pgm_source_clear` mit `recording_active` ab, außer das Payload
  enthält `stop_recording: true`; dann wird die Datei zuerst abgeschlossen.
  Finalize beim Stopp ist auf `kRecorderFinalizeTimeoutMs` (15 s) begrenzt, unter `pgm.recording.stop` (20 s) und dem
  Relay-SLA (`scripts/pgm-helper-release-contract.test.cjs`). Die `macos/Info.plist` des Helpers deklariert die
  Ordner-/Laufwerks-Hinweistexte (Dokumente, Schreibtisch, Downloads, externe und Netzlaufwerke), damit macOS beim
  Schreiben in geschützte Zielordner einen Freigabedialog zeigt statt still mit einem Berechtigungsfehler abzubrechen.
- Standbild: `pgm_snapshot {quality?}` liefert JPEG als Base64 (Relay-Grenze 2 MB beachtet), Download im Browser.
- Noch offen in Phase 1: Browser-Test mit echtem ATEM/RØDECaster (Ton, TURN von außerhalb), Latenzmessung.
- Phase 2: Windows UVC (in RC-Builds an, in stabilen Builds hinter Schaltern; Runbook: `pgm-live-preview-windows.md`). Phase 3/4: DeckLink macOS/Windows. Phase 5: Ausbau. Phase 6: PGM-Aufzeichnung (unter macOS umgesetzt, siehe „Aufnahme“; unter Windows antwortet der Helper `recording_unsupported`).

## Betrieb
- Standardmäßig an (der Helper startet erst bei Quelle oder Zuschauer); `BRIDGE_PGM_PREVIEW=0` ist der Notaus je Rechner, `BRIDGE_PGM_MAX_VIEWERS` (Standard 4, höchstens 16) begrenzt Zuschauer. Wer das Programm sehen darf, entscheidet die Web-App über `feature_live_program`; `capabilities.live_program.enabled` spiegelt den Notaus, `supported` die Bridge-Version.
- `BRIDGE_PGM_SYNTHETIC_SOURCE=1920x1080@60` startet den Helper mit Farbbalken und Bildzähler statt Gerät
  (Latenzmessung, Test ohne Mischer); `BRIDGE_LOG_PERF=1` liefert `pgm_perf` einmal je Sekunde.
- `BRIDGE_PGM_HELPER_PATH` überschreibt den Helper-Pfad (Dev-Builds).

## Helper-RPC (JSON-Zeilen über `helper-common`-Transport)
`control.ping`, `control.shutdown`, `pgm.inputs.list`, `pgm.source.select {input_id, profile}`, `pgm.source.clear`,
`pgm.status`, `pgm.sessions.list`, `pgm.perf.get`, `pgm.viewer.offer {viewer_id, sdp, profile, ice_servers[{url,username,credential}]}`
→ `{sdp}`, `pgm.viewer.close {viewer_id}`, `pgm.recording.start {file_path}`, `pgm.recording.stop`, `pgm.recording.status`,
`pgm.snapshot {quality}` → `{jpeg_base64,width,height,captured_at_ms}`. Ereignisse: `ready`, `pgm_status`, `pgm_signal`, `pgm_error`,
`pgm_encoder_configured`, `pgm_recording`, `pgm_recording_encoder_restarted`, `pgm_recording_signal_mismatch`, `pgm_recording_fps_changed`, `pgm_inputs_changed`,
`pgm_viewer_state`, `pgm_audio_unavailable`, `pgm_perf`, `shutdown`.
Nur der Windows-Helper (vorbereitet, `pgm-live-preview-windows.md`): das Signal trägt `"decode":"mjpg"`, wenn das
Gerät MJPG liefert und vor dem Encoder dekodiert wird; `pgm.recording.start` antwortet `recording_unsupported`; dazu
die Ereignisse `pgm_uvc_modes`, `pgm_uvc_mode_selected`, `pgm_uvc_mode_rejected`, `pgm_capture_error`,
`pgm_audio_paired`. `pgm_encoder_configured` nennt dort außerdem den gewählten Encoder (`name`, `vendor_id`, `vendor`,
`settings`; ebenso `pgm_status` unter `encoder`), und `--probe` listet `encoder_candidates`. Auf macOS ändert sich an
Signal, Antworten und Ereignissen nichts, bis auf zwei Schlüssel in `pgm_encoder_configured`, die es auf beiden
Plattformen gibt: `backend` und `hardware`.

## Build
- `npm run build:pgm-helper` (macOS): CMake, libdatachannel v0.22.6 und libopus 1.5.2 per FetchContent (fester Tag),
  TLS statisch über Homebrew `openssl@3` (`brew install openssl@3`), Bundle signiert wie der Meeting-Helper.
  Offline: `FETCHCONTENT_SOURCE_DIR_LIBDATACHANNEL` / `FETCHCONTENT_SOURCE_DIR_OPUS` setzen.
- `SKIP_PGM_HELPER_BUILD=1` lässt Build und Artefakt-Prüfung aus (Windows-Builds, CI ohne Netz).
- Tests: `npm run test:pgm-helper-native` (ctest: Annex B inkl. SPS-`profile_idc`, Bitratenleiter und Aufnahme-Ziel,
  Archiv-Policy, Signalmessung, Aufnahme-Signal-Gate, Encoder-Neuaufbau-Regel (`encode_failure_policy_test`),
  RPC-Dispatch, Transport, VideoToolbox-Smoke mit zwei parallelen
  Encodern Main/High (überspringt ohne Hardware-Encoder), WebRTC-Loopback mit zwei Peers im Prozess). Meeting-Seite:
  `npm run test:meeting-helper-native` (`frame_pipeline_gating_test` für den Heartbeat,
  `program_stream_nv12_loopback_test` für Neuaufbau nach N Ablehnungen bzw. defektem Encoder mit erhaltenem
  Keyframe-Wunsch und `encoder_restarts`). Die Verdrahtung
  des Aufnahme-Encoders in `PgmEngine` ist mit `pgm_core` allein nicht testbar (Capture/VideoToolbox) und wird im
  Feldtest per ffprobe und `pgm_perf` geprüft.
- Medien laufen nie über den Relay; Signalisierung über den signierten Befehlsweg.
