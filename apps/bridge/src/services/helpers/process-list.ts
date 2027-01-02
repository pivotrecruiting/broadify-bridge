import { execFile } from "node:child_process";
import { promisify } from "node:util";

const PS_TIMEOUT_MS = 5_000;
const PS_MAX_BUFFER_BYTES = 8 * 1024 * 1024;

export type ListedProcessT = { pid: number; ppid: number; command: string };

/** All processes with their full command line (macOS and Linux). */
export async function listProcesses(): Promise<ListedProcessT[]> {
  const { stdout } = await promisify(execFile)(
    "/bin/ps",
    ["-axww", "-o", "pid=,ppid=,command="],
    { timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER_BYTES },
  );
  return parseProcessList(stdout);
}

export function parseProcessList(output: string): ListedProcessT[] {
  const processes: ListedProcessT[] = [];
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (match) {
      processes.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] });
    }
  }
  return processes;
}
