import {
  parseRelayPayload,
  EmptyPayloadSchema,
} from "../relay-command-schemas.js";
import {
  MeetingCameraOpenSetSchema,
  MeetingCameraPipSetSchema,
  MeetingCameraProgramSelectSchema,
  MeetingCameraRotationSetSchema,
  MeetingCameraSelectionSchema,
  MeetingBackgroundImageFetchSchema,
  MeetingBrowserSourceSetSchema,
  MeetingCallControlSchema,
  MeetingContentVideoSetSchema,
  MeetingEngineStartSchema,
  MeetingEngineStopSchema,
  MeetingGraphicsConfigureOutputsSchema,
  MeetingKeyerConfigureSchema,
  MeetingMediaDeleteSchema,
  MeetingMediaFetchSchema,
  MeetingMediaGetSchema,
  MeetingOutputConfigureSchema,
  MeetingPassthroughSchema,
  MeetingProgramUpdateSchema,
  MeetingRecordingPickPathSchema,
  MeetingRecordingStartSchema,
  MeetingRecordingToggleSchema,
  MeetingRecordingUploadConfigureSchema,
  MeetingScreenPickSchema,
  MeetingScreenStartSchema,
} from "./meeting-command-schemas.js";
import {
  meetingMediaService,
  videoMimeForFilename,
} from "./meeting-media-service.js";
import {
  MEETING_MEDIA_ASSET_ON_AIR_CODE,
  MeetingMediaAssetNotFoundError,
} from "./meeting-media-errors.js";
import type { MeetingStatusT } from "./meeting-status-types.js";
import {
  DEFAULT_MEETING_CONTENT_STAGE_SIZE,
  MEETING_BROWSER_SOURCE_LAYER_ID,
  MEETING_CONTENT_VIDEO_LAYER_ID,
  type MeetingContentStageSizeT,
  buildBrowserSourceLayerHtml,
  buildVideoLayerHtml,
  validateBrowserSourceUrl,
} from "./meeting-content-layers.js";
import { getBridgeContext } from "../bridge-context.js";
import { configureRecordingUpload } from "../postpro/recording-upload-service.js";
import { MeetingProgramOfferSchema, PgmWebrtcCloseSchema } from "../pgm/pgm-command-schemas.js";
import { MeetingProgramStreamError, meetingProgramStream } from "./meeting-program-stream.js";
import { openGuardedDownload } from "./media-download.js";
import { fetchBackgroundImage } from "./background-image-store.js";
import { meetingHelperManager } from "./meeting-helper-manager.js";
import { meetingContentSourceState } from "./meeting-content-source-state.js";
import { mapVcamStartError } from "./vcam-error-mapper.js";
import { publishMeetingErrorEvent } from "./meeting-event-publisher.js";
import {
  executeMeetingCallControl,
  MeetingCallControlError,
} from "./meeting-call-control.js";
import { pickRecordingSavePath } from "./meeting-recording-dialog.js";
import { buildDefaultRecordingPath } from "../shared/recording-paths.js";
import {
  MeetingHelperRequestError,
  type MeetingHelperClient,
} from "./meeting-helper-client.js";
import {
  MEETING_GRAPHICS_BACK_FRAMEBUS_NAME,
  MEETING_GRAPHICS_FRONT_FRAMEBUS_NAME,
  MEETING_GRAPHICS_FRAMEBUS_SLOT_COUNT,
  meetingBackGraphicsManager,
  meetingFrontGraphicsManager,
} from "./meeting-graphics-manager.js";
import { loadFrameBusModule } from "../graphics/framebus/framebus-client.js";
import type {
  MeetingCameraRotationSetResultT,
  MeetingMediaDeleteResultT,
  MeetingProgramFormatT,
  MeetingRecordingCodecT,
  MeetingRecordingUploadConfigureResultT,
} from "@broadify/protocol";
import { getMeetingCameraRotationStore } from "./meeting-camera-rotation-store.js";
import {
  programSelectAfterSet,
  withAnsweredSetStableKeys,
  withAnsweredStableKey,
} from "./meeting-camera-keys.js";
import { meetingRecordingContainer } from "./meeting-recording-codecs.js";
import {
  MEETING_CAMERA_ROTATION_UNSUPPORTED_CODE,
  MEETING_ENGINE_RESTART_REQUIRED_CODE,
  MEETING_PROGRAM_FORMAT_UNSUPPORTED_CODE,
  MEETING_PROGRAM_PORTRAIT_UNSUPPORTED_CODE,
  MEETING_KEYER_FPS_UNSUPPORTED_CODE,
  MEETING_KEYER_RESOLUTION_UNSUPPORTED_CODE,
  MEETING_RECORDING_ACTIVE_CODE,
  MEETING_RECORDING_CODEC_UNSUPPORTED_CODE,
  MEETING_RECORDING_UNKNOWN_CODE,
  checkRequestedRecordingCodec,
  findKeyerFpsExcess,
  findKeyerResolutionExcess,
  getMeetingCapabilities,
  isPortraitGeometry,
  isSameProgramFormat,
  isSupportedProgramFormat,
  resolveMeetingProgramFormat,
  type MeetingRecordingCodecRefusalReasonT,
} from "./meeting-capabilities.js";

/** Reads `recording.active` out of a recording.* RPC result, default false. */
function isRecordingActive(data: unknown): boolean {
  if (!data || typeof data !== "object") {
    return false;
  }
  const recording = (data as Record<string, unknown>).recording;
  if (!recording || typeof recording !== "object") {
    return false;
  }
  return (recording as Record<string, unknown>).active === true;
}

function describeProgramFormat(format: MeetingProgramFormatT): string {
  return `${format.width}x${format.height}@${format.fps}`;
}

/** Error text of a start refused because the engine has another format. */
function describeProgramFormatConflict(
  running: MeetingProgramFormatT,
  requested: MeetingProgramFormatT,
): string {
  return `The meeting engine is running at ${describeProgramFormat(running)}; stop it before starting ${describeProgramFormat(requested)}.`;
}

export type MeetingCommandResultT = {
  success: boolean;
  data?: unknown;
  error?: string;
  errorCode?: string;
};

const ENGINE_NOT_RUNNING_ERROR =
  "Meeting engine is not running. Start it with meeting_engine_start first.";
const MEETING_GRAPHICS_FRAMEBUS_NAMES = [
  MEETING_GRAPHICS_BACK_FRAMEBUS_NAME,
  MEETING_GRAPHICS_FRONT_FRAMEBUS_NAME,
];
const DEFAULT_MEETING_GRAPHICS_FORMAT = { width: 1920, height: 1080, fps: 30 };
const MEETING_GRAPHICS_SLOT_COUNT = MEETING_GRAPHICS_FRAMEBUS_SLOT_COUNT;
const MEETING_GRAPHICS_PIXEL_FORMAT = 1;

meetingContentSourceState.setLayerPresenceProbe((layerId) =>
  meetingBackGraphicsManager.getStatus().layers.some(
    (layer) =>
      !!layer &&
      typeof layer === "object" &&
      (layer as { layerId?: unknown }).layerId === layerId,
  ),
);

function requireClient(): MeetingHelperClient {
  const client = meetingHelperManager.getClient();
  if (!client || !meetingHelperManager.isRunning()) {
    throw new Error(ENGINE_NOT_RUNNING_ERROR);
  }
  return client;
}

/**
 * Configures the back/front meeting graphics outputs. Idempotent: repeated
 * calls with an unchanged format are no-ops, so toggling a background in the
 * builder does not re-run the full atomic output transition every time.
 * Spawning the Electron renderers (cold start of several seconds) happens on
 * the first call — which is why meeting_engine_start pre-warms this.
 *
 * Calls are strictly serialized through a queue: the pre-warm and the web
 * app command can otherwise run concurrently and cold-start or reconfigure
 * the same two renderers at once, and the idempotence key below is only
 * valid when one run finishes before the next one reads it.
 *
 * Nothing here touches process.env: each plane manager hands its fixed bus
 * to its own renderer child at spawn (frameBusOverrides), so the
 * BRIDGE_FRAMEBUS_* env stays the Studio manager's for the whole run.
 */
let lastConfiguredGraphicsOutputsKey: string | null = null;
let pendingGraphicsOutputsKey: string | null = null;
let graphicsOutputsQueue: Promise<void> = Promise.resolve();
/**
 * Size of the most recently requested meeting graphics planes. The internal
 * content layers (video file, browser source) are laid out in plane pixels,
 * so their stage has to follow it once the planes are portrait.
 */
let requestedGraphicsPlaneSize: { width: number; height: number } | null = null;

/**
 * Meeting graphics plane format for a `meeting_graphics_configure_outputs`
 * request (ADR-0010, addendum 2026-11-26). While the engine runs the planes
 * always take its width, height and frame rate: the native compositor
 * cover-scales each plane onto the canvas, so a plane in the other
 * orientation would lose most of its picture (a 1920x1080 plane on a
 * 1080x1920 canvas keeps ~32% of its width), and a client with a stale
 * program format of the same orientation (1920x1080 on a 3840x2160 program)
 * would shrink the planes to a quarter. Planes and program have the same
 * size in every format the web app starts (1080p, portrait, 4K). Without a
 * running engine the request applies.
 */
function resolveMeetingGraphicsPlaneFormat(
  requested: MeetingProgramFormatT,
  engine: MeetingProgramFormatT | null,
): MeetingProgramFormatT {
  if (engine) {
    return { width: engine.width, height: engine.height, fps: engine.fps };
  }
  return { width: requested.width, height: requested.height, fps: requested.fps };
}

/**
 * Plane format the engine start pre-warms the graphics renderers with: the
 * program itself, which is what `meeting_graphics_configure_outputs`
 * configures while the engine runs (`resolveMeetingGraphicsPlaneFormat`), so
 * the web app's later call is a cache hit and the renderers never start cold
 * a second time.
 */
function resolveMeetingGraphicsPrewarmFormat(
  program: MeetingProgramFormatT,
): MeetingProgramFormatT {
  return resolveMeetingGraphicsPlaneFormat(program, program);
}

/**
 * Stage the internal content layers are placed on. Landscape keeps the fixed
 * 1920x1080 stage, also on 4K planes (the layout scales it up, see
 * `resolveMeetingContentLayout`); a portrait program uses the size of its
 * graphics planes.
 */
function resolveMeetingContentStageSize(): MeetingContentStageSizeT {
  if (requestedGraphicsPlaneSize && isPortraitGeometry(requestedGraphicsPlaneSize)) {
    return requestedGraphicsPlaneSize;
  }
  return DEFAULT_MEETING_CONTENT_STAGE_SIZE;
}

/**
 * Layout of an internal content layer on planes larger than its stage: the
 * stage (the layer's 1920x1080 box) scaled by k = plane / stage onto the
 * plane, k = 2 on 4K planes. The same transform the renderer already draws
 * 1080p meeting planes with (2x supersampling), so text is as sharp as there.
 * Undefined - the renderer's identity layout - while the stage fills the
 * planes (1080p, portrait) or the planes are smaller: nothing changes there.
 */
function resolveMeetingContentLayout(
  stage: MeetingContentStageSizeT,
): { x: number; y: number; scale: number } | undefined {
  if (!requestedGraphicsPlaneSize) {
    return undefined;
  }
  const scale = Math.min(
    requestedGraphicsPlaneSize.width / stage.width,
    requestedGraphicsPlaneSize.height / stage.height,
  );
  return scale > 1 ? { x: 0, y: 0, scale } : undefined;
}

type ConfigureGraphicsOutputsResultT = {
  completion: Promise<void>;
  /**
   * True when the same config is already applied or currently being applied
   * (e.g. by the engine-start pre-warm). Callers with a command timeout must
   * NOT await `completion` in that case — a renderer cold start can take
   * longer than the relay timeout, and the work finishes regardless.
   */
  alreadySatisfiedOrPending: boolean;
};

function configureMeetingGraphicsOutputs(
  width: number,
  height: number,
  fps: number,
): ConfigureGraphicsOutputsResultT {
  const configKey = `${width}x${height}@${fps}`;
  requestedGraphicsPlaneSize = { width, height };
  const alreadySatisfiedOrPending =
    lastConfiguredGraphicsOutputsKey === configKey || pendingGraphicsOutputsKey === configKey;
  pendingGraphicsOutputsKey = configKey;
  const run = graphicsOutputsQueue.then(async () => {
    if (lastConfiguredGraphicsOutputsKey === configKey) {
      return;
    }
    await meetingBackGraphicsManager.configureOutputs({
      outputKey: "framebus",
      targets: {},
      format: { width, height, fps },
      range: "full",
      colorspace: "rec709",
    });
    await meetingFrontGraphicsManager.configureOutputs({
      outputKey: "framebus",
      targets: {},
      format: { width, height, fps },
      range: "full",
      colorspace: "rec709",
    });
    lastConfiguredGraphicsOutputsKey = configKey;
  });
  // Keep the queue alive even if this run fails; the failure still surfaces
  // to the caller through `completion`.
  graphicsOutputsQueue = run
    .catch(() => {})
    .finally(() => {
      if (pendingGraphicsOutputsKey === configKey) {
        pendingGraphicsOutputsKey = null;
      }
    });
  return { completion: run, alreadySatisfiedOrPending };
}

/**
 * Best-effort virtual-camera arm after a successful engine start. Runs in
 * the background; failures are published as meeting error events with the
 * stable vcam error codes so the UI can show actionable guidance without
 * blocking the engine start itself. Unattended: the Windows registration
 * self-heal may diagnose but never raise a UAC prompt from here; only the
 * explicit `meeting_output_configure` start does.
 */
function autoArmVirtualCamera(): void {
  void (async () => {
    try {
      const client = requireClient();
      await client.virtualCameraStart({ allowElevation: false });
      meetingHelperManager.noteVirtualCameraStarted();
      meetingHelperManager.requestStatusPublish("vcam_auto_armed");
      console.info("[meeting] virtual camera auto-armed with engine start");
    } catch (error: unknown) {
      // A background arm must never take the process down — not even when
      // the event publisher itself is unavailable (tests, early shutdown).
      try {
        const rawMessage = error instanceof Error ? error.message : String(error);
        const mapped = mapVcamStartError(rawMessage);
        publishMeetingErrorEvent(mapped.errorCode, mapped.error);
        console.warn(`[meeting] virtual camera auto-arm failed: ${mapped.error}`);
      } catch {
        console.warn("[meeting] virtual camera auto-arm failed (unreportable)");
      }
    }
  })();
}

async function runMeetingRpc<T>(operation: () => Promise<T>): Promise<MeetingCommandResultT> {
  try {
    return { success: true, data: await operation() };
  } catch (error: unknown) {
    if (error instanceof MeetingHelperRequestError) {
      return {
        success: false,
        error: error.message,
        errorCode: error.code,
      };
    }
    throw error;
  }
}

/**
 * Native recorder failure tokens the webapp maps to localized messages. The
 * helper reports them as the error MESSAGE under the generic RPC code
 * `recording_start_failed`; promoting a known token to the errorCode gives the
 * webapp a stable machine-readable code without a helper rebuild.
 */
const RECORDING_DISK_SPACE_LOW_CODE = "recording_disk_space_low";

/**
 * Token the recorders reported for a full disk before the check became
 * proportional to the codec's data rate. Web apps released before
 * `recording_disk_space_low` map only this token, and they also look for it
 * in the error message: a low-disk refusal therefore keeps it as its message,
 * so those versions still show their disk message instead of a generic error.
 */
const LEGACY_RECORDING_DISK_FULL_TOKEN = "disk_full";

const RECORDING_ERROR_TOKENS = new Set([
  "microphone_permission_denied",
  "microphone_not_found",
  "microphone_input_failed",
  "microphone_input_rejected",
  RECORDING_DISK_SPACE_LOW_CODE,
  MEETING_RECORDING_CODEC_UNSUPPORTED_CODE,
  "writer_create_failed",
  "already_recording",
  "invalid_arguments",
]);

function normalizeRecordingErrorCode(
  result: MeetingCommandResultT,
): MeetingCommandResultT {
  if (
    !result.success &&
    typeof result.error === "string" &&
    RECORDING_ERROR_TOKENS.has(result.error)
  ) {
    return { ...result, errorCode: result.error };
  }
  return result;
}

/**
 * Reads `recording.disk_space_low` out of a recording.status result: what a
 * start refused with `recording_disk_space_low` needed and what the volume
 * had, in bytes.
 */
function readRecordingDiskSpaceLow(
  status: Record<string, unknown> | null,
): { required_bytes: number; free_bytes: number } | null {
  const recording = status?.recording as
    | { disk_space_low?: { required_bytes?: unknown; free_bytes?: unknown } | null }
    | undefined;
  const diskSpace = recording?.disk_space_low;
  if (
    typeof diskSpace?.required_bytes !== "number" ||
    typeof diskSpace.free_bytes !== "number"
  ) {
    return null;
  }
  return {
    required_bytes: diskSpace.required_bytes,
    free_bytes: diskSpace.free_bytes,
  };
}

/**
 * Result of a recording.start RPC for the relay: a known failure token
 * becomes the errorCode, and `recording_disk_space_low` additionally carries
 * the legacy `disk_full` token as its message and
 * `data { required_bytes, free_bytes }`. The numbers come from the helper's
 * recording status (best effort: without them the errorCode stands alone).
 */
async function finishRecordingStart(
  client: MeetingHelperClient,
  started: MeetingCommandResultT,
): Promise<MeetingCommandResultT> {
  const result = normalizeRecordingErrorCode(started);
  if (result.errorCode !== RECORDING_DISK_SPACE_LOW_CODE) {
    return result;
  }
  const diskSpace = readRecordingDiskSpaceLow(
    await client.recordingStatus().catch(() => null),
  );
  return {
    ...result,
    error: LEGACY_RECORDING_DISK_FULL_TOKEN,
    ...(diskSpace ? { data: diskSpace } : {}),
  };
}

type RecordingCodecGateT =
  | { refusal: null; codec: MeetingRecordingCodecT | undefined }
  | { refusal: MeetingCommandResultT };

const RECORDING_CODEC_REFUSAL_TEXT: Record<
  MeetingRecordingCodecRefusalReasonT,
  (codec: string) => string
> = {
  encoder_unavailable: (codec) =>
    `The recording codec ${codec} is not supported on this machine.`,
  program_format_exceeded: (codec) =>
    `The recording codec ${codec} does not record the running program format.`,
  encoders_unknown: (codec) =>
    `The recording codec ${codec} cannot be checked: the encoders of this machine are unknown.`,
};

/**
 * The arbiter for the codec of every recording request (save panel, start,
 * toggle): the codec to record with, or the refusal. A recording is what was
 * requested or it does not start - it never falls back to another codec.
 * The codec must be advertised on this machine and cover the running program
 * (`checkRequestedRecordingCodec`); the encoder probe is waited for when
 * it has not settled, bounded by its own timeout, so a key press right after
 * the bridge started is decided on a result. A request without a codec is the
 * h264 recording older clients always got and is not gated here; the helper
 * holds every codec to a hardware encoder itself.
 */
async function gateRequestedRecordingCodec(
  codec: string | undefined,
): Promise<RecordingCodecGateT> {
  if (codec === undefined) {
    return { refusal: null, codec };
  }
  await meetingHelperManager.awaitRecordingProbe();
  const check = checkRequestedRecordingCodec(
    getMeetingCapabilities({
      recordingProbe: meetingHelperManager.getRecordingProbe(),
      recordingProbeState: meetingHelperManager.getRecordingProbeState(),
    }),
    codec,
    meetingHelperManager.getProgramFormat(),
  );
  if (check.ok) {
    return { refusal: null, codec: check.codec };
  }
  return {
    refusal: {
      success: false,
      error: RECORDING_CODEC_REFUSAL_TEXT[check.reason](codec),
      errorCode: MEETING_RECORDING_CODEC_UNSUPPORTED_CODE,
      data: { codec, reason: check.reason },
    },
  };
}

/**
 * Refusal for a keyer patch that turns keying on while the running program
 * is larger (`findKeyerResolutionExcess`, checked first) or faster
 * (`findKeyerFpsExcess`) than keying runs, null otherwise. Every client
 * reaches the keyer through `meeting_keyer_configure` - web app, Stream Deck
 * key, another tab - so this is the one gate; lowering the resolution or the
 * frame rate needs an engine restart and stays with the web app.
 */
function gateKeyerEnable(patch: { enabled?: boolean }): MeetingCommandResultT | null {
  if (patch.enabled !== true) {
    return null;
  }
  const programFormat = meetingHelperManager.getProgramFormat();
  const limits = getMeetingCapabilities().program_formats;
  const resolutionExcess = findKeyerResolutionExcess(programFormat, limits);
  if (resolutionExcess) {
    return {
      success: false,
      error: `Keying runs at up to ${resolutionExcess.keyer_max_height} lines; the meeting program has ${resolutionExcess.program_height}.`,
      errorCode: MEETING_KEYER_RESOLUTION_UNSUPPORTED_CODE,
      data: resolutionExcess,
    };
  }
  const excess = findKeyerFpsExcess(programFormat, limits);
  if (!excess) {
    return null;
  }
  return {
    success: false,
    error: `Keying runs at up to ${excess.keyer_max_fps} fps; the meeting program runs at ${excess.program_fps} fps.`,
    errorCode: MEETING_KEYER_FPS_UNSUPPORTED_CODE,
    data: excess,
  };
}

/**
 * The refusal of a `meeting_engine_stop` sent with `refuse_if_recording`, or
 * null when the stop may go on. The helper is the authority on the recorder:
 * the stop is refused while it records, and also when it cannot say - a stop
 * would finalize a recording nobody saw. Without a running engine there is no
 * recorder and nothing to refuse.
 *
 * Check and stop are two helper requests: a recording start that reaches the
 * helper in between is still finalized by the stop.
 */
async function refuseEngineStopWhileRecording(): Promise<MeetingCommandResultT | null> {
  const client = meetingHelperManager.getClient();
  if (!client || !meetingHelperManager.isRunning()) {
    return null;
  }
  const recording = await client.recordingStatus().catch(() => null);
  if (recording === null) {
    return {
      success: false,
      error:
        "The recording state of the meeting engine could not be read; the engine was not stopped.",
      errorCode: MEETING_RECORDING_UNKNOWN_CODE,
    };
  }
  if (isRecordingActive(recording)) {
    return {
      success: false,
      error:
        "The meeting engine is recording; stop the recording before stopping the engine.",
      errorCode: MEETING_RECORDING_ACTIVE_CODE,
    };
  }
  return null;
}

async function listCamerasWithPermissionGate(): Promise<unknown> {
  const client = requireClient();
  const state = await client.getState();
  const permissionStatus =
    typeof state.camera_permission_status === "string"
      ? state.camera_permission_status
      : "unknown";
  if (
    permissionStatus === "prompt_requested" ||
    permissionStatus === "not_determined"
  ) {
    throw new MeetingHelperRequestError(
      "camera_permission_pending",
      "Camera permission request is still pending.",
    );
  }
  return client.listCameras();
}

/**
 * The helper's camera list with the rotation the bridge stores for each
 * camera (ADR-0010 addendum 2026-11-26): `rotation` 0/90/180/270 on every
 * entry with a `stable_key`. Anything else passes through unchanged.
 */
function withStoredCameraRotations(cameras: unknown): unknown {
  if (!Array.isArray(cameras)) {
    return cameras;
  }
  const store = getMeetingCameraRotationStore();
  return cameras.map((camera: unknown) => {
    if (!camera || typeof camera !== "object") {
      return camera;
    }
    const stableKey = (camera as Record<string, unknown>).stable_key;
    return typeof stableKey === "string" && stableKey.length > 0
      ? { ...(camera as Record<string, unknown>), rotation: store.get(stableKey) }
      : camera;
  });
}

function clearMeetingGraphicsFrameBus(
  format: { width?: number; height?: number; fps?: number },
  reason: string,
): void {
  try {
    const width = format.width ?? DEFAULT_MEETING_GRAPHICS_FORMAT.width;
    const height = format.height ?? DEFAULT_MEETING_GRAPHICS_FORMAT.height;
    const fps = format.fps ?? DEFAULT_MEETING_GRAPHICS_FORMAT.fps;
    const module = loadFrameBusModule();
    if (!module) {
      throw new Error("FrameBus module not loaded");
    }
    for (const framebusName of MEETING_GRAPHICS_FRAMEBUS_NAMES) {
      const writer = module.createWriter({
        name: framebusName,
        width,
        height,
        fps,
        pixelFormat: MEETING_GRAPHICS_PIXEL_FORMAT,
        slotCount: MEETING_GRAPHICS_SLOT_COUNT,
        forceRecreate: true,
      });
      writer.writeFrame(Buffer.alloc(width * height * 4, 0));
      writer.close();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `[Meeting] Could not clear meeting graphics FrameBus (${reason}): ${message}`,
    );
  }
}

/**
 * Where a stored media asset is on the program, if anywhere: the bridge's own
 * content video layer, or the page media layer of the running helper (a
 * presentation; a screen share keeps a stale `asset_id` and does not count).
 * The helper is read best effort: without an answer the asset counts as off
 * air, so a stuck helper never blocks a delete.
 */
async function findOnAirMediaUse(
  assetId: string,
): Promise<"video" | "presentation" | null> {
  if (meetingContentSourceState.snapshot().video?.asset_id === assetId) {
    return "video";
  }
  const client = meetingHelperManager.getClient();
  if (!client || !meetingHelperManager.isRunning()) {
    return null;
  }
  let engineState: MeetingStatusT["engine"];
  try {
    engineState = await client.getState();
  } catch {
    return null;
  }
  const mediaLayer = engineState?.program?.media_layer;
  if (
    mediaLayer?.enabled === true &&
    mediaLayer.source !== "screen" &&
    mediaLayer.asset_id === assetId
  ) {
    return "presentation";
  }
  return null;
}

/**
 * Check whether a command is a meeting command.
 */
export function isMeetingCommand(command: string): boolean {
  return command.startsWith("meeting_");
}

/**
 * Handle a meeting_* relay command by delegating to the engine manager
 * or the native meeting-helper JSON-RPC API.
 *
 * @param command Allowlisted meeting command name.
 * @param payload Untrusted payload, validated per command.
 * @returns Command execution result.
 */
export async function handleMeetingCommand(
  command: string,
  payload?: Record<string, unknown>,
): Promise<MeetingCommandResultT> {
  switch (command) {
    case "meeting_get_state": {
      parseRelayPayload(
        EmptyPayloadSchema,
        payload ?? {},
        "Invalid payload for meeting_get_state",
      );
      return {
        success: true,
        data: await meetingHelperManager.getFullStatus(),
      };
    }

    case "meeting_engine_start": {
      const options = parseRelayPayload(
        MeetingEngineStartSchema,
        payload ?? {},
        "Invalid payload for meeting_engine_start",
      );
      const requestedFormat = resolveMeetingProgramFormat(options);
      const capabilities = getMeetingCapabilities();
      if (
        isPortraitGeometry(requestedFormat) &&
        !capabilities.program_portrait
      ) {
        return {
          success: false,
          error: "A portrait meeting program is not supported on this platform.",
          errorCode: MEETING_PROGRAM_PORTRAIT_UNSUPPORTED_CODE,
        };
      }
      if (
        !isSupportedProgramFormat(requestedFormat, capabilities.program_formats)
      ) {
        // Outside capabilities.meeting.program_formats: refused like the
        // portrait gate, before anything is touched and whether or not an
        // engine runs.
        return {
          success: false,
          error: `The meeting program format ${describeProgramFormat(requestedFormat)} is not supported by this bridge.`,
          errorCode: MEETING_PROGRAM_FORMAT_UNSUPPORTED_CODE,
        };
      }
      if (meetingHelperManager.isRunning()) {
        const runningFormat = meetingHelperManager.getProgramFormat();
        if (runningFormat && !isSameProgramFormat(runningFormat, requestedFormat)) {
          // Canvas size and frame rate are fixed for the lifetime of the
          // helper process.
          // Never restart from here: a stop finalizes a running recording and
          // drops camera and virtual camera, so that decision stays with the
          // web app (explicit meeting_engine_stop + meeting_engine_start).
          const recording = await meetingHelperManager
            .getClient()
            ?.recordingStatus()
            .catch(() => null);
          return {
            success: false,
            error: isRecordingActive(recording)
              ? "The meeting engine is recording; stop the recording before changing the program format."
              : describeProgramFormatConflict(runningFormat, requestedFormat),
            errorCode: MEETING_ENGINE_RESTART_REQUIRED_CODE,
            data: meetingHelperManager.getStatus(),
          };
        }
        // Idempotent re-start (e.g. a second webapp client's autostart while
        // the engine is live): do NOT clear the graphics FrameBus - the
        // force-recreate would yank the regions out from under the running
        // helper and every renderer, killing on-air graphics.
        return { success: true, data: meetingHelperManager.getStatus() };
      }
      // A start issued now would only join the start that is already in
      // flight (another client's autostart, a crash-recovery restart). With
      // another format that is a refusal, and it is decided here, before
      // the first mutation: the FrameBus regions, the renderer attachments
      // and the plane state below belong to the start in flight. The answer
      // still waits for that start, as the join did - "restart required"
      // tells the web app that the engine is up.
      const pendingStart = meetingHelperManager.getPendingStart();
      if (
        pendingStart &&
        !isSameProgramFormat(pendingStart.format, requestedFormat)
      ) {
        const pendingStatus = await pendingStart.settled;
        if (pendingStatus.state !== "running") {
          return {
            success: false,
            error: pendingStatus.lastError || "Meeting engine failed to start",
            data: pendingStatus,
          };
        }
        return {
          success: false,
          error: describeProgramFormatConflict(
            pendingStatus.program_format ?? pendingStart.format,
            requestedFormat,
          ),
          errorCode: MEETING_ENGINE_RESTART_REQUIRED_CODE,
          data: pendingStatus,
        };
      }
      // From the isRunning() check down to the start() call this path has no
      // await, and the manager claims the start synchronously inside start():
      // no other start can slip in between the decision and the claim and
      // turn this one into a join of another format after the fact.
      clearMeetingGraphicsFrameBus(options, "engine_start");
      // The clear force-recreated the bus regions. Any already-running
      // renderer still maps the unlinked old regions - without an explicit
      // re-attach every graphics frame it writes from now on is invisible to
      // the fresh helper (observed live: presets gone after the 2nd engine
      // start in one bridge run).
      meetingBackGraphicsManager.invalidateRendererFrameBusAttachment();
      meetingFrontGraphicsManager.invalidateRendererFrameBusAttachment();
      // Reset through the queue so an in-flight configure cannot overwrite
      // the reset with its stale key afterwards.
      graphicsOutputsQueue = graphicsOutputsQueue
        .then(() => {
          lastConfiguredGraphicsOutputsKey = null;
        })
        .catch(() => {});
      requestedGraphicsPlaneSize = null;
      const status = await meetingHelperManager.start(options);
      if (status.state !== "running") {
        return {
          success: false,
          error: status.lastError || "Meeting engine failed to start",
          data: status,
        };
      }
      if (
        status.program_format &&
        !isSameProgramFormat(status.program_format, requestedFormat)
      ) {
        // Guard only: the decision before the clear rules this out as long as
        // that path and MeetingHelperManager.start() stay free of awaits. If
        // it happens anyway, say so instead of reporting a start that did not
        // get its format.
        console.warn(
          `[meeting] engine start joined a start with another format after the graphics FrameBus was cleared (running ${describeProgramFormat(status.program_format)}, requested ${describeProgramFormat(requestedFormat)})`,
        );
        return {
          success: false,
          error: describeProgramFormatConflict(
            status.program_format,
            requestedFormat,
          ),
          errorCode: MEETING_ENGINE_RESTART_REQUIRED_CODE,
          data: status,
        };
      }
      // Pre-warm the graphics renderers in the background: the Electron
      // processes take seconds to spawn, and doing it now means toggling a
      // background later only costs a layer send instead of a cold start.
      // The planes are pre-warmed at the program format, which is what any
      // later configure call resolves to while the engine runs, so that call
      // is a cache hit (resolveMeetingGraphicsPrewarmFormat).
      // Auto-arm the virtual camera with the engine so "Broadify Camera"
      // exists in Teams/Zoom without the live-test click. Fire-and-forget:
      // failures surface as meeting error events with the stable vcam codes
      // (W1) instead of failing the engine start.
      autoArmVirtualCamera();
      const prewarmPlane = resolveMeetingGraphicsPrewarmFormat(requestedFormat);
      configureMeetingGraphicsOutputs(
        prewarmPlane.width,
        prewarmPlane.height,
        prewarmPlane.fps,
      ).completion.catch((error: unknown) => {
        console.warn(
          `[meeting] graphics renderer pre-warm failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      return { success: true, data: status };
    }

    case "meeting_engine_stop": {
      const { refuse_if_recording: refuseIfRecording } = parseRelayPayload(
        MeetingEngineStopSchema,
        payload ?? {},
        "Invalid payload for meeting_engine_stop",
      );
      if (refuseIfRecording) {
        const refusal = await refuseEngineStopWhileRecording();
        if (refusal) {
          return refusal;
        }
      }
      return { success: true, data: await meetingHelperManager.stop() };
    }

    case "meeting_camera_list": {
      return runMeetingRpc(async () =>
        withStoredCameraRotations(await listCamerasWithPermissionGate()),
      );
    }

    case "meeting_camera_rotation_set": {
      const { stable_key, rotation } = parseRelayPayload(
        MeetingCameraRotationSetSchema,
        payload ?? {},
        "Invalid payload for meeting_camera_rotation_set",
      );
      if (getMeetingCapabilities().camera_rotation !== true) {
        return {
          success: false,
          error: "Camera rotation is not supported by this bridge on this platform.",
          errorCode: MEETING_CAMERA_ROTATION_UNSUPPORTED_CODE,
        };
      }
      // Stored first: the bridge replays it into every helper it starts, so
      // it also holds without a running engine and after a crash restart.
      await getMeetingCameraRotationStore().set(stable_key, rotation);
      const client = meetingHelperManager.getClient();
      if (!client || !meetingHelperManager.isRunning()) {
        const pending: MeetingCameraRotationSetResultT = {
          stable_key,
          rotation,
          applied: false,
          reopened: false,
        };
        return { success: true, data: pending };
      }
      const result = await runMeetingRpc(() =>
        client.cameraRotationSet({ stable_key, rotation }),
      );
      // Also on an error: the helper takes the rotation before it reopens
      // the camera, so a failed reopen (`camera_reopen_failed`) leaves the
      // rotation applied and the camera possibly off; every client reads it.
      meetingHelperManager.requestStatusPublish("camera_rotation_set");
      if (!result.success) {
        return result;
      }
      const applied: MeetingCameraRotationSetResultT = {
        stable_key,
        rotation,
        applied: true,
        reopened: (result.data as Record<string, unknown> | undefined)?.reopened === true,
      };
      return { success: true, data: applied };
    }

    case "meeting_camera_select": {
      const options = parseRelayPayload(
        MeetingCameraSelectionSchema,
        payload ?? {},
        "Invalid payload for meeting_camera_select",
      );
      const asked = meetingHelperManager.nextCameraCallOrder();
      const result = await runMeetingRpc(() =>
        requireClient().cameraSelect(options),
      );
      if (result.success) {
        meetingHelperManager.noteCameraCall(
          "cameraSelect",
          withAnsweredStableKey(options, result.data),
          asked,
        );
        meetingHelperManager.requestStatusPublish("camera_select");
      }
      return result;
    }

    case "meeting_camera_start": {
      const options = parseRelayPayload(
        MeetingCameraSelectionSchema,
        payload ?? {},
        "Invalid payload for meeting_camera_start",
      );
      const asked = meetingHelperManager.nextCameraCallOrder();
      const result = await runMeetingRpc(() =>
        requireClient().cameraStart(options),
      );
      if (result.success) {
        meetingHelperManager.noteCameraCall(
          "cameraStart",
          withAnsweredStableKey(options, result.data),
          asked,
        );
        meetingHelperManager.requestStatusPublish("camera_start");
      }
      return result;
    }

    case "meeting_camera_stop": {
      const asked = meetingHelperManager.nextCameraCallOrder();
      const result = await runMeetingRpc(() => requireClient().cameraStop());
      if (result.success) {
        meetingHelperManager.noteCameraStopped(asked);
        meetingHelperManager.requestStatusPublish("camera_stop");
      }
      return result;
    }

    // Each camera command takes its place in the order the commands were
    // asked for (nextCameraCallOrder) right before its call is handed to the
    // helper client, and records with it: a start answers after a cut that
    // was made while its camera opened, and the record that is replayed
    // after a helper restart follows the order asked for, as the helper does.
    //
    // The three multi-camera commands name a camera by its stable key, with
    // the list index travelling along (capability `camera_keys`); the payload
    // goes to the helper as it was sent, and the helper goes by the key. The
    // call recorded for the replay after a helper restart names the device
    // also when the caller sent the index alone (meeting-camera-keys.ts).
    case "meeting_camera_open_set": {
      const options = parseRelayPayload(
        MeetingCameraOpenSetSchema,
        payload ?? {},
        "Invalid payload for meeting_camera_open_set",
      );
      const asked = meetingHelperManager.nextCameraCallOrder();
      const result = await runMeetingRpc(() =>
        requireClient().cameraOpenSet(options),
      );
      if (result.success) {
        meetingHelperManager.noteCameraCall(
          "cameraOpenSet",
          withAnsweredSetStableKeys(options, result.data),
          asked,
        );
        // Recording the set drops the older program choices. Where the
        // helper keeps the program on the camera on air, that camera is the
        // program choice of the set: the helper read it when the set stood,
        // after every cut that reached it beside the set. It is recorded
        // by the place of the set, not as a call asked now: what the helper
        // runs after the set stays the newer choice (a cut to a camera of
        // the set that waited in the client until the set stood, a start or
        // select asked while it opened). It replaces a cut that was
        // answered before the set, and the record drops it when the set
        // itself was dropped (noteCameraSetProgram).
        const program = programSelectAfterSet(result.data);
        if (program) {
          meetingHelperManager.noteCameraSetProgram(program, asked);
        }
        meetingHelperManager.requestStatusPublish("camera_open_set");
      }
      return result;
    }

    case "meeting_camera_program_select": {
      const options = parseRelayPayload(
        MeetingCameraProgramSelectSchema,
        payload ?? {},
        "Invalid payload for meeting_camera_program_select",
      );
      const asked = meetingHelperManager.nextCameraCallOrder();
      const result = await runMeetingRpc(() =>
        requireClient().cameraProgramSelect(options),
      );
      if (result.success) {
        meetingHelperManager.noteCameraCall(
          "cameraProgramSelect",
          withAnsweredStableKey(options, result.data),
          asked,
        );
        meetingHelperManager.requestStatusPublish("camera_program_select");
      }
      return result;
    }

    case "meeting_camera_pip_set": {
      const options = parseRelayPayload(
        MeetingCameraPipSetSchema,
        payload ?? {},
        "Invalid payload for meeting_camera_pip_set",
      );
      const asked = meetingHelperManager.nextCameraCallOrder();
      const result = await runMeetingRpc(() =>
        requireClient().cameraPipSet(options),
      );
      if (result.success) {
        meetingHelperManager.noteCameraCall(
          "cameraPipSet",
          withAnsweredStableKey(options, result.data, "pip_stable_key"),
          asked,
        );
        meetingHelperManager.requestStatusPublish("camera_pip_set");
      }
      return result;
    }

    case "meeting_camera_audio_levels": {
      return runMeetingRpc(() => requireClient().cameraAudioLevels());
    }

    case "meeting_camera_auto_director": {
      const options = parseRelayPayload(
        MeetingPassthroughSchema,
        payload ?? {},
        "Invalid payload for meeting_camera_auto_director",
      );
      const asked = meetingHelperManager.nextCameraCallOrder();
      const result = await runMeetingRpc(() =>
        requireClient().cameraAutoDirector(options),
      );
      if (result.success) {
        meetingHelperManager.noteCameraCall("cameraAutoDirector", options, asked);
      }
      return result;
    }

    case "meeting_screen_list": {
      return runMeetingRpc(() => requireClient().screenList());
    }

    case "meeting_screen_start": {
      const options = parseRelayPayload(
        MeetingScreenStartSchema,
        payload ?? {},
        "Invalid payload for meeting_screen_start",
      );
      const result = await runMeetingRpc(() =>
        requireClient().screenStart(options),
      );
      if (result.success) {
        meetingHelperManager.requestStatusPublish("screen_start");
      }
      return result;
    }

    case "meeting_screen_stop": {
      const result = await runMeetingRpc(() => requireClient().screenStop());
      if (result.success) {
        meetingHelperManager.requestStatusPublish("screen_stop");
      }
      return result;
    }

    case "meeting_screen_pick": {
      const options = parseRelayPayload(
        MeetingScreenPickSchema,
        payload ?? {},
        "Invalid payload for meeting_screen_pick",
      );
      const result = await runMeetingRpc(() =>
        requireClient().screenPick(options),
      );
      if (result.success) {
        meetingHelperManager.requestStatusPublish("screen_pick");
      }
      return result;
    }

    case "meeting_recording_microphones": {
      return runMeetingRpc(() => requireClient().recordingMicrophones());
    }

    case "meeting_recording_pick_path": {
      // Bridge-local: the file is written on this machine by the helper, so the
      // save location is chosen here via the native macOS panel, not in the
      // browser. Returns { cancelled: true } when the user dismisses the panel.
      // The path gets the extension of the codec's container (default h264);
      // a codec the start would refuse is refused here, before the panel opens.
      const options = parseRelayPayload(
        MeetingRecordingPickPathSchema,
        payload ?? {},
        "Invalid payload for meeting_recording_pick_path",
      );
      const gate = await gateRequestedRecordingCodec(options.codec);
      if (gate.refusal) {
        return gate.refusal;
      }
      const filePath = await pickRecordingSavePath(
        options.default_name ?? "meeting.mp4",
        options.locale ?? "de",
        meetingRecordingContainer(gate.codec),
      );
      if (filePath === null) {
        return { success: true, data: { cancelled: true } };
      }
      return { success: true, data: { cancelled: false, file_path: filePath } };
    }

    case "meeting_recording_start": {
      const options = parseRelayPayload(
        MeetingRecordingStartSchema,
        payload ?? {},
        "Invalid payload for meeting_recording_start",
      );
      const gate = await gateRequestedRecordingCodec(options.codec);
      if (gate.refusal) {
        return gate.refusal;
      }
      const client = requireClient();
      const result = await runMeetingRpc(() => client.recordingStart(options));
      if (result.success) {
        // The status publisher is the single writer of the deck's REC mirror
        // and of the pushed meeting_status snapshot (audit SD-04/WP-2.4).
        meetingHelperManager.notifyRecordingChanged();
      }
      return finishRecordingStart(client, result);
    }

    case "meeting_recording_stop": {
      const result = await runMeetingRpc(() => requireClient().recordingStop());
      if (result.success) {
        meetingHelperManager.notifyRecordingChanged();
      }
      return result;
    }

    case "meeting_recording_toggle": {
      // One-key start/stop (Stream Deck). Unlike meeting_recording_start there
      // is no save dialog: the file goes to the shared default recordings
      // folder (~/Movies/Broadify or ~/Videos/Broadify) with a timestamped
      // Broadify-Meeting-<stamp>.<ext> name - the same place the save-panel
      // fallback and PGM recordings use. The payload (microphone, codec)
      // belongs to a start and is read only then: whatever a key binding
      // carries, it can always stop a running recording. The web app stamps
      // the configured codec into the key's binding; a binding without one
      // (older web app, or h264 configured) records h264.
      const client = requireClient();
      const status = await runMeetingRpc(() => client.recordingStatus());
      const active = isRecordingActive(status.data);
      if (active) {
        const stopped = await runMeetingRpc(() => client.recordingStop());
        if (stopped.success) {
          meetingHelperManager.notifyRecordingChanged();
        }
        return stopped;
      }
      const options = parseRelayPayload(
        MeetingRecordingToggleSchema,
        payload ?? {},
        "Invalid payload for meeting_recording_toggle",
      );
      const gate = await gateRequestedRecordingCodec(options.codec);
      if (gate.refusal) {
        return gate.refusal;
      }
      const filePath = buildDefaultRecordingPath("meeting", new Date(), {
        extension: meetingRecordingContainer(gate.codec),
      });
      const started = await runMeetingRpc(() =>
        client.recordingStart({
          file_path: filePath,
          mic_device_id: options.mic_device_id ?? "",
          ...(gate.codec ? { codec: gate.codec } : {}),
        }),
      );
      if (started.success) {
        meetingHelperManager.notifyRecordingChanged();
      }
      return finishRecordingStart(client, started);
    }

    case "meeting_recording_status": {
      return runMeetingRpc(() => requireClient().recordingStatus());
    }

    case "meeting_recording_upload_configure": {
      // The web app pushes the user's opt-in (and `false` when it is off or
      // the organisation lacks the mode). A hint only: the platform decides
      // at every upload begin. Works without a running engine.
      const { enabled } = parseRelayPayload(
        MeetingRecordingUploadConfigureSchema,
        payload ?? {},
        "Invalid payload for meeting_recording_upload_configure",
      );
      const result: MeetingRecordingUploadConfigureResultT = {
        upload: await configureRecordingUpload(enabled),
      };
      return { success: true, data: result };
    }

    // Cloud-fetch commands: HTTPS webapps cannot POST files to the local
    // bridge in every browser (Safari blocks active mixed content to
    // 127.0.0.1), so the webapp sends a cloud URL and the bridge downloads
    // the asset itself through the guarded downloader.
    case "meeting_background_image_fetch": {
      const { url } = parseRelayPayload(
        MeetingBackgroundImageFetchSchema,
        payload ?? {},
        "Invalid payload for meeting_background_image_fetch",
      );
      // Cached per URL path (query/signature stripped) with conditional
      // revalidation; see background-image-store.ts.
      const { path, cached } = await fetchBackgroundImage(url);
      return { success: true, data: { path, cached } };
    }

    case "meeting_media_fetch": {
      const { url, name } = parseRelayPayload(
        MeetingMediaFetchSchema,
        payload ?? {},
        "Invalid payload for meeting_media_fetch",
      );
      const { stream } = await openGuardedDownload(
        url,
        100 * 1024 * 1024,
        110_000,
      );
      const asset = await meetingMediaService.saveUpload(name, stream);
      return { success: true, data: asset };
    }

    case "meeting_media_list": {
      return { success: true, data: await meetingMediaService.listAssets() };
    }

    case "meeting_media_get": {
      const { asset_id } = parseRelayPayload(
        MeetingMediaGetSchema,
        payload ?? {},
        "Invalid payload for meeting_media_get",
      );
      return { success: true, data: await meetingMediaService.getAsset(asset_id) };
    }

    case "meeting_media_delete": {
      const { asset_id } = parseRelayPayload(
        MeetingMediaDeleteSchema,
        payload ?? {},
        "Invalid payload for meeting_media_delete",
      );
      // Refuse instead of taking content off air: the program changes only
      // through explicit content commands (meeting_content_video_set,
      // meeting_program_update), never as a side effect of a library edit.
      const onAir = await findOnAirMediaUse(asset_id);
      if (onAir) {
        return {
          success: false,
          error: `The ${onAir} is on the program. Take it off the program before deleting it.`,
          errorCode: MEETING_MEDIA_ASSET_ON_AIR_CODE,
        };
      }
      try {
        await meetingMediaService.deleteAsset(asset_id);
      } catch (error) {
        if (error instanceof MeetingMediaAssetNotFoundError) {
          return { success: false, error: error.message, errorCode: error.code };
        }
        throw error;
      }
      const deleted: MeetingMediaDeleteResultT = { asset_id, deleted: true };
      return { success: true, data: deleted };
    }

    case "meeting_media_rendering_status": {
      return {
        success: true,
        data: await meetingMediaService.renderingStatus(),
      };
    }

    // Bridge-internal content layers on the meeting BACK graphics plane.
    // The handler only accepts structured inputs (asset id / vetted URL);
    // the HTML is bridge-authored in meeting-content-layers.ts.
    case "meeting_content_video_set": {
      const data = parseRelayPayload(
        MeetingContentVideoSetSchema,
        payload ?? {},
        "Invalid payload for meeting_content_video_set",
      );
      if (data.asset_id === null) {
        await meetingBackGraphicsManager.removeLayer({
          layerId: MEETING_CONTENT_VIDEO_LAYER_ID,
        });
        meetingContentSourceState.clearVideo();
        meetingHelperManager.requestStatusPublish("content_video_set");
        return { success: true, data: { active: false } };
      }
      const asset = await meetingMediaService.getAsset(data.asset_id);
      const mime = videoMimeForFilename(asset.filename);
      if (asset.sourceFormat !== "video" || !mime) {
        return { success: false, error: "Asset is not a video file." };
      }
      if (asset.renderStatus !== "ready") {
        return { success: false, error: "Video asset is not ready yet." };
      }
      const { serverPort } = getBridgeContext();
      if (!serverPort) {
        return { success: false, error: "Bridge server port is unavailable." };
      }
      const videoUrl = `http://127.0.0.1:${serverPort}/meeting/media/assets/${asset.assetId}/video`;
      const videoStage = resolveMeetingContentStageSize();
      const videoLayout = resolveMeetingContentLayout(videoStage);
      const html = buildVideoLayerHtml(
        videoUrl,
        {
          mode: data.mode,
          x: data.x,
          y: data.y,
          width: data.width,
          height: data.height,
          rotation: data.rotation,
          rotationX: data.rotation_x,
          rotationY: data.rotation_y,
        },
        { muted: data.muted, loop: data.loop },
        videoStage,
      );
      await meetingBackGraphicsManager.sendInternalLayer({
        layerId: MEETING_CONTENT_VIDEO_LAYER_ID,
        category: "slides",
        html,
        zIndex: 10,
        ...(videoLayout ? { layout: videoLayout } : {}),
      });
      meetingContentSourceState.setVideo({
        ...data,
        asset_id: data.asset_id,
      });
      meetingHelperManager.requestStatusPublish("content_video_set");
      return { success: true, data: { active: true, assetId: asset.assetId } };
    }

    case "meeting_browser_source_set": {
      const data = parseRelayPayload(
        MeetingBrowserSourceSetSchema,
        payload ?? {},
        "Invalid payload for meeting_browser_source_set",
      );
      if (data.url === null) {
        await meetingBackGraphicsManager.removeLayer({
          layerId: MEETING_BROWSER_SOURCE_LAYER_ID,
        });
        meetingContentSourceState.clearBrowser();
        meetingHelperManager.requestStatusPublish("browser_source_set");
        return { success: true, data: { active: false } };
      }
      let validatedUrl: string;
      try {
        validatedUrl = validateBrowserSourceUrl(data.url);
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      // Browser-source URLs must never be interpolated into logs or errors.
      const browserStage = resolveMeetingContentStageSize();
      const browserLayout = resolveMeetingContentLayout(browserStage);
      const html = buildBrowserSourceLayerHtml(
        validatedUrl,
        {
          mode: data.mode,
          x: data.x,
          y: data.y,
          width: data.width,
          height: data.height,
          rotation: data.rotation,
          rotationX: data.rotation_x,
          rotationY: data.rotation_y,
        },
        browserStage,
      );
      await meetingBackGraphicsManager.sendInternalLayer({
        layerId: MEETING_BROWSER_SOURCE_LAYER_ID,
        category: "slides",
        html,
        zIndex: 11,
        ...(browserLayout ? { layout: browserLayout } : {}),
      });
      meetingContentSourceState.setBrowser(validatedUrl, data);
      meetingHelperManager.requestStatusPublish("browser_source_set");
      return { success: true, data: { active: true, url: validatedUrl } };
    }

    case "meeting_call_control": {
      const { platform, action } = parseRelayPayload(
        MeetingCallControlSchema,
        payload ?? {},
        "Invalid payload for meeting_call_control",
      );
      try {
        // Independent of the meeting engine: controls the external client.
        return { success: true, data: await executeMeetingCallControl(platform, action) };
      } catch (error: unknown) {
        if (error instanceof MeetingCallControlError) {
          return { success: false, error: error.message, errorCode: error.code };
        }
        throw error;
      }
    }

    case "meeting_keyer_get": {
      return { success: true, data: await requireClient().keyerGet() };
    }

    case "meeting_keyer_configure": {
      const patch = parseRelayPayload(
        MeetingKeyerConfigureSchema,
        payload ?? {},
        "Invalid payload for meeting_keyer_configure",
      );
      const refusal = gateKeyerEnable(patch);
      if (refusal) {
        return refusal;
      }
      const data = await requireClient().keyerConfigure(patch);
      meetingHelperManager.noteKeyerConfigured(patch);
      meetingHelperManager.requestStatusPublish("keyer_configure");
      return { success: true, data };
    }

    case "meeting_keyer_reset": {
      const data = await requireClient().keyerReset();
      meetingHelperManager.requestStatusPublish("keyer_reset");
      return { success: true, data };
    }

    case "meeting_program_get": {
      const { section } = parseRelayPayload(
        MeetingProgramUpdateSchema.pick({ section: true }),
        payload ?? {},
        "Invalid payload for meeting_program_get",
      );
      return { success: true, data: await requireClient().programGet(section) };
    }

    case "meeting_program_update": {
      const { section, values } = parseRelayPayload(
        MeetingProgramUpdateSchema,
        payload ?? {},
        "Invalid payload for meeting_program_update",
      );
      const data = await requireClient().programUpdate(section, values);
      meetingHelperManager.requestStatusPublish("program_update");
      return { success: true, data };
    }

    case "meeting_output_configure": {
      const { target, action, settings } = parseRelayPayload(
        MeetingOutputConfigureSchema,
        payload ?? {},
        "Invalid payload for meeting_output_configure",
      );
      const client = requireClient();
      if (target === "framebus") {
        if (action === "start") {
          return { success: true, data: await client.framebusStart() };
        }
        if (action === "stop") {
          return { success: true, data: await client.framebusStop() };
        }
        return {
          success: true,
          data: await client.framebusConfigure(settings ?? {}),
        };
      }
      if (action === "start") {
        // The only meeting RPC that previously bypassed runMeetingRpc: raw
        // COM HRESULT strings reached the UI as unhandled command errors.
        const result = await runMeetingRpc(() => client.virtualCameraStart());
        if (!result.success && result.error) {
          const mapped = mapVcamStartError(result.error);
          return { ...result, error: mapped.error, errorCode: mapped.errorCode };
        }
        if (result.success) {
          meetingHelperManager.noteVirtualCameraStarted();
          meetingHelperManager.requestStatusPublish("vcam_start");
        }
        return result;
      }
      if (action === "stop") {
        const result = await runMeetingRpc(() => client.virtualCameraStop());
        if (result.success) {
          meetingHelperManager.noteVirtualCameraStopped();
          meetingHelperManager.requestStatusPublish("vcam_stop");
        }
        return result;
      }
      return runMeetingRpc(() => client.virtualCameraConfigure(settings ?? {}));
    }

    case "meeting_graphics_configure_outputs": {
      const {
        width: requestedWidth = 1280,
        height: requestedHeight = 720,
        fps: requestedFps = 30,
      } = parseRelayPayload(
        MeetingGraphicsConfigureOutputsSchema,
        payload ?? {},
        "Invalid payload for meeting_graphics_configure_outputs",
      );
      // The response reports the format that was actually configured: the
      // running engine's, whatever a (possibly stale) client asked for.
      const { width, height, fps } = resolveMeetingGraphicsPlaneFormat(
        { width: requestedWidth, height: requestedHeight, fps: requestedFps },
        meetingHelperManager.getProgramFormat(),
      );
      const outputsConfiguration = configureMeetingGraphicsOutputs(width, height, fps);
      if (outputsConfiguration.alreadySatisfiedOrPending) {
        // The pre-warm (or an earlier identical call) is already doing the
        // work; report success now instead of risking the relay timeout
        // behind a renderer cold start. Failures surface in the bridge log.
        outputsConfiguration.completion.catch((error: unknown) => {
          console.warn(
            `[meeting] graphics outputs configuration failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      } else {
        await outputsConfiguration.completion;
      }
      return {
        success: true,
        data: {
          framebusName: MEETING_GRAPHICS_FRONT_FRAMEBUS_NAME,
          framebusNames: {
            back: MEETING_GRAPHICS_BACK_FRAMEBUS_NAME,
            front: MEETING_GRAPHICS_FRONT_FRAMEBUS_NAME,
          },
          width,
          height,
          fps,
        },
      };
    }

    // --- WebRTC program stream (composited camera picture for the web app's floating viewer) ---
    case "meeting_program_status": {
      parseRelayPayload(EmptyPayloadSchema, payload ?? {}, "Invalid payload for meeting_program_status");
      return { success: true, data: await meetingProgramStream.status() };
    }
    case "meeting_program_sessions": {
      parseRelayPayload(EmptyPayloadSchema, payload ?? {}, "Invalid payload for meeting_program_sessions");
      return { success: true, data: meetingProgramStream.getSessions() };
    }
    case "meeting_program_offer": {
      const offer = parseRelayPayload(MeetingProgramOfferSchema, payload ?? {}, "Invalid payload for meeting_program_offer");
      return runProgramStream(async () => {
        const answer = await meetingProgramStream.offer(offer);
        return {
          session_id: offer.session_id,
          sdp: answer.sdp,
          expires_at: Date.now() + 2 * 60 * 60 * 1000,
          max_viewers: answer.max_viewers,
          active_viewers: answer.active_viewers,
          stream: { codec: "h264", audio: false },
        };
      });
    }
    case "meeting_program_close": {
      const close = parseRelayPayload(PgmWebrtcCloseSchema, payload ?? {}, "Invalid payload for meeting_program_close");
      return runProgramStream(async () => {
        await meetingProgramStream.close(close);
        return { closed: true };
      });
    }

    default:
      return {
        success: false,
        error: `Unknown meeting command: ${command}`,
      };
  }
}

async function runProgramStream(operation: () => Promise<unknown>): Promise<MeetingCommandResultT> {
  try {
    return { success: true, data: await operation() };
  } catch (error: unknown) {
    if (error instanceof MeetingProgramStreamError) {
      return { success: false, error: error.message, errorCode: error.code };
    }
    throw error;
  }
}
