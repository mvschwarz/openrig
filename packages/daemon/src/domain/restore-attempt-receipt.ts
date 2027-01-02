import type Database from "better-sqlite3";
import type {
  RestoreExcludedNode,
  RestoreLeftInPlaceNode,
  RestoreNodeResult,
  RestoreNotStartedNode,
  RestoreResult,
  RestoreRigResult,
  RestoreSnapshotSelection,
} from "./types.js";
import { rollupRestoreRigResult } from "./restore-orchestrator.js";
import { restoreOutcomesByIntendedNode } from "./restore-topology.js";

export interface RestoreAttemptReceipt {
  ok: true;
  attemptId: number;
  rigId: string;
  snapshotSelection: RestoreSnapshotSelection | null;
  intendedRoster: Array<{ nodeId: string; logicalId: string }>;
  excludedNodes: RestoreExcludedNode[];
  originalResult: RestoreResult;
  reconciliations: Array<{
    nodeId: string;
    from: "failed" | "attention_required";
    /** `resumed`: a later proof of an unproven resume, not an operator recovery. */
    to: "operator_recovered" | "resumed";
    evidence: unknown;
    seq: number;
    createdAt: string;
  }>;
  currentNodes: RestoreNodeResult[];
  /** Seats the restore left in place (their session was live): their own outcome, outside `currentNodes` and the unresolved
   *  seats, so never read as failed. */
  leftInPlace: RestoreLeftInPlaceNode[];
  /** Seats the restore left down without starting (they changed under their lease), each with why: their own record,
   *  outside `currentNodes`, not a failure with no outcome, but not restored either: still unresolved, and the rig isn't
   *  read as fully restored while one is. An attempt recorded before this field has none. */
  notStarted: RestoreNotStartedNode[];
  unresolvedIntendedSeats: RestoreNodeResult[];
  currentIntendedSetVerdict: RestoreRigResult;
}

export type RestoreAttemptReceiptOutcome = RestoreAttemptReceipt | {
  ok: false;
  code: "attempt_not_found" | "attempt_wrong_rig" | "attempt_incomplete" | "attempt_corrupt";
  message: string;
};

interface EventRow { seq: number; rig_id: string | null; type: string; payload: string; created_at: string }

/** Fold append-only restore events into the current attempt view. No row is
 * written and the original restore.completed payload is returned untouched. */
export function deriveRestoreAttemptReceipt(
  db: Database.Database,
  rigId: string,
  attemptId: number,
): RestoreAttemptReceiptOutcome {
  const startedRow = db.prepare(
    "SELECT seq, rig_id, type, payload, created_at FROM events WHERE seq = ? AND type = 'restore.started'",
  ).get(attemptId) as EventRow | undefined;
  if (!startedRow) return { ok: false, code: "attempt_not_found", message: `Restore attempt ${attemptId} not found` };
  if (startedRow.rig_id !== rigId) {
    return { ok: false, code: "attempt_wrong_rig", message: `Restore attempt ${attemptId} belongs to rig ${startedRow.rig_id}, not ${rigId}` };
  }
  const next = db.prepare(
    "SELECT seq FROM events WHERE rig_id = ? AND type = 'restore.started' AND seq > ? ORDER BY seq LIMIT 1",
  ).get(rigId, attemptId) as { seq: number } | undefined;
  const completedRow = db.prepare(
    `SELECT seq, rig_id, type, payload, created_at FROM events
       WHERE rig_id = ? AND type = 'restore.completed' AND seq > ?${next ? " AND seq < ?" : ""}
       ORDER BY seq LIMIT 1`,
  ).get(...(next ? [rigId, attemptId, next.seq] : [rigId, attemptId])) as EventRow | undefined;
  if (!completedRow) {
    return { ok: false, code: "attempt_incomplete", message: `Restore attempt ${attemptId} has no terminal completion event` };
  }

  try {
    const started = JSON.parse(startedRow.payload) as {
      snapshotSelection?: RestoreSnapshotSelection;
      intendedRoster?: Array<{ nodeId: string; logicalId: string }>;
      excludedNodes?: RestoreExcludedNode[];
    };
    const completed = JSON.parse(completedRow.payload) as { result: RestoreResult };
    const originalResult = completed.result;
    const intendedRoster = started.intendedRoster ?? originalResult.intendedRoster ?? originalResult.nodes.map((node) => ({ nodeId: node.nodeId, logicalId: node.logicalId }));
    const originalByNode = restoreOutcomesByIntendedNode(intendedRoster, originalResult.nodes);
    const intendedIds = new Set(intendedRoster.map(node => originalByNode.get(node.nodeId)?.nodeId ?? node.nodeId));
    const reconciliationRows = db.prepare(
      "SELECT seq, rig_id, type, payload, created_at FROM events WHERE rig_id = ? AND type = 'restore.outcome_reconciled' AND json_extract(payload, '$.attemptId') = ? ORDER BY seq",
    ).all(rigId, attemptId) as EventRow[];
    const reconciliations = reconciliationRows.flatMap((row) => {
      const event = JSON.parse(row.payload) as { nodeId: string; from: "failed" | "attention_required"; to: "operator_recovered" | "resumed"; evidence: unknown };
      return intendedIds.has(event.nodeId) ? [{ ...event, seq: row.seq, createdAt: row.created_at }] : [];
    });
    // Each node takes its own reconciliation's outcome: an operator recovery, or a later proof's resumed.
    const reconciledTo = new Map(reconciliations.map((event) => [event.nodeId, event.to === "resumed" ? "resumed" as const : "operator_recovered" as const]));
    // #3395: a seat pool agent the restore kept down (drained) has no outcome on purpose; it is not an unrecorded failure.
    // Restore matches it by logical id, as it launches seats, so the receipt does too.
    const keptDown = new Set((originalResult.keptDown ?? []).map((node) => node.logicalId));
    // A seat left in place (its session was live) has no node result on purpose too: its own outcome, not a failure.
    const leftInPlace = originalResult.leftInPlace ?? [];
    const notStarted = originalResult.notStarted ?? [];
    const untouched = new Set([...keptDown, ...leftInPlace.map((node) => node.logicalId), ...notStarted.map((node) => node.logicalId)]);
    const currentNodes = intendedRoster.filter((intended) => !untouched.has(intended.logicalId)).map((intended) => {
      const node = originalByNode.get(intended.nodeId) ?? {
        nodeId: intended.nodeId,
        logicalId: intended.logicalId,
        status: "failed" as const,
        error: "No restore outcome was recorded for this intended seat.",
      };
      const to = reconciledTo.get(node.nodeId);
      return to ? { ...node, status: to } : { ...node };
    });
    const unresolvedIntendedSeats = currentNodes.filter((node) => (
      node.status === "failed" || node.status === "attention_required" || node.status === "awaiting-decision"
    ));
    return {
      ok: true,
      attemptId,
      rigId,
      snapshotSelection: started.snapshotSelection ?? originalResult.snapshotSelection ?? null,
      intendedRoster,
      excludedNodes: started.excludedNodes ?? originalResult.excludedNodes ?? [],
      originalResult,
      reconciliations,
      currentNodes,
      leftInPlace,
      notStarted,
      unresolvedIntendedSeats,
      // Every intended seat kept down, left in place or not started leaves no node to roll up (the empty rollup is `failed`):
      // the attempt's own verdict stands, a restore that launched nothing on purpose or one that failed before any seat (a
      // service boot). A seat not started keeps the rest from reading whole.
      currentIntendedSetVerdict: currentNodes.length === 0 && untouched.size > 0 ? originalResult.rigResult
        : notStarted.length > 0 && rollupRestoreRigResult(currentNodes) === "fully_restored" ? "partially_restored"
        : rollupRestoreRigResult(currentNodes),
    };
  } catch (error) {
    return { ok: false, code: "attempt_corrupt", message: `Restore attempt ${attemptId} could not be decoded: ${(error as Error).message}` };
  }
}
