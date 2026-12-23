/**
 * Relay command allowlist accepted by the bridge.
 */
export const RELAY_COMMAND_ALLOWLIST = [
  "get_status",
  "bridge_pair_validate",
  "list_outputs",
  // Mode-driven Studio restore – see docs/bridge/features/mode-activation.md
  "mode_activate",
  // The bridge's connection list – see ADR-0014
  "connections_get",
  "connection_set_desired",
  "engine_connect",
  "engine_disconnect",
  "engine_get_status",
  "engine_get_macros",
  "engine_run_macro",
  "engine_stop_macro",
  "engine_vmix_run_action",
  "engine_vmix_ensure_browser_input",
  "graphics_configure_outputs",
  "graphics_send",
  "graphics_test_pattern",
  "graphics_update_values",
  "graphics_update_layout",
  "graphics_remove",
  "graphics_remove_preset",
  "graphics_list",
  "graphics_list_meeting",
  "meeting_get_state",
  "meeting_engine_start",
  "meeting_engine_stop",
  "meeting_camera_list",
  "meeting_camera_select",
  "meeting_camera_start",
  "meeting_camera_stop",
  "meeting_camera_open_set",
  "meeting_camera_program_select",
  "meeting_camera_pip_set",
  "meeting_camera_audio_levels",
  "meeting_camera_auto_director",
  // Camera rotation, stored on the bridge (ADR-0010 addendum 2026-11-26)
  "meeting_camera_rotation_set",
  "meeting_screen_list",
  "meeting_screen_start",
  "meeting_screen_stop",
  "meeting_screen_pick",
  "meeting_recording_microphones",
  "meeting_recording_pick_path",
  "meeting_recording_start",
  "meeting_recording_stop",
  "meeting_recording_toggle",
  "meeting_recording_status",
  // Recording upload opt-in hint – see ADR-0011
  "meeting_recording_upload_configure",
  "meeting_keyer_get",
  "meeting_keyer_configure",
  "meeting_keyer_reset",
  "meeting_program_get",
  "meeting_program_update",
  "meeting_output_configure",
  "meeting_call_control",
  "meeting_graphics_configure_outputs",
  "meeting_background_image_fetch",
  "meeting_media_fetch",
  "meeting_media_list",
  "meeting_media_get",
  "meeting_media_delete",
  "meeting_media_rendering_status",
  "meeting_content_video_set",
  "meeting_browser_source_set",
  "canon_xc_list_devices",
  "canon_xc_save_device",
  "canon_xc_test_connection",
  "canon_xc_delete_device",
  "canon_xc_test_device",
  "canon_xc_list_presets",
  "canon_xc_recall_preset",
  "streamdeck_status",
  "streamdeck_configure",
  "streamdeck_set_page",
  "streamdeck_press",
  "streamdeck_action_claim",
  "streamdeck_action_result",
  "power_socket_list",
  "power_socket_save",
  "power_socket_delete",
  "power_socket_set",
  "power_socket_test",
  // Live program (PGM) preview – see docs/bridge/features/pgm-live-preview.md
  "pgm_get_status",
  "pgm_inputs_list",
  "pgm_source_select",
  "pgm_source_clear",
  "pgm_session_list",
  "pgm_webrtc_offer",
  "pgm_webrtc_close",
  "pgm_snapshot",
  "pgm_recording_pick_path",
  "pgm_recording_start",
  "pgm_recording_stop",
  "meeting_program_status",
  "meeting_program_sessions",
  "meeting_program_offer",
  "meeting_program_close",
  // Bitfocus Companion on the network – see docs/bridge/features/companion.md
  "companion_configure",
  "companion_disconnect",
  "companion_get_status",
  "companion_list_buttons",
  "companion_press",
] as const;

const RELAY_COMMAND_ALLOWLIST_SET = new Set<string>(RELAY_COMMAND_ALLOWLIST);

/**
 * Relay command types accepted by the bridge.
 */
export type RelayCommand = (typeof RELAY_COMMAND_ALLOWLIST)[number];

/**
 * Runtime allowlist check for relay commands.
 */
export const isRelayCommand = (value: unknown): value is RelayCommand => {
  return typeof value === "string" && RELAY_COMMAND_ALLOWLIST_SET.has(value);
};
