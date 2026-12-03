import {
  GRAPHICS_PROGRAM_FORMAT_MISMATCH_CODE,
  describeMeetingGraphicsFormatMismatch,
  findMeetingGraphicsFormatMismatch,
} from "./meeting-graphics-format-guard.js";

const LANDSCAPE_50 = { width: 1920, height: 1080, fps: 50 };

const NO_FLAG = Symbol("no flag");

function layer(
  render: Record<string, unknown> | undefined,
  rejectFormatMismatch: unknown = true,
): Record<string, unknown> {
  return {
    layerId: "meeting-lower-third-template",
    category: "lower-thirds",
    bundle: { html: "<div/>", manifest: render ? { render } : {} },
    ...(rejectFormatMismatch === NO_FLAG ? {} : { rejectFormatMismatch }),
  };
}

describe("findMeetingGraphicsFormatMismatch", () => {
  it("refuses a portrait layout on a landscape program (dev test 2026-11-25)", () => {
    expect(
      findMeetingGraphicsFormatMismatch(
        layer({ width: 1080, height: 1920, fps: 50 }),
        LANDSCAPE_50,
        "front",
      ),
    ).toEqual({
      expected: { width: 1920, height: 1080, fps: 50 },
      got: { width: 1080, height: 1920, fps: 50 },
      plane: "front",
    });
  });

  it("refuses a 1080p layout on a 4K program of the same orientation", () => {
    expect(
      findMeetingGraphicsFormatMismatch(
        layer({ width: 1920, height: 1080 }),
        { width: 3840, height: 2160, fps: 30 },
        "back",
      ),
    ).toEqual({
      expected: { width: 3840, height: 2160, fps: 30 },
      got: { width: 1920, height: 1080, fps: null },
      plane: "back",
    });
  });

  it.each([
    ["without the flag", layer({ width: 1080, height: 1920 }, NO_FLAG)],
    ["with the flag false", layer({ width: 1080, height: 1920 }, false)],
    ["with a non-boolean flag", layer({ width: 1080, height: 1920 }, "true")],
  ])("draws a mismatching layer %s (warning-only behaviour)", (_name, payload) => {
    expect(findMeetingGraphicsFormatMismatch(payload, LANDSCAPE_50, "front")).toBeNull();
  });

  it("does not refuse a frame-rate difference alone", () => {
    expect(
      findMeetingGraphicsFormatMismatch(
        layer({ width: 1920, height: 1080, fps: 60 }),
        LANDSCAPE_50,
        "front",
      ),
    ).toBeNull();
  });

  it("does not refuse while the engine is not running", () => {
    expect(
      findMeetingGraphicsFormatMismatch(layer({ width: 1080, height: 1920 }), null, "front"),
    ).toBeNull();
  });

  it.each([
    ["without render", layer(undefined)],
    ["without a width", layer({ height: 1920 })],
    ["with a string width", layer({ width: "1080", height: 1920 })],
    ["with a non-finite height", layer({ width: 1080, height: Number.NaN })],
  ])("does not refuse a layer %s", (_name, payload) => {
    expect(findMeetingGraphicsFormatMismatch(payload, LANDSCAPE_50, "front")).toBeNull();
  });

  it("accepts a layer laid out for the running program", () => {
    expect(
      findMeetingGraphicsFormatMismatch(
        layer({ width: 1920, height: 1080, fps: 50 }),
        LANDSCAPE_50,
        "front",
      ),
    ).toBeNull();
  });

  it("names both formats in the error text, without layer contents", () => {
    const mismatch = findMeetingGraphicsFormatMismatch(
      layer({ width: 1080, height: 1920 }),
      LANDSCAPE_50,
      "front",
    );
    expect(mismatch).not.toBeNull();
    expect(describeMeetingGraphicsFormatMismatch(mismatch!)).toBe(
      "The graphic was laid out for 1080x1920, the meeting program runs at 1920x1080.",
    );
    expect(GRAPHICS_PROGRAM_FORMAT_MISMATCH_CODE).toBe("graphics_program_format_mismatch");
  });
});
