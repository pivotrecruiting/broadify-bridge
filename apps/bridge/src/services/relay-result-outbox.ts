/** A message that answers a relay command and names it. */
export type RelayAnswerT = {
  type: string;
  requestId: string;
};

type RelayResultOutboxOptionsT<T> = {
  /** Most answers kept at a time; the oldest go first. */
  maxEntries: number;
  /** After this long nobody waits for an answer any more. */
  maxAgeMs: number;
  /**
   * Whether the relay ignores a second copy of this answer. Only such an
   * answer is written again when it is merely uncertain that the first copy
   * arrived.
   */
  isSafeToRepeat: (message: T) => boolean;
  now?: () => number;
};

type HeldAnswerT<T> = {
  message: T;
  heldAt: number;
};

const keyOf = (message: RelayAnswerT): string => `${message.type}:${message.requestId}`;

/**
 * Answers to relay commands that the link could not carry.
 *
 * A command runs in the bridge whether or not the link to the relay holds.
 * When the link is down as the command finishes, its answer used to be thrown
 * away, and the relay (and the web app behind it) ran into a timeout for a
 * command that did run. The outbox keeps such answers until the next link:
 *
 * - `hold`: the answer could not be written at all.
 * - `written` / `relayAnswered` / `linkLost`: the answer was written, but the
 *   link ended before the relay gave any sign of life. It may sit in a dead
 *   socket's buffer, so it is held as well, provided a second copy is safe.
 * - `takeAll`: the next link is up; everything held goes out, in order.
 * - `claimForReplay`: the relay sent the command again and is answered from
 *   the dedupe cache; the outbox makes sure the answer goes out once.
 *
 * The outbox holds no socket and no timer; the relay client drives it.
 */
export class RelayResultOutbox<T extends RelayAnswerT> {
  private held: HeldAnswerT<T>[] = [];
  private unconfirmed: T[] = [];
  private readonly deliveredOnLink = new Set<string>();

  constructor(private readonly options: RelayResultOutboxOptionsT<T>) {}

  /** How many answers wait for the next link. */
  get size(): number {
    return this.held.length;
  }

  /** The answer could not be written: keep it for the next link. */
  hold(message: T): void {
    const key = keyOf(message);
    const entry: HeldAnswerT<T> = { message, heldAt: this.now() };
    const index = this.held.findIndex((candidate) => keyOf(candidate.message) === key);
    if (index >= 0) {
      this.held[index] = entry;
      return;
    }
    this.held.push(entry);
    while (this.held.length > this.options.maxEntries) {
      this.held.shift();
    }
  }

  /** The answer was written into the current link. */
  written(message: T): void {
    if (!this.options.isSafeToRepeat(message)) {
      return;
    }
    this.unconfirmed.push(message);
    while (this.unconfirmed.length > this.options.maxEntries) {
      this.unconfirmed.shift();
    }
  }

  /** The relay gave a sign of life: what was written before it has arrived. */
  relayAnswered(): void {
    if (this.unconfirmed.length > 0) {
      this.unconfirmed = [];
    }
  }

  /** The link ended: what the relay never reacted to is held for the next one. */
  linkLost(): void {
    const unconfirmed = this.unconfirmed;
    this.unconfirmed = [];
    this.deliveredOnLink.clear();
    for (const message of unconfirmed) {
      this.hold(message);
    }
  }

  /**
   * The next link is up: hand out everything held, oldest first. The caller
   * writes the answers; one that cannot be written is held again.
   */
  takeAll(): T[] {
    const oldestAllowed = this.now() - this.options.maxAgeMs;
    const messages = this.held
      .filter((entry) => entry.heldAt > oldestAllowed)
      .map((entry) => entry.message);
    this.held = [];
    for (const message of messages) {
      this.deliveredOnLink.add(keyOf(message));
    }
    return messages;
  }

  /**
   * The relay sent the command again and its answer is about to be written
   * from the dedupe cache.
   *
   * @returns False when the answer already went out on this link.
   */
  claimForReplay(message: T): boolean {
    const key = keyOf(message);
    if (this.deliveredOnLink.has(key)) {
      return false;
    }
    this.held = this.held.filter((entry) => keyOf(entry.message) !== key);
    return true;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}
