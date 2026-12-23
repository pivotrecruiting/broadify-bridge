import { promises as fs } from "node:fs";
import path from "node:path";

import { getBridgeContext } from "../bridge-context.js";
import { atomicWriteJson, ensureDir } from "../graphics/file-utils.js";
import { CompanionPersistedSchema, type CompanionConfigT, type CompanionPersistedT } from "./companion-schemas.js";

const CONNECTION_DIR = "companion";
const CONNECTION_FILE = "companion-connection.json";

/** Whether two configs point at the same Companion. */
export function isSameCompanionTarget(a: CompanionConfigT, b: CompanionConfigT): boolean {
  return a.host === b.host && a.http_port === b.http_port && a.satellite_port === b.satellite_port;
}

export function toCompanionConfig(persisted: CompanionPersistedT): CompanionConfigT {
  return { host: persisted.host, http_port: persisted.http_port, satellite_port: persisted.satellite_port };
}

/**
 * The Companion this bridge talks to (`<userData>/companion/companion-connection.json`).
 *
 * The target belongs to the operator: it stays until they set up another one.
 * `desired: false` is their disconnect: the target stays, but the bridge does
 * not connect it at its start until they connect again. `worked` says a
 * session with this target came up once.
 */
export class CompanionConnectionStore {
  private filePath: string | null = null;

  constructor(private readonly resolveDir: () => string = () => getBridgeContext().userDataDir) {}

  private async resolveFilePath(): Promise<string> {
    if (this.filePath) {
      return this.filePath;
    }
    const dir = path.join(this.resolveDir(), CONNECTION_DIR);
    await ensureDir(dir);
    this.filePath = path.join(dir, CONNECTION_FILE);
    return this.filePath;
  }

  /** The persisted target with its flags, or null when absent or invalid. */
  async read(): Promise<CompanionPersistedT | null> {
    try {
      const raw: unknown = JSON.parse(await fs.readFile(await this.resolveFilePath(), "utf-8"));
      const parsed = CompanionPersistedSchema.safeParse(raw);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  async write(persisted: CompanionPersistedT): Promise<void> {
    try {
      await atomicWriteJson(await this.resolveFilePath(), persisted);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      getBridgeContext().logger.warn(`[Companion] Failed to persist the connection: ${message}`);
    }
  }
}
