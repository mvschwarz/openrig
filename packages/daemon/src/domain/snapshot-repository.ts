import type Database from "better-sqlite3";
import { ulid } from "ulid";
import type { RestoreSnapshotSelection, RestoreSnapshotSummary, Snapshot, SnapshotData } from "./types.js";
import { parseSqliteUtcMs } from "./sqlite-time.js";
import { resolveSnapshotRestoreTopology } from "./restore-topology.js";
import { resolveActiveSnapshotSession } from "./active-occupant.js";
import { resumeTypeForRuntime } from "./resume-token-validation.js";

export type RestoreSnapshotSelectionOutcome =
  | { ok: true; snapshot: Snapshot; selection: RestoreSnapshotSelection }
  | { ok: false; code: "snapshot_not_found" | "snapshot_wrong_rig" | "snapshot_unusable" | "no_usable_snapshot"; message: string };

/** What the comeback selection read: the snapshot it chose (null: none qualifies, or a recorded conflict stopped it),
 *  how many snapshots it read, newest first, and for each one that did not qualify the first condition it failed (1: not
 *  restore-usable; 2: the node is not in its intended topology; 3: no single active occupant recorded for the node). A
 *  condition 3 whose occupancy the capture can't tell names its candidates and why (`unknown`); a node recorded absent
 *  has no `unknown`. */
export interface ComebackSnapshotSelection {
  chosen: Snapshot | null;
  /** Set only with `chosen: null`: the newest capture passing conditions 1 and 2 that recorded 2+ live occupants for
   *  the node, and the candidates it names. */
  conflict?: { snapshotId: string; candidateIds: string[] };
  read: number;
  failed: Array<{ snapshotId: string; condition: 1 | 2 | 3; unknown?: { candidateIds: string[]; detail: string } }>;
}

/** Why a manual snapshot prune keeps a snapshot, the first that applies: one of the newest N; named by the rig's unfinished
 *  restore; the newest restore-usable one when none of the newest N is; or what a seat comes back from
 *  (snapshotsStillNeeded). */
export type ManualSnapshotKeepReason = "newest" | "restore_attempt" | "newest_restore_usable" | "seat_comeback";

/** What a manual snapshot prune of one rig deletes and keeps, newest first. `deleted` is the number of rows this call
 *  removed: 0 for a preview. */
export interface ManualSnapshotPrune {
  applied: boolean;
  delete: Array<{ id: string; createdAt: string }>;
  retain: Array<{ id: string; createdAt: string; reason: ManualSnapshotKeepReason }>;
  deleted: number;
}

type RetentionSplit = Pick<ManualSnapshotPrune, "delete" | "retain">;

interface ListOptions {
  kind?: string;
  limit?: number;
}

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

/** Automatic snapshots that keep a down seat's resume source (`periodicResumeSourcesByNode`) and let a named launch use it:
 *  a periodic capture, and the fresh-launch and handover captures that outrank it, so they don't drop a stopped sibling's
 *  conversation. */
export function carriesDownSeatResumeSources(kind: string): boolean {
  return kind === "auto-periodic" || kind === "fresh-launch" || kind === "handover";
}

/** Snapshots taken at an event: a fresh launch, a handover commit, a runtime switch, a provider switch, a rehydrate at startup or
 *  first start (`auto-rehydrate`), and the undo point a restore captures first (`pre_restore`, named in that restore's result).
 *  Each is a whole rig snapshot, so they're kept by kind as periodic ones are, or a busy team's database grows with every
 *  launch and restore. The newest of each kind stays, so the last ten restores can each still be undone. */
export const EVENT_SNAPSHOT_KINDS: ReadonlySet<string> = new Set([
  "fresh-launch", "handover", "runtime-switch", "provider-switch", "auto-rehydrate", "pre_restore",
]);
/** The newest of each event kind kept per rig: a restore takes the newest usable snapshot, and the rest stay for an explicit
 *  choice. The same as the periodic default (`snapshots.periodic.retention_keep`). */
export const EVENT_SNAPSHOT_KEEP = 10;
/** The periodic captures, which the periodic scheduler prunes by its own retention without asking what a comeback needs. */
const PERIODIC_KIND: ReadonlySet<string> = new Set(["auto-periodic"]);

/** Snapshot ids each database has already found not restore-usable. A saved snapshot's data is never rewritten, and
 *  whether it parses and passes the structural check depends only on that data, so the answer can't change: the
 *  newest-first search skips these instead of reading and decoding them again on every call. */
const notRestoreUsable = new WeakMap<Database.Database, Set<string>>();

export class SnapshotRepository {
  readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
  }

  createSnapshot(rigId: string, kind: string, data: SnapshotData): Snapshot {
    const id = ulid();
    this.db
      .prepare(
        "INSERT INTO snapshots (id, rig_id, kind, data) VALUES (?, ?, ?, ?)"
      )
      .run(id, rigId, kind, JSON.stringify(data));

    return this.rowToSnapshot(
      this.db.prepare("SELECT * FROM snapshots WHERE id = ?").get(id) as SnapshotRow
    );
  }

  getSnapshot(id: string): Snapshot | null {
    const row = this.db
      .prepare("SELECT * FROM snapshots WHERE id = ?")
      .get(id) as SnapshotRow | undefined;
    return row ? this.rowToSnapshot(row) : null;
  }

  findLatestAutoPreDown(rigId: string): Snapshot | null {
    const row = this.db
      .prepare(
        "SELECT * FROM snapshots WHERE rig_id = ? AND kind = 'auto-pre-down' ORDER BY created_at DESC LIMIT 1"
      )
      .get(rigId) as SnapshotRow | undefined;
    return row ? this.rowToSnapshot(row) : null;
  }

  /**
   * Returns the latest snapshot whose persisted `data` carries the minimum
   * structural metadata `RestoreOrchestrator.restore`'s pre-validation requires.
   *
   * OPR.0.3.4.9 Option Y: prefers the most-recent of the crash-insurance tier
   * {auto-pre-down, auto-periodic, runtime-switch, fresh-launch, handover} -- the freshest wins. A newer
   * auto-periodic beats a stale auto-pre-down (the crash fix); a genuinely-
   * fresher auto-pre-down still wins (graceful-cycle preserved). Manual,
   * pre_restore, and auto-rehydrate remain below the tier (unchanged). Slice 16: a committed runtime switch
   * captures `runtime-switch` in the tier, so an older automatic snapshot can't restore the seat's previous runtime. A fresh
   * launch and a handover commit capture `fresh-launch` and `handover` there for the same reason: an older automatic
   * snapshot would resume the conversation they replaced.
   *
   * The SQL query orders by `(kind IN ('auto-pre-down','auto-periodic','runtime-switch','fresh-launch','handover')) DESC,
   * created_at DESC, rowid DESC`. The in-memory loop validates each candidate and
   * skips snapshots with corrupted JSON or missing topology metadata, returning
   * the first usable row. Returns null when no usable snapshot exists.
   *
   * Distinct from `findLatestUsableSnapshot` (rig-repository.ts, L2): that
   * helper requires at least one persisted resume token and is consumed by
   * the lifecycle projection. This helper only requires structural metadata
   * `RestoreOrchestrator.restore` actually inspects, so terminal-only or
   * resume-tokenless rigs still resolve.
   */
  findLatestRestoreUsable(rigId: string): Snapshot | null {
    // Rank by id alone: each capture's data can be large, and only the first usable one is needed. A row removed
    // between the ranking and its read is skipped like an unusable one.
    const ids = this.db
      .prepare(
        "SELECT id FROM snapshots WHERE rig_id = ? ORDER BY (kind IN ('auto-pre-down', 'auto-periodic', 'runtime-switch', 'fresh-launch', 'handover')) DESC, created_at DESC, rowid DESC"
      )
      .all(rigId) as Array<{ id: string }>;

    let known = notRestoreUsable.get(this.db);
    if (!known) notRestoreUsable.set(this.db, known = new Set());
    for (const { id } of ids) {
      if (known.has(id)) continue;
      const row = this.rowById(id);
      if (!row) continue;
      let data: SnapshotData;
      try {
        data = decodeStoredSnapshotData(row.data);
      } catch (err) {
        if (err instanceof SyntaxError) known.add(id);
        continue;
      }
      if (!isRestoreUsableSnapshotData(data)) {
        known.add(id);
        continue;
      }
      completeOccupantResumeIds(this.db, data);
      return { id: row.id, rigId: row.rig_id, kind: row.kind, status: row.status, data, createdAt: row.created_at };
    }
    return null;
  }

  /**
   * The snapshot a seat pool's comeback launches a retained node from: the newest one, whatever its kind, that
   * (1) is restore-usable, (2) holds the node in its intended topology with this logical id, and (3) recorded exactly
   * one active occupant for that node. Read only. Rows are ranked by id alone (`created_at DESC, rowid DESC`) and read
   * one at a time until one qualifies, so a capture taken after the node stopped never wins over the one taken while it
   * ran. A row removed between the ranking and its read is skipped and not counted. A capture that passes (1) and (2)
   * and whose own occupant map recorded two or more live occupants for the node stops the search: nothing is chosen,
   * and the conflict names that snapshot and its candidates, so an older conversation is never picked over it. A node
   * recorded absent, and an occupancy the metadata can't tell (the legacy relation, or candidates that were not running
   * at capture, as after a reboot), fail (3) and the search goes on. Returns the chosen snapshot (null when none
   * qualifies or a conflict stopped the search), the conflict, how many were read, and the first condition each one
   * that did not qualify failed.
   */
  selectComebackSnapshot(rigId: string, nodeId: string, logicalId: string,
    /** Passes over rows of these kinds as if they were gone: what a comeback would pick once they're pruned. */
    opts: { skipKinds?: ReadonlySet<string> } = {}): ComebackSnapshotSelection {
    const ids = this.db
      .prepare("SELECT id FROM snapshots WHERE rig_id = ? ORDER BY created_at DESC, rowid DESC")
      .all(rigId) as Array<{ id: string }>;
    const failed: ComebackSnapshotSelection["failed"] = [];
    let read = 0;
    for (const { id } of ids) {
      const row = this.rowById(id);
      if (!row || opts.skipKinds?.has(row.kind)) continue;
      read++;
      let data: SnapshotData;
      try {
        data = decodeStoredSnapshotData(row.data);
      } catch {
        failed.push({ snapshotId: id, condition: 1 });
        continue;
      }
      if (!isRestoreUsableSnapshotData(data)) { failed.push({ snapshotId: id, condition: 1 }); continue; }
      if (!resolveSnapshotRestoreTopology(data).intendedNodes.some((node) => node.id === nodeId && node.logicalId === logicalId)) {
        failed.push({ snapshotId: id, condition: 2 });
        continue;
      }
      const occupant = resolveActiveSnapshotSession(data, nodeId);
      if (occupant.kind !== "resolved") {
        // A recorded conflict: the capture's own occupant map names two or more candidates whose captured rows were
        // running. Only a present map can say this (conditions 1 and 2 already hold its entry and every candidate as a
        // row of this node); the legacy relation's `ambiguous` and a reboot capture's candidates that were not running
        // say the metadata can't tell, and fall through.
        const recorded = data.activeOccupantsByNode?.[nodeId];
        if (recorded?.kind === "ambiguous"
          && recorded.candidateIds.filter((cid) => data.sessions.some((s) => s.id === cid && s.nodeId === nodeId && s.status === "running")).length >= 2) {
          return { chosen: null, conflict: { snapshotId: id, candidateIds: [...recorded.candidateIds] }, read, failed };
        }
        failed.push({
          snapshotId: id,
          condition: 3,
          ...(occupant.kind === "ambiguous" ? { unknown: { candidateIds: occupant.candidateIds, detail: occupant.detail } } : {}),
        });
        continue;
      }
      completeOccupantResumeIds(this.db, data);
      return {
        chosen: { id: row.id, rigId: row.rig_id, kind: row.kind, status: row.status, data, createdAt: row.created_at },
        read,
        failed,
      };
    }
    return { chosen: null, read, failed };
  }

  /** Resolve an exact or policy-ranked restore source and return the evidence
   * needed to make that decision legible before any restore mutation. */
  selectRestoreUsable(rigId: string, snapshotId?: string, nowMs: number = Date.now()): RestoreSnapshotSelectionOutcome {
    let snapshot: Snapshot | null;
    if (snapshotId) {
      const row = this.db.prepare("SELECT * FROM snapshots WHERE id = ?").get(snapshotId) as SnapshotRow | undefined;
      if (!row) return { ok: false, code: "snapshot_not_found", message: `Snapshot ${snapshotId} not found` };
      if (row.rig_id !== rigId) {
        return { ok: false, code: "snapshot_wrong_rig", message: `Snapshot ${snapshotId} belongs to rig ${row.rig_id}, not ${rigId}` };
      }
      snapshot = this.restoreUsableRow(row);
      if (!snapshot) {
        return { ok: false, code: "snapshot_unusable", message: `Snapshot ${snapshotId} is not structurally restore-usable` };
      }
    } else {
      snapshot = this.findLatestRestoreUsable(rigId);
      if (!snapshot) return { ok: false, code: "no_usable_snapshot", message: `No usable snapshot for rig ${rigId}` };
    }

    // Equal second-resolution timestamps still have an insertion order. Scan
    // only newer rows, retaining restore's tolerant parse for damaged captures.
    const candidates = this.db.prepare("SELECT id, created_at FROM snapshots WHERE rig_id = ? ORDER BY created_at DESC, rowid DESC")
      .all(rigId) as Array<Pick<SnapshotRow, "id" | "created_at">>;
    const selectedIndex = candidates.findIndex((candidate) => candidate.id === snapshot!.id);
    // A concurrent pruner can remove the selected row after it was read. Its
    // insertion position is then unknown, so only strictly newer timestamps count.
    const newerRows = selectedIndex < 0
      ? candidates.filter((row) => parseSqliteUtcMs(row.created_at) > parseSqliteUtcMs(snapshot!.createdAt))
      : candidates.slice(0, selectedIndex);
    // Read newer captures' data only until the first usable one.
    let newer: Snapshot | undefined;
    for (const { id } of newerRows) {
      const row = this.rowById(id);
      const candidate = row ? this.restoreUsableRow(row) : null;
      if (candidate && isRestoreUsableSnapshotData(candidate.data)) { newer = candidate; break; }
    }
    const mode = snapshotId ? "explicit" as const : "automatic" as const;
    return {
      ok: true,
      snapshot,
      selection: {
        ...summarizeSnapshot(snapshot, nowMs),
        mode,
        rationale: mode === "explicit"
          ? "operator selected this exact restore-usable snapshot"
          : "automatic crash-insurance ranking prefers auto-pre-down/auto-periodic/runtime-switch/fresh-launch/handover, then newest usable",
        newerUsableAlternative: newer ? summarizeSnapshot(newer, nowMs) : null,
      },
    };
  }

  hasSnapshot(rigId: string): boolean {
    return this.db.prepare("SELECT 1 FROM snapshots WHERE rig_id = ? LIMIT 1").get(rigId) !== undefined;
  }

  getLatestSnapshot(rigId: string): Snapshot | null {
    const row = this.db
      .prepare(
        "SELECT * FROM snapshots WHERE rig_id = ? ORDER BY created_at DESC LIMIT 1"
      )
      .get(rigId) as SnapshotRow | undefined;
    return row ? this.rowToSnapshot(row) : null;
  }

  listSnapshots(rigId: string, opts?: ListOptions): Snapshot[] {
    let sql = "SELECT * FROM snapshots WHERE rig_id = ?";
    const params: unknown[] = [rigId];

    if (opts?.kind) {
      sql += " AND kind = ?";
      params.push(opts.kind);
    }

    sql += " ORDER BY created_at DESC, rowid DESC";

    if (opts?.limit) {
      sql += " LIMIT ?";
      params.push(opts.limit);
    }

    const rows = this.db.prepare(sql).all(...params) as SnapshotRow[];
    return rows.map((r) => this.rowToSnapshot(r));
  }

  pruneSnapshots(rigId: string, keepCount: number): number {
    // Select the small keeper set in SQLite: expanding every discarded ID into
    // a parameter makes retention fail above SQLite's variable-number limit.
    return this.db.prepare(`DELETE FROM snapshots
      WHERE rig_id = ? AND id NOT IN (
        SELECT id FROM snapshots WHERE rig_id = ?
        ORDER BY created_at DESC, rowid DESC LIMIT ?
      )`).run(rigId, rigId, keepCount).changes;
  }

  /** OPR.0.3.4.9 — kind-scoped retention. Keeps the newest `keepCount` rows
   *  of the given kind and deletes only older rows of THAT kind. Never touches
   *  other kinds. Hard floor: keepCount >= 1 (never prune to zero). */
  pruneSnapshotsByKind(rigId: string, kind: string, keepCount: number): number {
    const effectiveKeep = Math.max(1, keepCount);
    return this.db.prepare(`DELETE FROM snapshots
      WHERE rig_id = ? AND kind = ? AND id NOT IN (
        SELECT id FROM snapshots WHERE rig_id = ? AND kind = ?
        ORDER BY created_at DESC, rowid DESC LIMIT ?
      )`).run(rigId, kind, rigId, kind, effectiveKeep).changes;
  }

  /** Kind-scoped retention that never removes the kind's newest restore-usable snapshot: the newest `keepCount` rows of the
   *  kind stay, and so does that one when every kept row is unusable. It also keeps what a consumer can still pick
   *  (snapshotsStillNeeded): a pool comeback's source for each node, and any snapshot a live pool attempt names. When that
   *  can't be told, it deletes nothing. Other kinds and other rigs are never touched. Returns how many were deleted. */
  pruneSnapshotsByKindKeepingUsable(rigId: string, kind: string, keepCount: number): number {
    const split = this.retentionSplit(rigId, kind, keepCount);
    return split === null ? 0 : this.deleteByIds(split.delete.map((row) => row.id));
  }

  /** #5237: an explicit prune of one rig's manual snapshots, which no automatic retention touches. It keeps the newest
   *  `keepCount`, and past them whatever the shared retention check still needs or the rig's unfinished restore names, so
   *  `keepCount` is a target and not a cap. Without `apply` it only reports. With it, the check runs again and the delete
   *  follows in one write transaction, so nothing recorded as in use is missed; no earlier preview is consulted. A restore
   *  that has chosen its snapshot but not recorded `restore.started` yet can't be seen. Returns null, with nothing deleted,
   *  when what is still in use can't be read. */
  pruneManualSnapshots(rigId: string, keepCount: number, opts: { apply: boolean }): ManualSnapshotPrune | null {
    const run = this.db.transaction((): ManualSnapshotPrune | null => {
      const inRestore = this.unfinishedRestoreSnapshotId(rigId);
      if (inRestore === undefined) return null;
      const split = this.retentionSplit(rigId, "manual", keepCount, inRestore);
      if (split === null) return null;
      return { applied: opts.apply, ...split, deleted: opts.apply ? this.deleteByIds(split.delete.map((row) => row.id)) : 0 };
    });
    return opts.apply ? run.immediate() : run.deferred(); // a preview only reads, so it takes no write lock
  }

  /** The one keep/delete calculation behind both prunes above: which rows of the kind go and which stay, with the first
   *  reason each one stays for, or null when what is still needed can't be told. `inRestore` is a snapshot to keep because
   *  a restore is running from it. Read only. */
  private retentionSplit(rigId: string, kind: string, keepCount: number, inRestore: string | null = null): RetentionSplit | null {
    const effectiveKeep = Math.max(1, keepCount);
    const rows = this.db.prepare("SELECT id, created_at AS createdAt FROM snapshots WHERE rig_id = ? AND kind = ? ORDER BY created_at DESC, rowid DESC")
      .all(rigId, kind) as Array<{ id: string; createdAt: string }>;
    const ids = rows.map((row) => row.id);
    const keep = new Map<string, ManualSnapshotKeepReason>(ids.slice(0, effectiveKeep).map((id) => [id, "newest"]));
    if (ids.length > effectiveKeep) {
      if (inRestore !== null && !keep.has(inRestore)) keep.set(inRestore, "restore_attempt");
      const usable = (id: string) => { const row = this.rowById(id); return !!row && this.restoreUsableRow(row) !== null; };
      if (!ids.slice(0, effectiveKeep).some(usable)) {
        const older = ids.slice(effectiveKeep).find(usable);
        if (older && !keep.has(older)) keep.set(older, "newest_restore_usable");
      }
      const doomed = ids.filter((id) => !keep.has(id));
      if (doomed.length > 0) {
        const needed = this.snapshotsStillNeeded(rigId, doomed);
        if (needed === null) return null;
        for (const id of needed) keep.set(id, "seat_comeback");
      }
    }
    return {
      delete: rows.filter((row) => !keep.has(row.id)),
      retain: rows.flatMap((row) => { const reason = keep.get(row.id); return reason ? [{ ...row, reason }] : []; }),
    };
  }

  private deleteByIds(ids: readonly string[]): number {
    return ids.length === 0 ? 0
      : this.db.prepare("DELETE FROM snapshots WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(ids)).changes;
  }

  /** The snapshot the rig's unfinished whole-rig restore runs from: the one its newest `restore.started` names while no
   *  `restore.completed` follows it, whether that restore is still running or was cut off. null: none is unfinished.
   *  undefined: it can't be told. */
  private unfinishedRestoreSnapshotId(rigId: string): string | null | undefined {
    try {
      const started = this.db.prepare("SELECT seq, payload FROM events WHERE rig_id = ? AND type = 'restore.started' ORDER BY seq DESC LIMIT 1")
        .get(rigId) as { seq: number; payload: string } | undefined;
      if (!started) return null;
      if (this.db.prepare("SELECT 1 FROM events WHERE rig_id = ? AND type = 'restore.completed' AND seq > ? LIMIT 1").get(rigId, started.seq)) return null;
      const snapshotId = (JSON.parse(started.payload) as { snapshotId?: unknown } | null)?.snapshotId;
      return typeof snapshotId === "string" && snapshotId ? snapshotId : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * #4509: of the snapshots a prune would delete, the ones a consumer can still pick, or null when that can't be told
   * (an unreadable attempt basis, a read that fails), so the caller keeps everything.
   * - A live pool attempt (`reserved` or `issued`) launches from the snapshot its basis names.
   * - A pool comeback (selectComebackSnapshot) picks, for each node, the newest snapshot of any kind that holds it with
   *   exactly one running occupant, and stops at a capture whose recorded occupants conflict. Whatever it stops at for a
   *   node a doomed snapshot holds is kept, so deleting the rest changes no node's choice.
   * - Periodic captures go by their own retention, which doesn't ask what comeback needs. While a node's choice is a
   *   periodic capture, what comeback would pick without the periodic ones is kept too, so it's still there when the
   *   periodic one ages out.
   * - A node that's been removed (`rig remove`) has no pool slot left to ask for its comeback, so it keeps nothing.
   */
  private snapshotsStillNeeded(rigId: string, doomed: readonly string[]): Set<string> | null {
    const doomedIds = new Set(doomed);
    const needed = new Set<string>();
    try {
      const hasSlots = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'seat_pool_slots'").get() !== undefined;
      if (hasSlots) {
        const bases = this.db.prepare(
          "SELECT attempt_basis FROM seat_pool_slots WHERE attempt_state IN ('reserved', 'issued') AND attempt_basis IS NOT NULL",
        ).all() as Array<{ attempt_basis: string }>;
        for (const { attempt_basis } of bases) {
          const basis = JSON.parse(attempt_basis) as { snapshotId?: unknown } | null;
          if (basis && typeof basis.snapshotId === "string" && doomedIds.has(basis.snapshotId)) needed.add(basis.snapshotId);
        }
      }
      const nodes = new Map<string, { nodeId: string; logicalId: string }>();
      for (const id of doomed) {
        const row = this.rowById(id);
        if (!row) continue;
        let data: SnapshotData;
        try { data = decodeStoredSnapshotData(row.data); } catch { continue; } // unreadable: comeback never picks it
        if (!isRestoreUsableSnapshotData(data)) continue;
        for (const node of resolveSnapshotRestoreTopology(data).intendedNodes) {
          nodes.set(`${node.id}\u0000${node.logicalId}`, { nodeId: node.id, logicalId: node.logicalId });
        }
      }
      const nodeExists = this.db.prepare("SELECT 1 FROM nodes WHERE id = ?");
      let looking = [...nodes.values()].filter(({ nodeId }) => nodeExists.get(nodeId))
        .map((node) => ({ ...node, pastPeriodic: false }));
      // Decode each capture once for all nodes still looking. Selecting per node re-decoded the same captures and
      // held the event loop for seconds on a fresh launch with a large history.
      const ids = this.db.prepare("SELECT id FROM snapshots WHERE rig_id = ? ORDER BY created_at DESC, rowid DESC")
        .all(rigId) as Array<{ id: string }>;
      for (const { id } of ids) {
        if (looking.length === 0) break;
        const row = this.rowById(id);
        if (!row) continue;
        let data: SnapshotData;
        try { data = decodeStoredSnapshotData(row.data); } catch { continue; }
        if (!isRestoreUsableSnapshotData(data)) continue;
        const periodic = PERIODIC_KIND.has(row.kind);
        looking = looking.filter((node) => {
          if ((periodic && node.pastPeriodic) || !comebackStopsAt(data, node)) return true;
          if (doomedIds.has(id)) needed.add(id);
          node.pastPeriodic = true;
          return periodic;
        });
      }
    } catch {
      return null;
    }
    return needed;
  }

  private rowById(id: string): SnapshotRow | undefined {
    return this.db.prepare("SELECT * FROM snapshots WHERE id = ?").get(id) as SnapshotRow | undefined;
  }

  private restoreUsableRow(row: SnapshotRow): Snapshot | null {
    let snapshot: Snapshot;
    try { snapshot = this.rowToSnapshot(row); }
    catch (err) {
      if (err instanceof SyntaxError) return null;
      throw err;
    }
    return isRestoreUsableSnapshotData(snapshot.data) ? snapshot : null;
  }

  private rowToSnapshot(row: SnapshotRow): Snapshot {
    const data = decodeStoredSnapshotData(row.data);
    completeOccupantResumeIds(this.db, data);
    return {
      id: row.id,
      rigId: row.rig_id,
      kind: row.kind,
      status: row.status,
      data,
      createdAt: row.created_at,
    };
  }
}

/** Whether comeback chooses this capture or stops at its recorded occupant conflict. */
function comebackStopsAt(data: SnapshotData, { nodeId, logicalId }: { nodeId: string; logicalId: string }): boolean {
  if (!resolveSnapshotRestoreTopology(data).intendedNodes.some((node) => node.id === nodeId && node.logicalId === logicalId)) return false;
  if (resolveActiveSnapshotSession(data, nodeId).kind === "resolved") return true;
  const recorded = data.activeOccupantsByNode?.[nodeId];
  return recorded?.kind === "ambiguous"
    && recorded.candidateIds.filter((cid) => data.sessions.some((s) => s.id === cid && s.nodeId === nodeId && s.status === "running")).length >= 2;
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

export function summarizeSnapshot(snapshot: Snapshot, nowMs: number = Date.now()): RestoreSnapshotSummary {
  return {
    snapshotId: snapshot.id,
    kind: snapshot.kind,
    createdAt: snapshot.createdAt,
    ageMs: Math.max(0, nowMs - parseSqliteUtcMs(snapshot.createdAt)),
  };
}

interface SnapshotRow {
  id: string;
  rig_id: string;
  kind: string;
  status: string;
  data: string;
  created_at: string;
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
