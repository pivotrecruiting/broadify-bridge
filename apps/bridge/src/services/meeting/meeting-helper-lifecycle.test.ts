import {
  nextLifecycle,
  type MeetingHelperLifecycleEventT,
  type MeetingHelperLifecycleStateT,
} from "./meeting-helper-lifecycle.js";

describe("nextLifecycle", () => {
  const table: Array<
    [
      MeetingHelperLifecycleStateT,
      Record<MeetingHelperLifecycleEventT, MeetingHelperLifecycleStateT>,
    ]
  > = [
    ["stopped", { start: "starting", ready: "stopped", fail: "stopped", exit: "stopped", stop: "stopped" }],
    ["starting", { start: "starting", ready: "running", fail: "error", exit: "error", stop: "stopped" }],
    ["running", { start: "running", ready: "running", fail: "error", exit: "error", stop: "stopped" }],
    ["error", { start: "starting", ready: "error", fail: "error", exit: "error", stop: "stopped" }],
  ];
  const cases = table.flatMap(([state, events]) =>
    Object.entries(events).map(
      ([event, next]) => [state, event as MeetingHelperLifecycleEventT, next] as const,
    ),
  );

  it.each(cases)("%s + %s -> %s", (state, event, next) => {
    expect(nextLifecycle(state, event)).toBe(next);
  });
});
