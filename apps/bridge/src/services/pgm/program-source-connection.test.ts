import type { PgmSourceConnectionSnapshotT } from "./pgm-helper-manager.js";
import type { PgmSourceFileT } from "./pgm-source-store.js";
import {
  createProgramSourceConnection,
  PROGRAM_SOURCE_CONNECTION_ID,
  type ProgramSourceConnectionSourceT,
} from "./program-source-connection.js";

const INPUT = { kind: "uvc", stable_key: "cam-1", display_name: "Camera" } as const;

const stats = {
  since: 1,
  connects: 2,
  drops: 1,
  recoveries: 1,
  failedAttempts: 3,
  lastConnectedAt: 50,
  lastDropAt: 40,
  downSince: null,
  lastRecoveryMs: 10,
  longestRecoveryMs: 10,
  lastError: null,
};

const snapshot = (
  overrides: Partial<PgmSourceConnectionSnapshotT> = {}
): PgmSourceConnectionSnapshotT => ({
  desired: false,
  phase: "off",
  since: 100,
  config: null,
  attempt: 0,
  nextAttemptAt: null,
  lastError: null,
  stats,
  ...overrides,
});

const createSource = (
  current: PgmSourceConnectionSnapshotT,
  saved: PgmSourceFileT = { version: 1, input: null, profile: "auto" }
): ProgramSourceConnectionSourceT => ({
  getSourceConnectionSnapshot: () => current,
  getSource: () => saved,
  onSourceConnectionChange: jest.fn(() => () => undefined),
});

describe("program source connection", () => {
  it("is off without a target when no source was ever selected", () => {
    const connection = createProgramSourceConnection(createSource(snapshot()));

    expect(connection.id).toBe(PROGRAM_SOURCE_CONNECTION_ID);
    expect(connection.kind).toBe("program_source");
    expect(connection.getState()).toMatchObject({
      id: "program_source",
      kind: "program_source",
      desired: false,
      phase: "off",
      target: null,
      attempt: 0,
      next_attempt_at: null,
      last_error: null,
    });
  });

  it("shows the selected source while it is connected", () => {
    const connection = createProgramSourceConnection(
      createSource(snapshot({ desired: true, phase: "connected", since: 500, config: { input: { ...INPUT }, profile: "lan" } }))
    );

    expect(connection.getState()).toMatchObject({
      desired: true,
      phase: "connected",
      since: 500,
      target: { kind: "program_source", input_kind: "uvc", stable_key: "cam-1", display_name: "Camera" },
      stats: { connects: 2, drops: 1, recoveries: 1, failed_attempts: 3 },
    });
  });

  it("says what it waits for, with the attempt, the next one and the reason", () => {
    const connection = createProgramSourceConnection(
      createSource(
        snapshot({
          desired: true,
          phase: "waiting",
          config: { input: { ...INPUT }, profile: "lan" },
          attempt: 2,
          nextAttemptAt: 9000,
          lastError: { code: "device_in_use", message: "The camera is used by another application.", at: 800 },
        })
      )
    );

    expect(connection.getState()).toMatchObject({
      desired: true,
      phase: "waiting",
      attempt: 2,
      next_attempt_at: 9000,
      last_error: { code: "device_in_use", message: "The camera is used by another application.", at: 800 },
    });
  });

  it("shows the saved source before the bridge restored it", () => {
    const connection = createProgramSourceConnection(
      createSource(snapshot(), { version: 1, input: { ...INPUT }, profile: "auto" })
    );

    expect(connection.getState()).toMatchObject({
      desired: false,
      phase: "off",
      target: { kind: "program_source", input_kind: "uvc", stable_key: "cam-1", display_name: "Camera" },
    });
  });

  it("is switched by its own commands, not by the connection list", async () => {
    const connection = createProgramSourceConnection(createSource(snapshot()));

    await expect(connection.setDesired(true)).rejects.toMatchObject({ code: "connection_not_switchable" });
    await expect(connection.setDesired(false)).rejects.toMatchObject({ code: "connection_not_switchable" });
  });

  it("hands the registry's listener on to the manager", () => {
    const source = createSource(snapshot());
    const listener = jest.fn();

    createProgramSourceConnection(source).subscribe(listener);

    expect(source.onSourceConnectionChange).toHaveBeenCalledWith(listener);
  });
});
