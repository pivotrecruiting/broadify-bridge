import { PassThrough } from "node:stream";
import {
  createFatalErrorHandler,
  ignoreOutputPipeErrors,
} from "./fatal-error-guard.js";

describe("ignoreOutputPipeErrors", () => {
  it("keeps a closed output pipe from raising an uncaught exception", () => {
    const stream = new PassThrough();
    expect(() => stream.emit("error", new Error("write EPIPE"))).toThrow("EPIPE");

    ignoreOutputPipeErrors([stream]);

    expect(() => stream.emit("error", new Error("write EPIPE"))).not.toThrow();
  });
});

describe("createFatalErrorHandler", () => {
  it("logs the error and starts the shutdown once", () => {
    const log = jest.fn();
    const startShutdown = jest.fn();
    const handle = createFatalErrorHandler({ log, startShutdown });
    const error = new Error("boom");

    handle("uncaughtException", error);
    handle("unhandledRejection", "later");

    expect(log).toHaveBeenNthCalledWith(1, "[Bridge] uncaughtException:", error);
    expect(log).toHaveBeenNthCalledWith(2, "[Bridge] unhandledRejection:", "later");
    expect(startShutdown).toHaveBeenCalledTimes(1);
  });

  it("stops logging when every log line fails again", () => {
    const log = jest.fn();
    const handle = createFatalErrorHandler({ log, startShutdown: jest.fn() });

    for (let i = 0; i < 10_000; i += 1) {
      handle("uncaughtException", new Error("write EPIPE"));
    }

    expect(log).toHaveBeenCalledTimes(21);
    expect(log).toHaveBeenLastCalledWith("[Bridge] Further fatal errors are not logged");
  });
});
