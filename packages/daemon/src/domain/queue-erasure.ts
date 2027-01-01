import { OutboxHandler } from "./outbox-handler.js";
import { redactCoreAppSubmissions } from "./core-app-access.js";
import { eraseExecRunEvents } from "./exec-run-events.js";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, openSync, readSync, statSync } from "node:fs";
import type Database from "better-sqlite3";
import type { EventBus } from "./event-bus.js";
import { isOpenRigSender, OPENRIG_SENDER } from "../lib/pane-envelope.js";
import { KEPT_HANDOFF_NOTE_PREFIX } from "./queue-transition-log.js";
import { REPLY_TO_CHOICE_ACTOR } from "./reply-to-choice.js";
import { noteEventsRewritten } from "./event-rewrites.js";
import { awaitingStagedPulls, awaitingStagedPullsOf, removeAwaitingStagedPulls, selfHostIdOf } from "./queue-pull.js";
import { REPLY_LINKED_NOTE_PREFIX, replyLinkedNoteSqlFor } from "./queue-transition-log.js";
import { QueueWakeRepository } from "./queue-wake-repository.js";
import { WatchdogJobsRepository } from "./watchdog-jobs-repository.js";

/**
 * Queue erasure: the maintained way to remove queue content, for closed-work retention and account deletion on a
 * daemon that serves several accounts. Two actions on a queue row:
 * - scrub: the row's content is removed and the row stays, content-free, with its id, endpoints, state and times
 *   (`content_erased_at` set). The create path's retry identity still finds it, so a retried create makes no new work.
 *   A later note, summary or reclose makes it eligible again.
 * - delete: the row and everything linked to it go. Only its id is kept, in `queue_erased_ids` (no endpoints, no
 *   content), and the create path refuses that id (`qitem_erased`). Native delivery receipts additionally retain
 *   opaque custody tombstones (IDs, run order, binding hash and erased marker), with no native payload or result:
 *   their deletion would permit blind replay or sequence reuse. Legacy outbox deletion stays physical.
 * The row's own copies follow it: its transitions, live and archived; events whose payload names it; its
 * mission-control audit rows. Copies another party holds (outbox and inbox entries, stream reader actions and
 * dispositions) go only when they're the owner's: both endpoints the account's (members scope) or the row's own
 * (other scopes). Others are kept and reported. OpenRig's own sessions (`daemon@kernel`, `system:*`), which send its
 * wakes and notices, are no one's: a row, copy or entry is judged by its other sessions, and needs one of them.
 *
 * Scope is exact. Account deletion takes the account's recorded membership (exact session names): a row between two
 * members, or between a member and OpenRig, is deleted, whatever its state; a row with one member endpoint and the
 * other outside the account is reported as mixed and left untouched. Named with the account's rig, it also removes
 * the rig's own records that outlive the rig. An empty membership is accepted only with the rig, for an account rig
 * that never had a session (refuseUnlessNeverHadSession). Routine
 * retention touches only closed rows (done, canceled, denied, handed-off; never failed or open work), aged from the
 * start of their final closed state. A row a workflow still references is reported, never erased.
 *
 * A run selects everything first, then reads the events table once in seq windows to find the events naming each
 * selected row (no index serves a payload match, and one statement over a large table would hold the daemon), then
 * erases batch by batch, yielding between steps. Each batch is one transaction (better-sqlite3 commits a transaction
 * on return and rolls it back on a throw): it rechecks its rows, since anything may have changed them since selection
 * (a reopened row is open work again; a rerouted one may no longer be the account's), writes their ledger lines, then
 * changes their events, copies and rows. A row an unreadable event names is kept, so reruns keep reporting it. With a
 * ledger, a batch's lines carry its id, the database records that id in the batch's own transaction, and a commit line
 * follows the commit (an abort line a rollback), so a replay after a restore applies exactly what committed. A run
 * that stops, by its batch limit or an error, returns only what it committed; a rerun picks up the rest.
 */

/** The closed states routine retention may erase. `failed` stays out: account deletion covers it. */
export const CLOSED_QUEUE_STATES = ["done", "canceled", "denied", "handed-off"] as const;
/** The closure reasons whose closure_target names a successor; for the others it can be a reason or note. */
const ID_CLOSURE_REASONS = ["handed_off_to", "superseded"] as const;
/** A successor as a closure target names it: a session address, or a queue id (either with a host suffix). */
const ADDRESS_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]*@[A-Za-z0-9._-]+(?:@[A-Za-z0-9._-]+)?$/;
const QITEM_SHAPE = /^qitem-[A-Za-z0-9._-]+(?:@[A-Za-z0-9._-]+)?$/;

/** What a scrub keeps of an address, for a closure target and for a delivery record alike: a session address that fits the length limit. */
function keepsAddress(address: string): boolean {
  return address.length <= 256 && ADDRESS_SHAPE.test(address);
}

/** A scrub keeps a closure target only when it names a successor: closure writes don't constrain the target, so text
 *  under a successor reason is cleared like any other note. */
export function keepsClosureTarget(reason: unknown, target: unknown): boolean {
  return ID_CLOSURE_REASONS.includes(reason as (typeof ID_CLOSURE_REASONS)[number]) && typeof target === "string"
    && (keepsAddress(target) || (target.length <= 256 && QITEM_SHAPE.test(target)));
}

const DESTINATION_DIGEST = /^sha256:[0-9a-f]{64}$/;
const PLAIN_ID_SHAPE = /^qitem-[A-Za-z0-9._-]+$/;
const PLAIN_HOST_SHAPE = /^[A-Za-z0-9._-]+$/;
/** A plain id or host is of the right shape and at most a closure target's length on its own, so an oversized one is a digest, never kept as written. */
const PLAIN_ID = { test: (v: string) => PLAIN_ID_SHAPE.test(v) && v.length <= 256 };
const PLAIN_HOST = { test: (v: string) => PLAIN_HOST_SHAPE.test(v) && v.length <= 256 };

/** A successor id and host a record can hold, checked field by field: each is a plain one (the id is `qitem-` and a name with no `@`, the host
 *  a name with no `@`, and two plain ones joined as a target fit a closure target's length limit) or the digest of one that isn't
 *  (`keptSuccessorFields`). */
export function isKeptSuccessorId(successorId: string, hostId: string): boolean {
  const idOk = PLAIN_ID.test(successorId) || DESTINATION_DIGEST.test(successorId);
  const hostOk = PLAIN_HOST.test(hostId) || DESTINATION_DIGEST.test(hostId);
  if (!idOk || !hostOk) return false;
  return !(PLAIN_ID.test(successorId) && PLAIN_HOST.test(hostId)) || keepsClosureTarget("handed_off_to", `${successorId}@${hostId}`);
}

/** The id and host a record holds for what a receiver answered: the plain ones when a scrub would keep them as a closure target, else the
 *  digest of the one that isn't (or of the id, when the two joined are too long). A delivery that happened is never left out of the history
 *  because of how its target named a successor: the record that stops a retry from closing over a kept state holds a digest, and no
 *  text the target wrote. */
export function keptSuccessorFields(successorId: string, hostId: string): { successor: string; hostId: string } {
  const digest = (value: string) => (DESTINATION_DIGEST.test(value) ? value : `sha256:${createHash("sha256").update(value).digest("hex")}`);
  const successor = PLAIN_ID.test(successorId) ? successorId : digest(successorId);
  const host = PLAIN_HOST.test(hostId) ? hostId : digest(hostId);
  return isKeptSuccessorId(successor, host) ? { successor, hostId: host } : { successor: digest(successorId), hostId: host };
}

/** What a scrub leaves of a destination a delivery record names: the destination when it is an address a closure target keeps, else its
 *  digest, so a retry to the same destination still finds the record and no text a caller wrote is kept. */
export function keptDestination(toSession: string): string {
  return keepsAddress(toSession) || DESTINATION_DIGEST.test(toSession) ? toSession : `sha256:${createHash("sha256").update(toSession).digest("hex")}`;
}

/** How a message names a recorded destination: the name, or, for one a scrub left only as a digest, that its name isn't kept. */
export function keptDestinationLabel(recorded: string): string {
  return DESTINATION_DIGEST.test(recorded) ? "a destination whose name isn't kept" : recorded;
}

/** Whether a record's destination is the destination of a request: the same name, or the digest a scrub left of it. */
export function sameKeptDestination(recorded: string, requested: string): boolean {
  return recorded === requested || recorded === keptDestination(requested);
}

/** The fields of a cross-host handoff's delivery record (#4345): the destination as the receiver accepted it, the host as the request named
 *  it, the id the receiver returned, whether a redirect of the source came after the forward began (`late`: the record is in the history and
 *  reported, but a redirect had already ended its effect), and the receiver's own identity (`receiver`: `self:<id>` for the id the receiver
 *  reported or the registry declares (`selfhash:<sha256 of the whole id>` for an id that form can't hold), `entry:<id>.<digest of its address>` for the registry entry that was resolved, or `entry:digest.<digest of name and address>` when the name doesn't fit that form, "" when there was none), so a retry can tell
 *  whether the same receiver answered. No transition number is stored: a transfer renumbers those. */
export interface KeptHandoffFields { toSession: string; hostId: string; successor: string; late: boolean; receiver: string }

const RECEIVER_IDENTITY = /^(?:(?:self|entry):[A-Za-z0-9._-]{1,200}|selfhash:[0-9a-f]{64})?$/;

/** The note of a delivery record for these fields, or null when they can't be one: the id and host by the rules above, a non-empty
 *  destination, the receiver identity in its form. It is built from the fields and nothing else, so it carries no text the target wrote. */
export function keptHandoffNote(fields: KeptHandoffFields): string | null {
  if (!isKeptSuccessorId(fields.successor, fields.hostId) || fields.toSession.length === 0 || !RECEIVER_IDENTITY.test(fields.receiver)) return null;
  return `${KEPT_HANDOFF_NOTE_PREFIX}${JSON.stringify({ toSession: fields.toSession, hostId: fields.hostId, successor: fields.successor, late: fields.late, receiver: fields.receiver })}`;
}

/** A transition, as far as the record test reads it. */
export interface KeptHandoffCandidate { actorSession: string; identityProvenance?: string | null; closureReason?: string | null; transitionNote?: string | null }

/**
 * THE record test: the fields of a delivery record when this transition is one, else null. It is one when the daemon's own actor wrote
 * it with no identity provenance (a caller's request carries a provenance, even one that claims the daemon's name), with no closure
 * reason, and with a note that is exactly the record's form for fields the writer accepts. Replay, the scrub, the transfer export and
 * the Slack closer reader use this test; the lists that skip a record use the smaller SQL mirror (`keptHandoffRecordSql`).
 */
export function keptHandoffRecordOf(t: KeptHandoffCandidate): KeptHandoffFields | null {
  const note = t.transitionNote;
  if (t.actorSession !== REPLY_TO_CHOICE_ACTOR || (t.identityProvenance ?? null) !== null || (t.closureReason ?? null) !== null || !note?.startsWith(KEPT_HANDOFF_NOTE_PREFIX)) return null;
  try {
    const body = JSON.parse(note.slice(KEPT_HANDOFF_NOTE_PREFIX.length)) as Record<string, unknown>;
    if (typeof body.toSession !== "string" || typeof body.hostId !== "string" || typeof body.successor !== "string" || typeof body.late !== "boolean" || typeof body.receiver !== "string") return null;
    const fields = { toSession: body.toSession, hostId: body.hostId, successor: body.successor, late: body.late, receiver: body.receiver };
    return keptHandoffNote(fields) === note ? fields : null;
  } catch { return null; }
}

/** Whether this transition is one the daemon wrote as a delivery record (its actor, no identity provenance, no closure reason, the record's
 *  note prefix) whose note can't be read as one: the JSON doesn't parse, a required field is missing or of the wrong type, or the note isn't
 *  the record's exact form. Such a transition is not a record (`keptHandoffRecordOf` is null for it), but it is not an absent one either. A
 *  caller's own transition that only looks like one fails the first test, so it is neither. */
export function keptHandoffRecordUnreadable(t: KeptHandoffCandidate): boolean {
  return t.actorSession === REPLY_TO_CHOICE_ACTOR && (t.identityProvenance ?? null) === null && (t.closureReason ?? null) === null
    && !!t.transitionNote?.startsWith(KEPT_HANDOFF_NOTE_PREFIX) && keptHandoffRecordOf(t) === null;
}

/** The note a scrub (and a transfer export of a scrubbed row) leaves on a transition: a delivery record's own note, with its destination as
 *  `keptDestination` leaves it, else nothing. A note with anything more in it is cleared whole, never trimmed into a record. What a record
 *  keeps is the host, the destination (or its digest), the successor id and the receiver identity, so a retry after a scrub still finds
 *  what was delivered, and the source's history doesn't show a state change the record never was. */
export function scrubbedTransitionNote(t: KeptHandoffCandidate): string | null {
  const fields = keptHandoffRecordOf(t);
  return fields ? keptHandoffNote({ ...fields, toSession: keptDestination(fields.toSession) }) : null;
}

export type EraseAction = "scrub" | "delete";
export type EraseScope =
  | { kind: "members"; members: readonly string[]; rig?: string }
  | { kind: "ids"; entries: ReadonlyArray<{ qitemId: string; action: EraseAction; batch?: string;
      /** what the entry names (#3269): a queue row, or a staged pull item that isn't one. A ledger line or report entry says
       *  which, and its replay touches only that kind. An entry with no record (a person's plain id) reaches both. */
      record?: EraseRecord;
      /** a ledger line's erased-id origin (#3269): the host id the marker was written with, or null. A line from before
       *  origins were recorded reads as null. Only a ledger line (it has a batch) carries one. */
      originHostId?: string | null;
      /** a ledger line's erased-id record kind (#4345): what the marker was written as, or null when unknown. A line from
       *  before kinds were written has none, and replays as unknown. */
      markerKind?: EraseRecord | null }>;
      /** an erasure ledger's commit and abort lines: which of its batches committed */
      commits?: ReadonlyArray<{ batch: string; committed: boolean }> }
  | { kind: "routine"; contentDays: number; metadataDays: number };

/** A scope that can't be erased exactly; nothing was written. */
export class EraseRefusal extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export interface EraseOptions {
  /** Transient reader invalidations, published only after an affected batch commits. */
  eventBus?: EventBus;
  scope: EraseScope;
  /** false: report what would be erased and write nothing */
  apply: boolean;
  nowIso: string;
  batchSize?: number;
  /** selection stops after this many pages and the run reports complete: false; a rerun continues */
  maxBatches?: number;
  /** events rows (by seq) read per step of the events walk */
  eventsWindow?: number;
  /** append each erased row's {qitemId, action, record, originHostId, markerKind, reason, erasedAt, batch} here, one JSON line each, before its batch
   *  changes anything, then {batch, committed} once the batch commits or rolls back. The file is opened before the run
   *  writes anything at all */
  ledgerPath?: string;
  /** For a never-member erase: whose host a host-qualified address names. Without it, this database's own host id is
   *  this host and anything else is unknown (so it refuses). */
  classifyHost?: (host: string) => HostClass;
}

type Stage = "ledger" | "select" | "events" | "rows" | "unlinked" | "rig";
type CopyTable = "outbox_entries" | "inbox_entries" | "stream_reader_actions" | "stream_dispositions";
export type EraseGap = { code: "workflow-reference" | "open-successor" | "not-found" | "changed-during-run" | "unreadable-event" | "ledger-unresolved"; qitemId: string };

export interface EraseReport {
  ok: true;
  applied: boolean;
  scope: EraseScope["kind"];
  /** false when the run stopped at maxBatches or on an error; rerun to continue */
  complete: boolean;
  /** Complete with nothing needing further content erasure: no mixed rows/copies, gaps, unreadable events or
   * leftover entries/rig records. Opaque native custody tombstones are intentional and counted separately. */
  clean: boolean;
  /** why the run stopped early, and where; everything listed in qitems was committed before it */
  error?: { stage: Stage; message: string };
  /** rows erased (applied, committed) or that would be (dry run) */
  qitems: Array<{ qitemId: string; action: EraseAction; state: string; record: EraseRecord }>;
  /** members scope: rows with one member endpoint and the other outside the account (OpenRig's own isn't), left
   *  untouched */
  mixed: Array<{ qitemId: string; memberEndpoint: "source" | "destination" }>;
  /** rows not erased, and why: a workflow references them; (ids scope) no such row to scrub; the row changed after
   *  selection so it no longer qualifies (reopened, rerouted out of the account, written to out of its window, or an
   *  absent id created since); or an event naming it can't be read */
  gaps: EraseGap[];
  /** ids scope, delete: rows already gone whose id marker is (re)written; listed once the marker is committed */
  alreadyAbsent: string[];
  /** ids scope, a ledger replay: entries whose batch rolled back, so not replayed */
  skipped?: Array<{ qitemId: string; batch: string }>;
  /** an applied run with a ledger: batches this database recorded as committed whose commit line was missing (lost
   *  after the commit), written now. A batch with neither a line nor a record surfaces only on a replay, as the gap
   *  ledger-unresolved */
  ledger?: { reconciled: string[] };
  /** an erased row's copies held with someone else: mixed (one of their sessions is the owner's) or foreign (none) */
  keptCopies: Array<{ table: CopyTable; id: string; qitemId: string; ownership: "mixed" | "foreign" }>;
  /** events naming a selected row whose payload can't be read: kept, since what they hold can't be inspected. The
   *  rows they name are kept too (gap unreadable-event), so every rerun finds them again until they're resolved */
  unreadableEvents: Array<{ seq: number; qitemIds: string[] }>;
  /** Copies whose content is erased with the rows, or would be. nativeCustodyRetained is the outbox subset kept
   * as opaque native tombstones rather than physically deleted (legacy outbox delete remains physical). */
  linked: { transitions: number; archivedTransitions: number; outbox: number; nativeCustodyRetained?: number; inbox: number; events: number; streamActions: number; missionControl: number };
  /** Members scope: unlinked entries between members, or a member and OpenRig; mixed entries are left. outbox counts physical legacy
   * deletions; nativeCustodyRetained separately counts native content erasure retaining opaque custody. */
  unlinked?: { outbox: number; nativeCustodyRetained?: number; inbox: number; streamItems: number; mixedEntries: number; referencedStreamItems: number };
  /** members scope with rig: whether the rig was found and verified, its records erased and left per table, the
   *  tables whose records can't be counted (an unverified removed rig), and when its erasure completed */
  rig?: { id: string; found: boolean; verified: boolean; erased: Record<string, number>; left: Record<string, number>; unknown: string[];
    completedAt?: string };
  routine?: { contentDays: number; metadataDays: number };
}

const DEFAULT_BATCH = 500;
const DEFAULT_MAX_BATCHES = 10_000;
const DEFAULT_EVENTS_WINDOW = 1_000;
/** Rows erased per transaction. Each one rechecks its rows and rewrites their events, so it's kept smaller than a
 *  selection page: on a 2.4M-event store, 500 rows held the daemon up to 0.5 s, and 100 up to 0.25 s. */
const ROWS_PER_TRANSACTION = 100;

function cutoffIso(nowIso: string, days: number): string {
  const now = new Date(nowIso);
  if (Number.isNaN(now.getTime())) throw new Error(`queue-erasure: invalid nowIso ${JSON.stringify(nowIso)}`);
  // #5282: as in queue-retention, a window past the earliest date JavaScript has keeps everything.
  return new Date(Math.max(-8_640_000_000_000_000, now.getTime() - days * 86_400_000)).toISOString();
}

function yieldToLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

const IDS = "(SELECT value FROM json_each(@ids))";
const MEMBERS = "(SELECT value FROM json_each(@members))";
/** The payload keys a row-naming event uses: queue events name it in qitemId; inbox, workflow and mission-control
 *  events use these others. */
const EVENT_ID_KEYS = ["qitemId", "promotedQitemId", "priorQitemId", "nextQitemId"] as const;
/** The content keys of row-naming events; a scrubbed event keeps its type and ids. closureTarget goes too, unless it
 *  names a successor. project, mission, slice, filedFrom and gates are copies of the row's tags (queue.created and a tag-add's
 *  queue.updated carry them for Live), and so are a filing correction's tagsRemoved and tagsAdded, so they go with the tags the
 *  scrub clears. */
const EVENT_CONTENT_KEYS = ["summary", "reason", "error", "project", "mission", "slice", "missions", "filedFrom", "gates", "tagsRemoved", "tagsAdded"] as const;
/** instr is a cheap prefilter for row-naming events: every id key ends in "temId" (qitemId, promotedQitemId, ...). */
const NAMES_A_ROW = "instr(payload, 'temId') > 0";

class Statements {
  constructor(private readonly db: Database.Database) {}
  private cache = new Map<string, Database.Statement>();
  get(sql: string): Database.Statement {
    let statement = this.cache.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.cache.set(sql, statement);
    }
    return statement;
  }
  count(sql: string, params: Record<string, unknown>): number {
    return (this.get(sql).get(params) as { n: number }).n;
  }
  hasColumn(table: string, column: string): boolean {
    return (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
  }
  /** The reply-link note condition for a transition table of this database (#4345). */
  replyLinkedNote(table: string): string {
    return replyLinkedNoteSqlFor(this.db, table, table);
  }
  private tables: Set<string> | undefined;
  hasTable(name: string): boolean {
    this.tables ??= tableNames(this.db);
    return this.tables.has(name);
  }
}

/** Rows a workflow still references (a step trail, a frontier binding or a failure record point at them by key, or
 *  a live instance's frontier names them): erasing them would break the workflow or its record. */
function workflowReferenced(st: Statements, ids: string[]): Set<string> {
  if (ids.length === 0) return new Set();
  const rows = st.get(`SELECT value AS id FROM json_each(@ids) j WHERE
      EXISTS (SELECT 1 FROM workflow_step_trails WHERE next_qitem_id = j.value OR prior_qitem_id = j.value)
      OR EXISTS (SELECT 1 FROM workflow_frontier_bindings WHERE packet_id = j.value)
      OR EXISTS (SELECT 1 FROM workflow_failure_occurrences WHERE failed_packet_id = j.value OR redrive_packet_id = j.value)
      OR EXISTS (SELECT 1 FROM workflow_instances WHERE status IN ('active', 'waiting')
                  AND current_frontier_json LIKE '%"' || j.value || '"%')`).all({ ids: JSON.stringify(ids) }) as Array<{ id: string }>;
  return new Set(rows.map((row) => row.id));
}

/** How far down a chain of handoffs the hold below looks, as far as the connector follows one (FINAL_ITEM_HOPS). */
const SUCCESSOR_HOPS = 20;

/** Rows that were handed on or replaced with a successor still open, directly or through later handoffs (the rows whose
 *  handed_off_from names them, and theirs, up to 20 hops): the work goes on, and its history can still be read back
 *  through every one of them (a carried network request's refusal walks back through each row it was handed on from).
 *  Routine retention keeps them until that work closes; a person's erase by id and an account deletion don't. */
function openSuccessorHeld(st: Statements, ids: string[]): Set<string> {
  if (ids.length === 0) return new Set();
  const rows = st.get(`WITH RECURSIVE down(root, id, hop) AS (
        SELECT value, value, 0 FROM json_each(@ids)
        UNION ALL
        SELECT down.root, s.qitem_id, down.hop + 1 FROM down JOIN queue_items s ON s.handed_off_from = down.id
          WHERE down.hop < ${SUCCESSOR_HOPS})
      SELECT DISTINCT down.root AS id FROM down JOIN queue_items q ON q.qitem_id = down.id
        WHERE down.hop > 0 AND q.state IN ('pending', 'in-progress', 'blocked')`)
    .all({ ids: JSON.stringify(ids) }) as Array<{ id: string }>;
  return new Set(rows.map((row) => row.id));
}

type Candidate = { qitemId: string; state: string; action: EraseAction; source: string; destination: string };
type Copy = { table: CopyTable; id: string; qitemId: string; sessions: Array<string | null> };
type Current = { qitemId: string; state: string; tsUpdated: string; erasedAt: string | null; source: string; destination: string };

/** The copies of these rows that another party holds, each found through its own indexed link. */
function linkedCopies(st: Statements, ids: string[]): Copy[] {
  const params = { ids: JSON.stringify(ids) };
  const copies = new Map<string, Copy>();
  const collect = (table: CopyTable, sql: string) => {
    for (const row of st.get(sql).all(params) as Array<{ id: string; qitemId: string; a: string | null; b: string | null }>) {
      copies.set(`${table}:${row.id}`, { table, id: String(row.id), qitemId: row.qitemId, sessions: [row.a, row.b] });
    }
  };
  collect("outbox_entries", `SELECT outbox_id AS id, audit_pointer AS qitemId, sender_session AS a, destination_session AS b
      FROM outbox_entries WHERE audit_pointer IN ${IDS}`);
  collect("outbox_entries", `SELECT outbox_id AS id, substr(outbox_id, 13) AS qitemId, sender_session AS a, destination_session AS b
      FROM outbox_entries WHERE outbox_id IN (SELECT 'wake-intent-' || value FROM json_each(@ids))`);
  collect("inbox_entries", `SELECT inbox_id AS id, absorbed_qitem_id AS qitemId, sender_session AS a, destination_session AS b
      FROM inbox_entries WHERE absorbed_qitem_id IN ${IDS}`);
  collect("inbox_entries", `SELECT inbox_id AS id, audit_pointer AS qitemId, sender_session AS a, destination_session AS b
      FROM inbox_entries WHERE audit_pointer IN ${IDS}`);
  collect("stream_reader_actions", `SELECT action_id AS id, work_qitem_id AS qitemId, reader_session AS a, NULL AS b
      FROM stream_reader_actions WHERE work_qitem_id IN ${IDS}`);
  collect("stream_reader_actions", `SELECT action_id AS id, duplicate_of AS qitemId, reader_session AS a, NULL AS b
      FROM stream_reader_actions WHERE duplicate_of IN ${IDS}`);
  collect("stream_dispositions", `SELECT stream_item_id AS id, work_qitem_id AS qitemId, accepted_by AS a, owner_session AS b
      FROM stream_dispositions WHERE work_qitem_id IN ${IDS}`);
  collect("stream_dispositions", `SELECT stream_item_id AS id, effect_qitem_id AS qitemId, accepted_by AS a, owner_session AS b
      FROM stream_dispositions WHERE effect_qitem_id IN ${IDS}`);
  return [...copies.values()];
}

const COPY_KEY: Record<CopyTable, string> = {
  outbox_entries: "outbox_id", inbox_entries: "inbox_id", stream_reader_actions: "action_id", stream_dispositions: "stream_item_id",
};

function eraseCopies(st: Statements, copies: Copy[], action: EraseAction, outbox: OutboxHandler, at: string): void {
  for (const table of Object.keys(COPY_KEY) as CopyTable[]) {
    let keys = copies.filter((copy) => copy.table === table).map((copy) => copy.id);
    if (table === "outbox_entries") {
      const native = keys.filter(id => outbox.eraseRunner(id, at));
      // Native-only opaque custody survives physical deletion. Original content is removed at the requested scope;
      // composed group content/results were scrubbed atomically above, including copies owned by another member.
      keys = keys.filter(id => !native.includes(id));
    }
    if (keys.length === 0) continue;
    const params = { keys: JSON.stringify(keys) };
    const where = `${COPY_KEY[table]} IN (SELECT value FROM json_each(@keys))`;
    if (action === "delete") {
      st.get(`DELETE FROM ${table} WHERE ${where}`).run(params);
    } else if (table === "outbox_entries") {
      st.get(`UPDATE outbox_entries SET body = '', tags = NULL WHERE ${where}`).run(params);
    } else if (table === "inbox_entries") {
      st.get(`UPDATE inbox_entries SET body = '', tags = NULL, denied_reason = NULL WHERE ${where}`).run(params);
    } else if (table === "stream_reader_actions") {
      st.get(`UPDATE stream_reader_actions SET reason = NULL WHERE ${where}`).run(params);
    } else {
      st.get(`UPDATE stream_dispositions SET template_text = '', request_json = '{}', provenance_json = '{}', reason = NULL,
          result_json = NULL, applied_json = NULL WHERE ${where}`).run(params);
    }
  }
}

/** A network request's recorded questions and tags (a request to the seat's own person, askPerson; migration 241) go with its content. */
function clearRequestChoices(st: Statements, params: { ids: string }): void {
  if (st.hasColumn("network_requests", "human_questions")) {
    st.get(`UPDATE network_requests SET human_questions = NULL, forward_tags = NULL WHERE local_qitem_id IN ${IDS}`).run(params);
    // Any other receipt whose local item is gone or erased too: an earlier Core's erasure, or a replayed deletion of a row
    // already gone, doesn't clear these columns.
    st.get(ORPHANED_CHOICES).run();
  }
}

/** The receipts whose local item was deleted or had its content erased keep no questions or tags. A live request's local
 *  item is written in the same transaction as its receipt, so only an erased one matches. */
const ORPHANED_CHOICES = `UPDATE network_requests SET human_questions = NULL, forward_tags = NULL
  WHERE (human_questions IS NOT NULL OR forward_tags IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM queue_items q WHERE q.qitem_id = network_requests.local_qitem_id AND q.content_erased_at IS NULL)`;

/** Clears the questions and tags an earlier Core's erasure left on a receipt (run at daemon start). Returns how many. */
export function clearOrphanedRequestChoices(db: Database.Database): number {
  const columns = db.prepare("PRAGMA table_info(network_requests)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "human_questions")) return 0;
  return db.prepare(ORPHANED_CHOICES).run().changes;
}
function scrubRows(st: Statements, ids: string[], nowIso: string): void {
  const params = { ids: JSON.stringify(ids) };
  clearRequestChoices(st, params);
  // A scrubbed reply's wait for the item it answers (#4345) goes with its content.
  if (st.hasTable("queue_pull_unresolved_replies")) st.get(`DELETE FROM queue_pull_unresolved_replies WHERE local_qitem_id IN ${IDS}`).run(params);
  // Closure targets that don't name a successor, found here: SQLite has no pattern match for the id shapes.
  for (const [table, key] of [["queue_items", "qitem_id"], ["queue_transitions", "transition_id"], ["queue_transitions_archive", "transition_id"]]) {
    const notes = (st.get(`SELECT ${key} AS k, closure_reason AS reason, closure_target AS target FROM ${table}
        WHERE qitem_id IN ${IDS} AND closure_target IS NOT NULL`).all(params) as Array<{ k: string | number; reason: string | null; target: string }>)
      .filter((row) => !keepsClosureTarget(row.reason, row.target)).map((row) => row.k);
    if (notes.length > 0) {
      st.get(`UPDATE ${table} SET closure_target = NULL WHERE ${key} IN (SELECT value FROM json_each(@keys))`).run({ keys: JSON.stringify(notes) });
    }
  }
  st.get(`UPDATE queue_items SET body = '', summary = NULL, resolution = NULL, tags = NULL, blocked_on = NULL,
      chain_of_record = NULL, evidence_ref = NULL, evidence_ref_roots = NULL, human_detail = NULL, human_questions = NULL, human_answers = NULL, relayed_answers = NULL,
      delegated_decision = NULL, last_nudge_input_box = NULL, content_erased_at = @now WHERE qitem_id IN ${IDS}`).run({ ...params, now: nowIso });
  // The evidence a close named (migration 239) goes with the rest of the content.
  if (st.hasColumn("queue_items", "close_evidence_ref")) {
    st.get(`UPDATE queue_items SET close_evidence_ref = NULL, close_evidence_ref_roots = NULL WHERE qitem_id IN ${IDS}`).run(params);
  }
  for (const table of ["queue_transitions", "queue_transitions_archive"]) {
    // A delivery record keeps its destination, host and successor id (and no other text): without them a retry or another handoff of a
    // source that kept its state couldn't tell what was already delivered.
    const provenance = st.hasColumn(table, "identity_provenance") ? "identity_provenance" : "NULL";
    const records = (st.get(`SELECT transition_id AS k, transition_note AS note, actor_session AS actor, closure_reason AS reason, ${provenance} AS provenance FROM ${table}
        WHERE qitem_id IN ${IDS} AND transition_note LIKE @prefix`)
      .all({ ...params, prefix: `${KEPT_HANDOFF_NOTE_PREFIX}%` }) as Array<{ k: number; note: string; actor: string; reason: string | null; provenance: string | null }>)
      .map((row) => ({ k: row.k, note: scrubbedTransitionNote({ actorSession: row.actor, identityProvenance: row.provenance, closureReason: row.reason, transitionNote: row.note }) }))
      .filter((row): row is { k: number; note: string } => row.note !== null);
    // A reply-link note (#4345) keeps only its fixed prefix, without the ids, so the readers that list state changes still
    // tell it from a close.
    st.get(`UPDATE ${table} SET transition_note = CASE WHEN ${st.replyLinkedNote(table)} THEN '${REPLY_LINKED_NOTE_PREFIX}' END
      WHERE qitem_id IN ${IDS} AND transition_id NOT IN (SELECT value FROM json_each(@keep))`)
      .run({ ...params, keep: JSON.stringify(records.map((row) => row.k)) });
    for (const row of records) st.get(`UPDATE ${table} SET transition_note = @note WHERE transition_id = @k`).run({ k: row.k, note: row.note });
    st.get(`UPDATE ${table} SET identity_principal = NULL WHERE qitem_id IN ${IDS}`).run(params);
  }
  st.get(`UPDATE mission_control_actions SET before_state_json = NULL, after_state_json = NULL, reason = NULL,
      annotation = NULL, notify_result = NULL, audit_notes_json = NULL WHERE qitem_id IN ${IDS}`).run(params);
}

/**
 * Writes erased-id markers with their origin (#3269): the host id of the daemon that sent the erased work with its id,
 * or null when that isn't known. "merge": a marker already there keeps its origin only when it is the same, and
 * otherwise becomes null, since two origins under one id can't be told apart. "keep": a marker already there is left as
 * it is; an id marked with no work behind it here says nothing about whose it was. `kind` (#4345): what was erased under
 * each id, a queue row or a staged pull item, or null when that isn't known; a mark may give its own. Merged like the
 * origin: two kinds under one id make it null.
 */
function markErased(st: Statements, marks: ReadonlyArray<{ qitemId: string; origin: string | null; kind?: EraseRecord | null }>, nowIso: string, reason: string,
  mode: "merge" | "keep", kind: EraseRecord | null): void {
  if (marks.length === 0) return;
  const kinded = marks.map((mark) => ({ ...mark, kind: mark.kind !== undefined ? mark.kind : kind }));
  st.get(`INSERT INTO queue_erased_ids (qitem_id, erased_at, reason, origin_host_id, record_kind)
      SELECT json_extract(value, '$.qitemId'), @now, @reason, json_extract(value, '$.origin'), json_extract(value, '$.kind') FROM json_each(@marks) WHERE true
    ON CONFLICT(qitem_id) DO ${mode === "merge"
    ? "UPDATE SET origin_host_id = CASE WHEN queue_erased_ids.origin_host_id IS excluded.origin_host_id THEN queue_erased_ids.origin_host_id ELSE NULL END, "
      + "record_kind = CASE WHEN queue_erased_ids.record_kind IS excluded.record_kind THEN queue_erased_ids.record_kind ELSE NULL END"
    : "NOTHING"}`).run({ marks: JSON.stringify(kinded), now: nowIso, reason });
}

/** The kind of the marker already kept for an id (#4345): null when it has none, undefined when there is no marker. */
function keptMarkerKind(st: Statements, qitemId: string): EraseRecord | null | undefined {
  const row = st.get("SELECT record_kind AS kind FROM queue_erased_ids WHERE qitem_id = ?").get(qitemId) as { kind: EraseRecord | null } | undefined;
  return row ? row.kind : undefined;
}

/** The origin of the marker already kept for an id (#3269), or null when there is none or it has none. */
function existingMarkerOrigin(st: Statements, qitemId: string): string | null {
  return keptMarkerOrigin(st, qitemId) ?? null;
}

/** The origin of the marker already kept for an id (#3269): null when it has none, undefined when there is no marker. */
function keptMarkerOrigin(st: Statements, qitemId: string): string | null | undefined {
  return (st.get("SELECT origin_host_id AS origin FROM queue_erased_ids WHERE qitem_id = ?").get(qitemId) as { origin: string | null } | undefined)?.origin;
}

/** The sender recorded with each row (#3269), for the ids that have one. */
function recordedOrigins(st: Statements, ids: readonly string[]): Map<string, string> {
  if (ids.length === 0 || !st.hasTable("queue_item_origins")) return new Map();
  return new Map((st.get(`SELECT qitem_id AS id, sender_host_id AS origin FROM queue_item_origins WHERE qitem_id IN ${IDS}`)
    .all({ ids: JSON.stringify(ids) }) as Array<{ id: string; origin: string }>).map((row) => [row.id, row.origin]));
}

/** A park-generated timer of a row being deleted stops with it (#5019), as closing the row retires it. Its wake records go
 *  with the row, so a job left active would read as an operator's reminder and keep firing at a row that is gone. A timer
 *  another row still attaches to keeps running for that row, as the close path leaves a shared timer running; a row
 *  transferred to another host keeps no timer here, so its attachment doesn't hold the timer (#4479). A timer a row outside
 *  this batch still attaches to is added to `held`, not retired: that row may be kept by its own batch, so
 *  `retireHeldParkTimers` re-checks it after each batch's deletes, in that batch's transaction. */
function retireDeletedParkTimers(db: Database.Database, st: Statements, ids: string[], held: Set<string>): void {
  const wakes = new QueueWakeRepository(db);
  const jobs = new WatchdogJobsRepository(db);
  const deleting = new Set(ids);
  for (const qitemId of ids) {
    const armed = wakes.getStatus(qitemId);
    if (armed?.kind !== "timer" || !armed.live) continue;
    if (wakes.findLiveQitemsByAttachedWatchdog(armed.ref)
      .some(({ qitemId: attached }) => !deleting.has(attached) && !transferredHere(st, attached))) { held.add(armed.ref); continue; }
    jobs.markTerminal(armed.ref, "park_ended:erased");
  }
}

function transferredHere(st: Statements, qitemId: string): boolean {
  return st.hasTable("queue_transfer_relinquished")
    && st.get("SELECT 1 FROM queue_transfer_relinquished WHERE qitem_id = ?").get(qitemId) !== undefined;
}

/** After a batch's deletes: a held timer with no live, non-transferred attachment left stops now; one a surviving row
 *  still attaches to keeps running for it and stays held. */
function retireHeldParkTimers(db: Database.Database, st: Statements, held: ReadonlySet<string>): void {
  const wakes = new QueueWakeRepository(db);
  const jobs = new WatchdogJobsRepository(db);
  for (const jobId of held) {
    if (jobs.getById(jobId)?.state === "terminal") continue;
    if (wakes.findLiveQitemsByAttachedWatchdog(jobId).some(({ qitemId }) => !transferredHere(st, qitemId))) continue;
    jobs.markTerminal(jobId, "park_ended:erased");
  }
}

/** origins: each id's marker origin (a ledger replay's, or the row's recorded sender). A row still here when it's deleted
 *  merges its origin into the marker, and so does a replayed ledger line (committed evidence of an erasure); an id whose
 *  row was already gone and that no ledger line names keeps any marker there. */
function deleteRows(st: Statements, ids: string[], nowIso: string, reason: string, originOf: (qitemId: string) => string | null,
  evidenced: (qitemId: string) => boolean = () => false, kindOf: (qitemId: string) => EraseRecord | null = () => QUEUE_ROW_RECORD): void {
  const params = { ids: JSON.stringify(ids) };
  const present = new Set((st.get(`SELECT qitem_id AS id FROM queue_items WHERE qitem_id IN ${IDS}`).all(params) as Array<{ id: string }>).map((row) => row.id));
  const marks = ids.map((qitemId) => ({ qitemId, origin: originOf(qitemId), kind: kindOf(qitemId) }));
  // mission_control_actions references queue_items by key, so it goes before the row.
  st.get(`DELETE FROM mission_control_actions WHERE qitem_id IN ${IDS}`).run(params);
  st.get(`DELETE FROM queue_transition_wakes WHERE qitem_id IN ${IDS}`).run(params);
  if (st.hasTable("queue_park_wake_retirements")) st.get(`DELETE FROM queue_park_wake_retirements WHERE qitem_id IN ${IDS}`).run(params);
  st.get(`DELETE FROM queue_transitions WHERE qitem_id IN ${IDS}`).run(params);
  st.get(`DELETE FROM queue_transitions_archive WHERE qitem_id IN ${IDS}`).run(params);
  st.get(`DELETE FROM queue_items WHERE qitem_id IN ${IDS}`).run(params);
  clearRequestChoices(st, params);
  // The daemon recorded as a deleted row's sender (#3269) goes with the row; only the id is kept.
  if (st.hasTable("queue_item_origins")) st.get(`DELETE FROM queue_item_origins WHERE qitem_id IN ${IDS}`).run(params);
  // A pulled reply's wait for the item it answers (#4345) goes with the row.
  if (st.hasTable("queue_pull_unresolved_replies")) st.get(`DELETE FROM queue_pull_unresolved_replies WHERE local_qitem_id IN ${IDS}`).run(params);
  markErased(st, marks.filter((mark) => present.has(mark.qitemId) || evidenced(mark.qitemId)), nowIso, reason, "merge", QUEUE_ROW_RECORD);
  markErased(st, marks.filter((mark) => !present.has(mark.qitemId) && !evidenced(mark.qitemId)), nowIso, reason, "keep", QUEUE_ROW_RECORD);
}

type EventPayload = Record<string, unknown>;
/** A payload's own JSON, or null when it doesn't parse to an object. */
function parsePayload(text: string): EventPayload | null {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as EventPayload : null;
  } catch {
    return null;
  }
}
const namedIds = (payload: EventPayload) => EVENT_ID_KEYS.map((key) => payload[key]).filter((id): id is string => typeof id === "string");

/** Where each target row's events are: one read-only pass over events in seq windows, up to the seq it started at.
 *  Nothing changes here; each batch changes its own rows' events after rechecking the rows. A payload that names a
 *  target but can't be read is listed as unreadable. */
async function walkEvents(db: Database.Database, targets: Set<string>, window: number):
  Promise<{ seqs: Map<string, number[]>; unreadable: Array<{ seq: number; qitemIds: string[] }>; top: number }> {
  const found = { seqs: new Map<string, number[]>(), unreadable: [] as Array<{ seq: number; qitemIds: string[] }>, top: 0 };
  if (targets.size === 0) return found;
  found.top = (db.prepare("SELECT MAX(seq) AS seq FROM events").get() as { seq: number | null }).seq ?? 0;
  const read = db.prepare(`SELECT seq, payload FROM events WHERE seq > ? AND seq <= ? AND ${NAMES_A_ROW}`);
  for (let lo = 0; lo < found.top; lo += window) {
    for (const row of read.all(lo, Math.min(lo + window, found.top)) as Array<{ seq: number; payload: string }>) {
      const payload = parsePayload(row.payload);
      if (payload === null) {
        const named = [...targets].filter((id) => row.payload.includes(id));
        if (named.length > 0) found.unreadable.push({ seq: row.seq, qitemIds: named });
        continue;
      }
      for (const id of new Set(namedIds(payload))) {
        if (!targets.has(id)) continue;
        const seqs = found.seqs.get(id);
        if (seqs) seqs.push(row.seq);
        else found.seqs.set(id, [row.seq]);
      }
    }
    await yieldToLoop();
  }
  return found;
}

/** When a closed row entered its final closed state: the earliest transition after the last one recorded in another
 *  state. A note on a closed row keeps its state, so it doesn't move this; a reopened and closed-again row counts
 *  from its latest close. */
function closedSince(st: Statements, qitemId: string, state: string, fallback: string): string {
  const lastOther = (st.get(`SELECT MAX(id) AS id FROM (
      SELECT transition_id AS id FROM queue_transitions WHERE qitem_id = @q AND state != @s
      UNION ALL SELECT transition_id AS id FROM queue_transitions_archive WHERE qitem_id = @q AND state != @s)`)
    .get({ q: qitemId, s: state }) as { id: number | null }).id ?? -1;
  const since = (st.get(`SELECT MIN(ts) AS ts FROM (
      SELECT ts FROM queue_transitions WHERE qitem_id = @q AND transition_id > @after
      UNION ALL SELECT ts FROM queue_transitions_archive WHERE qitem_id = @q AND transition_id > @after)`)
    .get({ q: qitemId, after: lastOther }) as { ts: string | null }).ts;
  return since ?? fallback;
}

function membersDigest(members: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify([...new Set(members)].sort())).digest("hex");
}

/** An account rig is erased with no members only when it never had a session, shown from what this database keeps: no
 *  session on its nodes (the both-ways membership check), no event of the rig or its nodes naming one, no node removed
 *  from it (a node's sessions are deleted with it), and no earlier erasure that recorded members for it. Anything less
 *  is refused: a delete doesn't guess. */
function refuseUnlessNeverHadSession(db: Database.Database, rigId: string, rigName: string): void {
  const named = db.prepare(`SELECT 1 FROM events WHERE (rig_id = @rig OR node_id IN (SELECT id FROM nodes WHERE rig_id = @rig))
      AND (instr(payload, '"sessionName"') > 0 OR instr(payload, '"sessionId"') > 0) LIMIT 1`).get({ rig: rigId });
  if (named !== undefined) {
    throw new EraseRefusal("erase_rig_had_sessions", `Rig ${rigName}'s events name a session, so it had members. Name them.`);
  }
  if (db.prepare("SELECT 1 FROM events WHERE rig_id = ? AND type = 'node.removed' LIMIT 1").get(rigId) !== undefined) {
    throw new EraseRefusal("erase_rig_history_unknown",
      `A node was removed from rig ${rigName}, and its sessions went with it, so it can't be shown that the rig never had a session.`);
  }
  const kept = db.prepare("SELECT members_digest AS digest FROM queue_erased_rigs WHERE rig_id = ?").get(rigId) as { digest: string } | undefined;
  if (kept !== undefined && kept.digest !== membersDigest([])) {
    throw new EraseRefusal("erase_rig_had_sessions", `An earlier erasure recorded members for rig ${rigName}. Name them.`);
  }
}

/** Where queue work keeps a session address. A seat that worked at a rig shows here even with no session row: a
 *  grant-service caller acting as its grant's seat, or a hosted member. */
const ADDRESS_COLUMNS: ReadonlyArray<{ table: string; columns: string[] }> = [
  { table: "queue_items", columns: ["source_session", "destination_session"] },
  { table: "queue_transitions", columns: ["actor_session"] },
  { table: "queue_transitions_archive", columns: ["actor_session"] },
  { table: "inbox_entries", columns: ["sender_session", "destination_session"] },
  { table: "outbox_entries", columns: ["sender_session", "destination_session"] },
  { table: "stream_items", columns: ["source_session"] },
  // A seat listing its own inbox (an MCP grant or hosted seat polling before it has any row) records a check-in.
  { table: "queue_inbox_checkins", columns: ["session"] },
  // A reader's decline or other action on a stream item, which leaves no queue row.
  { table: "stream_reader_actions", columns: ["reader_session"] },
  // A chatroom post, which an MCP grant or hosted seat can make in any rig's room.
  { table: "chat_messages", columns: ["sender"] },
  // A reader seat's stream subscription.
  { table: "stream_subscriptions", columns: ["reader_session", "created_by"] },
  // A staged pull item waiting for its receiver (#3269), which isn't a queue row.
  { table: "queue_pull_staged", columns: ["source_session"] },
];
const ADDRESS_WINDOW = 5_000;
/** How many matches past the watermark the in-run guard reads per table. */
const GUARD_PAGE = 100;
/** A session address at the rig, `<name>@<rig>` or host-qualified `<name>@<rig>@<host>`: matched exactly on the part after
 *  the first `@` (LIKE would read `_` in a rig name as a wildcard). */
const AT_RIG = (column: string) => `(instr(${column}, '@') > 0 AND (substr(${column}, instr(${column}, '@') + 1) = @rigName
    OR substr(${column}, instr(${column}, '@') + 1, length(@rigName) + 1) = @rigName || '@'))`;
const atRig = (address: unknown, rigName: string): address is string => {
  if (typeof address !== "string" || !address.includes("@")) return false;
  const rest = address.slice(address.indexOf("@") + 1);
  return rest === rigName || rest.startsWith(`${rigName}@`);
};

/** Whose host a host-qualified address names: this one, another known host, or one that can't be resolved. */
export type HostClass = "self" | "other" | "unknown";
/** Whether an address at the rig is evidence of a member of this daemon's rig. Unqualified, or qualified with this
 *  host: yes. Qualified with another known host: no, that's that host's same-named rig. A host that can't be resolved:
 *  yes, since unknown refuses. */
function memberEvidence(address: string, rigName: string, classifyHost: (host: string) => HostClass): boolean {
  const rest = address.slice(address.indexOf("@") + 1);
  if (rest === rigName) return true;
  return classifyHost(rest.slice(rigName.length + 1)) !== "other";
}
/** Without a resolver from the caller: this database's own host id is this host, and anything else is unknown. */
/** This host's id: the daemon's own, or else the one this database records. */

function defaultHostClassifier(db: Database.Database): (host: string) => HostClass {
  let self: string | null | undefined;
  return (host) => {
    if (self === undefined) {
      try {
        self = (db.prepare("SELECT host_id FROM self_host_identity WHERE singleton = 1").get() as { host_id: string } | undefined)?.host_id ?? null;
      } catch {
        self = null;
      }
    }
    return self !== null && host === self ? "self" : "unknown";
  };
}

/** How far each table reached when a never-member proof was taken; whatever lands past it came during the run. */
type Watermark = { seq: number; rowids: Record<string, number> };
function watermark(db: Database.Database, tables: Set<string>): Watermark {
  const rowids: Record<string, number> = {};
  for (const { table } of ADDRESS_COLUMNS) {
    if (tables.has(table)) rowids[table] = (db.prepare(`SELECT MAX(rowid) AS n FROM ${table}`).get() as { n: number | null }).n ?? 0;
  }
  return { seq: (db.prepare("SELECT MAX(seq) AS n FROM events").get() as { n: number | null }).n ?? 0, rowids };
}

/** Addresses at the rig in queue work, read in rowid windows with a yield between them (from a watermark: only rows past
 *  it). At most `limit` are listed. */
async function addressesAtRig(db: Database.Database, tables: Set<string>, rigName: string, classifyHost: (host: string) => HostClass,
  limit = 20): Promise<string[]> {
  const found = new Set<string>();
  for (const { table, columns } of ADDRESS_COLUMNS) {
    if (!tables.has(table)) continue;
    const top = (db.prepare(`SELECT MAX(rowid) AS n FROM ${table}`).get() as { n: number | null }).n ?? 0;
    const read = db.prepare(`SELECT ${columns.join(", ")} FROM ${table}
        WHERE rowid > @lo AND rowid <= @hi AND (${columns.map(AT_RIG).join(" OR ")})`);
    for (let lo = 0; lo < top && found.size < limit; lo += ADDRESS_WINDOW) {
      for (const row of read.all({ lo, hi: Math.min(lo + ADDRESS_WINDOW, top), rigName }) as Array<Record<string, unknown>>) {
        for (const column of columns) {
          const address = row[column];
          if (atRig(address, rigName) && memberEvidence(address, rigName, classifyHost)) found.add(address);
        }
      }
      await yieldToLoop();
    }
  }
  return [...found].sort().slice(0, limit);
}

/** A never-member erase rechecks its proof inside each transaction that deletes or records: nothing new for the rig past
 *  the watermark (an event of the rig or its nodes, a session on its nodes, queue work at its address). A seat that
 *  arrives while the run yields stops it before its records go, and no receipt is written. */
function neverMemberGuard(db: Database.Database, tables: Set<string>, rig: { id: string; name: string | null; found: boolean },
  mark: Watermark, classifyHost: (host: string) => HostClass): (full?: boolean) => void {
  const params = { rig: rig.id, rigName: rig.name ?? "", seq: mark.seq };
  const stop = (what: string) => {
    throw new Error(`rig ${rig.name ?? rig.id} changed during the run (${what}), so nothing more was erased and no receipt was written; rerun to check it again`);
  };
  // `full`, in the receipt's own transaction: every row at the rig, not only those past the watermark. A table without
  // AUTOINCREMENT can give a new row a deleted row's rowid, at or below its watermark. One unindexed pass over each table.
  return (full = false) => {
    const event = (db.prepare("SELECT type FROM events WHERE rig_id = @rig AND seq > @seq LIMIT 1").get(params)
      ?? db.prepare("SELECT type FROM events WHERE node_id IN (SELECT id FROM nodes WHERE rig_id = @rig) AND seq > @seq LIMIT 1").get(params)) as
      { type: string } | undefined;
    if (event !== undefined) stop(`event ${event.type}`);
    if (db.prepare("SELECT 1 FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE n.rig_id = @rig LIMIT 1").get(params) !== undefined) stop("a session");
    if (rig.name === null) return;
    const rigName = rig.name;
    const isEvidence = (row: Record<string, unknown>, columns: string[]) =>
      columns.some((column) => atRig(row[column], rigName) && memberEvidence(row[column] as string, rigName, classifyHost));
    // A full page could hide evidence past it, and unknown refuses: it stops too (a rerun reads it all again).
    const evidence = (rows: Array<Record<string, unknown>>, columns: string[]) => rows.length >= GUARD_PAGE
      || rows.some((row) => isEvidence(row, columns));
    for (const { table, columns } of ADDRESS_COLUMNS) {
      if (!tables.has(table)) continue;
      if (full) {
        const every = db.prepare(`SELECT ${columns.join(", ")} FROM ${table} WHERE ${columns.map(AT_RIG).join(" OR ")}`);
        for (const row of every.iterate(params) as Iterable<Record<string, unknown>>) {
          if (isEvidence(row, columns)) stop(`queue work at the rig in ${table}`);
        }
        continue;
      }
      const rows = db.prepare(`SELECT ${columns.join(", ")} FROM ${table} WHERE rowid > @after AND (${columns.map(AT_RIG).join(" OR ")}) LIMIT ${GUARD_PAGE}`)
        .all({ ...params, after: mark.rowids[table] ?? 0 }) as Array<Record<string, unknown>>;
      if (evidence(rows, columns)) stop(`queue work at the rig in ${table}`);
    }
    // An existing row moved to an address at the rig (a fallback reroute, say) leaves a transition, not a new row.
    if (tables.has("queue_transitions") && tables.has("queue_items")) {
      const moved = db.prepare(`SELECT q.source_session, q.destination_session FROM queue_transitions t JOIN queue_items q ON q.qitem_id = t.qitem_id
          WHERE t.transition_id > @after AND (${AT_RIG("q.source_session")} OR ${AT_RIG("q.destination_session")}) LIMIT ${GUARD_PAGE}`)
        .all({ ...params, after: mark.rowids.queue_transitions ?? 0 }) as Array<Record<string, unknown>>;
      if (evidence(moved, ["source_session", "destination_session"])) stop("a row moved to an address at the rig");
    }
  };
}

/** After a never-member erase recorded its receipt and the rig was removed: anything of the rig since then that only a
 *  member leaves (a node or seat event, a session event, one naming a session) means a member came later, so the
 *  receipt no longer holds. */
function refuseIfMemberSinceReceipt(db: Database.Database, rigId: string): void {
  const event = db.prepare(`SELECT type FROM events WHERE rig_id = ?
      AND (substr(type, 1, 5) IN ('node.', 'seat.') OR substr(type, 1, 8) IN ('session.', 'binding.') OR type = 'rig.expanded'
        OR instr(payload, '"sessionName"') > 0 OR instr(payload, '"sessionId"') > 0) LIMIT 1`).get(rigId) as { type: string } | undefined;
  if (event !== undefined) {
    throw new EraseRefusal("erase_rig_had_sessions",
      `Rig ${rigId} had a member after its erasure was recorded with none (event ${event.type}). Name its members.`);
  }
}

type BatchPlan = {
  rows: Candidate[];
  absent: string[];
  dropped: EraseGap[];
  owned: Record<EraseAction, Copy[]>;
  kept: EraseReport["keptCopies"];
  counts: { transitions: number; archivedTransitions: number; missionControl: number };
  events: { rewrite: Array<[string, number]>; remove: number[]; seqs: number[] };
  unreadable: Array<{ seq: number; qitemIds: string[] }>;
};

/** The batches this database recorded as committed (each batch with ledger lines records its id in its own
 *  transaction). */
function recordedBatches(st: Statements, batches: string[]): Set<string> {
  if (batches.length === 0) return new Set();
  return new Set((st.get("SELECT batch_id AS id FROM queue_erasure_batches WHERE batch_id IN (SELECT value FROM json_each(@ids))")
    .all({ ids: JSON.stringify(batches) }) as Array<{ id: string }>).map((row) => row.id));
}

/** Before a run writes to the ledger: a last line cut short (a full disk, say) is closed off, so it can't fuse with the
 *  next one. A cut-short line is safe to delete by hand: an entry line's batch rolled back when its append failed, and
 *  a commit line is written again from the record. */
function endLedgerLine(path: string): void {
  const size = statSync(path).size;
  if (size === 0) return;
  const last = Buffer.alloc(1);
  const fd = openSync(path, "r");
  try {
    readSync(fd, last, 0, 1, size - 1);
  } finally {
    closeSync(fd);
  }
  if (last[0] !== 0x0a) appendFileSync(path, "\n");
}

/** Batches this database recorded as committed whose commit line isn't in the ledger yet (lost after the commit): the
 *  line is written now, from the record, without reading the ledger. A batch with neither a line nor a record isn't
 *  decided here or anywhere: on a restored database, one committed after the backup looks exactly like one that rolled
 *  back, so only its own line can say which, and a replay reports it. */
function reconcileLedger(st: Statements, path: string, nowIso: string): { reconciled: string[] } {
  const reconciled = (st.get("SELECT batch_id AS id FROM queue_erasure_batches WHERE line_at IS NULL ORDER BY rowid").all() as Array<{ id: string }>)
    .map((row) => row.id);
  if (reconciled.length === 0) return { reconciled };
  appendFileSync(path, reconciled.map((batch) => JSON.stringify({ batch, committed: true, at: nowIso, reconciled: true })).join("\n") + "\n");
  st.get("UPDATE queue_erasure_batches SET line_at = @now WHERE batch_id IN (SELECT value FROM json_each(@ids))")
    .run({ now: nowIso, ids: JSON.stringify(reconciled) });
  return { reconciled };
}

/** Erase queue rows in one scope. With apply false it reports exactly what an apply would erase and writes nothing. */
/** The state reported for a staged pull item that queue erasure removed (#3269): it was never a queue row here. */
export const STAGED_PULL_STATE = "staged-pull" as const;
/** The record a queue row's ledger line and report entry carry (#3269): a replay of it touches only queue rows. */
export const QUEUE_ROW_RECORD = "queue-row" as const;
export type EraseRecord = typeof STAGED_PULL_STATE | typeof QUEUE_ROW_RECORD;

export async function eraseQueue(db: Database.Database, opts: EraseOptions): Promise<EraseReport> {
  const st = new Statements(db);
  const erasureOutbox = new OutboxHandler(db);
  const batchSize = opts.batchSize ?? DEFAULT_BATCH;
  const maxBatches = opts.maxBatches ?? DEFAULT_MAX_BATCHES;
  const { scope } = opts;

  // A rig named with the members must be theirs, both ways: every member's session is named in the rig (departed
  // members included), and every session of it is a member. A rig already removed is verified only by the record an
  // earlier run kept with this membership.
  let rig: { id: string; name: string | null; found: boolean; verified: boolean; completedAt: string | null } | null = null;
  // A never-member erase (no members, with its rig): the tables read, and where they stood when its proof was taken.
  let tables: Set<string> | undefined;
  let proofMark: Watermark | undefined;
  const classifyHost = opts.classifyHost ?? defaultHostClassifier(db);
  if (scope.kind === "members" && scope.members.length === 0 && scope.rig === undefined) {
    throw new EraseRefusal("erase_members_invalid", "An empty members list names an account rig that never had a member: give its rig.");
  }
  if (scope.kind === "members" && scope.rig !== undefined) {
    const name = (db.prepare("SELECT name FROM rigs WHERE id = ?").get(scope.rig) as { name: string } | undefined)?.name ?? null;
    if (name !== null) {
      const outside = scope.members.filter((member) => member.split("@")[1] !== name);
      tables ??= tableNames(db);
      const rigSessions = (db.prepare(`SELECT DISTINCT s.session_name AS name FROM sessions s JOIN nodes n ON n.id = s.node_id
          WHERE n.rig_id = @rig
          ${tables.has("seat_address_releases") ? `UNION SELECT h.address AS name FROM seat_address_releases h JOIN nodes n ON n.id = h.node_id
          WHERE n.rig_id = @rig` : ""}`).all({ rig: scope.rig }) as Array<{ name: string }>).map((row) => row.name);
      const unlisted = rigSessions.filter((session) => !scope.members.includes(session));
      if (outside.length > 0 || unlisted.length > 0) {
        throw new EraseRefusal("erase_rig_mismatch", [
          outside.length > 0 ? `These members aren't sessions of rig ${name}: ${outside.join(", ")}.` : "",
          unlisted.length > 0 ? `Rig ${name} has sessions the members don't list: ${unlisted.join(", ")}.` : "",
        ].filter(Boolean).join(" "));
      }
      if (scope.members.length === 0) {
        tables ??= tableNames(db);
        proofMark = watermark(db, tables);
        refuseUnlessNeverHadSession(db, scope.rig, name);
        const addresses = await addressesAtRig(db, tables, name, classifyHost);
        if (addresses.length > 0) {
          throw new EraseRefusal("erase_rig_had_sessions", `Queue work names seats of rig ${name}: ${addresses.join(", ")}. Name them.`);
        }
      }
      rig = { id: scope.rig, name, found: true, verified: true, completedAt: null };
    } else {
      const kept = db.prepare(`SELECT rig_name AS name, members_digest AS digest, completed_at AS completedAt
          FROM queue_erased_rigs WHERE rig_id = ?`).get(scope.rig) as { name: string; digest: string; completedAt: string | null } | undefined;
      const verified = kept !== undefined && kept.digest === membersDigest(scope.members);
      // With no members, a removed rig is erased only on an earlier run's record that it had none.
      if (scope.members.length === 0 && !verified) {
        throw new EraseRefusal("erase_rig_history_unknown",
          `Rig ${scope.rig} isn't on this daemon, and no earlier erasure recorded it with no members, so it can't be shown that it never had a session.`);
      }
      if (scope.members.length === 0) {
        tables ??= tableNames(db);
        proofMark = watermark(db, tables);
        refuseIfMemberSinceReceipt(db, scope.rig);
        if (kept!.name !== "") {
          const addresses = await addressesAtRig(db, tables, kept!.name, classifyHost);
          if (addresses.length > 0) {
            throw new EraseRefusal("erase_rig_had_sessions", `Queue work names seats of rig ${kept!.name}: ${addresses.join(", ")}. Name them.`);
          }
        }
      }
      rig = { id: scope.rig, name: verified && kept.name !== "" ? kept.name : null, found: false, verified,
        completedAt: verified ? kept.completedAt : null };
    }
  }

  const report: EraseReport = {
    ok: true, applied: opts.apply, scope: scope.kind, complete: true, clean: false, qitems: [], mixed: [], gaps: [],
    alreadyAbsent: [], keptCopies: [], unreadableEvents: [],
    linked: { transitions: 0, archivedTransitions: 0, outbox: 0, inbox: 0, events: 0, streamActions: 0, missionControl: 0 },
  };
  if (scope.kind === "routine") report.routine = { contentDays: scope.contentDays, metadataDays: scope.metadataDays };
  const reason = scope.kind === "members" ? "account-deletion" : scope.kind === "routine" ? "retention-metadata" : "erase-by-id";
  const ledgerReason = (action: EraseAction) => scope.kind === "routine" && action === "scrub" ? "retention-content" : reason;
  const memberSet = new Set(scope.kind === "members" ? scope.members : []);
  const members = JSON.stringify([...memberSet]);
  // Members scope: a row is the account's when one endpoint is a member and the other is a member or OpenRig's own.
  const accountRow = (source: string, destination: string) => (memberSet.has(source) || memberSet.has(destination))
    && (memberSet.has(source) || isOpenRigSender(source)) && (memberSet.has(destination) || isOpenRigSender(destination));
  // A ledger replay applies only the batches that committed, by their own commit line or this database's record of
  // them. A rolled-back batch is skipped; one that is neither is reported and never replayed.
  let listed = scope.kind === "ids" ? scope.entries : [];
  if (scope.kind === "ids" && listed.some((entry) => entry.batch !== undefined)) {
    const marks = new Map((scope.commits ?? []).map(({ batch, committed }) => [batch, committed]));
    const recorded = recordedBatches(st, [...new Set(listed.flatMap((entry) => entry.batch !== undefined && !marks.has(entry.batch) ? [entry.batch] : []))]);
    const unresolved = new Set<string>();
    report.skipped = [];
    listed = listed.filter((entry) => {
      if (entry.batch === undefined) return true;
      const committed = marks.get(entry.batch) ?? (recorded.has(entry.batch) ? true : undefined);
      if (committed === true) return true;
      if (committed === false) report.skipped!.push({ qitemId: entry.qitemId, batch: entry.batch });
      else unresolved.add(entry.qitemId);
      return false;
    });
    for (const qitemId of [...unresolved].sort()) report.gaps.push({ code: "ledger-unresolved", qitemId });
  }
  // Merge the replayed marker origin and kind by id. Different or missing values make the result unknown.
  // A queue-row scrub keeps the row and writes no marker, so its line contributes neither value.
  const carried = new Map<string, string | null>();
  const carriedKind = new Map<string, EraseRecord | null>();
  for (const entry of listed) {
    if (entry.batch === undefined || (entry.action === "scrub" && entry.record !== STAGED_PULL_STATE)) continue;
    const origin = entry.originHostId ?? null;
    carried.set(entry.qitemId, carried.has(entry.qitemId) && carried.get(entry.qitemId) !== origin ? null : origin);
    const kind = entry.markerKind ?? null;
    carriedKind.set(entry.qitemId, carriedKind.has(entry.qitemId) && carriedKind.get(entry.qitemId) !== kind ? null : kind);
  }
  // The kind of the marker for an id with nothing behind it: the replayed line's; else the marker already kept there, which
  // the erasure leaves as it is; else a queue row for an entry that names that record (a report's); else unknown (a plain
  // id).
  const explicitRows = new Set(listed.filter((entry) => entry.batch === undefined && entry.record === QUEUE_ROW_RECORD).map((entry) => entry.qitemId));
  const bareKind = (qitemId: string): EraseRecord | null => {
    if (carriedKind.has(qitemId)) return carriedKind.get(qitemId)!;
    const kept = keptMarkerKind(st, qitemId);
    return kept !== undefined ? kept : explicitRows.has(qitemId) ? QUEUE_ROW_RECORD : null;
  };
  const selfOrigin = selfHostIdOf(db);
  // A row's marker origin: the replayed line's, or the sender recorded with the row. A staged item's: this host, which
  // staged it.
  const rowOrigin = (recorded: Map<string, string>) => (qitemId: string): string | null =>
    carried.has(qitemId) ? carried.get(qitemId)! : recorded.get(qitemId) ?? null;
  const stagedOrigin = (qitemId: string): string | null => carried.has(qitemId) ? carried.get(qitemId)! : selfOrigin;
  const entries = scope.kind === "ids"
    ? [...new Map(listed.filter((entry) => entry.record !== STAGED_PULL_STATE).map((entry) => [entry.qitemId, entry.action])).entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    : [];
  // Ids a plain entry names (no record, no batch): a person's choice, which reaches a queue row and a waiting staged item
  // with the id. A queue-row record, or a ledger line from before records (it has a batch), never reaches a staged item.
  const plainIds = new Set(listed.filter((entry) => entry.record === undefined && entry.batch === undefined).map((entry) => entry.qitemId));
  // A staged pull item's record (#3269) names no queue row: it's handled on its own, never selected as a row. An id a plain
  // entry also names is planned once, by the plain entry, which reaches the same staged item.
  const stagedRecords = [...new Map(listed.filter((entry) => entry.record === STAGED_PULL_STATE && !plainIds.has(entry.qitemId))
    .map((entry) => [entry.qitemId, entry.action])).entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const plainOnly = (ids: readonly string[]) => ids.filter((id) => plainIds.has(id));
  const contentCutoff = scope.kind === "routine" && scope.contentDays > 0 ? cutoffIso(opts.nowIso, scope.contentDays) : null;
  const metadataCutoff = scope.kind === "routine" && scope.metadataDays > 0 ? cutoffIso(opts.nowIso, scope.metadataDays) : null;

  // What routine retention does with a row now: delete it past the row window, scrub it past the content window while
  // it has content, or nothing. A scrubbed row written to since (a note appends a transition without touching
  // ts_updated, and may since have been archived; a reclose moves both) has content again.
  const routineAction = (row: Current): EraseAction | null => {
    if (!CLOSED_QUEUE_STATES.includes(row.state as (typeof CLOSED_QUEUE_STATES)[number])) return null;
    const since = closedSince(st, row.qitemId, row.state, row.tsUpdated);
    if (metadataCutoff && since < metadataCutoff) return "delete";
    if (!contentCutoff || since >= contentCutoff) return null;
    const hasContent = !row.erasedAt || row.tsUpdated > row.erasedAt
      || st.get(`SELECT 1 FROM queue_transitions WHERE qitem_id = @q AND ts > @since
          UNION ALL SELECT 1 FROM queue_transitions_archive WHERE qitem_id = @q AND ts > @since LIMIT 1`)
        .get({ q: row.qitemId, since: row.erasedAt }) !== undefined;
    return hasContent ? "scrub" : null;
  };

  // Ids scope, delete: ids with no row at selection; their markers are written at the end.
  const absentAtSelect: string[] = [];
  // Ids scope, scrub: ids with no row at selection; a staged pull item for one is removed at the end (#3269).
  const scrubAbsentAtSelect: string[] = [];
  // One page of candidate rows, keyed on qitem_id so selection moves forward without writing anything.
  const page = (after: string, offset: number): { rows: Candidate[]; last: string | null; seen: number } => {
    const select = "qitem_id AS qitemId, state, source_session AS source, destination_session AS destination";
    if (scope.kind === "ids") {
      const slice = entries.slice(offset, offset + batchSize);
      const found = new Map((st.get(`SELECT ${select} FROM queue_items WHERE qitem_id IN ${IDS}`)
        .all({ ids: JSON.stringify(slice.map(([id]) => id)) }) as Array<Omit<Candidate, "action">>).map((row) => [row.qitemId, row]));
      const rows: Candidate[] = [];
      for (const [id, action] of slice) {
        const row = found.get(id);
        if (row !== undefined) rows.push({ ...row, action });
        else if (action === "delete") absentAtSelect.push(id);
        else scrubAbsentAtSelect.push(id);
      }
      return { rows, last: null, seen: slice.length };
    }
    if (scope.kind === "members") {
      const found = st.get(`SELECT ${select} FROM queue_items
          WHERE qitem_id > @after AND (source_session IN ${MEMBERS} OR destination_session IN ${MEMBERS})
          ORDER BY qitem_id LIMIT @limit`).all({ members, after, limit: batchSize }) as Array<Omit<Candidate, "action">>;
      const rows: Candidate[] = [];
      for (const row of found) {
        if (accountRow(row.source, row.destination)) rows.push({ ...row, action: "delete" });
        else report.mixed.push({ qitemId: row.qitemId, memberEndpoint: memberSet.has(row.source) ? "source" : "destination" });
      }
      return { rows, last: found.at(-1)?.qitemId ?? null, seen: found.length };
    }
    // +state keeps the planner on the primary key, so a page reads forward from @after; the state index would sort
    // every closed row on each page (1.4 s a page on a 44k-row store).
    const closed = CLOSED_QUEUE_STATES.map((state) => `'${state}'`).join(", ");
    const found = st.get(`SELECT ${select}, ts_updated AS tsUpdated, content_erased_at AS erasedAt
        FROM queue_items WHERE qitem_id > @after AND +state IN (${closed}) ORDER BY qitem_id LIMIT @limit`)
      .all({ after, limit: batchSize }) as Array<Omit<Candidate, "action"> & { tsUpdated: string; erasedAt: string | null }>;
    const rows: Candidate[] = [];
    for (const { tsUpdated, erasedAt, ...row } of found) {
      const action = routineAction({ ...row, tsUpdated, erasedAt });
      if (action !== null) rows.push({ ...row, action });
    }
    return { rows, last: found.at(-1)?.qitemId ?? null, seen: found.length };
  };

  // Whose copies these are: the account's (members scope), or the row's own participants (other scopes).
  const ownerOf = (candidate: Candidate) => scope.kind === "members" ? memberSet : new Set([candidate.source, candidate.destination]);
  // OpenRig's own sessions (its wake for the row, say) aren't counted when the copy has any other: an OpenRig wake to
  // the owner is the owner's, and one to no owner is foreign.
  const ownership = (copy: Copy, owners: Set<string>): "owned" | "mixed" | "foreign" => {
    const sessions = copy.sessions.filter((session): session is string => session !== null);
    const others = sessions.filter((session) => !isOpenRigSender(session));
    const counted = others.length > 0 ? others : sessions;
    const owned = counted.filter((session) => owners.has(session)).length;
    return owned === counted.length ? "owned" : owned > 0 ? "mixed" : "foreign";
  };
  // Stream actions and dispositions this run deletes, so the unlinked pass plans on the same references either way.
  const plannedActions: string[] = [];
  const plannedDispositions: string[] = [];
  const eventSeqs = new Set<number>();
  const unreadable = new Map<number, Set<string>>();
  const noteUnreadable = (found: Array<{ seq: number; qitemIds: string[] }>) => {
    for (const { seq, qitemIds } of found) {
      const ids = unreadable.get(seq) ?? new Set<string>();
      for (const id of qitemIds) ids.add(id);
      unreadable.set(seq, ids);
    }
    report.unreadableEvents = [...unreadable.entries()].sort(([a], [b]) => a - b).map(([seq, ids]) => ({ seq, qitemIds: [...ids].sort() }));
  };
  // Batches whose lines were written; each records its id in its own transaction, which is the commit's proof.
  const written = new Set<string>();
  // kind: the erased-id record kind this line writes (#4345), by default its record's; keeps: the write leaves a marker
  // already there as it is. The line records the kind the marker ends with (written before the batch changes anything),
  // so a replay of the line writes what the erasure did: a kept marker's own kind, or two different kinds merged to none.
  const ledger = (rows: Array<{ qitemId: string; action: EraseAction; record?: EraseRecord; origin: string | null; kind?: EraseRecord | null; keeps?: boolean }>,
    batch: string | null) => {
    if (!opts.ledgerPath || batch === null || rows.length === 0) return;
    const markerKind = (row: (typeof rows)[number]): EraseRecord | null => {
      const kind = row.kind !== undefined ? row.kind : row.record ?? QUEUE_ROW_RECORD;
      const kept = keptMarkerKind(st, row.qitemId);
      return kept === undefined ? kind : row.keeps || kept === kind ? kept : null;
    };
    appendFileSync(opts.ledgerPath, rows.map((row) => JSON.stringify({ qitemId: row.qitemId, action: row.action,
      record: row.record ?? QUEUE_ROW_RECORD, originHostId: row.origin, markerKind: markerKind(row),
      reason: ledgerReason(row.action), erasedAt: opts.nowIso, batch })).join("\n") + "\n");
    st.get("INSERT OR IGNORE INTO queue_erasure_batches (batch_id, committed_at) VALUES (?, ?)").run(batch, opts.nowIso);
    written.add(batch);
  };
  const mark = (batch: string, committed: boolean) => {
    appendFileSync(opts.ledgerPath!, JSON.stringify({ batch, committed, at: opts.nowIso }) + "\n");
  };
  // One batch's work: in a dry run, read only; applied, one transaction. With a ledger, a commit line follows the
  // commit and an abort line a rollback. A commit line that can't be written stops the run once the committed batch is
  // reported; the next run writes the line from the record. An abort line is best effort: without it, the batch stays
  // unresolved and is never replayed.
  let commitLineError: unknown = null;
  const afterBatch = () => {
    if (commitLineError === null) return;
    stage = "ledger";
    throw commitLineError;
  };
  const inBatch = <T>(work: (batch: string | null) => T): T => {
    if (!opts.apply) return work(null);
    const batch = opts.ledgerPath ? randomUUID() : null;
    let result: T;
    try {
      result = db.transaction(() => work(batch))();
    } catch (err) {
      if (batch !== null && written.has(batch)) {
        try {
          mark(batch, false);
        } catch { /* left unresolved */ }
      }
      throw err;
    }
    if (batch !== null && written.has(batch)) {
      try {
        mark(batch, true);
        st.get("UPDATE queue_erasure_batches SET line_at = ? WHERE batch_id = ?").run(opts.nowIso, batch);
      } catch (err) {
        commitLineError = err;
      }
    }
    return result;
  };

  let stage: Stage = "ledger";
  try {
    // 0. A ledger that can't be written stops the run before anything changes. Batches missing their commit line are
    //    settled from this database's record where it has one.
    if (opts.apply && opts.ledgerPath) {
      appendFileSync(opts.ledgerPath, "");
      endLedgerLine(opts.ledgerPath);
      report.ledger = reconcileLedger(st, opts.ledgerPath, opts.nowIso);
    }

    // 1. Select every candidate, writing nothing.
    stage = "select";
    const candidates: Candidate[] = [];
    let after = "";
    let offset = 0;
    for (let batch = 0; ; batch += 1) {
      if (batch >= maxBatches) {
        report.complete = false;
        break;
      }
      const { rows, last, seen } = page(after, offset);
      if (seen === 0) break;
      const referenced = workflowReferenced(st, rows.map((row) => row.qitemId));
      for (const id of referenced) report.gaps.push({ code: "workflow-reference", qitemId: id });
      const held = scope.kind === "routine" ? openSuccessorHeld(st, rows.map((row) => row.qitemId).filter((id) => !referenced.has(id))) : new Set<string>();
      for (const id of held) report.gaps.push({ code: "open-successor", qitemId: id });
      candidates.push(...rows.filter((row) => !referenced.has(row.qitemId) && !held.has(row.qitemId)));
      if (last !== null) after = last;
      offset += seen;
      if (seen < batchSize) break;
      await yieldToLoop();
    }

    // 2. Where the candidates' events are: one read-only walk over the table.
    stage = "events";
    const events = await walkEvents(db, new Set(candidates.map((row) => row.qitemId)), opts.eventsWindow ?? DEFAULT_EVENTS_WINDOW);
    noteUnreadable(events.unreadable);
    const eventsAt = st.get(`SELECT seq, payload FROM events WHERE seq IN (SELECT value FROM json_each(@seqs))
        UNION ALL SELECT seq, payload FROM events WHERE seq > @top AND ${NAMES_A_ROW}`);
    const rewriteEvent = db.prepare("UPDATE events SET payload = ? WHERE seq = ?");
    const removeEvent = db.prepare("DELETE FROM events WHERE seq = ?");

    // One batch, read at the moment it's erased: each row is rechecked, since anything may have changed it after
    // selection (a reopen makes it open work again; a workflow may have taken it up), then its copies and events.
    const unreadableAtWalk = new Set(events.unreadable.flatMap((event) => event.qitemIds));
    const planBatch = (chunk: Candidate[]): BatchPlan => {
      const chunkIds = chunk.map((row) => row.qitemId);
      const current = new Map((st.get(`SELECT qitem_id AS qitemId, state, ts_updated AS tsUpdated, content_erased_at AS erasedAt,
          source_session AS source, destination_session AS destination FROM queue_items WHERE qitem_id IN ${IDS}`)
        .all({ ids: JSON.stringify(chunkIds) }) as Current[]).map((row) => [row.qitemId, row]));
      const referenced = workflowReferenced(st, chunkIds);
      // Rechecked at the batch too: a row handed on after selection may have an open successor now.
      const held = scope.kind === "routine" ? openSuccessorHeld(st, chunkIds) : new Set<string>();
      const plan: BatchPlan = { rows: [], absent: [], dropped: [], owned: { scrub: [], delete: [] }, kept: [],
        counts: { transitions: 0, archivedTransitions: 0, missionControl: 0 }, events: { rewrite: [], remove: [], seqs: [] }, unreadable: [] };
      for (const candidate of chunk) {
        const now = current.get(candidate.qitemId);
        if (now === undefined) {
          // Gone since selection: a delete still writes its marker; a scrub has nothing to scrub.
          if (candidate.action === "delete") plan.absent.push(candidate.qitemId);
          else plan.dropped.push({ code: "changed-during-run", qitemId: candidate.qitemId });
        } else if (referenced.has(candidate.qitemId)) {
          plan.dropped.push({ code: "workflow-reference", qitemId: candidate.qitemId });
        } else if (held.has(candidate.qitemId)) {
          plan.dropped.push({ code: "open-successor", qitemId: candidate.qitemId });
        } else if (scope.kind === "members" && !accountRow(now.source, now.destination)) {
          // Rerouted since selection (a fallback, say): no longer the account's own row.
          plan.dropped.push({ code: "changed-during-run", qitemId: candidate.qitemId });
        } else if (scope.kind === "routine" && routineAction(now) !== candidate.action) {
          plan.dropped.push({ code: "changed-during-run", qitemId: candidate.qitemId });
        } else {
          // The current endpoints decide whose the row's copies are.
          plan.rows.push({ ...candidate, state: now.state, source: now.source, destination: now.destination });
        }
      }
      if (plan.rows.length === 0) return plan;
      // The walk's events for these rows, plus any written since it began. A row an unreadable event names is kept:
      // what that event holds can't be inspected, and keeping the row means every rerun finds the event and reports
      // it until it's resolved.
      const seqs = [...new Set(plan.rows.flatMap((row) => events.seqs.get(row.qitemId) ?? []))];
      const fetched = new Map<number, string>();
      for (const event of eventsAt.all({ seqs: JSON.stringify(seqs), top: events.top }) as Array<{ seq: number; payload: string }>) {
        fetched.set(event.seq, event.payload);
      }
      const blocked = new Set(plan.rows.map((row) => row.qitemId).filter((id) => unreadableAtWalk.has(id)));
      const readable: Array<[number, EventPayload]> = [];
      for (const [seq, text] of fetched) {
        const payload = parsePayload(text);
        if (payload !== null) {
          readable.push([seq, payload]);
          continue;
        }
        const named = plan.rows.map((row) => row.qitemId).filter((id) => text.includes(id));
        if (named.length === 0) continue;
        plan.unreadable.push({ seq, qitemIds: named });
        for (const id of named) blocked.add(id);
      }
      if (blocked.size > 0) {
        plan.dropped.push(...[...blocked].sort().map((qitemId) => ({ code: "unreadable-event" as const, qitemId })));
        plan.rows = plan.rows.filter((row) => !blocked.has(row.qitemId));
      }
      const ids = plan.rows.map((row) => row.qitemId);
      if (ids.length === 0) return plan;
      const byId = new Map(plan.rows.map((row) => [row.qitemId, row]));
      for (const copy of linkedCopies(st, ids)) {
        const candidate = byId.get(copy.qitemId)!;
        const whose = ownership(copy, ownerOf(candidate));
        if (whose === "owned") plan.owned[candidate.action].push(copy);
        else plan.kept.push({ table: copy.table, id: copy.id, qitemId: copy.qitemId, ownership: whose });
      }
      const params = { ids: JSON.stringify(ids) };
      plan.counts = {
        transitions: st.count(`SELECT COUNT(*) AS n FROM queue_transitions WHERE qitem_id IN ${IDS}`, params),
        archivedTransitions: st.count(`SELECT COUNT(*) AS n FROM queue_transitions_archive WHERE qitem_id IN ${IDS}`, params),
        missionControl: st.count(`SELECT COUNT(*) AS n FROM mission_control_actions WHERE qitem_id IN ${IDS}`, params),
      };
      // An event naming two rows is deleted if either is deleted; one naming rows of a later batch is changed again
      // there.
      for (const [seq, payload] of readable) {
        const actions = namedIds(payload).map((id) => byId.get(id)?.action).filter((action): action is EraseAction => action !== undefined);
        if (actions.length === 0) continue;
        plan.events.seqs.push(seq);
        if (actions.includes("delete")) {
          plan.events.remove.push(seq);
        } else {
          for (const key of EVENT_CONTENT_KEYS) delete payload[key];
          if (!keepsClosureTarget(payload.closureReason, payload.closureTarget)) delete payload.closureTarget;
          payload.contentErased = true;
          plan.events.rewrite.push([JSON.stringify(payload), seq]);
        }
      }
      return plan;
    };

    // 3. The rows, their events and their other copies, a batch per transaction. A row is listed once its batch has
    //    committed; its ledger lines are written in the transaction, before anything in it changes.
    stage = "rows";
    const perTransaction = Math.min(batchSize, ROWS_PER_TRANSACTION);
    // Timers whose row was deleted while another row still attached to them; each batch re-checks them after its deletes.
    const heldTimers = new Set<string>();
    for (let start = 0; start < candidates.length; start += perTransaction) {
      const chunk = candidates.slice(start, start + perTransaction);
      // Ids scope: an id can also be a staged pull item still waiting here (#3269); it goes in the same batch as the row.
      let stagedWithRows: string[] = [];
      let conversationKeys: string[] = [];
      const plan = inBatch((batch) => {
        const planned = planBatch(chunk);
        stagedWithRows = scope.kind === "ids" ? awaitingStagedPulls(db, plainOnly([...planned.rows.map((row) => row.qitemId), ...planned.absent])) : [];
        if (!opts.apply) return planned;
        const rowAction = new Map(planned.rows.map((row) => [row.qitemId, row.action]));
        const recordedOrigin = rowOrigin(recordedOrigins(st, [...planned.rows.map((row) => row.qitemId), ...planned.absent]));
        // A row gone before its batch (another erasure deleted it) keeps the marker already there, as deleteRows does: its
        // ledger line records that marker's origin, as an id absent at selection does, so a replay writes the same record.
        const goneBeforeBatch = new Set(planned.absent);
        const originOf = (qitemId: string): string | null => {
          const kept = goneBeforeBatch.has(qitemId) && !carried.has(qitemId) ? keptMarkerOrigin(st, qitemId) : undefined;
          return kept !== undefined ? kept : recordedOrigin(qitemId);
        };
        // A row's marker kind (#4345): a replayed line's (unknown for a line from before kinds), the marker kept for a row
        // gone before its batch, or a queue row.
        const rowKind = (qitemId: string): EraseRecord | null => {
          if (carriedKind.has(qitemId)) return carriedKind.get(qitemId)!;
          const kept = goneBeforeBatch.has(qitemId) ? keptMarkerKind(st, qitemId) : undefined;
          return kept !== undefined ? kept : QUEUE_ROW_RECORD;
        };
        ledger(stagedWithRows.map((qitemId) => ({ qitemId, action: rowAction.get(qitemId) ?? "delete", record: STAGED_PULL_STATE, origin: stagedOrigin(qitemId) })), batch);
        removeAwaitingStagedPulls(db, stagedWithRows);
        ledger([...planned.rows, ...planned.absent.map((qitemId) => ({ qitemId, action: "delete" as const }))]
          // A scrub writes no marker: its line names the marker already there, if any.
          .map((row) => ({ qitemId: row.qitemId, action: row.action, origin: originOf(row.qitemId), kind: rowKind(row.qitemId),
            keeps: row.action === "scrub" || (goneBeforeBatch.has(row.qitemId) && !carried.has(row.qitemId)) })), batch);
        for (const [payload, seq] of planned.events.rewrite) rewriteEvent.run(payload, seq);
        for (const seq of planned.events.remove) removeEvent.run(seq);
        if (planned.events.rewrite.length || planned.events.remove.length) noteEventsRewritten();
        eraseCopies(st, planned.owned.scrub, "scrub", erasureOutbox, opts.nowIso);
        eraseCopies(st, planned.owned.delete, "delete", erasureOutbox, opts.nowIso);
        const scrub = planned.rows.filter((row) => row.action === "scrub").map((row) => row.qitemId);
        const remove = [...planned.rows.filter((row) => row.action === "delete").map((row) => row.qitemId), ...planned.absent];
        // Capture before ON DELETE CASCADE removes membership; a qitem event cannot match it afterwards.
        if (opts.eventBus && st.hasTable("queue_answer_questions")) {
          const affected = [...scrub, ...remove];
          const rows = db.prepare<{ ids: string }, { conversation_key: string }>(`SELECT DISTINCT conversation_key
            FROM queue_answer_questions WHERE question_id IN (SELECT value FROM json_each(@ids))`)
            .all({ ids: JSON.stringify(affected) });
          conversationKeys = rows.map(row => row.conversation_key);
        }
        if (scrub.length > 0 || remove.length > 0) redactCoreAppSubmissions(db, [...scrub, ...remove], opts.nowIso);
        // #4903: an exec run's stored events go with its row (scrub and delete alike); a permission row's erasure strips its
        // tool call and options from the run events that name it.
        if (scrub.length > 0 || remove.length > 0) eraseExecRunEvents(db, [...scrub, ...remove], opts.nowIso);
        if (scrub.length > 0) scrubRows(st, scrub, opts.nowIso);
        if (remove.length > 0) retireDeletedParkTimers(db, st, remove, heldTimers);
        if (remove.length > 0) deleteRows(st, remove, opts.nowIso, reason, originOf, (qitemId) => carried.has(qitemId), rowKind);
        // The batch that deletes the last row attached to a held timer retires it, in its own transaction.
        if (remove.length > 0 && heldTimers.size > 0) retireHeldParkTimers(db, st, heldTimers);
        // A delete merges both records into one marker. A scrub keeps the queue row and marks only the removed stage.
        markErased(st, stagedWithRows.map((qitemId) => ({ qitemId, origin: stagedOrigin(qitemId) })),
          opts.nowIso, reason, "merge", STAGED_PULL_STATE);
        return planned;
      });
      // Never persist erased ids/content again, and never wake on a dry run or a rolled-back batch.
      for (const conversationKey of conversationKeys) {
        opts.eventBus?.publishTransient({ type: "queue.answer_conversation_changed", conversationKey, summary: null });
      }
      const all = [...plan.owned.scrub, ...plan.owned.delete];
      report.linked.transitions += plan.counts.transitions;
      report.linked.archivedTransitions += plan.counts.archivedTransitions;
      report.linked.missionControl += plan.counts.missionControl;
      report.linked.outbox += all.filter((copy) => copy.table === "outbox_entries").length;
      const nativeRetained = all.filter(copy => copy.table === "outbox_entries"
        && (erasureOutbox.runnerPrimary(copy.id) || erasureOutbox.inputRoute(copy.id) === "native")).length;
      if (nativeRetained) report.linked.nativeCustodyRetained = (report.linked.nativeCustodyRetained ?? 0) + nativeRetained;
      report.linked.inbox += all.filter((copy) => copy.table === "inbox_entries").length;
      report.linked.streamActions += all.filter((copy) => copy.table === "stream_reader_actions" || copy.table === "stream_dispositions").length;
      for (const seq of plan.events.seqs) eventSeqs.add(seq);
      report.linked.events = eventSeqs.size;
      noteUnreadable(plan.unreadable);
      plannedActions.push(...plan.owned.delete.filter((copy) => copy.table === "stream_reader_actions").map((copy) => copy.id));
      plannedDispositions.push(...plan.owned.delete.filter((copy) => copy.table === "stream_dispositions").map((copy) => copy.id));
      report.keptCopies.push(...plan.kept);
      report.gaps.push(...plan.dropped);
      // A row gone before its batch whose staged item this batch found is reported with that item, not as already absent.
      const stagedInBatch = new Set(stagedWithRows);
      report.alreadyAbsent.push(...plan.absent.filter((id) => !stagedInBatch.has(id)));
      report.qitems.push(...plan.rows.map(({ qitemId, action, state }) => ({ qitemId, action, state, record: QUEUE_ROW_RECORD })));
      const rowAction = new Map(plan.rows.map((row) => [row.qitemId, row.action]));
      report.qitems.push(...stagedWithRows.map((qitemId) => ({ qitemId, action: rowAction.get(qitemId) ?? "delete", state: STAGED_PULL_STATE, record: STAGED_PULL_STATE })));
      afterBatch();
      await yieldToLoop();
    }
    if (absentAtSelect.length > 0) {
      // Rechecked as the markers are written: an id created since selection is live work, never certified absent.
      // An id that is only a staged pull item still waiting for its receiver (#3269) holds content here: that item is
      // removed with the marker, and reported as erased rather than already absent.
      const certify = (batch: string | null) => {
        const present = new Set((st.get(`SELECT qitem_id AS id FROM queue_items WHERE qitem_id IN ${IDS}`)
          .all({ ids: JSON.stringify(absentAtSelect) }) as Array<{ id: string }>).map((row) => row.id));
        const absent = absentAtSelect.filter((id) => !present.has(id));
        const staged = awaitingStagedPulls(db, plainOnly(absent));
        if (opts.apply && absent.length > 0) {
          const stagedIds = new Set(staged);
          // An erased staged item's marker has this host's origin; an id with nothing behind it has the replayed line's,
          // or none, and leaves a marker already there as it is.
          // A plain absent id keeps the marker already there, and its ledger line records that marker's origin, so a
          // replay writes the same record.
          const originOf = (qitemId: string) => stagedIds.has(qitemId) ? stagedOrigin(qitemId)
            : carried.has(qitemId) ? carried.get(qitemId)! : existingMarkerOrigin(st, qitemId);
          ledger(absent.map((qitemId) => ({ qitemId, action: "delete" as const, origin: originOf(qitemId),
            ...(stagedIds.has(qitemId) ? { record: STAGED_PULL_STATE } : { kind: bareKind(qitemId), keeps: !carried.has(qitemId) }) })), batch);
          removeAwaitingStagedPulls(db, staged);
          markErased(st, staged.map((qitemId) => ({ qitemId, origin: originOf(qitemId) })), opts.nowIso, reason, "merge", STAGED_PULL_STATE);
          // A replayed ledger line is committed evidence of an erasure from its origin: it merges into a marker already
          // there. A plain id with nothing behind it leaves that marker as it is.
          const bare = absent.filter((qitemId) => !stagedIds.has(qitemId));
          // Each kind is marked on its own: a queue row's (a replayed line or a report entry that says so), or unknown.
          for (const kind of new Set(bare.map(bareKind))) {
            const ofKind = bare.filter((qitemId) => bareKind(qitemId) === kind);
            markErased(st, ofKind.filter((qitemId) => carried.has(qitemId)).map((qitemId) => ({ qitemId, origin: originOf(qitemId) })), opts.nowIso, reason, "merge", kind);
            markErased(st, ofKind.filter((qitemId) => !carried.has(qitemId)).map((qitemId) => ({ qitemId, origin: originOf(qitemId) })), opts.nowIso, reason, "keep", kind);
          }
        }
        return { absent, staged, created: absentAtSelect.filter((id) => present.has(id)) };
      };
      const { absent, staged, created } = inBatch(certify);
      report.gaps.push(...created.map((qitemId) => ({ code: "changed-during-run" as const, qitemId })));
      const stagedSet = new Set(staged);
      report.qitems.push(...staged.map((qitemId) => ({ qitemId, action: "delete" as const, state: STAGED_PULL_STATE, record: STAGED_PULL_STATE })));
      report.alreadyAbsent.push(...absent.filter((id) => !stagedSet.has(id)));
      afterBatch();
    }
    if (scrubAbsentAtSelect.length > 0) {
      // A scrub of an id with no row: a staged pull item still waiting for its receiver has no content-free form, so it
      // is removed and its id kept as erased, as for a delete; a later row can't reuse the id, so a ledger replay of
      // this scrub can't reach unrelated work. Any other such id is not found.
      let created: string[] = [];
      const scrubStaged = (batch: string | null) => {
        const present = new Set((st.get(`SELECT qitem_id AS id FROM queue_items WHERE qitem_id IN ${IDS}`)
          .all({ ids: JSON.stringify(scrubAbsentAtSelect) }) as Array<{ id: string }>).map((row) => row.id));
        const staged = awaitingStagedPulls(db, plainOnly(scrubAbsentAtSelect.filter((id) => !present.has(id))));
        created = scrubAbsentAtSelect.filter((id) => present.has(id));
        if (opts.apply && staged.length > 0) {
          const marks = staged.map((qitemId) => ({ qitemId, origin: stagedOrigin(qitemId) }));
          ledger(marks.map((mark) => ({ ...mark, action: "scrub" as const, record: STAGED_PULL_STATE })), batch);
          removeAwaitingStagedPulls(db, staged);
          markErased(st, marks, opts.nowIso, reason, "merge", STAGED_PULL_STATE);
        }
        return staged;
      };
      const staged = new Set(inBatch(scrubStaged));
      const createdSet = new Set(created);
      report.qitems.push(...[...staged].map((qitemId) => ({ qitemId, action: "scrub" as const, state: STAGED_PULL_STATE, record: STAGED_PULL_STATE })));
      report.gaps.push(...created.map((qitemId) => ({ code: "changed-during-run" as const, qitemId })));
      report.gaps.push(...scrubAbsentAtSelect.filter((id) => !staged.has(id) && !createdSet.has(id)).map((qitemId) => ({ code: "not-found" as const, qitemId })));
      afterBatch();
    }

    if (stagedRecords.length > 0) {
      // A staged pull item's record (a ledger replay, or a report entry): the waiting item goes if it's here, and its id
      // is always kept as erased, whatever the action; a queue row with the same id is never touched. The marker of an
      // item found here has this host's origin (or the replayed line's); one not found here has the replayed line's
      // origin, or none, and leaves a marker already there as it is.
      const stagedIds = stagedRecords.map(([id]) => id);
      const applyRecords = (batch: string | null) => {
        const staged = awaitingStagedPulls(db, stagedIds);
        if (opts.apply) {
          const found = new Set(staged);
          const originOf = (qitemId: string) => found.has(qitemId) ? stagedOrigin(qitemId)
            : carried.has(qitemId) ? carried.get(qitemId)! : existingMarkerOrigin(st, qitemId);
          // A replayed line writes the kind it recorded (unknown for a line from before kinds), whether or not its stage is
          // still here, in the marker and in this run's own ledger line.
          const kindOf = (qitemId: string): EraseRecord | null => carriedKind.has(qitemId) ? carriedKind.get(qitemId)! : STAGED_PULL_STATE;
          ledger(stagedRecords.map(([qitemId, action]) => ({ qitemId, action, record: STAGED_PULL_STATE, origin: originOf(qitemId),
            kind: kindOf(qitemId), keeps: !found.has(qitemId) && !carried.has(qitemId) })), batch);
          removeAwaitingStagedPulls(db, staged);
          markErased(st, staged.map((qitemId) => ({ qitemId, origin: originOf(qitemId), kind: kindOf(qitemId) })), opts.nowIso, reason, "merge", STAGED_PULL_STATE);
          const notFound = stagedIds.filter((qitemId) => !found.has(qitemId));
          markErased(st, notFound.filter((qitemId) => carried.has(qitemId)).map((qitemId) => ({ qitemId, origin: originOf(qitemId), kind: kindOf(qitemId) })),
            opts.nowIso, reason, "merge", STAGED_PULL_STATE);
          markErased(st, notFound.filter((qitemId) => !carried.has(qitemId)).map((qitemId) => ({ qitemId, origin: originOf(qitemId) })), opts.nowIso, reason, "keep", STAGED_PULL_STATE);
        }
        return staged;
      };
      const removed = new Set(inBatch(applyRecords));
      const action = new Map(stagedRecords);
      report.qitems.push(...[...removed].map((qitemId) => ({ qitemId, action: action.get(qitemId)!, state: STAGED_PULL_STATE, record: STAGED_PULL_STATE })));
      report.alreadyAbsent.push(...stagedIds.filter((id) => !removed.has(id)));
      afterBatch();
    }

    // 4. Account deletion's other passes, once every row is done.
    if (scope.kind === "members" && report.complete) {
      stage = "unlinked";
      report.unlinked = eraseUnlinked(db, st, {
        members, plannedActions, plannedDispositions, erasedRows: report.qitems.map((row) => row.qitemId),
      }, opts.apply, opts.nowIso);
      if (rig !== null) {
        stage = "rig";
        report.rig = { id: rig.id, found: rig.found, verified: rig.verified, erased: {}, left: {}, unknown: [] };
        const guard = proofMark !== undefined && tables !== undefined ? neverMemberGuard(db, tables, rig, proofMark, classifyHost) : undefined;
        await eraseRigRecords(db, st, { ...rig, members, digest: membersDigest(scope.members), erasedRows: report.qitems.map(row => row.qitemId) }, opts.apply, opts.nowIso, report.rig, guard);
      }
      // Staged pull items (#3269) the account's seats sent, still waiting for their receiver: they hold content here and
      // aren't queue rows, so the passes above don't reach them. Each is removed, its id kept as erased, and reported in
      // qitems with the state staged-pull; the ledger records it as a delete for a replay. A destination names a seat on
      // the receiving host, so an item only addressed to a member's name is another account's and is left, as mixed.
      stage = "unlinked";
      const { sent, addressedOnly } = awaitingStagedPullsOf(db, memberSet, selfHostIdOf(db));
      report.mixed.push(...addressedOnly.map((qitemId) => ({ qitemId, memberEndpoint: "destination" as const })));
      const removeStaged = (batch: string | null) => {
        const staged = awaitingStagedPullsOf(db, memberSet, selfHostIdOf(db)).sent;
        if (opts.apply && staged.length > 0) {
          const marks = staged.map((qitemId) => ({ qitemId, origin: selfOrigin }));
          ledger(marks.map((mark) => ({ ...mark, action: "delete" as const, record: STAGED_PULL_STATE })), batch);
          removeAwaitingStagedPulls(db, staged);
          // As for a deleted row: the id is kept, so a retried create isn't staged again. This host staged it.
          markErased(st, marks, opts.nowIso, reason, "merge", STAGED_PULL_STATE);
        }
        return staged;
      };
      const staged = sent.length > 0 ? inBatch(removeStaged) : [];
      report.qitems.push(...staged.map((qitemId) => ({ qitemId, action: "delete" as const, state: STAGED_PULL_STATE, record: STAGED_PULL_STATE })));
      afterBatch();
    }
  } catch (err) {
    // Everything listed so far was committed; the caller keeps those ids, and a rerun continues.
    report.complete = false;
    report.error = { stage, message: err instanceof Error ? err.message : String(err) };
  }

  const unlinkedLeft = report.unlinked ? report.unlinked.mixedEntries + report.unlinked.referencedStreamItems : 0;
  const rigLeft = report.rig ? Object.values(report.rig.left).reduce((sum, n) => sum + n, 0) + report.rig.unknown.length : 0;
  report.clean = report.complete && report.mixed.length === 0 && report.gaps.length === 0 && unlinkedLeft === 0 && rigLeft === 0
    && report.unreadableEvents.length === 0 && !report.keptCopies.some((copy) => copy.ownership === "mixed");
  return report;
}

/** Account deletion's second pass: outbox and inbox entries no queue row owns between two members, or between a
 *  member and OpenRig (its wake for a row erased earlier, say), and the members' stream items. An entry with one
 *  member endpoint and the other outside the account, or a stream item something still references, is counted and
 *  left. Rows and references this run erases are counted as they were before it, so a dry run and an apply report the
 *  same set. */
function eraseUnlinked(db: Database.Database, st: Statements,
  plan: { members: string; plannedActions: string[]; plannedDispositions: string[]; erasedRows: string[] }, apply: boolean, at: string): NonNullable<EraseReport["unlinked"]> {
  // A row this run erased still owns its copies here: they were reported with it (keptCopies), not as unowned.
  const rows = "(SELECT qitem_id FROM queue_items UNION ALL SELECT value FROM json_each(@rows))";
  // COALESCE: an entry with no pointer is unowned, not unknown (NULL IN (...) would drop it from both counts).
  const ownedOutbox = `(COALESCE(audit_pointer, '') IN ${rows}
      OR (outbox_id LIKE 'wake-intent-%' AND substr(outbox_id, 13) IN ${rows}))`;
  const ownedInbox = `(COALESCE(absorbed_qitem_id, '') IN ${rows} OR COALESCE(audit_pointer, '') IN ${rows})`;
  // A member, or OpenRig's own session: isOpenRigSender in SQL. The prefix is compared exactly, since LIKE ignores
  // ASCII case and reads _ as a wildcard.
  const accountSide = (column: string) =>
    `(${column} IN ${MEMBERS} OR ${column} = '${OPENRIG_SENDER}' OR substr(${column}, 1, 7) = 'system:')`;
  const both = `${accountSide("sender_session")} AND ${accountSide("destination_session")}
      AND (sender_session IN ${MEMBERS} OR destination_session IN ${MEMBERS})`;
  const fromMember = `sender_session IN ${MEMBERS} AND NOT ${accountSide("destination_session")}`;
  const toMember = `destination_session IN ${MEMBERS} AND NOT ${accountSide("sender_session")}`;
  // The same references the stream pass keeps an item for (queue-retention pruneStreamItems), less this run's own.
  const classificationColumns = new Set((db.prepare("PRAGMA table_info(project_classifications)").all() as Array<{ name: string }>)
    .map((column) => column.name));
  const notPlannedAction = "action_id NOT IN (SELECT value FROM json_each(@actions))";
  const references = [
    "SELECT stream_item_id FROM project_classifications WHERE stream_item_id IS NOT NULL",
    ...(classificationColumns.has("duplicate_of_stream_item_id")
      ? ["SELECT duplicate_of_stream_item_id FROM project_classifications WHERE duplicate_of_stream_item_id IS NOT NULL"] : []),
    "SELECT stream_item_id FROM classification_attempts WHERE stream_item_id IS NOT NULL",
    "SELECT stream_item_id FROM stream_dispositions WHERE stream_item_id IS NOT NULL AND stream_item_id NOT IN (SELECT value FROM json_each(@dispositions))",
    `SELECT stream_item_id FROM stream_reader_actions WHERE stream_item_id IS NOT NULL AND ${notPlannedAction}`,
    `SELECT duplicate_of FROM stream_reader_actions WHERE duplicate_of IS NOT NULL AND ${notPlannedAction}`,
  ];
  const referenced = `stream_item_id IN (${references.join(" UNION ")})`;
  const params = { members: plan.members, actions: JSON.stringify(plan.plannedActions), dispositions: JSON.stringify(plan.plannedDispositions),
    rows: JSON.stringify(plan.erasedRows) };
  // Select and erase under the same snapshot: a native source cannot cross account ownership between them.
  return db.transaction(() => {
    const outbox = new OutboxHandler(db);
    const nativeIds = (st.get(`SELECT outbox_id AS id FROM outbox_entries WHERE ${both} AND NOT ${ownedOutbox}
      AND (json_extract(guard_delivery,'$.runner') IS NOT NULL OR json_extract(guard_delivery,'$.nativeRequestId') IS NOT NULL OR json_extract(guard_delivery,'$.inputRoute')='native')`)
      .all(params) as { id: string }[]).map(row => row.id);
    const result = {
      ...(nativeIds.length ? { nativeCustodyRetained: nativeIds.length } : {}),
      outbox: st.count(`SELECT COUNT(*) AS n FROM outbox_entries WHERE ${both} AND NOT ${ownedOutbox}`, params) - nativeIds.length,
      inbox: st.count(`SELECT COUNT(*) AS n FROM inbox_entries WHERE ${both} AND NOT ${ownedInbox}`, params),
      streamItems: st.count(`SELECT COUNT(*) AS n FROM stream_items WHERE source_session IN ${MEMBERS} AND NOT ${referenced}`, params),
      // A row's own copies are reported with that row (mixed, keptCopies); these are the entries no row owns.
      mixedEntries: [fromMember, toMember].reduce((sum, where) =>
        sum + st.count(`SELECT COUNT(*) AS n FROM outbox_entries WHERE ${where} AND NOT ${ownedOutbox}`, params)
        + st.count(`SELECT COUNT(*) AS n FROM inbox_entries WHERE ${where} AND NOT ${ownedInbox}`, params), 0),
      referencedStreamItems: st.count(`SELECT COUNT(*) AS n FROM stream_items WHERE source_session IN ${MEMBERS} AND ${referenced}`, params),
    };
    if (apply) {
      for (const id of nativeIds) outbox.eraseRunner(id, at);
      // Native sources now have empty endpoints; only legacy rows still match this physical-delete scope.
      st.get(`DELETE FROM outbox_entries WHERE ${both} AND NOT ${ownedOutbox}`).run(params);
      st.get(`DELETE FROM inbox_entries WHERE ${both} AND NOT ${ownedInbox}`).run(params);
      st.get(`DELETE FROM stream_items WHERE source_session IN ${MEMBERS} AND NOT ${referenced}`).run(params);
    }
    return result;
  })();
}

// The account rig's own records that outlive the rig (no cascading key to it), in delete order: dependents first.
// byRigId: requires a verified rig id. NODES: the rig's nodes, while it has them.
const NODES = "(SELECT id FROM nodes WHERE rig_id = @rig)";
const renameNodes = (tables: ReadonlySet<string>) => tables.has("seat_storage_owners")
  ? `(SELECT id FROM nodes WHERE rig_id = @rig UNION SELECT node_id FROM seat_storage_owners WHERE rig_id = @rig)` : NODES;
const RIG_RECORDS: Array<{ table: string; where: string | ((tables: ReadonlySet<string>) => string); byRigId: boolean }> = [
  { table: "seat_identity_carries", where: tables => `rename_id IN (${[
    ...(tables.has("seat_renames") ? [`SELECT rename_id FROM seat_renames WHERE node_id IN ${renameNodes(tables)}`] : []),
    ...(tables.has("seat_address_releases") ? [`SELECT rename_id FROM seat_address_releases WHERE node_id IN ${renameNodes(tables)}`] : []),
  ].join(" UNION ") || "SELECT NULL"})`, byRigId: true },
  { table: "seat_address_releases", where: tables => `node_id IN ${renameNodes(tables)}`, byRigId: true },
  { table: "seat_renames", where: tables => `node_id IN ${renameNodes(tables)}`, byRigId: true },
  { table: "slack_seat_owners", where: tables => `node_id IN ${renameNodes(tables)}
    OR (kind='source' AND reference IN (SELECT value FROM json_each(@erasedRows)))
    OR (kind='root' AND reference IN (SELECT json_array(channel,thread_ts) FROM thread_seat_map WHERE seat IN ${MEMBERS}))
    OR (kind='part' AND reference IN (SELECT json_array(channel,message_ts) FROM thread_part_map WHERE seat IN ${MEMBERS}))`, byRigId: true },
  { table: "events", where: "rig_id = @rig", byRigId: true },
  { table: "events", where: `node_id IN ${NODES}`, byRigId: false },
  { table: "snapshots", where: "rig_id = @rig", byRigId: true },
  { table: "operation_correlations", where: "rig_id = @rig", byRigId: true },
  { table: "bootstrap_actions", where: "bootstrap_id IN (SELECT id FROM bootstrap_runs WHERE rig_id = @rig)", byRigId: true },
  { table: "bootstrap_runs", where: "rig_id = @rig", byRigId: true },
  { table: "seat_identity_verdicts", where: `node_id IN ${NODES} OR session_name IN ${MEMBERS}`, byRigId: false },
  { table: "seat_delivery_guard_changes", where: `node_id IN ${NODES}`, byRigId: false },
  { table: "environment_operations",
    where: `binding_id IN (SELECT binding_id FROM environment_bindings WHERE node_id IN ${NODES} OR seat IN ${MEMBERS})`, byRigId: false },
  { table: "environment_bindings", where: `node_id IN ${NODES} OR seat IN ${MEMBERS}`, byRigId: false },
  { table: "usage_samples", where: `node_id IN ${NODES} OR seat_session IN ${MEMBERS}`, byRigId: false },
  { table: "pi_usage_entries", where: `node_id IN ${NODES} OR seat_session IN ${MEMBERS}`, byRigId: false },
  { table: "pi_usage_charges", where: `seat_session IN ${MEMBERS}`, byRigId: false },
  { table: "watchdog_history",
    where: `delivery_target_session IN ${MEMBERS} OR job_id IN (SELECT job_id FROM watchdog_jobs WHERE target_session IN ${MEMBERS})`, byRigId: false },
  { table: "watchdog_jobs", where: `target_session IN ${MEMBERS}`, byRigId: false },
  { table: "stream_subscriptions", where: `reader_session IN ${MEMBERS}`, byRigId: false },
  { table: "thread_seat_map", where: `seat IN ${MEMBERS}`, byRigId: false },
  { table: "thread_part_map", where: `seat IN ${MEMBERS}`, byRigId: false },
  { table: "seat_storage_owners", where: "rig_id = @rig", byRigId: true },
];
// Records that name the account but also belong to someone or something else: counted and left. byName: matched by
// the rig's name, which an unverified removed rig doesn't have, so those are unknown rather than zero.
const RIG_RECORDS_LEFT: Array<{ table: string; where: string; byName: boolean }> = [
  { table: "watchdog_jobs", where: `registered_by_session IN ${MEMBERS} AND target_session NOT IN ${MEMBERS}`, byName: false },
  { table: "workflow_instances", where: `created_by_session IN ${MEMBERS}`, byName: false },
  { table: "workflow_instances", where: "bound_rig = @rigName", byName: true },
  { table: "workflow_specs", where: "target_rig = @rigName", byName: true },
  { table: "classifier_leases", where: `classifier_session IN ${MEMBERS} OR reclaimed_by_session IN ${MEMBERS}`, byName: false },
  { table: "views_custom", where: `registered_by_session IN ${MEMBERS}`, byName: false },
];
const RIG_RECORDS_CHUNK = 1_000;

/** The account rig's records, counted into `out` as each chunk commits, so a pass that stops partway still reports
 *  what it erased. */
async function eraseRigRecords(db: Database.Database, st: Statements,
  rig: { id: string; name: string | null; found: boolean; verified: boolean; completedAt: string | null; members: string; digest: string; erasedRows: string[] },
  apply: boolean, nowIso: string, out: NonNullable<EraseReport["rig"]>, guard?: (full?: boolean) => void): Promise<void> {
  const tables = tableNames(db);
  const params = { rig: rig.id, rigName: rig.name ?? "", members: rig.members, erasedRows: JSON.stringify(rig.erasedRows) };
  const add = (into: Record<string, number>, table: string, n: number) => {
    into[table] = (into[table] ?? 0) + n;
  };
  // Surviving cross-account rows must not turn a deleted identity pin back into a released-name lookup.
  // These writes and the release deletion share the same chunk transaction; no private history or marker is retained.
  const clearReleasedReturns = (condition: string) => {
    if (!tables.has("queue_seat_owners")) return;
    const releases = `SELECT rowid FROM seat_address_releases WHERE ${condition} LIMIT ${RIG_RECORDS_CHUNK}`;
    st.get(`UPDATE queue_items SET return_route=NULL, return_route_basis=NULL WHERE qitem_id IN (
      SELECT o.qitem_id FROM queue_seat_owners o JOIN seat_address_releases r ON r.node_id=o.return_node_id
      JOIN queue_items q ON q.qitem_id=o.qitem_id WHERE r.rowid IN (${releases}) AND q.return_route=r.address)`).run(params);
    st.get(`UPDATE queue_seat_owners SET return_node_id=NULL WHERE return_node_id IN (
      SELECT node_id FROM seat_address_releases WHERE rowid IN (${releases}))
      AND qitem_id IN (SELECT qitem_id FROM queue_items WHERE return_route IS NULL)`).run(params);
  };
  for (const { table, where, byRigId } of RIG_RECORDS) {
    if (!tables.has(table)) continue;
    const condition = typeof where === "string" ? where : where(tables);
    if (byRigId && !rig.verified) {
      // An unverified id: its records are counted and left, never erased on a guess.
      add(out.left, table, st.count(`SELECT COUNT(*) AS n FROM ${table} WHERE ${condition}`, params));
      continue;
    }
    if (!apply) {
      add(out.erased, table, st.count(`SELECT COUNT(*) AS n FROM ${table} WHERE ${condition}`, params));
      continue;
    }
    add(out.erased, table, 0);
    // In chunks by rowid (every one of these tables has one; a declared key can be NULL), so a large table (events)
    // never holds the daemon in one statement. A guard rechecks its proof in each chunk's own transaction.
    const chunk = st.get(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${condition} LIMIT ${RIG_RECORDS_CHUNK})`);
    const run = db.transaction(() => {
      guard?.();
      if (table === "seat_address_releases") clearReleasedReturns(condition);
      return chunk.run(params).changes;
    });
    for (let changes = run(); changes > 0; changes = run()) {
      add(out.erased, table, changes);
      await yieldToLoop();
    }
  }
  const unknown = new Set<string>();
  for (const { table, where, byName } of RIG_RECORDS_LEFT) {
    if (!tables.has(table)) continue;
    if (byName && rig.name === null) {
      // No name to count by. After a completed erasure that's expected: these were empty when it completed.
      if (rig.completedAt === null) unknown.add(table);
    } else {
      add(out.left, table, st.count(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, params));
    }
  }
  out.unknown = [...unknown];
  const leftTotal = Object.values(out.left).reduce((sum, n) => sum + n, 0);
  if (rig.completedAt !== null) out.completedAt = rig.completedAt;
  if (apply && rig.verified) db.transaction(() => {
    guard?.(true);
    if (rig.found) {
      // While the rig exists, its id and name are kept with this membership, so the run after its removal is verified.
      db.prepare(`INSERT INTO queue_erased_rigs (rig_id, rig_name, members_digest, verified_at, completed_at) VALUES (?, ?, ?, ?, NULL)
          ON CONFLICT(rig_id) DO UPDATE SET rig_name = excluded.rig_name, members_digest = excluded.members_digest,
          verified_at = excluded.verified_at, completed_at = NULL`).run(rig.id, rig.name, rig.digest, nowIso);
    } else if (leftTotal === 0 && unknown.size === 0 && rig.completedAt === null) {
      // After the removal, once nothing of the rig is left, the record becomes a completion receipt: the name goes,
      // and the id, membership digest and time stay, so an identical rerun (say, after a lost response) still
      // verifies and reports the same clean result.
      db.prepare("UPDATE queue_erased_rigs SET rig_name = '', completed_at = ? WHERE rig_id = ?").run(nowIso, rig.id);
      out.completedAt = nowIso;
    }
  })();
}

function tableNames(db: Database.Database): Set<string> {
  return new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name));
}
