import {
  programSelectAfterSet,
  withAnsweredSetStableKeys,
  withAnsweredStableKey,
} from "./meeting-camera-keys.js";

describe("meeting-camera-keys", () => {
  describe("withAnsweredStableKey", () => {
    it("adds the answered key to a call that named its camera by index", () => {
      expect(withAnsweredStableKey({ camera_index: 1 }, { ok: true, stable_key: "cam-b" })).toEqual({
        camera_index: 1,
        stable_key: "cam-b",
      });
      expect(
        withAnsweredStableKey({ camera_index: 0 }, { pip_stable_key: "cam-a" }, "pip_stable_key"),
      ).toEqual({ camera_index: 0, stable_key: "cam-a" });
    });

    it("keeps the key a call was sent with", () => {
      const options = { camera_index: 1, stable_key: "cam-b" };
      expect(withAnsweredStableKey(options, { stable_key: "cam-x" })).toBe(options);
    });

    it("leaves the call as it was sent when the answer names no device", () => {
      const options = { camera_index: 1 };
      expect(withAnsweredStableKey(options, { ok: true, program_index: 1 })).toBe(options);
      expect(withAnsweredStableKey(options, { stable_key: "" })).toBe(options);
      expect(withAnsweredStableKey(options, { stable_key: 7 })).toBe(options);
      expect(withAnsweredStableKey(options, undefined)).toBe(options);
      expect(withAnsweredStableKey(options, "ok")).toBe(options);
      // Picture-in-picture off: the helper answers without a key.
      const off = { camera_index: -1 };
      expect(withAnsweredStableKey(off, { pip_index: -1 }, "pip_stable_key")).toBe(off);
    });
  });

  describe("withAnsweredSetStableKeys", () => {
    it("adds the keys the helper resolved the indices to", () => {
      expect(
        withAnsweredSetStableKeys(
          { camera_indices: [0, 1] },
          { camera_stable_keys: ["cam-a", "cam-b"] },
        ),
      ).toEqual({ camera_indices: [0, 1], camera_stable_keys: ["cam-a", "cam-b"] });
      // An index that named no listed camera keeps an empty key: by index.
      expect(
        withAnsweredSetStableKeys({ camera_indices: [0, 7] }, { camera_stable_keys: ["cam-a", ""] }),
      ).toEqual({ camera_indices: [0, 7], camera_stable_keys: ["cam-a", ""] });
    });

    it("keeps the keys a set was sent with", () => {
      const options = { camera_indices: [5, 6], camera_stable_keys: ["cam-a", "cam-b"] };
      expect(withAnsweredSetStableKeys(options, { camera_stable_keys: ["x", "y"] })).toBe(options);
    });

    it("leaves the set as it was sent when the answer does not match it", () => {
      const options = { camera_indices: [0, 1] };
      expect(withAnsweredSetStableKeys(options, { open: [0, 1] })).toBe(options);
      expect(withAnsweredSetStableKeys(options, { camera_stable_keys: ["cam-a"] })).toBe(options);
      expect(withAnsweredSetStableKeys(options, { camera_stable_keys: ["", ""] })).toBe(options);
      expect(withAnsweredSetStableKeys(options, { camera_stable_keys: [1, 2] })).toBe(options);
      expect(withAnsweredSetStableKeys({}, { camera_stable_keys: ["cam-a"] })).toEqual({});
    });
  });

  describe("programSelectAfterSet", () => {
    it("names the program camera the helper reports after the set", () => {
      expect(
        programSelectAfterSet({ program_index: 1, program_stable_key: "cam-b", open: [0, 1] }),
      ).toEqual({ camera_index: 1, stable_key: "cam-b" });
      expect(programSelectAfterSet({ program_stable_key: "cam-b" })).toEqual({
        stable_key: "cam-b",
      });
    });

    it("is null when the helper names no device (older helper, Windows)", () => {
      expect(programSelectAfterSet({ program_index: 0, open: [0, 1] })).toBeNull();
      expect(programSelectAfterSet({ program_stable_key: "" })).toBeNull();
      expect(programSelectAfterSet(undefined)).toBeNull();
    });
  });
});
