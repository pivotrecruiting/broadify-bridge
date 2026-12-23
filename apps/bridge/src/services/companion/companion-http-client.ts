import { isIP } from "node:net";

import { CompanionError, toCompanionNetworkError } from "./companion-errors.js";
import type { CompanionConfigT, CompanionLocationT } from "./companion-schemas.js";

export const COMPANION_PRESS_TIMEOUT_MS = 3000;

export type CompanionPressDepsT = {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
};

/** The URL of a press. Host and numbers are validated before (schemas), so nothing else gets in. */
export function companionPressUrl(config: Pick<CompanionConfigT, "host" | "http_port">, location: CompanionLocationT): string {
  const host = isIP(config.host) === 6 ? `[${config.host}]` : config.host;
  return `http://${host}:${config.http_port}/api/location/${location.page}/${location.row}/${location.column}/press`;
}

/**
 * Presses a Companion button over its HTTP remote control (on by default):
 * Companion presses and releases it, as a short tap on a surface would.
 *
 * - 200: pressed.
 * - 204: no button at that location (`companion_no_button`).
 * - 403: the HTTP API is switched off (`companion_http_disabled`).
 * - 404: no such route, a Companion before 3.0 (`companion_http_disabled`).
 */
export async function pressCompanionButton(
  config: Pick<CompanionConfigT, "host" | "http_port">,
  location: CompanionLocationT,
  deps: CompanionPressDepsT = {}
): Promise<void> {
  const fetchFn = deps.fetchFn ?? fetch;
  const timeoutMs = deps.timeoutMs ?? COMPANION_PRESS_TIMEOUT_MS;
  const target = `${config.host}:${config.http_port}`;
  const where = `${location.page}/${location.row}/${location.column}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetchFn(companionPressUrl(config, location), {
      method: "POST",
      signal: controller.signal,
    });
  } catch (error) {
    throw toCompanionNetworkError(error, target);
  } finally {
    clearTimeout(timer);
  }

  // The body is not needed; reading it frees the connection.
  await response.text().catch(() => "");

  if (response.status === 204) {
    throw new CompanionError("companion_no_button", `There is no button at ${where} in Companion`);
  }
  if (response.status === 403 || response.status === 404) {
    throw new CompanionError(
      "companion_http_disabled",
      `Companion at ${target} does not accept HTTP remote control (HTTP ${response.status})`
    );
  }
  if (!response.ok) {
    throw new CompanionError("companion_protocol_error", `Companion at ${target} answered HTTP ${response.status}`);
  }
}
