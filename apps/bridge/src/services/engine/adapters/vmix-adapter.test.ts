import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { VmixAdapter } from "./vmix-adapter.js";

const mockFetch = jest.fn();

const okResponse = (body: string) => ({
  ok: true,
  status: 200,
  statusText: "OK",
  text: () => Promise.resolve(body),
});

const notOkResponse = (status: number) => ({
  ok: false,
  status,
  statusText: "Error",
  text: () => Promise.resolve(""),
});

const browserInputsXml = (inputs: string) => `<vmix><inputs>${inputs}</inputs></vmix>`;

describe("VmixAdapter", () => {
  let adapter: VmixAdapter;

  beforeEach(() => {
    jest.useRealTimers();
    adapter = new VmixAdapter();
    mockFetch.mockReset();
    (globalThis as unknown as { fetch: typeof fetch }).fetch = mockFetch;
  });

  afterEach(async () => {
    await adapter.disconnect();
  });

  describe("connect", () => {
    it("throws when config type is not vmix", async () => {
      await expect(
        adapter.connect({
          type: "atem",
          ip: "10.0.0.1",
          port: 9910,
        })
      ).rejects.toThrow('VmixAdapter only supports type "vmix"');
    });

    it("throws when already connected", async () => {
      mockFetch.mockResolvedValue(okResponse("<vmix></vmix>"));
      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });
      await expect(
        adapter.connect({ type: "vmix", ip: "10.0.0.2", port: 8088 })
      ).rejects.toThrow("already connected");
    });

    it("connects successfully when the state endpoint returns ok", async () => {
      const macroXml =
        '<vmix><macros><macro number="1" name="Macro 1" running="False"/></macros></vmix>';
      mockFetch
        .mockResolvedValueOnce(
          okResponse("<vmix><version>29.0.0.47</version></vmix>")
        )
        .mockResolvedValue(okResponse(macroXml));
      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });
      expect(adapter.getStatus()).toBe("connected");
      expect(adapter.getMacros()).toHaveLength(1);
      expect(mockFetch).toHaveBeenNthCalledWith(
        1,
        "http://10.0.0.1:8088/api",
        expect.any(Object)
      );
    });

    it("throws when the state endpoint fails", async () => {
      mockFetch.mockResolvedValue(notOkResponse(404));
      await expect(
        adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 })
      ).rejects.toThrow();
    });

    it("handles ECONNREFUSED and sets error state", async () => {
      mockFetch.mockRejectedValue(new Error("ECONNREFUSED Connection refused"));
      await expect(
        adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 })
      ).rejects.toThrow("Connection refused");
      expect(adapter.getStatus()).toBe("error");
    });

    it("handles ENOTFOUND as device unreachable", async () => {
      mockFetch.mockRejectedValue(new Error("ENOTFOUND getaddrinfo"));
      await expect(
        adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 })
      ).rejects.toThrow("Device unreachable");
    });

    it("handles ETIMEDOUT as connection timeout", async () => {
      mockFetch.mockRejectedValue(new Error("ETIMEDOUT timeout"));
      await expect(
        adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 })
      ).rejects.toThrow("Connection timeout");
    });

    it("handles EngineError and rethrows", async () => {
      const { EngineError, EngineErrorCode } = await import(
        "../engine-errors.js"
      );
      mockFetch.mockRejectedValue(
        new EngineError(EngineErrorCode.CONNECTION_REFUSED, "Custom", {
          ip: "10.0.0.1",
          port: 8088,
        })
      );
      await expect(
        adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 })
      ).rejects.toThrow("Custom");
    });

    it("handles generic network error", async () => {
      mockFetch.mockRejectedValue(new Error("Unknown network failure"));
      await expect(
        adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 })
      ).rejects.toThrow("Network error");
    });

    it("never reports connected when the macro list fails during the connect", async () => {
      const statuses: string[] = [];
      adapter.onStateChange((state) => statuses.push(state.status));
      mockFetch
        .mockResolvedValueOnce(
          okResponse("<vmix><version>29.0.0.0</version></vmix>")
        )
        .mockRejectedValue(new Error("ECONNRESET"));

      await expect(
        adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 })
      ).rejects.toThrow();

      expect(statuses).not.toContain("connected");
      expect(statuses.at(-1)).toBe("error");
    });

    it("reports connected together with its macros", async () => {
      const states: Array<{ status: string; macros: number }> = [];
      adapter.onStateChange((state) =>
        states.push({ status: state.status, macros: state.macros.length })
      );
      mockFetch
        .mockResolvedValueOnce(
          okResponse("<vmix><version>29.0.0.0</version></vmix>")
        )
        .mockResolvedValue(
          okResponse(
            '<vmix><macros><macro number="1" name="Macro 1" running="False"/></macros></vmix>'
          )
        );

      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });

      expect(states.find((state) => state.status === "connected")).toEqual({
        status: "connected",
        macros: 1,
      });
    });

    it("starts no poll while the last one is still waiting for its answer", async () => {
      jest.useFakeTimers();
      mockFetch
        .mockResolvedValueOnce(
          okResponse("<vmix><version>29.0.0.0</version></vmix>")
        )
        .mockResolvedValueOnce(okResponse("<vmix><macros></macros></vmix>"))
        .mockImplementation(() => new Promise(() => {}));
      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });
      const calls = mockFetch.mock.calls.length;

      // Shorter than the request timeout: the first poll is still waiting.
      await jest.advanceTimersByTimeAsync(4500);

      expect(mockFetch).toHaveBeenCalledTimes(calls + 1);
    });

    it("transitions to error after consecutive polling failures", async () => {
      jest.useFakeTimers();
      mockFetch
        .mockResolvedValueOnce(
          okResponse("<vmix><version>29.0.0.0</version></vmix>")
        )
        .mockResolvedValueOnce(
          okResponse(
            '<vmix><macros><macro number="1" name="Macro 1" running="False"/></macros></vmix>'
          )
        )
        .mockRejectedValue(new Error("ECONNREFUSED Connection refused"));

      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });
      expect(adapter.getStatus()).toBe("connected");

      await jest.advanceTimersByTimeAsync(2000);
      expect(adapter.getStatus()).toBe("connected");

      await jest.advanceTimersByTimeAsync(2000);
      expect(adapter.getStatus()).toBe("error");
      expect(adapter.getState().error).toContain("Connection refused");
    });
  });

  describe("disconnect", () => {
    it("resets state", async () => {
      mockFetch
        .mockResolvedValueOnce(
          okResponse("<vmix><version>29.0.0.47</version></vmix>")
        )
        .mockResolvedValue(okResponse("<vmix></vmix>"));
      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });
      await adapter.disconnect();
      expect(adapter.getStatus()).toBe("disconnected");
      expect(adapter.getMacros()).toHaveLength(0);
    });
  });

  describe("runMacro", () => {
    it("throws when not connected", async () => {
      await expect(adapter.runMacro(1)).rejects.toThrow("not connected");
    });

    it("throws for invalid macro ID", async () => {
      mockFetch
        .mockResolvedValueOnce(
          okResponse("<vmix><version>29.0.0.47</version></vmix>")
        )
        .mockResolvedValue(okResponse("<vmix></vmix>"));
      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });
      await expect(adapter.runMacro(0)).rejects.toThrow("Invalid macro ID");
    });

    it("rejects macro execution because the HTTP API does not document MacroStart", async () => {
      mockFetch
        .mockResolvedValueOnce(
          okResponse("<vmix><version>29.0.0.47</version></vmix>")
        )
        .mockResolvedValue(okResponse("<vmix></vmix>"));
      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });
      await expect(adapter.runMacro(1)).rejects.toThrow(
        "vMix macro execution by ID is not documented in the current HTTP API"
      );
    });

    it("surfaces the documented-api error when running a macro", async () => {
      mockFetch
        .mockResolvedValueOnce(
          okResponse("<vmix><version>29.0.0.47</version></vmix>")
        )
        .mockResolvedValueOnce(okResponse("<vmix></vmix>"));
      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });
      await expect(adapter.runMacro(1)).rejects.toThrow(
        "Failed to run macro 1: vMix macro execution by ID is not documented in the current HTTP API"
      );
    });

    it("keeps the adapter connected when macro execution is unsupported", async () => {
      mockFetch
        .mockResolvedValueOnce(
          okResponse("<vmix><version>29.0.0.47</version></vmix>")
        )
        .mockResolvedValueOnce(okResponse("<vmix></vmix>"));

      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });
      await expect(adapter.runMacro(1)).rejects.toThrow(
        "Failed to run macro 1"
      );
      expect(adapter.getStatus()).toBe("connected");
    });
  });

  describe("stopMacro", () => {
    it("throws when not connected", async () => {
      await expect(adapter.stopMacro(1)).rejects.toThrow("not connected");
    });

    it("throws for invalid macro ID", async () => {
      mockFetch
        .mockResolvedValueOnce(
          okResponse("<vmix><version>29.0.0.47</version></vmix>")
        )
        .mockResolvedValue(okResponse("<vmix></vmix>"));
      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });
      await expect(adapter.stopMacro(0)).rejects.toThrow("Invalid macro ID");
    });

    it("rejects macro stop because the HTTP API does not document MacroStop", async () => {
      mockFetch
        .mockResolvedValueOnce(
          okResponse("<vmix><version>29.0.0.47</version></vmix>")
        )
        .mockResolvedValue(okResponse("<vmix></vmix>"));
      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });
      await expect(adapter.stopMacro(1)).rejects.toThrow(
        "vMix macro stop by ID is not documented in the current HTTP API"
      );
    });

    it("surfaces the documented-api error when stopping a macro", async () => {
      mockFetch
        .mockResolvedValueOnce(
          okResponse("<vmix><version>29.0.0.47</version></vmix>")
        )
        .mockResolvedValueOnce(okResponse("<vmix></vmix>"));
      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });
      await expect(adapter.stopMacro(1)).rejects.toThrow(
        "Failed to stop macro 1: vMix macro stop by ID is not documented in the current HTTP API"
      );
    });
  });

  describe("runVmixAction", () => {
    it("throws when not connected", async () => {
      await expect(
        adapter.runVmixAction({
          actionType: "script_start",
          scriptName: "Broadify_Button_1",
        }),
      ).rejects.toThrow("not connected");
    });

    it("calls ScriptStart when requested", async () => {
      mockFetch
        .mockResolvedValueOnce(
          okResponse("<vmix><version>29.0.0.47</version></vmix>")
        )
        .mockResolvedValueOnce(okResponse("<vmix></vmix>"))
        .mockResolvedValueOnce(okResponse("OK"));
      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });

      const result = await adapter.runVmixAction({
        actionType: "script_start",
        scriptName: "Broadify_Button_1",
      });

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("Function=ScriptStart"),
        expect.any(Object)
      );
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("Value=Broadify_Button_1"),
        expect.any(Object)
      );
      expect(result).toEqual({
        actionType: "script_start",
        scriptName: "Broadify_Button_1",
        executedFunction: "ScriptStart",
      });
    });

    it("calls ScriptStop when requested", async () => {
      mockFetch
        .mockResolvedValueOnce(
          okResponse("<vmix><version>29.0.0.47</version></vmix>")
        )
        .mockResolvedValueOnce(okResponse("<vmix></vmix>"))
        .mockResolvedValueOnce(okResponse("OK"));
      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });

      const result = await adapter.runVmixAction({
        actionType: "script_stop",
        scriptName: "Broadify_Button_1",
      });

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("Function=ScriptStop"),
        expect.any(Object)
      );
      expect(result).toEqual({
        actionType: "script_stop",
        scriptName: "Broadify_Button_1",
        executedFunction: "ScriptStop",
      });
    });

    it("keeps the adapter connected when ScriptStart returns an API error", async () => {
      mockFetch
        .mockResolvedValueOnce(
          okResponse("<vmix><version>29.0.0.47</version></vmix>")
        )
        .mockResolvedValueOnce(okResponse("<vmix></vmix>"))
        .mockResolvedValueOnce(notOkResponse(500));

      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });

      await expect(
        adapter.runVmixAction({
          actionType: "script_start",
          scriptName: "MissingScript",
        }),
      ).rejects.toThrow("Failed to execute vMix action");

      expect(adapter.getStatus()).toBe("connected");
      expect(adapter.getState().error).toContain("vMix API request failed");
    });
  });

  describe("ensureVmixBrowserInput", () => {
    it("throws when not connected", async () => {
      await expect(
        adapter.ensureVmixBrowserInput({
          url: "http://127.0.0.1:8787/graphics/browser-input",
          inputName: "Broadify Browser Input",
        }),
      ).rejects.toThrow("not connected");
    });

    it("updates an existing browser input matched by name", async () => {
      mockFetch
        .mockResolvedValueOnce(okResponse("29.0.0.0"))
        .mockResolvedValueOnce(okResponse("<vmix></vmix>"))
        .mockResolvedValueOnce(
          okResponse(
            browserInputsXml(
              '<input key="123" number="7" title="Broadify Browser Input" shortTitle="Broadify Browser Input" type="Browser" />',
            ),
          ),
        )
        .mockResolvedValueOnce(okResponse("OK"))
        .mockResolvedValueOnce(okResponse("OK"));

      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });

      const result = await adapter.ensureVmixBrowserInput({
        url: "http://127.0.0.1:8787/graphics/browser-input",
        inputName: "Broadify Browser Input",
      });

      expect(result).toEqual({
        action: "updated_existing",
        inputNumber: 7,
        inputKey: "123",
        inputName: "Broadify Browser Input",
        browserInputUrl: "http://127.0.0.1:8787/graphics/browser-input",
      });
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("Function=SetInputName"),
        expect.any(Object),
      );
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("Function=BrowserNavigate"),
        expect.any(Object),
      );
    });

    it("creates and names a new browser input when none exists yet", async () => {
      mockFetch
        .mockResolvedValueOnce(okResponse("29.0.0.0"))
        .mockResolvedValueOnce(okResponse("<vmix></vmix>"))
        .mockResolvedValueOnce(okResponse(browserInputsXml("")))
        .mockResolvedValueOnce(okResponse("OK"))
        .mockResolvedValueOnce(
          okResponse(
            browserInputsXml(
              '<input key="broadify-9" number="9" title="Input 9" shortTitle="Input 9" type="Browser" />',
            ),
          ),
        )
        .mockResolvedValueOnce(okResponse("OK"))
        .mockResolvedValueOnce(okResponse("OK"));

      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });

      const result = await adapter.ensureVmixBrowserInput({
        url: "http://127.0.0.1:8787/graphics/browser-input",
        inputName: "Broadify Browser Input",
      });

      expect(result).toEqual({
        action: "created",
        inputNumber: 9,
        inputKey: "broadify-9",
        inputName: "Broadify Browser Input",
        browserInputUrl: "http://127.0.0.1:8787/graphics/browser-input",
      });
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("Function=AddInput"),
        expect.any(Object),
      );
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("Function=SetInputName"),
        expect.any(Object),
      );
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("Function=BrowserNavigate"),
        expect.any(Object),
      );
    });
  });

  describe("getMacros", () => {
    it("parses JSON format when XML not present", async () => {
      const macroJson = JSON.stringify({
        macros: [
          { number: 1, name: "Macro 1", running: false },
          { number: 2, name: "Macro 2", running: true },
        ],
      });
      mockFetch
        .mockResolvedValueOnce(okResponse(""))
        .mockResolvedValue(okResponse(macroJson));
      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });
      const macros = adapter.getMacros();
      expect(macros).toHaveLength(2);
      expect(macros[0]).toEqual({ id: 1, name: "Macro 1", status: "idle" });
      expect(macros[1]).toEqual({ id: 2, name: "Macro 2", status: "running" });
    });
  });

  describe("onStateChange", () => {
    it("calls callback on state change and returns unsubscribe", async () => {
      const callback = jest.fn();
      const unsubscribe = adapter.onStateChange(callback);
      mockFetch.mockResolvedValue(okResponse("<vmix></vmix>"));
      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });
      expect(callback).toHaveBeenCalled();
      unsubscribe();
      callback.mockClear();
      await adapter.disconnect();
      expect(callback).not.toHaveBeenCalled();
    });
  });

  describe("getState", () => {
    it("returns full state after connect", async () => {
      mockFetch.mockResolvedValue(okResponse("<vmix></vmix>"));
      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });
      const state = adapter.getState();
      expect(state.status).toBe("connected");
      expect(state.ip).toBe("10.0.0.1");
      expect(state.port).toBe(8088);
      expect(state.type).toBe("vmix");
    });
  });

  describe("activator feed (session log) follows the listeners", () => {
    class FakeSocket extends EventEmitter {
      readonly connect = jest.fn();
      readonly write = jest.fn();
      readonly setTimeout = jest.fn();
      readonly setKeepAlive = jest.fn();
      readonly destroy = jest.fn();
    }
    let sockets: FakeSocket[];
    const createActivatorSocket = () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket as unknown as Socket;
    };

    beforeEach(() => {
      sockets = [];
      mockFetch.mockResolvedValue(okResponse("<vmix></vmix>"));
      adapter = new VmixAdapter({ createActivatorSocket });
    });

    it("opens TCP 8099 on connect when subscribed before connect (engine service order)", async () => {
      const received: Array<{ type: string }> = [];
      const unsubscribe = adapter.onSwitcherEvent((event) => received.push(event));
      expect(sockets).toHaveLength(0); // not connected yet
      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });
      expect(sockets).toHaveLength(1);
      expect(sockets[0].connect).toHaveBeenCalledWith(8099, "10.0.0.1");

      sockets[0].emit("data", Buffer.from("ACTS OK Recording 0 1\r\n"));
      expect(received.map((event) => event.type)).toEqual(["recording_started"]);

      unsubscribe();
      expect(sockets[0].destroy).toHaveBeenCalledTimes(1);
      expect(sockets).toHaveLength(1);
    });

    it("opens with the first subscription on a connected vMix and closes with the last unsubscribe", async () => {
      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });
      expect(sockets).toHaveLength(0);

      const first = adapter.onSwitcherEvent(() => undefined);
      const second = adapter.onSwitcherEvent(() => undefined);
      expect(sockets).toHaveLength(1);

      first();
      expect(sockets[0].destroy).not.toHaveBeenCalled();
      second();
      expect(sockets[0].destroy).toHaveBeenCalledTimes(1);

      // Nothing reconnects after the last unsubscribe, and disconnect stays clean.
      sockets[0].emit("close");
      await adapter.disconnect();
      expect(sockets).toHaveLength(1);
    });

    it("does not reopen after disconnect when a listener is still subscribed", async () => {
      adapter.onSwitcherEvent(() => undefined);
      await adapter.connect({ type: "vmix", ip: "10.0.0.1", port: 8088 });
      await adapter.disconnect();
      expect(sockets[0].destroy).toHaveBeenCalledTimes(1);
      adapter.onSwitcherEvent(() => undefined);
      expect(sockets).toHaveLength(1);
    });
  });
});
