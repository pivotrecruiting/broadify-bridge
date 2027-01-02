import { promises as fs } from "node:fs";
import path from "node:path";
import { getBridgeContext } from "../bridge-context.js";
import type { GraphicsAssetT } from "./graphics-schemas.js";
import { atomicWriteJson, ensureDir } from "./file-utils.js";

const ASSETS_DIR_NAME = "graphics-assets";
const ASSET_MANIFEST_FILE = "assets.json";
const MAX_ASSET_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024;

export type AssetRecordT = {
  assetId: string;
  name: string;
  mime: string;
  size: number;
  filePath: string;
  createdAt: string;
  /** Last time a graphic used it; missing in manifests of earlier versions. */
  lastUsedAt?: string;
};

/** Assets that layers on air refer to. */
export type AssetUsageT = () => Iterable<string>;

function getExtensionFromMime(mime: string): string {
  const normalized = mime.toLowerCase();
  if (normalized === "image/png") return ".png";
  if (normalized === "image/jpeg") return ".jpg";
  if (normalized === "image/jpg") return ".jpg";
  if (normalized === "image/svg+xml") return ".svg";
  if (normalized === "image/webp") return ".webp";
  if (normalized === "image/gif") return ".gif";
  return ".bin";
}

function decodeBase64(data: string): Buffer {
  const base64Index = data.indexOf("base64,");
  const raw = base64Index >= 0 ? data.slice(base64Index + 7) : data;
  return Buffer.from(raw, "base64");
}

/**
 * Disk-backed asset registry for graphics bundles.
 */
export class AssetRegistry {
  private assets = new Map<string, AssetRecordT>();
  private assetsDir: string | null = null;
  private manifestPath: string | null = null;
  private totalBytes = 0;
  private readonly usages = new Set<AssetUsageT>();

  /**
   * Initialize registry and load manifest from disk.
   *
   * @returns Promise resolved when manifest is loaded.
   */
  async initialize(): Promise<void> {
    const { userDataDir } = getBridgeContext();
    this.assetsDir = path.join(userDataDir, ASSETS_DIR_NAME);
    await ensureDir(this.assetsDir);
    this.manifestPath = path.join(this.assetsDir, ASSET_MANIFEST_FILE);

    await this.loadManifest();
  }

  /**
   * Tell the registry which assets must stay, whatever their age.
   *
   * @param usage Called whenever space is needed.
   */
  registerUsage(usage: AssetUsageT): void {
    this.usages.add(usage);
  }

  /**
   * Store or update an asset. Makes room by removing the assets that were not
   * used for the longest time.
   *
   * @param asset Asset payload (may include base64 data).
   * @param keep Further assets the same graphic needs.
   * @returns Persisted asset record with file path and metadata.
   */
  async storeAsset(
    asset: GraphicsAssetT,
    keep: Iterable<string> = [],
  ): Promise<AssetRecordT> {
    if (!this.assetsDir || !this.manifestPath) {
      await this.initialize();
    }

    const existing = this.assets.get(asset.assetId);
    if (!asset.data) {
      if (!existing) {
        throw new Error(`Asset not found: ${asset.assetId}`);
      }
      existing.lastUsedAt = new Date().toISOString();
      return existing;
    }

    const buffer = decodeBase64(asset.data);
    if (buffer.byteLength > MAX_ASSET_BYTES) {
      throw new Error(`Asset ${asset.assetId} exceeds 10MB limit`);
    }

    await this.makeRoom(
      buffer.byteLength - (existing?.size || 0),
      new Set([asset.assetId, ...keep]),
    );

    const extension = getExtensionFromMime(asset.mime);
    const fileName = `${asset.assetId}${extension}`;
    const filePath = path.join(this.assetsDir as string, fileName);
    await fs.writeFile(filePath, buffer);

    const record: AssetRecordT = {
      assetId: asset.assetId,
      name: asset.name,
      mime: asset.mime,
      size: buffer.byteLength,
      filePath,
      createdAt: existing?.createdAt || new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    };

    this.assets.set(asset.assetId, record);
    this.totalBytes += buffer.byteLength - (existing?.size || 0);

    await this.persistManifest();

    return record;
  }

  /**
   * Get asset record by id.
   *
   * @param assetId Asset identifier.
   * @returns Asset record or null if missing.
   */
  getAsset(assetId: string): AssetRecordT | null {
    return this.assets.get(assetId) || null;
  }

  /**
   * Get asset records as a map for protocol resolution.
   *
   * @returns Map of assetId to file path and mime type.
   */
  getAssetMap(): Record<string, { filePath: string; mime: string }> {
    const entries: Record<string, { filePath: string; mime: string }> = {};
    for (const [assetId, record] of this.assets.entries()) {
      entries[assetId] = { filePath: record.filePath, mime: record.mime };
    }
    return entries;
  }

  /**
   * Remove the least recently used assets until the additional bytes fit.
   *
   * @param additionalBytes Bytes the next asset adds.
   * @param keep Assets that must stay besides those on air.
   * @throws When the assets in use alone leave too little room. Nothing is
   *   removed in that case.
   */
  private async makeRoom(
    additionalBytes: number,
    keep: ReadonlySet<string>,
  ): Promise<void> {
    let excess = this.totalBytes + additionalBytes - MAX_TOTAL_BYTES;
    if (excess <= 0) {
      return;
    }

    const inUse = new Set(keep);
    for (const usage of this.usages) {
      for (const assetId of usage()) {
        inUse.add(assetId);
      }
    }
    const lastUse = (record: AssetRecordT): string =>
      record.lastUsedAt ?? record.createdAt;
    const candidates = Array.from(this.assets.values())
      .filter((record) => !inUse.has(record.assetId))
      .sort((a, b) => lastUse(a).localeCompare(lastUse(b)));

    const removed: AssetRecordT[] = [];
    for (const record of candidates) {
      if (excess <= 0) {
        break;
      }
      removed.push(record);
      excess -= record.size;
    }
    if (excess > 0) {
      throw new Error("The images of the graphics on air exceed the 100MB limit");
    }

    for (const record of removed) {
      this.assets.delete(record.assetId);
      this.totalBytes -= record.size;
      await fs.rm(record.filePath, { force: true }).catch((error: unknown) => {
        // The entry is gone either way; a file that stays only costs space.
        getBridgeContext().logger.warn(
          `[Graphics] Could not delete asset file: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
    getBridgeContext().logger.info(
      `[Graphics] Removed ${removed.length} unused assets to make room`,
    );
  }

  private async loadManifest(): Promise<void> {
    if (!this.manifestPath) {
      return;
    }

    try {
      const raw = await fs.readFile(this.manifestPath, "utf-8");
      const manifest = JSON.parse(raw) as AssetRecordT[];
      this.assets.clear();
      this.totalBytes = 0;

      for (const record of manifest) {
        this.assets.set(record.assetId, record);
        this.totalBytes += record.size || 0;
      }
    } catch {
      this.assets.clear();
      this.totalBytes = 0;
    }
  }

  private async persistManifest(): Promise<void> {
    if (!this.manifestPath) {
      return;
    }

    const records = Array.from(this.assets.values());
    await atomicWriteJson(this.manifestPath, records);
  }
}

export const assetRegistry = new AssetRegistry();
