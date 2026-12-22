import type Database from "better-sqlite3";
import { shellQuote } from "../adapters/shell-quote.js";

/**
 * A create pushed from this host to another host's daemon. The receiving host keeps the row and matches a same-id retry
 * from this sender there, but nothing on this side records the push. So a retry of the same id that the routing later
 * sends through the network instead (the host's entry removed, or the location now unknown here) would reach the hub,
 * which holds a request under an id of its own that the host can't match: a second delivery. This note is what that
 * retry meets. It's written before the push is sent and kept with the push's outcome.
 */
export interface HostForward {
  /** The id the push went under, without surrounding spaces, as a network request records an id. */
  qitemId: string;
  /** The location it was pushed to. */
  host: string;
  sentAt: string;
  /** When a host answered with its row; null while whether it arrived isn't known. */
  deliveredAt: string | null;
}

/** What a push's answer says happened there: the host answered with its row; it may have made it; it made nothing. */
export type HostForwardOutcome = "delivered" | "unknown" | "refused";

/** The note made for one push, which its outcome settles. */
export interface HostForwardNote {
  qitemId: string;
  host: string;
  /** Whether this push made the note, rather than finding one an earlier push of the id made. */
  created: boolean;
}

type Row = { qitem_id: string; host: string; sent_at: string; delivered_at: string | null };

/** A database without the table (an older fixture) notes no push and finds none. */
function withTable<T>(fallback: T, run: () => T): T {
  try {
    return run();
  } catch (err) {
    if (err instanceof Error && /no such table: queue_host_forwards/.test(err.message)) return fallback;
    throw err;
  }
}

/** The id a push is noted and found under: a network request records its id without surrounding spaces, so this does
 *  too. Only a string id with something in it is noted; any other value meets the receiving host's own id check. */
function noteKey(qitemId: unknown): string | null {
  return typeof qitemId === "string" && qitemId.trim() ? qitemId.trim() : null;
}

/** The push noted here for an id, given with or without surrounding spaces, or null. */
export function hostForwardOf(db: Database.Database, qitemId: unknown): HostForward | null {
  const key = noteKey(qitemId);
  if (!key) return null;
  const row = withTable<Row | undefined>(undefined, () =>
    db.prepare(`SELECT qitem_id, host, sent_at, delivered_at FROM queue_host_forwards WHERE qitem_id = ?`).get(key) as Row | undefined);
  return row ? { qitemId: row.qitem_id, host: row.host, sentAt: row.sent_at, deliveredAt: row.delivered_at } : null;
}

/** Notes a push before it's sent, so a network retry that starts while the push is out meets it too. A note an earlier
 *  push of the id made is kept as it is. Null when nothing could be noted: no usable id, or no table. */
export function noteHostForward(db: Database.Database, qitemId: unknown, host: string, now: Date = new Date()): HostForwardNote | null {
  const key = noteKey(qitemId);
  if (!key) return null;
  return withTable<HostForwardNote | null>(null, () => {
    const made = db.prepare(`INSERT INTO queue_host_forwards (qitem_id, host, sent_at) VALUES (?, ?, ?) ON CONFLICT(qitem_id) DO NOTHING`)
      .run(key, host, now.toISOString()).changes === 1;
    return { qitemId: key, host, created: made };
  });
}

/**
 * Keeps a push's outcome with its note. `delivered`: a host answered with its row, which the note keeps, naming the first
 * host that did. `unknown`: the note stays, made again if it's gone. `refused`: nothing was made there, so a note this push
 * made is removed and the id can go another way, unless a host has answered with its row meanwhile; a note an earlier push
 * made is left as it was, since that push may have arrived.
 */
export function settleHostForward(db: Database.Database, note: HostForwardNote, outcome: HostForwardOutcome, now: Date = new Date()): void {
  const at = now.toISOString();
  withTable<void>(undefined, () => {
    if (outcome === "delivered") {
      db.prepare(`INSERT INTO queue_host_forwards (qitem_id, host, sent_at, delivered_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(qitem_id) DO UPDATE SET host = excluded.host, delivered_at = excluded.delivered_at WHERE queue_host_forwards.delivered_at IS NULL`)
        .run(note.qitemId, note.host, at, at);
    } else if (outcome === "unknown") {
      db.prepare(`INSERT INTO queue_host_forwards (qitem_id, host, sent_at) VALUES (?, ?, ?) ON CONFLICT(qitem_id) DO NOTHING`)
        .run(note.qitemId, note.host, at);
    } else if (note.created) {
      db.prepare(`DELETE FROM queue_host_forwards WHERE qitem_id = ? AND delivered_at IS NULL`).run(note.qitemId);
    }
  });
}

/** A word for a command line: as it is when the shell reads it so, else quoted. */
const arg = (value: string): string => (/^[\w.:@+-]+$/.test(value) ? value : shellQuote(value));

/** Why a create under a pushed id isn't also sent through the network, and what to do instead. Nothing is sent. */
export function hostForwardRefusal(forward: HostForward): string {
  const id = arg(forward.qitemId);
  const host = arg(forward.host);
  if (forward.deliveredAt) {
    return `qitem ${forward.qitemId} was already sent from here to host '${forward.host}', which answered with its row, so it isn't also sent `
      + `through the network. Nothing was sent. Read it there with rig queue show ${id} --host ${host}. For new work, use a new id.`;
  }
  return `qitem ${forward.qitemId} was sent from here to host '${forward.host}', and whether it arrived there isn't known, so it isn't also sent `
    + `through the network. Nothing was sent. Check it there with rig queue show ${id} --host ${host}, or send it to that host again `
    + `with the same id (--host ${host} --id ${id}); either needs that host registered here. Use a new id only once you know it didn't arrive.`;
}
