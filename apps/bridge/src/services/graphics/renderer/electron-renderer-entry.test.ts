/**
 * Smoke tests for electron-renderer-entry.
 *
 * The entry runs as a separate Electron process and is not easily unit-tested.
 * These tests verify the module loads and key dependencies are wired correctly
 * when electron and related modules are mocked.
 */
import type { DecodedIpcPacketT } from "./renderer-ipc-framing.js";

/** Zod-style safeParse result for RendererConfigureSchema mock */
type SafeParseResult<T = unknown> =
  | { success: true; data: T }
  | { success: false; error?: unknown };

/** Minimal FrameBus module shape for loadFrameBusModule mock */
type FrameBusModuleMock = { createWriter: (opts?: unknown) => unknown } | null;

const mockApp = {
  commandLine: { appendSwitch: jest.fn() },
  disableHardwareAcceleration: jest.fn(),
  dock: { hide: jest.fn() },
  on: jest.fn(),
  quit: jest.fn(),
};
const mockStopPainting = jest.fn();
const mockDestroy = jest.fn();
const mockExecuteJS = jest.fn().mockResolvedValue(undefined);
const mockInvalidate = jest.fn();
const mockStartPainting = jest.fn();
const mockSetFrameRate = jest.fn();
// No default implementation on purpose: an unconfigured capturePage resolves
// to undefined, so writeCapturedWindowFrame throws internally and reports
// failure — exactly how this harness behaved before capturePage existed.
const mockCapturePage = jest.fn();
// Default: no clamp. Windows-specific clamping is opted into per test.
const mockGetContentSize = jest.fn<number[] | undefined, []>(() => undefined);
const mockSetContentSize = jest.fn();
let lastDidFinishLoadHandler: (() => void) | null = null;
const paintHandlers: Array<(event: unknown, dirty: unknown, image: unknown) => void> = [];
const renderProcessGoneHandlers: Array<
  (event: unknown, details: { reason: string }) => void
> = [];
const unresponsiveHandlers: Array<() => void> = [];
const responsiveHandlers: Array<() => void> = [];

const mockSession = {
  setPermissionRequestHandler: jest.fn(),
  setPermissionCheckHandler: jest.fn(),
  webRequest: { onBeforeRequest: jest.fn() },
};
const mockSetWindowOpenHandler = jest.fn();

const mockBrowserWindow = jest.fn().mockImplementation(
  (options?: { width?: number; height?: number }) => {
  let contentSize = [options?.width ?? 1920, options?.height ?? 1080];
  const loadURLImpl = jest.fn().mockImplementation(() => {
    setImmediate(() => {
      if (lastDidFinishLoadHandler) lastDidFinishLoadHandler();
    });
    return Promise.resolve();
  });
  const onceImpl = jest.fn((ev: string, fn: () => void) => {
    if (ev === "did-finish-load") lastDidFinishLoadHandler = fn;
  });
  const webContents = {
    session: mockSession,
    setWindowOpenHandler: mockSetWindowOpenHandler,
    on: jest.fn((ev: string, fn: (event: unknown, dirty: unknown, image: unknown) => void) => {
      if (ev === "paint") paintHandlers.push(fn);
      if (ev === "render-process-gone") {
        renderProcessGoneHandlers.push(
          fn as unknown as (event: unknown, details: { reason: string }) => void
        );
      }
    }),
    once: onceImpl,
    loadURL: loadURLImpl,
    executeJavaScript: mockExecuteJS,
    invalidate: mockInvalidate,
    startPainting: mockStartPainting,
    stopPainting: mockStopPainting,
    setFrameRate: mockSetFrameRate,
    capturePage: (...args: unknown[]) => (mockCapturePage as jest.Mock)(...args),
    isDestroyed: () => false,
    isPainting: () => true,
  };
  return {
    webContents,
    on: jest.fn((ev: string, fn: () => void) => {
      if (ev === "unresponsive") unresponsiveHandlers.push(fn);
      if (ev === "responsive") responsiveHandlers.push(fn);
    }),
    loadURL: loadURLImpl,
    isDestroyed: jest.fn().mockReturnValue(false),
    destroy: mockDestroy,
    getContentSize: () => mockGetContentSize() ?? contentSize,
    setContentSize: (...args: unknown[]) => {
      contentSize = [args[0] as number, args[1] as number];
      return (mockSetContentSize as jest.Mock)(...args);
    },
  };
});
const mockProtocol = {
  registerSchemesAsPrivileged: jest.fn(),
  registerFileProtocol: jest.fn(),
};

jest.mock("electron", () => ({
  app: mockApp,
  BrowserWindow: mockBrowserWindow,
  protocol: mockProtocol,
}));

const mockPinoInfo = jest.fn();
const mockPinoWarn = jest.fn();
const mockPinoError = jest.fn();
const mockPinoDebug = jest.fn();
jest.mock("pino", () => () => ({
  info: (...args: unknown[]) => mockPinoInfo(...args),
  warn: (...args: unknown[]) => mockPinoWarn(...args),
  error: (...args: unknown[]) => mockPinoError(...args),
  debug: (...args: unknown[]) => mockPinoDebug(...args),
}));

const mockCreateConnection = jest.fn();
jest.mock("node:net", () => ({
  createConnection: (...args: unknown[]) => (mockCreateConnection as jest.Mock)(...args),
}));

const mockLoadFrameBusModule = jest.fn<FrameBusModuleMock, []>(() => null);
jest.mock("../framebus/framebus-client.js", () => ({
  loadFrameBusModule: (...args: unknown[]) => (mockLoadFrameBusModule as jest.Mock)(...args),
  type: {},
}));

jest.mock("./electron-renderer-dom-runtime.js", () => ({
  buildSingleWindowDocument: jest.fn(() => "<html></html>"),
}));

const mockSafeParse = jest.fn<SafeParseResult, [unknown]>(() => ({ success: false }));
jest.mock("./renderer-config-schema.js", () => ({
  RendererConfigureSchema: {
    safeParse: (...args: unknown[]) => (mockSafeParse as jest.Mock)(...args),
  },
}));

const mockDecodeNextIpcPacket = jest.fn<DecodedIpcPacketT, [Buffer]>(() => ({
  kind: "incomplete",
}));
const mockAppendIpcBuffer = jest.fn((a: Buffer, b: Buffer) => Buffer.concat([a, b]));
const mockEncodeIpcPacket = jest.fn((h: object) => Buffer.from(JSON.stringify(h)));
const mockIsIpcBufferWithinLimit = jest.fn(() => true);
jest.mock("./renderer-ipc-framing.js", () => ({
  appendIpcBuffer: (...args: unknown[]) => (mockAppendIpcBuffer as jest.Mock)(...args),
  decodeNextIpcPacket: (...args: unknown[]) => (mockDecodeNextIpcPacket as jest.Mock)(...args),
  encodeIpcPacket: (...args: unknown[]) => (mockEncodeIpcPacket as jest.Mock)(...args),
  isIpcBufferWithinLimit: (...args: unknown[]) =>
    (mockIsIpcBufferWithinLimit as jest.Mock)(...args),
}));

let enqueueSerialPending: Promise<unknown> = Promise.resolve();
const mockEnqueue = jest.fn().mockImplementation((fn: () => Promise<unknown>) => {
  enqueueSerialPending = enqueueSerialPending.then(() => fn(), () => fn());
  return enqueueSerialPending;
});
jest.mock("./async-serial-queue.js", () => ({
  AsyncSerialQueue: jest.fn().mockImplementation(() => ({
    enqueue: (...args: unknown[]) => (mockEnqueue as jest.Mock)(...args),
  })),
}));

jest.mock("./graphics-pixel-utils.js", () => ({
  bgraToRgba: jest.fn((b: Buffer) => b),
  downsampleRgbaBox: jest.fn(
    (
      _buffer: Buffer,
      _sourceWidth: number,
      _sourceHeight: number,
      targetWidth: number,
      targetHeight: number,
    ) => Buffer.alloc(targetWidth * targetHeight * 4, 0x44)
  ),
  resampleRgbaBilinear: jest.fn(
    (
      _buffer: Buffer,
      _sourceWidth: number,
      _sourceHeight: number,
      targetWidth: number,
      targetHeight: number,
    ) => Buffer.alloc(targetWidth * targetHeight * 4, 0x55)
  ),
}));

describe("electron-renderer-entry", () => {
  const originalEnv = process.env;
  const validFrameBusConfig = {
    width: 1920,
    height: 1080,
    fps: 30,
    pixelFormat: 1,
    framebusName: "/test-shm",
    framebusSlotCount: 2,
    framebusSize: 16588928,
    backgroundMode: "transparent" as const,
  };
  const validLayerPayload = {
    layerId: "layer-1",
    html: "<div>test</div>",
    css: "",
    values: {},
    bindings: {},
    layout: { x: 0, y: 0, scale: 1 },
    backgroundMode: "transparent",
    zIndex: 0,
    width: 1920,
    height: 1080,
    fps: 30,
  };

  async function bootRendererWithPackets(
    packets: Array<Record<string, unknown>>,
    config: Record<string, unknown> = validFrameBusConfig,
  ): Promise<void> {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockSafeParse.mockReturnValue({ success: true, data: config });
    for (const packet of packets) {
      mockDecodeNextIpcPacket.mockReturnValueOnce({
        kind: "packet" as const,
        header: { token: "test-token", ...packet },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      });
    }
    mockDecodeNextIpcPacket.mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    const readyHandler = mockApp.on.mock.calls.find(
      ([event]) => event === "ready"
    )?.[1] as (() => void) | undefined;
    readyHandler?.();
    connectionCallback!();
    for (const handlerPacket of packets) {
      void handlerPacket;
      dataHandlers[0](Buffer.alloc(10));
    }
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  }

  async function bootRendererWithLayer(config: {
    width: number;
    height: number;
    fps: number;
    pixelFormat: number;
    framebusName: string;
    framebusSlotCount: number;
    framebusSize: number;
    backgroundMode: "transparent" | "green";
  }): Promise<{ writeFrame: jest.Mock }> {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = config.framebusName;
    mockSafeParse.mockReturnValue({ success: true, data: config });
    const writeFrame = jest.fn();
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: config.framebusName,
        size: config.framebusSize,
        header: {
          width: config.width,
          height: config.height,
          fps: config.fps,
          slotCount: config.framebusSlotCount,
          pixelFormat: config.pixelFormat,
        },
        writeFrame,
        close: jest.fn(),
      }),
    });
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "renderer_configure", token: "test-token", ...config },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "create_layer",
          token: "test-token",
          layerId: "layer-1",
          html: "<div>test</div>",
          css: "",
          values: {},
          layout: { x: 0, y: 0, scale: 1 },
          backgroundMode: config.backgroundMode,
          width: config.width,
          height: config.height,
          fps: config.fps,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    return { writeFrame };
  }

  function makeImage(
    width: number,
    height: number,
    fill: number,
    includeResize = true,
  ): {
    getSize: () => { width: number; height: number };
    isEmpty: () => boolean;
    toBitmap: jest.Mock<Buffer, []>;
    resize?: jest.Mock;
  } {
    const image = {
      getSize: () => ({ width, height }),
      isEmpty: () => false,
      toBitmap: jest.fn(() => Buffer.alloc(width * height * 4, fill)),
    };
    if (!includeResize) {
      return image;
    }
    return {
      ...image,
      resize: jest.fn(({ width: nextWidth, height: nextHeight }) =>
        makeImage(nextWidth, nextHeight, fill, false)
      ),
    };
  }

  // Real-timer hygiene: the module under test arms real timers (captured-frame
  // retries at 120/300/700ms, the 1s FrameBus heartbeat) that individual tests
  // historically never cleared. Each test imports a FRESH module instance, but
  // stale instances' timers keep firing into later tests and reach the shared
  // factory mocks - under the name-aware writer compare that recreates writers
  // and inflates call counts, flakily on slow CI runners. Track every timer a
  // test arms and clear them all afterwards.
  const trackedTimerHandles: Array<ReturnType<typeof setTimeout>> = [];
  const realSetTimeout = global.setTimeout;
  const realSetInterval = global.setInterval;

  beforeAll(() => {
    process.setMaxListeners(80);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    jest.resetModules();
    const trackingSetTimeout = ((
      fn: Parameters<typeof setTimeout>[0],
      ms?: number,
      ...args: unknown[]
    ) => {
      const handle = realSetTimeout(fn, ms, ...(args as []));
      trackedTimerHandles.push(handle);
      return handle;
    }) as typeof setTimeout;
    trackingSetTimeout.__promisify__ = realSetTimeout.__promisify__;
    global.setTimeout = trackingSetTimeout;
    const trackingSetInterval = ((
      fn: Parameters<typeof setInterval>[0],
      ms?: number,
      ...args: unknown[]
    ) => {
      const handle = realSetInterval(fn, ms, ...(args as []));
      trackedTimerHandles.push(handle);
      return handle;
    }) as typeof setInterval;
    trackingSetInterval.__promisify__ = realSetInterval.__promisify__;
    global.setInterval = trackingSetInterval;
    enqueueSerialPending = Promise.resolve();
    lastDidFinishLoadHandler = null;
    paintHandlers.length = 0;
    renderProcessGoneHandlers.length = 0;
    unresponsiveHandlers.length = 0;
    responsiveHandlers.length = 0;
    mockGetContentSize.mockReturnValue(undefined);
    mockSetContentSize.mockReset();
    mockDecodeNextIpcPacket.mockReturnValue({ kind: "incomplete" as const });
    mockIsIpcBufferWithinLimit.mockReturnValue(true);
    mockSafeParse.mockReturnValue({ success: false });
    mockLoadFrameBusModule.mockReturnValue(null);
    mockExecuteJS.mockResolvedValue(undefined);
    mockInvalidate.mockImplementation(() => {});
    process.env = {
      ...originalEnv,
      BRIDGE_GRAPHICS_IPC_PORT: "0",
      BRIDGE_GRAPHICS_IPC_TOKEN: "test-token",
    };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  afterEach(() => {
    jest.useRealTimers();
    global.setTimeout = realSetTimeout;
    global.setInterval = realSetInterval;
    for (const handle of trackedTimerHandles) {
      clearTimeout(handle);
      clearInterval(handle as unknown as ReturnType<typeof setInterval>);
    }
    trackedTimerHandles.length = 0;
  });

  it("loads without throwing when IPC port is unset", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "";
    await expect(
      import("./electron-renderer-entry.js")
    ).resolves.toBeDefined();
    expect(mockPinoError).toHaveBeenCalledWith(
      expect.objectContaining({ rawPortValue: "" }),
      "[GraphicsRenderer] Missing/invalid IPC port (BRIDGE_GRAPHICS_IPC_PORT)"
    );
  });

  it("registers asset protocol and app handlers on load", async () => {
    await import("./electron-renderer-entry.js");

    expect(mockProtocol.registerSchemesAsPrivileged).toHaveBeenCalled();
    expect(mockApp.commandLine.appendSwitch).toHaveBeenCalledWith(
      "force-device-scale-factor",
      "1"
    );
    expect(mockApp.on).toHaveBeenCalledWith("ready", expect.any(Function));
    expect(mockApp.on).toHaveBeenCalledWith("window-all-closed", expect.any(Function));
  });

  it("does not call net.createConnection when port is 0", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "0";
    await import("./electron-renderer-entry.js");

    expect(mockCreateConnection).not.toHaveBeenCalled();
  });

  it("invokes ready handler when app.on ready fires", async () => {
    await import("./electron-renderer-entry.js");

    const readyHandler = mockApp.on.mock.calls.find(
      (call: unknown[]) => call[0] === "ready"
    )?.[1];
    expect(readyHandler).toBeDefined();
    expect(() => readyHandler()).not.toThrow();
  });

  it("calls disableHardwareAcceleration and disable-gpu when BRIDGE_GRAPHICS_DISABLE_GPU=1", async () => {
    process.env.BRIDGE_GRAPHICS_DISABLE_GPU = "1";
    await import("./electron-renderer-entry.js");

    expect(mockApp.disableHardwareAcceleration).toHaveBeenCalled();
    expect(mockApp.commandLine.appendSwitch).toHaveBeenCalledWith("disable-gpu");
    expect(mockApp.commandLine.appendSwitch).toHaveBeenCalledWith(
      "disable-gpu-compositing"
    );
  });

  it("connects IPC socket when BRIDGE_GRAPHICS_IPC_PORT is set and sends hello", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const mockSocket = {
      on: jest.fn(),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );

    await import("./electron-renderer-entry.js");

    expect(mockCreateConnection).toHaveBeenCalledWith(
      expect.objectContaining({ host: "127.0.0.1", port: 9999 }),
      expect.any(Function)
    );
    expect(connectionCallback).toBeDefined();
    connectionCallback!();
    expect(mockEncodeIpcPacket).toHaveBeenCalled();
    expect(mockSocket.write).toHaveBeenCalled();
  });

  it("handles socket drain event and resets backpressure", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const drainHandlers: Array<() => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: () => void) => {
        if (ev === "drain") drainHandlers.push(fn);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    expect(drainHandlers.length).toBeGreaterThanOrEqual(1);
    expect(() => drainHandlers[0]()).not.toThrow();
  });

  it("handles socket error and close events", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const errorHandlers: Array<(err: Error) => void> = [];
    const closeHandlers: Array<() => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (err?: Error) => void) => {
        if (ev === "error") errorHandlers.push(fn as (err: Error) => void);
        if (ev === "close") closeHandlers.push(fn as () => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    expect(errorHandlers.length).toBeGreaterThanOrEqual(1);
    expect(closeHandlers.length).toBeGreaterThanOrEqual(1);
    errorHandlers[0](new Error("socket error"));
    expect(mockPinoError).toHaveBeenCalledWith(
      expect.objectContaining({ port: 9999, message: "socket error" }),
      "[GraphicsRenderer] IPC socket error"
    );
    closeHandlers[0]();
  });

  it("logs and destroys socket when IPC buffer exceeds limit", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockIsIpcBufferWithinLimit.mockReturnValue(false);

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.from("data"));

    expect(mockIsIpcBufferWithinLimit).toHaveBeenCalled();
    expect(mockSocket.destroy).toHaveBeenCalled();
  });

  it("sends error IPC when enqueued handleMessage rejects", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "renderer_configure", token: "test-token" },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });
    mockEnqueue.mockReturnValueOnce(Promise.reject(new Error("handler failed")));

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    expect(mockEncodeIpcPacket).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        message: "handler failed",
      }),
      undefined
    );
  });

  it("logs and destroys socket when decode returns invalid", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockDecodeNextIpcPacket.mockReturnValue({
      kind: "invalid",
      reason: "header_length_exceeds_limit",
    });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    expect(mockSocket.destroy).toHaveBeenCalled();
  });

  it("logs and destroys socket on IPC token mismatch", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "ping", token: "wrong-token" },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    expect(mockSocket.destroy).toHaveBeenCalled();
  });

  it("enqueues handleMessage for renderer_configure and applies config when schema valid", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const validConfig = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: validConfig });
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: "test",
        size: 0,
        header: {
          width: 1920,
          height: 1080,
          fps: 30,
          slotCount: 2,
          pixelFormat: 1,
        },
        writeFrame: jest.fn(),
        close: jest.fn(),
      }),
    });
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          ...validConfig,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(mockEnqueue).toHaveBeenCalled();
    expect(mockSafeParse).toHaveBeenCalled();
  });

  it("enqueues handleMessage for set_assets", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "set_assets",
          token: "test-token",
          assets: {
            "asset-1": { filePath: "/path/1.png", mime: "image/png" },
          },
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    expect(mockEnqueue).toHaveBeenCalled();
  });

  it("calls app.quit on shutdown message", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "shutdown", token: "test-token" },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(mockApp.quit).toHaveBeenCalled();
  });

  it("sends error IPC on uncaughtException", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const mockSocket = {
      on: jest.fn(),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    mockEncodeIpcPacket.mockClear();
    process.emit("uncaughtException", new Error("test uncaught"));
    expect(mockEncodeIpcPacket).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        message: "test uncaught",
      }),
      undefined
    );
  });

  it("sends error IPC on unhandledRejection", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const mockSocket = {
      on: jest.fn(),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    mockEncodeIpcPacket.mockClear();
    process.emit(
      "unhandledRejection",
      new Error("test rejection"),
      Promise.resolve()
    );
    expect(mockEncodeIpcPacket).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        message: "test rejection",
      }),
      undefined
    );
  });

  it("does not connect when BRIDGE_GRAPHICS_IPC_PORT is not a valid number", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "invalid";
    await import("./electron-renderer-entry.js");
    expect(mockCreateConnection).not.toHaveBeenCalled();
  });

  it("logs warn when encodeIpcPacket throws ipc_header_exceeds_limit", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const mockSocket = {
      on: jest.fn(),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockEncodeIpcPacket.mockImplementationOnce(() => {
      throw new Error("ipc_header_exceeds_limit");
    });
    const validConfig = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: validConfig });
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: "test",
        size: 0,
        header: {
          width: 1920,
          height: 1080,
          fps: 30,
          slotCount: 2,
          pixelFormat: 1,
        },
        writeFrame: jest.fn(),
        close: jest.fn(),
      }),
    });
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          ...validConfig,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    const dataHandlers = (mockSocket.on as jest.Mock).mock.calls
      .filter((c: unknown[]) => c[0] === "data")
      .map((c: unknown[]) => c[1] as (buf: Buffer) => void);
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(mockPinoWarn).toHaveBeenCalledWith(
      "[GraphicsRenderer] IPC header exceeds limit"
    );
  });

  it("logs warn when encodeIpcPacket throws ipc_payload_exceeds_limit", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const mockSocket = {
      on: jest.fn(),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockEncodeIpcPacket.mockImplementationOnce(() => {
      throw new Error("ipc_payload_exceeds_limit");
    });
    const validConfig = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: validConfig });
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: "test",
        size: 0,
        header: {
          width: 1920,
          height: 1080,
          fps: 30,
          slotCount: 2,
          pixelFormat: 1,
        },
        writeFrame: jest.fn(),
        close: jest.fn(),
      }),
    });
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          ...validConfig,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    const dataHandlers = (mockSocket.on as jest.Mock).mock.calls
      .filter((c: unknown[]) => c[0] === "data")
      .map((c: unknown[]) => c[1] as (buf: Buffer) => void);
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(mockPinoWarn).toHaveBeenCalledWith(
      "[GraphicsRenderer] IPC payload exceeds limit"
    );
  });

  it("logs warn when encodeIpcPacket throws generic error", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const mockSocket = {
      on: jest.fn(),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockEncodeIpcPacket.mockImplementationOnce(() => {
      throw new Error("encode_failed");
    });
    const validConfig = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: validConfig });
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: "test",
        size: 0,
        header: {
          width: 1920,
          height: 1080,
          fps: 30,
          slotCount: 2,
          pixelFormat: 1,
        },
        writeFrame: jest.fn(),
        close: jest.fn(),
      }),
    });
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          ...validConfig,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    const dataHandlers = (mockSocket.on as jest.Mock).mock.calls
      .filter((c: unknown[]) => c[0] === "data")
      .map((c: unknown[]) => c[1] as (buf: Buffer) => void);
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(mockPinoWarn).toHaveBeenCalledWith(
      expect.objectContaining({ message: "encode_failed" }),
      "[GraphicsRenderer] IPC encode failed"
    );
  });

  it("sets backpressure when socket.write returns false and resets on drain", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const drainHandlers: Array<() => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: () => void) => {
        if (ev === "drain") drainHandlers.push(fn);
      }),
      write: jest.fn().mockReturnValue(false),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    expect(drainHandlers.length).toBeGreaterThanOrEqual(1);
    expect(() => drainHandlers[0]()).not.toThrow();
  });

  it("calls app.dock.hide when platform is darwin and ready fires", async () => {
    const origPlatform = process.platform;
    Object.defineProperty(process, "platform", {
      value: "darwin",
      configurable: true,
    });
    await import("./electron-renderer-entry.js");
    const readyHandler = mockApp.on.mock.calls.find(
      (c: unknown[]) => c[0] === "ready"
    )?.[1];
    expect(readyHandler).toBeDefined();
    readyHandler!();
    expect(mockApp.dock.hide).toHaveBeenCalled();
    Object.defineProperty(process, "platform", {
      value: origPlatform,
      configurable: true,
    });
  });

  it("applyRendererConfig logs warn when schema invalid", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockSafeParse.mockReturnValue({
      success: false,
      error: { issues: [{ path: ["width"] }] },
    });
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          width: "invalid",
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(mockPinoWarn).toHaveBeenCalledWith(
      expect.objectContaining({ issues: expect.any(Array) }),
      "[GraphicsRenderer] Invalid renderer_configure payload"
    );
  });

  it("logs FrameBus init-failed when createWriter throws", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const validConfig = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: validConfig });
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => {
        throw new Error("createWriter failed");
      },
    });
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          ...validConfig,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(mockPinoWarn).toHaveBeenCalledWith(
      "[GraphicsRenderer] FrameBus init failed: createWriter failed"
    );
  });

  it("logs FrameBus missing name when framebusName empty and slotCount 0", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    delete process.env.BRIDGE_FRAMEBUS_NAME;
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const configNoFramebus = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "",
      framebusSlotCount: 0,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: configNoFramebus });
    mockLoadFrameBusModule.mockReturnValue(null);
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          ...configNoFramebus,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(mockPinoWarn).toHaveBeenCalledWith(
      "[GraphicsRenderer] FrameBus name missing (BRIDGE_FRAMEBUS_NAME)"
    );
  });

  it("logs FrameBus invalid slot when framebusSlotCount < 2 and framebusSize 0", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const configInvalidSlot = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 1,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: configInvalidSlot });
    mockLoadFrameBusModule.mockReturnValue(null);
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          ...configInvalidSlot,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(mockPinoWarn).toHaveBeenCalledWith(
      "[GraphicsRenderer] FrameBus slotCount missing or invalid"
    );
  });

  it("applyRendererConfig trims framebusName and createWriter receives trimmed name", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    const createWriterMock = jest.fn().mockReturnValue({
      name: "trimmed",
      size: 0,
      header: {
        width: 1920,
        height: 1080,
        fps: 30,
        slotCount: 2,
        pixelFormat: 1,
      },
      writeFrame: jest.fn(),
      close: jest.fn(),
    });
    mockLoadFrameBusModule.mockReturnValue({ createWriter: createWriterMock });
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const configWithTrimmedName = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "  /trimmed-name  ",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: configWithTrimmedName });
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          ...configWithTrimmedName,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(createWriterMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: "/trimmed-name" })
    );
  });

  it("applyRendererConfig logs frame size invalid when frameSize <= 0 (mocked data)", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const configZeroFrameSize = {
      width: 0,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "",
      framebusSlotCount: 0,
      framebusSize: 10000,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: configZeroFrameSize });
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          ...configZeroFrameSize,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(mockPinoWarn).toHaveBeenCalledWith(
      "[GraphicsRenderer] FrameBus frame size invalid"
    );
  });

  it("applyRendererConfig logs slot count invalid when framebusSize yields slotCount < 2", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    const frameSize = 1920 * 1080 * 4;
    const slotBytesOneFrame = frameSize + 1;
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const configSmallFramebusSize = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 0,
      framebusSize: 128 + slotBytesOneFrame,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: configSmallFramebusSize });
    mockLoadFrameBusModule.mockReturnValue(null);
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          ...configSmallFramebusSize,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(mockPinoWarn).toHaveBeenCalledWith(
      "[GraphicsRenderer] FrameBus size invalid for slot count calculation"
    );
  });

  it("sends ready IPC when FrameBus writer becomes available within retry budget", async () => {
    jest.useFakeTimers();
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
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
    mockSafeParse.mockReturnValue({ success: true, data: config });
    const createWriter = jest
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("writer warming up");
      })
      .mockImplementationOnce(() => {
        throw new Error("writer still warming up");
      })
      .mockReturnValue({
        name: "/test-shm",
        size: 16588928,
        header: {},
        writeFrame: jest.fn(),
        close: jest.fn(),
      });
    mockLoadFrameBusModule.mockReturnValue({ createWriter });
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          ...config,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    const readyHandler = mockApp.on.mock.calls.find(
      ([event]) => event === "ready"
    )?.[1] as (() => void) | undefined;
    readyHandler?.();
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    await Promise.resolve();
    jest.advanceTimersByTime(200);
    await Promise.resolve();

    expect(createWriter).toHaveBeenCalledTimes(3);
    expect(mockEncodeIpcPacket).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "ready",
        width: 1920,
        height: 1080,
        fps: 30,
      }),
      undefined
    );
    expect(mockPinoInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        attempt: 2,
        maxAttempts: 30,
        frameBusName: "/test-shm",
        frameBusSlotCount: 2,
      }),
      "[GraphicsRenderer] FrameBus writer became ready after retry"
    );
  });

  it("drops and re-attaches the FrameBus writer when framebusReattach is set", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const baseConfig = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 16588928,
      backgroundMode: "transparent" as const,
    };
    // Same name and geometry twice: without the reattach flag the writer-match
    // gate keeps the first writer, which maps the force-recreated (unlinked)
    // region - exactly the orphan that made meeting presets invisible after a
    // second engine start.
    mockSafeParse
      .mockReturnValueOnce({
        success: true,
        data: { ...baseConfig, framebusReattach: false },
      })
      .mockReturnValueOnce({
        success: true,
        data: { ...baseConfig, framebusReattach: true },
      });
    const firstClose = jest.fn();
    const secondClose = jest.fn();
    const writerHeader = {
      width: 1920,
      height: 1080,
      fps: 30,
      slotCount: 2,
      pixelFormat: 1,
    };
    const createWriter = jest
      .fn()
      .mockReturnValueOnce({
        name: "/test-shm",
        size: 16588928,
        header: writerHeader,
        writeFrame: jest.fn(),
        close: firstClose,
      })
      .mockReturnValueOnce({
        name: "/test-shm",
        size: 16588928,
        header: writerHeader,
        writeFrame: jest.fn(),
        close: secondClose,
      });
    mockLoadFrameBusModule.mockReturnValue({ createWriter });
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          ...baseConfig,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(1),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          ...baseConfig,
          framebusReattach: true,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    expect(createWriter).toHaveBeenCalledTimes(2);
    expect(firstClose).toHaveBeenCalledTimes(1);
    expect(secondClose).not.toHaveBeenCalled();
    expect(mockPinoInfo).toHaveBeenCalledWith(
      expect.objectContaining({ frameBusName: "/test-shm" }),
      "[GraphicsRenderer] FrameBus writer dropped for reattach"
    );
  });

  it("attaches to the existing FrameBus region by name without forceRecreate (studio bus)", async () => {
    const createWriter = jest.fn().mockReturnValue({
      name: "/test-shm",
      size: 16588928,
      header: {
        width: 1920,
        height: 1080,
        fps: 30,
        slotCount: 2,
        pixelFormat: 1,
        seq: 0n,
      },
      writeFrame: jest.fn(),
      close: jest.fn(),
    });
    mockLoadFrameBusModule.mockReturnValue({ createWriter });

    await bootRendererWithPackets([
      { type: "renderer_configure", ...validFrameBusConfig },
    ]);

    expect(createWriter).toHaveBeenCalledTimes(1);
    expect(createWriter).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "/test-shm",
        forceRecreate: false,
      })
    );
  });

  describe("a reused region that already carries frames", () => {
    const attachToUsedRegion = () => {
      const calls: string[] = [];
      const writeFrame = jest.fn((_buffer: Buffer, _timestampNs: bigint) => {
        calls.push("write");
      });
      const close = jest.fn(() => {
        calls.push("close");
      });
      mockLoadFrameBusModule.mockReturnValue({
        createWriter: jest.fn().mockReturnValue({
          name: "/test-shm",
          size: 16588928,
          header: {
            width: 1920,
            height: 1080,
            fps: 30,
            slotCount: 2,
            pixelFormat: 1,
            seq: 5n,
          },
          writeFrame,
          close,
        }),
      });
      return { calls, writeFrame, close };
    };

    it("gets the idle picture when no layer is on air", async () => {
      const { writeFrame } = attachToUsedRegion();

      await bootRendererWithPackets(
        [{ type: "renderer_configure", ...validFrameBusConfig }],
        { ...validFrameBusConfig, backgroundMode: "green" },
      );

      expect(writeFrame).toHaveBeenCalledTimes(1);
      const frame = writeFrame.mock.calls[0][0];
      expect(frame).toHaveLength(1920 * 1080 * 4);
      expect([...frame.subarray(0, 4)]).toEqual([0, 255, 0, 255]);
      expect(mockPinoInfo).toHaveBeenCalledWith(
        expect.objectContaining({ seededFrom: "idle_color" }),
        "[GraphicsRenderer] FrameBus writer initialized"
      );
    });

    it("keeps its picture while layers are on air", async () => {
      const { writeFrame } = attachToUsedRegion();

      await bootRendererWithPackets(
        [{ type: "renderer_configure", ...validFrameBusConfig }],
        { ...validFrameBusConfig, layersActive: true },
      );

      expect(writeFrame).not.toHaveBeenCalled();
      expect(mockPinoInfo).toHaveBeenCalledWith(
        expect.objectContaining({ seededFrom: "existing_region" }),
        "[GraphicsRenderer] FrameBus writer initialized"
      );
    });

    it("is left with the idle picture on shutdown", async () => {
      const { calls, writeFrame } = attachToUsedRegion();

      await bootRendererWithPackets(
        [
          { type: "renderer_configure", ...validFrameBusConfig },
          { type: "shutdown" },
        ],
        { ...validFrameBusConfig, backgroundMode: "green", layersActive: true },
      );

      expect(calls).toEqual(["write", "close"]);
      expect([...writeFrame.mock.calls[0][0].subarray(0, 4)]).toEqual([0, 255, 0, 255]);
      expect(mockApp.quit).toHaveBeenCalled();
    });
  });

  it("still force-recreates an incompatible region (self-heal)", async () => {
    const writeFrame = jest.fn();
    const createWriter = jest
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("Existing shared memory has incompatible header");
      })
      .mockReturnValue({
        name: "/test-shm",
        size: 16588928,
        header: {
          width: 1920,
          height: 1080,
          fps: 30,
          slotCount: 2,
          pixelFormat: 1,
          seq: 0n,
        },
        writeFrame,
        close: jest.fn(),
      });
    mockLoadFrameBusModule.mockReturnValue({ createWriter });

    await bootRendererWithPackets([
      { type: "renderer_configure", ...validFrameBusConfig },
    ]);

    expect(createWriter).toHaveBeenCalledTimes(2);
    expect(createWriter).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ forceRecreate: false })
    );
    expect(createWriter).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ forceRecreate: true })
    );
  });

  it("sends error IPC when FrameBus writer is still not ready after retries", async () => {
    jest.useFakeTimers();
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    delete process.env.BRIDGE_FRAMEBUS_NAME;
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const configNoFramebus = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "",
      framebusSlotCount: 0,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: configNoFramebus });
    mockLoadFrameBusModule.mockReturnValue(null);
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          ...configNoFramebus,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    await Promise.resolve();
    jest.advanceTimersByTime(3000);
    await Promise.resolve();
    expect(mockEncodeIpcPacket).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        message: "FrameBus writer not ready",
      }),
      undefined
    );
    expect(mockPinoError).toHaveBeenCalledWith(
      expect.objectContaining({
        attempts: 30,
        maxAttempts: 30,
        reason: "FrameBus writer not ready",
      }),
      "[GraphicsRenderer] FrameBus writer readiness exhausted"
    );
  });

  it("shutdown message closes frameBusWriter when set", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    let connectionCallback: (() => void) | null = null;
    const mockClose = jest.fn();
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const validConfig = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: validConfig });
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: "test",
        size: 0,
        header: {
          width: 1920,
          height: 1080,
          fps: 30,
          slotCount: 2,
          pixelFormat: 1,
        },
        writeFrame: jest.fn(),
        close: mockClose,
      }),
    });
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          ...validConfig,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "shutdown", token: "test-token" },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(mockClose).toHaveBeenCalled();
    expect(mockApp.quit).toHaveBeenCalled();
  });

  it("asset protocol callback returns error when asset not found", async () => {
    await import("./electron-renderer-entry.js");
    const readyHandler = mockApp.on.mock.calls.find(
      (c: unknown[]) => c[0] === "ready"
    )?.[1];
    readyHandler!();
    const registerCalls = mockProtocol.registerFileProtocol.mock.calls;
    expect(registerCalls.length).toBeGreaterThanOrEqual(1);
    const assetHandler = registerCalls.find(
      (c: unknown[]) => (c as [string])[0] === "asset"
    )?.[1] as (request: { url: string }, callback: (arg: unknown) => void) => void;
    expect(assetHandler).toBeDefined();
    const cb = jest.fn();
    assetHandler({ url: "asset://missing-id" }, cb);
    expect(cb).toHaveBeenCalledWith({ error: -6 });
  });

  it("asset protocol callback returns error -2 when handler throws", async () => {
    await import("./electron-renderer-entry.js");
    const readyHandler = mockApp.on.mock.calls.find(
      (c: unknown[]) => c[0] === "ready"
    )?.[1];
    readyHandler!();
    const assetHandler = mockProtocol.registerFileProtocol.mock.calls.find(
      (c: unknown[]) => (c as [string])[0] === "asset"
    )?.[1] as (request: { url: string }, callback: (arg: unknown) => void) => void;
    const cb = jest.fn();
    assetHandler({ url: null } as unknown as { url: string }, cb);
    expect(cb).toHaveBeenCalledWith({ error: -2 });
  });

  it("logs warn when IPC token is missing and port is set", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_GRAPHICS_IPC_TOKEN = "";
    const mockSocket = {
      on: jest.fn(),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) (cb as () => void)();
        return mockSocket;
      }
    );
    await import("./electron-renderer-entry.js");
    expect(mockPinoWarn).toHaveBeenCalledWith(
      "[GraphicsRenderer] IPC token missing (BRIDGE_GRAPHICS_IPC_TOKEN)"
    );
  });

  it("logs warn and destroys socket on invalid decode header_length_exceeds_limit", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockDecodeNextIpcPacket.mockReturnValueOnce({
      kind: "invalid" as const,
      reason: "header_length_exceeds_limit",
    });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    expect(mockPinoWarn).toHaveBeenCalledWith(
      "[GraphicsRenderer] IPC header length exceeds limit"
    );
    expect(mockSocket.destroy).toHaveBeenCalled();
  });

  it("logs warn and destroys socket on invalid decode invalid_buffer_length_type", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockDecodeNextIpcPacket.mockReturnValueOnce({
      kind: "invalid" as const,
      reason: "invalid_buffer_length_type",
    });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    expect(mockPinoWarn).toHaveBeenCalledWith(
      "[GraphicsRenderer] IPC buffer length type invalid"
    );
    expect(mockSocket.destroy).toHaveBeenCalled();
  });

  it("logs warn and destroys socket on invalid decode payload_length_exceeds_limit", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockDecodeNextIpcPacket.mockReturnValueOnce({
      kind: "invalid" as const,
      reason: "payload_length_exceeds_limit",
    });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    expect(mockPinoWarn).toHaveBeenCalledWith(
      "[GraphicsRenderer] IPC payload exceeds limit"
    );
    expect(mockSocket.destroy).toHaveBeenCalled();
  });

  it("logs warn and destroys socket on invalid decode unknown reason", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockDecodeNextIpcPacket.mockReturnValueOnce({
      kind: "invalid" as const,
      reason: "unknown",
    });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    expect(mockPinoWarn).toHaveBeenCalledWith(
      "[GraphicsRenderer] IPC invalid message framing"
    );
    expect(mockSocket.destroy).toHaveBeenCalled();
  });

  it("logs warn on unexpected IPC payload and continues processing", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "ping", token: "test-token" },
        payload: Buffer.from("x"),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    expect(mockPinoWarn).toHaveBeenCalledWith(
      "[GraphicsRenderer] Unexpected IPC payload"
    );
  });

  it("applyRendererConfig derives slotCount from framebusSize when framebusSlotCount is 0", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const configWithFramebusSize = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 0,
      framebusSize: 1920 * 1080 * 4 * 2 + 128,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: configWithFramebusSize });
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: "test",
        size: 0,
        header: {
          width: 1920,
          height: 1080,
          fps: 30,
          slotCount: 2,
          pixelFormat: 1,
        },
        writeFrame: jest.fn(),
        close: jest.fn(),
      }),
    });
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          ...configWithFramebusSize,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(mockLoadFrameBusModule).toHaveBeenCalled();
  });

  it("asset protocol callback returns path and mimeType when asset exists", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "set_assets",
          token: "test-token",
          assets: {
            "asset-1": { filePath: "/path/1.png", mime: "image/png" },
          },
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    const readyHandler = mockApp.on.mock.calls.find(
      (c: unknown[]) => c[0] === "ready"
    )?.[1] as () => void;
    readyHandler!();
    const assetHandler = mockProtocol.registerFileProtocol.mock.calls.find(
      (c: unknown[]) => (c as [string])[0] === "asset"
    )?.[1] as (request: { url: string }, callback: (arg: unknown) => void) => void;
    const cb = jest.fn();
    assetHandler({ url: "asset://asset-1" }, cb);
    expect(cb).toHaveBeenCalledWith({
      path: "/path/1.png",
      mimeType: "image/png",
    });

    // Real Chromium requests arrive CANONICALIZED: asset:// is a standard
    // scheme, so the id becomes a host with a trailing root path ("/") and is
    // lowercased. Both forms must resolve to the same asset.
    const canonicalCb = jest.fn();
    assetHandler({ url: "asset://asset-1/" }, canonicalCb);
    expect(canonicalCb).toHaveBeenCalledWith({
      path: "/path/1.png",
      mimeType: "image/png",
    });

    const lowercasedCb = jest.fn();
    assetHandler({ url: "asset://ASSET-1/" }, lowercasedCb);
    expect(lowercasedCb).toHaveBeenCalledWith({
      path: "/path/1.png",
      mimeType: "image/png",
    });
  });

  it("create_layer creates window and calls executeJavaScript with __createLayer and invalidate", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    const validConfig = {
      width: 1920,
      height: 1080,
      fps: 59.94,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: validConfig });
    const createWriter = jest.fn().mockReturnValue({
      name: "test",
      size: 0,
      header: {
        width: 1920,
        height: 1080,
        fps: 60,
        slotCount: 2,
        pixelFormat: 1,
      },
      writeFrame: jest.fn(),
      close: jest.fn(),
    });
    mockLoadFrameBusModule.mockReturnValue({ createWriter });
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const createLayerPayload = {
      layerId: "layer-1",
      html: "<div>test</div>",
      css: "",
      values: {},
      layout: { x: 0, y: 0, scale: 1 },
      backgroundMode: "transparent",
      width: 1920,
      height: 1080,
      fps: 59.94,
    };
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          ...validConfig,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "create_layer",
          token: "test-token",
          ...createLayerPayload,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 50));

    expect(mockExecuteJS).toHaveBeenCalledWith(
      expect.stringContaining("__createLayer"),
      true
    );
    expect(createWriter).toHaveBeenCalledWith(
      expect.objectContaining({ fps: 60 })
    );
    expect(mockSetFrameRate).toHaveBeenCalledWith(60);
    expect(mockInvalidate).toHaveBeenCalled();

    // The window only shows graphics: no other pages, permissions or requests.
    expect(mockSetWindowOpenHandler.mock.calls[0][0]()).toEqual({ action: "deny" });
    const permission = jest.fn();
    mockSession.setPermissionRequestHandler.mock.calls[0][0]({}, "media", permission);
    expect(permission).toHaveBeenCalledWith(false);
    const onRequest = mockSession.webRequest.onBeforeRequest.mock.calls[0][0];
    const respond = jest.fn();
    onRequest({ url: "http://127.0.0.1:8088/api", resourceType: "image" }, respond);
    onRequest({ url: "asset://logo/", resourceType: "image" }, respond);
    expect(respond.mock.calls).toEqual([[{ cancel: true }], [{ cancel: false }]]);
  });

  it("update_values sends __updateValues to webContents and invalidate", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    const validConfig = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: validConfig });
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: "test",
        size: 0,
        header: { width: 1920, height: 1080, fps: 30, slotCount: 2, pixelFormat: 1 },
        writeFrame: jest.fn(),
        close: jest.fn(),
      }),
    });
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const createLayerPayload = {
      layerId: "layer-1",
      html: "<div>test</div>",
      css: "",
      values: {},
      layout: { x: 0, y: 0, scale: 1 },
      backgroundMode: "transparent",
      width: 1920,
      height: 1080,
      fps: 30,
    };
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "renderer_configure", token: "test-token", ...validConfig },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "create_layer", token: "test-token", ...createLayerPayload },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "update_values",
          token: "test-token",
          layerId: "layer-1",
          values: { title: "Updated" },
          bindings: {},
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 80));

    expect(mockExecuteJS).toHaveBeenCalledWith(
      expect.stringMatching(/__updateValues.*layer-1/),
      true
    );
  });

  it("update_layout sends __updateLayout to webContents", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    const validConfig = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: validConfig });
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: "test",
        size: 0,
        header: { width: 1920, height: 1080, fps: 30, slotCount: 2, pixelFormat: 1 },
        writeFrame: jest.fn(),
        close: jest.fn(),
      }),
    });
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const createLayerPayload = {
      layerId: "layer-1",
      html: "<div>test</div>",
      css: "",
      values: {},
      layout: { x: 0, y: 0, scale: 1 },
      backgroundMode: "transparent",
      width: 1920,
      height: 1080,
      fps: 30,
    };
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "renderer_configure", token: "test-token", ...validConfig },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "create_layer", token: "test-token", ...createLayerPayload },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "update_layout",
          token: "test-token",
          layerId: "layer-1",
          layout: {
            x: 10,
            y: 20,
            scale: 1.5,
            scaleX: 1.2,
            scaleY: 0.8,
            rotationX: 10,
            rotationY: -12,
            rotationZ: 18,
          },
          zIndex: 2,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 80));

    expect(mockExecuteJS).toHaveBeenCalledWith(
      expect.stringMatching(/__updateLayout.*layer-1.*scaleY.*0\.8.*rotationZ.*18/),
      true
    );
  });

  it("remove_layer sends __removeLayer to webContents", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    const validConfig = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: validConfig });
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: "test",
        size: 0,
        header: { width: 1920, height: 1080, fps: 30, slotCount: 2, pixelFormat: 1 },
        writeFrame: jest.fn(),
        close: jest.fn(),
      }),
    });
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const createLayerPayload = {
      layerId: "layer-1",
      html: "<div>test</div>",
      css: "",
      values: {},
      layout: { x: 0, y: 0, scale: 1 },
      backgroundMode: "transparent",
      width: 1920,
      height: 1080,
      fps: 30,
    };
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "renderer_configure", token: "test-token", ...validConfig },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "create_layer", token: "test-token", ...createLayerPayload },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "remove_layer", token: "test-token", layerId: "layer-1" },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 80));

    expect(mockExecuteJS).toHaveBeenCalledWith(
      expect.stringMatching(/__removeLayer.*layer-1/),
      true
    );
  });

  it("publishes a solid session-background frame when the last layer is removed", async () => {
    // Regression, twice over. Removing the LAST layer first wrote hard zeros
    // (black on an opaque output, which a chroma keyer cannot key), then a
    // capture of the page - but the page keeps whatever background the layer
    // set, so an opaque graphic background stayed on air after its graphic was
    // gone, and the capture itself cost seconds on Windows. The idle frame is
    // now derived from the session background and written directly.
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    const width = 8;
    const height = 4;
    const validConfig = {
      width,
      height,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "green" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: validConfig });
    const writeFrame = jest.fn();
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: "test",
        size: 0,
        header: { width, height, fps: 30, slotCount: 2, pixelFormat: 1 },
        writeFrame,
        close: jest.fn(),
      }),
    });
    // A non-zero page: every byte 0x22 stands in for "background is painted".
    const capturedBitmap = Buffer.alloc(width * height * 4, 0x22);
    mockCapturePage.mockResolvedValue({
      getSize: () => ({ width, height }),
      isEmpty: () => false,
      toBitmap: () => capturedBitmap,
    });

    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation((_opts: unknown, cb?: () => void) => {
      if (cb) connectionCallback = cb;
      return mockSocket;
    });
    const createLayerPayload = {
      layerId: "layer-1",
      html: "<div>test</div>",
      css: "",
      values: {},
      layout: { x: 0, y: 0, scale: 1 },
      backgroundMode: "green",
      width,
      height,
      fps: 30,
    };
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "renderer_configure", token: "test-token", ...validConfig },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "create_layer", token: "test-token", ...createLayerPayload },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "remove_layer", token: "test-token", layerId: "layer-1" },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 80));

    const logMessages = mockPinoInfo.mock.calls.map((call) => call[1]);
    expect(logMessages).toContain(
      "[GraphicsRenderer] Idle FrameBus frame written"
    );

    // The removal path must not capture at all any more: no captured write may
    // carry a remove_last_layer reason.
    const capturedRemoveReasons = mockPinoInfo.mock.calls
      .filter(
        (call) => call[1] === "[GraphicsRenderer] Captured FrameBus frame written"
      )
      .map((call) => (call[0] as { reason?: string }).reason ?? "");
    expect(
      capturedRemoveReasons.filter((reason) => reason.startsWith("remove_last_layer"))
    ).toEqual([]);

    // What landed on the bus last must be the session background - here green,
    // solid over every pixel - and not the page the removed layer left behind.
    const lastFrame = writeFrame.mock.calls.at(-1)?.[0] as Buffer;
    expect(lastFrame).toBeDefined();
    expect(lastFrame.length).toBe(width * height * 4);
    expect(lastFrame.equals(Buffer.concat(
      Array.from({ length: width * height }, () => Buffer.from([0, 255, 0, 255]))
    ))).toBe(true);
  });

  /**
   * Boot the renderer with one create_layer for a given FrameBus name.
   *
   * @param framebusName Bus the renderer serves (decides studio vs meeting).
   * @returns Handles for assertions.
   */
  async function bootWithOneLayer(framebusName: string) {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = framebusName;
    const width = 8;
    const height = 4;
    const validConfig = {
      width,
      height,
      fps: 30,
      pixelFormat: 1,
      framebusName,
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "green" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: validConfig });
    const writeFrame = jest.fn();
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: framebusName,
        size: 0,
        header: { width, height, fps: 30, slotCount: 2, pixelFormat: 1 },
        writeFrame,
        close: jest.fn(),
      }),
    });
    mockCapturePage.mockResolvedValue({
      getSize: () => ({ width, height }),
      isEmpty: () => false,
      toBitmap: () => Buffer.alloc(width * height * 4, 0x22),
    });

    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation((_opts: unknown, cb?: () => void) => {
      if (cb) connectionCallback = cb;
      return mockSocket;
    });
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "renderer_configure", token: "test-token", ...validConfig },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "create_layer",
          token: "test-token",
          layerId: "layer-1",
          html: "<div>test</div>",
          css: "",
          values: {},
          layout: { x: 0, y: 0, scale: 1 },
          backgroundMode: "green",
          width,
          height,
          fps: 30,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    const firePaint = (bitmap = Buffer.alloc(width * height * 4, 0x11)) => {
      const image = {
        getSize: () => ({ width, height }),
        isEmpty: () => false,
        toBitmap: () => bitmap,
      };
      paintHandlers.forEach((handler) => handler({}, {}, image));
    };
    const captureReasons = () =>
      mockPinoInfo.mock.calls
        .filter(
          (call) => call[1] === "[GraphicsRenderer] Captured FrameBus frame written"
        )
        .map((call) => (call[0] as { reason?: string }).reason ?? "");

    const feed = (buffer: Buffer) => dataHandlers[0](buffer);
    return { writeFrame, firePaint, captureReasons, feed };
  }

  it("studio: a layer mutation publishes through the paint path, not capturePage", async () => {
    // Regression: the capture path arrived with the meeting work in June and
    // was applied to every path, so each command produced four capturePage
    // calls on top of the paint that invalidate() had already forced. On
    // Windows one capture cost up to seconds, and the 120/300/700 ms taps
    // landed inside fades of 450 ms (enter) and 300 ms (exit).
    const { firePaint, captureReasons } = await bootWithOneLayer("/test-shm");
    firePaint();
    await new Promise((r) => setTimeout(r, 200));

    expect(mockInvalidate).toHaveBeenCalled();
    expect(mockCapturePage).not.toHaveBeenCalled();
    expect(captureReasons()).toEqual([]);
  });

  it("studio: captures once as a safety net when no paint arrives", async () => {
    // Static content can leave Chromium's offscreen pipeline without a paint
    // event - the reason the captures were added originally. One capture
    // covers that case; the bursts must not come back. The window is 300 ms
    // (a first paint takes 150-250 ms in the field, so 100 ms lost the race
    // and captured on nearly every command).
    const { captureReasons } = await bootWithOneLayer("/test-shm");
    await new Promise((r) => setTimeout(r, 500));

    expect(captureReasons()).toEqual(["create_layer_fallback"]);
  });

  it("meeting planes publish through the paint path like studio", async () => {
    // Deliberate contract change (WI-3 of the quiet plan): the June capture
    // bursts cost four full capturePage calls per graphics command on the
    // meeting planes, competing with the keyer for the same GPU. The paint
    // path was field-proven by the studio rollback; meeting now follows.
    const { firePaint, captureReasons } = await bootWithOneLayer("bfy-meet-gfx-back");
    firePaint();
    await new Promise((r) => setTimeout(r, 500));
    expect(captureReasons()).toEqual([]);
  });

  it("meeting planes still capture once as a safety net without a paint", async () => {
    const { captureReasons } = await bootWithOneLayer("bfy-meet-gfx-back");
    await new Promise((r) => setTimeout(r, 500));
    expect(captureReasons()).toEqual(["create_layer_fallback"]);
  });

  it("writes a paint that differs from the last frame in a single pixel within 1 s", async () => {
    const { writeFrame, firePaint } = await bootWithOneLayer("/test-shm");
    const firstPaint = Buffer.alloc(8 * 4 * 4, 0x11);
    const changedPaint = Buffer.from(firstPaint);
    changedPaint[1] = 0x22;

    firePaint(firstPaint);
    const writesAfterFirstPaint = writeFrame.mock.calls.length;
    firePaint(changedPaint);
    await new Promise((r) => setImmediate(r));

    expect(writeFrame.mock.calls.length).toBe(writesAfterFirstPaint + 1);
    expect(writeFrame.mock.calls.at(-1)?.[0].equals(changedPaint)).toBe(true);
  });

  it("skips a pixel-identical paint within 1 s", async () => {
    const { writeFrame, firePaint } = await bootWithOneLayer("/test-shm");
    const paint = Buffer.alloc(8 * 4 * 4, 0x11);

    firePaint(paint);
    const writesAfterFirstPaint = writeFrame.mock.calls.length;
    firePaint(Buffer.from(paint));
    await new Promise((r) => setImmediate(r));

    expect(writeFrame.mock.calls.length).toBe(writesAfterFirstPaint);
  });

  it("studio: drops a late paint after the last layer was removed", async () => {
    // Field observation on key/fill: the graphic faded out, disappeared, and
    // flashed back for a fraction of a second. Chromium paints are
    // asynchronous - a fade frame generated BEFORE the removal arrived after
    // the idle frame and re-published the removed graphic. With no live layer
    // the correct picture IS the idle frame, so paints must not publish.
    const { writeFrame, firePaint, captureReasons, feed } =
      await bootWithOneLayer("/test-shm");

    // Feed the remove for the only layer, then simulate the late fade paint.
    mockDecodeNextIpcPacket.mockReset();
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "remove_layer", token: "test-token", layerId: "layer-1" },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });
    feed(Buffer.alloc(10));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 30));

    const writesAfterIdle = writeFrame.mock.calls.length;
    firePaint();
    await new Promise((r) => setImmediate(r));

    // The late paint must not have reached the bus.
    expect(writeFrame.mock.calls.length).toBe(writesAfterIdle);
    expect(captureReasons()).toEqual([]);
  });

  it("forces the content size back when Windows clamps the offscreen window", async () => {
    // Windows clamps a new window to the work area, so a 1080-tall window
    // comes back as 1032 next to a 48px taskbar. The page is laid out for the
    // full height, so the bottom rows are never rendered - graphics are cut
    // off at the bottom and what remains is stretched back up.
    // A resize that Windows honours: report a clamped size first, then
    // whatever the resize asked for. Deriving it from the call keeps the test
    // independent of the supersample factor.
    mockSetContentSize.mockImplementation((...args: unknown[]) => {
      mockGetContentSize.mockReturnValue([
        args[0] as number,
        args[1] as number,
      ]);
    });
    mockGetContentSize.mockReturnValueOnce([1, 1]);
    await bootWithOneLayer("/test-shm");

    expect(mockSetContentSize).toHaveBeenCalled();
    const recovered = mockPinoInfo.mock.calls.some(
      (call) =>
        call[1] === "[GraphicsRenderer] Offscreen viewport recovered after work-area clamp"
    );
    expect(recovered).toBe(true);
  });

  it("reports a viewport that stays clamped instead of degrading silently", async () => {
    mockGetContentSize.mockReturnValue([1920, 1032]);
    await bootWithOneLayer("/test-shm");

    expect(mockSetContentSize).toHaveBeenCalled();
    const reported = mockPinoError.mock.calls.some(
      (call) =>
        call[1] ===
        "[GraphicsRenderer] Offscreen viewport still clamped; graphics are cropped and resampled"
    );
    expect(reported).toBe(true);
  });

  it("meeting bus at 1080p supersamples 2x and downsamples natively", async () => {
    const config = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "bfy-meet-gfx-back",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    const { writeFrame } = await bootRendererWithLayer(config);
    const image = makeImage(3840, 2160, 0x33);

    paintHandlers[0]({}, {}, image);
    await new Promise((r) => setImmediate(r));

    expect(mockBrowserWindow).toHaveBeenCalledWith(
      expect.objectContaining({ width: 3840, height: 2160 })
    );
    expect(image.resize).toHaveBeenCalledWith({
      width: 1920,
      height: 1080,
      quality: "best",
    });
    expect(image.toBitmap).not.toHaveBeenCalled();
    expect(writeFrame.mock.calls.at(-1)?.[0]).toHaveLength(1920 * 1080 * 4);
    expect(mockPinoInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        renderScale: 2,
        resizePath: "native",
      }),
      "[GraphicsRenderer] First FrameBus frame written"
    );
  });

  it("meeting bus at 2160p (4K program) draws at scale 1 without supersampling", async () => {
    // ADR-0010 addendum: 4K meeting planes are drawn at their own size, so
    // the renderer's work stays about that of a supersampled 1080p plane.
    const config = {
      width: 3840,
      height: 2160,
      fps: 30,
      pixelFormat: 1,
      framebusName: "bfy-meet-gfx-back",
      framebusSlotCount: 3,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    const { writeFrame } = await bootRendererWithLayer(config);
    const image = makeImage(3840, 2160, 0x33);

    paintHandlers[0]({}, {}, image);
    await new Promise((r) => setImmediate(r));

    expect(mockBrowserWindow).toHaveBeenCalledWith(
      expect.objectContaining({ width: 3840, height: 2160 })
    );
    expect(mockBrowserWindow).not.toHaveBeenCalledWith(
      expect.objectContaining({ width: 7680 })
    );
    expect(image.resize).not.toHaveBeenCalled();
    expect(writeFrame.mock.calls.at(-1)?.[0]).toHaveLength(3840 * 2160 * 4);
    expect(mockPinoInfo).toHaveBeenCalledWith(
      expect.objectContaining({ renderScale: 1 }),
      "[GraphicsRenderer] First FrameBus frame written"
    );
  });

  it("studio 1080p keeps scale 1", async () => {
    const config = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    const { writeFrame } = await bootRendererWithLayer(config);
    const image = makeImage(1920, 1080, 0x33);

    paintHandlers[0]({}, {}, image);
    await new Promise((r) => setImmediate(r));

    expect(mockBrowserWindow).toHaveBeenCalledWith(
      expect.objectContaining({ width: 1920, height: 1080 })
    );
    expect(writeFrame.mock.calls.at(-1)?.[0]).toHaveLength(1920 * 1080 * 4);
    expect(mockPinoInfo).toHaveBeenCalledWith(
      expect.objectContaining({ renderScale: 1 }),
      "[GraphicsRenderer] First FrameBus frame written"
    );
  });

  it("falls back to scale 1 when Windows clamps the supersampled window", async () => {
    mockGetContentSize.mockReturnValue([1920, 1032]);
    const config = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "bfy-meet-gfx-front",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };

    await bootRendererWithLayer(config);

    expect(mockBrowserWindow).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ width: 3840, height: 2160 })
    );
    expect(mockBrowserWindow).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ width: 1920, height: 1080 })
    );
    expect(mockPinoWarn).toHaveBeenCalledWith(
      expect.objectContaining({ width: 1920, height: 1080, renderScale: 2 }),
      "[GraphicsRenderer] Supersampling disabled after work-area clamp"
    );
  });

  it("meeting supersample env 1 disables the meeting 1080p override", async () => {
    process.env.BRIDGE_GRAPHICS_MEETING_SUPERSAMPLE = "1";
    await bootRendererWithLayer({
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "bfy-meet-gfx-back",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    });

    expect(mockBrowserWindow).toHaveBeenCalledWith(
      expect.objectContaining({ width: 1920, height: 1080 })
    );
  });

  it("global supersample env wins over the meeting env", async () => {
    process.env.BRIDGE_GRAPHICS_SUPERSAMPLE = "1";
    process.env.BRIDGE_GRAPHICS_MEETING_SUPERSAMPLE = "2";
    await bootRendererWithLayer({
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "bfy-meet-gfx-back",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    });

    expect(mockBrowserWindow).toHaveBeenCalledWith(
      expect.objectContaining({ width: 1920, height: 1080 })
    );
  });

  it("uses the JS downscale fallback when native resize is missing", async () => {
    const { writeFrame } = await bootRendererWithLayer({
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "bfy-meet-gfx-front",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    });
    const image = makeImage(3840, 2160, 0x33, false);

    paintHandlers[0]({}, {}, image);
    await new Promise((r) => setImmediate(r));

    expect(image.toBitmap).toHaveBeenCalled();
    expect(writeFrame.mock.calls.at(-1)?.[0]).toHaveLength(1920 * 1080 * 4);
    expect(mockPinoInfo).toHaveBeenCalledWith(
      expect.objectContaining({ resizePath: "js" }),
      "[GraphicsRenderer] First FrameBus frame written"
    );
  });

  it("shutdown after create_layer calls stopPainting and destroy on window", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    const validConfig = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: validConfig });
    const mockWriterClose = jest.fn();
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: "test",
        size: 0,
        header: { width: 1920, height: 1080, fps: 30, slotCount: 2, pixelFormat: 1 },
        writeFrame: jest.fn(),
        close: mockWriterClose,
      }),
    });
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const createLayerPayload = {
      layerId: "layer-1",
      html: "<div>test</div>",
      css: "",
      values: {},
      layout: { x: 0, y: 0, scale: 1 },
      backgroundMode: "transparent",
      width: 1920,
      height: 1080,
      fps: 30,
    };
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "renderer_configure", token: "test-token", ...validConfig },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "create_layer", token: "test-token", ...createLayerPayload },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "shutdown", token: "test-token" },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 80));

    expect(mockStopPainting).toHaveBeenCalled();
    expect(mockDestroy).toHaveBeenCalled();
    expect(mockWriterClose).toHaveBeenCalled();
    expect(mockApp.quit).toHaveBeenCalled();
  });

  it("handleMessage ignores message with unknown type without throwing", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "unknown_command", token: "test-token" },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(mockEnqueue).toHaveBeenCalled();
    expect(mockSocket.destroy).not.toHaveBeenCalled();
  });

  it("applyRendererConfig logs slotcount-padding when framebusSize has remainder", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const frameSize = 1920 * 1080 * 4;
    const slotBytes = frameSize * 2 + 100;
    const configWithPadding = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 0,
      framebusSize: slotBytes + 128,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: configWithPadding });
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: "test",
        size: 0,
        header: {
          width: 1920,
          height: 1080,
          fps: 30,
          slotCount: 2,
          pixelFormat: 1,
        },
        writeFrame: jest.fn(),
        close: jest.fn(),
      }),
    });
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          ...configWithPadding,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(mockPinoWarn).toHaveBeenCalledWith(
      "[GraphicsRenderer] FrameBus size includes padding; slot count derived from floor()"
    );
  });

  it("does not enqueue when decoded header has no token and socket is destroyed", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockDecodeNextIpcPacket.mockReturnValueOnce({
      kind: "packet" as const,
      header: { type: "ping" },
      payload: Buffer.alloc(0),
      remaining: Buffer.alloc(0),
    });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    expect(mockSocket.destroy).toHaveBeenCalled();
  });

  it("sends error IPC with String(reason) when enqueue rejects with non-Error", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "renderer_configure", token: "test-token" },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });
    mockEnqueue.mockReturnValueOnce(Promise.reject("string reason"));

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    expect(mockEncodeIpcPacket).toHaveBeenCalledWith(
      expect.objectContaining({ type: "error", message: "string reason" }),
      undefined
    );
  });

  it("window-all-closed handler is no-op", async () => {
    await import("./electron-renderer-entry.js");
    const closedHandler = mockApp.on.mock.calls.find(
      (c: unknown[]) => c[0] === "window-all-closed"
    )?.[1] as () => void;
    expect(closedHandler).toBeDefined();
    expect(() => closedHandler()).not.toThrow();
  });

  it("remove_layer returns early when singleWindow is null", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "remove_layer", token: "test-token", layerId: "no-window" },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    expect(mockExecuteJS).not.toHaveBeenCalledWith(
      expect.stringMatching(/__removeLayer/),
      true
    );
  });

  it("update_layout returns early when singleWindow is null", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "update_layout",
          token: "test-token",
          layerId: "x",
          layout: { x: 0, y: 0, scale: 1 },
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    expect(mockExecuteJS).not.toHaveBeenCalledWith(
      expect.stringMatching(/__updateLayout/),
      true
    );
  });

  it("update_values preserves existing bindings when message has no bindings", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    const validConfig = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: validConfig });
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: "test",
        size: 0,
        header: { width: 1920, height: 1080, fps: 30, slotCount: 2, pixelFormat: 1 },
        writeFrame: jest.fn(),
        close: jest.fn(),
      }),
    });
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const createLayerPayload = {
      layerId: "layer-1",
      html: "<div>test</div>",
      css: "",
      values: {},
      bindings: { cssVariables: { color: "red" } },
      layout: { x: 0, y: 0, scale: 1 },
      backgroundMode: "transparent",
      width: 1920,
      height: 1080,
      fps: 30,
    };
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "renderer_configure", token: "test-token", ...validConfig },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "create_layer", token: "test-token", ...createLayerPayload },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "update_values",
          token: "test-token",
          layerId: "layer-1",
          values: { title: "Updated" },
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 80));

    expect(mockExecuteJS).toHaveBeenCalledWith(
      expect.stringMatching(/__updateValues.*layer-1/),
      true
    );
  });

  it("logs FrameBus module not loaded when loadFrameBusModule returns null and name set", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const configWithName = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: configWithName });
    mockLoadFrameBusModule.mockReturnValue(null);
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "renderer_configure", token: "test-token", ...configWithName },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(mockPinoWarn).toHaveBeenCalledWith(
      "[GraphicsRenderer] FrameBus module not loaded"
    );
  });

  it("ensureFrameBusWriter ignores close() throw when recreating writer", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const createWriterMock = jest.fn().mockImplementation((opts: { width: number }) => {
      if (opts.width === 1920) {
        return {
          name: "test",
          size: 0,
          header: { width: 1920, height: 1080, fps: 30, slotCount: 2, pixelFormat: 1 },
          writeFrame: jest.fn(),
          close: jest.fn().mockImplementation(() => {
            throw new Error("close err");
          }),
        };
      }
      return {
        name: "test2",
        size: 0,
        header: { width: 1280, height: 720, fps: 30, slotCount: 2, pixelFormat: 1 },
        writeFrame: jest.fn(),
        close: jest.fn(),
      };
    });
    mockLoadFrameBusModule.mockReturnValue({ createWriter: createWriterMock });
    mockSafeParse
      .mockReturnValueOnce({
        success: true,
        data: {
          width: 1920,
          height: 1080,
          fps: 30,
          pixelFormat: 1,
          framebusName: "/test-shm",
          framebusSlotCount: 2,
          framebusSize: 0,
          backgroundMode: "transparent",
        },
      })
      .mockReturnValueOnce({
        success: true,
        data: {
          width: 1280,
          height: 720,
          fps: 30,
          pixelFormat: 1,
          framebusName: "/test-shm",
          framebusSlotCount: 2,
          framebusSize: 0,
          backgroundMode: "transparent",
        },
      });
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          width: 1920,
          height: 1080,
          fps: 30,
          pixelFormat: 1,
          framebusName: "/test-shm",
          framebusSlotCount: 2,
          framebusSize: 0,
          backgroundMode: "transparent",
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          width: 1280,
          height: 720,
          fps: 30,
          pixelFormat: 1,
          framebusName: "/test-shm",
          framebusSlotCount: 2,
          framebusSize: 0,
          backgroundMode: "transparent",
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(createWriterMock).toHaveBeenCalledTimes(2);
  });

  it("destroySingleWindow ignores stopPainting throw", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    const validConfig = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: validConfig });
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: "test",
        size: 0,
        header: { width: 1920, height: 1080, fps: 30, slotCount: 2, pixelFormat: 1 },
        writeFrame: jest.fn(),
        close: jest.fn(),
      }),
    });
    mockStopPainting.mockImplementationOnce(() => {
      throw new Error("stop err");
    });
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const createLayerPayload = {
      layerId: "layer-1",
      html: "<div>test</div>",
      css: "",
      values: {},
      layout: { x: 0, y: 0, scale: 1 },
      backgroundMode: "transparent",
      width: 1920,
      height: 1080,
      fps: 30,
    };
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "renderer_configure", token: "test-token", ...validConfig },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "create_layer", token: "test-token", ...createLayerPayload },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "shutdown", token: "test-token" },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 80));

    expect(mockStopPainting).toHaveBeenCalled();
    expect(mockDestroy).toHaveBeenCalled();
    expect(mockApp.quit).toHaveBeenCalled();
  });

  it("ensureSingleWindow destroys window on format mismatch and creates new one", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    const validConfig1 = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: validConfig1 });
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: jest.fn().mockReturnValue({
        name: "test",
        size: 0,
        header: { width: 1920, height: 1080, fps: 30, slotCount: 2, pixelFormat: 1 },
        writeFrame: jest.fn(),
        close: jest.fn(),
      }),
    });
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "renderer_configure", token: "test-token", ...validConfig1 },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "create_layer",
          token: "test-token",
          layerId: "l1",
          html: "<div>a</div>",
          css: "",
          values: {},
          layout: { x: 0, y: 0, scale: 1 },
          backgroundMode: "transparent",
          width: 1920,
          height: 1080,
          fps: 30,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "create_layer",
          token: "test-token",
          layerId: "l2",
          html: "<div>b</div>",
          css: "",
          values: {},
          layout: { x: 0, y: 0, scale: 1 },
          backgroundMode: "transparent",
          width: 1280,
          height: 720,
          fps: 30,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 100));

    expect(mockPinoWarn).toHaveBeenCalledWith(
      expect.objectContaining({
        existing: { width: 1920, height: 1080, fps: 30, renderScale: 1 },
        next: { width: 1280, height: 720, fps: 30, renderScale: 2 },
      }),
      "[GraphicsRenderer] Single renderer format mismatch"
    );
    expect(mockDestroy).toHaveBeenCalled();
  });

  it("requestSingleWindowRepaint ignores invalidate throw", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    const validConfig = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: validConfig });
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: "test",
        size: 0,
        header: { width: 1920, height: 1080, fps: 30, slotCount: 2, pixelFormat: 1 },
        writeFrame: jest.fn(),
        close: jest.fn(),
      }),
    });
    mockInvalidate
      .mockReturnValueOnce(undefined)
      .mockImplementationOnce(() => {
        throw new Error("invalidate err");
      });
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const createLayerPayload = {
      layerId: "layer-1",
      html: "<div>test</div>",
      css: "",
      values: {},
      layout: { x: 0, y: 0, scale: 1 },
      backgroundMode: "transparent",
      width: 1920,
      height: 1080,
      fps: 30,
    };
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "renderer_configure", token: "test-token", ...validConfig },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "create_layer", token: "test-token", ...createLayerPayload },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 80));

    expect(mockInvalidate).toHaveBeenCalled();
  });

  it("recreates the offscreen window and replays layers after render-process-gone", async () => {
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: "/test-shm",
        size: 16588928,
        header: {
          width: 1920,
          height: 1080,
          fps: 30,
          slotCount: 2,
          pixelFormat: 1,
          seq: 0n,
        },
        writeFrame: jest.fn(),
        close: jest.fn(),
      }),
    });

    await bootRendererWithPackets([
      { type: "renderer_configure", ...validFrameBusConfig },
      { type: "create_layer", ...validLayerPayload },
    ]);

    expect(renderProcessGoneHandlers).toHaveLength(1);
    renderProcessGoneHandlers[0]({}, { reason: "crashed" });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 80));

    expect(mockDestroy).toHaveBeenCalled();
    expect(mockBrowserWindow).toHaveBeenCalledTimes(2);
    const createLayerCalls = mockExecuteJS.mock.calls.filter(([script]) =>
      String(script).includes("__createLayer")
    );
    expect(createLayerCalls.length).toBeGreaterThanOrEqual(2);
    expect(mockPinoWarn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "render_process_gone:crashed" }),
      "[GraphicsRenderer] Recovering offscreen renderer window"
    );
  });

  describe("layer canvas", () => {
    const CANVAS = { width: 1080, height: 1920 };
    // Byte for byte what the page was handed before the field existed.
    const BASELINE_SCRIPT =
      'window.__createLayer({"layerId":"layer-1","html":"<div>test</div>","css":"",' +
      '"values":{},"bindings":{},"layout":{"x":0,"y":0,"scale":1},' +
      '"backgroundMode":"transparent","zIndex":0});';
    const CANVAS_SCRIPT =
      'window.__createLayer({"layerId":"layer-1","html":"<div>test</div>","css":"",' +
      '"values":{},"bindings":{},"layout":{"x":0,"y":0,"scale":1},' +
      '"backgroundMode":"transparent","zIndex":0,"canvas":{"width":1080,"height":1920}});';

    const createLayerScripts = (): string[] =>
      mockExecuteJS.mock.calls
        .map(([script]) => String(script))
        .filter((script) => script.includes("__createLayer"));

    /** Waits until the page got `count` __createLayer calls (or times out). */
    const waitForCreateLayerScripts = async (count: number): Promise<string[]> => {
      const deadline = Date.now() + 2000;
      while (createLayerScripts().length < count && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      return createLayerScripts();
    };

    beforeEach(() => {
      mockLoadFrameBusModule.mockReturnValue({
        createWriter: () => ({
          name: "/test-shm",
          size: 16588928,
          header: {
            width: 1920,
            height: 1080,
            fps: 30,
            slotCount: 2,
            pixelFormat: 1,
            seq: 0n,
          },
          writeFrame: jest.fn(),
          close: jest.fn(),
        }),
      });
    });

    // The first layer reaches the page twice: the freshly created window
    // replays the stored snapshots, then the create itself runs.
    it("hands the page the unchanged payload for a layer without a canvas", async () => {
      await bootRendererWithPackets([
        { type: "renderer_configure", ...validFrameBusConfig },
        { type: "create_layer", ...validLayerPayload },
      ]);

      expect(await waitForCreateLayerScripts(2)).toEqual([
        BASELINE_SCRIPT,
        BASELINE_SCRIPT,
      ]);
      expect(mockPinoInfo).toHaveBeenCalledWith(
        expect.not.objectContaining({ canvas: expect.anything() }),
        "[GraphicsRenderer] create_layer rendered",
      );
    });

    it("hands the page the canvas of the layer", async () => {
      await bootRendererWithPackets([
        { type: "renderer_configure", ...validFrameBusConfig },
        { type: "create_layer", ...validLayerPayload, canvas: CANVAS },
      ]);

      expect(await waitForCreateLayerScripts(2)).toEqual([
        CANVAS_SCRIPT,
        CANVAS_SCRIPT,
      ]);
      expect(mockPinoInfo).toHaveBeenCalledWith(
        expect.objectContaining({ layerId: "layer-1", canvas: CANVAS }),
        "[GraphicsRenderer] create_layer rendered",
      );
    });

    it("replays the canvas when the offscreen window is recreated", async () => {
      await bootRendererWithPackets([
        { type: "renderer_configure", ...validFrameBusConfig },
        { type: "create_layer", ...validLayerPayload, canvas: CANVAS },
      ]);
      await waitForCreateLayerScripts(2);
      mockExecuteJS.mockClear();

      renderProcessGoneHandlers[0]({}, { reason: "crashed" });

      // Without the canvas in the snapshot the replayed layer would come
      // back in the 1920x1080 box.
      expect(await waitForCreateLayerScripts(1)).toEqual([CANVAS_SCRIPT]);
      expect(mockBrowserWindow).toHaveBeenCalledTimes(2);
    });

    it("drops the canvas from the replay once the layer is sent without one", async () => {
      await bootRendererWithPackets([
        { type: "renderer_configure", ...validFrameBusConfig },
        { type: "create_layer", ...validLayerPayload, canvas: CANVAS },
        { type: "create_layer", ...validLayerPayload },
      ]);
      expect(await waitForCreateLayerScripts(3)).toEqual([
        CANVAS_SCRIPT,
        CANVAS_SCRIPT,
        BASELINE_SCRIPT,
      ]);
      mockExecuteJS.mockClear();

      renderProcessGoneHandlers[0]({}, { reason: "crashed" });

      expect(await waitForCreateLayerScripts(1)).toEqual([BASELINE_SCRIPT]);
    });
  });

  it("exits the process on the second render-process-gone within 60s", async () => {
    const exitSpy = jest
      .spyOn(process, "exit")
      .mockImplementation((() => undefined) as never);
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: "/test-shm",
        size: 16588928,
        header: {
          width: 1920,
          height: 1080,
          fps: 30,
          slotCount: 2,
          pixelFormat: 1,
          seq: 0n,
        },
        writeFrame: jest.fn(),
        close: jest.fn(),
      }),
    });

    await bootRendererWithPackets([
      { type: "renderer_configure", ...validFrameBusConfig },
      { type: "create_layer", ...validLayerPayload },
    ]);

    expect(renderProcessGoneHandlers).toHaveLength(1);
    renderProcessGoneHandlers[0]({}, { reason: "crashed" });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 80));
    renderProcessGoneHandlers[0]({}, { reason: "crashed" });

    expect(mockPinoError).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "render_process_gone:crashed" }),
      "[GraphicsRenderer] Repeated offscreen renderer failures; exiting"
    );
    expect(exitSpy).toHaveBeenCalledWith(3);
    exitSpy.mockRestore();
  });

  it("ignores render-process-gone while a recovery is in flight and does not exit", async () => {
    const exitSpy = jest
      .spyOn(process, "exit")
      .mockImplementation((() => undefined) as never);
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: "/test-shm",
        size: 16588928,
        header: {
          width: 1920,
          height: 1080,
          fps: 30,
          slotCount: 2,
          pixelFormat: 1,
          seq: 0n,
        },
        writeFrame: jest.fn(),
        close: jest.fn(),
      }),
    });

    await bootRendererWithPackets([
      { type: "renderer_configure", ...validFrameBusConfig },
      { type: "create_layer", ...validLayerPayload },
    ]);

    mockBrowserWindow.mockImplementationOnce(() => {
      const pendingLoadURL = jest.fn().mockResolvedValue(undefined);
      const webContents = {
        on: jest.fn(
          (
            ev: string,
            fn: (event: unknown, dirty: unknown, image: unknown) => void,
          ) => {
            if (ev === "paint") paintHandlers.push(fn);
            if (ev === "render-process-gone") {
              renderProcessGoneHandlers.push(
                fn as unknown as (
                  event: unknown,
                  details: { reason: string },
                ) => void
              );
            }
          }
        ),
        once: jest.fn(),
        loadURL: pendingLoadURL,
        executeJavaScript: mockExecuteJS,
        invalidate: mockInvalidate,
        startPainting: mockStartPainting,
        stopPainting: mockStopPainting,
        setFrameRate: mockSetFrameRate,
        capturePage: (...args: unknown[]) => (mockCapturePage as jest.Mock)(...args),
        isDestroyed: () => false,
        isPainting: () => true,
      };
      return {
        webContents,
        on: jest.fn((ev: string, fn: () => void) => {
          if (ev === "unresponsive") unresponsiveHandlers.push(fn);
          if (ev === "responsive") responsiveHandlers.push(fn);
        }),
        loadURL: pendingLoadURL,
        isDestroyed: jest.fn().mockReturnValue(false),
        destroy: mockDestroy,
        getContentSize: (...args: unknown[]) => (mockGetContentSize as jest.Mock)(...args),
        setContentSize: (...args: unknown[]) => (mockSetContentSize as jest.Mock)(...args),
      };
    });

    expect(renderProcessGoneHandlers).toHaveLength(1);
    renderProcessGoneHandlers[0]({}, { reason: "crashed" });
    renderProcessGoneHandlers[0]({}, { reason: "crashed" });
    await new Promise((r) => setImmediate(r));

    expect(exitSpy).not.toHaveBeenCalled();
    expect(mockBrowserWindow).toHaveBeenCalledTimes(2);
    expect(mockPinoWarn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "render_process_gone:crashed" }),
      "[GraphicsRenderer] Offscreen renderer recovery already in flight"
    );
    exitSpy.mockRestore();
  });

  it("stops the heartbeat while the window is gone", async () => {
    const writeFrame = jest.fn();
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: "/test-shm",
        size: 16588928,
        header: {
          width: 1920,
          height: 1080,
          fps: 30,
          slotCount: 2,
          pixelFormat: 1,
          seq: 0n,
        },
        writeFrame,
        close: jest.fn(),
      }),
    });

    await bootRendererWithPackets([
      { type: "renderer_configure", ...validFrameBusConfig },
      { type: "create_layer", ...validLayerPayload },
    ]);
    await new Promise((r) => setTimeout(r, 1050));
    const writesBeforeRecovery = writeFrame.mock.calls.length;

    expect(renderProcessGoneHandlers).toHaveLength(1);
    renderProcessGoneHandlers[0]({}, { reason: "crashed" });
    await new Promise((r) => setTimeout(r, 1050));

    expect(writeFrame).toHaveBeenCalledTimes(writesBeforeRecovery);
  });

  it("creates the offscreen renderer with content-sized frameless bounds", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    const validConfig = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: validConfig });
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          ...validConfig,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "create_layer",
          token: "test-token",
          layerId: "l1",
          html: "<div>a</div>",
          css: "",
          values: {},
          layout: { x: 0, y: 0, scale: 1 },
          backgroundMode: "transparent",
          width: 1920,
          height: 1080,
          fps: 30,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    expect(mockBrowserWindow).toHaveBeenCalledWith(
      expect.objectContaining({
        width: 1920,
        height: 1080,
        useContentSize: true,
        frame: false,
      })
    );
  });

  it("applyRendererConfig with singleWindow existing calls executeJavaScript for clearColor", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    const validConfig = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    const configWithClearColor = {
      ...validConfig,
      clearColor: { r: 0, g: 0, b: 0, a: 1 },
    };
    mockSafeParse
      .mockReturnValueOnce({ success: true, data: validConfig })
      .mockReturnValueOnce({ success: true, data: configWithClearColor });
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: "test",
        size: 0,
        header: { width: 1920, height: 1080, fps: 30, slotCount: 2, pixelFormat: 1 },
        writeFrame: jest.fn(),
        close: jest.fn(),
      }),
    });
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const createLayerPayload = {
      layerId: "layer-1",
      html: "<div>test</div>",
      css: "",
      values: {},
      layout: { x: 0, y: 0, scale: 1 },
      backgroundMode: "transparent",
      width: 1920,
      height: 1080,
      fps: 30,
    };
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "renderer_configure", token: "test-token", ...validConfig },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "create_layer", token: "test-token", ...createLayerPayload },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          ...validConfig,
          clearColor: { r: 0, g: 0, b: 0, a: 1 },
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 80));

    expect(mockExecuteJS).toHaveBeenCalledWith(
      expect.stringContaining("__setClearColor"),
      true
    );
  });

  it("ensureSingleWindow setBackground catch is no-op", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    const validConfig = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: validConfig });
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: "test",
        size: 0,
        header: { width: 1920, height: 1080, fps: 30, slotCount: 2, pixelFormat: 1 },
        writeFrame: jest.fn(),
        close: jest.fn(),
      }),
    });
    mockExecuteJS.mockRejectedValueOnce(new Error("set background failed"));
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const createLayerPayload = {
      layerId: "layer-1",
      html: "<div>test</div>",
      css: "",
      values: {},
      layout: { x: 0, y: 0, scale: 1 },
      backgroundMode: "transparent",
      width: 1920,
      height: 1080,
      fps: 30,
    };
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "renderer_configure", token: "test-token", ...validConfig },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "create_layer", token: "test-token", ...createLayerPayload },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 80));

    expect(mockExecuteJS).toHaveBeenCalled();
  });

  it("paint handler drops frame and calls logPerfIfNeeded when frameBusWriter null and LOG_PERF", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_GRAPHICS_DEBUG = "1";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    const dateNowSpy = jest.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(2000);
    const validConfig = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: validConfig });
    mockLoadFrameBusModule.mockReturnValue(null);
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const createLayerPayload = {
      layerId: "layer-1",
      html: "<div>test</div>",
      css: "",
      values: {},
      layout: { x: 0, y: 0, scale: 1 },
      backgroundMode: "transparent",
      width: 1920,
      height: 1080,
      fps: 30,
    };
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "renderer_configure", token: "test-token", ...validConfig },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "create_layer", token: "test-token", ...createLayerPayload },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 100));

    const mockImage = {
      getSize: () => ({ width: 1920, height: 1080 }),
      isEmpty: () => false,
      toBitmap: () => Buffer.alloc(1920 * 1080 * 4),
    };
    if (paintHandlers.length > 0) {
      paintHandlers[0]({}, {}, mockImage);
      await new Promise((r) => setImmediate(r));
      expect(mockPinoInfo).toHaveBeenCalledWith(
        expect.objectContaining({ paintPerSec: expect.any(Number) }),
        "[GraphicsRenderer] Perf"
      );
    }
    dateNowSpy.mockRestore();
  });

  it("paint handler logs buffer length mismatch when toBitmap size wrong", async () => {
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    process.env.BRIDGE_FRAMEBUS_NAME = "/test-shm";
    const validConfig = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusName: "/test-shm",
      framebusSlotCount: 2,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    mockSafeParse.mockReturnValue({ success: true, data: validConfig });
    mockLoadFrameBusModule.mockReturnValue({
      createWriter: () => ({
        name: "test",
        size: 0,
        header: { width: 1920, height: 1080, fps: 30, slotCount: 2, pixelFormat: 1 },
        writeFrame: jest.fn(),
        close: jest.fn(),
      }),
    });
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const createLayerPayload = {
      layerId: "layer-1",
      html: "<div>test</div>",
      css: "",
      values: {},
      layout: { x: 0, y: 0, scale: 1 },
      backgroundMode: "transparent",
      width: 1920,
      height: 1080,
      fps: 30,
    };
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "renderer_configure", token: "test-token", ...validConfig },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: { type: "create_layer", token: "test-token", ...createLayerPayload },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 100));

    const mockImage = {
      getSize: () => ({ width: 1920, height: 1080 }),
      isEmpty: () => false,
      toBitmap: () => Buffer.alloc(1),
    };
    if (paintHandlers.length > 0) {
      paintHandlers[0]({}, {}, mockImage);
      await new Promise((r) => setImmediate(r));
      expect(mockPinoWarn).toHaveBeenCalledWith(
        expect.objectContaining({
          imageWidth: 1920,
          imageHeight: 1080,
          width: 1920,
          height: 1080,
        }),
        "[GraphicsRenderer] Frame downsample failed (single)"
      );
    }
  });

  it("recreates the FrameBus writer when a reconfigure targets a same-geometry bus with a different name", async () => {
    // Before-red proof for the meeting dual-renderer bus-name race: with the
    // old geometry-only compare, the second configure (identical geometry,
    // different bus name) silently reused the writer on the OLD bus, so
    // createWriter was called once, nothing was closed, and the ready ack
    // carried the stale name (client gate drop -> 15s config-ready timeout).
    process.env.BRIDGE_GRAPHICS_IPC_PORT = "9999";
    const closeMock = jest.fn();
    const createWriterMock = jest
      .fn()
      .mockImplementation((opts: { name: string }) => ({
        // Native writers report the POSIX form of the requested name.
        name: `/${opts.name}`,
        size: 0,
        header: {
          width: 1920,
          height: 1080,
          fps: 30,
          slotCount: 3,
          pixelFormat: 1,
        },
        writeFrame: jest.fn(),
        close: closeMock,
      }));
    mockLoadFrameBusModule.mockReturnValue({ createWriter: createWriterMock });
    let connectionCallback: (() => void) | null = null;
    const dataHandlers: Array<(data: Buffer) => void> = [];
    const mockSocket = {
      on: jest.fn((ev: string, fn: (data?: Buffer) => void) => {
        if (ev === "data") dataHandlers.push(fn as (data: Buffer) => void);
      }),
      write: jest.fn().mockReturnValue(true),
      destroy: jest.fn(),
    };
    mockCreateConnection.mockImplementation(
      (_opts: unknown, cb?: () => void) => {
        if (cb) connectionCallback = cb;
        return mockSocket;
      }
    );
    const baseConfig = {
      width: 1920,
      height: 1080,
      fps: 30,
      pixelFormat: 1,
      framebusSlotCount: 3,
      framebusSize: 0,
      backgroundMode: "transparent" as const,
    };
    const backConfig = {
      ...baseConfig,
      configId: "cfg-back",
      framebusName: "bfy-meet-gfx-back",
    };
    const frontConfig = {
      ...baseConfig,
      configId: "cfg-front",
      framebusName: "bfy-meet-gfx-front",
    };
    mockSafeParse
      .mockReturnValueOnce({ success: true, data: backConfig })
      .mockReturnValueOnce({ success: true, data: frontConfig });
    mockDecodeNextIpcPacket
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          ...backConfig,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValueOnce({
        kind: "packet" as const,
        header: {
          type: "renderer_configure",
          token: "test-token",
          ...frontConfig,
        },
        payload: Buffer.alloc(0),
        remaining: Buffer.alloc(0),
      })
      .mockReturnValue({ kind: "incomplete" as const });

    await import("./electron-renderer-entry.js");
    const readyHandler = mockApp.on.mock.calls.find(
      ([event]) => event === "ready"
    )?.[1] as (() => void) | undefined;
    readyHandler?.();
    connectionCallback!();
    dataHandlers[0](Buffer.alloc(10));
    dataHandlers[0](Buffer.alloc(10));

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    // The name mismatch must recreate the writer for the NEW bus and close
    // the old one — never silently keep writing to the old bus.
    expect(createWriterMock).toHaveBeenCalledTimes(2);
    expect(createWriterMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ name: "bfy-meet-gfx-back" })
    );
    expect(createWriterMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ name: "bfy-meet-gfx-front" })
    );
    expect(closeMock).toHaveBeenCalledTimes(1);

    // The ready ack for the second configure must carry the NEW bus name
    // (the client's ready gate compares it against the configured name).
    const readyAcks = mockEncodeIpcPacket.mock.calls
      .map(
        (call) =>
          call[0] as { type?: string; framebusName?: string; configId?: string }
      )
      .filter((header) => header.type === "ready");
    expect(readyAcks.length).toBeGreaterThanOrEqual(2);
    const lastReady = readyAcks[readyAcks.length - 1];
    expect(lastReady.configId).toBe("cfg-front");
    expect(lastReady.framebusName).toBe("/bfy-meet-gfx-front");
  });
});
