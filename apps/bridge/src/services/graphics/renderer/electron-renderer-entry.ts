import { app, BrowserWindow, protocol, type WebContents } from "electron";
import net from "node:net";
import pino from "pino";
import {
  loadFrameBusModule,
  resolveFrameBusNativeCandidates,
  type FrameBusModuleT,
  type FrameBusWriterT,
} from "../framebus/framebus-client.js";
import { buildSingleWindowDocument } from "./electron-renderer-dom-runtime.js";
import { isRendererRequestAllowed } from "./page-security.js";
import { RendererConfigureSchema } from "./renderer-config-schema.js";
import {
  appendIpcBuffer,
  decodeNextIpcPacket,
  encodeIpcPacket,
  type IpcBufferT,
  isIpcBufferWithinLimit,
} from "./renderer-ipc-framing.js";
import { AsyncSerialQueue } from "./async-serial-queue.js";
import {
  FRAMEBUS_HEARTBEAT_INTERVAL_MS,
  shouldRepublishHeartbeatFrame,
} from "./framebus-heartbeat.js";
import { shouldSkipIdenticalPaint } from "./paint-dedup.js";
import {
  bgraToRgba,
  downsampleRgbaBox,
  resampleRgbaBilinear,
} from "./graphics-pixel-utils.js";
import { frameBusWriterMatchesTarget } from "./framebus-writer-match.js";
import {
  selectFrameBusSeedFrame,
  shouldSeedFreshWriter,
} from "./framebus-seed-frame.js";
import {
  buildPerfLogFields,
  resolvePerfLogging,
  type PerfResizePathT,
} from "./perf-logging.js";
import {
  buildIdleFrameBuffer,
  resolveIdleFrameColor,
  type IdleFrameColorT,
} from "./idle-frame.js";

const logger = pino({
  level: process.env.NODE_ENV === "production" ? "info" : "debug",
  base: { component: "graphics-renderer" },
});

const FRAMEBUS_HEADER_SIZE = 128;
const DEBUG_GRAPHICS = process.env.BRIDGE_GRAPHICS_DEBUG === "1";
const LOG_PERF = process.env.BRIDGE_LOG_PERF === "1" || DEBUG_GRAPHICS;
/** How long to wait for a paint before capturing as a safety net. */
const STUDIO_CAPTURE_FALLBACK_MS = 300;
const FRAMEBUS_READY_RETRY_ATTEMPTS = 30;
const FRAMEBUS_READY_RETRY_DELAY_MS = 100;
const RENDERER_WINDOW_FAILURE_WINDOW_MS = 60_000;
const RENDERER_WINDOW_UNRESPONSIVE_RECOVERY_MS = 5_000;
const disableGpu = process.env.BRIDGE_GRAPHICS_DISABLE_GPU === "1";
let frameBusName = process.env.BRIDGE_FRAMEBUS_NAME || "";
let frameBusSlotCount = 0;
let frameBusPixelFormat = Number(
  process.env.BRIDGE_FRAME_PIXEL_FORMAT ||
    process.env.BRIDGE_FRAMEBUS_PIXEL_FORMAT ||
    1,
);
const MEETING_GRAPHICS_FRAMEBUS_NAMES = new Set([
  "bfy-meet-gfx-back",
  "bfy-meet-gfx-front",
]);

logger.info(
  {
    nodeEnv: process.env.NODE_ENV || "",
    cwd: process.cwd(),
    execPath: process.execPath,
    resourcesPath: process.resourcesPath || "",
    ipcPortSet: Boolean(process.env.BRIDGE_GRAPHICS_IPC_PORT),
    ipcTokenSet: Boolean(process.env.BRIDGE_GRAPHICS_IPC_TOKEN),
    electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE === "1",
  },
  "[GraphicsRenderer] Startup context",
);

app.commandLine.appendSwitch("force-device-scale-factor", "1");
// Offscreen pages have no user gestures: internal video/browser layers must
// be allowed to start playback on their own.
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
if (disableGpu) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch("disable-gpu");
  app.commandLine.appendSwitch("disable-gpu-compositing");
}

const assetMap = new Map<string, { filePath: string; mime: string }>();
let paintCount = 0;
let ipcSocket: net.Socket | null = null;
let canSend = true;
let ipcBuffer: IpcBufferT = Buffer.alloc(0);
const ipcToken = process.env.BRIDGE_GRAPHICS_IPC_TOKEN || "";
let isAppReady = false;
let isIpcConnected = false;
let readySent = false;
const inboundCommandQueue = new AsyncSerialQueue();
const debugEmptyLogged = new Set<string>();
const debugFrameBusLogged = new Set<string>();
let perfLastLogAt = Date.now();
let perfPaintCount = 0;
let perfSentCount = 0;
let perfDroppedCount = 0;
let perfLatencyTotalMs = 0;
let perfLatencyMaxMs = 0;
let perfLastResizePath: CaptureResizePathT = "native";
let firstFrameBusWriteLogged = false;
let backpressureStartAt: number | null = null;
let backpressureTotalMs = 0;
let rendererConfigReady = false;
let rendererConfig: {
  configId?: string;
  width: number;
  height: number;
  fps: number;
  pixelFormat: number;
  framebusName: string;
  framebusSlotCount: number;
  framebusSize: number;
  backgroundMode: string;
  clearColor?: { r: number; g: number; b: number; a: number };
} | null = null;
/** The bridge has layers on air, see `layersActive` of renderer_configure. */
let rendererLayersActive = false;
let rendererBackgroundMode = "transparent";
let rendererClearColor: { r: number; g: number; b: number; a: number } | null =
  null;

type RendererLayerBindingsT = {
  cssVariables?: Record<string, string>;
  textContent?: Record<string, string>;
  textTypes?: Record<string, string>;
  animationClass?: string;
};

type RendererLayerLayoutT = {
  x: number;
  y: number;
  scale: number;
  scaleX?: number;
  scaleY?: number;
  rotationX?: number;
  rotationY?: number;
  rotationZ?: number;
};

/**
 * Box of a layer before the layout transform, in plane pixels at render scale
 * 1. Absent for the 1920x1080 baseline.
 */
type RendererLayerCanvasT = {
  width: number;
  height: number;
};

type SingleLayerSnapshotT = {
  layerId: string;
  html: string;
  css: string;
  values: Record<string, unknown>;
  bindings?: RendererLayerBindingsT;
  layout: RendererLayerLayoutT;
  backgroundMode: string;
  zIndex?: number;
  canvas?: RendererLayerCanvasT;
};

let singleWindow: BrowserWindow | null = null;
let singleWindowReady: Promise<void> | null = null;
let singleWindowFormat: {
  width: number;
  height: number;
  fps: number;
  renderScale: number;
} | null = null;
let singleWindowRecoveryInFlight = false;
let singleWindowLastFailureAtMs = 0;
let singleWindowUnresponsiveTimer: ReturnType<typeof setTimeout> | null = null;
let supersampleClampFallback = false;
const singleLayerSnapshots = new Map<string, SingleLayerSnapshotT>();
let frameBusModule: FrameBusModuleT | null = null;
let frameBusWriter: FrameBusWriterT | null = null;
let frameBusInitAttempted = false;
let frameBusReadyRetryTimer: ReturnType<typeof setTimeout> | null = null;
let rendererConfigGeneration = 0;
// Writer heartbeat: retain the most recently written frame (one buffer) so a
// 1s timer can re-publish it while no paints happen. Without this the seq
// parks on static content and FrameBus readers cycle stale reopens forever.
let frameBusHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
let lastWrittenFrameBuffer: Buffer | null = null;
let lastWrittenFrameTimestampNs = 0n;
let lastWrittenFrameAtMs = 0;

/** Record a FrameBus write and keep the heartbeat running while frames flow. */
function noteFrameBusFrameWritten(buffer: Buffer, timestampNs: bigint): void {
  lastWrittenFrameBuffer = buffer;
  lastWrittenFrameTimestampNs = timestampNs;
  lastWrittenFrameAtMs = Date.now();
  startFrameBusHeartbeat();
}

function startFrameBusHeartbeat(): void {
  if (frameBusHeartbeatTimer) {
    return;
  }
  frameBusHeartbeatTimer = setInterval(() => {
    if (
      !shouldRepublishHeartbeatFrame(
        frameBusWriter !== null,
        lastWrittenFrameBuffer !== null,
        Date.now(),
        lastWrittenFrameAtMs,
      )
    ) {
      return;
    }
    try {
      // Re-publish with the ORIGINAL timestamp: consumers detect new frames
      // by timestamp, so this advances the FrameBus seq (keeping readers
      // attached) without triggering extra downstream renders.
      frameBusWriter?.writeFrame(
        lastWrittenFrameBuffer as Buffer,
        lastWrittenFrameTimestampNs,
      );
      lastWrittenFrameAtMs = Date.now();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn({ message }, "[GraphicsRenderer] FrameBus heartbeat write failed");
    }
  }, FRAMEBUS_HEARTBEAT_INTERVAL_MS);
  frameBusHeartbeatTimer.unref?.();
}

/** Stop the heartbeat and drop the retained frame (writer teardown/recreate). */
function stopFrameBusHeartbeat(): void {
  if (frameBusHeartbeatTimer) {
    clearInterval(frameBusHeartbeatTimer);
    frameBusHeartbeatTimer = null;
  }
  lastWrittenFrameBuffer = null;
  lastWrittenFrameTimestampNs = 0n;
  lastWrittenFrameAtMs = 0;
}

// Paint dedup state. Module-scoped on purpose: it used to live in the paint
// handler closure, so the direct write paths (idle frame, captured frame) left
// stale dedup state behind. The very paint that had to repair such a frame then
// looked like a duplicate and was dropped, and the heartbeat re-published the
// stale frame once per second for as long as the page stayed unchanged.
let lastPaintBuffer: Buffer | null = null;
let lastPaintBufferAtMs = 0;

/**
 * Forget the last painted frame.
 *
 * Every FrameBus write that does NOT come from the paint handler must call
 * this: it changes what readers see, so the next paint is meaningful even when
 * it is pixel-identical to the previously *painted* frame.
 */
function invalidatePaintDedup(): void {
  lastPaintBuffer = null;
  lastPaintBufferAtMs = 0;
}

const DEFAULT_SUPERSAMPLE_MAX_PIXELS = 1280 * 720;
const MEETING_SUPERSAMPLE_MAX_PIXELS = 1920 * 1080;
type CaptureResizePathT = PerfResizePathT;

function clampRenderScale(value: number): number {
  return Math.max(1, Math.min(3, Math.round(value)));
}

function resolveRenderScale(
  width: number,
  height: number,
  meetingBus: boolean,
  clampFallback: boolean,
): number {
  const configuredRaw = process.env.BRIDGE_GRAPHICS_SUPERSAMPLE;
  const configured = Number(configuredRaw);
  if (
    configuredRaw !== undefined &&
    configuredRaw.trim() !== "" &&
    Number.isFinite(configured)
  ) {
    return clampRenderScale(configured);
  }
  if (clampFallback) {
    return 1;
  }
  if (meetingBus && width * height <= MEETING_SUPERSAMPLE_MAX_PIXELS) {
    const meetingConfiguredRaw = process.env.BRIDGE_GRAPHICS_MEETING_SUPERSAMPLE;
    const meetingConfigured =
      meetingConfiguredRaw === undefined || meetingConfiguredRaw.trim() === ""
        ? 2
        : Number(meetingConfiguredRaw);
    if (!Number.isFinite(meetingConfigured) || meetingConfigured <= 1) {
      return 1;
    }
    return clampRenderScale(meetingConfigured);
  }
  return width * height <= DEFAULT_SUPERSAMPLE_MAX_PIXELS ? 2 : 1;
}

function normalizeCapturedRgbaFrame(
  rgbaBuffer: Buffer,
  sourceWidth: number,
  sourceHeight: number,
  targetWidth: number,
  targetHeight: number,
): Buffer {
  if (sourceWidth === targetWidth && sourceHeight === targetHeight) {
    return rgbaBuffer;
  }
  const scaleX = sourceWidth / targetWidth;
  const scaleY = sourceHeight / targetHeight;
  if (
    Number.isInteger(scaleX) &&
    Number.isInteger(scaleY) &&
    scaleX >= 1 &&
    scaleY >= 1
  ) {
    return downsampleRgbaBox(
      rgbaBuffer,
      sourceWidth,
      sourceHeight,
      targetWidth,
      targetHeight,
    );
  }
  // Non-integer capture sizes happen when Windows clamps the offscreen
  // window to the work area (e.g. 1920x1032 next to a 48px taskbar). The
  // integer box path used to throw here, so every graphics frame was
  // dropped and presets never appeared. Resample instead of failing.
  return resampleRgbaBilinear(
    rgbaBuffer,
    sourceWidth,
    sourceHeight,
    targetWidth,
    targetHeight,
  );
}

type CapturableImageT = {
  getSize: () => { width: number; height: number };
  isEmpty: () => boolean;
  toBitmap: () => Buffer;
  resize?: (options: {
    width: number;
    height: number;
    quality: "best";
  }) => CapturableImageT;
};

function captureImageToRgba(
  image: CapturableImageT,
  width: number,
  height: number,
): { buffer: Buffer; resizePath: CaptureResizePathT } | null {
  const imageSize = image.getSize();
  if (imageSize.width === width && imageSize.height === height) {
    const buffer = bgraToRgba(image.toBitmap());
    return buffer.length === width * height * 4
      ? { buffer, resizePath: "native" }
      : null;
  }

  let fallbackImage = image;
  let fallbackImageSize = imageSize;
  if (typeof image.resize === "function") {
    const resized = image.resize({ width, height, quality: "best" });
    const resizedSize = resized.getSize();
    if (resizedSize.width === width && resizedSize.height === height) {
      const buffer = bgraToRgba(resized.toBitmap());
      return buffer.length === width * height * 4
        ? { buffer, resizePath: "native" }
        : null;
    }
    fallbackImage = resized;
    fallbackImageSize = resizedSize;
  }

  const sourceBuffer = bgraToRgba(fallbackImage.toBitmap());
  if (
    sourceBuffer.length !==
    fallbackImageSize.width * fallbackImageSize.height * 4
  ) {
    return null;
  }
  try {
    const buffer = normalizeCapturedRgbaFrame(
      sourceBuffer,
      fallbackImageSize.width,
      fallbackImageSize.height,
      width,
      height,
    );
    return buffer.length === width * height * 4
      ? { buffer, resizePath: "js" }
      : null;
  } catch {
    return null;
  }
}

function logPerfIfNeeded(): void {
  const decision = resolvePerfLogging(LOG_PERF, isMeetingGraphicsBus());
  if (!decision.enabled) {
    return;
  }
  const now = Date.now();
  const intervalMs = now - perfLastLogAt;
  if (intervalMs < decision.intervalMs) {
    return;
  }
  const paintPerSec = Math.round((perfPaintCount * 1000) / intervalMs);
  const sentPerSec = Math.round((perfSentCount * 1000) / intervalMs);
  const droppedPerSec = Math.round((perfDroppedCount * 1000) / intervalMs);
  const latencyAvg =
    perfSentCount > 0 ? Math.round(perfLatencyTotalMs / perfSentCount) : 0;
  const backpressureActiveMs =
    backpressureStartAt !== null ? now - backpressureStartAt : 0;
  logger.info(
    {
      paintPerSec,
      sentPerSec,
      droppedPerSec,
      latencyMsAvg: latencyAvg,
      latencyMsMax: Math.round(perfLatencyMaxMs),
      backpressureMs: backpressureTotalMs + backpressureActiveMs,
      ipcConnected: isIpcConnected,
      ...buildPerfLogFields({
        renderScale: singleWindowFormat?.renderScale ?? 1,
        resizePath: perfLastResizePath,
      }),
    },
    "[GraphicsRenderer] Perf",
  );
  perfLastLogAt = now;
  perfPaintCount = 0;
  perfSentCount = 0;
  perfDroppedCount = 0;
  perfLatencyTotalMs = 0;
  perfLatencyMaxMs = 0;
  backpressureTotalMs = 0;
}

// Register a custom asset:// protocol for local graphics assets.
protocol.registerSchemesAsPrivileged([
  {
    scheme: "asset",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
    },
  },
]);

/**
 * Send an IPC message to the bridge process.
 *
 * Includes a token for authentication and enforces payload limits.
 */
function sendIpcMessage(
  message: { type: string; [key: string]: unknown },
  buffer?: Buffer,
): void {
  if (!ipcSocket || !canSend) {
    if (message.type === "frame" && canSend === false) {
      perfDroppedCount += 1;
      logPerfIfNeeded();
    }
    return;
  }

  const payload = {
    ...message,
    token: ipcToken || undefined,
    bufferLength: buffer ? buffer.length : 0,
  };
  let packet: Buffer;
  try {
    packet = encodeIpcPacket(payload, buffer);
  } catch (error) {
    const messageText = error instanceof Error ? error.message : String(error);
    if (messageText === "ipc_header_exceeds_limit") {
      logger.warn("[GraphicsRenderer] IPC header exceeds limit");
      return;
    }
    if (messageText === "ipc_payload_exceeds_limit") {
      logger.warn("[GraphicsRenderer] IPC payload exceeds limit");
      return;
    }
    logger.warn(
      { message: messageText },
      "[GraphicsRenderer] IPC encode failed",
    );
    return;
  }

  const ok = ipcSocket.write(packet);
  if (!ok) {
    canSend = false;
    if (backpressureStartAt === null) {
      backpressureStartAt = Date.now();
    }
  }
  if (message.type === "frame") {
    perfSentCount += 1;
    logPerfIfNeeded();
  }
}

function maybeSendReady(): void {
  if (readySent || !isAppReady || !isIpcConnected || !rendererConfigReady) {
    return;
  }
  readySent = true;
  sendIpcMessage({
    type: "ready",
    configId: rendererConfig?.configId,
    width: rendererConfig?.width,
    height: rendererConfig?.height,
    fps: rendererConfig?.fps,
    pixelFormat: rendererConfig?.pixelFormat,
    framebusName: frameBusWriter?.name ?? rendererConfig?.framebusName,
    framebusSize: frameBusWriter?.size,
    framebusSlotCount:
      typeof frameBusWriter?.header?.slotCount === "number"
        ? frameBusWriter.header.slotCount
        : rendererConfig?.framebusSlotCount,
    rendererConfigGeneration,
  });
}

function clearFrameBusReadyRetry(): void {
  if (!frameBusReadyRetryTimer) {
    return;
  }
  clearTimeout(frameBusReadyRetryTimer);
  frameBusReadyRetryTimer = null;
}

function logFrameBusOnce(
  key: string,
  message: string,
  context: Record<string, unknown> = {},
  detailsMessage?: string,
): void {
  if (debugFrameBusLogged.has(key)) {
    return;
  }
  debugFrameBusLogged.add(key);
  logger.warn(message);
  if (Object.keys(context).length > 0) {
    logger.warn(context, detailsMessage ?? `${message} details`);
  }
}

function resolveFrameBusCandidatesForLog(): string[] {
  if (typeof resolveFrameBusNativeCandidates !== "function") {
    return [];
  }
  try {
    return resolveFrameBusNativeCandidates();
  } catch {
    return [];
  }
}

const normalizeNativeFrameRate = (fps: number): number =>
  Math.min(240, Math.max(1, Math.round(fps)));

function ensureFrameBusWriter(
  width: number,
  height: number,
  fps: number,
): boolean {
  const nativeFrameRate = normalizeNativeFrameRate(fps);
  // Snapshot the retained frame before the teardown below drops it: it seeds a
  // freshly created writer so the swap does not blank a live output.
  const carriedFrame = selectFrameBusSeedFrame(
    lastWrittenFrameBuffer,
    width,
    height,
  );
  if (frameBusWriter) {
    const header = frameBusWriter.header;
    const desiredPixelFormat = Number.isFinite(frameBusPixelFormat)
      ? frameBusPixelFormat
      : 1;
    // Geometry AND bus name must match (framebus-writer-match.ts): the two
    // meeting renderers share identical geometry, so without the name clause
    // a writer on "/bfy-meet-gfx-back" silently no-op'ed a configure for
    // "bfy-meet-gfx-front" and the ready ack carried the stale name (client
    // gate drop -> 15s config-ready timeout). Studio never changes the bus
    // name mid-session, so this is a zero-delta there.
    const matches = frameBusWriterMatchesTarget({
      header,
      writerName: frameBusWriter.name,
      targetName: frameBusName,
      width,
      height,
      fps: nativeFrameRate,
      slotCount: frameBusSlotCount,
      pixelFormat: desiredPixelFormat,
    });
    if (matches) {
      return true;
    }
    try {
      frameBusWriter.close();
    } catch {
      // Ignore close failures; writer will be recreated.
    }
    frameBusWriter = null;
    frameBusInitAttempted = false;
    // The retained frame belongs to the old writer (geometry or bus name).
    stopFrameBusHeartbeat();
  }
  if (frameBusInitAttempted) {
    logFrameBusOnce(
      "init-already-attempted",
      "[GraphicsRenderer] FrameBus init skipped after previous failed attempt",
      {
        frameBusName,
        frameBusSlotCount,
        frameBusPixelFormat,
        width,
        height,
        fps,
      },
    );
    return false;
  }

  if (!frameBusName) {
    logFrameBusOnce(
      "missing-name",
      "[GraphicsRenderer] FrameBus name missing (BRIDGE_FRAMEBUS_NAME)",
      {
        envFrameBusName: process.env.BRIDGE_FRAMEBUS_NAME || "",
        rendererConfigFrameBusName: rendererConfig?.framebusName || "",
      },
    );
    return false;
  }
  if (!Number.isFinite(frameBusSlotCount) || frameBusSlotCount < 2) {
    logFrameBusOnce(
      "invalid-slot",
      "[GraphicsRenderer] FrameBus slotCount missing or invalid",
      {
        frameBusName,
        frameBusSlotCount,
        rendererConfigFrameBusSlotCount: rendererConfig?.framebusSlotCount ?? 0,
        rendererConfigFramebusSize: rendererConfig?.framebusSize ?? 0,
        width,
        height,
      },
    );
    return false;
  }

  try {
    frameBusInitAttempted = true;
    frameBusModule = loadFrameBusModule();
    if (!frameBusModule) {
      logFrameBusOnce(
        "module-null",
        "[GraphicsRenderer] FrameBus module not loaded",
        {
          candidates: resolveFrameBusCandidatesForLog(),
        },
      );
      return false;
    }
    const writerOptions = {
      name: frameBusName,
      width,
      height,
      fps: nativeFrameRate,
      pixelFormat: Number.isFinite(frameBusPixelFormat)
        ? (frameBusPixelFormat as 1 | 2 | 3)
        : 1,
      slotCount: frameBusSlotCount,
      // Reuse by name is the normal recovery path: a replacement renderer must
      // attach to the live region that helpers already map. Only incompatible
      // stale regions are force-recreated in the self-heal below.
      forceRecreate: false,
    };
    try {
      frameBusWriter = frameBusModule.createWriter(writerOptions);
    } catch (createError) {
      const createMessage =
        createError instanceof Error ? createError.message : String(createError);
      // Self-heal (Befund #5): POSIX shared memory survives every process
      // until reboot, so a stale region from another build (dev vs. packaged
      // app with different geometry) used to fail "incompatible header/size"
      // forever - the only cure was a reboot. An incompatible region is by
      // definition useless to every consumer of OUR geometry, so recreating
      // it cannot break a valid reader.
      if (!/incompatible (header|size)/i.test(createMessage)) {
        throw createError;
      }
      logger.warn(
        { frameBusName, createMessage },
        "[GraphicsRenderer] Stale incompatible FrameBus region found; recreating",
      );
      frameBusWriter = frameBusModule.createWriter({
        ...writerOptions,
        forceRecreate: true,
      });
    }
    const existingSeq =
      typeof frameBusWriter.header.seq === "bigint"
        ? frameBusWriter.header.seq
        : 0n;
    const seedDecision = shouldSeedFreshWriter({
      carriedFrame: carriedFrame !== null,
      existingSeq,
      layersActive: rendererLayersActive || singleLayerSnapshots.size > 0,
    });
    if (seedDecision !== "existing_region") {
      // Seed the fresh region. Hard zeros are only safe on an output that reads
      // alpha: a writer swap also happens mid-show (geometry change, meeting
      // reattach), and there a blank frame drops key/fill to key=0 and robs a
      // downstream chroma keyer of its key colour, so the black frame gets keyed
      // on air. Re-publish the retained frame whenever its geometry still fits,
      // otherwise seed the session background - on a video output that is the
      // key colour, so the very first frame is already keyable.
      const initBuffer =
        carriedFrame ?? buildIdleFrameBuffer(width, height, currentIdleFrameColor());
      const initTimestampNs = BigInt(Date.now()) * 1_000_000n;
      frameBusWriter.writeFrame(initBuffer, initTimestampNs);
      // Retain the init frame too: if no paint ever fires (idle renderer), the
      // heartbeat still keeps the seq advancing for readers.
      noteFrameBusFrameWritten(initBuffer, initTimestampNs);
    }
    invalidatePaintDedup();
    logger.info(
      {
        name: frameBusWriter.name,
        size: frameBusWriter.size,
        header: frameBusWriter.header,
        seededFrom: seedDecision,
        ...(seedDecision === "idle_color"
          ? { idleColor: currentIdleFrameColor() }
          : {}),
      },
      "[GraphicsRenderer] FrameBus writer initialized",
    );
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logFrameBusOnce(
      "init-failed",
      `[GraphicsRenderer] FrameBus init failed: ${message}`,
      {
        message,
        frameBusName,
        width,
        height,
        fps,
        frameBusPixelFormat,
        frameBusSlotCount,
        candidates: resolveFrameBusCandidatesForLog(),
      },
      "[GraphicsRenderer] FrameBus init failed details",
    );
    return false;
  }
}

function applyRendererConfig(message: unknown): void {
  const parsed = RendererConfigureSchema.safeParse(message);
  if (!parsed.success) {
    logger.warn(
      { issues: parsed.error.issues },
      "[GraphicsRenderer] Invalid renderer_configure payload",
    );
    return;
  }

  const config = parsed.data;
  const previousConfig = rendererConfig;
  if (
    previousConfig &&
    (previousConfig.width !== config.width ||
      previousConfig.height !== config.height ||
      previousConfig.fps !== config.fps)
  ) {
    supersampleClampFallback = false;
  }
  rendererConfigGeneration += 1;
  const configGeneration = rendererConfigGeneration;
  clearFrameBusReadyRetry();
  rendererConfig = {
    configId: config.configId,
    width: config.width,
    height: config.height,
    fps: config.fps,
    pixelFormat: config.pixelFormat,
    framebusName: config.framebusName,
    framebusSlotCount: config.framebusSlotCount,
    framebusSize: config.framebusSize,
    backgroundMode: config.backgroundMode,
    clearColor: config.clearColor,
  };
  rendererLayersActive = config.layersActive === true;
  rendererBackgroundMode = config.backgroundMode;
  rendererClearColor = config.clearColor ?? null;

  if (config.framebusName && config.framebusName.trim()) {
    frameBusName = config.framebusName.trim();
  }
  if (config.framebusSlotCount > 0) {
    frameBusSlotCount = config.framebusSlotCount;
  } else if (config.framebusSize > 0) {
    const frameSize = config.width * config.height * 4;
    const slotBytes = config.framebusSize - FRAMEBUS_HEADER_SIZE;
    if (frameSize <= 0) {
      logFrameBusOnce(
        "slotcount",
        "[GraphicsRenderer] FrameBus frame size invalid",
      );
      frameBusSlotCount = 0;
    } else {
      const slotCount = Math.floor(slotBytes / frameSize);
      if (slotCount < 2) {
        logFrameBusOnce(
          "slotcount",
          "[GraphicsRenderer] FrameBus size invalid for slot count calculation",
        );
        frameBusSlotCount = 0;
      } else {
        if (slotBytes % frameSize !== 0) {
          logFrameBusOnce(
            "slotcount-padding",
            "[GraphicsRenderer] FrameBus size includes padding; slot count derived from floor()",
          );
        }
        frameBusSlotCount = slotCount;
      }
    }
  } else {
    frameBusSlotCount = 0;
  }
  if (config.pixelFormat > 0) {
    frameBusPixelFormat = config.pixelFormat;
  }

  frameBusInitAttempted = false;
  if (config.framebusReattach && frameBusWriter) {
    // The bridge force-recreated the bus region (e.g. meeting engine start).
    // Our writer still maps the unlinked old region - name and geometry match,
    // so ensureFrameBusWriter would happily keep it and every frame would go
    // nowhere. Drop it and attach to the current region by name.
    logger.info(
      { frameBusName: frameBusWriter.name },
      "[GraphicsRenderer] FrameBus writer dropped for reattach",
    );
    try {
      frameBusWriter.close();
    } catch {
      // Already closed/invalid - a fresh attachment follows either way.
    }
    frameBusWriter = null;
  }
  logger.info(
    {
      width: config.width,
      height: config.height,
      fps: config.fps,
      pixelFormat: config.pixelFormat,
      framebusName: config.framebusName,
      framebusSlotCount: config.framebusSlotCount,
      framebusSize: config.framebusSize,
      framebusReattach: config.framebusReattach,
      derivedFrameBusName: frameBusName,
      derivedFrameBusSlotCount: frameBusSlotCount,
      derivedFrameBusPixelFormat: frameBusPixelFormat,
      backgroundMode: config.backgroundMode,
      clearColor: config.clearColor,
      candidates: resolveFrameBusCandidatesForLog(),
    },
    "[GraphicsRenderer] renderer_configure received",
  );

  const frameBusReady = ensureFrameBusWriter(
    config.width,
    config.height,
    config.fps,
  );
  if (config.framebusReattach && frameBusReady && singleWindow) {
    // Repaint the existing layers into the fresh region: with static content
    // no paint event fires, and the heartbeat would republish only the zeroed
    // init frame of the new attachment.
    scheduleCapturedWindowFrames("framebus_reattach");
  }

  readySent = false;
  rendererConfigReady = frameBusReady;
  if (!rendererConfigReady) {
    scheduleFrameBusReadyRetry(config, configGeneration);
    return;
  }
  if (singleWindow) {
    void singleWindow.webContents
      .executeJavaScript(
        rendererClearColor
          ? `window.__setClearColor && window.__setClearColor(${JSON.stringify(
              rendererClearColor,
            )});`
          : `window.__setBackground && window.__setBackground(${JSON.stringify(
              rendererBackgroundMode,
            )});`,
        true,
      )
      .catch(() => null);
  }
  maybeSendReady();
}

function scheduleFrameBusReadyRetry(
  config: {
    width: number;
    height: number;
    fps: number;
  },
  configGeneration: number,
): void {
  let attempts = 0;

  const runAttempt = (): void => {
    frameBusReadyRetryTimer = null;
    if (configGeneration !== rendererConfigGeneration) {
      return;
    }

    attempts += 1;
    if (!frameBusWriter) {
      frameBusInitAttempted = false;
    }

    const frameBusReady = ensureFrameBusWriter(
      config.width,
      config.height,
      config.fps,
    );
    rendererConfigReady = frameBusReady;
    if (frameBusReady) {
      logger.info(
        {
          attempt: attempts,
          maxAttempts: FRAMEBUS_READY_RETRY_ATTEMPTS,
          configGeneration,
          frameBusName,
          frameBusSlotCount,
          frameBusPixelFormat,
        },
        "[GraphicsRenderer] FrameBus writer became ready after retry",
      );
      maybeSendReady();
      return;
    }

    if (attempts >= FRAMEBUS_READY_RETRY_ATTEMPTS) {
      logger.error(
        {
          attempts,
          maxAttempts: FRAMEBUS_READY_RETRY_ATTEMPTS,
          configGeneration,
          frameBusName,
          frameBusSlotCount,
          frameBusPixelFormat,
          width: config.width,
          height: config.height,
          fps: config.fps,
          reason: "FrameBus writer not ready",
        },
        "[GraphicsRenderer] FrameBus writer readiness exhausted",
      );
      sendIpcMessage({
        type: "error",
        message: "FrameBus writer not ready",
      });
      return;
    }

    frameBusReadyRetryTimer = setTimeout(
      runAttempt,
      FRAMEBUS_READY_RETRY_DELAY_MS,
    );
  };

  frameBusReadyRetryTimer = setTimeout(
    runAttempt,
    FRAMEBUS_READY_RETRY_DELAY_MS,
  );
}

/**
 * Force the offscreen window to the target content size.
 *
 * Windows clamps a NEW window to the work area - the screen minus the
 * taskbar - so a 1080-tall window comes back as 1032 next to a 48px taskbar.
 * That is not cosmetic: the page is laid out in a fixed 1920x1080 system, so
 * the rows below the viewport are never rendered and never captured (graphics
 * cut off at the bottom), and the short capture is then stretched back to the
 * target, which distorts what is left and costs a full-frame resample on every
 * frame. `enableLargerThanScreen` does not help here - it is macOS-only.
 *
 * The clamp applies to window creation; a resize afterwards is a separate
 * request, so ask again. Whether Windows honours it is what the log records.
 *
 * @param window Offscreen renderer window.
 * @param width Target content width.
 * @param height Target content height.
 */
function ensureWindowContentSize(
  window: BrowserWindow,
  width: number,
  height: number,
  logClampedError = true,
): boolean {
  let initialWidth: number;
  let initialHeight: number;
  try {
    [initialWidth, initialHeight] = window.getContentSize();
  } catch {
    return true;
  }
  if (initialWidth === width && initialHeight === height) {
    return true;
  }

  try {
    window.setContentSize(width, height);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn({ message }, "[GraphicsRenderer] setContentSize failed");
  }

  let actualWidth = initialWidth;
  let actualHeight = initialHeight;
  try {
    [actualWidth, actualHeight] = window.getContentSize();
  } catch {
    // Keep the pre-resize values for the log below.
  }

  const details = {
    requestedWidth: width,
    requestedHeight: height,
    clampedWidth: initialWidth,
    clampedHeight: initialHeight,
    actualWidth,
    actualHeight,
  };
  if (actualWidth === width && actualHeight === height) {
    logger.info(
      details,
      "[GraphicsRenderer] Offscreen viewport recovered after work-area clamp",
    );
    return true;
  }
  if (logClampedError) {
    logger.error(
      details,
      "[GraphicsRenderer] Offscreen viewport still clamped; graphics are cropped and resampled",
    );
  }
  return false;
}

async function destroySingleWindow(): Promise<void> {
  if (singleWindowUnresponsiveTimer) {
    clearTimeout(singleWindowUnresponsiveTimer);
    singleWindowUnresponsiveTimer = null;
  }
  if (!singleWindow) {
    singleWindowReady = null;
    singleWindowFormat = null;
    return;
  }

  const windowToDestroy = singleWindow;
  singleWindow = null;
  singleWindowReady = null;
  singleWindowFormat = null;

  try {
    if (!windowToDestroy.isDestroyed()) {
      try {
        windowToDestroy.webContents.stopPainting();
      } catch {
        // Ignore best-effort shutdown errors.
      }
      windowToDestroy.destroy();
    }
  } catch {
    // Ignore teardown errors; the renderer process is ephemeral.
  }
}

async function recoverSingleWindow(reason: string): Promise<void> {
  if (singleWindowRecoveryInFlight) {
    logger.warn(
      { reason },
      "[GraphicsRenderer] Offscreen renderer recovery already in flight",
    );
    return;
  }

  const now = Date.now();
  const repeated =
    singleWindowLastFailureAtMs > 0 &&
    now - singleWindowLastFailureAtMs <= RENDERER_WINDOW_FAILURE_WINDOW_MS;
  singleWindowLastFailureAtMs = now;

  if (repeated) {
    logger.error(
      { reason },
      "[GraphicsRenderer] Repeated offscreen renderer failures; exiting",
    );
    process.exit(3);
    return;
  }

  if (!rendererConfig) {
    logger.warn(
      { reason },
      "[GraphicsRenderer] Offscreen renderer recovery skipped without config",
    );
    return;
  }

  singleWindowRecoveryInFlight = true;
  logger.warn(
    { reason },
    "[GraphicsRenderer] Recovering offscreen renderer window",
  );
  stopFrameBusHeartbeat();

  try {
    await destroySingleWindow();
    await ensureSingleWindow(
      rendererConfig.width,
      rendererConfig.height,
      rendererConfig.fps,
      rendererConfig.backgroundMode,
    );
  } catch (error) {
    logger.error(
      {
        reason,
        message: error instanceof Error ? error.message : String(error),
      },
      "[GraphicsRenderer] Offscreen renderer recovery failed",
    );
  } finally {
    singleWindowRecoveryInFlight = false;
  }
}

async function replaySingleWindowLayers(window: BrowserWindow): Promise<void> {
  if (singleLayerSnapshots.size === 0) {
    return;
  }

  const layers = Array.from(singleLayerSnapshots.values()).sort(
    (a, b) => (a.zIndex ?? 0) - (b.zIndex ?? 0)
  );

  for (const layer of layers) {
    const payload = {
      layerId: layer.layerId,
      html: layer.html,
      css: layer.css,
      values: layer.values,
      bindings: layer.bindings,
      layout: layer.layout,
      backgroundMode: layer.backgroundMode,
      zIndex: layer.zIndex,
      ...(layer.canvas ? { canvas: layer.canvas } : {}),
    };
    await window.webContents.executeJavaScript(
      `window.__createLayer(${JSON.stringify(payload)});`,
      true
    );
  }

  try {
    window.webContents.invalidate();
  } catch {
    // No-op; repaint is best-effort after replay.
  }
}

async function ensureSingleWindow(
  width: number,
  height: number,
  fps: number,
  backgroundMode: string,
): Promise<BrowserWindow> {
  const renderScale = resolveRenderScale(
    width,
    height,
    isMeetingGraphicsBus(),
    supersampleClampFallback,
  );
  const renderWidth = width * renderScale;
  const renderHeight = height * renderScale;
  if (singleWindow && singleWindowFormat) {
    if (
      singleWindowFormat.width !== width ||
      singleWindowFormat.height !== height ||
      singleWindowFormat.fps !== fps ||
      singleWindowFormat.renderScale !== renderScale
    ) {
      logger.warn(
        {
          existing: singleWindowFormat,
          next: { width, height, fps, renderScale },
        },
        "[GraphicsRenderer] Single renderer format mismatch",
      );
      await destroySingleWindow();
    } else {
      return singleWindow;
    }
  }

  if (!singleWindow) {
    singleWindow = new BrowserWindow({
      width: renderWidth,
      height: renderHeight,
      // Without these, Windows treats width/height as the OUTER frame size:
      // the content area loses the title bar/border height (1080 -> 1020) and
      // offscreen captures come out short, breaking the integer downsample.
      useContentSize: true,
      frame: false,
      // Windows clamps even an offscreen window to the work area (screen minus
      // the taskbar), so a 1080-tall window only captured 1032 rows and the
      // downsample failed every frame. Allow the window to exceed the screen.
      enableLargerThanScreen: true,
      show: false,
      transparent: true,
      paintWhenInitiallyHidden: true,
      webPreferences: {
        offscreen: true,
        backgroundThrottling: false,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
      },
    });

    restrictWindowContent(singleWindow.webContents);

    singleWindowFormat = { width, height, fps, renderScale };
    const contentSizeFits = ensureWindowContentSize(
      singleWindow,
      renderWidth,
      renderHeight,
      renderScale === 1,
    );
    if (!contentSizeFits && renderScale > 1 && !supersampleClampFallback) {
      supersampleClampFallback = true;
      logger.warn(
        { width, height, fps, renderScale },
        "[GraphicsRenderer] Supersampling disabled after work-area clamp",
      );
      await destroySingleWindow();
      return ensureSingleWindow(width, height, fps, backgroundMode);
    }

    singleWindow.webContents.setFrameRate(normalizeNativeFrameRate(fps));

    singleWindow.webContents.on("paint", (_event, _dirty, image) => {
      const frameStartAt = Date.now();
      if (paintCount === 0) {
        logger.info("[GraphicsRenderer] First paint received");
      }
      paintCount += 1;
      perfPaintCount += 1;

      // With no live layer the correct picture IS the idle frame, which is
      // already on the bus. Chromium paints are asynchronous, so one or two
      // fade frames generated BEFORE the removal can arrive after it - the
      // removed graphic then flashed back on air for a fraction of a second
      // (worst on key/fill, where the key snaps back up from 0). Meeting
      // keeps its behaviour: its planes are alpha-blended over the camera,
      // and the parity rule is to not touch that path.
      if (singleLayerSnapshots.size === 0 && !isMeetingGraphicsBus()) {
        logPerfIfNeeded();
        return;
      }

      const imageSize = image.getSize();
      if (image.isEmpty() || imageSize.width === 0 || imageSize.height === 0) {
        if (DEBUG_GRAPHICS && !debugEmptyLogged.has("single")) {
          debugEmptyLogged.add("single");
          logger.warn(
            {
              width,
              height,
              imageWidth: imageSize.width,
              imageHeight: imageSize.height,
              dirtyRect: _dirty,
            },
            "[GraphicsRenderer] Debug empty paint frame (single)",
          );
        }
        return;
      }

      const capturedFrame = captureImageToRgba(
        image as CapturableImageT,
        width,
        height,
      );
      if (!capturedFrame) {
        logger.warn(
          {
            imageWidth: imageSize.width,
            imageHeight: imageSize.height,
            width,
            height,
          },
          "[GraphicsRenderer] Frame downsample failed (single)",
        );
        return;
      }
      const { buffer, resizePath } = capturedFrame;
      perfLastResizePath = resizePath;
      if (buffer.length !== width * height * 4) {
        logger.warn("[GraphicsRenderer] Frame buffer length mismatch after downsample (single)");
        return;
      }

      ensureFrameBusWriter(width, height, fps);
      if (!frameBusWriter) {
        perfDroppedCount += 1;
        logPerfIfNeeded();
        return;
      }

      const writeNowMs = Date.now();
      // Skip FrameBus writes only for pixel-identical frames (static content),
      // with a 1s heartbeat so readers still see a live stream.
      if (shouldSkipIdenticalPaint({
        buffer,
        lastWritten: lastPaintBuffer,
        nowMs: writeNowMs,
        lastWrittenAtMs: lastPaintBufferAtMs,
        windowMs: 1000,
      })) {
        logPerfIfNeeded();
        return;
      }
      lastPaintBuffer = buffer;
      lastPaintBufferAtMs = writeNowMs;

      try {
        const frameTimestampNs = BigInt(writeNowMs) * 1_000_000n;
        frameBusWriter.writeFrame(buffer, frameTimestampNs);
        noteFrameBusFrameWritten(buffer, frameTimestampNs);
        if (!firstFrameBusWriteLogged) {
          firstFrameBusWriteLogged = true;
          logger.info(
            {
              // Log the ACTUAL write target (writer name), not the module
              // state: the two diverging is exactly the bus-name race this
              // renderer had, and the old log line hid it from diagnosis.
              frameBusName: frameBusWriter.name,
              ...(frameBusWriter.name !== frameBusName
                ? { configuredFrameBusName: frameBusName }
                : {}),
              width,
              height,
              renderWidth: imageSize.width,
              renderHeight: imageSize.height,
              renderScale,
              resizePath,
              fps,
              layerIds: Array.from(singleLayerSnapshots.keys()),
            },
            "[GraphicsRenderer] First FrameBus frame written",
          );
        }
        perfSentCount += 1;
        const latencyMs = Date.now() - frameStartAt;
        perfLatencyTotalMs += latencyMs;
        if (latencyMs > perfLatencyMaxMs) {
          perfLatencyMaxMs = latencyMs;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(
          { message },
          "[GraphicsRenderer] FrameBus write failed (single)",
        );
      }
      logPerfIfNeeded();
    });

    singleWindow.webContents.on("render-process-gone", (_event, details) => {
      void recoverSingleWindow(`render_process_gone:${details.reason}`);
    });
    singleWindow.on("unresponsive", () => {
      if (singleWindowUnresponsiveTimer) {
        clearTimeout(singleWindowUnresponsiveTimer);
      }
      singleWindowUnresponsiveTimer = setTimeout(() => {
        singleWindowUnresponsiveTimer = null;
        void recoverSingleWindow("unresponsive");
      }, RENDERER_WINDOW_UNRESPONSIVE_RECOVERY_MS);
      singleWindowUnresponsiveTimer.unref?.();
    });
    singleWindow.on("responsive", () => {
      if (!singleWindowUnresponsiveTimer) {
        return;
      }
      clearTimeout(singleWindowUnresponsiveTimer);
      singleWindowUnresponsiveTimer = null;
    });

    singleWindowReady = new Promise((resolve) => {
      singleWindow?.webContents.once("did-finish-load", () => {
        singleWindow?.webContents.startPainting();
        singleWindow?.webContents.invalidate();
        const isPainting = singleWindow?.webContents.isPainting();
        logger.info(`[GraphicsRenderer] isPainting: ${isPainting}`);
        resolve();
      });
    });

    const html = buildSingleWindowDocument(
      renderScale,
      rendererBackgroundMode || backgroundMode,
      isMeetingGraphicsBus(),
    );
    await singleWindow.loadURL(
      `data:text/html;charset=utf-8,${encodeURIComponent(html)}`,
    );
  }

  if (singleWindowReady) {
    await singleWindowReady;
  }

  const sessionBackgroundMode = rendererBackgroundMode || backgroundMode;
  if (rendererClearColor) {
    try {
      await singleWindow.webContents.executeJavaScript(
        `window.__setClearColor && window.__setClearColor(${JSON.stringify(
          rendererClearColor,
        )});`,
        true,
      );
    } catch {
      // No-op; background set via create_layer.
    }
  } else if (sessionBackgroundMode) {
    try {
      await singleWindow.webContents.executeJavaScript(
        `window.__setBackground && window.__setBackground(${JSON.stringify(
          sessionBackgroundMode,
        )});`,
        true,
      );
    } catch {
      // No-op; background set via create_layer.
    }
  }

  await replaySingleWindowLayers(singleWindow);

  return singleWindow;
}

/**
 * Reset the renderer page to the session background.
 *
 * @returns Promise resolved once the page has been told, or immediately when
 * there is no window.
 */
async function applySessionBackground(): Promise<void> {
  if (!singleWindow || singleWindow.isDestroyed()) {
    return;
  }
  const script = rendererClearColor
    ? `window.__setClearColor && window.__setClearColor(${JSON.stringify(
        rendererClearColor,
      )});`
    : `window.__setBackground && window.__setBackground(${JSON.stringify(
        rendererBackgroundMode || "transparent",
      )});`;
  try {
    await singleWindow.webContents.executeJavaScript(script, true);
  } catch {
    // Best-effort: the idle frame below is written either way.
  }
}

/**
 * Force an offscreen repaint after a control-plane DOM mutation.
 *
 * Some Chromium offscreen scenarios may delay paint dispatch for non-animated
 * DOM updates. Triggering invalidate ensures the next frame is emitted.
 */
function requestSingleWindowRepaint(): void {
  if (!singleWindow || singleWindow.isDestroyed()) {
    return;
  }
  try {
    singleWindow.webContents.invalidate();
  } catch {
    // No-op; repaint is best-effort and should never break command processing.
  }
}

/**
 * Resolve the colour an empty frame must carry for the active session.
 *
 * @returns RGBA fill colour of the idle picture.
 */
function currentIdleFrameColor(): IdleFrameColorT {
  return resolveIdleFrameColor(rendererBackgroundMode, rendererClearColor);
}

/**
 * Publish the idle picture: a solid frame in the session background colour.
 *
 * Deterministic on purpose. The previous capture-based idle frame took
 * seconds on Windows and reproduced whatever background the last layer had
 * set, so an opaque graphic background stayed on air after its graphic was
 * gone.
 *
 * @param reason Log tag identifying the trigger.
 */
function writeIdleFrame(reason: string): void {
  if (!rendererConfig) {
    return;
  }
  const { width, height, fps } = rendererConfig;
  if (!ensureFrameBusWriter(width, height, fps) || !frameBusWriter) {
    return;
  }
  const color = currentIdleFrameColor();
  const buffer = buildIdleFrameBuffer(width, height, color);
  try {
    const timestampNs = BigInt(Date.now()) * 1_000_000n;
    frameBusWriter.writeFrame(buffer, timestampNs);
    noteFrameBusFrameWritten(buffer, timestampNs);
    invalidatePaintDedup();
    logger.info(
      {
        reason,
        // Actual write target (see the first-write log for the rationale).
        frameBusName: frameBusWriter.name,
        ...(frameBusWriter.name !== frameBusName
          ? { configuredFrameBusName: frameBusName }
          : {}),
        width,
        height,
        fps,
        backgroundMode: rendererBackgroundMode,
        color,
      },
      "[GraphicsRenderer] Idle FrameBus frame written",
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(
      { reason, message },
      "[GraphicsRenderer] Idle FrameBus write failed",
    );
  }
}

/**
 * Capture the offscreen window and publish it to the FrameBus.
 *
 * @param reason Log tag identifying the trigger.
 * @returns Whether a frame actually reached the bus. Callers that rely on the
 * capture to leave correct content behind must fall back when this is false.
 */
async function writeCapturedWindowFrame(reason: string): Promise<boolean> {
  if (!rendererConfig || !singleWindow || singleWindow.isDestroyed()) {
    return false;
  }
  const { width, height, fps } = rendererConfig;
  if (!ensureFrameBusWriter(width, height, fps) || !frameBusWriter) {
    return false;
  }

  try {
    const image = await singleWindow.webContents.capturePage();
    const imageSize = image.getSize();
    if (image.isEmpty() || imageSize.width === 0 || imageSize.height === 0) {
      logger.warn(
        { reason, imageWidth: imageSize.width, imageHeight: imageSize.height },
        "[GraphicsRenderer] Captured frame empty",
      );
      return false;
    }

    const capturedFrame = captureImageToRgba(
      image as CapturableImageT,
      width,
      height,
    );
    if (!capturedFrame) {
      logger.warn(
        {
          reason,
          imageWidth: imageSize.width,
          imageHeight: imageSize.height,
          width,
          height,
        },
        "[GraphicsRenderer] Captured frame downsample failed",
      );
      return false;
    }
    const { buffer, resizePath } = capturedFrame;
    perfLastResizePath = resizePath;

    if (buffer.length !== width * height * 4) {
      logger.warn(
        {
          reason,
          bufferLength: buffer.length,
          expectedLength: width * height * 4,
          imageWidth: imageSize.width,
          imageHeight: imageSize.height,
        },
        "[GraphicsRenderer] Captured frame buffer length mismatch after downsample",
      );
      return false;
    }

    let nonTransparentPixels = 0;
    let maxAlpha = 0;
    for (let index = 3; index < buffer.length; index += 4) {
      const alpha = buffer[index];
      if (alpha > 0) {
        nonTransparentPixels += 1;
        if (alpha > maxAlpha) {
          maxAlpha = alpha;
        }
      }
    }

    const timestampNs = BigInt(Date.now()) * 1_000_000n;
    frameBusWriter.writeFrame(buffer, timestampNs);
    noteFrameBusFrameWritten(buffer, timestampNs);
    invalidatePaintDedup();
    logger.info(
      {
        reason,
        // Actual write target (see the first-write log for the rationale).
        frameBusName: frameBusWriter.name,
        ...(frameBusWriter.name !== frameBusName
          ? { configuredFrameBusName: frameBusName }
          : {}),
        width,
        height,
        fps,
        imageWidth: imageSize.width,
        imageHeight: imageSize.height,
        renderScale: singleWindowFormat?.renderScale ?? 1,
        resizePath,
        nonTransparentPixels,
        maxAlpha,
        layerIds: Array.from(singleLayerSnapshots.keys()),
      },
      "[GraphicsRenderer] Captured FrameBus frame written",
    );
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(
      { reason, message },
      "[GraphicsRenderer] Captured FrameBus write failed",
    );
    return false;
  }
}

/**
 * Whether this renderer serves one of the meeting compositor planes.
 *
 * The capture path behaves differently per side, so this gate decides it.
 * Meeting keeps exactly the behaviour it has had since the capture path was
 * introduced; only the studio side is rolled back.
 *
 * @returns True when the active FrameBus is a meeting graphics plane.
 */
function isMeetingGraphicsBus(): boolean {
  return MEETING_GRAPHICS_FRAMEBUS_NAMES.has(frameBusName);
}

/**
 * Publish the result of a layer mutation.
 *
 * Studio takes the paint path: invalidate() forces a repaint and the paint
 * handler publishes it, exactly as the renderer worked before the capture path
 * arrived with the meeting work. The extra captures duplicated that frame four
 * times per command - each a full capturePage plus a pixel pass - and landed
 * 120/300/700 ms into fades that run 450 ms (enter) and 300 ms (exit), so an
 * older frame could overwrite a newer paint and the picture jumped back.
 *
 * @param reason Log tag identifying the trigger.
 */
async function publishLayerMutation(reason: string): Promise<void> {
  // One path for studio AND meeting: invalidate() forces a repaint, the paint
  // handler publishes it, and one fallback capture covers static content that
  // produces no paint. Meeting used to keep the June capture bursts (one
  // immediate capturePage plus 120/300/700ms taps) - four full captures per
  // command, competing with the keyer for the same GPU on every graphics
  // change. The studio rollback (rc.3) field-proved the paint path; WI-3 of
  // the August quiet-plan applies it to the meeting planes.
  requestSingleWindowRepaint();
  scheduleCapturedWindowFrames(reason);
}

function scheduleCapturedWindowFrames(reason: string): void {
  scheduleStudioFallbackCapture(reason);
}

/**
 * Studio safety net: capture once if the invalidate produced no paint.
 *
 * Static content can leave Chromium's offscreen pipeline without a paint
 * event - the reason the captures were added in the first place. One capture
 * covers that, and only when it is actually needed.
 *
 * @param reason Log tag identifying the trigger.
 */
function scheduleStudioFallbackCapture(reason: string): void {
  const paintsBefore = paintCount;
  setTimeout(() => {
    if (paintCount !== paintsBefore) {
      return;
    }
    void writeCapturedWindowFrame(`${reason}_fallback`);
  }, STUDIO_CAPTURE_FALLBACK_MS);
}

/**
 * Keep the graphics page what it is: it stays on its document, opens no
 * windows, gets no permissions and only loads what graphics need.
 *
 * @param webContents Contents of the offscreen window.
 */
function restrictWindowContent(webContents: WebContents): void {
  webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  webContents.on("will-navigate", (event) => event.preventDefault());

  const { session } = webContents;
  session.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  );
  session.setPermissionCheckHandler(() => false);
  session.webRequest.onBeforeRequest((details, callback) => {
    const allowed = isRendererRequestAllowed(details.url, isMeetingGraphicsBus());
    if (!allowed) {
      logger.warn(
        { resourceType: details.resourceType },
        "[GraphicsRenderer] Request of a graphic blocked",
      );
    }
    callback({ cancel: !allowed });
  });
}

function registerAssetProtocol(): void {
  protocol.registerFileProtocol("asset", (request, callback) => {
    try {
      // asset:// is registered as a standard scheme, so Chromium canonicalizes
      // "asset://img-x" to "asset://img-x/" (host + root path) and lowercases
      // the host — plain scheme stripping misses the map for every real
      // request. Strip the trailing slash and fall back to a case-insensitive
      // match for ids that contain uppercase characters.
      const assetId = decodeURIComponent(
        request.url.replace(/^asset:\/\//i, "").replace(/\/+$/, "")
      );
      let asset = assetMap.get(assetId);
      if (!asset) {
        const lowerAssetId = assetId.toLowerCase();
        for (const [key, value] of assetMap) {
          if (key.toLowerCase() === lowerAssetId) {
            asset = value;
            break;
          }
        }
      }
      if (!asset) {
        callback({ error: -6 });
        return;
      }
      callback({ path: asset.filePath, mimeType: asset.mime });
    } catch {
      callback({ error: -2 });
    }
  });
}

/**
 * Create or replace a layer inside the single offscreen renderer window.
 *
 * Legacy multi-window rendering was removed.
 *
 * @param message Layer creation payload.
 */
async function createLayer(message: {
  layerId: string;
  html: string;
  css: string;
  values: Record<string, unknown>;
  bindings?: RendererLayerBindingsT;
  layout: RendererLayerLayoutT;
  backgroundMode: string;
  width: number;
  height: number;
  fps: number;
  zIndex?: number;
  canvas?: RendererLayerCanvasT;
}): Promise<void> {
  // The snapshot replaces the previous one of this layer as a whole: a send
  // without a canvas puts the layer back on the 1920x1080 baseline.
  singleLayerSnapshots.set(message.layerId, {
    layerId: message.layerId,
    html: message.html,
    css: message.css,
    values: message.values,
    bindings: message.bindings,
    layout: message.layout,
    backgroundMode: message.backgroundMode,
    zIndex: message.zIndex,
    ...(message.canvas ? { canvas: message.canvas } : {}),
  });

  const window = await ensureSingleWindow(
    message.width,
    message.height,
    message.fps,
    message.backgroundMode,
  );

  const payload = {
    layerId: message.layerId,
    html: message.html,
    css: message.css,
    values: message.values,
    bindings: message.bindings,
    layout: message.layout,
    backgroundMode: message.backgroundMode,
    zIndex: message.zIndex,
    ...(message.canvas ? { canvas: message.canvas } : {}),
  };

  await window.webContents.executeJavaScript(
    `window.__createLayer(${JSON.stringify(payload)});`,
    true,
  );
  logger.info(
    {
      layerId: message.layerId,
      htmlLength: message.html.length,
      cssLength: message.css.length,
      layout: message.layout,
      ...(message.canvas ? { canvas: message.canvas } : {}),
      zIndex: message.zIndex,
      activeLayerIds: Array.from(singleLayerSnapshots.keys()),
    },
    "[GraphicsRenderer] create_layer rendered",
  );
  await publishLayerMutation("create_layer");
}

/**
 * Update template values and bindings for an existing layer.
 *
 * @param message Update payload.
 */
async function updateValues(message: {
  layerId: string;
  values: Record<string, unknown>;
  bindings?: RendererLayerBindingsT;
}): Promise<void> {
  const existing = singleLayerSnapshots.get(message.layerId);
  if (existing) {
    singleLayerSnapshots.set(message.layerId, {
      ...existing,
      values: message.values,
      bindings: message.bindings ?? existing.bindings,
    });
  }
  if (!singleWindow) {
    return;
  }
  await singleWindow.webContents.executeJavaScript(
    `window.__updateValues(${JSON.stringify(message.layerId)}, ${JSON.stringify(
      message.values || {},
    )}, ${JSON.stringify(message.bindings || {})});`,
    true,
  );
  await publishLayerMutation("update_values");
}

/**
 * Update layout transform for an existing layer.
 *
 * @param message Update payload.
 */
async function updateLayout(message: {
  layerId: string;
  layout: RendererLayerLayoutT;
  zIndex?: number;
}): Promise<void> {
  const existing = singleLayerSnapshots.get(message.layerId);
  if (existing) {
    singleLayerSnapshots.set(message.layerId, {
      ...existing,
      layout: message.layout,
      ...(typeof message.zIndex === "number" ? { zIndex: message.zIndex } : {}),
    });
  }
  if (!singleWindow) {
    return;
  }
  const zIndexValue =
    typeof message.zIndex === "number" ? message.zIndex : null;
  await singleWindow.webContents.executeJavaScript(
    `window.__updateLayout(${JSON.stringify(message.layerId)}, ${JSON.stringify(
      message.layout,
    )}, ${JSON.stringify(zIndexValue)});`,
    true,
  );
  await publishLayerMutation("update_layout");
}

/**
 * Remove a layer from the single offscreen renderer window.
 *
 * @param message Remove payload.
 */
async function removeLayer(message: { layerId: string }): Promise<void> {
  singleLayerSnapshots.delete(message.layerId);
  if (!singleWindow) {
    if (singleLayerSnapshots.size === 0) {
      writeIdleFrame("remove_layer_no_window");
    }
    return;
  }
  await singleWindow.webContents.executeJavaScript(
    `window.__removeLayer(${JSON.stringify(message.layerId)});`,
    true,
  );
  if (singleLayerSnapshots.size === 0) {
    // Nothing is live any more, so the idle picture follows entirely from the
    // session background and needs no capture. Reset the page to that
    // background first: a layer may have set an opaque one of its own, and it
    // outlives the layer (__removeLayer never touches #graphics-background),
    // so the next paint would put that colour back on the bus.
    await applySessionBackground();
    writeIdleFrame("remove_last_layer");
  } else {
    await publishLayerMutation("remove_layer");
  }
  requestSingleWindowRepaint();
}

/**
 * Handle inbound IPC messages from the bridge process.
 *
 * @param message Parsed IPC header payload.
 */
async function handleMessage(message: unknown): Promise<void> {
  if (!message || typeof message !== "object") {
    return;
  }

  const msg = message as { type?: string; [key: string]: unknown };

  if (msg.type === "renderer_configure") {
    const {
      type: _type,
      token: _token,
      ...rest
    } = msg as Record<string, unknown>;
    applyRendererConfig(rest);
    return;
  }

  if (msg.type === "set_assets") {
    assetMap.clear();
    for (const [assetId, data] of Object.entries(
      (msg.assets as Record<string, unknown>) || {},
    )) {
      assetMap.set(assetId, data as { filePath: string; mime: string });
    }
    return;
  }

  if (msg.type === "create_layer") {
    await createLayer(
      msg as {
        layerId: string;
        html: string;
        css: string;
        values: Record<string, unknown>;
        bindings?: {
          cssVariables?: Record<string, string>;
          textContent?: Record<string, string>;
          textTypes?: Record<string, string>;
          animationClass?: string;
        };
        layout: RendererLayerLayoutT;
        backgroundMode: string;
        width: number;
        height: number;
        fps: number;
        zIndex?: number;
        canvas?: RendererLayerCanvasT;
      },
    );
    return;
  }

  if (msg.type === "update_values") {
    await updateValues(
      msg as {
        layerId: string;
        values: Record<string, unknown>;
        bindings?: {
          cssVariables?: Record<string, string>;
          textContent?: Record<string, string>;
          textTypes?: Record<string, string>;
          animationClass?: string;
        };
      },
    );
    return;
  }

  if (msg.type === "update_layout") {
    await updateLayout(
      msg as {
        layerId: string;
        layout: RendererLayerLayoutT;
        zIndex?: number;
      },
    );
    return;
  }

  if (msg.type === "remove_layer") {
    await removeLayer(msg as { layerId: string });
    return;
  }

  if (msg.type === "shutdown") {
    clearFrameBusReadyRetry();
    singleLayerSnapshots.clear();
    await destroySingleWindow();
    if (frameBusWriter) {
      // The region outlives this process: leave the idle picture behind, not
      // the last graphic.
      writeIdleFrame("shutdown");
    }
    stopFrameBusHeartbeat();
    if (frameBusWriter) {
      frameBusWriter.close();
      frameBusWriter = null;
    }
    app.quit();
  }
}

app.on("ready", () => {
  if (process.platform === "darwin" && app.dock) {
    // Hide Dock icon for the headless renderer process.
    app.dock.hide();
  }
  logger.info("[GraphicsRenderer] Electron renderer ready");
  registerAssetProtocol();
  isAppReady = true;
  maybeSendReady();
});

app.on("window-all-closed", () => {});

/**
 * Connect to the bridge IPC server and start processing messages.
 */
function connectIpcSocket(): void {
  const port = Number(process.env.BRIDGE_GRAPHICS_IPC_PORT || 0);
  if (!port) {
    logger.error(
      {
        rawPortValue: process.env.BRIDGE_GRAPHICS_IPC_PORT || "",
      },
      "[GraphicsRenderer] Missing/invalid IPC port (BRIDGE_GRAPHICS_IPC_PORT)",
    );
    return;
  }
  if (!ipcToken) {
    logger.warn(
      "[GraphicsRenderer] IPC token missing (BRIDGE_GRAPHICS_IPC_TOKEN)",
    );
  }
  logger.info({ port }, "[GraphicsRenderer] Connecting IPC socket");

  // IPC is local-only; token handshake prevents spoofed commands.
  ipcSocket = net.createConnection({ host: "127.0.0.1", port }, () => {
    logger.info("[GraphicsRenderer] IPC socket connected");
    isIpcConnected = true;
    sendIpcMessage({ type: "hello" });
    maybeSendReady();
  });

  ipcSocket.on("data", (data) => {
    ipcBuffer = appendIpcBuffer(ipcBuffer, data);
    if (!isIpcBufferWithinLimit(ipcBuffer)) {
      logger.warn("[GraphicsRenderer] IPC buffer exceeds limit");
      ipcBuffer = Buffer.alloc(0);
      ipcSocket?.destroy();
      return;
    }
    while (true) {
      const decoded = decodeNextIpcPacket(ipcBuffer);
      if (decoded.kind === "incomplete") {
        return;
      }
      if (decoded.kind === "invalid") {
        const reasonMessage =
          decoded.reason === "header_length_exceeds_limit"
            ? "[GraphicsRenderer] IPC header length exceeds limit"
            : decoded.reason === "invalid_buffer_length_type"
              ? "[GraphicsRenderer] IPC buffer length type invalid"
              : decoded.reason === "payload_length_exceeds_limit"
                ? "[GraphicsRenderer] IPC payload exceeds limit"
                : "[GraphicsRenderer] IPC invalid message framing";
        logger.warn(reasonMessage);
        ipcBuffer = Buffer.alloc(0);
        ipcSocket?.destroy();
        return;
      }

      ipcBuffer = decoded.remaining;
      if (decoded.payload.length > 0) {
        logger.warn("[GraphicsRenderer] Unexpected IPC payload");
        continue;
      }
      const header = decoded.header as Record<string, unknown>;
      const messageToken = typeof header.token === "string" ? header.token : "";
      if (ipcToken && messageToken !== ipcToken) {
        logger.warn("[GraphicsRenderer] IPC token mismatch");
        ipcSocket?.destroy();
        return;
      }
      void inboundCommandQueue.enqueue(async () => {
        await handleMessage(header);
      }).catch((error: unknown) => {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        sendIpcMessage({ type: "error", message: errorMessage });
      });
    }
  });

  ipcSocket.on("drain", () => {
    canSend = true;
    if (backpressureStartAt !== null) {
      backpressureTotalMs += Date.now() - backpressureStartAt;
      backpressureStartAt = null;
    }
  });

  ipcSocket.on("error", (error) => {
    logger.error(
      { port, message: error.message },
      "[GraphicsRenderer] IPC socket error",
    );
  });

  ipcSocket.on("close", () => {
    logger.warn("[GraphicsRenderer] IPC socket closed");
    ipcSocket = null;
    isIpcConnected = false;
    readySent = false;
  });
}

connectIpcSocket();

process.on("uncaughtException", (error) => {
  const errorMessage = error instanceof Error ? error.message : String(error);
  logger.error(`[GraphicsRenderer] Uncaught exception: ${errorMessage}`);
  sendIpcMessage({ type: "error", message: errorMessage });
});

process.on("unhandledRejection", (reason) => {
  const errorMessage =
    reason instanceof Error ? reason.message : String(reason);
  logger.error(`[GraphicsRenderer] Unhandled rejection: ${errorMessage}`);
  sendIpcMessage({ type: "error", message: errorMessage });
});

// Orphan watchdog: the bridge passes its PID via env (a ppid comparison is
// unreliable - the dev electron CLI wrapper re-parents us right after
// spawn). When the bridge is gone, exit instead of living on as an orphan.
const bridgeParentPid = Number.parseInt(process.env.BRIDGE_PARENT_PID ?? "", 10);
if (Number.isFinite(bridgeParentPid) && bridgeParentPid > 0) {
  setInterval(() => {
    try {
      process.kill(bridgeParentPid, 0);
    } catch {
      process.exit(0);
    }
  }, 2000).unref();
}
