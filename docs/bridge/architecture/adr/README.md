# Architecture Decision Records (ADR)

Entscheidungen, die eine bestehende Doktrin berühren (Prozessgrenzen, Data Plane, Drittbibliotheken), werden hier
festgehalten: ein Dokument je Entscheidung, nummeriert, nie umgeschrieben. Ersetzt eine neue Entscheidung eine alte,
bekommt die alte den Status „abgelöst durch ADR-NNNN“.

| ADR | Titel | Status |
|---|---|---|
| [0001](0001-adr-prozess.md) | ADR-Prozess | akzeptiert |
| [0002](0002-pgm-helper-eigener-prozess.md) | Live-PGM: eigener nativer Helper-Prozess | akzeptiert |
| [0003](0003-framebus-v2-yuv-capture-ring.md) | FrameBus v2 als YUV-Ring für DeckLink-Eingang | akzeptiert; nicht umgesetzt (DeckLink-Eingang, Phase 3/4; der Bus ist Version 1 und RGBA-only) |
| [0004](0004-libdatachannel-fuer-pgm-webrtc.md) | libdatachannel als WebRTC-Stack des PGM-Helpers | akzeptiert; TLS-Backend abgelöst durch ADR-0009 |
| [0005](0005-live-stream-bibliothek-fuer-pgm-und-meeting.md) | Gemeinsame `live_stream`-Bibliothek für PGM- und Meeting-Helper | akzeptiert |
| [0006](0006-pgm-aufnahme-eigener-encoder.md) | PGM-Aufnahme mit eigenem H.264-High-Hardware-Encoder | akzeptiert |
| [0007](0007-meeting-programm-im-hochformat.md) | Meeting-Programm im Hochformat (9:16) | akzeptiert; Bildraten-Vergleich abgelöst durch ADR-0010 |
| [0008](0008-session-event-log-nur-auf-opt-in.md) | Session-Event-Log nur auf Opt-in | akzeptiert; für den Aufnahme-Upload abgelöst durch ADR-0011 |
| [0009](0009-live-pgm-windows-media-foundation.md) | Live-PGM unter Windows: Media-Foundation-Hardware-Encoder, OpenSSL statisch, WASAPI | akzeptiert (Umsetzung hinter Schaltern); Schalter-Standard für RC-Builds abgelöst durch ADR-0015 |
| [0010](0010-meeting-aufnahmeformat-und-faehigkeiten.md) | Meeting: Aufnahmeformat und Fähigkeiten | akzeptiert (Fähigkeitsmodell und macOS-Codecs umgesetzt; Windows-HEVC, 4K, 50/60 fps folgen; 4K ohne Keying unter macOS umgesetzt, am Gerät nicht gemessen, seit 2026-12-09 ohne Schalter freigegeben, Nachträge 2026-11-24 und 2026-12-09; Grafik-Formatwächter, Hochformat aus 4K und Kameradrehung unter macOS umgesetzt, am Gerät nicht gemessen, Nachtrag 2026-11-26) |
| [0011](0011-aufnahme-upload-zur-plattform.md) | Aufnahme-Upload zur Plattform | akzeptiert |
| [0012](0012-kamera-warmer-wechsel-und-select.md) | Meeting-Kamera: additiver Satz, warmer Wechsel, `camera.select` oeffnet | akzeptiert (macOS; Windows-Aufnahmepfad unveraendert) |
| [0013](0013-kamera-kontinuitaet.md) | Kamera-Kontinuitaet: Regeln und Nachweis | akzeptiert (Regeln und Nachweis; Umsetzung in Stufen) |
| [0014](0014-die-bridge-besitzt-die-verbindungen.md) | Die Bridge besitzt die Verbindungen: Soll und Ist getrennt, eine Überwachung, Verbinden beim Start | akzeptiert (Umsetzung in Stufen) |
| [0015](0015-windows-live-pgm-im-rc-kanal.md) | Windows-Live-Programm im RC-Kanal an | akzeptiert |
