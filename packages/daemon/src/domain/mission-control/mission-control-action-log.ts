// PL-005 Phase A: Mission Control action log (append-only).
//
// Owns inserts into mission_control_actions. Append-only at the API
// surface: only `record()` is exposed. UPDATE/DELETE/remove are not
// methods — direct SQL could mutate but is a contract violation
// enforced at this domain boundary (per PRD § Q5 + slice IMPL).
//
// Pattern mirrors PL-004 Phase C's WatchdogHistoryLog and Phase A's
// QueueTransitionLog and Phase D's WorkflowStepTrailLog.

import type Database from "better-sqlite3";
import { ulid } from "ulid";

export const MISSION_CONTROL_VERBS = [
  "approve",
  "deny",
  "route",
  "annotate",
  "hold",
  "drop",
  "handoff",
  // OPR.0.4.4.19 FR-7 — resolve: the human's on-surface answer to a leg-1
  // parked qitem (state=blocked on a human seat). NON-CLOSURE: blocked →
  // in-progress only; the decision text lands in queue_transitions.
  "resolve",
  // answer: the person's answer to an ask addressed to them (a choice or their words), recorded on that row and
  // returned to the asking seat as Slack's answers are.
  "answer",
  // dismiss: the person closes an open informational update addressed to them (state=done, no-follow-on). Not approval,
  // proof of delivery or a reply: the update's body and history stay inspectable.
  "dismiss",
  // feedback: what a person did with a card that teaches what to bring them (their Needs you notes): one of FEEDBACK_SIGNALS,
  // with their words when they gave any. No queue mutation, and a closed card takes it too.
  "feedback",
] as const;

/** A person's signals about a card: more or fewer like this; Later; Declined (with their reason); Already done (done another way, so
 *  they didn't need to be asked). */
export const FEEDBACK_SIGNALS = ["more", "fewer", "later", "declined", "already-done"] as const;
export type FeedbackSignal = (typeof FEEDBACK_SIGNALS)[number];

export type MissionControlVerb = (typeof MISSION_CONTROL_VERBS)[number];

export interface MissionControlActionRecordInput {
  /** Reserved by a composing transactional writer; ordinary callers let the log allocate it. */
  actionId?: string;
  actionVerb: MissionControlVerb;
  qitemId: string | null;
  actorSession: string;
  actedAt: string;
  beforeState?: Record<string, unknown> | null;
  afterState?: Record<string, unknown> | null;
  reason?: string | null;
  annotation?: string | null;
  notifyAttempted?: boolean;
  notifyResult?: string | null;
  auditNotes?: Record<string, unknown> | null;
  /** P21 era-stamp: the identity provenance of `actorSession`. The transport chokepoint writes
   *  `transport:v1`; absent/null = claimed-era (pre-verification), never re-labeled. */
  identityProvenance?: string | null;
}

export interface MissionControlActionEntry {
  importedFrom?: string;
  actionId: string;
  actionVerb: MissionControlVerb;
  qitemId: string | null;
  actorSession: string;
  actedAt: string;
  beforeState: Record<string, unknown> | null;
  afterState: Record<string, unknown> | null;
  reason: string | null;
  annotation: string | null;
  notifyAttempted: boolean;
  notifyResult: string | null;
  auditNotes: Record<string, unknown> | null;
  identityProvenance: string | null;
}

interface ActionRow {
  action_id: string;
  action_verb: string;
  qitem_id: string | null;
  actor_session: string;
  acted_at: string;
  before_state_json: string | null;
  after_state_json: string | null;
  reason: string | null;
  annotation: string | null;
  notify_attempted: number;
  notify_result: string | null;
  audit_notes_json: string | null;
  identity_provenance?: string | null;
  imported_from?: string | null;
}

export class MissionControlActionLogError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "MissionControlActionLogError";
  }
}

/** Defensive additive-column detect: a harness whose db predates migration 065 lacks
 *  identity_provenance, so the writer degrades (omits it) instead of throwing. */
function hasIdentityProvenanceColumn(db: Database.Database): boolean {
  try {
    return db.prepare("PRAGMA table_info(mission_control_actions)").all()
      .some((row) => (row as { name?: string }).name === "identity_provenance");
  } catch {
    return false;
  }
}

export class MissionControlActionLog {
  private readonly hasProvenanceCol: boolean;
  private readonly hasImportedFrom: boolean;
  constructor(private readonly db: Database.Database) {
    this.hasProvenanceCol = hasIdentityProvenanceColumn(db);
    this.hasImportedFrom = !!db.prepare("SELECT 1 FROM pragma_table_info('mission_control_actions') WHERE name = 'imported_from'").get();
  }

  /**
   * Append an action record. Validates verb-specific required fields
   * (annotate → annotation; hold/drop → reason). Designed to compose
   * inside an outer caller-managed transaction (used by the
   * write-contract for the atomic 4-step handoff).
   */
  record(input: MissionControlActionRecordInput): MissionControlActionEntry {
    if (!MISSION_CONTROL_VERBS.includes(input.actionVerb)) {
      throw new MissionControlActionLogError(
        "verb_unknown",
        `unknown action_verb '${input.actionVerb}'; Phase A v1 supports: ${MISSION_CONTROL_VERBS.join(", ")}`,
        { actionVerb: input.actionVerb, supported: [...MISSION_CONTROL_VERBS] },
      );
    }
    if (input.actionVerb === "annotate" && !input.annotation) {
      throw new MissionControlActionLogError(
        "annotation_required",
        `action_verb=annotate requires annotation`,
        { actionVerb: input.actionVerb },
      );
    }
    if ((input.actionVerb === "hold" || input.actionVerb === "drop") && !input.reason) {
      throw new MissionControlActionLogError(
        "reason_required",
        `action_verb=${input.actionVerb} requires reason`,
        { actionVerb: input.actionVerb },
      );
    }
    const actionId = input.actionId ?? ulid();
    const baseCols = [
      actionId,
      input.actionVerb,
      input.qitemId ?? null,
      input.actorSession,
      input.actedAt,
      input.beforeState ? JSON.stringify(input.beforeState) : null,
      input.afterState ? JSON.stringify(input.afterState) : null,
      input.reason ?? null,
      input.annotation ?? null,
      input.notifyAttempted ? 1 : 0,
      input.notifyResult ?? null,
      input.auditNotes ? JSON.stringify(input.auditNotes) : null,
    ];
    if (this.hasProvenanceCol) {
      this.db
        .prepare(
          `INSERT INTO mission_control_actions (
             action_id, action_verb, qitem_id, actor_session, acted_at,
             before_state_json, after_state_json, reason, annotation,
             notify_attempted, notify_result, audit_notes_json, identity_provenance
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(...baseCols, input.identityProvenance ?? null);
    } else {
      this.db
        .prepare(
          `INSERT INTO mission_control_actions (
             action_id, action_verb, qitem_id, actor_session, acted_at,
             before_state_json, after_state_json, reason, annotation,
             notify_attempted, notify_result, audit_notes_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(...baseCols);
    }
    return {
      actionId,
      actionVerb: input.actionVerb,
      qitemId: input.qitemId ?? null,
      actorSession: input.actorSession,
      actedAt: input.actedAt,
      beforeState: input.beforeState ?? null,
      afterState: input.afterState ?? null,
      reason: input.reason ?? null,
      annotation: input.annotation ?? null,
      notifyAttempted: Boolean(input.notifyAttempted),
      notifyResult: input.notifyResult ?? null,
      auditNotes: input.auditNotes ?? null,
      identityProvenance: input.identityProvenance ?? null,
    };
  }

  /** Exact all-history reconciliation; unrelated later actions cannot evict a committed operation. */
  findOperation(qitemId: string, operation: string): MissionControlActionEntry | null {
    const row = this.db.prepare(`SELECT * FROM mission_control_actions WHERE qitem_id = ?
      ${this.hasImportedFrom ? "AND imported_from IS NULL" : ""}
      AND json_valid(audit_notes_json) AND json_extract(audit_notes_json, '$.operation') = ? ORDER BY rowid LIMIT 1`)
      .get(qitemId, operation) as ActionRow | undefined;
    return row ? rowToEntry(row) : null;
  }

  listRecent(limit = 50): MissionControlActionEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM mission_control_actions
         ORDER BY acted_at DESC, rowid DESC LIMIT ?`,
      )
      .all(limit) as ActionRow[];
    return rows.map(rowToEntry);
  }

  listForQitem(qitemId: string, limit = 50): MissionControlActionEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM mission_control_actions WHERE qitem_id = ?
         ORDER BY acted_at DESC, rowid DESC LIMIT ?`,
      )
      .all(qitemId, limit) as ActionRow[];
    return rows.map(rowToEntry);
  }

  listForActor(actorSession: string, limit = 50): MissionControlActionEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM mission_control_actions WHERE actor_session = ?
         ORDER BY acted_at DESC, rowid DESC LIMIT ?`,
      )
      .all(actorSession, limit) as ActionRow[];
    return rows.map(rowToEntry);
  }

  countAll(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM mission_control_actions`)
      .get() as { n: number };
    return row.n;
  }
}

function rowToEntry(row: ActionRow): MissionControlActionEntry {
  return {
    ...(row.imported_from ? { importedFrom: row.imported_from } : {}),
    actionId: row.action_id,
    actionVerb: row.action_verb as MissionControlVerb,
    qitemId: row.qitem_id,
    actorSession: row.actor_session,
    actedAt: row.acted_at,
    beforeState: row.before_state_json
      ? (JSON.parse(row.before_state_json) as Record<string, unknown>)
      : null,
    afterState: row.after_state_json
      ? (JSON.parse(row.after_state_json) as Record<string, unknown>)
      : null,
    reason: row.reason,
    annotation: row.annotation,
    notifyAttempted: row.notify_attempted !== 0,
    notifyResult: row.notify_result,
    auditNotes: row.audit_notes_json
      ? (JSON.parse(row.audit_notes_json) as Record<string, unknown>)
      : null,
    identityProvenance: row.identity_provenance ?? null,
  };
}
