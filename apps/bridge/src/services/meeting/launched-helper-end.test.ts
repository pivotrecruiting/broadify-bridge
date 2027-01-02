import type { ListedProcessT } from "../helpers/process-list.js";
import { endLaunchedMeetingHelper } from "./launched-helper-end.js";

const IDENTITY = { bridgePid: 100, previewPort: 5001 };
const APP = "/Applications/B.app/Contents/Resources/native/meeting-helper/H.app";
const ARGS = (bridgePid: number, port: number) =>
  ` --run --parent-pid ${bridgePid} --preview-port ${port} --control-socket /tmp/x`;
const helper = (pid: number, bridgePid = 100, port = 5001): ListedProcessT => ({
  pid,
  ppid: 1,
  command: `${APP}/Contents/MacOS/BroadifyMeetingHelper${ARGS(bridgePid, port)}`,
});

/** `processes(ms)` is the process list after that much (fake) time. */
const createDeps = (processes: (ms: number) => ListedProcessT[], endsOnTerm = true) => {
  let now = 0;
  const ended = new Set<number>();
  const signals: Array<[number, string, number]> = [];
  return {
    signals,
    elapsed: () => now,
    listProcesses: async () => processes(now).filter(({ pid }) => !ended.has(pid)),
    kill: (pid: number, name: NodeJS.Signals) => {
      signals.push([pid, name, now]);
      if (endsOnTerm || name === "SIGKILL") {
        ended.add(pid);
      }
    },
    sleep: async (ms: number) => {
      now += ms;
    },
  };
};

describe("endLaunchedMeetingHelper", () => {
  it("ends a helper that only appears after the stop", async () => {
    const deps = createDeps((ms) => (ms >= 1000 ? [helper(7)] : []));
    await expect(endLaunchedMeetingHelper(IDENTITY, false, deps)).resolves.toBe(true);
    expect(deps.signals).toEqual([[7, "SIGTERM", 1000]]);
  });

  it("leaves `open`, another start and another bridge alone, and gives up", async () => {
    const deps = createDeps(() => [
      { pid: 1, ppid: 100, command: `/usr/bin/open -W -n ${APP} --args${ARGS(100, 5001)}` },
      helper(2, 100, 5002),
      helper(3, 1001, 5001),
    ]);
    await expect(endLaunchedMeetingHelper(IDENTITY, false, deps)).resolves.toBe(false);
    expect(deps.signals).toEqual([]);
    expect(deps.elapsed()).toBeLessThanOrEqual(11_000);
  });

  it("gives a connected helper its time, and a recording time to be finalized", async () => {
    const quick = createDeps((ms) => (ms < 2000 ? [helper(7)] : []));
    await expect(endLaunchedMeetingHelper(IDENTITY, true, quick)).resolves.toBe(false);
    expect(quick.signals).toEqual([]);

    const hung = createDeps(() => [helper(7)], false);
    await endLaunchedMeetingHelper(IDENTITY, true, hung);
    expect(hung.signals).toEqual([
      [7, "SIGTERM", 3000],
      [7, "SIGKILL", 28_000],
    ]);
  });
});
