/**
 * The switch "Start Broadify Bridge when I log in": the one place that
 * writes and reads the login item, so both always use the same args.
 *
 * The app starts in the background at login (`--hidden`, see
 * `wasLaunchedAtLogin` in main.ts). On Windows, Electron compares the args
 * of the Run entry with the args a read asks with ("If you provided `path`
 * and `args` options to `app.setLoginItemSettings`, then you need to pass
 * the same arguments here for `openAtLogin` to be set correctly"): a read
 * without them reported off for an entry that was on (rc.33).
 */

/** Args of the login item: start in the background. */
export const LAUNCH_AT_LOGIN_ARGS: readonly string[] = ["--hidden"];

/** The part of Electron's `app` this module uses. */
export type LoginItemAppT = {
  getLoginItemSettings: (options?: { args?: string[] }) => {
    openAtLogin: boolean;
    /** Windows: registered with any args and not deactivated in Task Manager. */
    executableWillLaunchAtLogin?: boolean;
  };
  setLoginItemSettings: (settings: {
    openAtLogin: boolean;
    args?: string[];
  }) => void;
};

/**
 * Whether the app starts with the operator's session, as the system has it.
 *
 * Windows: `executableWillLaunchAtLogin`, which is true when the app is
 * registered and its Run entry is not deactivated, so a start switched off
 * under Task Manager > Startup apps shows as off, and an entry an older
 * version wrote with other args still shows as on. Every other platform:
 * `openAtLogin`.
 */
export function readLaunchAtLogin(
  app: LoginItemAppT,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const settings = app.getLoginItemSettings({ args: [...LAUNCH_AT_LOGIN_ARGS] });
  if (platform === "win32") {
    return settings.executableWillLaunchAtLogin ?? settings.openAtLogin;
  }
  return settings.openAtLogin;
}

/**
 * Turns the start at login on or off. On Windows, turning it on also
 * approves an entry deactivated in Task Manager again (Electron's `enabled`
 * defaults to true).
 */
export function writeLaunchAtLogin(app: LoginItemAppT, enabled: boolean): void {
  app.setLoginItemSettings({
    openAtLogin: enabled,
    args: [...LAUNCH_AT_LOGIN_ARGS],
  });
}
