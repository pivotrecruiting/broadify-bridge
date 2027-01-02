import { mkdir, readdir, rename, stat, unlink } from "node:fs/promises";
import { renameSync } from "node:fs";
import path from "node:path";
import pino from "pino";

const MAX_LOG_BYTES = 5 * 1024 * 1024;

/** Size at which a running bridge starts a new file. */
const MAX_LOG_BYTES_PER_RUN = 20 * 1024 * 1024;

/** Size of all rotated files of one log name together. */
const MAX_ROTATED_BYTES = 100 * 1024 * 1024;

/** Rotated files kept per log name; older ones are deleted (WP-2.7). */
const MAX_ROTATED_LOGS = 5;

/**
 * Delete rotated log files beyond the retention limits (number and total
 * size), oldest first. Rotated files are named `<base>-<timestamp>.log`, so a
 * lexicographic sort orders them by age.
 */
export async function pruneRotatedLogs(
  logDir: string,
  base = "bridge"
): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(logDir);
  } catch {
    return;
  }
  const rotated = entries
    .filter((name) => name.startsWith(`${base}-`) && name.endsWith(".log"))
    .sort()
    .reverse();
  let totalBytes = 0;
  for (const [index, name] of rotated.entries()) {
    try {
      totalBytes += (await stat(path.join(logDir, name))).size;
      if (index < MAX_ROTATED_LOGS && totalBytes <= MAX_ROTATED_BYTES) {
        continue;
      }
      await unlink(path.join(logDir, name));
    } catch {
      // Best effort: a locked/vanished file must not block startup.
    }
  }
}

/**
 * Ensure a bridge log file exists, rotate if it exceeds the size limit, and
 * prune old rotated files.
 *
 * A file that grows while the bridge runs is rotated by
 * `createBridgeLogStream`, which also reopens it.
 *
 * @param userDataDir Bridge user data directory.
 * @returns Absolute path to the active log file.
 */
export async function ensureBridgeLogFile(
  userDataDir: string
): Promise<string> {
  const logDir = path.join(userDataDir, "logs");
  await mkdir(logDir, { recursive: true });

  const logPath = path.join(logDir, "bridge.log");

  try {
    const info = await stat(logPath);
    if (info.size > MAX_LOG_BYTES) {
      const rotated = path.join(logDir, `bridge-${Date.now()}.log`);
      await rename(logPath, rotated);
    }
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) {
      if ((error as { code?: string }).code === "ENOENT") {
        await pruneRotatedLogs(logDir);
        return logPath;
      }
    }
    throw error;
  }

  await pruneRotatedLogs(logDir);
  return logPath;
}

/**
 * Log stream into `logPath` that starts a new file after
 * `MAX_LOG_BYTES_PER_RUN`, so that no fault can fill the disk with one file.
 * The path stays the same: readers of the log keep working.
 */
export function createBridgeLogStream(
  logPath: string,
  maxBytes = MAX_LOG_BYTES_PER_RUN,
): { write: (line: string) => void } {
  const destination = pino.destination({ dest: logPath, sync: false });
  let writtenBytes = 0;
  return {
    write: (line) => {
      destination.write(line);
      writtenBytes += Buffer.byteLength(line);
      if (writtenBytes < maxBytes) {
        return;
      }
      const { dir, name } = path.parse(logPath);
      try {
        renameSync(logPath, path.join(dir, `${name}-${Date.now()}.log`));
        // Lines still in flight end up in one of the two files, in order.
        destination.reopen();
      } catch {
        // Not open yet or locked: keep writing and try again a bit later.
        writtenBytes = Math.floor(maxBytes * 0.9);
        return;
      }
      writtenBytes = 0;
      void pruneRotatedLogs(dir, name);
    },
  };
}
