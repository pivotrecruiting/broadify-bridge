import { buttonFromSubState, scanCompanionButtons } from "./companion-button-scanner.js";
import { FakeCompanionServer } from "./companion-fake-server.test-helper.js";
import { parseSatelliteLine } from "./companion-satellite-codec.js";
import { CompanionSatelliteSession } from "./companion-satellite-client.js";

const LIST = { max_pages: 10, rows: 4, columns: 8 };

describe("scanCompanionButtons against a fake Companion", () => {
  let server: FakeCompanionServer | null = null;
  let session: CompanionSatelliteSession | null = null;

  afterEach(async () => {
    session?.close();
    session = null;
    await server?.stop();
    server = null;
  });

  async function open(options: ConstructorParameters<typeof FakeCompanionServer>[0]): Promise<CompanionSatelliteSession> {
    server = new FakeCompanionServer(options);
    const port = await server.start();
    session = await CompanionSatelliteSession.open("127.0.0.1", port, { pingIntervalMs: 1000, silenceTimeoutMs: 5000 });
    return session;
  }

  it("lists the non-empty buttons with text and colours, and removes every subscription", async () => {
    const open1 = await open({
      buttons: {
        "1/0/0": { text: "Intro", color: "#FF0000", textColor: "#FFFFFF" },
        "1/2/7": { text: "Ü-Wagen 2", color: "#00ff00", textColor: "#000000" },
        "2/1/3": { text: "", color: "#123456" },
        "5/3/0": { text: "Spät" },
      },
    });

    const result = await scanCompanionButtons(open1, LIST);

    expect(result.buttons).toEqual([
      { page: 1, row: 0, column: 0, type: "button", text: "Intro", color: "#ff0000", text_color: "#ffffff" },
      { page: 1, row: 2, column: 7, type: "button", text: "Ü-Wagen 2", color: "#00ff00", text_color: "#000000" },
      { page: 2, row: 1, column: 3, type: "button", text: "", color: "#123456", text_color: "#ffffff" },
      { page: 5, row: 3, column: 0, type: "button", text: "Spät", color: "#000000", text_color: "#ffffff" },
    ]);
    // Pages 3 and 4 are empty, page 5 is not; it stops after 6, 7, 8.
    expect(result.pages_scanned).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(result.complete).toBe(true);
    expect(result).toMatchObject({ rows: 4, columns: 8 });

    await server!.waitFor(() => server!.activeSubscriptions() === 0);
    const added = server!.received.filter((line) => line.startsWith("ADD-SUB"));
    expect(added).toHaveLength(8 * 32);
    expect(parseSatelliteLine(added[0]).params).toEqual({ SUBID: "broadify-1-0-0", LOCATION: "1/0/0", TEXT: "1", COLORS: "hex" });
  });

  it("stops after three empty pages and at max_pages", async () => {
    const empty = await open({ buttons: {} });
    expect((await scanCompanionButtons(empty, LIST)).pages_scanned).toEqual([1, 2, 3]);
    expect((await scanCompanionButtons(empty, { ...LIST, max_pages: 2 })).pages_scanned).toEqual([1, 2]);
  });

  it("refuses when Companion has subscriptions switched off", async () => {
    const off = await open({ subscriptions: false });
    await expect(scanCompanionButtons(off, LIST)).rejects.toMatchObject({ code: "companion_subscriptions_disabled" });
    expect(server!.received.some((line) => line.startsWith("ADD-SUB"))).toBe(false);
  });

  it("reports an incomplete scan when the time budget runs out", async () => {
    const slow = await open({ buttons: { "1/0/0": { text: "A" } } });
    let clock = 0;
    const result = await scanCompanionButtons(slow, LIST, {
      budgetMs: 1000,
      now: () => {
        clock += 600;
        return clock;
      },
    });
    expect(result.complete).toBe(false);
  });
});

describe("buttonFromSubState", () => {
  const at = { page: 1, row: 0, column: 0 };
  it("treats no text on black as an empty location, and keeps page buttons", () => {
    expect(buttonFromSubState(at, parseSatelliteLine('SUB-STATE SUBID="x" TYPE="BUTTON" COLOR="#000000" TEXT=""'))).toBeNull();
    expect(buttonFromSubState(at, parseSatelliteLine('SUB-STATE SUBID="x" TYPE="PAGEUP" COLOR="#000000"'))).toMatchObject({
      type: "pageup",
      text: "",
    });
  });
});
