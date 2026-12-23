import type { CompanionButtonT, CompanionButtonsT } from "@broadify/protocol";

import { CompanionError } from "./companion-errors.js";
import type { SatelliteMessageT } from "./companion-satellite-codec.js";
import type { SatelliteHelloT } from "./companion-satellite-client.js";
import type { CompanionListOptionsT } from "./companion-schemas.js";

/** The part of a Satellite session the scan needs. */
export type ScannerSessionT = {
  readonly hello: SatelliteHelloT;
  send(command: string, args?: Record<string, string | number | boolean>): void;
  onMessage(listener: (message: SatelliteMessageT) => void): () => void;
};

export type ScanOptionsT = {
  /** The whole scan stops here and reports `complete: false`. */
  budgetMs?: number;
  /** How long one page may take before its missing buttons count as empty. */
  pageTimeoutMs?: number;
  /** The scan ends after this many empty pages in a row. */
  emptyPagesToStop?: number;
  now?: () => number;
};

const DEFAULTS = { budgetMs: 6000, pageTimeoutMs: 1500, emptyPagesToStop: 3 };

const TYPES: Record<string, CompanionButtonT["type"]> = {
  BUTTON: "button",
  PAGEUP: "pageup",
  PAGEDOWN: "pagedown",
  PAGENUM: "pagenum",
};

function subId(page: number, row: number, column: number): string {
  return `broadify-${page}-${row}-${column}`;
}

function decodeText(value: string | true | undefined): string {
  if (typeof value !== "string" || value === "") {
    return "";
  }
  try {
    return Buffer.from(value, "base64").toString("utf8");
  } catch {
    return "";
  }
}

function hexColor(value: string | true | undefined, fallback: string): string {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value) ? value.toLowerCase() : fallback;
}

/** A button from a `SUB-STATE`, or null for an empty location (no text on black). */
export function buttonFromSubState(
  location: { page: number; row: number; column: number },
  message: SatelliteMessageT
): CompanionButtonT | null {
  const type = TYPES[String(message.params.TYPE ?? "BUTTON").toUpperCase()] ?? "button";
  const text = decodeText(message.params.TEXT);
  const color = hexColor(message.params.COLOR, "#000000");
  const textColor = hexColor(message.params.TEXTCOLOR, "#ffffff");
  if (type === "button" && text.trim() === "" && color === "#000000") {
    return null;
  }
  return { ...location, type, text, color, text_color: textColor };
}

/**
 * Reads Companion's buttons over Satellite subscriptions, one page at a time:
 * subscribe every location of the page (text and colours, no images), take the
 * first state of each, remove the subscriptions. Ends after `emptyPagesToStop`
 * empty pages in a row, at `max_pages`, or when the time budget runs out.
 *
 * @throws CompanionError `companion_subscriptions_disabled` when Companion has
 * no subscriptions (switched off, or an API before 1.10).
 */
export async function scanCompanionButtons(
  session: ScannerSessionT,
  list: CompanionListOptionsT,
  options: ScanOptionsT = {}
): Promise<CompanionButtonsT> {
  if (session.hello.subscriptions !== true) {
    throw new CompanionError(
      "companion_subscriptions_disabled",
      session.hello.subscriptions === false
        ? "Satellite subscriptions are switched off in Companion"
        : "This Companion has no Satellite subscriptions (Companion 4.3 or newer is needed)"
    );
  }
  const settings = { ...DEFAULTS, ...options };
  const now = options.now ?? Date.now;
  const deadline = now() + settings.budgetMs;
  const buttons: CompanionButtonT[] = [];
  const pagesScanned: number[] = [];
  let emptyInRow = 0;
  let complete = true;

  for (let page = 1; page <= list.max_pages; page += 1) {
    const remaining = deadline - now();
    if (remaining <= 0) {
      complete = false;
      break;
    }
    const found = await scanPage(session, page, list.rows, list.columns, Math.min(settings.pageTimeoutMs, remaining));
    if (found === "budget") {
      complete = false;
      break;
    }
    pagesScanned.push(page);
    buttons.push(...found);
    emptyInRow = found.length === 0 ? emptyInRow + 1 : 0;
    if (emptyInRow >= settings.emptyPagesToStop) {
      break;
    }
  }

  return { buttons, rows: list.rows, columns: list.columns, pages_scanned: pagesScanned, complete, at: now() };
}

/**
 * One page. Resolves with its buttons, or "budget" when the page did not
 * finish in time and nothing of it was read.
 */
function scanPage(
  session: ScannerSessionT,
  page: number,
  rows: number,
  columns: number,
  timeoutMs: number
): Promise<CompanionButtonT[] | "budget"> {
  const locations = new Map<string, { page: number; row: number; column: number }>();
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      locations.set(subId(page, row, column), { page, row, column });
    }
  }
  const states = new Map<string, CompanionButtonT | null>();
  let refusals = 0;

  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (outcome: CompanionButtonT[] | "budget" | CompanionError) => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      unsubscribe();
      // Every location, not only those confirmed so far: Companion handles the
      // lines in order, so a subscription confirmed late is removed as well
      // (an unknown one only earns a harmless error).
      for (const id of locations.keys()) {
        try {
          session.send("REMOVE-SUB", { SUBID: id });
        } catch {
          // A closed session has no subscriptions left to remove.
        }
      }
      if (outcome instanceof CompanionError) {
        reject(outcome);
      } else {
        resolve(outcome);
      }
    };
    const settledCount = () => states.size + refusals;
    const collect = () =>
      [...locations.keys()].map((id) => states.get(id)).filter((button): button is CompanionButtonT => !!button);

    const unsubscribe = session.onMessage((message) => {
      if (message.command === "ADD-SUB") {
        if (message.status === "ERROR") {
          if (/not enabled/i.test(String(message.params.MESSAGE ?? ""))) {
            finish(new CompanionError("companion_subscriptions_disabled", "Satellite subscriptions are switched off in Companion"));
            return;
          }
          // Companion names no SUBID in an error; it counts for one location.
          refusals += 1;
        }
      } else if (message.command === "SUB-STATE") {
        const id = typeof message.params.SUBID === "string" ? message.params.SUBID : null;
        const location = id ? locations.get(id) : undefined;
        if (id && location && !states.has(id)) {
          states.set(id, buttonFromSubState(location, message));
        }
      } else {
        return;
      }
      if (settledCount() >= locations.size) {
        finish(collect());
      }
    });

    const timer = setTimeout(() => finish(states.size === 0 && refusals === 0 ? "budget" : collect()), timeoutMs);

    try {
      for (const [id, location] of locations) {
        session.send("ADD-SUB", {
          SUBID: id,
          LOCATION: `${location.page}/${location.row}/${location.column}`,
          TEXT: true,
          COLORS: "hex",
        });
      }
    } catch (error) {
      finish(error instanceof CompanionError ? error : new CompanionError("companion_not_connected", String(error)));
    }
  });
}
