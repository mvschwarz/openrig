// The network's machine directory: the machines each network this daemon is enrolled in lists, read from the account
// (`GET /api/connector/machines`, one read per enrollment, inside the fleet inventory exporter's existing round) or, on a
// Hosted box, from the file the box agent writes. It's display and discovery only: a listed machine isn't a route or an
// authority to act. `/api/hosts` reconciles it onto the machines this daemon already knows (routes/hosts.ts), and lists the
// others as unrouted, so Studio can show a network's machines through its own Core.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getDefaultOpenRigPath } from "../../openrig-compat.js";
import type { NetworkInstallation } from "./network-installations.js";

/** What this build implements, as the account and Studio name it. Studio branches on these, never on the version. Each
 *  is on main: files read-through (#4695), earlier native sessions (#4487), the terminal geometry frame (#3775), the
 *  terminal relay to a linked machine (#4437) and the terminal WebSocket. */
export const CORE_CAPABILITIES = ["files-read-through", "native-sessions", "terminal-geometry", "terminal-relay", "terminal-ws"] as const;

/** How often an enrollment's directory is read, and how long a good read counts as fresh without a newer one. */
export const DIRECTORY_REFRESH_MS = 300_000;
const FRESH_FOR_MS = 3 * DIRECTORY_REFRESH_MS;
/** An account without the route is asked again this often. */
export const DIRECTORY_UNSUPPORTED_RETRY_MS = 3_600_000;
/** The box agent's file counts as fresh this long after it read the directory (dev4, 12-12). */
const HOSTED_FRESH_FOR_MS = 15 * 60_000;

const MAX_MACHINES = 500;
const MAX_ROUTES = 10;
const MAX_CAPABILITIES = 20;

export type DirectoryState = "fresh" | "stale" | "unavailable" | "unsupported" | "not_enrolled" | "ended";

export interface DirectoryRoute { kind: string; available: boolean; asOf: string | null; host: string | null }
export interface DirectoryMachine {
  id: string; displayName: string; kind: string; self: boolean; coreVersion: string | null; capabilities: string[];
  /** null: that Core never reported its capabilities, which isn't the same as reporting none. */
  reportedAt: string | null;
  /** An empty list is no route offered, not unreachable. `host` is for this daemon to dial; Studio never gets it. */
  routes: DirectoryRoute[];
}
export interface NetworkDirectory {
  source: "enrollment" | "hosted";
  /** This daemon's id for the enrollment (`neti-…`); null for the Hosted file. */
  installation: string | null;
  networkId: string | null;
  networkName: string | null;
  state: DirectoryState;
  /** Why it isn't fresh: the account's code, or this daemon's. */
  reason: string | null;
  /** The account's asOf for the list held. */
  asOf: string | null;
  /** When the list held was read. */
  readAt: string | null;
  machines: DirectoryMachine[];
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CAPABILITY = /^[a-z][a-z0-9-]{0,63}$/;
// Account text is display only: control characters and terminal sequences never reach a screen.
const line = (value: unknown, max: number): string | null => {
  if (typeof value !== "string") return null;
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  return text ? text.slice(0, max) : null;
};
const iso = (value: unknown): string | null => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null);

function machineOf(raw: unknown): DirectoryMachine | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  if (typeof m.id !== "string" || !ID.test(m.id)) return null;
  const routes = Array.isArray(m.routes) ? m.routes.slice(0, MAX_ROUTES).flatMap((r): DirectoryRoute[] => {
    if (!r || typeof r !== "object") return [];
    const route = r as Record<string, unknown>;
    const kind = line(route.kind, 40);
    return kind ? [{ kind, available: route.available === true, asOf: iso(route.asOf), host: line(route.host, 255) }] : [];
  }) : [];
  const capabilities = Array.isArray(m.capabilities)
    ? [...new Set(m.capabilities.filter((c): c is string => typeof c === "string" && CAPABILITY.test(c)))].slice(0, MAX_CAPABILITIES) : [];
  return {
    id: m.id, displayName: line(m.displayName, 200) ?? m.id, kind: line(m.kind, 20) ?? "own", self: m.self === true,
    coreVersion: line(m.coreVersion, 40), capabilities, reportedAt: iso(m.reportedAt), routes,
  };
}

/** The route's answer, or null when it isn't one: `{ network: { id, name }, asOf, machines: [...] }`. A machine that
 *  can't be read is left out; the same id twice keeps the first. */
export function parseDirectory(body: unknown): { networkId: string; networkName: string | null; asOf: string | null; machines: DirectoryMachine[] } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const network = b.network as Record<string, unknown> | null | undefined;
  if (!network || typeof network !== "object" || typeof network.id !== "string" || !network.id.trim() || !Array.isArray(b.machines)) return null;
  const seen = new Set<string>();
  const machines: DirectoryMachine[] = [];
  for (const raw of b.machines.slice(0, MAX_MACHINES)) {
    const machine = machineOf(raw);
    if (!machine || seen.has(machine.id)) continue;
    seen.add(machine.id);
    machines.push(machine);
  }
  return { networkId: network.id.trim().slice(0, 128), networkName: line(network.name, 200), asOf: iso(b.asOf), machines };
}

/** What one read came to. `next` is when to read again: an account without the route an hour on, a refusal that says this
 *  enrollment is over not until it's renewed (Infinity), anything else the next cycle. */
export type DirectoryAnswer = { status: number; body: unknown } | { error: string };

/** The directories this daemon holds: one per enrollment, kept in memory (read again after a restart), plus the Hosted
 *  box's file, read when asked. */
export class MachineDirectory {
  private readonly held = new Map<string, NetworkDirectory & { account: string }>();

  constructor(private readonly opts: { hostedFile?: string; readFile?: (path: string) => string; now?: () => Date } = {}) {}

  /** One enrollment's read, recorded. Returns how long until it's read again. */
  record(installation: NetworkInstallation, answer: DirectoryAnswer): number {
    const at = this.now();
    const prior = this.held.get(installation.id);
    // A replaced enrollment (another account installation) starts over: the old one's list isn't this one's.
    const kept = prior && prior.account === installation.installationId ? prior : null;
    const base = { source: "enrollment" as const, installation: installation.id, account: installation.installationId,
      networkId: kept?.networkId ?? installation.network?.id ?? null, networkName: kept?.networkName ?? installation.network?.label ?? null };
    const keep = (reason: string): number => {
      // A failed read keeps the last good list, marked stale with the asOf it came with; with none, it's unavailable.
      this.held.set(installation.id, kept?.readAt
        ? { ...kept, ...base, state: "stale", reason }
        : { ...base, state: "unavailable", reason, asOf: null, readAt: null, machines: [] });
      return DIRECTORY_REFRESH_MS;
    };
    if ("error" in answer) return keep(answer.error);
    if (answer.status === 200) {
      const parsed = parseDirectory(answer.body);
      if (!parsed) return keep("unreadable_answer");
      this.held.set(installation.id, { ...base, networkId: parsed.networkId, networkName: parsed.networkName ?? base.networkName,
        state: "fresh", reason: null, asOf: parsed.asOf, readAt: at.toISOString(), machines: parsed.machines });
      return DIRECTORY_REFRESH_MS;
    }
    const code = codeOf(answer.body);
    const drop = (state: DirectoryState, reason: string, next: number): number => {
      this.held.set(installation.id, { ...base, state, reason, asOf: null, readAt: null, machines: [] });
      return next;
    };
    // An account without the route answers 404: unsupported, never an empty network.
    if (answer.status === 404) return drop("unsupported", code ?? "not_found", DIRECTORY_UNSUPPORTED_RETRY_MS);
    if (answer.status === 401) return drop("not_enrolled", code ?? "not_enrolled", Number.POSITIVE_INFINITY);
    if (answer.status === 403) return drop("ended", code ?? "ended", Number.POSITIVE_INFINITY);
    return keep(code ?? `http_${answer.status}`);
  }

  /** Forget enrollments that are gone. */
  retain(installations: readonly NetworkInstallation[]): void {
    for (const id of [...this.held.keys()]) if (!installations.some((i) => i.id === id)) this.held.delete(id);
  }

  /** Every network's directory, in enrollment order, then the Hosted box's. A good read that hasn't been renewed in three
   *  cycles reads as stale. */
  networks(installations: readonly NetworkInstallation[]): NetworkDirectory[] {
    const now = this.now().getTime();
    const out: NetworkDirectory[] = [];
    for (const installation of installations) {
      const held = this.held.get(installation.id);
      if (!held || held.account !== installation.installationId) continue;
      const { account: _account, ...directory } = held;
      const old = directory.state === "fresh" && (!directory.readAt || now - Date.parse(directory.readAt) > FRESH_FOR_MS);
      out.push(old ? { ...directory, state: "stale", reason: "not_read_lately" } : directory);
    }
    const hosted = this.hosted(now);
    if (hosted) out.push(hosted);
    return out;
  }

  /** The Hosted box's core report (writeHostedCoreReport), written when the agent's folder is there and the report isn't: a new
   *  box's agent makes the folder after this daemon has started, so a start alone would miss it. Returns whether it wrote. */
  ensureHostedCoreReport(coreVersion: string | null): boolean {
    const dir = dirname(this.hostedFile());
    if (!existsSync(dir) || existsSync(join(dir, "core-report.json"))) return false;
    return writeHostedCoreReport({ coreVersion, dir });
  }

  private hostedFile(): string {
    return this.opts.hostedFile ?? getDefaultOpenRigPath("hosted/machine-directory.json");
  }

  /** The Hosted box's directory: the account's answer as the box agent read it, plus `fetchedAt`. No file is no directory. */
  private hosted(now: number): NetworkDirectory | null {
    const file = this.hostedFile();
    let body: unknown;
    try {
      body = JSON.parse((this.opts.readFile ?? ((p: string) => readFileSync(p, "utf8")))(file));
    } catch {
      return null;
    }
    const parsed = parseDirectory(body);
    if (!parsed) return null;
    const fetchedAt = iso((body as Record<string, unknown>).fetchedAt);
    const fresh = fetchedAt !== null && now - Date.parse(fetchedAt) <= HOSTED_FRESH_FOR_MS;
    return { source: "hosted", installation: null, networkId: parsed.networkId, networkName: parsed.networkName,
      state: fresh ? "fresh" : "stale", reason: fresh ? null : "not_read_lately", asOf: parsed.asOf, readAt: fetchedAt, machines: parsed.machines };
  }

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }
}

/** On a Hosted box (its agent made `<OPENRIG_HOME>/hosted`), this build's report for the agent to carry to the account with its
 *  directory read: the version and capabilities a self-hosted Core sends in its own read's headers. Written at each start, so an
 *  upgrade rewrites it, atomically (temp file, then rename). Elsewhere nothing is written. Returns whether it wrote. */
export function writeHostedCoreReport(opts: { coreVersion: string | null; dir?: string }): boolean {
  const dir = opts.dir ?? getDefaultOpenRigPath("hosted");
  if (!existsSync(dir)) return false;
  const file = join(dir, "core-report.json");
  const staged = `${file}.${process.pid}.tmp`;
  writeFileSync(staged, JSON.stringify({ coreVersion: opts.coreVersion, capabilities: [...CORE_CAPABILITIES] }) + "\n", { mode: 0o600 });
  renameSync(staged, file);
  return true;
}

function codeOf(body: unknown): string | null {
  const error = (body as { error?: unknown } | null)?.error;
  return typeof error === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(error) ? error : null;
}

/** One machine's record in one network, as `/api/hosts` gives it to Studio: no route address. */
export interface HostDirectoryRecord {
  networkId: string | null; displayName: string; kind: string; self: boolean; coreVersion: string | null; capabilities: string[];
  reportedAt: string | null; routes: Array<{ kind: string; available: boolean; asOf: string | null }>;
}

/** The directories, folded by machine id for `/api/hosts`: each machine's records, at most one per network, in network
 *  order, and the networks' own lines. */
export function directoryByMachine(networks: readonly NetworkDirectory[]): {
  networks: Array<{ id: string | null; name: string | null; asOf: string | null; state: DirectoryState; reason: string | null; source: "enrollment" | "hosted" }>;
  machines: Map<string, HostDirectoryRecord[]>;
} {
  const machines = new Map<string, HostDirectoryRecord[]>();
  const seen = new Set<string>();
  for (const n of networks) {
    // The same network twice (an enrollment and the Hosted file, say) is listed once, the first time.
    const key = n.networkId ?? `installation:${n.installation}`;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const m of n.machines) {
      const record: HostDirectoryRecord = { networkId: n.networkId, displayName: m.displayName, kind: m.kind, self: m.self,
        coreVersion: m.coreVersion, capabilities: m.capabilities, reportedAt: m.reportedAt,
        routes: m.routes.map(({ kind, available, asOf }) => ({ kind, available, asOf })) };
      machines.set(m.id, [...(machines.get(m.id) ?? []), record]);
    }
  }
  const listed = new Set<string>();
  return {
    networks: networks.filter((n) => {
      const key = n.networkId ?? `installation:${n.installation}`;
      if (listed.has(key)) return false;
      listed.add(key);
      return true;
    }).map((n) => ({ id: n.networkId, name: n.networkName, asOf: n.asOf, state: n.state, reason: n.reason, source: n.source })),
    machines,
  };
}
