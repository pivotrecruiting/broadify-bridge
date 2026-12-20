import type { ConnectionStateT } from "@broadify/protocol";
import {
  CONNECTION_NOT_SWITCHABLE,
  ConnectionRegistryError,
  type RegisteredConnectionT,
} from "../connections/connection-registry.js";
import {
  DerivedConnectionTracker,
  type DerivedConnectionT,
} from "../connections/derived-connection-tracker.js";

/** Id of the virtual camera; the only one of its kind. */
export const VIRTUAL_CAMERA_CONNECTION_ID = "virtual_camera";

/** Whether the virtual camera can deliver the program, from one status read. */
export type VirtualCameraReadinessT = {
  ready: boolean;
  /** The reason it is not ready, in the helper's code; null without one. */
  code: string | null;
  message: string | null;
};

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value : null;

/**
 * Reads the virtual camera part of a meeting status
 * (`MeetingHelperClient.virtualCameraStatus`): on macOS the state of the
 * camera extension (`running`, with `code` and `message` while it is not
 * active), on Windows the state of the helper's own virtual camera
 * (`active`, `supported`, `last_error`).
 *
 * @returns Null for a value that is no status object.
 */
export function readVirtualCameraReadiness(
  status: unknown,
): VirtualCameraReadinessT | null {
  if (!status || typeof status !== "object" || Array.isArray(status)) {
    return null;
  }
  const record = status as Record<string, unknown>;
  if (typeof record.active === "boolean") {
    if (record.active) {
      return { ready: true, code: null, message: null };
    }
    return {
      ready: false,
      code:
        record.supported === false
          ? "virtual_camera_unsupported"
          : "virtual_camera_not_active",
      message: text(record.last_error),
    };
  }
  if (typeof record.running === "boolean") {
    if (record.running) {
      return { ready: true, code: null, message: null };
    }
    return {
      ready: false,
      code: text(record.code) ?? "virtual_camera_not_active",
      message: text(record.message),
    };
  }
  return null;
}

/**
 * What the meeting helper manager knows about the virtual camera at one
 * moment. Observing costs no call to the helper.
 */
export type MeetingVirtualCameraObservationT = {
  /**
   * The virtual camera was switched on (by the engine start or by the
   * operator) and not switched off since.
   */
  wanted: boolean;
  /** Lifecycle of the helper process. */
  helper: "stopped" | "starting" | "running" | "error";
  /** Why the helper is not running, when the manager knows. */
  helperError: string | null;
  /** Failed restarts of the helper since it last ran. */
  restartAttempt: number;
  /** When the next restart is due (ms since epoch); null without one. */
  restartDueAt: number | null;
  /** The last status read of the running helper; null while not read. */
  status: VirtualCameraReadinessT | null;
};

const OFF: DerivedConnectionT = {
  phase: "off",
  attempt: 0,
  nextAttemptAt: null,
  error: null,
};

function derive(observation: MeetingVirtualCameraObservationT): DerivedConnectionT {
  if (!observation.wanted) {
    return OFF;
  }

  if (observation.helper === "running") {
    const status = observation.status;
    if (!status) {
      return { phase: "connecting", attempt: 0, nextAttemptAt: null, error: null };
    }
    if (status.ready) {
      return { phase: "connected", attempt: 0, nextAttemptAt: null, error: null };
    }
    // Switched on, but the system does not offer it yet (the extension waits
    // for an approval or a restart, the registration is missing): nothing
    // tries on a timer; the next start or the operator's step ends it.
    return {
      phase: "connecting",
      attempt: 0,
      nextAttemptAt: null,
      error: {
        code: status.code ?? "virtual_camera_not_active",
        message: status.message ?? "The virtual camera is not active.",
      },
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
 * The virtual camera as one entry of the bridge's connection list
 * (ADR-0014): whether it is switched on and whether the system really
 * offers it to other programs.
 *
 * The meeting helper manager keeps owning it: it arms the virtual camera
 * with the engine, arms it again after a helper crash and after a bridge
 * restart. The tracker only turns what the manager observes into the list's
 * vocabulary. It holds no timer and calls nothing.
 */
export class MeetingVirtualCameraConnectionTracker {
  private readonly tracker: DerivedConnectionTracker;

  constructor(deps: TrackerDepsT = {}) {
    this.tracker = new DerivedConnectionTracker({
      id: VIRTUAL_CAMERA_CONNECTION_ID,
      kind: "virtual_camera",
      now: deps.now,
    });
  }

  /** Take in what the manager knows now; listeners hear of a change. */
  observe(observation: MeetingVirtualCameraObservationT): void {
    this.tracker.apply({
      desired: observation.wanted,
      derived: derive(observation),
      target: observation.wanted ? { kind: "virtual_camera" } : null,
    });
  }

  getState(): ConnectionStateT {
    return this.tracker.getState();
  }

  subscribe(listener: () => void): () => void {
    return this.tracker.subscribe(listener);
  }
}

/**
 * The virtual camera for `ConnectionRegistry.register`. Read-only: it is
 * switched with `meeting_output_configure` (target `virtual_camera`, action
 * `start` or `stop`), which also carries the helper's guidance when the
 * system does not offer the camera yet.
 */
export function createMeetingVirtualCameraConnection(
  tracker: MeetingVirtualCameraConnectionTracker,
): RegisteredConnectionT {
  return {
    id: VIRTUAL_CAMERA_CONNECTION_ID,
    kind: "virtual_camera",
    getState: () => tracker.getState(),
    async setDesired(): Promise<void> {
      throw new ConnectionRegistryError(
        CONNECTION_NOT_SWITCHABLE,
        "The virtual camera is switched with meeting_output_configure (target virtual_camera)",
      );
    },
    subscribe: (listener) => tracker.subscribe(listener),
  };
}
