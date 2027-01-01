// #5237: manual snapshots are kept until someone prunes them on purpose. The prune keeps the newest N of one rig, shows what it
// would do first, works that out again when it applies, and never removes what a restore or a seat still needs. Real SQLite, the
// real repository, capture and routes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import type { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import type { RigRepository } from "../src/domain/rig-repository.js";
import type { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import type { SnapshotData } from "../src/domain/types.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

const usableData = (rigId: string): SnapshotData => ({
  rig: { id: rigId, name: "r01", createdAt: "2026-12-05", updatedAt: "2026-12-05" }, nodes: [], edges: [], sessions: [], checkpoints: {},
});

/** n rows of one kind for one rig, oldest first, one second apart; `corrupt` rows hold unreadable data. */
function seed(db: Database.Database, rigId: string, kind: string, n: number, corrupt: (i: number) => boolean = () => false): string[] {
  const insert = db.prepare("INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, ?, ?, ?, ?)");
  return Array.from({ length: n }, (_, i) => {
    const id = `${rigId}-${kind}-${String(i).padStart(3, "0")}`;
    const at = new Date(Date.UTC(2026, 11, 5, 0, 0, i)).toISOString().replace("T", " ").slice(0, 19);
    insert.run(id, rigId, kind, corrupt(i) ? "{" : JSON.stringify(usableData(rigId)), at);
    return id;
  });
}

/** Ids newest first, without reading the data, so unreadable rows count too. */
const idsOf = (db: Database.Database, rigId: string, kind = "manual") =>
  (db.prepare("SELECT id FROM snapshots WHERE rig_id = ? AND kind = ? ORDER BY created_at DESC, rowid DESC").all(rigId, kind) as Array<{ id: string }>)
    .map((row) => row.id);

describe("manual snapshot prune (#5237)", () => {
  let db: Database.Database;
  let app: Hono;
  let repo: SnapshotRepository;
  let rigRepo: RigRepository;
  let capture: SnapshotCapture;
  let rigId: string;

  beforeEach(() => {
    db = createFullTestDb();
    const setup = createTestApp(db);
    app = setup.app;
    repo = setup.snapshotRepo;
    rigRepo = setup.rigRepo;
    capture = setup.snapshotCapture;
    rigId = rigRepo.createRig("r01").id;
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); });

  const prune = async (body: unknown, rig = rigId) => {
    const res = await app.request(`/api/rigs/${rig}/snapshots/prune`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const event = (type: string, payload: unknown) => db.prepare("INSERT INTO events (rig_id, type, payload) VALUES (?, ?, ?)")
    .run(rigId, type, typeof payload === "string" ? payload : JSON.stringify(payload));
  const poolAttempt = (state: string, basis: string) => {
    const node = rigRepo.getRig(rigId)!.nodes[0] ?? rigRepo.addNode(rigId, "dev.impl", { role: "worker", runtime: "codex" });
    db.prepare(
      `INSERT OR REPLACE INTO seat_pool_slots (slot_id, model_node_id, slot_number, phase, phase_changed_at, attempt_id, attempt_kind,
         attempt_state, attempt_basis, created_at) VALUES ('slot-1', ?, 1, 'adding', '2026-12-05 00:00:00', 'att-1', 'comeback', ?, ?, '2026-12-05 00:00:00')`,
    ).run(node.id, state, basis);
  };

  describe("what it shows and deletes", () => {
    it("previews by default: names every row to delete and to keep, and changes nothing", async () => {
      const ids = seed(db, rigId, "manual", 5);
      const { status, body } = await prune({ keep: 2 });
      expect(status).toBe(200);
      expect(body).toMatchObject({ rigId, keep: 2, applied: false, counts: { manual: 5, delete: 3, retain: 2, deleted: 0 } });
      expect(body.delete.map((row: { id: string }) => row.id)).toEqual([ids[2], ids[1], ids[0]]);
      expect(body.retain).toEqual([
        { id: ids[4], createdAt: "2026-12-05 00:00:04", reason: "newest" },
        { id: ids[3], createdAt: "2026-12-05 00:00:03", reason: "newest" },
      ]);
      expect(idsOf(db, rigId)).toHaveLength(5);
    });

    it("applying deletes exactly what a preview of the same state named, and reports the actual count", async () => {
      const ids = seed(db, rigId, "manual", 5);
      const preview = await prune({ keep: 2 });
      const applied = await prune({ keep: 2, apply: true });
      expect(applied.body).toMatchObject({ applied: true, counts: { manual: 5, delete: 3, retain: 2, deleted: 3 } });
      expect(applied.body.delete).toEqual(preview.body.delete);
      expect(applied.body.retain).toEqual(preview.body.retain);
      expect(idsOf(db, rigId)).toEqual([ids[4], ids[3]]);
    });

    it("leaves other kinds and other rigs alone", async () => {
      seed(db, rigId, "manual", 3);
      const other = rigRepo.createRig("r02").id;
      seed(db, other, "manual", 3);
      const kinds = ["auto-periodic", "auto-pre-down", "fresh-launch", "handover", "pre_restore"];
      for (const kind of kinds) seed(db, rigId, kind, 3);
      expect((await prune({ keep: 1, apply: true })).body.counts.deleted).toBe(2);
      for (const kind of kinds) expect(idsOf(db, rigId, kind)).toHaveLength(3);
      expect(idsOf(db, other)).toHaveLength(3);
    });

    it("works on a rig whose agents are running", async () => {
      const node = rigRepo.addNode(rigId, "worker", { role: "worker", runtime: "codex" });
      const registry = new SessionRegistry(db);
      registry.updateStatus(registry.registerSession(node.id, "worker@r01").id, "running");
      const captured = Array.from({ length: 4 }, () => capture.captureSnapshot(rigId, "manual").id);
      expect((await prune({ keep: 1, apply: true })).body.counts).toEqual({ manual: 4, delete: 3, retain: 1, deleted: 3 });
      expect(idsOf(db, rigId)).toEqual([captured[3]]);
    });

    it("works on the id of a removed rig, whose snapshots are still kept", async () => {
      const ids = seed(db, rigId, "manual", 3);
      const other = rigRepo.createRig("r02").id;
      seed(db, other, "manual", 3);
      rigRepo.deleteRig(rigId);
      expect((await prune({ keep: 1 })).body.counts).toEqual({ manual: 3, delete: 2, retain: 1, deleted: 0 });
      expect((await prune({ keep: 1, apply: true })).body.counts.deleted).toBe(2);
      expect(idsOf(db, rigId)).toEqual([ids[2]]);
      expect(idsOf(db, other)).toHaveLength(3);
    });

    it("deletes nothing when the rig has no more than N", async () => {
      seed(db, rigId, "manual", 2);
      expect((await prune({ keep: 2, apply: true })).body.counts).toEqual({ manual: 2, delete: 0, retain: 2, deleted: 0 });
      expect((await prune({ keep: 5, apply: true })).body.counts).toEqual({ manual: 2, delete: 0, retain: 2, deleted: 0 });
    });

    it("manual snapshots are still kept when nobody prunes them", () => {
      rigRepo.addNode(rigId, "worker", { role: "worker", runtime: "codex" });
      for (let i = 0; i < 15; i++) capture.captureSnapshot(rigId, "manual");
      expect(idsOf(db, rigId)).toHaveLength(15);
    });
  });

  describe("what it never deletes", () => {
    it("keeps the newest snapshot that can be restored when none of the newest N can", async () => {
      const ids = seed(db, rigId, "manual", 6, (i) => i >= 3); // 0-2 usable, 3-5 unreadable
      const { body } = await prune({ keep: 2, apply: true });
      expect(body.counts).toEqual({ manual: 6, delete: 3, retain: 3, deleted: 3 });
      expect(body.retain[2]).toMatchObject({ id: ids[2], reason: "newest_restore_usable" });
      expect(repo.findLatestRestoreUsable(rigId)?.id).toBe(ids[2]);
    });

    it("keeps the snapshot a seat would come back from", async () => {
      const node = rigRepo.addNode(rigId, "worker", { role: "worker", runtime: "codex" });
      const registry = new SessionRegistry(db);
      const session = registry.registerSession(node.id, "worker@r01");
      registry.updateStatus(session.id, "running");
      const source = capture.captureSnapshot(rigId, "manual");
      registry.updateStatus(session.id, "exited");
      for (let i = 0; i < 4; i++) capture.captureSnapshot(rigId, "manual");
      const { body } = await prune({ keep: 2, apply: true });
      expect(body.counts).toEqual({ manual: 5, delete: 2, retain: 3, deleted: 2 });
      expect(body.retain[2]).toMatchObject({ id: source.id, reason: "seat_comeback" });
      expect(repo.selectComebackSnapshot(rigId, node.id, node.logicalId).chosen?.id).toBe(source.id);
    });

    it("keeps the snapshot a running pool attempt names, until the attempt settles", async () => {
      const ids = seed(db, rigId, "manual", 4);
      poolAttempt("issued", JSON.stringify({ snapshotId: ids[0] }));
      const held = await prune({ keep: 1, apply: true });
      expect(held.body.retain).toMatchObject([{ id: ids[3], reason: "newest" }, { id: ids[0], reason: "seat_comeback" }]);
      poolAttempt("settled", JSON.stringify({ snapshotId: ids[0] }));
      expect((await prune({ keep: 1, apply: true })).body.counts.deleted).toBe(1);
      expect(idsOf(db, rigId)).toEqual([ids[3]]);
    });

    it("keeps the snapshot the rig's latest restore ran from, finished or not, until a later restore", async () => {
      const ids = seed(db, rigId, "manual", 4);
      event("restore.started", { type: "restore.started", rigId, snapshotId: ids[1] });
      event("restore.completed", { type: "restore.completed", rigId, snapshotId: ids[1] });
      event("restore.started", { type: "restore.started", rigId, snapshotId: ids[0] });
      const held = await prune({ keep: 1, apply: true });
      expect(held.body.retain).toMatchObject([{ id: ids[3], reason: "newest" }, { id: ids[0], reason: "restore_attempt" }]);
      expect(idsOf(db, rigId)).toEqual([ids[3], ids[0]]);
      event("restore.completed", { type: "restore.completed", rigId, snapshotId: ids[0] });
      expect((await prune({ keep: 1, apply: true })).body.counts.deleted).toBe(0);
      expect(idsOf(db, rigId)).toEqual([ids[3], ids[0]]);
      event("restore.started", { type: "restore.started", rigId, snapshotId: ids[3] });
      expect((await prune({ keep: 1, apply: true })).body.counts.deleted).toBe(1);
      expect(idsOf(db, rigId)).toEqual([ids[3]]);
    });

    it("an unfinished restore from an older snapshot doesn't cost the newest restore-usable one", async () => {
      const ids = seed(db, rigId, "manual", 5, (i) => i === 4); // only the newest is unreadable
      event("restore.started", { type: "restore.started", rigId, snapshotId: ids[0] });
      const { body } = await prune({ keep: 1, apply: true });
      expect(body.retain).toMatchObject([
        { id: ids[4], reason: "newest" }, { id: ids[3], reason: "newest_restore_usable" }, { id: ids[0], reason: "restore_attempt" },
      ]);
    });
  });

  describe("checking again when it applies", () => {
    it("keeps a snapshot that came into use after the preview offered to delete it", async () => {
      const ids = seed(db, rigId, "manual", 4);
      const preview = await prune({ keep: 1 });
      expect(preview.body.delete.map((row: { id: string }) => row.id)).toContain(ids[0]);
      event("restore.started", { type: "restore.started", rigId, snapshotId: ids[0] });
      expect((await prune({ keep: 1, apply: true })).body.counts).toEqual({ manual: 4, delete: 2, retain: 2, deleted: 2 });
      expect(idsOf(db, rigId)).toEqual([ids[3], ids[0]]);
    });

    it("takes no ids: a body that names snapshots, as an old preview does, changes nothing about the choice", async () => {
      const ids = seed(db, rigId, "manual", 3);
      await prune({ keep: 2, apply: true, delete: [{ id: ids[2] }], ids: [ids[1]] });
      expect(idsOf(db, rigId)).toEqual([ids[2], ids[1]]);
    });

    it("holds the write lock from the check to the delete, so another writer can't get in between", () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-prune-"));
      const file = path.join(directory, "openrig.sqlite");
      const node = rigRepo.addNode(rigId, "worker", { role: "worker", runtime: "codex" });
      const registry = new SessionRegistry(db);
      registry.updateStatus(registry.registerSession(node.id, "worker@r01").id, "running");
      for (let i = 0; i < 3; i++) capture.captureSnapshot(rigId, "manual");
      db.prepare("VACUUM INTO ?").run(file);
      const own = createDb(file);
      const other = createDb(file);
      other.pragma("busy_timeout = 0");
      try {
        const fileRepo = new SnapshotRepository(own);
        const parse = JSON.parse.bind(JSON);
        const outcomes: string[] = [];
        // The check decodes the captures, so each decode is a moment inside it.
        vi.spyOn(JSON, "parse").mockImplementation((...args) => {
          try { other.prepare("UPDATE rigs SET name = name").run(); outcomes.push("written"); }
          catch (err) { outcomes.push((err as { code?: string }).code ?? "?"); }
          return parse(...args);
        });
        expect(fileRepo.pruneManualSnapshots(rigId, 1, { apply: false })?.deleted).toBe(0);
        expect(new Set(outcomes)).toEqual(new Set(["written"]));
        outcomes.length = 0;
        expect(fileRepo.pruneManualSnapshots(rigId, 1, { apply: true })?.deleted).toBe(2);
        expect(new Set(outcomes)).toEqual(new Set(["SQLITE_BUSY"]));
      } finally {
        other.close();
        own.close();
        fs.rmSync(directory, { recursive: true, force: true });
      }
    });
  });

  describe("when it can't tell, or can't delete", () => {
    it.each([
      ["a pool attempt's basis", () => poolAttempt("issued", "{")],
      ["the latest restore's record", () => event("restore.started", "{")],
      ["which snapshot the latest restore used", () => event("restore.started", { type: "restore.started" })],
    ])("deletes nothing and says so when it can't read %s, in the preview too", async (_what, breakIt) => {
      seed(db, rigId, "manual", 4);
      breakIt();
      for (const apply of [false, true]) {
        const { status, body } = await prune({ keep: 1, apply });
        expect(status).toBe(409);
        expect(body.code).toBe("snapshot_dependencies_unreadable");
        expect(body.error).toContain("nothing was deleted");
        expect(idsOf(db, rigId)).toHaveLength(4);
      }
    });

    it("a delete that fails leaves every snapshot in place", async () => {
      const ids = seed(db, rigId, "manual", 4);
      db.exec(`CREATE TRIGGER stop_prune BEFORE DELETE ON snapshots WHEN OLD.id = '${ids[0]}' BEGIN SELECT RAISE(ABORT, 'stopped'); END`);
      const { status, body } = await prune({ keep: 1, apply: true });
      expect(status).toBe(500);
      expect(body.code).toBe("snapshot_prune_failed");
      expect(idsOf(db, rigId)).toHaveLength(4);
    });

    it.each([[{}], [{ keep: 0 }], [{ keep: -1 }], [{ keep: 1.5 }], [{ keep: "2" }], [null], [{ keep: 1, apply: "yes" }], [{ keep: 1, apply: 1 }]])(
      "refuses %j", async (body) => {
        seed(db, rigId, "manual", 3);
        expect((await prune(body)).status).toBe(400);
        expect(idsOf(db, rigId)).toHaveLength(3);
      });

    it("refuses a rig that doesn't exist", async () => {
      expect(await prune({ keep: 1, apply: true }, "no-such-rig")).toMatchObject({ status: 404, body: { code: "rig_not_found" } });
    });
  });
});
