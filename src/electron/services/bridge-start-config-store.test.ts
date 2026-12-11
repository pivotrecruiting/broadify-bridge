import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BridgeStartConfigStore } from "./bridge-start-config-store.js";

describe("BridgeStartConfigStore", () => {
  let dir: string;
  const filePath = () => path.join(dir, "bridge-start-config.json");

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-start-config-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("has nothing before the first start", () => {
    expect(new BridgeStartConfigStore(() => dir).load()).toBeNull();
  });

  it("saves the start config and loads it back", () => {
    new BridgeStartConfigStore(() => dir).save({
      host: "0.0.0.0",
      port: 8787,
      networkBindingId: "all",
    });

    expect(new BridgeStartConfigStore(() => dir).load()).toEqual({
      host: "0.0.0.0",
      port: 8787,
      networkBindingId: "all",
    });
  });

  it("saves only what belongs to the start config", () => {
    new BridgeStartConfigStore(() => dir).save({
      host: "127.0.0.1",
      port: 8787,
      userDataDir: "/somewhere",
    } as never);

    expect(JSON.parse(fs.readFileSync(filePath(), "utf-8"))).toEqual({
      host: "127.0.0.1",
      port: 8787,
    });
  });

  it("ignores a file that is not a start config", () => {
    fs.writeFileSync(filePath(), JSON.stringify({ host: "", port: 99999 }));

    expect(new BridgeStartConfigStore(() => dir).load()).toBeNull();
  });

  it("ignores a broken file", () => {
    fs.writeFileSync(filePath(), "{ not json");

    expect(new BridgeStartConfigStore(() => dir).load()).toBeNull();
  });

  it("refuses to save an invalid config", () => {
    expect(() =>
      new BridgeStartConfigStore(() => dir).save({ host: "", port: 8787 })
    ).toThrow();
    expect(fs.existsSync(filePath())).toBe(false);
  });
});
