import type { Readable } from "node:stream";

type ShutdownHandlerT = (reason: string) => Promise<void> | void;

/** The line the desktop app writes to the bridge's stdin to end it in order. */
export const STDIN_SHUTDOWN_COMMAND = "shutdown";
/** A line longer than this is no command; whatever is pending is dropped. */
const MAX_STDIN_LINE_LENGTH = 256;

let handler: ShutdownHandlerT | null = null;
let running: Promise<void> | null = null;

/** Registers the ordered shutdown; the server does this once it is listening. */
export function setShutdownHandler(next: ShutdownHandlerT): void {
  handler = next;
  running = null;
}

/**
 * Starts the ordered shutdown of the bridge. All triggers come through here
 * (a signal, the desktop app's request, a fatal error, a dead desktop app), so
 * it runs once. It does not send the process a signal: on Windows that ends
 * the process at once, with a recording still open.
 *
 * @returns The running shutdown, or null when none is registered yet: nothing
 * was started that needs one, and the caller may exit.
 */
export function requestShutdown(reason: string): Promise<void> | null {
  if (!handler) {
    return null;
  }
  running ??= Promise.resolve(handler(reason));
  return running;
}

/**
 * Listens for the desktop app's shutdown line on stdin. Other input is
 * ignored, and a closed pipe is no request: a dead desktop app is noticed by
 * the watchdog in index.ts.
 */
export function listenForStdinShutdown(
  stdin: Readable & { unref?: () => unknown },
  onShutdown: () => void,
): void {
  let pending = "";
  stdin.setEncoding("utf8");
  stdin.on("error", () => undefined);
  stdin.on("data", (chunk: string) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop() ?? "";
    if (pending.length > MAX_STDIN_LINE_LENGTH) {
      pending = "";
    }
    if (lines.some((line) => line.trim() === STDIN_SHUTDOWN_COMMAND)) {
      onShutdown();
    }
  });
  // The listener alone must not keep the process alive.
  stdin.unref?.();
}
