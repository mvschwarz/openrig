import { createHash, randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import { QueueRepositoryError, type QueueCreateInput, type QueueItem, type QueueRepository } from "./queue-repository.js";

/**
 * #3269 — queue delivery pulled over SSH.
 *
 * A sender daemon whose registry says a host receives queue rows by pull keeps each row for that host here, staged,
 * instead of pushing it. The receiving host opens every connection: it lists what is staged for it, accepts each item
 * into its own queue, and only then acknowledges it. The sender never reaches back.
 *
 * Retry identity on the receiver is (the host id the sender reported, remote item id). The receipt that records it is
 * written in the same transaction as the local row, so a lost acknowledgement, a crash after acceptance or a repeated
 * pull ends with one row, and the next pull acknowledges again. An acknowledgement means accepted, not claimed or done.
 */

/** v2: an acknowledgement names the sender id its listing reported, and the sender clears nothing unless it still reports
 *  it. A receiver takes listings only from a sender that speaks v2, so no acknowledgement it sends is unbound. */
export const QUEUE_PULL_PROTOCOL = "openrig.queue-pull/v2";

/** What a sender stores for one staged row: the create body a push would have sent, and the identity marker that push
 *  would have carried in its relay header (resolveRecordedProvenance reads the same value on the receiving side). */
export interface StagedPullPayload {
  create: Record<string, unknown>;
  carriedProvenance: string | null;
  /** Set once the receiver accepted it: the content is gone, only the endpoints remain. */
  scrubbed?: true;
}

export interface StagedPullItem {
  qitemId: string;
  receiver: string;
  sourceSession: string;
  destinationSession: string;
  digest: string;
  stagedAt: string;
  /** awaiting-pull until the receiver acknowledges; never "delivered": the sender can't see past acceptance. */
  state: "awaiting-pull" | "accepted";
  acceptedAt: string | null;
  acceptedLocalQitemId: string | null;
  summary: string | null;
  payload: StagedPullPayload;
}

interface StagedRow {
  qitem_id: string;
  receiver: string;
  source_session: string;
  destination_session: string;
  payload: string;
  digest: string;
  staged_at: string;
  accepted_at: string | null;
  accepted_local_qitem_id: string | null;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** The digest both sides compute over a staged payload; key order and absent fields never change it. */
export function pullPayloadDigest(payload: StagedPullPayload): string {
  return `sha256:${createHash("sha256").update(canonicalJson(payload)).digest("hex")}`;
}

function toItem(row: StagedRow): StagedPullItem {
  const payload = JSON.parse(row.payload) as StagedPullPayload;
  const summary = payload.create["summary"];
  return {
    qitemId: row.qitem_id,
    receiver: row.receiver,
    sourceSession: row.source_session,
    destinationSession: row.destination_session,
    digest: row.digest,
    stagedAt: row.staged_at,
    state: row.accepted_at ? "accepted" : "awaiting-pull",
    acceptedAt: row.accepted_at,
    acceptedLocalQitemId: row.accepted_local_qitem_id,
    summary: typeof summary === "string" ? summary : null,
    payload,
  };
}

function stagedRow(db: Database.Database, qitemId: string): StagedRow | undefined {
  return db.prepare(`SELECT * FROM queue_pull_staged WHERE qitem_id = ?`).get(qitemId) as StagedRow | undefined;
}

/** The stage for an id, or null. The push path asks this for every retried cross-host create, so a database without the
 *  table (an older fixture) answers null rather than failing the push. */
export function getStagedPull(db: Database.Database, qitemId: string): StagedPullItem | null {
  try {
    const row = stagedRow(db, qitemId);
    return row ? toItem(row) : null;
  } catch (err) {
    if (err instanceof Error && /no such table: queue_pull_staged/.test(err.message)) return null;
    throw err;
  }
}

/**
 * Stage one row for a pull receiver. A retry with the same id, receiver, source and destination returns the stored
 * stage (the create's own retry rule); `bodyNotSaved` says a different payload was not saved. Any other reuse of the id
 * is `qitem_id_reuse`, as it is for a pushed create.
 */
/**
 * Staged rows still awaiting their receiver's pull, among these ids. Queue erasure removes them with the id (their body
 * is still held here); an accepted stage keeps only ids, endpoints, digest and times, and stays for repeated
 * acknowledgements. A database without the table has none.
 */
export function awaitingStagedPulls(db: Database.Database, qitemIds: readonly string[]): string[] {
  if (qitemIds.length === 0) return [];
  try {
    return (db.prepare(`SELECT qitem_id FROM queue_pull_staged WHERE accepted_at IS NULL AND qitem_id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(qitemIds)) as Array<{ qitem_id: string }>).map((row) => row.qitem_id);
  } catch (err) {
    if (err instanceof Error && /no such table: queue_pull_staged/.test(err.message)) return [];
    throw err;
  }
}

/**
 * Staged rows still awaiting their receiver's pull that an account's seats sent: the stored source is a member, as
 * stored or with this host's id (the forward's stamp) taken off. `addressedOnly` lists the ones whose destination alone
 * names a member: a destination is a seat on the receiving host, so they aren't the account's to remove. A database
 * without the table has none.
 */
export function awaitingStagedPullsOf(db: Database.Database, members: ReadonlySet<string>, selfHostId: string | null): { sent: string[]; addressedOnly: string[] } {
  const none = { sent: [], addressedOnly: [] };
  if (members.size === 0) return none;
  let rows: Array<{ qitem_id: string; source_session: string; destination_session: string }>;
  try {
    rows = db.prepare(`SELECT qitem_id, source_session, destination_session FROM queue_pull_staged WHERE accepted_at IS NULL`)
      .all() as typeof rows;
  } catch (err) {
    if (err instanceof Error && /no such table: queue_pull_staged/.test(err.message)) return none;
    throw err;
  }
  const seat = (session: string): string => {
    const parts = session.split("@");
    return parts.length === 3 && selfHostId !== null && parts[2] === selfHostId ? `${parts[0]}@${parts[1]}` : session;
  };
  const sentBy = (row: { source_session: string }) => members.has(row.source_session) || members.has(seat(row.source_session));
  return {
    sent: rows.filter(sentBy).map((row) => row.qitem_id),
    addressedOnly: rows.filter((row) => !sentBy(row) && members.has(row.destination_session)).map((row) => row.qitem_id),
  };
}

/** Deletes these staged rows while they still await a pull: the body, details and tags go with the row. */
export function removeAwaitingStagedPulls(db: Database.Database, qitemIds: readonly string[]): number {
  if (qitemIds.length === 0) return 0;
  try {
    return db.prepare(`DELETE FROM queue_pull_staged WHERE accepted_at IS NULL AND qitem_id IN (SELECT value FROM json_each(?))`)
      .run(JSON.stringify(qitemIds)).changes;
  } catch (err) {
    if (err instanceof Error && /no such table: queue_pull_staged/.test(err.message)) return 0;
    throw err;
  }
}

export function stagePull(
  db: Database.Database,
  input: { qitemId: string; receiver: string; payload: StagedPullPayload; now?: Date },
): { item: StagedPullItem; created: boolean; bodyNotSaved: boolean } {
  const source = input.payload.create["sourceSession"];
  const destination = input.payload.create["destinationSession"];
  if (typeof source !== "string" || typeof destination !== "string") {
    throw new QueueRepositoryError("invalid_pull_stage", "a staged row needs a source and a destination session");
  }
  const digest = pullPayloadDigest(input.payload);
  return db.transaction(() => {
    const existing = stagedRow(db, input.qitemId);
    // Erased work isn't staged again, as a local create isn't made again (qitem_erased); a waiting stage whose id was
    // erased (before erasure removed staged items) counts as erased too.
    if ((!existing || existing.accepted_at === null) && erasedHere(db, input.qitemId)) {
      throw new QueueRepositoryError("qitem_erased", `qitem ${input.qitemId} was erased on this host; it is not staged again`, { qitemId: input.qitemId });
    }
    // A queue row's id isn't staged (the create route refuses the reverse), so an erasure or a ledger replay by id meets
    // one of them; internal repository creates and queue transfer don't check this.
    if (!existing && db.prepare(`SELECT 1 FROM queue_items WHERE qitem_id = ?`).get(input.qitemId)) {
      throw new QueueRepositoryError("qitem_id_reuse", `qitem ${input.qitemId} is already a queue row on this host; it is not also staged`, { qitemId: input.qitemId });
    }
    if (existing) {
      if (existing.receiver === input.receiver && existing.source_session === source && existing.destination_session === destination) {
        return { item: toItem(existing), created: false, bodyNotSaved: existing.digest !== digest };
      }
      throw new QueueRepositoryError(
        "qitem_id_reuse",
        `qitem ${input.qitemId} is already staged with a different receiver/source/destination — id reuse is a caller bug, not an idempotent retry`,
        { qitemId: input.qitemId, existingReceiver: existing.receiver, existingDestination: existing.destination_session, existingSource: existing.source_session },
      );
    }
    db.prepare(
      `INSERT INTO queue_pull_staged (qitem_id, receiver, source_session, destination_session, payload, digest, staged_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(input.qitemId, input.receiver, source, destination, JSON.stringify(input.payload), digest, (input.now ?? new Date()).toISOString());
    return { item: toItem(stagedRow(db, input.qitemId)!), created: true, bodyNotSaved: false };
  })();
}

export type StagedPullState = "awaiting-pull" | "accepted" | "all";

/**
 * One page of staged rows, in the order they were staged (insertion order, so two rows staged in the same millisecond
 * keep their order). `after` continues past that row, so a receiver that keeps refusing the oldest rows still reaches
 * newer ones within one pull. `nextAfter` is the last row's id when the page is full (more may follow), else null. An
 * `after` id that was never staged here, or was staged for another receiver, is `pull_cursor_unknown`.
 */
export function listStagedPulls(
  db: Database.Database,
  opts: { receiver?: string; state?: StagedPullState; limit?: number; after?: string } = {},
): { items: StagedPullItem[]; nextAfter: string | null } {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.receiver !== undefined) { where.push("receiver = ?"); params.push(opts.receiver); }
  const state = opts.state ?? "awaiting-pull";
  if (state === "awaiting-pull") where.push("accepted_at IS NULL");
  else if (state === "accepted") where.push("accepted_at IS NOT NULL");
  // A waiting stage whose id was erased is never listed.
  where.push("NOT (accepted_at IS NULL AND EXISTS (SELECT 1 FROM queue_erased_ids e WHERE e.qitem_id = queue_pull_staged.qitem_id))");
  if (opts.after !== undefined) {
    const cursor = db.prepare(`SELECT rowid AS seq, receiver FROM queue_pull_staged WHERE qitem_id = ?`).get(opts.after) as { seq: number; receiver: string } | undefined;
    if (!cursor || (opts.receiver !== undefined && cursor.receiver !== opts.receiver)) {
      throw new QueueRepositoryError("pull_cursor_unknown", `no row ${opts.after} was staged on this host${opts.receiver !== undefined ? ` for ${opts.receiver}` : ""}`);
    }
    where.push("rowid > ?");
    params.push(cursor.seq);
  }
  if (opts.limit !== undefined && !Number.isInteger(opts.limit)) {
    throw new QueueRepositoryError("invalid_pull_stage", `a listing limit is a whole number of rows, not ${opts.limit}`);
  }
  const limit = Math.max(1, Math.min(opts.limit ?? 200, 1000));
  const rows = db.prepare(
    `SELECT * FROM queue_pull_staged ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY rowid ASC LIMIT ${limit}`,
  ).all(...params) as StagedRow[];
  return { items: rows.map(toItem), nextAfter: rows.length === limit ? rows[rows.length - 1]!.qitem_id : null };
}

export interface PullAck {
  qitemId: string;
  digest: string;
  localQitemId?: string;
}

export type PullAckOutcome = "accepted" | "already-accepted" | "not-staged-for-receiver" | "digest-mismatch";

/**
 * Clear staged rows the receiver has accepted. Only a row staged for this receiver, with the digest that was listed,
 * is cleared; a repeated acknowledgement is harmless. Nothing else changes.
 */
export function ackStagedPulls(
  db: Database.Database,
  receiver: string,
  acks: readonly PullAck[],
  now: Date = new Date(),
): Array<{ qitemId: string; outcome: PullAckOutcome }> {
  return db.transaction(() => acks.map((ack) => {
    const row = stagedRow(db, ack.qitemId);
    if (!row || row.receiver !== receiver || (!row.accepted_at && erasedHere(db, ack.qitemId))) {
      return { qitemId: ack.qitemId, outcome: "not-staged-for-receiver" as const };
    }
    if (row.digest !== ack.digest) return { qitemId: ack.qitemId, outcome: "digest-mismatch" as const };
    if (row.accepted_at) return { qitemId: ack.qitemId, outcome: "already-accepted" as const };
    // Accepted work now lives in the receiver's queue: the sender keeps only what a repeated acknowledgement needs (ids,
    // endpoints, digest, times), so the body, details and tags aren't held here outside the queue's erasure.
    const scrubbed: StagedPullPayload = {
      create: { sourceSession: row.source_session, destinationSession: row.destination_session },
      carriedProvenance: null,
      scrubbed: true,
    };
    db.prepare(`UPDATE queue_pull_staged SET accepted_at = ?, accepted_local_qitem_id = ?, payload = ? WHERE qitem_id = ?`)
      .run(now.toISOString(), typeof ack.localQitemId === "string" ? ack.localQitemId : null, JSON.stringify(scrubbed), ack.qitemId);
    return { qitemId: ack.qitemId, outcome: "accepted" as const };
  }))();
}

// ---------------------------------------------------------------------------
// Receiving side
// ---------------------------------------------------------------------------
//
// An item's identity is (the daemon that sent it, the id it gave it). A pulled item's sender is the host id its listing
// reported; a pushed row's sender is the daemon that relayed it (queue_item_origins), and a local create's is this host.
// The same id from another sender is independent work and arrives as its own row. Equal ids, equal content, a displayed
// source or the entry's declared hostId never make two items one. When a sender can't be identified (a sender that
// reported no id, a push with no relay, a row from before origins were recorded), the item is delivered as its own row
// and the possible duplicate is reported: it is never refused for that, and never matched to an existing row.

export interface PullReceipt {
  senderEntry: string;
  remoteQitemId: string;
  localQitemId: string;
  digest: string;
  senderHostId: string | null;
  acceptedAt: string;
}

type ReceiptRow = {
  sender_entry: string; remote_qitem_id: string; local_qitem_id: string; digest: string; sender_host_id: string | null; accepted_at: string;
};

function toReceipt(row: ReceiptRow): PullReceipt {
  return {
    senderEntry: row.sender_entry, remoteQitemId: row.remote_qitem_id, localQitemId: row.local_qitem_id,
    digest: row.digest, senderHostId: row.sender_host_id, acceptedAt: row.accepted_at,
  };
}

/** The receipt for this sender's item with this id: the sender reported this host id when it was accepted. A sender with
 *  no id has no receipt to find. */
export function getPullReceipt(db: Database.Database, senderHostId: string | null, remoteQitemId: string): PullReceipt | null {
  if (senderHostId === null) return null;
  const row = db.prepare(`SELECT * FROM queue_pull_receipts WHERE sender_host_id = ? AND remote_qitem_id = ?`)
    .get(senderHostId, remoteQitemId) as ReceiptRow | undefined;
  return row ? toReceipt(row) : null;
}

/** The daemon recorded as the sender of a row created with its sender's id, and the digest a pull of the same item
 *  would carry (a push only), or null: none was recorded (a push with no relay or one marked origin-unknown, a row from
 *  before origins were recorded). A database without the table has none. */
export function itemOrigin(db: Database.Database, qitemId: string): { senderHostId: string; digest: string | null } | null {
  try {
    const row = db.prepare(`SELECT sender_host_id, digest FROM queue_item_origins WHERE qitem_id = ?`).get(qitemId) as
      { sender_host_id: string; digest: string | null } | undefined;
    return row ? { senderHostId: row.sender_host_id, digest: row.digest } : null;
  } catch (err) {
    if (err instanceof Error && /no such table: queue_item_origins/.test(err.message)) return null;
    throw err;
  }
}

/** Records the daemon that sent a row created with its sender's id. Called inside the create's own transaction, so it
 *  commits with the row or not at all. A database without the table records nothing. */
export function recordItemOrigin(db: Database.Database, qitemId: string, senderHostId: string, digest: string | null, now: Date = new Date()): void {
  try {
    db.prepare(`INSERT OR REPLACE INTO queue_item_origins (qitem_id, sender_host_id, digest, recorded_at) VALUES (?, ?, ?, ?)`)
      .run(qitemId, senderHostId, digest, now.toISOString());
  } catch (err) {
    if (err instanceof Error && /no such table: queue_item_origins/.test(err.message)) return;
    throw err;
  }
}

/**
 * A queue id a pulled item names (its replyTo or lineage) as this host knows it. The sender wrote its own id, so it maps
 * only through that sender's own work here: its receipt for the id, a row this sender's receipt already names (a sender
 * that read the local id back), or a row this sender pushed with that id. Anything else is null, and so is every id from
 * a sender that reported no id: it names no row here that is proven to be this sender's, and must never be read as some
 * other local row.
 */
export function resolvePulledReference(db: Database.Database, id: string, senderHostId: string | null): string | null {
  if (senderHostId === null) return null;
  const byRemote = getPullReceipt(db, senderHostId, id);
  if (byRemote) return byRemote.localQitemId;
  if (db.prepare(`SELECT 1 FROM queue_pull_receipts WHERE local_qitem_id = ? AND sender_host_id = ?`).get(id, senderHostId)) return id;
  return itemOrigin(db, id)?.senderHostId === senderHostId && db.prepare(`SELECT 1 FROM queue_items WHERE qitem_id = ?`).get(id) ? id : null;
}

/** A pulled row's session on this host: the sender's own host id becomes the registry entry it was pulled from, and a
 *  bare session (a sender that didn't know its id) gets that entry too. A session naming a third host is kept. */
export function attributeToEntry(session: string, senderHostId: string | null, entryId: string): string {
  const parts = session.split("@");
  if (parts.length === 2 && parts.every(Boolean)) return `${session}@${entryId}`;
  if (parts.length === 3 && parts.every(Boolean) && senderHostId !== null && parts[2] === senderHostId) return `${parts[0]}@${parts[1]}@${entryId}`;
  return session;
}

/** A local id with 64 random bits, so an accidental collision is never read as a create retry. */
function newPulledQitemId(): string {
  return `qitem-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-${randomBytes(8).toString("hex")}`;
}

/** Whether queue erasure deleted a row with this id here (it keeps only the id). A database without the table has none. */
function erasedHere(db: Database.Database, qitemId: string): boolean {
  try {
    return !!db.prepare(`SELECT 1 FROM queue_erased_ids WHERE qitem_id = ?`).get(qitemId);
  } catch (err) {
    if (err instanceof Error && /no such table: queue_erased_ids/.test(err.message)) return false;
    throw err;
  }
}

/** Whether queue erasure removed this row's work here: deleted (its id is marked) or scrubbed (its content is gone). */
function erasedWork(db: Database.Database, qitemId: string): boolean {
  if (erasedHere(db, qitemId)) return true;
  try {
    return !!db.prepare(`SELECT 1 FROM queue_items WHERE qitem_id = ? AND content_erased_at IS NOT NULL`).get(qitemId);
  } catch (err) {
    if (err instanceof Error && /no such column: content_erased_at/.test(err.message)) return false;
    throw err;
  }
}

type AcceptInput = {
  senderEntry: string;
  senderHostId: string | null;
  /** The source as the sender sent it, before it was attributed to the entry: a row the same sender pushed is compared
   *  with this, never with the displayed attribution. */
  originalSourceSession: string;
  remoteQitemId: string;
  digest: string;
  create: Omit<QueueCreateInput, "qitemId">;
  now?: Date;
};

type PriorUse = { answer: PullAcceptResult } | { possibleDuplicateOf: string[] };

/**
 * What this host already holds under a pulled item's remote id, read in one transaction.
 * - This sender's receipt for the id: accepted before (or a conflict, if the payload differs).
 * - An id queue erasure deleted here: a conflict; erased work isn't created again.
 * - A row this sender pushed with the id: the same item, delivered earlier by push. Accepted already when the push's
 *   digest (recorded as it arrived) is the pulled item's; otherwise a conflict (the sender changed it), and nothing new
 *   is made.
 * Anything else makes a new row. A row with the id from another known sender, or a receipt from another known sender, is
 * independent work and isn't mentioned. A row or receipt whose sender isn't known, or anything with the id when this
 * pull's sender reported no id, may be the same item: it is listed as a possible duplicate, and the item still arrives,
 * unless that earlier delivery was erased here: then it is a conflict, so erased work never comes back.
 */
function priorUse(repo: QueueRepository, input: AcceptInput): PriorUse {
  const id = input.remoteQitemId;
  const sender = input.senderHostId;
  const stays = "it is not acknowledged and stays staged on the sender";
  const receipt = getPullReceipt(repo.db, sender, id);
  if (receipt) return { answer: fromReceipt(receipt, input.digest) };
  if (erasedHere(repo.db, id)) {
    return { answer: { outcome: "conflict", message: `a row with id ${id} was erased on this host, and erased work isn't created again; ${stays}` } };
  }
  const possible: string[] = [];
  const row = repo.db.prepare(`SELECT qitem_id FROM queue_items WHERE qitem_id = ?`).get(id) as { qitem_id: string } | undefined;
  if (row) {
    const origin = itemOrigin(repo.db, id);
    if (sender !== null && origin?.senderHostId === sender) {
      return { answer: origin.digest === input.digest ? { outcome: "already-accepted", localQitemId: row.qitem_id } : {
        outcome: "conflict",
        localQitemId: row.qitem_id,
        message: `the same sender (${sender}) pushed item ${id} here before as ${row.qitem_id}, with a different payload; ${stays}`,
      } };
    }
    if (sender === null || origin === null) possible.push(row.qitem_id);
  }
  const unknownReceipts = repo.db.prepare(
    `SELECT local_qitem_id FROM queue_pull_receipts WHERE remote_qitem_id = ? AND (sender_host_id IS NULL OR ? IS NULL) ORDER BY accepted_at, local_qitem_id`,
  ).all(id, sender) as Array<{ local_qitem_id: string }>;
  possible.push(...unknownReceipts.map((r) => r.local_qitem_id));
  // A possible earlier delivery whose work was erased here (deleted or scrubbed) may be this item: erased work isn't
  // delivered again, so the item stays staged as a conflict rather than arriving as a new row.
  const erased = possible.find((localId) => erasedWork(repo.db, localId));
  if (erased) {
    return { answer: { outcome: "conflict", localQitemId: erased,
      message: `an item with id ${id} here before as ${erased}, from a sender that can't be told apart, was erased; it may be this item, and erased work isn't created again; ${stays}` } };
  }
  return { possibleDuplicateOf: [...new Set(possible)] };
}

/** Thrown inside the create's transaction when the id gained a prior use after the first check (a concurrent push or pull). */
class PriorUseChanged extends Error {
  constructor() { super("prior use changed"); }
}

/**
 * What a create with its sender's id finds among the items this host accepted by pull with that id. `sender` is the daemon
 * that sent the create (the relay for a push, this host for a local create), or null when it isn't known.
 * - `sameItem`: that sender's own item, already here by pull under this local id. The create must not make a second row.
 * - `possibleDuplicateOf`: accepted items whose sender can't be told apart from this one (a receipt whose sender reported
 *   no id, or any receipt when this sender isn't known). The create goes on and reports them, unless
 * - `erasedDuplicate`: one of those whose work was erased here (deleted or scrubbed). Then the create is refused, so
 *   erased work isn't stored again.
 * A receipt from another known sender is independent work. A database without the table has none.
 */
export function pulledUnderId(db: Database.Database, remoteQitemId: string, sender: string | null): { sameItem: string | null; possibleDuplicateOf: string[]; erasedDuplicate: string | null } {
  try {
    const rows = db.prepare(`SELECT local_qitem_id, sender_host_id FROM queue_pull_receipts WHERE remote_qitem_id = ? ORDER BY accepted_at, local_qitem_id`)
      .all(remoteQitemId) as Array<{ local_qitem_id: string; sender_host_id: string | null }>;
    const same = sender === null ? undefined : rows.find((r) => r.sender_host_id === sender);
    const possibleDuplicateOf = rows.filter((r) => sender === null || r.sender_host_id === null).map((r) => r.local_qitem_id);
    return {
      sameItem: same ? same.local_qitem_id : null,
      possibleDuplicateOf,
      // A possible duplicate whose work was erased here: the create may bring erased work back, so it must not be made.
      erasedDuplicate: possibleDuplicateOf.find((localId) => erasedWork(db, localId)) ?? null,
    };
  } catch (err) {
    if (err instanceof Error && /no such table: queue_pull_receipts/.test(err.message)) return { sameItem: null, possibleDuplicateOf: [], erasedDuplicate: null };
    throw err;
  }
}

export type PullAcceptResult =
  | { outcome: "accepted"; localQitemId: string; item: QueueItem; possibleDuplicateOf?: string[] }
  | { outcome: "already-accepted"; localQitemId: string }
  | { outcome: "conflict"; localQitemId?: string; message: string };

function fromReceipt(receipt: PullReceipt, digest: string): PullAcceptResult {
  return receipt.digest === digest
    ? { outcome: "already-accepted", localQitemId: receipt.localQitemId }
    : {
        outcome: "conflict",
        localQitemId: receipt.localQitemId,
        message: `the same sender's item was already accepted as ${receipt.localQitemId} with a different payload; it is not acknowledged and stays staged on the sender`,
      };
}

/**
 * Accept one pulled item with the ordinary queue create (its validation, event and wake). The receipt is inserted inside
 * the create's own transaction, before the row, so both commit or neither does. An item this sender delivered before
 * (a receipt, or a row it pushed) makes no row and no notification, and the caller acknowledges again.
 */
export async function acceptPulledItem(repo: QueueRepository, input: AcceptInput): Promise<PullAcceptResult> {
  const prior = repo.db.transaction(() => priorUse(repo, input))();
  if ("answer" in prior) return prior.answer;
  const localQitemId = newPulledQitemId();
  let created: boolean | undefined;
  try {
    const item = await repo.create({ ...input.create, qitemId: localQitemId }, () => {
      // Checked again inside the create's own transaction: this sender's push or pull of the same id may have landed
      // since, or another row or receipt with the id that changes what is reported.
      const now = priorUse(repo, input);
      if ("answer" in now || now.possibleDuplicateOf.join("\n") !== prior.possibleDuplicateOf.join("\n")) throw new PriorUseChanged();
      repo.db.prepare(
        `INSERT INTO queue_pull_receipts (local_qitem_id, sender_entry, remote_qitem_id, digest, sender_host_id, accepted_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(localQitemId, input.senderEntry, input.remoteQitemId, input.digest, input.senderHostId, (input.now ?? new Date()).toISOString());
    }, (value) => { created = value; });
    if (created !== true) {
      // A primary-key absorb returned some other row: nothing of ours was written (the receipt rolled back with it).
      throw new QueueRepositoryError("pull_local_id_collision", `local id ${localQitemId} already existed; nothing was accepted, retry the pull`);
    }
    return { outcome: "accepted", localQitemId, item, ...(prior.possibleDuplicateOf.length > 0 ? { possibleDuplicateOf: prior.possibleDuplicateOf } : {}) };
  } catch (err) {
    if (err instanceof PriorUseChanged) {
      // Decided again from what is there now; the next pull retries an item this call didn't settle.
      const now = repo.db.transaction(() => priorUse(repo, input))();
      if ("answer" in now) return now.answer;
      throw new QueueRepositoryError("pull_local_id_collision", `what this host holds under ${input.remoteQitemId} changed during the accept; nothing was accepted, retry the pull`);
    }
    throw err;
  }
}

export interface StagedPullGroup {
  sourceSession: string;
  receiver: string;
  count: number;
  oldestStagedAt: string;
  newestStagedAt: string;
}

/** Rows still awaiting their receiver's pull, grouped by (source, receiver), for the stuck sweep. A database without the
 *  table (an older fixture) has none. */
export function stagedPullGroups(db: Database.Database): StagedPullGroup[] {
  try {
    return db.prepare(
      `SELECT source_session AS sourceSession, receiver, COUNT(*) AS count, MIN(staged_at) AS oldestStagedAt, MAX(staged_at) AS newestStagedAt
         FROM queue_pull_staged WHERE accepted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM queue_erased_ids e WHERE e.qitem_id = queue_pull_staged.qitem_id)
        GROUP BY source_session, receiver ORDER BY source_session, receiver`,
    ).all() as StagedPullGroup[];
  } catch (err) {
    // Only a missing table means nothing is staged; any other failure is the sweep's to report.
    if (err instanceof Error && /no such table: queue_pull_staged/.test(err.message)) return [];
    throw err;
  }
}
