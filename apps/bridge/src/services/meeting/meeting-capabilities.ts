import os from "node:os";

import type {
  MeetingCapabilitiesT,
  MeetingProgramFormatT,
  MeetingRecordingCodecT,
} from "@broadify/protocol";

import { meetingRecordingContainer } from "./meeting-recording-codecs.js";
import type { MeetingRecordingProbeT } from "./meeting-recording-probe.js";

/** Engine geometry used when `meeting_engine_start` omits a field. */
export const DEFAULT_MEETING_PROGRAM_FORMAT: MeetingProgramFormatT = {
  width: 1920,
  height: 1080,
  fps: 30,
};

export const MEETING_PROGRAM_PORTRAIT_UNSUPPORTED_CODE =
  "meeting_program_portrait_unsupported";
export const MEETING_PROGRAM_FORMAT_UNSUPPORTED_CODE =
  "meeting_program_format_unsupported";
export const MEETING_ENGINE_RESTART_REQUIRED_CODE =
  "meeting_engine_restart_required";
export const MEETING_RECORDING_CODEC_UNSUPPORTED_CODE =
  "meeting_recording_codec_unsupported";
export const MEETING_KEYER_FPS_UNSUPPORTED_CODE = "meeting_keyer_fps_unsupported";
export const MEETING_KEYER_RESOLUTION_UNSUPPORTED_CODE =
  "meeting_keyer_resolution_unsupported";
/** A guarded `meeting_engine_stop` was refused: the engine is recording. */
export const MEETING_RECORDING_ACTIVE_CODE = "meeting_recording_active";
/** A guarded `meeting_engine_stop` was refused: the helper could not say whether it records. */
export const MEETING_RECORDING_UNKNOWN_CODE = "meeting_recording_unknown";

/** The machine the bridge runs on, as far as the 4K program cares. */
export type MeetingHostT = {
  /** `process.arch` of the bridge build: "arm64" on Apple Silicon. */
  arch: string;
  /** Physical memory in bytes (`os.totalmem()`). */
  totalMemoryBytes: number;
};

export function currentMeetingHost(): MeetingHostT {
  return { arch: process.arch, totalMemoryBytes: os.totalmem() };
}

/**
 * Least physical memory a Mac needs for the 4K program: about 0.7 GB more
 * in the helper and 199 MB of graphics shared memory than at 1080p, and
 * roughly 15 GB/s of frame copies at 4K30 (design section 4.4, review
 * 2026-11-24). Base 8 GB Macs are left out until a device test on one of
 * them measures otherwise.
 */
export const MEETING_UHD_MIN_MEMORY_BYTES = 16 * 1024 ** 3;

/**
 * Whether this machine may run the 4K program: an Apple Silicon build
 * (`arm64`; an Intel build reports `x64`, also under Rosetta) with at
 * least `MEETING_UHD_MIN_MEMORY_BYTES`. The encoder probe only says that an
 * encoder takes the size, not that the machine keeps up, and only an M1 Pro
 * has been measured; this keeps the envelope to the machines it is meant
 * for until more are measured. The only gate of the 4K program since the
 * owner's release of 2026-12-09 (ADR-0010): the former release switch
 * `BRIDGE_MEETING_UHD` is gone, the device test of the design doc
 * (section 8) remains the acceptance test to run.
 */
export function isMeetingUhdHost(host: MeetingHostT): boolean {
  return host.arch === "arm64" && host.totalMemoryBytes >= MEETING_UHD_MIN_MEMORY_BYTES;
}

type MeetingProgramFormatLimitsT = NonNullable<
  MeetingCapabilitiesT["program_formats"]
>;

/**
 * Program formats `meeting_engine_start` accepts on a platform without an
 * entry in `MEETING_PROGRAM_FORMAT_LIMITS` (ADR-0010). Deliberately the
 * verified envelope, not what the helper would technically start with: 1080p
 * is the size the Windows camera is capped at and the virtual camera is built
 * for, and both rates stay within the Windows camera's 30 fps cap.
 *
 * `keyer_max_fps` is the highest program frame rate keying runs at, the one
 * place to raise when a keyer holds more. Measured on an M1 Pro (ADR-0010):
 * one keyer run takes about 22 ms, so a 60 fps program reaches about 31
 * ticks per second with the keyer and 59.97 without it.
 *
 * `keyer_max_height` is the longest shorter program edge keying runs at: the
 * keyer already holds only 30 fps at 1080p, so a 4K program is never keyed
 * (owner decision 2026-11-24). Reported on every platform, so the web app
 * can tell an older bridge from a machine without 4K.
 */
const BASE_MEETING_PROGRAM_FORMAT_LIMITS: MeetingProgramFormatLimitsT = {
  max_width: 1920,
  max_height: 1080,
  fps: [25, 30],
  keyer_max_fps: 30,
  keyer_max_height: 1080,
};

/**
 * The 4K program (ADR-0010, addendum "4K nur ohne Keying, macOS"): exactly
 * 3840x2160 in landscape, never with keying, at 25 or 30 fps until a device
 * test with a 4K60 camera measures more. Its own field instead of a larger
 * `max_width`/`max_height`: a web app since #338 offers every height up to
 * `max_height`, also in portrait and with keying.
 */
const MEETING_UHD_PROGRAM_FORMAT: NonNullable<MeetingProgramFormatLimitsT["uhd"]> = {
  width: 3840,
  height: 2160,
  fps: [25, 30],
};

/**
 * Platforms whose program formats go beyond the base envelope. macOS runs
 * the program (and therefore the recording) at 50 and 60 fps as well; the
 * virtual camera and the previews get every second frame of those (ADR-0010).
 * macOS also runs the 4K program (`uhd`) on every machine that passes
 * `isMeetingUhdHost`. Windows stays on the base envelope: its camera is
 * capped at 1080p30.
 */
export const MEETING_PROGRAM_FORMAT_LIMITS: Readonly<
  Partial<Record<NodeJS.Platform, MeetingProgramFormatLimitsT>>
> = {
  darwin: {
    ...BASE_MEETING_PROGRAM_FORMAT_LIMITS,
    fps: [25, 30, 50, 60],
    uhd: MEETING_UHD_PROGRAM_FORMAT,
  },
};

/**
 * The program formats of a platform, as a copy the caller may hand out.
 * `uhd` is left out unless the machine qualifies (`isMeetingUhdHost`).
 */
export function getMeetingProgramFormatLimits(
  platform: NodeJS.Platform = process.platform,
  host: MeetingHostT = currentMeetingHost(),
): MeetingProgramFormatLimitsT {
  const { uhd, ...limits } =
    MEETING_PROGRAM_FORMAT_LIMITS[platform] ?? BASE_MEETING_PROGRAM_FORMAT_LIMITS;
  return {
    ...limits,
    fps: [...limits.fps],
    ...(uhd && isMeetingUhdHost(host) ? { uhd: { ...uhd, fps: [...uhd.fps] } } : {}),
  };
}

/**
 * Program frame rates at which a portrait program may capture an upright
 * camera in 4K (ADR-0010, addendum 2026-11-26): 25 and 30 until a device
 * test with a 4K60 camera measures more.
 */
export const MEETING_CAMERA_UHD_PORTRAIT_FPS: readonly number[] = [25, 30];

export const MEETING_CAMERA_ROTATION_UNSUPPORTED_CODE =
  "meeting_camera_rotation_unsupported";

/** Platforms whose helper turns the camera picture (`camera_rotation`). */
const MEETING_CAMERA_ROTATION_PLATFORMS: readonly NodeJS.Platform[] = ["darwin"];

/** Whether `meeting_camera_rotation_set` is supported on this platform. */
export function isMeetingCameraRotationSupported(
  platform: NodeJS.Platform = process.platform,
): boolean {
  return MEETING_CAMERA_ROTATION_PLATFORMS.includes(platform);
}

/**
 * Platforms whose helper changes the set of open cameras additively
 * (ADR-0012): a camera that stays in the set with the same capture format
 * keeps running, a missing one is opened next to it. The Windows backend
 * closes every camera on each set change; it is added here once it follows
 * and has been checked on a device.
 */
const MEETING_CAMERA_SET_ADDITIVE_PLATFORMS: readonly NodeJS.Platform[] = ["darwin"];

/**
 * Platforms whose helper names cameras by device (camera cleanup plan, rule
 * R6): `meeting_camera_program_select`, `meeting_camera_pip_set` and
 * `meeting_camera_open_set` go by the stable key, the camera sessions are
 * held by device, and the status names the program and the PiP camera by
 * stable key (`active_camera_stable_key`, `pip_camera_stable_key`,
 * `cameras_open`). The Windows backend still keys its sessions by list
 * position and reports none of the three; it is added here with its package.
 */
const MEETING_CAMERA_KEYS_PLATFORMS: readonly NodeJS.Platform[] = ["darwin"];

/**
 * Platforms whose helper opens cameras beside its control calls (camera
 * cleanup plan, rule R9): `meeting_camera_start`, `meeting_camera_select` and
 * `meeting_camera_open_set` run as a job in the helper, status reads and cuts
 * are answered meanwhile, and the status lists the opens that are pending or
 * ended in the last seconds (`engine.camera_opens`). The commands themselves
 * answer at the end, as before. The Windows backend opens on its control
 * thread and reports no open jobs; it is added here with its package.
 */
const MEETING_CAMERA_OPENS_PLATFORMS: readonly NodeJS.Platform[] = ["darwin"];

/**
 * `capabilities.meeting.camera_uhd_portrait`: the 4K camera picture of a
 * portrait program goes the same expensive way as the 4K program (4K capture
 * session, BGRA conversion, copy and texture upload per frame), so it has the
 * same gate - macOS and `isMeetingUhdHost` - and needs the portrait program.
 * Null elsewhere.
 */
export function getMeetingCameraUhdPortrait(
  platform: NodeJS.Platform = process.platform,
  host: MeetingHostT = currentMeetingHost(),
): { fps: number[] } | null {
  if (platform !== "darwin" || !isMeetingUhdHost(host)) {
    return null;
  }
  return { fps: [...MEETING_CAMERA_UHD_PORTRAIT_FPS] };
}

/**
 * Codecs the meeting recorder of each platform can write (a platform without
 * an entry has no recorder). The single list to extend when a recorder
 * learns a codec: a codec is advertised only if it is listed here AND the
 * machine has a hardware encoder for it. Each platform spells its codecs
 * out, so a codec added to the contract is advertised nowhere until its
 * writer exists. macOS writes H.264, HEVC and ProRes 422 LT / 422 / HQ
 * (AVAssetWriter); Windows writes H.264 only, and never ProRes - there is no
 * licensed encoder for it. The container follows from the codec
 * (`MEETING_RECORDING_CODEC_FORMATS`).
 */
export const MEETING_RECORDER_SUPPORTED_CODECS: Readonly<
  Partial<Record<NodeJS.Platform, readonly MeetingRecordingCodecT[]>>
> = {
  darwin: ["h264", "hevc", "prores_422_lt", "prores_422", "prores_422_hq"],
  win32: ["h264"],
};

/**
 * Highest program frame rate each platform recorder writes per codec
 * (ADR-0010); a codec without an entry records every rate of the platform.
 * The one place to lower when a device measurement shows that a codec does
 * not hold a rate: the capability then reports the lower `max_fps` and the
 * recording gate refuses that codec for a faster program.
 */
export const MEETING_RECORDER_CODEC_MAX_FPS: Readonly<
  Partial<
    Record<NodeJS.Platform, Readonly<Partial<Record<MeetingRecordingCodecT, number>>>>
  >
> = {
  darwin: {
    h264: 60,
    hevc: 60,
    prores_422_lt: 60,
    prores_422: 60,
    prores_422_hq: 60,
  },
  win32: { h264: 30 },
};

/** State of the helper's encoder probe, as `recording_probe` reports it. */
export type MeetingRecordingProbeStateT = NonNullable<
  MeetingCapabilitiesT["recording_probe"]
>;

/** Why a requested recording codec cannot be recorded right now. */
export type MeetingRecordingCodecRefusalReasonT =
  | "encoder_unavailable"
  | "program_format_exceeded"
  | "encoders_unknown";

type MeetingCapabilityDepsT = {
  platform?: NodeJS.Platform;
  /**
   * Result of the helper's encoder probe
   * (`MeetingHelperManager.getRecordingProbe`); null while it is unknown.
   */
  recordingProbe?: MeetingRecordingProbeT | null;
  /**
   * Why there is no result (`MeetingHelperManager.getRecordingProbeState`):
   * still `pending` or `failed` for this bridge run. Not read when
   * `recordingProbe` is given - a result is always `done`.
   */
  recordingProbeState?: MeetingRecordingProbeStateT;
  /**
   * Whether this bridge can upload recordings to the platform
   * (`isRecordingUploadAvailable`, ADR-0011).
   */
  recordingUpload?: boolean;
  /** The machine (`isMeetingUhdHost`); this one by default. */
  host?: MeetingHostT;
};

/**
 * Recording capability for a probe result: the platform recorder's codecs
 * for which the machine has a hardware encoder (hardware only, no software
 * fallback - ADR-0010). Each records the base envelope of the platform, and
 * the 4K program (`uhd`) where the platform reports one and the probe found
 * a hardware encoder of that codec that takes 3840x2160 (`encoder.uhd`); a
 * codec without one reports `max_height` 1080 and the recording gate
 * refuses it for a 4K program (`program_format_exceeded`). The frame rate
 * goes up to the platform's highest rate or the codec's own cap
 * (`MEETING_RECORDER_CODEC_MAX_FPS`), whichever is lower; a 4K program is
 * bounded by `uhd.fps` on top of that.
 */
function resolveRecordingCapability(
  probe: MeetingRecordingProbeT,
  limits: MeetingProgramFormatLimitsT,
  platform: NodeJS.Platform,
): NonNullable<MeetingCapabilitiesT["recording"]> {
  const hardwareCodecs = new Set(probe.encoders.map((encoder) => encoder.codec));
  const uhdCodecs = new Set(
    probe.encoders
      .filter((encoder) => encoder.uhd === true)
      .map((encoder) => encoder.codec),
  );
  const platformMaxFps = Math.max(...limits.fps);
  const codecMaxFps = MEETING_RECORDER_CODEC_MAX_FPS[platform] ?? {};
  return {
    codecs: (MEETING_RECORDER_SUPPORTED_CODECS[platform] ?? [])
      .filter((codec) => hardwareCodecs.has(codec))
      .map((codec) => ({
        codec,
        container: meetingRecordingContainer(codec),
        max_height:
          limits.uhd && uhdCodecs.has(codec)
            ? Math.min(limits.uhd.width, limits.uhd.height)
            : limits.max_height,
        max_fps: Math.min(platformMaxFps, codecMaxFps[codec] ?? platformMaxFps),
      })),
    upload_copy: false,
  };
}

/**
 * Capability block for `get_status.capabilities.meeting`.
 *
 * `program_portrait` says whether this bridge version and platform can run the
 * meeting program on a portrait canvas (ADR-0007). macOS only for now: the
 * Windows helper carries the same code, but it has not been verified on a
 * device yet, so the flag stays false there until it has.
 *
 * `layer_canvas` says that `graphics_send` honours the per-layer `canvas`
 * (ADR-0007). It is a feature of the graphics renderer, which is the same on
 * every platform, so it does not depend on `program_portrait`.
 *
 * `program_formats` bounds what `meeting_engine_start` accepts (ADR-0010),
 * with `uhd` the 4K program where the machine qualifies, and with
 * `keyer_max_height` / `keyer_max_fps` the program size and frame rate
 * keying may be turned on at.
 *
 * `recording_probe` is the state of the helper's hardware-encoder probe and
 * `recording` its result: present exactly when the state is `done`. While
 * the probe is `pending` (not started, running, or about to be retried) or
 * has `failed` for this bridge run, `recording` is left out. A platform
 * without a recorder needs no probe: it reports `done` with an empty list.
 *
 * `recording_upload` says that finished H.264/HEVC recordings can be
 * uploaded to the platform (ADR-0011) and that the web app may send
 * `meeting_recording_upload_configure`. It is not `recording.upload_copy`,
 * which stays false: that flag is reserved for the upload copy of a ProRes
 * master.
 *
 * `graphics_format_guard` says that `graphics_send` refuses a meeting layer
 * laid out for another program format when the client sends
 * `rejectFormatMismatch: true` (ADR-0010, addendum 2026-11-26). A check in
 * the command router, so true on every platform.
 *
 * `camera_rotation` says that `meeting_camera_rotation_set` turns a camera
 * picture (macOS only in v1: the helper code is platform-neutral, but it has
 * not been checked on Windows hardware). `camera_uhd_portrait` is the 4K
 * camera picture of a portrait program (`getMeetingCameraUhdPortrait`).
 *
 * `engine_stop_guard` says that `meeting_engine_stop` takes
 * `refuse_if_recording`. A check in the command handler, so true on every
 * platform.
 *
 * `camera_set: "additive"` says that a change of the open camera set leaves
 * the cameras that stay in it running (`MEETING_CAMERA_SET_ADDITIVE_PLATFORMS`,
 * macOS only for now).
 *
 * `camera_keys` says that the camera commands and the status name cameras by
 * stable key (`MEETING_CAMERA_KEYS_PLATFORMS`, macOS only for now).
 *
 * `camera_opens` says that the status lists the camera opens that are
 * pending (`engine.camera_opens`; `MEETING_CAMERA_OPENS_PLATFORMS`, macOS only
 * for now).
 */
export function getMeetingCapabilities(
  deps: MeetingCapabilityDepsT = {},
): MeetingCapabilitiesT {
  const {
    platform = process.platform,
    recordingProbe = null,
    recordingProbeState = "pending",
    recordingUpload = false,
    host = currentMeetingHost(),
  } = deps;
  const programFormats = getMeetingProgramFormatLimits(platform, host);
  const cameraUhdPortrait = getMeetingCameraUhdPortrait(platform, host);
  const recording = !MEETING_RECORDER_SUPPORTED_CODECS[platform]
    ? { codecs: [], upload_copy: false }
    : recordingProbe
      ? resolveRecordingCapability(recordingProbe, programFormats, platform)
      : null;
  return {
    program_portrait: platform === "darwin",
    layer_canvas: true,
    program_formats: programFormats,
    recording_probe: recording ? "done" : recordingProbeState,
    ...(recording ? { recording } : {}),
    recording_upload: recordingUpload,
    graphics_format_guard: true,
    engine_stop_guard: true,
    ...(isMeetingCameraRotationSupported(platform) ? { camera_rotation: true } : {}),
    ...(cameraUhdPortrait ? { camera_uhd_portrait: cameraUhdPortrait } : {}),
    ...(MEETING_CAMERA_SET_ADDITIVE_PLATFORMS.includes(platform)
      ? { camera_set: "additive" as const }
      : {}),
    ...(MEETING_CAMERA_KEYS_PLATFORMS.includes(platform) ? { camera_keys: true } : {}),
    ...(MEETING_CAMERA_OPENS_PLATFORMS.includes(platform) ? { camera_opens: true } : {}),
  };
}

export type MeetingRecordingCodecCheckT =
  | { ok: true; codec: MeetingRecordingCodecT }
  | { ok: false; reason: MeetingRecordingCodecRefusalReasonT };

/**
 * Whether a recording with an explicitly requested codec may start, and why
 * not otherwise. The codec has to be advertised (`capabilities.recording`,
 * which excludes every name outside the contract) and has to cover the
 * running program: its shorter edge and its frame rate. Without a running
 * program (`programFormat` null) only the name is checked. Without the
 * capability block the encoders are unknown and no codec may be requested.
 */
export function checkRequestedRecordingCodec(
  capabilities: MeetingCapabilitiesT,
  codec: string,
  programFormat: MeetingProgramFormatT | null,
): MeetingRecordingCodecCheckT {
  if (!capabilities.recording) {
    return { ok: false, reason: "encoders_unknown" };
  }
  const entry = capabilities.recording.codecs.find(
    (candidate) => candidate.codec === codec,
  );
  if (!entry) {
    return { ok: false, reason: "encoder_unavailable" };
  }
  if (
    programFormat &&
    (Math.min(programFormat.width, programFormat.height) > entry.max_height ||
      programFormat.fps > entry.max_fps)
  ) {
    return { ok: false, reason: "program_format_exceeded" };
  }
  return { ok: true, codec: entry.codec };
}

/** A program frame rate above the one keying runs at, as the refusal reports it. */
export type MeetingKeyerFpsExcessT = {
  program_fps: number;
  keyer_max_fps: number;
};

/**
 * The arbiter for keying and the program frame rate (ADR-0010): the excess
 * when a program of this format runs faster than keying does
 * (`program_formats.keyer_max_fps`), null when keying may be on. No running
 * program (`programFormat` null) and limits without `keyer_max_fps` have
 * nothing to exceed.
 */
export function findKeyerFpsExcess(
  programFormat: MeetingProgramFormatT | null,
  limits: MeetingProgramFormatLimitsT | undefined,
): MeetingKeyerFpsExcessT | null {
  const keyerMaxFps = limits?.keyer_max_fps;
  if (!programFormat || keyerMaxFps === undefined || programFormat.fps <= keyerMaxFps) {
    return null;
  }
  return { program_fps: programFormat.fps, keyer_max_fps: keyerMaxFps };
}

/** A program larger than keying runs at, as the refusal reports it. */
export type MeetingKeyerResolutionExcessT = {
  /** The shorter edge of the program (its height in landscape). */
  program_height: number;
  keyer_max_height: number;
};

/**
 * The arbiter for keying and the program size (ADR-0010, addendum "4K nur
 * ohne Keying"): the excess when the shorter edge of a program of this
 * format is longer than keying runs at (`program_formats.keyer_max_height`),
 * null when keying may be on. Checked before `findKeyerFpsExcess`, so a 4K
 * program at a high frame rate reports its size. No running program
 * (`programFormat` null) and limits without `keyer_max_height` have nothing
 * to exceed.
 */
export function findKeyerResolutionExcess(
  programFormat: MeetingProgramFormatT | null,
  limits: MeetingProgramFormatLimitsT | undefined,
): MeetingKeyerResolutionExcessT | null {
  const keyerMaxHeight = limits?.keyer_max_height;
  if (!programFormat || keyerMaxHeight === undefined) {
    return null;
  }
  const programHeight = Math.min(programFormat.width, programFormat.height);
  if (programHeight <= keyerMaxHeight) {
    return null;
  }
  return { program_height: programHeight, keyer_max_height: keyerMaxHeight };
}

/** Fills the engine defaults into a (partial) start payload. */
export function resolveMeetingProgramFormat(options: {
  width?: number;
  height?: number;
  fps?: number;
}): MeetingProgramFormatT {
  return {
    width: options.width ?? DEFAULT_MEETING_PROGRAM_FORMAT.width,
    height: options.height ?? DEFAULT_MEETING_PROGRAM_FORMAT.height,
    fps: options.fps ?? DEFAULT_MEETING_PROGRAM_FORMAT.fps,
  };
}

export function isPortraitGeometry(size: {
  width: number;
  height: number;
}): boolean {
  return size.height > size.width;
}

/**
 * Whether a program format is within the limits, by default those advertised
 * on this platform. The base envelope bounds a landscape canvas; a portrait
 * canvas is measured with its edges swapped (whether portrait is allowed at
 * all is `program_portrait`). Beyond it only the 4K program itself passes:
 * exactly `uhd.width` x `uhd.height` in landscape at one of `uhd.fps`.
 */
export function isSupportedProgramFormat(
  format: MeetingProgramFormatT,
  limits: MeetingProgramFormatLimitsT = getMeetingProgramFormatLimits(),
): boolean {
  if (
    Math.max(format.width, format.height) <= limits.max_width &&
    Math.min(format.width, format.height) <= limits.max_height &&
    limits.fps.includes(format.fps)
  ) {
    return true;
  }
  const uhd = limits.uhd;
  return (
    uhd !== undefined &&
    format.width === uhd.width &&
    format.height === uhd.height &&
    uhd.fps.includes(format.fps)
  );
}

/**
 * Whether two program formats are the same engine: size and frame rate are
 * all fixed for the lifetime of the helper process, so a difference in any of
 * them needs a restart (ADR-0010).
 */
export function isSameProgramFormat(
  a: MeetingProgramFormatT,
  b: MeetingProgramFormatT,
): boolean {
  return a.width === b.width && a.height === b.height && a.fps === b.fps;
}
