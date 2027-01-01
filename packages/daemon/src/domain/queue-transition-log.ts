import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { ClosureReason } from "@openrig/work-rules/hot-potato-enforcer";
import { archiveWhereClause } from "./rig-repository.js";
import { isHumanSeatSessionRef, parseSessionName } from "./session-name.js";
import { REPLY_TO_CHOICE_ACTOR } from "./reply-to-choice.js";
import { isRecognisedDateOrTime } from "./time-bound-advisory.js";

/** Keep byte-identical to the WHERE of migration 239's partial indexes, which let a read that includes it skip every
 *  other transition. */
const SLACK_OWNER_NOTICE_NOTE = "transition_note LIKE 'slack-owner-notification-%'";

/** The note a cross-host handoff's delivery record starts with (#4345): a note-only transition by the daemon that keeps what a handoff
 *  delivered while its source kept a canceled, failed or denied state. It is a note, never a state change or a close. */
export const KEPT_HANDOFF_NOTE_PREFIX = "cross-host-handoff-kept ";

/** An SQL condition that is true for a delivery record's row, for a reader that lists state changes (which a record is not). It is the small
 *  mirror of `keptHandoffRecordOf` (queue-erasure.ts), the one record test: the daemon's actor, no identity provenance (when the table has
 *  the column), no closure reason, and a note that is the record's prefix and a JSON object. Only the daemon's own code writes under that
 *  actor with no provenance (a caller's request carries one), so the fields need no second check here; a note the record test refuses is
 *  cleared by a scrub whether or not this lists it. `alias` is the table's alias in the query; `hasProvenance` is false for a table without
 *  the provenance column. */
export const keptHandoffRecordSql = (alias: string, hasProvenance = true): string => {
  const note = `${alias}.transition_note`;
  return `(${alias}.actor_session = '${REPLY_TO_CHOICE_ACTOR}' AND ${alias}.closure_reason IS NULL${hasProvenance ? ` AND ${alias}.identity_provenance IS NULL` : ""}
    AND ${note} LIKE '${KEPT_HANDOFF_NOTE_PREFIX}%' AND CASE WHEN json_valid(substr(${note}, ${KEPT_HANDOFF_NOTE_PREFIX.length + 1})) THEN json_type(substr(${note}, ${KEPT_HANDOFF_NOTE_PREFIX.length + 1})) = 'object' ELSE 0 END)`;
};

/** `keptHandoffRecordSql` for a table of this database: with the provenance condition when the table has the column. */
export function keptHandoffRecordSqlFor(db: Database.Database, table: string, alias: string): string {
  const hasProvenance = (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === "identity_provenance");
  return keptHandoffRecordSql(alias, hasProvenance);
}

/** The note a pulled reply's history gets when it is linked to a parent that arrived after it, and its actor (#4345). */
export const REPLY_LINKED_NOTE_PREFIX = "reply linked to its parent";
export const REPLY_LINKED_NOTE_ACTOR = "daemon@system";

/** An SQL condition that is true for a reply-link note's row, for a reader that lists state changes (#4345). The note is written in
 *  the reply's current state, so a reader that shows every transition in a closed state as a close would show it as a second one.
 *  It is a note only: the daemon's actor, no identity provenance (when the table has the column), no closure reason, and the note's
 *  prefix, or the bare prefix that a scrub leaves of it. Never null, so `NOT` of it keeps every other row. `alias` is the table's
 *  alias in the query. */
export const replyLinkedNoteSql = (alias: string, hasProvenance = true): string =>
  `COALESCE(${alias}.actor_session = '${REPLY_LINKED_NOTE_ACTOR}' AND ${alias}.closure_reason IS NULL`
  + `${hasProvenance ? ` AND ${alias}.identity_provenance IS NULL` : ""}`
  // The bare prefix, or the prefix and a space: a byte-order range (a space sorts just before "!"), which calls no SQL function.
  + ` AND (${alias}.transition_note = '${REPLY_LINKED_NOTE_PREFIX}'`
  + ` OR (${alias}.transition_note >= '${REPLY_LINKED_NOTE_PREFIX} ' AND ${alias}.transition_note < '${REPLY_LINKED_NOTE_PREFIX}!')), 0)`;

/** `replyLinkedNoteSql` for a table of this database: with the provenance condition when the table has the column. */
export function replyLinkedNoteSqlFor(db: Database.Database, table: string, alias: string): string {
  const hasProvenance = (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === "identity_provenance");
  return replyLinkedNoteSql(alias, hasProvenance);
}

export const OWNER_NOTIFICATION_LEVELS = ["RECORD", "NOTICE", "ALERT"] as const;
export type OwnerNotificationLevel = (typeof OWNER_NOTIFICATION_LEVELS)[number];

export const RELAY_OWNER_NOTIFICATION_ACCEPTED_PREFIX = "relay-owner-notification-accepted" as const;
export const RELAY_OWNER_NOTIFICATION_TRANSPORT_FAILED_PREFIX = "relay-owner-notification-transport-failed" as const;

export interface RelayOwnerNotificationReceipt {
  notificationKey: string;
  deliveryId: string | null;
  connectorRef: string | null;
  replyRef: string | null;
  replyRefHash: string | null;
  revision: string | null;
  episodeKey: string | null;
  level: OwnerNotificationLevel | null;
  kind: string | null;
  digest: string | null;
}

export interface FormatRelayOwnerNotificationAcceptedInput {
  notificationKey: string;
  deliveryId?: string | null;
  connectorRef?: string | null;
  replyRef?: string | null;
  replyRefHash?: string | null;
  revision?: string | null;
  episodeKey?: string | null;
  level?: OwnerNotificationLevel | string | null;
  kind?: string | null;
  digest?: string | null;
}

export interface RelayOwnerNotificationTransportFailure {
  notificationKey: string;
  connectorRef: string | null;
  failureClass: string;
  error: string;
}

export interface FormatRelayOwnerNotificationTransportFailedInput {
  notificationKey: string;
  connectorRef?: string | null;
  failureClass: string;
  detail: string;
}

function encodeReceiptToken(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return trimmed.replace(/%|[\s=]/g, (ch) => encodeURIComponent(ch));
}

function encodeConnectorRefToken(value: string | null | undefined): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  return encodeURIComponent(value);
}

function decodeReceiptToken(value: string | null | undefined): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export function formatRelayOwnerNotificationAccepted(input: FormatRelayOwnerNotificationAcceptedInput): string {
  const notificationKey = typeof input.notificationKey === "string" ? input.notificationKey.trim() : "";
  if (!notificationKey || /\s/.test(notificationKey)) {
    throw new Error("formatRelayOwnerNotificationAccepted requires a non-empty notificationKey");
  }
  const deliveryId = encodeReceiptToken(input.deliveryId);
  const connectorRef = encodeConnectorRefToken(input.connectorRef ?? null);
  const rawReplyRef = typeof input.replyRef === "string" && input.replyRef.trim().length > 0 ? input.replyRef.trim() : null;
  const replyRef = encodeReceiptToken(rawReplyRef);
  const replyRefHash =
    encodeReceiptToken(input.replyRefHash) ??
    (rawReplyRef ? createHash("sha256").update(rawReplyRef).digest("hex") : null);
  const revision = encodeReceiptToken(input.revision);
  const episodeKey = encodeReceiptToken(input.episodeKey);
  const level = encodeReceiptToken(input.level);
  const kind = encodeReceiptToken(input.kind);
  const digest = encodeReceiptToken(input.digest);

  const tokens = [`${RELAY_OWNER_NOTIFICATION_ACCEPTED_PREFIX}`, `notification_key=${notificationKey}`];
  if (deliveryId) tokens.push(`delivery_id=${deliveryId}`);
  if (connectorRef) tokens.push(`connector_ref=${connectorRef}`);
  if (replyRef) tokens.push(`reply_ref=${replyRef}`);
  if (replyRefHash) tokens.push(`reply_ref_hash=${replyRefHash}`);
  if (revision) tokens.push(`revision=${revision}`);
  if (episodeKey) tokens.push(`episode_key=${episodeKey}`);
  if (level) tokens.push(`level=${level}`);
  if (kind) tokens.push(`kind=${kind}`);
  if (digest) tokens.push(`digest=${digest}`);
  return tokens.join(" ");
}

export function parseRelayOwnerNotificationAccepted(
  note: string | null | undefined,
): RelayOwnerNotificationReceipt | null {
  if (!note || !note.startsWith(`${RELAY_OWNER_NOTIFICATION_ACCEPTED_PREFIX} `)) return null;
  const fields = note.trim().split(/\s+/);
  const rawValue = (...names: string[]): string | null => {
    for (const name of names) {
      const prefix = `${name}=`;
      const found = fields.find((field) => field.startsWith(prefix));
      if (found) {
        const sliced = found.slice(prefix.length);
        if (sliced.length > 0) return sliced;
      }
    }
    return null;
  };
  const decodedValue = (...names: string[]): string | null => decodeReceiptToken(rawValue(...names));
  const notificationKey = rawValue("notification_key");
  if (!notificationKey) return null;
  const replyRef = decodedValue("reply_ref");
  const replyRefHash =
    decodedValue("reply_ref_hash") ??
    (replyRef ? createHash("sha256").update(replyRef).digest("hex") : null);
  const rawLevel = decodedValue("level");
  const level =
    rawLevel && OWNER_NOTIFICATION_LEVELS.includes(rawLevel as OwnerNotificationLevel)
      ? (rawLevel as OwnerNotificationLevel)
      : null;
  return {
    notificationKey,
    deliveryId: decodedValue("delivery_id"),
    connectorRef: decodedValue("connector_ref"),
    replyRef,
    replyRefHash,
    revision: decodedValue("revision"),
    episodeKey: decodedValue("episode_key"),
    level,
    kind: decodedValue("kind"),
    digest: decodedValue("digest"),
  };
}

export function formatRelayOwnerNotificationTransportFailed(
  input: FormatRelayOwnerNotificationTransportFailedInput,
): string {
  const notificationKey = typeof input.notificationKey === "string" ? input.notificationKey.trim() : "";
  if (!notificationKey || /\s/.test(notificationKey)) {
    throw new Error("formatRelayOwnerNotificationTransportFailed requires a non-empty notificationKey");
  }
  const connectorRef = encodeConnectorRefToken(input.connectorRef ?? null);
  const failureClass = encodeReceiptToken(input.failureClass);
  if (!failureClass) {
    throw new Error("formatRelayOwnerNotificationTransportFailed requires a non-empty failureClass");
  }
  const detail = typeof input.detail === "string" ? input.detail.replace(/[\r\n]+/g, " ").trim() : "";
  const tokens = [
    `${RELAY_OWNER_NOTIFICATION_TRANSPORT_FAILED_PREFIX}`,
    `notification_key=${notificationKey}`,
  ];
  if (connectorRef) tokens.push(`connector_ref=${connectorRef}`);
  tokens.push(`class=${failureClass}`);
  tokens.push(`error=${detail}`);
  return tokens.join(" ");
}

export function parseRelayOwnerNotificationTransportFailed(
  note: string | null | undefined,
): RelayOwnerNotificationTransportFailure | null {
  if (!note || !note.startsWith(`${RELAY_OWNER_NOTIFICATION_TRANSPORT_FAILED_PREFIX} `)) return null;
  const trimmed = note.trim();
  const fields = trimmed.split(/\s+/);
  const rawValue = (...names: string[]): string | null => {
    for (const name of names) {
      const prefix = `${name}=`;
      const found = fields.find((field) => field.startsWith(prefix));
      if (found) {
        const sliced = found.slice(prefix.length);
        if (sliced.length > 0) return sliced;
      }
    }
    return null;
  };
  const notificationKey = rawValue("notification_key");
  if (!notificationKey) return null;
  const connectorRef = decodeReceiptToken(rawValue("connector_ref"));
  const failureClass = decodeReceiptToken(rawValue("class"));
  if (!failureClass) return null;
  const errorIdx = trimmed.indexOf(" error=");
  const error = errorIdx >= 0 ? trimmed.slice(errorIdx + " error=".length) : (rawValue("error") ?? "");
  return {
    notificationKey,
    connectorRef,
    failureClass,
    error,
  };
}

export function ownerNotificationLevelAtLeast(
  level: OwnerNotificationLevel,
  minimum: OwnerNotificationLevel,
): boolean {
  return OWNER_NOTIFICATION_LEVELS.indexOf(level) >= OWNER_NOTIFICATION_LEVELS.indexOf(minimum);
}

export interface QueueTransition {
  importedFrom?: { hostId: string; mintedAt: string; transitionId: number };
  transitionId: number;
  qitemId: string;
  ts: string;
  state: string;
  transitionNote: string | null;
  actorSession: string;
  closureReason: ClosureReason | null;
  closureTarget: string | null;
  /** P21 §4 era-stamp: how actorSession was established. `transport:v1` = derived from the
   *  transport chokepoint; null/absent = claimed-era (pre-verification), never re-labeled. */
  identityProvenance: string | null;
  /** With `principal:v1`, the checked MCP caller (JSON: source, id and optional grant/version).
   *  With `gateway:slack:v1` or `gateway:text:v1`, the registered person's entity id mapped from Slack or from their
   *  phone. Otherwise null. */
  identityPrincipal: string | null;
  /** The recorded writer's runtime at the time of the write, when known. */
  writerRuntime?: string;
  ownerNotificationKind: string | null;
  ownerNotificationLevel: OwnerNotificationLevel;
}

export interface QueueTransitionInput {
  qitemId: string;
  state: string;
  actorSession: string;
  transitionNote?: string;
  closureReason?: ClosureReason;
  closureTarget?: string;
  /** P21 §4 era-stamp: the route passes `transport:v1` when actorSession came from the transport
   *  header chokepoint; omit (null) for system/claimed-era transitions — absence is the marker. */
  identityProvenance?: string | null;
  /** The MCP principal (`principal:v1`) or registered person (`gateway:slack:v1`, `gateway:text:v1`) that made this change. */
  identityPrincipal?: string | null;
  writerRuntime?: string;
  ownerNotificationKind?: string | null;
  ownerNotificationLevel?: OwnerNotificationLevel | null;
}

export type RecentQueueTransitionTargetKind = "qitem" | "slice" | "mission";
export type RecentQueueTransitionScope = { kind: "instance" } | { kind: "rig"; rig: string };

/** A compact product event derived only from typed queue state and closure fields.
 * The authored queue summary is presentation only; it never participates in
 * event normalization. transition_note and body remain excluded from event
 * semantics so prose cannot silently become one; `bodyPreview` below is display text only. */
export interface RecentQueueTransition {
  transitionId: number;
  qitemId: string;
  ts: string;
  actorSession: string;
  writerRuntime?: string;
  change: string;
  /** The authored queue summary, trimmed; null when the row has none. Never filled with derived text. */
  summary: string | null;
  /** Display text derived from the body, only for a row with no authored summary (null otherwise).
   * It is the first non-blank line within the first 2,000 characters of the body, trimmed and cut to at
   * most 240 code points (the last three being "..." when cut). It is null when the summary is
   * present, the body is empty, or no non-blank line occurs within those 2,000 characters. SQLite's text
   * substr stops at an embedded NUL, so the line also ends there, and a NUL before any text gives null. */
  bodyPreview: string | null;
  rig: string;
  targetKind: RecentQueueTransitionTargetKind;
  target: string;
}

interface QueueTransitionRow {
  transition_id: number;
  qitem_id: string;
  ts: string;
  state: string;
  transition_note: string | null;
  actor_session: string;
  closure_reason: string | null;
  closure_target: string | null;
  identity_provenance?: string | null;
  identity_principal?: string | null;
  writer_runtime?: string | null;
  owner_notification_kind?: string | null;
  owner_notification_level?: string | null;
}

interface RecentQueueTransitionRow {
  transition_id: number;
  qitem_id: string;
  ts: string;
  state: string;
  actor_session: string;
  writer_runtime: string | null;
  closure_reason: string | null;
  closure_target: string | null;
  tags: string | null;
  summary: string | null;
  /** The first 2,000 characters of the body, read only when the summary is blank (null otherwise). */
  body_head: string | null;
  previous_state: string | null;
  destination_session: string;
  source_session: string;
}

export const DEFAULT_RECENT_TRANSITIONS_LIMIT = 20;
export const MAX_RECENT_TRANSITIONS_LIMIT = 1000;

/** How much of a body is read for bodyPreview, and the longest preview shown (the Story card's preview bound). */
const BODY_HEAD_CODE_POINTS = 2000;
const BODY_PREVIEW_MAX_CODE_POINTS = 240;
/** The characters String.prototype.trim() strips, for SQLite's ltrim (whose default strips spaces only): a summary made of
 * these alone is blank, which is when the body is read for bodyPreview. */
const TRIM_CHARS = String.fromCharCode(9, 10, 11, 12, 13, 32, 160, 5760, ...Array.from({ length: 11 }, (_, i) => 8192 + i), 8232, 8233, 8239, 8287, 12288, 65279);
/** The first non-blank line of a body's head, for a row that has no summary: the rule the TUI already applied
 * to rows it had loaded. Cut by code point, so a multibyte character is never split. */
function bodyPreview(bodyHead: string | null): string | null {
  const line = bodyHead?.split("\n").find((candidate) => candidate.trim())?.trim();
  if (!line) return null;
  const points = Array.from(line);
  return points.length > BODY_PREVIEW_MAX_CODE_POINTS ? `${points.slice(0, BODY_PREVIEW_MAX_CODE_POINTS - 3).join("")}...` : line;
}

function sessionRig(session: string, knownRigs: ReadonlySet<string>): string | null {
  if (isHumanSeatSessionRef(session)) return null;
  const parsed = parseSessionName(session);
  return parsed.kind === "canonical" && knownRigs.has(parsed.rig) ? parsed.rig : null;
}

function recentTarget(row: RecentQueueTransitionRow): Pick<RecentQueueTransition, "targetKind" | "target"> {
  let tags: string[] = [];
  try {
    const parsed = row.tags ? JSON.parse(row.tags) : [];
    if (Array.isArray(parsed)) tags = parsed.filter((tag): tag is string => typeof tag === "string");
  } catch {
    // An invalid legacy tag field cannot turn prose into a target; retain qitem identity.
  }
  // Where the row is now: the newest tag of each level, as queue-repository.ts placeTagOf reads it (tags are add-only, so a
  // re-file or a handoff that names a new mission leaves the older tag before it). That module imports this one, hence no import.
  const newest = (prefix: string): string | undefined => {
    for (let i = tags.length - 1; i >= 0; i--) {
      const value = tags[i]!.startsWith(prefix) ? tags[i]!.slice(prefix.length).trim() : "";
      if (value) return value;
    }
    return undefined;
  };
  const slice = newest("slice:");
  if (slice) return { targetKind: "slice", target: slice };
  const mission = newest("mission:");
  if (mission) return { targetKind: "mission", target: mission };
  return { targetKind: "qitem", target: row.qitem_id };
}

function recentChange(row: RecentQueueTransitionRow): string | null {
  if (row.closure_reason === "handed_off_to") {
    return row.closure_target ? `handed off to ${row.closure_target}` : "handed off";
  }
  if (["failed", "denied", "canceled"].includes(row.state)) return row.state;
  if (["denied", "canceled", "escalation"].includes(row.closure_reason ?? "")) return row.closure_reason;
  if (row.state === "done" && row.closure_reason === "no-follow-on") return "completed";
  if (row.state === "in-progress" && row.previous_state === "blocked") return "resumed";
  if (row.state === "in-progress" && row.previous_state === "pending") return "claimed";
  if (row.state === "blocked" && row.previous_state != null && row.previous_state !== "blocked") {
    return row.closure_target ? `blocked on ${row.closure_target}` : "blocked";
  }
  return null;
}

/** The recent-activity qualifying rule, as a predicate on a transition and its predecessor's state.
 * A same-state note (blocked after blocked, in-progress after in-progress) never qualifies. */
function qualifiesAsRecent(row: Pick<RecentQueueTransitionRow, "state" | "closure_reason">, previousState: string | null): boolean {
  return (row.state === "in-progress" && (previousState === "pending" || previousState === "blocked"))
    || (row.state === "blocked" && previousState !== null && previousState !== "blocked")
    || row.closure_reason === "handed_off_to"
    || (row.state === "done" && row.closure_reason === "no-follow-on")
    || ["failed", "denied", "canceled"].includes(row.state)
    || ["denied", "canceled", "escalation"].includes(row.closure_reason ?? "");
}

/**
 * Append-only transition log. Domain code MUST NOT update or delete rows here.
 * This log is the authoritative audit trail for queue state evolution.
 */
/** The prefix `rig queue block --continuation` writes on the park transition, matched exactly. */
export const CONTINUATION_MARKER = "continuation: ";

export type CurrentParkHistory =
  | { status: "recorded"; startedAt: string; recordedRearms: number }
  | { status: "unknown"; startedAt: string | null; recordedRearms: null; reason:
      "current-park-not-recorded" | "park-boundary-not-recorded" | "invalid-park-timestamp"
      | "wake-history-not-recorded" | "initial-wake-not-recorded" };

export class QueueTransitionLog {
  readonly db: Database.Database;
  /** P21 §4: detected once — a curated-migration test DB (or a pre-067 daemon) may lack the
   *  era-stamp column, so the writer degrades (omits it) instead of throwing. */
  private readonly hasIdentityProvenanceColumn: boolean;
  private readonly hasOwnerNotificationColumns: boolean;
  private readonly hasIdentityPrincipalColumn: boolean;
  private readonly hasWriterRuntimeColumn: boolean;
  private readonly historySource: string;
  private readonly localHistorySource: string;
  private readonly hasTransferOrigins: boolean;
  private readonly hasParkWakeHistory: boolean;
  /** The history tables this schema has: the live table, and the archive where it exists. */
  private readonly historyTables: { table: string; hasWriterRuntime: boolean; hasProvenance: boolean }[];

  constructor(db: Database.Database) {
    this.db = db;
    this.hasTransferOrigins = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'queue_transfer_transition_origins' AND type = 'table'").get();
    this.hasIdentityProvenanceColumn = (
      this.db.prepare("PRAGMA table_info(queue_transitions)").all() as Array<{ name: string }>
    ).some((c) => c.name === "identity_provenance");
    const columns = new Set(
      (this.db.prepare("PRAGMA table_info(queue_transitions)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    this.hasOwnerNotificationColumns = columns.has("owner_notification_kind") && columns.has("owner_notification_level");
    this.hasIdentityPrincipalColumn = columns.has("identity_principal");
    this.hasWriterRuntimeColumn = columns.has("writer_runtime");
    const wakeColumns = new Set((db.prepare("PRAGMA table_info(queue_transition_wakes)").all() as Array<{ name: string }>).map((c) => c.name));
    this.hasParkWakeHistory = ["qitem_id", "transition_id", "phase"].every((column) => wakeColumns.has(column));
    // One explicit projection for all history readers, including old nullable schemas.
    // SELECT * cannot union the archive's extra archived_at column with the live table.
    const fields = ["transition_id", "qitem_id", "ts", "state", "transition_note", "actor_session",
      "closure_reason", "closure_target", "identity_provenance", "identity_principal", "writer_runtime",
      "owner_notification_kind", "owner_notification_level"];
    this.historyTables = [];
    const sources = ["queue_transitions", "queue_transitions_archive"].flatMap((table) => {
      const available = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
      if (available.size === 0) return [];
      this.historyTables.push({ table, hasWriterRuntime: available.has("writer_runtime"), hasProvenance: available.has("identity_provenance") });
      return [`SELECT ${fields.map((field) => available.has(field) ? field : `NULL AS ${field}`).join(", ")} FROM ${table}`];
    });
    this.historySource = `(${sources.join(" UNION ALL ")})`;
    this.localHistorySource = this.hasTransferOrigins
      ? `(SELECT * FROM ${this.historySource} WHERE ${this.localTransition("transition_id")})` : this.historySource;

  }

  private localTransition(id: string): string {
    return this.hasTransferOrigins ? `${id} NOT IN (SELECT transition_id FROM queue_transfer_transition_origins)` : "1";
  }

  /**
   * Append a transition. Designed to be called inside an outer caller-managed
   * `db.transaction()` so the transition row is atomic with the queue_items
   * UPDATE that produced it.
   */
  append(input: QueueTransitionInput): QueueTransition {
    const ts = new Date().toISOString();
    const columns = ["qitem_id", "ts", "state", "transition_note", "actor_session", "closure_reason", "closure_target"];
    const values: unknown[] = [
      input.qitemId,
      ts,
      input.state,
      input.transitionNote ?? null,
      input.actorSession,
      input.closureReason ?? null,
      input.closureTarget ?? null,
    ];
    // Preserve the recorded caller, or the person a Slack reply or a text was mapped to; this attribution grants no permission.
    const principal = (input.identityProvenance === "principal:v1" || input.identityProvenance === "gateway:slack:v1"
      || input.identityProvenance === "gateway:text:v1")
      && this.hasIdentityPrincipalColumn ? input.identityPrincipal ?? null : null;
    if (this.hasIdentityProvenanceColumn) {
      columns.push("identity_provenance");
      values.push(input.identityProvenance === "principal:v1" && !principal ? "transport:v1" : input.identityProvenance ?? null);
    }
    if (principal) {
      columns.push("identity_principal");
      values.push(principal);
    }
    if (this.hasWriterRuntimeColumn && input.writerRuntime !== undefined) {
      columns.push("writer_runtime");
      values.push(input.writerRuntime);
    }
    if (this.hasOwnerNotificationColumns) {
      columns.push("owner_notification_kind", "owner_notification_level");
      values.push(input.ownerNotificationKind ?? null, input.ownerNotificationLevel ?? null);
    }
    const result = this.db
      .prepare(`INSERT INTO queue_transitions (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
      .run(...values);

    const row = this.db
      .prepare("SELECT * FROM queue_transitions WHERE transition_id = ?")
      .get(Number(result.lastInsertRowid)) as QueueTransitionRow;

    return this.rowToTransition(row);
  }

  /** Ordered state and note rows for a display projection, without loading transfer or wake details. */
  noteHistory(qitemId: string): Iterable<Pick<QueueTransition, "state" | "actorSession" | "transitionNote" | "closureReason" | "ts">> {
    return this.db.prepare(`SELECT state, actor_session AS actorSession, transition_note AS transitionNote,
      closure_reason AS closureReason, ts FROM ${this.historySource} WHERE qitem_id = ? ORDER BY transition_id ASC`)
      .iterate(qitemId) as Iterable<Pick<QueueTransition, "state" | "actorSession" | "transitionNote" | "closureReason" | "ts">>;
  }

  /** The id of the row's newest transition, live or archived, or null. Read in SQLite, never loaded: the live history is an indexed
   *  seek (idx_queue_transitions_qitem_id_order); the archive is searched by the row's id and its archived transitions are ordered, so the
   *  work grows with that row's archived history, never with the table or the row's live history. */
  lastTransitionId(qitemId: string): number | null {
    const row = this.db.prepare(`SELECT transition_id AS id FROM ${this.historySource} WHERE qitem_id = ? ORDER BY transition_id DESC LIMIT 1`).get(qitemId) as { id: number } | undefined;
    return row ? Number(row.id) : null;
  }

  /** The first transition of the newest unbroken run of transitions in `state` (note-only transitions keep the state), or null
   *  when the newest isn't in that state. Reads newest first and stops at the run's start, so the work grows with the run's length (a caller's notes lengthen it). */
  currentStateRunStart(qitemId: string, state: string): number | null {
    let start: number | null = null;
    for (const row of this.db.prepare(`SELECT transition_id AS id, state FROM ${this.historySource} WHERE qitem_id = ? ORDER BY transition_id DESC`)
      .iterate(qitemId) as Iterable<{ id: number; state: string }>) {
      if (row.state !== state) break;
      start = Number(row.id);
    }
    return start;
  }

  /** The row's newest runs of transitions in one state each (note-only transitions keep the state), at most `count`, each run newest first and
   *  the runs newest first. Reads newest first and stops after the last run asked for, so the work grows with those runs' length (a caller's
   *  notes lengthen them). */
  newestRuns(qitemId: string, count: number): QueueTransition[][] {
    const runs: QueueTransition[][] = [];
    for (const row of this.db.prepare(`SELECT * FROM ${this.historySource} WHERE qitem_id = ? ORDER BY transition_id DESC`)
      .iterate(qitemId) as Iterable<QueueTransitionRow>) {
      const last = runs[runs.length - 1];
      if (last === undefined || last[0]!.state !== row.state) {
        if (runs.length === count) break;
        runs.push([]);
      }
      runs[runs.length - 1]!.push(this.rowToTransition(row));
    }
    return runs;
  }

  listForQitem(qitemId: string): QueueTransition[] {
    if (!this.hasTransferOrigins) {
      const rows = this.db.prepare(
        `SELECT * FROM ${this.historySource} WHERE qitem_id = ? ORDER BY transition_id ASC`,
      ).all(qitemId) as QueueTransitionRow[];
      return rows.map((row) => this.rowToTransition(row));
    }

    // Imported and local transitions can coexist in either history table.
    // The origin's primary key attaches provenance in the same indexed read.
    const rows = this.db
      .prepare(
        `SELECT history.*, origin.origin_host_id, origin.origin_minted_at, origin.origin_transition_id
         FROM ${this.historySource} AS history
         LEFT JOIN queue_transfer_transition_origins AS origin ON origin.transition_id = history.transition_id
         WHERE history.qitem_id = ?
         ORDER BY history.transition_id ASC`,
      )
      .all(qitemId) as Array<QueueTransitionRow & (
        | { origin_host_id: null; origin_minted_at: null; origin_transition_id: null }
        | { origin_host_id: string; origin_minted_at: string; origin_transition_id: number }
      )>;
    return rows.map((row) => {
      const transition = this.rowToTransition(row);
      if (row.origin_host_id !== null) {
        transition.importedFrom = {
          hostId: row.origin_host_id,
          mintedAt: row.origin_minted_at,
          transitionId: row.origin_transition_id,
        };
      }
      return transition;
    });
  }

  /**
   * OPR.0.7.0.12 — the continuation `rig queue block --continuation` recorded for the row's
   * CURRENT park. The current park is the trailing run of `blocked` transitions: the daemon
   * appends its own later blocked transitions (e.g. "parked-owner episode closed"), so the latest
   * one is not the park, and an earlier park's plan must never resurface.
   *
   * One newest-first seek on idx_queue_transitions_qitem_id_order (migration 098) that stops at
   * the first non-blocked transition, so the work is bounded by the current park, not the row's
   * history. The marker match is exact-case, as `rig queue block` writes it. The live table
   * suffices: retention archives only terminal rows, and a parked row is not terminal.
   */
  currentParkContinuation(qitemId: string): string | null {
    const newestFirst = this.db.prepare(
      `SELECT state, transition_note FROM queue_transitions WHERE qitem_id = ? AND ${this.localTransition("transition_id")} ORDER BY transition_id DESC`,
    );
    // Leaving the loop early releases the statement (better-sqlite3 closes the iterator).
    for (const row of newestFirst.iterate(qitemId) as Iterable<{ state: string; transition_note: string | null }>) {
      if (row.state !== "blocked") return null;
      if (row.transition_note?.startsWith(CONTINUATION_MARKER)) return row.transition_note.slice(CONTINUATION_MARKER.length);
    }
    return null;
  }

  /** Recorded facts about the trailing blocked run, including archived history. A prior
   * non-blocked transition establishes its boundary; row timestamps cannot replace it.
   * Count armed transitions, not notes, fired receipts, or currently live wake jobs.
   * Imported history remains history: these facts make no claim about local custody. */
  currentParkHistory(qitemId: string): CurrentParkHistory {
    const armed = this.hasParkWakeHistory
      ? "EXISTS (SELECT 1 FROM queue_transition_wakes w WHERE w.qitem_id = t.qitem_id AND w.transition_id = t.transition_id AND w.phase = 'armed')"
      : "0";
    const rows = this.db.prepare(`SELECT t.state, t.ts, ${armed} AS armed
      FROM ${this.historySource} t WHERE t.qitem_id = ? ORDER BY t.transition_id DESC`);
    let first: { ts: string; armed: number } | null = null;
    let arms = 0;
    let hasBoundary = false;
    for (const row of rows.iterate(qitemId) as Iterable<{ state: string; ts: string; armed: number }>) {
      if (row.state !== "blocked") {
        hasBoundary = true;
        break;
      }
      first = row;
      arms += row.armed;
    }
    if (!first) return { status: "unknown", startedAt: null, recordedRearms: null, reason: "current-park-not-recorded" };
    if (!hasBoundary) return { status: "unknown", startedAt: null, recordedRearms: null, reason: "park-boundary-not-recorded" };
    if (!isRecognisedDateOrTime(first.ts) || !Number.isFinite(Date.parse(first.ts))) return { status: "unknown", startedAt: null, recordedRearms: null, reason: "invalid-park-timestamp" };
    if (!this.hasParkWakeHistory) return { status: "unknown", startedAt: first.ts, recordedRearms: null, reason: "wake-history-not-recorded" };
    if (!first.armed) return { status: "unknown", startedAt: first.ts, recordedRearms: null, reason: "initial-wake-not-recorded" };
    return { status: "recorded", startedAt: first.ts, recordedRearms: arms - 1 };
  }

  /** Bounded source adapter: apply the time window and limit before materializing rows. */
  listForQitemWindow(qitemId: string, startedAt: string, endedAt: string, limit: number): QueueTransition[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 10001) throw new Error("Invalid transition window limit");
    const start = new Date(startedAt).toISOString();
    const end = new Date(endedAt).toISOString();
    const rows = this.db.prepare(`SELECT * FROM ${this.historySource} WHERE qitem_id = ? AND ts >= ? AND ts <= ? ORDER BY transition_id ASC LIMIT ?`)
      .all(qitemId, start, end, limit) as QueueTransitionRow[];
    return rows.map((row) => this.rowToTransition(row));
  }

  /** Follow declared handoffs only. Bound the family before materializing its
   * transitions; cycles converge through UNION, and overflow refuses explicitly. */
  listForHandoffWindow(qitemId: string, startedAt: string, endedAt: string, limit: number): QueueTransition[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 10001) throw new Error("Invalid transition window limit");
    const start = new Date(startedAt).toISOString();
    const end = new Date(endedAt).toISOString();
    const family = this.db.prepare(`WITH RECURSIVE lineage(id) AS (
      SELECT ? UNION SELECT q.qitem_id FROM queue_items q JOIN lineage l ON q.handed_off_from = l.id
      WHERE q.ts_created <= ? LIMIT 1001
    ) SELECT id FROM lineage`).all(qitemId, end) as Array<{ id: string }>;
    if (family.length > 1000) throw new Error("health_checkpoint_lineage_limit");
    const rows = this.db.prepare(`SELECT * FROM ${this.historySource}
      WHERE qitem_id IN (${family.map(() => "?").join(",")}) AND ts >= ? AND ts <= ?
      ORDER BY transition_id ASC LIMIT ?`).all(...family.map((r) => r.id), start, end, limit) as QueueTransitionRow[];
    return rows.map((row) => this.rowToTransition(row));
  }

  /** The first transition after `afterTransitionId` of any of these rows, live or archived: retention may archive
   * the member whose transition opened a health ceremony episode, and the episode must keep its name (#3192). */
  firstAfter(qitemIds: string[], afterTransitionId: number): { transitionId: number; ts: string } | undefined {
    if (qitemIds.length === 0) return undefined;
    return this.db.prepare(`SELECT transition_id AS transitionId, ts FROM ${this.historySource}
      WHERE qitem_id IN (${qitemIds.map(() => "?").join(",")}) AND transition_id > ?
      ORDER BY transition_id ASC LIMIT 1`).get(...qitemIds, afterTransitionId) as { transitionId: number; ts: string } | undefined;
  }

  listForActor(actorSession: string, limit = 100): QueueTransition[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM ${this.localHistorySource} WHERE actor_session = ? ORDER BY transition_id DESC LIMIT ?`
      )
      .all(actorSession, limit) as QueueTransitionRow[];
    return rows.map((r) => this.rowToTransition(r));
  }

  /** Latest high-signal transitions for one topology scope, returned chronologically with
   * newest last. The window function observes the complete per-qitem state
   * sequence before the allowlist is applied, so note-only same-state writes
   * cannot masquerade as claims, resumes, or blocks. */
  listRecent(scope: RecentQueueTransitionScope, requestedLimit = DEFAULT_RECENT_TRANSITIONS_LIMIT): RecentQueueTransition[] {
    const limit = Number.isFinite(requestedLimit)
      ? Math.min(MAX_RECENT_TRANSITIONS_LIMIT, Math.max(1, Math.floor(requestedLimit)))
      : DEFAULT_RECENT_TRANSITIONS_LIMIT;
    const activeRigWhere = archiveWhereClause("archived_at");
    const rigNames = scope.kind === "rig"
      ? [scope.rig]
      : (this.db.prepare(`SELECT name FROM rigs${activeRigWhere ? ` WHERE ${activeRigWhere}` : ""} ORDER BY name`).all() as Array<{ name: string }>).map((row) => row.name);
    if (rigNames.length === 0) return [];
    const knownRigs = new Set(rigNames);
    const sessionPatterns = rigNames.map((rig) => `%@${rig.replace(/%/g, "\\%").replace(/_/g, "\\_")}`);
    const rows = this.newestQualifying(sessionPatterns, limit);

    return rows.reverse().flatMap((row) => {
      const change = recentChange(row);
      if (!change) return [];
      const rig = sessionRig(row.destination_session, knownRigs)
        ?? sessionRig(row.source_session, knownRigs)
        ?? sessionRig(row.actor_session, knownRigs);
      if (!rig) return [];
      return [{
        transitionId: row.transition_id,
        qitemId: row.qitem_id,
        ts: row.ts,
        actorSession: row.actor_session,
        ...(row.writer_runtime ? { writerRuntime: row.writer_runtime } : {}),
        change,
        summary: row.summary?.trim() || null,
        bodyPreview: row.body_head === null ? null : bodyPreview(row.body_head),
        rig,
        ...recentTarget(row),
      }];
    });
  }

  /** The newest `limit` qualifying in-scope transitions, newest first. The scope's items are resolved
   * once; live and archived history is then walked newest-first in (ts, transition_id) order on an
   * index that carries qitem_id, so a transition outside the scope is rejected from its index entry
   * without reading its row, and the walk stops at the limit. A candidate's predecessor is the same
   * item's greatest earlier transition_id across both tables: the value LAG over the item's full
   * history gave, so a same-state note never qualifies. */
  private newestQualifying(sessionPatterns: string[], limit: number): RecentQueueTransitionRow[] {
    // The scope is the items whose destination or source session matches a pattern. Each column is
    // matched on its own index and the ids are read from the primary-key index, so resolving the scope
    // never reads queue_items' rows, which carry every body. UNION ALL, not UNION: a merged UNION
    // wants rowid order, which SQLite gets by scanning the table; a duplicate is harmless in IN.
    const matches = (column: string) => sessionPatterns.map(() => `q.${column} LIKE ? ESCAPE '\\'`).join(" OR ");
    // `+t.qitem_id` keeps the scope list from driving a per-item index lookup (which would then sort);
    // the walk order comes from the (ts, transition_id, qitem_id) index, and the two tables merge.
    const walk = this.db.prepare(`
      WITH scope_rows(rid) AS MATERIALIZED (
        SELECT q.rowid FROM queue_items q WHERE ${matches("destination_session")}
        UNION ALL SELECT q.rowid FROM queue_items q WHERE ${matches("source_session")}
      ), scope_items(qitem_id) AS MATERIALIZED (SELECT q.qitem_id FROM queue_items q WHERE +q.rowid IN (SELECT rid FROM scope_rows))
      ${this.historyTables.map(({ table, hasWriterRuntime, hasProvenance }) => `
      SELECT t.transition_id, t.qitem_id, t.ts, t.state, t.actor_session, t.closure_reason, t.closure_target,
        ${hasWriterRuntime ? "t.writer_runtime" : "NULL AS writer_runtime"},
        ${keptHandoffRecordSql("t", hasProvenance)} AS kept_record,
        ${replyLinkedNoteSql("t", hasProvenance)} AS link_note
      FROM ${table} t
      WHERE +t.qitem_id IN (SELECT qitem_id FROM scope_items) AND ${this.localTransition("t.transition_id")}`).join(" UNION ALL ")}
      ORDER BY ts DESC, transition_id DESC`);
    // max() with a bare column reads the state from the row holding the max, one per table.
    const predecessors = this.historyTables.map(({ table }) => this.db.prepare(
      `SELECT MAX(transition_id) AS transition_id, state FROM ${table} WHERE qitem_id = ? AND transition_id < ? AND ${this.localTransition("transition_id")}`,
    ));
    const metadata = this.db.prepare(
      "SELECT tags, summary, destination_session, source_session, CASE WHEN summary IS NULL OR ltrim(summary, ?) = '' THEN substr(body, 1, ?) END AS body_head FROM queue_items WHERE qitem_id = ?",
    );
    type WalkedRow = Pick<RecentQueueTransitionRow, "transition_id" | "qitem_id" | "ts" | "state" | "actor_session" | "closure_reason" | "closure_target" | "writer_runtime"> & { kept_record: number; link_note: number };
    const previousState = (row: WalkedRow): string | null => {
      let found: { transition_id: number | null; state: string | null } = { transition_id: null, state: null };
      for (const predecessor of predecessors) {
        const candidate = predecessor.get(row.qitem_id, row.transition_id) as { transition_id: number | null; state: string | null };
        if (candidate.transition_id !== null && (found.transition_id === null || candidate.transition_id > found.transition_id)) found = candidate;
      }
      return found.state;
    };
    const rows: RecentQueueTransitionRow[] = [];
    // Reads inside the loop are allowed while the walk's iterator is open, and they see the walk's
    // snapshot; leaving the loop releases it.
    for (const row of walk.iterate(...sessionPatterns, ...sessionPatterns) as Iterable<WalkedRow>) {
      // A delivery record is a note: it neither changes the state nor closes the item, so it is no entry of its own.
      if (row.kept_record) continue;
      // A reply-link note keeps the reply's state: it is no state change, so it is no entry of its own.
      if (row.link_note) continue;
      const previous = row.state === "in-progress" || row.state === "blocked" ? previousState(row) : null;
      if (!qualifiesAsRecent(row, previous)) continue;
      const item = metadata.get(TRIM_CHARS, BODY_HEAD_CODE_POINTS, row.qitem_id) as Pick<RecentQueueTransitionRow, "tags" | "summary" | "destination_session" | "source_session" | "body_head">;
      const { kept_record: _record, link_note: _note, ...walked } = row;
      rows.push({ ...walked, ...item, previous_state: previous });
      if (rows.length >= limit) break;
    }
    return rows;
  }

  listRecentForRig(rig: string, requestedLimit = DEFAULT_RECENT_TRANSITIONS_LIMIT): RecentQueueTransition[] {
    return this.listRecent({ kind: "rig", rig }, requestedLimit);
  }

  latestOwnerNotificationForQitem(qitemId: string): QueueTransition | null {
    if (!this.hasOwnerNotificationColumns) return null;
    const row = this.db
      .prepare(
        `SELECT * FROM ${this.localHistorySource}
          WHERE qitem_id = ? AND owner_notification_level IS NOT NULL
          ORDER BY transition_id DESC LIMIT 1`,
      )
      .get(qitemId) as QueueTransitionRow | undefined;
    return row ? this.rowToTransition(row) : null;
  }

  private ownerNotificationsStatement?: Database.Statement;

  /** The owner notifications a delivery ledger reads, by qitem, newest first: a qitem's latest (the first,
   *  latestOwnerNotificationForQitem's), and its latest outbound one (a kind other than human-decision-resolved) when
   *  that is older. One read for a whole listing. */
  ownerNotificationsForQitems(qitemIds: readonly string[]): Map<string, QueueTransition[]> {
    const byQitem = new Map<string, QueueTransition[]>();
    if (!this.hasOwnerNotificationColumns || qitemIds.length === 0) return byQitem;
    this.ownerNotificationsStatement ??= this.db.prepare(
      `SELECT * FROM (
         SELECT history.*, ROW_NUMBER() OVER (
           PARTITION BY qitem_id, (owner_notification_kind IS NOT NULL AND owner_notification_kind != 'human-decision-resolved')
           ORDER BY transition_id DESC) AS newest
           FROM ${this.localHistorySource} history
          WHERE qitem_id IN (SELECT value FROM json_each(?)) AND owner_notification_level IS NOT NULL)
        WHERE newest = 1
        ORDER BY transition_id DESC`,
    );
    for (const row of this.ownerNotificationsStatement.all(JSON.stringify(qitemIds)) as QueueTransitionRow[]) {
      const transitions = byQitem.get(row.qitem_id);
      if (transitions) transitions.push(this.rowToTransition(row));
      else byQitem.set(row.qitem_id, [this.rowToTransition(row)]);
    }
    return byQitem;
  }

  /** Startup catch-up includes retained terminal rows, unlike active-episode selection. */
  postedHumanAskIds(): string[] {
    if (!this.hasOwnerNotificationColumns) return [];
    // The first term matches the partial indexes of migration 239, so this reads only Slack owner notices.
    return (this.db.prepare(`SELECT DISTINCT qitem_id FROM ${this.localHistorySource}
      WHERE ${SLACK_OWNER_NOTICE_NOTE}
        AND (transition_note LIKE 'slack-owner-notification-posted %' OR transition_note LIKE 'slack-owner-notification-marked %')
        AND qitem_id IN (SELECT qitem_id FROM queue_items)
        AND instr(' ' || transition_note || ' ', ' kind=human-required ') > 0`).all() as Array<{ qitem_id: string }>).map((r) => r.qitem_id);
  }

  hasOwnerNotificationReceipt(qitemId: string, notificationKey: string): boolean {
    return (
      this.getOwnerNotificationReceipt(qitemId, notificationKey) !== null ||
      this.getRelayOwnerNotificationReceipt(qitemId, notificationKey) !== null
    );
  }

  hasRelayOwnerNotificationReceipt(qitemId: string, notificationKey?: string, deliveryId?: string): boolean {
    return this.getRelayOwnerNotificationReceipt(qitemId, notificationKey, deliveryId) !== null;
  }

/** The latest owner-notification episode per ACTIVE queue row, in queue order. One query
 *  joins every eligibility rule into the selection — the row is active, it carries an owner
 *  notification, and (when `includePosted` is false, the alert sweep's path) no posted
 *  receipt exists for that notification's key — so rows that cannot matter never reach a
 *  per-row lookup. There is no row cap: an eligible item older than any window still comes
 *  back, and `posted` reports the receipt state for callers that list both.
 *
 *  The eligible set is restricted to active queue items before any ranking happens, so a
 *  large notification archive never adds scan or ranking work to a sweep with no active item. */
  activeOwnerNotificationEpisodes(includePosted = false): Array<{ qitemId: string; transition: QueueTransition; posted: boolean }> {
    if (!this.hasOwnerNotificationColumns) return [];
    // Exact token match with no wildcard risk: pad both ends so a key at the note's
    // start or end still matches, and instr() compares literally (qitem ids may
    // contain characters LIKE would treat as wildcards).
    const receipt = (qitemIdExpr: string, transitionIdExpr: string) =>
      `EXISTS (
         SELECT 1 FROM ${this.localHistorySource} r
         WHERE r.qitem_id = ${qitemIdExpr}
           AND (r.transition_note LIKE 'slack-owner-notification-posted %' OR r.transition_note LIKE 'slack-owner-notification-marked %' OR r.transition_note LIKE 'relay-owner-notification-accepted %')
           AND instr(' ' || r.transition_note || ' ', ' notification_key=' || ${qitemIdExpr} || ':' || ${transitionIdExpr} || ' ') > 0
       )`;
    const postedFilter = includePosted ? "" : `AND NOT ${receipt("latest.qitem_id", "latest.transition_id")}`;
    const rows = this.db
      .prepare(
        `WITH active_ids AS (
           SELECT qitem_id FROM queue_items WHERE state IN ('pending', 'in-progress', 'blocked')
         ),
         active AS (
           SELECT qitem_id, ts_created FROM queue_items WHERE state IN ('pending', 'in-progress', 'blocked')
         ),
         history_active AS (
           SELECT h.* FROM ${this.localHistorySource} h
           WHERE h.qitem_id IN (SELECT qitem_id FROM active_ids)
             AND h.owner_notification_level IS NOT NULL
         ),
         ranked AS (
           SELECT h.*, ROW_NUMBER() OVER (PARTITION BY h.qitem_id ORDER BY h.transition_id DESC) AS rn
           FROM history_active h
         ),
         latest AS (
           SELECT * FROM ranked WHERE rn = 1
         )
         SELECT latest.*, ${receipt("latest.qitem_id", "latest.transition_id")} AS posted
           FROM active
           JOIN latest ON latest.qitem_id = active.qitem_id
          ${postedFilter}
           ORDER BY active.ts_created DESC`,
      )
      .all() as Array<QueueTransitionRow & { posted: 0 | 1 }>;
    return rows.map((row) => ({
      qitemId: row.qitem_id,
      transition: this.rowToTransition(row),
      posted: row.posted === 1,
    }));
  }

  /** Exact indexed candidate query. Use the same schema-compatible, local live/archive history as the later
   *  episode read: a row can be reopened and freshly closed after its earlier notification was archived. */
  senderClosedCandidatesSql(): string {
    return `SELECT qitem_id, source_session FROM queue_items
      WHERE +state = 'done' AND ts_updated >= ? AND (closure_reason IS NULL OR closure_reason = 'no-follow-on')
        AND EXISTS (SELECT 1 FROM ${this.localHistorySource} t
          WHERE t.qitem_id = queue_items.qitem_id AND t.owner_notification_level IS NOT NULL)
      ORDER BY ts_updated`;
  }

  /**
   * #4401 — rows a sender closed `done` (no-follow-on, or no reason) since `sinceIso` whose create-time notice to a person
   * (still their latest owner notification, an ALERT or NOTICE ask or update) never reached a connector: no post, mark,
   * acceptance or transport failure is recorded for that notice (per notice: an earlier episode's delivery doesn't cover this
   * notice's content), and no person resolved it. Their content is still owed to that
   * person, as a closed notice. The read ranges over recently updated rows only (`+state` keeps the planner on the
   * ts_updated index), so retained closed rows aren't scanned and nothing older than the window is offered.
   */
  senderClosedUnpostedEpisodes(sinceIso: string): Array<{ qitemId: string; transition: QueueTransition; closing: QueueTransition }> {
    if (!this.hasOwnerNotificationColumns) return [];
    const rows = this.db.prepare(this.senderClosedCandidatesSql()).all(sinceIso) as Array<{ qitem_id: string; source_session: string }>;
    const receipt = /^(slack-owner-notification-(posted|marked|transport-failed)|relay-owner-notification-(accepted|transport-failed)) /;
    const out: Array<{ qitemId: string; transition: QueueTransition; closing: QueueTransition }> = [];
    for (const row of rows) {
      const transitions = this.listForQitem(row.qitem_id);
      let notice: QueueTransition | undefined;
      let lastOpen = -1;
      for (let i = 0; i < transitions.length; i++) {
        if (transitions[i]!.ownerNotificationKind) notice = transitions[i];
        if (transitions[i]!.state !== "done") lastOpen = i;
      }
      // The transition that closed it: the first `done` after the row was last open. A note on a closed row isn't it.
      const closing = transitions[lastOpen + 1];
      if (!notice || notice.state !== "pending" || !closing || closing.actorSession !== row.source_session || closing.ts < sinceIso) continue;
      if (notice.ownerNotificationKind !== "human-required" && notice.ownerNotificationKind !== "human-update") continue;
      if (notice.ownerNotificationLevel !== "ALERT" && notice.ownerNotificationLevel !== "NOTICE") continue;
      if (transitions.some((t) => t.ownerNotificationKind === "human-decision-resolved")) continue;
      const key = `notification_key=${row.qitem_id}:${notice.transitionId}`;
      if (transitions.some((t) => receipt.test(t.transitionNote ?? "") && (t.transitionNote ?? "").split(/\s+/).includes(key))) continue;
      out.push({ qitemId: row.qitem_id, transition: notice, closing });
    }
    return out;
  }

  getOwnerNotificationReceipt(qitemId: string, notificationKey: string): { messageTs: string | null; threadTs: string | null; digest: string | null } | null {
    const rows = this.db
      .prepare(
        `SELECT transition_note FROM ${this.localHistorySource}
          WHERE qitem_id = ? AND (transition_note LIKE 'slack-owner-notification-posted %' OR transition_note LIKE 'slack-owner-notification-marked %')
          ORDER BY transition_id DESC`,
      )
      .all(qitemId) as Array<{ transition_note: string }>;
    for (const row of rows) {
      const fields = row.transition_note.split(/\s+/);
      if (!fields.includes(`notification_key=${notificationKey}`)) continue;
      const value = (name: string) => fields.find((field) => field.startsWith(`${name}=`))?.slice(name.length + 1) ?? null;
      return { messageTs: value("message_ts"), threadTs: value("thread_ts"), digest: value("digest") };
    }
    return null;
  }

  listRelayOwnerNotificationReceipts(qitemId: string): RelayOwnerNotificationReceipt[] {
    const rows = this.db
      .prepare(
        `SELECT transition_id, transition_note FROM ${this.localHistorySource}
          WHERE qitem_id = ? AND transition_note LIKE 'relay-owner-notification-accepted %'
          ORDER BY transition_id DESC`,
      )
      .all(qitemId) as Array<{ transition_id: number; transition_note: string }>;
    const receipts: RelayOwnerNotificationReceipt[] = [];
    for (const row of rows) {
      const parsed = parseRelayOwnerNotificationAccepted(row.transition_note);
      if (parsed) receipts.push(parsed);
    }
    return receipts;
  }

  getRelayOwnerNotificationReceipt(
    qitemId: string,
    notificationKey?: string,
    deliveryId?: string,
  ): RelayOwnerNotificationReceipt | null {
    for (const parsed of this.listRelayOwnerNotificationReceipts(qitemId)) {
      if (notificationKey !== undefined && parsed.notificationKey !== notificationKey) {
        continue;
      }
      if (deliveryId !== undefined && parsed.deliveryId !== deliveryId) {
        continue;
      }
      return parsed;
    }
    return null;
  }

  findRelayOwnerNotificationReceiptByReplyRef(
    replyRef: string,
  ): (RelayOwnerNotificationReceipt & { qitemId: string }) | null {
    const trimmed = replyRef.trim();
    if (!trimmed) return null;
    const fullHash = createHash("sha256").update(trimmed, "utf8").digest("hex");
    const rows = this.db
      .prepare(
        `SELECT qitem_id, transition_note FROM ${this.localHistorySource}
          WHERE transition_note LIKE 'relay-owner-notification-accepted %'
            AND (
              instr(' ' || transition_note || ' ', ' reply_ref_hash=' || ? || ' ') > 0
              OR instr(' ' || transition_note || ' ', ' reply_ref=' || ? || ' ') > 0
            )
          ORDER BY transition_id DESC`,
      )
      .all(fullHash, trimmed) as Array<{ qitem_id: string; transition_note: string }>;
    for (const row of rows) {
      const parsed = parseRelayOwnerNotificationAccepted(row.transition_note);
      if (!parsed) continue;
      if (parsed.replyRef !== null) {
        if (parsed.replyRef === trimmed && parsed.replyRefHash === fullHash) {
          return { qitemId: row.qitem_id, ...parsed };
        }
        continue;
      }
      if (parsed.replyRefHash === fullHash) {
        return { qitemId: row.qitem_id, ...parsed };
      }
    }
    return null;
  }

  findRelayOwnerNotificationReceiptByDeliveryId(
    deliveryId: string,
  ): (RelayOwnerNotificationReceipt & { qitemId: string }) | null {
    const trimmed = deliveryId.trim();
    if (!trimmed) return null;
    const encoded = encodeReceiptToken(trimmed);
    if (!encoded) return null;
    const rows = this.db
      .prepare(
        `SELECT qitem_id, transition_note FROM ${this.localHistorySource}
          WHERE transition_note LIKE 'relay-owner-notification-accepted %'
            AND instr(' ' || transition_note || ' ', ' delivery_id=' || ? || ' ') > 0
          ORDER BY transition_id DESC`,
      )
      .all(encoded) as Array<{ qitem_id: string; transition_note: string }>;
    for (const row of rows) {
      const parsed = parseRelayOwnerNotificationAccepted(row.transition_note);
      if (parsed && parsed.deliveryId === trimmed) {
        return { qitemId: row.qitem_id, ...parsed };
      }
    }
    return null;
  }

  private rowToTransition(row: QueueTransitionRow): QueueTransition {
    return {
      transitionId: row.transition_id,
      qitemId: row.qitem_id,
      ts: row.ts,
      state: row.state,
      transitionNote: row.transition_note,
      actorSession: row.actor_session,
      closureReason: row.closure_reason as ClosureReason | null,
      closureTarget: row.closure_target,
      identityProvenance: row.identity_provenance ?? null,
      identityPrincipal: row.identity_principal ?? null,
      ...(row.writer_runtime ? { writerRuntime: row.writer_runtime } : {}),
      ownerNotificationKind: row.owner_notification_kind ?? null,
      ownerNotificationLevel: OWNER_NOTIFICATION_LEVELS.includes(row.owner_notification_level as OwnerNotificationLevel)
        ? row.owner_notification_level as OwnerNotificationLevel
        : "RECORD",
    };
  }
}
