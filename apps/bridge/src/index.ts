import dotenv from "dotenv";
import { existsSync } from "node:fs";
import path from "node:path";
import { loadDefaultConfig } from "./default-config-loader.js";
import {
  createFatalErrorHandler,
  ignoreOutputPipeErrors,
} from "./services/shared/fatal-error-guard.js";
import {
  listenForStdinShutdown,
  requestShutdown,
} from "./services/shared/shutdown-request.js";

ignoreOutputPipeErrors();

loadDefaultConfig();

const loadDotenv = () => {
  if (process.env.NODE_ENV === "production") {
    return;
  }
  let currentDir = process.cwd();
  for (let i = 0; i < 5; i++) {
    const envPath = path.join(currentDir, ".env");
    if (existsSync(envPath)) {
      dotenv.config({ path: envPath });
      break;
    }
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      break;
    }
    currentDir = parentDir;
  }
};

loadDotenv();

/**
 * Starts the ordered shutdown (server.ts), so helpers (camera, recorder!) are
 * stopped, and exits when it hangs. The budget must cover MP4 finalization
 * (~20s). Before the server runs there is nothing to stop: exit at once.
 */
const shutdownOrExit = (reason: string, exitCode: number): void => {
  if (!requestShutdown(reason)) {
    process.exit(exitCode);
  }
  setTimeout(() => {
    process.exit(exitCode);
  }, 30_000).unref();
};

// The desktop app's stop request on Windows, where no signal can be caught.
if (process.env.BRIDGE_STDIN_CONTROL === "1") {
  listenForStdinShutdown(process.stdin, () =>
    shutdownOrExit("desktop app", 0),
  );
}

// Last-resort handlers: without these, a single unhandled rejection kills the
// bridge with no log line and no helper cleanup (Node >= 15 hard-exits). Log,
// then shut down in order.
const handleFatalError = createFatalErrorHandler({
  // Looked up per call: server.ts redirects console into the log file.
  log: (...args) => console.error(...args),
  startShutdown: () => shutdownOrExit("fatal error", 1),
});
process.on("uncaughtException", (error) => {
  handleFatalError("uncaughtException", error);
});
process.on("unhandledRejection", (reason) => {
  handleFatalError("unhandledRejection", reason);
});

// Orphan watchdog: the desktop app passes its PID via env (a ppid comparison
// is unreliable - the bridge is spawned detached and re-parented). When the
// desktop app is gone, exit instead of living on as an orphan that keeps the
// port bound and helper processes (camera!) alive.
const bridgeParentPid = Number.parseInt(process.env.BRIDGE_PARENT_PID ?? "", 10);
if (Number.isFinite(bridgeParentPid) && bridgeParentPid > 0) {
  let parentDeathHandled = false;
  setInterval(() => {
    try {
      process.kill(bridgeParentPid, 0);
    } catch {
      if (parentDeathHandled) {
        return;
      }
      parentDeathHandled = true;
      shutdownOrExit("desktop app is gone", 0);
    }
  }, 2000).unref();
}

/**
 * Bridge entry point
 * Parses CLI arguments, validates configuration, and starts the server
 */
async function main() {
  const { parseConfig } = await import("./config.js");
  const { createServer, startServer } = await import("./server.js");
  // Parse CLI arguments (skip first two: node executable and script path)
  const args = process.argv.slice(2);
  const config = parseConfig(args);

  // Create and start server
  const server = await createServer(config);
  await startServer(server, config);
}

// Start the bridge
main().catch((error) => {
  console.error("Failed to start bridge:", error);
  process.exit(1);
});
