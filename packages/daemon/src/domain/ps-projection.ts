import type Database from "better-sqlite3";
import { heldUsageLimitOf } from "./held-usage-limit.js";
import type { NodeInventoryEntry, NodeLifecycleState, RigLifecycleState } from "./types.js";
import { identityVerdictConfirmsExecutorStopped, identityVerdictNotAnswering } from "./types.js";
import {
  countAssignedWorkForEntry,
  isUnlaunchedHeldWithoutWork,
  seatNeedsAttention,
  arbitratedNeedsInputSignal,
  hookOrPaneActivity,
  providerFailureActivity,
  servedUnderUsageLimit,
  retainedProviderFailure,
  getNodeInventoryForAllRigs,
  getNodeInventoryForRigs,
  readAssignedWorkBySession,
  type AssignedWorkCounts,
} from "./node-inventory.js";
import { archiveWhereClause, type RigArchiveFilter } from "./rig-repository.js";
import { runningNonArchivedRigIds } from "./periodic-snapshot-scheduler.js";
import { withEachAddressResolvedOnce } from "./session-registry.js";
import type { SeatActivityService } from "./seat-activity-service.js";
import type { SeatStructuralActivityService } from "./seat-structural-activity-service.js";
import type { AgentActivityStore } from "./agent-activity-store.js";

export interface PsEntry {
  rigId: string;
  name: string;
  /**
   * Alias of `name`. Always populated and always equal to `name`.
   *
   * Background: per-node `NodeInventoryEntry` exposes the rig's name as
   * `rigName` while rig-summary `PsEntry` historically used `name`. Agent
   * code that projects `.rigName` from rig-summary JSON saw silent
   * `null`/`undefined`. This alias closes that inconsistency without
   * breaking existing consumers reading `.name`.
   */
  rigName: string;
  /** The rig spec's top-level `label:`, a readable team name, stored when the rig was created. Null when the spec has
   *  none. `name` stays the rig's address. */
  label: string | null;
  nodeCount: number;
  runningCount: number;
  /**
   * Slice 15 — count of nodes whose `terminal-active` primitive
   * reports `isActiveWithinWindow === true`. PARALLEL to `runningCount`
   * (which stays `process-alive` semantics). Sourced exclusively from
   * the SeatActivityService; never from queue/assignment state.
   */
  activeCount: number;
  /**
   * #99 — of the running seats, how many the activity oracle holds at their usage limit (heldUsageLimitOf). A held seat
   * whose pane redraws still counts in `activeCount`, which measures terminal output; this count says how many seats are
   * stopped at a limit rather than working, so a reader never takes that output for work.
   */
  usageLimitCount: number;
  /** #99 — of the seats counted in `activeCount`, how many are held at their usage limit. */
  activeAtUsageLimitCount: number;
  /**
   * Slice 15 — count of nodes whose `has-work-to-do` primitive reports
   * `hasAssignedWork === true`. Derived from active queue items
   * with `destination_session` matching either of the node's canonical
   * coordinates. Independent from `activeCount` (non-inference contract).
   */
  hasWorkCount: number;
  /** `not_answering`: a seat's tmux server doesn't answer (its lifecycle reads `not_answering`); it outranks the others. */
  status: "running" | "partial" | "stopped" | "not_answering";
  /** Folded from members not explicitly stopped or in standby. An empty fold derives `stopped`. */
  lifecycleState: RigLifecycleState;
  uptime: string | null;
  latestSnapshot: string | null;
  /** OPR.0.3.3.19 - ISO timestamp when the rig was archived, or null if active. */
  archivedAt: string | null;
  /** OPR.0.3.3.19 - convenience flag; true iff `archivedAt !== null`. */
  isArchived: boolean;
  /** OPR.0.3.4.9 — periodic snapshot floor: whether the scheduler is active and snapshots this rig (running, not
   *  archived). */
  periodicSnapshotActive: boolean;
  /** OPR.0.3.4.9 — periodic snapshot interval in seconds (0 if inactive). */
  periodicSnapshotIntervalSeconds: number;
  /** OPR.0.3.4.9 — count of auto-periodic snapshots for this rig. */
  autoPeriodicSnapshotCount: number;
  /**
   * OPR.0.4.4.21 — count of seats needing attention (additive field; the
   * consolidated default's ATTENTION flag and the host rollup's "K need
   * attention" both read it). A seat counts ONCE when ANY signal in
   * `seatNeedsAttention` fires. Folded inside the same per-rig inventory
   * pass as `lifecycleState` — no extra probes.
   */
  attentionCount: number;
  /** With `seats: true` only: the rig's seat session names, from the same inventory pass (no extra reads). */
  seats?: string[];
}

export { seatNeedsAttention, arbitratedNeedsInputSignal } from "./node-inventory.js";

/**
 * Folds per-node lifecycle states into a rig-level lifecycle state.
 *
 *   attention_required > running > recoverable > stopped, with `degraded` for mixes.
 *
 * Rules (post-L2):
 *   - any node attention_required          → attention_required (priority over below).
 *   - all nodes running                    → running.
 *   - all nodes non-running, any recoverable → recoverable.
 *   - all nodes non-running, none recoverable → stopped.
 *   - mixed running + non-running          → degraded.
 *   - empty rig (no nodes)                 → stopped.
 *   - a seat attached from an outside program (`unknown`: rig attach, an external CLI) counts with the running ones, as
 *     it did while its record read running: OpenRig has nothing to start there and it hasn't been released, so attaching
 *     one never makes a team read degraded or stopped. Its own row says its liveness is unknown.
 *
 * `recoverable` at rig level depends on per-node recoverability, which already accounts
 * for whether the rig's latest usable snapshot has a resume token for that node.
 */
export function deriveRigLifecycleState(nodeStates: NodeLifecycleState[]): RigLifecycleState {
  if (nodeStates.length === 0) return "stopped";
  if (nodeStates.some((s) => s === "attention_required")) return "attention_required";
  // A seat whose tmux server doesn't answer is neither running nor stopped: the rig says so before running, degraded or stopped.
  if (nodeStates.some((s) => s === "not_answering")) return "not_answering";

  const runningCount = nodeStates.filter((s) => s === "running" || s === "unknown").length;
  const totalCount = nodeStates.length;

  if (runningCount === totalCount) return "running";
  if (runningCount === 0) {
    const anyRecoverable = nodeStates.some((s) => s === "recoverable");
    return anyRecoverable ? "recoverable" : "stopped";
  }
  return "degraded";
}

/** Shared display rollup for ps and the rig summaries consumed by the TUI.
 * Explicitly stopped and standby seats remain visible in node diagnostics and totals. */
export function deriveRigLifecycleFromInventory(
  inventory: readonly NodeInventoryEntry[],
  assignedWorkCount: (entry: NodeInventoryEntry) => number,
): RigLifecycleState {
  return deriveRigLifecycleState(
    inventory.filter((entry) => {
      if (entry.intentionallyStopped || entry.standbyStopped) return false;
      const work = assignedWorkCount(entry);
      return !(isUnlaunchedHeldWithoutWork(entry, work) && !seatNeedsAttention(entry, null, null, work));
    }).map((entry) => entry.lifecycleState),
  );
}

/**
 * Slice-05 item-5 (D5) — the SINGLE effective-running predicate for the ps
 * running rollup. `sessions.status='running'` alone is verdict-blind: a seat
 * whose tmux session was torn down out-of-band keeps `status='running'` in the
 * DB, so the raw SQL count fabricates a dead seat as running. The
 * SeatIdentityReconciler (and, since Slice-05, the live SessionTransport on a
 * `session_missing` send/capture) records an APPLICABLE `session_missing`
 * verdict for exactly that case; node-inventory already surfaces it here,
 * applicability-gated (a stale verdict is null → fail-open).
 *
 * Only positive `session_missing` or `pane_exited` evidence excludes an executor, and restore's own marker for a pane
 * it left as a bare shell (startup `attention_required` with the current session's `harness_not_started` failure).
 * A seat whose tmux server doesn't answer (lifecycle `not_answering`, or its verdict's reason where attention outranks
 * that lifecycle) isn't counted running either, and the rig's status says `not_answering` rather than inventing `stopped`.
 * `pane_pid_gone` / `mismatch` / `tmux_unavailable` and an absent or
 * inapplicable (null) verdict all stay running: an ambiguous or non-fatal
 * identity signal must never fabricate `stopped` (it down-ranks lifecycle to
 * attention, a separate axis). runningCount, status, and activeCount all flow
 * through this one predicate so the three never contradict each other. This
 * reads the verdict; it NEVER mutates `sessions.status`.
 */
export function isEffectivelyRunning(node: NodeInventoryEntry): boolean {
  // A seat attached from an outside program (rig attach) counts as it did while its record read running: OpenRig can't
  // see its process, and it hasn't been released, so attaching one never makes a team read partial.
  if (node.sessionStatus === "attached") return true;
  if (node.sessionStatus !== "running") return false;
  // Positive evidence that no harness started: restore left the pane as a bare shell (its own marker). Other attention
  // keeps the existing running count; that count alone doesn't establish a useful harness when runtime evidence is unknown.
  if (node.startupStatus === "attention_required" && node.latestErrorStage === "harness_not_started") return false;
  if (identityVerdictConfirmsExecutorStopped(node.identityVerdict)) return false;
  // Its tmux server doesn't answer: recorded running, not stopped, but not running as far as anyone can reach it.
  if (terminalNotAnswering(node)) return false;
  return true;
}

/** A recorded-running seat whose tmux server doesn't answer. Its lifecycle reads `not_answering` unless attention
 *  outranks it there (a startup prompt, say), so the verdict's reason is read too. */
function terminalNotAnswering(node: NodeInventoryEntry): boolean {
  return node.lifecycleState === "not_answering"
    || (node.sessionStatus === "running" && identityVerdictNotAnswering(node.identityVerdict));
}

/**
 * Projects rig/run summary for `rig ps`.
 * Aggregates across all rigs: node counts, running counts, status, uptime, snapshot age.
 */
export class PsProjectionService {
  readonly db: Database.Database;
  private readonly seatActivity: SeatActivityService | null;
  /** OPR.0.4.4.21 — synchronous hook-activity lookup for the attention
   *  predicate's `needs_input` signal. Optional: absent → the signal
   *  contributes false (honest degrade), never a guess. */
  private readonly agentActivity: AgentActivityStore | null;
  /** The cached pane reading, so the count sees a prompt only the pane shows, as the seat row does. */
  private readonly structuralActivity: Pick<SeatStructuralActivityService, "getStructuralActivity"> | null;
  private periodicSnapshotActive = false;
  private periodicSnapshotIntervalSeconds = 0;

  constructor(deps: {
    db: Database.Database; seatActivity?: SeatActivityService; agentActivity?: AgentActivityStore;
    structuralActivity?: Pick<SeatStructuralActivityService, "getStructuralActivity">;
  }) {
    this.db = deps.db;
    this.seatActivity = deps.seatActivity ?? null;
    this.agentActivity = deps.agentActivity ?? null;
    this.structuralActivity = deps.structuralActivity ?? null;
  }

  setPeriodicSnapshotState(active: boolean, intervalSeconds: number): void {
    this.periodicSnapshotActive = active;
    this.periodicSnapshotIntervalSeconds = intervalSeconds;
  }

  getEntries(filter?: RigArchiveFilter, opts?: { seats?: boolean }): PsEntry[] {
    // Each seat's address is asked for several times below (its hooks, its provider-failure record, its queue rows):
    // the pass resolves each once.
    return withEachAddressResolvedOnce(this.db, () => this.readEntries(filter, opts));
  }

  private readEntries(filter?: RigArchiveFilter, opts?: { seats?: boolean }): PsEntry[] {
    // OPR.0.3.3.19 - default excludes archived rigs at the projection layer
    // (NOT client-side). Explicit includeArchived/archivedOnly opt in.
    const cond = archiveWhereClause("r.archived_at", filter);
    const where = cond ? `WHERE ${cond}` : "";
    const rows = this.db.prepare(`
      SELECT
        r.id as rig_id,
        r.name,
        r.label,
        r.archived_at as archived_at,
        (SELECT COUNT(*) FROM nodes n WHERE n.rig_id = r.id) as node_count,
        (SELECT snap.created_at FROM snapshots snap WHERE snap.rig_id = r.id ORDER BY snap.created_at DESC, snap.id DESC LIMIT 1) as latest_snapshot_at,
        (SELECT COUNT(*) FROM snapshots snap WHERE snap.rig_id = r.id AND snap.kind = 'auto-periodic') as auto_periodic_count
      FROM rigs r
      ${where}
      ORDER BY r.name
    `).all() as Array<{
      rig_id: string;
      name: string;
      label: string | null;
      archived_at: string | null;
      node_count: number;
      latest_snapshot_at: string | null;
      auto_periodic_count: number;
    }>;

    const now = Date.now();

    // FS-1 W1.2 (rig-level N+1 collapse): the assigned-work map is host-global and
    // bounded by distinct destination sessions (seat count), so read it ONCE here
    // instead of one countNodesWithPendingWork query per rig. Per-rig hasWorkCount
    // is then a pure JS derivation over the already-fetched inventory below.
    const assignedByDest = readAssignedWorkBySession(this.db);
    // FS-1 W1.2: node inventory built in ONE batched pass (was one getNodeInventory
    // query-set PER RIG — the rig-level N+1); indexed per rig below. Scoped to the
    // rigs this projection returns, as /api/rigs/summary does, so the default
    // projection never folds the nodes of archived rigs it then discards (#3636).
    // With no archive filter every rig is returned: the all-rigs pass avoids an
    // IN list of every rig id.
    const inventoryByRig = cond === null
      ? getNodeInventoryForAllRigs(this.db)
      : getNodeInventoryForRigs(this.db, new Set(rows.map((r) => r.rig_id)));

    // Read the current registration's timestamp once per node, in one batch.
    // Uptime membership comes from the same effective-running inventory below.
    const sessionTimes = this.db.prepare(`
      SELECT n.id as node_id,
        (SELECT s.created_at FROM sessions s WHERE s.node_id = n.id ORDER BY s.id DESC LIMIT 1) as created_at
      FROM nodes n JOIN rigs r ON r.id = n.rig_id
      ${where}
    `).all() as Array<{ node_id: string; created_at: string | null }>;
    const sessionCreatedAt = new Map(sessionTimes.map((row) => [row.node_id, row.created_at]));
    // The scheduler snapshots only running, non-archived rigs; ask it which, so a stopped rig doesn't read as saved.
    const snapshotted = this.periodicSnapshotActive ? new Set(runningNonArchivedRigIds(this.db)) : null;

    return rows.map((r) => {
      // Derive rig-level lifecycleState by folding per-node states. FS-1 W1.2:
      // inventory for ALL rigs was built in ONE batched pass above (previously one
      // getNodeInventory query-set per rig — the rig-level N+1); index it here.
      const inventory = inventoryByRig.get(r.rig_id) ?? [];

      // Count the same current registrations used for lifecycle and activity.
      // Registry IDs stay monotonic through clock rollback within one daemon;
      // created_at does not. Reusing inventory also avoids another per-node sort.
      const running = inventory.filter(isEffectivelyRunning);
      const effectiveRunningCount = running.length;
      let earliestRunningAt: string | null = null;
      for (const node of running) {
        const createdAt = sessionCreatedAt.get(node.nodeId);
        if (createdAt != null && (earliestRunningAt === null || createdAt < earliestRunningAt)) earliestRunningAt = createdAt;
      }

      const status: PsEntry["status"] =
        r.node_count === 0 ? "stopped"
        : inventory.some(terminalNotAnswering) ? "not_answering"
        : effectiveRunningCount === r.node_count ? "running"
        : effectiveRunningCount > 0 ? "partial"
        : "stopped";

      const lifecycleState = deriveRigLifecycleFromInventory(inventory, (node) => countAssignedWorkForEntry(node, assignedByDest).assignedWorkCount);

      // Slice 15 — `terminal-active` count. Subset of running tmux-bound
      // seats whose latest SeatActivity observation says
      // `isActiveWithinWindow === true`. Sourced ONLY from the activity
      // service; never derived from queue state.
      let activeCount = 0, usageLimitCount = 0, activeAtUsageLimitCount = 0;
      if (this.seatActivity) {
        const limitNow = new Date(now);
        for (const node of inventory) {
          if (!isEffectivelyRunning(node)) continue;
          if (!node.canonicalSessionName) continue;
          const obs = this.seatActivity.getSeatActivity(node.canonicalSessionName);
          // An agent proven exited to its shell isn't at its limit any more: its row shows none (node-inventory), nor do these.
          const held = node.agentLiveness?.state !== "exited" && typeof this.seatActivity.getSeatStateBySession === "function"
            && heldUsageLimitOf(this.seatActivity.getSeatStateBySession(node.canonicalSessionName), limitNow) !== null;
          if (held) usageLimitCount++;
          if (obs?.isActiveWithinWindow === true) { activeCount++; if (held) activeAtUsageLimitCount++; }
        }
      }

      // Slice 15 — `has-work-to-do` count. Subset of nodes with at
      // least one pending, in-progress, or blocked qitem whose destination
      // matches either canonical coordinate for the node. Sourced ONLY from the queue
      // projection; never from tmux output.
      // Slice 17: this is the SAME dual-key resolver and active-state map used by
      // per-node inventory. The former single-key/pending-only divergence is gone.
      let hasWorkCount = 0;
      for (const node of inventory) {
        if (countAssignedWorkForEntry(node, assignedByDest).assignedWorkCount > 0) hasWorkCount++;
      }

      // OPR.0.4.4.21 — attention fold, same inventory pass. `needs_input` is
      // read from the ARBITRATED seat state first — the same oracle the
      // per-seat row renders (`activityState` on node-inventory), which also
      // sees pane chrome a hook-silent gated seat never reports. The served
      // activity (the hook store, else the cached pane reading, as the seat row
      // reads it) is the fallback when the arbitrated signal is `null` — service
      // unwired, session not in the ladder, or a `count: 0` that no authoritative
      // needs-input evidence supplied (#180 review; discussion #879); `now` keeps its
      // staleness honest (stale hooks come back `unknown` and contribute
      // nothing). Preferring one source over the other is what let a gated seat
      // show `needs-input x1` on its row while the rig total read ATTN 0.
      let attentionCount = 0;
      const nowDate = new Date(now);
      for (const node of inventory) {
        const session = node.canonicalSessionName;
        const arbitrated = this.seatActivity && session
          && typeof this.seatActivity.getSeatStateBySession === "function"
          ? this.seatActivity.getSeatStateBySession(session)
          : null;
        const hook = this.agentActivity && session
          ? this.agentActivity.getLatestForNode({ nodeId: node.nodeId, sessionName: session, now: nowDate,
            order: node.runtime === "claude-code" ? "source" : "arrival" })
          : null;
        // The row's served activity: a live hook, else the cached pane reading. A confirmed-missing session serves
        // neither, as on the row.
        const structural = this.structuralActivity && session ? this.structuralActivity.getStructuralActivity(session) : null;
        const activity = identityVerdictConfirmsExecutorStopped(node.identityVerdict) ? null
          : providerFailureActivity(retainedProviderFailure(this.agentActivity, { nodeId: node.nodeId, sessionName: session,
            runtime: node.runtime, now: nowDate }, hook), structural, node.runtime)
            ?? hookOrPaneActivity(hook, structural, false, node.runtime)?.activity ?? hook;
        // #99: while the oracle holds a usage limit, the row serves the limit (activityUnderUsageLimit), so the total reads
        // the same: the limit's own menu isn't a person's question unless the oracle counts one.
        // A confirmed-stopped executor serves no activity (above), and no held limit's retained failure is reattached to it either.
        const heldLimit = identityVerdictConfirmsExecutorStopped(node.identityVerdict) ? null : heldUsageLimitOf(arbitrated, nowDate);
        const served = heldLimit ? servedUnderUsageLimit(activity, heldLimit, { store: this.agentActivity, nodeId: node.nodeId, sessionName: session,
          runtime: node.runtime, now: nowDate, questionCounted: (arbitrated?.needsInput.count ?? 0) > 0 }) ?? activity : activity;
        if (seatNeedsAttention(node, served, arbitratedNeedsInputSignal(arbitrated), countAssignedWorkForEntry(node, assignedByDest).assignedWorkCount)) attentionCount++;
      }

      return {
        rigId: r.rig_id,
        name: r.name,
        rigName: r.name,
        label: r.label,
        nodeCount: r.node_count,
        runningCount: effectiveRunningCount,
        activeCount,
        usageLimitCount,
        activeAtUsageLimitCount,
        hasWorkCount,
        status,
        lifecycleState,
        uptime: earliestRunningAt ? formatDuration(now - new Date(earliestRunningAt + "Z").getTime()) : null,
        latestSnapshot: r.latest_snapshot_at ? formatAge(now - new Date(r.latest_snapshot_at + "Z").getTime()) : null,
        archivedAt: r.archived_at,
        isArchived: r.archived_at !== null,
        periodicSnapshotActive: snapshotted?.has(r.rig_id) ?? false,
        periodicSnapshotIntervalSeconds: this.periodicSnapshotIntervalSeconds,
        autoPeriodicSnapshotCount: r.auto_periodic_count,
        attentionCount,
        ...(opts?.seats ? { seats: inventory.flatMap((node) => node.canonicalSessionName ? [node.canonicalSessionName] : []) } : {}),
      };
    });
  }

  /**
   * Host-wide count of effectively running seats, archived rigs included: forced
   * archival can hide a rig without stopping its seats. Equal to the sum of
   * `runningCount` over `getEntries({ includeArchived: true })`, through the same
   * `isEffectivelyRunning` predicate, but the inventory is built only for rigs
   * with a node whose latest registration is `running`. The fold never turns any
   * other node into a running one, so the other rigs can't add to the sum (#3636).
   */
  /** How many rigs are archived, read from the archived_at index (`idx_rigs_archived`) without folding them, so the count
   *  line `rig ps` prints doesn't cost an archived listing (#3636). */
  countArchivedRigs(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM rigs WHERE archived_at IS NOT NULL").get() as { n: number }).n;
  }

  countRunningSeats(): number {
    const rigIds = this.db.prepare(`
      SELECT DISTINCT n.rig_id FROM nodes n
      JOIN sessions s ON s.node_id = n.id
        AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
      WHERE s.status = 'running'
    `).all() as Array<{ rig_id: string }>;
    let running = 0;
    for (const inventory of getNodeInventoryForRigs(this.db, new Set(rigIds.map((r) => r.rig_id))).values()) {
      running += inventory.filter(isEffectivelyRunning).length;
    }
    return running;
  }
}

/**
 * Compatibility helper: count pending-only qitems for one canonical session.
 * The wider assigned-work projection uses countAssignedWorkForSession below.
 */
export function countPendingWorkForSession(db: Database.Database, canonicalSessionName: string): number {
  return countAssignedWorkForSession(db, canonicalSessionName).pendingWorkCount;
}

export function countAssignedWorkForSession(
  db: Database.Database,
  canonicalSessionName: string,
): AssignedWorkCounts {
  return readAssignedWorkBySession(db).get(canonicalSessionName) ?? {
    assignedWorkCount: 0,
    pendingWorkCount: 0,
    inProgressWorkCount: 0,
    blockedWorkCount: 0,
  };
}

function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainMinutes = minutes % 60;
  if (hours < 24) return `${hours}h ${remainMinutes}m`;
  const days = Math.floor(hours / 24);
  const remainHours = hours % 24;
  return `${days}d ${remainHours}h`;
}

function formatAge(ms: number): string {
  const dur = formatDuration(ms);
  return `${dur} ago`;
}
