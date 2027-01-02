import {
  buildBrowserInputPagePolicy,
  buildRendererPagePolicy,
  isRendererRequestAllowed,
} from "./page-security.js";

describe("graphics page security", () => {
  it("lets the studio renderer load assets and embedded data only", () => {
    expect(isRendererRequestAllowed("asset://logo-1/", false)).toBe(true);
    expect(isRendererRequestAllowed("data:image/png;base64,AA==", false)).toBe(true);
    for (const url of [
      "http://127.0.0.1:8088/api",
      "https://example.com/a.png",
      "file:///etc/hosts",
      "ws://localhost:1234/",
      "not a url",
    ]) {
      expect(isRendererRequestAllowed(url, false)).toBe(false);
    }
  });

  it("lets a meeting plane load browser sources and the bridge's own videos", () => {
    expect(isRendererRequestAllowed("https://example.com/", true)).toBe(true);
    expect(isRendererRequestAllowed("wss://example.com/live", true)).toBe(true);
    expect(
      isRendererRequestAllowed("http://127.0.0.1:8787/meeting/media/assets/a/video", true),
    ).toBe(true);
  });

  it("keeps a browser source away from the machine and the local network", () => {
    for (const url of [
      "http://127.0.0.1:8787/relay/command",
      "http://localhost:8787/meeting/media/assets/a/video",
      "http://192.168.0.10/",
      "ws://127.0.0.1:8787/ws",
      "file:///etc/hosts",
    ]) {
      expect(isRendererRequestAllowed(url, true)).toBe(false);
    }
  });

  it("runs only the page's own script", () => {
    for (const policy of [
      buildRendererPagePolicy("n1", false),
      buildRendererPagePolicy("n1", true),
      buildBrowserInputPagePolicy("n1"),
    ]) {
      expect(policy).toContain("default-src 'none'");
      expect(policy).toContain("script-src 'nonce-n1'");
      expect(policy).not.toContain("unsafe-eval");
      expect(policy).not.toMatch(/script-src[^;]*unsafe-inline/);
    }
    expect(buildRendererPagePolicy("n1", false)).not.toContain("frame-src");
    expect(buildRendererPagePolicy("n1", true)).toContain("frame-src https:");
  });
});
