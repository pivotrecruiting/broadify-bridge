import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { setBridgeContext } from "../bridge-context.js";
import {
  MEETING_CAMERA_ROTATIONS_MAX_ENTRIES,
  MeetingCameraRotationStore,
  getMeetingCameraRotationStore,
} from "./meeting-camera-rotation-store.js";

describe("MeetingCameraRotationStore", () => {
  let userDataDir: string;
  const filePath = () => join(userDataDir, "meeting", "camera-rotations.json");

  beforeEach(() => {
    userDataDir = mkdtempSync(join(tmpdir(), "broadify-rotations-"));
  });

  afterEach(() => {
    rmSync(userDataDir, { recursive: true, force: true });
  });

  it("is empty without a file", () => {
    const store = new MeetingCameraRotationStore(userDataDir);
    expect(store.list()).toEqual([]);
    expect(store.get("cam-a")).toBe(0);
  });

  it("saves and loads rotations in <userDataDir>/meeting/camera-rotations.json", async () => {
    await new MeetingCameraRotationStore(userDataDir).set("cam-a", 90);
    await new MeetingCameraRotationStore(userDataDir).set("cam-b", 270);

    expect(JSON.parse(readFileSync(filePath(), "utf8"))).toEqual({
      version: 1,
      rotations: { "cam-a": 90, "cam-b": 270 },
    });
    const reloaded = new MeetingCameraRotationStore(userDataDir);
    expect(reloaded.get("cam-a")).toBe(90);
    expect(reloaded.get("cam-b")).toBe(270);
    expect(reloaded.list()).toEqual([
      { stable_key: "cam-a", rotation: 90 },
      { stable_key: "cam-b", rotation: 270 },
    ]);
  });

  it("removes the entry for rotation 0", async () => {
    const store = new MeetingCameraRotationStore(userDataDir);
    await store.set("cam-a", 180);
    await store.set("cam-a", 0);

    expect(store.get("cam-a")).toBe(0);
    expect(JSON.parse(readFileSync(filePath(), "utf8"))).toEqual({
      version: 1,
      rotations: {},
    });
  });

  it("keeps both rotations of two concurrent sets", async () => {
    const store = new MeetingCameraRotationStore(userDataDir);

    await Promise.all([store.set("cam-a", 90), store.set("cam-b", 270)]);

    expect(store.list()).toEqual([
      { stable_key: "cam-a", rotation: 90 },
      { stable_key: "cam-b", rotation: 270 },
    ]);
    expect(JSON.parse(readFileSync(filePath(), "utf8"))).toEqual({
      version: 1,
      rotations: { "cam-a": 90, "cam-b": 270 },
    });
  });

  it("a failed write does not block the next set", async () => {
    // A file where the meeting directory belongs makes the first write fail.
    writeFileSync(join(userDataDir, "meeting"), "");
    const store = new MeetingCameraRotationStore(userDataDir);

    await expect(store.set("cam-a", 90)).rejects.toThrow();
    expect(store.get("cam-a")).toBe(0);
    rmSync(join(userDataDir, "meeting"));
    await store.set("cam-b", 180);

    expect(store.list()).toEqual([{ stable_key: "cam-b", rotation: 180 }]);
  });

  it(`keeps at most ${MEETING_CAMERA_ROTATIONS_MAX_ENTRIES} cameras, dropping the oldest`, async () => {
    const store = new MeetingCameraRotationStore(userDataDir);
    for (let index = 0; index < MEETING_CAMERA_ROTATIONS_MAX_ENTRIES; index += 1) {
      await store.set(`cam-${index}`, 90);
    }
    // A changed entry becomes the newest, so cam-1 is now the oldest.
    await store.set("cam-0", 180);
    await store.set("cam-new", 270);

    const reloaded = new MeetingCameraRotationStore(userDataDir);
    expect(reloaded.list()).toHaveLength(MEETING_CAMERA_ROTATIONS_MAX_ENTRIES);
    expect(reloaded.get("cam-1")).toBe(0);
    expect(reloaded.get("cam-0")).toBe(180);
    expect(reloaded.get("cam-new")).toBe(270);
  });

  it.each([
    ["not JSON", "{oops"],
    ["a wrong version", JSON.stringify({ version: 2, rotations: { "cam-a": 90 } })],
    ["an invalid rotation", JSON.stringify({ version: 1, rotations: { "cam-a": 45 } })],
    ["an extra field", JSON.stringify({ version: 1, rotations: {}, extra: true })],
  ])("reads a file with %s as empty and rewrites it on the next set", async (_name, content) => {
    mkdirSync(join(userDataDir, "meeting"), { recursive: true });
    writeFileSync(filePath(), content);
    const store = new MeetingCameraRotationStore(userDataDir);
    expect(store.list()).toEqual([]);

    await store.set("cam-b", 90);
    expect(JSON.parse(readFileSync(filePath(), "utf8"))).toEqual({
      version: 1,
      rotations: { "cam-b": 90 },
    });
  });

  it("shares one store per user data directory", () => {
    setBridgeContext({
      userDataDir,
      logPath: join(userDataDir, "bridge.log"),
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });
    expect(getMeetingCameraRotationStore()).toBe(getMeetingCameraRotationStore());
  });
});
