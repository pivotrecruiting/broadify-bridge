import { resolveGlyph } from "./key-glyphs.js";

describe("resolveGlyph for camera keys", () => {
  it("shows the camera glyph for a cut, by index or by stable key", () => {
    expect(resolveGlyph("meeting_camera_program_select", { camera_index: 1 })).toBe("camera");
    expect(
      resolveGlyph("meeting_camera_program_select", { camera_index: 1, stable_key: "cam-b" }),
    ).toBe("camera");
  });

  it("shows picture-in-picture on for an index, off for -1 (bindings without a stable key)", () => {
    expect(resolveGlyph("meeting_camera_pip_set", { camera_index: 1 })).toBe("pip");
    expect(resolveGlyph("meeting_camera_pip_set", { camera_index: 0 })).toBe("pip");
    expect(resolveGlyph("meeting_camera_pip_set", { camera_index: -1 })).toBe("pip-off");
  });

  it("shows picture-in-picture on for a binding that names its camera by stable key", () => {
    // The helper goes by the key whatever index travels along, so does the glyph.
    expect(
      resolveGlyph("meeting_camera_pip_set", { camera_index: 1, stable_key: "cam-b" }),
    ).toBe("pip");
    expect(resolveGlyph("meeting_camera_pip_set", { stable_key: "cam-b" })).toBe("pip");
    expect(
      resolveGlyph("meeting_camera_pip_set", { camera_index: -1, stable_key: "cam-b" }),
    ).toBe("pip");
    // An empty key is no key.
    expect(resolveGlyph("meeting_camera_pip_set", { camera_index: -1, stable_key: "" })).toBe(
      "pip-off",
    );
  });
});
