import { isMeetingLayerId } from "./graphics/meeting-layer-id.js";
import { RELAY_COMMAND_ALLOWLIST, type RelayCommand } from "./relay-command-allowlist.js";

export type RelayCommandTimeoutClassT =
  | "fast"
  | "engine_connect"
  | "list_outputs"
  | "graphics"
  | "helper_start";

export type RelayCommandExecutionModeT = "read_only" | "side_effect";
export type RelayCommandResponseModeT = "sync" | "async";
export type RelayCommandReplayPolicyT =
  | "always"
  | "same_request_id_only"
  | "after_state_check"
  | "never";
export type RelayCommandResourceConflictPolicyT =
  | "reject"
  | "join_existing"
  | "queue";

export type RelayCommandPolicyT = {
  command: RelayCommand;
  executionMode: RelayCommandExecutionModeT;
  timeoutClass: RelayCommandTimeoutClassT;
  relayTimeoutMs: number;
  bridgeLocalSlaMs: number;
  replayable: boolean;
  concurrencyKey: string;
  invalidates: string[];
  replayPolicy: RelayCommandReplayPolicyT;
  responseMode: RelayCommandResponseModeT;
  resourceConflictPolicy: RelayCommandResourceConflictPolicyT;
};

/**
 * Lane of everything that works on the two meeting graphics planes: their
 * output configure, the internal content layers, and the shared layer commands
 * when they address a meeting layer (resolveRelayCommandLane).
 */
const MEETING_GRAPHICS_LANE = "meeting.graphics";

/**
 * Lane of everything that sets up or switches the Companion connection,
 * including `connection_set_desired` for it (resolveRelayCommandLane), so it
 * never queues behind a mixer connect.
 */
const COMPANION_LANE = "companion";
const COMPANION_CONNECTION_ID = "companion";

const FAST_RELAY_TIMEOUT_MS = 12_000;
const FAST_BRIDGE_LOCAL_SLA_MS = 8_000;

const readOnly = (
  command: RelayCommand,
  timeoutClass: RelayCommandTimeoutClassT,
  relayTimeoutMs: number,
  bridgeLocalSlaMs: number,
  invalidates: string[],
): RelayCommandPolicyT => ({
  command,
  executionMode: "read_only",
  timeoutClass,
  relayTimeoutMs,
  bridgeLocalSlaMs,
  replayable: true,
  concurrencyKey: "read_only",
  invalidates,
  replayPolicy: "always",
  responseMode: "sync",
  resourceConflictPolicy: "queue",
});

const sideEffect = (
  command: RelayCommand,
  timeoutClass: RelayCommandTimeoutClassT,
  relayTimeoutMs: number,
  bridgeLocalSlaMs: number,
  concurrencyKey: string,
  invalidates: string[],
  replayPolicy: RelayCommandReplayPolicyT = "same_request_id_only",
  responseMode: RelayCommandResponseModeT = "sync",
  resourceConflictPolicy: RelayCommandResourceConflictPolicyT = "queue",
): RelayCommandPolicyT => ({
  command,
  executionMode: "side_effect",
  timeoutClass,
  relayTimeoutMs,
  bridgeLocalSlaMs,
  replayable: replayPolicy !== "never",
  concurrencyKey,
  invalidates,
  replayPolicy,
  responseMode,
  resourceConflictPolicy,
});

const RELAY_COMMAND_POLICY: Record<RelayCommand, RelayCommandPolicyT> = {
  get_status: readOnly("get_status", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["bridge.status"]),
  bridge_pair_validate: readOnly("bridge_pair_validate", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["bridge.identity"]),
  list_outputs: readOnly("list_outputs", "list_outputs", 15_000, 11_000, ["outputs"]),
  // Mode activation triggers the persisted engine auto-connect (scheduled, not
  // awaited) and awaits the persisted graphics output apply (helper start), so
  // it shares the engine_connect timeout class. Idempotent: a replay after a
  // reconnect re-runs no-ops, hence after_state_check. Own lane so it never
  // queues behind an operator's manual engine_connect.
  mode_activate: sideEffect("mode_activate", "engine_connect", 18_000, 17_000, "mode", ["engine.status", "graphics", "outputs"], "after_state_check"),
  // The connection list reads from memory and one small file per connection.
  connections_get: readOnly("connections_get", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["connections"]),
  // Turning a connection on starts its first attempt and answers when it is
  // desired, not when it is connected; turning it off closes the session.
  // Idempotent, so a replay after a reconnect is safe. The engine lane, so it
  // never overlaps an engine_connect or engine_disconnect.
  connection_set_desired: sideEffect("connection_set_desired", "engine_connect", 18_000, 17_000, "engine", ["connections", "engine.status"], "after_state_check"),
  engine_connect: sideEffect("engine_connect", "engine_connect", 18_000, 17_000, "engine", ["engine.status"], "after_state_check"),
  engine_disconnect: sideEffect("engine_disconnect", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "engine", ["engine.status"], "after_state_check"),
  engine_get_status: readOnly("engine_get_status", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["engine.status"]),
  engine_get_macros: readOnly("engine_get_macros", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["engine.macros"]),
  engine_run_macro: sideEffect("engine_run_macro", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "engine", ["engine.status"]),
  engine_stop_macro: sideEffect("engine_stop_macro", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "engine", ["engine.status"]),
  engine_vmix_run_action: sideEffect("engine_vmix_run_action", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "engine", ["engine.status"]),
  engine_vmix_ensure_browser_input: sideEffect("engine_vmix_ensure_browser_input", "helper_start", 35_000, 30_000, "engine", ["engine.status", "graphics"], "after_state_check", "async", "join_existing"),
  graphics_configure_outputs: sideEffect("graphics_configure_outputs", "graphics", 20_000, 16_000, "graphics", ["graphics", "outputs"]),
  graphics_send: sideEffect("graphics_send", "graphics", 20_000, 16_000, "graphics", ["graphics"]),
  graphics_test_pattern: sideEffect("graphics_test_pattern", "graphics", 20_000, 16_000, "graphics", ["graphics"]),
  graphics_update_values: sideEffect("graphics_update_values", "graphics", 20_000, 16_000, "graphics", ["graphics"]),
  graphics_update_layout: sideEffect("graphics_update_layout", "graphics", 20_000, 16_000, "graphics", ["graphics"]),
  graphics_remove: sideEffect("graphics_remove", "graphics", 20_000, 16_000, "graphics", ["graphics"]),
  graphics_remove_preset: sideEffect("graphics_remove_preset", "graphics", 20_000, 16_000, "graphics", ["graphics"]),
  graphics_list: readOnly("graphics_list", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["graphics"]),
  graphics_list_meeting: readOnly("graphics_list_meeting", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["graphics"]),
  meeting_get_state: readOnly("meeting_get_state", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["meeting.state"]),
  meeting_engine_start: sideEffect("meeting_engine_start", "helper_start", 35_000, 30_000, "meeting.engine", ["meeting.engine"], "after_state_check", "async", "join_existing"),
  meeting_engine_stop: sideEffect("meeting_engine_stop", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "meeting.engine", ["meeting.engine"], "after_state_check"),
  meeting_camera_list: readOnly("meeting_camera_list", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["meeting.camera"]),
  meeting_camera_select: sideEffect("meeting_camera_select", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "meeting.camera", ["meeting.camera"]),
  meeting_camera_start: sideEffect("meeting_camera_start", "helper_start", 35_000, 30_000, "meeting.camera", ["meeting.camera"], "after_state_check", "async", "join_existing"),
  meeting_camera_stop: sideEffect("meeting_camera_stop", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "meeting.camera", ["meeting.camera"], "after_state_check"),
  meeting_camera_open_set: sideEffect("meeting_camera_open_set", "helper_start", 35_000, 30_000, "meeting.camera", ["meeting.camera"], "after_state_check", "async", "join_existing"),
  meeting_camera_program_select: sideEffect("meeting_camera_program_select", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "meeting.camera", ["meeting.camera"]),
  meeting_camera_pip_set: sideEffect("meeting_camera_pip_set", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "meeting.camera", ["meeting.camera"]),
  meeting_camera_audio_levels: readOnly("meeting_camera_audio_levels", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["meeting.camera"]),
  meeting_camera_auto_director: sideEffect("meeting_camera_auto_director", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "meeting.camera", ["meeting.camera"]),
  // May reopen the program camera (capture size follows the rotation), so it
  // shares the camera lane and the camera start budget.
  meeting_camera_rotation_set: sideEffect("meeting_camera_rotation_set", "helper_start", 35_000, 30_000, "meeting.camera", ["meeting.state", "meeting.camera"], "after_state_check"),
  // Pick returns immediately while the operator may spend minutes in the OS
  // picker. Completion is observed through engine.screen_capture.running, and
  // relay retries must never open a second system dialog.
  meeting_screen_list: readOnly("meeting_screen_list", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["meeting.screen"]),
  meeting_screen_start: sideEffect("meeting_screen_start", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "meeting.screen", ["meeting.screen", "meeting.program"], "after_state_check"),
  meeting_screen_stop: sideEffect("meeting_screen_stop", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "meeting.screen", ["meeting.screen", "meeting.program"], "after_state_check"),
  meeting_screen_pick: sideEffect("meeting_screen_pick", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "meeting.screen", ["meeting.screen"], "never"),
  meeting_recording_microphones: readOnly("meeting_recording_microphones", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["meeting.recording"]),
  meeting_recording_pick_path: sideEffect("meeting_recording_pick_path", "helper_start", 130_000, 125_000, "meeting.recording.dialog", ["meeting.recording"]),
  meeting_recording_start: sideEffect("meeting_recording_start", "helper_start", 35_000, 30_000, "meeting.recording", ["meeting.recording"], "after_state_check"),
  // A stop finalizes the file: the helper bounds that at 15 s
  // (kRecorderFinalizeTimeoutMs) inside a 20 s recording.stop RPC
  // (MEETING_HELPER_RPC_TIMEOUTS_MS), which the fast class (12 s / 8 s) did
  // not cover; same budget as pgm_recording_stop. The relay service and the
  // web app enforce the timeout from their own tables, which must follow.
  meeting_recording_stop: sideEffect("meeting_recording_stop", "helper_start", 35_000, 30_000, "meeting.recording", ["meeting.recording"], "after_state_check"),
  meeting_recording_toggle: sideEffect("meeting_recording_toggle", "helper_start", 35_000, 30_000, "meeting.recording", ["meeting.recording"], "after_state_check"),
  meeting_recording_status: readOnly("meeting_recording_status", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["meeting.recording"]),
  // Stores the opt-in hint of the recording upload (ADR-0011) and returns the
  // upload snapshot; idempotent, so a replay after a reconnect is harmless.
  meeting_recording_upload_configure: sideEffect("meeting_recording_upload_configure", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "meeting.recording_upload", ["meeting.recording_upload"], "after_state_check"),
  meeting_keyer_get: readOnly("meeting_keyer_get", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["meeting.keyer"]),
  meeting_keyer_configure: sideEffect("meeting_keyer_configure", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "meeting.keyer", ["meeting.keyer"]),
  meeting_call_control: sideEffect("meeting_call_control", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "meeting.call", ["meeting.call"]),
  meeting_keyer_reset: sideEffect("meeting_keyer_reset", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "meeting.keyer", ["meeting.keyer"], "after_state_check"),
  meeting_program_get: readOnly("meeting_program_get", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["meeting.program"]),
  meeting_program_update: sideEffect("meeting_program_update", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "meeting.program", ["meeting.program"]),
  meeting_output_configure: sideEffect("meeting_output_configure", "graphics", 20_000, 16_000, MEETING_GRAPHICS_LANE, ["meeting.graphics", "outputs"]),
  meeting_graphics_configure_outputs: sideEffect("meeting_graphics_configure_outputs", "graphics", 20_000, 16_000, MEETING_GRAPHICS_LANE, ["meeting.graphics", "outputs"]),
  meeting_background_image_fetch: sideEffect("meeting_background_image_fetch", "helper_start", 35_000, 30_000, "meeting.media_fetch", ["meeting.keyer"]),
  meeting_media_fetch: sideEffect("meeting_media_fetch", "helper_start", 120_000, 115_000, "meeting.media_fetch", ["meeting.media"]),
  meeting_media_list: readOnly("meeting_media_list", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["meeting.media"]),
  meeting_media_get: readOnly("meeting_media_get", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["meeting.media"]),
  // Removes a stored content asset. Runs in the lane of meeting_content_video_set
  // so its on-air check cannot race with that asset being put on air. A replay
  // after success would only answer meeting_media_asset_not_found.
  meeting_media_delete: sideEffect("meeting_media_delete", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, MEETING_GRAPHICS_LANE, ["meeting.media"]),
  meeting_media_rendering_status: readOnly("meeting_media_rendering_status", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["meeting.media"]),
  meeting_content_video_set: sideEffect("meeting_content_video_set", "graphics", 20_000, 16_000, MEETING_GRAPHICS_LANE, ["meeting.graphics"]),
  meeting_browser_source_set: sideEffect("meeting_browser_source_set", "graphics", 20_000, 16_000, MEETING_GRAPHICS_LANE, ["meeting.graphics"]),
  canon_xc_list_devices: readOnly("canon_xc_list_devices", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["canon_xc.devices"]),
  canon_xc_save_device: sideEffect("canon_xc_save_device", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "canon_xc", ["canon_xc.devices"]),
  canon_xc_test_connection: readOnly("canon_xc_test_connection", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["canon_xc.presets"]),
  canon_xc_delete_device: sideEffect("canon_xc_delete_device", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "canon_xc", ["canon_xc.devices"]),
  canon_xc_test_device: readOnly("canon_xc_test_device", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["canon_xc.presets"]),
  canon_xc_list_presets: readOnly("canon_xc_list_presets", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["canon_xc.presets"]),
  canon_xc_recall_preset: sideEffect("canon_xc_recall_preset", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "canon_xc", ["canon_xc.presets"], "never"),
  streamdeck_status: readOnly("streamdeck_status", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["streamdeck"]),
  streamdeck_configure: sideEffect("streamdeck_configure", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "streamdeck", ["streamdeck"]),
  streamdeck_set_page: sideEffect("streamdeck_set_page", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "streamdeck", ["streamdeck"]),
  streamdeck_press: sideEffect("streamdeck_press", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "streamdeck", ["streamdeck"]),
  // Claim arbitration + result ack for webapp-delegated deck actions. They run
  // on their own "streamdeck_action" lane so a slow streamdeck_configure (full
  // page re-render) can never stall a claim past the webapp's claim timeout.
  // First-claim-wins itself is race-free because claimWebappAction is a
  // synchronous check-and-set on the single-threaded bridge.
  streamdeck_action_claim: sideEffect("streamdeck_action_claim", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "streamdeck_action", []),
  // A result replay after reconnect would ack a long-gone action: never replay.
  streamdeck_action_result: sideEffect("streamdeck_action_result", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "streamdeck_action", [], "never"),
  power_socket_list: readOnly("power_socket_list", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["power.sockets"]),
  power_socket_save: sideEffect("power_socket_save", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "power", ["power.sockets"]),
  power_socket_delete: sideEffect("power_socket_delete", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "power", ["power.sockets"]),
  power_socket_set: sideEffect("power_socket_set", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "power", ["power.sockets"], "never"),
  power_socket_test: readOnly("power_socket_test", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["power.sockets"]),
  // Live program preview. The offer answers synchronously after ICE gathering
  // (bounded at 3 s on the bridge), so it stays inside the fast class; one
  // "pgm" lane keeps offer/close ordered per bridge. Replaying an offer would
  // build a second PeerConnection for a dead viewer: same request id only.
  pgm_get_status: readOnly("pgm_get_status", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["pgm.status"]),
  pgm_inputs_list: readOnly("pgm_inputs_list", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["pgm.inputs"]),
  pgm_source_select: sideEffect("pgm_source_select", "helper_start", 35_000, 30_000, "pgm", ["pgm.status", "pgm.inputs"], "after_state_check"),
  pgm_source_clear: sideEffect("pgm_source_clear", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "pgm", ["pgm.status", "pgm.inputs"], "after_state_check"),
  pgm_session_list: readOnly("pgm_session_list", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["pgm.sessions"]),
  pgm_webrtc_offer: sideEffect("pgm_webrtc_offer", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "pgm", ["pgm.sessions"]),
  pgm_webrtc_close: sideEffect("pgm_webrtc_close", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "pgm", ["pgm.sessions"]),
  // Snapshot is a read (JPEG in the result, < 2 MB); recording start/stop
  // touch the file system, the save panel can stay open for minutes.
  pgm_snapshot: readOnly("pgm_snapshot", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["pgm.snapshot"]),
  pgm_recording_pick_path: sideEffect("pgm_recording_pick_path", "helper_start", 130_000, 125_000, "pgm.recording.dialog", ["pgm.status"]),
  pgm_recording_start: sideEffect("pgm_recording_start", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "pgm.recording", ["pgm.status"], "after_state_check"),
  pgm_recording_stop: sideEffect("pgm_recording_stop", "helper_start", 35_000, 30_000, "pgm.recording", ["pgm.status"], "after_state_check"),
  // Meeting program stream: the composited camera picture over WebRTC, same
  // bounded ICE answer as pgm_webrtc_offer, on its own lane.
  meeting_program_status: readOnly("meeting_program_status", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["meeting.program"]),
  meeting_program_sessions: readOnly("meeting_program_sessions", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["meeting.program.sessions"]),
  meeting_program_offer: sideEffect("meeting_program_offer", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "meeting.program", ["meeting.program.sessions"]),
  meeting_program_close: sideEffect("meeting_program_close", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "meeting.program", ["meeting.program.sessions"]),
  // Companion: setting it up waits for the first Satellite attempt (connect 3 s
  // + handshake 3 s), inside the fast SLA; idempotent, so a replay is safe.
  companion_configure: sideEffect("companion_configure", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, COMPANION_LANE, ["companion.status", "connections"], "after_state_check"),
  companion_disconnect: sideEffect("companion_disconnect", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, COMPANION_LANE, ["companion.status", "connections"], "after_state_check"),
  companion_get_status: readOnly("companion_get_status", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["companion.status"]),
  // Reading buttons runs within a 6 s budget and changes nothing in Companion.
  companion_list_buttons: readOnly("companion_list_buttons", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, ["companion.buttons"]),
  // A press runs actions in Companion: never replayed, its own lane so it
  // never waits behind a configure.
  companion_press: sideEffect("companion_press", "fast", FAST_RELAY_TIMEOUT_MS, FAST_BRIDGE_LOCAL_SLA_MS, "companion.press", ["companion.press"], "never"),
};

/**
 * Returns the production command policy used by the bridge relay client.
 */
export const getRelayCommandPolicy = (
  command: RelayCommand,
): RelayCommandPolicyT => RELAY_COMMAND_POLICY[command];

const LAYER_COMMANDS: ReadonlySet<RelayCommand> = new Set<RelayCommand>([
  "graphics_send",
  "graphics_update_values",
  "graphics_update_layout",
  "graphics_remove",
]);

/**
 * Resolves the serial lane a side-effect command runs in.
 *
 * The layer commands are shared by Studio and Meeting, but the command router
 * sends a meeting layer to the meeting plane managers, which have their own
 * renderers. In the Studio lane such a command queued behind a Studio output
 * apply (16 s SLA) that never touches it; it belongs in the lane of the planes
 * it works on, next to their configure, as a Studio layer shares the lane of
 * the Studio output configure. `connection_set_desired` for the Companion
 * connection runs in the Companion lane, not behind a mixer connect. Every
 * other command, and the layer commands for a Studio layer, keep the lane of
 * their policy.
 *
 * Only the lane depends on the payload; timeouts, SLA, replay policy and queue
 * depth stay those of the policy.
 */
export const resolveRelayCommandLane = (
  policy: RelayCommandPolicyT,
  payload: Record<string, unknown> | undefined,
): string => {
  if (LAYER_COMMANDS.has(policy.command) && isMeetingLayerId(payload?.layerId)) {
    return MEETING_GRAPHICS_LANE;
  }
  if (policy.command === "connection_set_desired" && payload?.id === COMPANION_CONNECTION_ID) {
    return COMPANION_LANE;
  }
  return policy.concurrencyKey;
};

/**
 * Exposes a complete policy snapshot for tests and documentation tooling.
 */
export const getRelayCommandPolicies = (): RelayCommandPolicyT[] =>
  RELAY_COMMAND_ALLOWLIST.map((command) => RELAY_COMMAND_POLICY[command]);
