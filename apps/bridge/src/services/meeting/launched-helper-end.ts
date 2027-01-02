import { listProcesses, type ListedProcessT } from "../helpers/process-list.js";

/** LaunchServices may start the app this long after its `open` was killed. */
const LATE_LAUNCH_WINDOW_MS = 10_000;
/** A connected helper was asked to shut down: its time to do so. */
const SHUTDOWN_GRACE_MS = 3_000;
/** Above the time the helper needs to finalize a recording (~20 s). */
const FORCE_KILL_DELAY_MS = 25_000;
const POLL_INTERVAL_MS = 500;

type EndDepsT = {
  listProcesses: () => Promise<ListedProcessT[]>;
  kill: (pid: number, signal: NodeJS.Signals) => void;
  sleep: (ms: number) => Promise<void>;
};

const defaultDeps: EndDepsT = {
  listProcesses,
  kill: (pid, signal) => process.kill(pid, signal),
  // Never keeps the bridge from exiting: the helper watches its parent itself.
  sleep: (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms).unref();
    }),
};

/**
 * End the meeting helper that `/usr/bin/open` launched. Killing `open` does not
 * reach the app, and an app whose `open` was killed during the launch starts
 * anyway; it would keep the camera and the VCam port of a stopped engine.
 *
 * @param identity Bridge pid and preview port: unique per start attempt, so a
 *   helper of a newer start is never hit.
 * @param wasConnected Whether the helper had answered (and got a shutdown).
 * @returns True when a helper had to be ended.
 */
export async function endLaunchedMeetingHelper(
  identity: { bridgePid: number; previewPort: number },
  wasConnected: boolean,
  deps: EndDepsT = defaultDeps,
): Promise<boolean> {
  const marker = ` --run --parent-pid ${identity.bridgePid} --preview-port ${identity.previewPort} `;
  const find = async (): Promise<number | null> => {
    const processes = await deps.listProcesses().catch(() => []);
    return (
      processes.find(
        ({ command }) => command.includes(marker) && !command.startsWith("/usr/bin/open "),
      )?.pid ?? null
    );
  };
  const signal = (pid: number, name: NodeJS.Signals) => {
    try {
      deps.kill(pid, name);
    } catch {
      // Already gone.
    }
  };

  let pid: number | null = null;
  if (wasConnected) {
    await deps.sleep(SHUTDOWN_GRACE_MS);
    pid = await find();
  } else {
    for (let waited = 0; pid === null && waited <= LATE_LAUNCH_WINDOW_MS; waited += POLL_INTERVAL_MS) {
      pid = await find();
      if (pid === null) {
        await deps.sleep(POLL_INTERVAL_MS);
      }
    }
  }
  if (pid === null) {
    return false;
  }
  signal(pid, "SIGTERM");
  await deps.sleep(FORCE_KILL_DELAY_MS);
  if ((await find()) === pid) {
    signal(pid, "SIGKILL");
  }
  return true;
}
