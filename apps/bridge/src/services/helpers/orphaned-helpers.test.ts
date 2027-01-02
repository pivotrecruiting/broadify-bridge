import { endOrphanedHelpers, selectOrphanedHelperPids } from "./orphaned-helpers.js";
import { parseProcessList } from "./process-list.js";

const RC = "/Applications/Broadify Bridge RC.app/Contents/Resources/native";
const STABLE = "/Applications/Broadify Bridge.app/Contents/Resources/native";
const DECKLINK = `${RC}/decklink-helper/decklink-helper`;
const ATEM = `${RC}/atem-usb-helper/atem-usb-helper`;

const PROCESS_LIST = parseProcessList([
  `  501     1 ${DECKLINK} --watch`,
  `  502     1 ${ATEM} --run`,
  // Child of a running bridge.
  `  503   900 ${DECKLINK} --watch`,
  // Left behind by another installed app: its own bridge ends it.
  `  504     1 ${STABLE}/decklink-helper/decklink-helper --watch`,
  // Same start of the path, another program.
  `  505     1 ${DECKLINK}-old --watch`,
  `  506     1 /usr/bin/tail -f ${DECKLINK}`,
  "",
].join("\n"));

describe("orphaned helpers", () => {
  it("selects only this installation's helpers whose bridge is gone", () => {
    expect(selectOrphanedHelperPids(PROCESS_LIST, [DECKLINK, ATEM])).toEqual([501, 502]);
    expect(selectOrphanedHelperPids(PROCESS_LIST, [""])).toEqual([]);
  });

  it("ends them and survives one that is already gone", async () => {
    const kill = jest.fn((pid: number) => {
      if (pid === 501) {
        throw new Error("ESRCH");
      }
    });
    const listProcesses = async () => PROCESS_LIST;

    await expect(
      endOrphanedHelpers([DECKLINK, ATEM], { platform: "darwin", listProcesses, kill }),
    ).resolves.toEqual([502]);
    expect(kill).toHaveBeenCalledTimes(2);
  });

  it("does nothing on other platforms or when the processes cannot be read", async () => {
    const kill = jest.fn();
    const listProcesses = jest.fn().mockRejectedValue(new Error("no ps"));

    await expect(
      endOrphanedHelpers([DECKLINK], { platform: "win32", listProcesses, kill }),
    ).resolves.toEqual([]);
    expect(listProcesses).not.toHaveBeenCalled();
    await expect(
      endOrphanedHelpers([DECKLINK], { platform: "darwin", listProcesses, kill }),
    ).resolves.toEqual([]);
    expect(kill).not.toHaveBeenCalled();
  });
});
