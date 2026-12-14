// A park on an item another registered host keeps (`host:<hostId>/<qitemId>`). This daemon reads that item through the
// host's own queue read: once when the row is parked, then on the stuck sweep's tick, a bounded number of reads per tick.
// When the item has closed, the waiting row's wait ends or moves on to its successor as a local blocker's close does
// (QueueRepository.applyRemoteBlockerOutcome). Nothing is pushed between daemons: a read that can't reach the host leaves
// the wait as it is, with the item's state unknown, and the wake the owner asked for stays its backstop.

import { hostBlockerRef, parseHostBlockerRef } from "@openrig/work-rules/queue-blocker";
import { isBlockerLive } from "@openrig/work-rules/queue-states";
import type { HostRegistryLoadResult, HttpHostEntry } from "./hosts/hosts-registry-reader.js";
import { resolveQueueReadHost } from "./hosts/queue-route.js";
import { loadLearnedHostBindings, type LearnedHostBindingsFile } from "./hosts/learned-host-bindings.js";
import { remoteJsonRequest } from "./hosts/remote-daemon-http.js";
import { READ_THROUGH_TIMEOUT_MS } from "./hosts/read-through.js";
import { getSelfHostId, resolvesToLocalHost } from "./hosts/fanout-contract.js";
import { resolveStuckSweepIntervalSeconds } from "./queue-stuck-sweep.js";
import type { QueueRepository } from "./queue-repository.js";
import type { RemoteBlockerObservation } from "./queue-waiting.js";

/** An answer larger than this reads as a remote error (the host read-through has no bound of its own). */
export const REMOTE_BLOCKER_MAX_BYTES = 1024 * 1024;
/** At most this many items are read per pass; the ones read longest ago (or never) go first. */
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
}

export type RemoteBlockerRead =
  | { kind: "found"; item: RemoteBlockerItem }
  /** The host answered that it has no item with this full id. */
  | { kind: "missing"; detail: string }
  /** No answer about the item: the host couldn't be reached, refused this daemon, or answered something else. */
  | { kind: "unknown"; failureClass: "unreachable" | "auth-failed" | "remote-error"; detail: string }
  /** The reference can't be read from here at all: an unknown host, one with no address, or this daemon itself. */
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

/** One read of `ref`'s item from its host. Never throws. */
export async function readRemoteBlocker(deps: RemoteHostReads, ref: { hostId: string; qitemId: string },
  opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<RemoteBlockerRead> {
  const target = resolveRemoteBlockerHost(deps, ref);
  if (!target.ok) return { kind: "refused", code: target.code, message: target.message };
  const res = await remoteJsonRequest(target.host, `/api/queue/${encodeURIComponent(ref.qitemId)}`, {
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
  // The queue read also answers a hub alias with the local item it names: that's another item, not this full id.
  if (payload.qitemId !== ref.qitemId || payload.hubQitemId !== undefined) {
    return { kind: "missing", detail: `host '${ref.hostId}' has no item ${ref.qitemId}; it answered with ${String(payload.qitemId)}` };
  }
  // A missing face, or one that says the lookup failed, is no answer about the successor: never read as "none".
  const faceKnown = Array.isArray(payload.successors)
    && !(typeof payload.successorNote === "string" && payload.successorNote.startsWith(SUCCESSOR_LOOKUP_FAILED));
  const successors = !faceKnown ? null : (payload.successors as Array<Record<string, unknown> | null>)
    .filter((s): s is Record<string, unknown> => !!s && s.via === "handedOffFrom" && typeof s.qitemId === "string"
      && typeof s.destinationSession === "string" && typeof s.state === "string")
    .map((s) => ({ qitemId: s.qitemId as string, destinationSession: s.destinationSession as string, state: s.state as string }));
  return { kind: "found", item: { qitemId: ref.qitemId, state: payload.state, destinationSession: text(payload.destinationSession) ?? "",
    handedOffTo: text(payload.handedOffTo), closureReason: text(payload.closureReason), closureTarget: text(payload.closureTarget), successors } };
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

/** A handoff of the item to another host: its successor there, named by the item's closure target (`<id>@<host>`), as
 *  this host's own id (`localId`), as a reference to a registered host (`ref`), or null when that host isn't one. */
function onwardSuccessor(deps: RemoteHostReads, item: RemoteBlockerItem): { localId: string } | { ref: string } | null {
  if (item.state !== "handed-off" || !item.successors || item.successors.length > 0) return null;
  const match = /^(qitem-[^@\s]+)@([^@\s]+)$/.exec(item.closureTarget ?? "");
  if (!match) return null;
  const [, qitemId, hostId] = match as unknown as [string, string, string];
  if (resolvesToLocalHost(hostId, selfHostIdOf(deps))) return { localId: qitemId };
  const target = resolveRemoteBlockerHost(deps, { hostId, qitemId });
  return target.ok ? { ref: hostBlockerRef(target.host.id, qitemId) } : null;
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
  for (const row of rows) if (parseHostBlockerRef(row.blocked_on)) waiting.set(row.blocked_on, [...(waiting.get(row.blocked_on) ?? []), row.qitem_id]);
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
  let reads = 0;
  try {
    for (const ref of refs) {
      if (reads >= maxReads || controller.signal.aborted) break;
      const parsed = parseHostBlockerRef(ref)!;
      const held = backoff.get(parsed.hostId);
      if (stopped.has(parsed.hostId) || (held && held.dueAt > now())) continue;
      reads++;
      // The park each row is in as the read goes out: an answer ends that park only, never a later one on the same ref.
      const parks = waiting.get(ref)!.map((qitemId) => ({ qitemId, parkTransitionId: repo.newestTransitionId(qitemId) }));
      const answered = await Promise.race([readRemoteBlocker(deps, parsed, { signal: controller.signal }), deadline]);
      // A handoff whose successors that host didn't give decides nothing: the wait keeps going, the item's state unknown.
      const read: RemoteBlockerRead = !answered
        ? { kind: "unknown", failureClass: "unreachable", detail: "the check's deadline passed before the host answered" }
        : answered.kind === "found" && answered.item.state === "handed-off" && !answered.item.successors
          ? { kind: "unknown", failureClass: "remote-error", detail: `host '${parsed.hostId}' didn't say which row its handoff of ${parsed.qitemId} made` }
          : answered;
      const at = now();
      if (read.kind === "unknown" && read.failureClass === "unreachable") {
        const failures = (held?.failures ?? 0) + 1;
        const seconds = Math.min(interval * 2 ** failures, REMOTE_BLOCKER_MAX_BACKOFF_SECONDS) * (0.8 + 0.4 * random());
        backoff.set(parsed.hostId, { failures, dueAt: at + seconds * 1000 });
        stopped.add(parsed.hostId);
      } else if (read.kind !== "refused") backoff.delete(parsed.hostId);
      seen.set(ref, remoteBlockerObservation(seen.get(ref), read, at, new Date(backoff.get(parsed.hostId)?.dueAt ?? at + interval * 1000).toISOString()));
      if (read.kind === "found" && !isBlockerLive(read.item.state)) {
        const onward = onwardSuccessor(deps, read.item);
        for (const { qitemId, parkTransitionId } of parks) {
          try {
            repo.applyRemoteBlockerOutcome({ qitemId, expectBlockedOn: ref, parkTransitionId, remote: read.item, onward });
          } catch (err) {
            console.error(`[remote-blocker] ${qitemId} waiting on ${ref}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      if (!answered) break;
    }
  } finally {
    clearTimeout(timer);
  }
}
