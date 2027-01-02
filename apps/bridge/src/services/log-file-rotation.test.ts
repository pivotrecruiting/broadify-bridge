import { mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createBridgeLogStream, pruneRotatedLogs } from "./log-file.js";

const MB = 1024 * 1024;

describe("log rotation on disk", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "bridge-log-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const addLog = (name: string, bytes: number) => {
    writeFileSync(path.join(dir, name), "");
    truncateSync(path.join(dir, name), bytes);
  };

  it("starts a new file at the limit, loses no line and keeps the path", async () => {
    const logPath = path.join(dir, "bridge.log");
    const stream = createBridgeLogStream(logPath, 1000);
    const lines = Array.from({ length: 150 }, (_, i) => `line ${String(i).padStart(4, "0")}\n`);
    for (const line of lines) {
      stream.write(line);
      await new Promise((resolve) => setImmediate(resolve));
    }
    await new Promise((resolve) => setTimeout(resolve, 200));

    const rotated = readdirSync(dir).filter((name) => name !== "bridge.log");
    expect(rotated).toHaveLength(1);
    expect(
      readFileSync(path.join(dir, rotated[0]), "utf8") + readFileSync(logPath, "utf8"),
    ).toBe(lines.join(""));
  });

  it("deletes the oldest rotated files beyond 100 MB or five files", async () => {
    addLog("bridge.log", 200 * MB);
    addLog("app-1.log", 200 * MB);
    for (const age of [1, 2, 3, 4, 5, 6, 7]) {
      addLog(`bridge-${age}.log`, 1 * MB);
    }
    await pruneRotatedLogs(dir);
    expect(readdirSync(dir).sort()).toEqual([
      "app-1.log", "bridge-3.log", "bridge-4.log", "bridge-5.log", "bridge-6.log", "bridge-7.log", "bridge.log",
    ]);

    addLog("bridge-5.log", 1300 * MB);
    await pruneRotatedLogs(dir);
    expect(readdirSync(dir).sort()).toEqual([
      "app-1.log", "bridge-6.log", "bridge-7.log", "bridge.log",
    ]);
  });
});
