import { RelayResultOutbox } from "./relay-result-outbox.js";

type AnswerT = { type: string; requestId: string; note?: string };

const result = (requestId: string, note?: string): AnswerT => ({
  type: "command_result",
  requestId,
  ...(note ? { note } : {}),
});

const createOutbox = (options: { maxEntries?: number; maxAgeMs?: number } = {}) => {
  const clock = { now: 1_000_000 };
  const outbox = new RelayResultOutbox<AnswerT>({
    maxEntries: options.maxEntries ?? 10,
    maxAgeMs: options.maxAgeMs ?? 60_000,
    now: () => clock.now,
    isSafeToRepeat: (message) => message.type !== "operation_result",
  });
  return { outbox, clock };
};

describe("RelayResultOutbox", () => {
  describe("answers that could not be written", () => {
    it("hands them out once, in the order they were held", () => {
      const { outbox } = createOutbox();
      outbox.hold(result("a"));
      outbox.hold(result("b"));

      expect(outbox.takeAll()).toEqual([result("a"), result("b")]);
      expect(outbox.takeAll()).toEqual([]);
    });

    it("keeps one answer per command", () => {
      const { outbox } = createOutbox();
      outbox.hold(result("a", "first"));
      outbox.hold(result("b"));
      outbox.hold(result("a", "second"));

      expect(outbox.takeAll()).toEqual([result("a", "second"), result("b")]);
    });

    it("keeps the acceptance and the result of one operation apart, acceptance first", () => {
      const { outbox } = createOutbox();
      outbox.hold({ type: "operation_accepted", requestId: "op" });
      outbox.hold({ type: "operation_result", requestId: "op" });

      expect(outbox.takeAll().map((message) => message.type)).toEqual([
        "operation_accepted",
        "operation_result",
      ]);
    });

    it("drops the oldest when it is full", () => {
      const { outbox } = createOutbox({ maxEntries: 2 });
      outbox.hold(result("a"));
      outbox.hold(result("b"));
      outbox.hold(result("c"));

      expect(outbox.takeAll()).toEqual([result("b"), result("c")]);
    });

    it("drops what nobody waits for any more", () => {
      const { outbox, clock } = createOutbox({ maxAgeMs: 60_000 });
      outbox.hold(result("old"));
      clock.now += 30_000;
      outbox.hold(result("young"));
      clock.now += 30_000;

      expect(outbox.takeAll()).toEqual([result("young")]);
    });

    it("counts what it holds", () => {
      const { outbox } = createOutbox();
      expect(outbox.size).toBe(0);
      outbox.hold(result("a"));
      expect(outbox.size).toBe(1);
    });
  });

  describe("answers written into a link that then ended", () => {
    it("holds an answer the relay gave no sign of life after", () => {
      const { outbox } = createOutbox();
      outbox.written(result("a"));

      outbox.linkLost();

      expect(outbox.takeAll()).toEqual([result("a")]);
    });

    it("lets go of an answer once the relay was heard again", () => {
      const { outbox } = createOutbox();
      outbox.written(result("a"));
      outbox.relayAnswered();

      outbox.linkLost();

      expect(outbox.takeAll()).toEqual([]);
    });

    it("never repeats an answer that is not safe to repeat", () => {
      const { outbox } = createOutbox();
      outbox.written({ type: "operation_result", requestId: "op" });

      outbox.linkLost();

      expect(outbox.takeAll()).toEqual([]);
    });

    it("does not grow without bound on a link that stays silent", () => {
      const { outbox } = createOutbox({ maxEntries: 2 });
      outbox.written(result("a"));
      outbox.written(result("b"));
      outbox.written(result("c"));

      outbox.linkLost();

      expect(outbox.takeAll()).toEqual([result("b"), result("c")]);
    });
  });

  describe("the relay asks for a command again", () => {
    it("gives the held answer to the replay instead of delivering it twice", () => {
      const { outbox } = createOutbox();
      outbox.hold(result("a"));

      expect(outbox.claimForReplay(result("a"))).toBe(true);
      expect(outbox.takeAll()).toEqual([]);
    });

    it("skips the replay when the answer already went out on this link", () => {
      const { outbox } = createOutbox();
      outbox.hold(result("a"));
      outbox.takeAll();

      expect(outbox.claimForReplay(result("a"))).toBe(false);
    });

    it("answers a replay on the next link again", () => {
      const { outbox } = createOutbox();
      outbox.hold(result("a"));
      outbox.takeAll();
      outbox.linkLost();

      expect(outbox.claimForReplay(result("a"))).toBe(true);
    });

    it("answers a replay of a command it holds nothing for", () => {
      const { outbox } = createOutbox();

      expect(outbox.claimForReplay(result("unknown"))).toBe(true);
    });
  });
});
