# Bridge Feature – Graphics Commands & Payloads

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Zweck
Diese Doku beschreibt die Graphics‑Commands (`graphics_*`), deren Payload‑Schemas, Validierung und Laufzeit‑Verhalten.

## Einstiegspunkte
- Relay: `apps/bridge/src/services/relay-client.ts`
- Command Router: `apps/bridge/src/services/command-router.ts`
- Schemas: `apps/bridge/src/services/graphics/graphics-schemas.ts`
- Orchestrierung: `apps/bridge/src/services/graphics/graphics-manager.ts`

## Command‑Envelope (Relay)
Relay liefert eine Message vom Typ `command`. Das Beispiel ist verkürzt: der echte Envelope trägt zusätzlich `sequence`, `meta` und `signature` (siehe [Relay‑Protokoll](./relay-protocol.md)).
```json
{
  "type": "command",
  "requestId": "<uuid>",
  "command": "graphics_send",
  "payload": { ... }
}
```
Antwort:
```json
{
  "type": "command_result",
  "requestId": "<uuid>",
  "success": true,
  "data": {}
}
```

## Commands – Übersicht
- `graphics_configure_outputs`
- `graphics_send`
- `graphics_update_values`
- `graphics_update_layout`
- `graphics_remove`
- `graphics_remove_preset`
- `graphics_test_pattern`
- `graphics_list`
- `graphics_list_meeting`

## Größenlimits
- Der Relay begrenzt eine WebSocket-Nachricht auf 2 MiB; das gilt für den gesamten Command samt Bundle.
- Der Renderer-IPC begrenzt den Header einer Nachricht auf 8 MiB (siehe `docs/bridge/subsystems/renderer-ipc.md`).

## Ausführung: Lanes
Side-Effect-Commands laufen pro Lane strikt seriell, verschiedene Lanes
unabhängig voneinander (`relay-client.ts`). Die Lane eines Commands bestimmt
`resolveRelayCommandLane` (`relay-command-policy.ts`) aus Policy und Payload:

| Command | Payload | Lane |
| --- | --- | --- |
| `graphics_send`, `graphics_update_values`, `graphics_update_layout`, `graphics_remove` | `layerId` beginnt mit `meeting-` | `meeting.graphics` |
| dieselben vier Commands | jede andere `layerId` | `graphics` |
| `graphics_configure_outputs`, `graphics_remove_preset`, `graphics_test_pattern` | beliebig | `graphics` |

Eine Meeting-Ebene liegt auf einem eigenen Renderer (Meeting-Planes). In der
gemeinsamen Lane wartete ein Meeting-`graphics_send` hinter einem
Studio-`graphics_configure_outputs` (lokale SLA 16 s), das ihn nicht berührt.
`meeting.graphics` ist die Lane, in der auch die Meeting-Planes konfiguriert
werden (`meeting_graphics_configure_outputs`) – so wie eine Studio-Ebene die
Lane des Studio-Outputs teilt. Innerhalb der Lane bleibt die Reihenfolge
erhalten (ein `graphics_remove` überholt kein `graphics_send`).

Nur die Lane hängt von der Payload ab. Timeouts, SLA, Replay-Policy und
Queue-Tiefe (8 wartende Commands pro Lane) sind die der Policy.
`command_queued` und `command_started` melden als `concurrencyKey` die Lane,
in der der Command wirklich wartet und läuft; `queuePosition` zählt in
derselben Lane.

Die Regel für "Meeting-Ebene" ist `isMeetingLayerId`
(`graphics/meeting-layer-id.ts`), dieselbe, nach der der Command-Router den
Manager wählt.

## 1) graphics_configure_outputs
Schema: `GraphicsConfigureOutputsSchema`

**Payload (Beispiel)**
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

**Validierung / Regeln**
- `outputKey` bestimmt Pflicht‑Targets und Port‑Rollen.
- `key_fill_sdi`: Output1=Fill, Output2=Key, beide SDI, gleiche Device.
- `video_sdi`: ein SDI‑Port, **nicht** Key.
- `video_hdmi`: ein HDMI/DisplayPort/Thunderbolt‑Port.
- `stub`: keine zusätzliche Port‑Validierung.
- `key_fill_ndi`: nicht verfügbar, wird mit `output_config_error` abgelehnt.
- `format` wird gegen unterstützte Modes geprüft (DeckLink und Display-Ports).
- `format.displayModeId` ist optional und nur für DeckLink relevant. Wenn gesetzt,
  muss der Helper diesen Mode für den Zielport melden; die Adapter übergeben ihn
  als `--display-mode`.
- Display-Targets tragen Listen-Indizes ab `0`; die Bridge akzeptiert diese
  Werte, ignoriert sie fuer Display-Ausgaben und meldet ungueltige Payloads als
  lesbares `output_config_error`.

## Read-only Output/Status Commands
- `get_status` liefert zusätzlich `platform` und
  `outputCapabilities.decklink`.
- `list_outputs` liefert zusätzlich `diagnostics.platform` und
  `diagnostics.decklink.state` (`ok`, `unsupported_platform`,
  `helper_missing`, `api_unavailable`, `no_devices`).

## 2) graphics_send
Schema: `GraphicsSendSchema`

**Payload (Beispiel)**
```json
{
  "layerId": "lower-third-1",
  "category": "lower-thirds",
  "backgroundMode": "transparent",
  "layout": { "x": 0, "y": 780, "scale": 1, "scaleX": 1, "scaleY": 1, "rotationZ": 0 },
  "zIndex": 30,
  "bundle": {
    "manifest": { "render": { "width": 1920, "height": 1080, "fps": 50 } },
    "html": "<div data-root=\"graphic\">{{title}}</div>",
    "css": ".root{color:white;font-size:64px;}",
    "schema": {},
    "defaults": { "title": "Hello" },
    "assets": []
  },
  "values": { "title": "Breaking News" },
  "presetId": "package-1",
  "durationMs": 5000
}
```

**Validierung / Regeln**
- `canvas` (optional, Geschwister von `layout`): `{ "width": 1080, "height": 1920 }`, ganze Zahlen von 16 bis 7680. Größe der Ebenen-Box – Ebenen-Host und `#graphic-root` – in Ebenen-Pixeln **vor** der Layout-Transformation; das Layout positioniert diese Box. Ohne das Feld ist die Box 1920×1080 wie bisher. Ein weiteres `graphics_send` derselben `layerId` setzt die Box neu (anderes `canvas`, oder ohne Feld wieder 1920×1080); `graphics_update_layout` ändert sie nicht. Ungültige Werte werden wie jedes andere ungültige Feld abgelehnt. Unterstützung: `capabilities.meeting.layer_canvas` (ADR-0007). Bridges ohne die Capability werten das Feld nicht aus (sie entfernen es, sehr alte lehnen den Send ab) – nur mit Capability senden.
- `durationMs` erfordert `presetId`.
- `presetId` ist **exklusiv**: ein Send mit `presetId` räumt konkurrierende Ebenen derselben Replace-Gruppe (alle Nicht-`backgrounds`) weg (`prepareBeforeRender` → `removeLayersNotInPreset`) und setzt das aktive Preset.
- Eine Ebene mit gleicher `layerId` wird an Ort und Stelle ersetzt, nicht erst entfernt. Ebenen anderer Kategorien des alten Presets gehen erst weg, nachdem die neue Ebene an den Renderer übergeben ist (Überblendung statt Leerbild).
- Ein Send ohne `presetId` räumt ein aktives Preset ab: alle seine Ebenen werden entfernt, das aktive Preset ist danach leer (`removePresetLayersDeferred`).
- `durationMs` > 0 startet einen Timer, sobald die Bridge die Ebene an den Renderer übergeben hat, nicht erst beim ersten Ausgabebild (`graphics-preset-timer.ts`). Weitere Sends desselben Presets mit unverändertem `durationMs` starten ihn nicht neu; `0` schaltet ihn ab. Nach Ablauf werden alle Ebenen des Presets entfernt.
- `reportPresetId` ist **reporting-only**: es lässt die Ebene unter `graphics_status.activePresets` erscheinen (damit Steuer-Clients den aktiven Preset-Zustand spiegeln), nimmt aber **nie** am exklusiven Ownership-Pfad teil und setzt kein aktives Preset. Additive Ebenen (Meeting-Presets, die mit der Content-Ebene und über Kategorien hinweg koexistieren) senden `reportPresetId` statt `presetId`. Nicht mit `durationMs` kombinieren (nur `presetId` erfüllt die durationMs-Regel).
- Interne Meeting-Content-Layer (`meeting-content-video`, `meeting-browser-source`) werden nicht ueber `graphics_status` gemeldet. Ihr autoritativer Zustand steht in `meeting_status.content_source` (siehe [Meeting Status Contract](./meeting-status-contract.md)).
- `manifest.render` wird auf das aktive Output-Format normalisiert (`outputConfig.format`).
- Bei Abweichung zwischen Payload und aktivem Output-Format wird ein Warn-Log geschrieben, der Send wird nicht abgebrochen.
- `rejectFormatMismatch` (optional, Boolean, nur Meeting-Ebenen `meeting-*`, ADR-0010 Nachtrag 2026-11-26): Formatwächter. Mit `true` prüft der Command-Router **vor** dem Manager, ob `manifest.render.width`/`.height` zum laufenden Meeting-Programm passen (`program_format` aus `meeting_get_state`, nicht das Format der Ebene). Weicht eine der beiden ab, wird nichts gezeichnet, keine Ebene gemerkt und kein Preset gezählt; die Antwort ist ein `command_result` mit `success: false`, `errorCode: "graphics_program_format_mismatch"` und `data` `GraphicsProgramFormatMismatchDataT` `{ expected: { width, height, fps }, got: { width, height, fps|null }, plane: "back"|"front" }`. Während eines Engine-Starts (Neustart eines Formatwechsels, Absturz-Neustart) gilt das Format des laufenden Starts. Nicht abgelehnt wird: ohne Flag (dann die Warnung oben), ohne laufende oder startende Engine, ohne Zahlen in `render.width`/`.height`, und wenn nur die Bildrate abweicht. Unterstützung: `capabilities.meeting.graphics_format_guard`; ältere Bridges entfernen das Feld (`.strip()`), also nur mit Capability senden. Die Web-App liest bei diesem Code den Zustand neu und sendet genau einmal neu.
- HTML/CSS wird gesäubert und gegen gefährliche Inhalte geprüft.
- Assets müssen im Bundle enthalten oder bereits registriert sein.
- Bei Outputs mit Alpha wird `backgroundMode` erzwungen auf `transparent`.
- Unterstützte Kategorien sind `backgrounds`, `lower-thirds`, `overlays` und `slides`.
- Die Bridge gibt kein Layering je Kategorie vor: `zIndex` ist ein Pflichtfeld der Payload und wird unverändert übernommen.

## 3) graphics_update_values
Schema: `GraphicsUpdateValuesSchema`

**Payload**
```json
{ "layerId": "lower-third-1", "values": { "title": "Update" } }
```

**Verhalten**
- Merged Werte in den Layer‑State.
- Aktualisiert Bindings und triggert Renderer‑Update.

## 4) graphics_update_layout
Schema: `GraphicsUpdateLayoutSchema`

**Payload**
```json
{ "layerId": "lower-third-1", "layout": { "x": 0, "y": 700, "scale": 1, "scaleX": 1, "scaleY": 0.9, "rotationX": 0, "rotationY": 0, "rotationZ": 12 }, "zIndex": 40 }
```

**Verhalten**
- Aktualisiert Layout (Transform) und optional `zIndex`.

## 5) graphics_remove
Schema: `GraphicsRemoveSchema`

**Payload**
```json
{ "layerId": "lower-third-1" }
```

**Verhalten**
- Entfernt den Layer aus Renderer und State.
- Der Renderer setzt den Root-State auf `state-exit` mit der vorhandenen Animation und entfernt den Layer nach Ablauf der Exit-Animation.

## 6) graphics_remove_preset
Schema: `GraphicsRemovePresetSchema`

**Payload**
```json
{ "presetId": "package-1" }
```

**Verhalten**
- Entfernt alle Layer dieses Presets.

## 7) graphics_test_pattern
**Payload:** none

**Verhalten**
- Entfernt alle Layer.
- Sendet Test‑Pattern‑Layer.

## 8) graphics_list
**Payload:** none

**Antwort** (Auszug)
```json
{
  "source": "studio",
  "outputConfig": { ... },
  "layers": [ { "layerId": "...", "category": "...", "layout": { ... }, "zIndex": 30, "presetId": "...", "reportPresetId": "..." } ],
  "activePreset": { "presetId": "...", "durationMs": 5000, "layerIds": ["..."] },
  "activePresets": [ { "presetId": "...", "durationMs": 5000, "layerIds": ["..."] } ]
}
```
- Deckt nur die **Studio**-Plane ab.

## 9) graphics_list_meeting
**Payload:** none

**Antwort**
```json
{ "planes": [ { "source": "meeting-back", ... }, { "source": "meeting-front", ... } ] }
```
- Read-only Status der beiden Meeting-Graphics-Planes (jede Plane wie `graphics_list`, inkl. `source` und `activePresets` mit den per `reportPresetId` gemeldeten Meeting-Presets).
- Initialisiert die Meeting-Manager **nicht** (sicher aufrufbar ohne laufendes Meeting → leere Planes).
- Teil des Reconnect-Resync (`graphics_meeting_snapshot`), damit Preset-Badges nach einem Relay-Reconnect autoritativ bleiben (das Studio-`graphics_list` deckt die Meeting-Planes nicht ab).

## Sicherheitsregeln (Templates)
- Keine `<script>` Tags, Inline‑Events, externe URLs oder `@import`.
- Nur `asset://<assetId>` für lokale Assets.
- CSS‑Kommentare werden vor Validation entfernt.

## Relevante Dateien
- `apps/bridge/src/services/relay-client.ts`
- `apps/bridge/src/services/command-router.ts`
- `apps/bridge/src/services/relay-command-policy.ts`
- `apps/bridge/src/services/graphics/meeting-layer-id.ts`
- `apps/bridge/src/services/graphics/graphics-manager.ts`
- `apps/bridge/src/services/graphics/graphics-schemas.ts`
- `apps/bridge/src/services/graphics/template-sanitizer.ts`
- `apps/bridge/src/services/graphics/asset-registry.ts`
