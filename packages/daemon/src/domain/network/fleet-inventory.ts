// The fleet inventory export: this daemon's registered machines, their rigs and their seats, sent as one whole snapshot
// to each account installation it's enrolled at, so the account page shows them with honest freshness and coverage.
// It's display metadata only. It never registers a participant or enrolls a seat, and it runs whether or not any
// seat is a participant. A seat connected through an enrollment carries its participant name only in the copy sent to
// that same enrollment (`snapshotFor`). The wire is schema 1, `PUT /api/connector/inventory`, agreed between Core and the
// account: per origin, a list counts only when it was read whole, and a machine that couldn't be read is always listed,
// so it's never taken for one that was removed.
import { lstatSync } from "node:fs";
import { getSelfHostId, resolvesToLocalHost } from "../hosts/fanout-contract.js";
import { defaultHostRegistryPath, loadHostRegistry, type HostRegistryLoadResult, type HttpHostEntry } from "../hosts/hosts-registry-reader.js";
import { remoteJsonRequest } from "../hosts/remote-daemon-http.js";
import type { NetworkBinding } from "./network-bindings.js";
import { NetworkBindingError } from "./network-bindings.js";
import type { NetworkInstallation } from "./network-installations.js";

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

export interface InventorySeat {
  node: string; seat: string | null; logicalId: string; kind: "agent" | "service"; runtime: string | null;
  state: string | null; activity: string | null; lastActivityAt: string | null;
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
}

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

/** The participant a local seat is connected as through an enrollment: the account's network (its rig, `n-<network>`,
 *  without the prefix), the name, and the enrollment it was made through. A `--hub` binding, or an account rig of
 *  another form, has none. */
function participantsByNode(bindings: NetworkBinding[]): Map<string, { network: string; name: string; through: ParticipantEnrollment }> {
  const out = new Map<string, { network: string; name: string; through: ParticipantEnrollment }>();
  for (const binding of bindings) {
    if (binding.state !== "active" || !binding.installationId || !binding.accountInstallationId || !binding.participantName
      || out.has(binding.nodeId)) continue;
    const rig = binding.hubSeat.slice(binding.hubSeat.lastIndexOf("@") + 1);
    if (rig.startsWith("n-") && rig.length > 2) {
      out.set(binding.nodeId, { network: rig.slice(2), name: binding.participantName,
        through: { enrollment: binding.installationId, account: binding.accountInstallationId } });
    }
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
  return {
    node: r.nodeId, seat: text(r.canonicalSessionName), logicalId: r.logicalId, kind: service ? "service" : "agent",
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
    const nodes = await read(`/api/rigs/${encodeURIComponent(rig.id)}/nodes`);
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
      const found = await readOrigin(remoteGet(host, deps), budget, undefined, true);
      // An alias of this daemon (no hostId, but its seats say they're ours) is the primary, already listed.
      if (!host.hostId && found.hostSelfId === self) return null;
      // The address now answers as another machine: its seats aren't this registration's, so nothing of them counts.
      if (host.hostId && found.hostSelfId && found.hostSelfId !== host.hostId) {
        return { ...base, read: "ok", complete: false, why: "partial_read", observedAt: now() };
      }
      return { ...base, origin: host.hostId ?? found.hostSelfId, read: found.read, complete: found.complete, why: found.why,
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
  state: "pending" | "accepted" | "older" | "unsupported" | "refused" | "unavailable" | "throttled" | "stopped";
  /** The account's code for a refusal, or this daemon's reason for not sending. */
  reason: string | null;
  lastSentAt: string | null;
  lastAcceptedAt: string | null;
  nextAt: string | null;
  refreshSeconds: number;
  staleAfterSeconds: number | null;
  /** The last snapshot sent: origins listed, of them complete, the registration list's size, seats and bytes. */
  sent: { origins: number; complete: number; expected: number; seats: number; bytes: number } | null;
}

export interface FleetInventoryStatus {
  running: boolean;
  lastRound: { at: string; skipped?: InventorySkip } | null;
  installations: InventoryInstallationStatus[];
}

export interface FleetInventoryDeps extends FleetInventoryReadDeps {
  installations: {
    list(): NetworkInstallation[];
    putInventory(installation: NetworkInstallation, snapshot: InventorySnapshot): Promise<{ status: number; body: unknown; retryAfterSeconds: number | null }>;
  };
  log?: (line: string) => void;
}

interface Due {
  account: string; state: InventoryInstallationStatus; nextAt: number;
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
  private lastRound: FleetInventoryStatus["lastRound"] = null;
  private readonly due = new Map<string, Due>();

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

  /** Check due enrollments soon, preserving retry delays. An accepted enrollment may resume its own stopped entry. */
  kick(installation?: string): void {
    if (installation) this.kicked.add(installation);
    if (this.started) this.schedule(0);
  }

  /** One round: a snapshot, sent to each installation that's due. Exposed for tests and the first send after enroll. */
  async round(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      const at = this.now();
      const installations = this.deps.installations.list();
      for (const id of [...this.due.keys()]) if (!installations.some((i) => i.id === id)) this.due.delete(id);
      // Consume successful enrollment notifications after any older in-flight send has settled. A renewed key resumes its
      // own entry when an older send stopped it (401) or failed (an old key's request can still end in a 5xx); a
      // Retry-After (429) is still the account's wait, and every other enrollment keeps its own.
      for (const id of this.kicked) {
        const state = this.due.get(id)?.state.state;
        if (state === "stopped" || state === "unavailable") this.due.delete(id);
      }
      this.kicked.clear();
      const due = installations.filter((installation) => {
        const entry = this.entry(installation);
        if (entry.state.state === "stopped") return false;
        return entry.nextAt <= at.getTime();
      });
      if (due.length === 0) return;
      const built = await buildFleetInventory(this.deps);
      this.lastRound = { at: at.toISOString(), ...(built.ok ? {} : { skipped: built.why }) };
      if (!built.ok) {
        for (const installation of due) this.settle(installation, at, { state: "unavailable", reason: built.why }, this.refreshMs(installation));
        this.deps.log?.(`fleet inventory: nothing sent (${built.why})`);
        return;
      }
      const sent = { origins: built.snapshot.coverage.sent, complete: built.snapshot.coverage.complete, expected: built.snapshot.coverage.expected,
        seats: built.seats, bytes: built.bytes };
      for (const installation of due) {
        if (this.stopRequested) break;
        // The reads can take a while: an enrollment replaced or ended meanwhile is left for a fresh round, so an answer is
        // never recorded against the account installation it no longer is.
        const now = this.deps.installations.list().find((i) => i.id === installation.id);
        if (!now || now.installationId !== installation.installationId) continue;
        // Each destination's own copy: participants only for seats bound through that enrollment (ADDENDUM-2).
        await this.send(installation, snapshotFor(built.snapshot, built.enrollments, installation), sent);
      }
    })();
    try { await this.inFlight; } finally { this.inFlight = null; }
  }

  status(): FleetInventoryStatus {
    return { running: this.started, lastRound: this.lastRound,
      installations: this.deps.installations.list().map((installation) => ({ ...this.entry(installation).state })) };
  }

  private async send(installation: NetworkInstallation, snapshot: InventorySnapshot, sent: NonNullable<InventoryInstallationStatus["sent"]>): Promise<void> {
    const sentAt = this.now().toISOString();
    const refreshMs = this.refreshMs(installation);
    let answer: { status: number; body: unknown; retryAfterSeconds: number | null };
    try {
      answer = await this.deps.installations.putInventory(installation, snapshot);
    } catch (error) {
      const at = this.now();
      const code = error instanceof NetworkBindingError ? error.code : "local_error";
      this.settle(installation, at, { state: "unavailable", reason: code, lastSentAt: sentAt, sent }, refreshMs);
      this.deps.log?.(`fleet inventory: ${installation.id} not delivered (${code})`);
      return;
    }
    const at = this.now();
    const base = { lastSentAt: sentAt, sent };
    const ack = answer.status === 200 ? ackOf(answer.body) : null;
    if (ack) {
      const refreshSeconds = Math.min(REFRESH_CEILING_SECONDS, Math.max(REFRESH_FLOOR_SECONDS, ack.refreshSeconds));
      this.settle(installation, at, { ...base, state: "accepted", reason: null, lastAcceptedAt: at.toISOString(), refreshSeconds,
        staleAfterSeconds: ack.staleAfterSeconds }, refreshSeconds * 1000);
      return;
    }
    const code = codeOf(answer.body);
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
    const fresh: Due = { account: installation.installationId, nextAt: 0, state: { installation: installation.id, state: "pending", reason: null,
      lastSentAt: null, lastAcceptedAt: null, nextAt: null, refreshSeconds: DEFAULT_REFRESH_SECONDS, staleAfterSeconds: null, sent: null } };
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
        .finally(() => this.schedule(this.opts.tickMs ?? TICK_MS));
    }, ms);
    this.timer.unref?.();
  }
}
