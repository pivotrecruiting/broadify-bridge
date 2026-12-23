import {
  formatSatelliteMessage,
  isSatelliteTruthy,
  parseSatelliteLine,
  parseSatelliteParams,
  SatelliteLineBuffer,
} from "./companion-satellite-codec.js";
import { SATELLITE_PARSE_CASES, SATELLITE_ROUND_TRIP_VALUES } from "./companion-satellite-corpus.fixture.js";

describe("Satellite line format", () => {
  it.each(SATELLITE_PARSE_CASES.map((c) => [c.name, c] as const))("parses like Companion: %s", (_name, c) => {
    expect({ ...parseSatelliteParams(c.line) }).toEqual(c.expected);
  });

  it.each(SATELLITE_ROUND_TRIP_VALUES.map((value) => [value]))("sends %j so that it parses back unchanged", (value) => {
    const line = formatSatelliteMessage("SET", { V: value }).trimEnd();
    expect(parseSatelliteLine(line).params.V).toBe(value);
  });

  it("formats booleans as 1/0, numbers bare and strings quoted, with a newline", () => {
    expect(formatSatelliteMessage("ADD-SUB", { SUBID: "p1r0c2", TEXT: true, COLORS: "hex", N: 5 })).toBe(
      'ADD-SUB SUBID="p1r0c2" TEXT=1 COLORS="hex" N=5\n'
    );
    expect(formatSatelliteMessage("PING", {})).toBe("PING\n");
  });

  it("refuses what the receiver could not parse back", () => {
    expect(() => formatSatelliteMessage("X", { V: "a\nb" })).toThrow("newlines");
    expect(() => formatSatelliteMessage("X", { "BAD KEY": "v" })).toThrow("Invalid Satellite key");
    expect(() => formatSatelliteMessage("X", { N: Number.NaN })).toThrow("finite");
  });

  it("reads the command, an OK or ERROR status and the parameters of a line", () => {
    expect(parseSatelliteLine('ADD-SUB OK SUBID="p1r0c0"')).toEqual({ command: "ADD-SUB", status: "OK", params: { SUBID: "p1r0c0" } });
    const refused = parseSatelliteLine('add-sub ERROR MESSAGE="Subscriptions not enabled"');
    expect(refused.command).toBe("ADD-SUB");
    expect(refused.status).toBe("ERROR");
    expect(refused.params.MESSAGE).toBe("Subscriptions not enabled");
    expect(parseSatelliteLine("BEGIN CompanionVersion=\"5.1.5\" ApiVersion=\"1.17.0\"")).toEqual({
      command: "BEGIN",
      status: null,
      params: { CompanionVersion: "5.1.5", ApiVersion: "1.17.0" },
    });
    expect(parseSatelliteLine("PONG")).toEqual({ command: "PONG", status: null, params: {} });
  });

  it("reads truthy values the way Companion does", () => {
    expect((["1", "true", "YES", "2", true] as Array<string | true>).map((v) => isSatelliteTruthy(v))).toEqual([true, true, true, true, true]);
    expect(["0", "false", "", "no", undefined].map((v) => isSatelliteTruthy(v))).toEqual([false, false, false, false, false]);
  });
});

describe("SatelliteLineBuffer", () => {
  it("hands out complete lines across chunks and drops a trailing carriage return", () => {
    const buffer = new SatelliteLineBuffer();
    expect(buffer.push("BEGIN A=1\r\nCA")).toEqual({ lines: ["BEGIN A=1"], overflow: false });
    expect(buffer.push("PS SUBSCRIPTIONS=1\nPING x\n")).toEqual({ lines: ["CAPS SUBSCRIPTIONS=1", "PING x"], overflow: false });
  });

  it("reports an overflow for an overlong line and for endless data without a newline", () => {
    expect(new SatelliteLineBuffer(8).push("0123456789\nok\n").overflow).toBe(true);
    const endless = new SatelliteLineBuffer(8);
    expect(endless.push("0123").overflow).toBe(false);
    expect(endless.push("456789").overflow).toBe(true);
    expect(endless.push("ok\n")).toEqual({ lines: ["ok"], overflow: false });
  });
});
