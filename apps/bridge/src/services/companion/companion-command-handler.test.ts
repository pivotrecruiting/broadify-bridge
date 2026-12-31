import { createCompanionConnection } from "./companion-connection.js";
import { handleCompanionCommand, isCompanionCommand } from "./companion-command-handler.js";
import { CompanionError } from "./companion-errors.js";
import { isCompanionHost } from "./companion-schemas.js";

function service() {
  return {
    configure: jest.fn(async () => ({ configured: true })),
    disconnect: jest.fn(async () => ({ configured: true, desired: false })),
    getStatus: jest.fn(async () => ({ configured: false })),
    listButtons: jest.fn(async () => ({ buttons: [] })),
    press: jest.fn(async () => undefined),
  };
}

describe("handleCompanionCommand", () => {
  it("knows its namespace", () => {
    expect(isCompanionCommand("companion_press")).toBe(true);
    expect(isCompanionCommand("engine_connect")).toBe(false);
  });

  it("sets up a Companion with the default ports", async () => {
    const svc = service();
    const result = await handleCompanionCommand("companion_configure", { host: " companion.local " }, { service: () => svc as never });
    expect(result).toEqual({ success: true, data: { configured: true } });
    expect(svc.configure).toHaveBeenCalledWith({ host: "companion.local", http_port: 8000, satellite_port: 16622 });
  });

  it.each([
    // What Companion's launcher shows: the port is the one of its web interface.
    [{ host: "http://127.0.0.1:8000" }, { host: "127.0.0.1", http_port: 8000, satellite_port: 16622 }],
    [{ host: " http://10.0.0.5:8888/ ", http_port: 8000 }, { host: "10.0.0.5", http_port: 8888, satellite_port: 16622 }],
    [{ host: "https://companion.local:8443/buttons" }, { host: "companion.local", http_port: 8443, satellite_port: 16622 }],
    [{ host: "HTTP://Studio-PC" }, { host: "Studio-PC", http_port: 8000, satellite_port: 16622 }],
    [{ host: "http://10.0.0.5", http_port: 9000, satellite_port: 16623 }, { host: "10.0.0.5", http_port: 9000, satellite_port: 16623 }],
    [{ host: "10.0.0.5:8000", http_port: 0 }, { host: "10.0.0.5", http_port: 8000, satellite_port: 16622 }],
    [{ host: "10.0.0.5/api" }, { host: "10.0.0.5", http_port: 8000, satellite_port: 16622 }],
    [{ host: "[fe80::1]:8000" }, { host: "fe80::1", http_port: 8000, satellite_port: 16622 }],
    [{ host: "fe80::1" }, { host: "fe80::1", http_port: 8000, satellite_port: 16622 }],
  ])("takes the address as typed %j", async (payload, expected) => {
    const svc = service();
    const result = await handleCompanionCommand("companion_configure", payload, { service: () => svc as never });
    expect(result).toEqual({ success: true, data: { configured: true } });
    expect(svc.configure).toHaveBeenCalledWith(expected);
  });

  it.each([
    [{ host: "a b" }],
    [{ host: "" }],
    [{ host: "http://" }],
    [{ host: "ftp://10.0.0.5" }],
    [{ host: "ws://10.0.0.5:16623" }],
    [{ host: "user@10.0.0.5" }],
    [{ host: "http://user:pw@10.0.0.5" }],
    [{ host: "10.0.0.5:0" }],
    [{ host: "10.0.0.5:70000" }],
    [{ host: "10.0.0.5:8000:1" }],
    [{ host: "[companion.local]:8000" }],
    [{ host: "companion.local." }],
    [{ host: 5 }],
    [{ host: "10.0.0.5", http_port: 0 }],
    [{ host: "10.0.0.5", extra: true }],
    [{ host: "http://10.0.0.5:8000", extra: true }],
  ])("refuses an invalid set-up %j", async (payload) => {
    const svc = service();
    const result = await handleCompanionCommand("companion_configure", payload, { service: () => svc as never });
    expect(result).toMatchObject({ success: false, errorCode: "companion_invalid_payload" });
    expect(svc.configure).not.toHaveBeenCalled();
  });

  it("presses only a validated location", async () => {
    const svc = service();
    expect(await handleCompanionCommand("companion_press", { page: 1, row: 2, column: 3 }, { service: () => svc as never })).toEqual({
      success: true,
      data: { pressed: true },
    });
    expect(svc.press).toHaveBeenCalledWith({ page: 1, row: 2, column: 3 });
    for (const payload of [{ page: 0, row: 0, column: 0 }, { page: 1, row: -1, column: 0 }, { page: 1, row: 0, column: 1.5 }, { page: "1", row: 0, column: 0 }]) {
      expect(await handleCompanionCommand("companion_press", payload, { service: () => svc as never })).toMatchObject({
        errorCode: "companion_invalid_payload",
      });
    }
  });

  it("lists buttons with defaults and answers Companion failures with their code", async () => {
    const svc = service();
    await handleCompanionCommand("companion_list_buttons", {}, { service: () => svc as never });
    expect(svc.listButtons).toHaveBeenCalledWith({ max_pages: 10, rows: 4, columns: 8 });

    svc.press.mockRejectedValueOnce(new CompanionError("companion_no_button", "nothing there"));
    expect(await handleCompanionCommand("companion_press", { page: 1, row: 0, column: 0 }, { service: () => svc as never })).toEqual({
      success: false,
      error: "nothing there",
      errorCode: "companion_no_button",
    });
  });

  it("leaves other failures to the router", async () => {
    const svc = service();
    svc.getStatus.mockRejectedValueOnce(new Error("disk"));
    await expect(handleCompanionCommand("companion_get_status", {}, { service: () => svc as never })).rejects.toThrow("disk");
  });
});

describe("isCompanionHost", () => {
  it("accepts IP literals and DNS names only", () => {
    expect(["10.0.0.5", "127.0.0.1", "fe80::1", "companion.local", "studio-pc"].every(isCompanionHost)).toBe(true);
    expect(["http://x", "x/y", "x:80", "a b", "-x", "x.", "user@x"].some(isCompanionHost)).toBe(false);
  });
});

describe("createCompanionConnection", () => {
  const snapshot = {
    desired: false,
    phase: "off" as const,
    since: 1,
    config: null,
    attempt: 0,
    nextAttemptAt: null,
    lastError: null,
    stats: {
      since: 0,
      connects: 0,
      drops: 0,
      recoveries: 0,
      failedAttempts: 0,
      lastConnectedAt: null,
      lastDropAt: null,
      downSince: null,
      lastRecoveryMs: null,
      longestRecoveryMs: null,
    },
  };

  function source(choice: { host: string; http_port: number; satellite_port: number } | null) {
    return {
      getConnectionSnapshot: jest.fn(() => snapshot),
      getPersistedChoice: jest.fn(() => choice),
      loadPersistedChoice: jest.fn(async () => choice),
      connectPersisted: jest.fn(async () => undefined),
      disconnect: jest.fn(async () => ({}) as never),
      onConnectionChange: jest.fn(() => () => undefined),
    };
  }

  it("shows the set-up target of a connection that is off", () => {
    const entry = createCompanionConnection(source({ host: "10.0.0.5", http_port: 8000, satellite_port: 16622 }) as never);
    expect(entry.getState()).toMatchObject({
      id: "companion",
      kind: "companion",
      desired: false,
      phase: "off",
      target: { kind: "companion", host: "10.0.0.5", http_port: 8000, satellite_port: 16622 },
    });
  });

  it("turns on only a set-up Companion", async () => {
    const none = source(null);
    await expect(createCompanionConnection(none as never).setDesired(true)).rejects.toMatchObject({ code: "connection_not_configured" });
    const set = source({ host: "10.0.0.5", http_port: 8000, satellite_port: 16622 });
    await createCompanionConnection(set as never).setDesired(true);
    expect(set.connectPersisted).toHaveBeenCalled();
    await createCompanionConnection(set as never).setDesired(false);
    expect(set.disconnect).toHaveBeenCalled();
  });
});
