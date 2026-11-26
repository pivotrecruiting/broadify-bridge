import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import type { MeetingCameraRotationT } from "@broadify/protocol";

import { getBridgeContext } from "../bridge-context.js";
import { atomicWriteJson } from "../graphics/file-utils.js";

/** Most cameras remembered; the oldest entry goes first. */
export const MEETING_CAMERA_ROTATIONS_MAX_ENTRIES = 32;

const StoredRotationSchema = z.union([z.literal(90), z.literal(180), z.literal(270)]);

/**
 * Persisted camera rotations (<userDataDir>/meeting/camera-rotations.json,
 * ADR-0010 addendum 2026-11-26). The rotation belongs to the set-up at the
 * bridge machine (this camera is mounted upright), not to a browser: kept in
 * the web app's per-tab preferences, a tablet with a stale copy would reset it
 * on its next camera start. 0 is never stored. Keys are local device ids
 * (`stable_key`), which leave the machine only in the camera list as before.
 */
export const MeetingCameraRotationsFileSchema = z
  .object({
    version: z.literal(1),
    rotations: z.record(z.string().min(1).max(1024), StoredRotationSchema),
  })
  .strict();

export type MeetingCameraRotationsFileT = z.infer<typeof MeetingCameraRotationsFileSchema>;

export type MeetingCameraRotationEntryT = {
  stable_key: string;
  rotation: MeetingCameraRotationT;
};

export class MeetingCameraRotationStore {
  private readonly filePath: string;
  private rotations: Map<string, Exclude<MeetingCameraRotationT, 0>> | null = null;
  // One write at a time: each set() starts from the map the previous one
  // left, so two concurrent sets (two clients turning two cameras) keep both.
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(userDataDir: string) {
    this.filePath = join(userDataDir, "meeting", "camera-rotations.json");
  }

  /** Every stored rotation, oldest first. A missing or broken file is empty. */
  list(): MeetingCameraRotationEntryT[] {
    return Array.from(this.load(), ([stable_key, rotation]) => ({ stable_key, rotation }));
  }

  /** The rotation of one camera, 0 when none is stored. */
  get(stableKey: string): MeetingCameraRotationT {
    return this.load().get(stableKey) ?? 0;
  }

  /**
   * Stores a rotation (0 removes the entry). A changed entry becomes the
   * newest; beyond `MEETING_CAMERA_ROTATIONS_MAX_ENTRIES` the oldest go.
   * Sets run one after another; a failed write leaves the stored map as it
   * was and does not hold up the next set.
   */
  set(stableKey: string, rotation: MeetingCameraRotationT): Promise<void> {
    const write = this.writeQueue.then(() => this.write(stableKey, rotation));
    this.writeQueue = write.catch(() => undefined);
    return write;
  }

  private async write(stableKey: string, rotation: MeetingCameraRotationT): Promise<void> {
    const rotations = new Map(this.load());
    rotations.delete(stableKey);
    if (rotation !== 0) {
      rotations.set(stableKey, rotation);
    }
    while (rotations.size > MEETING_CAMERA_ROTATIONS_MAX_ENTRIES) {
      const oldest = rotations.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      rotations.delete(oldest);
    }
    await atomicWriteJson(
      this.filePath,
      MeetingCameraRotationsFileSchema.parse({
        version: 1,
        rotations: Object.fromEntries(rotations),
      }),
    );
    this.rotations = rotations;
  }

  private load(): Map<string, Exclude<MeetingCameraRotationT, 0>> {
    if (this.rotations) {
      return this.rotations;
    }
    this.rotations = new Map();
    if (!existsSync(this.filePath)) {
      return this.rotations;
    }
    try {
      const parsed = MeetingCameraRotationsFileSchema.safeParse(
        JSON.parse(readFileSync(this.filePath, "utf8")),
      );
      if (parsed.success) {
        this.rotations = new Map(Object.entries(parsed.data.rotations));
      }
    } catch {
      // A broken file reads as no rotations; the next set() rewrites it.
    }
    return this.rotations;
  }
}

let sharedStore: { userDataDir: string; store: MeetingCameraRotationStore } | null = null;

/** The store of this bridge's user data directory. */
export function getMeetingCameraRotationStore(): MeetingCameraRotationStore {
  const { userDataDir } = getBridgeContext();
  if (!sharedStore || sharedStore.userDataDir !== userDataDir) {
    sharedStore = { userDataDir, store: new MeetingCameraRotationStore(userDataDir) };
  }
  return sharedStore.store;
}
