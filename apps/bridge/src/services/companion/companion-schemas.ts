import { isIP } from "node:net";
import { z } from "zod";

/**
 * Zod schemas of the `companion_*` relay commands and of the persisted
 * connection. Relay payloads are strict: the web app sends no other keys.
 */
export const COMPANION_COMMAND_PREFIX = "companion_";

/** Companion's admin port, which serves its HTTP remote control. */
export const COMPANION_DEFAULT_HTTP_PORT = 8000;
/** Companion's Satellite API (TCP). */
export const COMPANION_DEFAULT_SATELLITE_PORT = 16622;

export const COMPANION_DEFAULT_ROWS = 4;
export const COMPANION_DEFAULT_COLUMNS = 8;
export const COMPANION_DEFAULT_MAX_PAGES = 10;

const HOSTNAME_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/**
 * A host is an IP literal or a DNS name, nothing else: no scheme, path, port,
 * user or spaces, so it can be put into a URL and a socket address as is.
 */
export function isCompanionHost(value: string): boolean {
  if (isIP(value) !== 0) {
    return true;
  }
  if (value.length > 253 || value.endsWith(".")) {
    return false;
  }
  return value.split(".").every((label) => HOSTNAME_LABEL.test(label));
}

const HostSchema = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .refine(isCompanionHost, { message: "host must be an IP address or a host name" });

const PortSchema = z.number().int().min(1).max(65535);

export const CompanionConfigureSchema = z
  .object({
    host: HostSchema,
    http_port: PortSchema.default(COMPANION_DEFAULT_HTTP_PORT),
    satellite_port: PortSchema.default(COMPANION_DEFAULT_SATELLITE_PORT),
  })
  .strict();

export const CompanionEmptyPayloadSchema = z.object({}).strict();

export const CompanionListButtonsSchema = z
  .object({
    max_pages: z.number().int().min(1).max(99).default(COMPANION_DEFAULT_MAX_PAGES),
    rows: z.number().int().min(1).max(32).default(COMPANION_DEFAULT_ROWS),
    columns: z.number().int().min(1).max(32).default(COMPANION_DEFAULT_COLUMNS),
  })
  .strict();

/** Companion pages start at 1; rows and columns at 0 (Satellite locations have no negative values). */
export const CompanionLocationSchema = z
  .object({
    page: z.number().int().min(1).max(999),
    row: z.number().int().min(0).max(99),
    column: z.number().int().min(0).max(99),
  })
  .strict();

export type CompanionConfigT = {
  host: string;
  http_port: number;
  satellite_port: number;
};

export type CompanionListOptionsT = z.infer<typeof CompanionListButtonsSchema>;
export type CompanionLocationT = z.infer<typeof CompanionLocationSchema>;

/**
 * `<userData>/companion/companion-connection.json`. `desired: false` is the
 * operator's disconnect; `worked` says a session with this target came up
 * once, so a failed manual connect to it is retried (it is probably just off).
 * Unknown keys from newer bridges are dropped, missing flags have defaults.
 */
export const CompanionPersistedSchema = z.object({
  host: HostSchema,
  http_port: PortSchema,
  satellite_port: PortSchema,
  desired: z.boolean().default(true),
  worked: z.boolean().default(false),
});

export type CompanionPersistedT = z.infer<typeof CompanionPersistedSchema>;
