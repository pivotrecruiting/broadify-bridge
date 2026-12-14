import type { GraphicsOutputConnectionViewT } from "./graphics-manager.js";
import {
  createGraphicsOutputConnection,
  type GraphicsOutputConnectionSourceT,
} from "./graphics-output-connection.js";
import type { GraphicsOutputConfigT } from "./graphics-schemas.js";

const CONFIG: GraphicsOutputConfigT = {
  version: 1,
  outputKey: "key_fill_sdi",
  targets: { output1Id: "decklink-1-fill", output2Id: "decklink-1-key" },
  format: { width: 1920, height: 1080, fps: 50 },
  range: "legal",
  colorspace: "auto",
};

const stats = {
  since: 1,
  connects: 2,
  drops: 1,
  recoveries: 1,
  failedAttempts: 4,
  lastConnectedAt: 50,
  lastDropAt: 40,
  downSince: null,
  lastRecoveryMs: 10,
  longestRecoveryMs: 10,
  lastError: null,
};

const view = (
  overrides: Partial<GraphicsOutputConnectionViewT> = {}
): GraphicsOutputConnectionViewT => ({
  config: null,
  ready: false,
  configuring: false,
  lastError: null,
  supervised: null,
  ...overrides,
});

const createSource = (initial: GraphicsOutputConnectionViewT) => {
  let current = initial;
  const source: GraphicsOutputConnectionSourceT & {
    set: (next: GraphicsOutputConnectionViewT) => void;
  } = {
    getOutputConnectionView: () => current,
    onOutputConnectionChange: jest.fn(() => () => undefined),
    set: (next) => {
      current = next;
    },
  };
  return source;
};

describe("graphics output connection", () => {
  it("is off without a target when nothing is configured", () => {
    const connection = createGraphicsOutputConnection(createSource(view()), 100);

    expect(connection.getState()).toMatchObject({
      id: "graphics_output",
      kind: "graphics_output",
      desired: false,
      phase: "off",
      since: 100,
      target: null,
      attempt: 0,
      next_attempt_at: null,
      last_error: null,
    });
  });

  it("is connected with its target ports while the output is up", () => {
    const connection = createGraphicsOutputConnection(
      createSource(
        view({
          config: CONFIG,
          ready: true,
          // A stale error must not show on an output that works.
          lastError: { code: "output_helper_error", message: "old", at: 5 },
          supervised: {
            desired: true,
            phase: "connected",
            since: 700,
            config: CONFIG,
            attempt: 0,
            nextAttemptAt: null,
            lastError: null,
            stats,
          },
        })
      )
    );

    expect(connection.getState()).toMatchObject({
      desired: true,
      phase: "connected",
      since: 700,
      target: {
        kind: "graphics_output",
        output_key: "key_fill_sdi",
        output_ids: ["decklink-1-fill", "decklink-1-key"],
      },
      last_error: null,
      stats: { connects: 2, drops: 1, failed_attempts: 4 },
    });
  });

  it("waits with the next attempt and the reason while the supervisor brings it back", () => {
    const connection = createGraphicsOutputConnection(
      createSource(
        view({
          config: CONFIG,
          lastError: { code: "output_device_not_found", message: "not connected", at: 9 },
          supervised: {
            desired: true,
            phase: "waiting",
            since: 800,
            config: CONFIG,
            attempt: 3,
            nextAttemptAt: 9_000,
            lastError: null,
            stats,
          },
        })
      )
    );

    expect(connection.getState()).toMatchObject({
      desired: true,
      phase: "waiting",
      since: 800,
      attempt: 3,
      next_attempt_at: 9_000,
      last_error: { code: "output_device_not_found", message: "not connected", at: 9 },
    });
  });

  it("is connecting while the operator's own configure runs", () => {
    const connection = createGraphicsOutputConnection(
      createSource(view({ config: CONFIG, configuring: true }))
    );

    expect(connection.getState()).toMatchObject({
      desired: true,
      phase: "connecting",
      next_attempt_at: null,
    });
  });

  it("shows a saved output that nothing works on yet as off, with its target", () => {
    const connection = createGraphicsOutputConnection(
      createSource(view({ config: CONFIG }))
    );

    expect(connection.getState()).toMatchObject({
      desired: false,
      phase: "off",
      target: { output_key: "key_fill_sdi" },
    });
  });

  it("shows why an output the operator applied is off", () => {
    const connection = createGraphicsOutputConnection(
      createSource(
        view({
          lastError: { code: "output_config_error", message: "Format not supported", at: 4 },
        })
      )
    );

    expect(connection.getState()).toMatchObject({
      phase: "off",
      last_error: { code: "output_config_error", message: "Format not supported" },
    });
  });

  it("starts a new time when its phase changes without the supervisor", () => {
    jest.useFakeTimers();
    jest.setSystemTime(5_000);
    try {
      const source = createSource(view());
      const connection = createGraphicsOutputConnection(source, 100);
      expect(connection.getState().since).toBe(100);

      source.set(view({ config: CONFIG, configuring: true }));

      expect(connection.getState()).toMatchObject({ phase: "connecting", since: 5_000 });
      jest.setSystemTime(6_000);
      expect(connection.getState().since).toBe(5_000);
    } finally {
      jest.useRealTimers();
    }
  });

  it("is not switched by its id: the output has its own commands", async () => {
    const connection = createGraphicsOutputConnection(createSource(view()));

    await expect(connection.setDesired(true)).rejects.toMatchObject({
      code: "connection_not_switchable",
    });
    await expect(connection.setDesired(false)).rejects.toMatchObject({
      code: "connection_not_switchable",
    });
  });

  it("passes change notifications of the graphics manager through", () => {
    const source = createSource(view());
    const connection = createGraphicsOutputConnection(source);
    const listener = () => undefined;

    connection.subscribe(listener);

    expect(source.onOutputConnectionChange).toHaveBeenCalledWith(listener);
  });
});
