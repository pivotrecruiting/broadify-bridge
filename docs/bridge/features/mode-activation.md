# Bridge Feature – Mode-Aktivierung (`mode_activate`)

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Warum
Die Bridge kennt die Modi der Web-App (Studio, Meeting) nicht; `config.mode` in
`routes/status.ts` ist die Laufzeitumgebung. Die Modusauswahl ist die
Startseite der Web-App (`/studio|/dashboard`, `/meeting`).

Conference wurde 2026-12 entfernt (Conference-Service der Bridge mit den
`conference_*`-Commands, Conference-Produkt der Web-App). Der Moduswert
`conference` bleibt im Schema, weil ältere Web-Apps ihn noch senden; die Bridge
behandelt ihn unverändert wie `studio`.

Feldbefund (rc.19, Windows, Meeting-Modus, 27.10.): Bei jedem Bridge-Start
stellte die Bridge Studio-Zustand wieder her, obwohl der Anwender im Meeting
war:

1. `startPersistedAutoConnect()` in `startServer()` verband nach 3 s die
   persistierte ATEM (unerreichbar) → 4 × `CONNECTION_TIMEOUT` in ~60 s, jeder
   als `engine_error`-Bridge-Event → Fehler-Toasts in der Web-App.
2. `graphicsManager.initialize()` wandte die persistierte Output-Config
   `video_hdmi` an; ohne angeschlossenes Display fand die Adapter-Factory keinen
   Port und fiel auf `DecklinkVideoOutputAdapter` zurück → auf Windows
   „DeckLink helper not executable", Supervisor-Retries, „Recovery attempts
   exhausted".

Entscheidung (27.10.): Die Web-App sagt der Bridge, in welchem Modus sie ist;
nur dann stellt die Bridge Studio-Verbindungen wieder her.

ADR-0014 hat das abgelöst: Die Bridge stellt Mischer und Ausgang beim eigenen
Start wieder her (`startServer()` in `apps/bridge/src/server.ts`), still und
ohne Web-App. `mode_activate` bleibt gültig, ist danach aber ein No-op.

## Command `mode_activate`
Allowlist/Policy: `relay-command-allowlist.ts`, `relay-command-policy.ts`
(Side-Effect, Timeout-Klasse `engine_connect` 18 s / 17 s, Lane `mode`,
`after_state_check`). Schema `ModeActivateSchema` in
`relay-command-schemas.ts` (strict).

Payload:
```json
{ "mode": "studio" }
```
`mode` ∈ `studio | meeting | conference`; unbekannte Modi oder zusätzliche
Keys → `command_result` mit `error: "Invalid payload for mode_activate: …"`.

Antwort (success):
```json
{
  "success": true,
  "data": { "mode": "studio", "restored": ["engine_autoconnect", "graphics_output"] }
}
```
`restored` listet, was **angestoßen** wurde, nicht was gelungen ist. Die
Ergebnisse kommen über die bestehenden Wege: `engine_status` / `engine_error`
(Bridge-Events) bzw. `graphics_status` / `graphics_error` und `get_status`.

Protocol-Typen: `BridgeModeT`, `ModeActivationRestoreTargetT`,
`ModeActivateResultT` in `packages/protocol/src/index.ts`.

## Was je Modus wiederhergestellt wird
| Modus | Engine-Auto-Connect | Persistierte Graphics-Output-Config | `restored` |
| --- | --- | --- | --- |
| `studio` | ja, falls nicht schon geschehen: Die Bridge stellt den Mischer seit ADR-0014 bereits beim eigenen Start wieder her (`engineAdapter.startPersistedAutoConnect()`, 3 s Delay, danach Versuche ohne Ende; nicht nach einem Trennen durch den Anwender). Der Aufruf hier ist dann ein No-op | ja, falls nicht schon geschehen: Auch den Ausgang stellt die Bridge seit ADR-0014 beim eigenen Start wieder her (`graphicsManager.restoreOutputOnStart()`). `graphicsManager.applyPersistedOutput()` ist dann ein No-op | `["engine_autoconnect", "graphics_output"]` |
| `conference` (nur noch von älteren Web-Apps gesendet) | ja | ja | `["engine_autoconnect", "graphics_output"]` |
| `meeting` | nein | nein | `[]` |

Beide Restores sind idempotent:
- `startPersistedAutoConnect()` ist ein No-op, solange ein Startversuch
  pending ist, ein Connect läuft oder die Engine nicht `disconnected` ist.
- `applyPersistedOutput()` ist ein No-op, wenn bereits ein Output konfiguriert
  ist, der Output-Supervisor gerade einen fehlgeschlagenen Apply recovert oder
  ein Apply in Flight ist (parallele Aufrufer teilen sich das Promise).

Damit darf der Command beliebig oft und von mehreren Clients gesendet werden
(Reload, zweiter Browser, Relay-Replay). Die aktivierten Modi werden als Set
in `ModeActivationState` geführt (`apps/bridge/src/services/mode/`).

## Restore beim Bridge-Start
- `startServer()` ruft nach `listen()` `engineAdapter.startPersistedAutoConnect()`
  und `graphicsManager.restoreOutputOnStart()` auf (ADR-0014), ohne Web-App und
  vor dem Relay-Connect.
- `graphicsManager.initialize()` allein lädt und loggt die persistierte
  Output-Config (`[Graphics] Loaded persisted runtime state …`), wendet sie aber
  nicht an. Das Anwenden übernimmt `restoreOutputOnStart()`: Ist das Gerät des
  gespeicherten Ausgangs angeschlossen, läuft `applyPersistedOutput()`; ist es
  nicht angeschlossen, wird nichts versucht und nichts veröffentlicht, der
  Supervisor wartet auf das Gerät (siehe `output-config.md`).
- Die Reihenfolge „Device-Module vor `graphicsManager.initialize()`" in
  `server.ts` bleibt relevant: der Apply löst den Ziel-Port über den
  Device-Cache auf.
- `applyPersistedOutput()` konfiguriert Renderer-Session, FrameBus und
  Output-Adapter. Bei Fehler bleibt die persistierte Config erhalten,
  Stub-Adapter aktiv, `graphics_error` + `graphics_status(output_error)`,
  Supervisor startet mit `init_failed` (Backoff 2 s → 60 s, ohne Ende, nur
  solange das Gerät angeschlossen ist; siehe `output-config.md`). Bei Erfolg
  wird `graphics_status` mit `reason: outputs_configured` veröffentlicht.
- Ebenfalls beim Start wiederhergestellt werden PGM-Quelle, Meeting-Sitzung mit
  Kamera und virtueller Kamera sowie Companion (`restoreOnBoot()` der jeweiligen
  Dienste in `startServer()`). `mode_activate` mit `meeting` bleibt `restored: []`.

## Kein `engine_error` für Hintergrund-Versuche
Ein fehlgeschlagener Versuch des persistierten Restores ist kein Fehler, auf
den der Anwender reagieren muss: Die Bridge bleibt auf `connecting` und meldet
den Grund in `engine_status` (`error`, `reconnect.lastError`). Es gibt dafür
weder ein `engine_error`-Bridge-Event noch den WebSocket-Broadcast
`engine.error`, unabhängig vom aktiven Modus. Dasselbe gilt für das
Wiederverbinden nach einem Abbruch (siehe
`docs/bridge/features/engine-connection-lifecycle.md`).

Das frühere Tor „`engine_error` nur bei aktivem Studio-/Conference-Modus"
(`startupRestoreActive`, `isStudioRestoreActive`) ist damit entfallen: Der
Feldbefund aus rc.19 (Fehler-Toasts im Meeting) kann nicht mehr auftreten,
weil Hintergrund-Versuche gar kein `engine_error` mehr senden.

Weiterhin als `engine_error` veröffentlicht werden Fehler manueller Connects
(`engine_connect`).

## Kein DeckLink-Fallback für Display-Targets
`selectOutputAdapter()` wirft für `video_hdmi` ohne auffindbaren Port einen
`GraphicsError` mit Code `output_device_not_found` („Display output `<id>` is
not connected") statt den DeckLink-Adapter zurückzugeben. Der Apply hält die
Config, der Supervisor versucht es mit Backoff 2 s bis 60 s ohne Ende, aber nur
solange das Gerät angeschlossen ist.
Ein HDMI-Port, der im Cache zu einem DeckLink-Gerät gehört, bleibt DeckLink.
Siehe `docs/integration/error-catalog.md`.

## Capability
`get_status.data.capabilities.mode_activation: true`. Die Web-App sendet
`mode_activate` nur, wenn die Capability vorhanden ist; ältere Bridges kennen
den Command nicht (Allowlist-Fehler) und restaurieren Studio selbst beim Start.
Aktuelle Bridges tun das seit ADR-0014 ebenfalls;
`capabilities.connections.connects_on_start` nennt die Arten (`engine`,
`graphics_output`, `program_source`, `meeting_camera`, `virtual_camera`,
`companion`; siehe `connection-list.md`).

## Rollout
1. **Web-App zuerst**: Sie sendet `mode_activate` nach der Modusauswahl (und
   nach jedem Reconnect/Reload, der Command ist idempotent) – gegen alte
   Bridges harmlos, weil die Capability fehlt.
2. Dann die Bridge. Seit ADR-0014 stellt sie Studio-Zustand auch ohne
   `mode_activate` beim eigenen Start wieder her; eine alte Web-App ohne den
   Command verliert dadurch nichts.

## Tests
- `apps/bridge/src/services/mode/mode-activation-service.test.ts`
- `apps/bridge/src/services/mode/mode-activation-state.test.ts`
- `apps/bridge/src/services/command-router.test.ts` (`mode_activate`, Capability)
- `apps/bridge/src/services/command-router-security.test.ts` (Schema)
- `apps/bridge/src/services/engine-adapter.test.ts` (Idempotenz, kein `engine_error` für Hintergrund-Versuche)
- `apps/bridge/src/services/graphics/graphics-runtime-init-service.test.ts` (Laden vs. Anwenden)
- `apps/bridge/src/services/graphics/graphics-manager.test.ts` (`applyPersistedOutput`)
- `apps/bridge/src/services/graphics/graphics-output-adapter-factory.test.ts` (kein DeckLink-Fallback)
- `apps/bridge/src/server.test.ts` (Restore von Engine und Ausgang beim Start, ADR-0014)
- `apps/bridge/src/services/relay-command-allowlist.test.ts`, `relay-command-policy.test.ts`

## Relevante Dateien
- `apps/bridge/src/services/mode/mode-activation-service.ts`
- `apps/bridge/src/services/mode/mode-activation-state.ts`
- `apps/bridge/src/services/command-router.ts`
- `apps/bridge/src/services/engine-adapter.ts`
- `apps/bridge/src/services/graphics/graphics-manager.ts`
- `apps/bridge/src/services/graphics/graphics-runtime-init-service.ts`
- `apps/bridge/src/services/graphics/graphics-output-adapter-factory.ts`
- `apps/bridge/src/server.ts`
- `packages/protocol/src/index.ts`
