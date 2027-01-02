/**
 * Shared protocol types for Bridge and Desktop integration.
 */
export type Statistics = {
    cpuUsage: number;
    ramUsage: number;
    storageData: number;
};
export type StaticData = {
    totalStorage: number;
    cpuModel: string;
    totalMemoryGB: number;
};
export type BridgeConfig = {
    host: string;
    port: number;
    outputs?: {
        output1: string;
        output2: string;
    };
    networkBindingId?: string;
    userDataDir?: string;
};
export type BridgeStatus = {
    running: boolean;
    reachable: boolean;
    version?: string;
    uptime?: number;
    mode?: string;
    port?: number;
    host?: string;
    state?: "idle" | "configured" | "active";
    outputsConfigured?: boolean;
    error?: string;
    relayConnected?: boolean;
    bridgeId?: string;
    bridgeName?: string;
    webAppUrl?: string;
    pairingCode?: string;
    pairingExpiresAt?: string;
    pairingExpired?: boolean;
    platform?: NodeJS.Platform;
    outputCapabilities?: {
        decklink: boolean;
    };
};
/**
 * Port status information
 */
export type PortStatusT = {
    available: boolean;
    signal?: "none" | "detected" | "locked";
    format?: string;
    error?: string;
};
/**
 * Port capabilities
 */
export type PortCapabilitiesT = {
    formats: string[];
    maxResolution?: string;
    modes?: OutputDisplayModeT[];
};
/**
 * Device status information
 */
export type DeviceStatusT = {
    present: boolean;
    inUse: boolean;
    ready: boolean;
    signal?: "none" | "detected" | "locked";
    error?: string;
    lastSeen: number;
};
/**
 * Port descriptor with capabilities and status
 */
export type PortDescriptorT = {
    id: string;
    displayName: string;
    type: "sdi" | "hdmi" | "usb" | "displayport" | "thunderbolt";
    direction: "input" | "output" | "bidirectional";
    role?: "fill" | "key" | "video";
    capabilities: PortCapabilitiesT;
    status: PortStatusT;
};
/**
 * Device descriptor with ports and status
 */
export type DeviceDescriptorT = {
    id: string;
    displayName: string;
    type: "usb-capture" | "decklink" | "display" | "other";
    vendor?: string;
    model?: string;
    driver?: string;
    ports: PortDescriptorT[];
    status: DeviceStatusT;
};
/**
 * Output device information from bridge (UI-compatible format)
 * @deprecated Use DeviceDescriptorT for internal representation
 */
export type OutputDeviceT = {
    id: string;
    name: string;
    type: "decklink" | "display" | "capture" | "connection";
    available: boolean;
    ownedByBridge?: boolean;
    deviceId?: string;
    portType?: PortDescriptorT["type"];
    portRole?: PortDescriptorT["role"];
    formats?: string[];
    modes?: OutputDisplayModeT[];
};
export type BridgeOutputsDiagnosticsDecklinkStateT = "ok" | "unsupported_platform" | "helper_missing" | "api_unavailable" | "no_devices";
/**
 * Health state of the external display (HDMI/DisplayPort) detection path.
 *
 * - `ok`: the display helper ran and reported at least one external display.
 * - `unsupported_platform`: the bridge platform has no display detection.
 * - `helper_missing`: the native display helper binary could not be found
 *   (spawn failed with ENOENT, e.g. a broken or incomplete installation).
 * - `missing_runtime`: the native display helper exited with a Windows loader
 *   failure before reaching `main()`, e.g. STATUS_DLL_NOT_FOUND (0xC0000135)
 *   because the Microsoft Visual C++ runtime DLLs are not installed. Installing
 *   vc_redist.x64 or reinstalling the bridge resolves it.
 * - `helper_failed`: the helper spawned but detection still failed for another
 *   reason (non-zero exit, timeout, invalid or oversized response, spawn error
 *   other than ENOENT, or a macOS `system_profiler` failure).
 * - `no_devices`: detection succeeded but found no external display.
 */
export type BridgeOutputsDiagnosticsDisplayStateT = "ok" | "unsupported_platform" | "helper_missing" | "missing_runtime" | "helper_failed" | "no_devices";
export type BridgeOutputsDiagnosticsT = {
    platform: NodeJS.Platform;
    decklink: {
        state: BridgeOutputsDiagnosticsDecklinkStateT;
        apiVersion?: string;
        helperVersion?: string;
        message?: string;
    };
    /**
     * External display detection health. Absent when the bridge has no display
     * module registered (older bridges omit the field entirely).
     */
    display?: {
        state: BridgeOutputsDiagnosticsDisplayStateT;
        /** Human-readable reason for the non-ok state, safe to show in the UI. */
        message?: string;
        /** Unsigned helper exit code (Windows DWORD, e.g. 3221225781 = 0xC0000135). */
        exitCode?: number;
    };
};
export type OutputDisplayModeT = {
    id: number;
    label: string;
    width: number;
    height: number;
    fps: number;
    fieldDominance: string;
    pixelFormats: string[];
};
/**
 * Outputs response from bridge (UI-compatible format)
 * This is a view on the Device/Port model
 */
export type BridgeOutputsT = {
    output1: OutputDeviceT[];
    output2: OutputDeviceT[];
    diagnostics?: BridgeOutputsDiagnosticsT;
};
export type LogFetchOptionsT = {
    lines?: number;
    filter?: string;
};
export type BridgeLogResponseT = {
    scope: "bridge";
    lines: number;
    content: string;
    error?: string;
};
export type BridgeLogClearResponseT = {
    scope: "bridge";
    cleared: boolean;
    error?: string;
};
export type AppLogResponseT = {
    scope: "app";
    lines: number;
    content: string;
    error?: string;
};
export type AppLogClearResponseT = {
    scope: "app";
    cleared: boolean;
    error?: string;
};
export type UnsubscribeFunction = () => void;
/**
 * Desktop app updater state.
 */
export type AppUpdaterStateT = "disabled" | "idle" | "checking" | "available" | "not_available" | "downloading" | "downloaded" | "error";
/**
 * Desktop app updater status payload.
 */
export type AppUpdaterStatusT = {
    enabled: boolean;
    state: AppUpdaterStateT;
    currentVersion: string;
    availableVersion: string | null;
    downloadedVersion: string | null;
    channel: string;
    progressPercent: number | null;
    bytesPerSecond: number | null;
    transferredBytes: number | null;
    totalBytes: number | null;
    lastCheckedAt: string | null;
    errorCode: string | null;
    message: string | null;
};
/**
 * Generic updater command result payload.
 */
export type AppUpdaterActionResultT = {
    success: boolean;
    status: AppUpdaterStatusT;
    error?: string;
};
export type PortAvailability = {
    port: number;
    available: boolean;
};
/**
 * Port configuration for a specific network binding
 */
export type InterfacePortConfigT = {
    customOnly: boolean;
    defaultPort?: number;
};
/**
 * Network binding option with resolved IP address
 */
export type NetworkBindingOptionT = {
    id: string;
    label: string;
    bindAddress: string;
    interface: string;
    recommended: boolean;
    advanced: boolean;
    warning?: string;
    portConfig?: InterfacePortConfigT;
};
/**
 * Port configuration
 */
export type PortConfigT = {
    default: number;
    autoFallback: number[];
    allowCustom: boolean;
    customAdvancedOnly: boolean;
};
/**
 * Network binding configuration
 */
export type NetworkBindingConfigT = {
    default: {
        id: string;
        label: string;
        bindAddress: string;
        recommended: boolean;
        advanced: boolean;
        description: string;
    };
    options: Array<{
        id: string;
        label: string;
        bindAddress: string;
        interface: string;
        recommended: boolean;
        advanced: boolean;
        warning?: string;
        portConfig?: InterfacePortConfigT;
    }>;
    filters: {
        excludeInterfaces: string[];
        excludeIpRanges: string[];
        ipv6: boolean;
    };
};
/**
 * Complete network configuration
 */
export type NetworkConfigT = {
    networkBinding: NetworkBindingConfigT;
    port: PortConfigT;
    security: {
        lanMode: {
            enabled: boolean;
            requireAuth: boolean;
            readOnlyWithoutAuth: boolean;
        };
    };
};
/**
 * Engine connection status
 */
export type EngineStatusT = "disconnected" | "connecting" | "connected" | "error";
/**
 * Macro execution status
 */
export type MacroStatusT = "idle" | "pending" | "running" | "waiting" | "recording";
/**
 * Macro definition
 */
export type MacroT = {
    id: number;
    name: string;
    status: MacroStatusT;
};
export type MacroExecutionStatusT = "pending" | "running" | "waiting" | "completed" | "stopped" | "failed";
export type MacroExecutionT = {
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
/**
 * Engine state information
 */
export type EngineStateT = {
    status: EngineStatusT;
    type?: "atem" | "tricaster" | "vmix" | "rodecaster";
    transport?: "network" | "usb";
    ip?: string;
    port?: number;
    macros: MacroT[];
    macroExecution?: MacroExecutionT | null;
    lastCompletedMacroExecution?: MacroExecutionT | null;
    lastUpdate?: number;
    error?: string;
};
/**
 * Connections the bridge owns (ADR-0014): the switcher ("engine"), the
 * graphics output and the program source. The bridge keeps each one that
 * should be connected connected, from its own start and without a web app;
 * the web app shows this state and changes what should be connected.
 * Wire keys are snake_case (bridge <-> web app contract).
 */
export type ConnectionKindT = "engine" | "graphics_output" | "program_source" | "meeting_camera" | "virtual_camera" | "companion";
/**
 * What a connection is doing right now. Whether it should be connected is a
 * separate fact (`ConnectionStateT.desired`).
 * - `connected`: it works.
 * - `connecting`: an attempt is under way.
 * - `waiting`: it should be connected and is not; the bridge tries again at
 *   `next_attempt_at`, without an end.
 * - `off`: it should not be connected: never set up, disconnected by the
 *   operator, or a connect to a target that never worked failed
 *   (`last_error` then says why).
 */
export type ConnectionPhaseT = "connected" | "connecting" | "waiting" | "off";
/** What a connection connects to, for display. */
export type ConnectionTargetT = {
    kind: "engine";
    type: "atem" | "tricaster" | "vmix" | "rodecaster";
    transport: "network" | "usb";
    /** Absent for `transport: "usb"`. */
    ip?: string;
    port?: number;
} | {
    kind: "graphics_output";
    output_key: string;
    /** Ids of the target ports, in output order. */
    output_ids: string[];
} | {
    kind: "program_source";
    input_kind: VideoInputKindT;
    stable_key: string;
    display_name: string;
} | {
    kind: "meeting_camera";
    /** The device, when the operator's command named it by key. */
    stable_key?: string;
    /** The list position the command named; travels along for old clients. */
    camera_index?: number;
}
/** The virtual camera other programs read ("Broadify Camera"); there is one. */
 | {
    kind: "virtual_camera";
}
/** A Bitfocus Companion on the network: its HTTP remote control and Satellite API. */
 | {
    kind: "companion";
    host: string;
    http_port: number;
    satellite_port: number;
};
export type ConnectionErrorT = {
    /** Stable code where the failing part has one, else null. */
    code: string | null;
    message: string;
    /** When it happened (ms since epoch). */
    at: number;
};
/** Counters of one connection since the bridge started. */
export type ConnectionStatsT = {
    since: number;
    /** Times the connection came up. */
    connects: number;
    /** Times a working connection was lost without anyone asking for it. */
    drops: number;
    /** Drops that ended in a working connection again. */
    recoveries: number;
    /** Connect attempts that failed. */
    failed_attempts: number;
    last_connected_at: number | null;
    last_drop_at: number | null;
    /** Start of the current outage; null while connected or not desired. */
    down_since: number | null;
    last_recovery_ms: number | null;
    longest_recovery_ms: number | null;
};
export type ConnectionStateT = {
    /**
     * Stable id. One connection per kind today, with the kind as its id; the
     * list is built for several connections of a kind.
     */
    id: string;
    kind: ConnectionKindT;
    /**
     * Whether the bridge should keep it connected. Set by a connect, cleared
     * by a disconnect of the operator; survives a bridge restart.
     */
    desired: boolean;
    phase: ConnectionPhaseT;
    /** When the phase began (ms since epoch). */
    since: number;
    /** Null when nothing is set up. */
    target: ConnectionTargetT | null;
    /** Failed attempts since it last worked; 0 while connected. */
    attempt: number;
    /** Set in `waiting`, else null (ms since epoch). */
    next_attempt_at: number | null;
    /** Why it is not connected or why the last attempt failed; null while connected. */
    last_error: ConnectionErrorT | null;
    stats: ConnectionStatsT;
};
/** Payload of the bridge event `connections_status` and of `connections_get`. */
export type ConnectionsStatusT = {
    /** Every connection the bridge knows, in a stable order. */
    connections: ConnectionStateT[];
    /** When the bridge built this snapshot (ms since epoch). */
    at: number;
};
/**
 * Payload of `connection_set_desired`: turn a set-up connection on or off
 * without sending its target again. Turning on a connection that has no
 * target fails with `connection_not_configured`.
 */
export type ConnectionSetDesiredPayloadT = {
    id: string;
    desired: boolean;
};
/** Advertised in `get_status.capabilities.connections`; absent on older bridges. */
export type ConnectionsCapabilitiesT = {
    /** Version of the connection state model; 1 = this contract. */
    state_model: 1;
    /**
     * The kinds whose desired connections the bridge connects at its own start,
     * without `mode_activate`. A kind that is missing here is restored only when
     * the web app announces Studio with `mode_activate`.
     */
    connects_on_start: ConnectionKindT[];
};
/**
 * Bitfocus Companion on the network (`companion_*` commands). The bridge presses
 * Companion's buttons over its HTTP remote control and reads them over the
 * Satellite API, whose session is the `companion` connection of the list.
 * Wire keys are snake_case (bridge <-> web app contract).
 */
export type CompanionStatusT = {
    /** Whether a Companion is set up on this bridge. */
    configured: boolean;
    host: string | null;
    http_port: number | null;
    satellite_port: number | null;
    /** Whether the bridge keeps the Satellite session up (survives a restart). */
    desired: boolean;
    phase: ConnectionPhaseT;
    /** From the Satellite handshake; null before the first session. */
    companion_version: string | null;
    api_version: string | null;
    /**
     * Whether Companion allows button subscriptions (needed to read buttons);
     * null while unknown (no session yet, or an API before 1.10).
     */
    subscriptions: boolean | null;
    last_error: ConnectionErrorT | null;
};
/** One button Companion shows at a location. Empty locations are not listed. */
export type CompanionButtonT = {
    page: number;
    row: number;
    column: number;
    type: "button" | "pageup" | "pagedown" | "pagenum";
    /** The text Companion draws, variables already filled in. */
    text: string;
    /** Background and text colour as `#rrggbb`. */
    color: string;
    text_color: string;
};
/** Answer of `companion_list_buttons`. */
export type CompanionButtonsT = {
    buttons: CompanionButtonT[];
    rows: number;
    columns: number;
    /** Pages read, in order. */
    pages_scanned: number[];
    /** False when the time budget ran out before the scan ended. */
    complete: boolean;
    /** When the bridge read them (ms since epoch). */
    at: number;
};
/** Advertised in `get_status.capabilities.companion`; absent on older bridges. */
export type CompanionCapabilitiesT = {
    /** Version of the Companion commands; 1 = this contract. */
    version: 1;
};
/**
 * Live program (PGM) preview: the bridge captures the switcher's program
 * output (UVC or DeckLink input) and streams it to the web app over WebRTC.
 * Wire keys are snake_case (bridge <-> web app contract).
 */
export type VideoPixelFormatT = "nv12" | "uyvy" | "yuy2" | "bgra" | "mjpeg" | "unknown";
export type VideoScanT = "progressive" | "interlaced_tff" | "interlaced_bff" | "psf";
/** The signal currently present on a video input, as measured from real frames. */
export type VideoSignalT = {
    width: number;
    height: number;
    fps_num: number;
    fps_den: number;
    scan: VideoScanT;
    pixel_format: VideoPixelFormatT;
    no_signal: boolean;
};
export type VideoInputKindT = "uvc" | "decklink";
/** One selectable program source: a UVC device or a DeckLink input port. */
export type VideoInputDescriptorT = {
    id: string;
    kind: VideoInputKindT;
    display_name: string;
    device_id: string;
    port_id?: string;
    /** Survives re-enumeration and reboots (vendor/product/serial or port path). */
    stable_key: string;
    available: boolean;
    in_use: boolean;
    signal?: VideoSignalT;
};
export type PgmEncoderBackendT = "videotoolbox" | "mediafoundation";
export type PgmEncoderStatusT = {
    backend: PgmEncoderBackendT;
    hardware: boolean;
    bitrate_kbps: number;
    profile: string;
};
export type PgmLifecycleStateT = "idle" | "starting" | "running" | "no_signal" | "error";
export type PgmErrorT = {
    code: string;
    message: string;
};
/**
 * Why the last recording ended: `stopped` and `source_changed` by the
 * operator, everything else by itself. New reasons may be added.
 */
export type PgmRecordingEndReasonT = "stopped" | "source_changed" | "source_lost" | "disk_full" | "write_failed" | "stalled" | "helper_exited" | "shutdown";
export type PgmRecordingResultT = {
    reason: PgmRecordingEndReasonT;
    /** The file was finished and can be played. */
    ok: boolean;
    /** The finished file, or the unfinished `.part`; null when nothing was written. */
    file_path: string | null;
    ended_at_ms: number;
    error: string | null;
};
/** Snapshot published as `bridge_event pgm_status` and returned by `pgm_get_status`. */
export type PgmRecordingT = {
    active: boolean;
    file_path: string | null;
    started_at_ms: number | null;
    bytes: number;
    error: string | null;
    /**
     * Archive encoder of the running recording (absent on older helpers that
     * recorded the preview stream, and while no recording runs): H.264 High at
     * 0.35 bit/px (2-40 Mbit/s), source geometry up to 1080p at the source rate.
     */
    profile?: "high";
    bitrate_kbps?: number;
    width?: number;
    height?: number;
    fps_num?: number;
    fps_den?: number;
    /** Encoded frames written to the file so far. */
    frames?: number;
};
export type PgmStatusT = {
    enabled: boolean;
    state: PgmLifecycleStateT;
    input: VideoInputDescriptorT | null;
    signal: VideoSignalT | null;
    encoder: PgmEncoderStatusT | null;
    audio: boolean;
    viewers: number;
    last_error: PgmErrorT | null;
    /** MP4 recording on the bridge machine (absent on older helpers). */
    recording?: PgmRecordingT | null;
    /** How the last recording ended, since the start of the bridge; null while one runs (absent on older bridges). */
    last_recording?: PgmRecordingResultT | null;
};
/** Advertised in `get_status.capabilities.live_program`; the web app gates the tile on it. */
export type LiveProgramCapabilitiesT = {
    /** This bridge version/platform can stream the program (false: update the bridge). */
    supported: boolean;
    /** Machine kill switch (BRIDGE_PGM_PREVIEW=0); absent on older bridges means enabled. */
    enabled?: boolean;
    audio: boolean;
    max_viewers: number;
    decklink_input: boolean;
    /** The meeting helper streams its composited program over WebRTC (meeting_program_* commands). */
    meeting_preview?: boolean;
    /**
     * `pgm_recording_*` can record the program on this bridge (false on Windows:
     * `recording_unsupported`). Absent on older bridges, which were macOS-only:
     * read it as `supported`.
     */
    recording?: boolean;
    /** Program recording uses its own H.264 High archive encoder (absent: the recording is the preview stream). */
    recording_profile?: "high";
};
/**
 * Advertised in `get_status.capabilities.meeting`. Absent on older bridges:
 * the web app then treats every flag as false.
 */
export type MeetingCapabilitiesT = {
    /**
     * `meeting_engine_start` accepts a portrait canvas (height > width, e.g.
     * 1080x1920). False: the start is refused with
     * `meeting_program_portrait_unsupported`.
     */
    program_portrait: boolean;
    /**
     * `graphics_send` honours the optional `canvas { width, height }`: the size
     * of the layer's box (layer host and `#graphic-root`) before the layout
     * transform, in plane pixels. Without the flag the box is always 1920x1080,
     * so send `canvas` only when it is set. A renderer feature: independent of
     * `program_portrait` and true on every platform.
     */
    layer_canvas: boolean;
    /**
     * What `meeting_engine_start` accepts (ADR-0010). `max_width`/`max_height`
     * bound a landscape canvas; a portrait canvas is bounded by the same values
     * with the edges swapped and additionally needs `program_portrait`. `fps`
     * lists the accepted frame rates, per platform: 25 and 30 everywhere, 50
     * and 60 on macOS as well. Above 30 fps the virtual camera and the program
     * previews get every second program frame (60 -> 30, 50 -> 25); the
     * recording gets every frame. A start outside is refused with
     * `meeting_program_format_unsupported`. Absent on older bridges: only
     * 1920x1080 (and 1080x1920 with `program_portrait`) at 30 fps is safe.
     *
     * `keyer_max_fps` is the highest program frame rate keying runs at (30 on
     * every platform today). `meeting_keyer_configure` with `enabled: true` on
     * a faster program is refused with `meeting_keyer_fps_unsupported` and
     * `data { program_fps, keyer_max_fps }`; the bridge never changes the
     * frame rate itself. Keying is off in a freshly started engine, so
     * `meeting_engine_start` is not bound by it. Absent on older bridges: no
     * keying limit is known.
     *
     * `keyer_max_height` is the longest shorter program edge keying runs at
     * (1080 on every platform). `meeting_keyer_configure` with `enabled: true`
     * on a larger program is refused with `meeting_keyer_resolution_unsupported`
     * and `data { program_height, keyer_max_height }`, checked before the frame
     * rate. Every bridge that knows 4K reports it, also without `uhd`: absent
     * means an older bridge, not "this machine has no 4K".
     *
     * `uhd` is a 4K program outside the base envelope (ADR-0010, addendum "4K
     * nur ohne Keying"): exactly `width` x `height` in landscape at one of
     * `fps`, never portrait and never with keying. `max_width`/`max_height`
     * stay the base envelope that portrait and keying apply to. macOS on Apple
     * Silicon with at least 16 GB only; absent elsewhere (Windows, Intel Macs,
     * 8 GB Macs) and on older bridges. The virtual camera and the
     * program previews stay 1920x1080 (one 2:1 downscale); the recording gets
     * every frame at full size where the codec reports `max_height` 2160.
     */
    program_formats?: {
        max_width: number;
        max_height: number;
        fps: number[];
        keyer_max_fps?: number;
        keyer_max_height?: number;
        uhd?: {
            width: number;
            height: number;
            fps: number[];
        };
    };
    /**
     * State of the hardware-encoder probe behind `recording` (ADR-0010):
     * `pending` - no result yet (not started, running, or a transient failure
     * that a later `get_status` retries), ask again; `done` - `recording` is
     * present; `failed` - there is no result for this bridge run and
     * `recording` stays absent until the bridge is restarted. Absent on older
     * bridges, which also do not check a requested codec against the program
     * format.
     */
    recording_probe?: "pending" | "done" | "failed";
    /**
     * What the meeting recorder can write on this machine (ADR-0010): the codecs
     * the recorder implements for which the machine has a hardware encoder, each
     * with its container and the largest program it records (`max_height` for
     * the shorter edge, `max_fps`; both can be lower than `program_formats`
     * for a single codec). `max_height` is 2160 only where
     * `program_formats.uhd` is reported and the hardware encoder of that codec
     * takes 3840x2160, 1080 otherwise; `max_fps` applies up to `max_height`
     * (a 4K program is bounded by `program_formats.uhd.fps` anyway). An empty
     * list means no hardware encoder was found.
     * Present exactly when `recording_probe` is `done`. A `codec` sent to
     * `meeting_recording_pick_path`, `meeting_recording_start` or
     * `meeting_recording_toggle` that is not listed here, or does not cover the
     * running program, is refused with `meeting_recording_codec_unsupported`
     * and `data { codec, reason }` (`encoder_unavailable`,
     * `program_format_exceeded`, `encoders_unknown`); the recording never
     * falls back to another codec.
     */
    recording?: {
        codecs: Array<{
            codec: MeetingRecordingCodecT;
            container: MeetingRecordingContainerT;
            max_height: number;
            max_fps: number;
        }>;
        /**
         * The bridge can upload a separate copy of a finished recording (reserved
         * for the upload copy of a ProRes master; false today). Not the switch of
         * the recording upload itself: that is `recording_upload`.
         */
        upload_copy: boolean;
    };
    /**
     * The bridge can upload finished H.264/HEVC recordings to the platform
     * (ADR-0011): the uploader exists, a platform address is configured and the
     * bridge has its relay signing identity. Only then send
     * `meeting_recording_upload_configure`. Absent on older bridges: unsupported.
     */
    recording_upload?: boolean;
    /**
     * `graphics_send` honours `rejectFormatMismatch: true` on meeting layers
     * (ADR-0010, addendum 2026-11-26): a layer whose `bundle.manifest.render`
     * differs in width or height from the running program is refused with
     * `graphics_program_format_mismatch` and `data`
     * `GraphicsProgramFormatMismatchDataT` instead of being drawn. A frame
     * rate difference alone is not refused. Without the flag the bridge draws
     * the layer as before (warning in the log). True on every platform; absent
     * on older bridges, which drop the unknown field: send it only when set.
     */
    graphics_format_guard?: boolean;
    /**
     * `meeting_camera_rotation_set` turns a camera's picture (a camera mounted
     * upright) before keyer and compositor; `meeting_camera_list` carries each
     * camera's `rotation`, `engine.camera_format` the applied one (ADR-0010,
     * addendum 2026-11-26). True on macOS in v1; absent elsewhere and on older
     * bridges (the command is refused with `meeting_camera_rotation_unsupported`).
     */
    camera_rotation?: boolean;
    /**
     * A portrait program captures an upright camera in 3840x2160 when the
     * camera delivers 4K at the program frame rate (`meeting_camera_list`
     * `uhd_fps`), the rate is one of `fps` and keying is off; the 9:16 strip is
     * then reduced instead of enlarged. macOS on Apple Silicon with at least
     * 16 GB, the same gate as `program_formats.uhd`; absent elsewhere and on
     * older bridges. v1 `fps` [25, 30].
     */
    camera_uhd_portrait?: {
        fps: number[];
    };
    /**
     * `meeting_engine_stop` takes `refuse_if_recording`
     * (`MeetingEngineStopPayloadT`). True on every platform; absent on older
     * bridges, whose strict empty payload rejects the field: send it only when
     * this is set.
     */
    engine_stop_guard?: boolean;
    /**
     * `additive`: a change of the open camera set (`meeting_camera_open_set`,
     * a camera start or select) leaves a camera that stays in the set with the
     * same capture format running and opens a missing one next to it
     * (ADR-0012). macOS only. Absent on Windows, where every camera is closed
     * and opened again on each set change, and on older bridges. To tell the
     * two apart, read the platform of the bridge: `get_status.data.platform`
     * (also `platform` of the meeting status).
     */
    camera_set?: "additive";
    /**
     * Cameras are named by device, not by list position (macOS for now):
     * - `meeting_camera_program_select` and `meeting_camera_pip_set` take
     *   `stable_key`, `meeting_camera_open_set` takes `camera_stable_keys`
     *   (`MeetingCameraTargetPayloadT`, `MeetingCameraOpenSetPayloadT`). The
     *   helper goes by the key: after the camera list changed its order (a
     *   replug, a phone camera that joined) the call still hits that device,
     *   and a key that is not listed is refused instead of taking the camera
     *   at the index.
     * - The status names the program and the PiP camera by device:
     *   `engine.active_camera_stable_key`, `engine.pip_camera_stable_key`,
     *   `engine.cameras_open[].stable_key`. The indices beside them are those
     *   of the newest camera list.
     * - `meeting_camera_open_set` does not move the program off a camera that
     *   stays open, and a set of which no camera opens closes nothing.
     * Send the list index beside every stable key for as long as bridges
     * without this flag exist: they read the index only (a key they do not
     * know is ignored, and a `meeting_camera_pip_set` without an index turns
     * picture-in-picture off there). Absent on Windows and on older bridges,
     * where the commands go by list index as before.
     */
    camera_keys?: boolean;
    /**
     * Opening a camera blocks nothing (macOS for now): the helper runs
     * `meeting_camera_start`, `meeting_camera_select` and
     * `meeting_camera_open_set` as a job, and status reads, cuts to other open
     * cameras, picture-in-picture and viewer offers are answered meanwhile.
     * The commands themselves still answer at the end, with the same result
     * and errors, so nothing changes for a sender that waits for them.
     * - The status lists the opens that are pending and those that ended in
     *   the last seconds: `engine.camera_opens[]` (`MeetingCameraOpenJobT`).
     * - The last program choice wins: a cut made while a camera opens stays,
     *   and that camera is then open as a standby.
     * Absent on Windows and on older bridges, where a camera open is answered
     * before anything else and `engine.camera_opens` is missing or empty.
     */
    camera_opens?: boolean;
};
/**
 * One entry of `engine.camera_opens` (`capabilities.meeting.camera_opens`):
 * a call that opens cameras, run as a job in the helper.
 * - `queued`: waits for the opens asked for before it.
 * - `running`: its cameras are opening.
 * - `done`: ended; `result` is what the command answers with.
 * - `failed`: ended; `error` is the error the command answers with.
 * - `replaced`: a newer call for the same camera (`replaced_by`, its `job`)
 *   took its place.
 * The call names its cameras as it was sent: `stable_key` / `camera_index`
 * for a start or a select, `camera_stable_keys` / `camera_indices` for a set.
 */
export type MeetingCameraOpenJobT = {
    job: number;
    method: "camera.start" | "camera.select" | "camera.open_set";
    state: "queued" | "running" | "done" | "failed" | "replaced";
    /** Milliseconds since the call was asked for, and since it began to open. */
    age_ms: number;
    run_ms?: number;
    stable_key?: string;
    camera_index?: number;
    camera_stable_keys?: string[];
    camera_indices?: number[];
    replaced_by?: number;
    result?: Record<string, unknown>;
    error?: {
        code: string;
        message: string;
    };
};
/**
 * Payload of `meeting_camera_program_select` and `meeting_camera_pip_set`.
 * With `capabilities.meeting.camera_keys` the camera is the device
 * `stable_key`; `camera_index` (its position in the camera list the sender
 * read) travels along for bridges without the flag and is the camera when no
 * key is sent. `meeting_camera_pip_set` with `camera_index: -1` and no key
 * turns picture-in-picture off.
 */
export type MeetingCameraTargetPayloadT = {
    camera_index?: number | null;
    stable_key?: string | null;
};
/**
 * Payload of `meeting_camera_open_set`: the cameras to hold open.
 * `camera_stable_keys` is position-matched to `camera_indices`; an entry
 * with an empty key goes by its index. With
 * `capabilities.meeting.camera_keys` the first camera takes the program only
 * when no camera runs, or when the set no longer holds the camera on air.
 */
export type MeetingCameraOpenSetPayloadT = {
    camera_indices?: number[] | null;
    camera_stable_keys?: string[] | null;
};
/**
 * Payload of `meeting_engine_stop` (strict). `refuse_if_recording: true`
 * stops the engine only when the helper confirms that it is not recording;
 * otherwise the stop is refused with a `MeetingEngineStopErrorCodeT` and the
 * engine keeps running. Without the field, or with `false`, the stop
 * finalizes a running recording and stops, as on every older bridge. Send
 * the field only to a bridge with `capabilities.meeting.engine_stop_guard`.
 */
export type MeetingEngineStopPayloadT = {
    refuse_if_recording?: boolean;
};
/**
 * `errorCode` of a `meeting_engine_stop` refused because of
 * `refuse_if_recording`:
 * - `meeting_recording_active`: the engine is recording.
 * - `meeting_recording_unknown`: the helper did not answer whether it is
 *   recording.
 */
export type MeetingEngineStopErrorCodeT = "meeting_recording_active" | "meeting_recording_unknown";
/** Clockwise turn of a camera picture before keyer and compositor (ADR-0010, addendum 2026-11-26). */
export type MeetingCameraRotationT = 0 | 90 | 180 | 270;
/**
 * Why the program shows the camera picture enlarged (`engine.camera_format`
 * `upscale_reason`, set only while `upscaled`):
 * - `camera_size`: the camera has no large enough mode (no 4K; 720p in 1080p);
 * - `host`: this machine/bridge does not capture 4K for a portrait program
 *   (no `capabilities.meeting.camera_uhd_portrait`);
 * - `camera_fps`: the camera has 4K, but not at the program frame rate;
 * - `program_fps`: the 4K camera picture is not released for this program
 *   frame rate (`camera_uhd_portrait.fps`);
 * - `keyer`: keying was on when the camera was opened (keying runs up to
 *   1080p; after turning it off, `meeting_camera_start` with `recapture`);
 * - `device`: 4K was asked for and the device runs smaller.
 */
export type MeetingCameraUpscaleReasonT = "camera_size" | "host" | "camera_fps" | "program_fps" | "keyer" | "device";
/**
 * `engine.camera_format` of the meeting status: what the program camera
 * delivers (device values, not turned) and, on bridges with
 * `camera_rotation`/`camera_uhd_portrait`, how the program draws it. Null
 * while no camera runs and on Windows. The fields after `match` are absent on
 * older bridges.
 */
export type MeetingCameraFormatT = {
    width: number;
    height: number;
    fps: number;
    /** Program frame rate the camera was asked for. */
    requested_fps: number;
    match: "exact" | "tolerant" | "half_rate" | "nearest" | "none";
    /** Size the camera was asked for (capture plan), e.g. 3840x2160 for a 9:16 program from a 4K camera. */
    requested_width?: number;
    requested_height?: number;
    /** Rotation applied to the picture. */
    rotation?: MeetingCameraRotationT;
    /** `contain`: a turned camera in a landscape program, columns left and right; `height_fit`: the keyed presenter. */
    fit?: "cover" | "contain" | "height_fit";
    /** Program pixels per camera pixel of the drawn (turned) picture, without the speaker layout, 3 decimals. */
    scale_factor?: number;
    /** `scale_factor` > 1.05. */
    upscaled?: boolean;
    upscale_reason?: MeetingCameraUpscaleReasonT | null;
};
/** Payload of `meeting_camera_rotation_set` (strict). */
export type MeetingCameraRotationSetPayloadT = {
    stable_key: string;
    rotation: MeetingCameraRotationT;
};
/**
 * `command_result.data` of `meeting_camera_rotation_set`. The rotation is
 * stored on the bridge either way; `applied` says the running helper took it
 * (false without a running engine: it applies from the next start),
 * `reopened` that the program camera was opened again because its capture
 * size changed with it (9:16: 4K upright vs 1080p turned).
 */
export type MeetingCameraRotationSetResultT = {
    stable_key: string;
    rotation: MeetingCameraRotationT;
    applied: boolean;
    reopened: boolean;
};
/** State of one recording upload task on the bridge (ADR-0011). */
export type MeetingRecordingUploadTaskStateT = "queued" | "hashing" | "uploading" | "completing" | "done" | "failed" | "cancelled";
/** Why the most recent finished recording was not enqueued for upload. */
export type MeetingRecordingUploadSkipReasonT = "prores_master_local" | "recording_failed" | "file_missing" | "file_incomplete";
/** One recording upload task as the bridge reports it; never carries a path, URL or token. */
export type MeetingRecordingUploadTaskT = {
    /** Bridge-generated id of the task (the platform's `client_recording_id`). */
    id: string;
    /** Platform id of the recording, known after the first accepted begin. */
    recording_id: string | null;
    /** Basename of the local file. */
    file_name: string;
    state: MeetingRecordingUploadTaskStateT;
    size_bytes: number;
    bytes_uploaded: number;
    /** Consecutive failed attempts without byte progress. */
    attempts: number;
    /** Epoch ms of the next retry while the task waits; null otherwise. */
    next_attempt_at: number | null;
    error_code: string | null;
    updated_at: number;
};
/**
 * Recording upload snapshot (ADR-0011): result of
 * `meeting_recording_upload_configure` and data of the `bridge_event`
 * `recording_upload_status`.
 */
export type MeetingRecordingUploadStatusT = {
    /** The opt-in hint the web app pushed last (false until it pushed true). */
    enabled: boolean;
    /** Same condition as `capabilities.meeting.recording_upload`. */
    available: boolean;
    /** Newest first, at most 20. */
    tasks: MeetingRecordingUploadTaskT[];
    last_skipped: {
        file_name: string;
        at: number;
        reason: MeetingRecordingUploadSkipReasonT;
    } | null;
};
/** `command_result.data` of `meeting_recording_upload_configure` (payload: strict `{ enabled: boolean }`). */
export type MeetingRecordingUploadConfigureResultT = {
    upload: MeetingRecordingUploadStatusT;
};
/**
 * Data of the `bridge_event` `recording_upload_status`: sent on every state
 * change of a task and at most every 2 s while bytes are moving.
 */
export type MeetingRecordingUploadStatusEventT = {
    at: number;
    upload: MeetingRecordingUploadStatusT;
};
/** Archive codecs of the meeting recorder (ADR-0010). */
export type MeetingRecordingCodecT = "h264" | "hevc" | "prores_422_lt" | "prores_422" | "prores_422_hq";
/** File container of a meeting recording; follows from the codec. */
export type MeetingRecordingContainerT = "mp4" | "mov";
/**
 * Recording format chosen for a meeting recording. Size and frame rate are
 * not part of it: a recording always has the format of the running program
 * (`MeetingProgramFormatT`).
 */
export type MeetingRecordingFormatT = {
    codec: MeetingRecordingCodecT;
};
/**
 * Geometry of the running meeting engine, reported as `program_format` in the
 * meeting status (`null` while the engine is not running).
 */
export type MeetingProgramFormatT = {
    width: number;
    height: number;
    fps: number;
};
/**
 * `command_result.data` of a `graphics_send` refused with `errorCode`
 * `graphics_program_format_mismatch` (only sent with `rejectFormatMismatch:
 * true`, see `MeetingCapabilitiesT.graphics_format_guard`): the layer was
 * laid out for another program format than the one the engine runs. Nothing
 * of the layer was drawn. Read the meeting state again, lay the layer out for
 * `expected` and send it once more.
 */
export type GraphicsProgramFormatMismatchDataT = {
    /** `program_format` of the running engine. */
    expected: MeetingProgramFormatT;
    /** `bundle.manifest.render` of the refused layer; `fps` null when it was not sent. */
    got: {
        width: number;
        height: number;
        fps: number | null;
    };
    /** Meeting compositor plane the layer was meant for. */
    plane: "back" | "front";
};
/**
 * Mode-driven Studio restoration (`mode_activate`)
 *
 * The web app's root page is the mode selection; the bridge learns the mode
 * only through this command and restores Studio connections (persisted engine,
 * persisted graphics output) for `studio` and `conference` only.
 */
export type BridgeModeT = "studio" | "meeting" | "conference";
/** What `mode_activate` triggered; outcomes arrive via `engine_status` / `graphics_status`. */
export type ModeActivationRestoreTargetT = "engine_autoconnect" | "graphics_output";
/**
 * `command_result.data` of `mode_activate`. Support is advertised as
 * `get_status.capabilities.mode_activation: true`; bridges without it restore
 * Studio state at startup on their own.
 */
export type ModeActivateResultT = {
    mode: BridgeModeT;
    restored: ModeActivationRestoreTargetT[];
};
/** Payload of `meeting_media_delete` (strict): the id of a stored content asset. */
export type MeetingMediaDeletePayloadT = {
    asset_id: string;
};
/** `command_result.data` of a successful `meeting_media_delete`. */
export type MeetingMediaDeleteResultT = {
    asset_id: string;
    deleted: true;
};
/**
 * `errorCode` of a refused `meeting_media_delete`:
 * - `meeting_media_asset_not_found`: no asset is stored under the id.
 * - `meeting_media_asset_on_air`: the asset is on the program (the content
 *   video, or the presentation page of the media layer). The bridge does not
 *   take it off air by itself; the client removes it from the program first.
 *
 * Bridges without the command answer `error: "Unknown command"` (no code).
 */
export type MeetingMediaDeleteErrorCodeT = "meeting_media_asset_not_found" | "meeting_media_asset_on_air";
