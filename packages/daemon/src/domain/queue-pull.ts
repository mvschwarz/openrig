import { createHash, randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import { QueueRepositoryError, withoutReservedTags, type QueueCreateInput, type QueueItem, type QueueRepository } from "./queue-repository.js";
import { getSelfHostId } from "./hosts/fanout-contract.js";
import { erasedIdKind, erasedStagedCreateMessage } from "./queue-erased-id.js";
import { QueueTransitionLog, REPLY_LINKED_NOTE_ACTOR, REPLY_LINKED_NOTE_PREFIX } from "./queue-transition-log.js";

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
 * Staged rows still awaiting their receiver's pull that an account's seats sent: the stored source is a member, with
 * this host's id (the forward's stamp) taken off both. `addressedOnly` lists the ones whose destination alone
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
  // A member may be named bare or with this host's id: both spellings are one seat here. Another host's members stay
  // as named.
  const seats = new Set([...members].map(seat));
  const sentBy = (row: { source_session: string }) => seats.has(seat(row.source_session));
  return {
    sent: rows.filter(sentBy).map((row) => row.qitem_id),
    addressedOnly: rows.filter((row) => !sentBy(row) && seats.has(seat(row.destination_session))).map((row) => row.qitem_id),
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
    // Another known sender's erased work under this id is not this host's: like the listing, only a marker with this
    // host's origin or none stops staging.
    const marker = erasedMarker(db, input.qitemId);
    const self = selfHostIdOf(db);
    // A waiting stage that a queue row's marker doesn't hide (#4345) keeps its retry answer; a new stage is still refused.
    const hidesExisting = !existing || erasedIdKind(db, input.qitemId) !== "queue-row";
    if ((!existing || existing.accepted_at === null) && marker && hidesExisting && (marker.origin === null || self === null || marker.origin === self)) {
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
  // A waiting stage whose id was erased is never listed (a marker with this host's origin or none).
  where.push(`NOT (accepted_at IS NULL AND ${ERASED_FOR_STAGED})`);
  params.push(selfHostIdOf(db));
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
    if (!row || row.receiver !== receiver || (!row.accepted_at && erasedForStaged(db, ack.qitemId))) {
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
// and the possible duplicate is reported, never matched to an existing row. An item from a sender that reported no id
// isn't acknowledged: the sender keeps it staged, so each later pull delivers it again until the sender reports its id.

export interface PullReceipt {
  senderEntry: string;
  remoteQitemId: string;
  localQitemId: string;
  digest: string;
  senderHostId: string | null;
  acceptedAt: string;
  /** For a push moved to a new id: which create it was, a seat's on this host or a relay (#4345 item 10). null for a
   *  pull, and for a push receipt written before receipts recorded it. */
  createKind: PushReceiptKind | null;
}

type ReceiptRow = {
  sender_entry: string; remote_qitem_id: string; local_qitem_id: string; digest: string; sender_host_id: string | null; accepted_at: string;
  create_kind?: PushReceiptKind | null;
};

function toReceipt(row: ReceiptRow): PullReceipt {
  return {
    senderEntry: row.sender_entry, remoteQitemId: row.remote_qitem_id, localQitemId: row.local_qitem_id,
    digest: row.digest, senderHostId: row.sender_host_id, acceptedAt: row.accepted_at, createKind: row.create_kind ?? null,
  };
}

/** The receipt for this sender's item with this id: the sender reported this host id when it was accepted. A sender with
 *  no id has no receipt to find. A seat's own create moved to a new id has its own receipt (`seat`), which is never a
 *  pull's or a relay's item. */
export function getPullReceipt(db: Database.Database, senderHostId: string | null, remoteQitemId: string, seat = false): PullReceipt | null {
  if (senderHostId === null) return null;
  let row: ReceiptRow | undefined;
  try {
    row = db.prepare(`SELECT * FROM queue_pull_receipts WHERE sender_host_id = ? AND remote_qitem_id = ? AND (create_kind IS 'seat') = ?`)
      .get(senderHostId, remoteQitemId, seat ? 1 : 0) as ReceiptRow | undefined;
  } catch (err) {
    // A database from before migration 214 has no kinds, and so no seat receipt.
    if (!(err instanceof Error && /no such column: create_kind/.test(err.message))) throw err;
    if (seat) return null;
    row = db.prepare(`SELECT * FROM queue_pull_receipts WHERE sender_host_id = ? AND remote_qitem_id = ?`).get(senderHostId, remoteQitemId) as ReceiptRow | undefined;
  }
  return row ? toReceipt(row) : null;
}

/** A push receipt written before receipts recorded which create made it: a seat's or a relay's, which can't be told. */
function unkindedPush(receipt: PullReceipt): boolean {
  return receipt.senderEntry === PUSH_RECEIPT_ENTRY && receipt.createKind === null;
}

/** The receipt, when it says it is a relay's or a pull's item (a pull's receipt, or a push receipt of the relay kind),
 *  else null; a push receipt without a kind may be the seat's (#4658 follow-up). */
function provenRelayReceipt(receipt: PullReceipt | null): PullReceipt | null {
  return receipt && !unkindedPush(receipt) ? receipt : null;
}

/** Whether the row under this id is an item moved here from another id: a receipt names it under another remote id. */
function isMovedItem(db: Database.Database, qitemId: string): boolean {
  return !!db.prepare(`SELECT 1 FROM queue_pull_receipts WHERE local_qitem_id = ? AND remote_qitem_id != ?`).get(qitemId, qitemId);
}

/** Whose a row held under this host's own id is (#4345 item 10): a seat's create (the local-create marker), or a relay's
 *  (its payload digest), or `unknown` when that wasn't recorded (no digest). A row that is itself a moved item is read
 *  by the receipt that moved it: a seat's, else a relay's or a pull's, `unknown` for a push receipt without a kind. */
function selfRowKind(db: Database.Database, qitemId: string, digest: string | null): "seat" | "relay" | "unknown" {
  let moved: { sender_entry: string; create_kind: string | null } | undefined;
  try {
    moved = db.prepare(`SELECT sender_entry, create_kind FROM queue_pull_receipts WHERE local_qitem_id = ? AND remote_qitem_id != ?`)
      .get(qitemId, qitemId) as { sender_entry: string; create_kind: string | null } | undefined;
  } catch (err) {
    if (err instanceof Error && /no such column: create_kind/.test(err.message)) {
      // A database from before migration 214: a moved row's receipt has no kind (a push one is unclassified).
      moved = db.prepare(`SELECT sender_entry, NULL AS create_kind FROM queue_pull_receipts WHERE local_qitem_id = ? AND remote_qitem_id != ?`)
        .get(qitemId, qitemId) as { sender_entry: string; create_kind: string | null } | undefined;
    } else if (!(err instanceof Error && /no such table: queue_pull_receipts/.test(err.message))) throw err;
  }
  if (moved) return moved.create_kind === "seat" ? "seat" : moved.sender_entry !== PUSH_RECEIPT_ENTRY || moved.create_kind === "relay" ? "relay" : "unknown";
  return digest === LOCAL_CREATE_ORIGIN_DIGEST ? "seat" : digest === null ? "unknown" : "relay";
}

/** Under this host's own id (#4345 item 10), whether something recorded before this host told a seat's create from a
 *  relay's names the id: a push receipt without a kind for the id, or a row with this host as origin whose kind
 *  `selfRowKind` reads as unknown (which includes a row such a receipt moved to the id). A relay-side reference (a pull,
 *  or a relay naming this host) to such an id links nothing, unless a relay's or a pull's own receipt for the id names
 *  its item: an unknown kind may be the seat's. A database without the receipts table has no receipts. */
function unclassifiedUnderSelf(db: Database.Database, qitemId: string, selfHostId: string): boolean {
  const query = (kinds: boolean) => db.prepare(`SELECT 1 FROM queue_pull_receipts WHERE sender_host_id = ? AND remote_qitem_id = ? AND sender_entry = ?${kinds ? " AND create_kind IS NULL" : ""}`)
    .get(selfHostId, qitemId, PUSH_RECEIPT_ENTRY);
  let unkinded: unknown;
  try {
    unkinded = query(true);
  } catch (err) {
    // A database from before migration 214: every push receipt is without a kind.
    if (err instanceof Error && /no such column: create_kind/.test(err.message)) unkinded = query(false);
    else if (!(err instanceof Error && /no such table: queue_pull_receipts/.test(err.message))) throw err;
  }
  if (unkinded) return true;
  const origin = itemOrigin(db, qitemId);
  return origin?.senderHostId === selfHostId && !!db.prepare(`SELECT 1 FROM queue_items WHERE qitem_id = ?`).get(qitemId)
    && selfRowKind(db, qitemId, origin.digest) === "unknown";
}

/** The sentence an answer or refusal under this host's own id carries when what the create was matched against was
 *  recorded before this host told a seat's create from a relay's. */
export function originUncheckedMessage(qitemId: string): string {
  return `What this host holds under ${qitemId} was recorded under this host's id before this host told a seat's own create from one relayed under its id, so this create couldn't be checked against it. The usual rule for this host's id applied.`;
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
 * other local row. A row erased here is null too: its receipt stays for retry matching, but it names nothing to link to.
 * Under this host's own id (#4345 item 10) a pull is on the relay side: a read-back local id maps to nothing, and so
 * does an id that something recorded before the two creates were told apart names, unless a relay's or a pull's receipt
 * for the id names its item; only such a receipt, or a relay's own unmoved row under the id, maps.
 */
export function resolvePulledReference(db: Database.Database, id: string, senderHostId: string | null): string | null {
  if (senderHostId === null) return null;
  const exists = (localId: string) => !!db.prepare(`SELECT 1 FROM queue_items WHERE qitem_id = ?`).get(localId);
  // Under this host's own id a pull is on the relay side (#4345 item 10). An id that something recorded before this host
  // told a seat's create from a relay's names may be the seat's work, so it links nothing, unless a relay's or a pull's
  // receipt for the id names its item: that maps here as recordPushReceipt links a reply already waiting for it.
  const self = senderHostId === selfHostIdOf(db);
  const byRemote = getPullReceipt(db, senderHostId, id);
  if (self && !provenRelayReceipt(byRemote) && unclassifiedUnderSelf(db, id, senderHostId)) return null;
  if (byRemote) return exists(byRemote.localQitemId) ? byRemote.localQitemId : null;
  // A row this sender's receipt already names: the sender read the local id back. Under this host's own id that id is
  // also one a relay's create could use, and its create moves from a moved row, so the reference doesn't take it either.
  if (!self && db.prepare(`SELECT 1 FROM queue_pull_receipts WHERE local_qitem_id = ? AND sender_host_id = ?`).get(id, senderHostId)) {
    return exists(id) ? id : null;
  }
  // Under this host's own id a pull takes only a relay's own row kept under the id, as a relay's create does, never a
  // seat's row, an unclassified one or a moved item.
  const origin = itemOrigin(db, id);
  if (origin?.senderHostId !== senderHostId || !exists(id)) return null;
  if (!self) return id;
  const moved = isMovedItem(db, id);
  return selfRowKind(db, id, origin.digest) === "relay" && !moved ? id : null;
}

/** Whether this host holds a receipt of either kind for (sender, id); a database without the table has none. */
export function holdsReceiptUnder(db: Database.Database, senderHostId: string, qitemId: string): boolean {
  return receiptIfTable(db, senderHostId, qitemId) !== null || receiptIfTable(db, senderHostId, qitemId, true) !== null;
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

/** This host's id: the daemon's own, or the one its database recorded at boot; null when neither is known. */
export function selfHostIdOf(db: Database.Database): string | null {
  const own = getSelfHostId();
  if (own !== null) return own;
  try {
    return (db.prepare("SELECT host_id FROM self_host_identity WHERE singleton = 1").get() as { host_id: string } | undefined)?.host_id ?? null;
  } catch {
    return null;
  }
}

/**
 * #3269: the erased-id marker that hides a waiting staged item on its sender: one with this host's origin, or with none
 * (a marker from before origins, or origins that met under one id). Another sender's erased row under the same id
 * doesn't hide this host's own item. With this host's id unknown, any marker hides it. A marker that says it was a
 * queue row (#4345) never hides it: that erasure was of other work under the same id. A marker whose kind isn't known
 * keeps this rule. One positional parameter: this host's id.
 */
const ERASED_FOR_STAGED = `EXISTS (SELECT 1 FROM queue_erased_ids e WHERE e.qitem_id = queue_pull_staged.qitem_id
  AND (e.record_kind IS NULL OR e.record_kind <> 'queue-row')
  AND (e.origin_host_id IS NULL OR e.origin_host_id = COALESCE(?, e.origin_host_id)))`;

function erasedForStaged(db: Database.Database, qitemId: string): boolean {
  return !!db.prepare(`SELECT 1 FROM queue_pull_staged WHERE ${ERASED_FOR_STAGED} AND qitem_id = ?`).get(selfHostIdOf(db), qitemId);
}

/** The erased-id marker for an id here, with its origin (#3269), or undefined. A database without the table has none. */
function erasedMarker(db: Database.Database, qitemId: string): { origin: string | null } | undefined {
  try {
    const row = db.prepare(`SELECT origin_host_id AS origin FROM queue_erased_ids WHERE qitem_id = ?`).get(qitemId) as { origin: string | null } | undefined;
    return row ? { origin: row.origin } : undefined;
  } catch (err) {
    if (err instanceof Error && /no such table: queue_erased_ids/.test(err.message)) return undefined;
    if (err instanceof Error && /no such column: origin_host_id/.test(err.message)) {
      return db.prepare("SELECT 1 FROM queue_erased_ids WHERE qitem_id = ?").get(qitemId) ? { origin: null } : undefined;
    }
    throw err;
  }
}

/** Whether queue erasure deleted this sender's item under its own id here (#4345): the erased-id marker names it as the
 *  origin. A database without the table, or from before markers had origins, has none to name. */
export function erasedFromSender(db: Database.Database, qitemId: string, senderHostId: string): boolean {
  return erasedMarker(db, qitemId)?.origin === senderHostId;
}

function rowContentErased(db: Database.Database, qitemId: string): boolean | undefined {
  try {
    const row = db.prepare("SELECT content_erased_at AS erasedAt FROM queue_items WHERE qitem_id = ?").get(qitemId) as { erasedAt: string | null } | undefined;
    return row ? row.erasedAt !== null : undefined;
  } catch (err) {
    if (err instanceof Error && /no such column: content_erased_at/.test(err.message)) return false;
    throw err;
  }
}

/** Whether queue erasure removed this row's work here: deleted (its id is marked) or scrubbed (its content is gone). */
function erasedWork(db: Database.Database, qitemId: string): boolean {
  const kind = erasedIdKind(db, qitemId);
  if (kind !== undefined && kind !== "staged-pull") return true;
  return rowContentErased(db, qitemId) ?? kind === "staged-pull";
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
  /** The sender's replyTo, when it mapped to nothing here and the item is a human update (#4345): recorded with the row,
   *  so the reply is linked once this sender's receipt for that id is written. */
  unresolvedReplyTo?: string;
  now?: Date;
};

/** `adopted`: the answer is a row this sender pushed with the id and the same payload, which becomes this item here. */
type PriorUse = { answer: PullAcceptResult; adopted?: string } | { possibleDuplicateOf: string[] };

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
  // A push receipt without a kind answers too: before migration 214 every receipt has none, so this keeps each retry.
  if (receipt) return { answer: fromReceipt(receipt, input.digest) };
  // An erased id (#3269): a marker with this sender's origin is its erased work, which isn't created again. A marker with
  // no origin (or an item whose sender is unknown) can't show whether this item is the erased work, so it isn't
  // delivered either, and is reported as such. A marker with another known origin is another sender's erased work: this
  // item arrives as its own row.
  const marker = erasedMarker(repo.db, id);
  if (marker && (sender === null || marker.origin === null || marker.origin === sender)) {
    return { answer: { outcome: "conflict", message: marker.origin !== null && marker.origin === sender
      ? `a row with id ${id} from this sender was erased on this host, and erased work isn't created again; ${stays}`
      : marker.origin !== null
        // The origin is known; only this item's sender isn't.
        ? `id ${id} was erased on this host (erased work from ${marker.origin}); this item's sender is unknown, so it can't be shown to be other work, and it isn't delivered; ${stays}`
        : `id ${id} was erased on this host (erased id, unknown origin): that doesn't show this item is the erased work, but it can't be shown to be other work either, so it isn't delivered; ${stays}` } };
  }
  const possible: string[] = [];
  const row = repo.db.prepare(`SELECT qitem_id FROM queue_items WHERE qitem_id = ?`).get(id) as { qitem_id: string } | undefined;
  if (row) {
    const origin = itemOrigin(repo.db, id);
    // Under this host's own id a pull is on the relay side (#4345 item 10). A seat's row or a moved item is a neighbour:
    // the pulled item arrives as its own row, with no conflict. A relay's own row kept under the id is compared, as a
    // relay's push is. So is an unclassified row (no recorded digest, from an older build): it keeps the earlier rule, so
    // a different payload is a conflict and erased work under the id isn't stored again.
    const neighbour = origin !== null && sender !== null && sender === selfHostIdOf(repo.db) && (selfRowKind(repo.db, id, origin.digest) === "seat"
      || isMovedItem(repo.db, id));
    if (sender !== null && origin?.senderHostId === sender && !neighbour) {
      // Only a row kept under its sender's id is adopted: one a receipt already names (a push moved to this id) keeps it.
      if (origin.digest === input.digest) {
        const named = !!repo.db.prepare(`SELECT 1 FROM queue_pull_receipts WHERE local_qitem_id = ?`).get(row.qitem_id);
        return { answer: { outcome: "already-accepted", localQitemId: row.qitem_id }, ...(named ? {} : { adopted: row.qitem_id }) };
      }
      return { answer: {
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

/**
 * What a create with its sender's id does here (#3269, maintainer item 1). An item's identity is (its sender, its id), so
 * independent senders' work both arrives: an id this host already holds for other work moves the create to a new local
 * id, recorded with a receipt (sender, the sender's id) -> local id, the same table a pull writes.
 * - `as-is`: create under the sender's id; the repository's ordinary retry rule answers a row already there. The
 *   possible duplicates are reported.
 * - `retry-at`: this sender's item was already pushed here under another local id: the ordinary retry rule answers it
 *   there, so a retry with a changed payload gets the same answer under either id.
 * - `answer`: this sender's item already arrived by pull, with the same content: that item is the answer; nothing is made.
 * - `retry-scrubbed-local`: validate the original endpoints and return the existing scrubbed row without writing.
 * - `reassign`: create under a new local id, beside the other work.
 * - `refuse`: nothing is written.
 * `originUnchecked`: under this host's own id, what the create was matched against was recorded before this host told a
 * seat's create from a relay's, so the match couldn't be checked; today's rule applied.
 */
export type PushDecision =
  | { kind: "as-is"; possibleDuplicateOf: string[]; originUnchecked?: true }
  | { kind: "retry-at"; localQitemId: string; matchUnchecked?: true; originUnchecked?: true }
  | { kind: "answer"; localQitemId: string; matchUnchecked?: true; originUnchecked?: true }
  | { kind: "retry-scrubbed-local" }
  | { kind: "reassign"; possibleDuplicateOf: string[]; erasedOther: boolean; originUnchecked?: true }
  | { kind: "refuse"; code: string; message: string; localQitemId?: string; matchUnchecked?: true };

/** Added to what a seat's create is told when an older receipt, which records no kind, decides its answer. */
export const RECEIPT_MATCH_UNCHECKED_NOTE = "That receipt records no kind, so the match couldn't be checked.";

export interface PushSender {
  /** The daemon that sent the create: the relay, or this host for a proven local create; null when not known. */
  hostId: string | null;
  /** A client on this machine that named its seat in the sender header (not a forward). */
  provenLocal: boolean;
  /** A caller on this machine whose sender isn't proven (the MCP HTTP adapter, a create without a session header). With
   *  a null hostId it keeps today's rules in full: such a caller is this host's own, not another sender. */
  localCaller: boolean;
  /** This host's id. */
  selfHostId: string | null;
  /** The create's payload digest, as a pull of the same staged item would carry it. */
  digest: string;
  /** A create that must keep its id (a late answer, which is found by it): never moved to a new one. */
  keepsId: boolean;
}

/** Which create a push receipt is for (#4345 item 10): `seat`, a proven local create under this host's own id; `relay`,
 *  any other push, including a relay that names this host. */
export type PushReceiptKind = "seat" | "relay";

export function pushReceiptKind(sender: PushSender): PushReceiptKind {
  return sender.provenLocal && sender.hostId !== null && sender.hostId === sender.selfHostId ? "seat" : "relay";
}

export function decidePush(db: Database.Database, qitemId: string, sender: PushSender): PushDecision {
  // A database without the tables that record senders (an older fixture) can't tell senders apart or record a new id's
  // receipt: the create keeps its id and the repository's ordinary rules.
  const tables = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('queue_pull_receipts', 'queue_item_origins')`).get() as { n: number };
  if (tables.n < 2) return { kind: "as-is", possibleDuplicateOf: [] };
  const S = sender.hostId;
  const pulled = pulledUnderId(db, qitemId, S);
  const rowHere = !!db.prepare(`SELECT 1 FROM queue_items WHERE qitem_id = ?`).get(qitemId);
  const origin = rowHere ? itemOrigin(db, qitemId) : null;
  const holderHere = origin?.senderHostId ?? null;
  const marker = erasedMarker(db, qitemId);
  const kind = marker ? erasedIdKind(db, qitemId) : undefined;
  if (marker && kind === null && rowHere && rowContentErased(db, qitemId) === true) {
    // Resolve this collision before the ordinary sender and receipt paths. A marker of
    // unknown kind and a scrubbed row under one id do not prove a new delivery is distinct.
    // Scrubbing clears tags. Require a durable local origin and check receipts by the surviving row's id.
    const provenLocalRetry = sender.provenLocal && S !== null && S === sender.selfHostId && !sender.keepsId
      && origin?.senderHostId === S && origin.digest === LOCAL_CREATE_ORIGIN_DIGEST
      && !rowCameFromAnotherHost(db, qitemId)
      && !db.prepare("SELECT 1 FROM queue_pull_receipts WHERE local_qitem_id = ?").get(qitemId);
    if (provenLocalRetry) return { kind: "retry-scrubbed-local" };

    // A sender's retry of a delivery this host moved to another id finds that item, as on main. A create that keeps its id
    // never reads a receipt here: the id can't move. Under this host's id a receipt that records its create's kind is
    // checked (#4345 item 10): a seat's create follows only its own seat receipt, a relay never a seat's, and neither is
    // told anything more. A receipt with no kind (an older push receipt, or a pull receipt) can be a seat's or a relay's:
    // a proven local create follows it as on main, with no added refusal, and is told that the match couldn't be checked:
    // on an answer, as an advisory, and on a refusal, in the message and as the same advisory.
    if (!sender.keepsId && S !== null) {
      const own = pushReceiptKind(sender) === "seat" ? receiptIfTable(db, S, qitemId, true) : null;
      const other = own ? null : receiptIfTable(db, S, qitemId);
      const receipt = own ?? (other && (!sender.provenLocal || other.createKind === null) ? other : null);
      const byReceipt = receipt ? decideFromReceipt(db, S, qitemId, sender, receipt) : null;
      if (byReceipt) {
        if (!sender.provenLocal || own) return byReceipt;
        return byReceipt.kind === "refuse"
          ? { ...byReceipt, message: `${byReceipt.message.replace(/\.?$/, ".")} ${RECEIPT_MATCH_UNCHECKED_NOTE}`, matchUnchecked: true }
          : { ...byReceipt, matchUnchecked: true };
      }
    }

    // The holder and the marker origin may name the same host: the sender only has to differ from both.
    const provenDistinct = !sender.keepsId && S !== null && holderHere !== null && marker.origin !== null
      && S !== holderHere && S !== marker.origin;
    if (!provenDistinct) return erasedDuplicateRefusal(qitemId, qitemId);
    // Proven distinct work uses the ordinary receipt path. A retry of that delivery keeps its id.
  }
  if (S === null && sender.localCaller) {
    // Today's rules for a local caller whose sender isn't proven: a row with another recorded sender keeps its id; one
    // without, or one a seat created here (this host's id with the local-create digest, and no cross-host tag), takes the
    // ordinary retry rule, as on main.
    if (pulled.erasedDuplicate !== null) return erasedDuplicateRefusal(qitemId, pulled.erasedDuplicate);
    const createdHere = origin !== null && sender.selfHostId !== null && origin.senderHostId === sender.selfHostId
      && origin.digest === LOCAL_CREATE_ORIGIN_DIGEST && !rowCameFromAnotherHost(db, qitemId);
    if (origin !== null && !createdHere) {
      return { kind: "refuse", code: "qitem_id_held", message: `qitem ${qitemId} is already a row here from ${origin.senderHostId}; this create from a caller whose sender isn't proven can't be shown to be the same work, so it was not saved and the existing row is unchanged` };
    }
    return { kind: "as-is", possibleDuplicateOf: pulled.possibleDuplicateOf };
  }
  // This sender's own row under its id answers first.
  // #4345 item 10: under this host's own id two creates can arrive, a seat's on this host and a relay that names this host.
  // They are different work: each finds only its own row under the id or its own receipt, and otherwise moves to a new id.
  // A row's origin tells them apart: a seat's records the local-create marker, a relay's its payload digest. A row that is
  // itself a moved item is neither's under this id. What was recorded before this host told them apart (a row without a
  // digest, a receipt without a kind) keeps today's rule, and the answer says the match couldn't be checked.
  const seat = pushReceiptKind(sender) === "seat";
  let originUnchecked = false;
  if (S !== null && rowHere && holderHere === S) {
    if (holderHere !== sender.selfHostId) return { kind: "as-is", possibleDuplicateOf: [] };
    const digest = origin!.digest;
    const movedHere = isMovedItem(db, qitemId);
    const rowKind = selfRowKind(db, qitemId, digest);
    if (seat) {
      // A seat's row the seat's create keeps, unless it is itself a moved item: under its new id it is neither side's.
      if (rowKind === "seat" && !movedHere) return { kind: "as-is", possibleDuplicateOf: [] };
      if (rowKind === "unknown") return { kind: "as-is", possibleDuplicateOf: [], originUnchecked: true };
      // A relay's row (or a relay's moved item): the seat's create is other work, found by its own receipt or moved below.
      // Beside an older push receipt without a kind and no seat receipt, which create made that receipt isn't known: the
      // create keeps today's answer, the row under its id, and says the match couldn't be checked; nothing new is refused.
      // So does a pull receipt that adopted this same row under its id (no kind, pointing at the id itself): today the
      // seat's create is answered by that row, not compared with the pull's payload. Beside a seat's own moved item, a
      // receipt with no kind for its id (a pull from an entry that reports this host's id) may be the seat's create too,
      // so the create keeps main's answer there as well, against the row under the id, and nothing new is refused.
      if (receiptIfTable(db, S, qitemId, true) === null) {
        const older = receiptIfTable(db, S, qitemId);
        if (older && (unkindedPush(older)
          || (older.createKind === null && (older.localQitemId === qitemId || (rowKind === "seat" && movedHere))))) {
          return { kind: "as-is", possibleDuplicateOf: [], originUnchecked: true };
        }
      }
    } else {
      // The relay's own row, unless a receipt already maps its id (its earlier copy moved, which the receipt answers).
      if (rowKind === "relay" && !movedHere && receiptIfTable(db, S, qitemId) === null) return { kind: "as-is", possibleDuplicateOf: [] };
      if (rowKind === "unknown") originUnchecked = true;
    }
  }
  // This sender's item already here under another local id: by pull, or a push moved to a new id. A seat's create has its
  // own receipt; one with no kind (written before receipts had one, or a pull receipt, which never has one) may be the
  // seat's or a relay's, and answers either, as today.
  let receipt = receiptIfTable(db, S, qitemId, seat);
  if (seat && receipt === null) {
    const unkinded = receiptIfTable(db, S, qitemId);
    if (unkinded && unkinded.createKind === null) receipt = unkinded;
  }
  // When a receipt answers, it alone says whether the match was checked: a kinded receipt is the create's own.
  if (receipt && S !== null && S === sender.selfHostId) originUnchecked = seat ? receipt.createKind === null : unkindedPush(receipt);
  const note = originUnchecked ? ` ${originUncheckedMessage(qitemId)}` : "";
  if (receipt) {
    const local = receipt.localQitemId;
    if (erasedWork(db, local)) {
      return { kind: "refuse", code: "qitem_erased", localQitemId: local, message: `qitem ${qitemId} from ${S} arrived here before as ${local}, whose work was erased; erased work isn't created again, and this write was not saved.${note}` };
    }
    if (!db.prepare(`SELECT 1 FROM queue_items WHERE qitem_id = ?`).get(local)) {
      return { kind: "refuse", code: "pull_receipt_conflict", localQitemId: local, message: `qitem ${qitemId} from ${S} arrived here before as ${local}, which is no longer on this host; no second row was made.${note}` };
    }
    if (receipt.senderEntry === PUSH_RECEIPT_ENTRY) return { kind: "retry-at", localQitemId: local, ...(originUnchecked ? { originUnchecked } : {}) };
    return receipt.digest === sender.digest ? { kind: "answer", localQitemId: local, ...(originUnchecked ? { originUnchecked } : {}) } : {
      kind: "refuse", code: "pull_receipt_conflict", localQitemId: local,
      message: `qitem ${qitemId} from ${S} was already accepted here by pull as ${local}, with a different payload; no second row was made${note ? `.${note}` : ""}`,
    };
  }
  if (pulled.erasedDuplicate !== null) return erasedDuplicateRefusal(qitemId, pulled.erasedDuplicate);
  // An unrecorded row can take an ordinary local retry when it has no evidence of coming from another host.
  const targetsLocalRow = rowHere && holderHere === null && sender.provenLocal && !rowCameFromAnotherHost(db, qitemId);
  // An erased id: its own sender's (or one that can't be told apart) isn't made again; another known sender's work is
  // its own, and moves to a new id.
  if (marker && !(targetsLocalRow && kind === "staged-pull")) {
    const differentSender = S !== null && marker.origin !== null && marker.origin !== S && !sender.keepsId;
    if (!differentSender) {
      if (kind === "staged-pull") return { kind: "refuse", code: "qitem_erased", message: erasedStagedCreateMessage(qitemId) };
      return { kind: "refuse", code: "qitem_erased", message: marker.origin !== null && marker.origin === S
        ? `qitem ${qitemId} from ${S} was erased on this host; erased work isn't created again, and this write was not saved`
        : marker.origin === null
          ? `qitem ${qitemId} was erased on this host (erased id, unknown origin): this create can't be shown to be other work, so it was not saved`
          : S === null
            // The origin is known; only this create's sender isn't.
            ? `qitem ${qitemId} was erased on this host (erased work from ${marker.origin}); this create's sender is unknown, so it can't be shown to be other work, and it was not saved`
            : `qitem ${qitemId} was erased on this host (erased work from ${marker.origin}); this create must keep its id, so it was not saved` };
    }
    // A known stage marker does not say whether this sender's work matches the surviving row.
    if (!rowHere || kind !== "staged-pull") return { kind: "reassign", possibleDuplicateOf: pulled.possibleDuplicateOf, erasedOther: true };
  }
  if (!rowHere || targetsLocalRow) return { kind: "as-is", possibleDuplicateOf: pulled.possibleDuplicateOf };
  const holder = holderHere;
  if (sender.keepsId) {
    return { kind: "refuse", code: "qitem_id_held", message: `qitem ${qitemId} is already a row here from ${holder ?? "a sender that wasn't recorded"}; this create keeps its id, so it was not saved and the existing row is unchanged` };
  }
  // Another sender's work, or work whose sender can't be told apart from this one: both arrive. When either sender is
  // unknown, the row under this id may be the same work, and is reported as a possible duplicate.
  const possible = S === null || holder === null ? [qitemId, ...pulled.possibleDuplicateOf] : pulled.possibleDuplicateOf;
  // A possible earlier delivery whose content was erased here (the row under this id, scrubbed) may be this item: erased
  // work isn't stored again under a new id, as a pull isn't.
  const erasedPossible = possible.find((localId) => erasedWork(db, localId));
  if (erasedPossible) return erasedDuplicateRefusal(qitemId, erasedPossible);
  return { kind: "reassign", possibleDuplicateOf: [...new Set(possible)], erasedOther: false, ...(originUnchecked ? { originUnchecked } : {}) };
}

/**
 * The local item that holds a sender's item here (#3269): the row under the sender's id when that row's recorded sender is
 * this one, or its receipt (a pull, or a push moved to a new id). `present` says whether that item is still a row here.
 * null when nothing here is that sender's item with that id. Under this host's own id there are two creates (#4345 item
 * 10), a seat's and a relay naming this host, each with its own row or receipt: `provenLocal` picks the seat's (true) or
 * the relay's (false). A push receipt recorded before receipts had a kind may be either: it answers the seat when the
 * seat has nothing of its own, and the relay side gets nothing for an id it names; a row without a digest is the seat
 * side's only, as the seat's create takes it and a relay's create moves from it. Without `provenLocal`, more than one
 * candidate names a second one (`ambiguousWith`), so a caller never takes one for another.
 */
export function senderLocalItem(db: Database.Database, qitemId: string, senderHostId: string, provenLocal?: boolean):
  { localQitemId: string; present: boolean; ambiguousWith?: string } | null {
  const has = (id: string) => !!db.prepare(`SELECT 1 FROM queue_items WHERE qitem_id = ?`).get(id);
  const origin = itemOrigin(db, qitemId);
  const ownRow = origin?.senderHostId === senderHostId && has(qitemId);
  const receipt = receiptIfTable(db, senderHostId, qitemId);
  const found = (id: string | undefined, ambiguousWith?: string) => id === undefined ? null
    : { localQitemId: id, present: has(id), ...(ambiguousWith !== undefined ? { ambiguousWith } : {}) };
  if (senderHostId !== selfHostIdOf(db)) {
    if (ownRow && receipt && receipt.localQitemId !== qitemId) {
      return provenLocal === undefined ? found(qitemId, receipt.localQitemId) : found(provenLocal ? qitemId : receipt.localQitemId);
    }
    return found(ownRow ? qitemId : receipt?.localQitemId);
  }
  // Picked as decidePush picks for each create, so a retry, a reply and a by-id write reach the same item: a seat takes
  // its row (or an unclassified one, which a seat's create keeps), else its own receipt, else a receipt without a kind; a
  // relay (or a pull) takes its receipt, else its own unmoved relay row, never an unclassified one (its create moves),
  // and nothing for an id that an unclassified record names.
  const rowKind = ownRow ? selfRowKind(db, qitemId, origin!.digest) : null;
  const movedHere = ownRow && isMovedItem(db, qitemId);
  const seatReceipt = receiptIfTable(db, senderHostId, qitemId, true);
  // Beside a relay's row, a push receipt without a kind (and no seat receipt) leaves the seat's create on that row, as
  // today, so the seat side reads it there too. Under a known moved item's id, a seat's create arrives with its own
  // seat receipt (#4658 follow-up), which the seat side takes, as that create's retry does; before such a create, it
  // reads the row.
  const seatItem = seatReceipt && knownMovedItem(db, qitemId) ? seatReceipt.localQitemId
    : rowKind === "seat" || rowKind === "unknown" ? qitemId
    : seatReceipt?.localQitemId ?? (receipt && unkindedPush(receipt) ? rowKind === "relay" ? qitemId : receipt.localQitemId : undefined);
  const relayItem = receipt?.localQitemId ?? (rowKind === "relay" && !movedHere ? qitemId : undefined);
  // A relay's reference to an id something unclassified names links nothing: an unknown kind may be the seat's. A relay's
  // or a pull's own receipt for the id still names its item, as in resolvePulledReference.
  if (provenLocal === false && !provenRelayReceipt(receipt) && unclassifiedUnderSelf(db, qitemId, senderHostId)) return null;
  if (provenLocal !== undefined) return found(provenLocal ? seatItem : relayItem);
  const all = [...new Set([ownRow ? qitemId : undefined, seatReceipt?.localQitemId, receipt?.localQitemId].filter((id): id is string => id !== undefined))];
  return found(all[0], all[1]);
}

/**
 * #4658 follow-up: whether the row under this id is itself a moved item whose receipt says whose create it was (a seat's
 * or a relay's, or a pull). Such an item is that create's work, never a create sent under its new id. One moved by a push
 * receipt without a kind is from before this host told the two creates apart, and its read-back answers as before.
 */
export function knownMovedItem(db: Database.Database, qitemId: string): boolean {
  return isMovedItem(db, qitemId) && selfRowKind(db, qitemId, null) !== "unknown";
}

/**
 * #4345 item 10: whether the item the seat side reads under this host's own id (`senderLocalItem` with `provenLocal`)
 * is the seat's by a record that says so: the seat's row under the id, or a seat receipt. An item reached through a
 * record from before this host told the two creates apart (a row without a digest, a push receipt without a kind, or
 * a relay's row beside one) can't be shown to be the seat's, so a lost create's read-back doesn't confirm from it. Nor
 * does a moved item under its new id: it is the work of the create that moved, not of a create sent under that id.
 */
export function seatItemProven(db: Database.Database, qitemId: string, senderHostId: string, localQitemId: string): boolean {
  const origin = itemOrigin(db, qitemId);
  if (localQitemId === qitemId && origin?.senderHostId === senderHostId && selfRowKind(db, qitemId, origin.digest) === "seat"
    && !isMovedItem(db, qitemId)) return true;
  return receiptIfTable(db, senderHostId, qitemId, true)?.localQitemId === localQitemId;
}

/**
 * #4345: items here under an id that may be this item from the same machine after its host id changed, named for
 * information only. `declaredSender` is the host id a registry entry declares for this item's sender (a pull from an
 * entry whose sender reported another id): that host's own item under the id. `pullEntries` are the registry entries
 * that declare this item's sender (a push): items pulled under the id through them from a sender that reported another
 * id. A declared hostId doesn't prove that two items are the same work (a stale entry can point at another machine), so
 * nothing is merged, acknowledged or refused because of it. Only rows still here, other than `except`.
 */
export function possibleMatchesUnderId(db: Database.Database, qitemId: string, except: string,
  match: { declaredSender: string } | { sender: string; pullEntries: string[] }): string[] {
  const has = (id: string) => !!db.prepare(`SELECT 1 FROM queue_items WHERE qitem_id = ?`).get(id);
  let ids: string[];
  if ("declaredSender" in match) {
    const own = senderLocalItem(db, qitemId, match.declaredSender);
    ids = own ? [own.localQitemId, ...(own.ambiguousWith ? [own.ambiguousWith] : [])] : [];
  } else {
    const entries = new Set(match.pullEntries);
    ids = receiptsUnderId(db, qitemId)
      .filter((r) => entries.has(r.senderEntry) && r.senderHostId !== null && r.senderHostId !== match.sender)
      .map((r) => r.localQitemId);
  }
  return [...new Set(ids)].filter((id) => id !== except && has(id));
}

/** The advisory a by-id write answers with (#3269): the id it wrote when that isn't the id asked for, or the other items
 *  that arrived under the id asked for. */
export interface ByIdWriteAdvisory { code: "qitem_id_reassigned" | "other_items_under_id"; message: string; localQitemId?: string; localQitemIds?: string[] }

/**
 * Where a by-id write from another host goes here (#3269), following main: a write reaches the row under the id, except
 * that a proven sender's write reaches its own item. It is never refused because of another sender's items.
 * - `sender` a host id: the caller's sender. Its own item is written: the row under the id when that is its, or the item
 *   it was moved to, answered with the id used (`qitem_id_reassigned`). Its own item recorded here but gone is not
 *   found: the row under the id is another sender's. Two items of its own under the id stay a refusal
 *   (`sender_item_ambiguous`): neither can be shown to be the one meant. A caller with no item under the id writes the
 *   row there.
 * - `sender` null: the caller can't name its sender. It writes the row under the id.
 * - `sender` undefined: an older caller, as before.
 * A write to the row under the id names the other items that arrived under it (`other_items_under_id`), so the agent can
 * see a possible mix-up.
 */
export function byIdWriteTarget(db: Database.Database, qitemId: string, sender: string | null | undefined):
  | { qitemId: string; advisory?: ByIdWriteAdvisory }
  | { error: "sender_item_ambiguous" | "qitem_not_found"; status: 409 | 404; message: string; localQitemId?: string; localQitemIds?: string[] } {
  if (sender === undefined) return { qitemId };
  const ids = (list: string[]) => [...new Set(list)];
  let holder = false;
  if (sender !== null) {
    const own = senderLocalItem(db, qitemId, sender);
    holder = !!own;
    if (own?.ambiguousWith) {
      const candidates = ids([own.localQitemId, own.ambiguousWith]);
      return { error: "sender_item_ambiguous", status: 409, localQitemIds: candidates,
        message: `${sender} has more than one item under ${qitemId} here: ${candidates.join(", ")}. Nothing was changed. Act on one by its id here, on this host.` };
    }
    if (own && !own.present) {
      return { error: "qitem_not_found", status: 404, ...(own.localQitemId !== qitemId ? { localQitemId: own.localQitemId } : {}),
        message: own.localQitemId !== qitemId
          ? `${sender}'s item ${qitemId} arrived here as ${own.localQitemId}, which is no longer on this host; ${qitemId} here is other work. Nothing was changed.`
          : `${sender}'s item ${qitemId} is no longer on this host. Nothing was changed.` };
    }
    if (own && own.localQitemId !== qitemId) {
      return { qitemId: own.localQitemId, advisory: { code: "qitem_id_reassigned", localQitemId: own.localQitemId,
        message: `${sender}'s item ${qitemId} is ${own.localQitemId} on this host; the write went to ${own.localQitemId}. ${qitemId} here is other work.` } };
    }
  }
  // The other items that arrived under the id, still here: reported, never refused.
  const present = (id: string) => !!db.prepare(`SELECT 1 FROM queue_items WHERE qitem_id = ?`).get(id);
  const others = ids(receiptsUnderId(db, qitemId).map((r) => r.localQitemId)).filter((id) => id !== qitemId && present(id));
  if (others.length === 0) return { qitemId };
  return { qitemId, advisory: { code: "other_items_under_id", localQitemIds: others,
    message: `Other items sent with ${qitemId} are here as ${others.join(", ")}; this write went to the row ${qitemId}${holder ? `, ${sender}'s own` : sender ? `, which can't be shown to be ${sender}'s` : ""}. If you meant one of them, act on it by its id here, on this host.` } };
}

function receiptsUnderId(db: Database.Database, qitemId: string): Array<{ localQitemId: string; senderHostId: string | null; senderEntry: string }> {
  try {
    return db.prepare(`SELECT local_qitem_id AS localQitemId, sender_host_id AS senderHostId, sender_entry AS senderEntry FROM queue_pull_receipts WHERE remote_qitem_id = ? ORDER BY accepted_at, local_qitem_id`)
      .all(qitemId) as Array<{ localQitemId: string; senderHostId: string | null; senderEntry: string }>;
  } catch (err) {
    if (err instanceof Error && /no such table: queue_pull_receipts/.test(err.message)) return [];
    throw err;
  }
}


/** The receipt entry a pushed item moved to a new local id is recorded under (a registry entry id is never empty). */
export const PUSH_RECEIPT_ENTRY = "";

/** The digest recorded with the origin of a row a seat created on this host (a proven local create). It is never a
 *  payload digest, so a pull never matches it; it tells this host's own creates from origins recorded without a digest
 *  (an unpublished build's, carried over by migration 206), whose history isn't known. */
export const LOCAL_CREATE_ORIGIN_DIGEST = "local-create";

/** A receipt for (sender, id), a seat's own when `seat`; a database without the table (an older fixture) has none. */
function receiptIfTable(db: Database.Database, senderHostId: string | null, qitemId: string, seat = false): PullReceipt | null {
  try {
    return getPullReceipt(db, senderHostId, qitemId, seat);
  } catch (err) {
    if (err instanceof Error && /no such table: queue_pull_receipts/.test(err.message)) return null;
    throw err;
  }
}

/** What this sender's receipt for the id decides: the item is answered where it is, unless its work was erased or it is
 *  no longer a row here. */
function decideFromReceipt(db: Database.Database, S: string | null, qitemId: string, sender: PushSender, receipt: PullReceipt): Extract<PushDecision, { kind: "retry-at" | "answer" | "refuse" }> {
  const local = receipt.localQitemId;
  if (erasedWork(db, local)) {
    return { kind: "refuse", code: "qitem_erased", localQitemId: local, message: `qitem ${qitemId} from ${S} arrived here before as ${local}, whose work was erased; erased work isn't created again, and this write was not saved` };
  }
  if (!db.prepare(`SELECT 1 FROM queue_items WHERE qitem_id = ?`).get(local)) {
    return { kind: "refuse", code: "pull_receipt_conflict", localQitemId: local, message: `qitem ${qitemId} from ${S} arrived here before as ${local}, which is no longer on this host; no second row was made` };
  }
  if (receipt.senderEntry === PUSH_RECEIPT_ENTRY) return { kind: "retry-at", localQitemId: local };
  return receipt.digest === sender.digest ? { kind: "answer", localQitemId: local } : {
    kind: "refuse", code: "pull_receipt_conflict", localQitemId: local,
    message: `qitem ${qitemId} from ${S} was already accepted here by pull as ${local}, with a different payload; no second row was made`,
  };
}

function erasedDuplicateRefusal(qitemId: string, localId: string): PushDecision {
  return { kind: "refuse", code: "qitem_erased", localQitemId: localId, message: `qitem ${qitemId} may be the item accepted here as ${localId}, whose work was erased; erased work isn't created again, and this write was not saved` };
}

export function rowCameFromAnotherHost(db: Database.Database, qitemId: string): boolean {
  const row = db.prepare(`SELECT tags FROM queue_items WHERE qitem_id = ?`).get(qitemId) as { tags: string | null } | undefined;
  try {
    return !!row?.tags && (JSON.parse(row.tags) as unknown[]).includes("cross-host");
  } catch {
    return false;
  }
}

/** Whether two decisions for one create are the same (the route's first decision, and the one inside its transaction). */
export function samePushDecision(a: PushDecision, b: PushDecision): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Records a pushed item moved to a new local id: its receipt (sender's id -> local id) with the create it was (`kind`),
 *  and its sender when known. A relay's receipt names that sender's item, so earlier replies pulled from the sender that
 *  name it are linked (#4345); `replyTo` is the pushed item's own, as mapped here. A seat's create is no pulled item's. */
export function recordPushReceipt(db: Database.Database, localQitemId: string, remoteQitemId: string, senderHostId: string | null, digest: string, now: Date = new Date(),
  replyTo: string | null = null, kind: PushReceiptKind = "relay"): void {
  db.prepare(`INSERT INTO queue_pull_receipts (local_qitem_id, sender_entry, remote_qitem_id, digest, sender_host_id, accepted_at, create_kind) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(localQitemId, PUSH_RECEIPT_ENTRY, remoteQitemId, digest, senderHostId, now.toISOString(), kind);
  if (senderHostId !== null) recordItemOrigin(db, localQitemId, senderHostId, digest, now);
  if (kind === "relay") linkEarlierReplies(db, senderHostId, remoteQitemId, localQitemId, replyTo);
}

/** A pushed item kept under its sender's id: its origin names that sender, so earlier replies pulled from that sender
 *  that wait for this id are linked to it, as a receipt would link them (#4345). Called inside the create's transaction,
 *  only when the sender is proven (the daemon that relayed the push, or the one that minted its id). */
export function linkRepliesToPushedItem(db: Database.Database, qitemId: string, senderHostId: string, replyTo: string | null): void {
  linkEarlierReplies(db, senderHostId, qitemId, qitemId, replyTo);
}

/** A new local id for an item that moves off its sender's id. */
export function newLocalQitemId(): string {
  return newPulledQitemId();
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
 * A human update this sender's pull delivered before the item it answers was dropped from its replyTo, tagged
 * `pull-reply-to-unresolved:<id>`, and recorded as waiting for that id (#4345). When this sender's receipt for the id is
 * written (a pull that accepts it, or adopts the row this sender pushed with it, or a push of it moved to a new id), the
 * waiting replies are linked to it in that transaction, and their records go. So are they when this sender pushes the
 * item under its own id (linkRepliesToPushedItem). Only replies this sender's own pulls recorded are linked, never from
 * an equal id or from tags. A row the item's own reply chain already reaches is left unlinked, so no link closes a cycle
 * (the item itself included); `itemReplyTo` is the item's own replyTo when its row isn't written yet. Each link adds a
 * note to the reply's history, in its current state, so the history shows when it gained its parent; readers that list
 * state changes skip it (replyLinkedNoteSql). Nothing is sent:
 * the note wakes and notifies no one, the notification the reply already got stays as it was, and the tag stays as the
 * record that the reply arrived first. A database without the table links nothing.
 */
function linkEarlierReplies(db: Database.Database, senderHostId: string | null, remoteQitemId: string, localQitemId: string,
  itemReplyTo: string | null = null): void {
  if (senderHostId === null) return;
  try {
    const waiting = db.prepare(`SELECT local_qitem_id FROM queue_pull_unresolved_replies WHERE sender_host_id = ? AND remote_parent_id = ?`)
      .all(senderHostId, remoteQitemId) as Array<{ local_qitem_id: string }>;
    if (waiting.length === 0) return;
    // The item's reply chain, read once; each waiting reply is then written by its own key.
    const chain = new Set((db.prepare(
      `WITH RECURSIVE chain(id) AS (
         SELECT value FROM json_each(?)
         UNION SELECT q.reply_to FROM queue_items q JOIN chain ON q.qitem_id = chain.id WHERE q.reply_to IS NOT NULL)
       SELECT id FROM chain`,
    ).all(JSON.stringify(itemReplyTo ? [localQitemId, itemReplyTo] : [localQitemId])) as Array<{ id: string }>).map((row) => row.id));
    const link = db.prepare(`UPDATE queue_items SET reply_to = ? WHERE qitem_id = ? AND reply_to IS NULL AND human_intent = 'update'`);
    const done = db.prepare(`DELETE FROM queue_pull_unresolved_replies WHERE local_qitem_id = ?`);
    const stateOf = db.prepare(`SELECT state FROM queue_items WHERE qitem_id = ?`);
    let history: QueueTransitionLog | null = null;
    for (const { local_qitem_id: replyId } of waiting) {
      if (chain.has(replyId) || link.run(localQitemId, replyId).changes === 0) continue;
      done.run(replyId);
      const { state } = stateOf.get(replyId) as { state: string };
      (history ??= new QueueTransitionLog(db)).append({ qitemId: replyId, state, actorSession: REPLY_LINKED_NOTE_ACTOR,
        transitionNote: `${REPLY_LINKED_NOTE_PREFIX} ${localQitemId}, which arrived after it (the sender's ${remoteQitemId}); nothing was sent` });
    }
  } catch (err) {
    if (err instanceof Error && /no such table: queue_pull_unresolved_replies/.test(err.message)) return;
    throw err;
  }
}

/**
 * What this host already holds under a pulled item's id, in the transaction that answers it. A row this sender pushed
 * that is adopted as this item gets this sender's pull receipt there too (#4345), so the answer and the receipt always
 * agree: a retry after a lost acknowledgement finds that acceptance from the receipt even once the row is erased, and
 * nothing is made again.
 */
function settlePriorUse(repo: QueueRepository, input: AcceptInput): PriorUse {
  const prior = priorUse(repo, input);
  if ("answer" in prior && prior.adopted !== undefined) {
    repo.db.prepare(
      `INSERT INTO queue_pull_receipts (local_qitem_id, sender_entry, remote_qitem_id, digest, sender_host_id, accepted_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(prior.adopted, input.senderEntry, input.remoteQitemId, input.digest, input.senderHostId, (input.now ?? new Date()).toISOString());
    linkEarlierReplies(repo.db, input.senderHostId, input.remoteQitemId, prior.adopted);
  }
  return prior;
}

/**
 * Accept one pulled item with the ordinary queue create (its validation, event and wake). The receipt is inserted inside
 * the create's own transaction, before the row, so both commit or neither does. An item this sender delivered before
 * (a receipt, or a row it pushed) makes no row and no notification, and the caller acknowledges again.
 */
export async function acceptPulledItem(repo: QueueRepository, input: AcceptInput): Promise<PullAcceptResult> {
  const prior = repo.db.transaction(() => settlePriorUse(repo, input))();
  if ("answer" in prior) return prior.answer;
  const localQitemId = newPulledQitemId();
  let created: boolean | undefined;
  try {
    // A pulled row keeps everything but OpenRig's own tags (withoutReservedTags): it arrives, never refused for them.
    const item = await repo.create({ ...input.create, qitemId: localQitemId, tags: withoutReservedTags(input.create.tags) }, () => {
      // Checked again inside the create's own transaction: this sender's push or pull of the same id may have landed
      // since, or another row or receipt with the id that changes what is reported.
      const now = priorUse(repo, input);
      if ("answer" in now || now.possibleDuplicateOf.join("\n") !== prior.possibleDuplicateOf.join("\n")) throw new PriorUseChanged();
      repo.db.prepare(
        `INSERT INTO queue_pull_receipts (local_qitem_id, sender_entry, remote_qitem_id, digest, sender_host_id, accepted_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(localQitemId, input.senderEntry, input.remoteQitemId, input.digest, input.senderHostId, (input.now ?? new Date()).toISOString());
      // A reply naming its own id would wait for itself, and one whose parent this sender's receipt already names (a parent
      // that is gone) for a receipt never written again; a database without the table records nothing.
      if (input.unresolvedReplyTo !== undefined && input.senderHostId !== null && input.unresolvedReplyTo !== input.remoteQitemId
        && !getPullReceipt(repo.db, input.senderHostId, input.unresolvedReplyTo)) {
        try {
          repo.db.prepare(`INSERT INTO queue_pull_unresolved_replies (local_qitem_id, sender_host_id, remote_parent_id) VALUES (?, ?, ?)`)
            .run(localQitemId, input.senderHostId, input.unresolvedReplyTo);
        } catch (err) {
          if (!(err instanceof Error && /no such table: queue_pull_unresolved_replies/.test(err.message))) throw err;
        }
      }
      linkEarlierReplies(repo.db, input.senderHostId, input.remoteQitemId, localQitemId, input.create.replyTo ?? null);
    }, (value) => { created = value; });
    if (created !== true) {
      // A primary-key absorb returned some other row: nothing of ours was written (the receipt rolled back with it).
      throw new QueueRepositoryError("pull_local_id_collision", `local id ${localQitemId} already existed; nothing was accepted, retry the pull`);
    }
    return { outcome: "accepted", localQitemId, item, ...(prior.possibleDuplicateOf.length > 0 ? { possibleDuplicateOf: prior.possibleDuplicateOf } : {}) };
  } catch (err) {
    if (err instanceof PriorUseChanged) {
      // Decided again from what is there now; the next pull retries an item this call didn't settle.
      const now = repo.db.transaction(() => settlePriorUse(repo, input))();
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
          AND NOT ${ERASED_FOR_STAGED}
        GROUP BY source_session, receiver ORDER BY source_session, receiver`,
    ).all(selfHostIdOf(db)) as StagedPullGroup[];
  } catch (err) {
    // Only a missing table means nothing is staged; any other failure is the sweep's to report.
    if (err instanceof Error && /no such table: queue_pull_staged/.test(err.message)) return [];
    throw err;
  }
}
