/**
 * Kill switch for the live program (PGM) preview. On by default: the helper
 * only starts on demand (source selected or viewer), so an idle bridge pays
 * nothing. BRIDGE_PGM_PREVIEW=0 switches it off on one machine. Who may see
 * the program is decided by the web app's `feature_live_program` entitlement,
 * not here.
 */
export const PGM_PREVIEW_ENV = "BRIDGE_PGM_PREVIEW";
export const PGM_MAX_VIEWERS_ENV = "BRIDGE_PGM_MAX_VIEWERS";
export const PGM_DEFAULT_MAX_VIEWERS = 4;
const PGM_MAX_VIEWERS_CEILING = 16;

export type PgmEnvT = {
  enabled: boolean;
  maxViewers: number;
};

export function parsePgmEnv(env: NodeJS.ProcessEnv = process.env): PgmEnvT {
  const raw = (env[PGM_PREVIEW_ENV] ?? "").trim().toLowerCase();
  const enabled = !(raw === "0" || raw === "false" || raw === "off");
  const rawMax = Number(env[PGM_MAX_VIEWERS_ENV]);
  const maxViewers =
    Number.isInteger(rawMax) && rawMax >= 1
      ? Math.min(rawMax, PGM_MAX_VIEWERS_CEILING)
      : PGM_DEFAULT_MAX_VIEWERS;
  return { enabled, maxViewers };
}

export function isPgmPreviewEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parsePgmEnv(env).enabled;
}

/**
 * Run-time switch for the Windows live program (ADR-0009, point 8;
 * ADR-0015). Without it, the release channel decides: an RC build
 * (`BROADIFY_UPDATER_CHANNEL=rc`, which the release workflow writes into the
 * packaged .env and which always wins over userData) runs it, because the RC
 * release builds the helper into exactly those builds; a stable build and a
 * development run do not, and answer as before (`pgm_unsupported_bridge`,
 * meeting program `program_stream_unavailable`) without starting the helper.
 * `1`, `true` or `on` switches it on and `0`, `false`, `off` or `no` off on
 * one machine (its userData .env), whatever the channel.
 */
export const PGM_WINDOWS_ENV = "BRIDGE_PGM_WINDOWS";

/** The release channel of the installed app (`rc` or `latest`), written by the release workflow. */
const UPDATER_CHANNEL_ENV = "BROADIFY_UPDATER_CHANNEL";

const SWITCH_ON = new Set(["1", "true", "on"]);
const SWITCH_OFF = new Set(["0", "false", "off", "no"]);

/**
 * Where this bridge runs the live program (Studio PGM helper and meeting
 * program stream): macOS always; Windows by BRIDGE_PGM_WINDOWS, else in an RC
 * build (ADR-0015); any other platform never. The kill switch
 * BRIDGE_PGM_PREVIEW=0 is separate.
 */
export function isPgmPlatformSupported(platform: NodeJS.Platform, env: NodeJS.ProcessEnv = process.env): boolean {
  if (platform === "darwin") {
    return true;
  }
  if (platform !== "win32") {
    return false;
  }
  const raw = (env[PGM_WINDOWS_ENV] ?? "").trim().toLowerCase();
  if (SWITCH_ON.has(raw)) {
    return true;
  }
  if (SWITCH_OFF.has(raw)) {
    return false;
  }
  return (env[UPDATER_CHANNEL_ENV] ?? "").trim().toLowerCase() === "rc";
}

/** Message of the `pgm_unsupported_bridge` refusal; on Windows the run-time switch is what is missing. */
export function pgmUnsupportedPlatformMessage(platform: NodeJS.Platform): string {
  return platform === "win32"
    ? "Windows preview not enabled on this bridge."
    : "Live program preview ships for macOS bridges first; Windows follows.";
}
