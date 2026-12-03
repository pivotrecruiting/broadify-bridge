import { isMeetingLayerId } from "./meeting-layer-id.js";

describe("isMeetingLayerId", () => {
  it("accepts layer ids in the meeting namespace", () => {
    expect(isMeetingLayerId("meeting-content-template")).toBe(true);
    expect(isMeetingLayerId("meeting-preset-1-lower-third")).toBe(true);
  });

  it("rejects Studio layer ids", () => {
    expect(isMeetingLayerId("lower-third-1")).toBe(false);
    expect(isMeetingLayerId("test-pattern")).toBe(false);
    expect(isMeetingLayerId("my-meeting-layer")).toBe(false);
    expect(isMeetingLayerId("meeting")).toBe(false);
  });

  it("rejects a missing or non-string layer id of an untrusted payload", () => {
    const missingPayload = undefined as Record<string, unknown> | undefined;
    expect(isMeetingLayerId(missingPayload?.layerId)).toBe(false);
    expect(isMeetingLayerId(undefined)).toBe(false);
    expect(isMeetingLayerId(null)).toBe(false);
    expect(isMeetingLayerId(42)).toBe(false);
    expect(isMeetingLayerId({ layerId: "meeting-x" })).toBe(false);
  });
});
