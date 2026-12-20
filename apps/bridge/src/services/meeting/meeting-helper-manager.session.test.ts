import { setBridgeContext } from "../bridge-context.js";
import { MeetingHelperManager } from "./meeting-helper-manager.js";
import type { MeetingSessionT } from "./meeting-session-store.js";

// The encoder probe is its own helper process; nothing here may start it.
jest.mock("./meeting-recording-probe.js", () => ({
  ...jest.requireActual("./meeting-recording-probe.js"),
  runMeetingRecordingProbe: jest.fn(),
}));
jest.mock("../postpro/recording-upload-service.js", () => ({
  noteMeetingStatusForRecordingUpload: jest.fn(),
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

type StartOptionsT = { width?: number; height?: number; fps?: number };

type InternalsT = {
  state: string;
  lastStartOptions: StartOptionsT;
  restartTimer: NodeJS.Timeout | null;
  startInternal: (options: StartOptionsT) => Promise<unknown>;
  restoreRuntimeConfig: () => Promise<void>;
  handleProcessExit: (code: number | null) => void;
};

const flushAsync = async (): Promise<void> => {
  for (let index = 0; index < 20; index += 1) {
    await Promise.resolve();
  }
};

describe("meeting-helper-manager: the session the bridge keeps", () => {
  const mockPublishBridgeEvent = jest.fn();
  const mockLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };

  /** The `meeting_error` events with the given code. */
  const errorEvents = (code: string) =>
    mockPublishBridgeEvent.mock.calls
      .map(([event]) => event as { event: string; data?: { code?: string } })
      .filter((event) => event.event === "meeting_error" && event.data?.code === code);

  /**
   * A manager whose helper start the test decides: every start answers with
   * the next entry of `outcomes` (the last one repeats) and moves the state
   * like the real start does.
   */
  const createManager = (outcomes: Array<"running" | "error">) => {
    const manager = new MeetingHelperManager();
    const internals = manager as unknown as InternalsT;
    let calls = 0;
    const startInternal = jest.fn(async (_options: StartOptionsT) => {
      const outcome = outcomes[Math.min(calls, outcomes.length - 1)];
      calls += 1;
      internals.state = outcome;
      return { state: outcome };
    });
    internals.startInternal = startInternal;
    const restoreRuntimeConfig = jest.fn(async () => undefined);
    internals.restoreRuntimeConfig = restoreRuntimeConfig;
    /** The running helper dies on its own. */
    const crash = () => {
      internals.state = "running";
      internals.handleProcessExit(null);
    };
    return { manager, internals, startInternal, restoreRuntimeConfig, crash };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    jest.setSystemTime(1_000_000);
    setBridgeContext({
      userDataDir: "/tmp",
      logPath: "/tmp/bridge.log",
      logger: mockLogger,
      publishBridgeEvent: mockPublishBridgeEvent,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  describe("a helper that does not come back at once", () => {
    it("is tried three times quickly, announced once, and then tried every minute without an end", async () => {
      const { manager, startInternal, crash } = createManager(["error"]);

      crash();
      // The quick attempts: after 1 s, 2 s and 4 s.
      await jest.advanceTimersByTimeAsync(1000);
      expect(startInternal).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(2000);
      expect(startInternal).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(4000);
      expect(startInternal).toHaveBeenCalledTimes(3);
      await flushAsync();
      expect(errorEvents("helper_restart_exhausted")).toHaveLength(1);

      // From here on: once a minute.
      await jest.advanceTimersByTimeAsync(59_000);
      expect(startInternal).toHaveBeenCalledTimes(3);
      await jest.advanceTimersByTimeAsync(1000);
      expect(startInternal).toHaveBeenCalledTimes(4);
      await jest.advanceTimersByTimeAsync(10 * 60_000);
      expect(startInternal).toHaveBeenCalledTimes(14);
      // The operator hears about it once, not every minute.
      expect(errorEvents("helper_restart_exhausted")).toHaveLength(1);

      manager.beginShutdown();
    });

    it("comes back with its camera when a later attempt works", async () => {
      const { manager, internals, startInternal, restoreRuntimeConfig, crash } = createManager([
        "error",
        "error",
        "error",
        "error",
        "running",
      ]);
      internals.lastStartOptions = { width: 1080, height: 1920, fps: 25 };

      crash();
      await jest.advanceTimersByTimeAsync(7000 + 2 * 60_000);
      await flushAsync();

      expect(startInternal).toHaveBeenCalledTimes(5);
      expect(startInternal).toHaveBeenLastCalledWith({ width: 1080, height: 1920, fps: 25 });
      expect(restoreRuntimeConfig).toHaveBeenCalledTimes(1);
      expect(internals.restartTimer).toBeNull();
      const restarted = mockPublishBridgeEvent.mock.calls
        .map(([event]) => event as { event: string; data?: { reason?: string } })
        .filter((event) => event.data?.reason === "engine_restarted");
      expect(restarted).toHaveLength(1);

      manager.beginShutdown();
    });

    it("announces the next series again after it was back", async () => {
      const { manager, crash } = createManager([
        "error",
        "error",
        "error",
        "running",
        "error",
      ]);

      crash();
      await jest.advanceTimersByTimeAsync(7000 + 60_000);
      await flushAsync();
      expect(errorEvents("helper_restart_exhausted")).toHaveLength(1);

      // Back for a while, then it dies again and stays down.
      await jest.advanceTimersByTimeAsync(5 * 60_000);
      crash();
      await jest.advanceTimersByTimeAsync(7000);
      await flushAsync();

      expect(errorEvents("helper_restart_exhausted")).toHaveLength(2);

      manager.beginShutdown();
    });
  });

  describe("a camera that cannot be opened again in the restarted helper", () => {
    type CameraInternalsT = InternalsT & {
      client: unknown;
      requestStatusPublish: (reason: string) => void;
    };

    /** A running helper whose `camera.start` fails `failures` times. */
    const createRunningManager = (failures: number) => {
      const manager = new MeetingHelperManager();
      const internals = manager as unknown as CameraInternalsT;
      let calls = 0;
      const cameraStart = jest.fn(async (_options: Record<string, unknown>) => {
        calls += 1;
        if (calls <= failures) {
          throw new Error("Camera not found.");
        }
        return { ok: true };
      });
      const client = { cameraStart };
      internals.client = client;
      internals.state = "running";
      internals.requestStatusPublish = jest.fn();
      return { manager, internals, cameraStart, client };
    };

    it("is tried again with a growing wait until it opens", async () => {
      // The middle of the jitter: every wait is exactly its nominal length.
      jest.spyOn(Math, "random").mockReturnValue(0.5);
      const { manager, internals, cameraStart } = createRunningManager(3);
      manager.noteCameraCall("cameraStart", { stable_key: "cam-1" });

      await internals.restoreRuntimeConfig();
      expect(cameraStart).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(2000);
      expect(cameraStart).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(4000);
      expect(cameraStart).toHaveBeenCalledTimes(3);
      await jest.advanceTimersByTimeAsync(8000);
      expect(cameraStart).toHaveBeenCalledTimes(4);
      expect(cameraStart).toHaveBeenLastCalledWith({ stable_key: "cam-1" });
      expect(internals.requestStatusPublish).toHaveBeenCalledWith("camera_restored");

      // It opened: nothing more is tried.
      await jest.advanceTimersByTimeAsync(5 * 60_000);
      expect(cameraStart).toHaveBeenCalledTimes(4);
    });

    it("stops being tried when the operator starts another camera", async () => {
      const { manager, internals, cameraStart } = createRunningManager(10);
      manager.noteCameraCall("cameraStart", { stable_key: "cam-1" });
      await internals.restoreRuntimeConfig();
      expect(cameraStart).toHaveBeenCalledTimes(1);

      manager.noteCameraCall("cameraStart", { stable_key: "cam-2" });
      await jest.advanceTimersByTimeAsync(5 * 60_000);

      expect(cameraStart).toHaveBeenCalledTimes(1);
    });

    it("stops being tried when the operator stops the camera", async () => {
      const { manager, internals, cameraStart } = createRunningManager(10);
      manager.noteCameraCall("cameraStart", { stable_key: "cam-1" });
      await internals.restoreRuntimeConfig();

      manager.noteCameraStopped();
      await jest.advanceTimersByTimeAsync(5 * 60_000);

      expect(cameraStart).toHaveBeenCalledTimes(1);
      expect(manager.cameraConnection.getState()).toMatchObject({ desired: false, phase: "off" });
    });

    it("stops being tried when the helper is gone; its restart replays anew", async () => {
      const { manager, internals, cameraStart } = createRunningManager(10);
      manager.noteCameraCall("cameraStart", { stable_key: "cam-1" });
      await internals.restoreRuntimeConfig();

      manager.beginShutdown();
      internals.handleProcessExit(null);
      await jest.advanceTimersByTimeAsync(5 * 60_000);

      expect(cameraStart).toHaveBeenCalledTimes(1);
    });
  });

  describe("the camera in the connection list", () => {
    type StatusInternalsT = InternalsT & {
      client: unknown;
      publishStatus: (reason: string, force: boolean) => Promise<void>;
    };

    /** A running helper whose status reports the given camera fields. */
    const createManagerWithStatus = (engine: Record<string, unknown>) => {
      const manager = new MeetingHelperManager();
      const internals = manager as unknown as StatusInternalsT;
      const state = { engine };
      internals.client = {
        getState: jest.fn(async () => state.engine),
        framebusStatus: jest.fn(async () => ({})),
        keyerGet: jest.fn(async () => ({})),
        recordingStatus: jest.fn(async () => ({ recording: null })),
        virtualCameraStatus: jest.fn(async () => ({})),
      };
      internals.state = "running";
      return { manager, internals, state };
    };

    it("is off while the engine runs without a camera", async () => {
      const { manager, internals } = createManagerWithStatus({ camera_running: false });

      await internals.publishStatus("test", true);

      expect(manager.cameraConnection.getState()).toMatchObject({ desired: false, phase: "off" });
    });

    it("is connected once the helper reports the started camera as running", async () => {
      const { manager, internals } = createManagerWithStatus({ camera_running: true });
      manager.noteCameraCall("cameraStart", { stable_key: "cam-1" });
      expect(manager.cameraConnection.getState().phase).toBe("connecting");

      await internals.publishStatus("test", true);

      expect(manager.cameraConnection.getState()).toMatchObject({
        desired: true,
        phase: "connected",
        target: { kind: "meeting_camera", stable_key: "cam-1" },
        last_error: null,
      });
    });

    it("stays connected when another command drops the kept status read", async () => {
      const { manager, internals } = createManagerWithStatus({ camera_running: true });
      manager.noteCameraCall("cameraStart", { stable_key: "cam-1" });
      await internals.publishStatus("test", true);
      const listener = jest.fn();
      manager.cameraConnection.subscribe(listener);

      // A keyer change announces a state change; the camera did not change.
      manager.noteKeyerConfigured({ enabled: true });
      await internals.publishStatus("keyer_configure", true);

      expect(manager.cameraConnection.getState().phase).toBe("connected");
      expect(listener).not.toHaveBeenCalled();
    });

    it("shows a camera that hangs with the helper's reason", async () => {
      const { manager, internals, state } = createManagerWithStatus({ camera_running: true });
      manager.noteCameraCall("cameraStart", { stable_key: "cam-1" });
      await internals.publishStatus("test", true);

      state.engine = {
        camera_running: true,
        camera_stalled: true,
        camera_last_error: "Camera stopped delivering frames.",
      };
      await internals.publishStatus("status_poll", false);

      expect(manager.cameraConnection.getState()).toMatchObject({
        phase: "connecting",
        last_error: { code: "camera_stalled", message: "Camera stopped delivering frames." },
      });
    });

    it("waits with the next attempt while the camera cannot be opened in a running helper", async () => {
      jest.spyOn(Math, "random").mockReturnValue(0.5);
      const { manager, internals } = createManagerWithStatus({
        camera_running: false,
        camera_last_error: "Camera not found.",
      });
      (internals.client as { cameraStart: unknown }).cameraStart = jest.fn(async () => {
        throw new Error("Camera not found.");
      });
      manager.noteCameraCall("cameraStart", { stable_key: "cam-1", camera_index: 2 });

      await internals.restoreRuntimeConfig();
      await internals.publishStatus("status_poll", false);
      expect(manager.cameraConnection.getState()).toMatchObject({
        desired: true,
        phase: "waiting",
        attempt: 0,
        next_attempt_at: 1_002_000,
        target: { kind: "meeting_camera", stable_key: "cam-1", camera_index: 2 },
        last_error: { code: "camera_not_running", message: "Camera not found." },
      });

      await jest.advanceTimersByTimeAsync(2000);
      await flushAsync();
      expect(manager.cameraConnection.getState()).toMatchObject({
        phase: "waiting",
        attempt: 1,
        next_attempt_at: 1_006_000,
      });

      manager.beginShutdown();
    });

    it("waits with the next attempt after a helper crash and counts the failed ones", async () => {
      const { manager, internals, startInternal, crash } = createManager(["error"]);
      manager.noteCameraCall("cameraStart", { stable_key: "cam-1" });

      crash();
      expect(manager.cameraConnection.getState()).toMatchObject({
        desired: true,
        phase: "waiting",
        attempt: 0,
        next_attempt_at: 1_001_000,
        last_error: { code: "helper_crashed" },
      });

      await jest.advanceTimersByTimeAsync(1000);
      await flushAsync();
      expect(startInternal).toHaveBeenCalledTimes(1);
      expect(manager.cameraConnection.getState()).toMatchObject({
        phase: "waiting",
        attempt: 1,
        next_attempt_at: 1_003_000,
      });

      await jest.advanceTimersByTimeAsync(6000);
      await flushAsync();
      // The quick attempts are used up: the next one comes in a minute.
      expect(manager.cameraConnection.getState()).toMatchObject({
        phase: "waiting",
        attempt: 3,
        next_attempt_at: 1_067_000,
      });
      expect(internals.restartTimer).not.toBeNull();

      manager.beginShutdown();
    });

    it("is off after the operator stopped the engine", async () => {
      const { manager, crash } = createManager(["error"]);
      manager.noteCameraCall("cameraStart", { stable_key: "cam-1" });
      crash();

      await manager.stop();

      expect(manager.cameraConnection.getState()).toMatchObject({
        desired: false,
        phase: "off",
        target: null,
      });
    });
  });

  describe("the virtual camera in the connection list", () => {
    type StatusInternalsT = InternalsT & {
      client: unknown;
      publishStatus: (reason: string, force: boolean) => Promise<void>;
    };

    /** A running helper whose status reports the given virtual camera status. */
    const createManagerWithVirtualCamera = (virtualCamera: Record<string, unknown>) => {
      const manager = new MeetingHelperManager();
      const internals = manager as unknown as StatusInternalsT;
      const state = { virtualCamera };
      internals.client = {
        getState: jest.fn(async () => ({ camera_running: true })),
        framebusStatus: jest.fn(async () => ({})),
        keyerGet: jest.fn(async () => ({})),
        recordingStatus: jest.fn(async () => ({ recording: null })),
        virtualCameraStatus: jest.fn(async () => state.virtualCamera),
      };
      internals.state = "running";
      return { manager, internals, state };
    };

    it("is off while nobody switched it on, also when the extension is active", async () => {
      const { manager, internals } = createManagerWithVirtualCamera({ running: true });

      await internals.publishStatus("test", true);

      expect(manager.virtualCameraConnection.getState()).toMatchObject({
        desired: false,
        phase: "off",
        target: null,
      });
    });

    it("is connected once it is switched on and the status says the system offers it", async () => {
      const { manager, internals } = createManagerWithVirtualCamera({ running: true });

      manager.noteVirtualCameraStarted();
      expect(manager.virtualCameraConnection.getState()).toMatchObject({
        desired: true,
        phase: "connecting",
      });

      await internals.publishStatus("test", true);

      expect(manager.virtualCameraConnection.getState()).toMatchObject({
        desired: true,
        phase: "connected",
        target: { kind: "virtual_camera" },
        last_error: null,
      });
    });

    it("says why the system does not offer it although it is switched on", async () => {
      const { manager, internals } = createManagerWithVirtualCamera({
        running: false,
        requiresUserApproval: true,
        code: "user_activation_required",
        message: "Allow the camera extension in System Settings.",
      });
      manager.noteVirtualCameraStarted();

      await internals.publishStatus("test", true);

      expect(manager.virtualCameraConnection.getState()).toMatchObject({
        desired: true,
        phase: "connecting",
        last_error: {
          code: "user_activation_required",
          message: "Allow the camera extension in System Settings.",
        },
      });
    });

    it("follows the status when the system starts to offer it", async () => {
      const { manager, internals, state } = createManagerWithVirtualCamera({
        running: false,
        code: "user_activation_required",
        message: "Allow the camera extension in System Settings.",
      });
      manager.noteVirtualCameraStarted();
      await internals.publishStatus("test", true);

      state.virtualCamera = { running: true };
      await internals.publishStatus("test", true);

      expect(manager.virtualCameraConnection.getState()).toMatchObject({
        phase: "connected",
        last_error: null,
      });
    });

    it("is off again once it is switched off", async () => {
      const { manager, internals } = createManagerWithVirtualCamera({ running: true });
      manager.noteVirtualCameraStarted();
      await internals.publishStatus("test", true);

      manager.noteVirtualCameraStopped();

      expect(manager.virtualCameraConnection.getState()).toMatchObject({
        desired: false,
        phase: "off",
      });
      expect(manager.virtualCameraConnection.getState().stats).toMatchObject({
        connects: 1,
        drops: 0,
      });
    });

    it("is off after the operator stopped the engine", async () => {
      const { manager, internals } = createManagerWithVirtualCamera({ running: true });
      manager.noteVirtualCameraStarted();
      await internals.publishStatus("test", true);

      await manager.stop();

      expect(manager.virtualCameraConnection.getState()).toMatchObject({
        desired: false,
        phase: "off",
      });
    });
  });

  describe("the session on disk", () => {
    /** The session store, in memory. */
    const createStore = (initial: MeetingSessionT | null = null) => {
      const state = { session: initial };
      const store = {
        save: jest.fn(async (session: MeetingSessionT) => {
          state.session = JSON.parse(JSON.stringify(session)) as MeetingSessionT;
        }),
        clear: jest.fn(async () => {
          state.session = null;
        }),
        load: jest.fn(async () => state.session),
      };
      return { store, state };
    };

    const SAVED: MeetingSessionT = {
      start_options: { width: 1080, height: 1920, fps: 25 },
      camera_calls: { cameraStart: { stable_key: "cam-1" } },
      keyer_config: { enabled: true },
      virtual_camera: true,
    };

    /** A manager with the given store whose helper start the test decides. */
    const createManagerWithStore = (
      store: ReturnType<typeof createStore>["store"],
      outcomes: Array<"running" | "error"> = ["running"],
    ) => {
      const manager = new MeetingHelperManager({ sessionStore: store });
      const internals = manager as unknown as InternalsT;
      let calls = 0;
      const startInternal = jest.fn(async (_options: StartOptionsT) => {
        const outcome = outcomes[Math.min(calls, outcomes.length - 1)];
        calls += 1;
        internals.state = outcome;
        return { state: outcome };
      });
      internals.startInternal = startInternal;
      const restoreRuntimeConfig = jest.fn(async () => undefined);
      internals.restoreRuntimeConfig = restoreRuntimeConfig;
      return { manager, internals, startInternal, restoreRuntimeConfig };
    };

    describe("is written while the session runs", () => {
      it("with the start options, the camera, the keyer and the virtual camera", async () => {
        const { store, state } = createStore();
        const { manager } = createManagerWithStore(store);

        await manager.start({ width: 1080, height: 1920, fps: 25 });
        manager.noteCameraCall("cameraStart", { stable_key: "cam-1" });
        manager.noteKeyerConfigured({ enabled: true });
        manager.noteVirtualCameraStarted();
        await flushAsync();

        expect(state.session).toEqual(SAVED);
        manager.beginShutdown();
      });

      it("follows what the operator changes", async () => {
        const { store, state } = createStore();
        const { manager } = createManagerWithStore(store);
        await manager.start({});
        manager.noteCameraCall("cameraStart", { stable_key: "cam-1" });
        manager.noteVirtualCameraStarted();
        await flushAsync();

        manager.noteCameraStopped();
        manager.noteVirtualCameraStopped();
        await flushAsync();

        expect(state.session).toEqual({
          start_options: {},
          camera_calls: {},
          keyer_config: null,
          virtual_camera: false,
        });
        manager.beginShutdown();
      });

      it("is removed when the operator stops the engine", async () => {
        const { store, state } = createStore();
        const { manager } = createManagerWithStore(store);
        await manager.start({});
        manager.noteCameraCall("cameraStart", { stable_key: "cam-1" });
        await flushAsync();

        await manager.stop();
        await flushAsync();

        expect(state.session).toBeNull();
      });

      it("stays when the bridge shuts down, so the camera comes back with it", async () => {
        const { store, state } = createStore();
        const { manager } = createManagerWithStore(store);
        await manager.start({ width: 1080, height: 1920, fps: 25 });
        manager.noteCameraCall("cameraStart", { stable_key: "cam-1" });
        manager.noteKeyerConfigured({ enabled: true });
        manager.noteVirtualCameraStarted();
        await flushAsync();

        manager.beginShutdown();
        await manager.stop();
        await flushAsync();

        expect(state.session).toEqual(SAVED);
        expect(store.clear).not.toHaveBeenCalled();
      });

      it("is not written for calls that reach a manager whose engine never started", async () => {
        const { store } = createStore();
        const { manager } = createManagerWithStore(store);

        manager.noteKeyerConfigured({ enabled: true });
        await flushAsync();

        expect(store.save).not.toHaveBeenCalled();
      });
    });

    describe("at the bridge's start", () => {
      it("brings back a session that had a camera: same format, then camera, keyer and virtual camera", async () => {
        const { store } = createStore(SAVED);
        const { manager, startInternal, restoreRuntimeConfig } = createManagerWithStore(store);

        await manager.restoreOnBoot();

        expect(startInternal).toHaveBeenCalledTimes(1);
        expect(startInternal).toHaveBeenCalledWith({ width: 1080, height: 1920, fps: 25 });
        expect(restoreRuntimeConfig).toHaveBeenCalledTimes(1);
        expect(manager.restorableCameraCallMethods()).toEqual(["cameraStart"]);
        expect(manager.cameraConnection.getState()).toMatchObject({
          desired: true,
          target: { kind: "meeting_camera", stable_key: "cam-1" },
        });
        // The saved session had the virtual camera on: it is wanted again.
        expect(manager.virtualCameraConnection.getState()).toMatchObject({
          desired: true,
          target: { kind: "virtual_camera" },
        });
        expect(mockLogger.info).toHaveBeenCalledWith(
          "[Meeting] Restoring the meeting session of the last bridge run (camera was on)",
        );
        manager.beginShutdown();
      });

      it("replays keyer and virtual camera of the saved session", async () => {
        const { store } = createStore(SAVED);
        const manager = new MeetingHelperManager({ sessionStore: store });
        const internals = manager as unknown as InternalsT & { client: unknown };
        const client = {
          keyerConfigure: jest.fn(async () => ({})),
          cameraStart: jest.fn(async () => ({})),
          virtualCameraStart: jest.fn(async () => ({})),
          getState: jest.fn(async () => ({ camera_running: true })),
          framebusStatus: jest.fn(async () => ({})),
          keyerGet: jest.fn(async () => ({})),
          recordingStatus: jest.fn(async () => ({ recording: null })),
          virtualCameraStatus: jest.fn(async () => ({})),
        };
        internals.startInternal = jest.fn(async () => {
          internals.client = client;
          internals.state = "running";
          return { state: "running" };
        });

        await manager.restoreOnBoot();

        expect(client.keyerConfigure).toHaveBeenCalledWith({ enabled: true });
        expect(client.cameraStart).toHaveBeenCalledWith({ stable_key: "cam-1" });
        expect(client.virtualCameraStart).toHaveBeenCalledWith({ allowElevation: false });
        expect(manager.cameraConnection.getState().phase).toBe("connected");
        manager.beginShutdown();
      });

      it("does nothing without a saved session", async () => {
        const { store } = createStore(null);
        const { manager, startInternal } = createManagerWithStore(store);

        await manager.restoreOnBoot();

        expect(startInternal).not.toHaveBeenCalled();
      });

      it("does not start an engine that ran without a camera", async () => {
        const { store } = createStore({ ...SAVED, camera_calls: {} });
        const { manager, startInternal } = createManagerWithStore(store);

        await manager.restoreOnBoot();

        expect(startInternal).not.toHaveBeenCalled();
        expect(manager.cameraConnection.getState()).toMatchObject({ desired: false, phase: "off" });
      });

      it("keeps trying when the helper does not start, and restores once it does", async () => {
        const { store } = createStore(SAVED);
        const { manager, startInternal, restoreRuntimeConfig } = createManagerWithStore(store, [
          "error",
          "error",
          "running",
        ]);

        await manager.restoreOnBoot();
        expect(startInternal).toHaveBeenCalledTimes(1);
        expect(restoreRuntimeConfig).not.toHaveBeenCalled();
        expect(manager.cameraConnection.getState()).toMatchObject({
          desired: true,
          phase: "waiting",
        });

        await jest.advanceTimersByTimeAsync(1000 + 2000);
        await flushAsync();

        expect(startInternal).toHaveBeenCalledTimes(3);
        expect(restoreRuntimeConfig).toHaveBeenCalledTimes(1);
        manager.beginShutdown();
      });

      it("leaves an engine alone that someone started in the meantime", async () => {
        const { store } = createStore(SAVED);
        const { manager, internals, startInternal, restoreRuntimeConfig } =
          createManagerWithStore(store);
        internals.state = "running";

        await manager.restoreOnBoot();

        expect(startInternal).not.toHaveBeenCalled();
        expect(restoreRuntimeConfig).not.toHaveBeenCalled();
        expect(manager.restorableCameraCallMethods()).toEqual([]);
      });

      it("does nothing once the bridge is shutting down", async () => {
        const { store } = createStore(SAVED);
        const { manager, startInternal } = createManagerWithStore(store);
        manager.beginShutdown();

        await manager.restoreOnBoot();

        expect(startInternal).not.toHaveBeenCalled();
      });

      it("keeps the saved session through the restore", async () => {
        const { store, state } = createStore(SAVED);
        const { manager } = createManagerWithStore(store);

        await manager.restoreOnBoot();
        await flushAsync();

        expect(state.session).toEqual(SAVED);
        expect(store.clear).not.toHaveBeenCalled();
        manager.beginShutdown();
      });
    });

    describe("follows the order the camera calls were asked in", () => {
      it("holds the program camera a set answered with", async () => {
        const { store, state } = createStore();
        const { manager } = createManagerWithStore(store);
        await manager.start({});

        const set = manager.nextCameraCallOrder();
        manager.noteCameraCall("cameraOpenSet", { camera_stable_keys: ["cam-a", "cam-b"] }, set);
        manager.noteCameraSetProgram({ stable_key: "cam-a" }, set);
        await flushAsync();

        expect(state.session?.camera_calls).toEqual({
          cameraOpenSet: { camera_stable_keys: ["cam-a", "cam-b"] },
          cameraProgramSelect: { stable_key: "cam-a" },
        });
        expect(manager.cameraConnection.getState()).toMatchObject({
          desired: true,
          target: { kind: "meeting_camera", stable_key: "cam-a" },
        });
        manager.beginShutdown();
      });

      it("is not written again for a call that a newer one outranks", async () => {
        const { store, state } = createStore();
        const { manager } = createManagerWithStore(store);
        await manager.start({});
        const older = manager.nextCameraCallOrder();
        const newer = manager.nextCameraCallOrder();
        manager.noteCameraCall("cameraStart", { stable_key: "cam-2" }, newer);
        await flushAsync();
        const saves = store.save.mock.calls.length;

        // The older start answers after the newer one.
        expect(manager.noteCameraCall("cameraStart", { stable_key: "cam-1" }, older)).toBe(false);
        await flushAsync();

        expect(store.save).toHaveBeenCalledTimes(saves);
        expect(state.session?.camera_calls).toEqual({ cameraStart: { stable_key: "cam-2" } });
        manager.beginShutdown();
      });

      it("keeps a camera that was asked for after a stop, also when the stop answers last", async () => {
        const { store, state } = createStore();
        const { manager } = createManagerWithStore(store);
        await manager.start({});
        const first = manager.nextCameraCallOrder();
        manager.noteCameraCall("cameraStart", { stable_key: "cam-1" }, first);
        const stop = manager.nextCameraCallOrder();
        const second = manager.nextCameraCallOrder();
        manager.noteCameraCall("cameraStart", { stable_key: "cam-2" }, second);

        manager.noteCameraStopped(stop);
        await flushAsync();

        expect(state.session?.camera_calls).toEqual({ cameraStart: { stable_key: "cam-2" } });
        expect(manager.cameraConnection.getState()).toMatchObject({
          desired: true,
          target: { kind: "meeting_camera", stable_key: "cam-2" },
        });
        manager.beginShutdown();
      });

      it("treats a restored session as older than anything asked for in the new run", async () => {
        const restored: MeetingSessionT = {
          ...SAVED,
          camera_calls: {
            cameraOpenSet: { camera_stable_keys: ["cam-a", "cam-b"] },
            cameraProgramSelect: { stable_key: "cam-b" },
          },
        };
        const { store, state } = createStore(restored);
        const { manager } = createManagerWithStore(store);
        await manager.restoreOnBoot();
        expect(manager.restorableCameraCallMethods()).toEqual([
          "cameraOpenSet",
          "cameraProgramSelect",
        ]);

        // A cut in the new run replaces the restored one.
        expect(manager.noteCameraCall("cameraProgramSelect", { stable_key: "cam-a" })).toBe(true);
        await flushAsync();
        expect(state.session?.camera_calls).toEqual({
          cameraOpenSet: { camera_stable_keys: ["cam-a", "cam-b"] },
          cameraProgramSelect: { stable_key: "cam-a" },
        });

        // A stop in the new run ends everything that was restored.
        manager.noteCameraStopped();
        await flushAsync();
        expect(state.session?.camera_calls).toEqual({});
        expect(manager.cameraConnection.getState()).toMatchObject({ desired: false, phase: "off" });
        manager.beginShutdown();
      });
    });
  });

  describe("what ends the attempts", () => {
    it("a stop by the operator", async () => {
      const { manager, internals, startInternal, crash } = createManager(["error"]);
      crash();
      await jest.advanceTimersByTimeAsync(7000);
      expect(startInternal).toHaveBeenCalledTimes(3);

      await manager.stop();
      expect(internals.restartTimer).toBeNull();
      await jest.advanceTimersByTimeAsync(10 * 60_000);

      expect(startInternal).toHaveBeenCalledTimes(3);
    });

    it("the bridge shutting down", async () => {
      const { manager, internals, startInternal, crash } = createManager(["error"]);
      crash();
      await jest.advanceTimersByTimeAsync(7000);

      manager.beginShutdown();
      expect(internals.restartTimer).toBeNull();
      await jest.advanceTimersByTimeAsync(10 * 60_000);

      expect(startInternal).toHaveBeenCalledTimes(3);
    });

    it("a start by the operator, which takes over", async () => {
      const { manager, startInternal, crash } = createManager(["error", "error", "error", "running"]);
      crash();
      await jest.advanceTimersByTimeAsync(7000);
      expect(startInternal).toHaveBeenCalledTimes(3);

      await manager.start({ width: 1920, height: 1080, fps: 30 });
      expect(startInternal).toHaveBeenCalledTimes(4);
      await jest.advanceTimersByTimeAsync(10 * 60_000);

      expect(startInternal).toHaveBeenCalledTimes(4);
      manager.beginShutdown();
    });
  });
});
