import { resolveActiveSnapshotSession } from "./active-occupant.js";
import { currentRestoreSnapshot } from "./current-restore-snapshot.js";
import { capturedPreviewSessionRows, classifyCapturedHistory, type ResumeTokenState } from "./restore-plan-preview.js";
import type { PreviewSessionRow } from "./restore-plan-preview.js";
import { restoreRuntimeCompatibilityError } from "./restore-runtime-compatibility.js";
import type { RestoreSeatFacts } from "./restore-policy.js";
import type { RigRepository } from "./rig-repository.js";
import type { SnapshotRepository } from "./snapshot-repository.js";
import type { RestoreOrchestrator } from "./restore-orchestrator.js";
import { validateSessionFileFormat } from "./resume-token-validation.js";
import { snapshotWithCurrentSeatNames } from "./seat-rename-snapshot.js";

export const HISTORY_REF_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export interface SelectableHistory {
  snapshotId: string;
  historySessionId: string;
  resumeType: "codex_id" | "claude_id" | "claude_name";
  tokenState: ResumeTokenState;
}

export type SharedHistoryResult =
  | { ok: true; rigId: string; nodeId: string; logicalId: string; snapshotId: string; histories: SelectableHistory[] }
  | { ok: false; code: "seat_unavailable" | "source_unavailable" | "history_unavailable" | "history_not_candidate"; message: string };

const seatUnavailable = (): SharedHistoryResult => ({ ok: false, code: "seat_unavailable", message: "The selected seat is unavailable." });
// Most often the seat's conversation changed since the last save (a /clear, /resume or new conversation), so the same
// next step as the review's own changed-record reply (#3391) applies here too.
const sourceUnavailable = (rigName: string): SharedHistoryResult => ({ ok: false, code: "source_unavailable",
  message: `There is no compatible current history source for this seat. To save its current conversation, run rig snapshot ${rigName}; `
    + "to start the seat blank, run rig seat launch <seat> --fresh --reason <why>." });
const historyUnavailable = (): SharedHistoryResult => ({ ok: false, code: "history_unavailable", message: "This history is no longer available for a resume attempt. Refresh the list." });
// The ids named are OpenRig's saved session rows, the same ones a launch plan lists for this seat, never native ids.
const historyNotCandidate = (candidateIds: string[]): SharedHistoryResult => ({ ok: false, code: "history_not_candidate",
  message: "This snapshot saved more than one possible conversation for this seat, and the selected history isn't one of them. "
    + `Choose one of: ${candidateIds.filter((id) => HISTORY_REF_RE.test(id)).join(", ")}.` });

/** OMP can have materialized conversations before the first compatible snapshot. Report the
 * registry identities for this exact seat without scanning disk or making them resume choices. */
export function listSeatHistories(deps: Parameters<typeof listSharedHistories>[0], rigId: string, nodeId: string) {
  const captured = listSharedHistories(deps, rigId, nodeId);
  if (!captured.ok && captured.code !== "source_unavailable") return captured;
  const db = deps.rigRepo.db;
  const node = db.prepare("SELECT logical_id, runtime FROM nodes WHERE id = ? AND rig_id = ?")
    .get(nodeId, rigId) as { logical_id: string; runtime: string } | undefined;
  if (node?.runtime !== "omp" && node?.runtime !== "omp-tui") return captured;
  const rows = db.prepare(`SELECT id, resume_type, resume_token FROM sessions
    WHERE node_id = ? AND resume_type IN ('omp_session_file', 'omp_tui_session_file') ORDER BY id`)
    .all(nodeId) as { id: string; resume_type: string; resume_token: string | null }[];
  const recordedHistories = rows.filter(row => HISTORY_REF_RE.test(row.id) && validateSessionFileFormat(row.resume_token, "OMP").ok)
    .map(row => ({ historySessionId: row.id, resumeType: row.resume_type }));
  if (!recordedHistories.length) return captured;
  return captured.ok ? { ...captured, recordedHistories }
    : { ok: true as const, rigId, nodeId, logicalId: node.logical_id, snapshotId: null, histories: [], recordedHistories };
}

/** Stored snapshot JSON can be structurally restore-usable while an older
 * session's optional metadata has the wrong JSON type. Such a row is not a
 * selectable native resume identity; keep sibling choices available. */
function candidateMetadataWellFormed(row: PreviewSessionRow): boolean {
  return [row.status, row.restorePolicy, row.resumeType, row.resumeToken, row.communityHarness,
    row.resumeProvenance, row.resumeLastVerified, row.resumeLastProbeStatus]
    .every((value) => value === null || typeof value === "string");
}

/** A read-only projection of selectable captured histories. References are
 * locators, not capabilities or proof that the native conversation exists. */
export function listSharedHistories(
  deps: { rigRepo: RigRepository; snapshotRepo: SnapshotRepository; restoreOrchestrator: RestoreOrchestrator },
  rigId: string,
  nodeId: string,
  selection?: { snapshotId: string; historySessionId: string; retained?: true },
): SharedHistoryResult {
  const rig = deps.rigRepo.getRig(rigId);
  const node = rig?.nodes.find((entry) => entry.id === nodeId);
  if (!rig || !node) return seatUnavailable();
  const archived = deps.rigRepo.db.prepare("SELECT archived_at FROM rigs WHERE id=?").get(rigId) as { archived_at: string | null } | undefined;
  if (archived?.archived_at) return seatUnavailable();
  const retained = selection?.retained ? deps.snapshotRepo.selectRestoreUsable(rigId, selection.snapshotId) : null;
  let snapshot = selection?.retained ? (retained?.ok ? retained.snapshot : null)
    : currentRestoreSnapshot(deps.rigRepo.db, deps.snapshotRepo, rig, node.id);
  if (!snapshot || !HISTORY_REF_RE.test(snapshot.id) || snapshot.data.rig.id !== rigId) return sourceUnavailable(rig.rig.name);
  snapshot = { ...snapshot, data: snapshotWithCurrentSeatNames(deps.rigRepo.db, snapshot.data) };
  // A same-name replacement, omitted roster member, or runtime switch is not
  // the same saved seat. Never borrow a captured row from another node.
  const savedNode = snapshot.data.nodes.find((entry) => entry.id === node.id && entry.logicalId === node.logicalId);
  if (!savedNode || (snapshot.data.topologyRoster && !snapshot.data.topologyRoster.intendedNodeIds.includes(node.id))
    || savedNode.runtime !== node.runtime
    || restoreRuntimeCompatibilityError(node.runtime, snapshot.data.nodeStartupContext?.[node.id]?.runtime)) return sourceUnavailable(rig.rig.name);
  const active = resolveActiveSnapshotSession(snapshot.data, node.id);
  // A snapshot that saved several possible conversations for this seat never picks one by itself. Only the original-only
  // review and apply may name one of those saved candidates; its apply also proves the expected native id first.
  if (active.kind === "ambiguous" && !selection?.retained) return sourceUnavailable(rig.rig.name);
  if (selection && selection.snapshotId !== snapshot.id) return historyUnavailable();

  const allRows = capturedPreviewSessionRows(snapshot);
  const ids = new Set<string>();
  for (const row of allRows) {
    if (typeof row.id !== "string" || !HISTORY_REF_RE.test(row.id) || ids.has(row.id)) return sourceUnavailable(rig.rig.name);
    ids.add(row.id);
  }
  if (active.kind === "ambiguous" && !active.candidateIds.includes(selection?.historySessionId ?? "")) return historyNotCandidate(active.candidateIds);
  const rows = allRows.filter((row) => row.nodeId === node.id);
  const seat: RestoreSeatFacts = { savedRuntime: savedNode.runtime, currentRuntime: node.runtime, recordedSessions: rows,
    declaredRestorePolicy: node.restorePolicy ?? savedNode.restorePolicy };
  const histories: SelectableHistory[] = [];
  for (const row of rows) {
    if (selection && row.id !== selection.historySessionId) continue;
    if (!candidateMetadataWellFormed(row)) continue;
    // Codex's implicit last-session mode is never a named history choice.
    if (row.resumeType !== "codex_id" && row.resumeType !== "claude_id" && row.resumeType !== "claude_name") continue;
    const adapterCanResume = deps.restoreOrchestrator.canAttemptRecordedResume(node.runtime, row.resumeType, row.resumeToken);
    const verdict = classifyCapturedHistory(row, seat, {
      attached: node.binding?.attachmentType === "external_cli",
      adapterCanResume,
    });
    if (!verdict.eligible) continue;
    histories.push({ snapshotId: snapshot.id, historySessionId: row.id,
      resumeType: row.resumeType, tokenState: verdict.tokenState });
  }
  if (selection && histories.length !== 1) return historyUnavailable();
  return { ok: true, rigId, nodeId: node.id, logicalId: node.logicalId, snapshotId: snapshot.id, histories };
}
