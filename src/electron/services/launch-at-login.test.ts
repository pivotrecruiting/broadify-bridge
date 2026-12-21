import {
  LAUNCH_AT_LOGIN_ARGS,
  readLaunchAtLogin,
  writeLaunchAtLogin,
  type LoginItemAppT,
} from "./launch-at-login";

type RunEntryT = { args: string[]; deactivated: boolean };

/**
 * Electron's login item on Windows: a Run entry with the args it was written
 * with, which Task Manager can deactivate. `openAtLogin` compares the args
 * asked with (default none); `executableWillLaunchAtLogin` ignores them and
 * is false for a deactivated entry. Writing approves the entry again
 * (`enabled` defaults to true).
 */
function windowsApp(initial: RunEntryT | null = null) {
  let entry = initial;
  const app: LoginItemAppT = {
    getLoginItemSettings: (options) => {
      const asked = options?.args ?? [];
      return {
        openAtLogin:
          entry !== null &&
          entry.args.length === asked.length &&
          entry.args.every((arg, index) => arg === asked[index]),
        executableWillLaunchAtLogin: entry !== null && !entry.deactivated,
      };
    },
    setLoginItemSettings: (settings) => {
      entry = settings.openAtLogin
        ? { args: [...(settings.args ?? [])], deactivated: false }
        : null;
    },
  };
  return {
    app,
    entry: () => entry,
    deactivate: () => {
      if (entry) {
        entry = { ...entry, deactivated: true };
      }
    },
  };
}

/** Electron's login item on macOS: one flag, the args do not count. */
function macApp() {
  let openAtLogin = false;
  const app: LoginItemAppT = {
    getLoginItemSettings: () => ({ openAtLogin }),
    setLoginItemSettings: (settings) => {
      openAtLogin = settings.openAtLogin;
    },
  };
  return app;
}

describe("start at login", () => {
  it("starts the app in the background", () => {
    expect(LAUNCH_AT_LOGIN_ARGS).toEqual(["--hidden"]);
  });

  describe("on Windows", () => {
    it("reports on after it was turned on (the entry carries --hidden)", () => {
      const windows = windowsApp();

      writeLaunchAtLogin(windows.app, true);

      expect(windows.entry()).toEqual({ args: ["--hidden"], deactivated: false });
      expect(readLaunchAtLogin(windows.app, "win32")).toBe(true);
    });

    it("reports off after it was turned off", () => {
      const windows = windowsApp({ args: ["--hidden"], deactivated: false });

      writeLaunchAtLogin(windows.app, false);

      expect(windows.entry()).toBeNull();
      expect(readLaunchAtLogin(windows.app, "win32")).toBe(false);
    });

    it("reports off for a start deactivated in Task Manager, and turning it on approves it again", () => {
      const windows = windowsApp({ args: ["--hidden"], deactivated: false });
      windows.deactivate();

      expect(readLaunchAtLogin(windows.app, "win32")).toBe(false);

      writeLaunchAtLogin(windows.app, true);
      expect(readLaunchAtLogin(windows.app, "win32")).toBe(true);
    });

    it("reports on for an entry written by an older version without args", () => {
      const windows = windowsApp({ args: [], deactivated: false });

      expect(readLaunchAtLogin(windows.app, "win32")).toBe(true);
    });
  });

  describe("on macOS", () => {
    it("reports what was written", () => {
      const app = macApp();

      writeLaunchAtLogin(app, true);
      expect(readLaunchAtLogin(app, "darwin")).toBe(true);

      writeLaunchAtLogin(app, false);
      expect(readLaunchAtLogin(app, "darwin")).toBe(false);
    });
  });
});
