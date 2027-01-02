import { execFileSync } from "node:child_process";

type BridgeChildProcessLikeT = {
  pid?: number;
  stdin?: { writable: boolean; write: (text: string) => unknown } | null;
  kill: (signal: NodeJS.Signals) => void;
  once: (event: "exit", listener: () => void) => void;
};

/**
 * Sends a signal to the child's whole process group (POSIX) so grandchildren
 * (graphics renderers, meeting helper, soffice) die with it; falls back to
 * the single PID when no group exists or on Windows.
 */
function signalProcessTree(
  processRef: BridgeChildProcessLikeT,
  signal: NodeJS.Signals,
): void {
  if (process.platform !== "win32" && typeof processRef.pid === "number") {
    try {
      process.kill(-processRef.pid, signal);
      return;
    } catch {
      // Group already gone or not a group leader; fall through.
    }
  }
  if (
    process.platform === "win32" &&
    typeof processRef.pid === "number" &&
    signal === "SIGKILL"
  ) {
    // Windows has no process groups: sweep the whole tree so grandchildren
    // (meeting/display helpers, renderers) release the file locks the
    // update installer needs to overwrite resources.
    try {
      execFileSync("taskkill", ["/pid", String(processRef.pid), "/T", "/F"], {
        stdio: "ignore",
      });
      return;
    } catch {
      // taskkill unavailable or tree already gone; fall through.
    }
  }
  try {
    processRef.kill(signal);
  } catch {
    // Process already exited.
  }
}

/**
 * Asks the bridge to end in order. Windows has no signals: `kill("SIGTERM")`
 * ends the process at once, so the request goes over the bridge's stdin
 * (apps/bridge/src/services/shared/shutdown-request.ts). Without that pipe
 * nothing can be asked, and the whole tree is ended.
 */
function requestStop(processRef: BridgeChildProcessLikeT): void {
  if (process.platform !== "win32") {
    signalProcessTree(processRef, "SIGTERM");
    return;
  }
  if (processRef.stdin?.writable) {
    try {
      processRef.stdin.write("shutdown\n");
      return;
    } catch {
      // The pipe broke; fall through.
    }
  }
  signalProcessTree(processRef, "SIGKILL");
}

/**
 * Stop a child process (and its process group) gracefully and force-kill on
 * timeout. Never rejects: on timeout the tree receives SIGKILL and shutdown
 * continues — a hanging bridge must not block quitting the app.
 */
export async function stopChildProcessGracefully(
  processRef: BridgeChildProcessLikeT,
  timeoutMs: number = 5000,
): Promise<void> {
  await new Promise<void>((resolve) => {
    const timeout = setTimeout(() => {
      signalProcessTree(processRef, "SIGKILL");
      resolve();
    }, timeoutMs);

    processRef.once("exit", () => {
      clearTimeout(timeout);
      resolve();
    });

    requestStop(processRef);
  });
}
