import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { getBridgeContext } from "../bridge-context.js";
import { atomicWriteJson, ensureDir } from "../graphics/file-utils.js";

const SESSION_FILE = "meeting-session.json";
const SESSION_VERSION = 1;
/** A session is a handful of small objects; anything larger is not one. */
const MAX_SESSION_FILE_BYTES = 256 * 1024;

/** The camera calls the bridge replays, in replay order. */
export const MEETING_SESSION_CAMERA_METHODS = [
  "cameraOpenSet",
  "cameraStart",
  "cameraSelect",
  "cameraProgramSelect",
  "cameraPipSet",
  "cameraAutoDirector",
] as const;

export type MeetingSessionCameraMethodT =
  (typeof MEETING_SESSION_CAMERA_METHODS)[number];

/** The calls that put a camera on air; one of them means "a camera is wanted". */
export const MEETING_SESSION_CAMERA_WANTED_METHODS = [
  "cameraStart",
  "cameraOpenSet",
  "cameraSelect",
] as const satisfies readonly MeetingSessionCameraMethodT[];

const CallOptionsSchema = z.record(z.string(), z.unknown());

const SessionSchema = z
  .object({
    version: z.literal(SESSION_VERSION),
    start_options: z
      .object({
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional(),
        fps: z.number().int().positive().optional(),
      })
      .strict(),
    camera_calls: z
      .object({
        cameraOpenSet: CallOptionsSchema.optional(),
        cameraStart: CallOptionsSchema.optional(),
        cameraSelect: CallOptionsSchema.optional(),
        cameraProgramSelect: CallOptionsSchema.optional(),
        cameraPipSet: CallOptionsSchema.optional(),
        cameraAutoDirector: CallOptionsSchema.optional(),
      })
      .strict(),
    keyer_config: CallOptionsSchema.nullable(),
    virtual_camera: z.boolean(),
  })
  .strict();

/**
 * What the meeting helper manager replays into a helper: the options the
 * engine was started with, the last successful camera calls, the merged
 * keyer configuration and whether the virtual camera ran.
 */
export type MeetingSessionT = Omit<z.infer<typeof SessionSchema>, "version">;

/** Whether the session had a camera on air (and is therefore restored at the bridge's start). */
export function isCameraWantedInSession(session: MeetingSessionT): boolean {
  return MEETING_SESSION_CAMERA_WANTED_METHODS.some(
    (method) => session.camera_calls[method] !== undefined,
  );
}

/**
 * The meeting session on disk (`<userData>/meeting/meeting-session.json`).
 *
 * The bridge keeps in memory what it replays into the meeting helper after a
 * helper crash. Written to disk, the same image brings the camera back after
 * the bridge itself restarted (decision of the product owner, 2026-12-12: a
 * camera that ran comes back on its own, also without a browser). A stop by
 * the operator removes the file; the bridge's shutdown keeps it.
 *
 * Writes are serialized, so the last save wins also when callers do not
 * wait. Nothing here throws: a disk that fails costs the return of the
 * camera after the next bridge restart, not the running session.
 */
export class MeetingSessionStore {
  private filePath: string | null = null;
  private queue: Promise<void> = Promise.resolve();

  private async resolveFilePath(): Promise<string> {
    if (this.filePath) {
      return this.filePath;
    }
    const { userDataDir } = getBridgeContext();
    const dir = path.join(userDataDir, "meeting");
    await ensureDir(dir);
    this.filePath = path.join(dir, SESSION_FILE);
    return this.filePath;
  }

  private enqueue(work: () => Promise<void>, what: string): Promise<void> {
    this.queue = this.queue.then(work).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      getBridgeContext().logger.warn(`[Meeting] Failed to ${what}: ${message}`);
    });
    return this.queue;
  }

  save(session: MeetingSessionT): Promise<void> {
    return this.enqueue(async () => {
      const filePath = await this.resolveFilePath();
      await atomicWriteJson(filePath, { version: SESSION_VERSION, ...session });
    }, "persist the meeting session");
  }

  clear(): Promise<void> {
    return this.enqueue(async () => {
      const filePath = await this.resolveFilePath();
      await fs.rm(filePath, { force: true });
    }, "remove the persisted meeting session");
  }

  /** The persisted session, or null when there is none this bridge can use. */
  async load(): Promise<MeetingSessionT | null> {
    await this.queue;
    try {
      const filePath = await this.resolveFilePath();
      const stat = await fs.stat(filePath).catch(() => null);
      if (!stat) {
        return null;
      }
      if (stat.size > MAX_SESSION_FILE_BYTES) {
        getBridgeContext().logger.warn(
          `[Meeting] Ignoring the persisted meeting session: ${stat.size} bytes is not a session`,
        );
        return null;
      }
      const parsed = SessionSchema.safeParse(
        JSON.parse(await fs.readFile(filePath, "utf-8")),
      );
      if (!parsed.success) {
        getBridgeContext().logger.warn(
          "[Meeting] Ignoring the persisted meeting session: not a session of this bridge version",
        );
        return null;
      }
      const { version: _version, ...session } = parsed.data;
      return session;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      getBridgeContext().logger.warn(
        `[Meeting] Failed to read the persisted meeting session: ${message}`,
      );
      return null;
    }
  }
}
