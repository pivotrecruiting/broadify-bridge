const mockGetClient = jest.fn();
const mockIsRunning = jest.fn();
const mockGetStatus = jest.fn();
const mockStart = jest.fn();
const mockStop = jest.fn();
const mockGetFullStatus = jest.fn();
const mockGetProgramFormat = jest.fn();
const mockGetPendingStart = jest.fn();
const mockGetMeetingCapabilities = jest.fn(
  (): Record<string, unknown> => ({ program_portrait: true }),
);
const mockGetRecordingProbe = jest.fn();
const mockGetRecordingProbeState = jest.fn();
const mockAwaitRecordingProbe = jest.fn();
const mockNoteKeyerConfigured = jest.fn();
const mockNotifyRecordingChanged = jest.fn();
const mockRequestStatusPublish = jest.fn();
const mockNoteCameraCall = jest.fn();
const mockNoteCameraCallAsked = jest.fn();
const mockNoteCameraSetProgram = jest.fn();
const mockNoteCameraStopped = jest.fn();
const mockNextCameraCallOrder = jest.fn();
const mockMeetingBackGraphicsConfigureOutputs = jest.fn();
const mockMeetingFrontGraphicsConfigureOutputs = jest.fn();
const mockMeetingBackGraphicsInvalidate = jest.fn();
const mockMeetingFrontGraphicsInvalidate = jest.fn();
const mockMeetingBackGraphicsSendInternalLayer = jest.fn();
const mockMeetingBackGraphicsRemoveLayer = jest.fn();
const mockMeetingBackGraphicsGetStatus = jest.fn(() => ({ layers: [] }));
const mockFrameBusWriteFrame = jest.fn();
const mockFrameBusClose = jest.fn();
const mockFrameBusCreateWriter = jest.fn(() => ({
  writeFrame: mockFrameBusWriteFrame,
  close: mockFrameBusClose,
}));
const mockLoadFrameBusModule = jest.fn(() => ({
  createWriter: mockFrameBusCreateWriter,
}));

jest.mock("./meeting-helper-manager.js", () => ({
  meetingHelperManager: {
    getClient: (...args: unknown[]) => mockGetClient(...args),
    isRunning: (...args: unknown[]) => mockIsRunning(...args),
    getStatus: (...args: unknown[]) => mockGetStatus(...args),
    start: (...args: unknown[]) => mockStart(...args),
    stop: (...args: unknown[]) => mockStop(...args),
    getFullStatus: (...args: unknown[]) => mockGetFullStatus(...args),
    getProgramFormat: (...args: unknown[]) => mockGetProgramFormat(...args),
    getPendingStart: (...args: unknown[]) => mockGetPendingStart(...args),
    getRecordingProbe: (...args: unknown[]) => mockGetRecordingProbe(...args),
    getRecordingProbeState: (...args: unknown[]) =>
      mockGetRecordingProbeState(...args),
    awaitRecordingProbe: (...args: unknown[]) =>
      mockAwaitRecordingProbe(...args),
    nextCameraCallOrder: (...args: unknown[]) => mockNextCameraCallOrder(...args),
    // The call and its options as the tests of the record's content pin
    // them; the place in the order the commands were asked for goes to a
    // mock of its own (with the method and the options again).
    // Says whether the call was recorded: everything, unless a test puts
    // the real record behind `mockNoteCameraCallAsked`.
    noteCameraCall: (method: unknown, options: unknown, ...asked: unknown[]) => {
      mockNoteCameraCall(method, options);
      return mockNoteCameraCallAsked(method, options, ...asked) ?? true;
    },
    // The program camera of a set's answer, pinned with the recorded calls
    // as the program choice it is; the place of its set goes to a mock of
    // its own.
    noteCameraSetProgram: (options: unknown, ...setAsked: unknown[]) => {
      mockNoteCameraCall("cameraProgramSelect", options);
      return mockNoteCameraSetProgram(options, ...setAsked) ?? true;
    },
    noteCameraStopped: (...args: unknown[]) => mockNoteCameraStopped(...args),
    noteVirtualCameraStarted: () => undefined,
    noteVirtualCameraStopped: () => undefined,
    noteKeyerConfigured: (...args: unknown[]) => mockNoteKeyerConfigured(...args),
    notifyRecordingChanged: (...args: unknown[]) =>
      mockNotifyRecordingChanged(...args),
    requestStatusPublish: (...args: unknown[]) =>
      mockRequestStatusPublish(...args),
  },
}));

// The session file belongs to a real bridge; these tests keep it in memory.
jest.mock("./meeting-session-store.js", () => ({
  ...jest.requireActual("./meeting-session-store.js"),
  MeetingSessionStore: class {
    async save(): Promise<void> {}
    async clear(): Promise<void> {}
    async load(): Promise<null> {
      return null;
    }
  },
}));
jest.mock("./meeting-capabilities.js", () => ({
  ...jest.requireActual<typeof import("./meeting-capabilities.js")>(
    "./meeting-capabilities.js",
  ),
  getMeetingCapabilities: (...args: unknown[]) =>
    mockGetMeetingCapabilities(...args),
}));

jest.mock("./meeting-graphics-manager.js", () => ({
  MEETING_GRAPHICS_BACK_FRAMEBUS_NAME: "bfy-meet-gfx-back",
  MEETING_GRAPHICS_FRONT_FRAMEBUS_NAME: "bfy-meet-gfx-front",
  meetingBackGraphicsManager: {
    configureOutputs: (...args: unknown[]) =>
      mockMeetingBackGraphicsConfigureOutputs(...args),
    invalidateRendererFrameBusAttachment: (...args: unknown[]) =>
      mockMeetingBackGraphicsInvalidate(...args),
    sendInternalLayer: (...args: unknown[]) =>
      mockMeetingBackGraphicsSendInternalLayer(...args),
    removeLayer: (...args: unknown[]) =>
      mockMeetingBackGraphicsRemoveLayer(...args),
    getStatus: (...args: unknown[]) => mockMeetingBackGraphicsGetStatus(...args),
  },
  meetingFrontGraphicsManager: {
    configureOutputs: (...args: unknown[]) =>
      mockMeetingFrontGraphicsConfigureOutputs(...args),
    invalidateRendererFrameBusAttachment: (...args: unknown[]) =>
      mockMeetingFrontGraphicsInvalidate(...args),
  },
}));

jest.mock("../graphics/framebus/framebus-client.js", () => ({
  loadFrameBusModule: (...args: unknown[]) => mockLoadFrameBusModule(...args),
}));

const mockMeetingMediaGetAsset = jest.fn();
const mockMeetingMediaListAssets = jest.fn();
const mockMeetingMediaSaveUpload = jest.fn();
const mockMeetingMediaRenderingStatus = jest.fn();
const mockMeetingMediaDeleteAsset = jest.fn();
jest.mock("./meeting-media-service.js", () => ({
  meetingMediaService: {
    getAsset: (...args: unknown[]) => mockMeetingMediaGetAsset(...args),
    deleteAsset: (...args: unknown[]) => mockMeetingMediaDeleteAsset(...args),
    listAssets: (...args: unknown[]) => mockMeetingMediaListAssets(...args),
    saveUpload: (...args: unknown[]) => mockMeetingMediaSaveUpload(...args),
    renderingStatus: (...args: unknown[]) =>
      mockMeetingMediaRenderingStatus(...args),
  },
  videoMimeForFilename: (filename: string) =>
    filename.endsWith(".mp4")
      ? "video/mp4"
      : filename.endsWith(".webm")
        ? "video/webm"
        : null,
}));

const mockConfigureRecordingUpload = jest.fn();
jest.mock("../postpro/recording-upload-service.js", () => ({
  configureRecordingUpload: (...args: unknown[]) =>
    mockConfigureRecordingUpload(...args),
}));

const mockRotationGet = jest.fn((_stableKey: string): number => 0);
const mockRotationSet = jest.fn(async (_stableKey: string, _rotation: number) => undefined);
jest.mock("./meeting-camera-rotation-store.js", () => ({
  getMeetingCameraRotationStore: () => ({
    get: (stableKey: string) => mockRotationGet(stableKey),
    set: (stableKey: string, rotation: number) => mockRotationSet(stableKey, rotation),
    list: () => [],
  }),
}));

const mockPickRecordingSavePath = jest.fn();
jest.mock("./meeting-recording-dialog.js", () => ({
  pickRecordingSavePath: (...args: unknown[]) =>
    mockPickRecordingSavePath(...args),
}));

// The Stream Deck REC toggle derives its default recording path from the
// shared recording-paths helper, which resolves the home folder and creates
// the recordings directory. Keep both off the real machine in tests.
jest.mock("node:os", () => ({
  ...jest.requireActual<typeof import("node:os")>("node:os"),
  homedir: () => "/home/test-user",
}));
const mockMkdirSync = jest.fn();
jest.mock("node:fs", () => ({
  ...jest.requireActual<typeof import("node:fs")>("node:fs"),
  mkdirSync: (...args: unknown[]) => mockMkdirSync(...args),
}));

import {
  handleMeetingCommand,
  isMeetingCommand,
} from "./meeting-command-handler.js";
import { MeetingHelperClient, MeetingHelperRequestError } from "./meeting-helper-client.js";
import { meetingContentSourceState } from "./meeting-content-source-state.js";
import { MeetingMediaAssetNotFoundError } from "./meeting-media-errors.js";
import { setBridgeContext } from "../bridge-context.js";
import { buildFrameBusConfig } from "../graphics/framebus/framebus-config.js";

const mockClient = {
  getState: jest.fn(),
  listCameras: jest.fn(),
  cameraSelect: jest.fn(),
  cameraStart: jest.fn(),
  cameraStop: jest.fn(),
  cameraOpenSet: jest.fn(),
  cameraProgramSelect: jest.fn(),
  cameraPipSet: jest.fn(),
  cameraAudioLevels: jest.fn(),
  cameraAutoDirector: jest.fn(),
  cameraRotationSet: jest.fn(),
  screenList: jest.fn(),
  screenStart: jest.fn(),
  screenStop: jest.fn(),
  screenPick: jest.fn(),
  keyerGet: jest.fn(),
  keyerConfigure: jest.fn(),
  keyerReset: jest.fn(),
  programGet: jest.fn(),
  programUpdate: jest.fn(),
  framebusStatus: jest.fn(),
  framebusStart: jest.fn(),
  framebusStop: jest.fn(),
  framebusConfigure: jest.fn(),
  virtualCameraStart: jest.fn(),
  virtualCameraStop: jest.fn(),
  virtualCameraConfigure: jest.fn(),
  recordingMicrophones: jest.fn(),
  recordingStart: jest.fn(),
  recordingStop: jest.fn(),
  recordingStatus: jest.fn(),
};

/**
 * The capability block of a platform on the base envelope (25/30 fps). The
 * handler reads its limits from the block, so no test depends on the platform
 * it runs on.
 */
const BASE_CAPABILITIES = {
  program_portrait: true,
  program_formats: { max_width: 1920, max_height: 1080, fps: [25, 30] },
};
/** The block of a platform that also runs the program at 50 and 60 fps. */
const HIGH_FPS_CAPABILITIES = {
  ...BASE_CAPABILITIES,
  program_formats: { ...BASE_CAPABILITIES.program_formats, fps: [25, 30, 50, 60] },
};
/** The block of a platform whose keyer holds at most 30 fps of those. */
const KEYER_LIMIT_CAPABILITIES = {
  ...HIGH_FPS_CAPABILITIES,
  program_formats: { ...HIGH_FPS_CAPABILITIES.program_formats, keyer_max_fps: 30 },
};
/**
 * The macOS block with the 4K program released (ADR-0010 addendum): keying
 * up to 1080 lines and 30 fps, 4K landscape at 25/30 fps.
 */
const UHD_CAPABILITIES = {
  ...KEYER_LIMIT_CAPABILITIES,
  program_formats: {
    ...KEYER_LIMIT_CAPABILITIES.program_formats,
    keyer_max_height: 1080,
    uhd: { width: 3840, height: 2160, fps: [25, 30] },
  },
};

describe("meeting-command-handler", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.BRIDGE_FRAMEBUS_NAME;
    delete process.env.BRIDGE_FRAMEBUS_SLOT_COUNT;
    delete process.env.BRIDGE_FRAMEBUS_PIXEL_FORMAT;
    mockGetClient.mockReturnValue(mockClient);
    mockIsRunning.mockReturnValue(true);
    mockRotationGet.mockImplementation(() => 0);
    mockGetProgramFormat.mockReturnValue(null);
    mockGetPendingStart.mockReturnValue(null);
    mockGetMeetingCapabilities.mockReturnValue(BASE_CAPABILITIES);
    mockGetRecordingProbe.mockReturnValue(null);
    mockGetRecordingProbeState.mockReturnValue("pending");
    mockAwaitRecordingProbe.mockResolvedValue(null);
    mockClient.getState.mockResolvedValue({ camera_permission_status: "authorized" });
    mockMeetingBackGraphicsConfigureOutputs.mockResolvedValue(undefined);
    mockMeetingFrontGraphicsConfigureOutputs.mockResolvedValue(undefined);
    mockMeetingBackGraphicsSendInternalLayer.mockResolvedValue(undefined);
    mockMeetingBackGraphicsRemoveLayer.mockResolvedValue(undefined);
    mockMeetingBackGraphicsGetStatus.mockReturnValue({ layers: [] });
    mockMeetingMediaGetAsset.mockResolvedValue({
      assetId: "asset-video",
      filename: "clip.mp4",
      sourceFormat: "video",
      renderStatus: "ready",
    });
    mockMeetingMediaListAssets.mockResolvedValue([]);
    mockMeetingMediaSaveUpload.mockResolvedValue({});
    mockMeetingMediaRenderingStatus.mockResolvedValue({});
    mockMeetingMediaDeleteAsset.mockImplementation(async (assetId: string) => ({
      ok: true,
      assetId,
    }));
    meetingContentSourceState.reset();
    setBridgeContext({
      userDataDir: "/tmp",
      logPath: "/tmp/bridge.log",
      serverPort: 32123,
      logger: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      },
      publishBridgeEvent: jest.fn(),
    });
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: mockFrameBusCreateWriter,
    });
    mockFrameBusCreateWriter.mockReturnValue({
      writeFrame: mockFrameBusWriteFrame,
      close: mockFrameBusClose,
    });
  });

  describe("isMeetingCommand", () => {
    it("detects meeting commands by prefix", () => {
      expect(isMeetingCommand("meeting_get_state")).toBe(true);
      expect(isMeetingCommand("engine_connect")).toBe(false);
    });

    it("does not claim the removed conference_ namespace", () => {
      // Older web apps and stored Stream Deck mappings can still send these;
      // they must reach the router's unknown-command answer, not this handler.
      expect(isMeetingCommand("conference_display_start")).toBe(false);
      expect(isMeetingCommand("conference_director_start")).toBe(false);
    });
  });

  describe("meeting_get_state", () => {
    it("returns full status from manager", async () => {
      mockGetFullStatus.mockResolvedValue({ manager: { state: "running" } });

      const result = await handleMeetingCommand("meeting_get_state", {});

      expect(result.success).toBe(true);
      expect(result.data).toEqual({ manager: { state: "running" } });
    });

    it("preserves camera_stalled in the status snapshot", async () => {
      mockGetFullStatus.mockResolvedValue({
        manager: { state: "running" },
        engine: { camera_running: true, camera_stalled: true },
        recording: null,
      });

      const result = await handleMeetingCommand("meeting_get_state", {});

      expect(result).toEqual({
        success: true,
        data: {
          manager: { state: "running" },
          engine: { camera_running: true, camera_stalled: true },
          recording: null,
        },
      });
    });

  });

  describe("meeting_engine_start", () => {
    it("starts the engine and returns status", async () => {
      mockIsRunning.mockReturnValue(false);
      mockStart.mockResolvedValue({ state: "running", port: 9100 });

      const result = await handleMeetingCommand("meeting_engine_start", {
        width: 1280,
        height: 720,
      });

      expect(mockStart).toHaveBeenCalledWith({ width: 1280, height: 720 });
      expect(result.success).toBe(true);
      // The bus regions were force-recreated for this start: already-running
      // renderers must be told to drop their (now orphaned) writers, or every
      // graphics frame they write stays invisible to the fresh helper.
      expect(mockMeetingBackGraphicsInvalidate).toHaveBeenCalledTimes(1);
      expect(mockMeetingFrontGraphicsInvalidate).toHaveBeenCalledTimes(1);
    });

    it("auto-arms the virtual camera without starting the FrameBus output", async () => {
      // Not running for the start decision, running for the arm that follows.
      mockIsRunning.mockReturnValueOnce(false);
      mockStart.mockResolvedValue({ state: "running", port: 9100 });
      mockClient.virtualCameraStart.mockResolvedValue({ active: true });

      const result = await handleMeetingCommand("meeting_engine_start", {});
      // The arm runs detached from the engine start; let it settle.
      await new Promise((resolve) => setImmediate(resolve));

      expect(result.success).toBe(true);
      expect(mockClient.virtualCameraStart).toHaveBeenCalledTimes(1);
      // Unattended arm: the registration self-heal must never raise UAC.
      expect(mockClient.virtualCameraStart).toHaveBeenCalledWith({
        allowElevation: false,
      });
      expect(mockClient.framebusStart).not.toHaveBeenCalled();
    });

    it("is idempotent while running: no FrameBus clear, no renderer invalidate", async () => {
      // isRunning=true from the global beforeEach; pin it for clarity.
      mockIsRunning.mockReturnValue(true);
      mockGetStatus.mockReturnValue({ state: "running" });

      const result = await handleMeetingCommand("meeting_engine_start", {});

      expect(result.success).toBe(true);
      expect(result.data).toEqual({ state: "running" });
      expect(mockStart).not.toHaveBeenCalled();
      // A second client's autostart must never force-recreate the graphics
      // regions under the live helper.
      expect(mockFrameBusCreateWriter).not.toHaveBeenCalled();
      expect(mockMeetingBackGraphicsInvalidate).not.toHaveBeenCalled();
      expect(mockMeetingFrontGraphicsInvalidate).not.toHaveBeenCalled();
    });

    it("fails when the engine does not reach running state", async () => {
      mockIsRunning.mockReturnValue(false);
      mockStart.mockResolvedValue({
        state: "error",
        lastError: "spawn failed",
      });

      const result = await handleMeetingCommand("meeting_engine_start", {});

      expect(result.success).toBe(false);
      expect(result.error).toBe("spawn failed");
    });

    it("rejects invalid payloads", async () => {
      await expect(
        handleMeetingCommand("meeting_engine_start", { width: 1 }),
      ).rejects.toThrow("Invalid payload for meeting_engine_start");
    });

    describe("program format", () => {
      const LANDSCAPE = { width: 1920, height: 1080, fps: 30 };
      const PORTRAIT = { width: 1080, height: 1920, fps: 30 };
      const LANDSCAPE_25 = { ...LANDSCAPE, fps: 25 };
      const settlePrewarm = () =>
        new Promise((resolve) => setImmediate(resolve));

      // A refused start must leave alone everything a real start mutates. Two
      // of those are module state without an accessor: the requested plane
      // size and the configured-outputs key. They are primed to a recognizable
      // value and read back through the commands that use them - the plane
      // size through the content-layer stage, the key through the configure
      // cache.
      const PRIMED_PLANES = { width: 1080, height: 1920, fps: 50 };

      const primeGraphicsState = async () => {
        await handleMeetingCommand(
          "meeting_graphics_configure_outputs",
          PRIMED_PLANES,
        );
        await settlePrewarm();
        mockMeetingBackGraphicsConfigureOutputs.mockClear();
        mockMeetingFrontGraphicsConfigureOutputs.mockClear();
      };

      const readPrimedGraphicsState = async () => {
        mockGetProgramFormat.mockReturnValue(null);
        await handleMeetingCommand("meeting_browser_source_set", {
          url: "https://example.test/source",
          mode: "fullscreen",
        });
        const stageHtml = (
          mockMeetingBackGraphicsSendInternalLayer.mock.calls.at(-1)?.[0] as {
            html: string;
          }
        ).html;
        // A cache hit configures nothing; after a reset the planes are
        // configured again.
        await handleMeetingCommand(
          "meeting_graphics_configure_outputs",
          PRIMED_PLANES,
        );
        await settlePrewarm();
        return {
          planeSizeKept: stageHtml.includes("width:1080px;height:1920px;"),
          outputsKeyKept:
            mockMeetingBackGraphicsConfigureOutputs.mock.calls.length === 0 &&
            mockMeetingFrontGraphicsConfigureOutputs.mock.calls.length === 0,
        };
      };

      /** Call after a refused start that followed `primeGraphicsState()`. */
      const expectNoStartSideEffects = async () => {
        await settlePrewarm();
        // Graphics FrameBus regions not cleared or recreated.
        expect(mockFrameBusCreateWriter).not.toHaveBeenCalled();
        expect(mockFrameBusWriteFrame).not.toHaveBeenCalled();
        expect(mockLoadFrameBusModule).not.toHaveBeenCalled();
        // Renderer attachments untouched.
        expect(mockMeetingBackGraphicsInvalidate).not.toHaveBeenCalled();
        expect(mockMeetingFrontGraphicsInvalidate).not.toHaveBeenCalled();
        // Neither started (or joined) nor stopped, and no recording finalized.
        expect(mockStart).not.toHaveBeenCalled();
        expect(mockStop).not.toHaveBeenCalled();
        expect(mockClient.recordingStop).not.toHaveBeenCalled();
        // No pre-warm, no virtual camera arm.
        expect(mockMeetingBackGraphicsConfigureOutputs).not.toHaveBeenCalled();
        expect(mockMeetingFrontGraphicsConfigureOutputs).not.toHaveBeenCalled();
        expect(mockClient.virtualCameraStart).not.toHaveBeenCalled();
        // requestedGraphicsPlaneSize and lastConfiguredGraphicsOutputsKey.
        expect(await readPrimedGraphicsState()).toEqual({
          planeSizeKept: true,
          outputsKeyKept: true,
        });
      };

      it("an attempted start does reset the graphics state (control for the read-back)", async () => {
        // Shows that the read-back above can see the mutation at all.
        await primeGraphicsState();
        mockIsRunning.mockReturnValue(false);
        mockStart.mockResolvedValue({ state: "error", lastError: "spawn failed" });

        const result = await handleMeetingCommand("meeting_engine_start", PORTRAIT);

        expect(result.success).toBe(false);
        expect(mockFrameBusCreateWriter).toHaveBeenCalledTimes(2);
        expect(mockMeetingBackGraphicsInvalidate).toHaveBeenCalledTimes(1);
        expect(mockMeetingFrontGraphicsInvalidate).toHaveBeenCalledTimes(1);
        expect(await readPrimedGraphicsState()).toEqual({
          planeSizeKept: false,
          outputsKeyKept: false,
        });
      });

      it("refuses a portrait start on a platform without the capability", async () => {
        await primeGraphicsState();
        mockIsRunning.mockReturnValue(false);
        mockGetMeetingCapabilities.mockReturnValue({
          ...BASE_CAPABILITIES,
          program_portrait: false,
        });

        const result = await handleMeetingCommand("meeting_engine_start", PORTRAIT);

        expect(result.success).toBe(false);
        expect(result.errorCode).toBe("meeting_program_portrait_unsupported");
        await expectNoStartSideEffects();
      });

      it("refuses portrait on an incapable platform even while a landscape engine runs", async () => {
        await primeGraphicsState();
        mockGetMeetingCapabilities.mockReturnValue({
          ...BASE_CAPABILITIES,
          program_portrait: false,
        });
        mockGetProgramFormat.mockReturnValue(LANDSCAPE);

        const result = await handleMeetingCommand("meeting_engine_start", PORTRAIT);

        expect(result.errorCode).toBe("meeting_program_portrait_unsupported");
        expect(mockClient.recordingStatus).not.toHaveBeenCalled();
        await expectNoStartSideEffects();
      });

      it("still starts landscape on a platform without the capability", async () => {
        mockIsRunning.mockReturnValueOnce(false);
        mockGetMeetingCapabilities.mockReturnValue({
          ...BASE_CAPABILITIES,
          program_portrait: false,
        });
        mockStart.mockResolvedValue({ state: "running", program_format: LANDSCAPE });

        const result = await handleMeetingCommand("meeting_engine_start", LANDSCAPE);
        await settlePrewarm();

        expect(result.success).toBe(true);
        expect(mockStart).toHaveBeenCalledWith(LANDSCAPE);
      });

      it("starts a portrait engine where the capability is present", async () => {
        mockIsRunning.mockReturnValueOnce(false);
        mockStart.mockResolvedValue({ state: "running", program_format: PORTRAIT });

        const result = await handleMeetingCommand("meeting_engine_start", PORTRAIT);
        await settlePrewarm();

        expect(result.success).toBe(true);
        expect(mockStart).toHaveBeenCalledWith(PORTRAIT);
      });

      it.each([
        ["a frame rate outside the list", { ...LANDSCAPE, fps: 60 }, "1920x1080@60"],
        ["a canvas larger than the limit", { width: 3840, height: 2160, fps: 30 }, "3840x2160@30"],
        ["a portrait canvas larger than the limit", { width: 2160, height: 3840, fps: 30 }, "2160x3840@30"],
      ])("refuses %s as an unsupported program format", async (_name, payload, described) => {
        await primeGraphicsState();
        mockIsRunning.mockReturnValue(false);

        const result = await handleMeetingCommand("meeting_engine_start", payload);

        expect(result).toEqual({
          success: false,
          error: `The meeting program format ${described} is not supported by this bridge.`,
          errorCode: "meeting_program_format_unsupported",
        });
        await expectNoStartSideEffects();
      });

      it("refuses an unsupported program format even while an engine runs", async () => {
        // Not "restart required": a restart would not make the format work.
        await primeGraphicsState();
        mockGetProgramFormat.mockReturnValue(LANDSCAPE);

        const result = await handleMeetingCommand("meeting_engine_start", {
          ...LANDSCAPE,
          fps: 50,
        });

        expect(result.errorCode).toBe("meeting_program_format_unsupported");
        expect(mockClient.recordingStatus).not.toHaveBeenCalled();
        await expectNoStartSideEffects();
      });

      it("reports the missing portrait capability before the format limits", async () => {
        mockIsRunning.mockReturnValue(false);
        mockGetMeetingCapabilities.mockReturnValue({
          ...BASE_CAPABILITIES,
          program_portrait: false,
        });

        const result = await handleMeetingCommand("meeting_engine_start", {
          ...PORTRAIT,
          fps: 60,
        });

        expect(result.errorCode).toBe("meeting_program_portrait_unsupported");
      });

      it.each([50, 60])(
        "starts the engine at %i fps where the platform advertises it and pre-warms the planes at that rate",
        async (fps) => {
          const format = { ...LANDSCAPE, fps };
          mockGetMeetingCapabilities.mockReturnValue(HIGH_FPS_CAPABILITIES);
          mockIsRunning.mockReturnValueOnce(false);
          mockStart.mockResolvedValue({ state: "running", program_format: format });

          const result = await handleMeetingCommand("meeting_engine_start", format);
          await settlePrewarm();

          expect(result.success).toBe(true);
          expect(mockStart).toHaveBeenCalledWith(format);
          // The web app configures the planes at the program's frame rate: a
          // pre-warm at any other rate would configure them twice.
          expect(mockMeetingBackGraphicsConfigureOutputs).toHaveBeenCalledWith(
            expect.objectContaining({ format }),
          );
          expect(mockMeetingFrontGraphicsConfigureOutputs).toHaveBeenCalledWith(
            expect.objectContaining({ format }),
          );
        },
      );

      describe("4K program (ADR-0010 addendum)", () => {
        const UHD_PROGRAM = { width: 3840, height: 2160, fps: 30 };

        beforeEach(() => {
          mockGetMeetingCapabilities.mockReturnValue(UHD_CAPABILITIES);
        });

        it.each([25, 30])(
          "starts a 4K engine at %i fps and pre-warms the planes at the program size",
          async (fps) => {
            const format = { ...UHD_PROGRAM, fps };
            mockIsRunning.mockReturnValueOnce(false);
            mockStart.mockResolvedValue({ state: "running", program_format: format });

            const result = await handleMeetingCommand("meeting_engine_start", format);
            await settlePrewarm();

            expect(result.success).toBe(true);
            expect(mockStart).toHaveBeenCalledWith(format);
            // The web app configures 3840x2160 planes for a 4K program; a
            // pre-warm at 1920x1080 would start the renderers cold twice.
            expect(mockMeetingBackGraphicsConfigureOutputs).toHaveBeenCalledWith(
              expect.objectContaining({ format }),
            );
            expect(mockMeetingFrontGraphicsConfigureOutputs).toHaveBeenCalledWith(
              expect.objectContaining({ format }),
            );
          },
        );

        it("keeps pre-warming a 1080p engine at 1920x1080", async () => {
          mockIsRunning.mockReturnValueOnce(false);
          mockStart.mockResolvedValue({ state: "running", program_format: LANDSCAPE });

          await handleMeetingCommand("meeting_engine_start", LANDSCAPE);
          await settlePrewarm();

          expect(mockMeetingBackGraphicsConfigureOutputs).toHaveBeenCalledWith(
            expect.objectContaining({ format: LANDSCAPE }),
          );
        });

        it.each([
          ["4K in portrait", { width: 2160, height: 3840, fps: 30 }, "2160x3840@30"],
          ["4K at 50 fps", { ...UHD_PROGRAM, fps: 50 }, "3840x2160@50"],
          ["4K at 60 fps", { ...UHD_PROGRAM, fps: 60 }, "3840x2160@60"],
          ["a size between 1080p and 4K", { width: 2560, height: 1440, fps: 30 }, "2560x1440@30"],
        ])("refuses %s as an unsupported program format", async (_name, payload, described) => {
          await primeGraphicsState();
          mockIsRunning.mockReturnValue(false);

          const result = await handleMeetingCommand("meeting_engine_start", payload);

          expect(result).toEqual({
            success: false,
            error: `The meeting program format ${described} is not supported by this bridge.`,
            errorCode: "meeting_program_format_unsupported",
          });
          await expectNoStartSideEffects();
        });

        it("requires a restart to go from 1080p to 4K, like any other format change", async () => {
          await primeGraphicsState();
          mockGetProgramFormat.mockReturnValue(LANDSCAPE);
          mockGetStatus.mockReturnValue({ state: "running", program_format: LANDSCAPE });
          mockClient.recordingStatus.mockResolvedValue({ recording: { active: false } });

          const result = await handleMeetingCommand("meeting_engine_start", UHD_PROGRAM);

          expect(result.errorCode).toBe("meeting_engine_restart_required");
          expect(result.error).toBe(
            "The meeting engine is running at 1920x1080@30; stop it before starting 3840x2160@30.",
          );
          await expectNoStartSideEffects();
        });
      });

      it("starts the engine at every advertised frame rate", async () => {
        mockIsRunning.mockReturnValueOnce(false);
        mockStart.mockResolvedValue({ state: "running", program_format: LANDSCAPE_25 });

        const result = await handleMeetingCommand("meeting_engine_start", LANDSCAPE_25);
        await settlePrewarm();

        expect(result.success).toBe(true);
        expect(mockStart).toHaveBeenCalledWith(LANDSCAPE_25);
      });

      it("requires a restart when the running engine has a different frame rate", async () => {
        // Before ADR-0010 this start succeeded and kept the old frame rate.
        await primeGraphicsState();
        mockGetProgramFormat.mockReturnValue(LANDSCAPE);
        mockGetStatus.mockReturnValue({ state: "running", program_format: LANDSCAPE });
        mockClient.recordingStatus.mockResolvedValue({ recording: { active: false } });

        const result = await handleMeetingCommand("meeting_engine_start", LANDSCAPE_25);

        expect(result).toEqual({
          success: false,
          error:
            "The meeting engine is running at 1920x1080@30; stop it before starting 1920x1080@25.",
          errorCode: "meeting_engine_restart_required",
          data: { state: "running", program_format: LANDSCAPE },
        });
        await expectNoStartSideEffects();
      });

      it("names the running recording when a frame rate change is refused", async () => {
        await primeGraphicsState();
        mockGetProgramFormat.mockReturnValue(LANDSCAPE_25);
        mockGetStatus.mockReturnValue({ state: "running" });
        mockClient.recordingStatus.mockResolvedValue({ recording: { active: true } });

        const result = await handleMeetingCommand("meeting_engine_start", LANDSCAPE);

        expect(result.errorCode).toBe("meeting_engine_restart_required");
        expect(result.error).toContain("recording");
        await expectNoStartSideEffects();
      });

      it("requires a restart when the running engine has a different geometry", async () => {
        await primeGraphicsState();
        mockGetProgramFormat.mockReturnValue(LANDSCAPE);
        mockGetStatus.mockReturnValue({ state: "running", program_format: LANDSCAPE });
        mockClient.recordingStatus.mockResolvedValue({ recording: { active: false } });

        const result = await handleMeetingCommand("meeting_engine_start", PORTRAIT);

        expect(result.success).toBe(false);
        expect(result.errorCode).toBe("meeting_engine_restart_required");
        expect(result.error).toContain("1920x1080");
        expect(result.data).toEqual({ state: "running", program_format: LANDSCAPE });
        // Never restart or touch the live graphics regions from here.
        await expectNoStartSideEffects();
      });

      it("names the running recording when a geometry change is refused", async () => {
        await primeGraphicsState();
        mockGetProgramFormat.mockReturnValue(LANDSCAPE);
        mockGetStatus.mockReturnValue({ state: "running" });
        mockClient.recordingStatus.mockResolvedValue({ recording: { active: true } });

        const result = await handleMeetingCommand("meeting_engine_start", PORTRAIT);

        expect(result.errorCode).toBe("meeting_engine_restart_required");
        expect(result.error).toContain("recording");
        // The recording keeps running: nothing is stopped or finalized.
        await expectNoStartSideEffects();
      });

      it("still refuses the geometry change when recording.status fails", async () => {
        await primeGraphicsState();
        mockGetProgramFormat.mockReturnValue(PORTRAIT);
        mockGetStatus.mockReturnValue({ state: "running" });
        mockClient.recordingStatus.mockRejectedValue(new Error("rpc down"));

        const result = await handleMeetingCommand("meeting_engine_start", LANDSCAPE);

        expect(result.errorCode).toBe("meeting_engine_restart_required");
        await expectNoStartSideEffects();
      });

      it.each([
        ["explicit landscape", LANDSCAPE, LANDSCAPE],
        ["defaults", {}, LANDSCAPE],
        ["portrait", PORTRAIT, PORTRAIT],
        ["25 fps", LANDSCAPE_25, LANDSCAPE_25],
      ])("stays idempotent for the same format (%s)", async (_name, payload, running) => {
        mockGetProgramFormat.mockReturnValue(running);
        mockGetStatus.mockReturnValue({ state: "running", program_format: running });

        const result = await handleMeetingCommand("meeting_engine_start", payload);

        expect(result).toEqual({
          success: true,
          data: { state: "running", program_format: running },
        });
        expect(mockStart).not.toHaveBeenCalled();
        expect(mockClient.recordingStatus).not.toHaveBeenCalled();
        expect(mockFrameBusCreateWriter).not.toHaveBeenCalled();
      });

      describe("while another start is in flight", () => {
        type StartOptionsT = { width?: number; height?: number; fps?: number };
        type PendingStatusT = {
          state: string;
          program_format?: unknown;
          lastError?: string;
        };

        /**
         * A start in flight that the test finishes by hand, modelled on the
         * manager: getPendingStart() reports it and start() would join it.
         */
        const pendingStartAt = (format: typeof LANDSCAPE) => {
          let finish!: (status: PendingStatusT) => void;
          const settled = new Promise<PendingStatusT>((resolve) => {
            finish = resolve;
          });
          mockIsRunning.mockReturnValue(false);
          mockGetPendingStart.mockReturnValue({ format, settled });
          mockStart.mockReturnValue(settled);
          return { finish };
        };

        afterEach(() => {
          mockStart.mockReset();
        });

        // The real manager for the race test below. Loading it transforms the
        // module and its imports for the first time in this file, which took
        // more than the 5 s test timeout on a slow Windows runner; load it
        // here so that cost does not count against the test.
        let RealMeetingHelperManager: typeof import("./meeting-helper-manager.js").MeetingHelperManager;
        beforeAll(() => {
          ({ MeetingHelperManager: RealMeetingHelperManager } = jest.requireActual<
            typeof import("./meeting-helper-manager.js")
          >("./meeting-helper-manager.js"));
        }, 60_000);

        it("refuses another geometry without touching anything and answers once that start runs", async () => {
          await primeGraphicsState();
          const pendingStart = pendingStartAt(LANDSCAPE);

          let answered = false;
          const refusal = handleMeetingCommand("meeting_engine_start", PORTRAIT).then(
            (result) => {
              answered = true;
              return result;
            },
          );
          // "Restart required" tells the web app that the engine is up, so the
          // answer waits for the start in flight - as the join did before.
          await settlePrewarm();
          expect(answered).toBe(false);

          pendingStart.finish({ state: "running", program_format: LANDSCAPE });

          expect(await refusal).toEqual({
            success: false,
            error:
              "The meeting engine is running at 1920x1080@30; stop it before starting 1080x1920@30.",
            errorCode: "meeting_engine_restart_required",
            data: { state: "running", program_format: LANDSCAPE },
          });
          // The regions, renderers and plane state belong to the other start.
          await expectNoStartSideEffects();
        });

        it("refuses another frame rate and answers once that start runs", async () => {
          await primeGraphicsState();
          const pendingStart = pendingStartAt(LANDSCAPE);

          const refusal = handleMeetingCommand("meeting_engine_start", LANDSCAPE_25);
          await settlePrewarm();
          pendingStart.finish({ state: "running", program_format: LANDSCAPE });

          expect(await refusal).toEqual({
            success: false,
            error:
              "The meeting engine is running at 1920x1080@30; stop it before starting 1920x1080@25.",
            errorCode: "meeting_engine_restart_required",
            data: { state: "running", program_format: LANDSCAPE },
          });
          await expectNoStartSideEffects();
        });

        it("reports the failure of that start when it was refused for another geometry", async () => {
          await primeGraphicsState();
          const pendingStart = pendingStartAt(PORTRAIT);
          pendingStart.finish({ state: "error", lastError: "spawn failed" });

          const result = await handleMeetingCommand("meeting_engine_start", LANDSCAPE);

          expect(result).toEqual({
            success: false,
            error: "spawn failed",
            data: { state: "error", lastError: "spawn failed" },
          });
          await expectNoStartSideEffects();
        });

        it.each([
          ["landscape", LANDSCAPE, LANDSCAPE],
          ["defaults", {}, LANDSCAPE],
          ["portrait", PORTRAIT, PORTRAIT],
          ["25 fps", LANDSCAPE_25, LANDSCAPE_25],
        ])("joins the same format exactly as before (%s)", async (_name, payload, pending) => {
          pendingStartAt(pending);
          // Not running for the start decision, running for the arm after it.
          mockIsRunning.mockReturnValueOnce(false).mockReturnValue(true);
          mockStart.mockResolvedValue({ state: "running", program_format: pending });
          mockClient.virtualCameraStart.mockResolvedValue({ active: true });

          const result = await handleMeetingCommand("meeting_engine_start", payload);
          await settlePrewarm();

          expect(result).toEqual({
            success: true,
            data: { state: "running", program_format: pending },
          });
          expect(mockStart).toHaveBeenCalledWith(payload);
          // Unchanged for a join: the regions are cleared at the requested
          // size, the renderers re-attach, the planes are pre-warmed and the
          // virtual camera is armed.
          const requested = { ...LANDSCAPE, ...payload };
          for (const name of ["bfy-meet-gfx-back", "bfy-meet-gfx-front"]) {
            expect(mockFrameBusCreateWriter).toHaveBeenCalledWith(
              expect.objectContaining({ name, ...requested, forceRecreate: true }),
            );
          }
          expect(mockFrameBusCreateWriter).toHaveBeenCalledTimes(2);
          expect(mockMeetingBackGraphicsInvalidate).toHaveBeenCalledTimes(1);
          expect(mockMeetingFrontGraphicsInvalidate).toHaveBeenCalledTimes(1);
          const planes = pending === PORTRAIT ? PORTRAIT : { ...LANDSCAPE, fps: pending.fps };
          expect(mockMeetingBackGraphicsConfigureOutputs).toHaveBeenCalledWith(
            expect.objectContaining({ format: planes }),
          );
          expect(mockMeetingFrontGraphicsConfigureOutputs).toHaveBeenCalledWith(
            expect.objectContaining({ format: planes }),
          );
          expect(mockClient.virtualCameraStart).toHaveBeenCalledTimes(1);
        });

        it("decides and claims in one step: of two simultaneous starts only the first touches anything", async () => {
          // The real manager decides who starts and who joins; only the
          // helper spawn is replaced by a start the test finishes by hand.
          const manager = new RealMeetingHelperManager();
          const internals = manager as unknown as {
            state: string;
            client: unknown;
            startInternal: (options: StartOptionsT) => Promise<PendingStatusT>;
          };
          let finishSpawn!: (status: PendingStatusT) => void;
          const spawnHelper = jest.fn(
            (_options: StartOptionsT) =>
              new Promise<PendingStatusT>((resolve) => {
                finishSpawn = resolve;
              }),
          );
          internals.startInternal = spawnHelper;
          mockIsRunning.mockImplementation(() => manager.isRunning());
          mockGetPendingStart.mockImplementation(() => manager.getPendingStart());
          mockStart.mockImplementation((options: StartOptionsT) =>
            manager.start(options),
          );
          mockClient.virtualCameraStart.mockResolvedValue({ active: true });

          // Same tick, no await in between - two clients autostarting with
          // different stored formats.
          const first = handleMeetingCommand("meeting_engine_start", LANDSCAPE);
          const second = handleMeetingCommand("meeting_engine_start", PORTRAIT);
          // Both wait for the one start now; let it finish.
          await settlePrewarm();
          internals.state = "running";
          internals.client = mockClient;
          finishSpawn({ state: "running", program_format: LANDSCAPE });

          expect(await second).toMatchObject({
            success: false,
            errorCode: "meeting_engine_restart_required",
            data: { state: "running", program_format: LANDSCAPE },
          });
          expect(await first).toEqual({
            success: true,
            data: { state: "running", program_format: LANDSCAPE },
          });
          await settlePrewarm();

          // Everything that was touched was touched for the first start.
          expect(mockStart).toHaveBeenCalledTimes(1);
          expect(spawnHelper).toHaveBeenCalledTimes(1);
          expect(spawnHelper).toHaveBeenCalledWith(LANDSCAPE);
          expect(mockFrameBusCreateWriter).toHaveBeenCalledTimes(2);
          for (const nthCall of [1, 2]) {
            expect(mockFrameBusCreateWriter).toHaveBeenNthCalledWith(
              nthCall,
              expect.objectContaining({ width: 1920, height: 1080 }),
            );
          }
          expect(mockMeetingBackGraphicsInvalidate).toHaveBeenCalledTimes(1);
          expect(mockMeetingFrontGraphicsInvalidate).toHaveBeenCalledTimes(1);
          expect(mockMeetingBackGraphicsConfigureOutputs).toHaveBeenCalledTimes(1);
          expect(mockMeetingBackGraphicsConfigureOutputs).toHaveBeenCalledWith(
            expect.objectContaining({ format: LANDSCAPE }),
          );
          expect(mockClient.virtualCameraStart).toHaveBeenCalledTimes(1);
        });

        it("still reports restart-required if the manager joined another geometry after all", async () => {
          // Guard behind the decision above; the real manager cannot get here.
          mockIsRunning.mockReturnValueOnce(false);
          mockStart.mockResolvedValue({ state: "running", program_format: LANDSCAPE });
          const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

          try {
            const result = await handleMeetingCommand("meeting_engine_start", PORTRAIT);

            expect(result.success).toBe(false);
            expect(result.errorCode).toBe("meeting_engine_restart_required");
            expect(warn).toHaveBeenCalledWith(
              expect.stringContaining("joined a start with another format"),
            );
          } finally {
            warn.mockRestore();
          }
        });
      });

      it.each([
        ["the default frame rate", {}, LANDSCAPE],
        ["the requested frame rate", { fps: 25 }, LANDSCAPE_25],
      ])("pre-warms the graphics planes at the program size and %s for a landscape engine", async (_name, rate, planes) => {
        mockIsRunning.mockReturnValueOnce(false);
        mockStart.mockResolvedValue({ state: "running" });

        await handleMeetingCommand("meeting_engine_start", {
          width: 1920,
          height: 1080,
          ...rate,
        });
        await settlePrewarm();

        expect(mockMeetingBackGraphicsConfigureOutputs).toHaveBeenCalledWith(
          expect.objectContaining({ format: planes }),
        );
        expect(mockMeetingFrontGraphicsConfigureOutputs).toHaveBeenCalledWith(
          expect.objectContaining({ format: planes }),
        );
      });

      it("pre-warms the graphics planes at the canvas size for a portrait engine", async () => {
        mockIsRunning.mockReturnValueOnce(false);
        mockStart.mockResolvedValue({ state: "running", program_format: PORTRAIT });

        await handleMeetingCommand("meeting_engine_start", PORTRAIT);
        await settlePrewarm();

        expect(mockMeetingBackGraphicsConfigureOutputs).toHaveBeenCalledWith(
          expect.objectContaining({ format: PORTRAIT }),
        );
        expect(mockMeetingFrontGraphicsConfigureOutputs).toHaveBeenCalledWith(
          expect.objectContaining({ format: PORTRAIT }),
        );
      });
    });
  });

  describe("meeting_engine_stop", () => {
    it("stops the engine", async () => {
      mockStop.mockResolvedValue({ state: "stopped" });

      const result = await handleMeetingCommand("meeting_engine_stop", {});

      expect(mockStop).toHaveBeenCalled();
      expect(result.success).toBe(true);
    });

    it("stops without asking the recorder unless refuse_if_recording is true", async () => {
      mockStop.mockResolvedValue({ state: "stopped" });

      // Every released web app: no payload, or an empty one.
      for (const payload of [undefined, {}, { refuse_if_recording: false }]) {
        await expect(
          handleMeetingCommand("meeting_engine_stop", payload),
        ).resolves.toEqual({ success: true, data: { state: "stopped" } });
      }

      expect(mockClient.recordingStatus).not.toHaveBeenCalled();
      expect(mockStop).toHaveBeenCalledTimes(3);
    });

    it("stays strict: any other key is an invalid payload", async () => {
      await expect(
        handleMeetingCommand("meeting_engine_stop", { force: true }),
      ).rejects.toThrow("Invalid payload for meeting_engine_stop");
      await expect(
        handleMeetingCommand("meeting_engine_stop", { refuse_if_recording: "yes" }),
      ).rejects.toThrow("Invalid payload for meeting_engine_stop");
      expect(mockStop).not.toHaveBeenCalled();
    });

    describe("with refuse_if_recording", () => {
      const guardedStop = () =>
        handleMeetingCommand("meeting_engine_stop", { refuse_if_recording: true });

      afterEach(() => {
        // An answer that was not consumed must not reach a later test.
        mockClient.recordingStatus.mockReset();
      });

      it("refuses while the helper records and leaves the engine running", async () => {
        mockClient.recordingStatus.mockResolvedValueOnce({
          recording: { active: true, file_path: "/recordings/take.mp4.part" },
        });

        await expect(guardedStop()).resolves.toEqual({
          success: false,
          error:
            "The meeting engine is recording; stop the recording before stopping the engine.",
          errorCode: "meeting_recording_active",
        });
        expect(mockStop).not.toHaveBeenCalled();
      });

      it("refuses when the helper cannot say whether it records", async () => {
        mockClient.recordingStatus.mockRejectedValueOnce(
          new MeetingHelperRequestError("timeout", "Meeting helper request timed out"),
        );

        await expect(guardedStop()).resolves.toEqual({
          success: false,
          error:
            "The recording state of the meeting engine could not be read; the engine was not stopped.",
          errorCode: "meeting_recording_unknown",
        });
        expect(mockStop).not.toHaveBeenCalled();
      });

      it("stops once the helper reports that nothing is recording", async () => {
        mockClient.recordingStatus.mockResolvedValueOnce({
          recording: { active: false },
        });
        mockStop.mockResolvedValue({ state: "stopped" });

        await expect(guardedStop()).resolves.toEqual({
          success: true,
          data: { state: "stopped" },
        });
        expect(mockClient.recordingStatus.mock.invocationCallOrder[0]).toBeLessThan(
          mockStop.mock.invocationCallOrder[0],
        );
      });

      it("stops without asking when no engine runs (nothing can be recording)", async () => {
        mockIsRunning.mockReturnValue(false);
        mockStop.mockResolvedValue({ state: "stopped" });

        await expect(guardedStop()).resolves.toEqual({
          success: true,
          data: { state: "stopped" },
        });
        expect(mockClient.recordingStatus).not.toHaveBeenCalled();
      });
    });
  });

  describe("engine-dependent commands", () => {
    it("fails when the engine is not running", async () => {
      mockIsRunning.mockReturnValue(false);

      await expect(
        handleMeetingCommand("meeting_camera_list", {}),
      ).rejects.toThrow("Meeting engine is not running");
      await expect(
        handleMeetingCommand("meeting_screen_start", { source_id: "display:1" }),
      ).rejects.toThrow("Meeting engine is not running");
    });

    it("lists cameras via the client", async () => {
      mockClient.listCameras.mockResolvedValue([{ index: 0 }]);

      const result = await handleMeetingCommand("meeting_camera_list", {});

      expect(result.success).toBe(true);
      expect(result.data).toEqual([{ index: 0 }]);
    });

    it("adds the rotation the bridge stores to every camera of the list", async () => {
      mockClient.listCameras.mockResolvedValue([
        { camera_index: 0, stable_key: "cam-a", uhd_fps: [] },
        { camera_index: 1, stable_key: "cam-b" },
      ]);
      mockRotationGet.mockImplementation((stableKey) => (stableKey === "cam-a" ? 90 : 0));

      const result = await handleMeetingCommand("meeting_camera_list", {});

      expect(result.data).toEqual([
        { camera_index: 0, stable_key: "cam-a", uhd_fps: [], rotation: 90 },
        { camera_index: 1, stable_key: "cam-b", rotation: 0 },
      ]);
    });

    it("returns structured camera errors from the helper", async () => {
      mockClient.listCameras.mockRejectedValue(
        new MeetingHelperRequestError(
          "camera_permission_denied",
          "Camera permission was not granted.",
        ),
      );

      const result = await handleMeetingCommand("meeting_camera_list", {});

      expect(result).toEqual({
        success: false,
        error: "Camera permission was not granted.",
        errorCode: "camera_permission_denied",
      });
    });

    it("returns a pending camera permission state before listing cameras", async () => {
      mockClient.getState.mockResolvedValue({
        camera_permission_status: "prompt_requested",
      });

      const result = await handleMeetingCommand("meeting_camera_list", {});

      expect(mockClient.listCameras).not.toHaveBeenCalled();
      expect(result).toEqual({
        success: false,
        error: "Camera permission request is still pending.",
        errorCode: "camera_permission_pending",
      });
    });

    it("returns structured camera start permission errors from the helper", async () => {
      mockClient.cameraStart.mockRejectedValue(
        new MeetingHelperRequestError(
          "camera_permission_denied",
          "Camera permission was not granted.",
        ),
      );

      const result = await handleMeetingCommand("meeting_camera_start", {});

      expect(result).toEqual({
        success: false,
        error: "Camera permission was not granted.",
        errorCode: "camera_permission_denied",
      });
    });

    it("lists screen sources via the client", async () => {
      mockClient.screenList.mockResolvedValue({
        sources: [{ source_id: "display:1", title: "Display 1" }],
        capabilities: { supported: true },
      });

      const result = await handleMeetingCommand("meeting_screen_list", {});

      expect(result).toEqual({
        success: true,
        data: {
          sources: [{ source_id: "display:1", title: "Display 1" }],
          capabilities: { supported: true },
        },
      });
    });

    it("starts screen sharing and requests a status publish", async () => {
      mockClient.screenStart.mockResolvedValue({
        ok: true,
        source_id: "display:1",
        kind: "display",
        width: 1920,
        height: 1080,
        reopened: false,
      });

      const result = await handleMeetingCommand("meeting_screen_start", {
        source_id: "display:1",
        include_cursor: true,
        future_field: "strip-me",
      });

      expect(result.success).toBe(true);
      expect(mockClient.screenStart).toHaveBeenCalledWith({
        source_id: "display:1",
        include_cursor: true,
      });
      expect(mockRequestStatusPublish).toHaveBeenCalledWith("screen_start");
    });

    it("returns structured screen start errors from the helper", async () => {
      mockClient.screenStart.mockRejectedValue(
        new MeetingHelperRequestError(
          "screen_source_not_found",
          "Screen source not found.",
        ),
      );

      const result = await handleMeetingCommand("meeting_screen_start", {
        source_id: "missing",
      });

      expect(result).toEqual({
        success: false,
        error: "Screen source not found.",
        errorCode: "screen_source_not_found",
      });
    });

    it("rejects invalid screen start payloads", async () => {
      await expect(
        handleMeetingCommand("meeting_screen_start", { source_id: "" }),
      ).rejects.toThrow("Invalid payload for meeting_screen_start");
      expect(mockClient.screenStart).not.toHaveBeenCalled();
    });

    it("picks a screen source and requests a status publish", async () => {
      mockClient.screenPick.mockResolvedValue({
        ok: true,
        picker_pending: true,
      });

      const result = await handleMeetingCommand("meeting_screen_pick", {
        include_cursor: false,
      });

      expect(result).toEqual({
        success: true,
        data: { ok: true, picker_pending: true },
      });
      expect(mockClient.screenPick).toHaveBeenCalledWith({
        include_cursor: false,
      });
      expect(mockRequestStatusPublish).toHaveBeenCalledWith("screen_pick");
    });

    it("stops screen sharing and requests a status publish", async () => {
      mockClient.screenStop.mockResolvedValue({ ok: true });

      const result = await handleMeetingCommand("meeting_screen_stop", {});

      expect(result).toEqual({ success: true, data: { ok: true } });
      expect(mockRequestStatusPublish).toHaveBeenCalledWith("screen_stop");
    });

    it("forwards keyer configuration", async () => {
      mockClient.keyerConfigure.mockResolvedValue({ enabled: true });

      const result = await handleMeetingCommand("meeting_keyer_configure", {
        enabled: true,
        model: "vision_person_segmentation",
        background_type: "mode",
        background_mode: "transparent",
        background_template_id: null,
        background_template_name: "Default background",
        quality_mode: "accurate",
        performance_mode: "balanced",
        mask_erode_px: 0.5,
        mask_dilate_px: 0,
        mask_feather_px: 0,
        dynamic_dilation: false,
        temporal_blend_enabled: false,
        edge_stabilization_enabled: true,
        edge_stabilization_strength: 0.35,
        fresh_mask_age_ms: 60,
        max_mask_age_ms: 220,
      });

      expect(mockClient.keyerConfigure).toHaveBeenCalledWith({
        enabled: true,
        model: "vision_person_segmentation",
        background_type: "mode",
        background_mode: "transparent",
        background_template_id: null,
        background_template_name: "Default background",
        quality_mode: "accurate",
        performance_mode: "balanced",
        mask_erode_px: 0.5,
        mask_dilate_px: 0,
        mask_feather_px: 0,
        dynamic_dilation: false,
        temporal_blend_enabled: false,
        edge_stabilization_enabled: true,
        edge_stabilization_strength: 0.35,
        fresh_mask_age_ms: 60,
        max_mask_age_ms: 220,
      });
      expect(result.success).toBe(true);
      expect(mockRequestStatusPublish).toHaveBeenCalledWith("keyer_configure");
    });

    describe("keying frame-rate limit", () => {
      const programAt = (fps: number) => ({ width: 1920, height: 1080, fps });

      beforeEach(() => {
        mockGetMeetingCapabilities.mockReturnValue(KEYER_LIMIT_CAPABILITIES);
        mockClient.keyerConfigure.mockResolvedValue({ settings: {} });
      });

      it.each([50, 60])(
        "refuses to turn keying on while the program runs at %i fps, before anything is touched",
        async (fps) => {
          mockGetProgramFormat.mockReturnValue(programAt(fps));

          const result = await handleMeetingCommand("meeting_keyer_configure", {
            enabled: true,
            background_mode: "transparent",
          });

          expect(result).toEqual({
            success: false,
            error: `Keying runs at up to 30 fps; the meeting program runs at ${fps} fps.`,
            errorCode: "meeting_keyer_fps_unsupported",
            data: { program_fps: fps, keyer_max_fps: 30 },
          });
          expect(mockClient.keyerConfigure).not.toHaveBeenCalled();
          expect(mockNoteKeyerConfigured).not.toHaveBeenCalled();
          expect(mockRequestStatusPublish).not.toHaveBeenCalled();
        },
      );

      it.each([25, 30])("turns keying on at %i fps", async (fps) => {
        mockGetProgramFormat.mockReturnValue(programAt(fps));

        const result = await handleMeetingCommand("meeting_keyer_configure", {
          enabled: true,
        });

        expect(result.success).toBe(true);
        expect(mockClient.keyerConfigure).toHaveBeenCalledWith({ enabled: true });
        expect(mockNoteKeyerConfigured).toHaveBeenCalledWith({ enabled: true });
      });

      it.each([
        ["keying off", { enabled: false, background_mode: "transparent" }],
        ["no keying switch", { background_asset_id: "asset-1", quality_mode: "fast" }],
      ])("forwards a patch with %s at 60 fps", async (_label, patch) => {
        mockGetProgramFormat.mockReturnValue(programAt(60));

        const result = await handleMeetingCommand("meeting_keyer_configure", patch);

        expect(result.success).toBe(true);
        expect(mockClient.keyerConfigure).toHaveBeenCalledWith(patch);
      });

      it("knows no limit when the capability block carries none", async () => {
        mockGetMeetingCapabilities.mockReturnValue(HIGH_FPS_CAPABILITIES);
        mockGetProgramFormat.mockReturnValue(programAt(60));

        const result = await handleMeetingCommand("meeting_keyer_configure", {
          enabled: true,
        });

        expect(result.success).toBe(true);
      });
    });

    describe("keying resolution limit (4K, ADR-0010 addendum)", () => {
      const UHD_PROGRAM = { width: 3840, height: 2160, fps: 30 };

      beforeEach(() => {
        mockGetMeetingCapabilities.mockReturnValue(UHD_CAPABILITIES);
        mockClient.keyerConfigure.mockResolvedValue({ settings: {} });
      });

      it.each([25, 30])(
        "refuses to turn keying on while a 4K program runs at %i fps, before the helper is asked",
        async (fps) => {
          mockGetProgramFormat.mockReturnValue({ ...UHD_PROGRAM, fps });

          const result = await handleMeetingCommand("meeting_keyer_configure", {
            enabled: true,
            background_mode: "transparent",
          });

          expect(result).toEqual({
            success: false,
            error: "Keying runs at up to 1080 lines; the meeting program has 2160.",
            errorCode: "meeting_keyer_resolution_unsupported",
            data: { program_height: 2160, keyer_max_height: 1080 },
          });
          expect(mockClient.keyerConfigure).not.toHaveBeenCalled();
          expect(mockNoteKeyerConfigured).not.toHaveBeenCalled();
          expect(mockRequestStatusPublish).not.toHaveBeenCalled();
        },
      );

      it("reports the resolution before the frame rate", async () => {
        mockGetProgramFormat.mockReturnValue({ ...UHD_PROGRAM, fps: 60 });

        const result = await handleMeetingCommand("meeting_keyer_configure", {
          enabled: true,
        });

        expect(result.errorCode).toBe("meeting_keyer_resolution_unsupported");
        expect(mockClient.keyerConfigure).not.toHaveBeenCalled();
      });

      it("still refuses a 1080p program above the frame-rate limit with the frame-rate code", async () => {
        mockGetProgramFormat.mockReturnValue({ width: 1920, height: 1080, fps: 60 });

        const result = await handleMeetingCommand("meeting_keyer_configure", {
          enabled: true,
        });

        expect(result.errorCode).toBe("meeting_keyer_fps_unsupported");
      });

      it.each([
        ["a 1080p landscape program", { width: 1920, height: 1080, fps: 30 }],
        ["a portrait program", { width: 1080, height: 1920, fps: 30 }],
      ])("turns keying on for %s", async (_label, format) => {
        mockGetProgramFormat.mockReturnValue(format);

        const result = await handleMeetingCommand("meeting_keyer_configure", {
          enabled: true,
        });

        expect(result.success).toBe(true);
        expect(mockClient.keyerConfigure).toHaveBeenCalledWith({ enabled: true });
      });

      it.each([
        ["keying off", { enabled: false, background_mode: "transparent" }],
        ["no keying switch", { background_asset_id: "asset-1", quality_mode: "fast" }],
      ])("forwards a patch with %s on a 4K program", async (_label, patch) => {
        mockGetProgramFormat.mockReturnValue(UHD_PROGRAM);

        const result = await handleMeetingCommand("meeting_keyer_configure", patch);

        expect(result.success).toBe(true);
        expect(mockClient.keyerConfigure).toHaveBeenCalledWith(patch);
      });

      it("knows no size limit when the capability block carries none", async () => {
        mockGetMeetingCapabilities.mockReturnValue(KEYER_LIMIT_CAPABILITIES);
        mockGetProgramFormat.mockReturnValue(UHD_PROGRAM);

        const result = await handleMeetingCommand("meeting_keyer_configure", {
          enabled: true,
        });

        expect(result.success).toBe(true);
      });
    });

    it("forwards automatic keyer configuration without forcing a model", async () => {
      mockClient.keyerConfigure.mockResolvedValue({ enabled: true });

      const result = await handleMeetingCommand("meeting_keyer_configure", {
        enabled: true,
        performance_mode: "balanced",
        mask_erode_px: 0.5,
        mask_feather_px: 1,
        edge_stabilization_enabled: true,
        edge_stabilization_strength: 0.5,
        background_type: "mode",
        background_mode: "transparent",
      });

      expect(mockClient.keyerConfigure).toHaveBeenCalledWith({
        enabled: true,
        performance_mode: "balanced",
        mask_erode_px: 0.5,
        mask_feather_px: 1,
        edge_stabilization_enabled: true,
        edge_stabilization_strength: 0.5,
        background_type: "mode",
        background_mode: "transparent",
      });
      expect(mockClient.keyerConfigure.mock.calls[0]?.[0]).not.toHaveProperty(
        "model",
      );
      expect(result.success).toBe(true);
    });

    it("forwards background identity fields and strips unknown keys", async () => {
      mockClient.keyerConfigure.mockResolvedValue({ enabled: true });

      const result = await handleMeetingCommand("meeting_keyer_configure", {
        background_asset_id: "asset-1",
        background_template_id: "template-1",
        unknown_key: "strip-me",
      });

      expect(mockClient.keyerConfigure).toHaveBeenCalledWith({
        background_asset_id: "asset-1",
        background_template_id: "template-1",
      });
      expect(mockClient.keyerConfigure.mock.calls[0]?.[0]).not.toHaveProperty(
        "unknown_key",
      );
      expect(result.success).toBe(true);
    });

    it("accepts conference_mode from older web apps and strips it before the helper", async () => {
      mockClient.keyerConfigure.mockResolvedValue({ enabled: false });

      const result = await handleMeetingCommand("meeting_keyer_configure", {
        enabled: false,
        conference_mode: true,
      });

      expect(result.success).toBe(true);
      expect(mockClient.keyerConfigure).toHaveBeenCalledWith({ enabled: false });
      expect(mockNoteKeyerConfigured).toHaveBeenCalledWith({ enabled: false });
    });

    it("rejects invalid keyer configuration", async () => {
      await expect(
        handleMeetingCommand("meeting_keyer_configure", {
          enabled: true,
          model: "unknown",
        }),
      ).rejects.toThrow("Invalid payload for meeting_keyer_configure");

      await expect(
        handleMeetingCommand("meeting_keyer_configure", {
          mask_erode_px: 3.5,
        }),
      ).rejects.toThrow("Invalid payload for meeting_keyer_configure");

      await expect(
        handleMeetingCommand("meeting_keyer_configure", {
          edge_stabilization_strength: 1.5,
        }),
      ).rejects.toThrow("Invalid payload for meeting_keyer_configure");

      await expect(
        handleMeetingCommand("meeting_keyer_configure", {
          fresh_mask_age_ms: 240,
          max_mask_age_ms: 220,
        }),
      ).rejects.toThrow("Invalid payload for meeting_keyer_configure");

      await expect(
        handleMeetingCommand("meeting_keyer_configure", {
          performance_mode: "turbo",
        }),
      ).rejects.toThrow("Invalid payload for meeting_keyer_configure");

      expect(mockClient.keyerConfigure).not.toHaveBeenCalled();
    });

    it("updates program sections", async () => {
      mockClient.programUpdate.mockResolvedValue({ enabled: true });

      const result = await handleMeetingCommand("meeting_program_update", {
        section: "cornerbug",
        values: { enabled: true },
      });

      expect(mockClient.programUpdate).toHaveBeenCalledWith("cornerbug", {
        enabled: true,
      });
      expect(result.success).toBe(true);
      expect(mockRequestStatusPublish).toHaveBeenCalledWith("program_update");
    });

    it("meeting_program_update requests a status publish", async () => {
      mockClient.programUpdate.mockResolvedValue({ ok: true });

      const result = await handleMeetingCommand("meeting_program_update", {
        section: "graphics",
        values: { enabled: true },
      });

      expect(result.success).toBe(true);
      expect(mockRequestStatusPublish).toHaveBeenCalledWith("program_update");
    });

    it("updates camera render settings", async () => {
      mockClient.programUpdate.mockResolvedValue({ mirror: false });

      const result = await handleMeetingCommand("meeting_program_update", {
        section: "camera",
        values: { mirror: false },
      });

      expect(mockClient.programUpdate).toHaveBeenCalledWith("camera", {
        mirror: false,
      });
      expect(result.success).toBe(true);
      expect(mockRequestStatusPublish).toHaveBeenCalledWith("program_update");
    });

    it("rejects unknown program sections", async () => {
      await expect(
        handleMeetingCommand("meeting_program_update", {
          section: "unknown",
          values: {},
        }),
      ).rejects.toThrow("Invalid payload for meeting_program_update");
    });

  });

  describe("meeting_output_configure", () => {
    it("starts the framebus output", async () => {
      mockClient.framebusStart.mockResolvedValue({ running: true });

      const result = await handleMeetingCommand("meeting_output_configure", {
        target: "framebus",
        action: "start",
      });

      expect(mockClient.framebusStart).toHaveBeenCalled();
      expect(result.success).toBe(true);
    });

    it("starts the virtual camera with elevation allowed on explicit operator request", async () => {
      mockClient.virtualCameraStart.mockResolvedValue({ active: true });

      const result = await handleMeetingCommand("meeting_output_configure", {
        target: "virtual_camera",
        action: "start",
      });

      expect(result.success).toBe(true);
      // Only the explicit start may raise the one-shot UAC prompt.
      expect(mockClient.virtualCameraStart).toHaveBeenCalledWith();
      expect(mockRequestStatusPublish).toHaveBeenCalledWith("vcam_start");
    });

    it("stops the virtual camera and requests a status publish", async () => {
      mockClient.virtualCameraStop.mockResolvedValue({ active: false });

      const result = await handleMeetingCommand("meeting_output_configure", {
        target: "virtual_camera",
        action: "stop",
      });

      expect(result.success).toBe(true);
      expect(mockRequestStatusPublish).toHaveBeenCalledWith("vcam_stop");
    });

    it("configures the virtual camera", async () => {
      mockClient.virtualCameraConfigure.mockResolvedValue({});

      const result = await handleMeetingCommand("meeting_output_configure", {
        target: "virtual_camera",
        action: "configure",
        settings: { fps: 30 },
      });

      expect(mockClient.virtualCameraConfigure).toHaveBeenCalledWith({
        fps: 30,
      });
      expect(result.success).toBe(true);
    });
  });

  describe("meeting_camera_rotation_set (ADR-0010 addendum 2026-11-26)", () => {
    beforeEach(() => {
      mockGetMeetingCapabilities.mockReturnValue({ ...BASE_CAPABILITIES, camera_rotation: true });
    });

    it("stores the rotation and hands it to the running helper", async () => {
      mockClient.cameraRotationSet.mockResolvedValue({
        ok: true,
        stable_key: "cam-a",
        rotation: 90,
        reopened: true,
      });

      const result = await handleMeetingCommand("meeting_camera_rotation_set", {
        stable_key: "cam-a",
        rotation: 90,
      });

      expect(mockRotationSet).toHaveBeenCalledWith("cam-a", 90);
      expect(mockClient.cameraRotationSet).toHaveBeenCalledWith({
        stable_key: "cam-a",
        rotation: 90,
      });
      expect(result).toEqual({
        success: true,
        data: { stable_key: "cam-a", rotation: 90, applied: true, reopened: true },
      });
      expect(mockRequestStatusPublish).toHaveBeenCalledWith("camera_rotation_set");
    });

    it("stores the rotation without a running engine (applied from the next start)", async () => {
      mockIsRunning.mockReturnValue(false);

      const result = await handleMeetingCommand("meeting_camera_rotation_set", {
        stable_key: "cam-a",
        rotation: 270,
      });

      expect(mockRotationSet).toHaveBeenCalledWith("cam-a", 270);
      expect(mockClient.cameraRotationSet).not.toHaveBeenCalled();
      expect(result).toEqual({
        success: true,
        data: { stable_key: "cam-a", rotation: 270, applied: false, reopened: false },
      });
    });

    it.each([
      ["a rotation of 45", { stable_key: "cam-a", rotation: 45 }],
      ["a rotation as text", { stable_key: "cam-a", rotation: "90" }],
      ["no stable_key", { rotation: 90 }],
      ["an empty stable_key", { stable_key: "", rotation: 90 }],
      ["an unknown field", { stable_key: "cam-a", rotation: 90, camera_index: 0 }],
    ])("refuses %s", async (_name, payload) => {
      await expect(
        handleMeetingCommand("meeting_camera_rotation_set", payload),
      ).rejects.toThrow("Invalid payload for meeting_camera_rotation_set");
      expect(mockRotationSet).not.toHaveBeenCalled();
    });

    it("is refused where the platform has no camera rotation", async () => {
      mockGetMeetingCapabilities.mockReturnValue(BASE_CAPABILITIES);

      const result = await handleMeetingCommand("meeting_camera_rotation_set", {
        stable_key: "cam-a",
        rotation: 90,
      });

      expect(result).toMatchObject({
        success: false,
        errorCode: "meeting_camera_rotation_unsupported",
      });
      expect(mockRotationSet).not.toHaveBeenCalled();
    });

    it("returns the helper's error code when the helper refuses", async () => {
      mockClient.cameraRotationSet.mockRejectedValue(
        new MeetingHelperRequestError("camera_reopen_failed", "Camera could not be opened again."),
      );

      const result = await handleMeetingCommand("meeting_camera_rotation_set", {
        stable_key: "cam-a",
        rotation: 90,
      });

      expect(result).toEqual({
        success: false,
        error: "Camera could not be opened again.",
        errorCode: "camera_reopen_failed",
      });
      // The rotation is stored and applied; the camera may now be off, so
      // every client reads the new state.
      expect(mockRotationSet).toHaveBeenCalledWith("cam-a", 90);
      expect(mockRequestStatusPublish).toHaveBeenCalledWith("camera_rotation_set");
    });
  });

  describe("meeting_camera_start recapture", () => {
    it("passes recapture through to the helper", async () => {
      mockClient.cameraStart.mockResolvedValue({ ok: true, reopened: true });

      await handleMeetingCommand("meeting_camera_start", {
        stable_key: "cam-a",
        recapture: true,
      });

      expect(mockClient.cameraStart).toHaveBeenCalledWith(
        expect.objectContaining({ stable_key: "cam-a", recapture: true }),
      );
    });

    it("refuses a non-boolean recapture", async () => {
      await expect(
        handleMeetingCommand("meeting_camera_start", { stable_key: "cam-a", recapture: "yes" }),
      ).rejects.toThrow("Invalid payload for meeting_camera_start");
    });
  });

  describe("meeting_graphics_configure_outputs", () => {
    it("configures the meeting graphics manager for renderer FrameBus output", async () => {
      const result = await handleMeetingCommand(
        "meeting_graphics_configure_outputs",
        {
          width: 1280,
          height: 720,
          fps: 30,
        },
      );

      expect(result.success).toBe(true);
      expect(mockMeetingBackGraphicsConfigureOutputs).toHaveBeenCalledWith({
        outputKey: "framebus",
        targets: {},
        format: { width: 1280, height: 720, fps: 30 },
        range: "full",
        colorspace: "rec709",
      });
      expect(mockMeetingFrontGraphicsConfigureOutputs).toHaveBeenCalledWith({
        outputKey: "framebus",
        targets: {},
        format: { width: 1280, height: 720, fps: 30 },
        range: "full",
        colorspace: "rec709",
      });
      expect(result.data).toMatchObject({
        framebusName: "bfy-meet-gfx-front",
        framebusNames: {
          back: "bfy-meet-gfx-back",
          front: "bfy-meet-gfx-front",
        },
        width: 1280,
        height: 720,
        fps: 30,
      });
    });

    it("follows a portrait engine when the request is landscape", async () => {
      mockGetProgramFormat.mockReturnValue({ width: 1080, height: 1920, fps: 30 });

      const result = await handleMeetingCommand(
        "meeting_graphics_configure_outputs",
        { width: 1920, height: 1080, fps: 25 },
      );

      expect(mockMeetingBackGraphicsConfigureOutputs).toHaveBeenCalledWith(
        expect.objectContaining({ format: { width: 1080, height: 1920, fps: 30 } }),
      );
      expect(mockMeetingFrontGraphicsConfigureOutputs).toHaveBeenCalledWith(
        expect.objectContaining({ format: { width: 1080, height: 1920, fps: 30 } }),
      );
      // The response reports what was configured, not what was asked for.
      expect(result.data).toMatchObject({ width: 1080, height: 1920, fps: 30 });
    });

    it("follows a landscape engine when the request is portrait", async () => {
      mockGetProgramFormat.mockReturnValue({ width: 1280, height: 720, fps: 30 });

      const result = await handleMeetingCommand(
        "meeting_graphics_configure_outputs",
        { width: 1080, height: 1920, fps: 24 },
      );

      expect(result.data).toMatchObject({ width: 1280, height: 720, fps: 30 });
    });

    it("follows a 4K engine when a stale client asks for 1080p planes (ADR-0010 addendum 2026-11-26)", async () => {
      mockGetProgramFormat.mockReturnValue({ width: 3840, height: 2160, fps: 30 });

      const result = await handleMeetingCommand(
        "meeting_graphics_configure_outputs",
        { width: 1920, height: 1080, fps: 30 },
      );

      expect(mockMeetingBackGraphicsConfigureOutputs).toHaveBeenCalledWith(
        expect.objectContaining({ format: { width: 3840, height: 2160, fps: 30 } }),
      );
      expect(mockMeetingFrontGraphicsConfigureOutputs).toHaveBeenCalledWith(
        expect.objectContaining({ format: { width: 3840, height: 2160, fps: 30 } }),
      );
      expect(result.data).toMatchObject({ width: 3840, height: 2160, fps: 30 });
    });

    it("follows the engine frame rate when the size already matches", async () => {
      mockGetProgramFormat.mockReturnValue({ width: 1920, height: 1080, fps: 50 });

      const result = await handleMeetingCommand(
        "meeting_graphics_configure_outputs",
        { width: 1920, height: 1080, fps: 30 },
      );

      expect(result.data).toMatchObject({ width: 1920, height: 1080, fps: 50 });
    });

    it("keeps the requested format while the engine is not running", async () => {
      mockGetProgramFormat.mockReturnValue(null);

      const result = await handleMeetingCommand(
        "meeting_graphics_configure_outputs",
        { width: 720, height: 1280, fps: 23 },
      );

      expect(result.data).toMatchObject({ width: 720, height: 1280, fps: 23 });
    });
  });

  describe("process FrameBus env while the meeting planes configure", () => {
    // The env belongs to the Studio manager: its first output apply resolves
    // the bus name from it and its output helpers read it at spawn. A meeting
    // configure spans awaited renderer cold starts, so the env is sampled
    // INSIDE the awaited plane configures, not only after the command.
    const FRAMEBUS_ENV_KEYS = [
      "BRIDGE_FRAMEBUS_NAME",
      "BRIDGE_FRAMEBUS_SLOT_COUNT",
      "BRIDGE_FRAMEBUS_PIXEL_FORMAT",
    ] as const;
    type FrameBusEnvT = Record<(typeof FRAMEBUS_ENV_KEYS)[number], string | undefined>;
    const STUDIO_ENV: FrameBusEnvT = {
      BRIDGE_FRAMEBUS_NAME: "studio-bus",
      BRIDGE_FRAMEBUS_SLOT_COUNT: "4",
      BRIDGE_FRAMEBUS_PIXEL_FORMAT: "1",
    };
    const UNSET_ENV: FrameBusEnvT = {
      BRIDGE_FRAMEBUS_NAME: undefined,
      BRIDGE_FRAMEBUS_SLOT_COUNT: undefined,
      BRIDGE_FRAMEBUS_PIXEL_FORMAT: undefined,
    };
    const MEETING_BUS_NAMES = ["bfy-meet-gfx-back", "bfy-meet-gfx-front"];
    const STUDIO_OUTPUT_CONFIG = {
      version: 1,
      outputKey: "video_sdi" as const,
      targets: { output1Id: "decklink-1" },
      format: { width: 1920, height: 1080, fps: 50 },
      range: "legal" as const,
      colorspace: "auto" as const,
    };

    const readFrameBusEnv = (): FrameBusEnvT =>
      Object.fromEntries(
        FRAMEBUS_ENV_KEYS.map((key) => [key, process.env[key]]),
      ) as FrameBusEnvT;
    const writeFrameBusEnv = (env: FrameBusEnvT): void => {
      for (const key of FRAMEBUS_ENV_KEYS) {
        const value = env[key];
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    };
    const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

    type ObservationT = {
      plane: "back" | "front";
      env: FrameBusEnvT;
      /** Bus name a first Studio output apply would resolve at this moment. */
      studioBusName: string;
    };

    /**
     * Replaces both plane configures with an awaited cold start that records,
     * before and after an event-loop turn, what the Studio side would see.
     */
    function observePlaneConfigures(frontError?: Error): {
      observations: ObservationT[];
      frontSettled: Promise<void>;
    } {
      const observations: ObservationT[] = [];
      let settleFront!: () => void;
      const frontSettled = new Promise<void>((resolve) => {
        settleFront = resolve;
      });
      const observe = (plane: ObservationT["plane"]) => async () => {
        const sample = () =>
          observations.push({
            plane,
            env: readFrameBusEnv(),
            studioBusName: buildFrameBusConfig(STUDIO_OUTPUT_CONFIG, null).name,
          });
        sample();
        await nextTurn();
        sample();
        if (plane === "front") {
          settleFront();
          if (frontError) {
            throw frontError;
          }
        }
      };
      mockMeetingBackGraphicsConfigureOutputs.mockImplementationOnce(observe("back"));
      mockMeetingFrontGraphicsConfigureOutputs.mockImplementationOnce(observe("front"));
      return { observations, frontSettled };
    }

    function expectStudioEnvUntouched(
      observations: ObservationT[],
      env: FrameBusEnvT,
    ): void {
      expect(observations.map((observation) => observation.plane)).toEqual([
        "back",
        "back",
        "front",
        "front",
      ]);
      for (const observation of observations) {
        expect(observation.env).toEqual(env);
        expect(MEETING_BUS_NAMES).not.toContain(observation.studioBusName);
        if (env.BRIDGE_FRAMEBUS_NAME) {
          expect(observation.studioBusName).toBe(env.BRIDGE_FRAMEBUS_NAME);
        } else {
          expect(observation.studioBusName).toMatch(
            /^broadify-framebus-[a-f0-9]{12}$/,
          );
        }
      }
      expect(readFrameBusEnv()).toEqual(env);
    }

    const CASES: Array<{ label: string; env: FrameBusEnvT; fails: boolean; width: number }> = [
      { label: "env set by Studio", env: STUDIO_ENV, fails: false, width: 1290 },
      { label: "env unset", env: UNSET_ENV, fails: false, width: 1291 },
      { label: "env set by Studio, configure fails", env: STUDIO_ENV, fails: true, width: 1292 },
      { label: "env unset, configure fails", env: UNSET_ENV, fails: true, width: 1293 },
    ];

    afterEach(() => {
      writeFrameBusEnv(UNSET_ENV);
    });

    describe.each(CASES)("$label", ({ env, fails, width }) => {
      it("meeting_graphics_configure_outputs never changes it", async () => {
        writeFrameBusEnv(env);
        const { observations } = observePlaneConfigures(
          fails ? new Error("front failed") : undefined,
        );

        // A width no other test configures, so the idempotence cache of the
        // handler cannot skip the plane configures.
        const command = handleMeetingCommand("meeting_graphics_configure_outputs", {
          width,
          height: 720,
          fps: 30,
        });
        if (fails) {
          await expect(command).rejects.toThrow("front failed");
        } else {
          await expect(command).resolves.toMatchObject({ success: true });
        }

        expectStudioEnvUntouched(observations, env);
      });

      it("the engine-start pre-warm never changes it", async () => {
        writeFrameBusEnv(env);
        const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
        try {
          mockIsRunning.mockReturnValue(false);
          mockStart.mockResolvedValue({ state: "running", port: 9100 });
          const { observations, frontSettled } = observePlaneConfigures(
            fails ? new Error("front failed") : undefined,
          );

          const result = await handleMeetingCommand("meeting_engine_start", {});
          // The pre-warm runs detached from the engine start.
          await frontSettled;
          await nextTurn();

          expect(result.success).toBe(true);
          expectStudioEnvUntouched(observations, env);
          if (fails) {
            expect(warn).toHaveBeenCalledWith(
              expect.stringContaining("graphics renderer pre-warm failed: front failed"),
            );
          }
        } finally {
          warn.mockRestore();
        }
      });
    });
  });

  describe("meeting recording commands", () => {
    it("lists microphones via the client", async () => {
      mockClient.recordingMicrophones.mockResolvedValue({
        microphones: [{ device_id: "m1", label: "Mic 1", is_default: true }],
      });

      const result = await handleMeetingCommand(
        "meeting_recording_microphones",
        {},
      );

      expect(result.success).toBe(true);
      expect(result.data).toEqual({
        microphones: [{ device_id: "m1", label: "Mic 1", is_default: true }],
      });
    });

    it("returns the picked path for meeting_recording_pick_path", async () => {
      mockPickRecordingSavePath.mockResolvedValue("/Users/x/Movies/rec.mp4");

      const result = await handleMeetingCommand("meeting_recording_pick_path", {
        default_name: "rec.mp4",
        locale: "en",
      });

      expect(mockPickRecordingSavePath).toHaveBeenCalledWith("rec.mp4", "en", "mp4");
      expect(result).toEqual({
        success: true,
        data: { cancelled: false, file_path: "/Users/x/Movies/rec.mp4" },
      });
    });

    describe("recording codec", () => {
      const RECORDING_CAPABILITY = {
        ...HIGH_FPS_CAPABILITIES,
        recording_probe: "done",
        recording: {
          codecs: [
            { codec: "h264", container: "mp4", max_height: 1080, max_fps: 60 },
            { codec: "hevc", container: "mp4", max_height: 1080, max_fps: 30 },
            { codec: "prores_422", container: "mov", max_height: 1080, max_fps: 60 },
          ],
          upload_copy: false,
        },
      };
      const PROBE = { backend: "videotoolbox", encoders: [] };

      /** One request per command that carries a codec. */
      const codecRequests = (codec: string, extension: string) =>
        [
          ["meeting_recording_pick_path", { codec }],
          ["meeting_recording_start", { file_path: `/Users/x/rec.${extension}`, codec }],
          ["meeting_recording_toggle", { codec }],
        ] as const;

      const expectRefusedEverywhere = async (
        codec: string,
        extension: string,
        refusal: { error: string; reason: string },
      ) => {
        for (const [command, payload] of codecRequests(codec, extension)) {
          mockClient.recordingStatus.mockResolvedValue({ recording: { active: false } });
          const result = await handleMeetingCommand(command, payload);
          expect(result).toEqual({
            success: false,
            error: refusal.error,
            errorCode: "meeting_recording_codec_unsupported",
            data: { codec, reason: refusal.reason },
          });
        }
        expect(mockPickRecordingSavePath).not.toHaveBeenCalled();
        expect(mockClient.recordingStart).not.toHaveBeenCalled();
        expect(mockNotifyRecordingChanged).not.toHaveBeenCalled();
      };

      it("picks a path with the extension of an advertised codec's container", async () => {
        mockGetMeetingCapabilities.mockReturnValue(RECORDING_CAPABILITY);
        mockPickRecordingSavePath.mockResolvedValue("/Users/x/Movies/rec.mov");

        await handleMeetingCommand("meeting_recording_pick_path", {
          codec: "prores_422",
        });

        expect(mockPickRecordingSavePath).toHaveBeenCalledWith("meeting.mp4", "de", "mov");
      });

      it("starts with an advertised codec and hands it to the helper", async () => {
        mockGetMeetingCapabilities.mockReturnValue(RECORDING_CAPABILITY);
        mockGetRecordingProbe.mockReturnValue(PROBE);
        mockGetRecordingProbeState.mockReturnValue("done");
        mockClient.recordingStart.mockResolvedValue({ recording: { active: true } });

        const result = await handleMeetingCommand("meeting_recording_start", {
          file_path: "/Users/x/Movies/rec.mov",
          codec: "prores_422",
        });

        expect(result.success).toBe(true);
        // The capability is derived from the probe of the manager.
        expect(mockGetMeetingCapabilities).toHaveBeenCalledWith({
          recordingProbe: PROBE,
          recordingProbeState: "done",
        });
        expect(mockClient.recordingStart).toHaveBeenCalledWith({
          file_path: "/Users/x/Movies/rec.mov",
          codec: "prores_422",
        });
      });

      it("decides on the probe attempt in flight instead of the state before it", async () => {
        // A key press right after the bridge started: the probe has no result
        // yet. The gate waits for the attempt and reads the result after it.
        let finishProbe!: () => void;
        mockAwaitRecordingProbe.mockReturnValue(
          new Promise<null>((resolve) => {
            finishProbe = () => {
              mockGetRecordingProbe.mockReturnValue(PROBE);
              mockGetRecordingProbeState.mockReturnValue("done");
              resolve(null);
            };
          }),
        );
        mockGetMeetingCapabilities.mockImplementation(
          (deps?: { recordingProbe?: unknown }) =>
            deps?.recordingProbe ? RECORDING_CAPABILITY : BASE_CAPABILITIES,
        );
        mockClient.recordingStatus.mockResolvedValue({ recording: { active: false } });
        mockClient.recordingStart.mockResolvedValue({ recording: { active: true } });

        const toggled = handleMeetingCommand("meeting_recording_toggle", {
          codec: "prores_422",
        });
        await new Promise((resolve) => setImmediate(resolve));
        expect(mockClient.recordingStart).not.toHaveBeenCalled();
        finishProbe();

        expect((await toggled).success).toBe(true);
        expect(mockClient.recordingStart).toHaveBeenCalledWith(
          expect.objectContaining({ codec: "prores_422" }),
        );
      });

      it.each([
        ["a codec this machine does not advertise", "prores_422_hq", "mov"],
        ["a codec name this bridge does not know", "av1", "mp4"],
      ])("refuses %s before the helper is asked", async (_label, codec, extension) => {
        mockGetMeetingCapabilities.mockReturnValue(RECORDING_CAPABILITY);

        await expectRefusedEverywhere(codec, extension, {
          error: `The recording codec ${codec} is not supported on this machine.`,
          reason: "encoder_unavailable",
        });
      });

      it("refuses any codec while the encoders are unknown, after waiting for the probe", async () => {
        // BASE_CAPABILITIES carries no recording block: probe pending or failed.
        await expectRefusedEverywhere("hevc", "mp4", {
          error:
            "The recording codec hevc cannot be checked: the encoders of this machine are unknown.",
          reason: "encoders_unknown",
        });
        expect(mockAwaitRecordingProbe).toHaveBeenCalledTimes(3);
      });

      it("refuses a codec that does not record the running program's frame rate", async () => {
        mockGetMeetingCapabilities.mockReturnValue(RECORDING_CAPABILITY);
        mockGetProgramFormat.mockReturnValue({ width: 1920, height: 1080, fps: 60 });

        await expectRefusedEverywhere("hevc", "mp4", {
          error: "The recording codec hevc does not record the running program format.",
          reason: "program_format_exceeded",
        });
      });

      it("records a 60 fps program with a codec that covers it", async () => {
        mockGetMeetingCapabilities.mockReturnValue(RECORDING_CAPABILITY);
        mockGetProgramFormat.mockReturnValue({ width: 1080, height: 1920, fps: 60 });
        mockClient.recordingStart.mockResolvedValue({ recording: { active: true } });

        const result = await handleMeetingCommand("meeting_recording_start", {
          file_path: "/Users/x/Movies/rec.mov",
          codec: "prores_422",
        });

        expect(result.success).toBe(true);
      });

      it("does not gate a start without codec (h264, as older clients send it)", async () => {
        // No capability block at all: the legacy start must keep working.
        mockClient.recordingStart.mockResolvedValue({ recording: { active: true } });

        const result = await handleMeetingCommand("meeting_recording_start", {
          file_path: "/Users/x/Movies/rec.mp4",
        });

        expect(result.success).toBe(true);
        expect(mockAwaitRecordingProbe).not.toHaveBeenCalled();
        expect(mockGetRecordingProbe).not.toHaveBeenCalled();
      });

      it("promotes the helper's codec refusal to the errorCode", async () => {
        // The helper holds the codec to a hardware encoder itself.
        mockGetMeetingCapabilities.mockReturnValue(RECORDING_CAPABILITY);
        mockClient.recordingStart.mockRejectedValue(
          new MeetingHelperRequestError(
            "recording_start_failed",
            "meeting_recording_codec_unsupported",
          ),
        );

        const result = await handleMeetingCommand("meeting_recording_start", {
          file_path: "/Users/x/Movies/rec.mp4",
          codec: "hevc",
        });

        expect(result.errorCode).toBe("meeting_recording_codec_unsupported");
      });

      it("REC toggle starts the requested codec in its container", async () => {
        mockGetMeetingCapabilities.mockReturnValue(RECORDING_CAPABILITY);
        mockClient.recordingStatus.mockResolvedValue({ recording: { active: false } });
        mockClient.recordingStart.mockResolvedValue({ recording: { active: true } });

        const result = await handleMeetingCommand("meeting_recording_toggle", {
          codec: "prores_422",
        });

        expect(result.success).toBe(true);
        const [options] = mockClient.recordingStart.mock.calls[0] as [
          { file_path: string; mic_device_id: string; codec?: string },
        ];
        expect(options.file_path).toMatch(/Broadify-Meeting-[\d_-]+\.mov$/);
        expect(options.codec).toBe("prores_422");
      });

      it.each([
        ["an unadvertised codec", { codec: "prores_422_hq" }],
        ["an unknown codec name", { codec: "av1" }],
        ["a payload that is invalid for a start", { codec: 5 }],
      ])("REC toggle stops an active recording whatever it carries: %s", async (_label, payload) => {
        // The payload belongs to a start only: a stop must never be refused.
        mockClient.recordingStatus.mockResolvedValue({ recording: { active: true } });
        mockClient.recordingStop.mockResolvedValue({ recording: { active: false } });

        const result = await handleMeetingCommand("meeting_recording_toggle", payload);

        expect(result.success).toBe(true);
        expect(mockClient.recordingStop).toHaveBeenCalled();
      });

      it("rejects a codec that is not a name as an invalid payload of a start", async () => {
        mockClient.recordingStatus.mockResolvedValue({ recording: { active: false } });
        await expect(
          handleMeetingCommand("meeting_recording_toggle", { codec: 5 }),
        ).rejects.toThrow("Invalid payload for meeting_recording_toggle");
        await expect(
          handleMeetingCommand("meeting_recording_pick_path", { codec: 5 }),
        ).rejects.toThrow("Invalid payload for meeting_recording_pick_path");
      });
    });

    describe("recording_disk_space_low", () => {
      const refuseForDiskSpace = (): void => {
        mockClient.recordingStart.mockRejectedValue(
          new MeetingHelperRequestError(
            "recording_start_failed",
            "recording_disk_space_low",
          ),
        );
      };

      it("carries the required and free bytes from the recording status", async () => {
        refuseForDiskSpace();
        mockClient.recordingStatus.mockResolvedValue({
          recording: {
            active: false,
            last_error: "recording_disk_space_low",
            disk_space_low: { required_bytes: 816_480_000, free_bytes: 1_000 },
          },
        });

        const result = await handleMeetingCommand("meeting_recording_start", {
          file_path: "/Users/x/Movies/rec.mp4",
        });

        // The message is the legacy token: web apps released before
        // recording_disk_space_low map only `disk_full`, also from the message.
        expect(result).toEqual({
          success: false,
          error: "disk_full",
          errorCode: "recording_disk_space_low",
          data: { required_bytes: 816_480_000, free_bytes: 1_000 },
        });
      });

      it("keeps the errorCode when the status cannot be read", async () => {
        refuseForDiskSpace();
        mockClient.recordingStatus
          .mockResolvedValueOnce({ recording: { active: false } })
          .mockRejectedValueOnce(new Error("rpc down"));

        const result = await handleMeetingCommand("meeting_recording_toggle", {});

        expect(result).toEqual({
          success: false,
          error: "disk_full",
          errorCode: "recording_disk_space_low",
        });
      });

      it("does not ask for the status after any other failure", async () => {
        mockClient.recordingStart.mockRejectedValue(
          new MeetingHelperRequestError("recording_start_failed", "already_recording"),
        );

        const result = await handleMeetingCommand("meeting_recording_start", {
          file_path: "/Users/x/Movies/rec.mp4",
        });

        expect(result.errorCode).toBe("already_recording");
        expect(mockClient.recordingStatus).not.toHaveBeenCalled();
      });
    });

    it("reports cancellation when the save panel is dismissed", async () => {
      mockPickRecordingSavePath.mockResolvedValue(null);

      const result = await handleMeetingCommand(
        "meeting_recording_pick_path",
        {},
      );

      expect(result).toEqual({ success: true, data: { cancelled: true } });
    });

    it("starts recording for a valid absolute .mp4 path", async () => {
      mockClient.recordingStart.mockResolvedValue({
        recording: { active: true },
      });

      const result = await handleMeetingCommand("meeting_recording_start", {
        file_path: "/Users/x/Movies/rec.mp4",
        mic_device_id: "m1",
      });

      expect(result.success).toBe(true);
      expect(mockClient.recordingStart).toHaveBeenCalledWith({
        file_path: "/Users/x/Movies/rec.mp4",
        mic_device_id: "m1",
      });
    });

    it.each([
      ["/Users/x/.zshrc"],
      ["relative.mp4"],
      ["/tmp/x.txt"],
      ["/Users/x/../../etc/hosts.mp4"],
    ])("rejects unsafe recording path %s before hitting the client", async (
      filePath,
    ) => {
      await expect(
        handleMeetingCommand("meeting_recording_start", {
          file_path: filePath,
        }),
      ).rejects.toThrow("Invalid payload for meeting_recording_start");
      expect(mockClient.recordingStart).not.toHaveBeenCalled();
    });

    it("promotes known recorder failure tokens to the errorCode", async () => {
      mockClient.recordingStart.mockRejectedValue(
        new MeetingHelperRequestError(
          "recording_start_failed",
          "microphone_permission_denied",
        ),
      );

      const result = await handleMeetingCommand("meeting_recording_start", {
        file_path: "/Users/x/Movies/rec.mp4",
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe("microphone_permission_denied");
      expect(result.errorCode).toBe("microphone_permission_denied");
      expect(mockNotifyRecordingChanged).not.toHaveBeenCalled();
    });

    it("keeps unknown recorder failures on the generic RPC code", async () => {
      mockClient.recordingStart.mockRejectedValue(
        new MeetingHelperRequestError(
          "recording_start_failed",
          "something unexpected happened",
        ),
      );

      const result = await handleMeetingCommand("meeting_recording_start", {
        file_path: "/Users/x/Movies/rec.mp4",
      });

      expect(result.success).toBe(false);
      expect(result.errorCode).toBe("recording_start_failed");
    });

    it("stops recording via the client", async () => {
      mockClient.recordingStop.mockResolvedValue({
        recording: { active: false },
      });

      const result = await handleMeetingCommand("meeting_recording_stop", {});

      expect(result.success).toBe(true);
      expect(mockClient.recordingStop).toHaveBeenCalled();
      // The deck REC mirror and the pushed status snapshot are updated by the
      // manager's status publisher, not by the handler directly (WP-2.4).
      expect(mockNotifyRecordingChanged).toHaveBeenCalled();
    });

    it("returns recording status via the client", async () => {
      mockClient.recordingStatus.mockResolvedValue({
        recording: { active: false },
      });

      const result = await handleMeetingCommand("meeting_recording_status", {});

      expect(result.success).toBe(true);
      expect(mockClient.recordingStatus).toHaveBeenCalled();
    });

    describe("meeting_recording_upload_configure", () => {
      const snapshot = { enabled: true, available: true, tasks: [], last_skipped: null };

      beforeEach(() => {
        mockConfigureRecordingUpload.mockReset().mockResolvedValue(snapshot);
      });

      it("stores the hint and returns the upload snapshot, without a running engine", async () => {
        mockGetClient.mockReturnValue(null);
        mockIsRunning.mockReturnValue(false);

        const result = await handleMeetingCommand("meeting_recording_upload_configure", { enabled: true });

        expect(result).toEqual({ success: true, data: { upload: snapshot } });
        expect(mockConfigureRecordingUpload).toHaveBeenCalledWith(true);
      });

      it("passes false on as well", async () => {
        await handleMeetingCommand("meeting_recording_upload_configure", { enabled: false });
        expect(mockConfigureRecordingUpload).toHaveBeenCalledWith(false);
      });

      it.each([
        ["no payload", undefined],
        ["a URL next to the flag", { enabled: true, url: "https://evil.example" }],
        ["a path next to the flag", { enabled: true, file_path: "/tmp/x.mp4" }],
        ["a string flag", { enabled: "true" }],
      ])("refuses %s and stores nothing", async (_name, payload) => {
        await expect(
          handleMeetingCommand(
            "meeting_recording_upload_configure",
            payload as Record<string, unknown> | undefined,
          ),
        ).rejects.toThrow("Invalid payload for meeting_recording_upload_configure");
        expect(mockConfigureRecordingUpload).not.toHaveBeenCalled();
      });
    });

    it("REC toggle starts into the shared default recordings folder", async () => {
      mockClient.recordingStatus.mockResolvedValue({
        recording: { active: false },
      });
      mockClient.recordingStart.mockResolvedValue({
        recording: { active: true },
      });

      const result = await handleMeetingCommand("meeting_recording_toggle", {
        mic_device_id: "m1",
      });

      expect(result.success).toBe(true);
      expect(mockClient.recordingStart).toHaveBeenCalledTimes(1);
      const [options] = mockClient.recordingStart.mock.calls[0] as [
        { file_path: string; mic_device_id: string },
      ];
      // No payload codec (a Stream Deck key sends none): h264, and the helper
      // is called exactly as before the codec existed.
      expect(options).not.toHaveProperty("codec");
      // One default folder for every trigger: ~/Movies/Broadify (macOS/Linux)
      // or ~/Videos/Broadify (Windows), prefix Broadify-Meeting-.
      expect(options.file_path).toMatch(
        /(Movies|Videos)[\\/]Broadify[\\/]Broadify-Meeting-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.mp4$/,
      );
      expect(options.file_path).not.toContain("Broadify Recordings");
      expect(options.mic_device_id).toBe("m1");
      expect(mockMkdirSync).toHaveBeenCalledWith(
        expect.stringMatching(/(Movies|Videos)[\\/]Broadify$/),
        { recursive: true },
      );
      expect(mockNotifyRecordingChanged).toHaveBeenCalled();
    });

    it("REC toggle stops an active recording without starting a new one", async () => {
      mockClient.recordingStatus.mockResolvedValue({
        recording: { active: true },
      });
      mockClient.recordingStop.mockResolvedValue({
        recording: { active: false },
      });

      const result = await handleMeetingCommand("meeting_recording_toggle", {});

      expect(result.success).toBe(true);
      expect(mockClient.recordingStop).toHaveBeenCalled();
      expect(mockClient.recordingStart).not.toHaveBeenCalled();
    });
  });

  describe("push-on-write meeting commands", () => {
    it.each([
      ["meeting_camera_select", { stable_key: "cam-a" }, "camera_select"],
      ["meeting_camera_start", { stable_key: "cam-a" }, "camera_start"],
      ["meeting_camera_stop", {}, "camera_stop"],
      ["meeting_screen_start", { source_id: "display:1" }, "screen_start"],
      ["meeting_screen_stop", {}, "screen_stop"],
      ["meeting_screen_pick", {}, "screen_pick"],
      [
        "meeting_camera_program_select",
        { camera_index: 1 },
        "camera_program_select",
      ],
      // PiP on/off and the open set change the program picture; without a
      // forced publish the webapp waited up to a poll interval for it.
      ["meeting_camera_pip_set", { camera_index: 1 }, "camera_pip_set"],
      ["meeting_camera_open_set", { camera_indices: [0, 1] }, "camera_open_set"],
    ])("%s requests a status publish", async (command, payload, reason) => {
      mockClient.cameraSelect.mockResolvedValue({ ok: true });
      mockClient.cameraStart.mockResolvedValue({ ok: true });
      mockClient.cameraStop.mockResolvedValue({ ok: true });
      mockClient.cameraProgramSelect.mockResolvedValue({ ok: true });
      mockClient.cameraPipSet.mockResolvedValue({ ok: true, pip_index: 1 });
      mockClient.cameraOpenSet.mockResolvedValue({ ok: true, program_index: 0, open: [0, 1] });
      mockClient.screenStart.mockResolvedValue({ ok: true });
      mockClient.screenStop.mockResolvedValue({ ok: true });
      mockClient.screenPick.mockResolvedValue({ ok: true });

      const result = await handleMeetingCommand(command, payload);

      expect(result.success).toBe(true);
      expect(mockRequestStatusPublish).toHaveBeenCalledWith(reason);
    });

    // Cameras by device (capability `camera_keys`): the commands carry the
    // stable key beside the list index, the helper goes by the key, and the
    // call recorded for the replay after a helper restart names the device.
    describe("cameras by stable key", () => {
      beforeEach(() => {
        mockNoteCameraCall.mockClear();
      });

      it("passes stable key and index on to the helper and records both", async () => {
        mockClient.cameraProgramSelect.mockResolvedValue({
          ok: true,
          program_index: 1,
          stable_key: "cam-b",
        });
        mockClient.cameraPipSet.mockResolvedValue({
          ok: true,
          pip_index: 0,
          pip_stable_key: "cam-a",
          pip_open: true,
        });

        const cut = await handleMeetingCommand("meeting_camera_program_select", {
          camera_index: 1,
          stable_key: "cam-b",
        });
        const pip = await handleMeetingCommand("meeting_camera_pip_set", {
          camera_index: 0,
          stable_key: "cam-a",
        });

        expect(cut.success).toBe(true);
        expect(pip.success).toBe(true);
        expect(mockClient.cameraProgramSelect).toHaveBeenCalledWith({
          camera_index: 1,
          stable_key: "cam-b",
        });
        expect(mockClient.cameraPipSet).toHaveBeenCalledWith({
          camera_index: 0,
          stable_key: "cam-a",
        });
        expect(mockNoteCameraCall).toHaveBeenCalledWith("cameraProgramSelect", {
          camera_index: 1,
          stable_key: "cam-b",
        });
        expect(mockNoteCameraCall).toHaveBeenCalledWith("cameraPipSet", {
          camera_index: 0,
          stable_key: "cam-a",
        });
      });

      it("records an index-only call with the stable key the helper answered with", async () => {
        mockClient.cameraProgramSelect.mockResolvedValue({
          ok: true,
          program_index: 1,
          stable_key: "cam-b",
        });
        mockClient.cameraPipSet.mockResolvedValue({
          ok: true,
          pip_index: 0,
          pip_stable_key: "cam-a",
          pip_open: true,
        });
        mockClient.cameraStart.mockResolvedValue({
          ok: true,
          camera_index: 2,
          stable_key: "cam-c",
        });
        mockClient.cameraSelect.mockResolvedValue({
          ok: true,
          camera_index: 2,
          stable_key: "cam-c",
        });

        // A Stream Deck key bound before the capability, an older web app.
        await handleMeetingCommand("meeting_camera_program_select", { camera_index: 1 });
        await handleMeetingCommand("meeting_camera_pip_set", { camera_index: 0 });
        await handleMeetingCommand("meeting_camera_start", { camera_index: 2 });
        await handleMeetingCommand("meeting_camera_select", { camera_index: 2 });

        // The helper gets the payload as it was sent ...
        expect(mockClient.cameraProgramSelect).toHaveBeenCalledWith({ camera_index: 1 });
        expect(mockClient.cameraPipSet).toHaveBeenCalledWith({ camera_index: 0 });
        expect(mockClient.cameraStart).toHaveBeenCalledWith({ camera_index: 2 });
        expect(mockClient.cameraSelect).toHaveBeenCalledWith({ camera_index: 2 });
        // ... and the replay names the device, with the index travelling along.
        expect(mockNoteCameraCall).toHaveBeenCalledWith("cameraProgramSelect", {
          camera_index: 1,
          stable_key: "cam-b",
        });
        expect(mockNoteCameraCall).toHaveBeenCalledWith("cameraPipSet", {
          camera_index: 0,
          stable_key: "cam-a",
        });
        expect(mockNoteCameraCall).toHaveBeenCalledWith("cameraStart", {
          camera_index: 2,
          stable_key: "cam-c",
        });
        expect(mockNoteCameraCall).toHaveBeenCalledWith("cameraSelect", {
          camera_index: 2,
          stable_key: "cam-c",
        });
      });

      it("records index-only calls as they were sent when the helper names no device", async () => {
        // An older helper, and the Windows backend: no stable key in the answer.
        mockClient.cameraProgramSelect.mockResolvedValue({ ok: true, program_index: 1 });
        mockClient.cameraPipSet.mockResolvedValue({ ok: true, pip_index: 1 });
        mockClient.cameraOpenSet.mockResolvedValue({ ok: true, program_index: 0, open: [0, 1] });

        await handleMeetingCommand("meeting_camera_program_select", { camera_index: 1 });
        await handleMeetingCommand("meeting_camera_pip_set", { camera_index: 1 });
        await handleMeetingCommand("meeting_camera_pip_set", { camera_index: -1 });
        await handleMeetingCommand("meeting_camera_open_set", { camera_indices: [0, 1] });

        expect(mockNoteCameraCall.mock.calls).toEqual([
          ["cameraProgramSelect", { camera_index: 1 }],
          ["cameraPipSet", { camera_index: 1 }],
          ["cameraPipSet", { camera_index: -1 }],
          ["cameraOpenSet", { camera_indices: [0, 1] }],
        ]);
      });

      it("records an open set by device and the program camera the helper kept on air", async () => {
        // The set was sent by index; the program stayed on camera B (the set
        // does not move it), which the helper names in its answer.
        mockClient.cameraOpenSet.mockResolvedValue({
          ok: true,
          program_index: 1,
          open: [0, 1],
          program_stable_key: "cam-b",
          camera_stable_keys: ["cam-a", "cam-b"],
        });

        const result = await handleMeetingCommand("meeting_camera_open_set", {
          camera_indices: [0, 1],
        });

        expect(result.success).toBe(true);
        expect(mockClient.cameraOpenSet).toHaveBeenCalledWith({ camera_indices: [0, 1] });
        // The set first (it drops the older program choices), then the
        // program camera as it is after the set: the replay into a new
        // helper, where the set's first camera takes the program, cuts back
        // to the camera that was on air.
        expect(mockNoteCameraCall.mock.calls).toEqual([
          ["cameraOpenSet", { camera_indices: [0, 1], camera_stable_keys: ["cam-a", "cam-b"] }],
          ["cameraProgramSelect", { camera_index: 1, stable_key: "cam-b" }],
        ]);
      });

      it("keeps the stable keys a set was sent with", async () => {
        mockClient.cameraOpenSet.mockResolvedValue({
          ok: true,
          program_index: 0,
          open: [0, 1],
          program_stable_key: "cam-a",
          // The helper's own view (e.g. after the list changed its order).
          camera_stable_keys: ["cam-a", "cam-b"],
        });

        await handleMeetingCommand("meeting_camera_open_set", {
          camera_indices: [5, 6],
          camera_stable_keys: ["cam-a", "cam-b"],
        });

        expect(mockNoteCameraCall.mock.calls[0]).toEqual([
          "cameraOpenSet",
          { camera_indices: [5, 6], camera_stable_keys: ["cam-a", "cam-b"] },
        ]);
      });

      it("refuses a camera that is neither an integer index nor a string key", async () => {
        await expect(
          handleMeetingCommand("meeting_camera_pip_set", { camera_index: "1" }),
        ).rejects.toThrow("Invalid payload for meeting_camera_pip_set");
        await expect(
          handleMeetingCommand("meeting_camera_program_select", { stable_key: 7 }),
        ).rejects.toThrow("Invalid payload for meeting_camera_program_select");
        await expect(
          handleMeetingCommand("meeting_camera_open_set", { camera_stable_keys: "cam-a" }),
        ).rejects.toThrow("Invalid payload for meeting_camera_open_set");
        expect(mockNoteCameraCall).not.toHaveBeenCalled();
      });
    });

    it("meeting_keyer_reset requests a status publish", async () => {
      mockClient.keyerReset.mockResolvedValue({ ok: true });

      const result = await handleMeetingCommand("meeting_keyer_reset", {});

      expect(result.success).toBe(true);
      expect(mockRequestStatusPublish).toHaveBeenCalledWith("keyer_reset");
    });

    it("meeting_content_video_set records content_source.video and null clears it; both request a publish", async () => {
      mockMeetingBackGraphicsGetStatus.mockReturnValue({
        layers: [{ layerId: "meeting-content-video" }],
      });

      const setResult = await handleMeetingCommand("meeting_content_video_set", {
        asset_id: "asset-video",
        muted: true,
        loop: false,
      });

      expect(setResult.success).toBe(true);
      expect(mockMeetingBackGraphicsSendInternalLayer).toHaveBeenCalledWith(
        expect.objectContaining({
          layerId: "meeting-content-video",
          zIndex: 10,
        }),
      );
      expect(meetingContentSourceState.snapshot().video).toMatchObject({
        asset_id: "asset-video",
        muted: true,
        loop: false,
      });
      expect(mockRequestStatusPublish).toHaveBeenCalledWith(
        "content_video_set",
      );

      mockMeetingBackGraphicsGetStatus.mockReturnValue({ layers: [] });
      const clearResult = await handleMeetingCommand("meeting_content_video_set", {
        asset_id: null,
      });

      expect(clearResult.success).toBe(true);
      expect(mockMeetingBackGraphicsRemoveLayer).toHaveBeenCalledWith({
        layerId: "meeting-content-video",
      });
      expect(meetingContentSourceState.snapshot().video).toBeNull();
      expect(mockRequestStatusPublish).toHaveBeenCalledWith(
        "content_video_set",
      );
    });

    it("meeting_browser_source_set records and clears content_source.browser", async () => {
      mockMeetingBackGraphicsGetStatus.mockReturnValue({
        layers: [{ layerId: "meeting-browser-source" }],
      });

      const setResult = await handleMeetingCommand("meeting_browser_source_set", {
        url: "https://example.test/source",
      });

      expect(setResult.success).toBe(true);
      expect(mockMeetingBackGraphicsSendInternalLayer).toHaveBeenCalledWith(
        expect.objectContaining({
          layerId: "meeting-browser-source",
          zIndex: 11,
        }),
      );
      expect(meetingContentSourceState.snapshot().browser).toMatchObject({
        url: "https://example.test/source",
      });
      expect(mockRequestStatusPublish).toHaveBeenCalledWith(
        "browser_source_set",
      );

      mockMeetingBackGraphicsGetStatus.mockReturnValue({ layers: [] });
      const clearResult = await handleMeetingCommand("meeting_browser_source_set", {
        url: null,
      });

      expect(clearResult.success).toBe(true);
      expect(meetingContentSourceState.snapshot().browser).toBeNull();
      expect(mockRequestStatusPublish).toHaveBeenCalledWith(
        "browser_source_set",
      );
    });
  });

  describe("content layer stage", () => {
    const sentHtml = (): string =>
      (mockMeetingBackGraphicsSendInternalLayer.mock.calls.at(-1)?.[0] as { html: string })
        .html;

    it("places content layers on the 1920x1080 stage for landscape planes", async () => {
      await handleMeetingCommand("meeting_graphics_configure_outputs", {
        width: 1280,
        height: 720,
        fps: 22,
      });

      await handleMeetingCommand("meeting_browser_source_set", {
        url: "https://example.test/source",
        mode: "fullscreen",
      });
      expect(sentHtml()).toContain("width:1920px;height:1080px;");

      await handleMeetingCommand("meeting_content_video_set", {
        asset_id: "asset-video",
        mode: "pip",
        x: 0.5,
        y: 0.5,
        width: 0.5,
        height: 0.5,
      });
      expect(sentHtml()).toContain("left:960px;top:540px;width:960px;height:540px;");
    });

    it("draws content layers on 4K planes from the 1080p stage scaled by 2", async () => {
      const sentLayer = () =>
        mockMeetingBackGraphicsSendInternalLayer.mock.calls.at(-1)?.[0] as {
          html: string;
          layout?: unknown;
        };
      mockGetProgramFormat.mockReturnValue({ width: 3840, height: 2160, fps: 30 });
      await handleMeetingCommand("meeting_graphics_configure_outputs", {
        width: 3840,
        height: 2160,
        fps: 29,
      });

      await handleMeetingCommand("meeting_browser_source_set", {
        url: "https://example.test/source",
        mode: "fullscreen",
      });
      expect(sentLayer().html).toContain("width:1920px;height:1080px;");
      expect(sentLayer().layout).toEqual({ x: 0, y: 0, scale: 2 });

      await handleMeetingCommand("meeting_content_video_set", {
        asset_id: "asset-video",
        mode: "pip",
        x: 0.5,
        y: 0.5,
        width: 0.5,
        height: 0.5,
      });
      expect(sentLayer().html).toContain("left:960px;top:540px;width:960px;height:540px;");
      expect(sentLayer().layout).toEqual({ x: 0, y: 0, scale: 2 });
    });

    it("sends no layout while the stage fills the planes (1080p)", async () => {
      mockGetProgramFormat.mockReturnValue({ width: 1920, height: 1080, fps: 30 });
      await handleMeetingCommand("meeting_graphics_configure_outputs", {
        width: 1920,
        height: 1080,
        fps: 28,
      });

      await handleMeetingCommand("meeting_browser_source_set", {
        url: "https://example.test/source",
        mode: "fullscreen",
      });

      expect(mockMeetingBackGraphicsSendInternalLayer.mock.calls.at(-1)?.[0]).not.toHaveProperty(
        "layout",
      );
    });

    it("places content layers on the plane size of a portrait program", async () => {
      mockGetProgramFormat.mockReturnValue({ width: 1080, height: 1920, fps: 30 });
      await handleMeetingCommand("meeting_graphics_configure_outputs", {
        width: 1920,
        height: 1080,
        fps: 21,
      });

      await handleMeetingCommand("meeting_browser_source_set", {
        url: "https://example.test/source",
        mode: "fullscreen",
      });
      expect(sentHtml()).toContain("width:1080px;height:1920px;");

      await handleMeetingCommand("meeting_content_video_set", {
        asset_id: "asset-video",
        mode: "pip",
        x: 0.5,
        y: 0.5,
        width: 0.5,
        height: 0.5,
      });
      expect(sentHtml()).toContain("left:540px;top:960px;width:540px;height:960px;");
    });
  });

  describe("meeting_media_delete", () => {
    const pageMediaLayer = (overrides: Record<string, unknown> = {}) => ({
      program: {
        media_layer: {
          enabled: true,
          source: "page",
          asset_id: "asset-deck",
          ...overrides,
        },
      },
    });

    it("deletes a stored asset that is not on the program", async () => {
      const result = await handleMeetingCommand("meeting_media_delete", {
        asset_id: "asset-deck",
      });

      expect(result).toEqual({
        success: true,
        data: { asset_id: "asset-deck", deleted: true },
      });
      expect(mockMeetingMediaDeleteAsset).toHaveBeenCalledWith("asset-deck");
    });

    it("deletes without a running engine (no helper to ask)", async () => {
      mockIsRunning.mockReturnValue(false);

      const result = await handleMeetingCommand("meeting_media_delete", {
        asset_id: "asset-deck",
      });

      expect(result.success).toBe(true);
      expect(mockClient.getState).not.toHaveBeenCalled();
      expect(mockMeetingMediaDeleteAsset).toHaveBeenCalledWith("asset-deck");
    });

    it("answers meeting_media_asset_not_found for an id without an asset", async () => {
      mockMeetingMediaDeleteAsset.mockRejectedValue(
        new MeetingMediaAssetNotFoundError("asset-gone"),
      );

      const result = await handleMeetingCommand("meeting_media_delete", {
        asset_id: "asset-gone",
      });

      expect(result).toEqual({
        success: false,
        error: "Meeting media asset asset-gone was not found.",
        errorCode: "meeting_media_asset_not_found",
      });
    });

    it("rethrows other delete failures as command errors", async () => {
      mockMeetingMediaDeleteAsset.mockRejectedValue(
        new Error("Invalid meeting media asset ID."),
      );

      await expect(
        handleMeetingCommand("meeting_media_delete", { asset_id: "bad" }),
      ).rejects.toThrow("Invalid meeting media asset ID.");
    });

    it.each([[{}], [{ asset_id: "" }], [{ asset_id: "a-b", extra: true }]])(
      "rejects the invalid payload %p",
      async (payload) => {
        await expect(
          handleMeetingCommand("meeting_media_delete", payload),
        ).rejects.toThrow("Invalid payload for meeting_media_delete");
        expect(mockMeetingMediaDeleteAsset).not.toHaveBeenCalled();
      },
    );

    it("refuses the video that plays on the content layer and deletes nothing", async () => {
      mockMeetingBackGraphicsGetStatus.mockReturnValue({
        layers: [{ layerId: "meeting-content-video" }],
      });
      await handleMeetingCommand("meeting_content_video_set", {
        asset_id: "asset-video",
      });

      const result = await handleMeetingCommand("meeting_media_delete", {
        asset_id: "asset-video",
      });

      expect(result).toEqual({
        success: false,
        error:
          "The video is on the program. Take it off the program before deleting it.",
        errorCode: "meeting_media_asset_on_air",
      });
      expect(mockMeetingMediaDeleteAsset).not.toHaveBeenCalled();
    });

    it("deletes a video whose content layer is gone (stale content_source)", async () => {
      mockMeetingBackGraphicsGetStatus.mockReturnValue({
        layers: [{ layerId: "meeting-content-video" }],
      });
      await handleMeetingCommand("meeting_content_video_set", {
        asset_id: "asset-video",
      });
      mockMeetingBackGraphicsGetStatus.mockReturnValue({ layers: [] });

      const result = await handleMeetingCommand("meeting_media_delete", {
        asset_id: "asset-video",
      });

      expect(result.success).toBe(true);
    });

    it("refuses the presentation the helper's media layer shows", async () => {
      mockClient.getState.mockResolvedValue(pageMediaLayer());

      const result = await handleMeetingCommand("meeting_media_delete", {
        asset_id: "asset-deck",
      });

      expect(result).toEqual({
        success: false,
        error:
          "The presentation is on the program. Take it off the program before deleting it.",
        errorCode: "meeting_media_asset_on_air",
      });
      expect(mockMeetingMediaDeleteAsset).not.toHaveBeenCalled();
    });

    it.each([
      ["a disabled media layer", { enabled: false }],
      ["a screen share with a stale asset id", { source: "screen" }],
      ["another presentation", { asset_id: "asset-other" }],
    ])("deletes while the media layer shows %s", async (_label, overrides) => {
      mockClient.getState.mockResolvedValue(pageMediaLayer(overrides));

      const result = await handleMeetingCommand("meeting_media_delete", {
        asset_id: "asset-deck",
      });

      expect(result.success).toBe(true);
      expect(mockMeetingMediaDeleteAsset).toHaveBeenCalledWith("asset-deck");
    });

    it("deletes when the helper state cannot be read (best effort)", async () => {
      mockClient.getState.mockRejectedValue(new Error("timeout"));

      const result = await handleMeetingCommand("meeting_media_delete", {
        asset_id: "asset-deck",
      });

      expect(result.success).toBe(true);
    });
  });

  // Camera cleanup plan, rule R9: the helper answers a call that opens
  // cameras at once and runs it as a job. The command still answers the web
  // app at the end, with the result and the errors it had before. Here with
  // the real helper client over a scripted helper.
  describe("camera opens the helper answers at once", () => {
    type AnswerT = Record<string, unknown> | Error;
    let rpcSpy: jest.SpyInstance;
    let rpcCalls: Array<[string, Record<string, unknown> | undefined]>;

    const scriptHelper = (answers: Record<string, AnswerT[]>): void => {
      const remaining = new Map(
        Object.entries(answers).map(([method, list]) => [method, [...list]]),
      );
      rpcSpy.mockImplementation(async (method: unknown, params: unknown) => {
        rpcCalls.push([method as string, params as Record<string, unknown> | undefined]);
        const list = remaining.get(method as string);
        if (!list || list.length === 0) {
          throw new Error(`unscripted helper call ${method as string}`);
        }
        const answer = list.length > 1 ? list.shift() : list[0];
        if (answer instanceof Error) {
          throw answer;
        }
        return answer;
      });
    };
    const pendingAnswer = { ok: true, open_pending: true, open_job: 1, state: "running" };
    const runningJob = { job: 1, state: "running", age_ms: 0, run_ms: 0 };

    beforeEach(() => {
      jest.useFakeTimers();
      rpcCalls = [];
      rpcSpy = jest.spyOn(
        MeetingHelperClient.prototype as unknown as { rpc: () => unknown },
        "rpc",
      );
      mockGetClient.mockReturnValue(new MeetingHelperClient("/tmp/x.sock"));
      mockNoteCameraCall.mockClear();
      mockRequestStatusPublish.mockClear();
    });

    afterEach(() => {
      jest.useRealTimers();
      rpcSpy.mockRestore();
    });

    it("meeting_camera_start resolves with the final result and records the device", async () => {
      const result = {
        ok: true,
        camera_index: 1,
        backend: "native",
        reopened: true,
        stable_key: "cam-b",
      };
      scriptHelper({
        "camera.start": [pendingAnswer],
        "camera.open.status": [runningJob, runningJob, { ...runningJob, state: "done", result }],
      });

      const command = handleMeetingCommand("meeting_camera_start", { camera_index: 1 });
      await jest.advanceTimersByTimeAsync(1_000);

      await expect(command).resolves.toEqual({ success: true, data: result });
      // The helper got the payload as it was sent, plus the request to
      // answer at once.
      expect(rpcCalls[0]).toEqual(["camera.start", { camera_index: 1, open_async: true }]);
      expect(mockNoteCameraCall).toHaveBeenCalledWith("cameraStart", {
        camera_index: 1,
        stable_key: "cam-b",
      });
      expect(mockRequestStatusPublish).toHaveBeenCalledWith("camera_start");
    });

    it("meeting_camera_open_set resolves with the final result and records set and program", async () => {
      const result = {
        ok: true,
        program_index: 0,
        open: [0, 1],
        program_stable_key: "cam-a",
        camera_stable_keys: ["cam-a", "cam-b"],
      };
      scriptHelper({
        "camera.open_set": [pendingAnswer],
        "camera.open.status": [runningJob, { ...runningJob, state: "done", result }],
      });

      const command = handleMeetingCommand("meeting_camera_open_set", {
        camera_indices: [0, 1],
      });
      await jest.advanceTimersByTimeAsync(1_000);

      await expect(command).resolves.toEqual({ success: true, data: result });
      expect(rpcCalls[0]).toEqual([
        "camera.open_set",
        { camera_indices: [0, 1], open_async: true },
      ]);
      expect(mockNoteCameraCall).toHaveBeenCalledWith("cameraOpenSet", {
        camera_indices: [0, 1],
        camera_stable_keys: ["cam-a", "cam-b"],
      });
      expect(mockNoteCameraCall).toHaveBeenCalledWith("cameraProgramSelect", {
        camera_index: 0,
        stable_key: "cam-a",
      });
      expect(mockRequestStatusPublish).toHaveBeenCalledWith("camera_open_set");
    });

    it("meeting_camera_select resolves with the final result", async () => {
      const result = {
        ok: true,
        camera_index: 0,
        selection_source: "native_helper",
        opened: true,
        switch_pending: true,
        stable_key: "cam-b",
      };
      scriptHelper({
        "camera.select": [pendingAnswer],
        "camera.open.status": [{ ...runningJob, state: "done", result }],
      });

      const command = handleMeetingCommand("meeting_camera_select", { stable_key: "cam-b" });
      await jest.advanceTimersByTimeAsync(1_000);

      await expect(command).resolves.toEqual({ success: true, data: result });
    });

    it.each([
      [
        "meeting_camera_start",
        "camera.start",
        "camera_start_failed",
        "Synthetic camera cam-b failed to open at 1280x720.",
      ],
      [
        "meeting_camera_start",
        "camera.start",
        "camera_permission_denied",
        "Camera permission was not granted.",
      ],
      [
        "meeting_camera_open_set",
        "camera.open_set",
        "camera_start_failed",
        "No requested camera could be opened.",
      ],
      [
        "meeting_camera_open_set",
        "camera.open_set",
        "camera_start_failed",
        "The camera was stopped before it delivered a frame.",
      ],
      [
        "meeting_camera_select",
        "camera.select",
        "camera_select_failed",
        "Requested camera stable_key is not available.",
      ],
    ])("%s answers a failed job with its error (%s, %s)", async (command, rpcMethod, code, message) => {
      scriptHelper({
        [rpcMethod]: [pendingAnswer],
        "camera.open.status": [
          runningJob,
          { ...runningJob, state: "failed", error: { code, message } },
        ],
      });

      const answer = handleMeetingCommand(command, {
        stable_key: "cam-b",
        camera_indices: [0, 1],
      });
      await jest.advanceTimersByTimeAsync(1_000);

      await expect(answer).resolves.toEqual({ success: false, error: message, errorCode: code });
      expect(mockNoteCameraCall).not.toHaveBeenCalled();
      expect(mockRequestStatusPublish).not.toHaveBeenCalled();
    });

    it.each([
      ["meeting_camera_start", "camera.start", 20_000],
      ["meeting_camera_open_set", "camera.open_set", 25_000],
    ])("%s answers with the timeout error after its budget", async (command, rpcMethod, budgetMs) => {
      scriptHelper({ [rpcMethod]: [pendingAnswer], "camera.open.status": [runningJob] });

      let answered: unknown = null;
      void handleMeetingCommand(command, { camera_index: 1, camera_indices: [1] }).then(
        (result) => {
          answered = result;
        },
      );
      await jest.advanceTimersByTimeAsync(budgetMs - 500);
      expect(answered).toBeNull();
      await jest.advanceTimersByTimeAsync(1_000);

      expect(answered).toEqual({
        success: false,
        error: `Meeting helper request timed out after ${budgetMs}ms`,
        errorCode: "timeout",
      });
    });

    it("an older helper that answers at the end still works", async () => {
      const result = { ok: true, camera_index: 1, backend: "native", reopened: true };
      scriptHelper({ "camera.start": [result] });

      await expect(
        handleMeetingCommand("meeting_camera_start", { camera_index: 1 }),
      ).resolves.toEqual({ success: true, data: result });
      expect(rpcCalls).toHaveLength(1);

      scriptHelper({
        "camera.open_set": [
          new MeetingHelperRequestError("camera_start_failed", "No cameras requested."),
        ],
      });
      await expect(
        handleMeetingCommand("meeting_camera_open_set", { camera_indices: [] }),
      ).resolves.toEqual({
        success: false,
        error: "No cameras requested.",
        errorCode: "camera_start_failed",
      });
    });

    // A start answers after a cut that was made while its camera opened, and
    // the helper keeps that cut. What the bridge replays after a helper
    // restart follows the order the commands were asked for. Here with the
    // real record of the manager behind the handler.
    describe("the record for the replay after a helper restart", () => {
      type RealManagerT = import("./meeting-helper-manager.js").MeetingHelperManager;
      let RealMeetingHelperManager: typeof import("./meeting-helper-manager.js").MeetingHelperManager;
      let record: RealManagerT;
      beforeAll(() => {
        ({ MeetingHelperManager: RealMeetingHelperManager } = jest.requireActual<
          typeof import("./meeting-helper-manager.js")
        >("./meeting-helper-manager.js"));
      }, 60_000);

      beforeEach(() => {
        record = new RealMeetingHelperManager();
        const real = record as unknown as {
          nextCameraCallOrder?: () => number;
          noteCameraCall: (...args: unknown[]) => void;
          noteCameraSetProgram?: (...args: unknown[]) => boolean;
          noteCameraStopped: (...args: unknown[]) => void;
        };
        mockNextCameraCallOrder.mockImplementation(() => real.nextCameraCallOrder?.());
        mockNoteCameraCallAsked.mockImplementation((...args: unknown[]) =>
          real.noteCameraCall(...args),
        );
        mockNoteCameraSetProgram.mockImplementation((...args: unknown[]) =>
          real.noteCameraSetProgram?.(...args),
        );
        mockNoteCameraStopped.mockImplementation((...args: unknown[]) =>
          real.noteCameraStopped(...args),
        );
      });

      /** What a helper restart would replay now, in the order of the replay. */
      const replay = async (): Promise<Array<[string, Record<string, unknown>]>> => {
        const replayed: Array<[string, Record<string, unknown>]> = [];
        const call = (method: string) => async (options: Record<string, unknown>) => {
          replayed.push([method, options]);
          return {};
        };
        const internals = record as unknown as {
          client: Record<string, unknown>;
          restoreRuntimeConfig: () => Promise<void>;
        };
        internals.client = {
          cameraOpenSet: call("cameraOpenSet"),
          cameraStart: call("cameraStart"),
          cameraSelect: call("cameraSelect"),
          cameraProgramSelect: call("cameraProgramSelect"),
          cameraPipSet: call("cameraPipSet"),
          cameraAutoDirector: call("cameraAutoDirector"),
        };
        await internals.restoreRuntimeConfig();
        return replayed;
      };

      /**
       * A helper with the cameras a and c open (a on air) that takes opens
       * as jobs. Job 1 runs until `finish` is called.
       */
      const helperWithOpenInFlight = (): { finish: (status: Record<string, unknown>) => void } => {
        let jobStatus: Record<string, unknown> = runningJob;
        rpcSpy.mockImplementation(async (method: unknown, params: unknown) => {
          rpcCalls.push([method as string, params as Record<string, unknown> | undefined]);
          const options = (params ?? {}) as Record<string, unknown>;
          switch (method) {
            case "camera.open_set":
              // Answered at the end, as a helper without open jobs does.
              return {
                ok: true,
                program_index: 0,
                open: [0, 2],
                program_stable_key: "cam-a",
                camera_stable_keys: ["cam-a", "cam-c"],
              };
            case "camera.start":
            case "camera.select":
              return pendingAnswer;
            case "camera.open.status":
              return jobStatus;
            case "camera.program_select":
              return { ok: true, program_index: options.camera_index, stable_key: options.stable_key };
            case "camera.pip_set":
              return { ok: true, pip_index: options.camera_index, pip_stable_key: options.stable_key, pip_open: true };
            default:
              return { ok: true };
          }
        });
        return {
          finish: (status) => {
            jobStatus = status;
          },
        };
      };

      it("a start that ends as a standby beside a cut does not drop that cut", async () => {
        const helper = helperWithOpenInFlight();
        await handleMeetingCommand("meeting_camera_open_set", {
          camera_indices: [0, 2],
          camera_stable_keys: ["cam-a", "cam-c"],
        });

        const start = handleMeetingCommand("meeting_camera_start", {
          camera_index: 1,
          stable_key: "cam-b",
        });
        await jest.advanceTimersByTimeAsync(200);
        // While cam-b opens: a cut to the open camera c. The helper cuts.
        await expect(
          handleMeetingCommand("meeting_camera_program_select", {
            camera_index: 2,
            stable_key: "cam-c",
          }),
        ).resolves.toEqual({
          success: true,
          data: { ok: true, program_index: 2, stable_key: "cam-c" },
        });
        // The helper keeps the cut: cam-b is open as a standby, and the
        // start answers success with the index of the camera on air next to
        // the device it opened.
        const started = { ok: true, camera_index: 2, backend: "native", reopened: true, stable_key: "cam-b" };
        helper.finish({ ...runningJob, state: "done", result: started });
        await jest.advanceTimersByTimeAsync(1_000);
        await expect(start).resolves.toEqual({ success: true, data: started });

        // The replay opens the set and cam-b and ends on cam-c, where the
        // operator put the program.
        expect(await replay()).toEqual([
          ["cameraOpenSet", { camera_indices: [0, 2], camera_stable_keys: ["cam-a", "cam-c"] }],
          ["cameraStart", { camera_index: 1, stable_key: "cam-b" }],
          ["cameraProgramSelect", { camera_index: 2, stable_key: "cam-c" }],
        ]);
      });

      it("a start that answers before the next cut is asked is followed by that cut, as before", async () => {
        const helper = helperWithOpenInFlight();
        await handleMeetingCommand("meeting_camera_program_select", {
          camera_index: 0,
          stable_key: "cam-a",
        });
        const start = handleMeetingCommand("meeting_camera_start", {
          camera_index: 1,
          stable_key: "cam-b",
        });
        helper.finish({
          ...runningJob,
          state: "done",
          result: { ok: true, camera_index: 1, backend: "native", reopened: true, stable_key: "cam-b" },
        });
        await jest.advanceTimersByTimeAsync(1_000);
        await start;
        // The start dropped the cut that was asked before it.
        expect(await replay()).toEqual([
          ["cameraStart", { camera_index: 1, stable_key: "cam-b" }],
        ]);

        await handleMeetingCommand("meeting_camera_program_select", {
          camera_index: 2,
          stable_key: "cam-c",
        });
        expect(await replay()).toEqual([
          ["cameraStart", { camera_index: 1, stable_key: "cam-b" }],
          ["cameraProgramSelect", { camera_index: 2, stable_key: "cam-c" }],
        ]);
      });

      it("a select that ends as a standby beside a cut leaves that cut as the program", async () => {
        const helper = helperWithOpenInFlight();
        const select = handleMeetingCommand("meeting_camera_select", {
          camera_index: 1,
          stable_key: "cam-b",
        });
        await jest.advanceTimersByTimeAsync(200);
        await handleMeetingCommand("meeting_camera_program_select", {
          camera_index: 2,
          stable_key: "cam-c",
        });
        helper.finish({
          ...runningJob,
          state: "done",
          result: { ok: true, camera_index: 2, selection_source: "native_helper", opened: true, stable_key: "cam-b" },
        });
        await jest.advanceTimersByTimeAsync(1_000);
        await expect(select).resolves.toMatchObject({ success: true });

        expect(await replay()).toEqual([
          ["cameraProgramSelect", { camera_index: 2, stable_key: "cam-c" }],
        ]);
      });

      it("a start whose answer is read after a stop asked after it is not replayed", async () => {
        const helper = helperWithOpenInFlight();
        const start = handleMeetingCommand("meeting_camera_start", {
          camera_index: 1,
          stable_key: "cam-b",
        });
        // Past the first status reads: the next one is 200 ms away.
        await jest.advanceTimersByTimeAsync(180);
        // The job is done in the helper, then the stop reaches it; the
        // bridge reads the stop's answer before the job's.
        helper.finish({
          ...runningJob,
          state: "done",
          result: { ok: true, camera_index: 1, backend: "native", reopened: true, stable_key: "cam-b" },
        });
        await expect(handleMeetingCommand("meeting_camera_stop", {})).resolves.toEqual({
          success: true,
          data: { ok: true },
        });
        await jest.advanceTimersByTimeAsync(1_000);
        await expect(start).resolves.toMatchObject({ success: true });

        expect(await replay()).toEqual([]);
      });

      it("a picture-in-picture change asked before a stop is dropped by it, one asked after it stays", async () => {
        helperWithOpenInFlight();
        await handleMeetingCommand("meeting_camera_pip_set", { camera_index: 2, stable_key: "cam-c" });
        await handleMeetingCommand("meeting_camera_auto_director", { enabled: true });
        await handleMeetingCommand("meeting_camera_stop", {});
        expect(await replay()).toEqual([]);

        await handleMeetingCommand("meeting_camera_pip_set", { camera_index: 0, stable_key: "cam-a" });
        expect(await replay()).toEqual([
          ["cameraPipSet", { camera_index: 0, stable_key: "cam-a" }],
        ]);
      });

      /** Makes the scripted helper take `camera.open_set` as job 1 too. */
      const setAsJob = (): void => {
        const scripted = rpcSpy.getMockImplementation() as (
          method: unknown,
          params: unknown,
        ) => Promise<unknown>;
        rpcSpy.mockImplementation(async (method: unknown, params: unknown) => {
          if (method === "camera.open_set") {
            rpcCalls.push([method as string, params as Record<string, unknown> | undefined]);
            return pendingAnswer;
          }
          return scripted(method, params);
        });
      };
      const setOfAAndC = {
        camera_indices: [0, 2],
        camera_stable_keys: ["cam-a", "cam-c"],
      };
      const setStands = (program: string): Record<string, unknown> => ({
        ...runningJob,
        state: "done",
        result: {
          ok: true,
          program_index: program === "cam-a" ? 0 : 2,
          open: [0, 2],
          program_stable_key: program,
          camera_stable_keys: ["cam-a", "cam-c"],
        },
      });

      it("a set that closes the camera a cut beside it went to: the program of its answer is the newest choice", async () => {
        const helper = helperWithOpenInFlight();
        setAsJob();
        const set = handleMeetingCommand("meeting_camera_open_set", setOfAAndC);
        await jest.advanceTimersByTimeAsync(200);
        // A cut to an open camera that is not in the set goes to the helper
        // at once. The set then closes that camera, and its answer names the
        // camera that is on air when it stands.
        await expect(
          handleMeetingCommand("meeting_camera_program_select", {
            camera_index: 3,
            stable_key: "cam-d",
          }),
        ).resolves.toMatchObject({ success: true });
        helper.finish(setStands("cam-c"));
        await jest.advanceTimersByTimeAsync(1_000);
        await expect(set).resolves.toMatchObject({ success: true });

        expect(await replay()).toEqual([
          ["cameraOpenSet", setOfAAndC],
          ["cameraProgramSelect", { camera_index: 2, stable_key: "cam-c" }],
        ]);
      });

      it("a set whose answer is read after a stop asked after it records nothing, not its program either", async () => {
        const helper = helperWithOpenInFlight();
        setAsJob();
        const set = handleMeetingCommand("meeting_camera_open_set", setOfAAndC);
        await jest.advanceTimersByTimeAsync(180);
        helper.finish(setStands("cam-a"));
        await handleMeetingCommand("meeting_camera_stop", {});
        await jest.advanceTimersByTimeAsync(1_000);
        await expect(set).resolves.toMatchObject({ success: true });

        expect(await replay()).toEqual([]);
      });

      // The program camera a set answers with is the camera that was on air
      // when the set stood. What the helper ran after that is the newer
      // choice, also when it was asked for while the set still opened: a cut
      // to a camera of the set waits in the client until the set stands, a
      // start or a select is the helper's next job.
      describe("the program camera of a set's answer and what the helper ran after the set", () => {
        /**
         * A helper that takes every call that opens cameras as a job of its
         * own, in the order they reach it. A job is not done before `finish`
         * names it.
         */
        const helperWithJobs = (): {
          finish: (job: number, result: Record<string, unknown>) => void;
        } => {
          const jobs = new Map<number, Record<string, unknown>>();
          rpcSpy.mockImplementation(async (method: unknown, params: unknown) => {
            rpcCalls.push([method as string, params as Record<string, unknown> | undefined]);
            const options = (params ?? {}) as Record<string, unknown>;
            switch (method) {
              case "camera.open_set":
              case "camera.start":
              case "camera.select": {
                const job = jobs.size + 1;
                const state = job === 1 ? "running" : "queued";
                jobs.set(job, { job, state, age_ms: 0, run_ms: 0 });
                return { ok: true, open_pending: true, open_job: job, state };
              }
              case "camera.open.status":
                return jobs.get(options.open_job as number);
              case "camera.program_select":
                return { ok: true, program_index: options.camera_index, stable_key: options.stable_key };
              default:
                return { ok: true };
            }
          });
          return {
            finish: (job, result) => {
              jobs.set(job, { job, state: "done", age_ms: 0, run_ms: 0, result });
            },
          };
        };
        const setResult = (program: string): Record<string, unknown> =>
          setStands(program).result as Record<string, unknown>;
        const sentToHelper = (method: string): number =>
          rpcCalls.filter(([sent]) => sent === method).length;

        it("a cut to a camera of the set, asked while the set opens, is the program after the set", async () => {
          const helper = helperWithJobs();
          // cam-a is on air and stays on air while the set of a and c opens.
          const set = handleMeetingCommand("meeting_camera_open_set", setOfAAndC);
          await jest.advanceTimersByTimeAsync(200);
          // A cut to cam-c (a control surface key, beside the set): the
          // client holds it until the set stands, the helper then cuts.
          const cut = handleMeetingCommand("meeting_camera_program_select", {
            camera_index: 2,
            stable_key: "cam-c",
          });
          await jest.advanceTimersByTimeAsync(200);
          expect(sentToHelper("camera.program_select")).toBe(0);

          helper.finish(1, setResult("cam-a"));
          await jest.advanceTimersByTimeAsync(1_000);
          await expect(set).resolves.toMatchObject({ success: true });
          await expect(cut).resolves.toEqual({
            success: true,
            data: { ok: true, program_index: 2, stable_key: "cam-c" },
          });
          expect(sentToHelper("camera.program_select")).toBe(1);

          // cam-c is on air; the replay ends there, not on the camera that
          // was on air when the set stood.
          expect(await replay()).toEqual([
            ["cameraOpenSet", setOfAAndC],
            ["cameraProgramSelect", { camera_index: 2, stable_key: "cam-c" }],
          ]);
        });

        it("a start asked while the set opens runs after it and takes the program from the set's camera", async () => {
          const helper = helperWithJobs();
          const set = handleMeetingCommand("meeting_camera_open_set", setOfAAndC);
          await jest.advanceTimersByTimeAsync(200);
          // The helper's next job: it opens cam-d after the set stands.
          const start = handleMeetingCommand("meeting_camera_start", {
            camera_index: 3,
            stable_key: "cam-d",
          });
          await jest.advanceTimersByTimeAsync(200);

          helper.finish(1, setResult("cam-a"));
          await jest.advanceTimersByTimeAsync(1_000);
          await expect(set).resolves.toMatchObject({ success: true });
          // Between the two jobs cam-a is on air.
          expect(await replay()).toEqual([
            ["cameraOpenSet", setOfAAndC],
            ["cameraProgramSelect", { camera_index: 0, stable_key: "cam-a" }],
          ]);

          const started = { ok: true, camera_index: 3, backend: "native", reopened: true, stable_key: "cam-d" };
          helper.finish(2, started);
          await jest.advanceTimersByTimeAsync(1_000);
          await expect(start).resolves.toEqual({ success: true, data: started });

          // cam-d is on air: the set's camera is the older choice.
          expect(await replay()).toEqual([
            ["cameraOpenSet", setOfAAndC],
            ["cameraStart", { camera_index: 3, stable_key: "cam-d" }],
          ]);
        });

        it("a select asked while the set opens runs after it and is recorded", async () => {
          const helper = helperWithJobs();
          const set = handleMeetingCommand("meeting_camera_open_set", setOfAAndC);
          await jest.advanceTimersByTimeAsync(200);
          const select = handleMeetingCommand("meeting_camera_select", {
            camera_index: 3,
            stable_key: "cam-d",
          });
          await jest.advanceTimersByTimeAsync(200);

          helper.finish(1, setResult("cam-a"));
          await jest.advanceTimersByTimeAsync(1_000);
          await expect(set).resolves.toMatchObject({ success: true });
          helper.finish(2, {
            ok: true,
            camera_index: 3,
            selection_source: "native_helper",
            opened: true,
            stable_key: "cam-d",
          });
          await jest.advanceTimersByTimeAsync(1_000);
          await expect(select).resolves.toMatchObject({ success: true });

          expect(await replay()).toEqual([
            ["cameraOpenSet", setOfAAndC],
            ["cameraSelect", { camera_index: 3, stable_key: "cam-d" }],
          ]);
        });

        it("a cut that went to the helper beside the set and a cut that waited for it: the one that waited is the program", async () => {
          const helper = helperWithJobs();
          const set = handleMeetingCommand("meeting_camera_open_set", setOfAAndC);
          await jest.advanceTimersByTimeAsync(200);
          // cam-d is open and not in the set: this cut is made at once, and
          // the set then closes its camera.
          await expect(
            handleMeetingCommand("meeting_camera_program_select", {
              camera_index: 3,
              stable_key: "cam-d",
            }),
          ).resolves.toMatchObject({ success: true });
          const cut = handleMeetingCommand("meeting_camera_program_select", {
            camera_index: 2,
            stable_key: "cam-c",
          });
          await jest.advanceTimersByTimeAsync(200);
          expect(sentToHelper("camera.program_select")).toBe(1);

          helper.finish(1, setResult("cam-a"));
          await jest.advanceTimersByTimeAsync(1_000);
          await expect(set).resolves.toMatchObject({ success: true });
          await expect(cut).resolves.toMatchObject({ success: true });

          expect(await replay()).toEqual([
            ["cameraOpenSet", setOfAAndC],
            ["cameraProgramSelect", { camera_index: 2, stable_key: "cam-c" }],
          ]);
        });

        // The helper lets a start take the program only when no cut was
        // made since the start was asked for. A cut beside the set counts,
        // also when the set then closes its camera.
        it("a start asked before a cut beside the set ends as a standby: the set's camera stays the program", async () => {
          const helper = helperWithJobs();
          const set = handleMeetingCommand("meeting_camera_open_set", setOfAAndC);
          await jest.advanceTimersByTimeAsync(200);
          const start = handleMeetingCommand("meeting_camera_start", {
            camera_index: 1,
            stable_key: "cam-b",
          });
          await jest.advanceTimersByTimeAsync(200);
          // Asked after the start, made at once; the set closes cam-d.
          await expect(
            handleMeetingCommand("meeting_camera_program_select", {
              camera_index: 3,
              stable_key: "cam-d",
            }),
          ).resolves.toMatchObject({ success: true });

          helper.finish(1, setResult("cam-a"));
          await jest.advanceTimersByTimeAsync(1_000);
          await expect(set).resolves.toMatchObject({ success: true });
          // cam-b opens as a standby: the answer names the camera on air.
          const started = { ok: true, camera_index: 0, backend: "native", reopened: true, stable_key: "cam-b" };
          helper.finish(2, started);
          await jest.advanceTimersByTimeAsync(1_000);
          await expect(start).resolves.toEqual({ success: true, data: started });

          expect(await replay()).toEqual([
            ["cameraOpenSet", setOfAAndC],
            ["cameraStart", { camera_index: 1, stable_key: "cam-b" }],
            ["cameraProgramSelect", { camera_index: 0, stable_key: "cam-a" }],
          ]);
        });

        it("a start asked after a cut beside the set takes the program from the set's camera", async () => {
          const helper = helperWithJobs();
          const set = handleMeetingCommand("meeting_camera_open_set", setOfAAndC);
          await jest.advanceTimersByTimeAsync(200);
          await expect(
            handleMeetingCommand("meeting_camera_program_select", {
              camera_index: 3,
              stable_key: "cam-d",
            }),
          ).resolves.toMatchObject({ success: true });
          const start = handleMeetingCommand("meeting_camera_start", {
            camera_index: 1,
            stable_key: "cam-b",
          });
          await jest.advanceTimersByTimeAsync(200);

          helper.finish(1, setResult("cam-a"));
          await jest.advanceTimersByTimeAsync(1_000);
          await expect(set).resolves.toMatchObject({ success: true });
          const started = { ok: true, camera_index: 1, backend: "native", reopened: true, stable_key: "cam-b" };
          helper.finish(2, started);
          await jest.advanceTimersByTimeAsync(1_000);
          await expect(start).resolves.toEqual({ success: true, data: started });

          expect(await replay()).toEqual([
            ["cameraOpenSet", setOfAAndC],
            ["cameraStart", { camera_index: 1, stable_key: "cam-b" }],
          ]);
        });

        it("a helper that answers the set at the end: the cut that waited for it is the program after it", async () => {
          helperWithOpenInFlight();
          const scripted = rpcSpy.getMockImplementation() as (
            method: unknown,
            params: unknown,
          ) => Promise<unknown>;
          rpcSpy.mockImplementation(async (method: unknown, params: unknown) => {
            const answer = await scripted(method, params);
            if (method === "camera.open_set") {
              // The set opens on the helper's control thread.
              await new Promise((resolve) => setTimeout(resolve, 2_000));
            }
            return answer;
          });
          const set = handleMeetingCommand("meeting_camera_open_set", setOfAAndC);
          await jest.advanceTimersByTimeAsync(200);
          const cut = handleMeetingCommand("meeting_camera_program_select", {
            camera_index: 2,
            stable_key: "cam-c",
          });
          await jest.advanceTimersByTimeAsync(200);
          expect(sentToHelper("camera.program_select")).toBe(0);
          await jest.advanceTimersByTimeAsync(2_000);
          await expect(set).resolves.toMatchObject({ success: true });
          await expect(cut).resolves.toMatchObject({ success: true });

          expect(await replay()).toEqual([
            ["cameraOpenSet", setOfAAndC],
            ["cameraProgramSelect", { camera_index: 2, stable_key: "cam-c" }],
          ]);
        });

        it("the program camera of the set's answer is recorded with the place of its set", async () => {
          const helper = helperWithJobs();
          const set = handleMeetingCommand("meeting_camera_open_set", setOfAAndC);
          await jest.advanceTimersByTimeAsync(200);
          // Takes a place after the set's and answers before the set does.
          await handleMeetingCommand("meeting_camera_auto_director", { enabled: true });
          helper.finish(1, setResult("cam-a"));
          await jest.advanceTimersByTimeAsync(1_000);
          await set;

          const asked = mockNextCameraCallOrder.mock.results.map((result) => result.value as number);
          expect(asked).toHaveLength(2);
          expect(asked[1]).toBeGreaterThan(asked[0]);
          expect(mockNoteCameraSetProgram.mock.calls).toEqual([
            [{ camera_index: 0, stable_key: "cam-a" }, asked[0]],
          ]);
        });
      });

      it("a stop that waits behind older calls does not drop what was asked after it", async () => {
        const helper = helperWithOpenInFlight();
        const start = handleMeetingCommand("meeting_camera_start", {
          camera_index: 1,
          stable_key: "cam-b",
        });
        await jest.advanceTimersByTimeAsync(200);
        // A cut to the camera that opens waits for it; the stop goes to the
        // helper at once and answers after the cut was sent.
        const cut = handleMeetingCommand("meeting_camera_program_select", {
          camera_index: 1,
          stable_key: "cam-b",
        });
        const stop = handleMeetingCommand("meeting_camera_stop", {});
        // Asked after the stop, answered before it.
        await expect(
          handleMeetingCommand("meeting_camera_pip_set", { camera_index: 0, stable_key: "cam-a" }),
        ).resolves.toMatchObject({ success: true });

        helper.finish({
          ...runningJob,
          state: "failed",
          error: {
            code: "camera_start_failed",
            message: "The camera was stopped before it delivered a frame.",
          },
        });
        await jest.advanceTimersByTimeAsync(1_000);
        await expect(start).resolves.toMatchObject({ success: false });
        await expect(cut).resolves.toMatchObject({ success: true });
        await expect(stop).resolves.toEqual({ success: true, data: { ok: true } });
        expect(rpcCalls.map(([method]) => method).filter((method) => method !== "camera.open.status")).toEqual([
          "camera.start",
          "camera.stop",
          "camera.pip_set",
          "camera.program_select",
          "camera.stop",
        ]);

        // The cut was asked before the stop, the picture-in-picture change
        // after it.
        expect(await replay()).toEqual([
          ["cameraPipSet", { camera_index: 0, stable_key: "cam-a" }],
        ]);
      });

      it("a picture-in-picture change that waited for an open a stop ended is not recorded", async () => {
        const helper = helperWithOpenInFlight();
        const start = handleMeetingCommand("meeting_camera_start", {
          camera_index: 1,
          stable_key: "cam-b",
        });
        await jest.advanceTimersByTimeAsync(200);
        const pip = handleMeetingCommand("meeting_camera_pip_set", {
          camera_index: 1,
          stable_key: "cam-b",
        });
        await expect(handleMeetingCommand("meeting_camera_stop", {})).resolves.toEqual({
          success: true,
          data: { ok: true },
        });
        helper.finish({
          ...runningJob,
          state: "failed",
          error: {
            code: "camera_start_failed",
            message: "The camera was stopped before it delivered a frame.",
          },
        });
        await jest.advanceTimersByTimeAsync(1_000);
        await expect(start).resolves.toMatchObject({ success: false });
        // Sent after the stop and answered by the helper, but asked before it.
        await expect(pip).resolves.toMatchObject({ success: true });

        expect(await replay()).toEqual([]);
      });

      it("the auto-director asked before a stop that waits is dropped by that stop", async () => {
        const helper = helperWithOpenInFlight();
        const start = handleMeetingCommand("meeting_camera_start", {
          camera_index: 1,
          stable_key: "cam-b",
        });
        await jest.advanceTimersByTimeAsync(200);
        const cut = handleMeetingCommand("meeting_camera_program_select", {
          camera_index: 1,
          stable_key: "cam-b",
        });
        // Asked before the stop; its answer comes after the stop was asked
        // and before the stop has answered.
        const autoDirector = handleMeetingCommand("meeting_camera_auto_director", { enabled: true });
        const stop = handleMeetingCommand("meeting_camera_stop", {});
        await expect(autoDirector).resolves.toMatchObject({ success: true });

        helper.finish({
          ...runningJob,
          state: "failed",
          error: {
            code: "camera_start_failed",
            message: "The camera was stopped before it delivered a frame.",
          },
        });
        await jest.advanceTimersByTimeAsync(1_000);
        await start;
        await cut;
        await expect(stop).resolves.toMatchObject({ success: true });

        expect(await replay()).toEqual([]);
      });

      it("each command takes its place before its call and records with it", async () => {
        const helper = helperWithOpenInFlight();
        const start = handleMeetingCommand("meeting_camera_start", { stable_key: "cam-b" });
        await jest.advanceTimersByTimeAsync(200);
        await handleMeetingCommand("meeting_camera_program_select", { stable_key: "cam-c" });
        helper.finish({ ...runningJob, state: "done", result: { ok: true, stable_key: "cam-b" } });
        await jest.advanceTimersByTimeAsync(1_000);
        await start;

        const asked = mockNextCameraCallOrder.mock.results.map((result) => result.value as number);
        expect(asked).toHaveLength(2);
        expect(asked[1]).toBeGreaterThan(asked[0]);
        expect(mockNoteCameraCallAsked.mock.calls).toEqual([
          ["cameraProgramSelect", { stable_key: "cam-c" }, asked[1]],
          ["cameraStart", { stable_key: "cam-b" }, asked[0]],
        ]);
      });
    });
  });

  describe("unknown commands", () => {
    it("returns an error for unknown meeting commands", async () => {
      const result = await handleMeetingCommand("meeting_unknown", {});

      expect(result.success).toBe(false);
      expect(result.error).toContain("Unknown meeting command");
    });
  });
});
