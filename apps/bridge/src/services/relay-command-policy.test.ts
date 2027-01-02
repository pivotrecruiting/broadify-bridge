import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RELAY_COMMAND_ALLOWLIST } from "./relay-command-allowlist.js";
import {
  getRelayCommandPolicies,
  getRelayCommandPolicy,
  resolveRelayCommandLane,
} from "./relay-command-policy.js";

describe("relay-command-policy", () => {
  it("defines a policy for every allowed relay command", () => {
    expect(getRelayCommandPolicies().map((policy) => policy.command)).toEqual(
      RELAY_COMMAND_ALLOWLIST,
    );
  });

  it("keeps the command list for the relay and the web app up to date", () => {
    // Both hold a copy and test their own tables against it. After a change:
    // UPDATE_RELAY_COMMANDS=1 npx jest relay-command-policy, then copy the file.
    const file = join(__dirname, "../../../../packages/protocol/relay-commands.json");
    const commands = Object.fromEntries(
      getRelayCommandPolicies().map((policy) => [
        policy.command,
        {
          executionMode: policy.executionMode,
          responseMode: policy.responseMode,
          concurrencyKey: policy.concurrencyKey,
          bridgeLocalSlaMs: policy.bridgeLocalSlaMs,
          replayPolicy: policy.replayPolicy,
        },
      ]),
    );
    if (process.env.UPDATE_RELAY_COMMANDS) {
      writeFileSync(file, `${JSON.stringify(commands, null, 2)}\n`);
    }
    expect(JSON.parse(readFileSync(file, "utf-8"))).toEqual(commands);
  });

  it("keeps bridge local SLAs shorter than relay command timeouts", () => {
    for (const policy of getRelayCommandPolicies()) {
      expect(policy.bridgeLocalSlaMs).toBeLessThan(policy.relayTimeoutMs);
    }
  });

  // Pure arbitration commands mutate no cache-relevant state, so an empty
  // invalidation list is complete metadata for them, not an omission.
  const EMPTY_INVALIDATION_ALLOWED = new Set([
    "streamdeck_action_claim",
    "streamdeck_action_result",
  ]);

  it("requires complete concurrency, invalidation and response metadata", () => {
    for (const policy of getRelayCommandPolicies()) {
      expect(policy.concurrencyKey).toEqual(expect.any(String));
      expect(policy.concurrencyKey.length).toBeGreaterThan(0);
      if (!EMPTY_INVALIDATION_ALLOWED.has(policy.command)) {
        expect(policy.invalidates.length).toBeGreaterThan(0);
      }
      expect(["always", "same_request_id_only", "after_state_check", "never"]).toContain(
        policy.replayPolicy,
      );
      expect(["sync", "async"]).toContain(policy.responseMode);
      expect(["reject", "join_existing", "queue"]).toContain(
        policy.resourceConflictPolicy,
      );
    }
  });

  it("uses production timeout classes for long-running commands", () => {
    expect(getRelayCommandPolicy("engine_connect")).toEqual(
      expect.objectContaining({
        timeoutClass: "engine_connect",
        relayTimeoutMs: 18_000,
        bridgeLocalSlaMs: 17_000,
        executionMode: "side_effect",
      }),
    );
    expect(getRelayCommandPolicy("list_outputs")).toEqual(
      expect.objectContaining({
        timeoutClass: "list_outputs",
        relayTimeoutMs: 15_000,
        executionMode: "read_only",
      }),
    );
    expect(getRelayCommandPolicy("graphics_send")).toEqual(
      expect.objectContaining({
        timeoutClass: "graphics",
        relayTimeoutMs: 20_000,
        executionMode: "side_effect",
      }),
    );
    expect(getRelayCommandPolicy("engine_vmix_ensure_browser_input")).toEqual(
      expect.objectContaining({
        timeoutClass: "helper_start",
        responseMode: "async",
        resourceConflictPolicy: "join_existing",
        invalidates: ["engine.status", "graphics"],
      }),
    );
  });

  it("gives a meeting recording stop the time to finalize the file", () => {
    // The helper may finalize for 15 s inside a 20 s recording.stop RPC; the
    // fast class (12 s relay / 8 s local) timed out while it was still writing.
    // meeting_recording_toggle stops through the same RPC.
    for (const command of ["meeting_recording_stop", "meeting_recording_toggle"] as const) {
      expect(getRelayCommandPolicy(command)).toEqual(
        expect.objectContaining({
          timeoutClass: "helper_start",
          relayTimeoutMs: 35_000,
          bridgeLocalSlaMs: 30_000,
          replayPolicy: "after_state_check",
        }),
      );
    }
  });

  it("treats mode_activate as a replay-safe side effect in the engine_connect timeout class", () => {
    expect(getRelayCommandPolicy("mode_activate")).toEqual(
      expect.objectContaining({
        executionMode: "side_effect",
        timeoutClass: "engine_connect",
        relayTimeoutMs: 18_000,
        bridgeLocalSlaMs: 17_000,
        concurrencyKey: "mode",
        replayPolicy: "after_state_check",
        responseMode: "sync",
        invalidates: expect.arrayContaining(["engine.status", "graphics", "outputs"]),
      }),
    );
  });

  it("uses strict policies for Canon XC configuration and preset recall", () => {
    expect(getRelayCommandPolicy("canon_xc_list_devices")).toEqual(
      expect.objectContaining({
        timeoutClass: "fast",
        executionMode: "read_only",
        invalidates: ["canon_xc.devices"],
      }),
    );
    expect(getRelayCommandPolicy("canon_xc_save_device")).toEqual(
      expect.objectContaining({
        timeoutClass: "fast",
        executionMode: "side_effect",
        concurrencyKey: "canon_xc",
        invalidates: ["canon_xc.devices"],
      }),
    );
    expect(getRelayCommandPolicy("canon_xc_test_connection")).toEqual(
      expect.objectContaining({
        timeoutClass: "fast",
        executionMode: "read_only",
        invalidates: ["canon_xc.presets"],
      }),
    );
    expect(getRelayCommandPolicy("canon_xc_recall_preset")).toEqual(
      expect.objectContaining({
        timeoutClass: "fast",
        executionMode: "side_effect",
        concurrencyKey: "canon_xc",
        invalidates: ["canon_xc.presets"],
        replayPolicy: "never",
      }),
    );
  });

  it("never replays the system screen picker command", () => {
    expect(getRelayCommandPolicy("meeting_screen_pick")).toEqual(
      expect.objectContaining({
        replayPolicy: "never",
        replayable: false,
      }),
    );
  });

  it("runs the camera rotation on the camera lane with the camera start budget", () => {
    expect(getRelayCommandPolicy("meeting_camera_rotation_set")).toEqual(
      expect.objectContaining({
        executionMode: "side_effect",
        timeoutClass: "helper_start",
        relayTimeoutMs: 35_000,
        concurrencyKey: "meeting.camera",
        invalidates: ["meeting.state", "meeting.camera"],
        replayPolicy: "after_state_check",
        responseMode: "sync",
      }),
    );
  });

  it("treats the recording upload opt-in as a fast, idempotent side effect on its own lane", () => {
    expect(getRelayCommandPolicy("meeting_recording_upload_configure")).toEqual(
      expect.objectContaining({
        executionMode: "side_effect",
        timeoutClass: "fast",
        concurrencyKey: "meeting.recording_upload",
        replayPolicy: "after_state_check",
        responseMode: "sync",
      }),
    );
  });

  it("deletes content as a fast side effect in the lane of the content video layer", () => {
    expect(getRelayCommandPolicy("meeting_media_delete")).toEqual(
      expect.objectContaining({
        executionMode: "side_effect",
        timeoutClass: "fast",
        relayTimeoutMs: 12_000,
        concurrencyKey: getRelayCommandPolicy("meeting_content_video_set").concurrencyKey,
        invalidates: ["meeting.media"],
        replayPolicy: "same_request_id_only",
        responseMode: "sync",
      }),
    );
  });

  describe("resolveRelayCommandLane", () => {
    const MEETING_LAYER_PAYLOAD = { layerId: "meeting-preset-1-lower-third" };
    const STUDIO_LAYER_PAYLOAD = { layerId: "lower-third-1" };
    const LAYER_COMMANDS = [
      "graphics_send",
      "graphics_update_values",
      "graphics_update_layout",
      "graphics_remove",
    ] as const;

    it.each(LAYER_COMMANDS)(
      "runs %s for a meeting layer in the lane of the meeting planes",
      (command) => {
        expect(
          resolveRelayCommandLane(
            getRelayCommandPolicy(command),
            MEETING_LAYER_PAYLOAD,
          ),
        ).toBe("meeting.graphics");
      },
    );

    it("shares that lane with the configure of the meeting planes, as a Studio layer shares the lane of the Studio output configure", () => {
      expect(
        getRelayCommandPolicy("meeting_graphics_configure_outputs").concurrencyKey,
      ).toBe(
        resolveRelayCommandLane(
          getRelayCommandPolicy("graphics_send"),
          MEETING_LAYER_PAYLOAD,
        ),
      );
      expect(getRelayCommandPolicy("graphics_configure_outputs").concurrencyKey).toBe(
        resolveRelayCommandLane(
          getRelayCommandPolicy("graphics_send"),
          STUDIO_LAYER_PAYLOAD,
        ),
      );
    });

    it.each(LAYER_COMMANDS)(
      "keeps %s for a Studio layer in the graphics lane",
      (command) => {
        const policy = getRelayCommandPolicy(command);
        expect(policy.concurrencyKey).toBe("graphics");
        expect(resolveRelayCommandLane(policy, STUDIO_LAYER_PAYLOAD)).toBe(
          "graphics",
        );
        expect(resolveRelayCommandLane(policy, {})).toBe("graphics");
        expect(resolveRelayCommandLane(policy, undefined)).toBe("graphics");
        expect(resolveRelayCommandLane(policy, { layerId: 7 })).toBe("graphics");
      },
    );

    it("switches the Companion connection in the Companion lane, any other connection in the engine lane", () => {
      const policy = getRelayCommandPolicy("connection_set_desired");
      expect(policy.concurrencyKey).toBe("engine");
      expect(resolveRelayCommandLane(policy, { id: "companion", desired: true })).toBe("companion");
      expect(getRelayCommandPolicy("companion_configure").concurrencyKey).toBe("companion");
      expect(resolveRelayCommandLane(policy, { id: "engine", desired: true })).toBe("engine");
      expect(resolveRelayCommandLane(policy, undefined)).toBe("engine");
    });

    it("never replays a Companion press and keeps it out of the set-up lane", () => {
      const press = getRelayCommandPolicy("companion_press");
      expect(press).toMatchObject({ replayPolicy: "never", replayable: false, executionMode: "side_effect" });
      expect(press.concurrencyKey).not.toBe("companion");
    });

    it("keeps every other command in its policy lane, whatever the payload says", () => {
      for (const policy of getRelayCommandPolicies()) {
        if ((LAYER_COMMANDS as readonly string[]).includes(policy.command)) {
          continue;
        }
        expect(resolveRelayCommandLane(policy, MEETING_LAYER_PAYLOAD)).toBe(
          policy.concurrencyKey,
        );
        expect(resolveRelayCommandLane(policy, undefined)).toBe(
          policy.concurrencyKey,
        );
      }
      // The Studio-only graphics commands named explicitly: they act on the
      // Studio manager even when a payload carries a meeting-looking layer id.
      for (const command of [
        "graphics_configure_outputs",
        "graphics_test_pattern",
        "graphics_remove_preset",
      ] as const) {
        expect(
          resolveRelayCommandLane(
            getRelayCommandPolicy(command),
            MEETING_LAYER_PAYLOAD,
          ),
        ).toBe("graphics");
      }
    });

    it("leaves timeouts, SLA and replay policy of the layer commands untouched", () => {
      for (const command of LAYER_COMMANDS) {
        expect(getRelayCommandPolicy(command)).toEqual({
          command,
          executionMode: "side_effect",
          timeoutClass: "graphics",
          relayTimeoutMs: 20_000,
          bridgeLocalSlaMs: 16_000,
          replayable: true,
          concurrencyKey: "graphics",
          invalidates: ["graphics"],
          replayPolicy: "same_request_id_only",
          responseMode: "sync",
          resourceConflictPolicy: "queue",
        });
      }
    });
  });
});
