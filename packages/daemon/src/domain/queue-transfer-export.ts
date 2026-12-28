import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { getDaemonVersion } from "./daemon-version.js";
import { keepsClosureTarget, scrubbedTransitionNote } from "./queue-erasure.js";
import { REPLY_LINKED_NOTE_PREFIX, replyLinkedNoteSqlFor } from "./queue-transition-log.js";
import { SelfHostIdentityStore } from "./seat-identity-store.js";
import {
  canonicalQueueJson, checkQueueTransferSize, QUEUE_TRANSFER_FORMAT, QUEUE_TRANSFER_SHARED_ID_FORMAT, QUEUE_TRANSFER_MAX_BYTES,
  QueueTransferError, sealQueueTransfer, type QueueTransferObject,
} from "./queue-transfer-format.js";

export type QueueExportSelection = { readonly kind: "host" } | {
  readonly kind: "rig" | "mission" | "slice" | "qitems";
  readonly names: readonly string[];
};

// Explicit projections are a disclosure boundary. SQLite TEXT, including JSON text, is copied verbatim.
export const QUEUE_TRANSFER_COLUMNS = {
  queue_items: [
    // 024:23–45
    "qitem_id", "ts_created", "ts_updated", "source_session", "destination_session", "state", "priority", "tier", "tags",
    "blocked_on", "handed_off_to", "handed_off_from", "expires_at", "chain_of_record", "body", "closure_reason",
    "closure_target", "closure_required_at", "claimed_at", "last_nudge_attempt", "last_nudge_result", "last_heartbeat", "resolution",
    // 039:19, 044:24, 048:21, 063:27–28, 081:6–7, 090:7, 091:7–8, 116:8, 123:9, 155:15, 172:9–10
    "target_repo", "summary", "evidence_ref", "minting_generation_uuid", "claimed_by_generation_uuid", "human_intent",
    "human_detail", "reply_to", "human_questions", "human_answers", "last_nudge_input_box", "delegated_decision",
    "content_erased_at", "return_route", "return_route_basis",
    // 186: relay journal for the asking-seat's answer history
    "relayed_answers",
    // 196: the shared roots the evidence_ref's writer may read, which limit what the Slack connector attaches from it
    "evidence_ref_roots",
    // 239: the evidence the close itself named, and its writer's roots: the only file a network answer sends
    "close_evidence_ref", "close_evidence_ref_roots",
    // 241's filing_transition_id isn't carried: it names one of the origin's transitions, which an import renumbers, so a moved
    // row starts at NULL. A transfer resets the filing version; read the row on its new host before correcting it there.
  ],
  // 025:17–24, 067:15, 140:15, 076:11–12, 205. Archive base and archived_at 054:38–46; additions 082:7, 140:16, 076:13–14, 205.
  queue_transitions: ["transition_id", "qitem_id", "ts", "state", "transition_note", "actor_session", "closure_reason",
    "closure_target", "identity_provenance", "identity_principal", "owner_notification_kind", "owner_notification_level", "writer_runtime"],
  // 073:10–15
  queue_transition_wakes: ["transition_id", "qitem_id", "phase", "wake_kind", "wake_ref", "delivery_status"],
  // 037:59–71, 065:18
  mission_control_actions: ["action_id", "action_verb", "qitem_id", "actor_session", "acted_at", "before_state_json",
    "after_state_json", "reason", "annotation", "notify_attempted", "notify_result", "audit_notes_json", "identity_provenance"],
  // 155:17–19,22–26; 207 (#3269): an archive from before it reads as a NULL origin. 209's record_kind (#4345) isn't
  // carried: a transferred marker's kind is unknown, which keeps the rule markers had before it.
  queue_erased_ids: ["qitem_id", "erased_at", "reason", "origin_host_id"],
  queue_erased_rigs: ["rig_id", "rig_name", "members_digest", "verified_at", "completed_at"],
} as const;

// Required by v2 identities/types or the importer's INSERT constraints.
// Absent fields are inserted as NULL, so NOT NULL columns cannot be omitted.
const requiredColumns: Readonly<Record<string, readonly string[]>> = {
  queue_items: ["qitem_id", "ts_created", "ts_updated", "source_session", "destination_session", "state", "priority", "body"],
  queue_transitions: ["transition_id", "qitem_id", "ts", "state", "actor_session"],
  queue_transitions_archive: ["transition_id", "qitem_id", "ts", "state", "actor_session", "archived_at"],
  queue_transition_wakes: ["transition_id", "qitem_id", "phase", "wake_kind", "wake_ref"],
  mission_control_actions: ["action_id", "action_verb", "qitem_id", "actor_session", "acted_at", "notify_attempted"],
  queue_erased_ids: ["qitem_id", "erased_at", "reason"],
  queue_erased_rigs: ["rig_id", "rig_name", "members_digest", "verified_at"],
};

type SqlRow = Record<string, string | number | null>;
type ExportRow = QueueTransferObject & {
  readonly qitemId: string;
  readonly transitions: readonly QueueTransferObject[];
  readonly wakeEvidence: readonly QueueTransferObject[];
  readonly missionControlActions: readonly QueueTransferObject[];
};
function wireRow(row: SqlRow): QueueTransferObject {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()), value]));
}

function scrubClosureTarget(row: SqlRow): void {
  if (!keepsClosureTarget(row.closure_reason, row.closure_target)) row.closure_target = null;
}

export function readQueueTransfer(db: Database.Database, selection: QueueExportSelection, maxBytes = QUEUE_TRANSFER_MAX_BYTES) {
  const names = selection.kind === "host" ? [] : [...new Set(selection.names)].sort();
  if (selection.kind !== "host" && (!names.length || names.some(name => !name || name.trim() !== name))) {
    throw new QueueTransferError("selection_invalid", "name a non-empty set of exact scope values");
  }
  // A host-qualified --rig value names a foreign endpoint, not a local rig: skip it with a
  // warning instead of refusing, keep the valid part of a mixed list, and let an
  // all-skipped selection flow into the valid empty archive. Never strip the host
  // suffix or guess the rig — point at --qitems for exact rows, --whole-host for breadth.
  const skippedSelectors = selection.kind === "rig" ? names.filter(name => name.includes("@")) : [];
  const selected = names.filter(name => !skippedSelectors.includes(name));
  const createdAt = new Date().toISOString();
  return db.transaction(() => {
    const host = new SelfHostIdentityStore(db).get();
    if (!host?.hostId || !host.mintedAt || !host.reconciledAt) {
      throw new QueueTransferError("origin_identity_missing", "no reconciled self-host identity in the source store");
    }
    const scopeValues = `(SELECT value FROM json_each(@names))`;
    const rigEndpoint = (column: string) => `EXISTS (SELECT 1 FROM json_each(@names)
      WHERE substr(${column}, instr(${column}, '@') + 1) IN (value, value || '@' || @host)) AND instr(${column}, '@') > 0`;
    const predicate = {
      host: "1", qitems: `qitem_id IN ${scopeValues}`, rig: `(${rigEndpoint("source_session")}) OR (${rigEndpoint("destination_session")})`,
      mission: "EXISTS (SELECT 1 FROM json_each(tags) WHERE value IN (SELECT 'mission:' || value FROM json_each(@names)))",
      slice: "EXISTS (SELECT 1 FROM json_each(tags) WHERE value IN (SELECT 'slice:' || value FROM json_each(@names)))",
    }[selection.kind];
    const params = { names: JSON.stringify(selected), host: host.hostId };
    const statement = (sql: string) => db.prepare<unknown[], SqlRow>(sql);
    const migration = statement("SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1").get();
    // QueueTransitionLog uses the same per-table inspection for old history.
    // NULL placeholders align UNION/selection; remove absent keys on the wire.
    const missingColumns = new Map<string, readonly string[]>();
    const projection = (table: string, fields: readonly string[]) => {
      const available = new Set((db.pragma(`table_info(${table})`) as { name: string }[]).map(column => column.name));
      if (!available.size && (table === "queue_erased_ids" || table === "queue_erased_rigs")) return null;
      const missing = fields.filter(field => !available.has(field));
      const required = missing.filter(field => requiredColumns[table]?.includes(field));
      if (required.length) throw new QueueTransferError("selection_invalid",
        `source store at migration ${migration?.name ?? "unknown"} lacks required columns: ${required.map(field => `${table}.${field}`).join(", ")}. ` +
        "Run this version's daemon on the source store once to update it, then export again; export never migrates it.");
      missingColumns.set(table, missing);
      return fields.map(field => available.has(field) ? field : `NULL AS ${field}`).join(",");
    };
    const columns = QUEUE_TRANSFER_COLUMNS;
    const projections = Object.fromEntries(Object.entries({ ...columns,
      queue_transitions_archive: [...columns.queue_transitions, "archived_at"],
    }).map(([table, fields]) => [table, projection(table, fields)]));
    let bytes = 0;
    const read = (row: SqlRow, table: string) => {
      for (const field of missingColumns.get(table) ?? []) delete row[field];
      const value = wireRow(row);
      bytes += Buffer.byteLength(canonicalQueueJson(value)) + 1;
      checkQueueTransferSize(bytes, maxBytes);
      return value;
    };
    // Whether a history row is the reply-link note: 0 on a store old enough to lack a column that decides it, which has no such note.
    // Worked out once for the export, not for each row.
    const linkNoteSql = (table: string) => {
      const lacking = missingColumns.get(table) ?? [];
      return ["transition_note", "actor_session", "closure_reason"].some((field) => lacking.includes(field)) ? "0" : replyLinkedNoteSqlFor(db, table, table);
    };
    const linkNotes = { live: linkNoteSql("queue_transitions"), archived: linkNoteSql("queue_transitions_archive") };
    const collect = (sql: string, bind: unknown, table: string | ((row: SqlRow) => string), scrub?: (row: SqlRow) => void) => {
      const rows: QueueTransferObject[] = [];
      for (const row of statement(sql).iterate(bind)) {
        const source = typeof table === "string" ? table : table(row);
        scrub?.(row);
        rows.push(read(row, source));
      }
      return rows;
    };
    const rows: ExportRow[] = [];
    const selectedIds = new Set<string>();
    const selectedRigs = new Set<string>();
    const scrubbedIds: string[] = [];
    const tagScope = selection.kind === "mission" || selection.kind === "slice";
    for (const item of statement(`SELECT * FROM (SELECT ${projections.queue_items} FROM queue_items) WHERE ${predicate} ORDER BY qitem_id`).iterate(params)) {
      const id = item.qitem_id;
      if (typeof id !== "string") throw new QueueTransferError("selection_invalid", "source row has no qitem id");
      selectedIds.add(id);
      if (tagScope) {
        for (const endpoint of [item.source_session, item.destination_session]) {
          if (typeof endpoint !== "string") continue;
          const [seat, rig, qualifier, ...extra] = endpoint.split("@");
          if (seat && rig && !extra.length && (qualifier === undefined || qualifier === host.hostId)) selectedRigs.add(rig);
        }
      }
      const scrubbed = item.content_erased_at !== null;
      if (scrubbed) {
        scrubbedIds.push(id);
        item.body = "";
        for (const key of ["summary", "resolution", "tags", "blocked_on", "chain_of_record", "evidence_ref", "evidence_ref_roots", "close_evidence_ref", "close_evidence_ref_roots", "human_detail",
          "human_questions", "human_answers", "delegated_decision", "last_nudge_input_box"]) item[key] = null;
        scrubClosureTarget(item);
      }
      // Keep a row byte-equivalent to its export from before migration 239 when its close named no file, so a source updated
      // while an archive is staged still finds that unchanged row current.
      for (const key of ["close_evidence_ref", "close_evidence_ref_roots"]) if (item[key] === null) delete item[key];
      const row = read(item, "queue_items");
      const history = collect(`SELECT ${projections.queue_transitions}, NULL AS archived_at, 'queue_transitions' AS transfer_source,
        ${linkNotes.live} AS link_note
        FROM queue_transitions WHERE qitem_id = @id
        UNION ALL SELECT ${projections.queue_transitions_archive}, 'queue_transitions_archive' AS transfer_source,
        ${linkNotes.archived} AS link_note
        FROM queue_transitions_archive WHERE qitem_id = @id ORDER BY ts, transition_id`, { id }, transition => {
          const table = String(transition.transfer_source);
          delete transition.transfer_source;
          return table;
        }, transition => {
          const linkNote = transition.link_note === 1;
          delete transition.link_note;
          // Keep old v2 rows byte-equivalent when there is no runtime evidence.
          if (transition.writer_runtime === null) delete transition.writer_runtime;
          if (scrubbed) {
            // As a scrub leaves it: a cross-host handoff's delivery record keeps its note (destination, host and successor id), a
            // reply-link note keeps its fixed prefix so the destination still tells it from a close, and every other note goes.
            transition.transition_note = scrubbedTransitionNote({ actorSession: String(transition.actor_session), identityProvenance: transition.identity_provenance as string | null | undefined,
              closureReason: transition.closure_reason as string | null | undefined, transitionNote: transition.transition_note as string | null })
              ?? (linkNote ? REPLY_LINKED_NOTE_PREFIX : null);
            transition.identity_principal = null;
            scrubClosureTarget(transition);
          }
        });
      const wakeEvidence = collect(`SELECT ${projections.queue_transition_wakes} FROM queue_transition_wakes
        WHERE qitem_id = ? ORDER BY transition_id`, id, "queue_transition_wakes");
      const missionControlActions = collect(`SELECT ${projections.mission_control_actions} FROM mission_control_actions
        WHERE qitem_id = ? ORDER BY acted_at, action_id`, id, "mission_control_actions", scrubbed ? action => {
        for (const key of ["before_state_json", "after_state_json", "reason", "annotation", "notify_result", "audit_notes_json"]) action[key] = null;
      } : undefined);
      rows.push({ ...row, qitemId: id, transitions: history, wakeEvidence, missionControlActions });
    }
    const wholeHost = selection.kind === "host";
    // The erased stage belonged to the source host. Keep its known marker there when the scrubbed row moves.
    // Source verification applies the same filter, so an archive that includes this marker requires a fresh export.
    const stageMarkerFilter = scrubbedIds.length > 0
      && db.prepare("SELECT 1 FROM pragma_table_info('queue_erased_ids') WHERE name = 'record_kind'").get()
      ? "AND NOT (record_kind IS 'staged-pull' AND qitem_id IN (SELECT value FROM json_each(@scrubbedIds)))" : "";
    const erasedIds = projections.queue_erased_ids === null ? [] : collect(`SELECT ${projections.queue_erased_ids} FROM queue_erased_ids
      WHERE ${wholeHost ? "1" : `qitem_id IN ${scopeValues}`} ${stageMarkerFilter} ORDER BY qitem_id`,
    { names: JSON.stringify(selection.kind === "qitems" ? names : [...selectedIds]), scrubbedIds: JSON.stringify(scrubbedIds) }, "queue_erased_ids");
    const erasedRigPredicate = selection.kind === "rig" ? `rig_id IN ${scopeValues} OR rig_name IN ${scopeValues}`
      : `rig_name IN ${scopeValues}`;
    const erasedRigs = projections.queue_erased_rigs === null ? [] : collect(`SELECT ${projections.queue_erased_rigs} FROM queue_erased_rigs
      WHERE ${wholeHost ? "1" : erasedRigPredicate} ORDER BY rig_id`,
    { names: JSON.stringify(selection.kind === "rig" ? selected : [...selectedRigs]) }, "queue_erased_rigs");
    const format = erasedIds.some(row => selectedIds.has(String(row.qitemId))) ? QUEUE_TRANSFER_SHARED_ID_FORMAT : QUEUE_TRANSFER_FORMAT;
    for (const receipt of erasedIds) selectedIds.add(String(receipt.qitemId));
    if (selection.kind === "qitems" && selectedIds.size > 0) {
      const missing = names.filter(name => !selectedIds.has(name));
      if (missing.length) throw new QueueTransferError("selection_not_found", `unknown qitem ids: ${missing.join(", ")}`);
    }
    const scope = { kind: selection.kind, rigs: selection.kind === "rig" ? names : [],
      missions: selection.kind === "mission" ? names : [], slices: selection.kind === "slice" ? names : [],
      qitemIds: [...selectedIds].sort(), includeClosed: true, selectionShownAt: createdAt };
    return { format, transferId: `xfer-${randomUUID()}`, createdAt,
      origin: { hostId: host.hostId, mintedAt: host.mintedAt, openrigVersion: getDaemonVersion(), schemaMigration: migration?.name ?? null },
      scope, rows, erasedIds, erasedRigs };
  })();
}

export function buildQueueTransfer(db: Database.Database, selection: QueueExportSelection, maxBytes = QUEUE_TRANSFER_MAX_BYTES) {
  // The sealed envelope keeps the fixed §7 shape; skipped selectors surface only in the
  // CLI summary (and as a stderr warning from the command).
  const skippedSelectors = selection.kind === "rig"
    ? [...new Set(selection.names)].sort().filter(name => name.includes("@")) : [];
  const snapshot = readQueueTransfer(db, selection, maxBytes);
  const archive = sealQueueTransfer(snapshot, maxBytes);
  return { archive, scope: snapshot.scope, origin: snapshot.origin,
    rows: snapshot.rows.map(row => ({ qitemId: row.qitemId, state: row.state, transitions: row.transitions.length,
      wakeEvidence: row.wakeEvidence.length, missionControlActions: row.missionControlActions.length })),
    erasedIds: snapshot.erasedIds, erasedRigs: snapshot.erasedRigs, skippedSelectors };
}
