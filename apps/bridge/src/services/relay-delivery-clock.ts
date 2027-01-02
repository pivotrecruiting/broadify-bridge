import { performance } from "node:perf_hooks";

/** Samples older than this no longer count: two clocks drift apart slowly. */
const SAMPLE_WINDOW_MS = 10 * 60_000;

/**
 * Tells how long a relay message was on its way although the clocks of relay
 * and bridge differ.
 *
 * Every time the relay states (its pings, its commands)
 * is compared with a steady local clock. The smallest difference seen on a
 * link belongs to the fastest message; what a later message needs beyond that
 * is its delay. Without a sample nothing counts as late.
 */
export class RelayDeliveryClock {
  /** Differences in rising order, oldest first. */
  private samples: Array<{ at: number; difference: number }> = [];

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** A new link: what was measured on the last one says nothing about it. */
  reset(): void {
    this.samples = [];
  }

  /** The relay stated its time in a message that just arrived. */
  observe(relayTimeMs: unknown): void {
    if (typeof relayTimeMs !== "number" || !Number.isFinite(relayTimeMs) || relayTimeMs <= 0) {
      return;
    }
    const at = this.now();
    const difference = at - relayTimeMs;
    this.samples = this.samples.filter(
      (sample) => at - sample.at <= SAMPLE_WINDOW_MS && sample.difference < difference,
    );
    this.samples.push({ at, difference });
  }

  /** How much longer than the fastest message this one needed; 0 when unknown. */
  delayOf(relayTimeMs: number): number {
    if (this.samples.length === 0) {
      return 0;
    }
    return Math.max(0, this.now() - relayTimeMs - this.samples[0].difference);
  }
}
