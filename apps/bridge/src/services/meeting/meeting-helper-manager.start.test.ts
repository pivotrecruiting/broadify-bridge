import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { setBridgeContext } from "../bridge-context.js";
import {
  __setMeetingHelperPathForTesting,
  MeetingHelperManager,
} from "./meeting-helper-manager.js";

// The real start() runs here; only the process and its control channel are fake.
jest.mock("node:child_process", () => ({
  ...jest.requireActual("node:child_process"),
  spawn: jest.fn(),
  execFileSync: jest.fn(() => ""),
  spawnSync: jest.fn(() => ({ status: 0, stdout: "", stderr: "" })),
}));
jest.mock("./meeting-recording-probe.js", () => ({
  ...jest.requireActual("./meeting-recording-probe.js"),
  runMeetingRecordingProbe: jest.fn(),
}));
jest.mock("../postpro/recording-upload-service.js", () => ({
  noteMeetingStatusForRecordingUpload: jest.fn(),
}));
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

type FakeChildT = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: jest.Mock;
};

/** What the next helper process does. */
type HelperBehaviourT = {
  /** Reports `ready` right after its launch. */
  ready: boolean;
  /** Answers `control.ping`. */
  answers: boolean;
  /** Ends this long after SIGTERM; null = it does not end. */
  exitAfterKillMs: number | null;
};

type InternalsT = {
  state: string;
  createHelperClient: (path: string) => unknown;
};

const WORKS: HelperBehaviourT = { ready: true, answers: true, exitAfterKillMs: 50 };
const SILENT: HelperBehaviourT = { ready: true, answers: false, exitAfterKillMs: 50 };

describe("meeting-helper-manager: the real start", () => {
  const mockSpawn = spawn as unknown as jest.Mock;
  const mockPublishBridgeEvent = jest.fn();
  const mockLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  let directory: string;
  let previousModelsDir: string | undefined;
  let behaviour: HelperBehaviourT;
  let children: FakeChildT[];

  const errorEvents = (code: string) =>
    mockPublishBridgeEvent.mock.calls
      .map(([event]) => event as { event: string; data?: { code?: string } })
      .filter((event) => event.event === "meeting_error" && event.data?.code === code);

  const createManager = () => {
    const manager = new MeetingHelperManager();
    const internals = manager as unknown as InternalsT;
    internals.createHelperClient = () => {
      const { answers } = behaviour;
      return new Proxy(
        {},
        {
          get: (_target, name) => {
            if (name === "then") {
              return undefined;
            }
            if (name === "pingOrThrow") {
              return async () => {
                if (!answers) {
                  throw new Error("no answer");
                }
                return true;
              };
            }
            return async () => ({});
          },
        },
      );
    };
    return { manager, internals };
  };

  /** Let time pass; real I/O (the free port lookup) gets its turn in between. */
  const pass = async (ms: number) => {
    const stepMs = 50;
    for (let elapsed = 0; elapsed < ms; elapsed += stepMs) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      await jest.advanceTimersByTimeAsync(stepMs);
    }
  };

  const passUntil = async (condition: () => boolean, maxMs = 30_000) => {
    for (let elapsed = 0; elapsed < maxMs && !condition(); elapsed += 50) {
      await pass(50);
    }
    expect(condition()).toBe(true);
  };

  /** stop() waits for the helper's own shutdown, on the fake clock. */
  const stop = async (manager: MeetingHelperManager) => {
    const stopped = manager.stop();
    await pass(300);
    await stopped;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
    directory = mkdtempSync(join(tmpdir(), "meeting-helper-start-"));
    const helperPath = join(directory, "meeting-helper");
    for (const name of ["meeting-helper", "MODNet.mlpackage", "modnet.onnx"]) {
      writeFileSync(join(directory, name), "");
    }
    previousModelsDir = process.env.BRIDGE_MEETING_MODELS_DIR;
    process.env.BRIDGE_MEETING_MODELS_DIR = directory;
    __setMeetingHelperPathForTesting(helperPath);
    setBridgeContext({
      userDataDir: directory,
      logPath: join(directory, "bridge.log"),
      logger: mockLogger,
      publishBridgeEvent: mockPublishBridgeEvent,
    });
    behaviour = WORKS;
    children = [];
    mockSpawn.mockImplementation(() => {
      const { ready, exitAfterKillMs } = behaviour;
      const child = new EventEmitter() as FakeChildT;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      let ending = false;
      child.kill = jest.fn(() => {
        if (!ending && exitAfterKillMs !== null) {
          ending = true;
          setTimeout(() => child.emit("exit", null, "SIGTERM"), exitAfterKillMs);
        }
        return true;
      });
      children.push(child);
      if (ready) {
        process.nextTick(() =>
          child.stdout.emit("data", Buffer.from('{"type":"ready"}\n')),
        );
      }
      return child;
    });
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    __setMeetingHelperPathForTesting(null);
    if (previousModelsDir === undefined) {
      delete process.env.BRIDGE_MEETING_MODELS_DIR;
    } else {
      process.env.BRIDGE_MEETING_MODELS_DIR = previousModelsDir;
    }
    rmSync(directory, { recursive: true, force: true });
  });

  it("keeps trying after a crash although every failed helper ends after its start was given up", async () => {
    const { manager, internals } = createManager();
    void manager.start();
    await passUntil(() => internals.state === "running");

    behaviour = SILENT;
    children[0].emit("exit", null, "SIGKILL");
    expect(internals.state).toBe("error");

    // Three quick attempts, then the operator is told once.
    await passUntil(() => errorEvents("helper_restart_exhausted").length > 0);
    expect(children).toHaveLength(4);

    // One attempt a minute from then on.
    await pass(130_000);
    expect(children.length).toBeGreaterThanOrEqual(6);
    expect(errorEvents("helper_restart_exhausted")).toHaveLength(1);
    expect(internals.state).not.toBe("stopped");

    // The helper works again: the next attempt brings the engine back.
    behaviour = WORKS;
    await passUntil(() => internals.state === "running", 70_000);
    await stop(manager);
  }, 30_000);

  it("leaves a running engine alone when the helper of an earlier start ends", async () => {
    const { manager, internals } = createManager();
    behaviour = { ...SILENT, exitAfterKillMs: null };
    void manager.start();
    await passUntil(() => internals.state === "error");

    behaviour = WORKS;
    void manager.start();
    await passUntil(() => internals.state === "running");
    children[0].emit("exit", null, "SIGKILL");
    await pass(2_000);

    expect(internals.state).toBe("running");
    expect(children).toHaveLength(2);
    expect(manager.getClient()).not.toBeNull();
    await stop(manager);
  });

  it("is stopped after a stop during the start, without an error and without a restart", async () => {
    const { manager, internals } = createManager();
    behaviour = { ...WORKS, ready: false };
    const started = manager.start();
    await passUntil(() => children.length === 1);
    expect(internals.state).toBe("starting");

    await stop(manager);

    await expect(started).resolves.toMatchObject({ state: "stopped" });
    await pass(70_000);
    expect(internals.state).toBe("stopped");
    expect(children).toHaveLength(1);
    expect(children[0].kill).toHaveBeenCalled();
    expect(errorEvents("start_failed")).toHaveLength(0);
  });
});
