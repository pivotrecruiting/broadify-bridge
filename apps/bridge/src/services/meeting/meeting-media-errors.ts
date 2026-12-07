import type { MeetingMediaDeleteErrorCodeT } from "@broadify/protocol";

/** `errorCode` of `meeting_media_delete` for an id without a stored asset. */
export const MEETING_MEDIA_ASSET_NOT_FOUND_CODE =
  "meeting_media_asset_not_found" satisfies MeetingMediaDeleteErrorCodeT;

/** `errorCode` of `meeting_media_delete` for content that is on the program. */
export const MEETING_MEDIA_ASSET_ON_AIR_CODE =
  "meeting_media_asset_on_air" satisfies MeetingMediaDeleteErrorCodeT;

/**
 * Thrown by the media service when an asset id is well formed but no asset
 * is stored under it.
 */
export class MeetingMediaAssetNotFoundError extends Error {
  readonly code = MEETING_MEDIA_ASSET_NOT_FOUND_CODE;

  constructor(assetId: string) {
    super(`Meeting media asset ${assetId} was not found.`);
    this.name = "MeetingMediaAssetNotFoundError";
  }
}
