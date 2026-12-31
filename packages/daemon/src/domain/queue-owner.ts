import { resolveCurrentSessionAddress, seatReleasedAddress } from "./session-registry.js";
import { isHumanSeatSessionRef, parseSessionName } from "./session-name.js";
import { SettingsStore, type SettingSource } from "./user-settings/settings-store.js";
import type Database from "better-sqlite3";

/** The operator seat (workspace.operator_seat_name): the person workflow approvals and the escalation
 *  ladder's operator rung reach, usually a registered human. Null when unset or when settings
 *  resolution fails. */
export function resolveOperatorSeat(): string | null {
  try {
    const v = new SettingsStore().resolveOne("workspace.operator_seat_name" as never).value;
    return typeof v === "string" && v.length > 0 ? v : null;
  } catch {
    return null;
  }
}

/** The operator agent (agents.operator_session, its canonical session): the agent a dead seat's recovery
 *  reaches before the human operator seat, so recovery work goes to an agent without repointing the setting
 *  approvals use. Null when unset, unreadable, or not an agent's canonical session (a person's address or
 *  human seat ref never counts). */
export function resolveRecoveryAgentSeat(): string | null {
  return readReceivingAgentSetting().session;
}

/** `agents.operator_session` as the receiving agent reads it: the agent's session and where it was set, or null with why
 *  when it can't be used (`problem`: unreadable, or not an agent's canonical session). Unset is null with no problem. */
export function readReceivingAgentSetting(): { session: string | null; problem?: string; source?: SettingSource } {
  let session: string;
  let source: SettingSource;
  try {
    const resolved = new SettingsStore().resolveOne("agents.operator_session" as never);
    session = typeof resolved.value === "string" ? resolved.value.trim() : "";
    source = resolved.source;
  } catch (error) {
    return { session: null, problem: `agents.operator_session couldn't be read (${(error as Error).message})` };
  }
  if (!session) return { session: null };
  return parseSessionName(session).kind === "canonical" && !isHumanSeatSessionRef(session) ? { session, source }
    : { session: null, problem: `agents.operator_session is "${session}", which isn't an agent's session, so it's ignored` };
}

/** The durable session→node binding (the session-registry precedent: latest sessions row
 *  for the canonical name). Canonical session names (dash form, `review-r2@rig`) and node
 *  logical ids (dotted form, `review.r2`) are INDEPENDENT identities — the live fleet has
 *  zero cases where they match — so resolution NEVER string-converts between them. */
export function resolveSessionNodeId(db: Database.Database, session: string): string | null {
  const row = db
    .prepare("SELECT node_id FROM sessions WHERE session_name = ? ORDER BY id DESC LIMIT 1")
    .get(session) as { node_id: string } | undefined;
  return row && !seatReleasedAddress(db, row.node_id, session) ? row.node_id
    : resolveCurrentSessionAddress(db, session)?.nodeId ?? null;
}

/** Default orchestrator derivation: the destination's BOUND node → the source of its
 *  delegates_to edge → that parent node's CURRENT canonical session binding. A session
 *  outside the recorded topology, or a parent with no session binding, resolves to null
 *  (there is no orchestrator session to wake — never synthesize one). */
export function defaultResolveOrchestrator(db: Database.Database, session: string): string | null {
  const nodeId = resolveSessionNodeId(db, session);
  return nodeId ? orchestratorOfNode(db, nodeId) : null;
}

/** defaultResolveOrchestrator for a known node: the source of its delegates_to edge, at that parent's CURRENT canonical
 *  session binding, or null. */
export function orchestratorOfNode(db: Database.Database, nodeId: string): string | null {
  const row = db
    .prepare(
      `SELECT s.session_name AS parentSession FROM edges e
         JOIN sessions s ON s.node_id = e.source_id
        WHERE e.target_id = ? AND e.kind = 'delegates_to'
        ORDER BY s.created_at DESC, s.id DESC
        LIMIT 1`,
    )
    .get(nodeId) as { parentSession: string } | undefined;
  return row?.parentSession ?? null;
}

/** A rig's representative, the seat a person's message to "the rig" reaches: the rig's one
 *  delegation root, the node that delegates to others and that nothing delegates to, at its
 *  CURRENT canonical session binding. The name matches active rigs only, as the CLI's rig handles
 *  do, so an archived earlier generation of a relaunched rig doesn't make its name ambiguous. Null
 *  when no active rig or several have the name, when the rig has no such root or several, or when
 *  the root has no session; the caller falls back to its configured destination rather than guessing. */
export function resolveRigRepresentative(db: Database.Database, rigName: string): string | null {
  const rigs = db.prepare("SELECT id FROM rigs WHERE name = ? AND archived_at IS NULL").all(rigName) as Array<{ id: string }>;
  if (rigs.length !== 1) return null;
  return resolveRigRepresentativeById(db, rigs[0]!.id);
}

/** The same delegation-root rule for a rig already known by id, so another rig with the same name doesn't matter. */
export function resolveRigRepresentativeById(db: Database.Database, rigId: string): string | null {
  const nodeId = resolveRigRepresentativeNodeId(db, rigId);
  if (!nodeId) return null;
  const row = db
    .prepare("SELECT session_name FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1")
    .get(nodeId) as { session_name: string } | undefined;
  return row?.session_name ?? null;
}

/** The declared representative's stable node identity, independent of its session spelling. */
export function resolveRigRepresentativeNodeId(db: Database.Database, rigId: string): string | null {
  const roots = db
    .prepare(
      `SELECT n.id AS nodeId FROM nodes n
        WHERE n.rig_id = ?
          AND EXISTS (SELECT 1 FROM edges e WHERE e.source_id = n.id AND e.kind = 'delegates_to')
          AND NOT EXISTS (SELECT 1 FROM edges e WHERE e.target_id = n.id AND e.kind = 'delegates_to')`,
    )
    .all(rigId) as Array<{ nodeId: string }>;
  return roots.length === 1 ? roots[0]!.nodeId : null;
}
