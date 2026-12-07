import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { setBridgeContext } from "../bridge-context.js";
import { MeetingMediaAssetNotFoundError } from "./meeting-media-errors.js";
import { meetingMediaService } from "./meeting-media-service.js";

/** Smallest payload that passes the MP4 signature check (box size + "ftyp"). */
const MP4_BYTES = Buffer.concat([
  Buffer.from([0, 0, 0, 24]),
  Buffer.from("ftypisom", "ascii"),
  Buffer.alloc(16),
]);

const waitForReady = async (assetId: string): Promise<void> => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const asset = await meetingMediaService.getAsset(assetId);
    if (asset.renderStatus === "ready") {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Asset ${assetId} never became ready.`);
};

describe("meetingMediaService.deleteAsset", () => {
  let userDataDir: string;

  const assetDir = (assetId: string): string =>
    join(userDataDir, "meeting-media", assetId);

  const storeVideo = async (): Promise<string> => {
    const asset = await meetingMediaService.saveUpload(
      "clip.mp4",
      Readable.from([MP4_BYTES]),
    );
    await waitForReady(asset.assetId);
    return asset.assetId;
  };

  beforeEach(async () => {
    userDataDir = await mkdtemp(join(tmpdir(), "meeting-media-delete-"));
    setBridgeContext({
      userDataDir,
      logPath: join(userDataDir, "bridge.log"),
      logger: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      },
      publishBridgeEvent: jest.fn(),
    } as never);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await rm(userDataDir, { recursive: true, force: true });
  });

  it("removes the asset folder and the asset from the list", async () => {
    const assetId = await storeVideo();
    expect(existsSync(assetDir(assetId))).toBe(true);

    await expect(meetingMediaService.deleteAsset(assetId)).resolves.toEqual({
      ok: true,
      assetId,
    });

    expect(existsSync(assetDir(assetId))).toBe(false);
    await expect(meetingMediaService.listAssets()).resolves.toEqual([]);
  });

  it("throws MeetingMediaAssetNotFoundError for an id without an asset", async () => {
    const deletion = meetingMediaService.deleteAsset("1700000000000-abcdef1234");

    await expect(deletion).rejects.toBeInstanceOf(MeetingMediaAssetNotFoundError);
    await expect(deletion).rejects.toMatchObject({
      code: "meeting_media_asset_not_found",
    });
  });

  it("answers not found for an asset deleted before", async () => {
    const assetId = await storeVideo();
    await meetingMediaService.deleteAsset(assetId);

    await expect(meetingMediaService.deleteAsset(assetId)).rejects.toMatchObject({
      code: "meeting_media_asset_not_found",
    });
  });

  it("rejects a malformed id before touching the disk", async () => {
    await expect(meetingMediaService.deleteAsset("../escape")).rejects.toThrow(
      "Invalid meeting media asset ID.",
    );
  });

  it("does not let a render that holds the asset write it back after the delete", async () => {
    const assetId = await storeVideo();
    const readAsset = meetingMediaService.getAsset.bind(meetingMediaService);
    jest
      .spyOn(meetingMediaService, "getAsset")
      .mockImplementationOnce(async (id: string) => {
        const asset = await readAsset(id);
        // The delete lands while the render already holds the asset.
        await meetingMediaService.deleteAsset(id);
        return asset;
      });

    await meetingMediaService.renderAsset(assetId);

    expect(existsSync(assetDir(assetId))).toBe(false);
    await expect(meetingMediaService.listAssets()).resolves.toEqual([]);
  });

  it("does not start a render for a deleted asset", async () => {
    const assetId = await storeVideo();
    await meetingMediaService.deleteAsset(assetId);
    const getAsset = jest.spyOn(meetingMediaService, "getAsset");

    await meetingMediaService.renderAsset(assetId);

    expect(getAsset).not.toHaveBeenCalled();
    expect(existsSync(assetDir(assetId))).toBe(false);
  });
});
