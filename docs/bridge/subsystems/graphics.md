# Bridge Subsystem – Graphics Pipeline

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Zweck
Dieses Subsystem rendert Graphics‑Layer (HTML/CSS) zu RGBA‑Frames und liefert sie an Hardware‑Outputs (z. B. DeckLink SDI/HDMI oder Display-Output). Es orchestriert Assets, Layouts, Presets und Output‑Konfiguration.

## Verantwortlichkeiten
- Validierung und Sanitizing von Graphics‑Payloads
- Rendering über separaten Electron‑Offscreen‑Prozess (Single-Window)
- Session-Konfiguration über FrameBus
- Output‑Konfiguration und Format‑/Target‑Validierung
- Steuerung von Output-Transitions (atomare Re-Konfiguration)

## Entry Points (Commands)
Graphics‑Commands kommen über den Relay‑Client in die Bridge:
1. `apps/bridge/src/services/relay-client.ts` empfängt `command`‑Messages.
2. `apps/bridge/src/services/command-router.ts` dispatcht `graphics_*`.
3. `apps/bridge/src/services/graphics/graphics-manager.ts` führt aus.

Relevante Commands:
- `graphics_configure_outputs`
- `graphics_send`
- `graphics_update_values`
- `graphics_update_layout`
- `graphics_remove`
- `graphics_remove_preset`
- `graphics_test_pattern`
- `graphics_list`
- `graphics_list_meeting`

## Datenfluss (Mermaid)
```mermaid
sequenceDiagram
  participant Relay as Relay Server
  participant RC as RelayClient
  participant CR as CommandRouter
  participant GM as GraphicsManager
  participant R as RendererClient
  participant ER as ElectronRenderer
  participant FB as FrameBus
  participant OA as OutputAdapter
  participant H as Native Helper

  Relay->>RC: command (graphics_*)
  RC->>CR: handleCommand(command, payload)
  CR->>GM: graphics_*()
  GM->>GM: validate + sanitize
  GM->>R: configure/render/update/remove
  R->>ER: IPC renderer_configure/create/update/remove
  ER->>FB: write RGBA frames
  OA->>H: spawn + FrameBus-Parameter
  H->>FB: read frames
```

## Drei Manager, kein gemeinsamer Prozesszustand
Die Klasse `GraphicsManager` läuft dreimal im Bridge-Prozess: der
Studio-Singleton (`graphicsManager`) und die beiden Meeting-Planes
(`meetingBackGraphicsManager`, `meetingFrontGraphicsManager` in
`meeting/meeting-graphics-manager.ts`). Studio und Meeting laufen gleichzeitig;
kein Manager darf Zustand eines anderen verändern.

- **Browser-Input-Runtime:** Jeder Manager hat seine eigene
  `BrowserInputRuntime`-Instanz. Nur der Studio-Singleton bekommt die geteilte
  Instanz `browserInputRuntime`, die die Route `/graphics/browser-input*` für
  vMix ausliefert. Die Runtime einer Meeting-Plane steht nie auf
  `browser_input`, bleibt also leer und wird von niemandem gelesen. Vorher
  teilten sich alle drei Manager die eine Instanz: jedes `configureOutputs`
  und jedes `shutdown` einer Meeting-Plane (auch der Pre-Warm bei
  `meeting_engine_start`) leerte die Studio-Ebenen der vMix-Seite und setzte
  `browserInput` im Studio-Status auf `null`.
- **FrameBus-Env:** Die `BRIDGE_FRAMEBUS_*`-Variablen gehören dem
  Studio-Singleton. Die Meeting-Planes geben ihren festen Bus beim Spawn an
  ihren eigenen Renderer weiter, ohne `process.env` zu schreiben. Details:
  `docs/bridge/architecture/graphics-realtime-framebus.md`.
- **Relay-Lane:** `graphics_send`, `graphics_update_values`,
  `graphics_update_layout` und `graphics_remove` für eine Meeting-Ebene laufen
  in der Lane `meeting.graphics` (die Lane der Meeting-Planes), alle anderen `graphics_*`-Commands in der
  Lane `graphics`. Details: `docs/bridge/features/graphics-commands.md`.

Ob eine Ebene eine Meeting-Ebene ist, entscheidet genau eine Stelle:
`isMeetingLayerId` (`graphics/meeting-layer-id.ts`, `layerId` beginnt mit
`meeting-`). Command-Router (Wahl des Managers), Layer-Service (keine
Ein-Ebene-pro-Kategorie-Regel für Meeting-Ebenen) und Relay-Policy (Lane)
nutzen dieselbe Funktion.

## Preset-Ownership vs. reporting-only (`presetId` vs. `reportPresetId`)
- `presetId` ist **exklusiv/ownership**: löst `prepareBeforeRender` → `removeLayersNotInPreset` aus (fegt konkurrierende Nicht-`backgrounds`-Ebenen) und setzt das aktive Preset inkl. Timer. Für Studio-Presets (ein Preset ersetzt das andere).
- `reportPresetId` ist **reporting-only**: erscheint in `graphics_status.activePresets` (Badge-Sync über Steuer-Clients), berührt aber **nie** den Ownership-Pfad. Für **additive** Meeting-Presets, die mit der Content-Ebene und über Kategorien hinweg koexistieren. Meeting sendet `reportPresetId`, nie `presetId`.
- Single-Path bleibt gewahrt: `reportPresetId` sind reine Control-Plane-Metadaten (kein zweiter Render-Pfad/Fallback). Grouping in `GraphicsManager.getStatusSnapshot` nach `presetId ?? reportPresetId`; Ownership in `graphics-preset-service.ts` strikt `presetId`-only.
- Meeting-Planes werden über den read-only Command `graphics_list_meeting` in den Reconnect-Resync einbezogen (`graphics_meeting_snapshot`).

## Validierung & Sicherheit
- Zod‑Schemas: `apps/bridge/src/services/graphics/graphics-schemas.ts`
- Template‑Sanitizing: `apps/bridge/src/services/graphics/template-sanitizer.ts`
  - Blockiert Scripts, Inline‑Events, externe URLs, `@import`, etc.
- Asset‑Handling: `apps/bridge/src/services/graphics/asset-registry.ts`
  - Größenlimits, Aufräumen nach letzter Benutzung, Asset‑Manifest, `asset://`‑Protokoll im Renderer
- IPC‑Sicherheit Renderer:
  - Token‑Handshake, Payload‑Limits
  - Lokal gebunden an `127.0.0.1`

## Output‑Konfiguration & Device‑Validierung
`GraphicsManager.configureOutputs` validiert:
- Output‑Targets (Port‑Typ, Port‑Rolle, Verfügbarkeit)
- Format‑Support (Width/Height/FPS + Pixel‑Formats)

Dabei werden Device‑Infos aus `device-cache` und Display‑Modes aus Device-Modulen/Helpern verwendet:
- `apps/bridge/src/services/device-cache.ts`
- `apps/bridge/src/modules/decklink/decklink-detector.ts`
- `apps/bridge/src/modules/display/display-module.ts`
- `apps/bridge/src/modules/decklink/decklink-helper.ts`

Unter Windows liest der native Display-Helper die aktive Topologie über
`QueryDisplayConfig` und die unterstützten Modi über DXGI. Die Bridge validiert die
begrenzte JSON-Antwort, veröffentlicht stabile Output-IDs und behält rationale
Refresh-Raten wie `60000/1001` bei. PowerShell, WMI und WMIC sind nicht Teil dieses
Display-Erkennungspfads. Bei der Ausgabe wird der zuvor erkannte `\\.\DISPLAYn`-Target
intern wieder an den Helper übergeben, damit nicht per Name oder Auflösung geraten wird.

## Renderer‑IPC (Offscreen)
Renderer‑Client: `apps/bridge/src/services/graphics/renderer/electron-renderer-client.ts`
- Startet Electron‑Rendererprozess mit IPC‑Port + Token
- Befehle: `renderer_configure`, `set_assets`, `create_layer`, `update_values`, `update_layout`, `remove_layer`

Renderer‑Entry: `apps/bridge/src/services/graphics/renderer/electron-renderer-entry.ts`
- Ein Offscreen BrowserWindow (Single-Window) mit Layern via Shadow DOM
- `paint`‑Event liefert BGRA → RGBA
- Schreibt Frames in FrameBus; keine Frame-Payload über IPC
- Dedupliziert nur pixel-identische Paints per exaktem Buffer-Vergleich für
  maximal 1 s; schon ein einzelnes abweichendes Byte wird sofort geschrieben.
- Registriert `render-process-gone` und `unresponsive` auf dem Offscreen-Fenster:
  Der Renderer stoppt den FrameBus-Heartbeat, zerstört das Fenster, erstellt
  genau ein neues Offscreen-Fenster und spielt die gespeicherten Layer-Snapshots
  erneut ein. Ein zweiter Vorfall innerhalb von 60 s beendet den
  Rendererprozess mit Exit-Code 3, damit der Renderer-Client die bounded
  Prozess-Recovery übernimmt.

### Writer-Heartbeat & Reader-Reattach
Bei statischem Content feuern keine `paint`-Events und die FrameBus-Sequenz
parkt. Reader (z. B. der `GraphicsFrameBusReader` des Meeting-Helpers) werten
eine geparkte Sequenz nach 2 s als stale Mapping und schließen/reattachen das
Segment zyklisch (Idle-Reattach-Self-Heal; ein Log-Gate im Helper unterdrückt
den sich wiederholenden Idle-Zyklus im Log). Der Renderer verhindert das:
ein 1-s-Heartbeat (`framebus-heartbeat.ts`) re-publiziert den zuletzt
geschriebenen Frame mit **unverändertem** Timestamp – die Sequenz läuft
weiter (Reader bleiben attached), Konsumenten erkennen neue Frames aber per
Timestamp und rendern nichts erneut.

### Studio: Writer-Reuse by Name (Renderer-Recovery)
Studio-FrameBus-Regionen werden beim Renderer-Start per Name wiederverwendet
(`forceRecreate: false`). Stirbt der Electron-Renderer mitten in einer Show,
attached der Ersatzprozess an dieselbe Shared-Memory-Region, die DeckLink- oder
Display-Helper bereits gemappt haben. Sind Layer on air (`layersActive: true` in
`renderer_configure`) und trägt die Region schon Frames (`seq > 0`), bleibt das
letzte Frame des alten Renderers stehen, bis der Client die Layer direkt nach dem
`ready` erneut ausspielt. Sonst schreibt der Writer beim Anhängen das Idle-Frame:
Die Region überlebt unter macOS jeden Prozess bis zum Neustart des Rechners, ihr
Inhalt kann also von einem früheren Lauf stammen. Beim `shutdown` schreibt der
Renderer das Idle-Frame, bevor er den Writer schließt.
Der Client spielt die Layer nach jedem Ende des Renderers einmal neu aus, auch
wenn erst der nächste Befehl (`create_layer`, `update_values`, `update_layout`,
`remove_layer`) den neuen Renderer startet.
Eine Force-Recreation passiert nur als Self-Heal bei inkompatiblen Headern oder
Größen, weil diese Region dann für die aktuelle Geometrie ohnehin nicht nutzbar
ist.

Studio nutzt standardmäßig drei FrameBus-Slots. Das reduziert das Risiko, dass
ein schneller Writer den Slot überschreibt, den ein Output-Helper gerade liest.
`BRIDGE_FRAMEBUS_SLOT_COUNT` bleibt als expliziter Override erhalten.

### Writer-Reattach nach Bus-Neuanlage (Meeting-Engine-Start)
`meeting_engine_start` legt die Meeting-Grafik-Regionen (`bfy-meet-gfx-back`/
`-front`) per `forceRecreate` neu an. Ein bereits laufender Renderer hält dann
ein Mapping auf die alte (unlinkte) Region – Name und Geometrie stimmen
weiterhin, jeder Frame wäre für Leser der neuen Region unsichtbar. Deshalb:
`meeting-command-handler` ruft nach dem Clear
`invalidateRendererFrameBusAttachment()` auf beiden Meeting-Managern; das
nächste `renderer_configure` trägt `framebusReattach: true`, worauf der
Renderer-Entry seinen Writer schließt, per Name neu attached und die
bestehenden Layer neu in die frische Region zeichnet
(`scheduleCapturedWindowFrames("framebus_reattach")`). Läuft die Engine
bereits, ist `meeting_engine_start` idempotent (kein Clear, kein Invalidate) –
der Autostart eines zweiten Webapp-Clients darf die Regionen nicht unter dem
lebenden Helper neu anlegen. Ein abgelehnter Start (ADR-0007) fasst ebenfalls
nichts an: die Entscheidung fällt vor dem Clear, auch wenn der Start nur auf
einen noch laufenden Startvorgang mit anderer Geometrie träfe
(`MeetingHelperManager.getPendingStart()`); er wartet dann auf dessen Ergebnis,
statt die Regionen in der abgelehnten Größe neu anzulegen. Zwischen dieser
Entscheidung und `MeetingHelperManager.start()` darf kein `await` stehen, sonst
kann sich ein zweiter Start dazwischenschieben. POSIX-Regionen werden beim
Writer-`close()` bewusst NICHT unlinkt (Leser bleiben attached; Recycling
ausschließlich über den forceRecreate-Clear).

### Meeting-Grafik-Ebenen im Hochformat (ADR-0007)
Der Meeting-Compositor legt jede Grafik-Ebene per Cover auf die Leinwand. Bei
einer Hochformat-Engine (z. B. 1080×1920) rendern die beiden Meeting-Renderer
deshalb in Programmgröße: der Pre-Warm nach `meeting_engine_start` nimmt die
Leinwandgröße (Querformat unverändert 1920×1080@30), und
`meeting_graphics_configure_outputs` ersetzt eine Anfrage in der falschen
Ausrichtung durch die Engine-Geometrie. Die Bridge-eigenen Inhalts-Ebenen
(`meeting-content-layers.ts`) bekommen die Bühnengröße als Parameter. Der
Studio-Renderer ist davon nicht berührt. Das Offscreen-Fenster ist dann
1080×1920 (mit Supersampling 2160×3840) – unter Windows kann der
Arbeitsbereich das klemmen (`ensureWindowContentSize`), siehe ADR-0007.

### Ebenen-Box (`canvas`, ADR-0007)
Jede Template-Ebene ist eine Box: der Ebenen-Host und darin `#graphic-root`,
in das das Template gerendert wird. Das Layout (`translate` + `scale`,
Ursprung links oben) positioniert diese Box auf der Ebene. Die Box ist
1920×1080, solange `graphics_send` kein `canvas { width, height }` mitbringt;
mit `canvas` hat sie dessen Größe in Ebenen-Pixeln. So füllt ein Template, das
seine Box prozentual ausfüllt, ein 1080×1920-Programm mit `canvas` 1080×1920
und Layout `{0,0,1}` ganz – in der festen 1920×1080-Box wären es nur die oberen
1080×1080.

- Gesetzt wird die Box bei jedem `__createLayer`: ein weiteres `graphics_send`
  derselben Ebene mit anderem `canvas` ändert sie, ohne `canvas` ist sie wieder
  1920×1080. `graphics_update_layout` lässt sie stehen.
- Ohne `canvas` sind Renderer-Payload und DOM unverändert (per Test gepinnt).
- Supersampling: Die Box bleibt in Ebenen-Pixeln. `applyLayout` multipliziert
  Verschiebung und Skalierung mit der Render-Stufe, die Box selbst nie – so
  war es für die 1920×1080-Box schon immer.
- Beschnitten wird nur an der Ebene (`#graphics-root`, `overflow: hidden`);
  es gibt keine Bounds- oder Dirty-Rect-Logik pro Ebene. Der Paint-Handler
  schreibt immer das ganze Fenster.
- Der Wert läuft durch `GraphicsSendSchema` → `renderPreparedLayer` →
  `create_layer` → `__createLayer` und liegt im Layer-Cache des Clients und im
  Snapshot des Renderer-Prozesses, damit ein Replay nach einem Renderer- oder
  Fenster-Neustart die Box wiederherstellt.
- Beide HTML-Hosts nutzen `resolveLayerCanvas` aus
  `renderer/layout-runtime.ts`: der Offscreen-Renderer
  (`electron-renderer-dom-runtime.ts`) und die vMix-Browser-Input-Seite
  (`browser-input-page.ts`).
- Die Bridge-eigenen Inhalts-Ebenen (Videodatei, Browser-Quelle) brauchen kein
  `canvas`: sie sind in Pixeln der Bühne positioniert, und die Box beschneidet
  nicht.
- Die Web-App sendet `canvas` nur, wenn `capabilities.meeting.layer_canvas`
  gesetzt ist.

## Output‑Adapter
- `apps/bridge/src/services/graphics/output-adapters/decklink-video-output-adapter.ts`
- `apps/bridge/src/services/graphics/output-adapters/decklink-key-fill-output-adapter.ts`
- `apps/bridge/src/services/graphics/output-adapters/display-output-adapter.ts`
- `apps/bridge/src/services/graphics/output-adapters/stub-output-adapter.ts`

DeckLink und Display-Output nutzen FrameBus als Data-Plane. IPC bleibt Control-Plane.

## Output-Supervisor (Self-Heal)
Der `GraphicsOutputSupervisor` beobachtet den aktiven Output-Adapter ueber dessen
Lifecycle-Hook. Wenn ein DeckLink- oder Display-Helper nach `ready` unerwartet
endet, setzt der `GraphicsManager` `outputStatus: "error"`, veroeffentlicht
`output_helper_error` inklusive letzter Helper-stderr-Zeilen und plant eine
Re-Apply-Schleife mit Backoff. Die Transition laeuft weiterhin ueber
`GraphicsOutputTransitionService.runAtomicTransition`; es gibt keinen zweiten
Renderer, kein Bridge-Compositing und keinen Output-Fallback.

`outputStatus` beschreibt nur den Ausgang, `lastOutputError` den letzten Fehler.
Beide können nebeneinander stehen: `ready` mit gesetztem `lastOutputError` heißt,
dass der Ausgang läuft. Auf `error` geht der Status, wenn
- der Output-Helper endet,
- der Renderer aufgegeben wird (`rendererLifecycleState: "degraded"`),
- ein Ausgang nicht angewendet werden kann und kein vorheriger weiterläuft.

Ein einzelner Fehler des Renderers, eine abgelehnte Konfiguration und ein
gescheiterter Wechsel mit gelungenem Rollback lassen den Status stehen, wie er
war. Nach dem Rollback hält der Supervisor den vorherigen Ausgang wieder.

Wenn ein persistierter Output beim Start nicht angewendet werden kann, bleibt
der Status ebenfalls auf `error` statt auf `unconfigured` zurueckzufallen.
Snapshots tragen dann zusaetzlich `pendingOutputConfig` und `outputRecovery`
(`active`, `reason`, `attempt`, `nextRetryAt`). Kommt der konfigurierte Zielport
ueber die Device-Watcher wieder zurueck, versucht der Supervisor sofort ein
Re-Apply. Der Backoff laeuft von 2 s bis 60 s ohne Ende; Versuche gibt es nur,
solange das Zielgeraet angeschlossen ist (siehe
`docs/bridge/features/output-config.md`).

## `browser_input` (vMix Browser Input): Betriebs- und Sicherheitsmodell
Übernommen aus dem umgesetzten Plan `docs/integration/vmix-html5-browser-input-umsetzungsplan.md` (dort entfernt), gegen den Code geprüft.

Architekturentscheidungen:
- Die Browser-Input-Seite wird von der Bridge ausgeliefert (`GET /graphics/browser-input`, dazu `/state` und `/ws`, `apps/bridge/src/routes/graphics-browser-input.ts`), nicht von der WebApp.
- Der bestehende Commandpfad bleibt (`graphics_send`, `graphics_update_values`, `graphics_update_layout`, `graphics_remove`, `graphics_remove_preset`). Für `browser_input` rendert die Bridge keine Video-Frames, sondern schreibt den Grafikzustand in einen Laufzeit-Store (`browser-input-runtime.ts`).
- `browser_input` ist ein eigener Output-Key, damit `graphics_configure_outputs` und `graphics_status` wiederverwendbar bleiben.
- Genau ein Browser Input pro Bridge: eine feste URL, ein zusammengesetzter Scene-State.
- Der Zustand kommt aus der Bridge: Initialzustand und Diagnose über den HTTP-Snapshot, laufende Updates über den lokalen WebSocket.
- Die Bridge liefert einen Metadatenblock mit `browserInputUrl`, `recommendedInputName`, `transport: "websocket"`, `lastBrowserClientSeenAt` und `stateVersion`. Eine Aussage, ob der Input in vMix on air ist, gibt es nicht.
- Remote-vMix im LAN ist nicht Teil des Modells.

Betrieb und Sicherheit:
- Same-machine: Die Bridge gibt in den Metadaten Loopback-URLs (`127.0.0.1`) aus, auch wenn ihr HTTP-Server breiter gebunden ist. Ein LAN-Bind exponiert den Browser-Input-Pfad damit nicht stillschweigend.
- Die Routen sind lokal oder per Token erreichbar (`enforceLocalOrToken`). Der WebSocket der Seite nimmt zusätzlich den eigenen Origin der Bridge an (gleicher Host und Port wie die Anfrage, nur unter einem lokalen Hostnamen), siehe `docs/bridge/subsystems/server-routes.md`.
- Logging: keine Layer-Payloads, kein HTML/CSS und keine Secrets in Betriebslogs; der Browser-Input-Handshake nur als Meta-Information.

`engine_vmix_ensure_browser_input` (optionaler Relay-Command):
- Nutzt keine vom Client gesendete URL, sondern `browserInputUrl` und `recommendedInputName` der Bridge.
- Sucht einen vorhandenen Browser Input mit dem konfigurierten Namen und setzt die URL per `BrowserNavigate`. Passt keiner, legt er den Input per `AddInput` an und benennt ihn per `SetInputName` (`apps/bridge/src/services/engine/adapters/vmix-http-client.ts`).
- Die URL wird nicht aus vMix zurückgelesen. Das manuelle Setup bleibt als Rückfall.

Offen: Abnahme auf einer echten Maschine mit laufendem vMix (Ablauf in `docs/integration/vmix-browser-input-qa-runbook.md`).

## Fehlerbilder (typisch)
- Output nicht konfiguriert → `Outputs not configured`
- Format/Port ungültig → Validation Fehler
- Renderer nicht verfügbar → Fallback auf Stub Renderer
- DeckLink Helper fehlt/keine Rechte → configure() Fehler
- Output-Helper endet nach Ready → `output_helper_error`, Supervisor-Recovery
- FrameBus nicht konfiguriert/verfügbar → `renderer_configure` schlägt fehl

## Relevante Dateien
- `apps/bridge/src/services/relay-client.ts`
- `apps/bridge/src/services/command-router.ts`
- `apps/bridge/src/services/graphics/graphics-manager.ts`
- `apps/bridge/src/services/graphics/graphics-output-transition-service.ts`
- `apps/bridge/src/services/graphics/graphics-schemas.ts`
- `apps/bridge/src/services/graphics/meeting-layer-id.ts`
- `apps/bridge/src/services/graphics/browser-input-runtime.ts`
- `apps/bridge/src/services/meeting/meeting-graphics-manager.ts`
- `apps/bridge/src/services/graphics/template-sanitizer.ts`
- `apps/bridge/src/services/graphics/asset-registry.ts`
- `apps/bridge/src/services/graphics/renderer/*`
- `apps/bridge/src/services/graphics/framebus/*`
- `apps/bridge/src/services/graphics/output-adapters/*`
- `apps/bridge/src/modules/decklink/*`
- `apps/bridge/src/modules/display/*`
