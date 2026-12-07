import {
  RELAY_COMMAND_ALLOWLIST,
  isRelayCommand,
  type RelayCommand,
} from "./relay-command-allowlist.js";

describe("relay-command-allowlist", () => {
  describe("RELAY_COMMAND_ALLOWLIST", () => {
    it("contains expected commands", () => {
      expect(RELAY_COMMAND_ALLOWLIST).toContain("get_status");
      expect(RELAY_COMMAND_ALLOWLIST).toContain("engine_connect");
      expect(RELAY_COMMAND_ALLOWLIST).toContain("engine_vmix_run_action");
      expect(RELAY_COMMAND_ALLOWLIST).toContain("engine_vmix_ensure_browser_input");
      expect(RELAY_COMMAND_ALLOWLIST).toContain("graphics_send");
      expect(RELAY_COMMAND_ALLOWLIST).toContain("canon_xc_list_devices");
      expect(RELAY_COMMAND_ALLOWLIST).toContain("canon_xc_save_device");
      expect(RELAY_COMMAND_ALLOWLIST).toContain("canon_xc_test_connection");
      expect(RELAY_COMMAND_ALLOWLIST).toContain("canon_xc_delete_device");
      expect(RELAY_COMMAND_ALLOWLIST).toContain("canon_xc_test_device");
      expect(RELAY_COMMAND_ALLOWLIST).toContain("canon_xc_list_presets");
      expect(RELAY_COMMAND_ALLOWLIST).toContain("canon_xc_recall_preset");
      expect(RELAY_COMMAND_ALLOWLIST).toContain("mode_activate");
      expect(RELAY_COMMAND_ALLOWLIST).toContain("meeting_recording_upload_configure");
      expect(RELAY_COMMAND_ALLOWLIST).toContain("meeting_camera_rotation_set");
      expect(RELAY_COMMAND_ALLOWLIST).toContain("meeting_media_delete");
    });

    it("is readonly tuple", () => {
      expect(Array.isArray(RELAY_COMMAND_ALLOWLIST)).toBe(true);
      expect(RELAY_COMMAND_ALLOWLIST.length).toBeGreaterThan(0);
    });
  });

  describe("isRelayCommand", () => {
    it("returns true for known commands", () => {
      expect(isRelayCommand("get_status")).toBe(true);
      expect(isRelayCommand("engine_connect")).toBe(true);
      expect(isRelayCommand("engine_vmix_run_action")).toBe(true);
      expect(isRelayCommand("engine_vmix_ensure_browser_input")).toBe(true);
      expect(isRelayCommand("graphics_configure_outputs")).toBe(true);
      expect(isRelayCommand("canon_xc_recall_preset")).toBe(true);
      expect(isRelayCommand("canon_xc_test_connection")).toBe(true);
      expect(isRelayCommand("mode_activate")).toBe(true);
    });

    it("returns false for unknown command", () => {
      expect(isRelayCommand("unknown_command")).toBe(false);
      expect(isRelayCommand("configure_outputs")).toBe(false);
    });

    // The Conference service is gone; an older web app can still send these.
    it.each([
      "conference_display_start",
      "conference_display_stop",
      "conference_display_status",
      "conference_director_configure",
      "conference_director_start",
      "conference_director_stop",
      "conference_director_status",
      "conference_director_inject",
    ])("refuses the removed %s like any unknown command", (command) => {
      expect(isRelayCommand(command)).toBe(false);
      expect(RELAY_COMMAND_ALLOWLIST).not.toContain(command);
    });

    it("returns false for non-string", () => {
      expect(isRelayCommand(null)).toBe(false);
      expect(isRelayCommand(undefined)).toBe(false);
      expect(isRelayCommand(123)).toBe(false);
    });

    it("narrows type when true", () => {
      const cmd: unknown = "engine_connect";
      if (isRelayCommand(cmd)) {
        const relayCommand: RelayCommand = cmd;
        expect(relayCommand).toBe("engine_connect");
        expect(cmd).toBe("engine_connect");
      }
    });
  });
});
