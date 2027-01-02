import type Database from "better-sqlite3";
import { shellQuote } from "../adapters/shell-quote.js";

/**
 * A create pushed from this host to another host's daemon. The receiving host keeps the row and matches a same-id retry
 * from this sender there, but nothing on this side records the push. So a retry of the same id that the routing later
 * sends through the network instead (the host's entry removed, or the location now unknown here) would reach the hub,
 * which holds a request under an id of its own that the host can't match. This note is what that retry meets: a push
 * that host confirmed isn't sent again, and one whose outcome isn't known is, with an answer that says it may be a second
 * delivery. It's written before the push is sent, and every push of the id keeps its outcome with the host it went to, so a
 * host that refused its push is never the one named while a push to another host may have arrived.
 */
export interface HostForward {
  /** The id the push went under, without surrounding spaces, as a network request records an id. */
  qitemId: string;
  /** The first host that answered with its row; while none has, the first host a push still out or unknown went to. */
  host: string;
  /** The hosts an answer names, `host` first: the first confirming host alone once one answered with its row, and otherwise
   *  each host whose push is still out or had an unknown outcome. A host that refused every push of the id isn't listed. */
  hosts: string[];
  sentAt: string;
  /** Pushes of the id noted and not settled yet, to any host: still out, or cut off by a crash before their outcome was kept. */
  outstanding: number;
  /** Whether a push's outcome was unknown, to any host: it may have arrived. */
  unknownOutcome: boolean;
  /** When a host first answered with its row; null while none has. */
  deliveredAt: string | null;
  /** The id that host gave its row, which can differ from qitemId (a receiver already holding the id for other work gives
   *  the item another). */
  remoteQitemId: string | null;
}

/** What a push's answer says happened there: the host answered with its row; it may have made it; it made nothing. */
export type HostForwardOutcome = "delivered" | "unknown" | "refused";

/** One push's outcome as its note keeps it: a confirmation keeps the id the host gave its row. */
export type HostForwardSettlement = { outcome: "delivered"; remoteQitemId: string } | { outcome: Exclude<HostForwardOutcome, "delivered"> };

/** The note made for one push, which its outcome settles. */
export interface HostForwardNote {
  qitemId: string;
  host: string;
}

type Row = { qitem_id: string; host: string; sent_at: string; outstanding: number; unknown_outcome: number; delivered_at: string | null; remote_qitem_id: string | null };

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

/** The pushes noted here for an id, given with or without surrounding spaces, or null: each host's pushes are kept apart
 *  and read together, the first confirmation first, then the hosts in the order they were first pushed to. */
export function hostForwardOf(db: Database.Database, qitemId: unknown): HostForward | null {
  const key = noteKey(qitemId);
  if (!key) return null;
  const rows = withTable<Row[]>([], () =>
    db.prepare(`SELECT qitem_id, host, sent_at, outstanding, unknown_outcome, delivered_at, remote_qitem_id FROM queue_host_forwards WHERE qitem_id = ?
      ORDER BY delivered_at IS NULL, delivered_at, sent_at, rowid`).all(key) as Row[]);
  const first = rows[0];
  if (!first) return null;
  const confirmed = first.delivered_at !== null;
  return { qitemId: first.qitem_id, host: first.host, hosts: confirmed ? [first.host] : rows.map((row) => row.host),
    sentAt: rows.reduce((earliest, row) => (row.sent_at < earliest ? row.sent_at : earliest), first.sent_at),
    outstanding: rows.reduce((sum, row) => sum + row.outstanding, 0), unknownOutcome: rows.some((row) => row.unknown_outcome === 1),
    deliveredAt: first.delivered_at, remoteQitemId: first.remote_qitem_id };
}

/** Notes a push before it's sent, so a network retry that starts while the push is out meets it too: the id's note for
 *  that host is made, or an earlier one counts this push as out as well. Null when nothing could be noted: no usable id, or
 *  no table. */
export function noteHostForward(db: Database.Database, qitemId: unknown, host: string, now: Date = new Date()): HostForwardNote | null {
  const key = noteKey(qitemId);
  if (!key) return null;
  return withTable<HostForwardNote | null>(null, () => {
    db.prepare(`INSERT INTO queue_host_forwards (qitem_id, host, sent_at, outstanding) VALUES (?, ?, ?, 1)
      ON CONFLICT(qitem_id, host) DO UPDATE SET outstanding = outstanding + 1`).run(key, host, now.toISOString());
    return { qitemId: key, host };
  });
}

/**
 * Keeps one push's outcome with its id's note for the host it went to, and takes that push off that host's outstanding count.
 * - `delivered`: the host answered with its row. It keeps the first id it gave its row; a later confirmation from the same
 *   host doesn't replace it. The first host that confirmed stays the one named, as hostForwardOf reads them.
 * - `unknown`: it may have arrived, so the host's note keeps saying so (made again if it's gone).
 * - `refused`: nothing was made there. The host's note goes only when no other push of the id to that host is out, none had
 *   an unknown outcome and none was confirmed; a push of the id to another host keeps its own note either way.
 */
export function settleHostForward(db: Database.Database, note: HostForwardNote, settled: HostForwardSettlement, now: Date = new Date()): void {
  const at = now.toISOString();
  withTable<void>(undefined, () => {
    db.transaction(() => {
      if (settled.outcome === "delivered") {
        db.prepare(`INSERT INTO queue_host_forwards (qitem_id, host, sent_at, delivered_at, remote_qitem_id) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(qitem_id, host) DO UPDATE SET outstanding = MAX(outstanding - 1, 0),
            remote_qitem_id = CASE WHEN delivered_at IS NULL THEN excluded.remote_qitem_id ELSE remote_qitem_id END,
            delivered_at = COALESCE(delivered_at, excluded.delivered_at)`)
          .run(note.qitemId, note.host, at, at, settled.remoteQitemId);
      } else if (settled.outcome === "unknown") {
        db.prepare(`INSERT INTO queue_host_forwards (qitem_id, host, sent_at, unknown_outcome) VALUES (?, ?, ?, 1)
          ON CONFLICT(qitem_id, host) DO UPDATE SET outstanding = MAX(outstanding - 1, 0), unknown_outcome = 1`)
          .run(note.qitemId, note.host, at);
      } else {
        db.prepare(`UPDATE queue_host_forwards SET outstanding = MAX(outstanding - 1, 0) WHERE qitem_id = ? AND host = ?`).run(note.qitemId, note.host);
        db.prepare(`DELETE FROM queue_host_forwards WHERE qitem_id = ? AND host = ? AND outstanding = 0 AND unknown_outcome = 0 AND delivered_at IS NULL`)
          .run(note.qitemId, note.host);
      }
    })();
  });
}

/** Whether a host is registered here now; null when the registry can't be read. */
export type HostRegisteredHere = (host: string) => boolean | null;

/** A word for a command line: as it is when the shell reads it so, else quoted. */
const arg = (value: string): string => (/^[\w.:@+-]+$/.test(value) ? value : shellQuote(value));

/** The row a confirming host holds, and the words for it when its id isn't this one. */
const heldAs = (forward: HostForward): { id: string; words: string } => {
  const id = forward.remoteQitemId ?? forward.qitemId;
  return { id, words: id !== forward.qitemId ? ` (it holds it as ${id})` : "" };
};

/** How to read a row on the host a push went to: the command when that host is registered here (or the registry can't be
 *  read), and otherwise that it isn't, so the command works only once it's registered again. */
function readThere(host: string, id: string, registered: boolean | null): string {
  const command = `rig queue show ${arg(id)} --host ${arg(host)}`;
  return registered === false
    ? `Host '${host}' isn't registered here now, so it can't be read from here; ${command} reads it once that host is registered here again.`
    : `Read it there with ${command}.`;
}

/** Hosts named in a sentence: 'a', 'a' and 'b', or 'a', 'b' and 'c'. */
function listed(hosts: string[]): string {
  const quoted = hosts.map((host) => `'${host}'`);
  return quoted.length > 1 ? `${quoted.slice(0, -1).join(", ")} and ${quoted[quoted.length - 1]}` : quoted.join("");
}

/** Why a create under an id a host confirmed isn't also sent through the network, and where the work is. Nothing is sent. */
export function hostForwardRefusal(forward: HostForward, registered: HostRegisteredHere): string {
  const held = heldAs(forward);
  return `qitem ${forward.qitemId} was already sent from here to host '${forward.host}', which answered with its row${held.words}, so it isn't `
    + `also sent through the network. Nothing was sent. ${readThere(forward.host, held.id, registered(forward.host))} For new work, use a new id.`;
}

/** What a network create under a pushed id says beside its answer: the push it may duplicate. A confirmed one when this id
 *  is already a network request here, which a retry answers where it stands; otherwise every host whose push is still out or
 *  had an unknown outcome, and never a host that refused. */
export function hostForwardAdvisory(forward: HostForward, registered: HostRegisteredHere): string {
  if (forward.deliveredAt) {
    const held = heldAs(forward);
    return `qitem ${forward.qitemId} was also pushed from here to host '${forward.host}', which answered with its row${held.words}, so the same work `
      + `may be held both there and through the network. ${readThere(forward.host, held.id, registered(forward.host))}`;
  }
  const several = forward.hosts.length > 1;
  const gone = forward.hosts.filter((host) => registered(host) === false);
  return `qitem ${forward.qitemId} was pushed from here to ${several ? "hosts" : "host"} ${listed(forward.hosts)} earlier, and whether `
    + `${several ? "those pushes" : "that push"} arrived there isn't known, so this request may be a second delivery of the same work.`
    + (gone.length ? ` ${gone.length > 1 ? "Hosts" : "Host"} ${listed(gone)} ${gone.length > 1 ? "aren't" : "isn't"} registered here now.` : "");
}
