// Event snapshots (a fresh launch, a handover commit, a runtime or provider switch, a rehydrate, a restore's undo point) are kept
// by kind, as periodic ones are,
// so a busy team's database doesn't grow with every launch. A restore still finds the newest usable snapshot of each kind,
// and an explicit choice of a pruned one says plainly that it's gone. Real SQLite, the real repository and capture.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { CheckpointStore } from "../src/domain/checkpoint-store.js";
import * as snapshots from "../src/domain/snapshot-repository.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import type { SnapshotData } from "../src/domain/types.js";

/** The six event kinds, named here so a build without them still loads this file and fails on behaviour. The rehydrate
 *  capture and a restore's undo point joined the four in #4826: each is a whole rig snapshot taken at an event. */
const KINDS = ["auto-rehydrate", "fresh-launch", "handover", "pre_restore", "provider-switch", "runtime-switch"];
const usableData = (rigId: string): SnapshotData => ({
  rig: { id: rigId, name: "r01", createdAt: "2026-12-05", updatedAt: "2026-12-05" }, nodes: [], edges: [], sessions: [], checkpoints: {},
});

describe("event snapshots are kept by kind", () => {
  let db: Database.Database;
  let repo: SnapshotRepository;
  beforeEach(() => { db = createFullTestDb(); repo = new SnapshotRepository(db); });
  afterEach(() => db.close());

  /** n rows of one kind for one rig, oldest first, one second apart; `corrupt` rows hold unreadable data. */
  function seed(rigId: string, kind: string, n: number, corrupt: (i: number) => boolean = () => false): string[] {
    const insert = db.prepare("INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, ?, ?, ?, ?)");
    return Array.from({ length: n }, (_, i) => {
      const id = `${rigId}-${kind}-${String(i).padStart(3, "0")}`;
      const at = new Date(Date.UTC(2026, 11, 5, 0, 0, i)).toISOString().replace("T", " ").slice(0, 19);
      insert.run(id, rigId, kind, corrupt(i) ? "{" : JSON.stringify(usableData(rigId)), at);
      return id;
    });
  }
  const idsOf = (rigId: string, kind: string) => repo.listSnapshots(rigId, { kind }).map((s) => s.id);

  it("covers the six event kinds, keeping ten of each", () => {
    expect([...(snapshots.EVENT_SNAPSHOT_KINDS ?? [])].sort()).toEqual(KINDS);
    expect(snapshots.EVENT_SNAPSHOT_KEEP).toBe(10);
  });

  it("keeps the newest of the kind for this rig, and leaves other kinds and other rigs alone", () => {
    const ids = seed("rig-1", "fresh-launch", 14);
    const periodic = seed("rig-1", "auto-periodic", 3);
    const manual = seed("rig-1", "manual", 2);
    const otherRig = seed("rig-2", "fresh-launch", 12);
    expect(repo.pruneSnapshotsByKindKeepingUsable("rig-1", "fresh-launch", 10)).toBe(4);
    expect(idsOf("rig-1", "fresh-launch")).toEqual(ids.slice(4).reverse());
    expect(idsOf("rig-1", "auto-periodic")).toEqual(periodic.slice().reverse());
    expect(idsOf("rig-1", "manual")).toEqual(manual.slice().reverse());
    expect(idsOf("rig-2", "fresh-launch")).toEqual(otherRig.slice().reverse());
    expect(repo.pruneSnapshotsByKindKeepingUsable("rig-1", "fresh-launch", 10)).toBe(0);
  });

  it("never removes the kind's newest restore-usable snapshot, even when every newer one is unreadable", () => {
    const ids = seed("rig-1", "handover", 6, (i) => i >= 3); // 0-2 usable, 3-5 unreadable
    expect(repo.pruneSnapshotsByKindKeepingUsable("rig-1", "handover", 2)).toBe(3);
    // Read the ids straight from the table: listing parses every row, and two of these are unreadable on purpose.
    const left = (db.prepare("SELECT id FROM snapshots WHERE rig_id = 'rig-1' AND kind = 'handover'").all() as Array<{ id: string }>).map((r) => r.id);
    expect(left.sort()).toEqual([ids[2], ids[4], ids[5]].sort());
    expect(repo.findLatestRestoreUsable("rig-1")?.id).toBe(ids[2]);
  });

  // #4509 F2: a live pool attempt launches from the snapshot its basis names, so the prune keeps it until the attempt settles.
  it("keeps a snapshot a live pool attempt names, until the attempt settles; an unreadable basis keeps everything", () => {
    const rigRepo = new RigRepository(db);
    const rig = rigRepo.createRig("pool-rig");
    const model = rigRepo.addNode(rig.id, "dev.impl", { role: "worker", runtime: "codex" });
    const ids = seed(rig.id, "runtime-switch", 12);
    const slot = (state: string, basis: string) => db.prepare(
      `INSERT OR REPLACE INTO seat_pool_slots (slot_id, model_node_id, slot_number, phase, phase_changed_at, attempt_id, attempt_kind,
         attempt_state, attempt_basis, created_at) VALUES ('slot-1', ?, 1, 'adding', '2026-12-05 00:00:00', 'att-1', 'comeback', ?, ?, '2026-12-05 00:00:00')`,
    ).run(model.id, state, basis);
    slot("issued", "{");
    expect(repo.pruneSnapshotsByKindKeepingUsable(rig.id, "runtime-switch", 10)).toBe(0);
    slot("issued", JSON.stringify({ snapshotId: ids[0] }));
    expect(repo.pruneSnapshotsByKindKeepingUsable(rig.id, "runtime-switch", 10)).toBe(1);
    expect(repo.selectRestoreUsable(rig.id, ids[0]!)).toMatchObject({ ok: true });
    expect(repo.selectRestoreUsable(rig.id, ids[1]!)).toMatchObject({ ok: false, code: "snapshot_not_found" });
    slot("settled", JSON.stringify({ snapshotId: ids[0] }));
    expect(repo.pruneSnapshotsByKindKeepingUsable(rig.id, "runtime-switch", 10)).toBe(1);
    expect(repo.selectRestoreUsable(rig.id, ids[0]!)).toMatchObject({ ok: false, code: "snapshot_not_found" });
  });

  it("an explicit choice of a pruned snapshot says it's gone; a kept one still restores", () => {
    const ids = seed("rig-1", "runtime-switch", 12);
    repo.pruneSnapshotsByKindKeepingUsable("rig-1", "runtime-switch", 10);
    expect(repo.selectRestoreUsable("rig-1", ids[0]!)).toMatchObject({ ok: false, code: "snapshot_not_found" });
    expect(repo.selectRestoreUsable("rig-1", ids[11]!)).toMatchObject({ ok: true });
  });

  describe("through capture", () => {
    let capture: SnapshotCapture;
    let rigId: string;
    beforeEach(() => {
      const rigRepo = new RigRepository(db);
      capture = new SnapshotCapture({ db, rigRepo, sessionRegistry: new SessionRegistry(db), eventBus: new EventBus(db),
        snapshotRepo: repo, checkpointStore: new CheckpointStore(db) });
      const rig = rigRepo.createRig("r01");
      rigRepo.addNode(rig.id, "worker", { role: "worker", runtime: "codex" });
      rigId = rig.id;
    });

    it.each(KINDS)("a %s capture keeps that kind's newest ten, and the newest is the one a restore picks", (kind) => {
      for (let i = 0; i < 13; i++) capture.captureSnapshot(rigId, kind);
      const kept = idsOf(rigId, kind);
      expect(kept).toHaveLength(10);
      expect(repo.findLatestRestoreUsable(rigId)?.id).toBe(kept[0]);
    });

    it("periodic, manual and other captures keep their own retention (none here)", () => {
      for (let i = 0; i < 12; i++) capture.captureSnapshot(rigId, "manual");
      for (let i = 0; i < 12; i++) capture.captureSnapshot(rigId, "auto-periodic");
      expect(idsOf(rigId, "manual")).toHaveLength(12);
      expect(idsOf(rigId, "auto-periodic")).toHaveLength(12); // the periodic scheduler prunes these, not capture
    });

    // #4509 F1: a comeback picks the newest snapshot that holds the node with one running occupant. Ten later captures with
    // the node present but its occupant gone are still restore-usable, and the prune keeps the one comeback still needs.
    it("keeps the snapshot a pool comeback would pick when later captures have no running occupant", () => {
      const registry = new SessionRegistry(db);
      const node = new RigRepository(db).getRig(rigId)!.nodes[0]!;
      const session = registry.registerSession(node.id, "worker@r01");
      registry.updateStatus(session.id, "running");
      const s0 = capture.captureSnapshot(rigId, "runtime-switch");
      expect(repo.selectComebackSnapshot(rigId, node.id, node.logicalId).chosen?.id).toBe(s0.id);
      registry.updateStatus(session.id, "exited");
      for (let i = 0; i < 10; i++) capture.captureSnapshot(rigId, "runtime-switch");
      const kept = idsOf(rigId, "runtime-switch");
      expect(kept).toHaveLength(11);
      expect(kept).toContain(s0.id);
      expect(repo.selectComebackSnapshot(rigId, node.id, node.logicalId).chosen?.id).toBe(s0.id);
      // Once a later capture holds a running occupant, comeback picks that one, and the next prune lets S0 go.
      const next = registry.registerSession(node.id, "worker@r01");
      registry.updateStatus(next.id, "running");
      const s11 = capture.captureSnapshot(rigId, "runtime-switch");
      expect(repo.selectComebackSnapshot(rigId, node.id, node.logicalId).chosen?.id).toBe(s11.id);
      expect(idsOf(rigId, "runtime-switch")).not.toContain(s0.id);
      expect(idsOf(rigId, "runtime-switch")).toHaveLength(10);
    });

    it("keeps different doomed comeback stops for multiple nodes without decoding the history per node", () => {
      const rigRepo = new RigRepository(db);
      const registry = new SessionRegistry(db);
      const first = rigRepo.getRig(rigId)!.nodes[0]!;
      const second = rigRepo.addNode(rigId, "other", { role: "worker", runtime: "codex" });
      const unused = capture.captureSnapshot(rigId, "runtime-switch");
      const firstSession = registry.registerSession(first.id, "worker@r01");
      registry.updateStatus(firstSession.id, "running");
      const firstStop = capture.captureSnapshot(rigId, "runtime-switch");
      registry.updateStatus(firstSession.id, "exited");
      const secondSession = registry.registerSession(second.id, "other@r01");
      registry.updateStatus(secondSession.id, "running");
      const secondStop = capture.captureSnapshot(rigId, "runtime-switch");
      registry.updateStatus(secondSession.id, "exited");
      const newest = capture.captureSnapshot(rigId, "runtime-switch");
      expect(repo.selectComebackSnapshot(rigId, first.id, first.logicalId).chosen?.id).toBe(firstStop.id);
      expect(repo.selectComebackSnapshot(rigId, second.id, second.logicalId).chosen?.id).toBe(secondStop.id);

      const stored = db.prepare("SELECT data FROM snapshots WHERE rig_id = ?").all(rigId) as Array<{ data: string }>;
      const parse = vi.spyOn(JSON, "parse");
      try {
        expect(repo.pruneSnapshotsByKindKeepingUsable(rigId, "runtime-switch", 1)).toBe(1);
        // One decode to collect doomed nodes (or check the keeper), and at most one more for the shared search.
        for (const { data } of stored) {
          expect(parse.mock.calls.filter(([json]) => json === data).length).toBeLessThanOrEqual(2);
        }
      } finally { parse.mockRestore(); }
      expect(idsOf(rigId, "runtime-switch")).toEqual([newest.id, secondStop.id, firstStop.id]);
      expect(repo.getSnapshot(unused.id)).toBeNull();
    });

    it.each(["running", "detached"])("a recorded ambiguity with a %s second candidate keeps the conflict only when both candidates ran", (status) => {
      const registry = new SessionRegistry(db);
      const node = new RigRepository(db).getRig(rigId)!.nodes[0]!;
      const session = registry.registerSession(node.id, "worker@r01");
      registry.updateStatus(session.id, "running");
      const resolved = capture.captureSnapshot(rigId, "runtime-switch");
      const data = structuredClone(resolved.data);
      const candidateId = `${session.id}-other`;
      data.sessions.push({ ...data.sessions[0]!, id: candidateId, sessionName: "other@r01", status });
      data.activeOccupantsByNode = { [node.id]: { kind: "ambiguous", candidateIds: [session.id, candidateId] } };
      data.activeSessionIdByNode = { [node.id]: null };
      const ambiguous = repo.createSnapshot(rigId, "runtime-switch", data);
      registry.updateStatus(session.id, "exited");
      const newest = capture.captureSnapshot(rigId, "runtime-switch");
      const kept = status === "running" ? ambiguous : resolved;
      const pruned = status === "running" ? resolved : ambiguous;
      const selection = repo.selectComebackSnapshot(rigId, node.id, node.logicalId);
      if (status === "running") {
        expect(selection.chosen).toBeNull();
        expect(selection.conflict?.snapshotId).toBe(ambiguous.id);
      } else {
        expect(selection.chosen?.id).toBe(resolved.id);
        expect(selection.conflict).toBeUndefined();
      }
      expect(repo.pruneSnapshotsByKindKeepingUsable(rigId, "runtime-switch", 1)).toBe(1);
      expect(idsOf(rigId, "runtime-switch")).toEqual([newest.id, kept.id]);
      expect(repo.getSnapshot(pruned.id)).toBeNull();
    });

    // Periodic captures go by the periodic scheduler's own retention, which doesn't ask what comeback needs. While comeback's
    // choice for a node is a periodic capture, the event capture it would fall back to stays, through both retentions.
    it("keeps the event capture comeback falls back to while its choice is a periodic capture that can age out", () => {
      const registry = new SessionRegistry(db);
      const node = new RigRepository(db).getRig(rigId)!.nodes[0]!;
      const session = registry.registerSession(node.id, "worker@r01");
      registry.updateStatus(session.id, "running");
      const event = capture.captureSnapshot(rigId, "fresh-launch");
      const olderPeriodic = capture.captureSnapshot(rigId, "auto-periodic");
      const periodic = capture.captureSnapshot(rigId, "auto-periodic");
      expect(repo.selectComebackSnapshot(rigId, node.id, node.logicalId).chosen?.id).toBe(periodic.id);
      registry.updateStatus(session.id, "exited");
      // Ten fresh launches (each capture prunes its kind), then ten periodic captures put both running periodics past retention.
      for (let i = 0; i < 10; i++) capture.captureSnapshot(rigId, "fresh-launch");
      expect(idsOf(rigId, "fresh-launch")).toContain(event.id);
      for (let i = 0; i < 10; i++) capture.captureSnapshot(rigId, "auto-periodic");
      expect(repo.pruneSnapshotsByKindKeepingUsable(rigId, "auto-periodic", 10)).toBe(1);
      expect(idsOf(rigId, "auto-periodic")).toContain(periodic.id);
      expect(idsOf(rigId, "auto-periodic")).not.toContain(olderPeriodic.id);
      expect(idsOf(rigId, "fresh-launch")).toContain(event.id);
      repo.pruneSnapshotsByKind(rigId, "auto-periodic", 10); // the periodic scheduler can still age out the chosen source
      expect(idsOf(rigId, "auto-periodic")).not.toContain(periodic.id);
      expect(repo.selectComebackSnapshot(rigId, node.id, node.logicalId).chosen?.id).toBe(event.id);
    });

    it("keeps no comeback source for a node that's been removed", () => {
      const rigRepo = new RigRepository(db);
      const registry = new SessionRegistry(db);
      const removed = rigRepo.addNode(rigId, "gone", { role: "worker", runtime: "codex" });
      const session = registry.registerSession(removed.id, "gone@r01");
      registry.updateStatus(session.id, "running");
      const s0 = capture.captureSnapshot(rigId, "runtime-switch");
      registry.updateStatus(session.id, "exited");
      for (let i = 0; i < 10; i++) capture.captureSnapshot(rigId, "runtime-switch");
      expect(idsOf(rigId, "runtime-switch")).toContain(s0.id); // still this node's comeback source
      rigRepo.deleteNode(removed.id);
      capture.captureSnapshot(rigId, "runtime-switch");
      expect(idsOf(rigId, "runtime-switch")).not.toContain(s0.id);
      expect(idsOf(rigId, "runtime-switch")).toHaveLength(10);
    });

    it("a prune that fails never costs the capture", () => {
      const original = repo.pruneSnapshotsByKindKeepingUsable.bind(repo);
      repo.pruneSnapshotsByKindKeepingUsable = () => { throw new Error("prune failed (test)"); };
      const snap = capture.captureSnapshot(rigId, "fresh-launch");
      expect(repo.getSnapshot(snap.id)).not.toBeNull();
      repo.pruneSnapshotsByKindKeepingUsable = original;
    });
  });
});
