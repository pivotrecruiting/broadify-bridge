import type {
  ConnectionErrorT,
  ConnectionPhaseT,
  ConnectionStateT,
  ConnectionTargetT,
} from "@broadify/protocol";
import {
  CONNECTION_NOT_SWITCHABLE,
  ConnectionRegistryError,
  toConnectionStats,
  type RegisteredConnectionT,
} from "../connections/connection-registry.js";
import { ConnectionStats } from "../shared/connection-stats.js";

/** Id of the meeting camera; the only one of its kind today. */
export const MEETING_CAMERA_CONNECTION_ID = "meeting_camera";

/**
 * What the meeting helper manager knows about the camera at one moment.
 * Everything in here is already known to the manager; observing costs no
 * call to the helper.
 */
export type MeetingCameraObservationT = {
  /** A camera was started through the bridge and not stopped since. */
  wanted: boolean;
  /** Lifecycle of the helper process. */
  helper: "stopped" | "starting" | "running" | "error";
  /** Why the helper is not running, when the manager knows. */
  helperError: string | null;
  /** Failed restarts of the helper since it last ran. */
  restartAttempt: number;
  /** When the next restart is due (ms since epoch); null without one. */
  restartDueAt: number | null;
  /** Camera fields of the helper's last status read; null while not read. */
  camera: {
    running: boolean;
    /** The camera stopped delivering frames and the helper is reopening it. */
    stalled: boolean;
    lastError: string | null;
  } | null;
  /** Failed attempts to open the camera again in a helper that runs. */
  cameraRetryAttempt: number;
  /** When the next such attempt is due (ms since epoch); null without one. */
  cameraRetryDueAt: number | null;
  /** The camera the operator chose, for display. */
  target: { stable_key?: string; camera_index?: number } | null;
};

type DerivedT = {
  phase: ConnectionPhaseT;
  attempt: number;
  nextAttemptAt: number | null;
  error: { code: string; message: string } | null;
};

const OFF: DerivedT = { phase: "off", attempt: 0, nextAttemptAt: null, error: null };

function derive(observation: MeetingCameraObservationT): DerivedT {
  if (!observation.wanted) {
    return OFF;
  }

  if (observation.helper === "running") {
    const camera = observation.camera;
    const attempt = observation.cameraRetryAttempt;
    if (!camera) {
      return { phase: "connecting", attempt, nextAttemptAt: null, error: null };
    }
    if (camera.stalled) {
      return {
        phase: "connecting",
        attempt,
        nextAttemptAt: null,
        error: {
          code: "camera_stalled",
          message:
            camera.lastError ??
            "The camera stopped delivering frames; the helper is reopening it.",
        },
      };
    }
    if (camera.running) {
      return { phase: "connected", attempt: 0, nextAttemptAt: null, error: null };
    }
    const error = {
      code: "camera_not_running",
      message: camera.lastError ?? "The camera is not running.",
    };
    if (observation.cameraRetryDueAt !== null) {
      return {
        phase: "waiting",
        attempt,
        nextAttemptAt: observation.cameraRetryDueAt,
        error,
      };
    }
    // Nothing is scheduled: an open is under way (a command, or the replay
    // after a restart).
    return {
      phase: "connecting",
      attempt,
      nextAttemptAt: null,
      error: camera.lastError ? error : null,
    };
  }

  if (observation.helper === "error") {
    const error = {
      code: "helper_crashed",
      message: observation.helperError ?? "The meeting helper is not running.",
    };
    if (observation.restartDueAt !== null) {
      return {
        phase: "waiting",
        attempt: observation.restartAttempt,
        nextAttemptAt: observation.restartDueAt,
        error,
      };
    }
    // The restart attempt itself runs.
    return {
      phase: "connecting",
      attempt: observation.restartAttempt,
      nextAttemptAt: null,
      error,
    };
  }

  // Starting, or wanted from the last bridge run and not started yet.
  return {
    phase: "connecting",
    attempt: observation.restartAttempt,
    nextAttemptAt: null,
    error: null,
  };
}

type TrackerDepsT = {
  now?: () => number;
};

/**
 * The meeting camera as one entry of the bridge's connection list
 * (ADR-0014): whether a camera is wanted, what it is doing right now and
 * what the bridge does about it.
 *
 * The meeting helper manager keeps owning the camera: it starts the helper,
 * restarts it after a crash and opens the camera again. The tracker only
 * turns what the manager observes into the list's vocabulary, remembers when
 * a phase began and counts losses and returns. It holds no timer and calls
 * nothing.
 */
export class MeetingCameraConnectionTracker {
  private readonly now: () => number;
  private readonly stats: ConnectionStats;
  private readonly listeners = new Set<() => void>();
  private derived: DerivedT = OFF;
  private desired = false;
  private since: number;
  private target: ConnectionTargetT | null = null;
  private lastError: ConnectionErrorT | null = null;
  private signature = "";

  constructor(deps: TrackerDepsT = {}) {
    this.now = deps.now ?? Date.now;
    this.stats = new ConnectionStats({ now: this.now });
    this.since = this.now();
  }

  /** Take in what the manager knows now; listeners hear of a change. */
  observe(observation: MeetingCameraObservationT): void {
    const next = derive(observation);
    const now = this.now();

    for (let failed = this.derived.attempt; failed < next.attempt; failed += 1) {
      this.stats.attemptFailed(next.error?.message ?? null);
    }
    this.stats.observe(next.phase === "connected", {
      requested: !observation.wanted,
      error: next.error?.message ?? null,
    });

    if (next.phase !== this.derived.phase) {
      this.since = now;
    }
    if (!next.error) {
      this.lastError = null;
    } else if (
      this.lastError?.code !== next.error.code ||
      this.lastError.message !== next.error.message
    ) {
      this.lastError = { ...next.error, at: now };
    }
    this.derived = next;
    this.desired = observation.wanted;
    this.target =
      observation.wanted && observation.target
        ? { kind: "meeting_camera", ...observation.target }
        : null;

    const signature = JSON.stringify([
      this.desired,
      next.phase,
      next.attempt,
      next.nextAttemptAt,
      this.lastError?.code ?? null,
      this.lastError?.message ?? null,
      this.target,
    ]);
    if (signature === this.signature) {
      return;
    }
    this.signature = signature;
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  getState(): ConnectionStateT {
    return {
      id: MEETING_CAMERA_CONNECTION_ID,
      kind: "meeting_camera",
      desired: this.desired,
      phase: this.derived.phase,
      since: this.since,
      target: this.target,
      attempt: this.derived.attempt,
      next_attempt_at: this.derived.nextAttemptAt,
      last_error: this.lastError,
      stats: toConnectionStats(this.stats.snapshot()),
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

/**
 * The meeting camera for `ConnectionRegistry.register`. Read-only: a camera
 * is started with `meeting_camera_start` (or `meeting_camera_open_set`) and
 * stopped with `meeting_camera_stop`, which also name the device.
 */
export function createMeetingCameraConnection(
  tracker: MeetingCameraConnectionTracker,
): RegisteredConnectionT {
  return {
    id: MEETING_CAMERA_CONNECTION_ID,
    kind: "meeting_camera",
    getState: () => tracker.getState(),
    async setDesired(): Promise<void> {
      throw new ConnectionRegistryError(
        CONNECTION_NOT_SWITCHABLE,
        "The meeting camera is started with meeting_camera_start and stopped with meeting_camera_stop",
      );
    },
    subscribe: (listener) => tracker.subscribe(listener),
  };
}
