import { commandRouter } from "./command-router.js";
import { currentMeetingHost, isMeetingUhdHost } from "./meeting/meeting-capabilities.js";
import type { RelayCommand } from "./relay-command-allowlist.js";
import { StreamDeckManager } from "./streamdeck/stream-deck-manager.js";
import { VirtualStreamDeck } from "./streamdeck/virtual-stream-deck.js";

// Key images need the native canvas; the deck test below only looks at events.
jest.mock("./streamdeck/key-renderer.js", () => ({
  renderKeyImage: jest.fn(async () => Buffer.alloc(4)),
}));

const mockEngineConnectionSave = jest.fn().mockResolvedValue(undefined);
jest.mock("./engine/engine-connection-store.js", () => ({
  engineConnectionStore: {
    save: (...args: unknown[]) => mockEngineConnectionSave(...args),
    load: jest.fn().mockResolvedValue(null),
  },
}));

const mockConnectionsLoadStatus = jest.fn();
const mockConnectionsSetDesired = jest.fn();
const mockConnectionsGetStatus = jest.fn(() => ({ connections: [] as unknown[], at: 0 }));
jest.mock("./connections/bridge-connections.js", () => ({
  connectionRegistry: {
    getStatus: () => mockConnectionsGetStatus(),
    loadStatus: (...args: unknown[]) => mockConnectionsLoadStatus(...args),
    setDesired: (...args: unknown[]) => mockConnectionsSetDesired(...args),
  },
}));

jest.mock("./engine-adapter.js", () => ({
  engineAdapter: {
    getState: jest.fn(() => ({ status: "disconnected", macros: [] })),
    getConnectedSince: jest.fn(() => null),
    getConnectionStats: jest.fn(() => ({ drops: 0 })),
    getLastError: jest.fn(() => null),
    getMacros: jest.fn(() => []),
    getStatus: jest.fn(() => "disconnected"),
    connect: jest.fn(),
    disconnect: jest.fn(),
    runMacro: jest.fn(),
    stopMacro: jest.fn(),
    runVmixAction: jest.fn(),
    ensureVmixBrowserInput: jest.fn(),
  },
}));

const mockModeActivate = jest.fn(async (mode: string) => ({
  mode,
  restored: mode === "meeting" ? [] : ["engine_autoconnect", "graphics_output"],
}));
jest.mock("./mode/mode-activation-service.js", () => ({
  modeActivationService: {
    activate: (mode: string) => mockModeActivate(mode),
  },
}));

// The helper's encoder probe is its own process; get_status must not spawn
// one from a unit test.
const mockRunMeetingRecordingProbe = jest.fn(async (_helperPath: string) => ({
  ok: true,
  probe: {
    backend: "videotoolbox",
    encoders: [
      { codec: "h264", name: "Apple H.264 (HW)" },
      { codec: "hevc", name: "Apple HEVC (HW)" },
    ],
  },
}));
jest.mock("./meeting/meeting-recording-probe.js", () => ({
  ...jest.requireActual("./meeting/meeting-recording-probe.js"),
  runMeetingRecordingProbe: (helperPath: string) =>
    mockRunMeetingRecordingProbe(helperPath),
}));

jest.mock("./device-cache.js", () => ({
  deviceCache: {
    getDevices: jest.fn().mockResolvedValue([]),
    getCachedDevices: jest.fn().mockReturnValue([]),
  },
}));

jest.mock("./output-diagnostics.js", () => ({
  buildOutputsDiagnostics: jest.fn(() => ({
    platform: "darwin",
    decklink: { state: "ok" },
  })),
  getDecklinkDeviceCount: jest.fn((devices: Array<{ type?: string }>) =>
    devices.filter((device) => device.type === "decklink").length
  ),
  getDisplayDeviceCount: jest.fn((devices: Array<{ type?: string }>) =>
    devices.filter((device) => device.type === "display").length
  ),
}));

jest.mock("./bridge-context.js", () => ({
  getBridgeContext: jest.fn(() => ({
    bridgeName: "test-bridge",
    bridgeId: "bridge-1",
    pairingCode: null,
    pairingExpiresAt: null,
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    },
  })),
}));

jest.mock("./runtime-config.js", () => ({
  runtimeConfig: {
    getConfig: jest.fn(() => null),
    getState: jest.fn(() => "idle"),
    hasOutputs: jest.fn(() => false),
  },
}));

jest.mock("./graphics/graphics-manager.js", () => ({
  GraphicsManager: jest.fn().mockImplementation(() => ({
    configureOutputs: jest.fn().mockResolvedValue(undefined),
    sendLayer: jest.fn().mockResolvedValue(undefined),
    removeLayer: jest.fn().mockResolvedValue(undefined),
    initialize: jest.fn().mockResolvedValue(undefined),
    getStatus: jest.fn(() => ({
      outputConfig: null,
      browserInput: null,
      activePreset: null,
      activePresets: [],
    })),
  })),
  graphicsManager: {
    configureOutputs: jest.fn().mockResolvedValue(undefined),
    sendLayer: jest.fn().mockResolvedValue(undefined),
    sendTestPattern: jest.fn().mockResolvedValue(undefined),
    updateValues: jest.fn().mockResolvedValue(undefined),
    updateLayout: jest.fn().mockResolvedValue(undefined),
    removeLayer: jest.fn().mockResolvedValue(undefined),
    removePreset: jest.fn().mockResolvedValue(undefined),
    initialize: jest.fn().mockResolvedValue(undefined),
    getStatus: jest.fn(() => ({
      outputConfig: null,
      browserInput: null,
      activePreset: null,
      activePresets: [],
    })),
  },
}));

jest.mock("./graphics/framebus/framebus-client.js", () => ({
  loadFrameBusModule: jest.fn(() => ({
    createWriter: jest.fn(() => ({
      writeFrame: jest.fn(),
      close: jest.fn(),
    })),
  })),
}));

jest.mock("./meeting/meeting-graphics-manager.js", () => ({
  meetingBackGraphicsManager: {
    configureOutputs: jest.fn().mockResolvedValue(undefined),
    sendLayer: jest.fn().mockResolvedValue(undefined),
    updateValues: jest.fn().mockResolvedValue(undefined),
    updateLayout: jest.fn().mockResolvedValue(undefined),
    removeLayer: jest.fn().mockResolvedValue(undefined),
  },
  meetingFrontGraphicsManager: {
    configureOutputs: jest.fn().mockResolvedValue(undefined),
    sendLayer: jest.fn().mockResolvedValue(undefined),
    updateValues: jest.fn().mockResolvedValue(undefined),
    updateLayout: jest.fn().mockResolvedValue(undefined),
    removeLayer: jest.fn().mockResolvedValue(undefined),
  },
  resolveMeetingGraphicsManager: jest.fn((payload: Record<string, unknown>) => {
    const {
      meetingBackGraphicsManager,
      meetingFrontGraphicsManager,
    } = require("./meeting/meeting-graphics-manager.js");
    if (
      payload.meetingPlane === "back" ||
      payload.category === "backgrounds" ||
      payload.category === "slides" ||
      payload.layerId === "meeting-content-template"
    ) {
      return meetingBackGraphicsManager;
    }
    return meetingFrontGraphicsManager;
  }),
  resolveMeetingGraphicsPlane: jest.fn((payload: Record<string, unknown>) =>
    payload.meetingPlane === "back" ||
    payload.category === "backgrounds" ||
    payload.category === "slides" ||
    payload.layerId === "meeting-content-template"
      ? "back"
      : "front",
  ),
  rememberMeetingGraphicsPlane: jest.fn(),
  forgetMeetingGraphicsPlane: jest.fn(),
}));

jest.mock("./relay-bridge-identity.js", () => ({
  getRelayBridgeEnrollmentPublicKey: jest.fn().mockResolvedValue("mock-key"),
}));

jest.mock("./runtime-app-version.js", () => ({
  getRuntimeAppVersion: jest.fn(() => "0.1.0"),
}));

jest.mock("./canon-xc/canon-xc-service.js", () => ({
  canonXCService: {
    listDevices: jest.fn().mockResolvedValue({ devices: [] }),
    saveDevice: jest.fn().mockResolvedValue({
      id: "canon-1",
      deviceId: "canon-1",
      name: "Canon 1",
      host: "192.168.0.100",
      port: 80,
      protocol: "http",
      type: "camera",
      username: null,
      cameraNo: null,
      enabled: true,
    }),
    deleteDevice: jest.fn().mockResolvedValue({ ok: true, message: "deleted" }),
    testConnection: jest.fn().mockResolvedValue({ ok: true, presets: [] }),
    testDevice: jest.fn().mockResolvedValue({ ok: true, presets: [] }),
    listPresets: jest.fn().mockResolvedValue({ ok: true, presets: [] }),
    recallPreset: jest.fn().mockResolvedValue({ ok: true, presets: [] }),
  },
}));

const defaultBridgeContext = {
  bridgeName: "test-bridge",
  bridgeId: "bridge-1",
  pairingCode: null,
  pairingExpiresAt: null,
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
};

describe("command-router", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    const { getBridgeContext } = require("./bridge-context.js");
    getBridgeContext.mockReturnValue(defaultBridgeContext);
  });

  describe("handleCommand", () => {
    it("get_status returns running status", async () => {
      const result = await commandRouter.handleCommand("get_status", {});
      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({
        running: true,
        version: "0.1.0",
        bridgeName: "test-bridge",
      });
    });

    it("get_status exposes platform and outputCapabilities", async () => {
      const result = await commandRouter.handleCommand("get_status", {});
      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({
        platform: process.platform,
        outputCapabilities: {
          decklink: process.platform === "darwin",
        },
      });
    });

    it("get_status advertises the mode_activation capability", async () => {
      const result = await commandRouter.handleCommand("get_status", {});
      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({
        capabilities: expect.objectContaining({ mode_activation: true }),
      });
    });

    it("get_status advertises the meeting capability block", async () => {
      const result = await commandRouter.handleCommand("get_status", {});
      expect(result.success).toBe(true);
      // From the encoder probe (H.264 and HEVC hardware), cut to what the
      // recorder of the platform running the test writes.
      const recorderCodecs: Partial<Record<NodeJS.Platform, string[]>> = {
        darwin: ["h264", "hevc"],
        win32: ["h264"],
      };
      const fps = process.platform === "darwin" ? [25, 30, 50, 60] : [25, 30];
      // 4K (ADR-0010 addendum, released 2026-12-09): `uhd` and the 4K
      // portrait capture on an Apple Silicon Mac with at least 16 GB, so
      // they depend on the machine running the test.
      const uhdHost = process.platform === "darwin" && isMeetingUhdHost(currentMeetingHost());
      expect(result.data).toMatchObject({
        capabilities: expect.objectContaining({
          meeting: {
            program_portrait: process.platform === "darwin",
            layer_canvas: true,
            program_formats: {
              max_width: 1920,
              max_height: 1080,
              fps,
              keyer_max_fps: 30,
              // Reported on every platform.
              keyer_max_height: 1080,
              ...(uhdHost ? { uhd: { width: 3840, height: 2160, fps: [25, 30] } } : {}),
            },
            recording_probe: "done",
            recording: {
              codecs: (recorderCodecs[process.platform] ?? []).map((codec) => ({
                codec,
                container: "mp4",
                max_height: 1080,
                max_fps: Math.max(...fps),
              })),
              upload_copy: false,
            },
            // No platform address in this test's bridge context.
            recording_upload: false,
            graphics_format_guard: true,
            engine_stop_guard: true,
            // Camera rotation and the additive camera set are macOS only;
            // the 4K portrait capture has the gate of the 4K program.
            ...(process.platform === "darwin"
              ? {
                  camera_rotation: true,
                  camera_set: "additive",
                  camera_keys: true,
                  camera_opens: true,
                }
              : {}),
            ...(uhdHost ? { camera_uhd_portrait: { fps: [25, 30] } } : {}),
          },
        }),
      });
    });

    it("get_status advertises the recording upload once the bridge has a platform address and a bridge id", async () => {
      const { getBridgeContext } = require("./bridge-context.js");
      getBridgeContext.mockReturnValue({
        ...defaultBridgeContext,
        bridgeId: "11111111-1111-4111-8111-111111111111",
        platformApiUrl: "https://app.example",
        platformApiUrlGuarded: true,
      });
      const result = await commandRouter.handleCommand("get_status", {});
      expect(result.data).toMatchObject({
        capabilities: expect.objectContaining({
          meeting: expect.objectContaining({
            recording_upload: true,
            recording: expect.objectContaining({ upload_copy: false }),
          }),
        }),
      });
    });

    it("get_status still answers, with the probe reported as pending and no recording block, when the encoder probe throws", async () => {
      // Own manager state: the shared one has already cached a probe result.
      await jest.isolateModulesAsync(async () => {
        mockRunMeetingRecordingProbe.mockRejectedValueOnce(new Error("EACCES"));
        const { commandRouter: isolatedRouter } = await import(
          "./command-router.js"
        );

        const result = await isolatedRouter.handleCommand("get_status", {});

        expect(result.success).toBe(true);
        const { meeting } = (
          result.data as { capabilities: { meeting: Record<string, unknown> } }
        ).capabilities;
        expect(meeting).toMatchObject({ layer_canvas: true });
        if (process.platform === "darwin" || process.platform === "win32") {
          // A launch failure is transient: the next get_status retries it.
          expect(meeting.recording_probe).toBe("pending");
          expect(meeting).not.toHaveProperty("recording");
        }
      });
    });

    it("get_status reports a probe that failed for good as failed, without the recording block", async () => {
      await jest.isolateModulesAsync(async () => {
        mockRunMeetingRecordingProbe.mockResolvedValueOnce({
          ok: false,
          reason: "enumeration_failed",
        });
        const { commandRouter: isolatedRouter } = await import(
          "./command-router.js"
        );

        const result = await isolatedRouter.handleCommand("get_status", {});

        const { meeting } = (
          result.data as { capabilities: { meeting: Record<string, unknown> } }
        ).capabilities;
        if (process.platform === "darwin" || process.platform === "win32") {
          expect(meeting.recording_probe).toBe("failed");
          expect(meeting).not.toHaveProperty("recording");
        }
      });
    });

    it("get_status reads the bridge state only after the encoder probe, so a slow probe does not age the reply", async () => {
      await jest.isolateModulesAsync(async () => {
        let finishProbe!: () => void;
        mockRunMeetingRecordingProbe.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishProbe = () =>
                resolve({ ok: true, probe: { backend: "none", encoders: [] } });
            }),
        );
        const { commandRouter: isolatedRouter } = await import(
          "./command-router.js"
        );
        const { engineAdapter } = await import("./engine-adapter.js");
        const getState = jest.mocked(engineAdapter.getState);
        getState.mockClear();

        const pending = isolatedRouter.handleCommand("get_status", {});
        await new Promise((resolve) => setImmediate(resolve));
        expect(getState).not.toHaveBeenCalled();

        finishProbe();
        expect((await pending).success).toBe(true);
        expect(getState).toHaveBeenCalledTimes(1);
      });
    });

    it("get_status advertises the connection state model", async () => {
      const result = await commandRouter.handleCommand("get_status", {});

      expect(result.data).toMatchObject({
        capabilities: expect.objectContaining({
          connections: {
            state_model: 1,
            connects_on_start: [
              "engine",
              "graphics_output",
              "program_source",
              "meeting_camera",
              "virtual_camera",
              "companion",
            ],
          },
        }),
      });
    });

    it("get_status advertises the Companion commands", async () => {
      const result = await commandRouter.handleCommand("get_status", {});

      expect(result.data).toMatchObject({
        capabilities: expect.objectContaining({ companion: { version: 1 } }),
      });
    });

    it("get_status carries the connection list as it is in memory", async () => {
      const connections = [{ id: "engine", kind: "engine", desired: true, phase: "waiting" }];
      mockConnectionsGetStatus.mockReturnValueOnce({ connections, at: 7 });

      const result = await commandRouter.handleCommand("get_status", {});

      expect(result.data).toMatchObject({
        connections_status: { connections, at: 7 },
      });
      expect(mockConnectionsLoadStatus).not.toHaveBeenCalled();
    });

    it("connections_get returns the connection list after it was loaded", async () => {
      const status = {
        connections: [{ id: "engine", kind: "engine", desired: false, phase: "off" }],
        at: 42,
      };
      mockConnectionsLoadStatus.mockResolvedValue(status);

      const result = await commandRouter.handleCommand("connections_get", {});

      expect(result).toEqual({ success: true, data: status });
    });

    it("connections_get rejects a payload", async () => {
      const result = await commandRouter.handleCommand("connections_get", { id: "engine" });

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid payload for connections_get");
    });

    it("connection_set_desired turns a connection on or off and returns its state", async () => {
      const connection = { id: "engine", kind: "engine", desired: true, phase: "connecting" };
      mockConnectionsSetDesired.mockResolvedValue(connection);

      const result = await commandRouter.handleCommand("connection_set_desired", {
        id: "engine",
        desired: true,
      });

      expect(mockConnectionsSetDesired).toHaveBeenCalledWith("engine", true);
      expect(result).toEqual({ success: true, data: { connection } });
    });

    it("connection_set_desired returns the registry's error code", async () => {
      mockConnectionsSetDesired.mockRejectedValue(
        Object.assign(new Error("No engine is set up on this bridge"), {
          code: "connection_not_configured",
        }),
      );

      const result = await commandRouter.handleCommand("connection_set_desired", {
        id: "engine",
        desired: true,
      });

      expect(result).toMatchObject({
        success: false,
        error: "No engine is set up on this bridge",
        errorCode: "connection_not_configured",
      });
    });

    it("connection_set_desired rejects a target or an unknown key", async () => {
      const result = await commandRouter.handleCommand("connection_set_desired", {
        id: "engine",
        desired: true,
        ip: "10.0.0.1",
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid payload for connection_set_desired");
      expect(mockConnectionsSetDesired).not.toHaveBeenCalled();
    });

    it("mode_activate dispatches a valid mode to the mode activation service", async () => {
      mockModeActivate.mockClear();
      const result = await commandRouter.handleCommand("mode_activate", {
        mode: "studio",
      });

      expect(mockModeActivate).toHaveBeenCalledWith("studio");
      expect(result).toEqual({
        success: true,
        data: {
          mode: "studio",
          restored: ["engine_autoconnect", "graphics_output"],
        },
      });
    });

    it("mode_activate returns an empty restore list for meeting", async () => {
      mockModeActivate.mockClear();
      const result = await commandRouter.handleCommand("mode_activate", {
        mode: "meeting",
      });

      expect(mockModeActivate).toHaveBeenCalledWith("meeting");
      expect(result).toEqual({
        success: true,
        data: { mode: "meeting", restored: [] },
      });
    });

    it("mode_activate rejects an unknown mode with a validation error", async () => {
      mockModeActivate.mockClear();
      const result = await commandRouter.handleCommand("mode_activate", {
        mode: "broadcast",
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid payload for mode_activate");
      expect(mockModeActivate).not.toHaveBeenCalled();
    });

    it("mode_activate rejects a payload without mode or with unknown keys", async () => {
      mockModeActivate.mockClear();
      const missing = await commandRouter.handleCommand("mode_activate", {});
      const extra = await commandRouter.handleCommand("mode_activate", {
        mode: "studio",
        force: true,
      });

      expect(missing.success).toBe(false);
      expect(extra.success).toBe(false);
      expect(mockModeActivate).not.toHaveBeenCalled();
    });

    it("list_outputs without refresh returns cached outputs without detection", async () => {
      const { deviceCache } = require("./device-cache.js");
      deviceCache.getCachedDevices.mockReturnValue([]);

      const result = await commandRouter.handleCommand("list_outputs", {});
      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({ output1: [], output2: [] });
      expect(deviceCache.getCachedDevices).toHaveBeenCalledWith([
        "display",
        "decklink",
      ]);
      expect(deviceCache.getDevices).not.toHaveBeenCalled();
    });

    it("list_outputs with refresh forces output module detection", async () => {
      const { deviceCache } = require("./device-cache.js");
      deviceCache.getDevices.mockResolvedValue([]);

      await commandRouter.handleCommand("list_outputs", { refresh: true });
      expect(deviceCache.getDevices).toHaveBeenCalledWith(true, [
        "display",
        "decklink",
      ]);
      expect(deviceCache.getCachedDevices).not.toHaveBeenCalled();
    });

    it("list_outputs includes diagnostics", async () => {
      const result = await commandRouter.handleCommand("list_outputs", {});
      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({
        diagnostics: {
          platform: "darwin",
          decklink: { state: "ok" },
        },
      });
    });

    it("list_outputs marks the active output ports as owned and available", async () => {
      const { deviceCache } = require("./device-cache.js");
      const { graphicsManager } = require("./graphics/graphics-manager.js");
      graphicsManager.getStatus.mockReturnValue({
        outputConfig: {
          targets: { output1Id: "port-fill", output2Id: "port-key" },
        },
      });
      deviceCache.getCachedDevices.mockReturnValue([
        {
          id: "deck-1",
          displayName: "DeckLink",
          type: "decklink",
          ports: [
            {
              id: "port-fill",
              displayName: "SDI Fill",
              type: "sdi",
              role: "fill",
              direction: "output",
              status: { available: false },
              capabilities: { formats: [], modes: [] },
            },
            {
              id: "port-key",
              displayName: "SDI Key",
              type: "sdi",
              role: "key",
              direction: "output",
              status: { available: false },
              capabilities: { formats: [], modes: [] },
            },
          ],
          status: { present: true, inUse: true, ready: false, lastSeen: Date.now() },
        },
      ]);

      const result = await commandRouter.handleCommand("list_outputs", {});

      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({
        output1: [{ id: "port-fill", available: true, ownedByBridge: true }],
        output2: [{ id: "port-key", available: true, ownedByBridge: true }],
      });
    });

    it("returns error for unknown command", async () => {
      const result = await commandRouter.handleCommand(
        "unknown_command" as "get_status",
        {},
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain("Unknown command");
    });

    // The Conference service is gone. An older web app, or a Stream Deck
    // mapping stored before the removal, can still name its commands.
    it.each([
      "conference_display_start",
      "conference_display_stop",
      "conference_display_status",
      "conference_director_configure",
      "conference_director_start",
      "conference_director_stop",
      "conference_director_status",
      "conference_director_inject",
    ])("answers the removed %s as an unknown command", async (command) => {
      const result = await commandRouter.handleCommand(
        command as RelayCommand,
        {},
      );
      expect(result).toEqual({
        success: false,
        error: `Unknown command: ${command}`,
      });
    });

    it("engine_get_status returns state with connectedSince and lastError", async () => {
      const { engineAdapter } = require("./engine-adapter.js");
      engineAdapter.getState.mockReturnValue({
        status: "connected",
        type: "atem",
        macros: [],
      });
      engineAdapter.getConnectedSince.mockReturnValue(1234567890);
      engineAdapter.getLastError.mockReturnValue(null);

      const result = await commandRouter.handleCommand("engine_get_status", {});
      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({
        state: expect.objectContaining({
          status: "connected",
          type: "atem",
          connectedSince: 1234567890,
        }),
      });
    });

    it("engine_get_status returns the connection counters next to the state", async () => {
      const { engineAdapter } = require("./engine-adapter.js");
      const stats = {
        since: 1,
        connects: 2,
        drops: 1,
        recoveries: 1,
        failedAttempts: 3,
        lastConnectedAt: 5,
        lastDropAt: 3,
        downSince: null,
        lastRecoveryMs: 2,
        longestRecoveryMs: 2,
        lastError: null,
      };
      engineAdapter.getConnectionStats.mockReturnValue(stats);

      const result = await commandRouter.handleCommand("engine_get_status", {});

      expect(result.data).toMatchObject({ stats });
    });

    it("engine_get_macros returns error when not connected", async () => {
      const { engineAdapter } = require("./engine-adapter.js");
      engineAdapter.getStatus.mockReturnValue("disconnected");
      engineAdapter.getMacros.mockReturnValue([]);

      const result = await commandRouter.handleCommand("engine_get_macros", {});
      expect(result.success).toBe(false);
      expect(result.error).toContain("Engine not connected");
      expect(result.data).toMatchObject({ macros: [] });
    });

    it("engine_get_macros returns macros when connected", async () => {
      const { engineAdapter } = require("./engine-adapter.js");
      engineAdapter.getStatus.mockReturnValue("connected");
      engineAdapter.getMacros.mockReturnValue([
        { id: 1, name: "Macro 1", status: "idle" },
      ]);

      const result = await commandRouter.handleCommand("engine_get_macros", {});
      expect(result.success).toBe(true);
      expect(result.data).toEqual({
        macros: [{ id: 1, name: "Macro 1", status: "idle" }],
      });
    });

    it("engine_connect returns state after connect", async () => {
      const { engineAdapter } = require("./engine-adapter.js");
      engineAdapter.getState.mockReturnValue({
        status: "connected",
        type: "atem",
        macros: [],
      });

      const result = await commandRouter.handleCommand("engine_connect", {
        type: "atem",
        ip: "192.168.1.10",
        port: 9910,
      });
      expect(result.success).toBe(true);
      expect(engineAdapter.connect).toHaveBeenCalledWith({
        type: "atem",
        transport: "network",
        ip: "192.168.1.10",
        port: 9910,
      });
    });

    it("engine_connect does not persist when the connect fails", async () => {
      const { engineAdapter } = require("./engine-adapter.js");
      mockEngineConnectionSave.mockClear();
      engineAdapter.connect.mockRejectedValueOnce(new Error("no switcher"));

      const result = await commandRouter.handleCommand("engine_connect", {
        type: "atem",
        transport: "usb",
      });
      expect(result.success).toBe(false);
      expect(mockEngineConnectionSave).not.toHaveBeenCalled();
    });

    it("engine_connect accepts usb transport without ip/port", async () => {
      const { engineAdapter } = require("./engine-adapter.js");
      engineAdapter.getState.mockReturnValue({
        status: "connected",
        type: "atem",
        transport: "usb",
        macros: [],
      });

      const result = await commandRouter.handleCommand("engine_connect", {
        type: "atem",
        transport: "usb",
      });
      expect(result.success).toBe(true);
      expect(engineAdapter.connect).toHaveBeenCalledWith({
        type: "atem",
        transport: "usb",
        ip: "",
        port: 0,
      });
    });

    it("engine_disconnect returns state after disconnect", async () => {
      const result = await commandRouter.handleCommand("engine_disconnect", {});
      expect(result.success).toBe(true);
      expect(
        require("./engine-adapter.js").engineAdapter.disconnect,
      ).toHaveBeenCalled();
    });

    it("engine_run_macro returns macroId and state", async () => {
      const { engineAdapter } = require("./engine-adapter.js");
      engineAdapter.getState.mockReturnValue({
        status: "connected",
        type: "atem",
        macros: [],
      });

      const result = await commandRouter.handleCommand("engine_run_macro", {
        macroId: 5,
      });
      expect(result.success).toBe(true);
      expect(engineAdapter.runMacro).toHaveBeenCalledWith(5);
      expect(result.data).toMatchObject({ macroId: 5 });
    });

    it("engine_stop_macro returns macroId and state", async () => {
      const result = await commandRouter.handleCommand("engine_stop_macro", {
        macroId: 3,
      });
      expect(result.success).toBe(true);
      expect(
        require("./engine-adapter.js").engineAdapter.stopMacro,
      ).toHaveBeenCalledWith(3);
    });

    it("engine_vmix_run_action returns action result and state", async () => {
      const { engineAdapter } = require("./engine-adapter.js");
      engineAdapter.getState.mockReturnValue({
        status: "connected",
        type: "vmix",
        macros: [],
      });
      engineAdapter.runVmixAction.mockResolvedValue({
        actionType: "script_start",
        scriptName: "Broadify_Button_1",
        executedFunction: "ScriptStart",
      });

      const result = await commandRouter.handleCommand(
        "engine_vmix_run_action",
        {
          actionType: "script_start",
          scriptName: "Broadify_Button_1",
        },
      );

      expect(result.success).toBe(true);
      expect(engineAdapter.runVmixAction).toHaveBeenCalledWith({
        actionType: "script_start",
        scriptName: "Broadify_Button_1",
      });
      expect(result.data).toMatchObject({
        actionType: "script_start",
        scriptName: "Broadify_Button_1",
        executedFunction: "ScriptStart",
      });
    });

    it("engine_vmix_ensure_browser_input reuses bridge browser-input metadata", async () => {
      const { engineAdapter } = require("./engine-adapter.js");
      const { graphicsManager } = require("./graphics/graphics-manager.js");
      graphicsManager.getStatus.mockReturnValue({
        outputConfig: {
          version: 1,
          outputKey: "browser_input",
          targets: {},
          format: { width: 1920, height: 1080, fps: 50 },
        },
        browserInput: {
          mode: "browser_input",
          ready: true,
          stateStatus: "ready",
          stateValid: true,
          browserInputUrl: "http://127.0.0.1:8787/graphics/browser-input",
          browserInputWsUrl: "ws://127.0.0.1:8787/graphics/browser-input/ws",
          recommendedInputName: "Broadify Browser Input",
          transport: "websocket",
          browserClientCount: 0,
          lastBrowserClientSeenAt: null,
          stateVersion: 3,
          format: { width: 1920, height: 1080, fps: 50 },
          lastError: null,
        },
        activePreset: null,
        activePresets: [],
      });
      engineAdapter.ensureVmixBrowserInput.mockResolvedValue({
        action: "created",
        inputNumber: 7,
        inputKey: "c7f",
        inputName: "Broadify Browser Input",
        browserInputUrl: "http://127.0.0.1:8787/graphics/browser-input",
      });

      const result = await commandRouter.handleCommand(
        "engine_vmix_ensure_browser_input",
        {},
      );

      expect(result.success).toBe(true);
      expect(graphicsManager.initialize).toHaveBeenCalled();
      expect(engineAdapter.ensureVmixBrowserInput).toHaveBeenCalledWith({
        url: "http://127.0.0.1:8787/graphics/browser-input",
        inputName: "Broadify Browser Input",
      });
      expect(result.data).toMatchObject({
        action: "created",
        inputNumber: 7,
      });
    });

    it("engine_vmix_ensure_browser_input returns a validation error when browser_input mode is not active", async () => {
      const { graphicsManager } = require("./graphics/graphics-manager.js");
      graphicsManager.getStatus.mockReturnValue({
        outputConfig: {
          version: 1,
          outputKey: "video_sdi",
          targets: { output1Id: "o1" },
          format: { width: 1920, height: 1080, fps: 50 },
        },
        browserInput: null,
        activePreset: null,
        activePresets: [],
      });

      const result = await commandRouter.handleCommand(
        "engine_vmix_ensure_browser_input",
        {},
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("browser_input is not configured");
    });

    it("graphics_configure_outputs returns error when payload missing", async () => {
      const result = await commandRouter.handleCommand(
        "graphics_configure_outputs",
        undefined,
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain("Missing payload");
    });

    it("graphics_configure_outputs succeeds with payload", async () => {
      const { graphicsManager } = require("./graphics/graphics-manager.js");
      const result = await commandRouter.handleCommand(
        "graphics_configure_outputs",
        { version: 1, outputKey: "video_hdmi", targets: {}, format: {} },
      );
      expect(result.success).toBe(true);
      expect(graphicsManager.configureOutputs).toHaveBeenCalled();
    });

    it("graphics_configure_outputs accepts browser_input without hardware targets", async () => {
      const { graphicsManager } = require("./graphics/graphics-manager.js");
      const payload = {
        version: 1,
        outputKey: "browser_input",
        targets: {},
        format: { width: 1920, height: 1080, fps: 50 },
      };

      const result = await commandRouter.handleCommand(
        "graphics_configure_outputs",
        payload,
      );

      expect(result.success).toBe(true);
      expect(graphicsManager.configureOutputs).toHaveBeenCalledWith(payload);
    });

    it("graphics_test_pattern succeeds without payload", async () => {
      const { graphicsManager } = require("./graphics/graphics-manager.js");
      const result = await commandRouter.handleCommand("graphics_test_pattern");
      expect(result.success).toBe(true);
      expect(graphicsManager.sendTestPattern).toHaveBeenCalled();
    });

    it("graphics_list returns graphics status", async () => {
      const { graphicsManager } = require("./graphics/graphics-manager.js");
      graphicsManager.getStatus.mockReturnValue({
        outputConfig: null,
        browserInput: null,
        activePreset: null,
        activePresets: [],
      });

      const result = await commandRouter.handleCommand("graphics_list");
      expect(result.success).toBe(true);
      expect(graphicsManager.initialize).toHaveBeenCalled();
      expect(result.data).toMatchObject({ outputConfig: null });
    });

    it("graphics_list returns browser_input metadata inside the existing graphics status payload", async () => {
      const { graphicsManager } = require("./graphics/graphics-manager.js");
      graphicsManager.getStatus.mockReturnValue({
        outputConfig: {
          version: 1,
          outputKey: "browser_input",
          targets: {},
          format: { width: 1920, height: 1080, fps: 50 },
        },
        browserInput: {
          mode: "browser_input",
          ready: true,
          stateStatus: "ready",
          stateValid: true,
          browserInputUrl: "http://127.0.0.1:8787/graphics/browser-input",
          browserInputWsUrl: "ws://127.0.0.1:8787/graphics/browser-input/ws",
          recommendedInputName: "Broadify Graphics",
          transport: "websocket",
          browserClientCount: 1,
          lastBrowserClientSeenAt: 1712345678,
          stateVersion: 4,
          format: { width: 1920, height: 1080, fps: 50 },
          lastError: null,
        },
        activePreset: null,
        activePresets: [],
      });

      const result = await commandRouter.handleCommand("graphics_list");

      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({
        outputConfig: {
          outputKey: "browser_input",
        },
        browserInput: {
          browserInputUrl: "http://127.0.0.1:8787/graphics/browser-input",
          transport: "websocket",
          stateVersion: 4,
        },
      });
    });

    it("bridge_pair_validate returns error when pairing not enabled", async () => {
      const { getBridgeContext } = require("./bridge-context.js");
      getBridgeContext.mockReturnValue({
        pairingCode: null,
        pairingExpiresAt: null,
        bridgeId: null,
        bridgeName: null,
        logger: {
          debug: () => {},
          info: () => {},
          warn: () => {},
          error: () => {},
        },
      });

      const result = await commandRouter.handleCommand("bridge_pair_validate", {
        pairingCode: "ABCD",
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain("Pairing is not enabled");
    });

    it("bridge_pair_validate returns error for invalid pairing code", async () => {
      const { getBridgeContext } = require("./bridge-context.js");
      getBridgeContext.mockReturnValue({
        pairingCode: "CORRECT",
        pairingExpiresAt: Date.now() + 3600000,
        bridgeId: "bridge-1",
        bridgeName: "test",
        logger: {
          debug: () => {},
          info: () => {},
          warn: () => {},
          error: () => {},
        },
      });

      const result = await commandRouter.handleCommand("bridge_pair_validate", {
        pairingCode: "WRONG",
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid pairing code");
    });

    it("bridge_pair_validate returns error when pairing code expired", async () => {
      const { getBridgeContext } = require("./bridge-context.js");
      getBridgeContext.mockReturnValue({
        pairingCode: "CORRECT",
        pairingExpiresAt: Date.now() - 1000,
        bridgeId: "bridge-1",
        bridgeName: "test",
        logger: {
          debug: () => {},
          info: () => {},
          warn: () => {},
          error: () => {},
        },
      });

      const result = await commandRouter.handleCommand("bridge_pair_validate", {
        pairingCode: "CORRECT",
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain("Pairing code has expired");
    });

    it("bridge_pair_validate succeeds with valid pairing code", async () => {
      const { getBridgeContext } = require("./bridge-context.js");
      getBridgeContext.mockReturnValue({
        pairingCode: "CORRECT",
        pairingExpiresAt: Date.now() + 3600000,
        bridgeId: "bridge-1",
        bridgeName: "test",
        logger: {
          debug: () => {},
          info: () => {},
          warn: () => {},
          error: () => {},
        },
      });

      const result = await commandRouter.handleCommand("bridge_pair_validate", {
        pairingCode: "CORRECT",
      });
      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({
        bridgeId: "bridge-1",
        bridgeName: "test",
        version: "0.1.0",
        relayEnrollment: "mock-key",
      });
    });

    it("list_outputs triggers logger.debug when refresh requested", async () => {
      const { getBridgeContext } = require("./bridge-context.js");
      const mockDebug = jest.fn();
      getBridgeContext.mockReturnValue({
        ...defaultBridgeContext,
        logger: { ...defaultBridgeContext.logger, debug: mockDebug },
      });

      await commandRouter.handleCommand("list_outputs", { refresh: true });
      expect(mockDebug).toHaveBeenCalledWith(
        "[CommandRouter] list_outputs refresh requested",
      );
    });

    it("graphics_send returns error when payload missing", async () => {
      const result = await commandRouter.handleCommand("graphics_send");
      expect(result.success).toBe(false);
      expect(result.error).toContain("Missing payload for graphics_send");
    });

    it("graphics_send succeeds with payload", async () => {
      const { graphicsManager } = require("./graphics/graphics-manager.js");
      const {
        meetingBackGraphicsManager,
        meetingFrontGraphicsManager,
      } = require("./meeting/meeting-graphics-manager.js");

      const result = await commandRouter.handleCommand("graphics_send", {
        layerId: "l1",
        category: "lower-thirds",
        bundle: { html: "<div/>", manifest: {} },
      });
      expect(result.success).toBe(true);
      expect(graphicsManager.sendLayer).toHaveBeenCalledWith(
        expect.objectContaining({ layerId: "l1" }),
      );
      expect(meetingBackGraphicsManager.sendLayer).not.toHaveBeenCalled();
      expect(meetingFrontGraphicsManager.sendLayer).not.toHaveBeenCalled();
    });

    it("routes meeting content graphics_send payloads to the back meeting graphics manager", async () => {
      const { graphicsManager } = require("./graphics/graphics-manager.js");
      const {
        meetingBackGraphicsManager,
        meetingFrontGraphicsManager,
      } = require("./meeting/meeting-graphics-manager.js");
      const payload = {
        layerId: "meeting-content-template",
        category: "overlays",
        bundle: { html: "<div/>", manifest: {} },
      };

      const result = await commandRouter.handleCommand(
        "graphics_send",
        payload,
      );

      expect(result.success).toBe(true);
      expect(meetingBackGraphicsManager.sendLayer).toHaveBeenCalledWith(payload);
      expect(meetingFrontGraphicsManager.sendLayer).not.toHaveBeenCalled();
      expect(graphicsManager.sendLayer).not.toHaveBeenCalled();
    });

    it("routes meeting lower-third graphics_send payloads to the front meeting graphics manager", async () => {
      const { graphicsManager } = require("./graphics/graphics-manager.js");
      const {
        meetingBackGraphicsManager,
        meetingFrontGraphicsManager,
      } = require("./meeting/meeting-graphics-manager.js");
      const payload = {
        layerId: "meeting-lower-third-template",
        category: "lower-thirds",
        bundle: { html: "<div/>", manifest: {} },
      };

      const result = await commandRouter.handleCommand(
        "graphics_send",
        payload,
      );

      expect(result.success).toBe(true);
      expect(meetingFrontGraphicsManager.sendLayer).toHaveBeenCalledWith(payload);
      expect(meetingBackGraphicsManager.sendLayer).not.toHaveBeenCalled();
      expect(graphicsManager.sendLayer).not.toHaveBeenCalled();
    });

    describe("graphics_send format guard (rejectFormatMismatch)", () => {
      const { meetingHelperManager } = require("./meeting/meeting-helper-manager.js");
      const LANDSCAPE_50 = { width: 1920, height: 1080, fps: 50 };
      const portraitLowerThird = (extra: Record<string, unknown> = {}) => ({
        layerId: "meeting-lower-third-template",
        category: "lower-thirds",
        bundle: {
          html: "<div/>",
          manifest: { render: { width: 1080, height: 1920, fps: 50 } },
        },
        ...extra,
      });
      let getProgramFormat: jest.SpyInstance;

      beforeEach(() => {
        getProgramFormat = jest
          .spyOn(meetingHelperManager, "getProgramFormat")
          .mockReturnValue(LANDSCAPE_50);
      });

      afterEach(() => {
        getProgramFormat.mockRestore();
      });

      it("refuses a meeting layer laid out for another program format", async () => {
        const {
          meetingBackGraphicsManager,
          meetingFrontGraphicsManager,
          rememberMeetingGraphicsPlane,
        } = require("./meeting/meeting-graphics-manager.js");
        const warn = jest.fn();
        const { getBridgeContext } = require("./bridge-context.js");
        getBridgeContext.mockReturnValue({
          ...defaultBridgeContext,
          logger: { ...defaultBridgeContext.logger, warn },
        });

        const result = await commandRouter.handleCommand(
          "graphics_send",
          portraitLowerThird({ rejectFormatMismatch: true }),
        );

        expect(result).toEqual({
          success: false,
          error:
            "The graphic was laid out for 1080x1920, the meeting program runs at 1920x1080.",
          errorCode: "graphics_program_format_mismatch",
          data: {
            expected: { width: 1920, height: 1080, fps: 50 },
            got: { width: 1080, height: 1920, fps: 50 },
            plane: "front",
          },
        });
        expect(meetingFrontGraphicsManager.sendLayer).not.toHaveBeenCalled();
        expect(meetingBackGraphicsManager.sendLayer).not.toHaveBeenCalled();
        expect(rememberMeetingGraphicsPlane).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining("Meeting layer refused"),
        );
        expect(warn.mock.calls[0][0]).not.toContain("<div/>");
      });

      it("draws the same layer without the flag (older web app)", async () => {
        const { meetingFrontGraphicsManager } = require("./meeting/meeting-graphics-manager.js");

        const result = await commandRouter.handleCommand(
          "graphics_send",
          portraitLowerThird(),
        );

        expect(result.success).toBe(true);
        expect(meetingFrontGraphicsManager.sendLayer).toHaveBeenCalled();
      });

      it("draws a layer that differs from the program only in frame rate", async () => {
        const { meetingFrontGraphicsManager } = require("./meeting/meeting-graphics-manager.js");

        const result = await commandRouter.handleCommand("graphics_send", {
          ...portraitLowerThird({ rejectFormatMismatch: true }),
          bundle: {
            html: "<div/>",
            manifest: { render: { width: 1920, height: 1080, fps: 60 } },
          },
        });

        expect(result.success).toBe(true);
        expect(meetingFrontGraphicsManager.sendLayer).toHaveBeenCalled();
      });

      it("refuses a stale layer while the engine of a format switch is starting", async () => {
        const { meetingFrontGraphicsManager } = require("./meeting/meeting-graphics-manager.js");
        getProgramFormat.mockReturnValue(null);
        const getPendingStart = jest
          .spyOn(meetingHelperManager, "getPendingStart")
          .mockReturnValue({ format: LANDSCAPE_50, settled: new Promise(() => {}) });
        try {
          const result = await commandRouter.handleCommand(
            "graphics_send",
            portraitLowerThird({ rejectFormatMismatch: true }),
          );

          expect(result).toMatchObject({
            success: false,
            errorCode: "graphics_program_format_mismatch",
            data: { expected: LANDSCAPE_50, plane: "front" },
          });
          expect(meetingFrontGraphicsManager.sendLayer).not.toHaveBeenCalled();
        } finally {
          getPendingStart.mockRestore();
        }
      });

      it("draws the layer while the engine is not running", async () => {
        const { meetingFrontGraphicsManager } = require("./meeting/meeting-graphics-manager.js");
        getProgramFormat.mockReturnValue(null);

        const result = await commandRouter.handleCommand(
          "graphics_send",
          portraitLowerThird({ rejectFormatMismatch: true }),
        );

        expect(result.success).toBe(true);
        expect(meetingFrontGraphicsManager.sendLayer).toHaveBeenCalled();
      });

      it("never refuses a studio layer", async () => {
        const { graphicsManager } = require("./graphics/graphics-manager.js");

        const result = await commandRouter.handleCommand("graphics_send", {
          ...portraitLowerThird({ rejectFormatMismatch: true }),
          layerId: "studio-lower-third",
        });

        expect(result.success).toBe(true);
        expect(graphicsManager.sendLayer).toHaveBeenCalled();
      });
    });

    it("graphics_update_values returns error when payload missing", async () => {
      const result = await commandRouter.handleCommand(
        "graphics_update_values",
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain(
        "Missing payload for graphics_update_values",
      );
    });

    it("graphics_update_layout returns error when payload missing", async () => {
      const result = await commandRouter.handleCommand(
        "graphics_update_layout",
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain(
        "Missing payload for graphics_update_layout",
      );
    });

    it("graphics_remove returns error when payload missing", async () => {
      const result = await commandRouter.handleCommand("graphics_remove");
      expect(result.success).toBe(false);
      expect(result.error).toContain("Missing payload for graphics_remove");
    });

    it("graphics_remove_preset returns error when payload missing", async () => {
      const result = await commandRouter.handleCommand(
        "graphics_remove_preset",
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain(
        "Missing payload for graphics_remove_preset",
      );
    });

    it("graphics_update_values succeeds with payload", async () => {
      const result = await commandRouter.handleCommand(
        "graphics_update_values",
        {
          layerId: "l1",
          values: {},
        },
      );
      expect(result.success).toBe(true);
    });

    it("routes meeting graphics updates and removes to the meeting graphics manager", async () => {
      const { graphicsManager } = require("./graphics/graphics-manager.js");
      const {
        meetingBackGraphicsManager,
      } = require("./meeting/meeting-graphics-manager.js");

      await commandRouter.handleCommand("graphics_update_values", {
        layerId: "meeting-content-template",
        values: {},
      });
      await commandRouter.handleCommand("graphics_update_layout", {
        layerId: "meeting-content-template",
        layout: { x: 0, y: 0, scale: 1 },
      });
      await commandRouter.handleCommand("graphics_remove", {
        layerId: "meeting-content-template",
      });

      expect(meetingBackGraphicsManager.updateValues).toHaveBeenCalledWith(
        expect.objectContaining({ layerId: "meeting-content-template" }),
      );
      expect(meetingBackGraphicsManager.updateLayout).toHaveBeenCalledWith(
        expect.objectContaining({ layerId: "meeting-content-template" }),
      );
      expect(meetingBackGraphicsManager.removeLayer).toHaveBeenCalledWith(
        expect.objectContaining({ layerId: "meeting-content-template" }),
      );
      expect(graphicsManager.updateValues).not.toHaveBeenCalled();
      expect(graphicsManager.updateLayout).not.toHaveBeenCalled();
      expect(graphicsManager.removeLayer).not.toHaveBeenCalled();
    });

    it("graphics_update_layout succeeds with payload", async () => {
      const result = await commandRouter.handleCommand(
        "graphics_update_layout",
        {
          layerId: "l1",
          layout: { x: 0, y: 0, scale: 1 },
        },
      );
      expect(result.success).toBe(true);
    });

    it("graphics_remove succeeds with payload", async () => {
      const result = await commandRouter.handleCommand("graphics_remove", {
        layerId: "l1",
      });
      expect(result.success).toBe(true);
    });

    it("graphics_remove_preset succeeds with payload", async () => {
      const result = await commandRouter.handleCommand(
        "graphics_remove_preset",
        {
          presetId: "p1",
        },
      );
      expect(result.success).toBe(true);
    });

    it("canon_xc_list_devices returns persisted Canon devices", async () => {
      const { canonXCService } = require("./canon-xc/canon-xc-service.js");
      canonXCService.listDevices.mockResolvedValue({
        devices: [{ deviceId: "canon-1", name: "Canon 1" }],
      });

      const result = await commandRouter.handleCommand(
        "canon_xc_list_devices",
        {},
      );

      expect(result.success).toBe(true);
      expect(result.data).toEqual({
        devices: [{ deviceId: "canon-1", name: "Canon 1" }],
      });
      expect(canonXCService.listDevices).toHaveBeenCalledWith();
    });

    it("canon_xc_save_device validates and persists camera input", async () => {
      const { canonXCService } = require("./canon-xc/canon-xc-service.js");

      const result = await commandRouter.handleCommand(
        "canon_xc_save_device",
        {
          name: "Stage Canon",
          host: "192.168.0.100",
          port: 80,
          protocol: "http",
          type: "camera",
          username: "operator",
          password: "secret",
          cameraNo: null,
          enabled: true,
        },
      );

      expect(result.success).toBe(true);
      expect(canonXCService.saveDevice).toHaveBeenCalledWith({
        name: "Stage Canon",
        host: "192.168.0.100",
        port: 80,
        protocol: "http",
        type: "camera",
        username: "operator",
        password: "secret",
        cameraNo: null,
        enabled: true,
      });
    });

    it("canon_xc_test_connection validates without persisting camera input", async () => {
      const { canonXCService } = require("./canon-xc/canon-xc-service.js");

      const result = await commandRouter.handleCommand(
        "canon_xc_test_connection",
        {
          name: "Stage Canon",
          host: "192.168.0.100",
          port: 80,
          protocol: "http",
          type: "camera",
          username: "operator",
          password: "secret",
          enabled: true,
        },
      );

      expect(result.success).toBe(true);
      expect(canonXCService.testConnection).toHaveBeenCalledWith({
        name: "Stage Canon",
        host: "192.168.0.100",
        port: 80,
        protocol: "http",
        type: "camera",
        username: "operator",
        password: "secret",
        enabled: true,
      });
      expect(canonXCService.saveDevice).not.toHaveBeenCalled();
    });

    it("canon_xc_delete_device validates the device id", async () => {
      const { canonXCService } = require("./canon-xc/canon-xc-service.js");

      const result = await commandRouter.handleCommand(
        "canon_xc_delete_device",
        { deviceId: "canon-1" },
      );

      expect(result.success).toBe(true);
      expect(canonXCService.deleteDevice).toHaveBeenCalledWith("canon-1");
    });

    it("canon_xc_list_presets validates the device id", async () => {
      const { canonXCService } = require("./canon-xc/canon-xc-service.js");

      const result = await commandRouter.handleCommand(
        "canon_xc_list_presets",
        { deviceId: "canon-1" },
      );

      expect(result.success).toBe(true);
      expect(canonXCService.listPresets).toHaveBeenCalledWith("canon-1");
    });

    it("canon_xc_recall_preset validates preset recall payload", async () => {
      const { canonXCService } = require("./canon-xc/canon-xc-service.js");

      const result = await commandRouter.handleCommand(
        "canon_xc_recall_preset",
        {
          deviceId: "canon-1",
          preset: 3,
          options: { ptzspeed: 30 },
        },
      );

      expect(result.success).toBe(true);
      expect(result.data).toEqual({ ok: true, presets: [] });
      expect(canonXCService.recallPreset).toHaveBeenCalledWith("canon-1", 3, {
        ptzspeed: 30,
      });
    });

    describe("Canon XC failure mapping", () => {
      const canonFailure = {
        ok: false,
        message: "Preset recall failed",
        rawError: "ETIMEDOUT",
        diagnostic: { code: "timeout", hint: "Check the network cable." },
        device: null,
        status: null,
        presets: [],
        result: {},
      };

      const cameraInput = {
        name: "Stage Canon",
        host: "192.168.0.100",
        port: 80,
        protocol: "http",
        type: "camera",
        enabled: true,
      };

      const expectMappedFailure = (result: {
        success: boolean;
        error?: string;
        errorCode?: string;
        data?: unknown;
      }) => {
        expect(result.success).toBe(false);
        expect(result.error).toBe("ETIMEDOUT");
        expect(result.errorCode).toBe("timeout");
        expect((result.data as { ok?: unknown }).ok).toBe(false);
      };

      it("canon_xc_test_connection maps ok:false to success:false", async () => {
        const { canonXCService } = require("./canon-xc/canon-xc-service.js");
        canonXCService.testConnection.mockResolvedValueOnce(canonFailure);

        const result = await commandRouter.handleCommand(
          "canon_xc_test_connection",
          cameraInput,
        );

        expectMappedFailure(result);
      });

      it("canon_xc_test_device maps ok:false to success:false", async () => {
        const { canonXCService } = require("./canon-xc/canon-xc-service.js");
        canonXCService.testDevice.mockResolvedValueOnce(canonFailure);

        const result = await commandRouter.handleCommand(
          "canon_xc_test_device",
          { deviceId: "canon-1" },
        );

        expectMappedFailure(result);
      });

      it("canon_xc_list_presets maps ok:false to success:false", async () => {
        const { canonXCService } = require("./canon-xc/canon-xc-service.js");
        canonXCService.listPresets.mockResolvedValueOnce(canonFailure);

        const result = await commandRouter.handleCommand(
          "canon_xc_list_presets",
          { deviceId: "canon-1" },
        );

        expectMappedFailure(result);
      });

      it("canon_xc_recall_preset maps ok:false to success:false", async () => {
        const { canonXCService } = require("./canon-xc/canon-xc-service.js");
        canonXCService.recallPreset.mockResolvedValueOnce(canonFailure);

        const result = await commandRouter.handleCommand(
          "canon_xc_recall_preset",
          { deviceId: "canon-1", preset: 3 },
        );

        expectMappedFailure(result);
      });
    });

    it("returns validation error for invalid Canon preset recall payload", async () => {
      const result = await commandRouter.handleCommand(
        "canon_xc_recall_preset",
        {
          deviceId: "canon-1",
          preset: 101,
        },
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid payload");
    });

    it("returns validation error for invalid engine_connect payload", async () => {
      const result = await commandRouter.handleCommand("engine_connect", {
        type: "atem",
        ip: "not-an-ip",
        port: 9910,
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid payload");
    });

    it("returns validation error for invalid engine_run_macro payload", async () => {
      const result = await commandRouter.handleCommand("engine_run_macro", {
        macroId: "not-a-number",
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain("Macro ID");
    });

    it("propagates GraphicsError with errorCode", async () => {
      const { GraphicsError } = require("./graphics/graphics-errors.js");
      const { graphicsManager } = require("./graphics/graphics-manager.js");
      graphicsManager.configureOutputs.mockRejectedValue(
        new GraphicsError("output_config_error", "Invalid output config"),
      );

      const result = await commandRouter.handleCommand(
        "graphics_configure_outputs",
        { version: 1 },
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid output config");
      expect(result.errorCode).toBe("output_config_error");
    });

    it("propagates EngineError code as errorCode", async () => {
      const { EngineError, EngineErrorCode } = require("./engine/engine-errors.js");
      const { engineAdapter } = require("./engine-adapter.js");
      engineAdapter.runMacro.mockRejectedValue(
        new EngineError(EngineErrorCode.NOT_CONNECTED, "not connected"),
      );

      const result = await commandRouter.handleCommand("engine_run_macro", {
        macroId: 1,
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain("not connected");
      expect(result.errorCode).toBe("NOT_CONNECTED");
    });

    it("denies claims for ids the bridge never issued", async () => {
      // Exactly-once arbitration over issued ids is covered in the manager
      // tests; the router contract is: unknown id -> normal denial, no error.
      const result = await commandRouter.handleCommand(
        "streamdeck_action_claim",
        { action_id: "router-claim-1" },
      );
      expect(result).toEqual({ success: true, data: { granted: false } });
    });

    it("acknowledges results for unknown action ids as no-ops", async () => {
      const result = await commandRouter.handleCommand(
        "streamdeck_action_result",
        { action_id: "router-result-1", ok: false, error: "preset_missing" },
      );
      expect(result).toEqual({ success: true, data: { acknowledged: false } });
    });

    it("returns validation error for invalid streamdeck_action_claim payload", async () => {
      const result = await commandRouter.handleCommand(
        "streamdeck_action_claim",
        { action_id: "" },
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid payload");
    });

    it("returns validation error for invalid streamdeck_action_result payload", async () => {
      const result = await commandRouter.handleCommand(
        "streamdeck_action_result",
        { action_id: "x", ok: "yes" },
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid payload");
    });
  });

  describe("Stream Deck key bound to a removed conference command", () => {
    const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

    it("publishes the deck's error event and keeps the deck usable", async () => {
      const publishBridgeEvent = jest.fn();
      const warn = jest.fn();
      const { getBridgeContext } = require("./bridge-context.js");
      getBridgeContext.mockReturnValue({
        ...defaultBridgeContext,
        logger: { ...defaultBridgeContext.logger, warn },
        publishBridgeEvent,
      });
      const manager = new StreamDeckManager();
      const device = new VirtualStreamDeck();
      // The wiring of initCommandRouter, without its HID hot-plug watch.
      manager.setExecutor((command, payload) =>
        commandRouter.handleCommand(command as RelayCommand, payload),
      );
      await manager.start(device);
      await manager.configure({
        pages: [
          {
            keys: {
              0: { command: "conference_display_start", style: { label: "HDMI" } },
              1: { command: "engine_get_status", style: { label: "Engine" } },
            },
          },
        ],
      });
      const expectedError = {
        event: "streamdeck_error",
        data: {
          key_index: 0,
          command: "conference_display_start",
          error: "Unknown command: conference_display_start",
        },
      };

      device.press(0);
      await settle();

      expect(publishBridgeEvent).toHaveBeenCalledWith(expectedError);
      expect(warn).toHaveBeenCalledWith(
        "[StreamDeck] Key 0 command failed: conference_display_start: Unknown command: conference_display_start",
      );
      expect(manager.status().last_error).toBe(
        "conference_display_start: Unknown command: conference_display_start",
      );

      // Another key still runs its command ...
      publishBridgeEvent.mockClear();
      device.press(1);
      await settle();
      expect(publishBridgeEvent).toHaveBeenCalledTimes(1);
      expect(publishBridgeEvent).toHaveBeenCalledWith({
        event: "streamdeck_key_pressed",
        data: { command: "engine_get_status", payload: null },
      });

      // ... and the failed key is not left in flight.
      publishBridgeEvent.mockClear();
      device.press(0);
      await settle();
      expect(publishBridgeEvent).toHaveBeenCalledWith(expectedError);

      await manager.stop();
    });
  });
});
