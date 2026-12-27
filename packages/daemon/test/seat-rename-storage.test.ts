import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { readSeatContext } from "../src/domain/seat-context.js";
import { ensureSeatSkillPlugin, recordSeatSkillWrite, seatSkillPaths } from "../src/domain/seat-skill-storage.js";
import { reserveSeatStorage } from "../src/domain/seat-storage-key.js";

describe("a renamed seat's node-owned skill storage", () => {
  let db: Database.Database, home: string, rigs: RigRepository, sessions: SessionRegistry;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "rename-skills-"));
    vi.stubEnv("OPENRIG_HOME", home);
    db = cloneAllMigrationsTestDb(); rigs = new RigRepository(db); sessions = new SessionRegistry(db);
  });
  afterEach(() => { db.close(); vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); });
  const put = (file: string, bytes: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes); };

  it.each([false, true])("cleans the original storage after deleting a renamed seat (live=%s)", async live => {
    const rig = rigs.createRig("demo");
    const node = rigs.addNode(rig.id, "dev.maker", { runtime: "claude-code" });
    reserveSeatStorage(db, node.id);
    db.prepare("UPDATE nodes SET logical_id='build.maker' WHERE id=?").run(node.id);
    const owned = seatSkillPaths({ rigId: rig.id, logicalId: "build.maker", storageKey: "dev.maker", runtime: "claude-code" });
    ensureSeatSkillPlugin(owned);
    const source = path.join(home, "source", "SKILL.md"), dest = path.join(owned.skillsRoot, "only-this-seat", "SKILL.md");
    put(source, "skill"); put(dest, "skill"); recordSeatSkillWrite(owned.skillsRoot, dest, source, "skill");
    if (live) sessions.updateStatus(sessions.registerSession(node.id, "build-maker@demo").id, "running");
    const tmux = new TmuxAdapter(async () => { throw new Error("No native tmux in this fixture"); });
    vi.spyOn(tmux, "probeSession").mockResolvedValue({ state: "absent" });
    const eventBus = new EventBus(db);
    const capture = new SnapshotCapture({ db, rigRepo: rigs, sessionRegistry: sessions,
      snapshotRepo: new SnapshotRepository(db), checkpointStore: new CheckpointStore(db), eventBus });
    const result = await new RigTeardownOrchestrator({ db, rigRepo: rigs, sessionRegistry: sessions, eventBus,
      tmuxAdapter: tmux, snapshotCapture: capture }).teardown(rig.id, { delete: true, snapshot: false, force: true });
    expect(result).toMatchObject({ deleted: true, errors: [] });
    expect(fs.existsSync(owned.root)).toBe(false);
  });

  it("reports each stopped seat's own retained projections after the old name is reused", () => {
    const rig = rigs.createRig("demo");
    const original = rigs.addNode(rig.id, "dev.maker", { runtime: "claude-code", cwd: home });
    reserveSeatStorage(db, original.id);
    db.prepare("UPDATE nodes SET logical_id='build.maker' WHERE id=?").run(original.id);
    const later = rigs.addNode(rig.id, "dev.maker", { runtime: "claude-code", cwd: home });
    reserveSeatStorage(db, later.id, true);
    for (const [node, id] of [[original, "original-skill"], [later, "later-skill"]] as const) {
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')").run(node.id);
      const key = rigs.getRig(rig.id)!.nodes.find(n => n.id === node.id)!.seatStorageKey;
      const kept = seatSkillPaths({ rigId: rig.id, logicalId: node.logicalId, storageKey: key, runtime: "claude-code" });
      const source = path.join(home, "source", id, "SKILL.md");
      put(source, `---\nname: ${id}\ndescription: This seat's skill.\n---\nbody\n`);
      put(kept.projectionsPath, JSON.stringify({ files: { [path.join(kept.skillsRoot, id, "SKILL.md")]: { source } } }));
    }
    const skillTitles = (logicalId: string) => readSeatContext(db, rig.id, logicalId)!.pieces.filter(p => p.channel === "skills").map(p => p.title);
    expect(skillTitles("build.maker")).toEqual(["openrig:original-skill"]);
    expect(skillTitles("dev.maker")).toEqual(["openrig:later-skill"]);
  });
});
