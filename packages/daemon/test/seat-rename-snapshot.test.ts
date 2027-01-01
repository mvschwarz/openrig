import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";

describe("damaged snapshots at rename normalization", () => {
  let db: Database.Database;
  beforeEach(() => { db = cloneAllMigrationsTestDb(); });
  afterEach(() => { db.close(); vi.restoreAllMocks(); });

  it.each([null, {}, { rig: { id: "placeholder" } }, { rig: { id: "placeholder" }, nodes: [null], edges: [], sessions: [], checkpoints: {} }])(
    "returns the existing unusable-snapshot refusal without launching for %j", async damaged => {
      const rigRepo = new RigRepository(db), sessionRegistry = new SessionRegistry(db), eventBus = new EventBus(db);
      const snapshotRepo = new SnapshotRepository(db), checkpointStore = new CheckpointStore(db);
      const rig = rigRepo.createRig("demo");
      const saved = rigRepo.getRig(rig.id)!;
      const snapshot = snapshotRepo.createSnapshot(rig.id, "manual", { rig: saved.rig, nodes: [], edges: [], sessions: [], checkpoints: {} });
      db.prepare("UPDATE snapshots SET data=? WHERE id=?").run(JSON.stringify(damaged), snapshot.id);
      const tmux = new TmuxAdapter(async () => { throw new Error("No native process is used"); });
      const create = vi.spyOn(tmux, "createSession");
      const snapshotCapture = new SnapshotCapture({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, checkpointStore });
      const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux });
      const restore = new RestoreOrchestrator({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, snapshotCapture,
        checkpointStore, nodeLauncher, tmuxAdapter: tmux, claudeResume: new ClaudeResumeAdapter(tmux), codexResume: new CodexResumeAdapter(tmux) });
      await expect(restore.restore(snapshot.id)).resolves.toMatchObject({ ok: false, code: "snapshot_unusable" });
      expect(create).not.toHaveBeenCalled();
      expect(db.prepare("SELECT data FROM snapshots WHERE id=?").get(snapshot.id)).toEqual({ data: JSON.stringify(damaged) });
    });
});
