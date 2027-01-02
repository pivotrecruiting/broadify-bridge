# Bridge Feature – Output‑Konfiguration & Pixel‑Policy

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Zweck
Diese Doku beschreibt, wie Outputs konfiguriert, validiert und für Hardware‑Ausgabe vorbereitet werden (Ports, Formate, Pixel‑Formate, Range/Colorspace).

## Einstiegspunkte
- Command: `graphics_configure_outputs`
- Validierung/Orchestrierung: `apps/bridge/src/services/graphics/graphics-manager.ts`
- Schemas: `apps/bridge/src/services/graphics/graphics-schemas.ts`
- Target-/Format-Validierung: `apps/bridge/src/services/graphics/graphics-output-validation-service.ts`
- Output‑Policy: `apps/bridge/src/services/graphics/output-format-policy.ts`
- Port‑Parsing: `apps/bridge/src/services/graphics/output-adapters/decklink-port.ts`
- Device‑Detection: `apps/bridge/src/services/device-cache.ts`, `apps/bridge/src/modules/decklink/*`

## Payload (Beispiel)
```json
{
  "version": 1,
  "outputKey": "key_fill_sdi",
  "targets": {
    "output1Id": "<device>-sdi-a",
    "output2Id": "<device>-sdi-b"
  },
  "format": { "width": 1920, "height": 1080, "fps": 50, "displayModeId": 13 },
  "range": "legal",
  "colorspace": "auto"
}
```

## Output‑Key Regeln
- `key_fill_sdi`
  - Output1/Output2 erforderlich
  - Beide SDI, gleicher Device
  - Output1 = Fill, Output2 = Key
- `video_sdi`
  - Output1 erforderlich
  - SDI‑Port, **kein** Key‑Port
- `video_hdmi`
  - Output1 erforderlich
  - HDMI/DisplayPort/Thunderbolt‑Port
  - Kein DeckLink-Fallback: ist der Ziel-Port nicht im Device-Cache (Display
    abgezogen), wirft `selectOutputAdapter()` `output_device_not_found`
    („Display output `<id>` is not connected"); die persistierte Config bleibt
    erhalten, der Output-Supervisor wartet auf den Device-Change. Nur ein im
    Cache gefundener HDMI-Port eines DeckLink-Geräts nutzt den DeckLink-Adapter.
  - Opak (kein Alpha): externe Mischer (z. B. RØDECaster Video, ATEM) keyen
    auf die Hintergrundfarbe; Default Grün, siehe
    `docs/integration/rodecaster-video-integration.md`
- `key_fill_ndi`
  - Nicht verfügbar: Die Bridge lehnt den Ausgang mit `output_config_error` ab. Eine gespeicherte NDI‑Konfiguration aus früheren Versionen wird beim Start übergangen (Warnung im Log).
- `stub`
  - Keine Targets erforderlich

## Format‑Validierung
Validierung erfolgt über `validateOutputFormat` in `graphics-output-validation-service.ts`:
- Für DeckLink‑Outputs wird der Helper nach Display‑Modes abgefragt
- Für Display‑Outputs werden Port‑Modes aus der Device-Detection geprüft
- `requireKeying` wird gesetzt, wenn Key/Fill genutzt wird
- `format.displayModeId` ist optional und DeckLink-spezifisch. Wenn es gesetzt
  ist, muss der ausgewählte Port diesen Helper-Mode anbieten; der Adapter gibt
  ihn als `--display-mode <id>` an den Helper weiter. Ohne `displayModeId`
  bleibt der bisherige `{width,height,fps}`-Abgleich aktiv.
- Display-Targets tragen Listen-Indizes ab `0`; die Bridge akzeptiert diese
  Werte und ignoriert sie fuer Display-Ausgaben.
- Ungueltige Payloads liefern ein lesbares `output_config_error` statt der
  rohen Zod-Issue-Liste.
- Interlaced Modes bleiben containerbasiert: progressive 25-fps-Frames werden
  in einem 50i-Container ausgegeben; es gibt keine feldgenaue Bewegungsphasen-
  Erzeugung in der Bridge.
- Pixel‑Formate werden gegen die Policy geprüft
- In Development‑Mode wird Validierung übersprungen (Stub‑Output)

### Pixel‑Policy
- Video: `VIDEO_PIXEL_FORMAT_PRIORITY = ["10bit_yuv", "8bit_yuv"]`
- Key/Fill: `KEY_FILL_PIXEL_FORMAT_PRIORITY = ["8bit_argb"]`

## Range & Colorspace
- `range` und `colorspace` werden an den DeckLink Helper übergeben
- Stub‑Output ignoriert diese Felder

## Ablauf (Mermaid)
```mermaid
sequenceDiagram
  participant CR as CommandRouter
  participant GM as GraphicsManager
  participant DC as DeviceCache
  participant DH as DeckLink Helper

  CR->>GM: configureOutputs(payload)
  GM->>GM: validateOutputTargets
  GM->>DC: getDevices()
  GM->>DH: list display modes
  GM->>GM: validateOutputFormat
  GM-->>CR: success
```

## Persistierte Output-Config: Laden vs. Anwenden
- `graphicsManager.initialize()` (Bridge-Start) lädt und loggt die persistierte
  Config (`outputConfigStore`), wendet sie aber **nicht** an; Renderer und
  Assets werden wie bisher initialisiert. Das Anwenden beim Start übernimmt
  `restoreOutputOnStart()` (vierter Punkt).
- `graphicsManager.applyPersistedOutput()` wendet sie an – seit ADR-0014
  zuerst beim Bridge-Start (vierter Punkt); `mode_activate` mit
  `studio`/`conference` ruft sie ebenfalls und ist dann ein No-op
  (`docs/bridge/features/mode-activation.md`). Idempotent: No-op bei bereits
  konfiguriertem Output, laufender Supervisor-Recovery oder Apply in Flight.
- Fehlerbehandlung wie der frühere Startup-Apply: Config bleibt gespeichert,
  Stub-Adapter aktiv, `graphics_error` (typisierter Code, z. B.
  `output_device_not_found`, sonst `renderer_error`/`output_helper_error`),
  danach übernimmt der Supervisor mit `init_failed` (siehe unten). Bei Erfolg
  `graphics_status` mit `reason: outputs_configured`.
- **Wiederherstellung beim Bridge-Start (ADR-0014).** `startServer()` ruft
  `graphicsManager.restoreOutputOnStart()`, ohne Web-App. Ist das Gerät des gespeicherten Ausgangs angeschlossen
  (alle Ziel-Ports im Geräte-Cache), ist das derselbe Apply wie bei `mode_activate`. Ist es nicht angeschlossen, wird
  nichts versucht und nichts veröffentlicht: `outputStatus` wird `error` mit `output_device_not_found`, und der
  Supervisor wartet auf das Gerät. Eine Bridge, deren Anwender im Meeting sitzt und deren Studio-Gerät im Schrank
  liegt, bleibt still. Eine gespeicherte Stub-Config braucht kein Gerät und wird sofort angewendet. Damit braucht die
  Bridge `mode_activate` für nichts mehr.
- **Der Ausgang wird gehalten (`GraphicsOutputSupervisor` auf dem allgemeinen `ConnectionSupervisor`).**
  Ein Ausgang auf einem Gerät, den der Anwender eingerichtet hat, ist von da an gewünscht (`adopt`); ein Stub ist
  kein Ausgang. Fällt sein Helper weg (`helper_exit`) oder konnte er beim Start nicht wiederhergestellt werden
  (`init_failed`), holt der Supervisor ihn zurück:
  - Versuche mit Backoff 2 s → 60 s, **ohne Ende**.
  - Ein Versuch findet nur statt, solange das Gerät angeschlossen ist (`canAttempt` aus dem Geräte-Cache). Ein
    abgezogenes Gerät kostet nichts und meldet nichts; erscheint es, wird sofort versucht (`wake`).
  - Die Versuche des Supervisors sind still: `outputStatus` springt nicht auf `configuring`, es gibt kein
    `graphics_error`. Ändert sich der Grund des Fehlschlags, kommt einmal `graphics_status` mit
    `reason: output_error`. Ist das Gerät da und der Ausgang scheitert trotzdem (von einem anderen Programm belegt),
    versucht die Bridge es weiter, und der Ausgang kommt von selbst zurück, sobald das Gerät frei ist.
  - `graphics_status` mit `reason: output_recovery_scheduled` einmal je geplantem Versuch, nicht für ein Warten,
    das nur erneuert wird.
  - Ein manuelles `graphics_configure_outputs` und der Shutdown beenden das (`cancel`).
- **Wiederherstellung löscht die gespeicherte Config nie.** Ein Versuch des Supervisors (`applyOutputConfig` mit
  `source: "supervisor"`) läuft als `recovery` durch den Transition-Service: Schlägt er fehl, wird der neue Adapter
  gestoppt, FrameBus-Env und Renderer-Config bleiben beim bisherigen Stand, und es gibt kein „Rollback“ auf den alten
  Adapter. Der alte Adapter ist der ausgefallene; ihn neu zu starten scheitert bei abgezogenem Gerät ebenfalls, und
  genau dieses gescheiterte Rollback löschte bis dahin die gespeicherte Config (`outputConfigStore.clear()`). Folge
  war: UltraStudio bei laufender Bridge abgezogen, zwei Sekunden später war die Config von der Platte gelöscht, und
  nach einem Bridge-Neustart gab es keinen Ausgang mehr wiederherzustellen. Für eine Config, die der Anwender anwendet
  (`graphics_configure_outputs`), bleibt das Rollback mit dem Löschen bei gescheitertem Rollback, wie es war.
- **Ein gescheiterter Wechsel lässt den laufenden Ausgang bereit.** Wird die neue Config schon bei der Prüfung
  abgelehnt oder gelingt das Rollback, bleibt `outputStatus` `ready` mit der bisherigen `outputConfig`; der Grund steht
  in `lastOutputError` und kommt als `graphics_error`. Erst wenn auch das Rollback scheitert, wird der Status `error`.
- Das Warten auf den Device-Change hängt an der Geräteüberwachung. Die
  DeckLink-Überwachung (`watchDecklinkDevices`) startet ihren Helper nach einem
  Exit mit Backoff neu (1 s → 30 s). Acht Exits in Folge ohne stabilen Lauf
  beenden sie für diesen Bridge-Lauf (ein Helper, der gar nicht laufen kann,
  wird nicht endlos neu gestartet). Lief der Helper mindestens 60 s, beginnt
  das Budget neu: Abstürze über einen langen Bridge-Lauf summieren sich nicht
  mehr, und das Hot-Plug bleibt erhalten.

## Schema-Felder (Kurzreferenz)
Übernommen aus `docs/integration/config-schemas.md` (dort entfernt), gegen den Code berichtigt.

Graphics Output Config (Zod), Quelle `apps/bridge/src/services/graphics/schemas/output-schemas.ts` (`graphics-schemas.ts` re-exportiert nur):
- `version`
- `outputKey`: `stub`, `framebus`, `browser_input`, `key_fill_sdi`, `key_fill_ndi`, `video_sdi`, `video_hdmi`
- `targets` (`output1Id`, `output2Id`, `ndiStreamName`)
- `format` (`width`, `height`, `fps`, optional `displayModeId`)
- `range` (`legal|full`)
- `colorspace` (`auto|rec601|rec709|rec2020`)

Runtime Config (Bridge), Quelle `apps/bridge/src/services/runtime-config.ts`:
- `outputs` (`output1`, `output2`)
- `engine` (`type`: `atem|tricaster|vmix|rodecaster`, optional `transport`: `network|usb`, `ip`, `port`)

## Fehlerbilder
- Ports nicht verfügbar → Validation Error
- Display-Target nicht angeschlossen (Restore/Recovery) → `output_device_not_found`
- Format nicht unterstützt → Validation Error
- Helper nicht verfügbar → leerer Mode‑List → Validation Error
- Port‑IDs ungültig → parseDecklinkPortId() Fehler

## Relevante Dateien
- `apps/bridge/src/services/graphics/graphics-manager.ts`
- `apps/bridge/src/services/graphics/graphics-schemas.ts`
- `apps/bridge/src/services/graphics/output-format-policy.ts`
- `apps/bridge/src/services/graphics/output-adapters/decklink-port.ts`
- `apps/bridge/src/modules/decklink/decklink-helper.ts`
