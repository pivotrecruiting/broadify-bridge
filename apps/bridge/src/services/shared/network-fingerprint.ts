type NetworkAddressT = {
  address: string;
  internal: boolean;
};

export type NetworkInterfacesT = Record<string, NetworkAddressT[] | undefined>;

/**
 * Link-local addresses (169.254.0.0/16, fe80::/10) come and go without the
 * machine changing its network (AirDrop's `awdl0`, VPN tunnels, a port
 * without DHCP), so they say nothing about the way to the internet.
 */
const isLinkLocal = (address: string): boolean => {
  const normalized = address.toLowerCase();
  return normalized.startsWith("169.254.") || /^fe[89ab][0-9a-f]:/.test(normalized);
};

/**
 * One string for "which networks is this machine on": every routable address
 * with its interface, in a stable order. Two fingerprints differ exactly when
 * an address or an interface came, went or changed.
 *
 * @param interfaces The result of `os.networkInterfaces()`.
 * @returns The fingerprint; empty without any network.
 */
export function getNetworkFingerprint(interfaces: NetworkInterfacesT): string {
  const entries: string[] = [];
  for (const [name, addresses] of Object.entries(interfaces)) {
    for (const info of addresses ?? []) {
      if (info.internal || isLinkLocal(info.address)) {
        continue;
      }
      entries.push(`${name}=${info.address.toLowerCase()}`);
    }
  }
  return entries.sort().join(",");
}
