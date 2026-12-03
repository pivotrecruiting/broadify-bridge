import type {
  GraphicsProgramFormatMismatchDataT,
  MeetingProgramFormatT,
} from "@broadify/protocol";

import type { MeetingGraphicsPlaneT } from "../graphics/graphics-schemas.js";

/**
 * `errorCode` of a `graphics_send` that asked for the format guard
 * (`rejectFormatMismatch: true`) and was laid out for another program format
 * than the running meeting engine (ADR-0010, addendum 2026-11-26).
 */
export const GRAPHICS_PROGRAM_FORMAT_MISMATCH_CODE =
  "graphics_program_format_mismatch";

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readRenderInfo(
  payload: Record<string, unknown>,
): { width: unknown; height: unknown; fps: unknown } | null {
  const bundle = payload.bundle;
  if (!bundle || typeof bundle !== "object") {
    return null;
  }
  const manifest = (bundle as Record<string, unknown>).manifest;
  if (!manifest || typeof manifest !== "object") {
    return null;
  }
  const render = (manifest as Record<string, unknown>).render;
  if (!render || typeof render !== "object") {
    return null;
  }
  const info = render as Record<string, unknown>;
  return { width: info.width, height: info.height, fps: info.fps };
}

/**
 * The refusal data for a meeting layer laid out for another program format,
 * or null when the layer may be drawn. Refused only when ALL hold:
 * - the client asked for it (`rejectFormatMismatch === true`; without the
 *   flag older clients keep the warning-only behaviour of `sendLayer`);
 * - the engine runs (`program` is not null);
 * - `bundle.manifest.render.width` and `.height` are both numbers;
 * - one of them differs from the running program.
 * A frame-rate difference alone is never refused: the layout does not depend
 * on it, and `sendLayer` aligns `render.fps` with the plane as before.
 *
 * `program` must be the engine's `program_format`
 * (`meetingHelperManager.getProgramFormat()`), not the plane's output config:
 * during an engine restart the two planes are reconfigured one after the
 * other, and a client with the new, correct format would be refused in that
 * window.
 */
export function findMeetingGraphicsFormatMismatch(
  payload: Record<string, unknown>,
  program: MeetingProgramFormatT | null,
  plane: MeetingGraphicsPlaneT,
): GraphicsProgramFormatMismatchDataT | null {
  if (payload.rejectFormatMismatch !== true || !program) {
    return null;
  }
  const render = readRenderInfo(payload);
  if (!render) {
    return null;
  }
  const width = readNumber(render.width);
  const height = readNumber(render.height);
  if (width === null || height === null) {
    return null;
  }
  if (width === program.width && height === program.height) {
    return null;
  }
  return {
    expected: { width: program.width, height: program.height, fps: program.fps },
    got: { width, height, fps: readNumber(render.fps) },
    plane,
  };
}

/** The `error` text of the refusal (no layer contents). */
export function describeMeetingGraphicsFormatMismatch(
  mismatch: GraphicsProgramFormatMismatchDataT,
): string {
  return `The graphic was laid out for ${mismatch.got.width}x${mismatch.got.height}, the meeting program runs at ${mismatch.expected.width}x${mismatch.expected.height}.`;
}
