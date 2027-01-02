import { applyHelperEvent, idlePgmStatus, isDeadViewerState, PgmHelperManager } from "./pgm-helper-manager.js";

const bridgeContext: {
  userDataDir: string;
  logger: Record<string, () => void>;
  publishBridgeEvent: ((payload: { event: string; data: Record<string, unknown> }) => void) | undefined;
} = { userDataDir: "/tmp/broadify-pgm-test", logger: { info() {}, warn() {}, error() {}, debug() {} }, publishBridgeEvent: undefined };

jest.mock("../bridge-context.js", () => ({
  getBridgeContext: () => bridgeContext,
}));

describe("applyHelperEvent", () => {
  const base = idlePgmStatus(true);

  it("takes a full status snapshot and keeps the gate flag", () => {
    const line = JSON.stringify({ type: "pgm_status", status: { ...base, enabled: false, state: "running", viewers: 2 } });
    expect(applyHelperEvent(base, line)).toMatchObject({ kind: "pgm_status", status: { enabled: true, state: "running", viewers: 2 } });
  });

  it("merges signal and error events, ignores garbage", () => {
    const signal = { width: 1920, height: 1080, fps_num: 60000, fps_den: 1001, scan: "progressive", pixel_format: "nv12", no_signal: false };
    expect(applyHelperEvent(base, JSON.stringify({ type: "pgm_signal", signal }))).toMatchObject({ kind: "pgm_signal", status: { signal } });
    expect(applyHelperEvent(base, JSON.stringify({ type: "pgm_error", code: "encoder_unavailable", message: "x" }))).toMatchObject({ status: { state: "error", last_error: { code: "encoder_unavailable" } } });
    expect(applyHelperEvent(base, "not json")).toBeNull();
    expect(applyHelperEvent(base, JSON.stringify({ type: "ready" }))).toMatchObject({ kind: "ready", status: base });
  });

  it("merges pgm_recording events into status.recording (helper-side start and stop without a status round trip)", () => {
    const started = applyHelperEvent(
      base,
      JSON.stringify({ type: "pgm_recording", active: true, file_path: "/tmp/rec.mp4", profile: "high", bitrate_kbps: 21773, width: 1920, height: 1080, fps_num: 30, fps_den: 1 }),
    );
    expect(started).toMatchObject({
      kind: "pgm_recording",
      status: { recording: { active: true, file_path: "/tmp/rec.mp4", profile: "high", bitrate_kbps: 21773, width: 1920, height: 1080, fps_num: 30, fps_den: 1, error: null } },
    });
    // A clean helper-side stop (clearSource, shutdown) ends the recording in the projection.
    const stopped = applyHelperEvent(started!.status, JSON.stringify({ type: "pgm_recording", active: false, ok: true, error: null }));
    expect(stopped).toMatchObject({ kind: "pgm_recording", status: { recording: { active: false, file_path: null, started_at_ms: null, error: null } } });
    expect(stopped!.status.recording).not.toHaveProperty("profile");
    // A failed stop keeps the error so the UI can show it until the next status snapshot.
    const failed = applyHelperEvent(started!.status, JSON.stringify({ type: "pgm_recording", active: false, ok: false, error: "finishWriting exceeded 15 s" }));
    expect(failed).toMatchObject({ status: { recording: { active: false, error: "finishWriting exceeded 15 s" } } });
    // Malformed recording events leave the projection alone.
    expect(applyHelperEvent(base, JSON.stringify({ type: "pgm_recording", active: "yes" }))).toMatchObject({ kind: "pgm_recording", status: base });
  });
});

describe("encoder identity from the helper", () => {
  const base = idlePgmStatus(true);
  // What the helper adds on Windows: which encoder MFT was picked and the settings that took effect.
  const settings = { codec_api: true, rate_control: "peak_vbr", low_latency: true, gop_frames: 60, b_frames_off: true, cabac: true, quality_vs_speed: true, force_keyframe: true, color_signalled: true };
  // A line exactly as the helper writes it (Media Foundation; VideoToolbox stops after "hardware").
  const configuredLine =
    '{"type":"pgm_encoder_configured","width":1280,"height":720,"fps_num":30000,"fps_den":1001,"bitrate_kbps":2500,"backend":"mediafoundation","hardware":true,' +
    '"name":"NVIDIA H.264 Encoder MFT","vendor_id":"VEN_10DE","vendor":"nvidia","settings":{"codec_api":true,"rate_control":"peak_vbr","low_latency":true,' +
    '"gop_frames":60,"b_frames_off":true,"cabac":true,"quality_vs_speed":true,"force_keyframe":true,"color_signalled":true}}';

  it("leaves the status alone on pgm_encoder_configured, with or without the identity keys", () => {
    const applied = applyHelperEvent(base, configuredLine);
    expect(applied).toMatchObject({ kind: "pgm_encoder_configured", event: { backend: "mediafoundation", name: "NVIDIA H.264 Encoder MFT", vendor_id: "VEN_10DE", vendor: "nvidia", settings } });
    expect(applied!.status).toBe(base);
    const mac = applyHelperEvent(base, '{"type":"pgm_encoder_configured","width":1280,"height":720,"fps_num":30,"fps_den":1,"bitrate_kbps":2500,"backend":"videotoolbox","hardware":true}');
    expect(mac).toMatchObject({ kind: "pgm_encoder_configured", event: { backend: "videotoolbox", hardware: true } });
    expect(mac!.status).toBe(base);
  });

  it("keeps the known encoder fields and passes the identity keys of a status snapshot through unfiltered", () => {
    const encoder = { backend: "mediafoundation", hardware: true, bitrate_kbps: 2500, profile: "lan", name: "Intel® Quick Sync Video H.264 Encoder MFT", vendor_id: "VEN_8086", vendor: "intel", settings: { ...settings, rate_control: "cbr", force_keyframe: false } };
    const line = JSON.stringify({ type: "pgm_status", status: { ...base, state: "running", encoder } });
    expect(applyHelperEvent(base, line)).toMatchObject({ kind: "pgm_status", status: { state: "running", encoder: { backend: "mediafoundation", hardware: true, bitrate_kbps: 2500, profile: "lan" } } });

    // Through the manager, the way stdout delivers it on Windows (split mid-line, UTF-8 name): what
    // pgm_get_status returns and bridge_event pgm_status publishes carries the extra keys as they came.
    const manager = new PgmHelperManager({ env: { BRIDGE_PGM_PREVIEW: "1" } as NodeJS.ProcessEnv, platform: "win32", userDataDir: () => "/tmp/broadify-pgm-test-encoder", createClient: () => ({}) as never });
    const stdout = Buffer.from(`${configuredLine}\n${line}\n`, "utf8");
    const feed = (chunk: Buffer) => (manager as unknown as { handleStdoutChunk: (chunk: Buffer) => void }).handleStdoutChunk(chunk);
    feed(stdout.subarray(0, 400));
    expect(manager.getStatus().encoder).toBeNull();
    feed(stdout.subarray(400));
    expect(manager.getStatus()).toMatchObject({ enabled: true, state: "running" });
    expect(manager.getStatus().encoder).toEqual(encoder);
  });
});

describe("viewer session cleanup", () => {
  const offer = (id: string) => ({ session_id: id, viewer_user_id: "u1", sdp: "v=0", ice_servers: [], label: null }) as never;
  const env = { BRIDGE_PGM_PREVIEW: "1", BRIDGE_PGM_MAX_VIEWERS: "2" } as NodeJS.ProcessEnv;

  function runningManager(liveViewers: () => Array<{ viewer_id: string; state: string }>) {
    const client = {
      sessionsList: jest.fn(async () => ({ sessions: liveViewers().map((v) => ({ ...v, candidate_type: "host", audio: false, age_ms: 1 })) })),
      viewerOffer: jest.fn(async () => ({ sdp: "answer" })),
      viewerClose: jest.fn(async () => ({})),
    };
    const manager = new PgmHelperManager({ env, platform: "darwin", userDataDir: () => "/tmp/broadify-pgm-test-sessions", createClient: () => client as never });
    // Pretend the helper is up: the spawn path is covered by the native/integration tests.
    Object.assign(manager as unknown as Record<string, unknown>, { client, state: "running", sourceLoaded: true, source: { version: 1, input: { kind: "uvc", stable_key: "k", display_name: "d" }, profile: "auto" } });
    return { manager, client };
  }

  it("names the states after which the helper drops a viewer", () => {
    expect(isDeadViewerState("closed")).toBe(true);
    expect(isDeadViewerState("failed")).toBe(true);
    expect(isDeadViewerState("connected")).toBe(false);
    expect(isDeadViewerState("disconnected")).toBe(false);
  });

  it("releases the slot when the helper reports the viewer closed", async () => {
    const { manager } = runningManager(() => []);
    await manager.offer(offer("a"));
    await manager.offer(offer("b"));
    expect(manager.getStatus().viewers).toBe(2);
    (manager as unknown as { handleHelperLine: (line: string) => void }).handleHelperLine(JSON.stringify({ type: "pgm_viewer_state", viewer_id: "a", state: "disconnected" }));
    expect(manager.getStatus().viewers).toBe(2);
    (manager as unknown as { handleHelperLine: (line: string) => void }).handleHelperLine(JSON.stringify({ type: "pgm_viewer_state", viewer_id: "a", state: "closed" }));
    expect(manager.getStatus().viewers).toBe(1);
  });

  it("asks the helper which viewers are alive before refusing with the viewer limit", async () => {
    let live: Array<{ viewer_id: string; state: string }> = [];
    const { manager, client } = runningManager(() => live);
    await manager.offer(offer("a"));
    await manager.offer(offer("b"));
    live = [{ viewer_id: "a", state: "connected" }, { viewer_id: "b", state: "connected" }];
    await expect(manager.offer(offer("c"))).rejects.toMatchObject({ code: "pgm_viewer_limit" });
    expect(client.sessionsList).toHaveBeenCalledTimes(1);
    // Browser "b" reloaded without pgm_webrtc_close: the helper reaped it.
    live = [{ viewer_id: "a", state: "connected" }, { viewer_id: "b", state: "closed" }];
    await expect(manager.offer(offer("c"))).resolves.toMatchObject({ sdp: "answer", active_viewers: 2 });
    expect(manager.getStatus().viewers).toBe(2);
  });

  it("replaces the oldest disconnected viewer at the cap instead of refusing (offers carry no tab identity)", async () => {
    let live: Array<{ viewer_id: string; state: string }> = [];
    const { manager, client } = runningManager(() => live);
    await manager.offer(offer("a"));
    await manager.offer(offer("b"));
    live = [{ viewer_id: "a", state: "connected" }, { viewer_id: "b", state: "disconnected" }];
    await expect(manager.offer(offer("c"))).resolves.toMatchObject({ sdp: "answer", active_viewers: 2 });
    expect(client.viewerClose).toHaveBeenCalledWith("b");
    expect(manager.getSessions().sessions.map((s) => s.session_id).sort()).toEqual(["a", "c"]);
  });

  it("keeps the recording size current while it records, and only then", async () => {
    jest.useFakeTimers();
    try {
      const { manager, client } = runningManager(() => []);
      let recording = { active: true, file_path: "/tmp/a.mp4", started_at_ms: 1, bytes: 0, error: null as string | null };
      const status = jest.fn(async () => ({ ...idlePgmStatus(true), recording: { ...recording } }));
      Object.assign(client, { status, recordingStart: jest.fn(async () => undefined), recordingStop: jest.fn(async () => undefined) });

      await manager.recordingStart("/tmp/a.mp4");
      expect(manager.getStatus().recording?.bytes).toBe(0);
      recording.bytes = 5_000_000;
      await jest.advanceTimersByTimeAsync(5_000);
      expect(manager.getStatus().recording?.bytes).toBe(5_000_000);

      recording = { ...recording, active: false };
      await manager.recordingStop();
      status.mockClear();
      await jest.advanceTimersByTimeAsync(30_000);
      expect(status).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it("reconciles periodically against the helper's session list", async () => {
    const { manager } = runningManager(() => [{ viewer_id: "b", state: "connecting" }]);
    await manager.offer(offer("a"));
    await manager.offer(offer("b"));
    await expect(manager.reconcileSessions()).resolves.toEqual(["a"]);
    expect(manager.getStatus().viewers).toBe(1);
  });
});

describe("how a recording ends", () => {
  const input = { id: "uvc:k", kind: "uvc", display_name: "d", device_id: "k", stable_key: "k", available: true, in_use: false };
  const active = { active: true, file_path: "/tmp/a.mp4", started_at_ms: 1, bytes: 9, error: null };

  async function recordingManager() {
    const state = { recording: { ...active, active: true } as Record<string, unknown> };
    const status = () => ({ ...idlePgmStatus(true), state: "running", input, recording: state.recording });
    const client = {
      status: jest.fn(async () => status()),
      recordingStart: jest.fn(async () => undefined),
      recordingStop: jest.fn(async () => { state.recording = { active: false, file_path: null, started_at_ms: null, bytes: 9, error: null }; }),
      sourceSelect: jest.fn(async () => status()),
      sourceClear: jest.fn(async () => status()),
      shutdown: jest.fn(async () => undefined),
      inputsList: jest.fn(async () => ({ inputs: [input], camera_permission: "authorized" })),
    };
    const manager = new PgmHelperManager({ env: { BRIDGE_PGM_PREVIEW: "1" } as NodeJS.ProcessEnv, platform: "darwin", userDataDir: () => mkdtempSync(join(tmpdir(), "broadify-pgm-rec-")), createClient: () => client as never });
    Object.assign(manager as unknown as Record<string, unknown>, { client, state: "running", sourceLoaded: true });
    const line = (event: object) => (manager as unknown as { handleHelperLine: (line: string) => void }).handleHelperLine(JSON.stringify(event));
    await manager.recordingStart("/tmp/a.mp4");
    return { manager, client, line };
  }

  it("says at once that the helper ended it, and why", async () => {
    const { manager, line } = await recordingManager();
    expect(manager.getStatus()).toMatchObject({ recording: { active: true }, last_recording: null });
    line({ type: "pgm_recording", active: false, ok: true, reason: "disk_full", file_path: "/tmp/a.mp4", error: "Not enough free disk space for the recording." });
    expect(manager.getStatus()).toMatchObject({
      recording: { active: false },
      last_recording: { reason: "disk_full", ok: true, file_path: "/tmp/a.mp4", error: "Not enough free disk space for the recording." },
    });
  });

  it("does not change or clear the source under a recording without being told to", async () => {
    const { manager, client } = await recordingManager();
    await expect(manager.selectSource("uvc:k", "auto")).rejects.toMatchObject({ code: "recording_active" });
    await expect(manager.clearSource()).rejects.toMatchObject({ code: "recording_active" });
    expect(client.recordingStop).not.toHaveBeenCalled();
    expect(client.sourceSelect).not.toHaveBeenCalled();
    expect(manager.getStatus().recording?.active).toBe(true);
  });

  it("finishes the file before it changes the source when the operator agreed", async () => {
    const { manager, client, line } = await recordingManager();
    await manager.selectSource("uvc:k", "auto", true);
    expect(client.recordingStop.mock.invocationCallOrder[0]).toBeLessThan(client.sourceSelect.mock.invocationCallOrder[0]!);
    // The helper's own event comes later and only knows that it was told to stop.
    line({ type: "pgm_recording", active: false, ok: true, reason: "stopped", file_path: "/tmp/a.mp4", error: null });
    expect(manager.getStatus().last_recording).toMatchObject({ reason: "source_changed", ok: true, file_path: "/tmp/a.mp4" });
    await manager.stop();
  });

  it("reports a recording that ended because its source had to be brought back", async () => {
    const { manager, client } = await recordingManager();
    await (manager as unknown as { openSource: (config: object, mode: string) => Promise<void> }).openSource({ input, profile: "auto" }, "background");
    expect(client.recordingStop).toHaveBeenCalledTimes(1);
    expect(manager.getStatus().last_recording).toMatchObject({ reason: "source_lost", ok: true });
  });

  it("reports a recording that went down with the helper", async () => {
    const { manager } = await recordingManager();
    (manager as unknown as { handleProcessExit: () => void }).handleProcessExit();
    expect(manager.getStatus().last_recording).toMatchObject({ reason: "helper_exited", ok: false, file_path: "/tmp/a.mp4.part" });
    expect(manager.getStatus().recording?.active ?? false).toBe(false);
  });
});

describe("the program source is a connection the bridge keeps (ADR-0014)", () => {
  const env = { BRIDGE_PGM_PREVIEW: "1" } as NodeJS.ProcessEnv;
  const wanted = { kind: "uvc", stable_key: "cam-1", display_name: "Camera" } as const;
  const descriptor = (stableKey: string, available = true) => ({
    id: `uvc:${stableKey}`,
    kind: "uvc",
    display_name: "Camera",
    device_id: stableKey,
    stable_key: stableKey,
    available,
    in_use: false,
  });
  const signal = (noSignal: boolean) => ({
    width: 1920,
    height: 1080,
    fps_num: 50,
    fps_den: 1,
    scan: "progressive",
    pixel_format: "nv12",
    no_signal: noSignal,
  });
  const selected = { ...idlePgmStatus(true), state: "streaming", input: descriptor("cam-1"), signal: signal(false) };

  type InternalsT = {
    handleHelperLine: (line: string) => void;
    handleProcessExit: () => void;
    startInternal: (mode: string) => Promise<void>;
  };

  /**
   * A manager whose helper is a fake client. `helperUp` pretends the helper
   * runs; a start of the helper (after a crash, at the bridge start) is
   * answered by `start`, which the tests set.
   */
  async function createManager(options: { helperUp?: boolean; saved?: boolean; listed?: Array<ReturnType<typeof descriptor>> } = {}) {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "pgm-connection-"));
    const state = { listed: options.listed ?? [descriptor("cam-1")] };
    const client = {
      inputsList: jest.fn(async () => ({ inputs: state.listed, camera_permission: "granted" })),
      sourceSelect: jest.fn(async () => selected as never),
      sourceClear: jest.fn(async () => idlePgmStatus(true)),
      shutdown: jest.fn(async () => undefined),
    };
    const manager = new PgmHelperManager({ env, platform: "darwin", userDataDir: () => dir, createClient: () => client as never, random: () => 0.5 });
    const internals = manager as unknown as InternalsT & Record<string, unknown>;
    const helperUp = () => Object.assign(internals, { client, state: "running" });
    if (options.helperUp ?? true) {
      helperUp();
    }
    if (options.saved ?? true) {
      Object.assign(internals, { sourceLoaded: true, source: { version: 1, input: { ...wanted }, profile: "lan" } });
    }
    // The spawn path is covered by the native and the Windows tests.
    const start = jest.fn(async (_mode: string): Promise<void> => {
      helperUp();
    });
    internals.startInternal = start;
    const emit = (event: Record<string, unknown>) => internals.handleHelperLine(JSON.stringify(event));
    const crash = () => internals.handleProcessExit();
    const connection = () => manager.getSourceConnectionSnapshot();
    return { manager, client, state, start, emit, crash, connection };
  }

  const publishedEvents: Array<{ event: string; data: Record<string, unknown> }> = [];

  beforeEach(() => {
    jest.useFakeTimers();
    publishedEvents.length = 0;
    bridgeContext.publishBridgeEvent = (payload: { event: string; data: Record<string, unknown> }) => {
      publishedEvents.push(payload);
    };
  });

  afterEach(() => {
    bridgeContext.publishBridgeEvent = undefined;
    jest.useRealTimers();
  });

  const errorEvents = () => publishedEvents.filter((entry) => entry.event === "pgm_error");

  describe("a source the operator selected", () => {
    it("is desired and connected from then on", async () => {
      const { manager, connection } = await createManager({ saved: false });
      expect(connection()).toMatchObject({ desired: false, phase: "off", config: null });

      await manager.selectSource("uvc:cam-1", "lan");

      expect(connection()).toMatchObject({
        desired: true,
        phase: "connected",
        config: { input: { kind: "uvc", stable_key: "cam-1", display_name: "Camera" }, profile: "lan" },
      });
    });

    it("is not desired any more once the operator cleared it", async () => {
      const { manager, client, emit, connection } = await createManager();
      await manager.selectSource("uvc:cam-1", "lan");

      await manager.clearSource();
      emit({ type: "pgm_inputs_changed" });
      await jest.advanceTimersByTimeAsync(120_000);

      expect(connection()).toMatchObject({ desired: false, phase: "off", config: null });
      expect(client.sourceSelect).toHaveBeenCalledTimes(1);
    });

    it("tells its listeners every change, and no longer after they unsubscribed", async () => {
      const { manager } = await createManager({ saved: false });
      const listener = jest.fn();
      const unsubscribe = manager.onSourceConnectionChange(listener);

      await manager.selectSource("uvc:cam-1", "lan");
      expect(listener).toHaveBeenCalled();

      unsubscribe();
      listener.mockClear();
      await manager.clearSource();
      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe("a source that is unplugged and comes back", () => {
    async function unplugged() {
      const context = await createManager();
      await context.manager.selectSource("uvc:cam-1", "lan");
      context.client.sourceSelect.mockClear();
      // The helper keeps the source selected and reports that it has no picture.
      context.emit({ type: "pgm_signal", signal: signal(true) });
      context.state.listed = [];
      context.emit({ type: "pgm_inputs_changed" });
      await jest.advanceTimersByTimeAsync(2000);
      return context;
    }

    it("waits while the device is not listed, without selecting anything", async () => {
      const { client, connection } = await unplugged();

      expect(connection()).toMatchObject({ desired: true, phase: "waiting" });
      await jest.advanceTimersByTimeAsync(120_000);

      expect(client.sourceSelect).not.toHaveBeenCalled();
      expect(connection()).toMatchObject({ desired: true, phase: "waiting", attempt: 0 });
    });

    it("waits while the device is listed but not available", async () => {
      const { client, state, emit, connection } = await unplugged();
      state.listed = [descriptor("cam-2"), descriptor("cam-1", false)];

      emit({ type: "pgm_inputs_changed" });
      await jest.advanceTimersByTimeAsync(2000);

      expect(client.sourceSelect).not.toHaveBeenCalled();
      expect(connection().phase).toBe("waiting");
    });

    it("is selected again as soon as the device is listed", async () => {
      const { manager, client, state, emit, connection } = await unplugged();
      state.listed = [descriptor("cam-1")];

      emit({ type: "pgm_inputs_changed" });
      await jest.advanceTimersByTimeAsync(2000);

      expect(client.sourceSelect).toHaveBeenCalledTimes(1);
      expect(client.sourceSelect).toHaveBeenCalledWith("uvc:cam-1", "lan");
      expect(connection()).toMatchObject({ phase: "connected", lastError: null });
      expect(manager.getStatus().signal).toMatchObject({ no_signal: false });
      expect(connection().stats).toMatchObject({ drops: 1, recoveries: 1 });
    });

    it("is found again without an event too, at the next look", async () => {
      const { client, state, connection } = await unplugged();
      state.listed = [descriptor("cam-1")];

      await jest.advanceTimersByTimeAsync(60_000);

      expect(client.sourceSelect).toHaveBeenCalledTimes(1);
      expect(connection().phase).toBe("connected");
    });

    it("is selected once for a burst of input changes", async () => {
      const { client, state, emit } = await unplugged();
      state.listed = [descriptor("cam-1")];

      emit({ type: "pgm_inputs_changed" });
      emit({ type: "pgm_inputs_changed" });
      emit({ type: "pgm_inputs_changed" });
      await jest.advanceTimersByTimeAsync(2000);

      expect(client.sourceSelect).toHaveBeenCalledTimes(1);
    });

    it("keeps being tried, quietly, while selecting it fails", async () => {
      const { manager, client, state, emit, connection } = await unplugged();
      state.listed = [descriptor("cam-1")];
      client.sourceSelect.mockRejectedValueOnce(new Error("device busy")).mockRejectedValueOnce(new Error("device busy"));

      emit({ type: "pgm_inputs_changed" });
      await jest.advanceTimersByTimeAsync(2000);
      expect(connection()).toMatchObject({ phase: "waiting", lastError: { message: "device busy" } });
      expect(connection().attempt).toBeGreaterThan(0);

      await jest.advanceTimersByTimeAsync(60_000);

      expect(client.sourceSelect).toHaveBeenCalledTimes(3);
      expect(connection().phase).toBe("connected");
      expect(manager.isRunning()).toBe(true);
      expect(errorEvents()).toEqual([]);
    });
  });

  describe("a source that is plugged in", () => {
    it("is left alone while it delivers a picture", async () => {
      const { manager, client, state, emit, connection } = await createManager();
      await manager.selectSource("uvc:cam-1", "lan");
      client.sourceSelect.mockClear();
      client.inputsList.mockClear();
      state.listed = [descriptor("cam-1"), descriptor("cam-2")];

      emit({ type: "pgm_inputs_changed" });
      await jest.advanceTimersByTimeAsync(120_000);

      expect(client.inputsList).not.toHaveBeenCalled();
      expect(client.sourceSelect).not.toHaveBeenCalled();
      expect(connection().phase).toBe("connected");
    });

    it("is left alone while it has no picture and nothing was plugged or unplugged", async () => {
      const { manager, client, emit, connection } = await createManager();
      await manager.selectSource("uvc:cam-1", "lan");
      client.sourceSelect.mockClear();

      // A capture box without an input signal: not a lost connection.
      emit({ type: "pgm_signal", signal: signal(true) });
      await jest.advanceTimersByTimeAsync(120_000);

      expect(client.sourceSelect).not.toHaveBeenCalled();
      expect(connection().phase).toBe("connected");
    });
  });

  describe("at the start of the bridge", () => {
    it("selects the saved source by itself", async () => {
      const { manager, client, start, connection } = await createManager({ helperUp: false });

      await manager.restoreOnBoot();

      expect(start).toHaveBeenCalledTimes(1);
      expect(client.sourceSelect).toHaveBeenCalledWith("uvc:cam-1", "lan");
      expect(connection()).toMatchObject({ desired: true, phase: "connected" });
    });

    it("does nothing without a saved source", async () => {
      const { manager, start, connection } = await createManager({ helperUp: false, saved: false });

      await manager.restoreOnBoot();
      await jest.advanceTimersByTimeAsync(120_000);

      expect(start).not.toHaveBeenCalled();
      expect(connection()).toMatchObject({ desired: false, phase: "off" });
    });

    it("waits for a source that is not plugged in and selects it once it is, without an error event", async () => {
      const { manager, client, state, emit, connection } = await createManager({ helperUp: false, listed: [] });
      client.sourceSelect.mockRejectedValueOnce(new Error("input not found"));

      await manager.restoreOnBoot();
      expect(connection()).toMatchObject({ desired: true, phase: "waiting", lastError: { message: "input not found" } });

      await jest.advanceTimersByTimeAsync(120_000);
      // The helper runs and watches the inputs; nothing is selected meanwhile.
      expect(client.sourceSelect).toHaveBeenCalledTimes(1);
      expect(manager.isRunning()).toBe(true);

      state.listed = [descriptor("cam-1")];
      emit({ type: "pgm_inputs_changed" });
      await jest.advanceTimersByTimeAsync(2000);

      expect(client.sourceSelect).toHaveBeenCalledTimes(2);
      expect(connection().phase).toBe("connected");
      expect(errorEvents()).toEqual([]);
    });

    it("never gives up on a helper that does not start, and says so once, not with every attempt", async () => {
      const { manager, client, start, connection } = await createManager({ helperUp: false });
      start.mockImplementation(async () => undefined); // the helper does not come up

      await manager.restoreOnBoot();
      await jest.advanceTimersByTimeAsync(10 * 60_000);

      expect(start.mock.calls.length).toBeGreaterThan(15);
      expect(start.mock.calls.every(([mode]) => mode === "background")).toBe(true);
      expect(client.sourceSelect).not.toHaveBeenCalled();
      expect(connection()).toMatchObject({ desired: true, phase: "waiting", lastError: { code: "helper_not_reachable" } });
      expect(errorEvents()).toEqual([]);
    });
  });

  describe("a helper that crashes", () => {
    it("is started again and the source selected again", async () => {
      const { manager, client, start, crash, connection } = await createManager();
      await manager.selectSource("uvc:cam-1", "lan");
      client.sourceSelect.mockClear();
      await jest.advanceTimersByTimeAsync(60_000);

      crash();
      expect(manager.isRunning()).toBe(false);
      expect(manager.getStatus().last_error).toMatchObject({ code: "helper_not_reachable" });
      expect(connection()).toMatchObject({ desired: true, phase: "waiting" });

      await jest.advanceTimersByTimeAsync(1000);

      expect(start).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledWith("background");
      expect(client.sourceSelect).toHaveBeenCalledWith("uvc:cam-1", "lan");
      expect(connection()).toMatchObject({ phase: "connected" });
      expect(connection().stats).toMatchObject({ drops: 1, recoveries: 1 });
    });

    it("that crashes right after every start is tried with a growing wait, without an end", async () => {
      const { manager, start, crash, connection } = await createManager();
      await manager.selectSource("uvc:cam-1", "lan");

      const waits: number[] = [];
      for (let round = 0; round < 8; round += 1) {
        await jest.advanceTimersByTimeAsync(300);
        crash();
        const wait = (connection().nextAttemptAt ?? 0) - Date.now();
        waits.push(wait);
        await jest.advanceTimersByTimeAsync(wait);
        expect(connection().phase).toBe("connected");
      }

      expect(waits).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000]);
      expect(start).toHaveBeenCalledTimes(8);
      expect(errorEvents()).toEqual([]);
    });

    it("is not started again when no source is selected: it starts on demand", async () => {
      const { manager, start, crash, connection } = await createManager({ saved: false });

      crash();
      await jest.advanceTimersByTimeAsync(120_000);

      expect(start).not.toHaveBeenCalled();
      expect(connection().phase).toBe("off");
      expect(manager.getStatus()).toMatchObject({ state: "idle", last_error: null });
    });

    it("is not started again after the bridge began to shut down", async () => {
      const { manager, start, crash } = await createManager();
      await manager.selectSource("uvc:cam-1", "lan");

      manager.beginShutdown();
      crash();
      await jest.advanceTimersByTimeAsync(120_000);

      expect(start).not.toHaveBeenCalled();
    });
  });

  describe("a helper that is not installed", () => {
    const savedHelperPath = process.env.BRIDGE_PGM_HELPER_PATH;

    beforeEach(() => {
      // A path that does not exist: the start ends before anything is spawned.
      process.env.BRIDGE_PGM_HELPER_PATH = "/nonexistent/broadify-pgm-helper-for-tests";
    });

    afterEach(() => {
      if (savedHelperPath === undefined) {
        delete process.env.BRIDGE_PGM_HELPER_PATH;
      } else {
        process.env.BRIDGE_PGM_HELPER_PATH = savedHelperPath;
      }
    });

    const realStartManager = () => {
      const manager = new PgmHelperManager({ env, platform: "darwin", userDataDir: () => "/tmp/broadify-pgm-test-missing", createClient: () => ({}) as never, random: () => 0.5 });
      Object.assign(manager as unknown as Record<string, unknown>, { sourceLoaded: true, source: { version: 1, input: { ...wanted }, profile: "lan" } });
      return manager;
    };

    it("is a status once and no error event while the bridge keeps trying by itself", async () => {
      const manager = realStartManager();

      await manager.restoreOnBoot();
      await jest.advanceTimersByTimeAsync(5 * 60_000);

      expect(manager.getSourceConnectionSnapshot()).toMatchObject({ desired: true, phase: "waiting", lastError: { code: "helper_not_reachable" } });
      expect(manager.getSourceConnectionSnapshot().attempt).toBeGreaterThan(5);
      expect(manager.getStatus().last_error).toMatchObject({ code: "helper_not_reachable" });
      expect(errorEvents()).toEqual([]);
      expect(publishedEvents.filter((entry) => entry.event === "pgm_status" && entry.data.reason === "helper_missing")).toHaveLength(1);
    });

    it("is an error event when the operator asks for the source", async () => {
      const manager = realStartManager();

      await expect(manager.selectSource("uvc:cam-1", "lan")).rejects.toMatchObject({ code: "helper_not_reachable" });

      expect(errorEvents()).toHaveLength(1);
      expect(errorEvents()[0].data).toMatchObject({ code: "helper_missing" });
    });
  });

  it("an operator's select that fails rejects with the helper's code and leaves nothing desired", async () => {
    const { manager, client } = await createManager({ saved: false });
    const { PgmHelperRequestError } = await import("./pgm-helper-client.js");
    client.sourceSelect.mockRejectedValueOnce(new PgmHelperRequestError("device_in_use", "The camera is used by another application."));

    await expect(manager.selectSource("uvc:cam-1", "lan")).rejects.toMatchObject({ code: "device_in_use" });

    // Nothing was selected before, so nothing is desired now.
    expect(manager.getSourceConnectionSnapshot()).toMatchObject({ desired: false, phase: "off" });
  });
});

describe("program source persistence", () => {
  it("resolves the store lazily (singleton exists before the bridge context) and reloads the source", async () => {
    const { mkdtempSync, existsSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "pgm-source-"));
    let contextReady = false;
    const deps = {
      env: { BRIDGE_PGM_PREVIEW: "1" } as NodeJS.ProcessEnv,
      platform: "darwin" as NodeJS.Platform,
      userDataDir: () => {
        if (!contextReady) {
          throw new Error("Bridge context not initialized");
        }
        return dir;
      },
      createClient: () => ({}) as never,
    };
    const manager = new PgmHelperManager(deps);
    contextReady = true;
    Object.assign(manager as unknown as Record<string, unknown>, { client: { sourceClear: jest.fn(async () => idlePgmStatus(true)), shutdown: jest.fn(async () => undefined) }, state: "running" });
    await manager.clearSource();
    expect(existsSync(join(dir, "pgm", "pgm-source.json"))).toBe(true);
    const reloaded = new PgmHelperManager(deps);
    expect(reloaded.getSource()).toEqual({ version: 1, input: null, profile: "auto" });
  });
});
