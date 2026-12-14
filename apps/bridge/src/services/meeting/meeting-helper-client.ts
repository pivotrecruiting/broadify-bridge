import {
  DEFAULT_MEETING_FRAMEBUS_NAME,
  getVcamHelperStatus,
  openVcamHelperApp,
} from "../../modules/vcam/vcam-helper.js";
import {
  HELPER_NOT_REACHABLE_CODE,
  HelperRequestError,
  LineRpcClient,
} from "../helpers/helper-rpc-client.js";
import {
  MEETING_HELPER_DEFAULT_RPC_TIMEOUT_MS,
  MEETING_HELPER_RPC_TIMEOUTS_MS,
} from "./meeting-helper-timeouts.js";
import { runVcamStartWithRegistrationSelfHeal } from "./vcam-registration-self-heal.js";

const FRAMEBUS_NAME_ENV = "BRIDGE_MEETING_FRAMEBUS_NAME";
/**
 * Stable error code for "the control socket/pipe could not be connected at
 * all" (ENOENT, ECONNREFUSED, ...). Distinct from `timeout` (connected, no
 * answer) and `connection_closed` (connected, closed before the response) so
 * the manager can treat it as a liveness signal.
 */
export { HELPER_NOT_REACHABLE_CODE } from "../helpers/helper-rpc-client.js";

export type MeetingProgramSectionT =
  | "camera"
  | "cornerbug"
  | "graphics"
  | "speaker_layout"
  | "media_layer";

export class MeetingHelperRequestError extends HelperRequestError {
  constructor(code: string, detail: string) {
    super(code, detail);
    this.name = "MeetingHelperRequestError";
  }
}

export type MeetingHelperClientOptionsT = {
  /** Platform used for the connect-retry policy (defaults to process.platform). */
  platform?: NodeJS.Platform;
};

/** The helper calls that open cameras and can run as a job in the helper. */
type CameraOpenMethodT = "camera.start" | "camera.select" | "camera.open_set";

/**
 * Asks the helper to answer a call that opens cameras at once and run it as
 * a job (camera cleanup plan, rule R9: opening a camera blocks nothing). A
 * helper that does so answers with `open_pending` and `open_job`; an older
 * helper, and a backend that opens on its control thread (Windows), ignore
 * the field and answer at the end, as before. The answer itself says which.
 */
const CAMERA_OPEN_ASYNC_FIELD = "open_async";

/** Waits between two reads of a pending open job: short first, then longer. */
const CAMERA_OPEN_POLL_MIN_MS = 25;
const CAMERA_OPEN_POLL_MAX_MS = 250;

/**
 * Longest wait for a job that is still queued behind other opens in the
 * helper, on top of the call's own budget. Every job before it is bounded by
 * its budget; this only ends the wait should the helper's worker never come
 * back.
 */
export const CAMERA_OPEN_QUEUE_WAIT_CAP_MS = 60_000;

/** A camera as a call names it: by stable key, by list index, or both. */
type NamedCameraT = { stableKey: string | null; cameraIndex: number | null };

/** An open that has not settled: the cameras its call named. */
type PendingCameraOpenT = {
  cameras: NamedCameraT[];
  settled: Promise<void>;
};

/**
 * The two orders a camera call keeps its place in while calls wait for an
 * open (cameraCallInOrder). `program`: the calls that say which camera is on
 * air or which cameras are open (cut, start, select, set, stop). `pip`: the
 * picture-in-picture camera. The helper keeps the two apart (a cut does not
 * touch the picture-in-picture camera and the reverse), so neither waits for
 * the other.
 */
type CameraCallOrderT = "program" | "pip";

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const readStableKey = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

const readCameraIndex = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;

/** The cameras a camera call names: one (`stable_key`, `camera_index`) or a set. */
function namedCameras(options: Record<string, unknown>): NamedCameraT[] {
  const keys = Array.isArray(options.camera_stable_keys) ? options.camera_stable_keys : [];
  const indices = Array.isArray(options.camera_indices) ? options.camera_indices : [];
  const cameras: NamedCameraT[] = [];
  for (let position = 0; position < Math.max(keys.length, indices.length); position += 1) {
    cameras.push({
      stableKey: readStableKey(keys[position]),
      cameraIndex: readCameraIndex(indices[position]),
    });
  }
  const single: NamedCameraT = {
    stableKey: readStableKey(options.stable_key),
    cameraIndex: readCameraIndex(options.camera_index),
  };
  if (single.stableKey !== null || single.cameraIndex !== null) {
    cameras.push(single);
  }
  return cameras;
}

/** Same camera: by device when both sides name one, else by list index. */
function sameNamedCamera(a: NamedCameraT, b: NamedCameraT): boolean {
  if (a.stableKey !== null && b.stableKey !== null) {
    return a.stableKey === b.stableKey;
  }
  return a.cameraIndex !== null && a.cameraIndex === b.cameraIndex;
}

/**
 * JSON-RPC client for the native meeting-helper control socket. Transport
 * (queue, connect retry, timeouts) lives in helpers/helper-rpc-client.ts.
 */
export class MeetingHelperClient extends LineRpcClient {
  /** The opens of this client that have not settled (cameraOpenPending). */
  private readonly pendingCameraOpens = new Set<PendingCameraOpenT>();

  /**
   * Per order, the last call that still waits to be sent (cameraCallInOrder):
   * resolves once that call was handed to the RPC queue. No entry: nothing
   * waits in that order.
   */
  private readonly waitingCameraCalls = new Map<CameraCallOrderT, Promise<void>>();

  /**
   * Called when the helper took a camera open as a job: the status now lists
   * it (`camera_opens`), so the owner of the client can publish it.
   */
  onCameraOpenPending: (() => void) | null = null;

  constructor(
    socketPath: string,
    timeoutMs: number = MEETING_HELPER_DEFAULT_RPC_TIMEOUT_MS,
    options: MeetingHelperClientOptionsT = {},
  ) {
    super(socketPath, {
      helperName: "Meeting helper",
      timeoutMs,
      // Slow-by-design RPCs (permission prompts, MP4 finalization, model load)
      // get their own budget; everything else keeps the constructor default.
      methodTimeoutsMs: MEETING_HELPER_RPC_TIMEOUTS_MS,
      platform: options.platform,
      createError: (code, detail) => new MeetingHelperRequestError(code, detail),
    });
  }

  async ping(): Promise<boolean> {
    try {
      return await this.pingOrThrow();
    } catch {
      return false;
    }
  }

  /** Like ping(), but surfaces the failure so start-up can log its cause. */
  async pingOrThrow(): Promise<boolean> {
    const result = await this.rpc<{ pong?: boolean }>("control.ping");
    return result.pong === true;
  }

  async shutdown(): Promise<Record<string, unknown>> {
    return this.rpc("control.shutdown");
  }

  /**
   * `events_after_seq`: the helper answers with `helper_events` (its recent
   * event lines after that seq) so a bridge without the helper's stdout
   * (macOS, LaunchServices launch) still sees camera health events.
   */
  async getState(
    options?: { events_after_seq?: number },
  ): Promise<Record<string, unknown>> {
    return options ? this.rpc("state.get", options) : this.rpc("state.get");
  }

  async getPipelineState(): Promise<Record<string, unknown>> {
    return this.getState();
  }

  async getPerformance(): Promise<Record<string, unknown>> {
    return { available: true, source: "meeting-helper" };
  }

  async listCameras(): Promise<unknown> {
    return this.rpc("camera.list");
  }

  async requestCameraPermission(): Promise<Record<string, unknown>> {
    return this.rpc("camera.permission.request");
  }

  async cameraStart(
    options: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.openCameras("camera.start", options);
  }

  /**
   * Runs a helper call that opens cameras and resolves with its final result,
   * as before, whichever way the helper answers.
   *
   * A helper that runs the call as a job answers at once; the outcome is then
   * read from the job's status (`camera.open.status`) until it is done
   * (resolves with the result the call answers with), failed (rejects with
   * the helper's error code and text) or the budget of the call ran out
   * (rejects with `timeout`, the same error as a call that did not answer in
   * time). A job that was replaced by a newer one for the same camera hands
   * over to that job. Between the reads the RPC queue is free: status reads,
   * cuts, picture-in-picture and viewer offers do not wait behind the open.
   */
  private openCameras(
    method: CameraOpenMethodT,
    options: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    // Behind a call that waits for an open (a cut to the camera that is
    // opening): sent before it, the helper would take this call for the older
    // of the two and let that cut win.
    const result = this.cameraCallInOrder("program", null, () =>
      this.awaitCameraOpen(method, options),
    );
    const pending: PendingCameraOpenT = {
      cameras: namedCameras(options),
      settled: result.then(
        () => undefined,
        () => undefined,
      ),
    };
    this.pendingCameraOpens.add(pending);
    void pending.settled.then(() => this.pendingCameraOpens.delete(pending));
    return result;
  }

  private async awaitCameraOpen(
    method: CameraOpenMethodT,
    options: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const first = await this.rpc<Record<string, unknown>>(method, {
      ...options,
      [CAMERA_OPEN_ASYNC_FIELD]: true,
    });
    if (first.open_pending !== true || typeof first.open_job !== "number") {
      // Answered at the end: an older helper, or a backend that opens on its
      // control thread. This is the final result.
      return first;
    }
    try {
      this.onCameraOpenPending?.();
    } catch {
      // A listener's failure is not the open's.
    }
    const budgetMs =
      MEETING_HELPER_RPC_TIMEOUTS_MS[method] ?? MEETING_HELPER_DEFAULT_RPC_TIMEOUT_MS;
    const timedOut = (afterMs: number): MeetingHelperRequestError =>
      new MeetingHelperRequestError(
        "timeout",
        `Meeting helper request timed out after ${afterMs}ms`,
      );
    const askedAt = Date.now();
    let job = first.open_job;
    // The budget counts from the moment the helper starts the call, as it
    // counted from the moment the call reached the head of the RPC queue.
    let runningSince: number | null = first.state === "running" ? askedAt : null;
    let waitMs = CAMERA_OPEN_POLL_MIN_MS;
    for (;;) {
      let status: Record<string, unknown> | null = null;
      try {
        status = await this.rpc<Record<string, unknown>>("camera.open.status", {
          open_job: job,
        });
      } catch (error: unknown) {
        if (
          error instanceof MeetingHelperRequestError &&
          error.code === HELPER_NOT_REACHABLE_CODE
        ) {
          // The helper went away under the open: what a call that waits for
          // its answer reports then.
          throw new MeetingHelperRequestError(
            "connection_closed",
            "Meeting helper control socket closed before a response was received.",
          );
        }
        if (!(error instanceof MeetingHelperRequestError) || error.code !== "timeout") {
          throw error;
        }
        // One status read without an answer: the budget below decides.
      }
      const now = Date.now();
      if (status?.state === "done") {
        const result = status.result;
        return result && typeof result === "object"
          ? (result as Record<string, unknown>)
          : {};
      }
      if (status?.state === "failed") {
        const failure =
          status.error && typeof status.error === "object"
            ? (status.error as { code?: unknown; message?: unknown })
            : {};
        throw new MeetingHelperRequestError(
          typeof failure.code === "string" && failure.code ? failure.code : "request_failed",
          typeof failure.message === "string" && failure.message
            ? failure.message
            : "Meeting helper request failed.",
        );
      }
      if (status?.state === "replaced" && typeof status.replaced_by === "number") {
        // A newer call for the same camera took its place: its outcome is
        // the outcome of this one.
        job = status.replaced_by;
        runningSince = null;
        waitMs = CAMERA_OPEN_POLL_MIN_MS;
        continue;
      }
      if (status?.state === "running" && runningSince === null) {
        runningSince =
          now - (typeof status.run_ms === "number" && status.run_ms > 0 ? status.run_ms : 0);
      }
      if (runningSince !== null && now - runningSince >= budgetMs) {
        throw timedOut(budgetMs);
      }
      if (now - askedAt >= budgetMs + CAMERA_OPEN_QUEUE_WAIT_CAP_MS) {
        throw timedOut(now - askedAt);
      }
      await sleep(waitMs);
      waitMs = Math.min(waitMs * 2, CAMERA_OPEN_POLL_MAX_MS);
    }
  }

  /**
   * The pending opens of this client that name a camera of `options`, as one
   * promise that resolves when they have settled; null when there is none. A
   * cut or a picture-in-picture change to a camera that is being opened
   * waits for that open, as it did when every call waited in one queue; for
   * any other camera it goes to the helper at once.
   */
  private cameraOpenPending(options: Record<string, unknown>): Promise<unknown> | null {
    const cameras = namedCameras(options);
    const waits = [...this.pendingCameraOpens]
      .filter((pending) =>
        pending.cameras.some((opening) =>
          cameras.some((camera) => sameNamedCamera(opening, camera)),
        ),
      )
      .map((pending) => pending.settled);
    return waits.length > 0 ? Promise.all(waits) : null;
  }

  /**
   * Sends a camera call at its place in the order the calls were asked for.
   *
   * The calls of one client reached the helper in that order when every call
   * waited in one queue. Since an open runs beside the queue, a call may go
   * past an open in flight: the helper settles that order itself (a start
   * does not undo a cut that was made beside it). It must not go past a call
   * that was asked before it and still waits here for an open (`opening`):
   * that call would reach the helper later and win, although it is the older
   * choice. So a call waits for `opening` and for the calls of its order that
   * wait; with neither, it goes to the helper at once.
   *
   * `send` hands the call to the RPC queue, which keeps the order from there.
   */
  private cameraCallInOrder<T>(
    order: CameraCallOrderT,
    opening: Promise<unknown> | null,
    send: () => Promise<T>,
  ): Promise<T> {
    const ahead = this.waitingCameraCalls.get(order) ?? null;
    if (!opening && !ahead) {
      return send();
    }
    let answer: Promise<T> | null = null;
    // Neither promise rejects: `opening` settles with the opens whatever
    // their outcome, `ahead` when the call before this one was sent.
    const handed = Promise.all([opening, ahead]).then(() => {
      answer = send();
      // The caller gets the rejection through the promise returned below.
      answer.catch(() => undefined);
    });
    this.waitingCameraCalls.set(order, handed);
    void handed.then(() => {
      if (this.waitingCameraCalls.get(order) === handed) {
        this.waitingCameraCalls.delete(order);
      }
    });
    return handed.then(() => answer as Promise<T>);
  }

  /**
   * Stops every camera. The stop goes to the helper at once, also beside an
   * open: it ends that open. When calls that were asked before it still wait
   * for that open, they are sent once it has ended, and a start among them
   * would open a camera after the stop. A second stop therefore follows
   * them, at this call's place in the order, and its answer is the answer of
   * this call.
   */
  async cameraStop(): Promise<Record<string, unknown>> {
    const stopped = this.rpc<Record<string, unknown>>("camera.stop");
    if (!this.waitingCameraCalls.has("program")) {
      return stopped;
    }
    stopped.catch(() => undefined);
    return this.cameraCallInOrder("program", null, () =>
      this.rpc<Record<string, unknown>>("camera.stop"),
    );
  }

  /** Clockwise rotation of one camera; may reopen the program camera. */
  async cameraRotationSet(options: {
    stable_key: string;
    rotation: number;
  }): Promise<Record<string, unknown>> {
    return this.rpc("camera.rotation.set", options);
  }

  /**
   * The machine woke or was unlocked: the helper only pauses its camera stall
   * watch for a moment (`grace_ms`) and reopens nothing.
   */
  async cameraWake(): Promise<Record<string, unknown>> {
    return this.rpc("camera.wake");
  }

  async recordingMicrophones(): Promise<Record<string, unknown>> {
    return this.rpc("recording.microphones");
  }

  async recordingStart(
    options: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.rpc("recording.start", options);
  }

  async recordingStop(): Promise<Record<string, unknown>> {
    return this.rpc("recording.stop");
  }

  async recordingStatus(): Promise<Record<string, unknown>> {
    return this.rpc("recording.status");
  }

  async cameraSelect(
    options: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.openCameras("camera.select", options);
  }

  /** Multi-camera: open several cameras at once for seamless switching. */
  async cameraOpenSet(
    options: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.openCameras("camera.open_set", options);
  }

  /**
   * Multi-camera: cut the program feed to an already-open camera. Not behind
   * the open of another camera; behind the open of this one, and behind an
   * older cut that waits for an open (cameraCallInOrder).
   */
  async cameraProgramSelect(
    options: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.cameraCallInOrder("program", this.cameraOpenPending(options), () =>
      this.rpc<Record<string, unknown>>("camera.program_select", options),
    );
  }

  /** Multi-camera: draw an open camera as picture-in-picture (-1 = off). */
  async cameraPipSet(
    options: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.cameraCallInOrder("pip", this.cameraOpenPending(options), () =>
      this.rpc<Record<string, unknown>>("camera.pip_set", options),
    );
  }

  /** Multi-camera: per-camera microphone level (0..1) of the open cameras. */
  async cameraAudioLevels(): Promise<Record<string, unknown>> {
    return this.rpc("camera.audio_levels", {});
  }

  /** Multi-camera auto-director: follow the loudest camera automatically. */
  async cameraAutoDirector(
    options: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.rpc("camera.auto_director", options);
  }

  async screenList(): Promise<Record<string, unknown>> {
    return this.rpc("screen.list");
  }

  async screenStart(
    options: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.rpc("screen.start", options);
  }

  async screenStop(): Promise<Record<string, unknown>> {
    return this.rpc("screen.stop");
  }

  async screenPick(
    options: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.rpc("screen.pick", options);
  }

  async keyerGet(): Promise<Record<string, unknown>> {
    return this.rpc("keyer.get");
  }

  async keyerConfigure(
    patch: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.rpc("keyer.configure", patch);
  }

  async keyerReset(): Promise<Record<string, unknown>> {
    return this.rpc("keyer.reset");
  }

  async programGet(
    section: MeetingProgramSectionT,
  ): Promise<Record<string, unknown>> {
    return this.rpc("program.get", { section });
  }

  async programUpdate(
    section: MeetingProgramSectionT,
    values: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.rpc("program.update", { section, values });
  }

  async framebusStatus(): Promise<Record<string, unknown>> {
    return this.rpc("output.framebus.status");
  }

  async framebusConfigure(
    settings: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.rpc("output.framebus.configure", settings);
  }

  async framebusStart(): Promise<Record<string, unknown>> {
    return this.rpc("output.framebus.start");
  }

  async framebusStop(): Promise<Record<string, unknown>> {
    return this.rpc("output.framebus.stop");
  }

  async virtualCameraStatus(): Promise<Record<string, unknown>> {
    if (process.platform === "win32") {
      // Windows: the virtual camera is owned by the native meeting-helper
      // (MFCreateVirtualCamera), not a separate app.
      return this.rpc("output.vcam.status");
    }
    return getVcamHelperStatus({
      framebusName: process.env[FRAMEBUS_NAME_ENV] || DEFAULT_MEETING_FRAMEBUS_NAME,
    });
  }

  async virtualCameraConfigure(
    settings: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return {
      ...(await this.virtualCameraStatus()),
      requested_settings: settings,
    };
  }

  /**
   * Arm the virtual camera without touching the FrameBus output. The FrameBus
   * (shared memory) is not what the virtual camera reads; both
   * virtual-camera consumers (macOS extension, Windows media-source DLL) pull
   * frames over the raw-frame TCP stream and connect lazily while an app is
   * actually streaming. Starting the FrameBus here used to copy every program
   * frame (~250 MB/s at 1080p) into a segment nobody read. `framebus_output`
   * stays in the result for the web app's engagement check, but as a
   * read-only status snapshot.
   *
   * `allowElevation` (default true) lets the Windows registration self-heal
   * raise a UAC prompt; the unattended engine-start auto-arm passes false so
   * no prompt ever appears without an explicit operator action.
   */
  async virtualCameraStart(
    options: { allowElevation?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const framebusOutput = await this.framebusStatus();
    await this.vcamRawStart();
    if (process.platform === "win32") {
      // Windows has no separate helper app: ask the meeting-helper to create
      // the "Broadify Camera" (MFCreateVirtualCamera). A REGDB_E_CLASSNOTREG
      // failure triggers a one-shot elevated regsvr32 self-heal (MSI
      // registration gap) before giving up - unless elevation is disallowed.
      let vcam: Record<string, unknown>;
      try {
        vcam = await runVcamStartWithRegistrationSelfHeal(
          () => this.rpc("output.vcam.start"),
          { allowElevation: options.allowElevation ?? true },
        );
      } catch (error) {
        // Roll the partial output state back: a failed vcam start must not
        // leave the raw frame stream armed.
        try {
          await this.vcamRawStop();
        } catch {
          // Best effort; the original vcam error is the one that matters.
        }
        throw error;
      }
      return { ...vcam, framebus_output: framebusOutput };
    }
    const status = await openVcamHelperApp({
      framebusName: process.env[FRAMEBUS_NAME_ENV] || DEFAULT_MEETING_FRAMEBUS_NAME,
    });
    return {
      ...status,
      framebus_output: framebusOutput,
    };
  }

  /**
   * Disarm the virtual camera. Only the raw-frame stream is stopped; a
   * FrameBus output started by an explicit `meeting_output_configure` keeps
   * running.
   */
  async virtualCameraStop(): Promise<Record<string, unknown>> {
    await this.vcamRawStop();
    const framebusOutput = await this.framebusStatus();
    if (process.platform === "win32") {
      const vcam = await this.rpc("output.vcam.stop");
      return {
        ...vcam,
        framebus_output: framebusOutput,
        message:
          "Virtual camera output was stopped. Meeting preview and program rendering remain active.",
      };
    }
    return {
      ...(await this.virtualCameraStatus()),
      framebus_output: framebusOutput,
      message:
        "Virtual camera output was stopped. Meeting preview and program rendering remain active.",
    };
  }

  /** Enable the raw-frame TCP stream the virtual-camera consumers read. */
  private async vcamRawStart(): Promise<Record<string, unknown>> {
    return this.rpc("output.vcam.raw.start");
  }

  /** Disable the raw-frame TCP stream; connected consumers see a black feed. */
  private async vcamRawStop(): Promise<Record<string, unknown>> {
    return this.rpc("output.vcam.raw.stop");
  }

  // --- WebRTC program stream (the composited picture for the web app's floating viewer) ---

  /** Answer to a browser's recvonly offer; `sessionId` doubles as the helper-side viewer id. */
  programViewerOffer(input: {
    sessionId: string;
    sdp: string;
    profile: string;
    iceServers: Array<{ urls: string[]; username?: string; credential?: string }>;
  }): Promise<{ sdp: string }> {
    return this.rpc<{ sdp: string }>("program.viewer.offer", {
      viewer_id: input.sessionId,
      sdp: input.sdp,
      profile: input.profile,
      ice_servers: input.iceServers.map((server) => ({
        url: server.urls[0],
        username: server.username ?? "",
        credential: server.credential ?? "",
      })),
    });
  }

  programViewerClose(sessionId: string): Promise<Record<string, unknown>> {
    return this.rpc("program.viewer.close", { viewer_id: sessionId });
  }

  programSessionsList(): Promise<{ sessions: Array<{ viewer_id: string; state: string; candidate_type: string; audio: boolean; age_ms: number }> }> {
    return this.rpc("program.sessions.list");
  }

  programStreamStatus(): Promise<Record<string, unknown> & { supported?: boolean; viewers?: number }> {
    return this.rpc("program.stream.status");
  }
}
