/** Fatal errors logged per process; whatever follows is a failing log or a loop. */
const MAX_LOGGED_FATAL_ERRORS = 20;

type OutputStreamT = {
  on: (event: "error", listener: (error: Error) => void) => unknown;
};

/**
 * Keep the bridge alive when the reader of its output is gone.
 *
 * stdout and stderr are pipes to the desktop app. When the app dies, the next
 * write raises `EPIPE`; without a listener Node turns that into an
 * `uncaughtException`, whose handler logs, which writes to the same pipe. The
 * log file keeps every line, so nothing is lost here.
 */
export function ignoreOutputPipeErrors(
  streams: readonly OutputStreamT[] = [process.stdout, process.stderr],
): void {
  for (const stream of streams) {
    stream.on("error", () => undefined);
  }
}

/**
 * Build the last-resort handler for `uncaughtException` and
 * `unhandledRejection`: logs, and starts the shutdown on the first error. The
 * number of log lines is capped, because logging itself can be what fails (a
 * full disk, a closed pipe) and every failure would call the handler again.
 *
 * @returns The handler for both process events.
 */
export function createFatalErrorHandler(deps: {
  log: (message: string, error?: unknown) => void;
  startShutdown: () => void;
}): (kind: string, error: unknown) => void {
  let seen = 0;
  return (kind, error) => {
    seen += 1;
    if (seen <= MAX_LOGGED_FATAL_ERRORS) {
      deps.log(`[Bridge] ${kind}:`, error);
    }
    if (seen === MAX_LOGGED_FATAL_ERRORS) {
      deps.log("[Bridge] Further fatal errors are not logged");
    }
    if (seen === 1) {
      deps.startShutdown();
    }
  };
}
