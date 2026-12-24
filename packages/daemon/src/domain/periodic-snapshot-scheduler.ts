// OPR.0.3.4.9 — periodic snapshot scheduler (crash-insurance floor).
// Mirrors seat-activity-service timer pattern: idempotent start/stop,
// setInterval().unref(), per-rig error isolation.

import type Database from "better-sqlite3";
import type { SnapshotCapture } from "./snapshot-capture.js";
import type { SnapshotRepository } from "./snapshot-repository.js";
import type { SessionRegistry } from "./session-registry.js";
import type { ResumeMetadataRefresher } from "./resume-metadata-refresher.js";
import type { ProcessCensus } from "./process-census.js";

export interface PeriodicSnapshotSchedulerDeps {
  db: Database.Database;
  snapshotCapture: SnapshotCapture;
  snapshotRepo: SnapshotRepository;
  // OPR.0.4.3.20 FR-4 — refresh the live per-seat resume ledger before each
  // periodic snapshot serializes it (optional: absent → no refresh, as before).
  sessionRegistry?: SessionRegistry;
  resumeMetadataRefresher?: ResumeMetadataRefresher;
  /** OPR.0.5.3.10 mini-req 2 — ONE process census per tick for ALL rigs and
   *  seats (absent → the refresher's own lister, the pre-slice behavior). */
  processCensus?: ProcessCensus;
}

// Larger native Node timer delays overflow to 1ms; split long cadences instead.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

export class PeriodicSnapshotScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private deps: PeriodicSnapshotSchedulerDeps;
  private retentionKeep: number = 10;
  private running = false;

  constructor(deps: PeriodicSnapshotSchedulerDeps) {
    this.deps = deps;
  }

  start(intervalMs: number, retentionKeep: number = 10): void {
    if (this.timer) return;
    this.retentionKeep = Math.max(1, retentionKeep);
    if (intervalMs > MAX_TIMER_DELAY_MS) {
      this.scheduleLongInterval(intervalMs, intervalMs);
      return;
    }
    this.timer = setInterval(() => {
      if (this.running) return;
      this.runScheduledTick();
    }, intervalMs);
    this.timer.unref();
  }

  private scheduleLongInterval(intervalMs: number, remainingMs: number): void {
    const delayMs = Math.min(remainingMs, MAX_TIMER_DELAY_MS);
    const timer = setTimeout(() => {
      if (this.timer !== timer) return;
      if (remainingMs > delayMs) {
        this.scheduleLongInterval(intervalMs, remainingMs - delayMs);
        return;
      }
      if (!this.running) this.runScheduledTick();
      // A synchronous tick may stop or restart scheduling through a subscriber.
      // Never let that retired callback replace the current timer.
      if (this.timer === timer) this.scheduleLongInterval(intervalMs, intervalMs);
    }, delayMs);
    this.timer = timer;
    timer.unref();
  }

  /** Both timers start a tick this way: a failed tick is reported here and the next scheduled one runs as usual. A
   *  direct tick() call still rejects to its caller. */
  private runScheduledTick(): void {
    void this.tick().catch((error) => {
      console.error("[periodic-snapshot] tick failed", error);
    });
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  get isActive(): boolean {
    return this.timer !== null;
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const runningRigs = this.getRunningNonArchivedRigs();
      // OPR.0.5.3.10 mini-req 2 — one CYCLE-SCOPED census for the whole tick:
      // every rig's refresh shares it, lazily (a tick with no codex discovery
      // spawns no `ps` at all).
      const tickListProcesses = this.deps.processCensus?.cycleLister();
      for (const rigId of runningRigs) {
        try {
          // OPR.0.4.3.20 FR-4 — refresh live tokens before serialize, in its OWN
          // try/catch so a refresh throw NEVER skips the snapshot (guard caveat:
          // do not wrap refresh + capture in a single try/catch).
          if (this.deps.resumeMetadataRefresher && this.deps.sessionRegistry) {
            const sessions = this.deps.sessionRegistry.getLatestLiveSessions(rigId);
            try {
              // fillNullOnly: a routine snapshot refresh fills null tokens but NEVER
              // clears a present one (rev1-r2 fix — keep stale-present for FR-6).
              await this.deps.resumeMetadataRefresher.refresh(
                sessions,
                { fillNullOnly: true, ...(tickListProcesses ? { listProcesses: tickListProcesses } : {}) },
              );
            } catch { /* best-effort — the snapshot still writes below */ }
            const runningIds = new Set(this.deps.sessionRegistry.getLatestLiveSessions(rigId)
              .filter((session) => session.status === "running").map((session) => session.sessionId));
            // Teardown stops seats one at a time; do not publish a partial
            // occupant set if any refreshed running seat stopped or was replaced.
            // Read after refresh: teardown may have written the pre-down source
            // while refresh was awaiting. A lookup failure is best-effort and
            // must not suppress the periodic capture. The lookup reads every
            // snapshot of the rig, so it runs only when a seat did change.
            if (sessions.some((session) => session.status === "running" && !runningIds.has(session.sessionId))) {
              let hasEarlierUsableSnapshot = false;
              try {
                hasEarlierUsableSnapshot = this.deps.snapshotRepo.findLatestRestoreUsable(rigId) !== null;
              } catch { /* treat an unavailable lookup as no earlier snapshot */ }
              if (hasEarlierUsableSnapshot) continue;
            }
          }
          // Refresh yields to teardown/archive. Recheck immediately before the
          // synchronous capture so a stopped rig cannot replace its pre-down
          // recovery source with a newer snapshot of absent occupants.
          if (this.getRunningNonArchivedRigs(rigId).length === 0) continue;
          this.deps.snapshotCapture.captureSnapshot(rigId, "auto-periodic");
          this.deps.snapshotRepo.pruneSnapshotsByKind(rigId, "auto-periodic", this.retentionKeep);
        } catch {
          // Per-rig error isolation: one rig's failure never aborts the tick.
        }
      }
    } finally {
      this.running = false;
    }
  }

  private getRunningNonArchivedRigs(rigId?: string): string[] {
    return runningNonArchivedRigIds(this.deps.db, rigId);
  }
}

/** The rigs the scheduler snapshots: not archived, with at least one running node. `rig ps` reads the same set, so
 *  its periodic snapshot flag is true only for a rig the scheduler would snapshot. */
export function runningNonArchivedRigIds(db: Database.Database, rigId?: string): string[] {
  // Latest-session-per-node semantics: a node is running only when its
  // NEWEST session (by created_at DESC, id DESC) has status='running'.
  // An older running + newer exited session means the node is NOT running.
  const rows = db.prepare(
    `SELECT DISTINCT r.id FROM rigs r
     JOIN nodes n ON n.rig_id = r.id
     WHERE r.archived_at IS NULL
       ${rigId ? "AND r.id = ?" : ""}
       AND (SELECT s.status FROM sessions s WHERE s.node_id = n.id
            ORDER BY s.created_at DESC, s.id DESC LIMIT 1) = 'running'`
  ).all(...(rigId ? [rigId] : [])) as Array<{ id: string }>;
  return rows.map((r) => r.id);
}
