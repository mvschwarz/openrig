import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { ContextMonitor } from "../src/domain/context-monitor.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import type { CodexObservationHome } from "../src/domain/seat-runtime-home.js";

let db: Database.Database;
let home: string;
beforeEach(() => { db = createFullTestDb(); home = mkdtempSync(join(tmpdir(), "context-observation-race-")); });
afterEach(() => { vi.restoreAllMocks(); db.close(); rmSync(home, { recursive: true, force: true }); });

it.each(["replacement", "binding", "unchanged"].flatMap(change => ["unknown", "error"].map(result => ({ change, result }))))(
  "publishes awaited $result only for the current session ($change)", async ({ change, result }) => {
    const repo = new RigRepository(db), registry = new SessionRegistry(db);
    const rig = repo.createRig("fixture"), node = repo.addNode(rig.id, "reader", { runtime: "codex" });
    const name = "reader@fixture", session = registry.registerSession(node.id, name);
    registry.updateStatus(session.id, "running");
    registry.updateBinding(node.id, { tmuxSession: name, tmuxPane: "%1" });
    db.prepare("UPDATE sessions SET resume_token = 'thread' WHERE id = ?").run(session.id);
    let resolve!: (home: CodexObservationHome) => void;
    let reject!: (error: Error) => void;
    const pending = new Promise<CodexObservationHome>((yes, no) => { resolve = yes; reject = no; });
    let enter!: () => void;
    const entered = new Promise<void>(yes => { enter = yes; });
    const store = new ContextUsageStore(db, { stateDir: home,
      resolveCodexObservationHome: () => { enter(); return pending; } });
    const monitor = new ContextMonitor(db, store);
    const poll = monitor.pollOnce(); await entered;
    if (change === "replacement") registry.registerSession(node.id, name);
    if (change === "binding") registry.updateBinding(node.id, { tmuxPane: "%2" });
    // Represents telemetry published by the new/current owner while the old observation waits.
    store.persist(node.id, store.unknownUsage("missing_sidecar"));
    const before = db.prepare("SELECT * FROM context_usage WHERE node_id = ?").get(node.id);
    if (result === "error") reject(Error("fixture capture failed"));
    else resolve({ kind: "unknown" });
    await poll;
    const after = db.prepare("SELECT * FROM context_usage WHERE node_id = ?").get(node.id);
    if (change === "unchanged") {
      expect(store.getForNode(node.id, name).reason).toBe(result === "error" ? "parse_error" : "no_data");
      expect(after).not.toEqual(before);
    } else expect(after).toEqual(before);
  },
);
