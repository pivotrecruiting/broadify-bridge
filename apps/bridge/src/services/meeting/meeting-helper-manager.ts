import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import { platform, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_MEETING_FRAMEBUS_NAME,
  DEFAULT_MEETING_VCAM_FRAME_PORT,
  getVcamHelperStatus,
  isVcamExtensionAvailable,
  type VcamHelperStatusT,
} from "../../modules/vcam/vcam-helper.js";
import { getBridgeContext } from "../bridge-context.js";
import {
  DEFAULT_HELPER_RESTART_POLICY,
  decideHelperRestart,
  noteHelperCrash,
} from "../helpers/helper-restart-policy.js";
import { ReconnectScheduler } from "../shared/backoff.js";
import {
  MeetingCameraConnectionTracker,
  type MeetingCameraObservationT,
} from "./meeting-camera-connection.js";
import {
  MeetingVirtualCameraConnectionTracker,
  readVirtualCameraReadiness,
} from "./meeting-virtual-camera-connection.js";
import {
  isCameraWantedInSession,
  MeetingSessionStore,
  type MeetingSessionT,
} from "./meeting-session-store.js";
import { streamDeckManager } from "../streamdeck/stream-deck-manager.js";
import {
  nextLifecycle,
  type MeetingHelperLifecycleEventT,
  type MeetingHelperLifecycleStateT,
} from "./meeting-helper-lifecycle.js";
import {
  HELPER_NOT_REACHABLE_CODE,
  MeetingHelperClient,
  MeetingHelperRequestError,
} from "./meeting-helper-client.js";
import {
  publishMeetingErrorEvent,
  publishMeetingStatusEvent,
} from "./meeting-event-publisher.js";
import { meetingContentSourceState } from "./meeting-content-source-state.js";
import type { MeetingProgramFormatT } from "@broadify/protocol";
import {
  findKeyerFpsExcess,
  findKeyerResolutionExcess,
  getMeetingCameraUhdPortrait,
  getMeetingProgramFormatLimits,
  resolveMeetingProgramFormat,
  type MeetingHostT,
  type MeetingRecordingProbeStateT,
} from "./meeting-capabilities.js";
import {
  getMeetingCameraRotationStore,
  type MeetingCameraRotationEntryT,
} from "./meeting-camera-rotation-store.js";
import {
  isTransientMeetingRecordingProbeFailure,
  MEETING_RECORDING_PROBE_MAX_ATTEMPTS,
  runMeetingRecordingProbe,
  type MeetingRecordingProbeOutcomeT,
  type MeetingRecordingProbeT,
} from "./meeting-recording-probe.js";
import type {
  MeetingContinuityDiagnosticsT,
  MeetingContinuityT,
  MeetingHelperContinuityT,
  MeetingHelperExitReasonT,
  MeetingHelperSectionsT,
  MeetingStatusT,
} from "./meeting-status-types.js";
import { endLaunchedMeetingHelper } from "./launched-helper-end.js";
import { decideStatusPublish } from "./status-publish-policy.js";
import {
  CallDetector,
  type CallDetectorEventT,
} from "../intelligence/call-detector.js";
import { graphicsUsageRecorder } from "../intelligence/usage-event-recorder.js";
import { diffMeetingSummary, summarizeMeetingStatus, type MeetingSessionSummaryT } from "../session-log/meeting-session-events.js";
import { isSessionLogEnabled, recordSwitcherEvent } from "../session-log/session-log-service.js";
import { noteMeetingStatusForRecordingUpload } from "../postpro/recording-upload-service.js";
import { ciSessionCoordinator } from "../intelligence/ci-session-coordinator.js";

const HELPER_PATH_ENV = "BRIDGE_MEETING_HELPER_PATH";
const CONTROL_SOCKET_ENV = "BRIDGE_MEETING_CONTROL_SOCKET";
const FRAMEBUS_NAME_ENV = "BRIDGE_MEETING_FRAMEBUS_NAME";
const MODELS_DIR_ENV = "BRIDGE_MEETING_MODELS_DIR";
const MACOS_MEETING_HELPER_APP_NAME = "Broadify Bridge Meeting Helper.app";
const MACOS_MEETING_HELPER_EXECUTABLE_NAME = "BroadifyMeetingHelper";
const START_TIMEOUT_MS = 20000;
const STATUS_POLL_INTERVAL_MS = 2000;
const STATUS_PUBLISH_COALESCE_MS = 120;
/** Log one skipped-poll debug line per this many consecutive skips. */
const STATUS_POLL_SKIP_LOG_EVERY = 10;
// Camera health stdout events that must force a status publish so the webapp
// can surface the camera state (stall/error) instead of showing a frozen
// frame. camera_reopen_attempt is deliberately absent: it fires on every
// backoff cycle and would flood the relay with no new information.
const CAMERA_STATUS_EVENT_TYPES = new Set<string>([
  "camera_stalled",
  "camera_recovered",
  "camera_reopen_scheduled",
  "camera_reopen_success",
  "camera_reopen_failure",
  "camera_capture_error",
  "camera_open_failure",
  // macOS session health (AVFoundation): a runtime error or an unplugged
  // device schedules a reopen; the connect wakes it; interruptions are
  // state transitions too.
  "camera_runtime_error",
  "camera_disconnected",
  "camera_connected",
  "camera_interrupted",
  "camera_resumed",
  "camera_program_switched",
  // A warm switch waits for the first frame of a slowly starting camera; the
  // program moves on that frame (camera_program_switched), the switch is
  // given up (camera_first_frame_timeout), or another program choice ends
  // it (camera_program_switch_cancelled; the program stays where that
  // choice put it).
  "camera_program_switch_pending",
  "camera_first_frame_timeout",
  "camera_program_switch_cancelled",
]);
// Camera health events that also raise one error event (toast) per episode,
// with the message the webapp shows. camera_stalled keeps its own rule below
// (not for the periodic reopen re-trigger).
const CAMERA_ERROR_EVENT_MESSAGES: Record<string, string> = {
  camera_runtime_error:
    "Camera reported a runtime error; attempting automatic recovery.",
  camera_disconnected:
    "Camera was disconnected; it is reopened automatically when it comes back.",
  camera_first_frame_timeout:
    "The selected camera delivered no picture; the program stays on the current camera.",
};
// The camera_stalled error text: with stall recovery on the helper reopens
// the camera, with it off (the Windows default) it only reports the stall.
const CAMERA_STALLED_RECOVERING_MESSAGE =
  "Camera stopped delivering frames; attempting automatic recovery.";
const CAMERA_STALLED_MESSAGE =
  "Camera stopped delivering frames; restart the camera if it does not come back.";
// One-shot camera diagnostics (macOS capture-format selection, Nov 2026):
// mirrored into the bridge log like meeting_recorder lines so a field log
// shows which device format/frame rate the helper configured, but no status
// publish - they are not state transitions.
const CAMERA_DIAGNOSTIC_EVENT_TYPES = new Set<string>([
  "camera_format_selected",
  "camera_format_apply_failed",
]);
const SCREEN_CAPTURE_STATUS_EVENT_TYPES = new Set<string>([
  "screen_capture_started",
  "screen_capture_stopped",
  "screen_capture_source_changed",
  "screen_capture_picker",
  "screen_capture_error",
]);
const HELPER_PING_ATTEMPTS = 15;
const HELPER_PING_DELAY_MS = 100;
// Consecutive connect-level RPC failures (helper_not_reachable) of the 2 s
// status poll before a still-running helper process is treated as crashed
// (its control channel is gone for good, e.g. the Windows pipe thread died).
const HELPER_CONTROL_CHANNEL_LOST_THRESHOLD = 5;
// How long the helper sections of the last good status read stand in for
// failed ones (`engine_stale`), counted from the first failed read: a read
// that waited behind a slow command fails long after the last good one.
// Short enough that a client which does not read `engine_stale` never shows
// a long-gone engine state as current.
const ENGINE_STALE_HOLD_MS = 15_000;
const MACOS_LAUNCH_SERVICES_HELPER_PING_ATTEMPTS = 80;
const CAMERA_PERMISSION_COMPLETION_POLL_ATTEMPTS = 120;
const CAMERA_PERMISSION_COMPLETION_POLL_DELAY_MS = 500;
const STALE_HELPER_PORT_RELEASE_TIMEOUT_MS = 1000;
// Bounded self-healing after a helper crash: without it, camera, keyer,
// virtual camera and program output stay dead while the bridge looks healthy.
// Budget and backoff live in services/helpers/helper-restart-policy.ts
// (shared with the PGM helper manager); the numbers are unchanged.
const HELPER_RESTART_POLICY = DEFAULT_HELPER_RESTART_POLICY;
const HELPER_RESTART_MAX_ATTEMPTS = HELPER_RESTART_POLICY.maxAttempts;
// After the quick attempts the bridge does not give up (ADR-0014: a
// connection that should be there is tried without an end): it keeps trying
// at this distance until the helper runs again or the operator stops the
// engine. Slow enough that a helper that dies on every start does not keep
// the machine busy.
const HELPER_SLOW_RESTART_DELAY_MS = 60_000;
// A camera that could not be opened again in a restarted helper (not
// enumerated yet, still held by another app) is tried again until it opens
// or the operator chooses otherwise.
const CAMERA_RESTORE_RETRY_BASE_MS = 2000;
const CAMERA_RESTORE_RETRY_MAX_MS = 30_000;
const CAMERA_RESTORE_RETRY_JITTER_RATIO = 0.2;
/** The camera calls that put a camera on air; one of them means "a camera is wanted". */
const CAMERA_WANTED_METHODS = ["cameraStart", "cameraOpenSet", "cameraSelect"] as const;
const MEETING_HELPER_FORWARDED_ENV_KEYS = [
  "BROADIFY_MEETING_AUTO_DEGRADE",
  "BROADIFY_MEETING_CAMERA_MAX_HEIGHT",
  // Camera scaler A/B of the device test (ADR-0010 addendum 2026-11-26).
  "BROADIFY_MEETING_CAMERA_SCALER",
  "BROADIFY_MEETING_CAMERA_SHARPEN",
  "BROADIFY_MEETING_COREML_UNITS",
  "BROADIFY_MEETING_RECORDER_CFR",
  "BROADIFY_MEETING_EMPTY_SUBJECT",
  "BROADIFY_MEETING_FUSED_EMA_STATIC",
  "BROADIFY_MEETING_FUSED_POSTPROCESS",
  "BROADIFY_MEETING_FUSED_PIPELINE_DEPTH",
  "BROADIFY_MEETING_GPU_COMPOSITOR",
  "BROADIFY_MEETING_GPU_COMPOSITOR_D3D11",
  "BROADIFY_MEETING_GPU_EMA",
  "BROADIFY_MEETING_GPU_EPSILON",
  "BROADIFY_MEETING_GPU_GUIDED",
  "BROADIFY_MEETING_GPU_PIPELINE",
  "BROADIFY_MEETING_GPU_POLICY",
  "BROADIFY_MEETING_GPU_RADIUS",
  "BROADIFY_MEETING_GPU_REFINE",
  "BROADIFY_MEETING_GPU_REFINE_BUDGET_MS",
  "BROADIFY_MEETING_GPU_REFINE_WIDTH",
  "BROADIFY_MEETING_GPU_RESIDENT",
  "BROADIFY_MEETING_GUIDED_COEFF_EMA",
  "BROADIFY_MEETING_GUIDED_EPSILON",
  "BROADIFY_MEETING_GUIDED_RADIUS",
  "BROADIFY_MEETING_GUIDED_REFINE",
  "BROADIFY_MEETING_KEYER_BACKEND",
  "BROADIFY_MEETING_KEYER_CADENCE",
  "BROADIFY_MEETING_KEYER_DML_LEGACY",
  "BROADIFY_MEETING_KEYER_FP16",
  "BROADIFY_MEETING_KEYER_IO_BINDING",
  "BROADIFY_MEETING_KEYER_MAX_INFERENCE_MS",
  "BROADIFY_MEETING_KEYER_OPENVINO",
  "BROADIFY_MEETING_KEYER_PERFORMANCE",
  "BROADIFY_MEETING_KEYER_PREBUILD_TIERS",
  "BROADIFY_MEETING_KEYER_ZEROCOPY",
  "BROADIFY_MEETING_LIVE_SNAP",
  "BROADIFY_MEETING_MASK_WORK_WIDTH",
  "BROADIFY_MEETING_DML_QUEUE",
  "BROADIFY_MEETING_OPENVINO_DEVICE",
  "BROADIFY_MEETING_OVERRUN_STEPDOWN",
  "BROADIFY_MEETING_STAGING_RING",
  "BROADIFY_MEETING_WARM_HANDOVER",
] as const;
const MEETING_HELPER_ENV_VALUE_PATTERN = /^[A-Za-z0-9._,+-]{1,64}$/;

type MeetingHelperStartOptionsT = {
  width?: number;
  height?: number;
  fps?: number;
};

/**
 * Camera RPCs replayed after a crash restart, in this order. A later call that
 * redefines the program makes the earlier program-defining entries stale
 * (see RESTORABLE_CAMERA_METHODS_CLEARED_BY): replaying them in this fixed
 * order would otherwise put an older choice back on air.
 */
const RESTORABLE_CAMERA_METHOD_ORDER = [
  "cameraOpenSet",
  "cameraStart",
  "cameraSelect",
  "cameraProgramSelect",
  "cameraPipSet",
  "cameraAutoDirector",
] as const;
// Screen capture is deliberately not replayed after a helper restart. A macOS
// selection exists only inside the dead helper's picker session; on Windows an
// HWND/HMONITOR can refer to a different window after the gap, and silently
// sharing the wrong window is a privacy failure. Sharing is a per-session,
// consent-like action, so the webapp offers "share again" instead.

export type RestorableCameraMethodT =
  (typeof RESTORABLE_CAMERA_METHOD_ORDER)[number];

/**
 * Which recorded calls a newly recorded call makes stale. `cameraStart`
 * defines the program, so an older select/program_select is gone;
 * `cameraOpenSet` redefines the whole open set (the additive set closes
 * cameras that are not in it) including the program; select and
 * program_select both move the program, the newer one wins.
 */
export const RESTORABLE_CAMERA_METHODS_CLEARED_BY: Record<
  RestorableCameraMethodT,
  readonly RestorableCameraMethodT[]
> = {
  cameraOpenSet: ["cameraStart", "cameraSelect", "cameraProgramSelect"],
  cameraStart: ["cameraSelect", "cameraProgramSelect"],
  cameraSelect: ["cameraProgramSelect"],
  cameraProgramSelect: ["cameraSelect"],
  cameraPipSet: [],
  cameraAutoDirector: [],
};

export type MeetingHelperManagerStatusT = {
  state: MeetingHelperLifecycleStateT;
  platform: NodeJS.Platform;
  port: number | null;
  pid: number | null;
  framebusName: string;
  previewPath: string;
  virtualCamera: VcamHelperStatusT;
  helper: MeetingHelperIdentityT;
  lastError: string | null;
  /**
   * Geometry the running engine was started with (start options with the
   * defaults filled in); null while the engine is not running.
   */
  program_format: MeetingProgramFormatT | null;
};

/**
 * A start that is in flight: the geometry it was issued with, and a promise
 * that settles with the manager status once it has finished.
 */
export type MeetingHelperPendingStartT = {
  format: MeetingProgramFormatT;
  settled: Promise<MeetingHelperManagerStatusT>;
};

type EntitlementStatusT = "not_checked" | "present" | "missing" | "invalid";

type MeetingHelperIdentityT = {
  path: string;
  appPath: string | null;
  bundleId: string | null;
  teamId: string | null;
  codeSignatureStatus: "not_checked" | "valid" | "invalid" | "missing";
  cameraEntitlementStatus: EntitlementStatusT;
  microphoneEntitlementStatus: EntitlementStatusT;
  tccIdentity: string | null;
};

type LoggerT = {
  debug?: (msg: string) => void;
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
};

type ReadyEventT = {
  type: "ready";
  framebus?: string;
  preview_port?: number;
  control_socket?: string;
};

const getLogger = (): LoggerT => {
  try {
    return getBridgeContext().logger;
  } catch {
    return {
      debug: (msg: string) => console.debug(msg),
      info: (msg: string) => console.info(msg),
      warn: (msg: string) => console.warn(msg),
      error: (msg: string) => console.error(msg),
    };
  }
};

let testHelperPathOverride: string | null = null;

function getModuleDirname(): string {
  try {
    const url = (0, eval)("import.meta.url") as string;
    return dirname(fileURLToPath(url));
  } catch {
    return "/tmp";
  }
}

function uniquePaths(paths: string[]): string[] {
  return Array.from(new Set(paths));
}

export function resolveMeetingHelperForwardedEnvArgs(
  environment: NodeJS.ProcessEnv = process.env,
): string[] {
  const args: string[] = [];
  for (const key of MEETING_HELPER_FORWARDED_ENV_KEYS) {
    const value = environment[key];
    if (
      typeof value === "string" &&
      MEETING_HELPER_ENV_VALUE_PATTERN.test(value)
    ) {
      args.push("--env", `${key}=${value}`);
    }
  }
  return args;
}

/**
 * `--stall-recovery 0|1` when `BROADIFY_MEETING_STALL_RECOVERY` overrides the
 * helper's default (a camera that delivers no frames is reopened on macOS,
 * only reported on Windows); nothing otherwise.
 */
export function resolveMeetingHelperStallRecoveryArgs(
  environment: NodeJS.ProcessEnv = process.env,
): string[] {
  const value = environment.BROADIFY_MEETING_STALL_RECOVERY;
  return value === "0" || value === "1" ? ["--stall-recovery", value] : [];
}

/**
 * `--camera-uhd-portrait-max-fps <n>` where `camera_uhd_portrait` is released
 * (`getMeetingCameraUhdPortrait`): the highest of its frame rates. Nothing
 * otherwise, which the helper reads as "this host does not capture 4K for a
 * portrait program" (upscale_reason `host`).
 */
export function resolveMeetingHelperCameraUhdPortraitArgs(
  hostPlatform: NodeJS.Platform = platform(),
  host?: MeetingHostT,
): string[] {
  const uhdPortrait = getMeetingCameraUhdPortrait(hostPlatform, host);
  if (!uhdPortrait || uhdPortrait.fps.length === 0) {
    return [];
  }
  return ["--camera-uhd-portrait-max-fps", String(Math.max(...uhdPortrait.fps))];
}

/**
 * Hands the stored camera rotations to a freshly started helper, before it
 * is reported as running - so before any client starts a camera, also after
 * a crash restart (both go through startInternal). Best effort: a refused
 * entry is logged and the others still go in.
 */
export async function pushMeetingCameraRotations(
  client: Pick<MeetingHelperClient, "cameraRotationSet">,
  rotations: MeetingCameraRotationEntryT[],
  logger: Pick<LoggerT, "warn">,
): Promise<void> {
  for (const entry of rotations) {
    try {
      await client.cameraRotationSet({
        stable_key: entry.stable_key,
        rotation: entry.rotation,
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(`[Meeting] Camera rotation could not be handed to the helper: ${message}`);
    }
  }
}

function meetingHelperArgsForLog(args: string[]): string {
  return args
    .map((value, index) => {
      if (index > 0 && args[index - 1] === "--env") {
        const separator = value.indexOf("=");
        const key = separator >= 0 ? value.slice(0, separator) : "invalid";
        return `${key}=<redacted>`;
      }
      return value;
    })
    .join(" ");
}

function resolveMacosMeetingHelperExecutable(appPath: string): string {
  return join(appPath, "Contents", "MacOS", MACOS_MEETING_HELPER_EXECUTABLE_NAME);
}

function findMacosMeetingHelperAppPath(): string | null {
  const resourcesPath = process.resourcesPath;
  const moduleDir = getModuleDirname();
  const candidates = uniquePaths([
    ...(process.env.NODE_ENV === "production" && resourcesPath
      ? [join(resourcesPath, "native", "meeting-helper", MACOS_MEETING_HELPER_APP_NAME)]
      : []),
    join(process.cwd(), "apps/bridge/native/meeting-helper", MACOS_MEETING_HELPER_APP_NAME),
    join(process.cwd(), "native/meeting-helper", MACOS_MEETING_HELPER_APP_NAME),
    join(moduleDir, "../../../native/meeting-helper", MACOS_MEETING_HELPER_APP_NAME),
  ]);

  return candidates.find((candidate) => existsSync(resolveMacosMeetingHelperExecutable(candidate))) ?? null;
}

function readPlistValue(plistPath: string, key: string): string | null {
  try {
    return execFileSync("/usr/libexec/PlistBuddy", ["-c", `Print :${key}`, plistPath], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

function readCodesignTeamId(targetPath: string): string | null {
  const result = spawnSync("codesign", ["-dv", "--verbose=4", targetPath], {
    encoding: "utf8",
  });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  return output.match(/^TeamIdentifier=(.+)$/m)?.[1]?.trim() ?? null;
}

function inspectCodesignStatus(targetPath: string): MeetingHelperIdentityT["codeSignatureStatus"] {
  if (!existsSync(targetPath)) {
    return "missing";
  }
  if (platform() !== "darwin") {
    return "not_checked";
  }
  try {
    execFileSync("codesign", ["--verify", "--strict", "--verbose=2", targetPath], {
      stdio: "ignore",
    });
    return "valid";
  } catch {
    return "invalid";
  }
}

// Both device entitlements are read from a single codesign spawn: under
// hardened runtime a missing key means macOS denies the device silently, so
// the statuses feed startup warnings.
export function inspectDeviceEntitlementStatuses(targetPath: string): {
  camera: EntitlementStatusT;
  microphone: EntitlementStatusT;
} {
  if (!existsSync(targetPath)) {
    return { camera: "missing", microphone: "missing" };
  }
  if (platform() !== "darwin") {
    return { camera: "not_checked", microphone: "not_checked" };
  }
  const result = spawnSync("codesign", ["-d", "--entitlements", ":-", targetPath], {
    encoding: "utf8",
  });
  if (result.status !== 0) {
    return { camera: "invalid", microphone: "invalid" };
  }
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const statusOf = (key: string): EntitlementStatusT =>
    output.includes(key) ? "present" : "missing";
  return {
    camera: statusOf("com.apple.security.device.camera"),
    microphone: statusOf("com.apple.security.device.audio-input"),
  };
}

function inspectMeetingHelperIdentity(helperPath: string): MeetingHelperIdentityT {
  if (platform() !== "darwin") {
    return {
      path: helperPath,
      appPath: null,
      bundleId: null,
      teamId: null,
      codeSignatureStatus: existsSync(helperPath) ? "not_checked" : "missing",
      cameraEntitlementStatus: existsSync(helperPath) ? "not_checked" : "missing",
      microphoneEntitlementStatus: existsSync(helperPath) ? "not_checked" : "missing",
      tccIdentity: null,
    };
  }

  const normalizedPath = resolve(helperPath);
  const marker = `${MACOS_MEETING_HELPER_APP_NAME}/Contents/MacOS/${MACOS_MEETING_HELPER_EXECUTABLE_NAME}`;
  const appPath = normalizedPath.endsWith(marker)
    ? normalizedPath.slice(0, -(`/Contents/MacOS/${MACOS_MEETING_HELPER_EXECUTABLE_NAME}`.length))
    : null;
  const infoPath = appPath ? join(appPath, "Contents", "Info.plist") : null;
  const bundleId = infoPath ? readPlistValue(infoPath, "CFBundleIdentifier") : null;

  const deviceEntitlements = inspectDeviceEntitlementStatuses(helperPath);
  return {
    path: helperPath,
    appPath,
    bundleId,
    teamId: readCodesignTeamId(helperPath),
    codeSignatureStatus: inspectCodesignStatus(helperPath),
    cameraEntitlementStatus: deviceEntitlements.camera,
    microphoneEntitlementStatus: deviceEntitlements.microphone,
    tccIdentity: bundleId ?? null,
  };
}

/**
 * Resolve the native meeting-helper binary path.
 */
export function resolveMeetingHelperPath(): string {
  if (testHelperPathOverride !== null) {
    return testHelperPathOverride;
  }
  const envPath = process.env[HELPER_PATH_ENV];
  if (envPath) {
    return envPath;
  }

  const binaryName = platform() === "win32" ? "meeting-helper.exe" : "meeting-helper";
  const moduleDir = getModuleDirname();
  const resourcesPath = process.resourcesPath;

  if (platform() === "darwin") {
    const appPath = findMacosMeetingHelperAppPath();
    if (appPath) {
      return resolveMacosMeetingHelperExecutable(appPath);
    }
    if (process.env.NODE_ENV === "production" && resourcesPath) {
      return resolveMacosMeetingHelperExecutable(
        join(resourcesPath, "native", "meeting-helper", MACOS_MEETING_HELPER_APP_NAME),
      );
    }
  }

  if (process.env.NODE_ENV === "production" && resourcesPath) {
    return join(resourcesPath, "native", "meeting-helper", binaryName);
  }

  const candidates = uniquePaths([
    join(process.cwd(), "apps/bridge/native/meeting-helper", binaryName),
    join(process.cwd(), "native/meeting-helper", binaryName),
    join(moduleDir, "../../../native/meeting-helper", binaryName),
  ]);

  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

export function resolveMeetingModelsDir(helperPath: string = resolveMeetingHelperPath()): string {
  const envPath = process.env[MODELS_DIR_ENV];
  if (envPath) {
    return envPath;
  }
  const resourcesPath = process.resourcesPath;
  if (process.env.NODE_ENV === "production" && resourcesPath) {
    return join(resourcesPath, "native", "meeting-helper", "models");
  }
  const bundleMarker = ".app/Contents/MacOS/";
  const bundleIndex = helperPath.indexOf(bundleMarker);
  if (bundleIndex !== -1) {
    const bundlePath = helperPath.slice(0, bundleIndex) + ".app";
    return join(dirname(bundlePath), "models");
  }
  return join(dirname(helperPath), "models");
}

/**
 * Test-only path override for resolveMeetingHelperPath.
 *
 * @internal
 */
export function __setMeetingHelperPathForTesting(path: string | null): void {
  testHelperPathOverride = path;
}

/**
 * Find a free localhost TCP port for the MJPEG preview server.
 */
export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address && typeof address === "object") {
        const port = address.port;
        server.close(() => resolve(port));
      } else {
        server.close(() => reject(new Error("Failed to allocate port")));
      }
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseWindowsTcpListenPids(output: string, port: number): number[] {
  const pids = new Set<number>();
  const portPattern = new RegExp(`(?:127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[?::1\\]?|\\[?::\\]?):${port}\\b`, "i");
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!/\bLISTENING\b/i.test(trimmed) || !portPattern.test(trimmed)) {
      continue;
    }
    const pid = Number.parseInt(trimmed.split(/\s+/).at(-1) ?? "", 10);
    if (Number.isInteger(pid) && pid > 0) {
      pids.add(pid);
    }
  }
  return Array.from(pids);
}

export function parseWindowsProcessImageName(output: string): string | null {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const csvLine = lines.find((line) => line.startsWith("\""));
  if (!csvLine) {
    return null;
  }
  const match = /^"([^"]+)"/.exec(csvLine);
  return match?.[1] ?? null;
}

function listTcpListenPids(port: number): number[] {
  if (platform() === "win32") {
    try {
      const output = execFileSync("netstat", ["-ano", "-p", "tcp"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      return parseWindowsTcpListenPids(output, port);
    } catch {
      return [];
    }
  }
  if (platform() !== "darwin") {
    return [];
  }
  try {
    const output = execFileSync(
      "lsof",
      ["-nP", `-tiTCP:${port}`, "-sTCP:LISTEN"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    return output
      .split(/\s+/)
      .map((line) => Number.parseInt(line, 10))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return [];
  }
}

function isMeetingHelperProcess(pid: number): boolean {
  if (platform() === "win32") {
    try {
      const output = execFileSync(
        "tasklist",
        ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      return parseWindowsProcessImageName(output)?.toLowerCase() === "meeting-helper.exe";
    } catch {
      return false;
    }
  }
  if (platform() !== "darwin") {
    return false;
  }
  try {
    const output = execFileSync("lsof", ["-p", String(pid), "-a", "-d", "txt"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return (
      output.includes(MACOS_MEETING_HELPER_APP_NAME) ||
      output.includes(MACOS_MEETING_HELPER_EXECUTABLE_NAME)
    );
  } catch {
    return false;
  }
}

async function waitForProcessExit(pid: number, timeoutMs: number): Promise<boolean> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      process.kill(pid, 0);
      await sleep(50);
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * Release stale native meeting helpers that still own the fixed VCam raw port.
 */
export async function releaseStaleMeetingHelperVcamPort(
  port: number,
  logger: LoggerT = getLogger(),
): Promise<void> {
  const pids = listTcpListenPids(port).filter((pid) => pid !== process.pid);
  for (const pid of pids) {
    if (!isMeetingHelperProcess(pid)) {
      logger.warn(
        `[Meeting] VCam raw port ${port} is owned by non-meeting-helper pid=${pid}; leaving it untouched.`,
      );
      continue;
    }

    logger.warn(
      `[Meeting] Terminating stale meeting helper pid=${pid} on VCam raw port ${port}`,
    );
    try {
      if (platform() === "win32") {
        spawnSync("taskkill", ["/PID", String(pid), "/F"], {
          stdio: ["ignore", "ignore", "ignore"],
          windowsHide: true,
        });
        const exited = await waitForProcessExit(
          pid,
          STALE_HELPER_PORT_RELEASE_TIMEOUT_MS,
        );
        if (!exited) {
          logger.warn(
            `[Meeting] Stale meeting helper pid=${pid} still existed after taskkill.`,
          );
        }
        continue;
      }
      process.kill(pid, "SIGTERM");
      const exited = await waitForProcessExit(pid, STALE_HELPER_PORT_RELEASE_TIMEOUT_MS);
      if (!exited) {
        logger.warn(
          `[Meeting] Stale meeting helper pid=${pid} did not exit after SIGTERM; sending SIGKILL.`,
        );
        process.kill(pid, "SIGKILL");
        await waitForProcessExit(pid, STALE_HELPER_PORT_RELEASE_TIMEOUT_MS);
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(
        `[Meeting] Could not terminate stale meeting helper pid=${pid}: ${message}`,
      );
    }
  }
}

/**
 * Retry control.ping because helper startup can briefly race with socket accept.
 */
async function waitForHelperPing(
  client: MeetingHelperClient,
  maxAttempts: number = HELPER_PING_ATTEMPTS,
  logger: LoggerT = getLogger(),
): Promise<boolean> {
  let lastError: string | null = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      if (await client.pingOrThrow()) {
        return true;
      }
      lastError = "control.ping returned no pong";
    } catch (error: unknown) {
      // Keep the last failure: a bare helper_ping_failed was undiagnosable
      // (ENOENT on the pipe vs. a helper that never answered look identical).
      lastError =
        error instanceof MeetingHelperRequestError
          ? `${error.code}: ${error.message}`
          : error instanceof Error
            ? error.message
            : String(error);
    }
    if (attempt + 1 < maxAttempts) {
      await sleep(HELPER_PING_DELAY_MS);
    }
  }
  logger.debug?.(
    `[Meeting] control.ping failed ${maxAttempts} times; last error: ${lastError ?? "unknown"}`,
  );
  return false;
}

/**
 * Sidecar file the helper mirrors its JSON events into. On macOS the helper
 * is launched through /usr/bin/open, which swallows stdio - this file is the
 * only surviving channel, and its tail is dumped into the bridge log when the
 * helper dies (see handleProcessExit).
 */
function resolveHelperEventLogPath(): string {
  try {
    return join(getBridgeContext().userDataDir, "meeting-helper-events.log");
  } catch {
    return join(tmpdir(), "broadify-meeting-helper-events.log");
  }
}

function readHelperEventLogTail(maxBytes = 4096): string | null {
  try {
    const path = resolveHelperEventLogPath();
    const content = readFileSync(path, "utf8");
    const tail = content.length > maxBytes ? content.slice(-maxBytes) : content;
    const trimmed = tail.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

function resolveControlSocketPath(): string {
  const envPath = process.env[CONTROL_SOCKET_ENV];
  if (envPath) {
    return envPath;
  }
  const suffix = `${process.pid}-${Date.now()}`;
  if (platform() === "win32") {
    return `\\\\.\\pipe\\broadify-meeting-${suffix}`;
  }
  return join(tmpdir(), `broadify-meeting-${suffix}.sock`);
}

/**
 * Read the VCam consumer count from a helper state snapshot. Older helpers
 * without the field report 0 (call detection stays idle, never errors).
 */
function readVcamClientCount(engineState: unknown): number {
  if (engineState && typeof engineState === "object") {
    const value = (engineState as Record<string, unknown>)["vcam_clients"];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return value;
    }
  }
  return 0;
}

/**
 * Native Meeting Helper Manager.
 *
 * Spawns and supervises the C++ meeting-helper process, keeps FrameBus as the
 * data plane and exposes the stable meeting_* relay contract through JSON-RPC.
 */
type MeetingHelperManagerDepsT = {
  /** Where the session is kept across bridge restarts. */
  sessionStore?: Pick<MeetingSessionStore, "save" | "clear" | "load">;
};

export class MeetingHelperManager {
  private readonly sessionStore: Pick<MeetingSessionStore, "save" | "clear" | "load">;
  /**
   * An engine start was asked for and no stop by the operator followed: what
   * is replayed into the helper is also written to disk.
   */
  private sessionActive = false;

  constructor(deps: MeetingHelperManagerDepsT = {}) {
    this.sessionStore = deps.sessionStore ?? new MeetingSessionStore();
  }

  private state: MeetingHelperLifecycleStateT = "stopped";
  private process: ChildProcess | null = null;
  /**
   * The child of the current start attempt. Unlike `process` it stays set
   * after the kill: its exit arrives later and still belongs to this attempt,
   * while the exit of an older child must not touch a newer one.
   */
  private attemptChild: ChildProcess | null = null;
  /** Preview port per `/usr/bin/open` child: identifies the app behind it. */
  private readonly openedPreviewPorts = new WeakMap<ChildProcess, number>();
  /** Children ended by stop(); their exit counts as `stopped`. */
  private readonly stoppedChildren = new WeakSet<ChildProcess>();
  private client: MeetingHelperClient | null = null;
  private port: number | null = null;
  private lastError: string | null = null;
  private statusPollTimer: NodeJS.Timeout | null = null;
  /** Stable projection of the last published status (see status-publish-policy). */
  private lastPublishedProjection: string | null = null;
  private lastPublishedAt: number | null = null;
  /** In-flight guard: a poll tick is skipped while the previous one runs. */
  private statusPollInFlight = false;
  private skippedStatusPolls = 0;
  private startPromise: Promise<MeetingHelperManagerStatusT> | null = null;
  private stdoutBuffer = "";
  /**
   * False while the helper runs behind /usr/bin/open (macOS LaunchServices
   * launch): its stdout is not ours, so its events arrive through
   * `state.get.helper_events` on every status snapshot instead.
   */
  private stdoutConnected = true;
  /** Last helper event seq consumed from `state.get.helper_events`. */
  private lastHelperEventSeq = 0;
  private readyResolver: ((event: ReadyEventT) => void) | null = null;
  private readyRejecter: ((error: Error) => void) | null = null;
  private helperIdentity: MeetingHelperIdentityT | null = null;
  private lastRuntimeBackendStatus: string | null = null;
  private lastStartOptions: MeetingHelperStartOptionsT = {};
  private restartAttempts = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  /** When the armed restart is due (ms since epoch); null without one. */
  private restartDueAt: number | null = null;
  /**
   * The operator was told that the quick restart attempts did not help; told
   * once per series of failures, not on every slow attempt.
   */
  private restartExhaustionAnnounced = false;
  private consecutiveControlFailures = 0;
  /**
   * Helper sections of the last good status read, for `engine_stale`. Tied to
   * the client they were read through, so they never outlive their engine
   * run: every start creates a new client. Dropped when a state change is
   * announced (a command that succeeded, a camera or screen event of the
   * helper): they describe the engine before it. `failingSince` is the time
   * of the first failed read after them.
   */
  private lastHelperRead: {
    client: MeetingHelperClient;
    sections: MeetingHelperSectionsT;
    failingSince: number | null;
  } | null = null;
  private pendingPublishReasons = new Set<string>();
  private publishCoalesceTimer: NodeJS.Timeout | null = null;
  private lastSessionSummary: MeetingSessionSummaryT | null = null;
  private forcedPublishChain: Promise<void> = Promise.resolve();
  private cameraPermissionStatus: string | null = null;
  private lastRunningSince: number | null = null;
  // Conversation Intelligence: hysteresis over engine.vcam_clients. Fed by
  // every getFullStatus (2 s poll, forced publishes, meeting_get_state), reset
  // by the same call once the helper is gone — stop()/handleProcessExit both
  // publish through getFullStatus, so no extra lifecycle wiring is needed.
  private readonly callDetector = new CallDetector();
  private stopping = false;
  private vcamRawBindFailed: string | null = null;
  // Set once the bridge itself is shutting down. The helper usually dies from
  // the process-group SIGTERM BEFORE server.ts reaches stop() (which sets
  // `stopping`), so without this flag that exit is misclassified as a crash
  // and a restart timer is armed mid-shutdown.
  private shutdownRequested = false;
  // Last successful camera calls and merged keyer patches, replayed after a
  // crash restart so the program does not come back without its camera. The
  // webapp's full push restores program sections, but nothing else re-opens
  // the camera devices. Each call is kept with its place in the order the
  // calls were asked for (nextCameraCallOrder): the record follows that
  // order, not the order in which the calls answered.
  private readonly restorableCameraCalls = new Map<
    RestorableCameraMethodT,
    { options: Record<string, unknown>; asked: number }
  >();
  private cameraCallOrder = 0;
  // The place of the newest recorded camera stop in that order.
  private camerasStoppedAt = 0;
  private shouldRestoreVirtualCamera = false;
  private keyerRestoreConfig: Record<string, unknown> | null = null;
  /** The camera as an entry of the bridge's connection list (ADR-0014). */
  readonly cameraConnection = new MeetingCameraConnectionTracker();
  /** The virtual camera as an entry of the bridge's connection list (ADR-0014). */
  readonly virtualCameraConnection = new MeetingVirtualCameraConnectionTracker();
  private readonly cameraRestoreScheduler = new ReconnectScheduler({
    baseMs: CAMERA_RESTORE_RETRY_BASE_MS,
    maxMs: CAMERA_RESTORE_RETRY_MAX_MS,
    jitterRatio: CAMERA_RESTORE_RETRY_JITTER_RATIO,
  });
  /** Bumped whenever the recorded camera calls change; ends a replay in flight. */
  private cameraCallsGeneration = 0;
  /** Camera fields of the last status read, tied to the client they were read through. */
  private lastCameraRead: {
    client: MeetingHelperClient;
    camera: NonNullable<MeetingCameraObservationT["camera"]>;
  } | null = null;
  // Helper processes since the bridge started (status `continuity`). The
  // control-channel kill marks the exit it causes.
  private readonly helperProcess: MeetingContinuityT["helper_process"] = {
    starts: 0,
    exits: { stopped: 0, crashed: 0, control_channel_lost: 0, start_failed: 0 },
  };
  private controlChannelKillPending = false;
  // Hardware-encoder probe of the recorder (ADR-0010). A result or a
  // definitive failure stays for the bridge run (`recordingProbeSettled`); a
  // transient failure is retried by later calls, for at most
  // MEETING_RECORDING_PROBE_MAX_ATTEMPTS runs in total.
  private recordingProbeRun: Promise<MeetingRecordingProbeT | null> | null = null;
  private recordingProbeAttempts = 0;
  private recordingProbeSettled = false;
  private recordingProbe: MeetingRecordingProbeT | null = null;

  /** The only place that moves `state` (table: meeting-helper-lifecycle.ts). */
  private transition(
    event: MeetingHelperLifecycleEventT,
  ): MeetingHelperLifecycleStateT {
    this.state = nextLifecycle(this.state, event);
    return this.state;
  }

  getClient(): MeetingHelperClient | null {
    return this.client;
  }

  /**
   * Hardware video encoders of this machine as the helper's probe mode
   * reports them, or null while they are unknown. The first call runs the
   * probe (its own short-lived helper process: no engine, no device) and
   * waits for it. A transient failure (timeout, launch error) is retried by
   * later calls, in the background: those calls answer null at once instead
   * of waiting again, and the call after a successful retry gets the result.
   * Never rejects. Independent of the engine lifecycle and never part of
   * `start()`, which must stay free of awaits.
   */
  probeRecordingEncoders(): Promise<MeetingRecordingProbeT | null> {
    if (this.recordingProbeSettled) {
      return Promise.resolve(this.recordingProbe);
    }
    const run = this.ensureRecordingProbeAttempt();
    return this.recordingProbeAttempts === 1 ? run : Promise.resolve(null);
  }

  /**
   * Like `probeRecordingEncoders()`, but always waits for the attempt in
   * flight (starting one if none runs), also for a retry: for a caller that
   * must decide on the encoders now, like the recording codec gate. Bounded
   * by the probe's own timeout; null when the attempt fails. Never rejects.
   */
  awaitRecordingProbe(): Promise<MeetingRecordingProbeT | null> {
    if (this.recordingProbeSettled) {
      return Promise.resolve(this.recordingProbe);
    }
    return this.ensureRecordingProbeAttempt();
  }

  /** The probe attempt in flight; starts the next one if none is running. */
  private ensureRecordingProbeAttempt(): Promise<MeetingRecordingProbeT | null> {
    if (!this.recordingProbeRun) {
      this.recordingProbeAttempts += 1;
      this.recordingProbeRun = this.runRecordingProbeAttempt(
        this.recordingProbeAttempts,
      ).catch(() => null);
    }
    return this.recordingProbeRun;
  }

  private async runRecordingProbeAttempt(
    attempt: number,
  ): Promise<MeetingRecordingProbeT | null> {
    let outcome: MeetingRecordingProbeOutcomeT;
    try {
      outcome = await runMeetingRecordingProbe(resolveMeetingHelperPath());
    } catch {
      outcome = { ok: false, reason: "spawn_failed" };
    }
    this.recordingProbeRun = null;
    if (!outcome.ok) {
      const retry =
        isTransientMeetingRecordingProbeFailure(outcome.reason) &&
        attempt < MEETING_RECORDING_PROBE_MAX_ATTEMPTS;
      this.recordingProbeSettled = !retry;
      getLogger().warn(
        retry
          ? `[Meeting] Recording encoder probe failed (${outcome.reason}), attempt ${attempt}/${MEETING_RECORDING_PROBE_MAX_ATTEMPTS}; retrying on the next status request.`
          : `[Meeting] Recording encoder probe failed (${outcome.reason}); recording formats are not advertised.`,
      );
      return null;
    }
    this.recordingProbeSettled = true;
    this.recordingProbe = outcome.probe;
    const codecs = outcome.probe.encoders.map((encoder) => encoder.codec);
    getLogger().info(
      `[Meeting] Recording encoder probe: backend=${outcome.probe.backend} hardware_codecs=${Array.from(new Set(codecs)).join(",") || "none"}`,
    );
    return outcome.probe;
  }

  /**
   * Result of `probeRecordingEncoders()` if it has already succeeded, without
   * starting or waiting for the probe; null otherwise.
   */
  getRecordingProbe(): MeetingRecordingProbeT | null {
    return this.recordingProbe;
  }

  /**
   * Where the encoder probe stands (`capabilities.meeting.recording_probe`):
   * `done` with a result, `failed` when it settled without one for this
   * bridge run, `pending` otherwise - not started, running, or a transient
   * failure with attempts left that the next `probeRecordingEncoders()` call
   * retries.
   */
  getRecordingProbeState(): MeetingRecordingProbeStateT {
    if (!this.recordingProbeSettled) {
      return "pending";
    }
    return this.recordingProbe ? "done" : "failed";
  }

  /**
   * The place of a camera call in the order the calls are asked for. Taken
   * right before the call is handed to the helper client and passed to
   * noteCameraCall / noteCameraStopped when the call has answered.
   *
   * The helper goes by the order in which it was asked: a camera start does
   * not undo a cut that was made while its camera opened. Such a start
   * answers after the cut, so the order of the answers is not the order the
   * record has to follow.
   */
  nextCameraCallOrder(): number {
    this.cameraCallOrder += 1;
    return this.cameraCallOrder;
  }

  /**
   * Record a successful camera call for replay after a crash restart; the
   * calls it makes stale are dropped (RESTORABLE_CAMERA_METHODS_CLEARED_BY).
   *
   * `asked` is the call's place in the order the calls were asked for
   * (nextCameraCallOrder); without it the call counts as asked now. The
   * record ends up as if the calls had answered in that order: a call drops
   * only what was asked before it, and is itself dropped when a stop, a call
   * of its kind or a call that makes it stale was asked after it and is
   * recorded already. Returns whether the call was recorded.
   */
  noteCameraCall(
    method: RestorableCameraMethodT,
    options: Record<string, unknown>,
    asked: number = this.nextCameraCallOrder(),
  ): boolean {
    if (asked < this.camerasStoppedAt) {
      return false;
    }
    for (const [recorded, entry] of this.restorableCameraCalls) {
      if (
        entry.asked > asked &&
        (recorded === method ||
          RESTORABLE_CAMERA_METHODS_CLEARED_BY[recorded].includes(method))
      ) {
        return false;
      }
    }
    for (const stale of RESTORABLE_CAMERA_METHODS_CLEARED_BY[method]) {
      const entry = this.restorableCameraCalls.get(stale);
      if (entry && entry.asked < asked) {
        this.restorableCameraCalls.delete(stale);
      }
    }
    this.restorableCameraCalls.set(method, { options, asked });
    this.cameraRecordChanged();
    return true;
  }

  /**
   * Record the program camera a camera set answered with, as the program
   * choice the replay makes after that set. `setAsked` is the place of the
   * set's call in the order the calls were asked for.
   *
   * The helper read that camera when the set stood. A cut that is recorded
   * already was answered before the set, so the helper made it before the set
   * stood: the answered camera is the program as of that cut and the set (it
   * is the cut's camera, or the set closed that camera). It replaces the cut
   * and takes its place, or the place of the set when no cut was made beside
   * it, never a new one. What the helper runs after the set stays the newer
   * choice that way, also when it was asked for while the set still opened:
   * a cut to a camera of the set waits in the client until the set stands, a
   * start or a select is the helper's next job. A start among them takes the
   * program in the helper only when no cut was made since it was asked for,
   * which is what the place of the replaced cut says here.
   *
   * Not recorded when the set is not the recorded one (a stop or a newer set
   * was asked after it), or when a start or a select with a later place is
   * recorded already: it ran after the set and defines the program. Returns
   * whether it was recorded.
   */
  noteCameraSetProgram(options: Record<string, unknown>, setAsked: number): boolean {
    if (this.restorableCameraCalls.get("cameraOpenSet")?.asked !== setAsked) {
      return false;
    }
    // Recording the set dropped the cuts that were asked before it: a cut
    // that is recorded was asked after the set.
    const cut = this.restorableCameraCalls.get("cameraProgramSelect");
    return this.noteCameraCall("cameraProgramSelect", options, cut?.asked ?? setAsked);
  }

  /** The recorded replay calls, in replay order (for tests and diagnostics). */
  restorableCameraCallMethods(): RestorableCameraMethodT[] {
    return RESTORABLE_CAMERA_METHOD_ORDER.filter((method) =>
      this.restorableCameraCalls.has(method),
    );
  }

  /**
   * Record a camera stop: nothing that was asked before it is replayed, also
   * when its answer comes after the stop's (a camera start whose job was
   * done when the stop reached the helper). `asked` as in noteCameraCall.
   */
  noteCameraStopped(asked: number = this.nextCameraCallOrder()): void {
    this.camerasStoppedAt = Math.max(this.camerasStoppedAt, asked);
    for (const [recorded, entry] of this.restorableCameraCalls) {
      if (entry.asked < asked) {
        this.restorableCameraCalls.delete(recorded);
      }
    }
    this.cameraRecordChanged();
  }

  /**
   * The recorded camera calls changed through a call of the operator: a
   * pending retry of the older record is over, the connection list and the
   * session on disk follow.
   */
  private cameraRecordChanged(): void {
    this.cancelCameraRestoreRetry();
    this.noteCameraConnection();
    this.persistSession();
  }

  /** What is replayed into a helper, as it goes to disk. */
  private buildSession(): MeetingSessionT {
    const cameraCalls: MeetingSessionT["camera_calls"] = {};
    for (const method of RESTORABLE_CAMERA_METHOD_ORDER) {
      const options = this.restorableCameraCalls.get(method)?.options;
      if (options) {
        cameraCalls[method] = options;
      }
    }
    return {
      start_options: { ...this.lastStartOptions },
      camera_calls: cameraCalls,
      keyer_config: this.keyerRestoreConfig,
      virtual_camera: this.shouldRestoreVirtualCamera,
    };
  }

  /** Write the session to disk; a no-op while no engine session is wanted. */
  private persistSession(): void {
    if (!this.sessionActive || this.shutdownRequested) {
      return;
    }
    void this.sessionStore.save(this.buildSession());
  }

  /**
   * At the bridge's start: bring back the session of the last bridge run when
   * it had a camera on air (ADR-0014; decision of 2026-12-12: a camera that
   * ran comes back on its own, also without a browser). A session the
   * operator stopped left no file. An engine that ran without a camera is not
   * started: nothing was on air.
   *
   * A helper that does not start is tried again like after a crash.
   */
  async restoreOnBoot(): Promise<void> {
    const session = await this.sessionStore.load();
    if (
      !session ||
      !isCameraWantedInSession(session) ||
      this.shutdownRequested ||
      this.state !== "stopped" ||
      this.startPromise
    ) {
      return;
    }
    getLogger().info(
      "[Meeting] Restoring the meeting session of the last bridge run (camera was on)",
    );
    this.restorableCameraCalls.clear();
    for (const method of RESTORABLE_CAMERA_METHOD_ORDER) {
      const options = session.camera_calls[method];
      if (options) {
        // The file keeps the calls in replay order; they take their places in
        // that order, before anything that is asked for in this run.
        this.restorableCameraCalls.set(method, {
          options,
          asked: this.nextCameraCallOrder(),
        });
      }
    }
    this.keyerRestoreConfig = session.keyer_config;
    this.shouldRestoreVirtualCamera = session.virtual_camera;

    let running = false;
    try {
      running = (await this.start(session.start_options)).state === "running";
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      getLogger().warn(`[Meeting] Restoring the meeting session failed: ${message}`);
    }
    if (running) {
      await this.restoreRuntimeConfig();
      await this.publishStatus("engine_restored_on_start", true);
      return;
    }
    // The start moved the state on; the check above no longer describes it.
    const stateAfterStart: MeetingHelperLifecycleStateT = this.getStatus().state;
    if (stateAfterStart === "error") {
      this.scheduleRestart();
    }
    this.noteCameraConnection();
  }

  /** Tell the connection list what the manager knows about the camera now. */
  private noteCameraConnection(): void {
    const wanted = CAMERA_WANTED_METHODS.some((method) =>
      this.restorableCameraCalls.has(method),
    );
    const running = this.state === "running";
    // While attempt N is scheduled or runs, N - 1 attempts have failed.
    const restartPending = this.restartTimer !== null || this.startPromise !== null;
    const read = this.lastCameraRead;
    this.cameraConnection.observe({
      wanted,
      helper: this.state,
      helperError: this.lastError,
      restartAttempt: running
        ? 0
        : Math.max(0, this.restartAttempts - (restartPending ? 1 : 0)),
      restartDueAt: this.restartDueAt,
      camera: running && read && read.client === this.client ? read.camera : null,
      cameraRetryAttempt: Math.max(
        0,
        this.cameraRestoreScheduler.attempt -
          (this.cameraRestoreScheduler.isArmed() ? 1 : 0),
      ),
      cameraRetryDueAt: this.cameraRestoreScheduler.getNextRetryAt(),
      target: wanted ? this.resolveCameraTarget() : null,
    });
    // Whatever moves the camera's entry (the helper's lifecycle, a status
    // read) moves the virtual camera's too.
    this.noteVirtualCameraConnection();
  }

  /** Tell the connection list what the manager knows about the virtual camera now. */
  private noteVirtualCameraConnection(): void {
    const running = this.state === "running";
    const restartPending = this.restartTimer !== null || this.startPromise !== null;
    const read = this.lastHelperRead;
    this.virtualCameraConnection.observe({
      wanted: this.shouldRestoreVirtualCamera,
      helper: this.state,
      helperError: this.lastError,
      restartAttempt: running
        ? 0
        : Math.max(0, this.restartAttempts - (restartPending ? 1 : 0)),
      restartDueAt: this.restartDueAt,
      status:
        running && read && read.client === this.client
          ? readVirtualCameraReadiness(read.sections.virtualCamera)
          : null,
    });
  }

  /** The camera the recorded calls put on air, as far as they name it. */
  private resolveCameraTarget(): MeetingCameraObservationT["target"] {
    const options = (
      this.restorableCameraCalls.get("cameraProgramSelect") ??
      this.restorableCameraCalls.get("cameraStart") ??
      this.restorableCameraCalls.get("cameraSelect")
    )?.options;
    if (!options) {
      return null;
    }
    const stableKey = options.stable_key;
    const cameraIndex = options.camera_index;
    const target: NonNullable<MeetingCameraObservationT["target"]> = {};
    if (typeof stableKey === "string" && stableKey.length > 0) {
      target.stable_key = stableKey;
    }
    if (typeof cameraIndex === "number" && Number.isInteger(cameraIndex)) {
      target.camera_index = cameraIndex;
    }
    return target.stable_key !== undefined || target.camera_index !== undefined
      ? target
      : null;
  }

  /**
   * Replay the recorded camera calls into the helper, in their order.
   *
   * @returns False when a call failed or the recorded calls changed meanwhile.
   */
  private async replayCameraCalls(client: MeetingHelperClient): Promise<boolean> {
    const generation = this.cameraCallsGeneration;
    let complete = true;
    for (const method of RESTORABLE_CAMERA_METHOD_ORDER) {
      if (generation !== this.cameraCallsGeneration || this.client !== client) {
        return false;
      }
      const options = this.restorableCameraCalls.get(method)?.options;
      if (!options) {
        continue;
      }
      try {
        await client[method](options);
      } catch (error: unknown) {
        complete = false;
        const message = error instanceof Error ? error.message : String(error);
        getLogger().warn(
          `[Meeting] Restore of ${method} after helper restart failed: ${message}`,
        );
      }
    }
    return complete;
  }

  /** Try the camera replay again later, with a growing wait, until it works. */
  private scheduleCameraRestoreRetry(client: MeetingHelperClient): void {
    if (this.shutdownRequested || this.stopping) {
      return;
    }
    const generation = this.cameraCallsGeneration;
    this.cameraRestoreScheduler.schedule(async () => {
      if (
        generation !== this.cameraCallsGeneration ||
        this.client !== client ||
        this.state !== "running"
      ) {
        return;
      }
      this.noteCameraConnection();
      const restored = await this.replayCameraCalls(client);
      if (generation !== this.cameraCallsGeneration || this.client !== client) {
        return;
      }
      if (restored) {
        getLogger().info(
          `[Meeting] Camera restored after ${this.cameraRestoreScheduler.attempt} attempt(s)`,
        );
        this.cameraRestoreScheduler.reset();
        this.requestStatusPublish("camera_restored");
      } else {
        this.scheduleCameraRestoreRetry(client);
      }
      this.noteCameraConnection();
    });
    this.noteCameraConnection();
  }

  private cancelCameraRestoreRetry(): void {
    this.cameraCallsGeneration += 1;
    this.cameraRestoreScheduler.reset();
  }

  noteVirtualCameraStarted(): void {
    this.shouldRestoreVirtualCamera = true;
    this.noteVirtualCameraConnection();
    this.persistSession();
  }

  noteVirtualCameraStopped(): void {
    this.shouldRestoreVirtualCamera = false;
    this.noteVirtualCameraConnection();
    this.persistSession();
  }

  /** Merge a successful keyer patch into the replayable keyer config. */
  noteKeyerConfigured(patch: Record<string, unknown>): void {
    this.keyerRestoreConfig = { ...(this.keyerRestoreConfig ?? {}), ...patch };
    this.persistSession();
  }

  /**
   * Replay the last known camera/keyer configuration into a freshly
   * restarted helper. Best effort: a failed replay is logged, not fatal -
   * the operator can still fix it manually, which without this would be the
   * only option.
   *
   * The keyer goes first: the helper plans the camera capture with keying in
   * mind (keying runs up to 1080p), so a camera replayed before it would be
   * opened in 4K (portrait from an upright 4K camera) and at once opened
   * again at 1080p by the keyer patch.
   */
  private async restoreRuntimeConfig(): Promise<void> {
    const client = this.client;
    if (!client) {
      return;
    }
    const keyerConfig = this.resolveKeyerRestoreConfig();
    if (keyerConfig) {
      try {
        await client.keyerConfigure(keyerConfig);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        getLogger().warn(
          `[Meeting] Restore of keyer config after helper restart failed: ${message}`,
        );
      }
    }
    const cameraRestored = await this.replayCameraCalls(client);
    if (!cameraRestored && this.client === client && this.state === "running") {
      this.scheduleCameraRestoreRetry(client);
    }
    if (this.shouldRestoreVirtualCamera) {
      try {
        await client.virtualCameraStart({ allowElevation: false });
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        getLogger().warn(
          `[Meeting] Restore of virtual camera after helper restart failed: ${message}`,
        );
      }
    }
  }

  /**
   * The keyer config to replay, held to the keying size and frame-rate
   * limits like a `meeting_keyer_configure` (`findKeyerResolutionExcess`,
   * then `findKeyerFpsExcess`). The config can stem from another engine: a
   * user start during crash recovery spawns the helper with its own format
   * and replays nothing, and the config noted before the crash stays until
   * the web app pushes its own. A later crash replays it with keying off
   * rather than keying a program it cannot hold.
   */
  private resolveKeyerRestoreConfig(): Record<string, unknown> | null {
    const config = this.keyerRestoreConfig;
    if (config?.enabled !== true) {
      return config;
    }
    const programFormat = this.getProgramFormat();
    const limits = getMeetingProgramFormatLimits();
    const resolutionExcess = findKeyerResolutionExcess(programFormat, limits);
    const fpsExcess = resolutionExcess
      ? null
      : findKeyerFpsExcess(programFormat, limits);
    if (resolutionExcess) {
      getLogger().warn(
        `[Meeting] Keying is not restored after the helper restart: the program has ${resolutionExcess.program_height} lines, keying runs at up to ${resolutionExcess.keyer_max_height}.`,
      );
    } else if (fpsExcess) {
      getLogger().warn(
        `[Meeting] Keying is not restored after the helper restart: the program runs at ${fpsExcess.program_fps} fps, keying at up to ${fpsExcess.keyer_max_fps} fps.`,
      );
    } else {
      return config;
    }
    this.keyerRestoreConfig = { ...config, enabled: false };
    return this.keyerRestoreConfig;
  }

  getFramebusName(): string {
    return process.env[FRAMEBUS_NAME_ENV] || DEFAULT_MEETING_FRAMEBUS_NAME;
  }

  getStatus(): MeetingHelperManagerStatusT {
    return {
      state: this.state,
      platform: platform(),
      port: this.port,
      pid: this.process?.pid ?? null,
      framebusName: this.getFramebusName(),
      previewPath: "/preview.mjpg",
      virtualCamera: getVcamHelperStatus({ framebusName: this.getFramebusName() }),
      helper: this.helperIdentity ?? inspectMeetingHelperIdentity(resolveMeetingHelperPath()),
      lastError: this.lastError,
      program_format: this.getProgramFormat(),
    };
  }

  /**
   * Geometry of the running engine, or null while it is not running. Derived
   * from the options of the start that produced the current helper process -
   * the same options a crash-recovery restart replays.
   */
  getProgramFormat(): MeetingProgramFormatT | null {
    if (this.state !== "running") {
      return null;
    }
    return resolveMeetingProgramFormat(this.lastStartOptions);
  }

  isRunning(): boolean {
    return this.state === "running" && this.client !== null;
  }

  /**
   * The start that a `start()` issued right now would join instead of spawning
   * the helper with its own options: a user start or a crash-recovery restart
   * that is still in flight. Null when there is none, and null while the
   * engine runs (`start()` is a no-op then).
   *
   * Read-only: unlike `start()` this joins nothing and leaves the restart
   * timer and the attempt counter alone, so a caller can wait for the start in
   * flight without changing what happens to it.
   */
  getPendingStart(): MeetingHelperPendingStartT | null {
    if (this.state === "running" || !this.startPromise) {
      return null;
    }
    return {
      format: resolveMeetingProgramFormat(this.lastStartOptions),
      settled: this.startPromise,
    };
  }

  /**
   * Starts the helper, or joins the start that is already in flight; a no-op
   * while the engine runs.
   *
   * Must stay free of awaits: the checks and the claim of the start
   * (`startPromise`) are one synchronous step. `meeting_engine_start` decides
   * on `isRunning()` and `getPendingStart()` in the same tick and relies on
   * getting exactly the start it decided on.
   */
  async start(
    options: MeetingHelperStartOptionsT = {},
  ): Promise<MeetingHelperManagerStatusT> {
    // A user-initiated start supersedes any crash-recovery in flight.
    this.clearRestartTimer();
    this.restartAttempts = 0;
    this.restartExhaustionAnnounced = false;
    if (this.state === "running") {
      return this.getStatus();
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    // Only a start that actually spawns the helper may replace the options:
    // they are what `program_format` reports and what a crash-recovery
    // restart replays, so a no-op start must not change them.
    this.lastStartOptions = options;
    this.sessionActive = true;
    this.persistSession();
    this.startPromise = this.startInternal(options).finally(() => {
      this.startPromise = null;
      this.noteCameraConnection();
    });
    this.noteCameraConnection();
    return this.startPromise;
  }

  /**
   * Mark the whole bridge as shutting down. Must be called FIRST in the
   * server shutdown path: from here on a helper exit is never treated as a
   * crash and no restart is scheduled.
   */
  beginShutdown(): void {
    this.shutdownRequested = true;
    this.clearRestartTimer();
    this.cameraRestoreScheduler.cancel();
    this.clearPendingStatusPublish();
  }

  async stop(): Promise<MeetingHelperManagerStatusT> {
    // Intentional stop: no crash-recovery restart for the resulting exit,
    // and nothing to replay for the next session.
    this.stopping = true;
    this.clearRestartTimer();
    this.restartAttempts = 0;
    this.restartExhaustionAnnounced = false;
    // A stop by the operator ends the session for good. The bridge's own
    // shutdown also stops the helper, but keeps the session on disk: the
    // camera comes back with the bridge.
    this.sessionActive = false;
    if (!this.shutdownRequested) {
      void this.sessionStore.clear();
    }
    this.restorableCameraCalls.clear();
    this.cancelCameraRestoreRetry();
    this.shouldRestoreVirtualCamera = false;
    this.keyerRestoreConfig = null;
    this.cameraPermissionStatus = null;
    this.clearPendingStatusPublish();
    this.stopStatusPolling();
    const client = this.client;
    if (client) {
      // Finalize an in-flight recording before shutting the helper down: a
      // killed writer leaves an MP4 without its moov atom, i.e. an unplayable
      // file. recording.stop is a fast no-op when nothing is recording.
      try {
        await client.recordingStop();
      } catch {
        // Best effort - the helper-side shutdown handler finalizes too.
      }
      try {
        await client.shutdown();
        await sleep(150);
      } catch {
        // Fall back to process termination below.
      }
    }
    this.killProcess();
    this.client = null;
    this.port = null;
    this.transition("stop");
    this.lastRuntimeBackendStatus = null;
    this.stopping = false;
    this.lastCameraRead = null;
    await this.publishStatus("engine_stopped", true);
    return this.getStatus();
  }

  /** The bridge's continuity counters; reading changes nothing. */
  getContinuity(): MeetingContinuityT {
    return {
      helper_process: {
        starts: this.helperProcess.starts,
        exits: { ...this.helperProcess.exits },
      },
    };
  }

  /**
   * GET /meeting/continuity: the bridge's counters and a fresh state.get of
   * the helper's. Diagnostics only: a failed read is reported, it does not
   * count against the control channel.
   */
  async getContinuityDiagnostics(): Promise<MeetingContinuityDiagnosticsT> {
    const counters = this.getContinuity();
    const client = this.client;
    if (!client || this.state !== "running") {
      return { ...counters, helper: null };
    }
    try {
      const helper = (await client.getState()).continuity;
      return {
        ...counters,
        // An older helper reports none.
        helper:
          helper && typeof helper === "object"
            ? (helper as MeetingHelperContinuityT)
            : null,
      };
    } catch (error: unknown) {
      return {
        ...counters,
        helper: null,
        helper_error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async getFullStatus(): Promise<MeetingStatusT> {
    const client = this.client;
    if (!client || this.state !== "running") {
      this.applyCallDetectorEvents(this.callDetector.reset(Date.now()));
      return this.composeStatus(this.emptyHelperSections());
    }
    // The engine can stop, exit or be replaced while it is read. What was
    // read, or why the read failed, then describes an engine that is gone,
    // and its lifecycle event is already published: report the engine as it
    // is now instead.
    const engineGone = (): boolean =>
      this.client !== client || this.state !== "running";
    try {
      const [engineState, framebus, keyer, recordingResult, virtualCamera] =
        await Promise.all([
          client.getState(
            this.stdoutConnected
              ? undefined
              : { events_after_seq: this.lastHelperEventSeq },
          ),
          client.framebusStatus(),
          client.keyerGet(),
          // Best effort: a failing recording.status must not take down the whole
          // snapshot (and older helpers may not implement the RPC).
          client.recordingStatus().catch(() => null),
          // Windows: output.vcam.status (active/supported/last_error);
          // macOS: system-extension status. Best effort like recording.
          client.virtualCameraStatus().catch(() => null),
        ]);
      if (engineGone()) {
        return this.getFullStatus();
      }
      const recordingRaw = recordingResult?.recording;
      const recording =
        recordingRaw && typeof recordingRaw === "object"
          ? (recordingRaw as Record<string, unknown>)
          : null;
      this.consecutiveControlFailures = 0;
      this.consumeHelperEvents(engineState);
      this.applyCallDetectorEvents(
        this.callDetector.observeClientCount(
          readVcamClientCount(engineState),
          Date.now(),
        ),
      );
      const permission =
        typeof engineState.camera_permission_status === "string"
          ? engineState.camera_permission_status
          : this.cameraPermissionStatus;
      const sections: MeetingHelperSectionsT = {
        engine: {
          ...engineState,
          camera_permission_status: permission ?? undefined,
        },
        framebus,
        keyer: keyer as MeetingStatusT["keyer"],
        recording,
        virtualCamera:
          virtualCamera && typeof virtualCamera === "object"
            ? virtualCamera
            : undefined,
        camera_permission_status: permission ?? null,
      };
      this.lastHelperRead = { client, sections, failingSince: null };
      this.lastCameraRead = {
        client,
        camera: {
          running: engineState.camera_running === true,
          stalled: engineState.camera_stalled === true,
          lastError:
            typeof engineState.camera_last_error === "string" &&
            engineState.camera_last_error.length > 0
              ? engineState.camera_last_error
              : null,
        },
      };
      return this.composeStatus(sections);
    } catch (error: unknown) {
      if (engineGone()) {
        return this.getFullStatus();
      }
      const message = error instanceof Error ? error.message : String(error);
      if (
        error instanceof MeetingHelperRequestError &&
        (error.code === HELPER_NOT_REACHABLE_CODE || error.code === "timeout")
      ) {
        this.noteControlChannelFailure(message);
      }
      // Transient control failure: the engine state is unknown, not absent.
      // Keep what the helper last said and mark it stale (and keep the call
      // state: a helper that comes back within the falling hysteresis
      // continues the same call).
      return this.composeStatus(this.keptHelperSections(client), message);
    }
  }

  /**
   * Helper sections of a status whose read failed: those of the last good
   * read of this engine run, for ENGINE_STALE_HOLD_MS from the first failed
   * read after it. Without such a read, and after that time, none, as
   * before.
   */
  private keptHelperSections(
    client: MeetingHelperClient,
  ): MeetingHelperSectionsT {
    const lastRead = this.lastHelperRead;
    if (lastRead?.client !== client) {
      return this.emptyHelperSections();
    }
    const now = Date.now();
    lastRead.failingSince ??= now;
    return now - lastRead.failingSince <= ENGINE_STALE_HOLD_MS
      ? lastRead.sections
      : this.emptyHelperSections();
  }

  /** Helper sections of a status without a helper answer. */
  private emptyHelperSections(): MeetingHelperSectionsT {
    return {
      engine: null,
      recording: null,
      camera_permission_status: this.cameraPermissionStatus,
    };
  }

  /**
   * The status around its helper sections. `engineError` marks them as not
   * read for this snapshot (`engine_stale`).
   */
  private composeStatus(
    sections: MeetingHelperSectionsT,
    engineError?: string,
  ): MeetingStatusT {
    const manager = this.getStatus();
    return {
      platform: platform(),
      manager,
      ...sections,
      engine_stale: engineError !== undefined,
      ...(engineError !== undefined ? { engineError } : {}),
      call: this.buildCallStatus(),
      content_source: meetingContentSourceState.snapshot(),
      program_format: manager.program_format,
      continuity: this.getContinuity(),
    };
  }

  /**
   * Stable call projection for the status snapshot. Both fields are
   * projection-stable (no per-tick churn), so every detector transition
   * reaches clients immediately via the projection_changed publish path.
   */
  private buildCallStatus(): MeetingStatusT["call"] {
    const snapshot = this.callDetector.snapshot();
    return { active: snapshot.active, call_id: snapshot.callId };
  }

  private applyCallDetectorEvents(events: CallDetectorEventT[]): void {
    for (const event of events) {
      if (event.type === "call_started") {
        getLogger().info(
          `[Meeting] Call detected (call_id: ${event.callId})`,
        );
        graphicsUsageRecorder.recordCallStarted(event.callId, event.at);
        ciSessionCoordinator.noteCallStarted(event.callId, event.at);
      } else {
        getLogger().info(
          `[Meeting] Call ended (call_id: ${event.callId}, reason: ${event.reason})`,
        );
        graphicsUsageRecorder.recordCallEnded(
          event.callId,
          event.reason,
          event.at,
        );
        ciSessionCoordinator.noteCallEnded(
          event.callId,
          event.at,
          event.reason,
        );
      }
    }
  }

  /**
   * Liveness for a helper whose PROCESS is alive but whose control channel is
   * gone (Windows: the pipe thread died after a CreateNamedPipe failure, so
   * every RPC is ENOENT forever while the exit-bound restart logic never
   * fires). Carried by the existing 2 s status poll: after
   * HELPER_CONTROL_CHANNEL_LOST_THRESHOLD consecutive connect-level failures
   * the process is killed, and the regular exit handler runs the bounded
   * crash restart. Any successful snapshot resets the counter.
   */
  private noteControlChannelFailure(detail: string): void {
    if (this.state !== "running" || !this.process) {
      return;
    }
    this.consecutiveControlFailures += 1;
    if (this.consecutiveControlFailures < HELPER_CONTROL_CHANNEL_LOST_THRESHOLD) {
      return;
    }
    this.consecutiveControlFailures = 0;
    const pid = this.process.pid ?? "unknown";
    const message = `Meeting helper control channel lost (${HELPER_CONTROL_CHANNEL_LOST_THRESHOLD} consecutive failures, pid ${pid}): ${detail}`;
    this.lastError = message;
    getLogger().warn(`[Meeting] ${message}; killing helper for restart`);
    publishMeetingErrorEvent("helper_control_channel_lost", message);
    // Stop polling now: the kill takes up to 3 s and the exit handler must
    // be the one to classify the crash and schedule the restart.
    this.stopStatusPolling();
    this.controlChannelKillPending = true;
    this.killProcess();
  }

  private async startInternal(
    options: MeetingHelperStartOptionsT,
  ): Promise<MeetingHelperManagerStatusT> {
    const logger = getLogger();
    this.transition("start");
    this.attemptChild = null;
    const helperPath = resolveMeetingHelperPath();
    if (!existsSync(helperPath)) {
      this.helperIdentity = inspectMeetingHelperIdentity(helperPath);
      this.transition("fail");
      this.lastError = "Meeting helper is not installed.";
      logger.debug?.(`[Meeting] Helper not found at ${helperPath}`);
      publishMeetingErrorEvent("helper_missing", this.lastError);
      return this.getStatus();
    }
    this.helperIdentity = inspectMeetingHelperIdentity(helperPath);
    logger.info(
      `[Meeting] Helper identity: bundleId=${this.helperIdentity.bundleId ?? "none"} tccIdentity=${this.helperIdentity.tccIdentity ?? "none"} codeSignature=${this.helperIdentity.codeSignatureStatus} cameraEntitlement=${this.helperIdentity.cameraEntitlementStatus} microphoneEntitlement=${this.helperIdentity.microphoneEntitlementStatus} teamId=${this.helperIdentity.teamId ?? "none"}`,
    );
    if (
      platform() === "darwin" &&
      this.helperIdentity.codeSignatureStatus !== "valid"
    ) {
      logger.warn(
        `[Meeting] Helper code signature is ${this.helperIdentity.codeSignatureStatus}; macOS camera permission prompts may be denied or hidden.`,
      );
      publishMeetingErrorEvent(
        "helper_codesign_invalid",
        "Meeting helper code signature is invalid; macOS camera permission cannot be requested reliably.",
      );
    }
    const warnOnMissingEntitlement = (
      device: "camera" | "microphone",
      status: EntitlementStatusT,
    ): void => {
      if (platform() !== "darwin" || status === "present") {
        return;
      }
      logger.warn(
        `[Meeting] Helper ${device} entitlement is ${status}; macOS may deny ${device} access without showing a permission prompt.`,
      );
      publishMeetingErrorEvent(
        `helper_${device}_entitlement_missing`,
        `Meeting helper is missing the macOS ${device} entitlement; ${device} permission cannot be requested reliably.`,
      );
    };
    warnOnMissingEntitlement("camera", this.helperIdentity.cameraEntitlementStatus);
    warnOnMissingEntitlement(
      "microphone",
      this.helperIdentity.microphoneEntitlementStatus,
    );
    const modelsDir = resolveMeetingModelsDir(helperPath);
    const requiredModelPath =
      platform() === "darwin"
        ? join(modelsDir, "MODNet.mlpackage")
        : platform() === "win32"
          ? join(modelsDir, "modnet.onnx")
          : null;
    if (requiredModelPath !== null && !existsSync(requiredModelPath)) {
      this.transition("fail");
      this.lastError = `Meeting keyer model not found at ${requiredModelPath}`;
      publishMeetingErrorEvent("keyer_model_missing", this.lastError);
      logger.error(`[Meeting] ${this.lastError}`);
      return this.getStatus();
    }
    logger.info(
      `[Meeting] Models directory resolved: ${modelsDir}${requiredModelPath ? ` model=${requiredModelPath}` : ""}`,
    );

    this.lastError = null;
    this.stdoutBuffer = "";
    this.vcamRawBindFailed = null;

    try {
      const port = await findFreePort();
      const controlSocketPath = resolveControlSocketPath();
      this.port = port;

      const { width, height, fps } = resolveMeetingProgramFormat(options);
      const args = [
        "--run",
        "--parent-pid",
        String(process.pid),
        "--preview-port",
        String(port),
        "--control-socket",
        controlSocketPath,
        "--framebus-name",
        this.getFramebusName(),
        "--vcam-frame-port",
        String(DEFAULT_MEETING_VCAM_FRAME_PORT),
        "--width",
        String(width),
        "--height",
        String(height),
        "--fps",
        String(fps),
        "--models-dir",
        modelsDir,
        "--event-log",
        resolveHelperEventLogPath(),
        ...resolveMeetingHelperCameraUhdPortraitArgs(),
        ...resolveMeetingHelperStallRecoveryArgs(),
        ...resolveMeetingHelperForwardedEnvArgs(),
      ];

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        MEETING_FRAMEBUS_NAME: this.getFramebusName(),
        MEETING_VCAM_FRAME_PORT: String(DEFAULT_MEETING_VCAM_FRAME_PORT),
        MEETING_CONTROL_SOCKET: controlSocketPath,
        MEETING_PREVIEW_PORT: String(port),
        MEETING_FRAME_WIDTH: String(width),
        MEETING_FRAME_HEIGHT: String(height),
        MEETING_FRAME_FPS: String(fps),
        MEETING_MODELS_DIR: modelsDir,
        MEETING_EVENT_LOG: resolveHelperEventLogPath(),
        MEETING_VCAM_NATIVE_AVAILABLE: isVcamExtensionAvailable() ? "1" : "0",
      };

      await releaseStaleMeetingHelperVcamPort(DEFAULT_MEETING_VCAM_FRAME_PORT, logger);

      // A stop during the preparation: nothing is spawned yet, and nothing may be.
      if (this.state !== "starting") {
        return this.getStatus();
      }

      const useLaunchServices =
        platform() === "darwin" && this.helperIdentity.appPath !== null;
      this.stdoutConnected = !useLaunchServices;
      this.lastHelperEventSeq = 0;
      const launchPath = useLaunchServices ? "/usr/bin/open" : helperPath;
      const launchArgs = useLaunchServices
        ? ["-W", "-n", this.helperIdentity.appPath as string, "--args", ...args]
        : args;

      logger.info(
        useLaunchServices
          ? `[Meeting] Opening helper app: ${this.helperIdentity.appPath} ${meetingHelperArgsForLog(args)}`
          : `[Meeting] Starting helper: ${helperPath} ${meetingHelperArgsForLog(args)}`,
      );
      const child = spawn(launchPath, launchArgs, {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (useLaunchServices) {
        this.openedPreviewPorts.set(child, port);
      }
      this.watchHelperProcess(child, logger);

      const client = this.createHelperClient(controlSocketPath);
      if (!useLaunchServices) {
        await this.waitForReady();
        if (this.vcamRawBindFailed) {
          throw new MeetingHelperRequestError(
            "vcam_raw_bind_failed",
            this.vcamRawBindFailed,
          );
        }
      }
      const healthy = await waitForHelperPing(
        client,
        useLaunchServices ? MACOS_LAUNCH_SERVICES_HELPER_PING_ATTEMPTS : HELPER_PING_ATTEMPTS,
        logger,
      );
      if (!healthy) {
        if (this.transition("fail") === "stopped") {
          this.killProcess();
          return this.getStatus();
        }
        this.lastError = "Meeting helper did not respond to control.ping";
        publishMeetingErrorEvent("helper_ping_failed", this.lastError);
        logger.warn(
          `[Meeting] ${this.lastError} after ${HELPER_PING_ATTEMPTS} attempts`,
        );
        this.killProcess();
        return this.getStatus();
      }

      let storedRotations: MeetingCameraRotationEntryT[] = [];
      try {
        storedRotations = getMeetingCameraRotationStore().list();
      } catch (error: unknown) {
        logger.warn(
          `[Meeting] Camera rotations could not be read: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      await pushMeetingCameraRotations(client, storedRotations, logger);
      if (this.transition("ready") !== "running") {
        throw new Error("Meeting helper ended during its start");
      }
      this.client = client;
      this.lastRunningSince = Date.now();
      this.consecutiveControlFailures = 0;
      this.startStatusPolling();
      this.requestCameraPermissionPreflight(client, logger);
      await this.publishStatus("engine_started", true);
      return this.getStatus();
    } catch (error: unknown) {
      if (this.transition("fail") === "stopped") {
        // The operator stopped the engine while it started: no failure.
        this.killProcess();
        return this.getStatus();
      }
      const message = error instanceof Error ? error.message : String(error);
      this.lastError = message;
      publishMeetingErrorEvent(
        error instanceof MeetingHelperRequestError ? error.code : "start_failed",
        message,
      );
      this.killProcess();
      return this.getStatus();
    }
  }

  /**
   * Takes over a spawned helper process: counts the start, forwards its
   * output and routes its end through handleProcessExit.
   */
  private watchHelperProcess(child: ChildProcess, logger: LoggerT): void {
    this.process = child;
    this.attemptChild = child;
    this.helperProcess.starts += 1;
    this.controlChannelKillPending = false;
    child.stdout?.on("data", (chunk: Buffer) => {
      this.handleStdoutChunk(chunk, logger);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      // warn, not debug: stderr is where the C++ helper prints crashes and
      // assertion failures - at debug level they were invisible in
      // production logs (WP-2.7).
      logger.warn(`[MeetingHelper] ${chunk.toString().trimEnd()}`);
    });
    child.on("exit", (code, signal) => {
      logger.info(
        `[Meeting] Helper exited (code ${code ?? "null"}, signal ${signal ?? "null"})`,
      );
      if (this.attemptChild !== child) {
        // A child of an earlier attempt: the engine is another one by now.
        this.helperProcess.exits[
          this.stoppedChildren.has(child) ? "stopped" : "start_failed"
        ] += 1;
        return;
      }
      this.handleProcessExit(code);
    });
    child.on("error", (error) => {
      if (this.attemptChild !== child) {
        logger.warn(
          `[Meeting] Error of an earlier helper process: ${error.message}`,
        );
        return;
      }
      this.lastError = error.message;
      this.transition("fail");
      publishMeetingErrorEvent("spawn_failed", error.message);
      this.readyRejecter?.(error);
    });
  }

  private waitForReady(): Promise<ReadyEventT> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.readyResolver = null;
        this.readyRejecter = null;
        reject(new Error("Meeting helper did not emit ready in time"));
      }, START_TIMEOUT_MS);

      this.readyResolver = (event) => {
        clearTimeout(timeout);
        this.readyResolver = null;
        this.readyRejecter = null;
        resolve(event);
      };
      this.readyRejecter = (error) => {
        clearTimeout(timeout);
        this.readyResolver = null;
        this.readyRejecter = null;
        reject(error);
      };
    });
  }

  /**
   * Routes the helper's recent event lines from a `state.get` snapshot
   * through the stdout handler - only while stdout is not connected (macOS
   * LaunchServices launch), so a Windows/dev helper never sees an event
   * twice. Each seq is consumed once; a gap in seq (ring overflow) is logged.
   */
  private consumeHelperEvents(engineState: Record<string, unknown>): void {
    if (this.stdoutConnected) {
      return;
    }
    const ring = engineState.helper_events;
    if (!ring || typeof ring !== "object") {
      return;
    }
    const { seq, events } = ring as { seq?: unknown; events?: unknown };
    if (!Array.isArray(events)) {
      return;
    }
    const logger = getLogger();
    for (const entry of events) {
      if (!entry || typeof entry !== "object") {
        continue;
      }
      const { seq: entrySeq, line } = entry as { seq?: unknown; line?: unknown };
      if (typeof entrySeq !== "number" || entrySeq <= this.lastHelperEventSeq) {
        continue;
      }
      if (this.lastHelperEventSeq > 0 && entrySeq > this.lastHelperEventSeq + 1) {
        logger.warn(
          `[Meeting] Helper events ${this.lastHelperEventSeq + 1}..${entrySeq - 1} were not seen (ring overflow)`,
        );
      }
      this.lastHelperEventSeq = entrySeq;
      if (line && typeof line === "object") {
        this.handleStdoutLine(JSON.stringify(line), logger);
      }
    }
    if (typeof seq === "number" && seq > this.lastHelperEventSeq) {
      this.lastHelperEventSeq = seq;
    }
  }

  private handleStdoutChunk(chunk: Buffer, logger: LoggerT): void {
    this.stdoutBuffer += chunk.toString("utf8");
    let newlineIndex = this.stdoutBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line) {
        this.handleStdoutLine(line, logger);
      }
      newlineIndex = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleStdoutLine(line: string, logger: LoggerT): void {
    logger.debug?.(`[MeetingHelper] ${line}`);
    try {
      const parsed = JSON.parse(line) as {
        type?: string;
        event?: string;
        recovery?: boolean;
        code?: string;
        message?: string;
        reason?: string;
        camera_permission_status?: string;
      };
      if (parsed.type === "meeting_graphics_framebus") {
        logger.info(`[MeetingHelper] ${line}`);
      }
      if (parsed.type === "meeting_vcam_raw") {
        logger.info(`[MeetingHelper] ${line}`);
        if (
          parsed.event === "client_connected" ||
          parsed.event === "client_disconnected"
        ) {
          // Edge-triggered refresh: the very next snapshot feeds the call
          // detector with the fresh vcam_clients count instead of waiting up
          // to a full 2 s poll interval.
          void this.publishStatus("vcam_client_edge", false);
        }
        if (parsed.event === "error" && parsed.code === "vcam_raw_bind_failed") {
          const message =
            parsed.message || "Meeting helper could not bind the VCam raw frame port.";
          this.vcamRawBindFailed = message;
          this.lastError = message;
          publishMeetingErrorEvent("vcam_raw_bind_failed", message);
          this.readyRejecter?.(
            new MeetingHelperRequestError("vcam_raw_bind_failed", message),
          );
        }
      }
      if (parsed.type === "meeting_gpu_compositor") {
        logger.info(`[MeetingHelper] ${line}`);
      }
      if (parsed.type === "meeting_keyer_pipeline") {
        logger.info(`[MeetingHelper] ${line}`);
      }
      if (parsed.type === "meeting_recorder") {
        logger.info(`[MeetingHelper] ${line}`);
      }
      if (CAMERA_DIAGNOSTIC_EVENT_TYPES.has(parsed.type ?? "")) {
        logger.info(`[MeetingHelper] ${line}`);
      }
      if (parsed.type === "ready") {
        this.readyResolver?.(parsed as ReadyEventT);
      }
      if (parsed.type === "error") {
        const code = parsed.code || "helper_error";
        const message = parsed.message || "Meeting helper reported an error";
        this.lastError = message;
        publishMeetingErrorEvent(code, message);
      }
      if (parsed.type === "camera_permission_completed") {
        const status = parsed.camera_permission_status || "unknown";
        logger.info(`[Meeting] Camera permission completion: ${status}`);
        this.cameraPermissionStatus = status;
        this.requestStatusPublish("camera_permission_completed");
        if (status === "denied" || status === "restricted") {
          publishMeetingErrorEvent(
            "camera_permission_denied",
            "Camera permission was not granted.",
          );
        }
      }
      // Camera health events: the helper detects stalls, capture errors and
      // reopen outcomes but they used to die in a debug log, leaving the webapp
      // showing a frozen frame with no explanation. Force a full status publish
      // (the authoritative snapshot carries camera_stalled + the sticky
      // camera_last_error) so the UI can render the state. camera_reopen_attempt
      // and the periodic reopen ticker are intentionally excluded (they fire on
      // every backoff cycle and would flood the relay).
      if (CAMERA_STATUS_EVENT_TYPES.has(parsed.type ?? "")) {
        logger.info(`[MeetingHelper] ${line}`);
        this.lastHelperRead = null;
        void this.publishStatus(parsed.type ?? "camera_status", true);
        // A fresh stall (not the periodic reopen re-trigger) also emits one
        // error event so the webapp can raise a single toast per episode. It
        // promises a recovery only when the helper reopens the camera
        // (`recovery: false` with stall recovery off; older helpers omit it).
        if (parsed.type === "camera_stalled" && parsed.event !== "reopen") {
          publishMeetingErrorEvent(
            "camera_stalled",
            parsed.recovery === false
              ? CAMERA_STALLED_MESSAGE
              : CAMERA_STALLED_RECOVERING_MESSAGE,
          );
        }
        const errorMessage = CAMERA_ERROR_EVENT_MESSAGES[parsed.type ?? ""];
        if (errorMessage) {
          publishMeetingErrorEvent(parsed.type as string, errorMessage);
        }
      }
      // On macOS the helper is launched via /usr/bin/open and stdout is not
      // connected; its events arrive through state.get.helper_events on the
      // status poll (consumeHelperEvents) and take the same path here.
      if (SCREEN_CAPTURE_STATUS_EVENT_TYPES.has(parsed.type ?? "")) {
        logger.info(`[MeetingHelper] ${line}`);
        this.lastHelperRead = null;
        void this.publishStatus(parsed.type ?? "screen_capture_status", true);
        if (parsed.type === "screen_capture_error") {
          const code =
            typeof parsed.code === "string"
              ? parsed.code
              : "screen_capture_error";
          const message =
            typeof parsed.message === "string"
              ? parsed.message
              : "Screen sharing reported an error.";
          publishMeetingErrorEvent(code, message);
        }
        if (
          parsed.type === "screen_capture_stopped" &&
          parsed.reason !== "user_stop"
        ) {
          const reason =
            typeof parsed.reason === "string" ? parsed.reason : "unknown";
          publishMeetingErrorEvent(
            "screen_capture_stopped",
            `Screen sharing stopped (${reason})`,
          );
        }
      }
    } catch {
      logger.debug?.(`[MeetingHelper] Ignored non-JSON stdout line: ${line}`);
    }
  }

  private requestCameraPermissionPreflight(
    client: MeetingHelperClient,
    logger: LoggerT,
  ): void {
    if (platform() !== "darwin") {
      return;
    }

    void client.requestCameraPermission()
      .then((result) => {
        const status =
          typeof result.camera_permission_status === "string"
            ? result.camera_permission_status
            : "unknown";
        logger.info(`[Meeting] Camera permission status: ${status}`);
        this.cameraPermissionStatus = status;
        this.requestStatusPublish("camera_permission_preflight");
        if (status === "denied" || status === "restricted") {
          publishMeetingErrorEvent(
            "camera_permission_denied",
            "Camera permission was not granted.",
          );
        }
        if (status === "prompt_requested") {
          void this.pollCameraPermissionCompletion(client, logger);
        }
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(`[Meeting] Camera permission preflight failed: ${message}`);
      });
  }

  private async pollCameraPermissionCompletion(
    client: MeetingHelperClient,
    logger: LoggerT,
  ): Promise<void> {
    for (let attempt = 0; attempt < CAMERA_PERMISSION_COMPLETION_POLL_ATTEMPTS; attempt += 1) {
      await sleep(CAMERA_PERMISSION_COMPLETION_POLL_DELAY_MS);
      if (this.client !== client || this.state !== "running") {
        return;
      }
      try {
        const state = await client.getState();
        const status =
          typeof state.camera_permission_status === "string"
            ? state.camera_permission_status
            : "unknown";
        if (status === "prompt_requested" || status === "not_determined") {
          continue;
        }
        logger.info(`[Meeting] Camera permission completion: ${status}`);
        this.cameraPermissionStatus = status;
        this.requestStatusPublish("camera_permission_completed");
        if (status === "denied" || status === "restricted") {
          publishMeetingErrorEvent(
            "camera_permission_denied",
            "Camera permission was not granted.",
          );
        }
        return;
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(`[Meeting] Camera permission status poll failed: ${message}`);
        return;
      }
    }
    logger.warn("[Meeting] Camera permission prompt did not complete before timeout");
  }

  private startStatusPolling(): void {
    this.stopStatusPolling();
    this.statusPollInFlight = false;
    this.skippedStatusPolls = 0;
    this.statusPollTimer = setInterval(() => {
      // A slow helper RPC must not stack polls (and RPC queue entries):
      // skip this tick while the previous publish is still running.
      if (this.statusPollInFlight) {
        this.skippedStatusPolls += 1;
        if (this.skippedStatusPolls % STATUS_POLL_SKIP_LOG_EVERY === 1) {
          getLogger().debug?.(
            `[Meeting] Status poll skipped, previous poll still in flight (${this.skippedStatusPolls} skipped)`,
          );
        }
        return;
      }
      this.statusPollInFlight = true;
      void this.publishStatus("status_poll", false).finally(() => {
        this.statusPollInFlight = false;
      });
    }, STATUS_POLL_INTERVAL_MS);
  }

  private stopStatusPolling(): void {
    if (this.statusPollTimer) {
      clearInterval(this.statusPollTimer);
      this.statusPollTimer = null;
    }
  }

  private clearPendingStatusPublish(): void {
    if (this.publishCoalesceTimer) {
      clearTimeout(this.publishCoalesceTimer);
      this.publishCoalesceTimer = null;
    }
    this.pendingPublishReasons.clear();
  }

  /**
   * The control client of a helper. A camera open the helper runs as a job
   * shows in the status from its start (`engine.camera_opens`): the status is
   * published then, not only when the open has ended.
   */
  private createHelperClient(controlSocketPath: string): MeetingHelperClient {
    const client = new MeetingHelperClient(controlSocketPath);
    client.onCameraOpenPending = () => this.requestStatusPublish("camera_open_pending");
    return client;
  }

  requestStatusPublish(reason: string): void {
    // The announced change outdates the kept helper sections now, not only
    // when the coalesced publish runs: a read that fails in between must not
    // report the state before the change.
    this.lastHelperRead = null;
    this.pendingPublishReasons.add(reason);
    if (this.publishCoalesceTimer) {
      return;
    }
    this.publishCoalesceTimer = setTimeout(() => {
      this.publishCoalesceTimer = null;
      const joined = Array.from(this.pendingPublishReasons).join("+");
      this.pendingPublishReasons.clear();
      this.forcedPublishChain = this.forcedPublishChain
        .then(() => this.publishStatus(joined, true))
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          getLogger().warn(
            `[Meeting] Forced status publish failed (${joined}): ${message}`,
          );
        });
    }, STATUS_PUBLISH_COALESCE_MS);
    this.publishCoalesceTimer.unref?.();
  }

  /**
   * Re-publishes the full status after a recording start/stop so every
   * consumer (webapp push, resync snapshot, deck REC mirror) sees the same
   * authoritative snapshot (audit SD-04/WP-2.4).
   */
  notifyRecordingChanged(): void {
    this.requestStatusPublish("recording_changed");
  }

  private async publishStatus(reason: string, force: boolean): Promise<void> {
    const status = await this.getFullStatus();
    this.noteCameraConnection();
    // Unknown is not stopped: a snapshot the helper was not read for
    // (`engine_stale`) leaves the session log and the deck's REC mirror as
    // they are. A stopped or exited engine is not stale and resets both.
    if (!status.engine_stale) {
      this.recordSessionEvents(status as unknown as Record<string, unknown>);
      // Single writer for the deck's REC mirror: derived from the same
      // snapshot every other consumer sees, so the key can no longer diverge
      // from the real recorder state (idempotent - only re-renders on change).
      const recording = status.recording;
      streamDeckManager.setRecordingActive(
        !!recording &&
          typeof recording === "object" &&
          (recording as Record<string, unknown>).active === true,
      );
    }
    // Recording upload (ADR-0011): a finished recording is enqueued from the
    // same snapshot; a no-op on a bridge that cannot upload. It has its own
    // rule for a snapshot with `engineError`.
    noteMeetingStatusForRecordingUpload(status as unknown as Record<string, unknown>);
    const keyer = status.keyer;
    if (keyer && typeof keyer === "object") {
      const runtimeStatus = (keyer as Record<string, unknown>).status;
      if (runtimeStatus && typeof runtimeStatus === "object") {
        const value = runtimeStatus as Record<string, unknown>;
        const backendStatus = JSON.stringify({
          active_keyer: value.active_keyer ?? null,
          provider: value.provider ?? null,
          fallback_active: value.fallback_active ?? null,
          fallback_reason: value.fallback_reason ?? null,
          keyer_pipeline_mode: value.keyer_pipeline_mode ?? null,
          compositor: value.compositor ?? null,
          model_hash_ok: value.model_hash_ok ?? null,
          model_path: value.model_path ?? null,
        });
        if (backendStatus !== this.lastRuntimeBackendStatus) {
          getLogger().info(`[Meeting] Runtime keyer status ${backendStatus}`);
          this.lastRuntimeBackendStatus = backendStatus;
        }
      }
    }
    // Dedupe via the stable projection: per-frame counters and keyer metrics
    // alone only reach the webapp every STATUS_METRICS_PUBLISH_INTERVAL_MS;
    // state changes, active recordings and forced publishes go out at once.
    const decision = decideStatusPublish({
      status,
      force,
      lastProjection: this.lastPublishedProjection,
      lastPublishedAt: this.lastPublishedAt,
      now: Date.now(),
    });
    if (!decision.publish) {
      return;
    }
    this.lastPublishedProjection = decision.projection;
    this.lastPublishedAt = Date.now();
    publishMeetingStatusEvent(reason, status);
  }

  /** Post-production SessionEventLog: meeting recorder and program changes (observability only). */
  private recordSessionEvents(status: Record<string, unknown>): void {
    // Off by default (ADR-0008): no status summary, no diff.
    if (!isSessionLogEnabled()) {
      return;
    }
    try {
      const next = summarizeMeetingStatus(status);
      for (const event of diffMeetingSummary(this.lastSessionSummary, next)) {
        recordSwitcherEvent({ ...event, at_ms: Date.now() });
      }
      this.lastSessionSummary = next;
    } catch {
      // never affects status publishing
    }
  }

  private handleProcessExit(code: number | null): void {
    this.stopStatusPolling();
    this.process = null;
    this.client = null;
    this.consecutiveControlFailures = 0;
    this.lastRuntimeBackendStatus = null;
    this.cameraPermissionStatus = null;
    // The helper that was to open the camera again is gone; its restart
    // replays the camera calls anew.
    this.cameraRestoreScheduler.reset();
    this.lastCameraRead = null;
    this.readyRejecter?.(new Error(`Meeting helper exited with code ${code}`));
    const wasRunning = this.state === "running";
    // Any exit we did not initiate ourselves is a crash - the helper never
    // quits on its own. The exit code is useless for this decision: on macOS
    // the child is the LaunchServices `open` wrapper, which reports code 0
    // even when the helper behind it was SIGKILLed.
    const crashed = wasRunning && !this.stopping && !this.shutdownRequested;
    this.helperProcess.exits[this.helperExitReason(crashed)] += 1;
    this.controlChannelKillPending = false;
    const stateAtExit = this.state;
    // An end we asked for, or any other. After a failed start the state is
    // `error` already and stays so: its recovery is scheduled.
    this.transition(this.stopping || this.shutdownRequested ? "stop" : "exit");
    if (crashed) {
      this.lastError = `Meeting helper exited unexpectedly (code ${code})`;
    } else if (stateAtExit === "starting" && this.state === "error") {
      this.lastError = `Meeting helper exited with code ${code}`;
    }
    if (wasRunning) {
      // The recorder died with the helper; publishStatus derives the deck's
      // REC mirror from the (now empty) snapshot and resets it.
      void this.publishStatus("engine_exited", true);
    }
    if (crashed) {
      // The exit code above comes from the `open` wrapper on macOS and is
      // meaningless; the helper's own event log names what actually happened.
      const eventTail = readHelperEventLogTail();
      getLogger().warn(
        `[Meeting] Helper event log tail: ${eventTail ?? "(no events recorded - hard kill or crash before any event)"}`,
      );
    }
    if (crashed) {
      // Uptime above the threshold means the previous restarts worked out;
      // start counting from zero for this new, unrelated crash.
      const uptimeMs =
        this.lastRunningSince !== null ? Date.now() - this.lastRunningSince : 0;
      this.restartAttempts = noteHelperCrash(
        { attempts: this.restartAttempts },
        uptimeMs,
        HELPER_RESTART_POLICY,
      ).attempts;
      this.scheduleRestart();
    }
    this.noteCameraConnection();
  }

  /** Why the helper process ended; read before the exit changes the state. */
  private helperExitReason(crashed: boolean): MeetingHelperExitReasonT {
    if (crashed) {
      return this.controlChannelKillPending
        ? "control_channel_lost"
        : "crashed";
    }
    // The exit of a stop can also arrive after stop() has finished.
    return this.stopping || this.shutdownRequested || this.state === "stopped"
      ? "stopped"
      : "start_failed";
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.restartDueAt = null;
  }

  /**
   * Crash recovery: up to HELPER_RESTART_MAX_ATTEMPTS quick respawns with
   * exponential backoff, then one every HELPER_SLOW_RESTART_DELAY_MS without
   * an end. The operator is told once when the quick attempts did not help
   * (`helper_restart_exhausted`); the bridge keeps trying after that. The
   * webapp observes the resulting engine_restarted status event and re-pushes
   * its program/keyer configuration (its full push fires on the
   * engine-running transition). A user-initiated start() or stop() cancels
   * any pending attempt.
   */
  private scheduleRestart(): void {
    if (this.restartTimer || this.shutdownRequested) {
      return;
    }
    const { decision, state: restartState } = decideHelperRestart(
      { attempts: this.restartAttempts },
      HELPER_RESTART_POLICY,
    );
    let delayMs: number;
    if (decision.action === "give_up") {
      if (!this.restartExhaustionAnnounced) {
        this.restartExhaustionAnnounced = true;
        const message = `Meeting helper crashed and did not recover after ${HELPER_RESTART_MAX_ATTEMPTS} restart attempts.`;
        this.lastError = message;
        getLogger().error(
          `[Meeting] ${message} The bridge keeps trying every ${HELPER_SLOW_RESTART_DELAY_MS / 1000} s.`,
        );
        publishMeetingErrorEvent("helper_restart_exhausted", message);
      }
      this.restartAttempts += 1;
      delayMs = HELPER_SLOW_RESTART_DELAY_MS;
      getLogger().warn(
        `[Meeting] Helper still down; restart attempt ${this.restartAttempts} in ${delayMs}ms`,
      );
    } else {
      this.restartAttempts = restartState.attempts;
      delayMs = decision.delayMs;
      getLogger().warn(
        `[Meeting] Helper crashed; restart attempt ${this.restartAttempts}/${HELPER_RESTART_MAX_ATTEMPTS} in ${delayMs}ms`,
      );
    }
    this.restartDueAt = Date.now() + delayMs;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.restartDueAt = null;
      if (
        this.state !== "error" ||
        this.startPromise ||
        this.stopping ||
        this.shutdownRequested
      ) {
        return;
      }
      this.startPromise = this.startInternal(this.lastStartOptions)
        .then(async (status) => {
          if (status.state === "running") {
            getLogger().info(
              `[Meeting] Helper restarted after crash (attempt ${this.restartAttempts})`,
            );
            this.restartExhaustionAnnounced = false;
            await this.restoreRuntimeConfig();
            await this.publishStatus("engine_restarted", true);
          } else if (status.state === "error") {
            this.scheduleRestart();
          }
          return status;
        })
        .finally(() => {
          this.startPromise = null;
        });
      void this.startPromise.catch(() => {
        this.scheduleRestart();
      });
      this.noteCameraConnection();
    }, delayMs);
    this.restartTimer.unref?.();
    this.noteCameraConnection();
  }

  private killProcess(): void {
    if (!this.process) {
      return;
    }
    const child = this.process;
    const client = this.client;
    this.process = null;
    const openedPreviewPort = this.openedPreviewPorts.get(child);
    if (openedPreviewPort !== undefined) {
      void endLaunchedMeetingHelper(
        { bridgePid: process.pid, previewPort: openedPreviewPort },
        client !== null,
      ).then((ended) => {
        if (ended) {
          getLogger().info("[Meeting] Ended a meeting helper that outlived its stop");
        }
      });
    }
    if (this.stopping) {
      this.stoppedChildren.add(child);
    }
    const terminate = () => {
      try {
        child.kill("SIGTERM");
        const forceKillTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process already exited.
          }
        }, 3000);
        child.once("exit", () => clearTimeout(forceKillTimer));
      } catch {
        // Process already exited.
      }
    };
    if (platform() === "win32" && client && !this.stopping) {
      void Promise.race([client.shutdown().catch(() => undefined), sleep(3000)])
        .catch(() => undefined)
        .finally(terminate);
      return;
    }
    terminate();
  }
}

export const meetingHelperManager = new MeetingHelperManager();
