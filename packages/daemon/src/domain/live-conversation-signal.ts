import type Database from "better-sqlite3";
import type { EventBus } from "./event-bus.js";

/** #4839: how close an OpenRig delivery to a seat must be to a prompt the seat's prompt hook reported for the prompt to
 *  be that delivery rather than someone typing. A delivered message reaches the hook within about a second. */
export const TYPED_PROMPT_DELIVERY_WINDOW_MS = 10_000;

/** How long, and at most how many per seat, the reader keeps the prompt and written-send times it hears on the bus. The
 *  delay looks 5 minutes back. Both event types are pruned by retention, so they're heard as they're emitted and kept
 *  here, never selected back out of the table: a daemon restart forgets the ones before it. A seat with nothing heard in
 *  the last 15 minutes of the daemon's clock is dropped, so seats that come and go leave nothing behind. A time ahead of
 *  the daemon's clock (a hook's own `observedAt`) is kept as the daemon's now. */
const KEPT_MS = 15 * 60_000;
const KEPT_PER_SEAT = 256;

const parseIso = (value: unknown): number => typeof value === "string" ? Date.parse(value) : Number.NaN;
/** An event's `createdAt` is SQLite's `datetime('now')`: UTC to the second, without a zone. */
const parseRecorded = (value: unknown): number => typeof value === "string" ? Date.parse(`${value.replace(" ", "T")}Z`) : Number.NaN;

/** #4839: when a person or the operator agent last reached a seat, at or after `sinceMs`. Two signals count:
 *  - an outbox row from a person or the operator agent that reached the seat: an attributed `rig send`, a queue row's
 *    wake (its sender is the row's source) and a gateway answer's wake. It reached the seat when it was delivered (its
 *    `delivered_at`), or when a send wrote its text into the seat's input (the send's `transport.delivery_evidence`
 *    admits the row and has a `writtenAt`) and the row ended delivered or `indeterminate`: most written sends end
 *    `indeterminate`, with no `delivered_at`, when the terminal's rendering isn't confirmed. A member a combined wake
 *    dropped before writing goes back to its earlier state, so it doesn't count from that send;
 *  - a prompt the seat's own prompt hook reported (`transport.prompt_observation`) with no OpenRig delivery to that seat
 *    (a delivered outbox row or a written send's `transport.delivery_evidence`) within `TYPED_PROMPT_DELIVERY_WINDOW_MS`
 *    of it: someone typed it into the seat's terminal.
 *  A send with no derived sender and messages from other agents or from OpenRig itself don't count. A seat is read under
 *  each of its current addresses (`addresses`): its logical address and its physical session name. */
export function createLastConversationMessageAt(
  db: Database.Database,
  eventBus: Pick<EventBus, "subscribe">,
  opts: {
    isPerson: (address: string) => boolean; operatorSession: () => string | null; now?: () => number;
    addresses?: (sessionName: string) => string[];
  },
): ((sessionName: string, sinceMs: number) => number | null) & { seatsKept(): number } {
  const now = opts.now ?? Date.now;
  const recent = db.prepare(`SELECT sender_session AS sender, MAX(delivered_at) AS at FROM outbox_entries
    WHERE destination_session = ? AND delivered_at IS NOT NULL AND delivered_at >= ? GROUP BY sender_session`);
  const delivered = db.prepare(`SELECT delivered_at AS at FROM outbox_entries
    WHERE destination_session = ? AND delivered_at IS NOT NULL AND delivered_at >= ?`);
  // By id alone: the evidence is filed under the name the send reported, which can be the seat's physical session name.
  const senderOf = db.prepare(`SELECT sender_session AS sender FROM outbox_entries
    WHERE outbox_id = ? AND delivery_state IN ('delivered', 'indeterminate')`);
  type Heard = { at: number; outboxIds: string[] };
  const prompts = new Map<string, Heard[]>();
  const written = new Map<string, Heard[]>();
  const sweep = (bySeat: Map<string, Heard[]>, from: number) => {
    for (const [seat, heard] of bySeat) if (Math.max(...heard.map((h) => h.at)) < from) bySeat.delete(seat);
  };
  const keep = (bySeat: Map<string, Heard[]>, sessionName: string, reported: number, outboxIds: string[] = []) => {
    if (!Number.isFinite(reported)) return;
    const current = now();
    const at = Math.min(reported, current);
    sweep(prompts, current - KEPT_MS);
    sweep(written, current - KEPT_MS);
    const heard = (bySeat.get(sessionName) ?? []).filter((h) => h.at >= current - KEPT_MS);
    heard.push({ at, outboxIds });
    bySeat.set(sessionName, heard.slice(-KEPT_PER_SEAT));
  };
  eventBus.subscribe((event) => {
    if (event.type === "transport.prompt_observation") {
      keep(prompts, event.sessionName, event.observedAt ? parseIso(event.observedAt) : parseRecorded(event.createdAt));
    } else if (event.type === "transport.delivery_evidence") {
      keep(written, event.sessionName, parseIso(event.writtenAt),
        typeof event.admitted === "object" && event.admitted !== null && Array.isArray(event.admitted.outboxIds) ? event.admitted.outboxIds : []);
    }
  });
  const read = (sessionName: string, sinceMs: number): number | null => {
    const operator = opts.operatorSession();
    const upper = now();
    let names = [sessionName];
    try { if (opts.addresses) names = [...new Set([sessionName, ...opts.addresses(sessionName)])]; } catch { /* the name asked */ }
    const heard = (bySeat: Map<string, Heard[]>) => names.flatMap((name) => bySeat.get(name) ?? []);
    // One registry read per sender per call; a sender the check can't read doesn't count, and the others still do.
    const counted = new Map<string, boolean>();
    const counts = (sender: string): boolean => {
      let yes = counted.get(sender);
      if (yes === undefined) {
        try { yes = sender === operator || opts.isPerson(sender); } catch { yes = false; }
        counted.set(sender, yes);
      }
      return yes;
    };
    let latest: number | null = null;
    const note = (reported: number) => {
      const at = Math.min(reported, upper);
      if (Number.isFinite(at) && at >= sinceMs && (latest === null || at > latest)) latest = at;
    };
    for (const name of names) {
      for (const row of recent.all(name, new Date(sinceMs).toISOString()) as Array<{ sender: string; at: string }>) {
        if (counts(row.sender)) note(Date.parse(row.at));
      }
    }
    // Newest first: a send no newer than what already counted needs no lookup.
    for (const send of heard(written).sort((a, b) => b.at - a.at)) {
      if (send.at < sinceMs || (latest !== null && send.at <= latest)) break;
      for (const id of send.outboxIds) {
        const row = senderOf.get(id) as { sender: string } | undefined;
        if (row && counts(row.sender)) { note(send.at); break; }
      }
    }
    const typed = heard(prompts).map((prompt) => prompt.at).filter((at) => at >= sinceMs);
    if (typed.length > 0) {
      const from = sinceMs - TYPED_PROMPT_DELIVERY_WINDOW_MS;
      const deliveries = [
        ...names.flatMap((name) => delivered.all(name, new Date(from).toISOString()) as Array<{ at: unknown }>).map((row) => parseIso(row.at)),
        ...heard(written).map((send) => send.at),
      ].filter(Number.isFinite);
      for (const at of typed) {
        if (!deliveries.some((d) => Math.abs(d - at) <= TYPED_PROMPT_DELIVERY_WINDOW_MS)) note(at);
      }
    }
    return latest;
  };
  return Object.assign(read, { seatsKept: () => new Set([...prompts.keys(), ...written.keys()]).size });
}
