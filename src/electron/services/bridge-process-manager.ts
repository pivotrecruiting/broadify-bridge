import { ChildProcess, spawn } from "child_process";
import { app } from "electron";
import path from "path";
import fs from "fs";
import { isDev } from "../util.js";
import type { BridgeConfig } from "../types.js";
import { isPortAvailable, findAvailablePort } from "./port-checker.js";
import { checkBridgeHealth } from "./bridge-health-check.js";
import {
  buildBridgeProcessArgs,
  buildBridgeSpawnEnv,
  classifyBusyPortOccupant,
  resolveBridgeStartConfig,
  SAME_BRIDGE_PORT_POLL_MS,
  SAME_BRIDGE_PORT_RELEASE_TIMEOUT_MS,
} from "./bridge-process-contract.js";
import { stopChildProcessGracefully } from "./bridge-process-stop.js";
import { BRIDGE_STOP_GRACE_MS } from "./shutdown-budget.js";
import { quitVcamHelperApp } from "./vcam-helper-app.js";

/**
 * Bridge process manager
 * Handles starting, stopping, and monitoring the bridge process
 */
/** What the manager tells its exit listener about a bridge process that ended. */
export type BridgeProcessExitT = {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** True when the exit was asked for by `stop()` (also the stop inside `start()`). */
  expected: boolean;
};

export class BridgeProcessManager {
  private bridgeProcess: ChildProcess | null = null;
  private config: BridgeConfig | null = null;
  private logStream: fs.WriteStream | null = null;
  private stopping = false;
  private exitListener: ((exit: BridgeProcessExitT) => void) | null = null;

  /**
   * Be told when the bridge process exits, asked for or not. One listener;
   * a second call replaces the first.
   */
  setExitListener(listener: ((exit: BridgeProcessExitT) => void) | null): void {
    this.exitListener = listener;
  }

  private describeArtifact(relativePath: string): string {
    const absolutePath = path.join(process.resourcesPath, relativePath);
    if (!fs.existsSync(absolutePath)) {
      return `${relativePath}: missing`;
    }
    try {
      const stat = fs.statSync(absolutePath);
      const mode = `0${(stat.mode & 0o777).toString(8)}`;
      return `${relativePath}: ok size=${stat.size} mode=${mode}`;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return `${relativePath}: stat failed (${message})`;
    }
  }

  private logProductionArtifactStatus(): void {
    if (isDev()) {
      return;
    }

    const displayHelperArtifact =
      process.platform === "win32"
        ? "native/display-helper/display-helper.exe"
        : "native/display-helper/display-helper";

    const lines = [
      this.describeArtifact("bridge/dist/index.js"),
      this.describeArtifact(
        "bridge/dist/services/graphics/renderer/electron-renderer-entry.js"
      ),
      this.describeArtifact("bridge/native/framebus/build/Release/framebus.node"),
      this.describeArtifact(displayHelperArtifact),
      this.describeArtifact("native/decklink-helper/decklink-helper"),
    ];

    if (process.platform === "darwin") {
      lines.push(
        this.describeArtifact("native/display-helper/libSDL2-2.0.0.dylib")
      );
      lines.push(
        this.describeArtifact("presentation-runtime/macos-arm64/LibreOffice.app")
      );
      lines.push(
        this.describeArtifact(
          "presentation-runtime/macos-arm64/LibreOffice.app/Contents/MacOS/soffice"
        )
      );
    }

    if (process.platform === "win32") {
      lines.push(this.describeArtifact("native/display-helper/SDL2.dll"));
    }

    lines.forEach((line) => {
      const message = `[BridgeManager] Release artifact check: ${line}\n`;
      if (this.logStream) {
        this.logStream.write(message);
      }
      console.log(message.trim());
    });
  }

  /**
   * Start the bridge process with given configuration
   * Automatically finds available port if requested port is in use
   */
  async start(
    config: BridgeConfig,
    autoFindPort: boolean = true,
    bridgeId?: string,
    relayUrl?: string,
    bridgeName?: string,
    pairingCode?: string,
    pairingExpiresAt?: number,
    relayEnabled: boolean = false
  ): Promise<{ success: boolean; error?: string; actualPort?: number }> {
    // If already running, stop first
    if (this.bridgeProcess) {
      await this.stop();
    }

    try {
      // Check if port is available, if not and autoFindPort is enabled, find next available
      let portAvailable = await isPortAvailable(config.port, config.host);
      let availablePort: number | null = null;
      if (!portAvailable) {
        // Same-bridge port guard: a previous instance of THIS bridge may
        // still be shutting down (it keeps the port until its HTTP server
        // closes last, up to ~30 s when a recording is being finalized).
        // Starting on port+1 meanwhile would register a second bridge with
        // the same identity at the relay. Wait for the port instead; only a
        // foreign occupant gets the port+N fallback below.
        const occupant = await checkBridgeHealth({
          host: config.host,
          port: config.port,
        });
        const classification = classifyBusyPortOccupant({ occupant, bridgeId });
        if (classification === "same_bridge") {
          console.log(
            `[BridgeManager] Port ${config.port} is still held by a previous instance of this bridge; waiting up to ${SAME_BRIDGE_PORT_RELEASE_TIMEOUT_MS}ms for it to shut down...`
          );
          portAvailable = await this.waitForPortRelease(config.port, config.host);
          if (!portAvailable) {
            const error = `A Broadify Bridge with this identity is still running on port ${config.port}; it did not shut down within ${SAME_BRIDGE_PORT_RELEASE_TIMEOUT_MS / 1000} s. Please wait a moment and try again.`;
            console.error(`[BridgeManager] ${error}`);
            return { success: false, error };
          }
          console.log(
            `[BridgeManager] Port ${config.port} was released by the previous instance`
          );
        } else if (autoFindPort) {
          console.log(
            `[BridgeManager] Port ${config.port} is not available, searching for alternative...`
          );
          availablePort = await findAvailablePort(
            config.port,
            config.port + 10, // Check next 10 ports
            config.host
          );
        }
      }

      const resolvedConfig = resolveBridgeStartConfig({
        config,
        portAvailable,
        autoFindPort,
        availablePort,
      });

      if (!resolvedConfig.success) {
        return resolvedConfig;
      }
      if (resolvedConfig.actualPort) {
        console.log(
          `[BridgeManager] Found available port: ${resolvedConfig.actualPort} (requested: ${config.port})`
        );
      }
      const actualConfig = resolvedConfig.config;

      this.config = actualConfig;

      // Determine bridge entry point and arguments
      const bridgePath = this.getBridgePath();
      const args = this.getBridgeArgs(
        actualConfig,
        bridgeId,
        relayUrl,
        bridgeName,
        relayEnabled
      );

      // Spawn bridge process
      // In production, set cwd to bridge resources directory so relative paths work correctly
      const cwd = isDev()
        ? path.join(app.getAppPath(), "apps/bridge")
        : path.join(process.resourcesPath, "bridge");

      // In production, use ELECTRON_RUN_AS_NODE=1 environment variable
      // This makes Electron run as Node.js without starting a new Electron instance
      const env = buildBridgeSpawnEnv({
        processEnv: process.env,
        isDev: isDev(),
        relayEnabled,
        appVersion: app.getVersion(),
        pairingCode,
        pairingExpiresAt,
      });

      // Setup logging for production
      if (!isDev()) {
        const logPath = path.join(
          app.getPath("userData"),
          "bridge-process.log"
        );
        try {
          this.logStream = fs.createWriteStream(logPath, { flags: "a" });
          this.logStream.write(
            `\n=== Bridge Process Started: ${new Date().toISOString()} ===\n`
          );
        } catch (error) {
          console.error("[BridgeManager] Failed to create log file:", error);
        }
      }

      this.bridgeProcess = spawn(bridgePath, args, {
        // stdin carries the shutdown request on Windows (bridge-process-stop.ts).
        stdio: ["pipe", "pipe", "pipe"],
        cwd,
        env,
        // Own process group (POSIX): quitting kills the whole bridge tree
        // (graphics renderers, meeting helper, ...) instead of orphaning it.
        detached: process.platform !== "win32",
      });
      this.logProductionArtifactStatus();

      let stderrBuffer = "";
      const shouldLogBridgeStdout =
        isDev() && process.env.BRIDGE_LOG_BRIDGE_STDOUT === "1";

      // Handle process events
      this.bridgeProcess.on("error", (error) => {
        const errorMsg = `Bridge process error: ${error.message}\n`;
        console.error(errorMsg);
        if (this.logStream) {
          this.logStream.write(`[ERROR] ${errorMsg}`);
        }
      });

      const child = this.bridgeProcess;
      // A bridge that is already gone breaks the pipe; its exit is handled below.
      child.stdin?.on("error", () => undefined);
      child.on("exit", (code, signal) => {
        const exitMsg = `Bridge process exited with code ${code} and signal ${signal}\n`;
        console.log(exitMsg);
        quitVcamHelperApp();
        if (this.logStream) {
          this.logStream.write(`[EXIT] ${exitMsg}`);
          this.logStream.end();
          this.logStream = null;
        }
        // Only the current process clears the reference: a late exit of an
        // older one must not hide a process that was started after it.
        if (this.bridgeProcess === child) {
          this.bridgeProcess = null;
        }
        this.exitListener?.({ code, signal, expected: this.stopping });
      });

      // Forward stdout/stderr for debugging
      if (this.bridgeProcess.stdout) {
        this.bridgeProcess.stdout.on("data", (data) => {
          const text = data.toString();
          if (shouldLogBridgeStdout) {
            // In development, log to console
            console.log(`[Bridge] ${text.trim()}`);
          }
          if (this.logStream) {
            this.logStream.write(`[STDOUT] ${text}`);
          }
        });
      }

      if (this.bridgeProcess.stderr) {
        this.bridgeProcess.stderr.on("data", (data) => {
          const errorText = data.toString();
          stderrBuffer += errorText;
          console.error(`[Bridge Error] ${errorText.trim()}`);
          if (this.logStream) {
            this.logStream.write(`[STDERR] ${errorText}`);
          }
        });
      }

      // Wait a bit to check if the process started successfully
      // If it exits quickly, it likely failed to bind
      console.log(
        "[BridgeManager] Waiting 2 seconds to verify process is running..."
      );
      await new Promise((resolve) => setTimeout(resolve, 2000));

      // Check if process is still running
      const isStillRunning = this.bridgeProcess && !this.bridgeProcess.killed;
      console.log(
        `[BridgeManager] Process still running after 2s: ${isStillRunning}`
      );

      if (!isStillRunning) {
        // Extract error message from stderr
        let errorMessage = "Bridge process exited unexpectedly";

        // Try to extract meaningful error from stderr
        if (stderrBuffer) {
          const errorMatch = stderrBuffer.match(/EADDRNOTAVAIL[^\n]*/);
          if (errorMatch) {
            errorMessage = `Address not available: ${config.host}:${config.port}. This IP address is not available on your system.`;
          } else {
            const errorMatch2 = stderrBuffer.match(/ERROR[^\n]*/);
            if (errorMatch2) {
              errorMessage = errorMatch2[0].replace(/ERROR:\s*/, "");
            }
          }
        }

        this.bridgeProcess = null;
        console.log(`[BridgeManager] Process failed: ${errorMessage}`);
        return { success: false, error: errorMessage };
      }

      console.log(
        `[BridgeManager] Process started successfully on port ${actualConfig.port}`
      );
      return {
        success: true,
        actualPort: resolvedConfig.actualPort,
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return { success: false, error: errorMessage };
    }
  }

  /**
   * Stop the bridge process
   */
  async stop(): Promise<{ success: boolean; error?: string }> {
    if (!this.bridgeProcess) {
      return { success: true };
    }

    this.stopping = true;
    try {
      // The grace before SIGKILL covers the bridge's graceful shutdown, which
      // finalizes an in-flight recording; see shutdown-budget.ts for the
      // invariant that ties it to the app shutdown and install budgets.
      await stopChildProcessGracefully(this.bridgeProcess, BRIDGE_STOP_GRACE_MS);
      quitVcamHelperApp();

      // Close log stream if open
      if (this.logStream) {
        this.logStream.end();
        this.logStream = null;
      }

      this.bridgeProcess = null;
      this.config = null;

      return { success: true };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return { success: false, error: errorMessage };
    } finally {
      this.stopping = false;
    }
  }

  /**
   * Poll until the given port is free or the same-bridge release budget is
   * spent. Returns true once the port is available.
   */
  private async waitForPortRelease(port: number, host: string): Promise<boolean> {
    const deadline = Date.now() + SAME_BRIDGE_PORT_RELEASE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await new Promise<void>((resolve) =>
        setTimeout(resolve, SAME_BRIDGE_PORT_POLL_MS)
      );
      if (await isPortAvailable(port, host)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Check if bridge process is running
   */
  isRunning(): boolean {
    return this.bridgeProcess !== null && !this.bridgeProcess.killed;
  }

  /**
   * Get current bridge configuration
   */
  getConfig(): BridgeConfig | null {
    return this.config;
  }

  /**
   * Get bridge executable path
   * In production, uses Electron binary with ELECTRON_RUN_AS_NODE=1 env var to avoid requiring Node.js installation
   */
  private getBridgePath(): string {
    if (isDev()) {
      // Development: use npx to run tsx
      return "npx";
    } else {
      // Production: use Electron binary itself with ELECTRON_RUN_AS_NODE=1 environment variable
      // This avoids requiring users to have Node.js installed
      return process.execPath;
    }
  }

  /**
   * Get bridge arguments
   * In production, uses process.resourcesPath to access extraResources
   * ELECTRON_RUN_AS_NODE=1 is set as environment variable, not CLI flag
   */
  private getBridgeArgs(
    config: BridgeConfig,
    bridgeId?: string,
    relayUrl?: string,
    bridgeName?: string,
    relayEnabled: boolean = false
  ): string[] {
    return buildBridgeProcessArgs({
      isDev: isDev(),
      appPath: app.getAppPath(),
      resourcesPath: process.resourcesPath,
      config,
      bridgeId,
      relayUrl,
      bridgeName,
      relayEnabled,
    });
  }
}

// Singleton instance
export const bridgeProcessManager = new BridgeProcessManager();
