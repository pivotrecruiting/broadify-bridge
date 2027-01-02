import "./app-bootstrap.js";
import { app, BrowserWindow, dialog, powerMonitor, powerSaveBlocker, shell } from "electron";
import {
  getArgMap,
  resolveRendererEntry,
} from "./main-argv.js";
import { resolveAllowedRendererEntry } from "./renderer-entry-policy.js";
import { ipcMainHandle, isDev, ipcWebContentsSend } from "./util.js";
import { getPreloadPath, getUIPath, getIconPath } from "./pathResolver.js";
import { getStaticData, pollResources } from "./test.js";
import { bridgeProcessManager } from "./services/bridge-process-manager.js";
import {
  BridgeServiceController,
  type BridgeStartOriginT,
} from "./services/bridge-service-controller.js";
import { BridgeStartConfigStore } from "./services/bridge-start-config-store.js";
import {
  readLaunchAtLogin,
  writeLaunchAtLogin,
} from "./services/launch-at-login.js";
import {
  startHealthCheckPolling,
  checkBridgeHealth,
} from "./services/bridge-health-check.js";
import { fetchBridgeOutputs } from "./services/bridge-outputs.js";
import { clearBridgeLogs, fetchBridgeLogs } from "./services/bridge-logs.js";
import { bridgeIdentity } from "./services/bridge-identity.js";
import { bridgeProfile } from "./services/bridge-profile.js";
import { bridgePairing } from "./services/bridge-pairing.js";
import { createBridgeApiRequest } from "./services/bridge-api-request.js";
import { clearAppLogs, readAppLogs } from "./services/app-logs.js";
import {
  getAppLogPath,
  logAppError,
  logAppInfo,
  logAppWarn,
} from "./services/app-logger.js";
import { appUpdaterService } from "./services/app-updater.js";
import { APP_SHUTDOWN_TIMEOUT_MS } from "./services/shutdown-budget.js";
import {
  isPortAvailable,
  checkPortsAvailability,
} from "./services/port-checker.js";
import { validateEngineConnectInput } from "./services/engine-connect-contract.js";
import { isAllowedExternalUrl } from "./services/external-url.js";
import { createWebAppOpenGate } from "./services/web-app-open-gate.js";
import {
  detectNetworkInterfaces,
  resolveBindAddress,
} from "./services/network-interface-detector.js";
import { triggerLocalNetworkPermissionPrompt } from "./services/local-network-prompt.js";
import type {
  BridgeConfig,
  BridgeStatus,
  NetworkConfigT,
  NetworkBindingOptionT,
} from "./types.js";
import fs from "fs";
import path from "path";
import { pathToFileURL } from "url";
import * as Sentry from "@sentry/electron";
import { z } from "zod";

const BRIDGE_NAME_SCHEMA = z.string().trim().min(1).max(64);
const DISABLED_CHROMIUM_FEATURES = [
  "DawnGraphite",
  "SkiaGraphite",
  "WebGPU",
  "WebGPUDeveloperFeatures",
];

const argMap = getArgMap(process.argv);
const rendererEntry = resolveRendererEntry(process.argv);
// Aux mode is opted into by the explicit flag only; a renderer entry on its
// own never switches the desktop binary into aux mode.
const isRendererProcess = argMap.has("graphics-renderer");

if (!isRendererProcess) {
  app.commandLine.appendSwitch(
    "disable-features",
    DISABLED_CHROMIUM_FEATURES.join(","),
  );
}

if (isRendererProcess) {
  if (!rendererEntry) {
    console.error("[GraphicsRenderer] Missing --renderer-entry argument");
    app.exit(1);
  } else {
    // Security: the entry comes from argv and is untrusted. Only files that
    // ship with the app (under the resources dir or the app path) and carry
    // an allowlisted basename may be imported into this signed process. The
    // rejected path is deliberately not logged.
    const allowedRoots = [process.resourcesPath, app.getAppPath()].filter(
      Boolean,
    );
    const resolution = resolveAllowedRendererEntry({
      entry: rendererEntry,
      allowedRoots,
    });
    if (!resolution.ok) {
      console.error(
        `[GraphicsRenderer] Rejected renderer entry (${resolution.reason})`,
      );
      app.exit(1);
    } else {
      console.log(
        `[GraphicsRenderer] Aux mode enabled (entry: ${resolution.path})`,
      );
      const entryUrl = pathToFileURL(resolution.path).toString();
      import(entryUrl).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[GraphicsRenderer] Failed to load entry: ${message}`);
        app.exit(1);
      });
    }
  }
}

// Initialize Sentry in Main Process (before app.on('ready'))
// This enables both Main and Renderer process error tracking
Sentry.init({
  dsn: "https://a534ee90c276b99d94aec4c22e6fc8c3@o4510578425135104.ingest.de.sentry.io/4510578677645392",
  // Electron SDK automatically handles Main + Renderer integration.
});

const PORT = process.env.PORT || "5173"; // Default to Vite's default port

let healthCheckCleanup: (() => void) | null = null;
let powerSaveBlockerId: number | null = null;

/**
 * Open an external URL in the default browser. Shared by the `openExternal`
 * IPC handler and the web app open gate: only http(s) URLs pass, and the
 * browser is asked to come to the front (`activate`), which matters when
 * the desktop window is still activating itself after a bridge start.
 */
function openExternalUrl(url: unknown): Promise<void> | undefined {
  if (!isAllowedExternalUrl(url)) {
    return undefined;
  }
  return shell.openExternal(url, { activate: true });
}

/**
 * Step the bridge window back once the gated web app open succeeded.
 *
 * On macOS `shell.openExternal(url, { activate: true })` activates the
 * browser, but with Safari the bridge window still ends up in front after a
 * bridge start (field finding rc.22). Hiding the app right after the open
 * resolved leaves the just-activated browser front-most; the window stays
 * open and the Dock icon / Cmd-Tab brings it back. Only for the automatic
 * open after a bridge start: user-initiated `openExternal` IPC clicks keep
 * the window where it is, and Windows is not affected.
 */
function hideBridgeWindowBehindBrowser(): void {
  if (process.platform !== "darwin") {
    return;
  }
  logAppInfo("[WebApp] Hiding bridge window so the browser is in front");
  app.hide();
}

/**
 * Opens the web app once per bridge start, but only after the health check
 * reports the bridge reachable and relay-authenticated (fallback after
 * WEB_APP_OPEN_RELAY_TIMEOUT_MS). Armed in `bridgeStart`, fed from the health
 * polling callback, disarmed in `bridgeStop` and on app shutdown. A URL the
 * external URL policy rejects counts as a failed open (logged by the gate),
 * so the window is never hidden without a browser having been opened.
 */
const webAppOpenGate = createWebAppOpenGate({
  open: (url) =>
    openExternalUrl(url) ??
    Promise.reject(new Error("web app URL rejected by the external URL policy")),
  afterOpen: hideBridgeWindowBehindBrowser,
  logger: { info: logAppInfo, warn: logAppWarn },
});
// Outputs are now configured in the web app, not stored here
let currentNetworkBindingId: string | null = null;
let mainWindow: BrowserWindow | null = null;
// Keeps the bridge service running while the app runs (ADR-0014): created
// with the IPC handlers, told about the shutdown from the module scope.
let bridgeService: BridgeServiceController | null = null;
/** macOS: the window was closed while the service ran on. */
let windowHiddenByClose = false;
let quitConfirmationOpen = false;
let systemIsShuttingDown = false;
/** After an uncaught exception the app starts again only if it had run this long. */
const RELAUNCH_MIN_UPTIME_MS = 60_000;
const bridgeStartConfigStore = new BridgeStartConfigStore(() =>
  app.getPath("userData"),
);

/**
 * True when the app was started with the session (login item) instead of by
 * the operator: it then stays in the background and opens no browser.
 */
function wasLaunchedAtLogin(): boolean {
  if (process.argv.includes("--hidden")) {
    return true;
  }
  try {
    return app.getLoginItemSettings().wasOpenedAtLogin === true;
  } catch {
    return false;
  }
}
let rendererDomReady = false;
let rendererSafeMode = false;
let rendererCrashRecoveryAttempted = false;
let appShutdownStarted = false;
let appShutdownCompleted = false;
let appShutdownPromise: Promise<void> | null = null;

function describePath(label: string, targetPath: string): string {
  try {
    if (!fs.existsSync(targetPath)) {
      return `${label}=missing path=${targetPath}`;
    }
    const stat = fs.statSync(targetPath);
    return `${label}=ok path=${targetPath} size=${stat.size} mode=0${(
      stat.mode & 0o777
    ).toString(8)}`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `${label}=stat_failed path=${targetPath} error=${message}`;
  }
}

function logDesktopStartupDiagnostics(params: {
  preloadPath: string;
  uiPath: string;
}): void {
  logAppInfo(
    `[DesktopStartup] context ${JSON.stringify({
      version: app.getVersion(),
      name: app.name,
      isPackaged: app.isPackaged,
      platform: process.platform,
      arch: process.arch,
      nodeEnv: process.env.NODE_ENV ?? null,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      cwd: process.cwd(),
      execPath: process.execPath,
      appPath: app.getAppPath(),
      resourcesPath: process.resourcesPath,
      userData: app.getPath("userData"),
      logPath: getAppLogPath(),
      disabledChromiumFeatures: DISABLED_CHROMIUM_FEATURES,
      argv: process.argv.filter((arg) => !arg.includes("token")),
    })}`,
  );
  logAppInfo(`[DesktopStartup] ${describePath("preload", params.preloadPath)}`);
  logAppInfo(`[DesktopStartup] ${describePath("ui", params.uiPath)}`);
}

/**
 * Register diagnostics for renderer startup and crash failures.
 *
 * These logs are intentionally owned by the main process so they still work
 * when the renderer crashes before React can paint or report an error.
 */
function registerRendererDiagnostics(window: BrowserWindow): void {
  window.webContents.on(
    "console-message",
    (_event, first, second, third, fourth) => {
      const details =
        first && typeof first === "object"
          ? (first as {
              level?: string | number;
              message?: string;
              lineNumber?: number;
              sourceId?: string;
            })
          : {
              level: first as string | number | undefined,
              message: second as string | undefined,
              lineNumber: third as number | undefined,
              sourceId: fourth as string | undefined,
            };
      logAppInfo(
        `[RendererConsole] level=${details.level ?? "unknown"} source=${
          details.sourceId ?? "unknown"
        }:${details.lineNumber ?? 0} message=${details.message ?? ""}`,
      );
    },
  );

  window.webContents.on("did-start-loading", () => {
    logAppInfo("[Renderer] did-start-loading");
  });

  window.webContents.on("dom-ready", () => {
    rendererDomReady = true;
    logAppInfo("[Renderer] dom-ready");
  });

  window.webContents.on("did-finish-load", () => {
    logAppInfo("[Renderer] did-finish-load");
  });

  window.webContents.on("render-process-gone", (_event, details) => {
    const message = `[Renderer] render-process-gone reason=${details.reason} exitCode=${details.exitCode}`;
    logAppError(message);
    Sentry.captureMessage(message, "fatal");

    if (
      !rendererDomReady &&
      !rendererSafeMode &&
      !rendererCrashRecoveryAttempted &&
      mainWindow &&
      !mainWindow.isDestroyed()
    ) {
      rendererCrashRecoveryAttempted = true;
      rendererSafeMode = true;
      logAppWarn("[Renderer] startup crash before dom-ready, retrying in safe mode");
      setTimeout(() => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        void loadRenderer(mainWindow, getUIPath(), true);
      }, 250);
    }
  });

  window.webContents.on("unresponsive", () => {
    const message = "[Renderer] window became unresponsive";
    logAppWarn(message);
    Sentry.captureMessage(message, "warning");
  });

  window.webContents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame) return;
      const message = `[Renderer] did-fail-load code=${errorCode} description=${errorDescription} url=${validatedURL}`;
      logAppError(message);
      Sentry.captureMessage(message, "error");
    },
  );

  window.webContents.on("preload-error", (_event, preloadPath, error) => {
    const message = `[Renderer] preload-error path=${preloadPath} error=${error.message}`;
    logAppError(message);
    Sentry.captureException(error);
  });
}

function loadRenderer(
  window: BrowserWindow,
  uiPath: string,
  safeMode: boolean,
): Promise<void> {
  rendererDomReady = false;

  if (isDev()) {
    const query = safeMode ? "?renderer_safe_mode=1" : "";
    const devUrl = `http://localhost:${PORT}${query}`;
    logAppInfo(`[Renderer] loadURL start url=${devUrl} safeMode=${safeMode}`);
    return window.loadURL(devUrl).then(
      () => logAppInfo(`[Renderer] loadURL resolved url=${devUrl} safeMode=${safeMode}`),
      (error) => {
        const message = error instanceof Error ? error.message : String(error);
        logAppError(`[Renderer] loadURL rejected url=${devUrl} safeMode=${safeMode} error=${message}`);
      },
    );
  }

  logAppInfo(`[Renderer] loadFile start path=${uiPath} safeMode=${safeMode}`);
  return window.loadFile(
    uiPath,
    safeMode ? { query: { renderer_safe_mode: "1" } } : undefined,
  ).then(
    () => logAppInfo(`[Renderer] loadFile resolved path=${uiPath} safeMode=${safeMode}`),
    (error) => {
      const message = error instanceof Error ? error.message : String(error);
      logAppError(`[Renderer] loadFile rejected path=${uiPath} safeMode=${safeMode} error=${message}`);
    },
  );
}

/**
 * Default network configuration
 */
const DEFAULT_NETWORK_CONFIG: NetworkConfigT = {
  networkBinding: {
    default: {
      id: "localhost",
      label: "Localhost (127.0.0.1)",
      bindAddress: "127.0.0.1",
      recommended: false,
      advanced: false,
      description: "Only accessible from this computer. Recommended default.",
    },
    options: [
      {
        id: "localhost",
        label: "Localhost (127.0.0.1)",
        bindAddress: "127.0.0.1",
        interface: "loopback",
        recommended: false,
        advanced: false,
      },
      {
        id: "ethernet",
        label: "Ethernet",
        bindAddress: "AUTO_IPV4",
        interface: "ethernet",
        recommended: false,
        advanced: false,
      },
      {
        id: "wifi",
        label: "Wi-Fi",
        bindAddress: "AUTO_IPV4",
        interface: "wifi",
        recommended: false,
        advanced: false,
        warning: "Wired Ethernet recommended for live production.",
      },
      {
        id: "all",
        label: "All Interfaces (Advanced)",
        bindAddress: "0.0.0.0",
        interface: "all",
        recommended: false,
        advanced: true,
        warning: "Exposes the bridge to the entire network.",
      },
    ],
    filters: {
      excludeInterfaces: ["docker", "vbox", "vmnet", "utun", "wg", "tailscale"],
      excludeIpRanges: ["169.254.0.0/16"],
      ipv6: false,
    },
  },
  port: {
    default: 8787,
    autoFallback: [8788, 8789, 8790],
    allowCustom: true,
    customAdvancedOnly: true,
  },
  security: {
    lanMode: {
      enabled: false,
      requireAuth: false,
      readOnlyWithoutAuth: true,
    },
  },
};

/**
 * Load network configuration for the Desktop App (not the Bridge).
 *
 * This config is used by the Desktop App UI to show network interface options
 * and port settings. The Bridge itself receives these values as CLI arguments.
 *
 * Priority:
 * 1. User's saved config in Electron's userData directory
 * 2. Dev only: template config from config/network-config.json in the cwd
 *    (copied to userData on first run)
 * 3. Hardcoded DEFAULT_NETWORK_CONFIG as final fallback
 */
function loadNetworkConfig(): NetworkConfigT {
  // Electron's userData directory (e.g. ~/Library/Application Support/electron-vite-template on macOS)
  const userDataConfigPath = path.join(
    app.getPath("userData"),
    "network-config.json",
  );

  // Try to load from user data directory (user's saved config)
  try {
    if (fs.existsSync(userDataConfigPath)) {
      const configData = fs.readFileSync(userDataConfigPath, "utf-8");
      const config = JSON.parse(configData) as NetworkConfigT;
      return config;
    }
  } catch (error) {
    console.error("[NetworkConfig] Error loading user config:", error);
  }

  // On first run in dev, try to use config/network-config.json as template
  // (the project's default config file). Packaged builds never ship this
  // template and their cwd is not meaningful ("/" on macOS, install dir or a
  // shortcut's "Start in" folder on Windows), so the cwd is only consulted in dev.
  if (isDev()) {
    try {
      const templateConfigPath = path.join(
        process.cwd(),
        "config",
        "network-config.json",
      );

      if (fs.existsSync(templateConfigPath)) {
        const templateData = fs.readFileSync(templateConfigPath, "utf-8");
        const templateConfig = JSON.parse(templateData) as NetworkConfigT;

        // Copy template to Electron's userData directory for future use
        // This allows users to customize their config without modifying the project file
        try {
          fs.writeFileSync(
            userDataConfigPath,
            JSON.stringify(templateConfig, null, 2),
            "utf-8",
          );
        } catch (writeError) {
          console.warn(
            "[NetworkConfig] Could not write user config, using template in memory:",
            writeError,
          );
        }

        return templateConfig;
      }
    } catch (error) {
      console.error("[NetworkConfig] Error loading template config:", error);
    }
  }

  // Final fallback to hardcoded default config
  return DEFAULT_NETWORK_CONFIG;
}

/**
 * Get Web App URL based on environment.
 * Consistent with how  is handled: env var with fallback to default
 * Must be evaluated at runtime, not build time, to work in production
 */
function getWebAppBaseUrl(): string | null {
  const envVarName = isDev()
    ? "DEVELOPMENT_STUDIO_CONTROL_WEBAPP_URL"
    : "PRODUCTION_STUDIO_CONTROL_WEBAPP_URL";

  // Try environment variable first (can be set at build time or runtime)
  const envUrl = process.env[envVarName];
  if (envUrl) {
    return envUrl;
  }

  // Fallback to defaults (consistent with  pattern)
  return isDev() ? "http://localhost:3000" : "https://app.broadify.de";
}

/**
 * Get interface type from binding ID.
 *
 * @param bindingId Selected binding id.
 * @param options Available binding options.
 * @returns Interface type string.
 */
function getInterfaceType(
  bindingId: string,
  options: NetworkBindingOptionT[],
): string {
  const option = options.find((opt) => opt.id === bindingId);
  return option?.interface || "localhost";
}

/**
 * Build Web-App URL without bridge-specific query parameters.
 * Consistent with how  is handled: env var with fallback to default
 */
function buildWebAppUrl(): string | null {
  // Get base URL based on environment (consistent with  pattern)
  const baseUrl = getWebAppBaseUrl();

  if (!baseUrl) {
    console.warn(
      "[WebApp] Web app URL not configured, skipping URL generation",
    );
    return null;
  }

  try {
    return new URL(baseUrl).toString();
  } catch (error) {
    console.error("[WebApp] Error building web app URL:", error);
    return null;
  }
}

function runAppShutdownCleanup(): Promise<void> {
  if (appShutdownPromise) {
    return appShutdownPromise;
  }

  appShutdownPromise = (async () => {
    appUpdaterService.shutdown();
    if (healthCheckCleanup) {
      healthCheckCleanup();
      healthCheckCleanup = null;
    }
    webAppOpenGate.disarm();
    const result = await bridgeProcessManager.stop();
    if (!result.success) {
      logAppError(`Bridge shutdown failed during app quit: ${result.error ?? "unknown error"}`);
    }
  })();

  return appShutdownPromise;
}

/**
 * Run the app cleanup (updater timers, health polling, bridge stop) raced
 * against APP_SHUTDOWN_TIMEOUT_MS and release the quit guard afterwards.
 * Never throws: whether the cleanup finished, failed or timed out, the
 * close/before-quit handlers stand down so the app can actually quit. Shared
 * by the regular quit path and the updater's pre-install hook.
 */
async function awaitAppShutdownCleanup(): Promise<void> {
  let timeoutTimer: NodeJS.Timeout | null = null;
  const timeout = new Promise<void>((resolve) => {
    timeoutTimer = setTimeout(() => {
      logAppWarn(
        `[Shutdown] Cleanup timed out after ${APP_SHUTDOWN_TIMEOUT_MS}ms; forcing app exit`,
      );
      resolve();
    }, APP_SHUTDOWN_TIMEOUT_MS);
  });

  try {
    await Promise.race([runAppShutdownCleanup(), timeout]);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logAppError(`[Shutdown] Cleanup failed: ${message}`);
  } finally {
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
    }
    appShutdownCompleted = true;
  }
}

/** True while closing the app would take something down the operator started. */
function isBridgeServiceActive(): boolean {
  return bridgeProcessManager.isRunning() || bridgeService?.isWanted() === true;
}

/** Brings the window back, whether it was closed, minimized or only covered. */
function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }
  if (windowHiddenByClose) {
    windowHiddenByClose = false;
    mainWindow.show();
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
}

/** The window goes away, the service stays: Dock and taskbar bring it back. */
function keepServiceWithoutWindow(window: BrowserWindow): void {
  logAppInfo("[Main] Window closed while the bridge service is active; it keeps running");
  if (process.platform === "darwin") {
    windowHiddenByClose = true;
    window.hide();
  } else {
    window.minimize();
  }
}

/** Quits at once without a service, otherwise after the operator confirmed. */
async function quitAfterConfirmation(): Promise<void> {
  if (appShutdownStarted || quitConfirmationOpen) {
    return;
  }
  if (!systemIsShuttingDown && isBridgeServiceActive()) {
    quitConfirmationOpen = true;
    try {
      const { response } = await dialog.showMessageBox({
        type: "warning",
        message: "Quit Broadify Bridge?",
        detail:
          "The bridge service is running. Quitting stops graphics, recordings and the connection to the web app.",
        buttons: ["Quit", "Cancel"],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      });
      if (response !== 0) {
        return;
      }
    } catch (error: unknown) {
      logAppWarn(
        `[Main] Quit confirmation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      quitConfirmationOpen = false;
    }
  }
  await shutdownAndExit();
}

async function shutdownAndExit({ relaunch = false } = {}): Promise<void> {
  if (appShutdownStarted) {
    return;
  }
  appShutdownStarted = true;
  bridgeService?.beginShutdown();

  try {
    await awaitAppShutdownCleanup();
  } finally {
    if (relaunch) {
      app.relaunch();
    }
    app.exit(0);
  }
}

// Last-resort handlers: without these, one unhandled rejection kills the main
// process with no log entry and no bridge/helper cleanup (Node >= 15 hard-
// exits), leaving the camera and ports held by orphans. Sentry captures the
// error via its own hooks.
// A rejected promise leaves the process intact: it is logged, the show goes
// on. After an uncaught exception the state is unknown: ordered shutdown and
// a fresh start, which brings the service back (`startOnLaunch`). An app that
// fails right after its start is not started again and again.
if (!isRendererProcess) {
  const startedAt = Date.now();
  const describe = (error: unknown): string =>
    error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.on("uncaughtException", (error) => {
    logAppError(`[Main] uncaughtException: ${describe(error)}`);
    void shutdownAndExit({
      relaunch: Date.now() - startedAt >= RELAUNCH_MIN_UPTIME_MS,
    });
  });
  process.on("unhandledRejection", (reason) => {
    logAppError(`[Main] unhandledRejection: ${describe(reason)}`);
  });
  // A signal comes from a terminal or the system, where nobody answers a
  // dialog. Electron turns signals into a normal quit and installs its own
  // handlers during startup, so ours only count from `ready` on.
  app.once("ready", () => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.on(signal, () => {
        void shutdownAndExit();
      });
    }
  });
}

// Single Instance Lock: Prevent multiple instances of the app
// Only the main desktop app should acquire the single-instance lock.
if (!isRendererProcess) {
  const gotTheLock = app.requestSingleInstanceLock();

  if (!gotTheLock) {
    // Another instance is already running, quit this one. Log it: without
    // this line the second launch exits silently and support cannot tell a
    // crash from a duplicate start.
    logAppWarn(
      "[Main] Another Broadify Bridge instance is already running; quitting this instance",
    );
    app.quit();
  } else {
    // Handle second instance: focus existing window
    app.on("second-instance", () => {
      if (appShutdownStarted) {
        // The window is being torn down; focusing it would race the
        // shutdown. The second launch has already quit itself (no lock).
        logAppInfo(
          "[Main] Ignoring second instance launch while the app is shutting down",
        );
        return;
      }
      showMainWindow();
    });

    // macOS: a click on the Dock icon brings back a window that was closed.
    app.on("activate", () => {
      if (windowHiddenByClose && !appShutdownStarted) {
        showMainWindow();
      }
    });

    // macOS: Handle open-url event (for protocol handlers)
    app.on("open-url", (event, _url) => {
      event.preventDefault();
      // Handle URL if needed (e.g., pass to renderer via IPC)
      showMainWindow();
    });

    app.on("ready", () => {
      const preloadPath = getPreloadPath();
      const uiPath = getUIPath();
      logDesktopStartupDiagnostics({ preloadPath, uiPath });
      triggerLocalNetworkPermissionPrompt();

      mainWindow = new BrowserWindow({
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          preload: preloadPath,
        },
        icon: getIconPath(),
        width: 800, // sm breakpoint width (640px) + padding
        height: 700, // Fixed height to prevent scrolling
        minWidth: 640, // Minimum width (sm breakpoint)
        minHeight: 600,
        resizable: true,
      });
      registerRendererDiagnostics(mainWindow);

      void loadRenderer(mainWindow, uiPath, rendererSafeMode);

      if (isDev()) {
        pollResources(mainWindow);
      }

      // Installing an update needs a NORMAL quit (Squirrel/NSIS drive it).
      // Registered exactly once, before the updater starts: the hook tears
      // the bridge down (within the shared shutdown budget) and releases the
      // quit guard so the close/before-quit handlers stand down for the
      // installer. Marking the shutdown as started keeps a window close
      // during the install from force-exiting underneath the installer.
      appUpdaterService.setInstallPreparationHook(async () => {
        appShutdownStarted = true;
        bridgeService?.beginShutdown();
        await awaitAppShutdownCleanup();
      });

      appUpdaterService.initialize((status) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          ipcWebContentsSend("updaterStatus", mainWindow.webContents, status);
        }
      });

      // Existing IPC handlers
      ipcMainHandle("getStaticData", () => {
        return getStaticData();
      });

      // Bridge IPC handlers
      ipcMainHandle("bridgeGetProfile", () => {
        const profile = bridgeProfile.getProfile();
        return {
          bridgeId: profile.bridgeId,
          bridgeName: profile.bridgeName,
          termsAcceptedAt: profile.termsAcceptedAt,
        };
      });

      ipcMainHandle("bridgeAcceptTerms", () => {
        try {
          bridgeProfile.setTermsAccepted();
          return { success: true };
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message : "Unknown error";
          return { success: false, error: errorMessage };
        }
      });

      ipcMainHandle("bridgeSetName", async (event, bridgeName: string) => {
        // Require terms accepted first; cannot be bypassed via devtools
        const profile = bridgeProfile.getProfile();
        if (!profile.termsAcceptedAt) {
          return {
            success: false,
            error:
              "Terms and conditions must be accepted before setting the bridge name.",
          };
        }
        const parsedName = BRIDGE_NAME_SCHEMA.safeParse(bridgeName);
        if (!parsedName.success) {
          return {
            success: false,
            error: "Bridge name must be between 1 and 64 characters.",
          };
        }
        try {
          bridgeProfile.setBridgeName(parsedName.data);
          return { success: true };
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message : "Unknown error";
          return { success: false, error: errorMessage };
        }
      });

      const launchedAtLogin = wasLaunchedAtLogin();
      if (launchedAtLogin) {
        // Started with the session: stay out of the way. The window can be
        // brought back from the Dock or the taskbar.
        logAppInfo("[Main] Launched at login; staying in the background");
        if (process.platform === "darwin") {
          app.hide();
        } else {
          mainWindow.minimize();
        }
      }

      /**
       * Start the bridge service: for the operator's click, for the app's
       * own start at launch, and for the restart after an exit nobody asked
       * for.
       */
      const startBridgeService = async (
        config: BridgeConfig,
        origin: BridgeStartOriginT,
      ) => {
        // console.log("[Bridge] Starting bridge with config:", config);

        // Outputs are now configured in the web app via POST /config endpoint

        // Get bridge ID
        const bridgeId = bridgeIdentity.getBridgeId();
        const profile = bridgeProfile.getProfile();
        const bridgeName = profile.bridgeName;

        // Enforce terms acceptance in main process; cannot be bypassed via UI/devtools
        if (!profile.termsAcceptedAt) {
          return {
            success: false,
            error:
              "Terms and conditions must be accepted before starting the bridge.",
          };
        }

        if (!bridgeName) {
          return {
            success: false,
            error: "Bridge name is required before starting.",
          };
        }

        const relayEnabled = true;
        const pairingInfo = bridgePairing.startPairing();

        // Store network binding ID
        currentNetworkBindingId = config.networkBindingId || "localhost";

        // Resolve bind address to actual IP address
        const networkConfig = loadNetworkConfig();
        const networkBindingOptions = detectNetworkInterfaces(
          networkConfig.networkBinding.options,
          networkConfig.networkBinding.filters,
        );

        const interfaceType = getInterfaceType(
          currentNetworkBindingId,
          networkBindingOptions,
        );
        const matchingOption = networkBindingOptions.find(
          (opt) => opt.id === currentNetworkBindingId,
        );

        let resolvedHost = config.host;
        if (matchingOption) {
          // Resolve IP address (handles AUTO_IPV4, 0.0.0.0, etc.)
          resolvedHost = resolveBindAddress(
            matchingOption.bindAddress,
            interfaceType,
            networkConfig.networkBinding.filters,
          );
        }

        // Create resolved config for bridge
        const resolvedConfig: BridgeConfig = {
          ...config,
          host: resolvedHost,
          userDataDir: app.getPath("userData"),
        };

        // Get relay URL from environment or use default
        const relayUrl =
          process.env.RELAY_URL || "wss://broadify-relay.fly.dev";
        const relayBridgeId = bridgeId;

        // Start bridge without requiring outputs
        // Pass bridgeId and relayUrl as CLI args
        const result = await bridgeProcessManager.start(
          resolvedConfig,
          true, // autoFindPort = true
          relayBridgeId,
          relayUrl,
          bridgeName,
          pairingInfo?.code,
          pairingInfo?.expiresAt,
          relayEnabled,
        );

        // Start health check polling if bridge started successfully
        if (result.success) {
          // The bridge is a background service: without this, macOS App Nap /
          // Windows efficiency mode throttle the hidden app's timers, which
          // silences the relay heartbeat and drops the cloud connection
          // whenever the window is not in front.
          if (
            powerSaveBlockerId === null ||
            !powerSaveBlocker.isStarted(powerSaveBlockerId)
          ) {
            powerSaveBlockerId = powerSaveBlocker.start(
              "prevent-app-suspension",
            );
            console.log(
              `[Bridge] Power save blocker started (id ${powerSaveBlockerId})`,
            );
          }
          // console.log(
          //   "[Bridge] Bridge started successfully, sending initial status update"
          // );
          // Immediately send status update that bridge is starting
          const initialStatus: BridgeStatus = {
            running: true,
            reachable: false,
            bridgeId,
            bridgeName,
          };
          if (pairingInfo) {
            initialStatus.pairingCode = pairingInfo.code;
            initialStatus.pairingExpiresAt = new Date(
              pairingInfo.expiresAt,
            ).toISOString();
            initialStatus.pairingExpired = false;
          }

          // Build web app URL immediately so link is available right away
          const webAppUrl = buildWebAppUrl();
          if (webAppUrl) {
            initialStatus.webAppUrl = webAppUrl;
          }

          // console.log("[Bridge] Sending initial status:", initialStatus);
          if (mainWindow) {
            ipcWebContentsSend(
              "bridgeStatus",
              mainWindow.webContents,
              initialStatus,
            );
          }

          // Stop existing health check if any
          if (healthCheckCleanup) {
            // console.log("[Bridge] Stopping existing health check");
            healthCheckCleanup();
          }

          // Arm the web app open gate before polling starts so the first
          // ready status cannot slip past it. The process has only been
          // spawned at this point: the server is not listening and the relay
          // is not authenticated yet, so opening the browser now would make
          // the web app's first bridge lookup fail (#257 timing).
          // No browser for a restart after a crash, and none when the app
          // came up with the session: nobody asked for a window then.
          const opensWebApp =
            origin === "operator" || (origin === "launch" && !launchedAtLogin);
          if (webAppUrl && opensWebApp) {
            webAppOpenGate.arm(webAppUrl);
          }

          const bridgeConfig = bridgeProcessManager.getConfig();
          // console.log(
          //   "[Bridge] Starting health check polling with config:",
          //   bridgeConfig
          // );

          // Start new health check
          healthCheckCleanup = startHealthCheckPolling(
            bridgeConfig,
            (status) => {
              // console.log("[Bridge] Health check status update:", status);

              // Enrich the status (pairing, name, web app URL for the UI
              // link) BEFORE sending it to the UI.
              const pairingInfo = bridgePairing.getPairingInfo();
              if (pairingInfo) {
                status.pairingCode = pairingInfo.code;
                status.pairingExpiresAt = new Date(
                  pairingInfo.expiresAt,
                ).toISOString();
                status.pairingExpired = pairingInfo.expired;
              }
              status.bridgeName = status.bridgeName || bridgeName;

              const webAppUrl = buildWebAppUrl();
              if (webAppUrl) {
                status.webAppUrl = webAppUrl;
              }

              // Open the web app once the bridge is reachable and the relay
              // is authenticated (main owns the open, not the renderer).
              webAppOpenGate.onStatus(status);

              if (mainWindow) {
                ipcWebContentsSend(
                  "bridgeStatus",
                  mainWindow.webContents,
                  status,
                );
              }
            },
            () => bridgeProcessManager.isRunning(), // Pass function to check if process is running
          );

          // Return the web app URL together with the start result for the UI
          // link. Opening the browser is handled by the gate above.
          return webAppUrl ? { ...result, webAppUrl } : result;
        }

        // console.log("[Bridge] Bridge start failed:", result.error);
        webAppOpenGate.disarm();
        bridgePairing.clear();
        return result;
      };

      const controller = new BridgeServiceController({
        start: (config, origin) => startBridgeService(config, origin),
        stop: () => bridgeProcessManager.stop(),
        loadConfig: () => bridgeStartConfigStore.load(),
        saveConfig: (config) => bridgeStartConfigStore.save(config),
        // The same conditions the start itself enforces.
        canStartWithoutOperator: () => {
          const profile = bridgeProfile.getProfile();
          return Boolean(profile.termsAcceptedAt && profile.bridgeName);
        },
        logger: { info: logAppInfo, warn: logAppWarn },
      });
      bridgeService = controller;
      bridgeProcessManager.setExitListener((exit) => {
        if (!exit.expected) {
          logAppWarn(
            `[Bridge] Bridge service exited without being asked to (code ${exit.code}, signal ${exit.signal})`,
          );
        }
        controller.handleExit(exit.expected || appShutdownStarted);
      });

      ipcMainHandle("bridgeStart", (event, config: BridgeConfig) =>
        controller.startByOperator({
          host: config.host,
          port: config.port,
          networkBindingId: config.networkBindingId,
        }),
      );

      ipcMainHandle("bridgeGetLaunchAtLogin", () => ({
        // Only an installed app can register itself; a development run
        // would register the bare Electron binary.
        available: app.isPackaged,
        enabled: app.isPackaged && readLaunchAtLogin(app),
      }));

      ipcMainHandle("bridgeSetLaunchAtLogin", (event, enabled: boolean) => {
        if (typeof enabled !== "boolean") {
          return { success: false, enabled: false, error: "Invalid value." };
        }
        if (!app.isPackaged) {
          return {
            success: false,
            enabled: false,
            error: "Only available in the installed app.",
          };
        }
        try {
          writeLaunchAtLogin(app, enabled);
          return { success: true, enabled: readLaunchAtLogin(app) };
        } catch (error) {
          return {
            success: false,
            enabled: false,
            error: error instanceof Error ? error.message : "Unknown error",
          };
        }
      });

      ipcMainHandle("bridgeStop", async () => {
        if (
          powerSaveBlockerId !== null &&
          powerSaveBlocker.isStarted(powerSaveBlockerId)
        ) {
          powerSaveBlocker.stop(powerSaveBlockerId);
          powerSaveBlockerId = null;
        }
        // Stop health check
        if (healthCheckCleanup) {
          healthCheckCleanup();
          healthCheckCleanup = null;
        }
        // A pending web app open must not fire for a bridge that is stopping.
        webAppOpenGate.disarm();

        const config = bridgeProcessManager.getConfig();
        if (config) {
          const clearResponse = await clearBridgeLogs(config);
          if (clearResponse.error) {
            logAppError(
              `bridgeClearLogs on stop failed: ${clearResponse.error}`,
            );
          }
        }

        const result = await controller.stopByOperator();
        bridgePairing.clear();

        // Reset web app flag and outputs
        // Outputs are managed in the web app
        currentNetworkBindingId = null;

        // Send final status update
        if (mainWindow) {
          ipcWebContentsSend("bridgeStatus", mainWindow.webContents, {
            running: false,
            reachable: false,
          });
        }

        return result;
      });

      ipcMainHandle("bridgeGetStatus", async () => {
        const config = bridgeProcessManager.getConfig();
        const isRunning = bridgeProcessManager.isRunning();
        const profile = bridgeProfile.getProfile();
        const pairingInfo = bridgePairing.getPairingInfo();

        if (!isRunning || !config) {
          // console.log(`[Bridge] GetStatus - Process not running or no config`);
          return {
            running: false,
            reachable: false,
          };
        }

        const healthStatus = await checkBridgeHealth(config);
        // Ensure running is true if process is running, even if not reachable yet
        const status: BridgeStatus = {
          ...healthStatus,
          running: isRunning, // Always use actual process state
        };
        status.bridgeName =
          status.bridgeName || profile.bridgeName || undefined;
        if (pairingInfo) {
          status.pairingCode = pairingInfo.code;
          status.pairingExpiresAt = new Date(
            pairingInfo.expiresAt,
          ).toISOString();
          status.pairingExpired = pairingInfo.expired;
        }

        // Build web app URL for the UI link
        const webAppUrl = buildWebAppUrl();
        if (webAppUrl) {
          status.webAppUrl = webAppUrl;
        }

        // console.log(`[Bridge] GetStatus result:`, status);
        return status;
      });

      // Port checking IPC handlers
      ipcMainHandle(
        "checkPortAvailability",
        async (event, port: number, host?: string) => {
          const available = await isPortAvailable(port, host || "0.0.0.0");
          return { port, available };
        },
      );

      ipcMainHandle(
        "checkPortsAvailability",
        async (event, ports: number[], host?: string) => {
          const checkHost = host || "0.0.0.0";
          const results = await checkPortsAvailability(ports, checkHost);
          const resultArray = Array.from(results.entries()).map(
            ([port, available]) => ({
              port,
              available,
            }),
          );
          return resultArray;
        },
      );

      // Network configuration IPC handlers
      ipcMainHandle("getNetworkConfig", async () => {
        const config = loadNetworkConfig();
        return config;
      });

      ipcMainHandle("detectNetworkInterfaces", async () => {
        const config = loadNetworkConfig();
        const options = detectNetworkInterfaces(
          config.networkBinding.options,
          config.networkBinding.filters,
        );

        return options;
      });

      ipcMainHandle("getNetworkBindingOptions", async () => {
        const config = loadNetworkConfig();
        const options = detectNetworkInterfaces(
          config.networkBinding.options,
          config.networkBinding.filters,
        );

        return options;
      });

      const bridgeApiRequest = createBridgeApiRequest(() =>
        bridgeProcessManager.getConfig(),
      );

      // Wake and unlock reopen no camera: the meeting helper only pauses its
      // camera stall watch for a moment, so a camera the system resumes is
      // left alone and one that stays dead is reopened by the watch.
      const notifyMeetingWake = (reason: string): void => {
        void bridgeApiRequest("/meeting/camera/wake", {
          method: "POST",
        }).catch((error: unknown) => {
          logAppWarn(
            `[Meeting] Camera wake notice after ${reason} failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
      };
      powerMonitor.on("resume", () => {
        notifyMeetingWake("resume");
      });
      powerMonitor.on("unlock-screen", () => {
        notifyMeetingWake("unlock-screen");
      });

      // Engine IPC handlers

      ipcMainHandle(
        "engineConnect",
        async (
          _event,
          type?: "atem" | "vmix",
          ip?: string,
          port?: number,
        ) => {
          try {
            const validation = validateEngineConnectInput(type, ip, port);
            if (!validation.success) {
              return validation;
            }

            const result = (await bridgeApiRequest("/engine/connect", {
              method: "POST",
              body: JSON.stringify(validation.body),
            })) as { state?: unknown };

            return {
              success: true,
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              state: result.state as any,
            };
          } catch (error) {
            return {
              success: false,
              error: error instanceof Error ? error.message : "Unknown error",
            };
          }
        },
      );

      ipcMainHandle("engineDisconnect", async () => {
        try {
          const result = (await bridgeApiRequest("/engine/disconnect", {
            method: "POST",
          })) as { state?: unknown };

          return {
            success: true,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            state: result.state as any,
          };
        } catch (error) {
          return {
            success: false,
            error: error instanceof Error ? error.message : "Unknown error",
          };
        }
      });

      ipcMainHandle("engineGetStatus", async () => {
        try {
          const result = (await bridgeApiRequest("/engine/status")) as {
            state?: unknown;
          };
          return {
            success: true,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            state: result.state as any,
          };
        } catch (error) {
          return {
            success: false,
            error: error instanceof Error ? error.message : "Unknown error",
            state: {
              status: "error" as const,
              macros: [],
              error: error instanceof Error ? error.message : "Unknown error",
            },
          };
        }
      });

      ipcMainHandle("engineGetMacros", async () => {
        try {
          const result = (await bridgeApiRequest("/engine/macros")) as {
            success?: boolean;
            macros?: unknown[];
            error?: string;
            message?: string;
          };

          // Check if response indicates failure
          if (result.success === false) {
            return {
              success: false,
              error: result.error || result.message || "Failed to get macros",
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              macros: (result.macros || []) as any,
            };
          }

          return {
            success: true,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            macros: (result.macros || []) as any,
          };
        } catch (error) {
          return {
            success: false,
            error: error instanceof Error ? error.message : "Unknown error",
            macros: [],
          };
        }
      });

      ipcMainHandle("engineRunMacro", async (event, macroId: number) => {
        try {
          const result = (await bridgeApiRequest(
            `/engine/macros/${macroId}/run`,
            {
              method: "POST",
            },
          )) as {
            success?: boolean;
            state?: unknown;
            error?: string;
            message?: string;
          };

          // Check if response indicates failure
          if (result.success === false) {
            return {
              success: false,
              error: result.error || result.message || "Failed to run macro",
            };
          }

          return {
            success: true,
            macroId,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            state: result.state as any,
          };
        } catch (error) {
          return {
            success: false,
            error: error instanceof Error ? error.message : "Unknown error",
          };
        }
      });

      ipcMainHandle("engineStopMacro", async (event, macroId: number) => {
        try {
          const result = (await bridgeApiRequest(
            `/engine/macros/${macroId}/stop`,
            {
              method: "POST",
            },
          )) as {
            success?: boolean;
            state?: unknown;
            error?: string;
            message?: string;
          };

          // Check if response indicates failure
          if (result.success === false) {
            return {
              success: false,
              error: result.error || result.message || "Failed to stop macro",
            };
          }

          return {
            success: true,
            macroId,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            state: result.state as any,
          };
        } catch (error) {
          return {
            success: false,
            error: error instanceof Error ? error.message : "Unknown error",
          };
        }
      });

      // Bridge outputs IPC handler
      ipcMainHandle("bridgeGetOutputs", async () => {
        const config = bridgeProcessManager.getConfig();

        // If bridge is running, try to get outputs from bridge (for updates)
        if (config) {
          const bridgeOutputs = await fetchBridgeOutputs(config);
          if (bridgeOutputs) {
            return bridgeOutputs;
          }
          logAppError(
            "bridgeGetOutputs failed: bridge running but outputs null",
          );
        }

        // Bridge is Single Source of Truth - no fallback detection in Main Process
        return {
          output1: [],
          output2: [],
        };
      });

      ipcMainHandle(
        "bridgeGetLogs",
        async (_event, options?: { lines?: number; filter?: string }) => {
          const config = bridgeProcessManager.getConfig();
          const response = await fetchBridgeLogs(config, options);
          if (response.error) {
            logAppError(`bridgeGetLogs failed: ${response.error}`);
          }
          return response;
        },
      );

      ipcMainHandle(
        "appGetLogs",
        async (_event, options?: { lines?: number; filter?: string }) => {
          const response = await readAppLogs(options);
          if (response.error) {
            logAppError(`appGetLogs failed: ${response.error}`);
          }
          return response;
        },
      );

      ipcMainHandle("appGetVersion", async () => app.getVersion());
      ipcMainHandle("updaterGetStatus", async () => appUpdaterService.getStatus());
      ipcMainHandle("updaterCheckForUpdates", async () =>
        appUpdaterService.checkForUpdates(),
      );
      ipcMainHandle("updaterDownloadUpdate", async () =>
        appUpdaterService.downloadUpdate(),
      );
      ipcMainHandle("updaterQuitAndInstall", async () =>
        appUpdaterService.quitAndInstall(),
      );

      ipcMainHandle("bridgeClearLogs", async () => {
        const config = bridgeProcessManager.getConfig();
        const response = await clearBridgeLogs(config);
        if (response.error) {
          logAppError(`bridgeClearLogs failed: ${response.error}`);
        }
        return response;
      });

      ipcMainHandle("appClearLogs", async () => {
        const response = await clearAppLogs();
        if (response.error) {
          logAppError(`appClearLogs failed: ${response.error}`);
        }
        return response;
      });

      // Open external URL handler
      ipcMainHandle("openExternal", async (event, url: string) => {
        await openExternalUrl(url);
      });

      // Every handler is registered: start the bridge service by itself
      // with the operator's last start config. Nothing happens before the
      // operator started it once, or while terms or name are missing.
      void controller
        .startOnLaunch()
        .then((result) => {
          if (!result) {
            logAppInfo(
              "[BridgeService] Not started at launch: no earlier start, or setup incomplete",
            );
          } else if (result.success) {
            logAppInfo("[BridgeService] Started at launch");
          } else {
            logAppWarn(
              `[BridgeService] Start at launch failed: ${result.error ?? "unknown error"}; retrying`,
            );
          }
        })
        .catch((error: unknown) => {
          logAppWarn(
            `[BridgeService] Start at launch failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });

      // Closing the window is not quitting: a running service stays.
      const window = mainWindow;
      window.on("close", (event) => {
        if (appShutdownCompleted) {
          return;
        }
        event?.preventDefault();
        if (!appShutdownStarted && isBridgeServiceActive()) {
          keepServiceWithoutWindow(window);
          return;
        }
        void shutdownAndExit();
      });

      // Logging out or switching the machine off must not wait for an answer.
      powerMonitor.on("shutdown", () => {
        systemIsShuttingDown = true;
        if (quitConfirmationOpen) {
          void shutdownAndExit();
        }
      });

      // Cleanup on app quit
      app.on("before-quit", (event) => {
        if (appShutdownCompleted) {
          return;
        }
        event?.preventDefault();
        void quitAfterConfirmation();
      });
    });
  }
}
