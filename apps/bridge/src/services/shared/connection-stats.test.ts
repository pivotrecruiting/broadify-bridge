import { ConnectionStats } from "./connection-stats.js";

const createStats = () => {
  let time = 1_000;
  const stats = new ConnectionStats({ now: () => time });
  return {
    stats,
    advance: (ms: number) => {
      time += ms;
    },
  };
};

describe("ConnectionStats", () => {
  it("starts empty", () => {
    const { stats } = createStats();

    expect(stats.snapshot()).toEqual({
      since: 1_000,
      connects: 0,
      drops: 0,
      recoveries: 0,
      failedAttempts: 0,
      lastConnectedAt: null,
      lastDropAt: null,
      downSince: null,
      lastRecoveryMs: null,
      longestRecoveryMs: null,
      lastError: null,
    });
  });

  it("counts a first connect as a connect, not as a recovery", () => {
    const { stats, advance } = createStats();

    advance(500);
    expect(stats.observe(true)).toBeNull();

    expect(stats.snapshot()).toMatchObject({
      connects: 1,
      drops: 0,
      recoveries: 0,
      lastConnectedAt: 1_500,
    });
  });

  it("counts a loss nobody asked for as a drop", () => {
    const { stats, advance } = createStats();
    stats.observe(true);

    advance(2_000);
    const event = stats.observe(false, { error: "socket closed" });

    expect(event).toEqual({ kind: "drop", at: 3_000, error: "socket closed" });
    expect(stats.snapshot()).toMatchObject({
      drops: 1,
      lastDropAt: 3_000,
      downSince: 3_000,
      lastError: "socket closed",
    });
  });

  it("counts a requested close as no drop", () => {
    const { stats } = createStats();
    stats.observe(true);

    expect(stats.observe(false, { requested: true })).toBeNull();

    expect(stats.snapshot()).toMatchObject({
      drops: 0,
      lastDropAt: null,
      downSince: null,
    });
  });

  it("reports a recovery with its duration and the attempts it took", () => {
    const { stats, advance } = createStats();
    stats.observe(true);
    stats.observe(false);

    advance(1_000);
    stats.attemptFailed("timeout");
    advance(2_000);
    stats.attemptFailed("timeout");
    advance(1_500);
    const event = stats.observe(true);

    expect(event).toEqual({
      kind: "recovery",
      at: 5_500,
      downMs: 4_500,
      failedAttempts: 2,
    });
    expect(stats.snapshot()).toMatchObject({
      connects: 2,
      drops: 1,
      recoveries: 1,
      failedAttempts: 2,
      downSince: null,
      lastRecoveryMs: 4_500,
      longestRecoveryMs: 4_500,
    });
  });

  it("keeps the longest recovery across several outages", () => {
    const { stats, advance } = createStats();
    stats.observe(true);

    stats.observe(false);
    advance(8_000);
    stats.observe(true);
    stats.observe(false);
    advance(3_000);
    stats.observe(true);

    expect(stats.snapshot()).toMatchObject({
      drops: 2,
      recoveries: 2,
      lastRecoveryMs: 3_000,
      longestRecoveryMs: 8_000,
    });
  });

  it("ignores repeated reports of the same answer", () => {
    const { stats, advance } = createStats();
    stats.observe(true);
    stats.observe(false);

    advance(1_000);
    expect(stats.observe(false, { error: "still down" })).toBeNull();
    expect(stats.observe(false)).toBeNull();

    expect(stats.snapshot()).toMatchObject({
      drops: 1,
      downSince: 1_000,
      lastError: "still down",
    });
  });

  it("counts failed attempts of a connection that never came up, without a drop", () => {
    const { stats } = createStats();

    stats.observe(false);
    stats.attemptFailed("unreachable");
    stats.attemptFailed("unreachable");

    expect(stats.snapshot()).toMatchObject({
      connects: 0,
      drops: 0,
      recoveries: 0,
      failedAttempts: 2,
      downSince: null,
      lastError: "unreachable",
    });
  });

  it("does not report the attempts before a first connect with a later recovery", () => {
    const { stats } = createStats();
    stats.attemptFailed("unreachable");
    stats.observe(true);
    stats.observe(false);

    const event = stats.observe(true);

    expect(event).toMatchObject({ kind: "recovery", failedAttempts: 0 });
  });

  it("ends an outage without a recovery when the operator closes it", () => {
    const { stats, advance } = createStats();
    stats.observe(true);
    stats.observe(false);
    stats.attemptFailed("timeout");

    advance(5_000);
    expect(stats.observe(false, { requested: true })).toBeNull();
    advance(1_000);
    expect(stats.observe(true)).toBeNull();

    expect(stats.snapshot()).toMatchObject({
      drops: 1,
      recoveries: 0,
      downSince: null,
      lastRecoveryMs: null,
    });
  });
});
