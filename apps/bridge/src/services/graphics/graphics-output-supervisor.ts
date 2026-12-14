import type { DeviceDescriptorT } from "@broadify/protocol";
import type { LoggerLikeT } from "../bridge-context.js";
import { ReconnectScheduler } from "../shared/backoff.js";
import {
  ConnectionSupervisor,
  type ConnectionSupervisorSnapshotT,
} from "../connections/connection-supervisor.js";
import type { DeviceCacheChangeT } from "../device-cache.js";
import type { GraphicsOutputConfigT } from "./graphics-schemas.js";

/**
 * How long an output has to run before a loss is retried at the shortest
 * wait again. An output whose helper exits right after every start is
 * brought back with a growing wait, not every two seconds without an end:
 * every start touches the device.
 */
export const OUTPUT_STABLE_SESSION_MS = 30_000;

export type GraphicsOutputRecoveryReasonT =
  | "init_failed"
  | "helper_exit"
  | "device_changed";

export type GraphicsOutputRecoveryStateT = {
  /** The output should be up and is not: the supervisor is bringing it back. */
  active: boolean;
  reason: GraphicsOutputRecoveryReasonT | null;
  /** Failed attempts since the output last worked. */
  attempt: number;
  nextRetryAt: number | null;
  config: GraphicsOutputConfigT | null;
};

export type GraphicsOutputConnectionSnapshotT =
  ConnectionSupervisorSnapshotT<GraphicsOutputConfigT>;

type GraphicsOutputSupervisorDepsT = {
  /**
   * Bring the output up with this config. Called for the supervisor's own
   * attempts: it has to be quiet (no status flip, no error event) and must
   * reject when the output did not come up.
   */
  reapply: (config: GraphicsOutputConfigT) => Promise<void>;
  subscribeDevices: (
    cb: (change: DeviceCacheChangeT) => void,
  ) => () => void;
  createScheduler: () => ReconnectScheduler;
  isTargetPresent: (config: GraphicsOutputConfigT) => boolean | Promise<boolean>;
  publishStatus: (reason: string) => void;
  logger: LoggerLikeT;
  now: () => number;
};

/**
 * Keeps the configured graphics output up (ADR-0014).
 *
 * The general `ConnectionSupervisor` does the work; this class is what the
 * graphics output adds to it:
 *
 * - An output the operator configured is taken over (`adopt`): the config is
 *   desired from then on. When its helper exits or its device goes away
 *   (`start` with `helper_exit`), it is brought back.
 * - An output that could not be restored at start (`start` with
 *   `init_failed`) is desired all the same.
 * - An attempt is made only while the target device is there (`canAttempt`
 *   from the device cache), so a device that is unplugged costs nothing and
 *   says nothing. A device that appears wakes the supervisor at once.
 * - While the device is there and the output still fails (held by another
 *   application), the supervisor keeps trying without an end, quietly.
 * - An output that fails again right after it came up is brought back with a
 *   growing wait (`OUTPUT_STABLE_SESSION_MS`).
 */
export class GraphicsOutputSupervisor {
  private readonly supervisor: ConnectionSupervisor<GraphicsOutputConfigT>;
  private unsubscribeDevices: (() => void) | null = null;
  private reason: GraphicsOutputRecoveryReasonT | null = null;
  /** The wait (by its attempt) that was published last. */
  private lastPublished = "";

  constructor(private readonly deps: GraphicsOutputSupervisorDepsT) {
    this.supervisor = new ConnectionSupervisor<GraphicsOutputConfigT>({
      driver: {
        open: (config) => this.deps.reapply(config),
        // The graphics manager owns the adapter: a lost one is already gone,
        // and a manual configure or reset replaces it itself.
        close: async () => undefined,
        release: async () => undefined,
      },
      canAttempt: (config) => this.deps.isTargetPresent(config),
      stableAfterMs: OUTPUT_STABLE_SESSION_MS,
      onChange: (snapshot) => this.publishChange(snapshot),
      onEvent: (event) => {
        if (event.kind === "drop") {
          this.deps.logger.warn(
            `[GraphicsOutputSupervisor] Output dropped${
              event.error ? `: ${event.error}` : ""
            }`,
          );
          return;
        }
        this.deps.logger.info(
          `[GraphicsOutputSupervisor] Output recovered after ${event.downMs} ms and ${event.failedAttempts} failed attempt(s)`,
        );
      },
      createScheduler: deps.createScheduler,
      now: deps.now,
    });
  }

  /**
   * The output should be `config` and is down: bring it back.
   *
   * @param params.reason `helper_exit` for an output that was up,
   * `init_failed` for one that could not be restored.
   */
  start(params: {
    reason: GraphicsOutputRecoveryReasonT;
    config: GraphicsOutputConfigT;
    error?: unknown;
  }): void {
    this.reason = params.reason;
    this.ensureDeviceSubscription();
    const snapshot = this.supervisor.getSnapshot();
    if (snapshot.phase === "connected" && snapshot.config === params.config) {
      this.supervisor.sessionLost(params.error);
      return;
    }
    if (snapshot.desired && snapshot.config === params.config) {
      // Already being recovered.
      return;
    }
    this.supervisor.recover(params.config, params.error);
  }

  /** The operator configured this output and it is up: keep it up from now on. */
  adopt(config: GraphicsOutputConfigT): void {
    this.reason = null;
    this.ensureDeviceSubscription();
    this.supervisor.adopt(config);
  }

  /** The output is no longer wanted as it was (a manual configure, a reset, the shutdown). */
  cancel(reason: string): void {
    this.deps.logger.debug?.(`[GraphicsOutputSupervisor] Cancelled: ${reason}`);
    this.reset();
  }

  reset(): void {
    this.reason = null;
    this.lastPublished = "";
    void this.supervisor.disconnect();
  }

  /** Stop every pending attempt for the bridge shutdown. */
  shutdown(): void {
    this.supervisor.beginShutdown();
    this.unsubscribeDevices?.();
    this.unsubscribeDevices = null;
  }

  getState(): GraphicsOutputRecoveryStateT {
    const snapshot = this.supervisor.getSnapshot();
    const active = snapshot.desired && snapshot.phase !== "connected";
    return {
      active,
      reason: active ? this.reason : null,
      attempt: snapshot.attempt,
      nextRetryAt: snapshot.nextAttemptAt,
      config: active ? snapshot.config : null,
    };
  }

  /** Desired, phase, attempts and counters of the output connection. */
  getConnectionSnapshot(): GraphicsOutputConnectionSnapshotT {
    return this.supervisor.getSnapshot();
  }

  private ensureDeviceSubscription(): void {
    if (this.unsubscribeDevices) {
      return;
    }
    this.unsubscribeDevices = this.deps.subscribeDevices((change) => {
      this.handleDeviceChange(change);
    });
  }

  private handleDeviceChange(change: DeviceCacheChangeT): void {
    const config = this.supervisor.getSnapshot().config;
    if (!config) {
      return;
    }
    const targetIds = this.getTargetPortIds(config);
    if (!change.added.some((id) => targetIds.includes(id))) {
      return;
    }
    this.reason = "device_changed";
    // Tries at once if the output waits; the check before the attempt makes
    // sure every target port is really back.
    this.supervisor.wake();
  }

  /**
   * One status per step of the recovery: when a retry is scheduled for a new
   * attempt. A wait that is only renewed (the device is still gone) and an
   * attempt that starts say nothing; that the output is back is announced by
   * the graphics manager, which applied it.
   */
  private publishChange(snapshot: GraphicsOutputConnectionSnapshotT): void {
    if (snapshot.phase !== "waiting") {
      this.lastPublished = "";
      return;
    }
    const key = `waiting:${snapshot.attempt}`;
    if (key === this.lastPublished) {
      return;
    }
    this.lastPublished = key;
    this.deps.publishStatus("output_recovery_scheduled");
  }

  private getTargetPortIds(config: GraphicsOutputConfigT): string[] {
    return [config.targets.output1Id, config.targets.output2Id].filter(
      (id): id is string => typeof id === "string" && id.length > 0,
    );
  }
}

export function hasTargetPort(
  config: GraphicsOutputConfigT,
  devices: DeviceDescriptorT[],
): boolean {
  const targetIds = [config.targets.output1Id, config.targets.output2Id].filter(
    (id): id is string => typeof id === "string" && id.length > 0,
  );
  return devices.some((device) =>
    device.ports.some((port) => targetIds.includes(port.id)),
  );
}
