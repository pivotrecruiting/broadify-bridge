/**
 * Compatibility net: every payload the released web app sends for a meeting_*
 * command (fixtures/web-meeting-command-payloads.json) must pass the payload
 * validation of the command handler - the schema the handler really applies,
 * not a copy of the wiring. Web app and bridge ship independently, so a
 * schema that starts to reject one of these payloads breaks that web app.
 *
 * Validation only: `parseRelayPayload` is wrapped to stop a command right
 * after its payload was accepted, so nothing behind it runs. A command whose
 * handler takes no payload has nothing to validate; it runs against
 * stand-ins and must not answer "Invalid payload".
 */
import { readFileSync } from "node:fs";
import path from "node:path";

class MockPayloadAccepted extends Error {}

jest.mock("../relay-command-schemas.js", () => {
  const actual = jest.requireActual<typeof import("../relay-command-schemas.js")>(
    "../relay-command-schemas.js",
  );
  return {
    ...actual,
    parseRelayPayload: (...args: Parameters<typeof actual.parseRelayPayload>) => {
      actual.parseRelayPayload(...args);
      throw new MockPayloadAccepted();
    },
  };
});

// Stand-ins: a running engine whose helper answers every request with {}
// (so meeting_recording_toggle finds no recording and validates its start
// payload), and a manager whose notes and publishes go nowhere.
jest.mock("./meeting-helper-manager.js", () => {
  const client = new Proxy({}, { get: () => async () => ({}) });
  const calls: Record<string, () => unknown> = {
    getClient: () => client,
    isRunning: () => true,
  };
  return {
    meetingHelperManager: new Proxy(
      {},
      { get: (_target, name: string) => calls[name] ?? (() => undefined) },
    ),
  };
});
jest.mock("./meeting-graphics-manager.js", () => ({
  meetingBackGraphicsManager: { getStatus: () => ({ layers: [] }) },
  meetingFrontGraphicsManager: {},
}));
jest.mock("./meeting-media-service.js", () => ({
  meetingMediaService: {
    listAssets: async () => [],
    renderingStatus: async () => ({}),
  },
}));
// Never reached (they sit behind a validated payload); mocked so that a
// handler change cannot open a dialog, press keys or reach the network from
// this test.
jest.mock("./meeting-recording-dialog.js", () => ({}));
jest.mock("./meeting-call-control.js", () => ({}));
jest.mock("./media-download.js", () => ({}));
jest.mock("./background-image-store.js", () => ({}));
// Loads a native module by `import.meta.url`, which Jest cannot compile.
jest.mock("../graphics/framebus/framebus-client.js", () => ({}));

import { RELAY_COMMAND_ALLOWLIST } from "../relay-command-allowlist.js";
import {
  handleMeetingCommand,
  isMeetingCommand,
} from "./meeting-command-handler.js";

type GoldenCaseT = { case: string; payload?: Record<string, unknown> };
type GoldenFileT = {
  not_sent: Record<string, string>;
  commands: Record<string, GoldenCaseT[]>;
};

// Jest runs from the repo root (ts-jest compiles to CJS, no import.meta).
const GOLDEN_PATH = path.join(
  process.cwd(),
  "apps/bridge/src/services/meeting/fixtures/web-meeting-command-payloads.json",
);
const golden = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as GoldenFileT;

/**
 * Commands whose handler reads no payload. Giving one of them a schema is
 * fine: move it out of this list, and its golden cases are validated.
 */
const COMMANDS_WITHOUT_PAYLOAD_SCHEMA = new Set([
  "meeting_camera_list",
  "meeting_camera_stop",
  "meeting_keyer_get",
  "meeting_keyer_reset",
  "meeting_media_list",
  "meeting_media_rendering_status",
  "meeting_recording_microphones",
  "meeting_recording_status",
  "meeting_recording_stop",
  "meeting_screen_list",
  "meeting_screen_stop",
]);

/**
 * "validated": the handler's schema accepted the payload. "no schema": the
 * handler ran without validating one. Rejects when the payload is refused.
 */
async function validate(
  command: string,
  payload: Record<string, unknown> | undefined,
): Promise<"validated" | "no schema"> {
  try {
    await handleMeetingCommand(command, payload);
    return "no schema";
  } catch (error: unknown) {
    if (error instanceof MockPayloadAccepted) {
      return "validated";
    }
    throw error;
  }
}

describe("payloads of the released web app (golden file)", () => {
  const cases = Object.entries(golden.commands).flatMap(([command, entries]) =>
    entries.map((entry) => ({ command, ...entry })),
  );

  it.each(cases)("$command accepts: $case", async ({ command, payload }) => {
    await expect(validate(command, payload)).resolves.toBe(
      COMMANDS_WITHOUT_PAYLOAD_SCHEMA.has(command) ? "no schema" : "validated",
    );
  });

  it("covers every meeting command of the relay allowlist", () => {
    // A new meeting command needs a decision here: the payload the web app
    // sends for it, or an entry in `not_sent` until a web app sends it.
    expect(
      [...Object.keys(golden.commands), ...Object.keys(golden.not_sent)].sort(),
    ).toEqual(RELAY_COMMAND_ALLOWLIST.filter(isMeetingCommand).sort());
  });

  it("would catch a rejected payload (the net itself works)", async () => {
    await expect(
      validate("meeting_engine_stop", { not_a_field: true }),
    ).rejects.toThrow("Invalid payload for meeting_engine_stop");
    await expect(
      validate("meeting_recording_toggle", { codec: 7 }),
    ).rejects.toThrow("Invalid payload for meeting_recording_toggle");
  });
});
