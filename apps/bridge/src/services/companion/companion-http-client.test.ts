import { companionPressUrl, pressCompanionButton } from "./companion-http-client.js";

const CONFIG = { host: "192.168.1.20", http_port: 8000 };
const AT = { page: 2, row: 1, column: 3 };

function answer(status: number, body = ""): jest.Mock {
  return jest.fn().mockResolvedValue(new Response(status === 204 ? null : body, { status }));
}

describe("pressCompanionButton", () => {
  it("posts to the location's press route", async () => {
    const fetchFn = answer(200, "ok");
    await pressCompanionButton(CONFIG, AT, { fetchFn });
    expect(fetchFn).toHaveBeenCalledWith(
      "http://192.168.1.20:8000/api/location/2/1/3/press",
      expect.objectContaining({ method: "POST" })
    );
  });

  it("maps Companion's answers to stable codes", async () => {
    await expect(pressCompanionButton(CONFIG, AT, { fetchFn: answer(204) })).rejects.toMatchObject({ code: "companion_no_button" });
    await expect(pressCompanionButton(CONFIG, AT, { fetchFn: answer(403) })).rejects.toMatchObject({ code: "companion_http_disabled" });
    await expect(pressCompanionButton(CONFIG, AT, { fetchFn: answer(404) })).rejects.toMatchObject({ code: "companion_http_disabled" });
    await expect(pressCompanionButton(CONFIG, AT, { fetchFn: answer(500) })).rejects.toMatchObject({ code: "companion_protocol_error" });
  });

  it("maps a refused connection and a timeout", async () => {
    const refused = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    await expect(pressCompanionButton(CONFIG, AT, { fetchFn: jest.fn().mockRejectedValue(refused) })).rejects.toMatchObject({
      code: "companion_unreachable",
    });

    const hanging = jest.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))
        )
    );
    await expect(pressCompanionButton(CONFIG, AT, { fetchFn: hanging as unknown as typeof fetch, timeoutMs: 20 })).rejects.toMatchObject({
      code: "companion_timeout",
    });
  });

  it("puts an IPv6 host in brackets", () => {
    expect(companionPressUrl({ host: "fe80::1", http_port: 8000 }, AT)).toBe("http://[fe80::1]:8000/api/location/2/1/3/press");
  });
});
