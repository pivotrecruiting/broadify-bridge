import { getNetworkFingerprint } from "./network-fingerprint.js";

const v4 = (address: string, internal = false) => ({
  address,
  netmask: "255.255.255.0",
  family: "IPv4" as const,
  mac: "00:00:00:00:00:00",
  internal,
  cidr: `${address}/24`,
});

const v6 = (address: string, internal = false) => ({
  address,
  netmask: "ffff:ffff:ffff:ffff::",
  family: "IPv6" as const,
  mac: "00:00:00:00:00:00",
  internal,
  cidr: `${address}/64`,
  scopeid: 0,
});

describe("getNetworkFingerprint", () => {
  it("is the same for the same addresses in another order", () => {
    const first = getNetworkFingerprint({
      en0: [v4("192.168.1.20"), v6("2001:db8::1")],
      en7: [v4("10.0.0.5")],
    });
    const second = getNetworkFingerprint({
      en7: [v4("10.0.0.5")],
      en0: [v6("2001:db8::1"), v4("192.168.1.20")],
    });

    expect(first).toBe(second);
  });

  it("changes when an address changes", () => {
    const before = getNetworkFingerprint({ en0: [v4("192.168.1.20")] });
    const after = getNetworkFingerprint({ en0: [v4("192.168.43.7")] });

    expect(after).not.toBe(before);
  });

  it("changes when the same address moves to another interface", () => {
    const wifi = getNetworkFingerprint({ en0: [v4("192.168.1.20")] });
    const cable = getNetworkFingerprint({ en7: [v4("192.168.1.20")] });

    expect(cable).not.toBe(wifi);
  });

  it("changes when an interface comes or goes", () => {
    const one = getNetworkFingerprint({ en0: [v4("192.168.1.20")] });
    const two = getNetworkFingerprint({
      en0: [v4("192.168.1.20")],
      en7: [v4("10.0.0.5")],
    });

    expect(two).not.toBe(one);
    expect(getNetworkFingerprint({})).not.toBe(one);
  });

  it("ignores loopback and link-local addresses, which come and go without a network change", () => {
    const plain = getNetworkFingerprint({ en0: [v4("192.168.1.20")] });
    const noisy = getNetworkFingerprint({
      lo0: [v4("127.0.0.1", true), v6("::1", true)],
      en0: [v4("192.168.1.20"), v6("fe80::1c2d:3e4f:5a6b:7c8d")],
      awdl0: [v6("FE80::a4b3:c2ff:fed1:e0f9")],
      en5: [v4("169.254.12.7")],
    });

    expect(noisy).toBe(plain);
  });

  it("is empty without any network", () => {
    expect(getNetworkFingerprint({})).toBe("");
    expect(getNetworkFingerprint({ lo0: [v4("127.0.0.1", true)], en0: undefined })).toBe("");
  });
});
