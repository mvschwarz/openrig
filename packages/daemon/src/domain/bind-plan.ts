// OPR.0.5.5.20 — DAEMON BIND PROVENANCE: the pure bind-plan resolver. Bind intent
// reaches the daemon ONLY through the dedicated OPENRIG_BIND_HOST surface; the
// overloaded routing env (OPENRIG_HOST/RIGGED_HOST — a client endpoint any managed
// environment may inject) can NEVER select the single-bind branch. The lived cost of
// the old conflation: the parent daemon inherited OPENRIG_HOST=127.0.0.1 from a
// maintenance command run in a managed environment and silently lost its Tailscale
// listener (operator baton). This re-grounds the
// auth-bearer-tailscale-trust ruling — explicit opt-in vs default — on a channel that
// managed environments never inject; it does not overturn it.

import { BlockList, isIP } from "node:net";
import type { NetworkInterfaceInfo } from "node:os";

export interface BindPlanInput {
  /** The DEDICATED bind-intent env (OPENRIG_BIND_HOST). Whitespace-only = absent. */
  bindHostEnv: string | undefined;
  /** The overloaded ROUTING env (OPENRIG_HOST/RIGGED_HOST) — observed for provenance
   *  honesty, never consulted for bind policy. */
  routingHostEnv: string | undefined;
  /** The active tailscale interface IP, when present. */
  tailscaleIp: string | null;
}

export interface BindPlan {
  mode: "explicit" | "default";
  hosts: string[];
  tailscaleDetected: boolean;
  /** Set when a routing env value was present and IGNORED for bind policy — the
   *  provenance line the daemon logs so the ignore is never silent. */
  ignoredRoutingHost?: string;
}

export function resolveBindPlan(input: BindPlanInput): BindPlan {
  const bindHost = input.bindHostEnv?.trim() || undefined;
  const routingHost = input.routingHostEnv?.trim() || undefined;
  const tailscaleDetected = input.tailscaleIp !== null;
  if (bindHost) {
    return { mode: "explicit", hosts: [bindHost], tailscaleDetected };
  }
  const hosts = input.tailscaleIp ? ["127.0.0.1", input.tailscaleIp] : ["127.0.0.1"];
  return {
    mode: "default",
    hosts,
    tailscaleDetected,
    ...(routingHost ? { ignoredRoutingHost: routingHost } : {}),
  };
}

// Exposure: where a bound listen address can be reached from, by its address range alone. That's all a local bind check
// can see: firewalls, NAT, port forwards and tunnels are invisible here, so nothing below ever says an address is safe
// from the internet, only that its range isn't public. An address it can't read counts as public, never as safe.

export type ListenAddressClass = "loopback" | "tailnet" | "private" | "link-local" | "wildcard" | "public";

function ranges(entries: Array<[string, number, "ipv4" | "ipv6"]>): BlockList {
  const list = new BlockList();
  for (const [network, prefix, type] of entries) list.addSubnet(network, prefix, type);
  return list;
}
const LOOPBACK = ranges([["127.0.0.0", 8, "ipv4"], ["::1", 128, "ipv6"]]);
// Tailscale's ranges. A non-Tailscale CGNAT address also lands here; neither range is publicly routable.
const TAILNET = ranges([["100.64.0.0", 10, "ipv4"], ["fd7a:115c:a1e0::", 48, "ipv6"]]);
const PRIVATE = ranges([["10.0.0.0", 8, "ipv4"], ["172.16.0.0", 12, "ipv4"], ["192.168.0.0", 16, "ipv4"], ["fc00::", 7, "ipv6"]]);
const LINK_LOCAL = ranges([["169.254.0.0", 16, "ipv4"], ["fe80::", 10, "ipv6"]]);
const WILDCARD = ranges([["0.0.0.0", 32, "ipv4"], ["::", 128, "ipv6"]]);

/** The address itself: brackets, a zone id and an IPv4-mapped IPv6 prefix removed. */
function plainAddress(address: string): string {
  let plain = address.trim();
  if (plain.startsWith("[") && plain.endsWith("]")) plain = plain.slice(1, -1);
  const zone = plain.indexOf("%");
  if (zone >= 0) plain = plain.slice(0, zone);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(plain);
  return mapped ? mapped[1]! : plain;
}

/** The range a listen address belongs to. A name other than localhost, or anything unreadable, is `public`. */
export function classifyListenAddress(address: string): ListenAddressClass {
  const plain = plainAddress(address);
  if (/^localhost\.?$/i.test(plain)) return "loopback";
  const version = isIP(plain);
  if (version === 0) return "public";
  const type = version === 6 ? "ipv6" : "ipv4";
  if (WILDCARD.check(plain, type)) return "wildcard";
  if (LOOPBACK.check(plain, type)) return "loopback";
  if (TAILNET.check(plain, type)) return "tailnet";
  if (PRIVATE.check(plain, type)) return "private";
  if (LINK_LOCAL.check(plain, type)) return "link-local";
  return "public";
}

/** The non-internal interface addresses a wildcard listener opens, each classified: `0.0.0.0` opens IPv4; `::` opens
 *  IPv6 and, as Node binds it dual-stack by default, IPv4 too. Interfaces are passed in (os.networkInterfaces()). */
export function wildcardExposure(address: string, interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>):
  Array<{ address: string; class: ListenAddressClass }> {
  const ipv6 = isIP(plainAddress(address)) === 6;
  const opened = new Map<string, ListenAddressClass>();
  for (const list of Object.values(interfaces)) {
    for (const info of list ?? []) {
      const family = String(info.family) === "6" || info.family === "IPv6" ? "IPv6" : "IPv4";
      if (info.internal || (!ipv6 && family !== "IPv4")) continue;
      opened.set(info.address, classifyListenAddress(info.address));
    }
  }
  return [...opened].map(([opens, kind]) => ({ address: opens, class: kind }));
}

/** The public addresses a listener makes reachable: itself when it's public, or a wildcard's public interface addresses.
 *  Empty when none (loopback, tailnet, local network and link-local don't count). */
export function publicExposure(address: string, interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): string[] {
  const kind = classifyListenAddress(address);
  if (kind === "public") return [plainAddress(address)];
  if (kind !== "wildcard") return [];
  return wildcardExposure(address, interfaces).filter(opened => opened.class === "public").map(opened => opened.address);
}

const endpointOf = (address: string, port: number) => `${isIP(plainAddress(address)) === 6 ? `[${plainAddress(address)}]` : plainAddress(address)}:${port}`;

/** The daemon's log line for a listener that's reachable on a public address, or undefined. `what` names the listener. */
export function exposureLogLine(what: string, address: string, port: number, interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>,
  settings: string): string | undefined {
  const exposed = publicExposure(address, interfaces);
  if (exposed.length === 0) return undefined;
  const where = classifyListenAddress(address) === "wildcard"
    ? `${endpointOf(address, port)}, which on this machine includes the public address${exposed.length > 1 ? "es" : ""} ${exposed.join(", ")}`
    : `${endpointOf(address, port)}, a public address`;
  return `[exposure] WARNING: ${what} is listening on ${where}. Anyone who can reach it can use it; a bearer token covers only the routes that check one. Whether the internet can reach it depends on firewalls, NAT and forwarding, which aren't visible here. To keep it on loopback and your tailnet: unset ${settings}, then restart. Guide: docs/reference/daemon-http-clients.md`;
}
