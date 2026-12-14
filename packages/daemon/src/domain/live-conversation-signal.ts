import type Database from "better-sqlite3";
import type { EventBus } from "./event-bus.js";

/** How long, and at most how many per seat, the reader keeps the written-send times it hears on the bus. The delay looks
 *  5 minutes back. Delivery evidence is pruned by retention, so it's heard as it's emitted and kept here, never selected
 *  back out of the table: a daemon restart forgets the sends before it. A seat with nothing heard in the last 15 minutes
 *  of the daemon's clock is dropped, so seats that come and go leave nothing behind. A time ahead of the daemon's clock is
 *  kept as the daemon's now. */
const KEPT_MS = 15 * 60_000;
const KEPT_PER_SEAT = 256;

const parseIso = (value: unknown): number => typeof value === "string" ? Date.parse(value) : Number.NaN;

/** #4839: a message from a person or the operator agent that reached the seat's current occupant, and how it is known:
 *  `outbox_delivery` is a delivered outbox row bound to that occupant (its `guard_binding`), `written_send` a send whose
 *  delivery evidence names that occupant and admits the row. */
export interface ConversationActivity { at: number; sender: string; route: "outbox_delivery" | "written_send" }

/** #4839: the latest message from a person or the operator agent that reached the seat's current occupant at or after
 *  `sinceMs`, or null. Only attributed messages count, each by the sender OpenRig recorded on its outbox row:
 *  - a delivered outbox row whose seat binding (`guard_binding`) names the occupant: rows the seat's delivery guard or hook
 *    bridge took, such as a queue row's wake or a gateway answer's wake;
 *  - a send OpenRig wrote into the seat's input whose `transport.delivery_evidence` names the occupant and admits the row
 *    (a send that owns its outbox row before writing: a wake, a guarded send or a conditional send), and which ended
 *    delivered or `indeterminate`: most written sends end `indeterminate`, with no `delivered_at`, when the terminal's
 *    rendering isn't confirmed. A member a combined wake dropped before writing goes back to its earlier state, so it
 *    doesn't count from that send.
 *  Nothing else is recognized, so it doesn't delay anything: text typed into the seat's terminal (a prompt's origin isn't
 *  reported); a plain `rig send` or broadcast to a seat with no delivery guard or hook bridge, whose outbox row is
 *  recorded after the send with no occupant and which its delivery evidence doesn't admit; any other row or send with no
 *  recorded occupant, or one for an earlier occupant at the same address; a send with no derived sender; and messages
 *  from other agents or OpenRig itself. A seat is read under each of its current addresses (`addresses`), its logical
 *  address and its physical session name, and so is the operator agent. */
export function createLastConversationMessageAt(
  db: Database.Database,
  eventBus: Pick<EventBus, "subscribe">,
  opts: {
    isPerson: (address: string) => boolean; operatorSession: () => string | null; now?: () => number;
    addresses?: (sessionName: string) => string[];
  },
): ((sessionName: string, sinceMs: number, occupantGeneration: string | null) => ConversationActivity | null) & { seatsKept(): number } {
  const now = opts.now ?? Date.now;
  const recent = db.prepare(`SELECT sender_session AS sender, MAX(delivered_at) AS at FROM outbox_entries
    WHERE destination_session = ? AND delivered_at IS NOT NULL AND delivered_at >= ?
      AND json_valid(guard_binding) AND json_extract(guard_binding, '$.occupant') = ? GROUP BY sender_session`);
  // By id alone: the evidence is filed under the name the send reported, which can be the seat's physical session name.
  const senderOf = db.prepare(`SELECT sender_session AS sender FROM outbox_entries
    WHERE outbox_id = ? AND delivery_state IN ('delivered', 'indeterminate')`);
  type Heard = { at: number; outboxIds: string[]; occupantGeneration: string | null };
  const written = new Map<string, Heard[]>();
  eventBus.subscribe((event) => {
    if (event.type !== "transport.delivery_evidence") return;
    const reported = parseIso(event.writtenAt);
    if (!Number.isFinite(reported)) return;
    const current = now();
    for (const [seat, heard] of written) if (Math.max(...heard.map((h) => h.at)) < current - KEPT_MS) written.delete(seat);
    const heard = (written.get(event.sessionName) ?? []).filter((h) => h.at >= current - KEPT_MS);
    heard.push({ at: Math.min(reported, current), occupantGeneration: typeof event.occupantGeneration === "string" ? event.occupantGeneration : null,
      outboxIds: typeof event.admitted === "object" && event.admitted !== null && Array.isArray(event.admitted.outboxIds) ? event.admitted.outboxIds : [] });
    written.set(event.sessionName, heard.slice(-KEPT_PER_SEAT));
  });
  const namesOf = (address: string): string[] => {
    try { return opts.addresses ? [...new Set([address, ...opts.addresses(address)])] : [address]; } catch { return [address]; }
  };
  const read = (sessionName: string, sinceMs: number, occupantGeneration: string | null): ConversationActivity | null => {
    // Evidence with no occupant, or another occupant's, is never this session's.
    if (!occupantGeneration) return null;
    const operator = opts.operatorSession();
    const operators = new Set(operator ? namesOf(operator) : []);
    const upper = now();
    const names = namesOf(sessionName);
    // One registry read per sender per call; a sender the check can't read doesn't count, and the others still do.
    const counted = new Map<string, boolean>();
    const counts = (sender: string): boolean => {
      let yes = counted.get(sender);
      if (yes === undefined) {
        try { yes = operators.has(sender) || opts.isPerson(sender); } catch { yes = false; }
        counted.set(sender, yes);
      }
      return yes;
    };
    // Set inside note(): typed by assertion so the checks below aren't narrowed to its initial null.
    let latest = null as ConversationActivity | null;
    const note = (reported: number, sender: string, route: ConversationActivity["route"]) => {
      const at = Math.min(reported, upper);
      if (Number.isFinite(at) && at >= sinceMs && (latest === null || at > latest.at)) latest = { at, sender, route };
    };
    for (const name of names) {
      for (const row of recent.all(name, new Date(sinceMs).toISOString(), occupantGeneration) as Array<{ sender: string; at: string }>) {
        if (counts(row.sender)) note(Date.parse(row.at), row.sender, "outbox_delivery");
      }
    }
    // Newest first: a send no newer than what already counted needs no lookup.
    const sends = names.flatMap((name) => written.get(name) ?? []).filter((send) => send.occupantGeneration === occupantGeneration);
    for (const send of sends.sort((a, b) => b.at - a.at)) {
      if (send.at < sinceMs || (latest !== null && send.at <= latest.at)) break;
      for (const id of send.outboxIds) {
        const row = senderOf.get(id) as { sender: string } | undefined;
        if (row && counts(row.sender)) { note(send.at, row.sender, "written_send"); break; }
      }
    }
    return latest;
  };
  return Object.assign(read, { seatsKept: () => written.size });
}
