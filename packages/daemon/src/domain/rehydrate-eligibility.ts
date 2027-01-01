import type Database from "better-sqlite3";
import { activeOccupantAmbiguityError, deriveRehydrateOccupantsByNode, freshSeatLaunchCommand, resolveActiveOccupantRow, resolveActiveSnapshotSession } from "./active-occupant.js";
import { readFreshOccupantRelations } from "./fresh-occupant-relation.js";
import { resumeTypeForRuntime } from "./resume-token-validation.js";
import { effectiveRestorePolicy } from "./restore-policy.js";
import { seatEverStarted, stopBeforeStart } from "./seat-stop-before-start.js";
import { classifyColdStartStop } from "./seat-cold-start.js";
import { resolveSnapshotRestoreTopology } from "./restore-topology.js";
import { readRestorePoolState } from "./seat-pool-slots.js";
import type { RigWithRelations, Session, Snapshot, SnapshotData } from "./types.js";

export interface CurrentStateRehydrateEligibility {
  ok: boolean;
  blockers: string[];
  /** Seats a current-state restore leaves unstarted, waiting for a decision (present only when there are any). */
  awaitingDecision?: string[];
  /** Every seat would wait, so restoring the rig starts none (present only then). */
  noSeatStarts?: true;
}

/**
 * A crash snapshot remains trustworthy only while it names every occupant that
 * durable current state still identifies as active. Boot reconciliation turns
 * rows detached after abrupt substrate loss, so detached rows must participate:
 * a different session id or native resume identity is positive evidence that
 * the snapshot belongs to an older occupant. Ambiguous current state is also
 * not permission to revive a historical occupant; current-state capture
 * preserves the ambiguity and restore refuses it explicitly.
 */
export function assessSnapshotCurrentOccupants(
  db: Database.Database,
  rig: RigWithRelations,
  snapshot: { data: Pick<SnapshotData, "activeOccupantsByNode" | "activeSessionIdByNode"> & Partial<Pick<SnapshotData, "nodes" | "topologyRoster">> & {
    sessions: Array<Pick<Session, "id" | "nodeId" | "resumeType" | "resumeToken"> & { status: string | null }>;
  } },
  preserveStoppedInitial = false,
): { matches: boolean; stoppedNodeIds: Set<string>; keptDownNodeIds: Set<string> } {
  const stoppedNodeIds = new Set<string>();
  const keptDownNodeIds = new Set<string>();
  const mismatch = () => ({ matches: false, stoppedNodeIds: new Set<string>(), keptDownNodeIds: new Set<string>() });
  if (rig.nodes.length === 0) return { matches: true, stoppedNodeIds, keptDownNodeIds };
  const rows = db.prepare(
    `SELECT s.*, s.node_id AS nodeId,
            s.resume_type AS resumeType, s.resume_token AS resumeToken
       FROM sessions s
       JOIN nodes n ON n.id = s.node_id
       WHERE n.rig_id = ? ORDER BY s.created_at DESC, s.id DESC`
  ).all(rig.rig.id) as Array<{
    id: string;
    nodeId: string;
    status: string;
    resumeType: string | null;
    resumeToken: string | null;
    intentionally_stopped?: number;
  }>;

  const recorded = readFreshOccupantRelations(db, rig.rig.id);
  // A clean down exits the fresh occupant without revoking its relation.
  // Keep that row for snapshot comparison, but exclude unrelated exited history.
  const candidates = rows.filter((row) => row.status !== "superseded" && (row.status !== "exited" || recorded[row.nodeId] === row.id));
  for (const node of rig.nodes) {
    const current = resolveActiveOccupantRow(candidates, Object.prototype.hasOwnProperty.call(recorded, node.id) ? recorded : undefined, node.id);
    if (current.kind === "none" && !preserveStoppedInitial) continue;
    if (current.kind === "ambiguous") return mismatch();
    const captured = resolveActiveSnapshotSession(snapshot.data, node.id);
    // A rig-wide stop uses the same session flag as a seat stop. Read the
    // latest exact-session attribution, as cold start already does: missing
    // attribution (including interrupted stops) cannot prove a seat stop.
    const stop = preserveStoppedInitial ? classifyColdStartStop(db, node.id) : undefined;
    const seatStop = stop?.kind === "intentional" && stop.reason !== null
      && !(stop.operator === "rig-teardown" && stop.reason === "rig_down");
    const stoppedHistoryMatches = (session: typeof rows[number]) => {
      const history = snapshot.data.sessions.filter(s => s.nodeId === node.id && s.id === session.id);
      return captured.kind === "none" && snapshot.data.activeOccupantsByNode?.[node.id]?.kind === "absent"
        && session.status === "exited" && session.intentionally_stopped === 1
        && history.length === 1 && history[0]!.status === "exited"
        && (history[0]!.resumeType ?? null) === session.resumeType
        && (history[0]!.resumeToken ?? null) === session.resumeToken;
    };
    if (current.kind === "none") {
      // Only explicit existing-rig up extends the stop rule to the original
      // occupant. The newest session and newest initial tenure own the stop,
      // including after restore. An older row's flag cannot hold its successor.
      const newest = rows.find(row => row.nodeId === node.id);
      const tenure = preserveStoppedInitial && newest
        ? db.prepare("SELECT kind FROM occupant_tenures WHERE node_id=? ORDER BY generation_ordinal DESC LIMIT 1").get(node.id) as { kind: string } | undefined
        : undefined;
      if (tenure?.kind === "initial" && newest && stoppedHistoryMatches(newest)) {
        // Keep the existing decision for an unresumed agent when this is not
        // a proved individual stop (or the whole rig is explicitly restarted).
        if (node.runtime && node.runtime !== "terminal") stoppedNodeIds.add(node.id);
        if (seatStop) keptDownNodeIds.add(node.id);
      }
      continue;
    }
    // An absent occupant is current only with the deliberate stop, the exact
    // exited/native history, and a fresh effect fenced to the current tenure.
    // Missing/ambiguous legacy relations never qualify as recorded absence.
    if (stoppedHistoryMatches(current.session) && recorded[node.id] === current.session.id
      && (db.prepare("SELECT kind FROM occupant_tenures WHERE node_id=? ORDER BY generation_ordinal DESC LIMIT 1").get(node.id) as { kind: string } | undefined)?.kind === "fresh") {
      stoppedNodeIds.add(node.id);
      if (seatStop) keptDownNodeIds.add(node.id);
      continue;
    }
    if (
      captured.kind !== "resolved"
      || captured.session.id !== current.session.id
      || (captured.session.resumeType ?? null) !== current.session.resumeType
      || (captured.session.resumeToken ?? null) !== current.session.resumeToken
    ) {
      return mismatch();
    }
  }
  // Explicit whole-rig recovery must be able to start a wholly stopped rig.
  // This hold only preserves individual stops while other seats are restored;
  // it cannot hold every current seat this restore would try to start. Seats kept
  // down by the existing before-first-start or pool policy aren't candidates.
  if (preserveStoppedInitial && keptDownNodeIds.size > 0) {
    const intended = resolveSnapshotRestoreTopology({
      nodes: snapshot.data.nodes ?? rig.nodes,
      topologyRoster: snapshot.data.topologyRoster,
    }).intendedNodes;
    const { drainedByLogicalId } = readRestorePoolState(db, rig.nodes);
    const roster = new Set(intended.map(node => node.logicalId));
    const startable = rig.nodes.filter(node => roster.has(node.logicalId)
      && !stopBeforeStart(db, node.id) && !drainedByLogicalId.has(node.logicalId));
    if (startable.length > 0 && startable.every(node => keptDownNodeIds.has(node.id))) keptDownNodeIds.clear();
  }
  return { matches: true, stoppedNodeIds, keptDownNodeIds };
}

/** What an explicit relaunch of one seat (`rig launch <rig> <seat>`, automatic snapshot selection) resumes when the
 *  snapshot's choice is no longer the seat's current session: the snapshot stands, the seat's current session is resumed
 *  instead, or the seat stops for a decision. */
export type CurrentSeatSessionFollow =
  | { kind: "snapshot" }
  | { kind: "resume"; session: Session }
  | { kind: "decide"; error: (logicalId: string, freshCommand: string) => string };

/** How the snapshot's own session has moved on since the snapshot saved its resume token. One rule for every automatic
 *  selection (whole-rig restore, a single-seat launch, keep-alive):
 *  - `rotated`: Claude's resume rotated to a new id after the snapshot saved the old one, and the hook recorded the rotation
 *    from exactly the saved id (resume_rotated_from);
 *  - `repaired`: an operator set this session's resume token (`rig seat set-resume-token`, provenance operator) after the
 *    snapshot was taken (its `session.resume_token_set` audit event is newer than the snapshot; whole seconds);
 *  - `unread`: the repair evidence couldn't be read. The caller keeps the snapshot's token and says so;
 *  - `none`: nothing newer; the snapshot's token stands.
 *  `snapshotId` null checks the rotation only. */
export function sameSessionMovedOn(db: Database.Database, current: Session, savedToken: string | null | undefined, snapshotId: string | null):
  { kind: "rotated" | "repaired"; session: Session } | { kind: "none" } | { kind: "unread" } {
  const saved = savedToken?.trim();
  const live = current.resumeToken?.trim();
  if (!saved || !live || live === saved) return { kind: "none" };
  let rotatedFrom: string | null = null;
  try { rotatedFrom = (db.prepare("SELECT resume_rotated_from FROM sessions WHERE id = ?").get(current.id) as { resume_rotated_from: string | null } | undefined)?.resume_rotated_from?.trim() || null; }
  catch { /* a database without the rotation record: no rotation */ }
  if (rotatedFrom === saved) return { kind: "rotated", session: current };
  if (snapshotId === null || current.resumeProvenance !== "operator") return { kind: "none" };
  try {
    const newer = db.prepare(`SELECT 1 FROM events WHERE type = 'session.resume_token_set' AND json_extract(payload, '$.sessionId') = ?
      AND created_at > (SELECT created_at FROM snapshots WHERE id = ?) LIMIT 1`).get(current.id, snapshotId);
    return newer ? { kind: "repaired", session: current } : { kind: "none" };
  } catch { return { kind: "unread" }; }
}

/**
 * The seat's current session, as its recorded replacements leave it: a fresh launch, handover, runtime switch and restore
 * each supersede the rows they replace, a current-generation fresh launch names its successor (`readFreshOccupantRelations`,
 * contradictory effects stay ambiguous), and otherwise the latest registered row is the current occupant generation (each
 * registration mints one tenure). Unlike `deriveRehydrateOccupantsByNode`, which captures who is running, a deliberately
 * stopped or lost row stays current here: an explicit relaunch asks for that seat's own conversation.
 *
 * The snapshot's choice stands when it is that session, names a later one, or the seat has no current session. When the
 * snapshot's choice is an earlier session (its fresh-launch or handover snapshot wasn't taken, or a periodic one copied
 * an older source), the current session is resumed from its own record when that holds an id of the seat's runtime;
 * without one the seat stops for a decision, and the older conversation is never resumed as if it were the current one.
 * When the snapshot names no occupant, the same holds: the current session is resumed when it holds such an id, stopped,
 * lost or exited, and without one the seat stops for a decision. A runtime that resumes nothing keeps the existing path,
 * and so does a seat that never reached a ready start and has no recorded conversation id on any session: it has had no
 * conversation to return to, so an explicit launch starts it as before (after a stop before its first start, or a first
 * start that failed).
 * The same session whose Claude resume rotated away from the id the snapshot saved is resumed at its recorded rotation.
 * `recorded` is the rig's `readFreshOccupantRelations`; a caller following many seats reads it once and passes it.
 */
export function followCurrentSeatSession(
  db: Database.Database,
  rigSessions: readonly Session[],
  rigId: string,
  nodeId: string,
  snapshotSourceId: string | null,
  runtime: string | null | undefined,
  snapshotSourceToken?: string | null,
  recorded: Record<string, string | null> = readFreshOccupantRelations(db, rigId),
): CurrentSeatSessionFollow {
  const rows = rigSessions.filter(row => row.nodeId === nodeId && row.status !== "superseded");
  let current: Session | null;
  if (Object.prototype.hasOwnProperty.call(recorded, nodeId)) {
    const named = recorded[nodeId] ? rows.find(row => row.id === recorded[nodeId]) : undefined;
    if (!named) {
      const candidateIds = rows.map(row => row.id);
      return { kind: "decide", error: (logicalId, freshCommand) => `${activeOccupantAmbiguityError(candidateIds,
        `${logicalId}'s current fresh launch is contradictory or names no live session row`)} No session was started. To deliberately start only this seat fresh, run: ${freshCommand}.` };
    }
    current = named;
  } else {
    current = rows.reduce<Session | null>((latest, row) => !latest || row.id > latest.id ? row : latest, null);
  }
  if (!current) return { kind: "snapshot" };
  if (current.id === snapshotSourceId) {
    return sameSessionMovedOn(db, current, snapshotSourceToken, null).kind === "rotated" ? { kind: "resume", session: current } : { kind: "snapshot" };
  }
  if (snapshotSourceId !== null && current.id < snapshotSourceId) return { kind: "snapshot" };
  const kind = resumeTypeForRuntime(runtime ?? null);
  // A runtime that resumes nothing has no conversation to follow: the existing path decides.
  if (!kind) return { kind: "snapshot" };
  // The seat's current session is followed whenever it holds an id of the seat's runtime: stopped, lost or exited, and
  // whether the snapshot names an earlier occupant or none. Without that id the seat stops for a decision:
  // its current conversation is known but can't be resumed, so neither an older one nor a fresh start replaces it.
  if (current.resumeType === kind && current.resumeToken?.trim()) return { kind: "resume", session: current };
  // A seat that never reached a ready start, and neither its sessions nor the chosen snapshot recorded a conversation id, has had no
  // conversation, so there is none to keep it on: the existing path.
  if (!seatEverStarted(db, nodeId) && !snapshotSourceToken?.trim() && !rigSessions.some(row => row.nodeId === nodeId && row.resumeToken?.trim())) return { kind: "snapshot" };
  const id = current.id;
  const notInstead = snapshotSourceId === null ? "nor is a fresh conversation started in its place" : "the snapshot's older conversation is not resumed in its place";
  // Only a running session can still record its id (its hooks and the process scan both need the process), so a session
  // that isn't running is advised only the fresh start. A write already on its way may still land (it's keyed by the
  // session alone), so the advice doesn't promise it won't, and says what that changes.
  const next = current.status === "running"
    ? (freshCommand: string) => `Launch it again once the id is recorded, or deliberately start only this seat fresh: ${freshCommand}.`
    : (freshCommand: string) => `That session isn't running, so its id isn't expected to be recorded (if one already on its way is, launching again resumes that conversation); to start only this seat, start it fresh deliberately: ${freshCommand}.`;
  return { kind: "decide", error: (logicalId, freshCommand) => `${logicalId}'s current session (${id}) isn't the one this snapshot would resume, and its conversation id isn't recorded. No session was started: ${notInstead}. ${next(freshCommand)}` };
}

export function snapshotMatchesCurrentOccupants(db: Database.Database, rig: RigWithRelations, snapshot: Snapshot): boolean {
  return assessSnapshotCurrentOccupants(db, rig, snapshot).matches;
}

/** A kept-down result supplies its exact action; its fresh alternative requires a new inspection instead of resolving a stale name. */
export function stoppedSnapshotReason(logicalId: string, rigName: string, restoreCommand?: string): string {
  const fresh = restoreCommand ? "For a new conversation, inspect the current seat before choosing a fresh launch."
    : `For a new conversation, run: ${freshSeatLaunchCommand(logicalId, rigName)}.`;
  return `Seat '${logicalId}' was deliberately stopped in the current generation and this snapshot. It remains stopped. To explicitly start this seat, run: ${restoreCommand ?? `rig launch ${rigName} ${logicalId}`}. ${fresh}`;
}

/**
 * Determines whether current persisted DB state is sufficient to synthesize a
 * restore snapshot after volatile runtime state (tmux) disappeared.
 *
 * This is intentionally conservative. It does not claim provider continuity by
 * itself; it only says the existing restore orchestrator has enough persisted
 * input to attempt a normal restore from an on-demand snapshot.
 *
 * Both selection paths that fall back to an auto-rehydrate capture (`rig start`'s
 * POST /api/rigs/:id/up and chooseRestoreSnapshot for `rig up --existing` and
 * daemon start) decide here, and restore-check reports the same answer.
 */
export function assessCurrentStateRehydrateEligibility(
  db: Database.Database,
  rig: RigWithRelations,
  /** #5224: whether a tokenless occupant's own launch named a session file Pi has written, which restore resumes
   *  (pi-written-conversation.ts). It changes only the forecast of who waits, never the eligibility decision. */
  writtenConversation?: (occupant: { id: string; resumeToken: string | null }, runtime: string | null) => boolean,
): CurrentStateRehydrateEligibility {
  const blockers: string[] = [];

  if (rig.nodes.length === 0) {
    blockers.push("rig has no nodes to rehydrate");
  }

  const sessions = db.prepare(
    `SELECT node_id, resume_token
       FROM sessions
       WHERE node_id IN (${rig.nodes.map(() => "?").join(",") || "NULL"})
         AND status NOT IN ('superseded', 'exited')
       ORDER BY id DESC`
  ).all(...rig.nodes.map((node) => node.id)) as Array<{ node_id: string; resume_token: string | null }>;

  if (rig.nodes.length > 0 && sessions.length === 0) {
    blockers.push("rig has no persisted sessions to rehydrate");
  }

  const sessionByNode = new Map<string, Array<{ resume_token: string | null }>>();
  for (const session of sessions) {
    const rows = sessionByNode.get(session.node_id) ?? [];
    rows.push(session);
    sessionByNode.set(session.node_id, rows);
  }

  // A seat with neither saved startup context nor a resume token would start blank, so it blocks, with one exception.
  // Under the default restore policy (resume_if_possible), when its current occupant resolves unambiguously, as the
  // auto-rehydrate capture resolves it, restore starts nothing for it: the capture keeps that row and its null token, and
  // restore stops the seat as awaiting-decision before any launch while the other seats resume from their own current
  // rows. No token comes from an older row, and the occupant match is unchanged. The exception needs another seat that
  // doesn't block. That seat isn't promised to start: an agent seat whose current occupant has no token stops the same
  // way even with startup context. So when the exception applies, every agent seat that will wait is named, and the
  // result says when none starts.
  // A seat a person stopped before its first start doesn't block either: restore keeps it down rather than starting it
  // blank. It doesn't start, so it isn't the other seat the exception needs.
  const seats: Array<{ node: RigWithRelations["nodes"][number]; blocker: string | null; isAgentRuntime: boolean; keptDown?: true }> = [];
  for (const node of rig.nodes) {
    const runtime = node.runtime ?? "";
    const isAgentRuntime = runtime.length > 0 && runtime !== "terminal";
    if (stopBeforeStart(db, node.id)) {
      seats.push({ node, blocker: null, isAgentRuntime, keptDown: true });
      continue;
    }
    const hasStartupContext = !!db.prepare(
      "SELECT 1 FROM node_startup_context WHERE node_id = ? LIMIT 1"
    ).get(node.id);
    const hasResumeToken = (sessionByNode.get(node.id) ?? []).some((session) =>
      typeof session.resume_token === "string" && session.resume_token.length > 0
    );

    // A resume token is enough for a pod-aware seat too: restore resumes it with an empty plan and names the gap.
    const blocker = node.podId && !hasStartupContext && !hasResumeToken
      ? `node ${node.logicalId} is pod-aware but has no persisted startup context or resume token`
      : isAgentRuntime && !hasStartupContext && !hasResumeToken
        ? `node ${node.logicalId} has runtime ${runtime} but no startup context or resume token`
        : null;
    seats.push({ node, blocker, isAgentRuntime });
  }
  // Read once, and only for a rig with a seat that would otherwise block: a rig with none is assessed as before.
  const awaitsDecision = seats.some((seat) => seat.blocker) ? tokenlessResumeOccupants(db, rig) : undefined;
  const eligibleSeats = seats.filter((seat) => !seat.blocker && !seat.keptDown).length;
  const waiting = awaitsDecision && eligibleSeats > 0 ? seats.filter((seat) => seat.blocker && awaitsDecision(seat.node)) : [];
  blockers.push(...seats.filter((seat) => seat.blocker && !waiting.includes(seat)).map((seat) => seat.blocker!));
  const waitingWithContext = awaitsDecision && waiting.length > 0
    ? seats.filter((seat) => !seat.blocker && !seat.keptDown && seat.isAgentRuntime && awaitsDecision(seat.node))
    : [];
  // #5224: the forecast only. A seat whose tokenless Pi occupant restore resumes from the session file Pi wrote for it
  // starts, so it isn't named as waiting; it still counts above as restore's pre-launch rule reads its row.
  const resumesWrittenFile = (node: RigWithRelations["nodes"][number]) => {
    const occupant = awaitsDecision?.(node);
    return !!occupant && !!writtenConversation?.(occupant, node.runtime ?? null);
  };
  const awaitingDecision = [
    ...waiting.filter((seat) => !resumesWrittenFile(seat.node)).map((seat) => `node ${seat.node.logicalId} has no persisted startup context or resume token: restore keeps its current session and leaves it unstarted, waiting for a decision; without startup context it can't be started fresh`),
    ...waitingWithContext.filter((seat) => !resumesWrittenFile(seat.node)).map((seat) => `node ${seat.node.logicalId} has saved startup context but no resume token: restore leaves it unstarted, waiting for a decision`),
  ];
  const ok = blockers.length === 0;

  return {
    ok,
    blockers,
    ...(awaitingDecision.length > 0 ? { awaitingDecision } : {}),
    ...(ok && awaitingDecision.length + seats.filter((seat) => seat.keptDown).length === rig.nodes.length && rig.nodes.length > 0
      ? { noSeatStarts: true as const } : {}),
  };
}

/** A seat's current occupant, resolved exactly as the auto-rehydrate capture resolves it, when it is unambiguous, has
 *  no resume token, and restores under resume_if_possible: restore then stops the seat as awaiting-decision before any
 *  launch (the orchestrator's pre-launch stop, which restore-plan-preview forecasts). Null otherwise. Read once per rig,
 *  and only for a rig with a seat that would otherwise block. */
function tokenlessResumeOccupants(db: Database.Database, rig: RigWithRelations): (node: RigWithRelations["nodes"][number]) => { id: string; resumeToken: string | null } | null {
  const nodeIds = rig.nodes.map((node) => node.id);
  // Every row of the rig's seats, as capture records them: the occupant ladder skips superseded and exited rows
  // itself, and the restore policy reads the seat's whole recorded history.
  const rows = db.prepare(
    `SELECT id, node_id AS nodeId, status, restore_policy AS restorePolicy, resume_token AS resumeToken
       FROM sessions WHERE node_id IN (${nodeIds.map(() => "?").join(",") || "NULL"})`
  ).all(...nodeIds) as Array<{ id: string; nodeId: string; status: string | null; restorePolicy: string | null; resumeToken: string | null }>;
  const occupants = deriveRehydrateOccupantsByNode(rows, nodeIds, readFreshOccupantRelations(db, rig.rig.id));
  return (node) => {
    const state = occupants[node.id];
    const occupant = state?.kind === "resolved" ? rows.find((row) => row.id === state.sessionId) : undefined;
    if (!occupant || occupant.resumeToken) return null;
    const recordedSessions = rows.filter((row) => row.nodeId === node.id);
    return effectiveRestorePolicy({ declaredRestorePolicy: node.restorePolicy, savedRuntime: node.runtime, currentRuntime: node.runtime, recordedSessions }, occupant.restorePolicy)
      === "resume_if_possible" ? occupant : null;
  };
}
