import { z } from "zod";

import {
  RECORDING_FILE_EXTENSIONS,
  isSafeRecordingPath,
} from "../shared/recording-paths.js";
import {
  isMeetingRecordingCodec,
  meetingRecordingContainer,
} from "./meeting-recording-codecs.js";

/**
 * Zod schemas for meeting_* relay command payloads.
 *
 * Detailed value validation happens in the native helper; these schemas only
 * constrain the routing-relevant shape.
 */

export const MeetingEngineStartSchema = z
  .object({
    width: z.number().int().min(160).max(7680).optional(),
    height: z.number().int().min(120).max(4320).optional(),
    fps: z.number().int().min(1).max(240).optional(),
  })
  .strict();

// `refuse_if_recording` is optional and the object stays strict. Every
// released bridge takes only an empty payload here, so the web app sends the
// field only to a bridge that reports `capabilities.meeting.engine_stop_guard`.
export const MeetingEngineStopSchema = z
  .object({
    refuse_if_recording: z.boolean().optional(),
  })
  .strict();

export const MeetingPassthroughSchema = z.record(z.unknown());

export const MeetingCameraSelectionSchema = z
  .object({
    camera_index: z.number().int().min(0).optional(),
    stable_key: z.string().min(1).max(1024).optional(),
    width: z.number().int().min(160).max(7680).optional(),
    height: z.number().int().min(120).max(4320).optional(),
    fps: z.number().int().min(1).max(240).optional(),
    selection_source: z.string().min(1).max(64).optional(),
    lock_mode: z.string().min(1).max(64).optional(),
    // meeting_camera_start of the running camera: plan the capture size again
    // and reopen when it changes ("Restart camera" after keying was turned
    // off, ADR-0010 addendum 2026-11-26). Without it a start of the same
    // camera never reopens it.
    recapture: z.boolean().optional(),
  })
  .passthrough();

// Cameras by device (capability `camera_keys`, camera cleanup plan rule R6).
// The three multi-camera commands name a camera by its stable key; the list
// index travels along for as long as bridges without the capability exist,
// and an older web app or a Stream Deck key bound before it sends the index
// alone. The helper goes by the key when there is one and resolves an index
// to its device once. Lenient on purpose: every field is optional, null
// counts as absent and unknown keys pass, as with the record schema these
// commands had before; only a value of the wrong type is refused.
const cameraIndexField = z.number().int().nullish();
const cameraStableKeyField = z.string().max(1024).nullish();

/** `meeting_camera_program_select`: cut the program to an open camera. */
export const MeetingCameraProgramSelectSchema = z
  .object({
    camera_index: cameraIndexField,
    stable_key: cameraStableKeyField,
  })
  .passthrough();

/**
 * `meeting_camera_pip_set`: draw an open camera as picture-in-picture.
 * `camera_index: -1` without a stable key turns it off.
 */
export const MeetingCameraPipSetSchema = z
  .object({
    camera_index: cameraIndexField,
    stable_key: cameraStableKeyField,
  })
  .passthrough();

/**
 * `meeting_camera_open_set`: the cameras to hold open. `camera_stable_keys`
 * is position-matched to `camera_indices`; an empty key goes by its index.
 */
export const MeetingCameraOpenSetSchema = z
  .object({
    camera_indices: z.array(z.number().int()).max(64).nullish(),
    camera_stable_keys: z.array(z.string().max(1024)).max(64).nullish(),
  })
  .passthrough();

/** `meeting_camera_rotation_set` (ADR-0010 addendum 2026-11-26). */
export const MeetingCameraRotationSetSchema = z
  .object({
    stable_key: z.string().min(1).max(1024),
    rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
  })
  .strict();

export const MeetingCallControlSchema = z.object({
  platform: z.enum(["teams", "zoom"]),
  action: z.enum(["mic_toggle", "speaker_toggle", "hangup"]),
});

export const MeetingKeyerConfigureSchema = z
  .object({
    enabled: z.boolean().optional(),
    model: z.enum(["modnet", "vision_person_segmentation"]).optional(),
    background_mode: z
      .enum(["transparent", "gradient", "solid_light", "checkerboard"])
      .optional(),
    background_type: z.enum(["mode"]).optional(),
    background_asset_id: z.string().max(200).nullable().optional(),
    background_template_id: z.string().nullable().optional(),
    background_template_name: z.string().nullable().optional(),
    // Absolute local path of an uploaded company background image ("" clears).
    background_image_path: z.string().optional(),
    quality_mode: z.enum(["fast", "balanced", "accurate"]).optional(),
    performance_mode: z
      .enum(["high_quality", "quality", "balanced", "performance"])
      .optional(),
    mask_erode_px: z.number().min(0).max(3).optional(),
    mask_dilate_px: z.number().int().min(0).max(8).optional(),
    mask_feather_px: z.number().int().min(0).max(3).optional(),
    dynamic_dilation: z.boolean().optional(),
    temporal_blend_enabled: z.boolean().optional(),
    edge_stabilization_enabled: z.boolean().optional(),
    edge_stabilization_strength: z.number().min(0).max(1).optional(),
    fresh_mask_age_ms: z.number().min(0).max(500).optional(),
    max_mask_age_ms: z.number().min(0).max(2000).optional(),
  })
  // Forward-tolerant: unknown keys are stripped, not rejected, so a newer webapp
  // field can never 400 this (soon-to-be-older) bridge version and take the
  // whole keyer/background push down. Known fields stay fully validated.
  .strip()
  .refine(
    (value) =>
      value.fresh_mask_age_ms === undefined ||
      value.max_mask_age_ms === undefined ||
      value.fresh_mask_age_ms <= value.max_mask_age_ms,
    "fresh_mask_age_ms must be less than or equal to max_mask_age_ms",
  );

export const MeetingProgramUpdateSchema = z.object({
  section: z.enum(["camera", "cornerbug", "graphics", "speaker_layout", "media_layer"]),
  values: z.record(z.unknown()),
});

export const MeetingScreenStartSchema = z
  .object({
    source_id: z.string().min(1).max(256),
    include_cursor: z.boolean().optional(),
  })
  .strip();

export const MeetingScreenPickSchema = z
  .object({
    include_cursor: z.boolean().optional(),
  })
  .strip();

export const MeetingOutputConfigureSchema = z.object({
  target: z.enum(["framebus", "virtual_camera"]),
  action: z.enum(["start", "stop", "configure"]),
  settings: z.record(z.unknown()).optional(),
});

export const MeetingGraphicsConfigureOutputsSchema = z
  .object({
    width: z.number().int().min(160).max(7680).optional(),
    height: z.number().int().min(120).max(4320).optional(),
    fps: z.number().int().min(1).max(240).optional(),
  })
  .strict();

// A codec name, deliberately not the enum of this bridge's contract: a name
// it does not know (a newer web app) passes the boundary and is refused by
// the handler with `meeting_recording_codec_unsupported`, like a codec the
// machine cannot encode, instead of as a generic invalid payload.
const MeetingRecordingCodecNameSchema = z.string().min(1).max(64);

// `codec` is optional (absent = h264) and the object is strict: the web app
// sends it only to a bridge that reports `capabilities.meeting.recording`.
// file_path must pass the shared recording path guard with the container of
// the requested codec as its extension; with a codec name outside the
// contract (which the handler refuses before the path is used) any recording
// extension passes.
export const MeetingRecordingStartSchema = z
  .object({
    file_path: z.string().min(1),
    mic_device_id: z.string().optional(),
    codec: MeetingRecordingCodecNameSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    const extensions =
      value.codec === undefined || isMeetingRecordingCodec(value.codec)
        ? [meetingRecordingContainer(value.codec)]
        : RECORDING_FILE_EXTENSIONS;
    if (
      !extensions.some((extension) =>
        isSafeRecordingPath(value.file_path, extension),
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["file_path"],
        message: `file_path must be an absolute .${extensions.join(" or .")} path without parent traversal`,
      });
    }
  });

// The save panel proposes and enforces the extension of the codec's
// container. default_name and locale stay lenient (a wrong type falls back to
// the default), as before the codec was added.
export const MeetingRecordingPickPathSchema = z
  .object({
    default_name: z.string().optional().catch(undefined),
    locale: z.string().optional().catch(undefined),
    codec: MeetingRecordingCodecNameSchema.optional(),
  })
  .strip();

// One-key start/stop. The payload only matters when the toggle starts a
// recording (the handler does not read it for a stop); without a codec the
// recording is h264. mic_device_id stays lenient like before.
export const MeetingRecordingToggleSchema = z
  .object({
    mic_device_id: z.string().optional().catch(undefined),
    codec: MeetingRecordingCodecNameSchema.optional(),
  })
  .strip();

// Opt-in hint of the recording upload (ADR-0011). Strict, with the single
// key `enabled`: the command can never carry a URL, a path or a token. The
// platform address comes from the bridge's own configuration only.
export const MeetingRecordingUploadConfigureSchema = z
  .object({
    enabled: z.boolean(),
  })
  .strict();

// Cloud-hosted asset fetches: the bridge downloads the file itself because
// HTTPS webapps cannot POST to http://127.0.0.1 in every browser (Safari
// blocks active mixed content). URLs are re-validated by the guarded
// downloader (HTTPS only, public addresses, size caps).
export const MeetingBackgroundImageFetchSchema = z
  .object({
    url: z.string().url().max(2048),
  })
  .strict();

export const MeetingMediaFetchSchema = z
  .object({
    url: z.string().url().max(2048),
    name: z
      .string()
      .min(1)
      .max(200)
      .regex(
        /\.(pdf|pptx|mp4|webm)$/i,
        "Only .pdf, .pptx, .mp4, or .webm files are supported.",
      ),
  })
  .strict();

// Shared placement fields for bridge-internal content layers (video files
// and browser sources) on the meeting BACK graphics plane. Fractions of the
// stage (1920x1080, or the plane size of a portrait program); ignored in
// fullscreen mode.
const meetingContentPlacementFields = {
  mode: z.enum(["pip", "fullscreen"]).default("pip"),
  x: z.number().min(0).max(1).default(0.6),
  y: z.number().min(0).max(1).default(0.6),
  width: z.number().min(0).max(1).default(0.35),
  height: z.number().min(0).max(1).default(0.35),
  rotation: z.number().min(-360).max(360).default(0),
  rotation_x: z.number().min(-360).max(360).default(0),
  rotation_y: z.number().min(-360).max(360).default(0),
};

export const MeetingContentVideoSetSchema = z
  .object({
    // null stops playback and removes the layer.
    asset_id: z.string().min(1).max(120).nullable(),
    muted: z.boolean().default(false),
    loop: z.boolean().default(true),
    ...meetingContentPlacementFields,
  })
  // Forward-tolerant: strip unknown keys instead of rejecting, so a newer
  // webapp placement/style field never 400s an older bridge and drops content.
  .strip();

export const MeetingBrowserSourceSetSchema = z
  .object({
    // null removes the browser source layer.
    url: z.string().url().max(2048).nullable(),
    ...meetingContentPlacementFields,
  })
  // Forward-tolerant: strip unknown keys instead of rejecting (see video schema).
  .strip();

export type MeetingContentVideoSetPayloadT = z.output<
  typeof MeetingContentVideoSetSchema
>;
export type MeetingBrowserSourceSetPayloadT = z.output<
  typeof MeetingBrowserSourceSetSchema
>;
export type MeetingScreenStartPayloadT = z.output<
  typeof MeetingScreenStartSchema
>;
export type MeetingScreenPickPayloadT = z.output<
  typeof MeetingScreenPickSchema
>;

export const MeetingMediaGetSchema = z
  .object({
    asset_id: z.string().min(1).max(120),
  })
  .strict();

/** Payload of `meeting_media_delete`: same id shape as `meeting_media_get`. */
export const MeetingMediaDeleteSchema = MeetingMediaGetSchema;
