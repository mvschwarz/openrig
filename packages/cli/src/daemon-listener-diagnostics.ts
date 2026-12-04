import { BlockList, isIP } from "node:net";
import type { BearerChecks, BindPlan } from "@openrig/daemon/bind-plan";
import { formatDaemonHostForUrl } from "./client.js";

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

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8);
loopback.addAddress("::1", "ipv6");

function isLoopbackHost(host: string): boolean {
  if (/^localhost\.?$/i.test(host)) return true;
  const address = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const ip = isIP(address);
  return ip !== 0 && loopback.check(address, ip === 6 ? "ipv6" : "ipv4");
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
    const addresses = evidence.bound.filter(({ address }) => !isLoopbackHost(address)).map(endpoint);
    if (addresses.length) return `Warning: non-loopback listener(s) ${addresses.join(", ")} have no ${detail} for their respective routes.`;
  } else {
    // A hostname's scope is unknown without a bound address. Do not resolve it from this CLI.
    const planned = evidence?.plan?.hosts.filter(host => !isLoopbackHost(host));
    if (planned?.length) return `Warning: If any of the planned hosts (${planned.join(", ")}) bind a non-loopback address, they have no ${detail} for their respective routes. Reachability is unverified.`;
  }
  return undefined;
}
