import type Database from "better-sqlite3";
import type { SeatIdentityVerdict } from "./types.js";

interface VerdictRow {
  node_id: string;
  verdict: string;
  evidence_source: string | null;
  reason: string | null;
  registered_pane: string | null;
  observed_pid: number | null;
  observed_pane_pid: number | null;
  observed_pid_started_at?: string | null;
  observed_pane_pid_started_at?: string | null;
  observed_command: string | null;
  matched_layer: number | null;
  session_name: string | null;
  /** #3895: when the verdict was last written, not last observed. An unchanged verdict is not rewritten, so this can be
   *  up to VERDICT_REFRESH_MS (5 minutes, seat-identity-reconciler.ts) older than the latest observation that agreed. */
  observed_at: string;
}

function rowToVerdict(row: VerdictRow): SeatIdentityVerdict {
  return {
    nodeId: row.node_id,
    verdict: row.verdict as SeatIdentityVerdict["verdict"],
    evidenceSource: row.evidence_source as SeatIdentityVerdict["evidenceSource"],
    reason: row.reason as SeatIdentityVerdict["reason"],
    evidence: {
      registeredPane: row.registered_pane,
      observedPid: row.observed_pid,
      ...(row.observed_pane_pid != null ? { observedPanePid: row.observed_pane_pid } : {}),
      ...(row.observed_pid_started_at != null ? { observedPidStartedAt: row.observed_pid_started_at } : {}),
      ...(row.observed_pane_pid_started_at != null ? { observedPanePidStartedAt: row.observed_pane_pid_started_at } : {}),
      observedCommand: row.observed_command,
      matchedLayer: row.matched_layer,
    },
    sessionName: row.session_name,
    observedAt: row.observed_at,
  };
}

/** #3895: whether two verdicts say the same thing, every field but observed_at. Absent and null compare equal, as the
 *  store writes both as NULL. */
export function sameVerdictContent(a: SeatIdentityVerdict, b: SeatIdentityVerdict): boolean {
  const n = <T>(v: T | null | undefined): T | null => v ?? null;
  return a.nodeId === b.nodeId && a.verdict === b.verdict && n(a.evidenceSource) === n(b.evidenceSource)
    && n(a.reason) === n(b.reason) && n(a.sessionName) === n(b.sessionName)
    && n(a.evidence.registeredPane) === n(b.evidence.registeredPane)
    && n(a.evidence.observedPid) === n(b.evidence.observedPid)
    && n(a.evidence.observedPanePid) === n(b.evidence.observedPanePid)
    && n(a.evidence.observedPidStartedAt) === n(b.evidence.observedPidStartedAt)
    && n(a.evidence.observedPanePidStartedAt) === n(b.evidence.observedPanePidStartedAt)
    && n(a.evidence.observedCommand) === n(b.evidence.observedCommand)
    && n(a.evidence.matchedLayer) === n(b.evidence.matchedLayer);
}

/**
 * OPR.0.4.3.19 — explicit, durable store for the per-node liveness identity
 * verdict (migration 046 `seat_identity_verdicts`). The reconciler writes;
 * node-inventory reads. Kept as a thin, stateless wrapper over the table so
 * the liveness truth lives in the DB, never in transient in-memory state
 * (dev-guard plan-review caveat).
 *
 * Reads are DEFENSIVE: fixtures that bypass the canonical migration list (no
 * `seat_identity_verdicts` table) get an empty map/undefined rather than a
 * crash — the projection degrades to "no verdict" (never down-ranks), matching
 * the fail-open-on-unknown contract.
 */
export class SeatIdentityStore {
  private startedAtColumns = false;
  constructor(private readonly db: Database.Database) {}

  private hasStartedAtColumns(): boolean {
    if (this.startedAtColumns) return true;
    try {
      const cols = new Set((this.db.prepare("PRAGMA table_info(seat_identity_verdicts)").all() as Array<{ name: string }>).map((c) => c.name));
      this.startedAtColumns = cols.has("observed_pid_started_at") && cols.has("observed_pane_pid_started_at");
    } catch {
      return false;
    }
    return this.startedAtColumns;
  }

  /** Upsert one node's verdict by observation time, so an older sweep finishing late cannot replace a new launch's
   *  completion observation. The current verdict is replaced, pids included. The
   *  last observed process (`evidence_*`, with its own time) is refreshed only by a verdict that carries a pid; one
   *  without a pid keeps it for the same session and clears it for another.
   *  Returns whether the observation was accepted. */
  upsert(v: SeatIdentityVerdict): boolean {
    const observedProcess = v.evidence.observedPid != null || v.evidence.observedPanePid != null;
    const withStart = this.hasStartedAtColumns();
    const result = this.db.prepare(withStart ? `
      INSERT INTO seat_identity_verdicts
        (node_id, verdict, evidence_source, reason, registered_pane, observed_pid, observed_pane_pid,
         observed_pid_started_at, observed_pane_pid_started_at, observed_command, matched_layer, session_name, observed_at,
         evidence_pid, evidence_pane_pid, evidence_at)
      VALUES (@node_id, @verdict, @evidence_source, @reason, @registered_pane, @observed_pid, @observed_pane_pid,
         @observed_pid_started_at, @observed_pane_pid_started_at, @observed_command, @matched_layer, @session_name, @observed_at,
         @evidence_pid, @evidence_pane_pid, @evidence_at)
      ON CONFLICT(node_id) DO UPDATE SET
        verdict = excluded.verdict,
        evidence_source = excluded.evidence_source,
        reason = excluded.reason,
        registered_pane = excluded.registered_pane,
        observed_pid = excluded.observed_pid,
        observed_pane_pid = excluded.observed_pane_pid,
        observed_pid_started_at = excluded.observed_pid_started_at,
        observed_pane_pid_started_at = excluded.observed_pane_pid_started_at,
        observed_command = excluded.observed_command,
        matched_layer = excluded.matched_layer,
        session_name = excluded.session_name,
        observed_at = excluded.observed_at,
        evidence_pid = CASE WHEN excluded.evidence_at IS NOT NULL THEN excluded.evidence_pid
          WHEN excluded.session_name IS seat_identity_verdicts.session_name THEN seat_identity_verdicts.evidence_pid END,
        evidence_pane_pid = CASE WHEN excluded.evidence_at IS NOT NULL THEN excluded.evidence_pane_pid
          WHEN excluded.session_name IS seat_identity_verdicts.session_name THEN seat_identity_verdicts.evidence_pane_pid END,
        evidence_at = CASE WHEN excluded.evidence_at IS NOT NULL THEN excluded.evidence_at
          WHEN excluded.session_name IS seat_identity_verdicts.session_name THEN seat_identity_verdicts.evidence_at END
      WHERE excluded.observed_at >= seat_identity_verdicts.observed_at
    ` : `
      INSERT INTO seat_identity_verdicts
        (node_id, verdict, evidence_source, reason, registered_pane, observed_pid, observed_pane_pid, observed_command, matched_layer, session_name, observed_at,
         evidence_pid, evidence_pane_pid, evidence_at)
      VALUES (@node_id, @verdict, @evidence_source, @reason, @registered_pane, @observed_pid, @observed_pane_pid, @observed_command, @matched_layer, @session_name, @observed_at,
         @evidence_pid, @evidence_pane_pid, @evidence_at)
      ON CONFLICT(node_id) DO UPDATE SET
        verdict = excluded.verdict,
        evidence_source = excluded.evidence_source,
        reason = excluded.reason,
        registered_pane = excluded.registered_pane,
        observed_pid = excluded.observed_pid,
        observed_pane_pid = excluded.observed_pane_pid,
        observed_command = excluded.observed_command,
        matched_layer = excluded.matched_layer,
        session_name = excluded.session_name,
        observed_at = excluded.observed_at,
        evidence_pid = CASE WHEN excluded.evidence_at IS NOT NULL THEN excluded.evidence_pid
          WHEN excluded.session_name IS seat_identity_verdicts.session_name THEN seat_identity_verdicts.evidence_pid END,
        evidence_pane_pid = CASE WHEN excluded.evidence_at IS NOT NULL THEN excluded.evidence_pane_pid
          WHEN excluded.session_name IS seat_identity_verdicts.session_name THEN seat_identity_verdicts.evidence_pane_pid END,
        evidence_at = CASE WHEN excluded.evidence_at IS NOT NULL THEN excluded.evidence_at
          WHEN excluded.session_name IS seat_identity_verdicts.session_name THEN seat_identity_verdicts.evidence_at END
      WHERE excluded.observed_at >= seat_identity_verdicts.observed_at
    `).run({
      node_id: v.nodeId,
      verdict: v.verdict,
      evidence_source: v.evidenceSource,
      reason: v.reason,
      registered_pane: v.evidence.registeredPane,
      observed_pid: v.evidence.observedPid,
      observed_pane_pid: v.evidence.observedPanePid ?? null,
      ...(withStart ? {
        observed_pid_started_at: v.evidence.observedPidStartedAt ?? null,
        observed_pane_pid_started_at: v.evidence.observedPanePidStartedAt ?? null,
      } : {}),
      observed_command: v.evidence.observedCommand,
      matched_layer: v.evidence.matchedLayer,
      session_name: v.sessionName,
      observed_at: v.observedAt,
      evidence_pid: observedProcess ? v.evidence.observedPid : null,
      evidence_pane_pid: observedProcess ? v.evidence.observedPanePid ?? null : null,
      evidence_at: observedProcess ? v.observedAt : null,
    });
    return result.changes > 0;
  }

  /** Read all verdicts for the nodes of a rig, keyed by node_id. Defensive. */
  getForRig(rigId: string): Map<string, SeatIdentityVerdict> {
    const out = new Map<string, SeatIdentityVerdict>();
    try {
      const rows = this.db.prepare(`
        SELECT v.* FROM seat_identity_verdicts v
        JOIN nodes n ON n.id = v.node_id
        WHERE n.rig_id = ?
      `).all(rigId) as VerdictRow[];
      for (const row of rows) out.set(row.node_id, rowToVerdict(row));
    } catch {
      // Table absent (partial fixture) — degrade to no verdicts.
    }
    return out;
  }

  /**
   * FS-1 W1.2 — all rigs' verdicts in ONE query, keyed rigId → (nodeId →
   * verdict). Same JOIN + `rowToVerdict` as `getForRig`, minus the per-rig
   * WHERE — so a per-rig `getForAllRigs().get(rigId)` is equivalent to
   * `getForRig(rigId)` (empty map when a rig has no verdicts). Defensive.
   */
  getForAllRigs(): Map<string, Map<string, SeatIdentityVerdict>> {
    const out = new Map<string, Map<string, SeatIdentityVerdict>>();
    try {
      const rows = this.db.prepare(`
        SELECT v.*, n.rig_id as owning_rig_id FROM seat_identity_verdicts v
        JOIN nodes n ON n.id = v.node_id
      `).all() as Array<VerdictRow & { owning_rig_id: string }>;
      for (const row of rows) {
        let m = out.get(row.owning_rig_id);
        if (!m) { m = new Map<string, SeatIdentityVerdict>(); out.set(row.owning_rig_id, m); }
        m.set(row.node_id, rowToVerdict(row));
      }
    } catch {
      // Table absent (partial fixture) — degrade to no verdicts.
    }
    return out;
  }

  /** The last process observed for a node, with that observation's own time and the session the row belongs to, or
   *  null when none is recorded. Defensive. */
  getProcessEvidence(nodeId: string): { sessionName: string | null; pid: number | null; panePid: number | null; observedAt: string } | null {
    try {
      const row = this.db.prepare(
        "SELECT session_name, evidence_pid, evidence_pane_pid, evidence_at FROM seat_identity_verdicts WHERE node_id = ?",
      ).get(nodeId) as { session_name: string | null; evidence_pid: number | null; evidence_pane_pid: number | null; evidence_at: string | null } | undefined;
      return row?.evidence_at ? { sessionName: row.session_name, pid: row.evidence_pid, panePid: row.evidence_pane_pid, observedAt: row.evidence_at } : null;
    } catch {
      return null;
    }
  }

  /** Read a single node's verdict, or null. Defensive. */
  getForNode(nodeId: string): SeatIdentityVerdict | null {
    try {
      const row = this.db.prepare(
        "SELECT * FROM seat_identity_verdicts WHERE node_id = ?",
      ).get(nodeId) as VerdictRow | undefined;
      return row ? rowToVerdict(row) : null;
    } catch {
      return null;
    }
  }

  /** Drop the node's verdict when it names this pane: a native psmux switch gives the successor the address its
   *  predecessor's verdict names, so what that verdict saw there was the predecessor's process. */
  forgetPane(nodeId: string, pane: string): void {
    try {
      this.db.prepare("DELETE FROM seat_identity_verdicts WHERE node_id = ? AND registered_pane = ?").run(nodeId, pane);
    } catch {
      // Table absent — nothing to forget.
    }
  }

  /** Drop verdicts for nodes no longer in the live set (memory/table hygiene). */
  pruneExcept(liveNodeIds: string[]): void {
    try {
      const existing = this.db.prepare(
        "SELECT node_id FROM seat_identity_verdicts",
      ).all() as Array<{ node_id: string }>;
      const live = new Set(liveNodeIds);
      const del = this.db.prepare("DELETE FROM seat_identity_verdicts WHERE node_id = ?");
      for (const r of existing) {
        if (!live.has(r.node_id)) del.run(r.node_id);
      }
    } catch {
      // Table absent — nothing to prune.
    }
  }
}

/** 51-09 increment 1 — the durable daemon self-host identity record. */
export interface SelfHostIdentityRecord {
  hostId: string;
  mintedAt: string;
  reconciledAt: string;
}

/**
 * 51-09 increment 1 — thin durable store for the daemon's own self-host id
 * (migration 059 `self_host_identity`, singleton row). Co-located with the
 * seat-identity substrate per arch ruling cb19867f (extend, do not invent a
 * parallel identity store). The reconciler mints once + reconciles at boot; this
 * store is the DB access seam only (no policy — mint/reconcile decisions live in
 * seat-identity-reconciler.ts). Reads are DEFENSIVE (table absent → null),
 * matching SeatIdentityStore's fixture-tolerant contract.
 */
export class SelfHostIdentityStore {
  constructor(private readonly db: Database.Database) {}

  /** The current self-host record, or null when none has been minted. */
  get(): SelfHostIdentityRecord | null {
    try {
      const row = this.db.prepare(
        "SELECT host_id, minted_at, reconciled_at FROM self_host_identity WHERE singleton = 1",
      ).get() as { host_id: string; minted_at: string; reconciled_at: string } | undefined;
      return row ? { hostId: row.host_id, mintedAt: row.minted_at, reconciledAt: row.reconciled_at } : null;
    } catch {
      return null;
    }
  }

  /** Insert the singleton self-host record (first boot only). minted_at == reconciled_at at mint. */
  mint(hostId: string, nowIso: string): SelfHostIdentityRecord {
    this.db.prepare(
      "INSERT INTO self_host_identity (singleton, host_id, minted_at, reconciled_at) VALUES (1, ?, ?, ?)",
    ).run(hostId, nowIso, nowIso);
    return { hostId, mintedAt: nowIso, reconciledAt: nowIso };
  }

  /** Advance reconciled_at on the existing singleton row; host_id + minted_at are never touched. */
  touchReconciledAt(nowIso: string): void {
    this.db.prepare(
      "UPDATE self_host_identity SET reconciled_at = ? WHERE singleton = 1",
    ).run(nowIso);
  }
}
