import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setBridgeContext } from "../bridge-context.js";
import {
  isCameraWantedInSession,
  MeetingSessionStore,
  type MeetingSessionT,
} from "./meeting-session-store.js";

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

const SESSION: MeetingSessionT = {
  start_options: { width: 1080, height: 1920, fps: 25 },
  camera_calls: {
    cameraStart: { stable_key: "cam-1", camera_index: 0 },
    cameraPipSet: { stable_key: "cam-2", enabled: true },
  },
  keyer_config: { enabled: true, mode: "blur" },
  virtual_camera: true,
};

describe("MeetingSessionStore", () => {
  let userDataDir: string;

  const sessionFilePath = () => path.join(userDataDir, "meeting", "meeting-session.json");

  beforeEach(async () => {
    jest.clearAllMocks();
    userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "meeting-session-store-"));
    setBridgeContext({
      userDataDir,
      logger: mockLogger,
      logPath: path.join(userDataDir, "bridge.log"),
    });
  });

  afterEach(async () => {
    await fs.rm(userDataDir, { recursive: true, force: true });
  });

  it("is empty before anything was saved", async () => {
    expect(await new MeetingSessionStore().load()).toBeNull();
  });

  it("gives back what was saved, to another instance as well", async () => {
    await new MeetingSessionStore().save(SESSION);

    expect(await new MeetingSessionStore().load()).toEqual(SESSION);
  });

  it("keeps the last of several saves that were not awaited", async () => {
    const store = new MeetingSessionStore();
    void store.save(SESSION);
    void store.save({ ...SESSION, virtual_camera: false });
    await store.save({ ...SESSION, keyer_config: null });

    expect(await new MeetingSessionStore().load()).toEqual({ ...SESSION, keyer_config: null });
  });

  it("is empty again after a clear, also when a save was still under way", async () => {
    const store = new MeetingSessionStore();
    void store.save(SESSION);
    await store.clear();

    expect(await new MeetingSessionStore().load()).toBeNull();
    await expect(fs.access(sessionFilePath())).rejects.toThrow();
  });

  it("a clear without a file is fine", async () => {
    await expect(new MeetingSessionStore().clear()).resolves.toBeUndefined();
  });

  it.each([
    ["not JSON", "{ nope"],
    ["another version", JSON.stringify({ version: 2, ...SESSION })],
    ["no camera calls object", JSON.stringify({ version: 1, ...SESSION, camera_calls: [] })],
    [
      "a camera call the bridge does not replay",
      JSON.stringify({
        version: 1,
        ...SESSION,
        camera_calls: { shutdown: {} },
      }),
    ],
    [
      "a start option that is not a number",
      JSON.stringify({ version: 1, ...SESSION, start_options: { width: "1080" } }),
    ],
  ])("ignores a file that is not a session of this bridge (%s)", async (_name, content) => {
    await fs.mkdir(path.dirname(sessionFilePath()), { recursive: true });
    await fs.writeFile(sessionFilePath(), content, "utf-8");

    expect(await new MeetingSessionStore().load()).toBeNull();
  });

  it("ignores a file that is too large to be a session", async () => {
    await fs.mkdir(path.dirname(sessionFilePath()), { recursive: true });
    await fs.writeFile(
      sessionFilePath(),
      JSON.stringify({ version: 1, ...SESSION, keyer_config: { blob: "x".repeat(300_000) } }),
      "utf-8",
    );

    expect(await new MeetingSessionStore().load()).toBeNull();
  });

  it("a failing disk does not throw into the caller", async () => {
    setBridgeContext({
      userDataDir: path.join(userDataDir, "missing\0dir"),
      logger: mockLogger,
      logPath: path.join(userDataDir, "bridge.log"),
    });
    const store = new MeetingSessionStore();

    await expect(store.save(SESSION)).resolves.toBeUndefined();
    await expect(store.load()).resolves.toBeNull();
    expect(mockLogger.warn).toHaveBeenCalled();
  });
});

describe("isCameraWantedInSession", () => {
  it("is true when a call that puts a camera on air was recorded", () => {
    expect(isCameraWantedInSession(SESSION)).toBe(true);
    expect(
      isCameraWantedInSession({ ...SESSION, camera_calls: { cameraOpenSet: { cameras: [] } } }),
    ).toBe(true);
    expect(
      isCameraWantedInSession({ ...SESSION, camera_calls: { cameraSelect: { camera_index: 1 } } }),
    ).toBe(true);
  });

  it("is false for an engine that ran without a camera", () => {
    expect(isCameraWantedInSession({ ...SESSION, camera_calls: {} })).toBe(false);
    expect(
      isCameraWantedInSession({ ...SESSION, camera_calls: { cameraPipSet: { enabled: false } } }),
    ).toBe(false);
  });
});
