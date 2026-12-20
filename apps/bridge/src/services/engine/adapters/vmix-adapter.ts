import type {
  EngineAdapter,
  EngineConnectConfig,
  EnsureVmixBrowserInputConfigT,
  EnsureVmixBrowserInputResultT,
  VmixActionConfigT,
  VmixActionResultT,
} from "../engine-adapter-interface.js";
import type {
  EngineStatusT,
  MacroT,
  EngineStateT,
} from "../../engine-types.js";
import { EventEmitter } from "events";
import type { Socket } from "node:net";
import {
  EngineError,
  EngineErrorCode,
} from "../engine-errors.js";
import { VmixHttpClient, type VmixInputSummaryT } from "./vmix-http-client.js";

/**
 * vMix adapter implementation
 *
 * Implements EngineAdapter interface for vMix software switcher.
 * Uses HTTP REST API (Port 8088) for communication.
 *
 * Important: Macro IDs are 1-based (Macro 1 = ID 1, Macro 2 = ID 2, etc.)
 * This differs from ATEM which uses 0-based IDs.
 */
import type { SwitcherEventT } from "../../session-log/session-log-types.js";
import { VmixActivatorsClient } from "./vmix-activators-client.js";

export class VmixAdapter extends EventEmitter implements EngineAdapter {
  private state: EngineStateT = {
    status: "disconnected",
    macros: [],
  };
  private readonly requestTimeoutMs = 5000; // 5 seconds for individual requests
  private pollingInterval: NodeJS.Timeout | null = null;
  private readonly pollingIntervalMs = 2000; // Poll every 2 seconds
  private readonly maxPollingFailures = 2;
  private consecutivePollingFailures = 0;
  private pollInFlight = false;
  private client: VmixHttpClient | null = null;
  private activators: VmixActivatorsClient | null = null;
  /** IP of the connected vMix; the activator feed attaches to it on demand. */
  private activatorsIp: string | null = null;
  private readonly switcherEventListeners = new Set<(event: SwitcherEventT) => void>();
  private inputNames = new Map<number, string>();
  private readonly createActivatorSocket: (() => Socket) | undefined;

  /**
   * @param options.createActivatorSocket Socket factory of the activator feed (tests).
   */
  constructor(options: { createActivatorSocket?: () => Socket } = {}) {
    super();
    this.createActivatorSocket = options.createActivatorSocket;
  }

  /**
   * Connect to vMix instance
   */
  async connect(config: EngineConnectConfig): Promise<void> {
    if (config.type !== "vmix") {
      throw new Error(
        `VmixAdapter only supports type "vmix", got "${config.type}"`
      );
    }

    if (
      this.state.status === "connected" ||
      this.state.status === "connecting"
    ) {
      throw new Error("Engine is already connected or connecting");
    }

    this.setState({
      status: "connecting",
      ip: config.ip,
      port: config.port,
      type: config.type,
    });
    this.consecutivePollingFailures = 0;
    this.client = new VmixHttpClient({
      ip: config.ip,
      port: config.port,
      requestTimeoutMs: this.requestTimeoutMs,
    });

    try {
      await this.client.getVersion();
      // The macro list is part of the connect: a vMix that fails here was
      // never connected, and must not look like a session that dropped.
      const macros = await this.client.getMacros();

      this.setState({
        status: "connected",
        macros,
        error: undefined,
        errorCode: undefined,
      });
      void this.refreshInputNames();

      // Start polling for status updates
      this.startPolling();
      this.activatorsIp = config.ip;
      if (this.switcherEventListeners.size > 0) {
        this.startActivators(config.ip);
      }
    } catch (error: unknown) {
      const engineError =
        error instanceof EngineError
          ? error
          : new EngineError(
              EngineErrorCode.UNKNOWN_ERROR,
              error instanceof Error ? error.message : String(error),
              { ip: config.ip, port: config.port },
            );

      this.setState({
        status: "error",
        error: engineError.message,
        errorCode: engineError.code,
      });
      this.stopPolling();
      this.client = null;
      throw engineError;
    }
  }

  /**
   * Disconnect from vMix
   */
  async disconnect(): Promise<void> {
    // Stop polling
    this.stopPolling();
    this.stopActivators();

    this.setState({
      status: "disconnected",
      macros: [],
      ip: undefined,
      port: undefined,
      type: undefined,
      error: undefined,
      errorCode: undefined,
    });
    this.consecutivePollingFailures = 0;
    this.client = null;
  }

  /**
   * Get current connection status
   */
  getStatus(): EngineStatusT {
    return this.state.status;
  }

  /**
   * Get all available macros
   *
   * Note: Macro IDs are 1-based (Macro 1 = ID 1)
   */
  getMacros(): MacroT[] {
    return [...this.state.macros];
  }

  /**
   * Run a macro by ID
   *
   * @param id Macro ID (1-based: Macro 1 = ID 1)
   */
  async runMacro(id: number): Promise<void> {
    if (this.state.status !== "connected") {
      throw new Error("Engine is not connected");
    }

    if (id < 1) {
      throw new Error(`Invalid macro ID: ${id}. vMix macro IDs start at 1.`);
    }

    try {
      if (!this.client) {
        throw new Error("vMix client is not initialized");
      }
      await this.client.startMacro(id);
      await this.updateMacrosFromApi();
    } catch (error: unknown) {
      this.handleActionFailure(error);
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to run macro ${id}: ${errorMessage}`
      );
    }
  }

  /**
   * Stop a macro by ID
   *
   * @param id Macro ID (1-based: Macro 1 = ID 1)
   */
  async stopMacro(id: number): Promise<void> {
    if (this.state.status !== "connected") {
      throw new Error("Engine is not connected");
    }

    if (id < 1) {
      throw new Error(`Invalid macro ID: ${id}. vMix macro IDs start at 1.`);
    }

    try {
      if (!this.client) {
        throw new Error("vMix client is not initialized");
      }
      await this.client.stopMacro(id);
      await this.updateMacrosFromApi();
    } catch (error: unknown) {
      this.handleActionFailure(error);
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to stop macro ${id}: ${errorMessage}`
      );
    }
  }

  /**
   * Ensure a named browser input exists in vMix and points to the requested URL.
   */
  async ensureVmixBrowserInput(
    config: EnsureVmixBrowserInputConfigT
  ): Promise<EnsureVmixBrowserInputResultT> {
    if (this.state.status !== "connected") {
      throw new Error("Engine is not connected");
    }

    const url = config.url.trim();
    const inputName = config.inputName.trim();

    if (!url) {
      throw new Error("Browser input URL is required");
    }

    if (!inputName) {
      throw new Error("Browser input name is required");
    }

    try {
      if (!this.client) {
        throw new Error("vMix client is not initialized");
      }

      const existingInputs = await this.client.getInputs();
      const matchingInput = findBrowserInputByName(existingInputs, inputName);

      if (matchingInput) {
        await this.client.setInputName(matchingInput.number, inputName);
        await this.client.navigateBrowserInput(matchingInput.number, url);

        return {
          action: "updated_existing",
          inputNumber: matchingInput.number,
          inputKey: matchingInput.key,
          inputName,
          browserInputUrl: url,
        };
      }

      const existingInputIds = new Set(
        existingInputs.map((input) => getStableInputId(input)),
      );

      await this.client.addBrowserInput(url);

      const inputsAfterCreate = await this.client.getInputs();
      const createdInput =
        findNewBrowserInput(inputsAfterCreate, existingInputIds) ??
        findBrowserInputByName(inputsAfterCreate, inputName) ??
        findLatestBrowserInput(inputsAfterCreate);

      if (!createdInput) {
        throw new Error(
          "vMix created a browser input, but the bridge could not identify it via API",
        );
      }

      await this.client.setInputName(createdInput.number, inputName);
      await this.client.navigateBrowserInput(createdInput.number, url);

      return {
        action: "created",
        inputNumber: createdInput.number,
        inputKey: createdInput.key,
        inputName,
        browserInputUrl: url,
      };
    } catch (error: unknown) {
      this.handleActionFailure(error);
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to ensure vMix browser input: ${errorMessage}`
      );
    }
  }

  /**
   * Execute a documented vMix action through the HTTP API.
   */
  async runVmixAction(config: VmixActionConfigT): Promise<VmixActionResultT> {
    if (this.state.status !== "connected") {
      throw new Error("Engine is not connected");
    }

    const scriptName = config.scriptName.trim();
    if (!scriptName) {
      throw new Error("vMix script name is required");
    }

    try {
      if (!this.client) {
        throw new Error("vMix client is not initialized");
      }

      if (config.actionType === "script_start") {
        await this.client.runScriptStart(scriptName);
        return {
          actionType: "script_start",
          scriptName,
          executedFunction: "ScriptStart",
        };
      }

      await this.client.runScriptStop(scriptName);
      return {
        actionType: "script_stop",
        scriptName,
        executedFunction: "ScriptStop",
      };
    } catch (error: unknown) {
      this.handleActionFailure(error);
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to execute vMix action: ${errorMessage}`);
    }
  }

  /**
   * Subscribe to state changes
   */
  onStateChange(callback: (state: EngineStateT) => void): () => void {
    this.on("stateChange", callback);
    return () => {
      this.off("stateChange", callback);
    };
  }

  /**
   * Subscribe to switcher events from the vMix TCP activator feed (session log).
   * The second connection (TCP 8099) exists only while there is at least one
   * listener: opened with the first subscription, closed with the last
   * unsubscribe.
   */
  onSwitcherEvent(callback: (event: SwitcherEventT) => void): () => void {
    const wasIdle = this.switcherEventListeners.size === 0;
    this.switcherEventListeners.add(callback);
    if (wasIdle && this.activatorsIp && this.state.status === "connected") {
      this.startActivators(this.activatorsIp);
    }
    return () => {
      this.switcherEventListeners.delete(callback);
      if (this.switcherEventListeners.size === 0) {
        this.closeActivators();
      }
    };
  }

  private startActivators(ip: string): void {
    this.closeActivators();
    try {
      this.activators = new VmixActivatorsClient({
        ip,
        createSocket: this.createActivatorSocket,
        inputName: (input) => this.inputNames.get(input) ?? null,
        onEvent: (event) => {
          for (const listener of this.switcherEventListeners) {
            try {
              listener(event);
            } catch {
              // listeners never affect the engine
            }
          }
        },
      });
      this.activators.start();
    } catch {
      this.activators = null;
    }
  }

  private stopActivators(): void {
    this.activatorsIp = null;
    this.closeActivators();
  }

  private closeActivators(): void {
    this.activators?.close();
    this.activators = null;
    this.inputNames.clear();
  }

  /**
   * Update macros from vMix API
   */
  private async updateMacrosFromApi(): Promise<void> {
    const client = this.client;
    if (this.state.status !== "connected" || !client) {
      return;
    }

    try {
      const macros = await client.getMacros();
      if (this.client !== client || this.state.status !== "connected") {
        // Disconnected while the request was under way.
        return;
      }
      this.consecutivePollingFailures = 0;
      void this.refreshInputNames();
      this.setState({
        macros,
        error: undefined,
        errorCode: undefined,
      });
    } catch (error: unknown) {
      if (this.client !== client || this.state.status !== "connected") {
        return;
      }
      this.consecutivePollingFailures += 1;
      if (this.consecutivePollingFailures >= this.maxPollingFailures) {
        this.stopPolling();
        this.setState({
          status: "error",
          error: error instanceof Error ? error.message : String(error),
          errorCode: error instanceof EngineError ? error.code : undefined,
        });
        return;
      }
    }
  }

  private async refreshInputNames(): Promise<void> {
    if (!this.client || this.switcherEventListeners.size === 0) {
      return;
    }
    try {
      const inputs = await this.client.getInputs();
      const names = new Map<number, string>();
      for (const input of inputs) {
        const number = Number((input as { number?: number | string }).number);
        const title = (input as { title?: string; name?: string }).title ?? (input as { name?: string }).name;
        if (Number.isFinite(number) && title) {
          names.set(number, title);
        }
      }
      this.inputNames = names;
    } catch {
      // names are optional
    }
  }

  /**
   * Start polling for status updates
   */
  private startPolling(): void {
    this.stopPolling(); // Clear any existing polling

    this.pollingInterval = setInterval(() => {
      if (this.state.status !== "connected") {
        // Stop polling if not connected
        this.stopPolling();
        return;
      }
      if (this.pollInFlight) {
        // A poll on a slow or dead vMix outlasts the interval: wait for it
        // instead of stacking requests.
        return;
      }
      this.pollInFlight = true;
      this.updateMacrosFromApi()
        .catch((error) => {
          console.error(
            `[VmixAdapter] Polling error: ${error instanceof Error ? error.message : String(error)}`
          );
        })
        .finally(() => {
          this.pollInFlight = false;
        });
    }, this.pollingIntervalMs);
  }

  /**
   * Stop polling for status updates
   */
  private stopPolling(): void {
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval);
      this.pollingInterval = null;
    }
  }

  private handleActionFailure(error: unknown): void {
    if (!(error instanceof EngineError)) {
      return;
    }

    if (
      error.code === EngineErrorCode.PROTOCOL_ERROR ||
      error.code === EngineErrorCode.UNKNOWN_ERROR
    ) {
      this.setState({
        error: error.message,
        errorCode: error.code,
      });
      return;
    }

    this.stopPolling();
    this.setState({
      status: "error",
      error: error.message,
      errorCode: error.code,
    });
  }

  /**
   * Update state and emit change event
   */
  private setState(updates: Partial<EngineStateT>): void {
    this.state = {
      ...this.state,
      ...updates,
      lastUpdate: Date.now(),
    };
    this.emit("stateChange", this.getState());
  }

  /**
   * Get current state
   */
  getState(): EngineStateT {
    return { ...this.state };
  }
}

const isBrowserInputType = (type: string | null): boolean => {
  return typeof type === "string" && type.toLowerCase().includes("browser");
};

const findBrowserInputByName = (
  inputs: VmixInputSummaryT[],
  inputName: string
): VmixInputSummaryT | null => {
  const normalizedName = inputName.trim().toLowerCase();
  return (
    inputs.find((input) => {
      if (!isBrowserInputType(input.type)) {
        return false;
      }

      const title = input.title.trim().toLowerCase();
      const shortTitle = input.shortTitle?.trim().toLowerCase() ?? "";
      return title === normalizedName || shortTitle === normalizedName;
    }) ?? null
  );
};

const findNewBrowserInput = (
  inputs: VmixInputSummaryT[],
  existingInputIds: Set<string>
): VmixInputSummaryT | null => {
  const candidates = inputs.filter(
    (input) =>
      isBrowserInputType(input.type) &&
      !existingInputIds.has(getStableInputId(input)),
  );
  return candidates.sort((left, right) => right.number - left.number)[0] ?? null;
};

const findLatestBrowserInput = (
  inputs: VmixInputSummaryT[]
): VmixInputSummaryT | null => {
  return (
    inputs
      .filter((input) => isBrowserInputType(input.type))
      .sort((left, right) => right.number - left.number)[0] ?? null
  );
};

const getStableInputId = (input: VmixInputSummaryT): string => {
  return input.key ? `key:${input.key}` : `number:${input.number}`;
};
