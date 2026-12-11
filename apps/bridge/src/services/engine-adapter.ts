import type {
  EngineAdapter,
  EngineConnectConfig,
  EnsureVmixBrowserInputConfigT,
  EnsureVmixBrowserInputResultT,
  VmixActionConfigT,
  VmixActionResultT,
} from "./engine/engine-adapter-interface.js";
import { createEngineAdapter } from "./engine/adapter-factory.js";
import { engineConnectionStore } from "./engine/engine-connection-store.js";
import { EngineStateStore } from "./engine/engine-state-store.js";
import { websocketManager } from "./websocket-manager.js";
import type { EngineStateT, EngineStatusT, MacroT } from "./engine-types.js";
import { getBridgeContext } from "./bridge-context.js";
import { getErrorCode } from "./shared/error-code.js";
import {
  EngineError,
  EngineErrorCode,
  createAlreadyConnectedError,
  createAlreadyConnectingError,
  createNotConnectedError,
} from "./engine/engine-errors.js";
import {
  publishEngineErrorEvent,
  publishEngineMacroExecutionEvent,
  publishEngineStatusEvent,
} from "./engine/engine-event-publisher.js";
import {
  ConnectionSupervisor,
  type ConnectionOpenModeT,
  type ConnectionSupervisorEventT,
  type ConnectionSupervisorSnapshotT,
} from "./connections/connection-supervisor.js";
import type { ConnectionStatsSnapshotT } from "./shared/connection-stats.js";
import { isSameEngineConnectConfig } from "./engine/engine-connect-schema.js";
import { isSessionLogEnabled, recordSwitcherEvent } from "./session-log/session-log-service.js";
import type { SwitcherEventT } from "./session-log/session-log-types.js";

type EngineBroadcastTopicT = Parameters<typeof websocketManager.broadcast>[0];
type EngineBroadcastMessageT = Parameters<typeof websocketManager.broadcast>[1];

type EngineAdapterServiceDepsT = {
  createAdapter: (
    type: EngineConnectConfig["type"],
    transport?: EngineConnectConfig["transport"]
  ) => EngineAdapter;
  broadcast: (topic: EngineBroadcastTopicT, message: EngineBroadcastMessageT) => void;
  persistConnection?: (config: EngineConnectConfig) => Promise<void>;
  /** The connection to restore; null after a disconnect by the operator. */
  loadPersistedConnection?: () => Promise<EngineConnectConfig | null>;
  /** The operator's last choice, whether or not it should be connected. */
  loadPersistedChoice?: () => Promise<EngineConnectConfig | null>;
  /** Remember that the operator disconnected: no restore until they connect. */
  persistDisconnect?: () => Promise<void>;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  random?: () => number;
  /** Clock of the connection counters. */
  now?: () => number;
  /** Sink for switcher events (post-production SessionEventLog). */
  switcherEventSink?: (event: SwitcherEventT) => void;
  /**
   * Whether the SessionEventLog is on (ADR-0008). Adapters are subscribed for
   * switcher events only then: the subscription is what starts their extra
   * polling/connections (ATEM timecode, vMix TCP 8099).
   */
  isSessionLogEnabled?: () => boolean;
};

const defaultDeps: EngineAdapterServiceDepsT = {
  createAdapter: (type, transport) => createEngineAdapter(type, transport),
  switcherEventSink: (event) => recordSwitcherEvent(event),
  isSessionLogEnabled: () => isSessionLogEnabled(),
  broadcast: (topic, message) => websocketManager.broadcast(topic, message),
  persistConnection: (config) => engineConnectionStore.save(config),
  loadPersistedConnection: () => engineConnectionStore.load(),
  loadPersistedChoice: () => engineConnectionStore.loadChoice(),
  persistDisconnect: () => engineConnectionStore.markDisconnected(),
};

type EngineConnectOriginT = "manual" | "startup";
type EngineConnectionSnapshotT = ConnectionSupervisorSnapshotT<EngineConnectConfig>;

/** Delay between `mode_activate` and the restore of the persisted engine. */
export const STARTUP_AUTO_CONNECT_DELAY_MS = 3000;
/**
 * How long a session whose library reconnects by itself (ATEM over IP) is
 * left alone before the supervisor opens a fresh one.
 */
export const SELF_HEAL_GRACE_MS = 30_000;
/**
 * How long a session has to last before a loss is retried at the shortest
 * wait again. A mixer that drops the bridge right after every connect (its
 * connection limit is reached, a loose cable) is tried with a growing wait.
 */
export const STABLE_SESSION_MS = 10_000;
/**
 * Failed attempts after which the legacy `engine_status` shows a desired
 * engine as disconnected instead of connecting (ADR-0014, decision 7): web
 * apps that do not read the connection state lock their engine controls
 * while the status is "connecting".
 */
export const LEGACY_ACTIVE_ATTEMPTS = 5;
/** Who closes the session: the operator, or the bridge shutting down. */
type EngineDisconnectReasonT = "operator" | "shutdown";
type TimerT = ReturnType<typeof setTimeout>;

type VmixBrowserInputCapableAdapterT = EngineAdapter & {
  ensureVmixBrowserInput: (
    config: EnsureVmixBrowserInputConfigT
  ) => Promise<EnsureVmixBrowserInputResultT>;
};

type VmixActionCapableAdapterT = EngineAdapter & {
  runVmixAction: (config: VmixActionConfigT) => Promise<VmixActionResultT>;
};

const isVmixBrowserInputCapableAdapter = (
  adapter: EngineAdapter | null
): adapter is VmixBrowserInputCapableAdapterT => {
  return typeof adapter?.ensureVmixBrowserInput === "function";
};

const isVmixActionCapableAdapter = (
  adapter: EngineAdapter | null
): adapter is VmixActionCapableAdapterT => {
  return typeof adapter?.runVmixAction === "function";
};

/**
 * Engine adapter service
 *
 * Manages engine connections using adapter pattern.
 * Delegates actual engine communication to specific adapters (ATEM, Tricaster, etc.).
 * Handles WebSocket broadcasting for real-time state updates.
 */
export class EngineAdapterService {
  private adapter: EngineAdapter | null = null;
  private stateStore: EngineStateStore;
  private previousState: EngineStateT | null = null;
  private unsubscribeAdapterState: (() => void) | null = null;
  private deps: EngineAdapterServiceDepsT;
  private supervisor: ConnectionSupervisor<EngineConnectConfig>;
  private connectPromise: Promise<void> | null = null;
  private connectConfig: EngineConnectConfig | null = null;
  private connectOrigin: EngineConnectOriginT | null = null;
  private startupAutoConnectTimer: TimerT | null = null;
  /** Counts opened sessions; an open that was overtaken by a newer one stops. */
  private sessionSeq = 0;
  /** The operator's last choice as it is on disk, once it was read or written. */
  private persistedChoice: EngineConnectConfig | null = null;
  private readonly connectionListeners = new Set<() => void>();

  constructor(deps: EngineAdapterServiceDepsT = defaultDeps) {
    this.deps = { ...defaultDeps, ...deps };
    this.stateStore = new EngineStateStore();
    this.supervisor = new ConnectionSupervisor<EngineConnectConfig>({
      driver: {
        open: (config, mode) => this.openSession(config, mode),
        close: () => this.closeSession({ resetState: true }),
        release: () => this.closeSession(),
      },
      onChange: () => {
        this.syncStatusFromSupervisor();
        this.notifyConnectionChange();
      },
      onEvent: (event) => this.logConnectionEvent(event),
      keepTryingAfterManualFailure: (config) =>
        this.keepTryingAfterManualFailure(config),
      selfHealGraceMs: SELF_HEAL_GRACE_MS,
      stableAfterMs: STABLE_SESSION_MS,
      errorCode: (error) => getErrorCode(error) ?? null,
      now: this.deps.now,
      setTimeoutFn: this.deps.setTimeoutFn ?? setTimeout,
      clearTimeoutFn: this.deps.clearTimeoutFn ?? clearTimeout,
      random: this.deps.random,
    });
  }

  /**
   * Get current engine state
   */
  getState(): EngineStateT {
    return this.stateStore.getState();
  }

  /**
   * Get current engine status
   */
  getStatus(): EngineStatusT {
    return this.stateStore.getState().status;
  }

  /**
   * Get all macros
   */
  getMacros(): MacroT[] {
    return this.stateStore.getState().macros;
  }

  /**
   * Counters of the engine connection since the bridge started: drops,
   * failed attempts and how long a recovery took.
   */
  getConnectionStats(): ConnectionStatsSnapshotT {
    return this.supervisor.getSnapshot().stats;
  }

  /**
   * What the engine connection should be and is (ADR-0014): desired, phase,
   * attempts, next attempt, last error. The engine state (`getState`) is
   * derived from it for everything that reads the older status.
   */
  getConnectionSnapshot(): EngineConnectionSnapshotT {
    return this.supervisor.getSnapshot();
  }

  /**
   * The operator's last choice, connected or not, as far as it is known in
   * memory; null before `loadPersistedChoice` ran and when there is none.
   */
  getPersistedChoice(): EngineConnectConfig | null {
    return this.persistedChoice;
  }

  /** Read the operator's last choice from disk. */
  async loadPersistedChoice(): Promise<EngineConnectConfig | null> {
    const choice = (await this.deps.loadPersistedChoice?.()) ?? null;
    if (!isSameChoice(choice, this.persistedChoice)) {
      this.persistedChoice = choice;
      this.notifyConnectionChange();
    }
    return choice;
  }

  /**
   * Turn the persisted choice on again: it becomes the engine to restore
   * and is connected like a restore, which keeps trying and does not reject
   * when the engine is not reachable right now.
   */
  async connectPersistedChoice(choice: EngineConnectConfig): Promise<void> {
    await this.persistConnection(choice);
    await this.connect(choice, "startup");
  }

  /** Called whenever what `getConnectionSnapshot` or the choice says changed. */
  onConnectionChange(listener: () => void): () => void {
    this.connectionListeners.add(listener);
    return () => {
      this.connectionListeners.delete(listener);
    };
  }

  /**
   * Connect to engine
   */
  async connect(
    config: EngineConnectConfig,
    origin: EngineConnectOriginT = "manual"
  ): Promise<void> {
    const currentState = this.stateStore.getState();

    if (currentState.status === "connected") {
      throw createAlreadyConnectedError();
    }

    if (this.connectPromise && this.connectConfig) {
      if (isSameEngineConnectConfig(this.connectConfig, config)) {
        return this.connectPromise;
      }
      if (this.connectOrigin === "manual" || origin !== "manual") {
        throw createAlreadyConnectingError();
      }
      await this.closeSession();
    }

    this.cancelStartupAutoConnectTimer();

    this.connectConfig = config;
    this.connectOrigin = origin;
    this.connectPromise = this.supervisor
      .connect(config, origin === "manual" ? "manual" : "restore")
      .finally(() => {
        if (this.connectConfig === config) {
          this.connectPromise = null;
          this.connectConfig = null;
          this.connectOrigin = null;
        }
      });
    return this.connectPromise;
  }

  /**
   * Schedule the persisted engine restore (3 s delay, then a supervised
   * startup connect). Triggered by `mode_activate` for studio/conference, not
   * at bridge start. Idempotent: a no-op while a restore is already pending,
   * a connect is in flight, the engine is not disconnected, or the supervisor
   * is already recovering or probing an engine.
   */
  startPersistedAutoConnect(): void {
    if (this.startupAutoConnectTimer) {
      getBridgeContext().logger.debug?.(
        "[Engine] Startup auto-connect already pending"
      );
      return;
    }
    if (!this.canStartPersistedRestore()) {
      getBridgeContext().logger.info(
        `[Engine] Startup auto-connect skipped: engine ${this.getStatus()}${
          this.supervisor.isSupervising() ? ", supervised" : ""
        }`
      );
      return;
    }
    const setTimeoutFn = this.deps.setTimeoutFn ?? setTimeout;
    this.startupAutoConnectTimer = setTimeoutFn(() => {
      this.startupAutoConnectTimer = null;
      void (async () => {
        const persisted = await this.deps.loadPersistedConnection?.();
        if (!persisted || !this.canStartPersistedRestore()) {
          return;
        }
        await this.connect(persisted, "startup").catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          getBridgeContext().logger.info(
            `[Engine] Startup auto-connect skipped: ${message}`
          );
        });
      })();
    }, STARTUP_AUTO_CONNECT_DELAY_MS);
    this.startupAutoConnectTimer.unref?.();
  }

  beginShutdown(): void {
    this.supervisor.beginShutdown();
    this.cancelStartupAutoConnectTimer();
  }

  /**
   * Open a session for the supervisor: create the adapter, follow its state
   * and connect. The engine's status is not written here; it follows from the
   * supervisor (`syncStatusFromSupervisor`).
   */
  private async openSession(
    config: EngineConnectConfig,
    mode: ConnectionOpenModeT
  ): Promise<void> {
    this.stateStore.setState({
      type: config.type,
      transport: config.transport ?? "network",
      ip: config.transport === "usb" ? undefined : config.ip,
      port: config.transport === "usb" ? undefined : config.port,
    });
    this.syncStatusFromSupervisor();

    this.sessionSeq += 1;
    const session = this.sessionSeq;
    let adapter: EngineAdapter | null = null;
    let unsubscribeAdapterState: (() => void) | null = null;
    let cameUp = false;
    try {
      await this.closeSession();
      if (session !== this.sessionSeq) {
        // A newer open started while the last session was closing: it owns
        // the engine now, and this one must not create an adapter beside it.
        throw new Error("Engine session superseded by a newer connect");
      }
      adapter = this.deps.createAdapter(config.type, config.transport);
      this.adapter = adapter;
      const unsubscribe = adapter.onStateChange((state: EngineStateT) => {
        if (this.adapter !== adapter) {
          return;
        }
        if (!cameUp && state.status !== "connected") {
          // What an adapter says while it connects is the attempt's own
          // business; the attempt's result reaches the supervisor through
          // the connect promise.
          return;
        }
        const firstConnected = !cameUp;
        cameUp = true;
        this.applyAdapterState(state);
        if (firstConnected) {
          return;
        }
        if (state.status === "connected") {
          this.supervisor.sessionRestored();
        } else if (state.status === "connecting") {
          this.supervisor.sessionImpaired(toSessionError(state));
        } else {
          this.supervisor.sessionLost(toSessionError(state));
        }
      });
      const sink = this.deps.switcherEventSink;
      const unsubscribeSwitcherEvents =
        sink && adapter.onSwitcherEvent && this.deps.isSessionLogEnabled?.() === true
          ? adapter.onSwitcherEvent((event) => sink(event))
          : null;
      unsubscribeAdapterState = () => {
        unsubscribe();
        unsubscribeSwitcherEvents?.();
        unsubscribeAdapterState = null;
      };
      this.unsubscribeAdapterState = unsubscribeAdapterState;
      await adapter.connect(config);
      if (mode === "manual") {
        await this.persistConnection(config);
      }
    } catch (error: unknown) {
      // A disconnect or a newer connect took this session away while it was
      // still connecting: its late failure says nothing about the engine now.
      const superseded =
        session !== this.sessionSeq ||
        (adapter !== null && this.adapter !== adapter);
      if (adapter && this.adapter === adapter) {
        await this.closeSession();
      } else if (adapter) {
        if (unsubscribeAdapterState) {
          unsubscribeAdapterState();
          await adapter.disconnect().catch(() => {});
        }
      }

      if (superseded || error instanceof EngineError) {
        throw error;
      }
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      throw new EngineError(
        EngineErrorCode.UNKNOWN_ERROR,
        errorMessage ||
          `Failed to connect to ${config.type} at ${config.ip}:${config.port}`,
        { type: config.type, ip: config.ip, port: config.port }
      );
    }
  }

  private async closeSession(options: { resetState?: boolean } = {}): Promise<void> {
    if (this.unsubscribeAdapterState) {
      this.unsubscribeAdapterState();
      this.unsubscribeAdapterState = null;
    }

    if (this.adapter) {
      const previousAdapter = this.adapter;
      this.adapter = null;
      try {
        await previousAdapter.disconnect();
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        console.error(
          "[EngineAdapterService] Error during disconnect:",
          errorMessage
        );
      }
    }

    if (options.resetState) {
      this.stateStore.reset();
      this.broadcastStateChanges(this.stateStore.getState());
    }
  }

  /**
   * Disconnect from the engine.
   *
   * @param reason `operator` (default) remembers the disconnect, so the
   * engine is not restored until the operator connects again; `shutdown`
   * leaves the persisted choice as it is.
   */
  async disconnect(reason: EngineDisconnectReasonT = "operator"): Promise<void> {
    this.cancelStartupAutoConnectTimer();
    await this.supervisor.disconnect();
    this.connectPromise = null;
    this.connectConfig = null;
    this.connectOrigin = null;

    // Reset state
    this.stateStore.reset();
    const disconnectedState = this.stateStore.getState();
    this.broadcastStateChanges(disconnectedState);
    if (reason === "operator") {
      await this.persistDisconnect();
    }
  }

  /**
   * Run a macro by ID
   */
  async runMacro(macroId: number): Promise<void> {
    if (!this.adapter) {
      throw createNotConnectedError("run macro");
    }

    const currentState = this.stateStore.getState();
    if (currentState.status !== "connected") {
      throw createNotConnectedError("run macro");
    }

    try {
      await this.adapter.runMacro(macroId);
      // State update will come via adapter's onStateChange callback
    } catch (error: unknown) {
      if (error instanceof EngineError) {
        throw error;
      }
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      throw new EngineError(
        EngineErrorCode.UNKNOWN_ERROR,
        `Failed to run macro ${macroId}: ${errorMessage}`
      );
    }
  }

  /**
   * Stop a macro by ID
   */
  async stopMacro(macroId: number): Promise<void> {
    if (!this.adapter) {
      throw createNotConnectedError("stop macro");
    }

    const currentState = this.stateStore.getState();
    if (currentState.status !== "connected") {
      throw createNotConnectedError("stop macro");
    }

    try {
      await this.adapter.stopMacro(macroId);
      // State update will come via adapter's onStateChange callback
    } catch (error: unknown) {
      if (error instanceof EngineError) {
        throw error;
      }
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      throw new EngineError(
        EngineErrorCode.UNKNOWN_ERROR,
        `Failed to stop macro ${macroId}: ${errorMessage}`
      );
    }
  }

  /**
   * Ensure a vMix browser input exists for the current browser-input graphics URL.
   */
  async ensureVmixBrowserInput(
    config: EnsureVmixBrowserInputConfigT
  ): Promise<EnsureVmixBrowserInputResultT> {
    if (!this.adapter) {
      throw createNotConnectedError("ensure browser input");
    }

    const currentState = this.stateStore.getState();
    if (currentState.status !== "connected" || currentState.type !== "vmix") {
      throw new Error("vMix engine is not connected");
    }

    if (!isVmixBrowserInputCapableAdapter(this.adapter)) {
      throw new Error("Connected engine does not support browser-input setup");
    }

    return this.adapter.ensureVmixBrowserInput(config);
  }

  /**
   * Execute a documented vMix action for the connected engine.
   */
  async runVmixAction(config: VmixActionConfigT): Promise<VmixActionResultT> {
    if (!this.adapter) {
      throw createNotConnectedError("run vMix action");
    }

    const currentState = this.stateStore.getState();
    if (currentState.status !== "connected" || currentState.type !== "vmix") {
      throw new Error("vMix engine is not connected");
    }

    if (!isVmixActionCapableAdapter(this.adapter)) {
      throw new Error("Connected engine does not support vMix actions");
    }

    return this.adapter.runVmixAction(config);
  }

  /**
   * Broadcast state changes via WebSocket Manager
   */
  private broadcastStateChanges(state: EngineStateT): void {
    const didStatusChange =
      !this.previousState ||
      this.previousState.status !== state.status ||
      this.previousState.error !== state.error ||
      this.previousState.errorCode !== state.errorCode ||
      JSON.stringify(this.previousState.reconnect ?? null) !==
        JSON.stringify(state.reconnect ?? null);
    const didMacrosChange =
      !this.previousState ||
      JSON.stringify(this.previousState.macros) !== JSON.stringify(state.macros);
    const didMacroExecutionChange =
      !this.previousState ||
      JSON.stringify(this.previousState.macroExecution) !==
        JSON.stringify(state.macroExecution) ||
      JSON.stringify(this.previousState.lastCompletedMacroExecution) !==
        JSON.stringify(state.lastCompletedMacroExecution);

    // Broadcast status change only if status or error changed
    if (didStatusChange) {
      this.deps.broadcast("engine", {
        type: "engine.status",
        status: state.status,
        error: state.error,
        errorCode: state.errorCode,
        reconnect: state.reconnect ?? null,
      });
    }

    // Broadcast connection/disconnection events
    if (this.previousState) {
      if (
        this.previousState.status !== "connected" &&
        state.status === "connected"
      ) {
        this.deps.broadcast("engine", {
          type: "engine.connected",
          state,
        });
      } else if (
        this.previousState.status === "connected" &&
        state.status !== "connected"
      ) {
        this.deps.broadcast("engine", {
          type: "engine.disconnected",
        });
      }
    }

    // Broadcast error events only when status changes to error
    if (
      state.status === "error" &&
      state.error &&
      (!this.previousState ||
        this.previousState.status !== "error" ||
        this.previousState.error !== state.error)
    ) {
      this.deps.broadcast("engine", {
        type: "engine.error",
        error: {
          code: state.errorCode,
          message: state.error,
        },
      });
    }

    // Broadcast macros if changed
    if (didMacrosChange) {
      this.deps.broadcast("engine", {
        type: "engine.macros",
        macros: state.macros,
      });
    }

    // Broadcast individual macro status changes
    if (this.previousState) {
      state.macros.forEach((macro) => {
        const previousMacro = this.previousState!.macros.find(
          (m) => m.id === macro.id
        );
        if (!previousMacro || previousMacro.status !== macro.status) {
          this.deps.broadcast("engine", {
            type: "engine.macroStatus",
            macroId: macro.id,
            status: macro.status,
          });
        }
      });
    }

    if (didMacroExecutionChange) {
      this.deps.broadcast("engine", {
        type: "engine.macroExecution",
        execution: state.macroExecution ?? null,
        lastCompletedExecution: state.lastCompletedMacroExecution ?? null,
      });
    }

    if (didStatusChange || didMacrosChange || didMacroExecutionChange) {
      const reason = didMacroExecutionChange
        ? "macro_execution_changed"
        : didMacrosChange
          ? "macros_changed"
          : state.reconnect
            ? "reconnecting"
          : state.status === "disconnected"
            ? "disconnected"
            : state.status === "connected" && this.previousState?.status !== "connected"
              ? "connected"
              : state.status === "error"
                ? "error"
                : "status_changed";
      publishEngineStatusEvent(reason, state);
    }

    if (didMacroExecutionChange) {
      publishEngineMacroExecutionEvent("execution_changed", state);
    }

    // Only a failure the operator has to act on is an error state: a failed
    // manual connect, or a loss nobody reconnects. What the supervisor retries
    // is reported as "connecting" (see `reportedStatus`) and never gets here.
    if (
      state.status === "error" &&
      state.error &&
      (!this.previousState ||
        this.previousState.status !== "error" ||
        this.previousState.error !== state.error)
    ) {
      publishEngineErrorEvent(state.errorCode ?? "engine_error", state.error);
    }

    this.previousState = { ...state };
  }

  /**
   * Take over what the adapter of a working session reports: macros, macro
   * runs and the device fields. The status is the supervisor's.
   */
  private applyAdapterState(state: EngineStateT): void {
    this.stateStore.setState({
      ...state,
      ...this.statusFields(this.supervisor.getSnapshot()),
    });
    this.broadcastStateChanges(this.stateStore.getState());
  }

  /** Write the status the supervisor's snapshot stands for into the engine state. */
  private syncStatusFromSupervisor(): void {
    const snapshot = this.supervisor.getSnapshot();
    const fields = this.statusFields(snapshot);
    const lost =
      fields.status === "disconnected" && fields.reconnect?.probing === true;
    this.stateStore.setState(
      // An engine that is gone for longer has no macros to offer.
      lost ? { ...fields, macros: [], macroExecution: null } : fields
    );
    this.broadcastStateChanges(this.stateStore.getState());
  }

  /**
   * The older engine status, derived from what the connection should be and
   * is (ADR-0014, decision 7).
   *
   * - `connected` and `connecting` are what they say.
   * - A desired engine that is not connected is "connecting" with `reconnect`
   *   for its first `LEGACY_ACTIVE_ATTEMPTS` failed attempts, then
   *   "disconnected" with `reconnect.probing`: web apps that read only this
   *   status lock their engine controls while it is "connecting".
   * - An engine that is not desired is "disconnected", or "error" when the
   *   connect the operator asked for failed.
   */
  private statusFields(
    snapshot: EngineConnectionSnapshotT
  ): Pick<EngineStateT, "status" | "error" | "errorCode" | "reconnect"> {
    const error = snapshot.lastError?.message;
    const errorCode = snapshot.lastError?.code ?? undefined;
    if (snapshot.phase === "connected") {
      return { status: "connected", error: undefined, errorCode: undefined, reconnect: null };
    }
    if (!snapshot.desired) {
      return {
        status: snapshot.lastError ? "error" : "disconnected",
        error,
        errorCode,
        reconnect: null,
      };
    }
    const probing = snapshot.attempt >= LEGACY_ACTIVE_ATTEMPTS;
    // No retry to announce while the first attempt of a connect runs.
    const announcesRetry = snapshot.phase === "waiting" || snapshot.attempt > 0;
    return {
      status: probing ? "disconnected" : "connecting",
      error,
      errorCode,
      reconnect: announcesRetry
        ? {
            attempt: snapshot.attempt + 1,
            nextRetryAt: snapshot.nextAttemptAt,
            lastError: error,
            probing,
          }
        : null,
    };
  }

  /** One log line per drop and per recovery of the engine connection. */
  private logConnectionEvent(event: ConnectionSupervisorEventT): void {
    const state = this.stateStore.getState();
    const config = this.supervisor.getSnapshot().config;
    const type = state.type ?? config?.type ?? "engine";
    const transport = state.transport ?? config?.transport ?? "network";
    const logger = getBridgeContext().logger;
    if (event.kind === "drop") {
      logger.warn(
        `[Engine] Connection dropped (${type}, ${transport})${
          event.error ? `: ${event.error}` : ""
        }`
      );
      return;
    }
    logger.info(
      `[Engine] Connection recovered after ${event.downMs} ms and ${event.failedAttempts} failed attempt(s) (${type}, ${transport})`
    );
  }

  /**
   * A restore of the persisted engine may start only when nothing else owns
   * the connection: no connect in flight, the engine disconnected, and no
   * engine the supervisor is recovering or probing.
   */
  private canStartPersistedRestore(): boolean {
    return (
      !this.connectPromise &&
      this.getStatus() === "disconnected" &&
      !this.supervisor.isSupervising()
    );
  }

  /**
   * A manual connect failed. The engine that worked before is probably just
   * off: it is retried in the background and becomes the engine to restore
   * again. A config that never worked may be a typo and is not retried.
   */
  private async keepTryingAfterManualFailure(
    config: EngineConnectConfig
  ): Promise<boolean> {
    const known = await this.loadPersistedChoice();
    if (!known || !isSameEngineConnectConfig(known, config)) {
      return false;
    }
    await this.persistConnection(config);
    return true;
  }

  private async persistDisconnect(): Promise<void> {
    try {
      await this.deps.persistDisconnect?.();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      getBridgeContext().logger.warn(
        `[EngineAdapterService] Failed to persist the disconnect: ${message}`
      );
    }
  }

  private cancelStartupAutoConnectTimer(): void {
    if (!this.startupAutoConnectTimer) {
      return;
    }
    const clearTimeoutFn = this.deps.clearTimeoutFn ?? clearTimeout;
    clearTimeoutFn(this.startupAutoConnectTimer);
    this.startupAutoConnectTimer = null;
  }

  private notifyConnectionChange(): void {
    for (const listener of this.connectionListeners) {
      listener();
    }
  }

  private async persistConnection(config: EngineConnectConfig): Promise<void> {
    if (!isSameChoice(config, this.persistedChoice)) {
      this.persistedChoice = config;
      this.notifyConnectionChange();
    }
    try {
      await this.deps.persistConnection?.(config);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      try {
        getBridgeContext().logger.warn(
          `[EngineAdapterService] Failed to persist engine connection: ${message}`
        );
      } catch {
        console.warn(
          "[EngineAdapterService] Failed to persist engine connection:",
          message
        );
      }
    }
  }

  /**
   * Get connected since timestamp
   */
  getConnectedSince(): number | null {
    return this.stateStore.getConnectedSince();
  }

  /**
   * Get last error message
   */
  getLastError(): string | null {
    return this.stateStore.getLastError();
  }
}

/**
 * Singleton instance
 */
export const engineAdapter = new EngineAdapterService();

function isSameChoice(
  a: EngineConnectConfig | null,
  b: EngineConnectConfig | null
): boolean {
  return a === b || (a !== null && b !== null && isSameEngineConnectConfig(a, b));
}

/** The reason an adapter gave for a session that is no longer connected. */
function toSessionError(state: EngineStateT): Error | undefined {
  if (!state.error) {
    return undefined;
  }
  return state.errorCode
    ? new EngineError(state.errorCode as EngineErrorCode, state.error)
    : new Error(state.error);
}
