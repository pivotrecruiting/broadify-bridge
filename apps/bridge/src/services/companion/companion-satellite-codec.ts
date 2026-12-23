/**
 * The line format of Companion's Satellite API, as Companion itself parses and
 * writes it (its `@companion-app/satellite-protocol` codec):
 *
 *   NAME [OK|ERROR] [DEVICEID="…"] KEY=VALUE KEY="value with spaces" FLAG
 *
 * One message per line (`\n`, a trailing `\r` is dropped). Inside quotes a
 * space does not split; `\x` stands for `x` everywhere. A key without `=` is a
 * flag (`true`). Only the first `=` splits key and value, so base64 padding
 * survives. Pure functions, no sockets.
 */

/** Companion drops a connection whose single line is longer than this. */
export const SATELLITE_MAX_LINE_LENGTH = 2 * 1024 * 1024;

export type SatelliteParamsT = Record<string, string | true>;

export type SatelliteMessageT = {
  /** Upper-cased command name, e.g. `SUB-STATE`. */
  command: string;
  /** `OK` / `ERROR` when the line carries one as its first flag. */
  status: "OK" | "ERROR" | null;
  params: SatelliteParamsT;
};

/** Keys that could pollute a prototype if the params were ever copied onto a plain object. */
const BANNED_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);
const KEY_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Splits the parameter part of a line into keys and values. */
export function parseSatelliteParams(body: string): SatelliteParamsT {
  const fragments: string[] = [""];
  let quoted = false;
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i];
    if (char === "\\") {
      fragments[fragments.length - 1] += body[i + 1] ?? "";
      i += 1;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (char === " " && !quoted) {
      fragments.push("");
    } else {
      fragments[fragments.length - 1] += char;
    }
  }

  const params: SatelliteParamsT = Object.create(null) as SatelliteParamsT;
  for (const fragment of fragments) {
    const split = fragment.indexOf("=");
    const key = split === -1 ? fragment : fragment.slice(0, split);
    if (key === "" || BANNED_KEYS.has(key)) {
      continue;
    }
    params[key] = split === -1 ? true : fragment.slice(split + 1);
  }
  return params;
}

/** Parses one received line (without its newline). */
export function parseSatelliteLine(line: string): SatelliteMessageT {
  const space = line.indexOf(" ");
  const command = (space === -1 ? line : line.slice(0, space)).toUpperCase();
  const params = parseSatelliteParams(space === -1 ? "" : line.slice(space + 1));
  let status: SatelliteMessageT["status"] = null;
  if (params.OK === true) {
    status = "OK";
    delete params.OK;
  } else if (params.ERROR === true) {
    status = "ERROR";
    delete params.ERROR;
  }
  return { command, status, params };
}

function quote(value: string): string {
  if (/[\r\n]/.test(value)) {
    throw new Error("Satellite values must not contain newlines");
  }
  return `"${value.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

/**
 * Formats one message with its newline. Booleans go out as 1/0, numbers bare,
 * strings quoted. A key outside `[A-Za-z0-9_-]` or a non-finite number throws.
 */
export function formatSatelliteMessage(
  command: string,
  args: Record<string, string | number | boolean> = {}
): string {
  const chunks = [command];
  for (const [key, value] of Object.entries(args)) {
    if (!KEY_PATTERN.test(key)) {
      throw new Error(`Invalid Satellite key: ${JSON.stringify(key)}`);
    }
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new Error(`Satellite value of ${key} must be a finite number`);
    }
    const text =
      typeof value === "boolean" ? (value ? "1" : "0") : typeof value === "number" ? String(value) : quote(value);
    chunks.push(`${key}=${text}`);
  }
  return `${chunks.join(" ")}\n`;
}

/** Companion's reading of a truthy value (`1`, `true`, `yes`, any number ≥ 1). */
export function isSatelliteTruthy(value: string | true | undefined): boolean {
  if (value === true) {
    return true;
  }
  if (value === undefined) {
    return false;
  }
  const lower = value.toLowerCase();
  if (lower === "false" || lower === "0" || lower === "") {
    return false;
  }
  return lower === "true" || lower === "yes" || Number(value) >= 1;
}

/**
 * Collects received text and hands out complete lines. A line longer than the
 * limit (or data without a newline beyond it) sets `overflow`: the connection
 * cannot be resynchronised and should be closed.
 */
export class SatelliteLineBuffer {
  private buffer = "";

  constructor(private readonly maxLineLength = SATELLITE_MAX_LINE_LENGTH) {}

  push(data: string): { lines: string[]; overflow: boolean } {
    this.buffer += data;
    const lines: string[] = [];
    let overflow = false;
    let offset = 0;
    let newline = this.buffer.indexOf("\n", offset);
    while (newline !== -1) {
      const line = this.buffer.slice(offset, newline);
      if (line.length > this.maxLineLength) {
        overflow = true;
        break;
      }
      lines.push(line.endsWith("\r") ? line.slice(0, -1) : line);
      offset = newline + 1;
      newline = this.buffer.indexOf("\n", offset);
    }
    this.buffer = this.buffer.slice(offset);
    if (this.buffer.length > this.maxLineLength) {
      overflow = true;
    }
    if (overflow) {
      this.buffer = "";
    }
    return { lines, overflow };
  }

  clear(): void {
    this.buffer = "";
  }
}
