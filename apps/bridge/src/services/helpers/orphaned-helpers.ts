import { listProcesses, type ListedProcessT } from "./process-list.js";

type SweepDepsT = {
  platform: NodeJS.Platform;
  listProcesses: () => Promise<ListedProcessT[]>;
  kill: (pid: number) => void;
};

const defaultDeps: SweepDepsT = {
  platform: process.platform,
  listProcesses,
  kill: (pid) => process.kill(pid, "SIGKILL"),
};

/**
 * Pids of helpers started from `helperPaths` whose bridge is gone (re-parented
 * to launchd). A helper of a running bridge, or of another installed app
 * (stable next to RC), is never listed.
 */
export function selectOrphanedHelperPids(
  processes: readonly ListedProcessT[],
  helperPaths: readonly string[],
): number[] {
  return processes
    .filter(
      ({ ppid, command }) =>
        ppid === 1 &&
        helperPaths.some(
          (path) => path && (command === path || command.startsWith(`${path} `)),
        ),
    )
    .map(({ pid }) => pid);
}

/**
 * End helpers a crashed bridge left behind: they keep the device (USB switcher,
 * capture card) open. SIGKILL, because one that outlived its bridge may hang
 * in the vendor SDK and ignore a polite request. macOS only. Never throws.
 *
 * @returns Pids that were ended.
 */
export async function endOrphanedHelpers(
  helperPaths: readonly string[],
  deps: SweepDepsT = defaultDeps,
): Promise<number[]> {
  if (deps.platform !== "darwin") {
    return [];
  }
  let pids: number[];
  try {
    pids = selectOrphanedHelperPids(await deps.listProcesses(), helperPaths);
  } catch {
    return [];
  }
  return pids.filter((pid) => {
    try {
      deps.kill(pid);
      return true;
    } catch {
      return false;
    }
  });
}
