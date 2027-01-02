// The durable records the idle lead notice reads (policies/idle-lead-notice.ts): which running seats a job covers, when a
// seat's work or recorded activity last changed, when it was last noticed, and which of its rows are only information.
// Read from the database, so a daemon restart reads the same answers.
import type Database from "better-sqlite3";
import { isRosterReadyNotice } from "./roster-ready-notice.js";
import { isNetworkInstructionsNotice } from "./network/network-instructions-notice.js";
import { PARKED_UNCLAIMED_TAG } from "./parked-owner-escalation.js";
import { IDLE_LEAD_NOTICE_ID_PREFIX, IDLE_LEAD_NOTICE_POLICY_NAME, IDLE_LEAD_NOTICE_TAG, IDLE_SEAT_TAG_PREFIX, idleLeadNoticeText,
  type IdleLeadNoticeDeps, type IdleLeadSeat } from "./policies/idle-lead-notice.js";
import { diagnoseSeatParked, type ParkedQueryDeps } from "./parked-query.js";
import { resolveEscalationOwner } from "./escalation-owner.js";
import { escalationTargetHost } from "./escalation-target-ref.js";
import { resolvesToLocalHost } from "./hosts/fanout-contract.js";
import { OPENRIG_SENDER } from "../lib/pane-envelope.js";
import type { QueueRepository } from "./queue-repository.js";

/** A job's per-rig target: `idle-lead-notice@<rig>` covers every running seat of the rig. Any other target is one seat. */
export function idleLeadRigAnchor(rigName: string): string {
  return `${IDLE_LEAD_NOTICE_POLICY_NAME}@${rigName}`;
}

/** The running seats a job covers, each by its node and current session. A seat that isn't running (stopped, standby) isn't
 *  listed: it isn't idle. */
export function idleLeadSeatsOf(db: Database.Database, target: string): IdleLeadSeat[] {
  const rig = target.startsWith(`${IDLE_LEAD_NOTICE_POLICY_NAME}@`) ? target.slice(IDLE_LEAD_NOTICE_POLICY_NAME.length + 1) : null;
  const rows = db.prepare(`SELECT n.id AS node_id, s.session_name AS session_name FROM nodes n
      JOIN rigs r ON r.id = n.rig_id
      JOIN sessions s ON s.node_id = n.id AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
     WHERE s.status = 'running' AND s.session_name IS NOT NULL AND ${rig !== null ? "r.name = ?" : "s.session_name = ?"}`)
    .all(rig ?? target) as Array<{ node_id: string; session_name: string }>;
  return rows.map((row) => ({ seatNodeId: row.node_id, sessionName: row.session_name }));
}

/** The sender's id of a row this host pulled from another, from the pull's receipt; null for a row that wasn't pulled. */
function pulledRemoteId(db: Database.Database, localQitemId: string): string | null {
  const receipt = db.prepare("SELECT remote_qitem_id FROM queue_pull_receipts WHERE local_qitem_id = ? LIMIT 1").get(localQitemId) as
    | { remote_qitem_id: string } | undefined;
  return receipt?.remote_qitem_id ?? null;
}

/** A row that informs its seat and isn't work: OpenRig's roster-ready and network-instruction notices, a parked-owner
 *  escalation, or an idle lead notice (pushed here under its own id, or pulled here under a new one). Each is read by its id
 *  as well as its sender or tag, which any row can carry alone. */
export function isIdleLeadInformational(db: Database.Database, qitemId: string): boolean {
  const row = db.prepare("SELECT qitem_id, source_session, tags FROM queue_items WHERE qitem_id = ?").get(qitemId) as
    | { qitem_id: string; source_session: string; tags: string | null } | undefined;
  if (!row) return false;
  if (isRosterReadyNotice(row) || isNetworkInstructionsNotice(row)) return true;
  let tags: unknown = null;
  try { tags = row.tags ? JSON.parse(row.tags) : null; } catch { tags = null; }
  const tagged = (tag: string) => Array.isArray(tags) && tags.includes(tag);
  // A notice pulled from another host gets a new id here; the pull's receipt records the sender's id against it, so that id
  // is read in its place. Only the receipt: a row's tags (a pull-remote-id: one included) can be copied by any create.
  // The receipt is read only for a row tagged as a notice, so other rows cost no extra read.
  const idleNoticeId = tagged(IDLE_LEAD_NOTICE_TAG) && (row.qitem_id.startsWith(IDLE_LEAD_NOTICE_ID_PREFIX)
    || pulledRemoteId(db, row.qitem_id)?.startsWith(IDLE_LEAD_NOTICE_ID_PREFIX) === true);
  return (row.qitem_id.startsWith("qitem-parked-unclaimed-") && tagged(PARKED_UNCLAIMED_TAG))
    || idleNoticeId;
}

/** The latest transition on any row addressed to the seat (under any of its addresses) that isn't only information: when its
 *  work last changed (created, claimed, parked, handed on, finished). With `after` (an ISO time, as transitions record theirs),
 *  only transitions later than it are read, through the transitions' time index. */
export function idleLeadLastWorkChangeAt(db: Database.Database, addresses: readonly string[], after: string | null = null): string | null {
  if (!addresses.length) return null;
  const own = seatWorkChangeAt(db, addresses, after);
  // Only a reroute later than the seat's own last change (or the bound) can change the answer, so the reroute read stops there.
  const moved = reroutedAwayAt(db, addresses, laterOf(after, own));
  return laterOf(own, moved);
}

const laterOf = (a: string | null, b: string | null): string | null => a === null ? b : b === null ? a : Date.parse(b) > Date.parse(a) ? b : a;

const FALLBACK_ACTOR = "system:queue-fallback";
const FALLBACK_NOTE = "fallback-routed: ";
const FALLBACK_ORIGIN = /^fallback-routed: (\S+) → /;

/** When a fallback reroute last moved one of the seat's rows to another seat (#5842), later than `after`: the reroute rewrites
 *  the row's destination in place, so the row's own reads no longer find it under this seat, but the move was a change to
 *  this seat's work. Read from the reroute's own transition (the queue's fallback actor, its note's `<from> → <to>`), newest
 *  first by its time, through the fallback reroutes' own time index (migration 242): its cost follows the reroutes since
 *  `after`, with no sort, in time order whatever order their ids were appended in. A note whose origin can't be read
 *  counts as work for the seat. The actor is a literal so the partial index applies, and the index is named (INDEXED BY) so
 *  the planner can't fall back to the actor index and a sort. */
function reroutedAwayAt(db: Database.Database, addresses: readonly string[], after: string | null): string | null {
  const moves = db.prepare(`SELECT qitem_id, ts, transition_note FROM queue_transitions INDEXED BY idx_queue_transitions_fallback_reroute_ts
     WHERE actor_session = '${FALLBACK_ACTOR}' AND substr(transition_note, 1, ?) = ?${after ? " AND ts > ?" : ""}
     ORDER BY ts DESC, transition_id DESC`)
    .iterate(FALLBACK_NOTE.length, FALLBACK_NOTE, ...(after ? [after] : [])) as IterableIterator<{ qitem_id: string; ts: string; transition_note: string }>;
  for (const move of moves) {
    const origin = FALLBACK_ORIGIN.exec(move.transition_note)?.[1];
    if (origin !== undefined && !addresses.includes(origin)) continue;
    if (!isIdleLeadInformational(db, move.qitem_id)) return move.ts;
  }
  return null;
}

/** The latest change on a row addressed to the seat now (see idleLeadLastWorkChangeAt). */
function seatWorkChangeAt(db: Database.Database, addresses: readonly string[], after: string | null): string | null {
  const seat = `q.destination_session IN (${addresses.map(() => "?").join(",")})`;
  if (after) {
    // Bounded, the read walks the transitions since the bound newest first, through their (ts, transition_id, qitem_id) index
    // (CROSS JOIN keeps transitions first), and stops at the first on a row that isn't only information: its cost follows the
    // activity since the bound, not the seat's whole history.
    const since = db.prepare(`SELECT t.qitem_id AS qitem_id, t.ts AS ts FROM queue_transitions t
       CROSS JOIN queue_items q ON q.qitem_id = t.qitem_id
       WHERE t.ts > ? AND ${seat} ORDER BY t.ts DESC`).iterate(after, ...addresses) as IterableIterator<{ qitem_id: string; ts: string }>;
    for (const row of since) if (!isIdleLeadInformational(db, row.qitem_id)) return row.ts;
    return null;
  }
  // Read newest first until a row that isn't only information: any number of newer notices can't hide the latest work.
  const rows = db.prepare(`SELECT q.qitem_id AS qitem_id, MAX(t.ts) AS ts FROM queue_items q JOIN queue_transitions t ON t.qitem_id = q.qitem_id
     WHERE ${seat} GROUP BY q.qitem_id ORDER BY ts DESC`).iterate(...addresses) as IterableIterator<{ qitem_id: string; ts: string }>;
  for (const row of rows) if (!isIdleLeadInformational(db, row.qitem_id)) return row.ts;
  return null;
}

/** When the seat was last recorded doing anything other than idling (a durable `agent.activity` event), as ISO time.
 *  The event's time is SQLite's whole second, read as that second's end: a change in the same second as a notice (whose
 *  time has milliseconds) then counts as after it, so a real episode boundary is never lost to the rounding. */
export function idleLeadLastActiveAt(db: Database.Database, seatNodeId: string): string | null {
  const row = db.prepare(`SELECT created_at FROM events WHERE node_id = ? AND type = 'agent.activity'
      AND json_valid(payload) AND COALESCE(json_extract(payload, '$.activity.state'), '') NOT IN ('idle', '')
     ORDER BY seq DESC LIMIT 1`).get(seatNodeId) as { created_at: string } | undefined;
  return row ? endOfSecond(sqliteTimeToIso(row.created_at)) : null;
}

/** A whole-second ISO time (no fraction) as the last millisecond of that second; a time with a fraction passes through. */
function endOfSecond(iso: string): string {
  return /T\d{2}:\d{2}:\d{2}Z$/.test(iso) ? iso.replace(/Z$/, ".999Z") : iso;
}

/** When an idle lead notice about this seat was last sent, from the notice jobs' own history (the lead may be on another
 *  host, where its row lives). */
export function idleLeadLastNoticeAt(db: Database.Database, seat: string): string | null {
  const row = db.prepare(`SELECT MAX(h.evaluated_at) AS at FROM watchdog_history h JOIN watchdog_jobs j ON j.job_id = h.job_id
     WHERE j.policy = ? AND h.skip_reason IN ('idle_lead_noticed', 'idle_lead_notice_failed') AND json_valid(h.evaluation_notes)
       AND EXISTS (SELECT 1 FROM json_each(h.evaluation_notes, '$.noticed') n WHERE json_extract(n.value, '$.seat') = ?)`)
    .get(IDLE_LEAD_NOTICE_POLICY_NAME, seat) as { at: string | null } | undefined;
  return row?.at ?? null;
}

/** SQLite's `datetime('now')` text (UTC, no zone) as ISO time; an ISO value passes through. */
function sqliteTimeToIso(value: string): string {
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? `${value.replace(" ", "T")}Z` : value;
}

/** The idle lead notice's dependencies, from this daemon's records. `diagnosis` is the seat diagnosis's own inputs (the
 *  parked-owner consumer's), and `createOnHost` is this daemon's queue create with a host named, as
 *  `rig queue create --host` sends it (pushed, or staged for a host that pulls): the route's HTTP status and JSON body. */
export function idleLeadNoticeDeps(db: Database.Database, queue: QueueRepository, wiring: {
  diagnosis: ParkedQueryDeps;
  createOnHost: (body: Record<string, unknown>) => Promise<{ status: number; body: unknown }>;
  selfHostId: () => string | null;
  seatSignedOut?: (sessionName: string) => boolean;
  compactionPending?: (sessionName: string) => boolean;
}): IdleLeadNoticeDeps {
  return {
    seatsOf: (target) => idleLeadSeatsOf(db, target),
    hostId: wiring.selfHostId,
    ...(wiring.seatSignedOut ? { seatSignedOut: wiring.seatSignedOut } : {}),
    ...(wiring.compactionPending ? { compactionPending: wiring.compactionPending } : {}),
    diagnoseSeat: (seat) => diagnoseSeatParked(wiring.diagnosis, seat),
    isInformational: (qitemId) => isIdleLeadInformational(db, qitemId),
    lastWorkChangeAt: (seat, after) => idleLeadLastWorkChangeAt(db, queue.sessionAddresses(seat.sessionName), after ?? null),
    lastActiveAt: (seat) => idleLeadLastActiveAt(db, seat.seatNodeId),
    lastNoticeAt: (seat) => idleLeadLastNoticeAt(db, seat.sessionName),
    // Its delegation parent, else its one escalates_to seat, which may be on another host: this notice can go there.
    leadOf: (seat) => {
      const owner = resolveEscalationOwner(db, seat.sessionName, (destination) => queue.acceptsDestination(destination), { allowRemote: true });
      return { owner: owner.owner, reason: owner.reason };
    },
    notify: async (notice) => {
      const tags = [IDLE_LEAD_NOTICE_TAG, `${IDLE_SEAT_TAG_PREFIX}${notice.seat}`];
      const host = escalationTargetHost(notice.lead);
      if (!host || resolvesToLocalHost(host)) {
        const lead = host ? notice.lead.split("@").slice(0, 2).join("@") : notice.lead;
        try {
          const item = await queue.create({ qitemId: notice.qitemId, sourceSession: OPENRIG_SENDER, destinationSession: lead,
            wakeTrigger: "openrig", tags, ...idleLeadNoticeText(notice) });
          return { ok: true, qitemId: item.qitemId };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
      // A lead on another host reads the seat by its host-qualified address.
      const self = wiring.selfHostId();
      const text = idleLeadNoticeText({ ...notice, seat: self ? `${notice.seat}@${self}` : notice.seat });
      const res = await wiring.createOnHost({ qitemId: notice.qitemId, hostId: host, destinationSession: notice.lead.split("@").slice(0, 2).join("@"),
        tags, ...text });
      const body = (res.body && typeof res.body === "object" ? res.body : {}) as Record<string, unknown>;
      if (res.status >= 200 && res.status < 300) return { ok: true, qitemId: typeof body.qitemId === "string" ? body.qitemId : notice.qitemId };
      const detail = [body.detail, body.message, body.error].find((v): v is string => typeof v === "string") ?? `HTTP ${res.status}`;
      return { ok: false, error: `couldn't be queued on ${host}: ${detail}` };
    },
  };
}
