# Integration Flow – Helper‑Protokolle

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Ziel
Übersicht über die nativen Helper und ihre Protokolle. Die Details stehen in den jeweiligen READMEs; ausführlich beschrieben ist hier nur der DeckLink‑Helper.

## Helper im Überblick
| Helper | Doku |
| --- | --- |
| DeckLink (macOS) | `apps/bridge/native/decklink-helper/README.md` |
| Display | `apps/bridge/native/display-helper/README.md` |
| Meeting | `apps/bridge/native/meeting-helper/README.md` |
| ATEM‑USB | `apps/bridge/native/atem-usb-helper/README.md` |
| VCam | `apps/bridge/native/vcam-helper/README.md`, `apps/bridge/native/vcam-helper/windows/README.md` |
| FrameBus (Addon) | `apps/bridge/native/framebus/README.md` |
| PGM, Display‑Info | kein README; für PGM siehe die ADRs unter `docs/bridge/architecture/adr/` |

## DeckLink: CLI‑Modi
- `--version` → JSON mit `helperVersion` und `builtAt`
- `--list` → JSON‑Array mit Devices
- `--list --with-diagnostics` → `{"devices":[...],"diagnostics":{...}}`
- `--list-modes --device <id> --output-port <id>` → JSON‑Array mit Display‑Modes
- `--watch` → JSON‑Events (device_added/device_removed)
- `--playback` → liest Frames aus dem FrameBus (`--framebus-name`); stdout‑Events `ready`, `playback_started`, `metrics`, `warning`, `fatal`

## DeckLink: stdin‑Header (Altpfad)
Die Bridge sendet keine Frames über stdin. Der Helper enthält den stdin‑Pfad weiterhin als zweite Quelle; der Header dient heute dem Shutdown.
- Magic: `BRGF`
- Version: `1`
- Type: `FRAME` oder `SHUTDOWN`
- Width/Height
- Timestamp
- Payload‑Length

## Ablauf (Mermaid)
```mermaid
sequenceDiagram
  participant Bridge as OutputAdapter
  participant Helper as DeckLink Helper
  participant FB as FrameBus

  Bridge->>Helper: spawn --playback --framebus-name <name>
  Helper->>FB: read frames
  Helper-->>Bridge: stdout (ready, playback_started, metrics, warning, fatal)
```

## Relevante Dateien
- `apps/bridge/native/decklink-helper/src/decklink-helper.cpp`
- `apps/bridge/src/modules/decklink/decklink-helper.ts`
- `apps/bridge/src/services/graphics/output-adapters/*` (gemeinsame Prozesshülle: `helper-process-session.ts`)
