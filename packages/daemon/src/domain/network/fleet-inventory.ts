// The fleet inventory export: this daemon's registered machines, their rigs and their seats, sent as one whole snapshot
// to each account installation it's enrolled at, so the account page shows them with honest freshness and coverage.
// It's display metadata only. It never registers a participant or enrolls a seat, and it runs whether or not any
// seat is a participant. A seat connected through an enrollment carries its participant name only in the copy sent to
// that same enrollment (`snapshotFor`). The wire is schema 1, `PUT /api/connector/inventory`, agreed between Core and the
// account: per origin, a list counts only when it was read whole, and a machine that couldn't be read is always listed,
// so it's never taken for one that was removed.
//
// Whether an enrollment gets it is the person's choice: not until they choose to share it, except on
// a network they own, which the account says with `ownAccount`. Holding a network's code doesn't make it the person's own,
// and ownership that isn't known is never read as consent: then nothing is sent. Joining and connecting don't depend on it.
import { lstatSync } from "node:fs";
import { getSelfHostId, resolvesToLocalHost } from "../hosts/fanout-contract.js";
import { defaultHostRegistryPath, loadHostRegistry, type HostRegistryLoadResult, type HttpHostEntry } from "../hosts/hosts-registry-reader.js";
import { remoteJsonRequest } from "../hosts/remote-daemon-http.js";
import type { NetworkBinding } from "./network-bindings.js";
import { NetworkBindingError } from "./network-bindings.js";
import type { NetworkInstallation } from "./network-installations.js";
import { BUILD_INFO } from "../../build-info.js";
import { CORE_CAPABILITIES, type MachineDirectory, type NetworkDirectory } from "./machine-directory.js";

export const INVENTORY_SCHEMA = 1;
/** The account's caps for one snapshot. Over them, origins are cut from the end (never seats within an origin, which
 *  would read as removals). */
export const INVENTORY_CAPS = { bytes: 256_000, origins: 50, seats: 1_000 } as const;
/** One read of a registered daemon, as the read-through and the fleet reads bound theirs. */
const READ_TIMEOUT_MS = 5_000;
/** One origin's whole read: its rig list and every rig's seats. A rig not read by then leaves the origin partial. */
const ORIGIN_BUDGET_MS = 20_000;
/** Origins read at once (the fleet reads' cap). */
const CONCURRENCY = 4;
/** The account's default cadence, and the floor this daemon keeps whatever the account asks. */
const DEFAULT_REFRESH_SECONDS = 300;
const REFRESH_FLOOR_SECONDS = 60;
/** The longest wait this daemon takes between sends, whatever the account asks: a day keeps the next send's time a
 *  real date, and an account that wants it less often can answer older_than_stored. */
const REFRESH_CEILING_SECONDS = 86_400;
/** How long `stop` waits for a send already in flight before letting shutdown go on. */
const STOP_WAIT_MS = 1_000;
/** An account that doesn't take the inventory is asked again this often. */
const UNSUPPORTED_RETRY_MS = 3_600_000;
/** The account's guard against a runaway sender: never sooner than this after a 429. */
const TOO_SOON_FLOOR_SECONDS = 30;
/** The first round after the daemon starts, and how often the exporter looks for a due installation. */
const START_DELAY_MS = 10_000;
const TICK_MS = 15_000;

export type InventoryRead = "ok" | "unreachable" | "auth-failed" | "unsupported-transport";
export type InventoryWhy = null | "unreachable" | "auth_failed" | "unsupported_transport" | "partial_read" | "over_cap" | "not_read_yet" | "no_read_route";

/** One seat. `pod` is the pod's id as the rig spec declares it, from the daemon's own record (null for a seat in no pod).
 *  A pod member's `logicalId` is always `<pod>.<member>`, so its member id is the rest after that prefix; it isn't sent
 *  separately, which keeps a 1,000-seat snapshot under the byte cap. */
export interface InventorySeat {
  node: string; seat: string | null; logicalId: string; pod: string | null; kind: "agent" | "service";
  runtime: string | null; state: string | null; activity: string | null; lastActivityAt: string | null;
  participant?: { network: string; name: string };
}
export interface InventoryRig { rig: string; name: string; seats: InventorySeat[] }
export interface InventoryOrigin {
  origin: string | null; registration: string | null; name: string; via: "self" | "http" | "ssh" | "pull";
  read: InventoryRead; complete: boolean; why: InventoryWhy; observedAt: string; rigs?: InventoryRig[];
}
export interface InventorySnapshot {
  schema: typeof INVENTORY_SCHEMA; instance: string; generatedAt: string; primary: string;
  coverage: { expected: number; sent: number; complete: number }; origins: InventoryOrigin[];
  /** Why this copy is shared: the person chose it, or it's their own network. The account stores "own" only while it
   *  counts the network as theirs. */
  sharing?: "chosen" | "own";
}

/** What an enrollment that isn't shared sends: no inventory at all, so an account that doesn't know `sharing` refuses it
 *  rather than storing anything. The account deletes what it holds for the installation and answers not_shared. */
export interface InventoryOptOut { schema: typeof INVENTORY_SCHEMA; instance: string; sharing: "off" }

/** How a round shares one enrollment's copy: the person chose it, it's their own network, it's off (the account is
 *  asked to hold none), or ownership isn't known (nothing is sent). */
export type SharingMode = "chosen" | "own" | "off" | "unknown";

/** One GET of a daemon's own route: its status and JSON body, or the transport failure that left none. */
export type DaemonReply = { ok: true; status: number; body: unknown } | { ok: false; read: "unreachable" | "auth-failed" };

export interface FleetInventoryReadDeps {
  /** This daemon's own routes, in process: the same answers a registered daemon gives over http. */
  readLocal: (path: string) => Promise<{ status: number; body: unknown }>;
  loadRegistry: () => HostRegistryLoadResult;
  /** The local bindings: a seat connected through an enrollment carries its participant name. */
  activeBindings: () => NetworkBinding[];
  selfHostId?: () => string | null;
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  readFile?: (path: string) => string;
  now?: () => Date;
  timeoutMs?: number;
  originBudgetMs?: number;
}

/** A built snapshot, with each local participant seat's enrollment for the per-destination copies (`snapshotFor`). */
export type InventoryBuild = { ok: true; snapshot: InventorySnapshot; seats: number; bytes: number; enrollments: ReadonlyMap<string, ParticipantEnrollment> }
  | { ok: false; why: InventorySkip };
/** Why a round sent nothing: no host id yet, an unreadable registry, or registrations alone over the byte cap. */
export type InventorySkip = "instance_unknown" | "registry_unreadable" | "too_large";

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** The registration list the inventory reports against. No hosts.yaml is a daemon with no registered hosts, an honest
 *  empty list. A file that's there but can't be read or parsed is unreadable: then nothing is sent. */
export function loadInventoryRegistry(path: string = defaultHostRegistryPath()): HostRegistryLoadResult {
  try { lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, registry: { hosts: [], pullReceivers: [] } };
    // Existing configuration that cannot be reached is unreadable, never an authoritative empty registration list.
  }
  return loadHostRegistry(path);
}

/** The enrollment a seat's participant binding was made through: this daemon's id for it (`neti-…`) and the account's
 *  installation id at the time. Only that enrollment's copy of the snapshot carries the seat's participant. */
export interface ParticipantEnrollment { enrollment: string; account: string }

/** The participant a local seat is connected as through an enrollment: the network the hub said it's on (the binding's
 *  own network id, never read from its address), the name it's listed as, and the enrollment it was made through. A
 *  `--hub` binding, or one whose network the hub hasn't said yet, has none. */
function participantsByNode(bindings: NetworkBinding[]): Map<string, { network: string; name: string; through: ParticipantEnrollment }> {
  const out = new Map<string, { network: string; name: string; through: ParticipantEnrollment }>();
  for (const binding of bindings) {
    if (binding.state !== "active" || !binding.installationId || !binding.accountInstallationId || !binding.participantName
      || !binding.networkId || out.has(binding.nodeId)) continue;
    out.set(binding.nodeId, { network: binding.networkId, name: binding.participantName,
      through: { enrollment: binding.installationId, account: binding.accountInstallationId } });
  }
  return out;
}

/** One destination's copy of the snapshot: a seat keeps `participant` only when its binding was made through this
 *  enrollment (this daemon's id for it and the account's installation id both match). Every other seat, origin and count
 *  is the same in every copy. The shared snapshot isn't changed, so a later send in the same round starts from it again. */
export function snapshotFor(snapshot: InventorySnapshot, enrollments: ReadonlyMap<string, ParticipantEnrollment>,
  installation: { id: string; installationId: string }): InventorySnapshot {
  const ours = (node: string) => {
    const through = enrollments.get(node);
    return !!through && through.enrollment === installation.id && through.account === installation.installationId;
  };
  return {
    ...snapshot,
    origins: snapshot.origins.map((origin) => !origin.rigs ? origin : {
      ...origin,
      rigs: origin.rigs.map((rig) => ({ ...rig, seats: rig.seats.map((seat) => {
        if (!seat.participant || ours(seat.node)) return seat;
        const { participant: _other, ...rest } = seat;
        return rest;
      }) })),
    }),
  };
}

/** A row of `/api/rigs/:rigId/nodes`, as the account sees it. Null for a row with no node or seat id, which the origin
 *  can't be complete without. */
function seatOf(row: unknown, participants?: Map<string, { network: string; name: string }>): InventorySeat | null {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const r = row as Record<string, unknown>;
  if (typeof r.nodeId !== "string" || typeof r.logicalId !== "string") return null;
  const activity = r.activityState && typeof r.activityState === "object" ? text((r.activityState as Record<string, unknown>).display) : null;
  const service = r.nodeKind === "infrastructure" || (r.nodeKind === undefined && r.runtime === "terminal");
  const found = participants?.get(r.nodeId);
  const pod = text(r.podNamespace) || null;
  return {
    node: r.nodeId, seat: text(r.canonicalSessionName), logicalId: r.logicalId, pod, kind: service ? "service" : "agent",
    runtime: text(r.runtime), state: text(r.sessionStatus), activity, lastActivityAt: text(r.lastActivityAt),
    ...(found ? { participant: { network: found.network, name: found.name } } : {}),
  };
}

/** One origin's rigs and seats through `get`, which reads that daemon's routes. `complete` only when the rig list and
 *  every rig's seats were read whole in time; a partial origin carries no rigs, since only a whole list counts. */
async function readOrigin(get: (path: string, remainingMs: number) => Promise<DaemonReply>, budgetMs: number,
  participants?: Map<string, { network: string; name: string }>, remoteTransport = false): Promise<Pick<InventoryOrigin, "read" | "complete" | "why" | "rigs"> & { hostSelfId: string | null }> {
  const until = Date.now() + budgetMs;
  const expired = (): DaemonReply => remoteTransport ? { ok: false, read: "unreachable" } : { ok: true, status: 408, body: null };
  const read = async (path: string): Promise<DaemonReply> => {
    const left = until - Date.now();
    if (left <= 0) return expired();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const reply = await Promise.race([get(path, left), new Promise<DaemonReply>((resolve) => {
        timer = setTimeout(() => resolve(expired()), left);
      })]);
      // A late successful transport is still partial; it cannot make this origin authoritative.
      return reply.ok && Date.now() >= until ? { ok: true, status: 408, body: null } : reply;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  const summary = await read("/api/rigs/summary");
  if (!summary.ok) return { read: summary.read, complete: false, why: summary.read === "auth-failed" ? "auth_failed" : "unreachable", hostSelfId: null };
  const list = summary.status === 200 && Array.isArray(summary.body) ? summary.body : null;
  if (!list) return { read: "ok", complete: false, why: "partial_read", hostSelfId: null };
  const rigs: InventoryRig[] = [];
  let complete = true;
  let hostSelfId: string | null = null;
  for (const entry of list) {
    const rig = entry && typeof entry === "object" ? entry as Record<string, unknown> : null;
    if (!rig || typeof rig.id !== "string" || Date.now() >= until) { complete = false; break; }
    // model=false: the account gets no model observation, so the read doesn't sample panes and model records for one.
    const nodes = await read(`/api/rigs/${encodeURIComponent(rig.id)}/nodes?model=false`);
    if (!nodes.ok || nodes.status !== 200 || !Array.isArray(nodes.body)) { complete = false; break; }
    const seats: InventorySeat[] = [];
    for (const row of nodes.body) {
      const seat = seatOf(row, participants);
      if (!seat) { complete = false; break; }
      hostSelfId ??= text((row as Record<string, unknown>).hostSelfId);
      seats.push(seat);
    }
    if (!complete) break;
    rigs.push({ rig: rig.id, name: text(rig.name) ?? rig.id, seats });
  }
  return complete ? { read: "ok", complete: true, why: null, rigs, hostSelfId } : { read: "ok", complete: false, why: "partial_read", hostSelfId };
}

/** A registered http daemon's route, through the shared daemon-to-daemon transport the read-through uses. */
function remoteGet(host: HttpHostEntry, deps: FleetInventoryReadDeps): (path: string, remainingMs: number) => Promise<DaemonReply> {
  return async (path, remainingMs) => {
    const res = await remoteJsonRequest(host, path, { method: "GET", timeoutMs: Math.min(deps.timeoutMs ?? READ_TIMEOUT_MS, remainingMs),
      fetchImpl: deps.fetchImpl, env: deps.env, readFile: deps.readFile });
    if (res.ok) return { ok: true, status: res.status, body: res.payload };
    if (res.kind === "bearer" || (res.kind === "http" && (res.status === 401 || res.status === 403))) return { ok: false, read: "auth-failed" };
    if (res.kind === "http") return { ok: true, status: res.status ?? 0, body: res.payload };
    return { ok: false, read: "unreachable" };
  };
}

/** The machine a daemon says it is (its /healthz `selfHostId`), or null when that can't be read in time or isn't said. */
async function healthzIdentity(get: (path: string, remainingMs: number) => Promise<DaemonReply>, remainingMs: number): Promise<string | null> {
  if (remainingMs <= 0) return null;
  try {
    const reply = await get("/healthz", remainingMs);
    const body = reply.ok && reply.status === 200 && reply.body && typeof reply.body === "object" ? reply.body as Record<string, unknown> : null;
    return body ? text(body.selfHostId) : null;
  } catch {
    return null;
  }
}

/** Over a cap, origins lose their rigs from the end (the primary last), each then `complete: false`, `why: over_cap`. */
function withinCaps(snapshot: InventorySnapshot): { snapshot: InventorySnapshot; seats: number; bytes: number } {
  const seatsOf = (origins: InventoryOrigin[]) => origins.reduce((n, o) => n + (o.rigs ?? []).reduce((m, r) => m + r.seats.length, 0), 0);
  const size = (s: InventorySnapshot) => Buffer.byteLength(JSON.stringify(s));
  const origins = [...snapshot.origins];
  const withCoverage = () => ({ ...snapshot, origins, coverage: { ...snapshot.coverage, complete: origins.filter((o) => o.complete).length } });
  let current = withCoverage();
  for (let i = origins.length - 1; i >= 0 && (seatsOf(origins) > INVENTORY_CAPS.seats || size(current) > INVENTORY_CAPS.bytes); i--) {
    const o = origins[i]!;
    if (!o.rigs) continue;
    origins[i] = { origin: o.origin, registration: o.registration, name: o.name, via: o.via, read: o.read, complete: false, why: "over_cap", observedAt: o.observedAt };
    current = withCoverage();
  }
  return { snapshot: current, seats: seatsOf(origins), bytes: size(current) };
}

/** One whole snapshot: this daemon, then its hosts.yaml entries (transport entries, then pull receivers, each in file
 *  order), every one listed with what its read found. An entry that names this daemon is this daemon, listed once. When
 *  the registry can't be read, nothing is built: a snapshot of this daemon alone would tell the account the others were
 *  deregistered. */
export async function buildFleetInventory(deps: FleetInventoryReadDeps): Promise<InventoryBuild> {
  const self = (deps.selfHostId ?? getSelfHostId)();
  if (!self) return { ok: false, why: "instance_unknown" };
  const registry = deps.loadRegistry();
  if (!registry.ok) return { ok: false, why: "registry_unreadable" };
  const now = () => (deps.now?.() ?? new Date()).toISOString();
  const budget = deps.originBudgetMs ?? ORIGIN_BUDGET_MS;
  const namesSelf = (entry: { id: string; hostId?: string }) => entry.hostId === self || resolvesToLocalHost(entry.id, self);

  // A leg answers null when the entry turns out to be this daemon under another name: it's listed once, as the primary.
  const legs: Array<() => Promise<InventoryOrigin | null>> = [];
  const participants = participantsByNode(deps.activeBindings());
  const enrollments = new Map([...participants].map(([node, p]) => [node, p.through] as const));
  const local = async (path: string): Promise<DaemonReply> => {
    try {
      const res = await deps.readLocal(path);
      return { ok: true, status: res.status, body: res.body };
    } catch {
      return { ok: true, status: 500, body: null };
    }
  };
  legs.push(async () => {
    const found = await readOrigin(local, budget, participants);
    return { origin: self, registration: null, name: self, via: "self", read: found.read, complete: found.complete, why: found.why,
      observedAt: now(), ...(found.rigs ? { rigs: found.rigs } : {}) };
  });
  for (const host of registry.registry.hosts) {
    if (namesSelf(host)) continue;
    const base = { origin: host.hostId ?? null, registration: host.id, name: host.id, via: host.transport } as const;
    legs.push(async () => {
      if (host.transport !== "http") {
        return { ...base, read: "unsupported-transport", complete: false, why: "unsupported_transport", observedAt: now() };
      }
      const started = Date.now();
      const get = remoteGet(host, deps);
      const found = await readOrigin(get, budget, undefined, true);
      // A list read whole with no seats names no machine: the daemon says which it is (/healthz) before that empty list
      // counts as this registration's, within the same origin budget.
      const empty = found.complete && found.hostSelfId === null && (found.rigs ?? []).every((rig) => rig.seats.length === 0);
      const identity = empty ? await healthzIdentity(get, budget - (Date.now() - started)) : found.hostSelfId;
      // An alias of this daemon (no hostId, but it says it's this daemon) is the primary, already listed.
      if (!host.hostId && identity === self) return null;
      // The address now answers as another machine: its seats aren't this registration's, so nothing of them counts.
      if (host.hostId && identity && identity !== host.hostId) {
        return { ...base, read: "ok", complete: false, why: "partial_read", observedAt: now() };
      }
      // An empty list from an address that can't say which machine it is isn't this registration's verified empty list.
      if (empty && !identity) return { ...base, read: "ok", complete: false, why: "partial_read", observedAt: now() };
      return { ...base, origin: host.hostId ?? identity, read: found.read, complete: found.complete, why: found.why,
        observedAt: now(), ...(found.rigs ? { rigs: found.rigs } : {}) };
    });
  }
  for (const receiver of registry.registry.pullReceivers ?? []) {
    if (namesSelf(receiver)) continue;
    const base = { origin: receiver.hostId ?? null, registration: receiver.id, name: receiver.id, via: "pull" } as const;
    legs.push(async () => ({ ...base, read: "unsupported-transport", complete: false, why: "no_read_route", observedAt: now() }));
  }

  const listed = legs.slice(0, INVENTORY_CAPS.origins);
  const read: Array<InventoryOrigin | null> = new Array(listed.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = cursor++;
      if (i >= listed.length) return;
      read[i] = await listed[i]!();
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, listed.length) }, () => worker()));
  const origins = read.filter((o): o is InventoryOrigin => o !== null);
  const aliases = read.length - origins.length;
  const snapshot: InventorySnapshot = { schema: INVENTORY_SCHEMA, instance: self, generatedAt: now(), primary: self,
    coverage: { expected: legs.length - aliases, sent: origins.length, complete: 0 }, origins };
  const capped = withinCaps(snapshot);
  // Registrations alone can outgrow the byte cap (very long ids), and they can't be cut without reading as removals.
  if (capped.bytes > INVENTORY_CAPS.bytes) return { ok: false, why: "too_large" };
  return { ok: true, ...capped, enrollments };
}

/** What the account answered, and when this daemon sends next. */
export interface InventoryInstallationStatus {
  /** This daemon's id for the enrollment. */
  installation: string;
  state: "pending" | "accepted" | "older" | "unsupported" | "refused" | "unavailable" | "throttled" | "stopped" | "not_sent" | "not_shared";
  /** The account's code for a refusal, or this daemon's reason for not sending. */
  reason: string | null;
  lastSentAt: string | null;
  lastAcceptedAt: string | null;
  nextAt: string | null;
  refreshSeconds: number;
  staleAfterSeconds: number | null;
  /** The last snapshot sent: origins listed, of them complete, the registration list's size, seats and bytes. */
  sent: { origins: number; complete: number; expected: number; seats: number; bytes: number } | null;
  /** The person's choice for this enrollment, what the account last said about ownership, and how the last round
   *  decided. */
  sharing: { choice: "on" | "off" | null; ownAccount: boolean | null; mode: SharingMode | null };
}

export interface FleetInventoryStatus {
  running: boolean;
  lastRound: { at: string; skipped?: InventorySkip } | null;
  installations: InventoryInstallationStatus[];
}

export interface FleetInventoryDeps extends FleetInventoryReadDeps {
  installations: {
    list(): NetworkInstallation[];
    putInventory(installation: NetworkInstallation, snapshot: InventorySnapshot | InventoryOptOut): Promise<{ status: number; body: unknown; retryAfterSeconds: number | null }>;
    /** Whether the enrollment's network is its person's own (the account's ownAccount): null, with why, when that isn't known. */
    ownAccount(installation: NetworkInstallation): Promise<{ ownAccount: boolean | null; reason: string | null }>;
    /** The network's machine directory read (machine-directory.ts): the account's answer as it came. */
    readDirectory?(installation: NetworkInstallation, report: { coreVersion: string | null; capabilities: readonly string[] }): Promise<{ status: number; body: unknown }>;
  };
  /** Each enrollment's seat runtimes, sent on their own (no participant list) when they changed since this process last sent
   *  them (network-installations.ts refreshRuntimes). Checked every round, shared or not: what agent a connected seat runs
   *  is part of its listing, not of the fleet inventory. */
  identities?: { refreshRuntimes(installation: NetworkInstallation): Promise<"sent" | "unchanged" | "busy" | "none" | "refused">;
    /** List the enrollment's participants again (the full identities PUT). Called when the account's directory shows this computer under a
     *  new name, so its agents' addresses follow a rename made on the account (the account names the location from the name). */
    relist?(installation: NetworkInstallation): Promise<{ resynced: string[]; problems: string[] }> };
  /** Where each enrollment's machine directory is kept. With it, each round also reads the directory of every enrollment
   *  that's due, whether or not its inventory is shared: discovery doesn't depend on sharing. */
  directory?: MachineDirectory;
  /** The version this daemon reports with the directory read (display only); the build's stamp by default. */
  coreVersion?: () => string | null;
  log?: (line: string) => void;
}

interface Due {
  account: string; state: InventoryInstallationStatus; nextAt: number;
  /** The account confirmed it holds none of this enrollment's inventory (not_shared), so an opt-out isn't sent again. */
  offConfirmed: boolean;
}

const ackOf = (body: unknown): { refreshSeconds: number; staleAfterSeconds: number } | null => {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== "object" || b.accepted !== true || b.schema !== INVENTORY_SCHEMA) return null;
  const refresh = b.refreshSeconds, stale = b.staleAfterSeconds;
  if (typeof refresh !== "number" || !Number.isFinite(refresh) || refresh <= 0) return null;
  if (typeof stale !== "number" || !Number.isFinite(stale) || stale <= 0) return null;
  return { refreshSeconds: refresh, staleAfterSeconds: stale };
};

const codeOf = (body: unknown): string | null => {
  const b = body as Record<string, unknown> | null;
  const code = b && typeof b === "object" ? (typeof b.reason === "string" ? b.reason : b.error) : null;
  return typeof code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : null;
};

/** The exporter the daemon runs: a round when an enrolled installation is due, one round at a time, on its own timer, off
 *  the queue and binding paths. With no enrollment it makes no call. An account that's down, slow or refusing never
 *  holds local work: each send is bounded by the account deadline, and the outcome is only recorded here for status.
 *  Sends to the due installations go one at a time, by choice: a daemon has a few enrollments, so a slow site delays the
 *  others' sends by at most its account deadline in a 300 s cycle, which isn't worth concurrent sends' extra state. */
export class FleetInventoryExporter {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<void> | null = null;
  /** The timer runs (`start`) until `stop`; a round can also be run directly, and only a stop ends its sends early. */
  private started = false;
  private stopRequested = false;
  private readonly kicked = new Set<string>();
  /** Enrollments whose sharing choice changed: their entries start over at the next round, so the choice goes at once. */
  private readonly fresh = new Set<string>();
  private lastRound: FleetInventoryStatus["lastRound"] = null;
  private readonly due = new Map<string, Due>();
  /** When each enrollment's machine directory is read next, for the account installation it was read for. */
  private readonly directoryDue = new Map<string, { account: string; nextAt: number }>();
  /** This computer's own name in each enrollment's last good directory read: a change means it was renamed on the account. */
  private readonly selfNames = new Map<string, string>();

  constructor(private readonly deps: FleetInventoryDeps, private readonly opts: { startDelayMs?: number; tickMs?: number } = {}) {}

  start(): void {
    this.started = true;
    this.stopRequested = false;
    this.schedule(this.opts.startDelayMs ?? START_DELAY_MS);
  }

  /** Stop the timer and any further sends. A send already waiting on the account isn't waited out (it can take the whole
   *  account deadline, past the daemon's shutdown budget): stop waits for it only briefly, and it ends with the process. A
   *  half-sent snapshot changes nothing at the account, which keeps whole snapshots only. */
  async stop(): Promise<void> {
    this.stopRequested = true;
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.inFlight) return;
    let waited: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.inFlight.catch(() => {}), new Promise<void>((resolve) => { waited = setTimeout(resolve, STOP_WAIT_MS); })]);
    if (waited) clearTimeout(waited);
  }

  /** Check due enrollments soon, preserving retry delays. An accepted enrollment may resume its own stopped entry; one
   *  whose sharing choice changed (`fresh`) starts over, so its new choice is sent at once. */
  kick(installation?: string, opts: { fresh?: boolean } = {}): void {
    if (installation) (opts.fresh ? this.fresh : this.kicked).add(installation);
    if (this.started) this.schedule(0);
  }

  /** One round: a snapshot, sent to each installation that's due. Exposed for tests and the first send after enroll. */
  async round(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      const at = this.now();
      // Where this machine's environment has just made the directory file's folder: this build's report beside it, without
      // waiting for a restart.
      try {
        this.deps.directory?.ensureCoreReport((this.deps.coreVersion ?? (() => BUILD_INFO.semver))());
      } catch (error) {
        this.deps.log?.(`machine directory: couldn't write hosted/core-report.json (${(error as Error).message})`);
      }
      const installations = this.deps.installations.list();
      for (const id of [...this.due.keys()]) if (!installations.some((i) => i.id === id)) this.due.delete(id);
      // Consume successful enrollment notifications after any older in-flight send has settled. A renewed key resumes its
      // own entry when an older send stopped it (401) or failed (an old key's request can still end in a 5xx); a
      // Retry-After (429) is still the account's wait, and every other enrollment keeps its own.
      for (const id of this.kicked) {
        const state = this.due.get(id)?.state.state;
        if (state === "stopped" || state === "unavailable") this.due.delete(id);
        // A renewed or new enrollment reads its directory at once, whatever the last answer was.
        this.directoryDue.delete(id);
      }
      this.kicked.clear();
      for (const id of this.fresh) this.due.delete(id);
      this.fresh.clear();
      await this.readDirectories(installations, at);
      if (this.stopRequested) return;
      await this.refreshRuntimes(installations);
      if (this.stopRequested) return;
      const due = installations.filter((installation) => {
        const entry = this.entry(installation);
        if (entry.state.state === "stopped") return false;
        return entry.nextAt <= at.getTime();
      });
      if (due.length === 0) return;
      // How each due enrollment is shared, decided before any machine is read: a round that shares with no one reads nothing.
      const plans: Array<{ installation: NetworkInstallation; mode: SharingMode; ownAccount: boolean | null; why: string | null }> = [];
      for (const installation of due) {
        if (this.stopRequested) return;
        plans.push({ installation, ...(await this.decide(installation)) });
      }
      let built: InventoryBuild | null = null;
      if (plans.some((plan) => plan.mode === "chosen" || plan.mode === "own")) {
        built = await buildFleetInventory(this.deps);
        this.lastRound = { at: at.toISOString(), ...(built.ok ? {} : { skipped: built.why }) };
        if (!built.ok) this.deps.log?.(`fleet inventory: nothing sent (${built.why})`);
      } else {
        this.lastRound = { at: at.toISOString() };
      }
      for (const plan of plans) {
        if (this.stopRequested) break;
        const { installation } = plan;
        // The reads can take a while: an enrollment replaced, ended or given another choice meanwhile is left for a fresh
        // round, so nothing is sent or recorded for what it no longer is.
        const now = this.deps.installations.list().find((i) => i.id === installation.id);
        if (!now || now.installationId !== installation.installationId || now.inventorySharing !== installation.inventorySharing) continue;
        const sharing = { choice: installation.inventorySharing, ownAccount: plan.ownAccount, mode: plan.mode };
        const refreshMs = this.refreshMs(installation);
        if (plan.mode === "chosen" || plan.mode === "own") {
          if (!built?.ok) { this.settle(installation, at, { state: "unavailable", reason: built?.ok === false ? built.why : null, sharing }, refreshMs); continue; }
          // Each destination's own copy: participants only for seats bound through that enrollment (ADDENDUM-2). The caps
          // hold for that final body, `sharing` included, and status reports what was sent.
          const fitted = withinCaps({ ...snapshotFor(built.snapshot, built.enrollments, installation), sharing: plan.mode });
          if (fitted.bytes > INVENTORY_CAPS.bytes) { this.settle(installation, at, { state: "unavailable", reason: "too_large", sharing }, refreshMs); continue; }
          const sent = { origins: fitted.snapshot.coverage.sent, complete: fitted.snapshot.coverage.complete, expected: fitted.snapshot.coverage.expected,
            seats: fitted.seats, bytes: fitted.bytes };
          await this.send(installation, fitted.snapshot, sent, sharing, plan.why);
        } else if (plan.mode === "off") {
          // Asked once, until the account confirms it holds none; a change of choice or a restart asks again.
          if (this.entry(installation).offConfirmed) { this.settle(installation, at, { state: "not_shared", reason: plan.why, sharing }, refreshMs); continue; }
          const instance = (this.deps.selfHostId ?? getSelfHostId)();
          if (!instance) { this.settle(installation, at, { state: "unavailable", reason: "instance_unknown", sharing }, refreshMs); continue; }
          await this.send(installation, { schema: INVENTORY_SCHEMA, instance, sharing: "off" }, null, sharing, plan.why);
        } else if (plan.why === "not_enrolled" || plan.why === "ended") {
          // The account no longer recognizes this installation, as a 401 to the inventory says: not asked again until it is.
          this.settle(installation, at, { state: "stopped", reason: plan.why, sharing }, Number.POSITIVE_INFINITY);
        } else {
          // Ownership isn't known: nothing is sent, and the account is asked again at the next refresh.
          this.settle(installation, at, { state: "not_sent", reason: plan.why, sharing }, refreshMs);
        }
      }
    })();
    try { await this.inFlight; } finally { this.inFlight = null; }
  }

  /** Every network's machine directory this daemon holds (machine-directory.ts), in enrollment order, then a provided file's;
   *  none without a directory store. */
  directoryNetworks(): NetworkDirectory[] {
    return this.deps.directory?.networks(this.deps.installations.list()) ?? [];
  }

  /** The directory of each enrollment that's due, one at a time, each bounded by the account deadline. A read that fails
   *  keeps the last good list (marked stale); one the account refuses as no longer enrolled waits for a kick. */
  private async readDirectories(installations: NetworkInstallation[], at: Date): Promise<void> {
    const directory = this.deps.directory;
    const read = this.deps.installations.readDirectory?.bind(this.deps.installations);
    if (!directory || !read) return;
    directory.retain(installations);
    for (const id of [...this.directoryDue.keys()]) if (!installations.some((i) => i.id === id)) this.directoryDue.delete(id);
    for (const id of [...this.selfNames.keys()]) if (!installations.some((i) => i.id === id)) this.selfNames.delete(id);
    const report = { coreVersion: (this.deps.coreVersion ?? (() => BUILD_INFO.semver))(), capabilities: CORE_CAPABILITIES };
    for (const installation of installations) {
      if (this.stopRequested) return;
      const due = this.directoryDue.get(installation.id);
      if (due && due.account === installation.installationId && due.nextAt > at.getTime()) continue;
      let answer: { status: number; body: unknown } | { error: string };
      try {
        answer = await read(installation, report);
      } catch (error) {
        answer = { error: error instanceof NetworkBindingError ? error.code : "local_error" };
      }
      const waitMs = directory.record(installation, answer);
      this.directoryDue.set(installation.id, { account: installation.installationId, nextAt: this.now().getTime() + waitMs });
      await this.followRename(installation, answer);
    }
  }

  /** When the directory shows this computer under a different name than the last read did, it was renamed on the account: list the
   *  participants again, so the addresses the account now gives (which carry the computer's location) reach this daemon. The first read
   *  after start only remembers the name, since the start already listed. An unconfirmed relist keeps the old name and retries on the next read. */
  private async followRename(installation: NetworkInstallation, answer: { status: number; body: unknown } | { error: string }): Promise<void> {
    if (!("status" in answer) || answer.status !== 200) return;
    const machines = (answer.body as { machines?: unknown } | null)?.machines;
    const self = Array.isArray(machines) ? machines.find((m) => !!m && typeof m === "object" && (m as { self?: unknown }).self === true) as { displayName?: unknown } | undefined : undefined;
    const name = typeof self?.displayName === "string" ? self.displayName : null;
    if (name === null) return;
    const before = this.selfNames.get(installation.id);
    if (before === undefined) { this.selfNames.set(installation.id, name); return; }
    if (before === name || !this.deps.identities?.relist) return;
    try {
      const listed = await this.deps.identities.relist(installation);
      const problem = listed.problems.find((p) => p === installation.id || p.startsWith(`${installation.id} `));
      if (!listed.resynced.includes(installation.id) || problem) {
        this.deps.log?.(`network: ${installation.id} renamed on the account; listing again unconfirmed (${problem || "the account did not confirm this installation"})`);
        return;
      }
      this.selfNames.set(installation.id, name);
      this.deps.log?.(`network: ${installation.id} renamed on the account; its participants listed again`);
    } catch (error) {
      this.deps.log?.(`network: ${installation.id} renamed on the account; listing again failed (${error instanceof NetworkBindingError ? error.code : "local_error"})`);
    }
  }

  /** Each enrollment's seat runtimes, one at a time, each bounded by the account deadline. Nothing goes unless they changed;
   *  a failure is logged and tried again later, and never holds up the inventory. */
  private async refreshRuntimes(installations: NetworkInstallation[]): Promise<void> {
    const identities = this.deps.identities;
    if (!identities) return;
    for (const installation of installations) {
      if (this.stopRequested) return;
      try {
        if (await identities.refreshRuntimes(installation) === "sent") this.deps.log?.(`seat runtimes: sent for ${installation.id}`);
      } catch (error) {
        this.deps.log?.(`seat runtimes: ${installation.id} not delivered (${error instanceof NetworkBindingError ? error.code : "local_error"})`);
      }
    }
  }

  status(): FleetInventoryStatus {
    return { running: this.started, lastRound: this.lastRound,
      installations: this.deps.installations.list().map((installation) => {
        const state = this.entry(installation).state;
        // The choice as it is now: a change shows at once, before the round that sends it.
        return { ...state, sharing: { ...state.sharing, choice: installation.inventorySharing } };
      }) };
  }

  /** How this enrollment's copy is shared this round. The person's choice decides; with none made, only a network the
   *  account says is their own gets it, and anything else is unknown, which sends nothing (unknown isn't consent). */
  private async decide(installation: NetworkInstallation): Promise<{ mode: SharingMode; ownAccount: boolean | null; why: string | null }> {
    if (installation.inventorySharing === "on") return { mode: "chosen", ownAccount: null, why: null };
    if (installation.inventorySharing === "off") return { mode: "off", ownAccount: null, why: "chosen_off" };
    let answer: { ownAccount: boolean | null; reason: string | null };
    try {
      answer = await this.deps.installations.ownAccount(installation);
    } catch (error) {
      return { mode: "unknown", ownAccount: null, why: error instanceof NetworkBindingError ? error.code : "local_error" };
    }
    if (answer.ownAccount === true) return { mode: "own", ownAccount: true, why: null };
    if (answer.ownAccount === false) return { mode: "off", ownAccount: false, why: "not_own_network" };
    return { mode: "unknown", ownAccount: null, why: answer.reason ?? "ownership_unknown" };
  }

  private async send(installation: NetworkInstallation, snapshot: InventorySnapshot | InventoryOptOut, sent: InventoryInstallationStatus["sent"],
    sharing: InventoryInstallationStatus["sharing"], why: string | null): Promise<void> {
    const sentAt = this.now().toISOString();
    const refreshMs = this.refreshMs(installation);
    // A copy is going out, and its answer can be lost after the account stored it: until the account says again that it
    // holds none, a later opt-out is sent, not skipped as confirmed.
    if (snapshot.sharing !== "off") this.entry(installation).offConfirmed = false;
    let answer: { status: number; body: unknown; retryAfterSeconds: number | null };
    try {
      answer = await this.deps.installations.putInventory(installation, snapshot);
    } catch (error) {
      const at = this.now();
      const code = error instanceof NetworkBindingError ? error.code : "local_error";
      this.settle(installation, at, { state: "unavailable", reason: code, lastSentAt: sentAt, sent, sharing }, refreshMs);
      this.deps.log?.(`fleet inventory: ${installation.id} not delivered (${code})`);
      return;
    }
    const at = this.now();
    const base = { lastSentAt: sentAt, sent, sharing };
    const ack = answer.status === 200 && snapshot.sharing !== "off" ? ackOf(answer.body) : null;
    if (ack) {
      this.entry(installation).offConfirmed = false;
      const refreshSeconds = Math.min(REFRESH_CEILING_SECONDS, Math.max(REFRESH_FLOOR_SECONDS, ack.refreshSeconds));
      this.settle(installation, at, { ...base, state: "accepted", reason: null, lastAcceptedAt: at.toISOString(), refreshSeconds,
        staleAfterSeconds: ack.staleAfterSeconds }, refreshSeconds * 1000);
      return;
    }
    const code = codeOf(answer.body);
    if (answer.status === 200 && (answer.body as { accepted?: unknown } | null)?.accepted === false && code === "not_shared") {
      // The account holds none of this machine's inventory for this enrollment: what an opt-out asks for, and its answer
      // to "own" when it doesn't count the network as the person's own. Not an error.
      this.entry(installation).offConfirmed = true;
      this.settle(installation, at, { ...base, state: "not_shared", reason: snapshot.sharing === "off" ? why : "not_own_network" }, refreshMs);
      return;
    }
    if (answer.status === 200 && (answer.body as { accepted?: unknown } | null)?.accepted === false && code === "older_than_stored") {
      this.settle(installation, at, { ...base, state: "older", reason: code }, refreshMs);
      return;
    }
    if (answer.status === 404 || (answer.status >= 200 && answer.status < 300)) {
      this.settle(installation, at, { ...base, state: "unsupported", reason: answer.status === 404 ? "not_found" : "unexpected_ack" }, UNSUPPORTED_RETRY_MS);
      this.deps.log?.(`fleet inventory: ${installation.site} doesn't take the inventory (${answer.status}); asking again in an hour`);
      return;
    }
    if (answer.status === 401) {
      this.settle(installation, at, { ...base, state: "stopped", reason: code ?? "not_enrolled" }, Number.POSITIVE_INFINITY);
      this.deps.log?.(`fleet inventory: ${installation.id} is no longer enrolled at ${installation.site}; not sending until it's enrolled again`);
      return;
    }
    if (answer.status === 429) {
      const waitSeconds = Math.max(TOO_SOON_FLOOR_SECONDS, answer.retryAfterSeconds ?? 0);
      this.settle(installation, at, { ...base, state: "throttled", reason: code ?? "too_soon" }, waitSeconds * 1000);
      return;
    }
    const refused = answer.status === 400 || answer.status === 413;
    this.settle(installation, at, { ...base, state: refused ? "refused" : "unavailable", reason: code ?? `http_${answer.status}` }, refreshMs);
    this.deps.log?.(`fleet inventory: ${installation.id} ${refused ? "refused" : "not taken"} (${answer.status} ${code ?? ""})`.trimEnd());
  }

  /** This installation's record, started fresh when its account installation changed (a replaced enrollment). */
  private entry(installation: NetworkInstallation): Due {
    const known = this.due.get(installation.id);
    if (known && known.account === installation.installationId) return known;
    const fresh: Due = { account: installation.installationId, nextAt: 0, offConfirmed: false, state: { installation: installation.id, state: "pending", reason: null,
      lastSentAt: null, lastAcceptedAt: null, nextAt: null, refreshSeconds: DEFAULT_REFRESH_SECONDS, staleAfterSeconds: null, sent: null,
      sharing: { choice: installation.inventorySharing, ownAccount: null, mode: null } } };
    this.due.set(installation.id, fresh);
    return fresh;
  }

  private refreshMs(installation: NetworkInstallation): number {
    return this.entry(installation).state.refreshSeconds * 1000;
  }

  private settle(installation: NetworkInstallation, at: Date, change: Partial<InventoryInstallationStatus>, waitMs: number): void {
    const entry = this.entry(installation);
    const nextAt = at.getTime() + waitMs;
    entry.nextAt = nextAt;
    entry.state = { ...entry.state, ...change, nextAt: Number.isFinite(nextAt) ? new Date(nextAt).toISOString() : null };
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private schedule(ms: number): void {
    if (!this.started) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.round().catch((error) => this.deps.log?.(`fleet inventory round failed: ${(error as Error).message}`))
        // A wake that came in during the round runs next, not a tick later.
        .finally(() => this.schedule(this.kicked.size > 0 || this.fresh.size > 0 ? 0 : (this.opts.tickMs ?? TICK_MS)));
    }, ms);
    this.timer.unref?.();
  }
}
