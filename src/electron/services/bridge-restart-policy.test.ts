import {
  BRIDGE_RESTART_MAX_DELAY_MS,
  BRIDGE_RESTART_STABLE_RUN_MS,
  createBridgeRestartState,
  nextBridgeRestart,
} from "./bridge-restart-policy.js";

describe("bridge restart policy", () => {
  it("waits 1 s after the first exit and doubles from there", () => {
    let state = createBridgeRestartState();
    const delays: number[] = [];
    for (let index = 0; index < 5; index += 1) {
      const next = nextBridgeRestart(state, 5_000);
      delays.push(next.delayMs);
      state = next.state;
    }

    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000]);
  });

  it("never waits longer than the maximum and never gives up", () => {
    let state = createBridgeRestartState();
    let last = nextBridgeRestart(state, 0);
    for (let index = 0; index < 50; index += 1) {
      last = nextBridgeRestart(state, 0);
      state = last.state;
    }

    expect(last.delayMs).toBe(BRIDGE_RESTART_MAX_DELAY_MS);
    expect(last.attempt).toBe(50);
  });

  it("starts with the shortest wait again after a stable run", () => {
    let state = createBridgeRestartState();
    for (let index = 0; index < 6; index += 1) {
      state = nextBridgeRestart(state, 2_000).state;
    }

    const next = nextBridgeRestart(state, BRIDGE_RESTART_STABLE_RUN_MS);

    expect(next).toMatchObject({ delayMs: 1000, attempt: 1 });
  });

  it("counts a start that never came up like a short run", () => {
    const first = nextBridgeRestart(createBridgeRestartState(), null);
    const second = nextBridgeRestart(first.state, null);

    expect([first.delayMs, second.delayMs]).toEqual([1000, 2000]);
  });
});
