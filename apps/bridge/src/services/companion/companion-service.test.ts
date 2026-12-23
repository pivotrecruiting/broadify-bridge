import { ReconnectScheduler } from "../shared/backoff.js";
import { CompanionError } from "./companion-errors.js";
import { CompanionService, type CompanionSessionT } from "./companion-service.js";
import type { CompanionPersistedT } from "./companion-schemas.js";

const TARGET = { host: "10.0.0.5", http_port: 8000, satellite_port: 16622 };

type FakeSessionT = CompanionSessionT & { lose(error?: CompanionError): void; close: jest.Mock };

function fakeSession(subscriptions: boolean | null = true): FakeSessionT {
  let lost: ((error: CompanionError) => void) | null = null;
  return {
    hello: { companionVersion: "5.1.5", apiVersion: "1.17.0", subscriptions },
    send: jest.fn(),
    onMessage: () => () => undefined,
    onLost: (listener) => {
      lost = listener;
    },
    close: jest.fn(),
    lose: (error = new CompanionError("companion_unreachable", "closed")) => lost?.(error),
  };
}

function setup(initial: CompanionPersistedT | null = null) {
  let stored = initial;
  const store = {
    read: jest.fn(async () => stored),
    write: jest.fn(async (value: CompanionPersistedT) => {
      stored = value;
    }),
  };
  const sessions: FakeSessionT[] = [];
  const openSession = jest.fn(async () => {
    const session = fakeSession();
    sessions.push(session);
    return session;
  });
  const press = jest.fn(async () => undefined);
  const scan = jest.fn(async () => ({ buttons: [], rows: 4, columns: 8, pages_scanned: [1], complete: true, at: 1 }));
  const service = new CompanionService({
    store,
    openSession,
    press,
    scan,
    createScheduler: () =>
      new ReconnectScheduler({
        baseMs: 1000,
        maxMs: 30_000,
        jitterRatio: 0,
        setTimeoutFn: setTimeout,
        clearTimeoutFn: clearTimeout,
        now: () => Date.now(),
      }),
  });
  return { service, store, sessions, openSession, press, scan, stored: () => stored };
}

const unreachable = () => new CompanionError("companion_unreachable", "refused");

describe("CompanionService", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("sets up a Companion, connects it and remembers that it worked", async () => {
    const { service, stored } = setup();
    const status = await service.configure(TARGET);
    expect(status).toMatchObject({
      configured: true,
      host: "10.0.0.5",
      desired: true,
      phase: "connected",
      companion_version: "5.1.5",
      api_version: "1.17.0",
      subscriptions: true,
      last_error: null,
    });
    expect(stored()).toEqual({ ...TARGET, desired: true, worked: true });
  });

  it("does not retry a target that never worked, and does not restore it at the next start", async () => {
    const { service, openSession, stored } = setup();
    openSession.mockRejectedValueOnce(unreachable());
    await expect(service.configure({ ...TARGET, host: "10.0.0.99" })).rejects.toMatchObject({ code: "companion_unreachable" });
    expect(stored()).toMatchObject({ host: "10.0.0.99", desired: false, worked: false });
    await jest.advanceTimersByTimeAsync(60_000);
    expect(openSession).toHaveBeenCalledTimes(1);
    expect((await service.getStatus()).phase).toBe("off");
  });

  it("keeps trying a target that worked before", async () => {
    const { service, openSession } = setup({ ...TARGET, desired: false, worked: true });
    openSession.mockRejectedValueOnce(unreachable());
    await expect(service.configure(TARGET)).rejects.toMatchObject({ code: "companion_unreachable" });
    expect((await service.getStatus()).phase).toBe("waiting");
    await jest.advanceTimersByTimeAsync(1000);
    expect(openSession).toHaveBeenCalledTimes(2);
    expect((await service.getStatus()).phase).toBe("connected");
  });

  it("reconnects a lost session by itself", async () => {
    const { service, sessions, openSession } = setup();
    await service.configure(TARGET);
    sessions[0].lose();
    expect((await service.getStatus()).phase).toBe("waiting");
    await jest.advanceTimersByTimeAsync(1000);
    expect(openSession).toHaveBeenCalledTimes(2);
    expect((await service.getStatus()).phase).toBe("connected");
  });

  it("remembers the operator's disconnect and closes the session", async () => {
    const { service, sessions, stored } = setup();
    await service.configure(TARGET);
    const status = await service.disconnect();
    expect(status).toMatchObject({ desired: false, phase: "off", configured: true });
    expect(sessions[0].close).toHaveBeenCalled();
    expect(stored()).toMatchObject({ desired: false });
  });

  it("restores a desired target at the start, and not one the operator disconnected", async () => {
    const desired = setup({ ...TARGET, desired: true, worked: true });
    await desired.service.restoreOnBoot();
    await jest.advanceTimersByTimeAsync(0);
    expect(desired.openSession).toHaveBeenCalledTimes(1);
    expect((await desired.service.getStatus()).phase).toBe("connected");

    const off = setup({ ...TARGET, desired: false, worked: true });
    await off.service.restoreOnBoot();
    await jest.advanceTimersByTimeAsync(5000);
    expect(off.openSession).not.toHaveBeenCalled();
  });

  it("turns a disconnected target on again through connectPersisted", async () => {
    const { service, stored } = setup({ ...TARGET, desired: false, worked: true });
    await service.connectPersisted();
    expect(stored()).toMatchObject({ desired: true });
    expect((await service.getStatus()).phase).toBe("connected");
    await expect(setup().service.connectPersisted()).rejects.toMatchObject({ code: "companion_not_configured" });
  });

  it("presses over HTTP whatever the session does", async () => {
    const { service, press } = setup({ ...TARGET, desired: false, worked: true });
    await service.press({ page: 1, row: 0, column: 2 });
    expect(press).toHaveBeenCalledWith(TARGET, { page: 1, row: 0, column: 2 });
    await expect(setup().service.press({ page: 1, row: 0, column: 0 })).rejects.toMatchObject({
      code: "companion_not_configured",
    });
  });

  it("reads buttons only with a session, one scan at a time", async () => {
    const offline = setup({ ...TARGET, desired: false, worked: true });
    await expect(offline.service.listButtons({ max_pages: 10, rows: 4, columns: 8 })).rejects.toMatchObject({
      code: "companion_not_connected",
    });

    const { service, scan } = setup();
    await service.configure(TARGET);
    const options = { max_pages: 10, rows: 4, columns: 8 };
    const [a, b] = await Promise.all([service.listButtons(options), service.listButtons(options)]);
    expect(a).toBe(b);
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it("closes the session at shutdown without changing what is desired", async () => {
    const { service, sessions, stored } = setup();
    await service.configure(TARGET);
    service.shutdown();
    expect(sessions[0].close).toHaveBeenCalled();
    expect(stored()).toMatchObject({ desired: true });
  });
});
