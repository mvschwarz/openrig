import { inspectStartupSelection, type ResolveStartupSelection, type StartupSelectionChange } from "./startup-selection.js";
import type { readRestorePoolState } from "./seat-pool-slots.js";
import { restoreRuntimeCompatibilityError } from "./restore-runtime-compatibility.js";
// OPR.0.3.4.4 — read-only restore plan preview.
//
// `rig up --existing <rig> --plan` advertised "preview without executing" but
// the rig_name path bypassed the plan gate and MUTATED (recreated sessions,
// flipped detached->running, replaced manually-resumed panes). This module is
// the shared read-only preview both restore routes (`/api/up` rig_name and the
// Explorer `/api/rigs/:id/up`) return when plan=true: it computes the INTENDED
// per-seat restore action from snapshot/session data and touches NOTHING — no
// restoreOrchestrator.restore(), no session create/kill/replace/resume, no
// snapshot capture (the auto-rehydrate capture is itself a mutation and is
// only reported as would-happen), no projection writes.

import type Database from "better-sqlite3";
import { resolveActiveSnapshotSession, deriveRehydrateOccupantsByNode, deriveRehydrateSessionIdByNode, activeOccupantAmbiguityError, absentSeatResumeHistory, absentSeatResumeHistoryError, type ActiveOccupantResolution } from "./active-occupant.js";
import type { RigWithRelations, Snapshot } from "./types.js";
import type { RestorePermissionPreview } from "./permission-account.js";
import { readFreshOccupantRelations } from "./fresh-occupant-relation.js";
import { parseSqliteUtcMs } from "./sqlite-time.js";
import { communityLaunchOnlyRestoreReason, effectiveRestorePolicy, isOrdinaryTerminalSeat, type RestoreSeatFacts } from "./restore-policy.js";
import { communityHarnessOf } from "./built-in-runtimes.js";
import { communityHarnessStopsRestore } from "./community-harness-presets.js";
import { sessionCommunityHarnessSelect } from "./session-registry.js";
import { assessSnapshotCurrentOccupants, stoppedSnapshotReason } from "./rehydrate-eligibility.js";
import { readTopologyRoster } from "./snapshot-capture.js";
import { resolveSeatKind, seatProcessOwner } from "./seat-kinds.js";
import { stoppedBeforeStartReason } from "./seat-stop-before-start.js";
import { conversationRecordLine, type PiRestoreForecast } from "./pi-conversation-record.js";

/** OPR.0.4.3.20 FR-6 — a present token whose last verification is older than this
 *  is surfaced as `stale` (age-based staleness — the "stale while running" signal
 *  that needs no probe). DELIVERY DEFAULT; pm confirms the exact value. */
export const RESUME_FRESHNESS_THRESHOLD_MS = 60 * 60 * 1000; // 1 hour

/** OPR.0.4.3.20 FR-6 — per-seat token truth in the restore plan. */
export type ResumeTokenState = "present" | "missing" | "stale" | "unverified";

export interface RestorePlanPreviewNode {
  logicalId: string;
  startupSelection?: StartupSelectionChange & { warnings: string[] };
  /** Consent version, not a guessed native conversation id. */
  occupantSessionId?: string | null;
  hasHistory?: boolean;
  /** The slice-02 vocabulary, as a forecast: what apply mode WOULD do. `leave-attached`: a seat joined with `rig attach` as
   *  an external CLI, which restore leaves as it is (its result is `left_attached`). `kept-down`: a drained pool agent or a
   *  deliberately stopped seat, which restore leaves down without asking (its result's `keptDown`). */
  intendedAction: "resume-original" | "fresh-primed" | "awaiting-decision" | "leave-attached" | "kept-down";
  reason?: string;
  /** Explicit per-seat start for an occupant deliberately left down by existing-rig startup. */
  restoreCommand?: string;
  // OPR.0.4.3.20 FR-6 — per-seat token state + freshness (read-only forecast).
  /** present = verified + fresh; missing = no token; stale = probe failed OR
   *  last-verified past the freshness threshold; unverified = present but never
   *  verified. A stale/unverified token is NEVER a silent restore failure —
   *  the operator sees it here and can re-verify before restore. */
  tokenState: ResumeTokenState;
  /** The token's source: adoption / hook / operator / scrape (null when none). */
  provenance?: string | null;
  /** When the token was last confirmed current (SQLite UTC ts; null = never). */
  lastVerified?: string | null;
  /** True when the seat has no resumable token → restore would require an
   *  explicit `--fresh` (surfaced here; never presented as a silent fresh-prime). */
  freshRequired: boolean;
  /** A runtime prompt the operator should expect at restore (Claude session
   *  picker, Codex auth/update) — a forecast, not an incidental surprise. */
  runtimePrompt?: string;
  /** The permission restore will start this seat with, and where it comes from, when the caller can read it (planned,
   *  not observed). Absent for a seat restore leaves attached. */
  permission?: RestorePermissionPreview;
}

export interface RestorePlanPreview {
  status: "plan";
  mode: "restore";
  rigId: string;
  rigName: string;
  /** The snapshot apply mode would restore from (null when it would capture
   *  a current-state auto-rehydrate snapshot instead). */
  snapshot: { id: string; kind: string; createdAt: string } | null;
  /** True when apply mode would first CAPTURE an auto-rehydrate snapshot —
   *  reported, not performed (plan mode performs zero writes). */
  wouldCaptureCurrentState: boolean;
  nodes: RestorePlanPreviewNode[];
  /** The same ordinary-seat fallback warnings as apply, if a pool read fails. */
  warnings?: string[];
  /** Always false — the contract this preview exists to keep. */
  mutated: false;
}

export interface PreviewSessionRow {
  /** Current stop proved against this snapshot; never persisted as new history. */
  stoppedCurrent?: "kept-down" | "awaiting-decision";
  nodeId: string;
  restorePolicy: string | null;
  resumeType: string | null;
  resumeToken: string | null;
  /** The community harness the session was launched for, if any (its preset is launch-only at restore). */
  communityHarness?: string | null;
  // OPR.0.4.3.20 FR-6 — provenance + verification freshness (nullable/degrading
  // for pre-45 rows and old snapshots → rendered as unverified, never a crash).
  resumeProvenance?: string | null;
  resumeLastVerified?: string | null;
  resumeLastProbeStatus?: string | null;
  /** Row id (ULID). Selection is by the shared ACTIVE-OCCUPANT resolution
   *  (active-occupant.ts) — the same truth the restore execution consumes —
   *  never by newest-id inference. */
  id: string;
  /** Session status — the occupant ladder's legacy/uniquely-running input and
   *  the live would-capture derivation's input. */
  status: string | null;
}

/** OPR.0.4.3.20 FR-6 — compute a seat's token state (read-only). A present token
 *  whose probe failed (`not_resumable`/`inconclusive`) OR whose last-verified age
 *  is past the freshness threshold is `stale` — surfaced, never silently nulled. */
export function tokenStateFor(
  latest: PreviewSessionRow | null,
  nowMs: number,
): { tokenState: ResumeTokenState; provenance: string | null; lastVerified: string | null } {
  if (!latest || typeof latest.resumeToken !== "string" || !latest.resumeToken) {
    return { tokenState: "missing", provenance: null, lastVerified: null };
  }
  const provenance = typeof latest.resumeProvenance === "string" ? latest.resumeProvenance : null;
  const lastVerified = typeof latest.resumeLastVerified === "string" ? latest.resumeLastVerified : null;
  const probe = typeof latest.resumeLastProbeStatus === "string" ? latest.resumeLastProbeStatus : null;
  if ((latest.resumeLastVerified != null && lastVerified === null)
    || (latest.resumeLastProbeStatus != null && probe === null)) {
    return { tokenState: "unverified", provenance, lastVerified: null };
  }
  if (probe === "not_resumable" || probe === "inconclusive") {
    return { tokenState: "stale", provenance, lastVerified };
  }
  if (!probe && !lastVerified) {
    return { tokenState: "unverified", provenance, lastVerified };
  }
  if (lastVerified) {
    // NaN (unparseable) skips the age check: an unreadable stamp is never stale-by-age.
    const verifiedMs = parseSqliteUtcMs(lastVerified);
    if (!Number.isNaN(verifiedMs) && nowMs - verifiedMs > RESUME_FRESHNESS_THRESHOLD_MS) {
      return { tokenState: "stale", provenance, lastVerified };
    }
  }
  return { tokenState: "present", provenance, lastVerified };
}

/** OPR.0.4.3.20 FR-6 — forecast the runtime prompt a resume WOULD hit, so it is
 *  an expected operator step, not a terminal surprise. Only meaningful when the
 *  seat would attempt a resume (has a token). */
function runtimePromptFor(runtime: string | null, tokenState: ResumeTokenState): string | undefined {
  if (tokenState === "missing") return undefined;
  // Claude is resumed by its conversation's id, so no session list is forecast. If Claude still shows its resume chooser,
  // the resume check reports the seat as needing a person (native-resume-probe.ts).
  if (runtime === "codex") return "expect a Codex auth/update check before resume";
  return undefined;
}

/** Why restore leaves a seat joined with `rig attach` as an external CLI as it is: said by its result and by this forecast. */
export function leftAttachedReason(name: string): string {
  return `${name} is joined with rig attach as an external CLI, so restore leaves it attached: nothing is launched in its place, and OpenRig `
    + `can't see whether that app is still running. To run this seat under OpenRig instead, release it with: rig unclaim ${name}, then launch it.`;
}

/** Forecast one seat's restore action — mirrors the orchestrator's pre-launch
 *  classification (OPR.0.3.4.2) without touching anything. A fresh-listed
 *  seat (operation B, `--fresh <seat>`) forecasts `fresh-primed` BEFORE any
 *  resume-token logic, exactly as apply mode deliberately skips the resume. */
function intendedActionFor(
  occupant: PreviewSessionRow | null,
  ambiguity: Extract<ActiveOccupantResolution<PreviewSessionRow>, { kind: "ambiguous" }> | null,
  freshRequested: boolean,
  seat: RestoreSeatFacts,
  absentHistory: { logicalId: string; rigName: string; row: PreviewSessionRow | null; stoppedCurrent: boolean },
  writtenConversation?: (occupant: PreviewSessionRow, runtime: string | null) => PiRestoreForecast,
): { intendedAction: RestorePlanPreviewNode["intendedAction"]; reason?: string } {
  // OPR.0.5.7.1 — a broken authoritative relation beats --fresh, exactly as
  // execution fails loudly before its fresh check: --fresh cannot override
  // A1 ambiguity.
  if (ambiguity) {
    return {
      intendedAction: "awaiting-decision",
      reason: activeOccupantAmbiguityError(ambiguity.candidateIds, ambiguity.detail),
    };
  }
  if (freshRequested) {
    return {
      intendedAction: "fresh-primed",
      reason: "listed in --fresh — apply would deliberately skip the resume (operation B)",
    };
  }
  if (!occupant && absentHistory.stoppedCurrent) {
    return { intendedAction: "awaiting-decision", reason: stoppedSnapshotReason(absentHistory.logicalId, absentHistory.rigName) };
  }
  const policy = effectiveRestorePolicy(seat, occupant?.restorePolicy);
  // No occupant, but resumable history: apply stops for the same decision.
  if (!occupant && absentHistory.row && (seat.declaredRestorePolicy ?? "resume_if_possible") === "resume_if_possible") {
    return {
      intendedAction: "awaiting-decision",
      reason: absentSeatResumeHistoryError(absentHistory.logicalId, absentHistory.row.resumeType, absentHistory.rigName),
    };
  }
  // As apply: a launch-only community harness (its preset declares no resume) forecasts a decision, not a resume.
  // The snapshot's saved runtime, as apply reads it.
  const savedRuntime = seat.savedRuntime ?? seat.currentRuntime;
  if (policy === "resume_if_possible" && occupant && communityHarnessOf(occupant.communityHarness, savedRuntime)
    && communityHarnessStopsRestore(savedRuntime, occupant.resumeType, occupant.resumeToken)) {
    return { intendedAction: "awaiting-decision", reason: communityLaunchOnlyRestoreReason(savedRuntime, absentHistory.logicalId, absentHistory.rigName) };
  }
  const sourceRecorded = !!occupant?.resumeType && occupant.resumeType !== "none";
  if (policy === "resume_if_possible" && sourceRecorded && occupant?.resumeToken) {
    return { intendedAction: "resume-original" };
  }
  // #5224, as apply: a built-in Pi occupant whose own launch named a session file Pi has written resumes it, though no
  // token was stored for it (pi-written-conversation.ts).
  const piForecast = policy === "resume_if_possible" && occupant && !occupant.resumeToken
    ? writtenConversation?.(occupant, seat.currentRuntime ?? null) : undefined;
  if (piForecast?.written) {
    return { intendedAction: "resume-original", reason: "No resume token was recorded, but the session file Pi wrote for this occupant is on disk, so restore resumes it." };
  }
  if (policy === "resume_if_possible" && occupant && (!sourceRecorded || !occupant.resumeToken)) {
    return {
      intendedAction: "awaiting-decision",
      reason: "Prior occupant has no usable native resume identity. No session will be started without a fresh-start decision."
        // #5224: states the record beside today's reason; restore's own stop is unchanged.
        + (piForecast?.record ? ` ${conversationRecordLine(piForecast.record)}` : ""),
    };
  }
  return { intendedAction: "fresh-primed" };
}

/** Classify one explicitly named captured history with the same pre-launch
 * policy decision as the startup preview. This never changes occupancy. The
 * caller must first verify the current snapshot and its authoritative active
 * occupant relation, then supply the candidate from that snapshot. */
export function classifyCapturedHistory(
  candidate: PreviewSessionRow,
  seat: RestoreSeatFacts,
  options: { attached: boolean; adapterCanResume: boolean; nowMs?: number },
): { eligible: boolean; tokenState: ResumeTokenState } {
  const tokenState = tokenStateFor(candidate, options.nowMs ?? Date.now()).tokenState;
  if (options.attached || !options.adapterCanResume || !candidate.resumeToken?.trim()) return { eligible: false, tokenState };
  const action = intendedActionFor(candidate, null, false, seat, { logicalId: "", rigName: "", row: null, stoppedCurrent: false });
  return { eligible: action.intendedAction === "resume-original", tokenState };
}

/** Gather the session rows the preview forecasts from — the snapshot's
 *  captured sessions when one exists, otherwise the live rows an
 *  auto-rehydrate capture WOULD snapshot (read-only SELECT; the capture
 *  itself is a mutation and is never performed here). */
export function collectPreviewSessionRows(
  db: Database.Database,
  rig: RigWithRelations,
  snapshot: Snapshot | null,
  preserveStoppedInitial = false,
): PreviewSessionRow[] {
  if (snapshot) {
    const { stoppedNodeIds, keptDownNodeIds } = assessSnapshotCurrentOccupants(db, rig, snapshot, preserveStoppedInitial);
    return capturedPreviewSessionRows(snapshot).map((s) => ({ ...s,
      ...(keptDownNodeIds.has(s.nodeId) ? { stoppedCurrent: "kept-down" as const }
        : stoppedNodeIds.has(s.nodeId) ? { stoppedCurrent: "awaiting-decision" as const } : {}) }));
  }
  const nodeIds = rig.nodes.map((n) => n.id);
  if (nodeIds.length === 0) return [];
  const placeholders = nodeIds.map(() => "?").join(",");
  const rows = db.prepare(
    `SELECT s.id, s.node_id, s.restore_policy, s.resume_type, s.resume_token, s.resume_provenance, s.resume_last_verified, s.resume_last_probe_status, s.status, ${sessionCommunityHarnessSelect(db)} AS community_harness FROM sessions s WHERE s.node_id IN (${placeholders})`
  ).all(...nodeIds) as Array<{ id: string; node_id: string; restore_policy: string | null; resume_type: string | null; resume_token: string | null; resume_provenance: string | null; resume_last_verified: string | null; resume_last_probe_status: string | null; status: string | null; community_harness: string | null }>;
  const sessions = rows.map((r) => ({
    nodeId: r.node_id,
    restorePolicy: r.restore_policy,
    resumeType: r.resume_type,
    resumeToken: r.resume_token,
    communityHarness: r.community_harness,
    resumeProvenance: r.resume_provenance,
    resumeLastVerified: r.resume_last_verified,
    resumeLastProbeStatus: r.resume_last_probe_status,
    id: r.id,
    status: r.status,
  }));
  // Forecast the exact occupancy auto-rehydrate capture would write, without
  // persisting a snapshot or changing any session/tenure state.
  const recorded = readFreshOccupantRelations(db, rig.rig.id);
  const materializedRoster = preserveStoppedInitial ? readTopologyRoster(db, rig.rig.id) : null;
  const data = {
    sessions,
    activeSessionIdByNode: deriveRehydrateSessionIdByNode(sessions, nodeIds, recorded),
    activeOccupantsByNode: deriveRehydrateOccupantsByNode(sessions, nodeIds, recorded),
    ...(materializedRoster !== null ? {
      topologyRoster: {
        version: 1 as const,
        source: "materialized_topology" as const,
        intendedNodeIds: materializedRoster,
      },
    } : {}),
  };
  const { stoppedNodeIds, keptDownNodeIds } = assessSnapshotCurrentOccupants(db, rig, { data }, preserveStoppedInitial);
  return sessions.map(session => ({ ...session,
    ...(keptDownNodeIds.has(session.nodeId) ? { stoppedCurrent: "kept-down" as const }
      : stoppedNodeIds.has(session.nodeId) ? { stoppedCurrent: "awaiting-decision" as const } : {}) }));
}

/** Normalize saved rows once for both startup preview and history selection. */
export function capturedPreviewSessionRows(snapshot: Snapshot): PreviewSessionRow[] {
  return (snapshot.data.sessions ?? []).map((s) => ({
      nodeId: s.nodeId,
      restorePolicy: s.restorePolicy ?? null,
      resumeType: s.resumeType ?? null,
      resumeToken: s.resumeToken ?? null,
      communityHarness: s.communityHarness ?? null,
      // OPR.0.4.3.20 FR-6 — degrade to null for snapshots serialized pre-45.
      resumeProvenance: s.resumeProvenance ?? null,
      resumeLastVerified: s.resumeLastVerified ?? null,
      resumeLastProbeStatus: s.resumeLastProbeStatus ?? null,
      id: s.id,
      status: s.status ?? null,
  }));
}

/**
 * Forecast per-seat restore actions from current inventory and saved occupancy.
 * Report token state and guidance without launching or changing any sessions.
 */
/** One seat's facts for a restore permission plan, from the snapshot restore reads: whether restore takes its pod-aware
 *  path (the saved node's pod) and finds saved startup context (keyed by the saved node, as restore keys it), and the
 *  runtime that context names. Undefined when there's no saved node to read them from. */
export interface RestorePermissionSeat {
  nodeId: string;
  logicalId: string;
  seat: string;
  runtime: string | null;
  podAware?: boolean;
  startupContext?: boolean;
  /** Restore's own runtime check (restoreRuntimeCompatibilityError): set, restore stops for a decision before launch. */
  runtimeError?: string;
}

export function restorePermissionSeat(rigName: string, node: { id: string; logicalId: string; runtime: string | null; binding?: { tmuxSession: string | null } | null },
  snapshot: Snapshot | null, savedNodeId: string): RestorePermissionSeat {
  const saved = snapshot?.data.nodes?.find((entry) => entry.logicalId === node.logicalId);
  const startup = saved ? snapshot?.data.nodeStartupContext?.[savedNodeId] : undefined;
  const runtimeError = restoreRuntimeCompatibilityError(node.runtime, startup?.runtime);
  return {
    nodeId: node.id,
    logicalId: node.logicalId,
    seat: node.binding?.tmuxSession ?? `${node.logicalId.replace(".", "-")}@${rigName}`,
    runtime: startup?.runtime ?? node.runtime,
    ...(saved ? { podAware: !!saved.podId, startupContext: !!startup } : {}),
    ...(runtimeError ? { runtimeError } : {}),
  };
}

export function buildRestorePlanPreview(
  rig: RigWithRelations,
  snapshot: Snapshot | null,
  sessionRows: PreviewSessionRow[],
  freshLogicalIds?: string[],
  nowMs: number = Date.now(),
  recorded: Record<string, string | null> = {},
  selectedHistory?: { nodeId: string; historySessionId: string },
  /** Plans a seat's restore permission (planRestorePermission); omitted, the preview carries none. */
  permissionOf?: (seat: RestorePermissionSeat) => RestorePermissionPreview,
  /** Whole-rig pool observation; omitted for explicit single-seat history launches. */
  poolState?: ReturnType<typeof readRestorePoolState>,
  /** Seats stopped before their first start (seatsStoppedBeforeStart): restore leaves them down unless named in --fresh. */
  stoppedBeforeStart?: ReadonlySet<string>,
  /** #5224: whether a tokenless occupant's own launch named a session file Pi has written, which restore resumes. */
  writtenConversation?: (occupant: PreviewSessionRow, runtime: string | null) => PiRestoreForecast,
): RestorePlanPreview {
  // OPR.0.5.7.1 — the relation the resolution consumes: the snapshot's own
  // when previewing a snapshot; for the live no-snapshot case, the SAME
  // would-capture derivation SnapshotCapture uses (shared helper — the
  // sibling paths cannot drift).
  const nodeIds = rig.nodes.map(node => node.id);
  const occupancy = snapshot?.data ?? {
    sessions: sessionRows,
    activeSessionIdByNode: deriveRehydrateSessionIdByNode(sessionRows, nodeIds, recorded),
    activeOccupantsByNode: deriveRehydrateOccupantsByNode(sessionRows, nodeIds, recorded),
  };
  const nodes: RestorePlanPreviewNode[] = rig.nodes.map((node) => {
    const freshRequested = freshLogicalIds?.includes(node.logicalId) ?? false;
    const savedNodeId = snapshot?.data.nodes?.find(saved => saved.logicalId === node.logicalId)?.id ?? node.id;
    const resolution = selectedHistory?.nodeId === node.id
      ? (() => {
          const selected = sessionRows.find(row => row.nodeId === node.id && row.id === selectedHistory.historySessionId);
          return selected ? { kind: "resolved" as const, session: selected } : { kind: "none" as const };
        })()
      : resolveActiveSnapshotSession<PreviewSessionRow>(occupancy, savedNodeId);
    const runtimeError = resolution.kind !== "ambiguous"
      ? restoreRuntimeCompatibilityError(node.runtime, snapshot?.data.nodeStartupContext?.[savedNodeId]?.runtime)
      : null;
    // The runtimes and recorded sessions restore reads the seat's policy through: the snapshot's own node, else the live one.
    const seat: RestoreSeatFacts = {
      declaredRestorePolicy: node.restorePolicy ?? snapshot?.data.nodes?.find(saved => saved.logicalId === node.logicalId)?.restorePolicy,
      savedRuntime: snapshot?.data.nodes?.find(saved => saved.logicalId === node.logicalId)?.runtime ?? node.runtime,
      currentRuntime: node.runtime,
      recordedSessions: sessionRows.filter((row) => row.nodeId === savedNodeId),
    };
    const stoppedCurrent = selectedHistory?.nodeId !== node.id && sessionRows.some(row => row.nodeId === savedNodeId && row.stoppedCurrent);
    // Restore checks the live binding before anything else (restoreNodeWithCompensation), and so does its forecast.
    const attached = seatProcessOwner(resolveSeatKind(node.binding?.attachmentType)) === "external";
    // A drained pool agent is the pool's to bring back; a seat a person stopped before its first start waits
    // for them. Restore keeps both down without asking, so both are kept-down here, not a decision (#3395).
    // Pool wording comes first if a seat is both.
    const poolKeptDown = poolState?.drainedByLogicalId.has(node.logicalId) ?? false;
    const stoppedAfterStart = selectedHistory?.nodeId !== node.id
      && sessionRows.some(row => row.nodeId === savedNodeId && row.stoppedCurrent === "kept-down");
    const stoppedKeptDown = !poolKeptDown && !attached && !freshRequested && (!!stoppedBeforeStart?.has(node.id) || stoppedAfterStart);
    const keptDown = poolKeptDown || stoppedKeptDown;
    const restoreCommand = stoppedAfterStart && stoppedKeptDown ? `rig launch ${rig.rig.id} ${node.id}` : undefined;
    const { intendedAction, reason } = poolKeptDown
      ? { intendedAction: "kept-down" as const, reason: "drained pool agent, not started" }
      : attached
      ? { intendedAction: "leave-attached" as const, reason: leftAttachedReason(node.binding?.externalSessionName ?? node.logicalId) }
      : stoppedKeptDown
      ? { intendedAction: "kept-down" as const, reason: stoppedAfterStart
        ? stoppedSnapshotReason(node.logicalId, rig.rig.name, restoreCommand) : stoppedBeforeStartReason(node.logicalId, rig.rig.name) }
      : runtimeError
      ? { intendedAction: "awaiting-decision" as const, reason: runtimeError }
      : intendedActionFor(resolution.kind === "resolved" ? resolution.session : null,
        resolution.kind === "ambiguous" ? resolution : null, freshRequested, seat,
        { logicalId: node.logicalId, rigName: rig.rig.name, row: snapshot?.data.periodicResumeSourcesByNode?.[savedNodeId] ?? absentSeatResumeHistory(sessionRows, savedNodeId, seat.declaredRestorePolicy), stoppedCurrent },
        writtenConversation);
    // OPR.0.4.3.20 FR-6 — per-seat token state (read-only), derived from the
    // RESOLVED occupant only — never from a historical row.
    const occupant = resolution.kind === "resolved" ? resolution.session : null;
    const { tokenState, provenance, lastVerified } = tokenStateFor(occupant, nowMs);
    const runtimePrompt = attached || keptDown ? undefined : runtimePromptFor(node.runtime, tokenState);
    return {
      logicalId: node.logicalId,
      occupantSessionId: occupant?.id ?? null,
      hasHistory: sessionRows.some((row) => row.nodeId === savedNodeId),
      intendedAction,
      ...(reason ? { reason } : {}),
      ...(restoreCommand ? { restoreCommand } : {}),
      tokenState,
      ...(provenance ? { provenance } : {}),
      ...(lastVerified ? { lastVerified } : {}),
      // no resumable token → restore needs an explicit --fresh (never
      // silent); runtime mismatches and broken relations cannot be resolved
      // by a fresh request, so --fresh must not be suggested as their remedy.
      // A terminal has no token to find and relaunches fresh on its own.
      // A tokenless Pi occupant whose written session file restore resumes (#5224) needs no --fresh either.
      freshRequired: keptDown || attached || stoppedCurrent || runtimeError || resolution.kind === "ambiguous" || intendedAction === "resume-original" ? false : tokenState === "missing" && !isOrdinaryTerminalSeat(seat)
        && effectiveRestorePolicy(seat, occupant?.restorePolicy) === "resume_if_possible",
      ...(runtimePrompt ? { runtimePrompt } : {}),
      ...(permissionOf && !attached && !keptDown ? { permission: permissionOf(restorePermissionSeat(rig.rig.name, node, snapshot, savedNodeId)) } : {}),
    };
  });
  return {
    status: "plan",
    mode: "restore",
    rigId: rig.rig.id,
    rigName: rig.rig.name,
    snapshot: snapshot ? { id: snapshot.id, kind: snapshot.kind, createdAt: snapshot.createdAt } : null,
    wouldCaptureCurrentState: snapshot === null,
    nodes,
    ...(poolState?.warnings.length ? { warnings: poolState.warnings } : {}),
    mutated: false,
  };
}

/** Enrich an explicit-fresh preview without changing recipes, projections or startup context. */
export async function withFreshStartupSelection(preview: RestorePlanPreview, rig: RigWithRelations, snapshot: Snapshot | null,
  resolve: ResolveStartupSelection, db: Pick<Database.Database, "prepare">, freshLogicalIds: readonly string[]): Promise<RestorePlanPreview> {
  for (const planned of preview.nodes) {
    if (planned.intendedAction !== "fresh-primed" || !freshLogicalIds.includes(planned.logicalId)) continue;
    const node = rig.nodes.find(node => node.logicalId === planned.logicalId)!;
    const savedId = snapshot?.data.nodes?.find(saved => saved.logicalId === node.logicalId)?.id ?? node.id;
    let saved = snapshot?.data.nodeStartupContext?.[savedId];
    if (!saved) {
      const row = db.prepare("SELECT resolved_files_json,projection_entries_json FROM node_startup_context WHERE node_id=?").get(node.id) as
        { resolved_files_json: string; projection_entries_json: string } | undefined;
      if (row) try {
        const files = JSON.parse(row.resolved_files_json), entries = JSON.parse(row.projection_entries_json);
        if (Array.isArray(files) && Array.isArray(entries)) saved = { resolvedStartupFiles: files, projectionEntries: entries } as import("./types.js").NodeStartupSnapshot;
      } catch { /* existing diagnosis owns malformed saved context */ }
    }
    if (!saved) continue;
    planned.startupSelection = await inspectStartupSelection(resolve, rig.rig.id, node.id, saved.resolvedStartupFiles,
      saved.projectionEntries as import("./projection-planner.js").ProjectionEntry[]);
  }
  return preview;
}
