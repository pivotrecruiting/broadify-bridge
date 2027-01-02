import { PassThrough } from "node:stream";

import { listenForStdinShutdown, requestShutdown, setShutdownHandler } from "./shutdown-request.js";

describe("requestShutdown", () => {
  it("runs the registered shutdown once, with the first reason", async () => {
    const shutdown = jest.fn(async () => undefined);
    setShutdownHandler(shutdown);
    const first = requestShutdown("desktop app");
    expect(first).not.toBeNull();
    expect(requestShutdown("SIGTERM")).toBe(first);
    await first;
    expect(shutdown.mock.calls).toEqual([["desktop app"]]);
  });

  it("answers null while no shutdown is registered", async () => {
    await jest.isolateModulesAsync(async () => {
      const fresh = await import("./shutdown-request.js");
      expect(fresh.requestShutdown("fatal error")).toBeNull();
    });
  });
});

describe("listenForStdinShutdown", () => {
  const listen = () => {
    const stdin = new PassThrough();
    const onShutdown = jest.fn();
    listenForStdinShutdown(stdin, onShutdown);
    const send = async (text: string) => {
      stdin.write(text);
      await new Promise((resolve) => setImmediate(resolve));
    };
    return { stdin, onShutdown, send };
  };

  it("takes the command in one piece, in parts and with a Windows line end", async () => {
    const whole = listen();
    await whole.send("shutdown\n");
    expect(whole.onShutdown).toHaveBeenCalledTimes(1);

    const parts = listen();
    await parts.send("shut");
    await parts.send("down");
    expect(parts.onShutdown).not.toHaveBeenCalled();
    await parts.send("\r\n");
    expect(parts.onShutdown).toHaveBeenCalledTimes(1);
  });

  it("ignores other input, overlong lines, a closed pipe and a stream error", async () => {
    const { stdin, onShutdown, send } = listen();
    await send("restart\nshutdown now\n");
    await send("x".repeat(10_000));
    stdin.emit("error", new Error("EPIPE"));
    stdin.end();
    await new Promise((resolve) => setImmediate(resolve));
    expect(onShutdown).not.toHaveBeenCalled();
  });
});
