/**
 * Stable error codes of the `companion_*` commands and of the Companion
 * connection. The web app maps them to texts; the message is for logs.
 */
export const COMPANION_ERROR_CODES = [
  /** No Companion is set up on this bridge. */
  "companion_not_configured",
  /** Companion did not answer: refused, host unknown, network down. */
  "companion_unreachable",
  /** Companion did not answer in time. */
  "companion_timeout",
  /** Companion's HTTP remote control is switched off (Settings, Protocols). */
  "companion_http_disabled",
  /** There is no button at that page, row and column. */
  "companion_no_button",
  /** Reading buttons needs the Satellite session, which is not up. */
  "companion_not_connected",
  /** Reading buttons needs Satellite subscriptions, which are switched off in Companion. */
  "companion_subscriptions_disabled",
  /** Companion answered something this bridge does not understand. */
  "companion_protocol_error",
  /** The payload of a `companion_*` command is invalid. */
  "companion_invalid_payload",
] as const;

export type CompanionErrorCodeT = (typeof COMPANION_ERROR_CODES)[number];

export class CompanionError extends Error {
  constructor(
    public readonly code: CompanionErrorCodeT,
    message: string
  ) {
    super(message);
    this.name = "CompanionError";
  }
}

export function isCompanionError(error: unknown): error is CompanionError {
  return error instanceof CompanionError;
}

/** The code of a Companion failure, for the connection state; null for anything else. */
export function companionErrorCode(error: unknown): string | null {
  return isCompanionError(error) ? error.code : null;
}

/**
 * Turns a socket or fetch failure into a Companion error. Node reports the
 * cause in the message (`connect ECONNREFUSED …`) or on `error.code`.
 */
export function toCompanionNetworkError(error: unknown, target: string): CompanionError {
  if (isCompanionError(error)) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  const code =
    error && typeof error === "object" && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  const cause =
    error && typeof error === "object" && "cause" in error
      ? (error as { cause?: unknown }).cause
      : undefined;
  const causeText =
    cause && typeof cause === "object" && "code" in cause
      ? String((cause as { code?: unknown }).code ?? "")
      : "";
  const text = `${code} ${causeText} ${message}`;
  if (
    (error instanceof Error && error.name === "AbortError") ||
    /ETIMEDOUT|timed? ?out|aborted/i.test(text)
  ) {
    return new CompanionError("companion_timeout", `Companion at ${target} did not answer in time`);
  }
  return new CompanionError(
    "companion_unreachable",
    `Companion at ${target} is not reachable (${(code || causeText || message).trim()})`
  );
}
