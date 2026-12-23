import { CompanionError } from "./companion-errors.js";
import { FakeCompanionServer } from "./companion-fake-server.test-helper.js";
import { CompanionSatelliteSession, isSatelliteApiAtLeast } from "./companion-satellite-client.js";

const fast = { connectTimeoutMs: 500, handshakeTimeoutMs: 300, pingIntervalMs: 50, silenceTimeoutMs: 200 };

describe("CompanionSatelliteSession", () => {
  let server: FakeCompanionServer | null = null;

  afterEach(async () => {
    await server?.stop();
    server = null;
  });

  async function startServer(options: ConstructorParameters<typeof FakeCompanionServer>[0] = {}): Promise<number> {
    server = new FakeCompanionServer(options);
    return server.start();
  }

  it("opens after BEGIN and CAPS and reads version, API and subscriptions", async () => {
    const port = await startServer({ subscriptions: true });
    const session = await CompanionSatelliteSession.open("127.0.0.1", port, fast);
    expect(session.hello).toEqual({ companionVersion: "5.1.5", apiVersion: "1.17.0", subscriptions: true });
    session.close();
  });

  it("reports switched-off subscriptions", async () => {
    const port = await startServer({ subscriptions: false });
    const session = await CompanionSatelliteSession.open("127.0.0.1", port, fast);
    expect(session.hello.subscriptions).toBe(false);
    session.close();
  });

  it("opens after BEGIN alone for an API before 1.10, which has no CAPS", async () => {
    const port = await startServer({ apiVersion: "1.7.0" });
    const session = await CompanionSatelliteSession.open("127.0.0.1", port, fast);
    expect(session.hello).toEqual({ companionVersion: "5.1.5", apiVersion: "1.7.0", subscriptions: null });
    session.close();
  });

  it("fails as unreachable when nothing listens, and as timeout without a handshake", async () => {
    const port = await startServer();
    await server!.stop();
    await expect(CompanionSatelliteSession.open("127.0.0.1", port, fast)).rejects.toMatchObject({ code: "companion_unreachable" });

    const mutePort = await startServer({ mute: true });
    await expect(CompanionSatelliteSession.open("127.0.0.1", mutePort, fast)).rejects.toMatchObject({ code: "companion_timeout" });
  });

  it("pings while open and stays up as long as Companion answers", async () => {
    const port = await startServer();
    const session = await CompanionSatelliteSession.open("127.0.0.1", port, fast);
    const lost = jest.fn();
    session.onLost(lost);
    await server!.waitFor(() => server!.received.filter((line) => line.startsWith("PING")).length >= 5);
    expect(lost).not.toHaveBeenCalled();
    expect(session.isOpen()).toBe(true);
    session.close();
  });

  it("is lost when Companion stops answering", async () => {
    const port = await startServer({ silent: true });
    const session = await CompanionSatelliteSession.open("127.0.0.1", port, fast);
    const error = await new Promise<CompanionError>((resolve) => session.onLost(resolve));
    expect(error.code).toBe("companion_timeout");
    expect(session.isOpen()).toBe(false);
  });

  it("is lost when Companion closes the connection, and says QUIT when it is closed on purpose", async () => {
    const port = await startServer();
    const dropped = await CompanionSatelliteSession.open("127.0.0.1", port, fast);
    const lostDrop = new Promise<CompanionError>((resolve) => dropped.onLost(resolve));
    server!.dropClients();
    expect((await lostDrop).code).toBe("companion_unreachable");

    const closed = await CompanionSatelliteSession.open("127.0.0.1", port, fast);
    const lost = jest.fn();
    closed.onLost(lost);
    closed.close();
    await server!.waitFor(() => server!.received.includes("QUIT"));
    expect(lost).not.toHaveBeenCalled();
    expect(() => closed.send("ADD-SUB", {})).toThrow(expect.objectContaining({ code: "companion_not_connected" }));
  });

  it("hands Companion's messages to listeners", async () => {
    const port = await startServer({ buttons: { "1/0/0": { text: "Go" } } });
    const session = await CompanionSatelliteSession.open("127.0.0.1", port, fast);
    const commands: string[] = [];
    session.onMessage((message) => commands.push(message.command));
    session.send("ADD-SUB", { SUBID: "a", LOCATION: "1/0/0", TEXT: true });
    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (commands.includes("SUB-STATE")) {
          clearInterval(check);
          resolve();
        }
      }, 5);
    });
    expect(commands).toEqual(["ADD-SUB", "SUB-STATE"]);
    session.close();
  });
});

describe("isSatelliteApiAtLeast", () => {
  it("compares semver parts as numbers", () => {
    expect(isSatelliteApiAtLeast("1.10.0", "1.10.0")).toBe(true);
    expect(isSatelliteApiAtLeast("1.17.0", "1.10.0")).toBe(true);
    expect(isSatelliteApiAtLeast("1.9.2", "1.10.0")).toBe(false);
    expect(isSatelliteApiAtLeast(null, "1.0.0")).toBe(false);
  });
});
