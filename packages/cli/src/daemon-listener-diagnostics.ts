import { isIP } from "node:net";
import type { NetworkInterfaceInfo } from "node:os";
import { classifyListenAddress, wildcardExposure, type BearerChecks, type BindPlan, type ListenAddressClass } from "@openrig/daemon/bind-plan";
import { formatDaemonHostForUrl } from "./client.js";
import { DAEMON_RESTART_HINT } from "./daemon-restart-hint.js";

export interface DaemonListenerEvidence {
  plan?: Pick<BindPlan, "mode" | "hosts" | "tailscaleDetected">;
  /** Bound daemon HTTP sockets; absent when health only reports the startup plan. */
  bound?: Array<{ address: string; port: number }>;
}

export function readDaemonListenerEvidence(body: unknown): DaemonListenerEvidence | undefined {
  const { bind, listeners } = (body ?? {}) as { bind?: unknown; listeners?: unknown };
  const plan = bind as Partial<NonNullable<DaemonListenerEvidence["plan"]>> | null;
  const bound = Array.isArray(listeners) && listeners.every((entry) => entry
    && typeof entry.address === "string" && isIP(entry.address)
    && Number.isInteger(entry.port) && entry.port > 0 && entry.port <= 65535)
    ? listeners.map(({ address, port }) => ({ address, port })) : undefined;
  if (plan && (plan.mode === "default" || plan.mode === "explicit") && typeof plan.tailscaleDetected === "boolean"
    && Array.isArray(plan.hosts) && plan.hosts.length > 0
    && plan.hosts.every(host => typeof host === "string" && /^[\x21-\x7e]+$/.test(host))) {
    return { plan: { mode: plan.mode, hosts: plan.hosts, tailscaleDetected: plan.tailscaleDetected }, bound };
  }
  return bound ? { bound } : undefined;
}

/** Loopback and tailnet addresses get no bearer reminder: on the tailnet, Tailscale's access controls decide who reaches it.
 *  A hostname counts as outside them, since its scope is unknown without resolving it. */
function outsideLoopbackAndTailnet(host: string): boolean {
  const kind = classifyListenAddress(host);
  return kind !== "loopback" && kind !== "tailnet";
}

const endpoint = ({ address, port }: { address: string; port: number }) => `${formatDaemonHostForUrl(address)}:${port}`;

export function daemonListenerLines(evidence?: DaemonListenerEvidence): string[] {
  const lines = [evidence?.bound
    ? `Daemon-reported listeners: ${evidence.bound.map(endpoint).join(", ") || "none"}. Reachability from other hosts was not tested.`
    : "Daemon-reported listeners: unknown (/healthz did not report bound addresses)."];
  if (evidence?.plan) {
    const { mode, hosts, tailscaleDetected } = evidence.plan;
    lines.push(`Bind plan (${mode}; Tailscale ${tailscaleDetected ? "detected" : "not detected"}): ${hosts.join(", ")}.`);
  }
  return lines;
}

/** These checks apply only to their respective routes, not global authentication. */
export function daemonListenerBearerWarning(evidence?: DaemonListenerEvidence, checks?: BearerChecks): string | undefined {
  const missing = [checks?.operator === "absent" ? "operator" : null, checks?.terminal === "absent" ? "terminal" : null].filter(Boolean);
  if (!missing.length) return undefined;
  const detail = `${missing.join(" or ")} bearer check${missing.length === 2 ? "s" : ""} configured`;
  if (evidence?.bound) {
    const addresses = evidence.bound.filter(({ address }) => outsideLoopbackAndTailnet(address)).map(endpoint);
    if (addresses.length) return `Warning: listener(s) outside loopback and the tailnet (${addresses.join(", ")}) have no ${detail} for their respective routes.`;
  } else {
    // A hostname's scope is unknown without a bound address. Do not resolve it from this CLI.
    const planned = evidence?.plan?.hosts.filter(outsideLoopbackAndTailnet);
    if (planned?.length) return `Warning: If any of the planned hosts (${planned.join(", ")}) bind an address outside loopback and the tailnet, they have no ${detail} for their respective routes. Reachability is unverified.`;
  }
  return undefined;
}

const RANGE_WORDS: Record<ListenAddressClass, string> = { loopback: "loopback", tailnet: "tailnet", private: "local network",
  "link-local": "link-local", wildcard: "every interface", public: "public" };

/** What a local bind check can't see, said on every result so a clean one never reads as "safe from the internet". */
const FORWARDING_UNKNOWN = "This doesn't show whether a tunnel, reverse proxy or port forward (cloudflared, Tailscale Serve or Funnel, ssh -R, nginx) passes outside traffic to it; forwarded traffic arrives from loopback and looks local.";

export const DAEMON_EXPOSURE_FIX = `Listen on loopback and your tailnet instead: rig config reset daemon.host (or rig config set daemon.host 127.0.0.1 for this machine only), clear the OPENRIG_BIND_HOST environment variable where the daemon starts, then restart the daemon (${DAEMON_RESTART_HINT}). Use Tailscale ACLs to decide which machines reach the tailnet address. See docs/reference/daemon-http-clients.md.`;

export interface DaemonExposure { status: "pass" | "warn" | "skipped"; message: string; fix?: string }

/** This machine's interfaces when the daemon reached at `host` runs here (a loopback or wildcard host, or one of this
 *  machine's own addresses); otherwise undefined, because they'd say nothing about the daemon's machine. */
export function interfacesWhenLocal(host: string, interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>):
  NodeJS.Dict<NetworkInterfaceInfo[]> | undefined {
  const kind = classifyListenAddress(host);
  const plain = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const local = kind === "loopback" || kind === "wildcard"
    || Object.values(interfaces).some(list => list?.some(info => info.address === plain));
  return local ? interfaces : undefined;
}

/** Whether the daemon's bound listeners include a public address, by address range: a public listener, or a wildcard
 *  that opens a public interface address. `interfaces` are this machine's, passed only when the daemon runs here;
 *  without them a wildcard's addresses on the daemon's machine are unknown, and say so. No probe is made. */
export function daemonExposure(evidence?: DaemonListenerEvidence, interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>): DaemonExposure {
  if (!evidence?.bound) {
    return { status: "skipped", message: "Exposure unknown: /healthz did not report bound addresses (the daemon didn't answer, or is 0.7.29 or earlier)." };
  }
  const exposed: string[] = [];
  const notes: string[] = [];
  for (const listener of evidence.bound) {
    const kind = classifyListenAddress(listener.address);
    if (kind === "public") exposed.push(`${endpoint(listener)}, a public address`);
    else if (kind === "wildcard" && !interfaces) {
      exposed.push(`${endpoint(listener)}, every interface of the daemon's machine (which addresses that opens can't be read from here: run rig doctor there)`);
    } else if (kind === "wildcard") {
      const opened = wildcardExposure(listener.address, interfaces!);
      const listed = opened.map(({ address, class: range }) => `${address} (${RANGE_WORDS[range]})`).join(", ") || "no address beyond loopback";
      if (opened.some(({ class: range }) => range === "public")) exposed.push(`${endpoint(listener)}, every interface; on this machine that includes ${listed}`);
      else notes.push(`${endpoint(listener)} listens on every interface; on this machine that's ${listed}.`);
    } else if (kind === "private" || kind === "link-local") {
      notes.push(`${endpoint(listener)} is a ${RANGE_WORDS[kind]} address, which other machines on that network can reach.`);
    }
  }
  const noted = notes.length ? ` ${notes.join(" ")}` : "";
  if (exposed.length) {
    return { status: "warn", fix: DAEMON_EXPOSURE_FIX, message: `The daemon is listening on ${exposed.join("; ")}. Anyone who can reach ${exposed.length > 1 ? "these" : "it"} can use this daemon's API: OPENRIG_AUTH_BEARER_TOKEN covers only the routes that check it, and /api/queue, /api/files, /api/config and others don't. Whether the internet can actually reach it depends on firewalls, NAT and port forwarding, which this check can't see.${noted}` };
  }
  return { status: "pass", message: `No public listener: ${evidence.bound.map(endpoint).join(", ") || "none"}.${noted} ${FORWARDING_UNKNOWN}` };
}
