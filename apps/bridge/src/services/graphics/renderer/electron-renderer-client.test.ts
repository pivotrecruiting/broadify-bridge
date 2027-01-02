import { EventEmitter } from "node:events";
import net from "node:net";
import path from "node:path";
import {
  decodeNextIpcPacket,
  encodeIpcPacket,
  type DecodedIpcPacketT,
} from "./renderer-ipc-framing.js";
import { ElectronRendererClient } from "./electron-renderer-client.js";

const mockResolveElectronBinary = jest.fn();
const mockResolveRendererEntry = jest.fn();
const mockDescribeBinary = jest.fn((p: string) => `path=${p}`);

jest.mock("./electron-renderer-launch.js", () => ({
  resolveElectronBinary: () => mockResolveElectronBinary(),
  resolveRendererEntry: () => mockResolveRendererEntry(),
  describeBinary: (p: string) => mockDescribeBinary(p),
}));

const mockGetBridgeContext = jest.fn();
jest.mock("../../bridge-context.js", () => ({
  getBridgeContext: () => mockGetBridgeContext(),
}));

const MOCK_TOKEN = Buffer.alloc(16, 0x61).toString("hex");
jest.mock("node:crypto", () => ({
  randomBytes: () => Buffer.alloc(16, 0x61),
}));

const mockSpawn = jest.fn();
jest.mock("node:child_process", () => ({
  spawn: (...args: unknown[]) => mockSpawn(...args),
}));

let mockDecodeNextIpcPacketOverride: ((buf: Buffer) => unknown) | null = null;
let mockIsIpcBufferWithinLimitOverride: ((buf: Buffer) => boolean) | null = null;
let mockEncodeIpcPacketThrow = false;

jest.mock("./renderer-ipc-framing.js", () => {
  const actual = jest.requireActual("./renderer-ipc-framing.js") as {
    encodeIpcPacket: (h: object, buf?: Buffer) => Buffer;
    appendIpcBuffer: (a: Buffer, b: Buffer) => Buffer;
    decodeNextIpcPacket: (buf: Buffer) => unknown;
    isIpcBufferWithinLimit: (buf: Buffer) => boolean;
  };
  return {
    ...actual,
    decodeNextIpcPacket: (buf: Buffer) => {
      if (mockDecodeNextIpcPacketOverride) {
        const result = mockDecodeNextIpcPacketOverride(buf);
        if (result !== undefined) return result;
      }
      return actual.decodeNextIpcPacket(buf);
    },
    isIpcBufferWithinLimit: (buf: Buffer) =>
      mockIsIpcBufferWithinLimitOverride ? mockIsIpcBufferWithinLimitOverride(buf) : actual.isIpcBufferWithinLimit(buf),
    encodeIpcPacket: (h: object, buf?: Buffer) => {
      if (mockEncodeIpcPacketThrow) {
        throw new Error("encode failed");
      }
      return actual.encodeIpcPacket(h, buf);
    },
  };
});

// Polls the logger.warn mock until a call containing `substring` appears, or the
// timeout elapses. Replaces fixed setImmediate tick counts, which race against the
// real socket round-trip under load (e.g. the full suite on CI) and flake.
async function waitForWarn(
  logger: { warn: jest.Mock },
  substring: string,
  timeoutMs = 1000,
): Promise<boolean> {
  const matched = () =>
    logger.warn.mock.calls.some((call) => String(call[0]).includes(substring));
  const deadline = Date.now() + timeoutMs;
  while (!matched() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  return matched();
}

function createMockChild(): EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: jest.Mock;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
} {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: jest.Mock;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = jest.fn();
  child.exitCode = null;
  child.signalCode = null;
  return child;
}

let clientSocket: net.Socket | null = null;

type RendererConfigureCommandT = {
  configId: string;
  width: number;
  height: number;
  fps: number;
  pixelFormat: number;
  framebusName: string;
  framebusSlotCount: number;
  framebusSize: number;
  framebusReattach?: boolean;
  layersActive?: boolean;
};

function attachMockSocketErrorHandler(socket: net.Socket): void {
  socket.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "ECONNRESET" || error.code === "ECONNREFUSED") {
      return;
    }
    throw error;
  });
}

async function initializeClientWithHandshake(
  createClient?: () => ElectronRendererClient
): Promise<ElectronRendererClient> {
  return initializeClientWithCustomHello(
    (token) => encodeIpcPacket({ type: "hello", token }),
    createClient
  );
}

async function initializeClientWithCustomHello(
  buildHelloPacket: (token: string) => Buffer,
  createClient: () => ElectronRendererClient = () => new ElectronRendererClient()
): Promise<ElectronRendererClient> {
  const client = createClient();
  mockSpawn.mockImplementation((_cmd: string, _args: string[], opts: { env?: Record<string, string> }) => {
    const child = createMockChild();
    const env = opts?.env || {};
    const port = parseInt(env.BRIDGE_GRAPHICS_IPC_PORT || "0", 10);
    const token = env.BRIDGE_GRAPHICS_IPC_TOKEN || "";

    setImmediate(() => {
      clientSocket = net.connect({ port, host: "127.0.0.1" }, () => {
        clientSocket?.write(buildHelloPacket(token));
      });
      attachMockSocketErrorHandler(clientSocket);
    });

    return child;
  });

  mockResolveElectronBinary.mockReturnValue("/path/to/electron");
  mockResolveRendererEntry.mockReturnValue("/path/to/entry");
  await client.initialize();
  return client;
}

async function readRendererConfigureCommand(): Promise<RendererConfigureCommandT> {
  const socket = clientSocket;
  if (!socket) {
    throw new Error("Client socket is not connected");
  }

  const data = await new Promise<Buffer>((resolve) => {
    socket.once("data", (chunk) => resolve(chunk));
  });
  const decoded = decodeNextIpcPacket(data) as DecodedIpcPacketT;
  if (decoded.kind !== "packet") {
    throw new Error("Expected renderer_configure packet");
  }
  return decoded.header as RendererConfigureCommandT;
}

async function readNextCommand(): Promise<Record<string, unknown>> {
  const socket = clientSocket;
  if (!socket) {
    throw new Error("Client socket is not connected");
  }

  const data = await new Promise<Buffer>((resolve) => {
    socket.once("data", (chunk) => resolve(chunk));
  });
  const decoded = decodeNextIpcPacket(data) as DecodedIpcPacketT;
  if (decoded.kind !== "packet") {
    throw new Error("Expected a command packet");
  }
  return decoded.header as Record<string, unknown>;
}

function sendRendererReadyAck(command: RendererConfigureCommandT): void {
  clientSocket?.write(
    encodeIpcPacket({
      type: "ready",
      token: MOCK_TOKEN,
      configId: command.configId,
      width: command.width,
      height: command.height,
      fps: command.fps,
      pixelFormat: command.pixelFormat,
      framebusName: command.framebusName,
      framebusSlotCount: command.framebusSlotCount,
      framebusSize: command.framebusSize,
      rendererConfigGeneration: 1,
    })
  );
}

describe("ElectronRendererClient", () => {
  let client: ElectronRendererClient;

  beforeEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
    mockDecodeNextIpcPacketOverride = null;
    mockIsIpcBufferWithinLimitOverride = null;
    mockEncodeIpcPacketThrow = false;
    mockGetBridgeContext.mockReturnValue({
      userDataDir: "/private/tmp/broadify-bridge-renderer-client-test",
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    });

    mockSpawn.mockImplementation(() => createMockChild());

    client = new ElectronRendererClient();
  });

  afterEach(async () => {
    jest.useRealTimers();
    clientSocket?.destroy();
    clientSocket = null;
  });

  describe("initialize", () => {
    it("throws when Electron binary is not found", async () => {
      mockResolveElectronBinary.mockReturnValue(null);
      await expect(client.initialize()).rejects.toThrow(
        "Electron binary not found for graphics renderer"
      );
    });

    it("throws when renderer entry is not found", async () => {
      mockResolveElectronBinary.mockReturnValue("/path/to/electron");
      mockResolveRendererEntry.mockReturnValue(null);
      await expect(client.initialize()).rejects.toThrow(
        "Electron renderer entry not found"
      );
    });

    it("initializes and completes handshake when hello received", async () => {
      const c = await initializeClientWithHandshake();
      expect(c).toBeDefined();
      expect(
        (mockSpawn.mock.calls[0]?.[2] as { env?: Record<string, string> })?.env
          ?.BRIDGE_GRAPHICS_USER_DATA_DIR
      ).toBe(
        path.join(
          "/private/tmp/broadify-bridge-renderer-client-test",
          "graphics-renderer-profile"
        )
      );
      clientSocket?.destroy();
      clientSocket = null;
      const mockChild = mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
      if (mockChild) {
        (mockChild as { exitCode: number | null }).exitCode = 0;
        (mockChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
      }
      await c.shutdown();
    });

    it("returns early when already initialized", async () => {
      const c = await initializeClientWithHandshake();
      await c.initialize();
      await c.initialize();
      clientSocket?.destroy();
      clientSocket = null;
      const mockChild = mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
      if (mockChild) {
        (mockChild as { exitCode: number | null }).exitCode = 0;
        (mockChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
      }
      await c.shutdown();
    });

    describe("spawn env", () => {
      const FRAMEBUS_ENV_KEYS = [
        "BRIDGE_FRAMEBUS_NAME",
        "BRIDGE_FRAMEBUS_SLOT_COUNT",
        "BRIDGE_FRAMEBUS_PIXEL_FORMAT",
      ] as const;
      const MEETING_SPAWN_ENV = {
        BRIDGE_FRAMEBUS_NAME: "bfy-meet-gfx-back",
        BRIDGE_FRAMEBUS_SLOT_COUNT: "3",
        BRIDGE_FRAMEBUS_PIXEL_FORMAT: "1",
      };
      const STUDIO_PROCESS_ENV = {
        BRIDGE_FRAMEBUS_NAME: "broadify-framebus-studio",
        BRIDGE_FRAMEBUS_SLOT_COUNT: "4",
        BRIDGE_FRAMEBUS_PIXEL_FORMAT: "1",
      };
      let savedEnv: Record<string, string | undefined>;

      const readProcessFrameBusEnv = (): Record<string, string | undefined> =>
        Object.fromEntries(FRAMEBUS_ENV_KEYS.map((key) => [key, process.env[key]]));
      const spawnedEnv = (call: number): Record<string, string> =>
        (mockSpawn.mock.calls[call]?.[2] as { env: Record<string, string> }).env;
      const shutdownAfterCleanExit = async (c: ElectronRendererClient) => {
        clientSocket?.destroy();
        clientSocket = null;
        const mockChild = mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
        if (mockChild) {
          (mockChild as { exitCode: number | null }).exitCode = 0;
          (mockChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
        }
        await c.shutdown();
      };

      beforeEach(() => {
        savedEnv = readProcessFrameBusEnv();
        Object.assign(process.env, STUDIO_PROCESS_ENV);
      });

      afterEach(() => {
        for (const key of FRAMEBUS_ENV_KEYS) {
          if (savedEnv[key] === undefined) {
            delete process.env[key];
          } else {
            process.env[key] = savedEnv[key];
          }
        }
      });

      it("passes its spawn env to the child on top of the inherited env and leaves process.env untouched", async () => {
        // A variable of our own proves inheritance on every platform. PATH
        // does not: Windows names it "Path", and a copy of process.env loses
        // the case-insensitive lookup.
        process.env.BROADIFY_TEST_INHERITED = "inherited";
        try {
          const c = await initializeClientWithHandshake(
            () => new ElectronRendererClient({ spawnEnv: MEETING_SPAWN_ENV })
          );

          expect(spawnedEnv(0)).toMatchObject(MEETING_SPAWN_ENV);
          expect(readProcessFrameBusEnv()).toEqual(STUDIO_PROCESS_ENV);
          // The rest of the env is still inherited, and the entries the client
          // owns itself (IPC handshake) are not up for override.
          expect(spawnedEnv(0).BROADIFY_TEST_INHERITED).toBe("inherited");
          expect(spawnedEnv(0).BRIDGE_GRAPHICS_IPC_TOKEN).toBe(MOCK_TOKEN);
          expect(spawnedEnv(0).BRIDGE_PARENT_PID).toBe(String(process.pid));
          await shutdownAfterCleanExit(c);
        } finally {
          delete process.env.BROADIFY_TEST_INHERITED;
        }
      });

      it("keeps the client's own IPC entries when the spawn env names them", async () => {
        const c = await initializeClientWithHandshake(
          () =>
            new ElectronRendererClient({
              spawnEnv: {
                ...MEETING_SPAWN_ENV,
                BRIDGE_GRAPHICS_IPC_TOKEN: "not-the-token",
                BRIDGE_PARENT_PID: "1",
              },
            })
        );

        expect(spawnedEnv(0).BRIDGE_GRAPHICS_IPC_TOKEN).toBe(MOCK_TOKEN);
        expect(spawnedEnv(0).BRIDGE_PARENT_PID).toBe(String(process.pid));
        await shutdownAfterCleanExit(c);
      });

      it("spawns with the inherited env exactly as before when built without a spawn env", async () => {
        const c = await initializeClientWithHandshake();

        const env = spawnedEnv(0);
        const clientOwnedKeys = [
          "BRIDGE_PARENT_PID",
          "BRIDGE_GRAPHICS_USER_DATA_DIR",
          "BRIDGE_GRAPHICS_IPC_PORT",
          "BRIDGE_GRAPHICS_IPC_TOKEN",
        ];
        const inherited = Object.fromEntries(
          Object.entries(env).filter(([key]) => !clientOwnedKeys.includes(key))
        );
        const expected = { ...process.env };
        delete expected.ELECTRON_RUN_AS_NODE;
        for (const key of clientOwnedKeys) {
          delete expected[key];
        }
        expect(inherited).toEqual(expected);
        expect(env).toMatchObject(STUDIO_PROCESS_ENV);
        await shutdownAfterCleanExit(c);
      });

      it("applies the spawn env again when it respawns the renderer after a crash", async () => {
        const c = await initializeClientWithHandshake(
          () => new ElectronRendererClient({ spawnEnv: MEETING_SPAWN_ENV })
        );
        // The Studio manager moved its bus in the meantime: the respawn must
        // still pin the child to this client's bus, not to the ambient one.
        process.env.BRIDGE_FRAMEBUS_NAME = "broadify-framebus-other";

        mockSpawn.mock.results[0]?.value.emit("exit", 1, "SIGABRT");
        const deadline = Date.now() + 1000;
        while (mockSpawn.mock.calls.length < 2 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 5));
        }

        expect(mockSpawn).toHaveBeenCalledTimes(2);
        expect(spawnedEnv(1)).toMatchObject(MEETING_SPAWN_ENV);
        expect(process.env.BRIDGE_FRAMEBUS_NAME).toBe("broadify-framebus-other");
        while (c.getLifecycleState() !== "ready" && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 5));
        }
        await shutdownAfterCleanExit(c);
      });
    });
  });

  describe("configureSession", () => {
    it("skips renderer_configure and logs warn when framebus config missing", async () => {
      const c = await initializeClientWithHandshake();
      const logger = mockGetBridgeContext().logger as { warn: jest.Mock };
      await c.configureSession({
        width: 1920,
        height: 1080,
        fps: 60,
        pixelFormat: 1,
        framebusName: "",
        framebusSlotCount: 0,
        framebusSize: 0,
        backgroundMode: "transparent",
      });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("FrameBus config missing")
      );
      clientSocket?.destroy();
      clientSocket = null;
      const mockChild = mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
      if (mockChild) {
        (mockChild as { exitCode: number | null }).exitCode = 0;
        (mockChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
      }
      await c.shutdown();
    });

    it("sends renderer_configure and resolves when ready received", async () => {
      const c = await initializeClientWithHandshake();
      const config = {
        width: 1920,
        height: 1080,
        fps: 60,
        pixelFormat: 1,
        framebusName: "/test-shm",
        framebusSlotCount: 2,
        framebusSize: 4096,
        backgroundMode: "transparent" as const,
      };
      const commandPromise = readRendererConfigureCommand();
      const configurePromise = c.configureSession(config);
      const command = await commandPromise;
      sendRendererReadyAck(command);
      await expect(configurePromise).resolves.toBeUndefined();
      clientSocket?.destroy();
      clientSocket = null;
      const mockChild = mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
      if (mockChild) {
        (mockChild as { exitCode: number | null }).exitCode = 0;
        (mockChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
      }
      await c.shutdown();
    });

    it("re-sends renderer_configure with framebusReattach after invalidateFrameBusAttachment", async () => {
      const c = await initializeClientWithHandshake();
      const config = {
        width: 1920,
        height: 1080,
        fps: 30,
        pixelFormat: 1,
        framebusName: "bfy-meet-gfx-front",
        framebusSlotCount: 3,
        framebusSize: 24883328,
        backgroundMode: "transparent" as const,
      };
      const firstCommandPromise = readRendererConfigureCommand();
      const firstConfigure = c.configureSession(config);
      const firstCommand = await firstCommandPromise;
      expect(firstCommand.framebusReattach).toBe(false);
      sendRendererReadyAck(firstCommand);
      await expect(firstConfigure).resolves.toBeUndefined();

      // Unchanged config is deduped - no second renderer_configure on the wire.
      await expect(c.configureSession(config)).resolves.toBeUndefined();

      // After the bus region was force-recreated (meeting engine start) the
      // invalidate must defeat the dedupe AND mark the config as a reattach.
      c.invalidateFrameBusAttachment();
      const secondCommandPromise = readRendererConfigureCommand();
      const secondConfigure = c.configureSession(config);
      const secondCommand = await secondCommandPromise;
      expect(secondCommand.framebusReattach).toBe(true);
      sendRendererReadyAck(secondCommand);
      await expect(secondConfigure).resolves.toBeUndefined();

      clientSocket?.destroy();
      clientSocket = null;
      const mockChild = mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
      if (mockChild) {
        (mockChild as { exitCode: number | null }).exitCode = 0;
        (mockChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
      }
      await c.shutdown();
    });

    it.each([
      ["POSIX leading slash", "/"],
      ["Windows local namespace", "Local\\"],
      ["Windows global namespace", "gLoBaL\\"],
    ])("accepts renderer ready with %s", async (_description, prefix) => {
      const c = await initializeClientWithHandshake();
      const commandPromise = readRendererConfigureCommand();
      const configurePromise = c.configureSession({
        width: 2560,
        height: 1440,
        fps: 60,
        pixelFormat: 1,
        framebusName: "broadify-framebus",
        framebusSlotCount: 2,
        framebusSize: 29491328,
        backgroundMode: "transparent",
      });
      const command = await commandPromise;
      clientSocket?.write(
        encodeIpcPacket({
          type: "ready",
          token: MOCK_TOKEN,
          configId: command.configId,
          width: command.width,
          height: command.height,
          fps: command.fps,
          pixelFormat: command.pixelFormat,
          framebusName: `${prefix}${command.framebusName}`,
          framebusSlotCount: command.framebusSlotCount,
          framebusSize: command.framebusSize,
          rendererConfigGeneration: 1,
        })
      );

      await expect(configurePromise).resolves.toBeUndefined();
      clientSocket?.destroy();
      clientSocket = null;
      const mockChild = mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
      if (mockChild) {
        (mockChild as { exitCode: number | null }).exitCode = 0;
        (mockChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
      }
      await c.shutdown();
    });

    it("ignores ready ACK when FrameBus metadata does not match the current config", async () => {
      const c = await initializeClientWithHandshake();
      const logger = mockGetBridgeContext().logger as { warn: jest.Mock };
      const commandPromise = readRendererConfigureCommand();
      const configurePromise = c.configureSession({
        width: 1920,
        height: 1080,
        fps: 60,
        pixelFormat: 1,
        framebusName: "/test-shm",
        framebusSlotCount: 2,
        framebusSize: 4096,
        backgroundMode: "transparent",
      });
      const command = await commandPromise;
      clientSocket?.write(
        encodeIpcPacket({
          type: "ready",
          token: MOCK_TOKEN,
          configId: command.configId,
          width: command.width,
          height: command.height,
          fps: command.fps,
          pixelFormat: command.pixelFormat,
          framebusName: "/other-shm",
          framebusSlotCount: command.framebusSlotCount,
          framebusSize: command.framebusSize,
          rendererConfigGeneration: 1,
        })
      );
      expect(
        await waitForWarn(logger, "Ignoring renderer ready for non-current config")
      ).toBe(true);

      sendRendererReadyAck(command);
      await expect(configurePromise).resolves.toBeUndefined();
      clientSocket?.destroy();
      clientSocket = null;
      const mockChild = mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
      if (mockChild) {
        (mockChild as { exitCode: number | null }).exitCode = 0;
        (mockChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
      }
      await c.shutdown();
    });
  });

  describe("setAssets", () => {
    it("returns early when not initialized", async () => {
      await client.setAssets({ a1: { filePath: "/p1", mime: "image/png" } });
    });

    it("calls sendCommand when initialized and handshake complete", async () => {
      const c = await initializeClientWithHandshake();
      await expect(
        c.setAssets({ a1: { filePath: "/p/a1.png", mime: "image/png" } })
      ).resolves.toBeUndefined();
      clientSocket?.destroy();
      clientSocket = null;
      const mockChild = mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
      if (mockChild) {
        (mockChild as { exitCode: number | null }).exitCode = 0;
        (mockChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
      }
      await c.shutdown();
    });
  });

  describe("renderLayer", () => {
    it("calls ensureReady which initializes when needed", async () => {
      mockResolveElectronBinary.mockReturnValue(null);
      await expect(
        client.renderLayer({
          layerId: "l1",
          html: "<div>test</div>",
          css: "",
          values: {},
          layout: { x: 0, y: 0, scale: 1 },
          backgroundMode: "transparent",
          width: 1920,
          height: 1080,
          fps: 60,
        })
      ).rejects.toThrow("Electron binary not found");
    });

    describe("layer canvas", () => {
      const layerInput = {
        layerId: "l1",
        html: "<div>test</div>",
        css: "",
        values: {},
        layout: { x: 0, y: 0, scale: 1 },
        backgroundMode: "transparent" as const,
        width: 1080,
        height: 1920,
        fps: 30,
        zIndex: 3,
      };

      /** Sends one layer to a configured renderer and returns the command. */
      const sendLayer = async (
        input: Parameters<ElectronRendererClient["renderLayer"]>[0],
      ): Promise<Record<string, unknown>> => {
        const c = await initializeClientWithHandshake();
        try {
          const configurePromise = readRendererConfigureCommand();
          const configPromise = c.configureSession({
            width: 1080,
            height: 1920,
            fps: 30,
            pixelFormat: 1,
            framebusName: "/test-shm",
            framebusSlotCount: 2,
            framebusSize: 4096,
            backgroundMode: "transparent",
          });
          sendRendererReadyAck(await configurePromise);
          await configPromise;

          const commandPromise = readNextCommand();
          await c.renderLayer(input);
          return await commandPromise;
        } finally {
          clientSocket?.destroy();
          clientSocket = null;
          const mockChild =
            mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
          if (mockChild) {
            (mockChild as { exitCode: number | null }).exitCode = 0;
            (mockChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
          }
          await c.shutdown();
        }
      };

      it(
        "sends create_layer without a canvas key for a layer on the baseline",
        async () => {
          const command = await sendLayer(layerInput);

          // The command the renderer process got before the field existed.
          expect(command).toStrictEqual({
            type: "create_layer",
            token: MOCK_TOKEN,
            layerId: "l1",
            html: "<div>test</div>",
            css: "",
            values: {},
            layout: { x: 0, y: 0, scale: 1 },
            backgroundMode: "transparent",
            width: 1080,
            height: 1920,
            fps: 30,
            zIndex: 3,
          });
        },
        10000,
      );

      it(
        "sends the canvas of the layer with create_layer",
        async () => {
          const command = await sendLayer({
            ...layerInput,
            canvas: { width: 1080, height: 1920 },
          });

          expect(command).toMatchObject({
            type: "create_layer",
            layerId: "l1",
            canvas: { width: 1080, height: 1920 },
          });
        },
        10000,
      );
    });
  });

  describe("updateValues", () => {
    it("calls ensureReady which initializes when needed", async () => {
      mockResolveElectronBinary.mockReturnValue(null);
      await expect(client.updateValues("l1", {})).rejects.toThrow(
        "Electron binary not found"
      );
    });
  });

  describe("updateLayout", () => {
    it("calls ensureReady which initializes when needed", async () => {
      mockResolveElectronBinary.mockReturnValue(null);
      await expect(
        client.updateLayout("l1", { x: 0, y: 0, scale: 1 })
      ).rejects.toThrow("Electron binary not found");
    });

    it(
      "sends update_layout with zIndex when provided",
      async () => {
        const c = await initializeClientWithHandshake();
        const commandPromise = readRendererConfigureCommand();
        const configPromise = c.configureSession({
          width: 1920,
          height: 1080,
          fps: 60,
          pixelFormat: 1,
          framebusName: "/test-shm",
          framebusSlotCount: 2,
          framebusSize: 4096,
          backgroundMode: "transparent",
        });
        const command = await commandPromise;
        sendRendererReadyAck(command);
        await configPromise;
        await c.updateLayout("l1", { x: 0, y: 0, scale: 1 }, 5);
        clientSocket?.destroy();
        clientSocket = null;
        const mockChild = mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
        if (mockChild) {
          (mockChild as { exitCode: number | null }).exitCode = 0;
          (mockChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
        }
        await c.shutdown();
      },
      10000
    );
  });

  describe("removeLayer", () => {
    it("calls ensureReady which initializes when needed", async () => {
      mockResolveElectronBinary.mockReturnValue(null);
      await expect(client.removeLayer("l1")).rejects.toThrow(
        "Electron binary not found"
      );
    });
  });

  describe("shutdown", () => {
    it("resolves without throwing when never initialized", async () => {
      await expect(client.shutdown()).resolves.toBeUndefined();
    });

    it("sends shutdown and cleans up when initialized", async () => {
      const c = await initializeClientWithHandshake();
      clientSocket?.destroy();
      clientSocket = null;
      const mockChild = mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
      if (mockChild) {
        (mockChild as { exitCode: number | null }).exitCode = 0;
        (mockChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
      }
      await c.shutdown();
    });
  });

  describe("onError", () => {
    it("accepts callback without throwing", () => {
      expect(() => client.onError(() => {})).not.toThrow();
    });

    it("invokes callback on renderer exit", async () => {
      const c = await initializeClientWithHandshake();
      const onError = jest.fn();
      c.onError(onError);
      const mockChild = mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
      mockChild?.emit("exit", 1, "SIGTERM");
      await new Promise((r) => setImmediate(r));
      expect(onError).toHaveBeenCalled();
      clientSocket?.destroy();
      clientSocket = null;
      if (mockChild) {
        (mockChild as { exitCode: number | null }).exitCode = 1;
        (mockChild as { signalCode: NodeJS.Signals | null }).signalCode = "SIGTERM";
      }
      await c.shutdown();
    });

    it("invokes callback when renderer sends error message", async () => {
      const c = await initializeClientWithHandshake();
      const onError = jest.fn();
      c.onError(onError);
      clientSocket?.write(
        encodeIpcPacket({
          type: "error",
          token: MOCK_TOKEN,
          message: "FrameBus init failed",
        })
      );
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setImmediate(r));
        if (onError.mock.calls.length > 0) break;
      }
      expect(onError).toHaveBeenCalledWith(expect.any(Error));
      expect((onError.mock.calls[0]?.[0] as Error).message).toBe("FrameBus init failed");
      clientSocket?.destroy();
      clientSocket = null;
      const mockChild = mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
      if (mockChild) {
        (mockChild as { exitCode: number | null }).exitCode = 0;
        (mockChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
      }
      await c.shutdown();
    });
  });

  describe("recovery", () => {
    async function waitForSpawnCount(count: number, timeoutMs = 1000): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (mockSpawn.mock.calls.length < count && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(mockSpawn.mock.calls.length).toBeGreaterThanOrEqual(count);
    }

    async function waitForLifecycleState(
      c: ElectronRendererClient,
      state: ReturnType<ElectronRendererClient["getLifecycleState"]>,
      timeoutMs = 1000,
    ): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (c.getLifecycleState() !== state && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(c.getLifecycleState()).toBe(state);
    }

    it("restarts after an abnormal renderer exit without reporting engine-level failure", async () => {
      const c = await initializeClientWithHandshake();
      const onError = jest.fn();
      c.onError(onError);
      const firstChild = mockSpawn.mock.results[0]?.value;

      firstChild?.emit("exit", 1, "SIGABRT");
      await waitForSpawnCount(2);

      await waitForLifecycleState(c, "ready");
      expect(onError).not.toHaveBeenCalled();
      const secondChild = mockSpawn.mock.results[1]?.value;
      clientSocket?.destroy();
      clientSocket = null;
      if (secondChild) {
        (secondChild as { exitCode: number | null }).exitCode = 0;
        (secondChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
      }
      await c.shutdown();
    });

    describe("layers across a renderer that ended", () => {
      const config = {
        width: 1920,
        height: 1080,
        fps: 30,
        pixelFormat: 1,
        framebusName: "/test-shm",
        framebusSlotCount: 2,
        framebusSize: 16588928,
        backgroundMode: "transparent" as const,
      };
      const layer = (layerId: string) => ({
        layerId,
        html: "<div></div>",
        css: "",
        values: { title: "first" },
        layout: { x: 0, y: 0, scale: 1 },
        backgroundMode: "transparent" as const,
        width: 1920,
        height: 1080,
        fps: 30,
        zIndex: 1,
      });

      /** Every command the renderer got, over all its processes; it acks each configure. */
      const recordCommands = () => {
        const commands: Array<Record<string, unknown>> = [];
        const attached = new Set<net.Socket>();
        const timer = setInterval(() => {
          const socket = clientSocket;
          if (!socket || attached.has(socket)) {
            return;
          }
          attached.add(socket);
          let buffer = Buffer.alloc(0);
          socket.on("data", (chunk) => {
            buffer = Buffer.concat([buffer, chunk]);
            for (;;) {
              const decoded = decodeNextIpcPacket(buffer) as DecodedIpcPacketT & {
                remaining?: Buffer;
              };
              if (decoded.kind !== "packet") {
                return;
              }
              buffer = Buffer.from(decoded.remaining ?? Buffer.alloc(0));
              const command = decoded.header as Record<string, unknown>;
              commands.push(command);
              if (command.type === "renderer_configure") {
                sendRendererReadyAck(command as unknown as RendererConfigureCommandT);
              }
            }
          });
        }, 1);
        return { commands, stop: () => clearInterval(timer) };
      };

      const waitFor = async (condition: () => boolean): Promise<void> => {
        const deadline = Date.now() + 2000;
        while (!condition() && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 5));
        }
        expect(condition()).toBe(true);
      };

      const types = (commands: Array<Record<string, unknown>>) =>
        commands.map((command) => command.type);

      const endClient = async (c: ElectronRendererClient, stop: () => void) => {
        stop();
        clientSocket?.destroy();
        clientSocket = null;
        const child = mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
        (child as { exitCode: number | null }).exitCode = 0;
        await c.shutdown();
      };

      it("shows a template with a large embedded image", async () => {
        const c = await initializeClientWithHandshake();
        const { commands, stop } = recordCommands();
        await c.configureSession(config);
        const html = `<img src="data:image/png;base64,${"A".repeat(1_500_000)}">`;
        await c.renderLayer({ ...layer("layer-1"), html });
        await waitFor(() => types(commands).includes("create_layer"));
        expect(commands.find((command) => command.type === "create_layer")?.html).toBe(html);
        await endClient(c, stop);
      });

      it("fails for a graphic that is too large, and does not bring it back after a crash", async () => {
        const c = await initializeClientWithHandshake();
        const { commands, stop } = recordCommands();
        await c.configureSession(config);
        await c.renderLayer(layer("layer-1"));
        await expect(
          c.renderLayer({ ...layer("layer-2"), html: "x".repeat(9 * 1024 * 1024) })
        ).rejects.toThrow("too large");

        await waitFor(() => types(commands).includes("create_layer"));
        commands.length = 0;
        mockSpawn.mock.results[0]?.value.emit("exit", 1, "SIGABRT");
        await waitFor(() => types(commands).includes("create_layer"));
        expect(
          commands.filter((c2) => c2.type === "create_layer").map((c2) => c2.layerId)
        ).toEqual(["layer-1"]);
        await endClient(c, stop);
      });

      it("tells the renderer that no layer is on air, and after a crash that one is", async () => {
        const c = await initializeClientWithHandshake();
        const { commands, stop } = recordCommands();
        await c.configureSession(config);
        expect(commands[0]).toMatchObject({ type: "renderer_configure", layersActive: false });
        await c.renderLayer(layer("layer-1"));
        await waitFor(() => commands.length === 2);

        commands.length = 0;
        mockSpawn.mock.results[0]?.value.emit("exit", 1, "SIGABRT");
        await waitFor(() => types(commands).includes("create_layer"));

        expect(commands[0]).toMatchObject({ type: "renderer_configure", layersActive: true });
        expect(types(commands).filter((type) => type === "create_layer")).toHaveLength(1);
        await endClient(c, stop);
      });

      it("draws the remaining layers again when the next call is a removal", async () => {
        const c = await initializeClientWithHandshake();
        const { commands, stop } = recordCommands();
        const assets = { logo: { filePath: "/assets/logo.png", mime: "image/png" } };
        await c.setAssets(assets);
        await c.configureSession(config);
        await c.renderLayer(layer("layer-1"));
        await c.renderLayer(layer("layer-2"));
        await waitFor(() => commands.length === 4);

        // Ended from outside: no recovery, the next call starts a new renderer.
        commands.length = 0;
        mockSpawn.mock.results[0]?.value.emit("exit", null, "SIGKILL");
        await c.removeLayer("layer-1");
        await waitFor(() => types(commands).includes("remove_layer"));

        expect(types(commands)).toEqual([
          "set_assets",
          "renderer_configure",
          "create_layer",
          "remove_layer",
        ]);
        expect(commands[0]).toMatchObject({ assets });
        expect(commands[1]).toMatchObject({ layersActive: true });
        expect(commands[2]).toMatchObject({ layerId: "layer-2" });
        await endClient(c, stop);
      });

      it("asks for the idle picture when the removed layer was the last one", async () => {
        const c = await initializeClientWithHandshake();
        const { commands, stop } = recordCommands();
        await c.configureSession(config);
        await c.renderLayer(layer("layer-1"));
        await waitFor(() => commands.length === 2);

        commands.length = 0;
        mockSpawn.mock.results[0]?.value.emit("exit", null, "SIGKILL");
        await c.removeLayer("layer-1");
        await waitFor(() => types(commands).includes("remove_layer"));

        expect(types(commands)).toEqual(["renderer_configure", "remove_layer"]);
        expect(commands[0]).toMatchObject({ layersActive: false });
        await endClient(c, stop);
      });

      it("sends one configure for calls at the same time, and the newest values last", async () => {
        const c = await initializeClientWithHandshake();
        const { commands, stop } = recordCommands();
        await c.configureSession(config);
        await c.renderLayer(layer("layer-1"));
        await waitFor(() => commands.length === 2);

        commands.length = 0;
        mockSpawn.mock.results[0]?.value.emit("exit", null, "SIGKILL");
        await c.updateValues("layer-1", { title: "second" });
        c.invalidateFrameBusAttachment();
        await Promise.all([
          c.configureSession(config),
          c.updateValues("layer-1", { title: "third" }),
        ]);
        await waitFor(
          () => types(commands).filter((type) => type === "update_values").length === 2,
        );

        expect(types(commands)).toEqual([
          "renderer_configure",
          "create_layer",
          "update_values",
          "renderer_configure",
          "update_values",
        ]);
        expect(commands[4]).toMatchObject({ values: { title: "third" } });
        await endClient(c, stop);
      });
    });

    it("does not recover after a clean renderer exit", async () => {
      const c = await initializeClientWithHandshake();
      const onError = jest.fn();
      c.onError(onError);
      const firstChild = mockSpawn.mock.results[0]?.value;

      firstChild?.emit("exit", 0, null);
      await new Promise((r) => setTimeout(r, 20));

      expect(mockSpawn).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(expect.any(Error));
    });

    it("uses GPU fallback on the second recovery attempt", async () => {
      const c = await initializeClientWithHandshake();
      const firstChild = mockSpawn.mock.results[0]?.value;
      firstChild?.emit("exit", 1, "SIGABRT");
      await waitForSpawnCount(2);
      await waitForLifecycleState(c, "ready");

      const secondChild = mockSpawn.mock.results[1]?.value;
      secondChild?.emit("exit", 1, "SIGABRT");
      await waitForSpawnCount(3);
      await waitForLifecycleState(c, "gpu_fallback");

      expect(
        (mockSpawn.mock.calls[2]?.[2] as { env?: Record<string, string> })?.env
          ?.BRIDGE_GRAPHICS_DISABLE_GPU
      ).toBe("1");
      expect(c.getLifecycleState()).toBe("gpu_fallback");
      const thirdChild = mockSpawn.mock.results[2]?.value;
      clientSocket?.destroy();
      clientSocket = null;
      if (thirdChild) {
        (thirdChild as { exitCode: number | null }).exitCode = 0;
        (thirdChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
      }
      await c.shutdown();
    });

    it("enters degraded mode after the recovery limit is reached", async () => {
      const c = await initializeClientWithHandshake();
      const onError = jest.fn();
      c.onError(onError);
      mockResolveElectronBinary.mockReturnValue(null);

      const firstChild = mockSpawn.mock.results[0]?.value;
      firstChild?.emit("exit", 1, "SIGABRT");

      const deadline = Date.now() + 1000;
      while (c.getLifecycleState() !== "degraded" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }

      expect(c.getLifecycleState()).toBe("degraded");
      expect(onError).toHaveBeenCalledWith(expect.any(Error));
    });
  });

  describe("child process", () => {
    it("rejects ready when child emits error", async () => {
      mockResolveElectronBinary.mockReturnValue("/path/to/electron");
      mockResolveRendererEntry.mockReturnValue("/path/to/entry");
      mockSpawn.mockImplementation(() => {
        const ch = createMockChild();
        setImmediate(() => ch.emit("error", new Error("spawn failed")));
        return ch;
      });
      const c = new ElectronRendererClient();
      await expect(c.initialize()).rejects.toThrow("spawn failed");
    });
  });

  describe("sendCommand", () => {
    it("logs and fails the call when the command cannot be encoded", async () => {
      const c = await initializeClientWithHandshake();
      mockEncodeIpcPacketThrow = true;
      const logger = mockGetBridgeContext().logger as { warn: jest.Mock };
      await expect(c.updateValues("l1", { x: 1 })).rejects.toThrow(
        "could not be sent to the renderer"
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Failed to encode command")
      );
      mockEncodeIpcPacketThrow = false;
      clientSocket?.destroy();
      clientSocket = null;
      const mockChild = mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
      if (mockChild) {
        (mockChild as { exitCode: number | null }).exitCode = 0;
        (mockChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
      }
      await c.shutdown();
    });
  });

  describe("startIpcServer", () => {
    it("rejects extra client when second socket connects", async () => {
      const c = await initializeClientWithHandshake();
      const logger = mockGetBridgeContext().logger as { warn: jest.Mock };
      const port = parseInt(
        (mockSpawn.mock.calls[0]?.[2] as { env?: Record<string, string> })?.env
          ?.BRIDGE_GRAPHICS_IPC_PORT || "0",
        10
      );
      const secondSocket = net.connect({ port, host: "127.0.0.1" });
      await new Promise<void>((resolve) => {
        secondSocket.on("close", () => resolve());
        secondSocket.on("error", () => resolve());
      });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Rejecting extra client")
      );
      secondSocket.destroy();
      clientSocket?.destroy();
      clientSocket = null;
      const mockChild = mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
      if (mockChild) {
        (mockChild as { exitCode: number | null }).exitCode = 0;
        (mockChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
      }
      await c.shutdown();
    });
  });

  describe("handleIpcData", () => {
    it("ignores message before handshake when ready sent first", async () => {
      const c = await initializeClientWithCustomHello((token) =>
        Buffer.concat([
          encodeIpcPacket({ type: "ready", token }),
          encodeIpcPacket({ type: "hello", token }),
        ])
      );
      const logger = mockGetBridgeContext().logger as { warn: jest.Mock };
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Ignoring message before handshake")
      );
      clientSocket?.destroy();
      clientSocket = null;
      const mockChild = mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
      if (mockChild) {
        (mockChild as { exitCode: number | null }).exitCode = 0;
        (mockChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
      }
      await c.shutdown();
    });

    it("logs warn on unexpected binary payload", async () => {
      const c = await initializeClientWithHandshake();
      clientSocket?.write(
        encodeIpcPacket(
          { type: "ready", token: MOCK_TOKEN, bufferLength: 3 },
          Buffer.from([1, 2, 3])
        )
      );
      const logger = mockGetBridgeContext().logger as { warn: jest.Mock };
      expect(await waitForWarn(logger, "Unexpected binary payload")).toBe(true);
      clientSocket?.destroy();
      clientSocket = null;
      const mockChild = mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
      if (mockChild) {
        (mockChild as { exitCode: number | null }).exitCode = 0;
        (mockChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
      }
      await c.shutdown();
    });

    it("logs warn on token mismatch for non-hello message", async () => {
      const c = await initializeClientWithHandshake();
      clientSocket?.write(
        encodeIpcPacket({ type: "ready", token: "wrongtoken12345678901234567890" })
      );
      const logger = mockGetBridgeContext().logger as { warn: jest.Mock };
      expect(await waitForWarn(logger, "Token mismatch on message")).toBe(true);
      clientSocket?.destroy();
      clientSocket = null;
      const mockChild = mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
      if (mockChild) {
        (mockChild as { exitCode: number | null }).exitCode = 0;
        (mockChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
      }
      await c.shutdown();
    });

    it("logs warn on unexpected frame payload", async () => {
      const c = await initializeClientWithHandshake();
      clientSocket?.write(encodeIpcPacket({ type: "frame", token: MOCK_TOKEN }));
      const logger = mockGetBridgeContext().logger as { warn: jest.Mock };
      expect(await waitForWarn(logger, "Unexpected frame payload")).toBe(true);
      clientSocket?.destroy();
      clientSocket = null;
      const mockChild = mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
      if (mockChild) {
        (mockChild as { exitCode: number | null }).exitCode = 0;
        (mockChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
      }
      await c.shutdown();
    });
  });

  describe("handleRendererOutput", () => {
    it("flushes stdout and logs parsed lines", async () => {
      const c = await initializeClientWithHandshake();
      const logger = mockGetBridgeContext().logger as { info: jest.Mock };
      const mockChild = mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
      (mockChild?.stdout as EventEmitter)?.emit("data", Buffer.from('{"level":30,"msg":"test"}\n'));
      await new Promise((r) => setImmediate(r));
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("test"));
      clientSocket?.destroy();
      clientSocket = null;
      if (mockChild) {
        (mockChild as { exitCode: number | null }).exitCode = 0;
        (mockChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
      }
      await c.shutdown();
    });

    it("flushes stderr and logs with fallback level", async () => {
      const c = await initializeClientWithHandshake();
      const logger = mockGetBridgeContext().logger as { warn: jest.Mock };
      const mockChild = mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
      (mockChild?.stderr as EventEmitter)?.emit("data", Buffer.from("stderr warning\n"));
      await new Promise((r) => setImmediate(r));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("stderr warning"));
      clientSocket?.destroy();
      clientSocket = null;
      if (mockChild) {
        (mockChild as { exitCode: number | null }).exitCode = 0;
        (mockChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
      }
      await c.shutdown();
    });
  });

  describe("getLogger", () => {
    it("uses console when getBridgeContext throws", async () => {
      const c = await initializeClientWithHandshake();
      const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});
      mockGetBridgeContext.mockImplementation(() => {
        throw new Error("no context");
      });
      await c.configureSession({
        width: 1920,
        height: 1080,
        fps: 60,
        pixelFormat: 1,
        framebusName: "",
        framebusSlotCount: 0,
        framebusSize: 0,
        backgroundMode: "transparent",
      });
      expect(consoleWarn).toHaveBeenCalled();
      consoleWarn.mockRestore();
      mockGetBridgeContext.mockReturnValue({
        logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      });
      clientSocket?.destroy();
      clientSocket = null;
      const mockChild = mockSpawn.mock.results[mockSpawn.mock.results.length - 1]?.value;
      if (mockChild) {
        (mockChild as { exitCode: number | null }).exitCode = 0;
        (mockChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
      }
      await c.shutdown();
    });
  });
});
