import { setBridgeContext } from "../bridge-context.js";
import { MeetingHelperManager } from "./meeting-helper-manager.js";

// The encoder probe is its own helper process; nothing here may start it.
jest.mock("./meeting-recording-probe.js", () => ({
  ...jest.requireActual("./meeting-recording-probe.js"),
  runMeetingRecordingProbe: jest.fn(),
}));
jest.mock("../postpro/recording-upload-service.js", () => ({
  noteMeetingStatusForRecordingUpload: jest.fn(),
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
