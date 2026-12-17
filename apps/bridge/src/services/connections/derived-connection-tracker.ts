import type {
  ConnectionErrorT,
  ConnectionKindT,
  ConnectionPhaseT,
  ConnectionStateT,
  ConnectionTargetT,
} from "@broadify/protocol";
import { ConnectionStats } from "../shared/connection-stats.js";
import { toConnectionStats } from "./connection-registry.js";

/** What an owner derived about its connection at one moment. */
export type DerivedConnectionT = {
  phase: ConnectionPhaseT;
  /** Failed attempts since it last worked; 0 while connected. */
  attempt: number;
  /** When the next attempt is due (ms since epoch); set in `waiting` only. */
  nextAttemptAt: number | null;
  /** Why it is not connected; null without a reason. */
  error: { code: string; message: string } | null;
};

export type DerivedConnectionInputT = {
  /** Whether the owner keeps the connection connected. */
  desired: boolean;
  derived: DerivedConnectionT;
  /** What it connects to; null when nothing is set up or wanted. */
  target: ConnectionTargetT | null;
};

type DerivedConnectionTrackerOptionsT = {
  id: string;
  kind: ConnectionKindT;
  now?: () => number;
};

/**
 * One entry of the bridge's connection list (ADR-0014) for a connection that
 * something else owns and keeps alive: the owner derives what the connection
 * is doing from what it knows and hands it in; the tracker turns that into
 * the list's state. It remembers when a phase began, keeps the time of an
 * error while its text stays the same, counts losses and returns, and tells
 * its listeners only when something of the state changed.
 *
 * It holds no timer and calls nothing.
 */
export class DerivedConnectionTracker {
  private readonly id: string;
  private readonly kind: ConnectionKindT;
  private readonly now: () => number;
  private readonly stats: ConnectionStats;
  private readonly listeners = new Set<() => void>();
  private derived: DerivedConnectionT = {
    phase: "off",
    attempt: 0,
    nextAttemptAt: null,
    error: null,
  };
  private desired = false;
  private since: number;
  private target: ConnectionTargetT | null = null;
  private lastError: ConnectionErrorT | null = null;
  private signature = "";

  constructor(options: DerivedConnectionTrackerOptionsT) {
    this.id = options.id;
    this.kind = options.kind;
    this.now = options.now ?? Date.now;
    this.stats = new ConnectionStats({ now: this.now });
    this.since = this.now();
  }

  /** Take in what the owner knows now; listeners hear of a change. */
  apply(input: DerivedConnectionInputT): void {
    const next = input.derived;
    const now = this.now();

    for (let failed = this.derived.attempt; failed < next.attempt; failed += 1) {
      this.stats.attemptFailed(next.error?.message ?? null);
    }
    this.stats.observe(next.phase === "connected", {
      requested: !input.desired,
      error: next.error?.message ?? null,
    });

    if (next.phase !== this.derived.phase) {
      this.since = now;
    }
    if (!next.error) {
      this.lastError = null;
    } else if (
      this.lastError?.code !== next.error.code ||
      this.lastError.message !== next.error.message
    ) {
      this.lastError = { ...next.error, at: now };
    }
    this.derived = next;
    this.desired = input.desired;
    this.target = input.target;

    const signature = JSON.stringify([
      this.desired,
      next.phase,
      next.attempt,
      next.nextAttemptAt,
      this.lastError?.code ?? null,
      this.lastError?.message ?? null,
      this.target,
    ]);
    if (signature === this.signature) {
      return;
    }
    this.signature = signature;
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  getState(): ConnectionStateT {
    return {
      id: this.id,
      kind: this.kind,
      desired: this.desired,
      phase: this.derived.phase,
      since: this.since,
      target: this.target,
      attempt: this.derived.attempt,
      next_attempt_at: this.derived.nextAttemptAt,
      last_error: this.lastError,
      stats: toConnectionStats(this.stats.snapshot()),
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
