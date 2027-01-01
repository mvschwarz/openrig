import type Database from "better-sqlite3";
import type { SnapshotData } from "./types.js";
import { resolveActiveSnapshotSession } from "./active-occupant.js";
import { resumeTypeForRuntime } from "./resume-token-validation.js";

/** A snapshot taken before its occupant's native id was known (a runtime that reports it just after it starts, as Codex
 *  does) still restores that occupant's conversation: the id comes from the same session's own record. That's the row the
 *  snapshot already selected as the node's occupant, on the same node, holding the kind of id the node's runtime records.
 *  This completes metadata; it never selects an occupant: no other session, and never over an id the snapshot saved. A
 *  completed row says so (`resumeIdFromSessionRecord`). Every read of a snapshot goes through it, so a launch, its plan
 *  and the provider switch's next-launch prediction see the same result. */
export function completeOccupantResumeIds(db: Database.Database, data: SnapshotData): void {
  // Data restore can't use is left exactly as read, so a malformed record is still skipped or refused where it was.
  if (!isRestoreUsableSnapshotData(data)) return;
  for (const node of data.nodes) {
    let occupant: ReturnType<typeof resolveActiveSnapshotSession<SnapshotData["sessions"][number]>>;
    try { occupant = resolveActiveSnapshotSession(data, node.id); }
    catch { continue; } // a malformed occupant entry: restore's own resolution decides what it means
    if (occupant.kind !== "resolved") continue;
    const row = occupant.session;
    const kind = resumeTypeForRuntime(node.runtime ?? null);
    // A stored token that isn't text (a damaged record) is left as read, and is never treated as a missing id.
    const token: unknown = row.resumeToken;
    if (token !== null && token !== undefined && typeof token !== "string") continue;
    if (!kind || row.nodeId !== node.id || row.resumeToken?.trim() || (row.resumeType && row.resumeType !== kind)) continue;
    let live: { node_id?: string; resume_type?: string | null; resume_token?: string | null; resume_provenance?: string | null } | undefined;
    try { live = db.prepare("SELECT * FROM sessions WHERE id = ?").get(row.id) as typeof live; }
    catch { continue; }
    if (!live || live.node_id !== node.id || live.resume_type !== kind || !live.resume_token?.trim()) continue;
    row.resumeType = kind;
    row.resumeToken = live.resume_token;
    if (live.resume_provenance !== undefined) row.resumeProvenance = live.resume_provenance;
    row.resumeIdFromSessionRecord = true;
  }
}

/** Read historical selection provenance without rewriting saved snapshots or
 * exposing the old key. An explicit current key (including null) takes priority. */
export function decodeStoredSnapshotData(json: string): SnapshotData {
  const data = JSON.parse(json) as SnapshotData;
  if (Array.isArray(data?.sessions)) {
    for (const session of data.sessions) {
      if (!session || typeof session !== "object") continue;
      const stored = session as typeof session & { agentApp?: unknown };
      if (!("communityHarness" in stored) && typeof stored.agentApp === "string" && stored.agentApp.length > 0) {
        stored.communityHarness = stored.agentApp;
      }
      delete stored.agentApp;
    }
  }
  return data;
}

// Validates `SnapshotData` carries the minimum structural metadata
// `RestoreOrchestrator.restore`'s pre-validation requires.
//
// Per the L3b orch amendment: validate against actual SnapshotData. There is
// NO `data.bindings[]` field and `Session` has NO `runtime` field (runtime
// lives on nodes). Resume tokens are NOT required (resume-tokenless rigs are
// still restorable).
//
// Required:
//   - rig with non-empty id
//   - nodes array (may be empty — restore handles empty topologies)
//   - edges array (may be empty)
//   - sessions array (may be empty — `validatePreRestore` accepts empty)
//   - checkpoints object
//
// When sessions is non-empty, each session must have a non-empty sessionName
// and nodeId so node linkage can be resolved during restore. We do NOT check
// session.runtime because that field doesn't exist on Session (orch amendment).
export function isRestoreUsableSnapshotData(data: unknown): data is SnapshotData {
  if (!data || typeof data !== "object") return false;
  const d = data as SnapshotData;
  if (!d.rig || typeof d.rig.id !== "string" || d.rig.id.length === 0) return false;
  if (!Array.isArray(d.nodes)) return false;
  if (!Array.isArray(d.edges)) return false;
  if (!Array.isArray(d.sessions)) return false;
  if (!d.checkpoints || typeof d.checkpoints !== "object") return false;
  const nodeIds = new Set<string>();
  for (const node of d.nodes) {
    if (!node || typeof node !== "object") return false;
    if (typeof node.id !== "string" || node.id.length === 0) return false;
    if (typeof node.logicalId !== "string" || node.logicalId.length === 0) return false;
    if (nodeIds.has(node.id)) return false;
    nodeIds.add(node.id);
  }
  for (const s of d.sessions) {
    if (!s || typeof s !== "object") return false;
    if (typeof s.sessionName !== "string" || s.sessionName.length === 0) return false;
    if (typeof s.nodeId !== "string" || s.nodeId.length === 0) return false;
  }
  if (d.topologyRoster !== undefined) {
    const roster = d.topologyRoster;
    if (!roster || typeof roster !== "object" || Array.isArray(roster)) return false;
    const allowedSources = new Set(["materialized_topology", "operator_explicit", "legacy_current_nodes"]);
    if (roster.version !== 1 || !allowedSources.has(roster.source) || !Array.isArray(roster.intendedNodeIds)) return false;
    if (!roster.intendedNodeIds.every((nodeId) => typeof nodeId === "string" && nodeId.length > 0)) return false;
    if (new Set(roster.intendedNodeIds).size !== roster.intendedNodeIds.length) return false;
    if (roster.intendedNodeIds.some((nodeId) => !nodeIds.has(nodeId))) return false;
  }
  if (d.activeOccupantsByNode !== undefined) {
    if (!d.activeOccupantsByNode || typeof d.activeOccupantsByNode !== "object" || Array.isArray(d.activeOccupantsByNode)) return false;
    const intendedNodeIds = d.topologyRoster?.intendedNodeIds ?? [...nodeIds];
    if (intendedNodeIds.some((nodeId) => !(nodeId in d.activeOccupantsByNode!))) return false;
    if (Object.keys(d.activeOccupantsByNode).some((nodeId) => !nodeIds.has(nodeId))) return false;
    const sessionsById = new Map(d.sessions.map((session) => [session.id, session]));
    for (const [nodeId, state] of Object.entries(d.activeOccupantsByNode)) {
      if (!state || typeof state !== "object") return false;
      if (state.kind === "absent") continue;
      if (state.kind === "resolved" && typeof state.sessionId === "string" && state.sessionId.length > 0) {
        if (sessionsById.get(state.sessionId)?.nodeId !== nodeId) return false;
        continue;
      }
      if (state.kind === "ambiguous" && Array.isArray(state.candidateIds)) {
        if (state.candidateIds.length < 2 || new Set(state.candidateIds).size !== state.candidateIds.length) return false;
        if (state.candidateIds.some((id) => typeof id !== "string" || id.length === 0 || sessionsById.get(id)?.nodeId !== nodeId)) return false;
        continue;
      }
      return false;
    }
  }
  return true;
}
