// A park on an item another registered host keeps (`host:<hostId>/<qitemId>`). This daemon reads that item through the
// host's own queue read: once when the row is parked, then on the stuck sweep's tick, a bounded number of reads per tick.
// When the item has closed, the waiting row's wait ends or moves on to its successor as a local blocker's close does
// (QueueRepository.applyRemoteBlockerOutcome). Nothing is pushed between daemons: a read that can't reach the host leaves
// the wait as it is, with the item's state unknown, and the wake the owner asked for stays its backstop.

import { hostBlockerRef, parseHostBlockerRef } from "@openrig/work-rules/queue-blocker";
import { isBlockerLive, QUEUE_STATES } from "@openrig/work-rules/queue-states";
import type { HostRegistryLoadResult, HttpHostEntry } from "./hosts/hosts-registry-reader.js";
import { resolveQueueReadHost } from "./hosts/queue-route.js";
import { loadLearnedHostBindings, type LearnedHostBindingsFile } from "./hosts/learned-host-bindings.js";
import { remoteJsonRequest } from "./hosts/remote-daemon-http.js";
import { READ_THROUGH_TIMEOUT_MS } from "./hosts/read-through.js";
import { getSelfHostId, resolvesToLocalHost } from "./hosts/fanout-contract.js";
import { resolveStuckSweepIntervalSeconds } from "./queue-stuck-sweep.js";
import type { QueueItem, QueueRepository } from "./queue-repository.js";
import type { RemoteBlockerObservation } from "./queue-waiting.js";

/** An answer larger than this reads as a remote error (the host read-through has no bound of its own). */
export const REMOTE_BLOCKER_MAX_BYTES = 1024 * 1024;
/** At most this many items are read per pass; the ones read longest ago (or never) go first. A closed handoff's read of
 *  its successor on the onward host counts too (the item read last may take one more for it). */
export const REMOTE_BLOCKER_MAX_READS_PER_PASS = 50;
/** A pass stops reading here, whatever is still in flight. */
export const REMOTE_BLOCKER_PASS_DEADLINE_MS = 60_000;
/** A park's own read of its blocker: inside the 5 s a CLI or MCP write waits for its reply, so a host that never answers
 *  still gives the writer the park, with the item's state unknown. */
export const REMOTE_BLOCKER_PARK_READ_TIMEOUT_MS = 3_000;
/** The longest a host that couldn't be reached waits before it is read again. */
const REMOTE_BLOCKER_MAX_BACKOFF_SECONDS = 3600;
/** How the queue read's successor face starts its note when its own lookup failed (routes/queue.ts handoffSuccessorsMany). */
const SUCCESSOR_LOOKUP_FAILED = "Its successor couldn't be looked up";

/** The fields of another host's item this daemon reads to decide a wait. */
export interface RemoteBlockerItem {
  qitemId: string;
  state: string;
  destinationSession: string;
  handedOffTo: string | null;
  closureReason: string | null;
  closureTarget: string | null;
  /** The rows that host's handoff of this item made there (its `successors` face, `via: handedOffFrom`). Null when that
   *  host didn't say: an answer without the face (an older daemon), or one whose lookup failed there. */
  successors: Array<{ qitemId: string; destinationSession: string; state: string }> | null;
  /** The item's chain of record as that host gives it (a handoff's successor ends it with the item it came from). */
  chainOfRecord: string[] | null;
}

export type RemoteBlockerRead =
  | { kind: "found"; item: RemoteBlockerItem }
  /** The host answered that it has no item with this full id. */
  | { kind: "missing"; detail: string }
  /** No answer about the item: the host couldn't be reached, refused this daemon, or answered something else; or this
   *  daemon can't tell which machine the host is (its registry can't be read, or the entry is ssh or pull-only). */
  | { kind: "unknown"; failureClass: "unreachable" | "auth-failed" | "remote-error" | "host-unresolved"; detail: string }
  /** The reference can't be read from here at all: an unknown host, no host registry at all, or this daemon itself. (An
   *  unreadable registry, or an ssh or pull-only entry, is `unknown` above.) */
  | { kind: "refused"; code: string; message: string };

/** How this daemon reaches its registered hosts: the same registry, bindings and fetch every remote path reads. */
export interface RemoteHostReads {
  loadRegistry: () => HostRegistryLoadResult;
  loadBindings?: () => LearnedHostBindingsFile;
  fetchImpl?: typeof fetch;
  /** This daemon's own host id; absent: the one it published at startup. */
  selfHostId?: string | null;
}

function selfHostIdOf(deps: RemoteHostReads): string | null {
  return deps.selfHostId === undefined ? getSelfHostId() : deps.selfHostId;
}

/** The http entry `ref`'s host resolves to for a read, or the refusal a park on it gets. */
export function resolveRemoteBlockerHost(deps: RemoteHostReads, ref: { hostId: string; qitemId: string }):
  { ok: true; host: HttpHostEntry } | { ok: false; code: string; message: string } {
  const self = selfHostIdOf(deps);
  const isSelf = { ok: false as const, code: "blocker_host_is_self",
    message: `host '${ref.hostId}' is this daemon. A blocker on one of its own items names the item by its bare id: ${ref.qitemId}.` };
  if (resolvesToLocalHost(ref.hostId, self)) return isSelf;
  const registry = deps.loadRegistry();
  if (!registry.ok) {
    return registry.missing
      ? { ok: false, code: "blocker_host_unknown", message: `blocked_on names host '${ref.hostId}', but this daemon has no host registry: ${registry.error}` }
      : { ok: false, code: "blocker_host_registry_unreadable", message: `this daemon's host registry can't be read, so host '${ref.hostId}' can't be checked: ${registry.error}` };
  }
  const resolved = resolveQueueReadHost(registry.registry, ref.hostId, (deps.loadBindings ?? loadLearnedHostBindings)());
  if (!resolved.ok) {
    return { ok: false, code: resolved.failureClass === "unknown-host" ? "blocker_host_unknown" : "blocker_host_unsupported",
      message: `blocked_on names host '${ref.hostId}', which this daemon can't read queue items from: ${resolved.detail}` };
  }
  if (self !== null && resolved.host.hostId === self) return isSelf;
  return { ok: true, host: resolved.host };
}

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
/** A state this daemon's rules know. Another host may run a newer daemon: a state it doesn't know decides nothing. */
const knownState = (state: string): boolean => (QUEUE_STATES as readonly string[]).includes(state);

/** One read of `ref`'s item from its host. Never throws. */
export async function readRemoteBlocker(deps: RemoteHostReads, ref: { hostId: string; qitemId: string },
  opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<RemoteBlockerRead> {
  const target = resolveRemoteBlockerHost(deps, ref);
  if (!target.ok) {
    // A registry that can't be read, or an entry this daemon doesn't read items through, says nothing about the item:
    // its state is unknown, as for a host that doesn't answer. An unknown host, no host registry at all and this daemon
    // itself stay refused.
    return target.code === "blocker_host_registry_unreadable" || target.code === "blocker_host_unsupported"
      ? { kind: "unknown", failureClass: "host-unresolved", detail: target.message }
      : { kind: "refused", code: target.code, message: target.message };
  }
  return readFromHost(deps, target.host, ref, opts);
}

/** One read of `ref`'s item from an entry already resolved for it. Never throws. */
async function readFromHost(deps: RemoteHostReads, host: HttpHostEntry, ref: { hostId: string; qitemId: string },
  opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<RemoteBlockerRead> {
  const res = await remoteJsonRequest(host, `/api/queue/${encodeURIComponent(ref.qitemId)}`, {
    method: "GET", timeoutMs: opts.timeoutMs ?? READ_THROUGH_TIMEOUT_MS, maxBytes: REMOTE_BLOCKER_MAX_BYTES, fetchImpl: deps.fetchImpl, signal: opts.signal,
  });
  if (!res.ok) {
    // Only the queue's own answers mean "no such item": its 404, and a hub alias that names several items (409).
    if (res.kind === "http" && ((res.status === 404 && res.detail === "qitem_not_found") || (res.status === 409 && res.detail === "network_hub_item_ambiguous"))) {
      return { kind: "missing", detail: `host '${ref.hostId}' has no item ${ref.qitemId} (${res.detail})` };
    }
    const failureClass = res.kind === "bearer" || res.status === 401 || res.status === 403 ? "auth-failed"
      : res.kind === "timeout" || (res.kind === "network" && !res.tooLarge) ? "unreachable" : "remote-error";
    return { kind: "unknown", failureClass, detail: res.detail || `HTTP ${res.status ?? "error"}` };
  }
  const payload = res.payload && typeof res.payload === "object" ? res.payload as Record<string, unknown> : null;
  if (!payload || typeof payload.state !== "string") {
    return { kind: "unknown", failureClass: "remote-error", detail: `host '${ref.hostId}' answered without the item's state` };
  }
  if (!knownState(payload.state)) {
    return { kind: "unknown", failureClass: "remote-error", detail: `host '${ref.hostId}' answered with a state this daemon doesn't know: ${payload.state}` };
  }
  // The queue read also answers a hub alias with the local item it names: that's another item, not this full id.
  if (payload.qitemId !== ref.qitemId || payload.hubQitemId !== undefined) {
    return { kind: "missing", detail: `host '${ref.hostId}' has no item ${ref.qitemId}; it answered with ${String(payload.qitemId)}` };
  }
  // A missing face, or one that says the lookup failed or names a state this daemon doesn't know, is no answer about the
  // successor: never read as "none".
  const faceKnown = Array.isArray(payload.successors)
    && !(typeof payload.successorNote === "string" && payload.successorNote.startsWith(SUCCESSOR_LOOKUP_FAILED));
  const made = !faceKnown ? null : (payload.successors as Array<Record<string, unknown> | null>)
    .filter((s): s is Record<string, unknown> => !!s && s.via === "handedOffFrom" && typeof s.qitemId === "string"
      && typeof s.destinationSession === "string" && typeof s.state === "string")
    .map((s) => ({ qitemId: s.qitemId as string, destinationSession: s.destinationSession as string, state: s.state as string }));
  const successors = made?.every((s) => knownState(s.state)) ? made : null;
  const chainOfRecord = Array.isArray(payload.chainOfRecord) && payload.chainOfRecord.every((id) => typeof id === "string")
    ? payload.chainOfRecord as string[] : null;
  return { kind: "found", item: { qitemId: ref.qitemId, state: payload.state, destinationSession: text(payload.destinationSession) ?? "",
    handedOffTo: text(payload.handedOffTo), closureReason: text(payload.closureReason), closureTarget: text(payload.closureTarget), successors,
    chainOfRecord } };
}

/** What a read says about the item, kept for the row's waiting view: a read with no answer keeps what was last seen. */
export function remoteBlockerObservation(previous: RemoteBlockerObservation | undefined, read: RemoteBlockerRead, at: number,
  nextCheckAt: string | null): RemoteBlockerObservation {
  const checkedAt = new Date(at).toISOString();
  if (read.kind === "found") {
    return { status: "observed", state: read.item.state, owner: read.item.destinationSession, lastObservedState: read.item.state,
      observedAt: checkedAt, checkedAt, nextCheckAt };
  }
  return { status: "unknown", reason: read.kind === "missing" ? "missing" : read.kind === "refused" ? "host-unresolved" : read.failureClass,
    state: null, owner: null, lastObservedState: previous?.lastObservedState ?? null, observedAt: previous?.observedAt ?? null, checkedAt, nextCheckAt };
}

/** Whether a row's chain of record says it came from `qitemId`: a handoff's successor ends its chain with the item it
 *  came from, as `pushed:<host>:<id>` when the producer relayed the create to itself (a destination fallback may append
 *  `fallback-from:` entries after it). */
function descendsFrom(chain: string[] | null | undefined, qitemId: string): boolean {
  const ids = [...(chain ?? [])];
  while (ids.length > 0 && ids[ids.length - 1]!.startsWith("fallback-from:")) ids.pop();
  const last = ids.at(-1);
  return last !== undefined && (last === qitemId || /^pushed:[^:]+:/.test(last) && last.slice(last.indexOf(":", 7) + 1) === qitemId);
}

/** Why a closed item decides nothing when it is the copy a finished queue transfer left behind (closed as superseded by the
 *  same id on another host): the work went on there. Null for any other item. */
function transferredAway(item: RemoteBlockerItem): OnwardUnknown | null {
  if (item.state !== "canceled" || item.closureReason !== "superseded" || !item.closureTarget?.startsWith(`${item.qitemId}@`)) return null;
  return { failureClass: "host-unresolved", detail: `${item.qitemId} was transferred to another host as ${item.closureTarget}; a wait isn't moved there` };
}

type OnwardUnknown = Omit<Extract<RemoteBlockerRead, { kind: "unknown" }>, "kind">;
type OnwardSuccessor = { localId: string } | { ref: string } | null | { unknown: OnwardUnknown };

/** A handoff of the item to another host: its successor there, named by the item's closure target (`<id>@<host>`). The
 *  host in it is a name from the producing daemon's registry, so it doesn't say by itself which machine that is: a row on
 *  this daemon is the successor when it descends from the item (`localId`), whatever name the producer used; a host in
 *  this daemon's registry is followed (`ref`) only when its row descends from the item too. A row there that is live, or
 *  was handed off again, is followed: a later pass reads it there and follows its own successor. A row on this daemon that
 *  was handed off again is followed on here (localSuccessor). One that is closed there otherwise (done, canceled, failed,
 *  denied) is no successor (null: the wait is released), unless it was transferred to another host (its state is unknown).
 *  A name that isn't registered here is no successor (null: the wait is released, as before). Any other name, this daemon's own included, with no row
 *  that descends from the item, or a host that can't be read, leaves the item's state unknown, and the wait as it is. */
async function onwardSuccessor(deps: RemoteBlockerPassDeps, item: RemoteBlockerItem,
  readOnward: (host: HttpHostEntry, qitemId: string) => Promise<RemoteBlockerRead>): Promise<OnwardSuccessor> {
  if (item.state !== "handed-off" || !item.successors || item.successors.length > 0) return null;
  const match = /^(qitem-[^@\s]+)@([^@\s]+)$/.exec(item.closureTarget ?? "");
  if (!match) return null;
  const [, qitemId, hostId] = match as unknown as [string, string, string];
  const local = deps.repo.getById(qitemId, { waiting: false });
  if (local && descendsFrom(local.chainOfRecord, item.qitemId)) return localSuccessor(deps, local, readOnward);
  const unrelated = (where: string) => ({ unknown: { failureClass: "host-unresolved" as const, detail: `the handoff names `
    + `${qitemId}@${hostId}, but ${where}: '${hostId}' may be another machine in the producing daemon's registry` } });
  const target = resolveRemoteBlockerHost(deps, { hostId, qitemId });
  if (!target.ok) {
    if (target.code === "blocker_host_unknown") return null;
    return target.code === "blocker_host_is_self"
      ? unrelated(`no row on this daemon ('${hostId}' here) comes from ${item.qitemId}`)
      : { unknown: { failureClass: "host-unresolved", detail: target.message } };
  }
  const read = await readOnward(target.host, qitemId);
  if (read.kind === "unknown") return { unknown: { failureClass: read.failureClass, detail: read.detail } };
  if (read.kind === "found" && descendsFrom(read.item.chainOfRecord, item.qitemId)) {
    const away = transferredAway(read.item);
    if (away) return { unknown: away };
    return isBlockerLive(read.item.state) || read.item.state === "handed-off" ? { ref: hostBlockerRef(target.host.id, qitemId) } : null;
  }
  return unrelated(`host '${hostId}' here ` + (read.kind === "found"
    ? `has an item ${qitemId} that doesn't come from ${item.qitemId}` : `has no item ${qitemId}`));
}

/** The row on this daemon a wait moves to: `row`, or when it was handed off again, the row that handoff made (nothing here
 *  moved this wait along with it: it wasn't waiting on `row` then). Whether that row is live is the apply's to decide. */
async function localSuccessor(deps: RemoteBlockerPassDeps, row: QueueItem,
  readOnward: (host: HttpHostEntry, qitemId: string) => Promise<RemoteBlockerRead>): Promise<OnwardSuccessor> {
  if (row.state !== "handed-off") return { localId: row.qitemId };
  // A destination fallback may have moved the row since, so the only row it made is the successor whatever its session.
  const made = deps.repo.list({ handedOffFrom: row.qitemId });
  const successors = made.length > 1 ? made.filter((r) => r.destinationSession === row.handedOffTo) : made;
  if (successors.length === 1) return localSuccessor(deps, successors[0]!, readOnward);
  if (made.length > 0) return { localId: row.qitemId };
  return onwardSuccessor(deps, { qitemId: row.qitemId, state: row.state, destinationSession: row.destinationSession, handedOffTo: row.handedOffTo,
    closureReason: row.closureReason, closureTarget: row.closureTarget, successors: [], chainOfRecord: row.chainOfRecord }, readOnward);
}

export interface RemoteBlockerPassDeps extends RemoteHostReads {
  repo: QueueRepository;
  now?: () => number;
  random?: () => number;
  /** The stuck sweep's cadence, the base of a host's backoff and the next check's time. */
  intervalSeconds?: number;
  deadlineMs?: number;
  maxReads?: number;
}

/** One check of the rows waiting on another host's item: each item is read once however many rows wait on it, a host
 *  that can't be reached isn't read again in this pass and backs off, and the pass stops at its deadline. A closed item
 *  ends or moves its rows' waits. Never throws for one row or one host. */
export async function runRemoteBlockerPass(deps: RemoteBlockerPassDeps): Promise<void> {
  const { repo } = deps;
  const now = deps.now ?? Date.now;
  // Every waiting row, so the reads below, which take the items read longest ago first, reach each one in turn.
  const rows = repo.db.prepare(`SELECT qitem_id, blocked_on FROM queue_items
    WHERE blocked_on >= 'host:' AND blocked_on < 'host;' AND state = 'blocked'`)
    .all() as Array<{ qitem_id: string; blocked_on: string }>;
  const waiting = new Map<string, string[]>();
  for (const row of rows) {
    const group = waiting.get(row.blocked_on);
    if (group) group.push(row.qitem_id);
    else if (parseHostBlockerRef(row.blocked_on)) waiting.set(row.blocked_on, [row.qitem_id]);
  }
  const seen = repo.remoteBlockerObservations;
  for (const ref of [...seen.keys()]) if (!waiting.has(ref)) seen.delete(ref);
  if (waiting.size === 0) return;
  const interval = deps.intervalSeconds ?? resolveStuckSweepIntervalSeconds();
  const random = deps.random ?? Math.random;
  const maxReads = deps.maxReads ?? REMOTE_BLOCKER_MAX_READS_PER_PASS;
  const backoff = repo.remoteBlockerHostBackoff;
  const refs = [...waiting.keys()].sort((a, b) => (seen.get(a)?.checkedAt ?? "").localeCompare(seen.get(b)?.checkedAt ?? "") || a.localeCompare(b));
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => { controller.abort(); resolve(null); }, deps.deadlineMs ?? REMOTE_BLOCKER_PASS_DEADLINE_MS);
  });
  const stopped = new Set<string>();
  const holds = (hostId: string) => { const held = backoff.get(hostId); return stopped.has(hostId) || (!!held && held.dueAt > now()); };
  /** A host that couldn't be reached backs off and isn't read again in this pass; one that answered is read as usual. */
  const noteHost = (hostId: string, unreachable: boolean, at: number) => {
    if (!unreachable) { backoff.delete(hostId); return; }
    const failures = (backoff.get(hostId)?.failures ?? 0) + 1;
    const seconds = Math.min(interval * 2 ** failures, REMOTE_BLOCKER_MAX_BACKOFF_SECONDS) * (0.8 + 0.4 * random());
    backoff.set(hostId, { failures, dueAt: at + seconds * 1000 });
    stopped.add(hostId);
  };
  let reads = 0;
  try {
    for (const ref of refs) {
      if (reads >= maxReads || controller.signal.aborted) break;
      const parsed = parseHostBlockerRef(ref)!;
      if (holds(parsed.hostId)) continue;
      reads++;
      // The park each row is in as the read goes out: an answer ends that park only, never a later one on the same ref.
      const parks = waiting.get(ref)!.map((qitemId) => ({ qitemId, parkTransitionId: repo.newestTransitionId(qitemId) }));
      const answered = await Promise.race([readRemoteBlocker(deps, parsed, { signal: controller.signal }), deadline]);
      // A handoff whose successors that host didn't give decides nothing, and neither does the copy a finished queue
      // transfer left there: the wait keeps going, the item's state unknown.
      const away = answered?.kind === "found" ? transferredAway(answered.item) : null;
      const read: RemoteBlockerRead = !answered
        ? { kind: "unknown", failureClass: "unreachable", detail: "the check's deadline passed before the host answered" }
        : answered.kind === "found" && answered.item.state === "handed-off" && !answered.item.successors
          ? { kind: "unknown", failureClass: "remote-error", detail: `host '${parsed.hostId}' didn't say which row its handoff of ${parsed.qitemId} made` }
          : away ? { kind: "unknown", ...away } : answered;
      // The item's own host is noted first, so an onward read of the same host that can't reach it keeps its backoff.
      if (read.kind !== "refused") noteHost(parsed.hostId, read.kind === "unknown" && read.failureClass === "unreachable", now());
      // A closed handoff to another host: its successor there is identified (and read) before the wait moves; one that
      // can't be identified or read leaves the item's state unknown, and the wait as it is.
      let onward: OnwardSuccessor = null;
      let onwardHost = null as string | null; // set inside readOnward
      let onwardTimedOut = false;
      let onwardOverBudget = false;
      if (read.kind === "found" && !isBlockerLive(read.item.state)) {
        // The onward host's read counts toward the pass's reads, and that host backs off as any other one does.
        const readOnward = async (host: HttpHostEntry, qitemId: string): Promise<RemoteBlockerRead> => {
          if (holds(host.id)) return { kind: "unknown", failureClass: "unreachable", detail: `host '${host.id}' couldn't be reached; it is read again later` };
          if (reads >= maxReads) {
            onwardOverBudget = true;
            return { kind: "unknown", failureClass: "unreachable", detail: `the pass's reads were spent before host '${host.id}' was read` };
          }
          reads++;
          onwardHost = host.id;
          const onwardRead = await readFromHost(deps, host, { hostId: host.id, qitemId }, { signal: controller.signal });
          if (!controller.signal.aborted && onwardRead.kind !== "refused") {
            noteHost(host.id, onwardRead.kind === "unknown" && onwardRead.failureClass === "unreachable", now());
          }
          return onwardRead;
        };
        const found = await Promise.race([onwardSuccessor(deps, read.item, readOnward).then((value) => ({ value })), deadline]);
        onwardTimedOut = !found;
        onward = found ? found.value
          : { unknown: { failureClass: "unreachable", detail: "the check's deadline passed before the onward host answered" } };
        if (onwardTimedOut && onwardHost) noteHost(onwardHost, true, now());
        // The pass's reads ran out before the onward host was read: nothing is decided or recorded for this reference, so
        // it keeps its place and is read first on the next pass.
        if (onwardOverBudget) break;
      }
      const decided: RemoteBlockerRead = onward && "unknown" in onward ? { kind: "unknown", ...onward.unknown } : read;
      const at = now();
      seen.set(ref, remoteBlockerObservation(seen.get(ref), decided, at, new Date(backoff.get(parsed.hostId)?.dueAt ?? at + interval * 1000).toISOString()));
      if (decided.kind === "found" && !isBlockerLive(decided.item.state) && !(onward && "unknown" in onward)) {
        for (const { qitemId, parkTransitionId } of parks) {
          try {
            repo.applyRemoteBlockerOutcome({ qitemId, expectBlockedOn: ref, parkTransitionId, remote: decided.item, onward });
          } catch (err) {
            console.error(`[remote-blocker] ${qitemId} waiting on ${ref}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      if (!answered || onwardTimedOut) break;
    }
  } finally {
    clearTimeout(timer);
  }
}
