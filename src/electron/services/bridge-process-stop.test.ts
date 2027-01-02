import { EventEmitter } from "events";

const mockExecFileSync = jest.fn();
jest.mock("node:child_process", () => ({
  execFileSync: (...args: unknown[]) => mockExecFileSync(...args),
}));

import { stopChildProcessGracefully } from "./bridge-process-stop.js";

class FakeChildProcess extends EventEmitter {
  public killCalls: NodeJS.Signals[] = [];
  public written: string[] = [];
  public pid?: number;
  public stdin: { writable: boolean; write: (text: string) => void } | null = null;

  constructor(private readonly endsOn: "SIGTERM" | "stdin" | "never") {
    super();
  }

  withStdin(writable = true): this {
    this.stdin = {
      writable,
      write: (text) => {
        this.written.push(text);
        if (this.endsOn === "stdin") {
          setTimeout(() => this.emit("exit"), 0);
        }
      },
    };
    return this;
  }

  kill(signal: NodeJS.Signals): void {
    this.killCalls.push(signal);
    if (signal === "SIGTERM" && this.endsOn === "SIGTERM") {
      setTimeout(() => this.emit("exit"), 0);
    }
  }
}

const realPlatform = process.platform;
const setPlatform = (platform: NodeJS.Platform) =>
  Object.defineProperty(process, "platform", { value: platform });

describe("stopChildProcessGracefully", () => {
  beforeEach(() => {
    mockExecFileSync.mockReset();
    setPlatform("darwin");
  });

  afterEach(() => {
    jest.useRealTimers();
    setPlatform(realPlatform);
  });

  it("sends SIGTERM and resolves when process exits", async () => {
    const processRef = new FakeChildProcess("SIGTERM").withStdin();
    await expect(stopChildProcessGracefully(processRef, 100)).resolves.toBeUndefined();
    expect(processRef.killCalls).toEqual(["SIGTERM"]);
    expect(processRef.written).toEqual([]);
  });

  it("sends SIGKILL on timeout and resolves so shutdown continues", async () => {
    jest.useFakeTimers();
    const processRef = new FakeChildProcess("never");

    const stopPromise = stopChildProcessGracefully(processRef, 50);
    jest.advanceTimersByTime(50);

    await expect(stopPromise).resolves.toBeUndefined();
    expect(processRef.killCalls).toEqual(["SIGTERM", "SIGKILL"]);
  });

  describe("on Windows", () => {
    beforeEach(() => setPlatform("win32"));

    it("asks over stdin and waits for the exit without killing anything", async () => {
      const processRef = new FakeChildProcess("stdin").withStdin();
      processRef.pid = 4711;
      await stopChildProcessGracefully(processRef, 1000);
      expect(processRef.written).toEqual(["shutdown\n"]);
      expect(processRef.killCalls).toEqual([]);
      expect(mockExecFileSync).not.toHaveBeenCalled();
    });

    it("sweeps the process tree when the bridge does not end within the grace", async () => {
      jest.useFakeTimers();
      const processRef = new FakeChildProcess("never").withStdin();
      processRef.pid = 4711;
      const stopPromise = stopChildProcessGracefully(processRef, 25_000);
      jest.advanceTimersByTime(24_999);
      expect(mockExecFileSync).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      await stopPromise;
      expect(mockExecFileSync.mock.calls).toEqual([
        ["taskkill", ["/pid", "4711", "/T", "/F"], { stdio: "ignore" }],
      ]);
      expect(processRef.killCalls).toEqual([]);
    });

    it("sweeps the process tree at once when the pipe is gone", async () => {
      const processRef = new FakeChildProcess("never").withStdin(false);
      processRef.pid = 4711;
      mockExecFileSync.mockImplementation(() => processRef.emit("exit"));
      await stopChildProcessGracefully(processRef, 25_000);
      expect(mockExecFileSync).toHaveBeenCalledTimes(1);
      expect(processRef.written).toEqual([]);
    });
  });
});
