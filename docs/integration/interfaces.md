# Integration – Schnittstellen (Desktop, Bridge, Relay)

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Überblick
Diese Seite beschreibt die wichtigsten Schnittstellen zwischen Desktop‑App und Bridge (IPC + HTTP) sowie den Relay‑Vertrag der Bridge.

## Desktop IPC → Main
- `appGetVersion()`
- `bridgeGetProfile()` / `bridgeSetName(name)` / `bridgeAcceptTerms()`
- `bridgeGetLaunchAtLogin()` / `bridgeSetLaunchAtLogin(enabled)`
- `bridgeStart(config)` / `bridgeStop()`
- `bridgeGetStatus()` / `subscribeBridgeStatus(cb)`
- `bridgeGetOutputs()`
- `checkPortAvailability()` / `checkPortsAvailability()`
- `getNetworkConfig()` / `detectNetworkInterfaces()` / `getNetworkBindingOptions()`
- `bridgeGetLogs()` / `bridgeClearLogs()`
- `appGetLogs()` / `appClearLogs()`
- `engineConnect()` / `engineDisconnect()` / `engineGetStatus()` / `engineGetMacros()` / `engineRunMacro()` / `engineStopMacro()`
- `updaterGetStatus()` / `updaterCheckForUpdates()` / `updaterDownloadUpdate()` / `updaterQuitAndInstall()` / `subscribeUpdaterStatus(cb)`
- `openExternal(url)`

## Bridge HTTP (lokal)
- `GET /status` (inkl. optional `bridgeName`)
- `GET /relay/status`
- `GET /outputs`
- `GET /devices`
- `POST /config` / `POST /config/clear`
- `POST /engine/connect`
- `POST /engine/disconnect`
- `GET /engine/status`
- `GET /engine/macros`
- `POST /engine/macros/:id/run`
- `POST /engine/macros/:id/stop`
- `POST /engine/vmix/actions/run`
- `GET /logs`
- `POST /logs/clear`
- `GET /video/status`
- `GET /ws`
- `GET /graphics/browser-input` (dazu `/state` und `/ws`)
- Meeting: `POST /meeting/camera/wake`, `GET /meeting/continuity`, `/meeting/media/*`, `POST /meeting/background-image`

## Bridge Internal (Relay)
- `bridge_hello`, `bridge_auth_challenge`, `bridge_auth_response`, `bridge_auth_ok`, `bridge_auth_error`, `command`, `command_received`, `command_queued`, `command_started`, `command_result`, `operation_accepted`, `operation_result`, `bridge_event`, `ci_result`
- Command: `bridge_pair_validate` (Pairing‑Code prüfen)
- Command: `engine_vmix_run_action` fuer dokumentierte vMix-Script-Aktionen. Die Bridge ruft dafuer `ScriptStart` bzw. `ScriptStop` der vMix-API mit dem Script-Namen auf (`runVmixAction`); der ID-basierte Makro-Pfad des vMix-Adapters besteht daneben weiter.
- Bridge-Events fuer Live-Updates:
  - `engine_status`
  - `engine_macro_execution`
  - `engine_error`
  - `graphics_status`, `graphics_error`
  - `meeting_status`, `meeting_error`
  - `pgm_status`, `pgm_inputs_changed`, `pgm_error`
  - `streamdeck_*` (u. a. `streamdeck_status`, `streamdeck_key_pressed`, `streamdeck_error`)
  - Resync-Snapshots: `engine_status_snapshot`, `graphics_snapshot`, `graphics_meeting_snapshot`, `meeting_status_snapshot`, `outputs_snapshot`, `bridge_status_snapshot`, `connections_status_snapshot`

## Engine Macro Runtime Contract

### Macro-Katalog
`GET /engine/macros` und `engine_get_macros` liefern weiterhin die definitorische Makroliste:

```ts
type MacroStatusT =
  | "idle"
  | "pending"
  | "running"
  | "waiting"
  | "recording";

type MacroT = {
  id: number;
  name: string;
  status: MacroStatusT;
};
```

`completed`, `stopped` und `failed` sind bewusst keine Katalog-Statuswerte. Diese Werte gehoeren zur einzelnen Ausfuehrung.

### Engine-State Snapshot
`GET /engine/status`, `engine_get_status`, `POST /engine/macros/:id/run` und `POST /engine/macros/:id/stop` liefern einen Engine-State, der die Macro-Runtime enthaelt:

```ts
type MacroExecutionStatusT =
  | "pending"
  | "running"
  | "waiting"
  | "completed"
  | "stopped"
  | "failed";

type MacroExecutionT = {
  runId: string;
  macroId: number;
  macroName?: string;
  engineType: "atem" | "tricaster" | "vmix" | "rodecaster";
  status: MacroExecutionStatusT;
  triggeredAt: number;
  acceptedAt?: number | null;
  startedAt: number | null;
  waitingAt: number | null;
  completedAt: number | null;
  actualDurationMs: number | null;
  loop: boolean;
  stopRequestedAt?: number | null;
  error?: string;
};

type EngineReconnectInfoT = {
  attempt: number;
  nextRetryAt: number | null;
  lastError?: string;
  probing?: boolean;
};

type EngineStateT = {
  status: "disconnected" | "connecting" | "connected" | "error";
  type?: "atem" | "tricaster" | "vmix" | "rodecaster";
  transport?: "network" | "usb";
  ip?: string;
  port?: number;
  macros: MacroT[];
  macroExecution?: MacroExecutionT | null;
  lastCompletedMacroExecution?: MacroExecutionT | null;
  lastUpdate?: number;
  error?: string;
  errorCode?: string;
  reconnect?: EngineReconnectInfoT | null;
};
```

### Interne Bridge-WebSocket-Events
Die lokale Bridge-WebSocket-Route bleibt rueckwaertskompatibel und sendet weiterhin `engine.status`, `engine.macros` und `engine.macroStatus`, dazu `engine.connected`, `engine.disconnected` und `engine.error`. Zusaetzlich gibt es:

```ts
type EngineMacroExecutionEventT = {
  type: "engine.macroExecution";
  execution: MacroExecutionT | null;
  lastCompletedExecution?: MacroExecutionT | null;
};
```

### Relay-/Webapp-Events
Die Webapp verwendet Snapshots fuer Initialzustand/Resync und Bridge-Events fuer Live-Uebergaenge:

- `engine_status`: Snapshot-artiges Event mit `status`, `type`, `ip`, `port`, `macros`, `macroExecution`, `lastCompletedMacroExecution`, `error`, `lastUpdate`, `transport`, `errorCode`, `reconnect`.
- `engine_macro_execution`: feingranulares Lifecycle-Event mit `execution` und `lastCompletedExecution`.
- `engine_error`: separater Fehlerpfad mit `code` und `message`.

Nach Relay-Reconnect publiziert die Bridge weiterhin `engine_status_snapshot`; danach laufen Live-Updates wieder ueber `engine_status` und `engine_macro_execution`.

## Payloads
Siehe:
- `docs/bridge/features/graphics-commands.md`
- `docs/bridge/features/output-config.md`
- `docs/bridge/features/relay-protocol.md`
