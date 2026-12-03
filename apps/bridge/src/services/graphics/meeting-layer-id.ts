const MEETING_LAYER_ID_PREFIX = "meeting-";

/**
 * The one rule for "this layer belongs to the meeting compositor planes".
 *
 * Kept free of imports on purpose: command routing, the layer limits and the
 * relay lane resolution all have to agree on it, and the relay policy must not
 * pull the graphics managers in just to ask.
 *
 * @param layerId Layer id of an untrusted payload, or a known layer id.
 * @returns True when the id is in the meeting layer namespace.
 */
export function isMeetingLayerId(layerId: unknown): boolean {
  return (
    typeof layerId === "string" && layerId.startsWith(MEETING_LAYER_ID_PREFIX)
  );
}
