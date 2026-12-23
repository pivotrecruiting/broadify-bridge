import type { CompanionButtonsT, CompanionStatusT } from "@broadify/protocol";

import { getBridgeContext } from "../bridge-context.js";
import {
  ConnectionSupervisor,
  type ConnectionSupervisorSnapshotT,
} from "../connections/connection-supervisor.js";
import type { ReconnectScheduler } from "../shared/backoff.js";
import { scanCompanionButtons, type ScannerSessionT } from "./companion-button-scanner.js";
import {
  CompanionConnectionStore,
  isSameCompanionTarget,
  toCompanionConfig,
} from "./companion-connection-store.js";
import { CompanionError, companionErrorCode } from "./companion-errors.js";
import { pressCompanionButton } from "./companion-http-client.js";
import { CompanionSatelliteSession, type SatelliteHelloT } from "./companion-satellite-client.js";
import type {
  CompanionConfigT,
  CompanionListOptionsT,
  CompanionLocationT,
  CompanionPersistedT,
} from "./companion-schemas.js";

/** A session that lasted this long counts as stable (the waits start short again). */
const STABLE_SESSION_MS = 10_000;

/** The part of a Satellite session the service needs. */
export type CompanionSessionT = ScannerSessionT & {
  onLost(listener: (error: CompanionError) => void): void;
  close(): void;
};

export type CompanionServiceDepsT = {
  store?: Pick<CompanionConnectionStore, "read" | "write">;
  openSession?: (config: CompanionConfigT) => Promise<CompanionSessionT>;
  press?: (config: CompanionConfigT, location: CompanionLocationT) => Promise<void>;
  scan?: (session: CompanionSessionT, options: CompanionListOptionsT) => Promise<CompanionButtonsT>;
  createScheduler?: () => ReconnectScheduler;
  now?: () => number;
};

function log(level: "info" | "warn", message: string): void {
  try {
    getBridgeContext().logger[level](`[Companion] ${message}`);
  } catch {
    // No bridge context (tests, early start): nothing to log to.
  }
}

/**
 * Bitfocus Companion on the network. The Satellite session (button states) is
 * the `companion` connection of the bridge's list and is kept up by a
 * `ConnectionSupervisor` without an end while it is desired (ADR-0014); a
 * press goes over Companion's HTTP remote control and works whether or not the
 * session is up. Companion sits beside the mixer, never in its slot.
 */
export class CompanionService {
  private readonly store: Pick<CompanionConnectionStore, "read" | "write">;
  private readonly openSessionFn: (config: CompanionConfigT) => Promise<CompanionSessionT>;
  private readonly pressFn: (config: CompanionConfigT, location: CompanionLocationT) => Promise<void>;
  private readonly scanFn: (session: CompanionSessionT, options: CompanionListOptionsT) => Promise<CompanionButtonsT>;
  private readonly supervisor: ConnectionSupervisor<CompanionConfigT>;
  private readonly listeners = new Set<() => void>();
  private session: CompanionSessionT | null = null;
  private persisted: CompanionPersistedT | null = null;
  private loaded = false;
  private hello: SatelliteHelloT | null = null;
  private scanning: Promise<CompanionButtonsT> | null = null;

  constructor(deps: CompanionServiceDepsT = {}) {
    this.store = deps.store ?? new CompanionConnectionStore();
    this.openSessionFn =
      deps.openSession ?? ((config) => CompanionSatelliteSession.open(config.host, config.satellite_port));
    this.pressFn = deps.press ?? ((config, location) => pressCompanionButton(config, location));
    this.scanFn = deps.scan ?? ((session, options) => scanCompanionButtons(session, options));
    this.supervisor = new ConnectionSupervisor<CompanionConfigT>({
      driver: {
        open: (config) => this.openSession(config),
        close: async () => this.closeSession(),
        release: async () => this.closeSession(),
      },
      onChange: () => this.notify(),
      onEvent: (event) =>
        event.kind === "drop"
          ? log("warn", `Satellite session lost${event.error ? `: ${event.error}` : ""}`)
          : log("info", `Satellite session back after ${event.downMs} ms`),
      keepTryingAfterManualFailure: async (config) => {
        const persisted = await this.loadPersisted();
        return !!persisted?.worked && isSameCompanionTarget(toCompanionConfig(persisted), config);
      },
      stableAfterMs: STABLE_SESSION_MS,
      errorCode: companionErrorCode,
      createScheduler: deps.createScheduler,
      now: deps.now,
    });
  }

  /** Set up this Companion and connect it now (the operator asked). Rejects when the first attempt fails. */
  async configure(config: CompanionConfigT): Promise<CompanionStatusT> {
    const previous = await this.loadPersisted();
    const sameTarget = previous ? isSameCompanionTarget(toCompanionConfig(previous), config) : false;
    const persisted: CompanionPersistedT = { ...config, desired: true, worked: sameTarget && previous!.worked };
    await this.savePersisted(persisted);
    try {
      await this.supervisor.connect(config, "manual");
    } catch (error) {
      // A target that never worked is not retried (it may be a typo): it stays
      // set up for the form, but is not connected at the next start either.
      if (!this.supervisor.getSnapshot().desired) {
        await this.savePersisted({ ...persisted, desired: false });
      }
      throw error;
    }
    return this.getStatus();
  }

  /** Connect the persisted target and keep it connected; resolves once it is desired. */
  async connectPersisted(): Promise<void> {
    const persisted = await this.loadPersisted();
    if (!persisted) {
      throw new CompanionError("companion_not_configured", "No Companion is set up on this bridge");
    }
    if (!persisted.desired) {
      await this.savePersisted({ ...persisted, desired: true });
    }
    await this.supervisor.connect(toCompanionConfig(persisted), "restore");
  }

  /** The operator's disconnect: remembered across restarts. */
  async disconnect(): Promise<CompanionStatusT> {
    const persisted = await this.loadPersisted();
    if (persisted?.desired) {
      await this.savePersisted({ ...persisted, desired: false });
    }
    await this.supervisor.disconnect();
    return this.getStatus();
  }

  /** At the bridge's start: connect a desired target, without waiting for it. */
  async restoreOnBoot(): Promise<void> {
    const persisted = await this.loadPersisted();
    if (!persisted?.desired) {
      this.notify();
      return;
    }
    log("info", `Restoring the connection to ${persisted.host}`);
    void this.supervisor.connect(toCompanionConfig(persisted), "restore");
  }

  /** Stop retrying and close the session, without touching what is desired. */
  shutdown(): void {
    this.supervisor.beginShutdown();
    this.closeSession();
  }

  async press(location: CompanionLocationT): Promise<void> {
    const persisted = await this.loadPersisted();
    if (!persisted) {
      throw new CompanionError("companion_not_configured", "No Companion is set up on this bridge");
    }
    await this.pressFn(toCompanionConfig(persisted), location);
  }

  /** Reads Companion's buttons; one scan at a time, a second caller gets the running one. */
  async listButtons(options: CompanionListOptionsT): Promise<CompanionButtonsT> {
    if (this.scanning) {
      return this.scanning;
    }
    const session = this.session;
    if (!session) {
      const persisted = await this.loadPersisted();
      throw persisted
        ? new CompanionError("companion_not_connected", "The Satellite session with Companion is not up")
        : new CompanionError("companion_not_configured", "No Companion is set up on this bridge");
    }
    this.scanning = this.scanFn(session, options).finally(() => {
      this.scanning = null;
    });
    return this.scanning;
  }

  async getStatus(): Promise<CompanionStatusT> {
    const persisted = await this.loadPersisted();
    const snapshot = this.supervisor.getSnapshot();
    return {
      configured: !!persisted,
      host: persisted?.host ?? null,
      http_port: persisted?.http_port ?? null,
      satellite_port: persisted?.satellite_port ?? null,
      desired: snapshot.desired,
      phase: snapshot.phase,
      companion_version: this.hello?.companionVersion ?? null,
      api_version: this.hello?.apiVersion ?? null,
      subscriptions: this.hello?.subscriptions ?? null,
      last_error: snapshot.lastError,
    };
  }

  getConnectionSnapshot(): ConnectionSupervisorSnapshotT<CompanionConfigT> {
    return this.supervisor.getSnapshot();
  }

  /** The operator's target, connected or not; null before it was loaded or when none is set up. */
  getPersistedChoice(): CompanionConfigT | null {
    return this.persisted ? toCompanionConfig(this.persisted) : null;
  }

  async loadPersistedChoice(): Promise<CompanionConfigT | null> {
    const persisted = await this.loadPersisted();
    return persisted ? toCompanionConfig(persisted) : null;
  }

  onConnectionChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async openSession(config: CompanionConfigT): Promise<void> {
    this.closeSession();
    const session = await this.openSessionFn(config);
    this.session = session;
    this.hello = session.hello;
    session.onLost((error) => {
      if (this.session !== session) {
        return;
      }
      this.session = null;
      this.supervisor.sessionLost(error);
    });
    log(
      "info",
      `Satellite session with Companion ${session.hello.companionVersion ?? "?"} (API ${session.hello.apiVersion ?? "?"}, subscriptions ${String(session.hello.subscriptions)})`
    );
    const persisted = await this.loadPersisted();
    if (persisted && !persisted.worked && isSameCompanionTarget(toCompanionConfig(persisted), config)) {
      await this.savePersisted({ ...persisted, worked: true });
    }
  }

  private closeSession(): void {
    const session = this.session;
    this.session = null;
    session?.close();
  }

  private async loadPersisted(): Promise<CompanionPersistedT | null> {
    if (!this.loaded) {
      this.persisted = await this.store.read();
      this.loaded = true;
    }
    return this.persisted;
  }

  private async savePersisted(persisted: CompanionPersistedT): Promise<void> {
    this.persisted = persisted;
    this.loaded = true;
    await this.store.write(persisted);
    this.notify();
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      listener();
    }
  }
}

export const companionService = new CompanionService();
