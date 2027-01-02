import { z } from "zod";

import { isSafeRecordingPath } from "../shared/recording-paths.js";

/**
 * Zod schemas for the `pgm_*` relay commands (live program preview).
 * Strict by default: the web app never sends unknown keys, and the command
 * route injects `viewer_user_id` / `ice_servers` server-side, so a payload
 * carrying them from the browser is rejected there, not here.
 */
export const PGM_COMMAND_PREFIX = "pgm_";

export const PGM_SDP_MAX_BYTES = 32_768;
export const PGM_SDP_MAX_LINES = 400;

export const PgmEmptyPayloadSchema = z.object({}).strict();

export const PgmSessionIdSchema = z.string().uuid();

export const PgmProfileSchema = z.enum(["auto", "lan", "remote"]);

export const PgmSourceSelectSchema = z
  .object({
    input_id: z.string().trim().min(1).max(256),
    profile: PgmProfileSchema.optional(),
    // The operator agreed to end the running recording.
    stop_recording: z.boolean().optional(),
  })
  .strict();

export const PgmSourceClearSchema = z
  .object({ stop_recording: z.boolean().optional() })
  .strict();

export const PgmIceServerSchema = z
  .object({
    urls: z.array(z.string().trim().min(1).max(256)).min(1).max(4),
    username: z.string().max(256).optional(),
    credential: z.string().max(256).optional(),
  })
  .strict();

/**
 * Structural checks on a recvonly offer. Deliberately not a full SDP parser:
 * libdatachannel validates the rest when the answer is built.
 */
export function isSaneRecvonlyOffer(sdp: string): boolean {
  if (sdp.length === 0 || sdp.length > PGM_SDP_MAX_BYTES) {
    return false;
  }
  const lines = sdp.split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length === 0 || lines.length > PGM_SDP_MAX_LINES) {
    return false;
  }
  if (!lines[0]?.startsWith("v=0")) {
    return false;
  }
  const videoSections = lines.filter((line) => line.startsWith("m=video ")).length;
  const audioSections = lines.filter((line) => line.startsWith("m=audio ")).length;
  const otherSections = lines.filter(
    (line) => line.startsWith("m=") && !line.startsWith("m=video ") && !line.startsWith("m=audio "),
  ).length;
  if (videoSections !== 1 || audioSections > 1 || otherSections > 0) {
    return false;
  }
  if (lines.some((line) => line === "a=ice-lite")) {
    return false;
  }
  if (lines.some((line) => line === "a=sendrecv" || line === "a=sendonly")) {
    return false;
  }
  return true;
}

export const PgmWebrtcOfferSchema = z
  .object({
    session_id: PgmSessionIdSchema,
    sdp: z.string().refine(isSaneRecvonlyOffer, { message: "Offer must be a single recvonly video (+ optional audio) SDP." }),
    viewer_user_id: z.string().uuid(),
    ice_servers: z.array(PgmIceServerSchema).max(4),
    label: z.string().trim().max(64).optional(),
  })
  .strict();

/**
 * Ladder profile of the meeting program stream, picked by the web app per viewer:
 * `remote` (720p30, ~2.5 Mbit/s) for TURN paths and thin uplinks, `lan` for
 * source-native up to 1080p, `auto` (default) = lan. The helper lets the first
 * viewer pick; later viewers join that encoder.
 */
export const MeetingProgramProfileSchema = z.enum(["auto", "lan", "remote"]);
export type MeetingProgramProfileT = z.infer<typeof MeetingProgramProfileSchema>;

/** `meeting_program_offer`: the PGM offer plus the optional ladder profile (additive; `pgm_webrtc_offer` stays strict). */
export const MeetingProgramOfferSchema = PgmWebrtcOfferSchema.extend({
  profile: MeetingProgramProfileSchema.optional(),
}).strict();

export const PgmWebrtcCloseSchema = z
  .object({
    session_id: PgmSessionIdSchema,
    viewer_user_id: z.string().uuid(),
  })
  .strict();

export type PgmSourceSelectT = z.infer<typeof PgmSourceSelectSchema>;
export type PgmWebrtcOfferT = z.infer<typeof PgmWebrtcOfferSchema>;
export type MeetingProgramOfferT = z.infer<typeof MeetingProgramOfferSchema>;
export type PgmWebrtcCloseT = z.infer<typeof PgmWebrtcCloseSchema>;

export const PgmSnapshotSchema = z.object({ quality: z.number().min(0.3).max(0.95).optional() }).strict();

export const PgmRecordingPickPathSchema = z.object({ default_name: z.string().trim().min(1).max(120).optional(), locale: z.string().max(8).optional() }).strict();

/** file_path optional: the bridge falls back to a timestamped file in the user's Movies folder. */
export const PgmRecordingStartSchema = z
  .object({ file_path: z.string().trim().min(1).max(1024).refine((filePath) => isSafeRecordingPath(filePath, "mp4"), { message: "file_path must be an absolute .mp4 path without parent traversal" }).optional() })
  .strict();

export type PgmSnapshotT = z.infer<typeof PgmSnapshotSchema>;
export type PgmRecordingStartT = z.infer<typeof PgmRecordingStartSchema>;
