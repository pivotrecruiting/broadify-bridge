import type { MeetingProgramFormatT } from "@broadify/protocol";
import type { MeetingHelperManagerStatusT } from "./meeting-helper-manager.js";

export type MeetingContentGeometryT = {
  mode: "pip" | "fullscreen";
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  rotation_x: number;
  rotation_y: number;
};

export type MeetingContentVideoSourceT = MeetingContentGeometryT & {
  asset_id: string;
  muted: boolean;
  loop: boolean;
  updated_at: number;
};

export type MeetingBrowserSourceT = MeetingContentGeometryT & {
  url: string;
  updated_at: number;
};

export type MeetingContentSourceT = {
  video: MeetingContentVideoSourceT | null;
  browser: MeetingBrowserSourceT | null;
};

type MeetingProgramGeometryFieldsT = {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  rotation?: number;
  rotation_x?: number;
  rotation_y?: number;
};

export type MeetingProgramSummaryT = {
  media_layer?: Record<string, unknown> &
    MeetingProgramGeometryFieldsT & {
      enabled?: boolean;
      mode?: string;
      page?: number;
      page_count?: number;
      asset_id?: string | null;
      render_status?: string | null;
      source?: "page" | "screen" | string;
      template_id?: string | null;
    };
  camera_render?: Record<string, unknown> & {
    enabled?: boolean;
    mirror?: boolean;
  };
  speaker_layout?: Record<string, unknown> & {
    enabled?: boolean;
    layout?: string;
    scale?: number;
  };
  cornerbug?: Record<string, unknown> &
    Pick<MeetingProgramGeometryFieldsT, "x" | "y"> & {
      enabled?: boolean;
      has_image?: boolean;
      size?: number;
      logo_asset_id?: string | null;
    };
  graphics?: Record<string, unknown> & {
    enabled?: boolean;
    graphic_id?: string | null;
    template?: string | null;
    template_id?: string | null;
    source?: string | null;
    handoff_target?: string | null;
  };
};

export type MeetingKeyerSettingsT = Record<string, unknown> & {
  enabled?: boolean;
  background_asset_id?: string | null;
  background_template_id?: string | null;
  background_image_set?: boolean;
};

export type MeetingScreenCaptureCapabilitiesT = {
  supported: boolean;
  system_picker: boolean;
  enumeration: boolean;
  permission_status: string;
  unsupported_reason: string | null;
};

export type MeetingScreenCaptureStatusT = {
  running: boolean;
  picker_pending: boolean;
  source_id: string | null;
  kind: string | null;
  title: string | null;
  app_name: string | null;
  width: number | null;
  height: number | null;
  captured_frames: number;
  last_error: string | null;
  last_error_at: number | null;
  capabilities: MeetingScreenCaptureCapabilitiesT;
};

/** Capture sessions of one camera since the helper started. */
export type MeetingCameraSessionsT = {
  /** Changes with every new session of the device, also across helpers. */
  session_token: string;
  opens: number;
  closes: number;
};

/**
 * `engine.continuity` (helper state.get): the numbers that show whether
 * cameras stayed open and the program kept a fresh camera picture.
 * Monotonic counters; reading resets nothing.
 */
export type MeetingHelperContinuityT = {
  /** By camera stable key; an entry stays after its last session closed. */
  camera_sessions: Record<string, MeetingCameraSessionsT>;
  program_camera: {
    /** Age of the camera picture on air at the read; null without one. */
    current_ms: number | null;
    max_ms: number;
    max_10s_ms: number;
    /** Time the picture on air was older than 250 ms, summed. */
    stale_total_ms: number;
  };
  vcam_raw_connects: number;
  ticks_without_camera_layer: number;
};

/** Why a meeting helper process ended. */
export type MeetingHelperExitReasonT =
  /** After stop() or the bridge shutdown. */
  | "stopped"
  /** On its own while it was running. */
  | "crashed"
  /** Killed by the bridge after its control channel was lost. */
  | "control_channel_lost"
  /** Before it was reported running. */
  | "start_failed";

/** Top-level `continuity` of the status: the bridge's own counters. */
export type MeetingContinuityT = {
  /** Helper processes since the bridge started. */
  helper_process: {
    starts: number;
    exits: Record<MeetingHelperExitReasonT, number>;
  };
};

/**
 * GET /meeting/continuity (local only): the bridge's counters and a fresh
 * read of the helper's; `helper` is null while no helper runs or when the
 * read failed (`helper_error`).
 */
export type MeetingContinuityDiagnosticsT = MeetingContinuityT & {
  helper: MeetingHelperContinuityT | null;
  helper_error?: string;
};

export type MeetingStatusT = {
  platform?: NodeJS.Platform;
  manager: MeetingHelperManagerStatusT;
  engine:
    | (Record<string, unknown> & {
        program?: MeetingProgramSummaryT;
        program_revision?: number;
        camera_permission_status?: string;
        screen_capture?: MeetingScreenCaptureStatusT;
        continuity?: MeetingHelperContinuityT;
      })
    | null;
  /**
   * True when the helper could not be read for this snapshot while the engine
   * runs (`engineError` says why): the engine state is unknown, not absent.
   * The sections read from the helper (`MeetingHelperSectionsT`) are then
   * those of the last good read, or empty when the manager no longer keeps
   * it: a state change was announced since, or the failure lasts too long.
   * False whenever they were read for this snapshot and whenever no engine
   * runs (`engine: null` then means stopped). Always set, so a client that
   * merges snapshots key by key never keeps an old `true`.
   */
  engine_stale: boolean;
  engineError?: string;
  framebus?: Record<string, unknown>;
  keyer?: {
    settings: MeetingKeyerSettingsT;
    status: Record<string, unknown>;
  } | null;
  recording: Record<string, unknown> | null;
  virtualCamera?: Record<string, unknown>;
  call: { active: boolean; call_id: string | null };
  content_source: MeetingContentSourceT;
  camera_permission_status: string | null;
  /** Geometry of the running engine; null while it is not running. */
  program_format: MeetingProgramFormatT | null;
  continuity?: MeetingContinuityT;
};

/**
 * The part of the status that is read from the helper; everything else is
 * bridge state. What `engine_stale` covers.
 */
export type MeetingHelperSectionsT = Pick<
  MeetingStatusT,
  | "engine"
  | "framebus"
  | "keyer"
  | "recording"
  | "virtualCamera"
  | "camera_permission_status"
>;

export type MeetingStatusEventT = {
  reason: string;
  at: number;
  status: MeetingStatusT;
};
