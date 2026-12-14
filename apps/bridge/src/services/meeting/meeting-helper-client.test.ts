import { EventEmitter } from "node:events";

const mockOpenVcamHelperApp = jest.fn();
const mockGetVcamHelperStatus = jest.fn();
jest.mock("../../modules/vcam/vcam-helper.js", () => ({
  DEFAULT_MEETING_FRAMEBUS_NAME: "broadify-meeting-framebus",
  openVcamHelperApp: (...args: unknown[]) => mockOpenVcamHelperApp(...args),
  getVcamHelperStatus: (...args: unknown[]) => mockGetVcamHelperStatus(...args),
}));
jest.mock("./vcam-registration-self-heal.js", () => ({
  runVcamStartWithRegistrationSelfHeal: (start: () => Promise<unknown>) => start(),
}));

import {
  CAMERA_OPEN_QUEUE_WAIT_CAP_MS,
  HELPER_NOT_REACHABLE_CODE,
  MeetingHelperClient,
  MeetingHelperRequestError,
} from "./meeting-helper-client.js";

type FakeSocketT = EventEmitter & {
  write: jest.Mock;
  destroy: jest.Mock;
};

type ConnectScriptT =
  | { kind: "connect_error"; code: string }
  | { kind: "reply" }
  | { kind: "error_after_write"; code: string };

describe("MeetingHelperClient connect retry", () => {
  const net = require("node:net");
  let createConnectionSpy: jest.SpyInstance;

  const scriptConnections = (script: ConnectScriptT[]): void => {
    let index = 0;
    createConnectionSpy = jest
      .spyOn(net, "createConnection")
      .mockImplementation(() => {
        const step = script[Math.min(index, script.length - 1)];
        index += 1;
        const socket = new EventEmitter() as FakeSocketT;
        socket.destroy = jest.fn();
        socket.write = jest.fn((payload: string) => {
          const request = JSON.parse(payload) as { id: string };
          if (step.kind === "reply") {
            process.nextTick(() => {
              socket.emit(
                "data",
                Buffer.from(
                  JSON.stringify({ id: request.id, ok: true, result: { pong: true } }) +
                    "\n",
                ),
              );
            });
          } else if (step.kind === "error_after_write") {
            process.nextTick(() => {
              socket.emit("error", Object.assign(new Error(`write ${step.code}`), { code: step.code }));
            });
          }
          return true;
        });
        process.nextTick(() => {
          if (step.kind === "connect_error") {
            socket.emit(
              "error",
              Object.assign(new Error(`connect ${step.code} \\\\.\\pipe\\x`), { code: step.code }),
            );
            return;
          }
          socket.emit("connect");
        });
        return socket;
      });
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("retries ENOENT during connect on win32 and then succeeds", async () => {
    scriptConnections([
      { kind: "connect_error", code: "ENOENT" },
      { kind: "connect_error", code: "ENOENT" },
      { kind: "reply" },
    ]);
    const client = new MeetingHelperClient("\\\\.\\pipe\\x", 2000, { platform: "win32" });

    await expect(client.pingOrThrow()).resolves.toBe(true);
    expect(createConnectionSpy).toHaveBeenCalledTimes(3);
  });

  it("maps exhausted connect retries to helper_not_reachable with the system code", async () => {
    scriptConnections([{ kind: "connect_error", code: "ENOENT" }]);
    const client = new MeetingHelperClient("\\\\.\\pipe\\x", 2000, { platform: "win32" });

    const error = await client.pingOrThrow().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MeetingHelperRequestError);
    expect((error as MeetingHelperRequestError).code).toBe(HELPER_NOT_REACHABLE_CODE);
    expect((error as MeetingHelperRequestError).message).toContain("ENOENT");
    expect(createConnectionSpy).toHaveBeenCalledTimes(5);
  });

  it("does not retry an error raised after the request was written", async () => {
    scriptConnections([{ kind: "error_after_write", code: "EPIPE" }]);
    const client = new MeetingHelperClient("\\\\.\\pipe\\x", 2000, { platform: "win32" });

    const error = await client.pingOrThrow().catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(MeetingHelperRequestError);
    expect((error as NodeJS.ErrnoException).code).toBe("EPIPE");
    expect(createConnectionSpy).toHaveBeenCalledTimes(1);
  });

  it("does not retry connect errors off win32 but still maps the code", async () => {
    scriptConnections([{ kind: "connect_error", code: "ECONNREFUSED" }]);
    const client = new MeetingHelperClient("/tmp/x.sock", 2000, { platform: "darwin" });

    const error = await client.pingOrThrow().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MeetingHelperRequestError);
    expect((error as MeetingHelperRequestError).code).toBe(HELPER_NOT_REACHABLE_CODE);
    expect((error as MeetingHelperRequestError).message).toContain("ECONNREFUSED");
    expect(createConnectionSpy).toHaveBeenCalledTimes(1);
  });

  it("ping() keeps swallowing connect failures", async () => {
    scriptConnections([{ kind: "connect_error", code: "ENOENT" }]);
    const client = new MeetingHelperClient("/tmp/x.sock", 2000, { platform: "darwin" });

    await expect(client.ping()).resolves.toBe(false);
  });
});

describe("MeetingHelperClient virtual camera output coupling", () => {
  const originalPlatform = process.platform;
  let rpcSpy: jest.SpyInstance;
  let rpcResults: Record<string, unknown>;

  const setPlatform = (platform: NodeJS.Platform): void => {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
  };

  const calledMethods = (): string[] =>
    rpcSpy.mock.calls.map((call) => call[0] as string);

  beforeEach(() => {
    rpcResults = {
      "output.framebus.status": { enabled: true, running: false, name: "bfy" },
      "output.vcam.raw.start": { enabled: true, running: true },
      "output.vcam.raw.stop": { enabled: true, running: false },
      "output.vcam.start": { ok: true, active: true },
      "output.vcam.stop": { ok: true, active: false },
    };
    rpcSpy = jest
      .spyOn(MeetingHelperClient.prototype as unknown as { rpc: () => unknown }, "rpc")
      .mockImplementation(async (method: unknown) => {
        const result = rpcResults[method as string];
        if (result instanceof Error) throw result;
        return result ?? {};
      });
    mockOpenVcamHelperApp.mockResolvedValue({ available: true, active: true });
    mockGetVcamHelperStatus.mockReturnValue({ available: true, active: false });
  });

  afterEach(() => {
    setPlatform(originalPlatform);
    jest.restoreAllMocks();
    mockOpenVcamHelperApp.mockReset();
    mockGetVcamHelperStatus.mockReset();
  });

  it("darwin: arms the raw stream and reports the framebus status without starting it", async () => {
    setPlatform("darwin");
    const client = new MeetingHelperClient("/tmp/x.sock", 2000, { platform: "darwin" });

    const result = await client.virtualCameraStart();

    expect(calledMethods()).toEqual(["output.framebus.status", "output.vcam.raw.start"]);
    expect(calledMethods()).not.toContain("output.framebus.start");
    expect(mockOpenVcamHelperApp).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      active: true,
      framebus_output: { enabled: true, running: false },
    });
  });

  it("win32: arms the raw stream, creates the camera and never starts the framebus", async () => {
    setPlatform("win32");
    const client = new MeetingHelperClient("\\\\.\\pipe\\x", 2000, { platform: "win32" });

    const result = await client.virtualCameraStart();

    expect(calledMethods()).toEqual([
      "output.framebus.status",
      "output.vcam.raw.start",
      "output.vcam.start",
    ]);
    expect(result).toMatchObject({
      active: true,
      framebus_output: { enabled: true, running: false },
    });
  });

  it("win32: rolls the raw stream back on a failed camera start, leaving the framebus alone", async () => {
    setPlatform("win32");
    rpcResults["output.vcam.start"] = new Error("vcam_start_failed");
    const client = new MeetingHelperClient("\\\\.\\pipe\\x", 2000, { platform: "win32" });

    await expect(client.virtualCameraStart()).rejects.toThrow("vcam_start_failed");

    expect(calledMethods()).toContain("output.vcam.raw.stop");
    expect(calledMethods()).not.toContain("output.framebus.start");
    expect(calledMethods()).not.toContain("output.framebus.stop");
  });

  it("stop disarms only the raw stream and keeps a running framebus untouched", async () => {
    setPlatform("darwin");
    rpcResults["output.framebus.status"] = { enabled: true, running: true, name: "bfy" };
    const client = new MeetingHelperClient("/tmp/x.sock", 2000, { platform: "darwin" });

    const result = await client.virtualCameraStop();

    expect(calledMethods()).toContain("output.vcam.raw.stop");
    expect(calledMethods()).not.toContain("output.framebus.stop");
    expect(result).toMatchObject({ framebus_output: { running: true } });
    expect(typeof result.message).toBe("string");
  });
});

describe("MeetingHelperClient screen RPC wrappers", () => {
  let rpcSpy: jest.SpyInstance;

  beforeEach(() => {
    rpcSpy = jest
      .spyOn(MeetingHelperClient.prototype as unknown as { rpc: () => unknown }, "rpc")
      .mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("maps screen methods to helper RPC names", async () => {
    const client = new MeetingHelperClient("/tmp/x.sock");

    await client.screenList();
    await client.screenStart({ source_id: "display:1", include_cursor: true });
    await client.screenStop();
    await client.screenPick({ include_cursor: false });

    expect(rpcSpy).toHaveBeenNthCalledWith(1, "screen.list");
    expect(rpcSpy).toHaveBeenNthCalledWith(2, "screen.start", {
      source_id: "display:1",
      include_cursor: true,
    });
    expect(rpcSpy).toHaveBeenNthCalledWith(3, "screen.stop");
    expect(rpcSpy).toHaveBeenNthCalledWith(4, "screen.pick", {
      include_cursor: false,
    });
  });
});

// Camera cleanup plan, rule R9: a helper that opens cameras beside its
// control calls answers camera.start, camera.select and camera.open_set at
// once and runs the open as a job. The client still resolves with the final
// result, and the RPC queue is free meanwhile.
describe("MeetingHelperClient camera opens that the helper answers at once", () => {
  type RpcCallT = [method: string, params: Record<string, unknown> | undefined];
  type AnswerT = Record<string, unknown> | Error;
  let rpcSpy: jest.SpyInstance;
  let calls: RpcCallT[];

  /**
   * Scripts the helper: per method the answers in order, the last one
   * repeated. `camera.open.status` can also be scripted per job.
   */
  const scriptHelper = (answers: Record<string, AnswerT[]>): void => {
    const remaining = new Map(
      Object.entries(answers).map(([method, list]) => [method, [...list]]),
    );
    rpcSpy.mockImplementation(async (method: unknown, params: unknown) => {
      calls.push([method as string, params as Record<string, unknown> | undefined]);
      const job = (params as { open_job?: number } | undefined)?.open_job;
      const list =
        remaining.get(`${method as string}#${job}`) ?? remaining.get(method as string);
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

  const methods = (): string[] => calls.map(([method]) => method);

  const pending = (job: number, state = "queued"): Record<string, unknown> => ({
    ok: true,
    open_pending: true,
    open_job: job,
    state,
  });
  const running = (job: number, runMs = 0): Record<string, unknown> => ({
    job,
    method: "camera.start",
    state: "running",
    age_ms: runMs,
    run_ms: runMs,
  });
  const done = (job: number, result: Record<string, unknown>): Record<string, unknown> => ({
    job,
    method: "camera.start",
    state: "done",
    age_ms: 10,
    run_ms: 10,
    result,
  });
  const failed = (job: number, code: string, message: string): Record<string, unknown> => ({
    job,
    method: "camera.start",
    state: "failed",
    age_ms: 10,
    run_ms: 10,
    error: { code, message },
  });

  /** Settles `promise` into a value a test can look at without awaiting it. */
  const track = <T>(promise: Promise<T>) => {
    const outcome: { state: "pending" | "resolved" | "rejected"; value?: T; error?: unknown } = {
      state: "pending",
    };
    promise.then(
      (value) => {
        outcome.state = "resolved";
        outcome.value = value;
      },
      (error: unknown) => {
        outcome.state = "rejected";
        outcome.error = error;
      },
    );
    return outcome;
  };

  beforeEach(() => {
    jest.useFakeTimers();
    calls = [];
    rpcSpy = jest.spyOn(
      MeetingHelperClient.prototype as unknown as { rpc: () => unknown },
      "rpc",
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("resolves with the answer of a helper that answers at the end (older helper, Windows)", async () => {
    const final = { ok: true, camera_index: 1, backend: "native", reopened: true };
    scriptHelper({
      "camera.start": [final],
      "camera.select": [{ ok: true, camera_index: 1, opened: true }],
      "camera.open_set": [{ ok: true, program_index: 0, open: [0, 1] }],
    });
    const client = new MeetingHelperClient("/tmp/x.sock");

    await expect(client.cameraStart({ stable_key: "cam-b", camera_index: 1 })).resolves.toEqual(
      final,
    );
    await expect(client.cameraSelect({ camera_index: 1 })).resolves.toEqual({
      ok: true,
      camera_index: 1,
      opened: true,
    });
    await expect(client.cameraOpenSet({ camera_indices: [0, 1] })).resolves.toEqual({
      ok: true,
      program_index: 0,
      open: [0, 1],
    });

    // The payload as it was sent, with the request to answer at once; no
    // status read follows an answer that is final.
    expect(calls).toEqual([
      ["camera.start", { stable_key: "cam-b", camera_index: 1, open_async: true }],
      ["camera.select", { camera_index: 1, open_async: true }],
      ["camera.open_set", { camera_indices: [0, 1], open_async: true }],
    ]);
  });

  it("an error of a helper that answers at the end rejects as before", async () => {
    scriptHelper({
      "camera.start": [new MeetingHelperRequestError("camera_start_failed", "Camera is busy.")],
    });
    const client = new MeetingHelperClient("/tmp/x.sock");

    const error = await client.cameraStart({ camera_index: 1 }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(MeetingHelperRequestError);
    expect((error as MeetingHelperRequestError).code).toBe("camera_start_failed");
    expect((error as MeetingHelperRequestError).message).toBe("Camera is busy.");
  });

  it.each([
    ["cameraStart", "camera.start", { stable_key: "cam-b" }, { ok: true, camera_index: 1, backend: "native", reopened: true, stable_key: "cam-b" }],
    ["cameraSelect", "camera.select", { stable_key: "cam-b" }, { ok: true, camera_index: 0, selection_source: "native_helper", opened: true, switch_pending: true, stable_key: "cam-b" }],
    ["cameraOpenSet", "camera.open_set", { camera_indices: [0, 1] }, { ok: true, program_index: 0, open: [0, 1], program_stable_key: "cam-a", camera_stable_keys: ["cam-a", "cam-b"] }],
  ] as const)(
    "%s resolves with the result of the job once it is done",
    async (clientMethod, rpcMethod, options, result) => {
      scriptHelper({
        [rpcMethod]: [pending(7)],
        "camera.open.status": [
          { ...running(7), state: "queued" },
          running(7),
          running(7, 60),
          done(7, result),
        ],
      });
      const client = new MeetingHelperClient("/tmp/x.sock");

      const outcome = track(client[clientMethod](options));
      await jest.advanceTimersByTimeAsync(2_000);

      expect(outcome.state).toBe("resolved");
      expect(outcome.value).toEqual(result);
      expect(calls[0]).toEqual([rpcMethod, { ...options, open_async: true }]);
      expect(calls.slice(1).every(([method, params]) =>
        method === "camera.open.status" && params?.open_job === 7,
      )).toBe(true);
      expect(calls).toHaveLength(5);
    },
  );

  it.each([
    ["camera_start_failed", "Synthetic camera cam-b failed to open at 1280x720."],
    ["camera_permission_denied", "Camera permission was not granted."],
    ["camera_start_failed", "The camera was stopped before it delivered a frame."],
    ["camera_select_failed", "Requested camera stable_key is not available."],
  ])("rejects with the helper's error of a failed job (%s)", async (code, message) => {
    scriptHelper({
      "camera.start": [pending(3, "running")],
      "camera.open.status": [running(3), failed(3, code, message)],
    });
    const client = new MeetingHelperClient("/tmp/x.sock");

    const outcome = track(client.cameraStart({ stable_key: "cam-b" }));
    await jest.advanceTimersByTimeAsync(1_000);

    expect(outcome.state).toBe("rejected");
    expect(outcome.error).toBeInstanceOf(MeetingHelperRequestError);
    expect((outcome.error as MeetingHelperRequestError).code).toBe(code);
    expect((outcome.error as MeetingHelperRequestError).message).toBe(message);
  });

  it("tells its owner once when the helper took the open as a job, not for a final answer", async () => {
    scriptHelper({
      "camera.start": [pending(2, "running")],
      "camera.select": [{ ok: true, camera_index: 1, opened: false }],
      "camera.open.status": [running(2), done(2, { ok: true })],
    });
    const client = new MeetingHelperClient("/tmp/x.sock");
    const onPending = jest.fn(() => {
      throw new Error("a listener's failure is not the open's");
    });
    client.onCameraOpenPending = onPending;

    await client.cameraSelect({ camera_index: 1 });
    expect(onPending).not.toHaveBeenCalled();
    const outcome = track(client.cameraStart({ stable_key: "cam-b" }));
    await jest.advanceTimersByTimeAsync(1_000);

    expect(outcome.state).toBe("resolved");
    expect(onPending).toHaveBeenCalledTimes(1);
  });

  it("follows a job that a newer call for the same camera replaced", async () => {
    const result = { ok: true, camera_index: 1, backend: "native", reopened: false };
    scriptHelper({
      "camera.start": [pending(1, "running")],
      "camera.open.status#1": [running(1), { job: 1, state: "replaced", replaced_by: 2 }],
      "camera.open.status#2": [{ job: 2, state: "queued" }, running(2), done(2, result)],
    });
    const client = new MeetingHelperClient("/tmp/x.sock");

    const outcome = track(client.cameraStart({ stable_key: "cam-b" }));
    await jest.advanceTimersByTimeAsync(2_000);

    expect(outcome.state).toBe("resolved");
    expect(outcome.value).toEqual(result);
    expect(calls.filter(([, params]) => params?.open_job === 2)).toHaveLength(3);
  });

  it.each([
    ["cameraStart", "camera.start", 20_000],
    ["cameraSelect", "camera.select", 11_000],
    ["cameraOpenSet", "camera.open_set", 25_000],
  ] as const)(
    "%s times out with the same error after its budget while the job runs",
    async (clientMethod, rpcMethod, budgetMs) => {
      scriptHelper({
        [rpcMethod]: [pending(4, "running")],
        "camera.open.status": [running(4)],
      });
      const client = new MeetingHelperClient("/tmp/x.sock");

      const outcome = track(client[clientMethod]({ camera_index: 1, camera_indices: [1] }));
      await jest.advanceTimersByTimeAsync(budgetMs - 500);
      expect(outcome.state).toBe("pending");
      await jest.advanceTimersByTimeAsync(1_000);

      expect(outcome.state).toBe("rejected");
      expect(outcome.error).toBeInstanceOf(MeetingHelperRequestError);
      expect((outcome.error as MeetingHelperRequestError).code).toBe("timeout");
      expect((outcome.error as MeetingHelperRequestError).message).toBe(
        `Meeting helper request timed out after ${budgetMs}ms`,
      );
    },
  );

  it("counts the budget from the moment the helper starts the job, not while it is queued", async () => {
    const result = { ok: true, camera_index: 1, backend: "native", reopened: true };
    let state: Record<string, unknown> = { job: 5, state: "queued" };
    rpcSpy.mockImplementation(async (method: unknown, params: unknown) => {
      calls.push([method as string, params as Record<string, unknown>]);
      return method === "camera.start" ? pending(5) : state;
    });
    const client = new MeetingHelperClient("/tmp/x.sock");

    const outcome = track(client.cameraStart({ stable_key: "cam-b" }));
    // Queued behind another open for longer than its own budget.
    await jest.advanceTimersByTimeAsync(30_000);
    expect(outcome.state).toBe("pending");
    state = running(5);
    await jest.advanceTimersByTimeAsync(19_000);
    expect(outcome.state).toBe("pending");
    state = done(5, result);
    await jest.advanceTimersByTimeAsync(500);

    expect(outcome.state).toBe("resolved");
    expect(outcome.value).toEqual(result);
  });

  it("takes the time the job already ran from the helper", async () => {
    scriptHelper({
      "camera.start": [pending(6)],
      // First seen running when it had already run for 19.5 s.
      "camera.open.status": [running(6, 19_500)],
    });
    const client = new MeetingHelperClient("/tmp/x.sock");

    const outcome = track(client.cameraStart({ stable_key: "cam-b" }));
    await jest.advanceTimersByTimeAsync(1_000);

    expect(outcome.state).toBe("rejected");
    expect((outcome.error as MeetingHelperRequestError).code).toBe("timeout");
  });

  it("gives a job that never leaves the queue up after budget plus the queue cap", async () => {
    scriptHelper({
      "camera.start": [pending(8)],
      "camera.open.status": [{ job: 8, state: "queued" }],
    });
    const client = new MeetingHelperClient("/tmp/x.sock");

    const outcome = track(client.cameraStart({ stable_key: "cam-b" }));
    await jest.advanceTimersByTimeAsync(20_000 + CAMERA_OPEN_QUEUE_WAIT_CAP_MS - 1_000);
    expect(outcome.state).toBe("pending");
    await jest.advanceTimersByTimeAsync(2_000);

    expect(outcome.state).toBe("rejected");
    expect((outcome.error as MeetingHelperRequestError).code).toBe("timeout");
  });

  it("reports a helper that went away under the open as a closed connection", async () => {
    scriptHelper({
      "camera.start": [pending(9, "running")],
      "camera.open.status": [
        running(9),
        new MeetingHelperRequestError(HELPER_NOT_REACHABLE_CODE, "ENOENT"),
      ],
    });
    const client = new MeetingHelperClient("/tmp/x.sock");

    const outcome = track(client.cameraStart({ stable_key: "cam-b" }));
    await jest.advanceTimersByTimeAsync(1_000);

    expect(outcome.state).toBe("rejected");
    expect((outcome.error as MeetingHelperRequestError).code).toBe("connection_closed");
    expect((outcome.error as MeetingHelperRequestError).message).toBe(
      "Meeting helper control socket closed before a response was received.",
    );
  });

  it("keeps waiting over one status read that got no answer", async () => {
    const result = { ok: true, camera_index: 1, backend: "native", reopened: true };
    scriptHelper({
      "camera.start": [pending(10, "running")],
      "camera.open.status": [
        new MeetingHelperRequestError("timeout", "Meeting helper request timed out after 5000ms"),
        done(10, result),
      ],
    });
    const client = new MeetingHelperClient("/tmp/x.sock");

    const outcome = track(client.cameraStart({ stable_key: "cam-b" }));
    await jest.advanceTimersByTimeAsync(1_000);

    expect(outcome.state).toBe("resolved");
    expect(outcome.value).toEqual(result);
  });

  it("an unknown job (a helper that restarted) rejects with the helper's error", async () => {
    scriptHelper({
      "camera.start": [pending(11)],
      "camera.open.status": [
        new MeetingHelperRequestError("camera_open_job_unknown", "No camera open job with this id."),
      ],
    });
    const client = new MeetingHelperClient("/tmp/x.sock");

    const outcome = track(client.cameraStart({ stable_key: "cam-b" }));
    await jest.advanceTimersByTimeAsync(1_000);

    expect(outcome.state).toBe("rejected");
    expect((outcome.error as MeetingHelperRequestError).code).toBe("camera_open_job_unknown");
  });

  it("status reads, a cut and picture-in-picture of other cameras reach the helper while an open is pending", async () => {
    scriptHelper({
      "camera.start": [pending(12, "running")],
      "camera.open.status": [running(12)],
      "state.get": [{ camera_running: true }],
      "camera.program_select": [{ ok: true, program_index: 2 }],
      "camera.pip_set": [{ ok: true, pip_index: 0, pip_open: true }],
      "program.viewer.offer": [{ sdp: "answer" }],
    });
    const client = new MeetingHelperClient("/tmp/x.sock");

    const open = track(client.cameraStart({ stable_key: "cam-b", camera_index: 1 }));
    await jest.advanceTimersByTimeAsync(100);
    const state = track(client.getState());
    const cut = track(client.cameraProgramSelect({ stable_key: "cam-c", camera_index: 2 }));
    const pip = track(client.cameraPipSet({ camera_index: 0 }));
    const pipOff = track(client.cameraPipSet({ camera_index: -1 }));
    const offer = track(
      client.programViewerOffer({ sessionId: "v1", sdp: "offer", profile: "lan", iceServers: [] }),
    );
    await jest.advanceTimersByTimeAsync(100);

    expect(open.state).toBe("pending");
    expect(state.state).toBe("resolved");
    expect(cut.state).toBe("resolved");
    expect(pip.state).toBe("resolved");
    expect(pipOff.state).toBe("resolved");
    expect(offer.state).toBe("resolved");
    expect(methods()).toEqual(
      expect.arrayContaining(["state.get", "camera.program_select", "camera.pip_set", "program.viewer.offer"]),
    );
  });

  it("a cut or picture-in-picture to the camera that is being opened waits for that open", async () => {
    let status: Record<string, unknown> = running(13);
    rpcSpy.mockImplementation(async (method: unknown, params: unknown) => {
      calls.push([method as string, params as Record<string, unknown>]);
      if (method === "camera.open_set") return pending(13, "running");
      if (method === "camera.open.status") return status;
      return { ok: true };
    });
    const client = new MeetingHelperClient("/tmp/x.sock");

    const open = track(
      client.cameraOpenSet({ camera_indices: [0, 1], camera_stable_keys: ["cam-a", "cam-b"] }),
    );
    await jest.advanceTimersByTimeAsync(100);
    // By stable key, and by index alone as an older web app names it.
    const cutByKey = track(client.cameraProgramSelect({ stable_key: "cam-b", camera_index: 5 }));
    const cutByIndex = track(client.cameraProgramSelect({ camera_index: 1 }));
    const pip = track(client.cameraPipSet({ stable_key: "cam-a" }));
    // Another camera, by key although its index matches one of the set.
    const other = track(client.cameraProgramSelect({ stable_key: "cam-c", camera_index: 1 }));
    await jest.advanceTimersByTimeAsync(1_000);

    expect(open.state).toBe("pending");
    expect(cutByKey.state).toBe("pending");
    expect(cutByIndex.state).toBe("pending");
    expect(pip.state).toBe("pending");
    expect(other.state).toBe("resolved");
    expect(methods().filter((method) => method === "camera.program_select")).toHaveLength(1);

    status = done(13, { ok: true, program_index: 0, open: [0, 1] });
    await jest.advanceTimersByTimeAsync(1_000);

    expect(open.state).toBe("resolved");
    expect(cutByKey.state).toBe("resolved");
    expect(cutByIndex.state).toBe("resolved");
    expect(pip.state).toBe("resolved");
    // In the order they were asked for, after the open.
    expect(calls.slice(-3)).toEqual([
      ["camera.program_select", { stable_key: "cam-b", camera_index: 5 }],
      ["camera.program_select", { camera_index: 1 }],
      ["camera.pip_set", { stable_key: "cam-a" }],
    ]);
  });

  it("a cut waits for a failed open too and is then sent", async () => {
    scriptHelper({
      "camera.start": [pending(14, "running")],
      "camera.open.status": [running(14), failed(14, "camera_start_failed", "Camera is busy.")],
      "camera.program_select": [{ ok: true }],
    });
    const client = new MeetingHelperClient("/tmp/x.sock");

    const open = track(client.cameraStart({ stable_key: "cam-b" }));
    const cut = track(client.cameraProgramSelect({ stable_key: "cam-b" }));
    await jest.advanceTimersByTimeAsync(1_000);

    expect(open.state).toBe("rejected");
    expect(cut.state).toBe("resolved");
  });
});
