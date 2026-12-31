import { execFile } from "node:child_process";
import { realpathSync, readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { isDeepStrictEqual } from "node:util";

/** Where Studio's UI answers a browser, beyond its own loopback page: each Tailscale Serve address the owner put in front of
 *  the UI's loopback port. `publicOrigins` names the ones the owner also opened to the internet with Funnel; they're in
 *  `origins` too, because the owner set them up, and the UI's reporter leaves them out of what it reports. */
export interface ServedOrigins {
  origins: string[];
  publicOrigins: string[];
  /** The owner's Serve addresses for Studio UI's preview slots (previewSlotPorts), by slot port: only the slots that have one,
   *  and absent when none do, so a Studio without them compares and composes as before. */
  slots?: Record<number, { origins: string[]; publicOrigins: string[] }>;
  /** What's funneled on this machine, for a Studio with no sign-in door; absent when nothing is (funnelPorts). */
  funnel?: FunnelFacts;
}

/** The facts a Studio with no sign-in door needs about Funnel, written as uiConfig.funnel: tailscaled's version, since its Serve
 *  proxy is what sets the Tailscale-Funnel-Request marker on a public request (1.72 and later), and each funneled address with the
 *  local address it reaches and how. They're for Studio's checks where that marker can't be relied on; Studio's refusal of a marked
 *  request doesn't need them. */
export interface FunnelFacts {
  /** tailscaled's major.minor.patch; null when it can't be read, which is never read as new enough. */
  tailscaleVersion: string | null;
  ports: FunnelPort[];
}

export interface FunnelPort {
  origin: string;
  /** The local host:port Tailscale passes the address's requests to; null when the entry can't be read. */
  target: string | null;
  /** "http": Tailscale's HTTP proxy, which sets the marker. "tcp": a TCP forward, which can't. */
  handler: "http" | "tcp";
}

export const NO_SERVED_ORIGINS: ServedOrigins = { origins: [], publicOrigins: [] };

type Json = Record<string, unknown>;
const record = (value: unknown): Json | null => (value && typeof value === "object" && !Array.isArray(value) ? value as Json : null);

/** Studio UI's preview slots: the loopback listeners it serves each running preview on, the UI port +41..44. They
 *  move with the UI port, so a Serve entry for an old slot port is simply not found after a move. */
export const previewSlotPorts = (uiPort: number): number[] => [41, 42, 43, 44].map(n => uiPort + n).filter(p => Number.isInteger(p) && p >= 1024 && p <= 65535);

/** Only the Studio's own persisted preview listeners, never arbitrary ports from the owner's Serve config. */
export function previewOriginPorts(file: string, includeRetired = false): number[] {
  try {
    const j = JSON.parse(readFileSync(file, "utf8")) as { version?: number; bindings?: Array<{ port?: number; retired?: boolean }> };
    if (j.version !== 1 || !Array.isArray(j.bindings)) return [];
    return [...new Set(j.bindings.filter(b => (includeRetired || b.retired === false) && Number.isInteger(b.port) && b.port! >= 1024 && b.port! <= 65535).map(b => b.port!))];
  } catch { return []; }
}

/** Whether a Serve handler's proxy target is the UI's own loopback port (`http://127.0.0.1:<port>`, as `tailscale serve
 *  <port>` writes it, or `localhost`, or a bare `host:port`). */
function proxiesTo(proxy: unknown, uiPort: number): boolean {
  if (typeof proxy !== "string" || !proxy.trim()) return false;
  let url: URL;
  try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(proxy) ? proxy : `http://${proxy}`); } catch { return false; }
  return url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && Number(url.port) === uiPort;
}

/** The browser origins of the Serve addresses in a Tailscale serve config (the JSON `tailscale serve status --json` prints)
 *  whose root handler proxies to the UI's loopback port: `https://<name>` for 443, `https://<name>:<port>` otherwise
 *  (`http` for a plain-HTTP Serve port). Background and foreground serves both count. Anything it can't read adds nothing. */
export function serveOrigins(config: unknown, uiPort: number): ServedOrigins {
  return servedAt(config, uiPort);
}

/** Each preview slot's Serve addresses, read exactly as the UI's are (serveOrigins): only the slots that have one. */
export function serveSlotOrigins(config: unknown, slotPorts: readonly number[]): Record<number, { origins: string[]; publicOrigins: string[] }> {
  const slots: Record<number, { origins: string[]; publicOrigins: string[] }> = {};
  for (const port of slotPorts) {
    const served = servedAt(config, port);
    if (served.origins.length) slots[port] = served;
  }
  return slots;
}

/** The UI's Serve addresses and, when any slot has one, its preview slots', and what's funneled, when anything is. */
function servedFor(config: unknown, uiPort: number, tailscaleVersion: string | null = null, previewPorts: readonly number[] = []): ServedOrigins {
  const slots = serveSlotOrigins(config, [...new Set([...previewSlotPorts(uiPort), ...previewPorts])]);
  const ports = funnelPorts(config);
  return { ...serveOrigins(config, uiPort), ...(Object.keys(slots).length ? { slots } : {}),
    ...(ports.length ? { funnel: { tailscaleVersion, ports } } : {}) };
}

/** The local host:port a Serve entry passes requests to (`http://127.0.0.1:9440`, `127.0.0.1:9440`, `localhost:9440`), or null. */
function localTarget(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  let url: URL;
  try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `tcp://${value}`); } catch { return null; }
  const port = url.port ? Number(url.port) : url.protocol === "http:" ? 80 : url.protocol === "https:" ? 443 : NaN;
  return url.hostname && Number.isInteger(port) && port > 0 ? `${url.hostname}:${port}` : null;
}

/** Every funneled address in a serve config (Foreground sessions too), whatever it reaches: each HTTP proxy handler under it
 *  ("http", its target), or its TCP forward ("tcp"). A handler that serves text or files reaches no listener and adds nothing.
 *  An entry it can't read is a funnel all the same: target null, and "tcp", never the proxy that sets the marker. */
export function funnelPorts(config: unknown): FunnelPort[] {
  const ports = new Map<string, FunnelPort>();
  const add = (port: FunnelPort) => ports.set(JSON.stringify([port.origin, port.target, port.handler]), port);
  const visit = (value: unknown) => {
    const serve = record(value);
    if (!serve) return;
    const tcp = record(serve.TCP) ?? {};
    const web = record(serve.Web) ?? {};
    for (const [hostPort, funneled] of Object.entries(record(serve.AllowFunnel) ?? {})) {
      if (funneled !== true) continue;
      const split = hostPort.lastIndexOf(":");
      const host = hostPort.slice(0, split).toLowerCase();
      const port = Number(hostPort.slice(split + 1));
      if (split <= 0 || !/^[a-z0-9.-]+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
        // A key this can't read is still funneled: it's listed as it's written, reaching anything, so a reader fails closed.
        add({ origin: hostPort, target: null, handler: "tcp" });
        continue;
      }
      const listener = record(tcp[String(port)]);
      const scheme = listener?.HTTP === true && listener?.HTTPS !== true ? "http" : "https";
      const origin = `${scheme}://${host}${port === (scheme === "https" ? 443 : 80) ? "" : `:${port}`}`;
      const handlers = record(record(web[hostPort])?.Handlers);
      if (handlers) {
        for (const handler of Object.values(handlers)) {
          const proxy = record(handler)?.Proxy;
          if (proxy !== undefined) add({ origin, target: localTarget(proxy), handler: "http" });
        }
        continue;
      }
      add({ origin, target: listener?.TCPForward === undefined ? null : localTarget(listener.TCPForward), handler: "tcp" });
    }
    for (const session of Object.values(record(serve.Foreground) ?? {})) visit(session);
  };
  visit(config);
  // A fixed order (by code point, not locale), so the same config always composes the same list and a restart means a change.
  return [...ports.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, port]) => port);
}

/** A funnel target surely on another computer: an IPv4 literal outside 127.0.0.0/8 and 0.0.0.0/8. Any other spelling (a name, an
 *  IPv6 literal) may reach this one, so it counts, and the rule fails closed. */
function surelyElsewhere(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  return isIPv4(h) && !["127", "0"].includes(h.split(".")[0]!);
}

/** Whether tailscaled is 1.72 or later, the first whose Serve proxy marks a Funnel request. An unknown version never is. */
function markerHolds(version: string | null): boolean {
  const m = /^(\d+)\.(\d+)/.exec(version ?? "");
  return !!m && (Number(m[1]) > 1 || (Number(m[1]) === 1 && Number(m[2]) >= 72));
}

/** The funnels that may put the local listener on `port` on the public internet where Tailscale's Funnel marker can't be relied on:
 *  one whose target Core couldn't read, or one to that port, not surely on another computer, through a TCP forward or a tailscaled
 *  older than 1.72 or of unknown version. Studio applies the same rule to its own listeners; Core applies
 *  it to the SDK's port, which Studio's door doesn't stand in front of. An IPv6 target counts here even when Studio's rule would
 *  place it on another computer, so this can only close more. */
export function funnelsReaching(funnel: FunnelFacts | undefined, port: number): FunnelPort[] {
  if (!funnel) return [];
  const holds = markerHolds(funnel.tailscaleVersion);
  return funnel.ports.filter((p) => {
    if (p.target === null) return true;
    const split = p.target.lastIndexOf(":");
    if (Number(p.target.slice(split + 1)) !== port || surelyElsewhere(p.target.slice(0, split))) return false;
    return p.handler !== "http" || !holds;
  });
}

/** The Serve addresses whose root handler proxies to one loopback port. */
function servedAt(config: unknown, uiPort: number): ServedOrigins {
  const origins = new Set<string>();
  const publicOrigins = new Set<string>();
  const visit = (value: unknown) => {
    const serve = record(value);
    if (!serve) return;
    const tcp = record(serve.TCP) ?? {};
    const funnel = record(serve.AllowFunnel) ?? {};
    for (const [hostPort, web] of Object.entries(record(serve.Web) ?? {})) {
      const root = record(record(record(web)?.Handlers)?.["/"]);
      if (!root || !proxiesTo(root.Proxy, uiPort)) continue;
      const split = hostPort.lastIndexOf(":");
      const host = hostPort.slice(0, split).toLowerCase();
      const port = Number(hostPort.slice(split + 1));
      if (split <= 0 || !/^[a-z0-9.-]+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) continue;
      const listener = record(tcp[String(port)]);
      const scheme = listener?.HTTPS === true ? "https" : listener?.HTTP === true ? "http" : null;
      if (!scheme) continue;
      const origin = `${scheme}://${host}${port === (scheme === "https" ? 443 : 80) ? "" : `:${port}`}`;
      origins.add(origin);
      if (funnel[hostPort] === true) publicOrigins.add(origin);
    }
    for (const session of Object.values(record(serve.Foreground) ?? {})) visit(session);
  };
  visit(config);
  return { origins: [...origins].sort(), publicOrigins: [...publicOrigins].sort() };
}

/** What a check of the owner's serve config decides for a running Studio: the Serve addresses (the UI's and its preview slots')
 *  to restart it with, when they differ from the ones it runs with (added, changed or removed), or null to keep it as it is: nothing changed, or
 *  the config couldn't be read, which is unknown and never read as "Serve removed". */
export function servedChange(running: ServedOrigins, config: unknown | null, uiPort: number,
  tailscaleVersion: string | null = null, previewPorts: readonly number[] = []): ServedOrigins | null {
  if (config === null) return null;
  const next = servedFor(config, uiPort, tailscaleVersion, previewPorts);
  return isDeepStrictEqual(next, running) ? null : next;
}

export type RunServeStatus = (tailscale: string) => Promise<string>;

const runServeStatus: RunServeStatus = (tailscale) => new Promise((resolve, reject) => {
  execFile(tailscale, ["serve", "status", "--json"], { timeout: 5_000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
    if (error) reject(error); else resolve(stdout);
  });
});

const runDaemonVersion: RunServeStatus = (tailscale) => new Promise((resolve, reject) => {
  execFile(tailscale, ["version", "--daemon", "--json"], { timeout: 5_000, maxBuffer: 64 * 1024 }, (error, stdout) => {
    if (error) reject(error); else resolve(stdout);
  });
});

/** tailscaled's version as major.minor.patch, from `tailscale version --daemon --json`'s daemonLong (Tailscale's version/prop.go):
 *  the Serve proxy that marks a Funnel request runs there, and the CLI can be another build. Null when it can't be read (no CLI,
 *  tailscaled down, a CLI without --daemon), which a Studio never reads as new enough. */
export async function readDaemonVersion(tailscale: string, run: RunServeStatus = runDaemonVersion): Promise<string | null> {
  if (!tailscale) return null;
  try {
    const meta = record(JSON.parse(await run(tailscale)));
    const long = typeof meta?.daemonLong === "string" ? meta.daemonLong : "";
    return /^(\d+\.\d+\.\d+)(?:[-+]|$)/.exec(long)?.[1] ?? null;
  } catch { return null; }
}

/** A read of the owner's serve config: the config, or why it couldn't be read. */
export type ServeRead = { config: unknown } | { unread: string };

/** The line of a failed CLI run that says why: its own error output, not the "Command failed: <command>" echo. */
function why(error: unknown): string {
  const lines = (error instanceof Error ? error.message : String(error)).split("\n").map(line => line.trim()).filter(Boolean);
  return (lines.find(line => !line.startsWith("Command failed:")) ?? lines[0] ?? "no reason given").slice(0, 200);
}

/** The Mac Tailscale app's own binary, wherever a PATH entry links to it. It is the CLI only when started from a terminal
 *  (Tailscale's CLI docs); started by Core, it opens the app as whichever user runs Core. */
const MAC_APP_BINARY = /\/Tailscale\.app\/Contents\/MacOS\/Tailscale$/;

/** The owner's tailscale CLI from Core's PATH, or "" when there's none. A PATH entry that resolves to the Mac app's own
 *  binary (an older symlink to it) counts as none. One whose real path can't be read is kept: the PATH lookup found it. */
export function tailscaleCli(onPath: () => string, realpath: (file: string) => string = realpathSync): string {
  const found = onPath();
  if (!found) return "";
  try { return MAC_APP_BINARY.test(realpath(found)) ? "" : found; } catch { return found; }
}

/** This machine's serve config, from the owner's `tailscale` CLI, or why it couldn't be read (no CLI, tailscaled not
 *  running, an answer that isn't JSON): what the owner configured is then unknown, which is never read as "no Serve". */
export async function readServeConfig(tailscale: string, run: RunServeStatus = runServeStatus,
  platform: NodeJS.Platform = process.platform): Promise<ServeRead> {
  // No CLI on Core's PATH means none is run. On a Mac, the Tailscale app's own binary is never a fallback: it is the CLI only
  // when started from a terminal (Tailscale's CLI docs), so Core starting it opens the app itself, as whichever user runs
  // Core, and that user's logout then quits the machine's Tailscale.
  if (!tailscale) return { unread: `no tailscale CLI on Core's PATH${platform === "darwin" ? " (the Tailscale app's own binary isn't used: started outside a terminal, it opens the app)" : ""}` };
  let text: string;
  try { text = (await run(tailscale)).trim(); } catch (error) { return { unread: `tailscale serve status failed: ${why(error)}` }; }
  if (!text) return { config: {} };
  try { return { config: JSON.parse(text) as unknown }; } catch { return { unread: "tailscale serve status didn't print JSON" }; }
}

/** What Core last learned about the owner's serve config: read, or unread since a time, with the reason. */
export type ServeConfigState = { state: "read" } | { state: "unread"; reason: string; since: string };

export interface ServeWatch {
  /** The Serve addresses to start Studio with: the owner's, or none while the config can't be read. */
  start(uiPort: number): Promise<ServedOrigins>;
  /** A later check for a Studio running with `running`: the addresses to restart it with, or null to keep it. */
  check(running: ServedOrigins, uiPort: number): Promise<ServedOrigins | null>;
  /** The last read's state; undefined before the first. */
  serveConfig(): ServeConfigState | undefined;
}

/** Follows the owner's serve config for a running Studio. Each read looks for the tailscale CLI again, so one installed
 *  after Core started is found at the next check. A config that can't be read keeps what Studio runs with and is
 *  reported as unread (logged once per reason, cleared and logged when it reads again), never as "no Serve". */
export function serveWatch(options: { findTailscale: () => string; run?: RunServeStatus; runVersion?: RunServeStatus;
  platform?: NodeJS.Platform; log?: (line: string) => void; now?: () => Date; previewPorts?: () => readonly number[] }): ServeWatch {
  const log = options.log ?? (line => console.log(line));
  const now = options.now ?? (() => new Date());
  let state: ServeConfigState | undefined;
  const read = async (): Promise<{ config: unknown; version: string | null } | null> => {
    const tailscale = options.findTailscale();
    const result = await readServeConfig(tailscale, options.run, options.platform);
    if ("config" in result) {
      if (state?.state === "unread") log("[studio] Core reads the Tailscale Serve config again; Studio's addresses follow it");
      state = { state: "read" };
      // tailscaled's version matters only to a funnel, so it's read only when something is funneled.
      const version = funnelPorts(result.config).length ? await readDaemonVersion(tailscale, options.runVersion) : null;
      return { config: result.config, version };
    }
    if (state?.state !== "unread" || state.reason !== result.unread) {
      log(`[studio] Core couldn't read the Tailscale Serve config (${result.unread}); Studio keeps the addresses it has and Core checks again every 30 s`);
      state = { state: "unread", reason: result.unread, since: now().toISOString() };
    }
    return null;
  };
  return {
    async start(uiPort) {
      const seen = await read();
      return seen === null ? NO_SERVED_ORIGINS : servedFor(seen.config, uiPort, seen.version, options.previewPorts?.() ?? []);
    },
    async check(running, uiPort) {
      const seen = await read();
      // A version that can't be read now keeps the one Studio runs with: unknown isn't a change, and isn't a reason to restart.
      return servedChange(running, seen?.config ?? null, uiPort, seen?.version ?? running.funnel?.tailscaleVersion ?? null, options.previewPorts?.() ?? []);
    },
    serveConfig: () => state,
  };
}
