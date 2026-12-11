import { applyHelperEvent, idlePgmStatus, isDeadViewerState, PgmHelperManager } from "./pgm-helper-manager.js";

jest.mock("../bridge-context.js", () => ({
  getBridgeContext: () => ({ userDataDir: "/tmp/broadify-pgm-test", logger: { info() {}, warn() {}, error() {}, debug() {} }, publishBridgeEvent: undefined }),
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

  it("reconciles periodically against the helper's session list", async () => {
    const { manager } = runningManager(() => [{ viewer_id: "b", state: "connecting" }]);
    await manager.offer(offer("a"));
    await manager.offer(offer("b"));
    await expect(manager.reconcileSessions()).resolves.toEqual(["a"]);
    expect(manager.getStatus().viewers).toBe(1);
  });
});

describe("program source that comes back", () => {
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

  async function runningManager(options: {
    status: Record<string, unknown>;
    listed: Array<ReturnType<typeof descriptor>>;
  }) {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "pgm-reacquire-"));
    const selected = { ...idlePgmStatus(true), state: "streaming", input: descriptor("cam-1"), signal: signal(false) };
    const client = {
      inputsList: jest.fn(async () => ({ inputs: options.listed, camera_permission: "granted" })),
      sourceSelect: jest.fn(async () => selected),
    };
    const manager = new PgmHelperManager({ env, platform: "darwin", userDataDir: () => dir, createClient: () => client as never });
    Object.assign(manager as unknown as Record<string, unknown>, {
      client,
      state: "running",
      sourceLoaded: true,
      source: { version: 1, input: { ...wanted }, profile: "lan" },
      status: { ...idlePgmStatus(true), ...options.status },
    });
    const emit = (event: Record<string, unknown>) =>
      (manager as unknown as { handleHelperLine: (line: string) => void }).handleHelperLine(JSON.stringify(event));
    return { manager, client, emit };
  }

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("selects the source again when it was unplugged and is listed again", async () => {
    const { manager, client, emit } = await runningManager({
      status: { state: "streaming", input: descriptor("cam-1"), signal: signal(true) },
      listed: [descriptor("cam-1")],
    });

    emit({ type: "pgm_inputs_changed" });
    await jest.advanceTimersByTimeAsync(2000);

    expect(client.sourceSelect).toHaveBeenCalledTimes(1);
    expect(client.sourceSelect).toHaveBeenCalledWith("uvc:cam-1", "lan");
    expect(manager.isRunning()).toBe(true);
  });

  it("takes over the status of the selected source and keeps it persisted", async () => {
    // Real timers: selecting persists the source to disk.
    jest.useRealTimers();
    const { manager } = await runningManager({
      status: { state: "streaming", input: descriptor("cam-1"), signal: signal(true) },
      listed: [descriptor("cam-1")],
    });

    await expect(manager.reacquireSource()).resolves.toBe(true);

    expect(manager.getStatus().signal).toMatchObject({ no_signal: false });
    expect(manager.getSource()).toEqual({
      version: 1,
      input: { kind: "uvc", stable_key: "cam-1", display_name: "Camera" },
      profile: "lan",
    });
    // Nothing left to do now.
    await expect(manager.reacquireSource()).resolves.toBe(false);
  });

  it("selects a source that was missing when the bridge started once it is plugged in", async () => {
    const { client, emit } = await runningManager({
      status: { state: "idle", input: null, signal: null },
      listed: [descriptor("cam-1")],
    });

    emit({ type: "pgm_inputs_changed" });
    await jest.advanceTimersByTimeAsync(2000);

    expect(client.sourceSelect).toHaveBeenCalledWith("uvc:cam-1", "lan");
  });

  it("leaves a source alone that delivers a picture", async () => {
    const { client, emit } = await runningManager({
      status: { state: "streaming", input: descriptor("cam-1"), signal: signal(false) },
      listed: [descriptor("cam-1"), descriptor("cam-2")],
    });

    emit({ type: "pgm_inputs_changed" });
    await jest.advanceTimersByTimeAsync(2000);

    expect(client.inputsList).not.toHaveBeenCalled();
    expect(client.sourceSelect).not.toHaveBeenCalled();
  });

  it("leaves a source alone that is selected and has not reported its signal yet", async () => {
    const { client, emit } = await runningManager({
      status: { state: "starting", input: descriptor("cam-1"), signal: null },
      listed: [descriptor("cam-1")],
    });

    emit({ type: "pgm_inputs_changed" });
    await jest.advanceTimersByTimeAsync(2000);

    expect(client.sourceSelect).not.toHaveBeenCalled();
  });

  it("waits while the source is still missing or not available", async () => {
    const { client, emit } = await runningManager({
      status: { state: "streaming", input: descriptor("cam-1"), signal: signal(true) },
      listed: [descriptor("cam-2"), descriptor("cam-1", false)],
    });

    emit({ type: "pgm_inputs_changed" });
    await jest.advanceTimersByTimeAsync(2000);

    expect(client.inputsList).toHaveBeenCalledTimes(1);
    expect(client.sourceSelect).not.toHaveBeenCalled();
  });

  it("selects once for a burst of input changes", async () => {
    const { client, emit } = await runningManager({
      status: { state: "streaming", input: descriptor("cam-1"), signal: signal(true) },
      listed: [descriptor("cam-1")],
    });

    emit({ type: "pgm_inputs_changed" });
    emit({ type: "pgm_inputs_changed" });
    emit({ type: "pgm_inputs_changed" });
    await jest.advanceTimersByTimeAsync(2000);

    expect(client.sourceSelect).toHaveBeenCalledTimes(1);
  });

  it("selects nothing when the operator cleared the source meanwhile", async () => {
    const { manager, client, emit } = await runningManager({
      status: { state: "streaming", input: descriptor("cam-1"), signal: signal(true) },
      listed: [descriptor("cam-1")],
    });

    emit({ type: "pgm_inputs_changed" });
    Object.assign(manager as unknown as Record<string, unknown>, {
      source: { version: 1, input: null, profile: "lan" },
    });
    await jest.advanceTimersByTimeAsync(2000);

    expect(client.sourceSelect).not.toHaveBeenCalled();
  });

  it("keeps running when selecting the returned source fails", async () => {
    const { manager, client, emit } = await runningManager({
      status: { state: "streaming", input: descriptor("cam-1"), signal: signal(true) },
      listed: [descriptor("cam-1")],
    });
    client.sourceSelect.mockRejectedValueOnce(new Error("device busy"));

    emit({ type: "pgm_inputs_changed" });
    await jest.advanceTimersByTimeAsync(2000);
    emit({ type: "pgm_inputs_changed" });
    await jest.advanceTimersByTimeAsync(2000);

    expect(client.sourceSelect).toHaveBeenCalledTimes(2);
    expect(manager.isRunning()).toBe(true);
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
