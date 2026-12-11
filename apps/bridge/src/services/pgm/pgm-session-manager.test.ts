import { PgmSessionManager } from "./pgm-session-manager.js";

describe("PgmSessionManager", () => {
  it("enforces the viewer cap and binds sessions to viewers", () => {
    const m = new PgmSessionManager(2, () => 1000);
    expect(m.reserve("s1", "u1", null)).toBe(true);
    expect(m.reserve("s2", "u2", "Regie")).toBe(true);
    expect(m.reserve("s3", "u3", null)).toBe(false);
    expect(m.reserve("s2", "u2", null)).toBe(true); // re-offer of an existing session does not count twice
    expect(m.owned("s1", "u1")?.viewerUserId).toBe("u1");
    expect(m.owned("s1", "u2")).toBeNull();
    expect(m.owned("nope", "u1")).toBeNull();
    m.release("s1");
    expect(m.count()).toBe(1);
    expect(m.reconcile(new Set(["s9"]))).toEqual(["s2"]);
    expect(m.count()).toBe(0);
  });
});

describe("PgmSessionManager.has", () => {
  it("reports reserved ids only", () => {
    const sessions = new PgmSessionManager(2);
    expect(sessions.has("a")).toBe(false);
    sessions.reserve("a", "u", null);
    expect(sessions.has("a")).toBe(true);
    sessions.release("a");
    expect(sessions.has("a")).toBe(false);
  });
});

describe("PgmSessionManager.releaseOldestDisconnected", () => {
  it("frees the slot of the oldest disconnected viewer only at the cap", () => {
    let now = 1000;
    const sessions = new PgmSessionManager(3, () => now);
    sessions.reserve("old", "u1", null);
    now = 2000;
    sessions.reserve("newer", "u2", null);
    const helper = [
      { viewer_id: "old", state: "disconnected" },
      { viewer_id: "newer", state: "disconnected" },
      { viewer_id: "live", state: "connected" },
    ];
    expect(sessions.releaseOldestDisconnected(helper)).toBeNull(); // below the cap
    now = 3000;
    sessions.reserve("live", "u3", null);
    expect(sessions.releaseOldestDisconnected(helper)).toBe("old");
    expect(sessions.has("old")).toBe(false);
    expect(sessions.count()).toBe(2);
    sessions.reserve("next", "u1", null);
    expect(sessions.releaseOldestDisconnected(helper)).toBe("newer");
    sessions.reserve("again", "u2", null);
    // Connected and connecting viewers never give way.
    expect(
      sessions.releaseOldestDisconnected([
        { viewer_id: "live", state: "connected" },
        { viewer_id: "next", state: "connecting" },
      ]),
    ).toBeNull();
    expect(sessions.count()).toBe(3);
  });
});
