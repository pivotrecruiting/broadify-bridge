# Integration – Glossar

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Begriffe
- **OutputKey**: Kennung des Output‑Modus: `stub`, `framebus`, `browser_input`, `key_fill_sdi`, `key_fill_ndi` (nicht verfügbar), `video_sdi`, `video_hdmi`
- **Layer**: Eine gerenderte Grafik‑Ebene
- **Preset**: Gruppe von Layern unter gleicher `presetId`
- **PortRole**: Rolle eines Ports (`fill`, `key`, `video`)
- **DeviceDescriptor**: Normiertes Geräte‑Objekt der Bridge
- **Graphics Bundle**: HTML/CSS + Defaults + Assets
- **Renderer**: Offscreen‑Rendererprozess für HTML/CSS; schreibt in den FrameBus
- **FrameBus**: Shared‑Memory‑Segment, in das der Renderer Frames schreibt und aus dem die Output‑Helper lesen (Data Plane)
- **Helper**: Sammelbegriff für die nativen Prozesse (DeckLink, Display, Display‑Info, Meeting, PGM, ATEM‑USB, VCam)
- **Engine**: Angebundener Bildmischer (`atem`, `vmix`, `tricaster`, `rodecaster`)
- **Transport**: Verbindungsweg zur Engine (`network` oder `usb`)
- **Relay**: Cloud‑Dienst, der signierte Commands der Web‑App an die Bridge zustellt
- **Pairing**: Kopplung einer Bridge mit einer Organisation der Web‑App über einen kurzlebigen Pairing‑Code; die Bridge prüft ihn im Command `bridge_pair_validate`
- **Enrollment**: Anmeldung der Bridge am Relay nach dem Pairing; die Enrollment‑Daten kommen mit `bridge_pair_validate` (`docs/bridge/features/relay-protocol.md`)
- **Lane**: Serielle Warteschlange für Side‑Effect‑Commands; je Lane‑Schlüssel eine Queue, verschiedene Lanes laufen unabhängig
- **`browser_input`**: Output‑Modus ohne Renderer‑Frames; die Bridge liefert eine Seite für einen vMix Browser Input aus
- **Meeting‑Ebenen**: Grafik‑Ebenen `meeting-back` und `meeting-front` des Meeting‑Programms
- **PGM**: Programmbild; hier die Live‑Vorschau über den PGM‑Helper
- **Companion**: Bitfocus Companion, von der Bridge angesteuert (`docs/bridge/features/companion.md`)
- **Makro vs. Makro‑Ausführung**: Das Makro ist der Katalogeintrag der Engine (`MacroT`), die Ausführung ein einzelner Lauf (`MacroExecutionT`)
