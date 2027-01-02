import { listProcesses, parseProcessList } from "./process-list.js";

describe("process list", () => {
  it("parses pid, parent and the full command line", () => {
    expect(parseProcessList("    1     0 /sbin/launchd\n  502   501 /A B/helper --run x\n\n")).toEqual([
      { pid: 1, ppid: 0, command: "/sbin/launchd" },
      { pid: 502, ppid: 501, command: "/A B/helper --run x" },
    ]);
  });

  (process.platform === "win32" ? it.skip : it)("finds this process", async () => {
    expect((await listProcesses()).map(({ pid }) => pid)).toContain(process.pid);
  });
});
