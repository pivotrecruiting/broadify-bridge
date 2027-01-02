import { RelayDeliveryClock } from "./relay-delivery-clock.js";

describe("RelayDeliveryClock", () => {
  /** The relay's clock is far ahead of the local one, as after a wrong date. */
  const RELAY_AHEAD_MS = 1_700_000_000_000;
  let now = 0;
  const create = () => new RelayDeliveryClock(() => now);
  /** The relay's time when a message was sent at the local time `at`. */
  const sentAt = (at: number) => at + RELAY_AHEAD_MS;

  beforeEach(() => {
    now = 10_000;
  });

  it("knows no delay before the relay stated a time", () => {
    expect(create().delayOf(sentAt(0))).toBe(0);
  });

  it("measures the delay beyond the fastest message, whatever the clocks say", () => {
    const clock = create();
    clock.observe(sentAt(now - 40));
    now += 20_000;
    expect(clock.delayOf(sentAt(now - 40))).toBe(0);
    expect(clock.delayOf(sentAt(now - 6_040))).toBe(6_000);
  });

  it("keeps the fastest message when a stalled link delivers everything at once", () => {
    const clock = create();
    clock.observe(sentAt(now - 40));
    now += 30_000;
    clock.observe(sentAt(now - 20_040));
    expect(clock.delayOf(sentAt(now - 10_040))).toBe(10_000);
  });

  it("follows clocks that drift apart", () => {
    const clock = create();
    // The local clock gains 1 ms per second: 86 s after a day.
    for (let second = 0; second < 86_400; second += 15) {
      now = 10_000 + second * 1_001;
      clock.observe(sentAt(10_000 + second * 1_000));
    }
    expect(clock.delayOf(sentAt(10_000 + 86_385 * 1_000))).toBeLessThan(1_000);
  });

  it("forgets the last link and ignores what is not a time", () => {
    const clock = create();
    clock.observe(sentAt(now));
    clock.reset();
    clock.observe(Number.NaN);
    clock.observe("12");
    clock.observe(-1);
    now += 60_000;
    expect(clock.delayOf(sentAt(0))).toBe(0);
  });
});
