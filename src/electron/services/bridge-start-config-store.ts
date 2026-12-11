import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

const START_CONFIG_FILE = "bridge-start-config.json";

const BridgeStartConfigSchema = z
  .object({
    host: z.string().min(1).max(255),
    port: z.number().int().min(1).max(65535),
    networkBindingId: z.string().min(1).max(128).optional(),
  })
  .strict();

/** What the operator started the bridge service with: where it listens. */
export type BridgeStartConfigT = z.infer<typeof BridgeStartConfigSchema>;

/**
 * Remembers how the operator last started the bridge service
 * (`<userData>/bridge-start-config.json`), so the app can start it by itself
 * on the next launch and after a crash.
 */
export class BridgeStartConfigStore {
  constructor(private readonly resolveUserDataDir: () => string) {}

  private filePath(): string {
    return path.join(this.resolveUserDataDir(), START_CONFIG_FILE);
  }

  /** @returns The saved start config, or null when absent or invalid. */
  load(): BridgeStartConfigT | null {
    try {
      const parsed = BridgeStartConfigSchema.safeParse(
        JSON.parse(fs.readFileSync(this.filePath(), "utf-8"))
      );
      return parsed.success ? parsed.data : null;
    } catch {
      // Absent before the first start.
      return null;
    }
  }

  /** Save the start config; a failure is the caller's to log. */
  save(config: BridgeStartConfigT): void {
    const parsed = BridgeStartConfigSchema.parse({
      host: config.host,
      port: config.port,
      networkBindingId: config.networkBindingId,
    });
    const filePath = this.filePath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(parsed, null, 2), "utf-8");
    fs.renameSync(tempPath, filePath);
  }
}
