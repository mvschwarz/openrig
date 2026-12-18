import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore, WINDOW_KEY_SQL } from "../src/domain/agent-activity-store.js";
import { eventsNodeTypeIndexSchema } from "../src/db/migrations/047_events_node_type_index.js";
import { noteEventsRewritten } from "../src/domain/event-rewrites.js";
import { PRUNABLE_EVENT_TYPES } from "../src/domain/queue-retention.js";

const NOW = new Date("2026-04-24T12:00:00.000Z");

// A node's window of newest hook records is read once per window: the nodes view asks for it per node on every call.
describe("AgentActivityStore window memo", () => {
  let db: Database.Database;
  let windowReads: number;
  let live: string | null;
  let failKey: boolean;

  beforeEach(() => {
    db = createFullTestDb();
    windowReads = 0;
    live = "gen-1";
    failKey = false;
    const prepare = db.prepare.bind(db);
    (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
      if (sql.includes("json_extract(payload, '$.activity.eventAt')")) windowReads++;
      if (failKey && sql === WINDOW_KEY_SQL) throw new Error("key read failed");
      return prepare(sql);
    }) as typeof db.prepare;
  });
  afterEach(() => db.close());

  function seed() {
    const rigRepo = new RigRepository(db);
    const sessions = new SessionRegistry(db);
    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, "dev.qa", { runtime: "codex" });
    const sessionName = "dev-qa@test-rig";
    const session = sessions.registerSession(node.id, sessionName);
    sessions.updateStatus(session.id, "running");
    sessions.updateBinding(node.id, { tmuxSession: sessionName, attachmentType: "tmux" });
    const store = new AgentActivityStore({ db, eventBus: new EventBus(db), now: () => NOW, resolveOccupantGeneration: () => live });
    const post = (hookEvent: string, sourceSequence: number, occurredAt: string, generation = "gen-1") =>
      store.recordHookEvent({ runtime: "codex", sessionName, hookEvent, sourceSequence, occurredAt, generation });
    const latest = () => store.getLatestForNode({ nodeId: node.id, sessionName, now: NOW, order: "source" });
    return { node, sessionName, store, post, latest };
  }

  it("reuses an unchanged window and reads it again after a fresh insert", () => {
    const { post, latest } = seed();
    post("UserPromptSubmit", 1, "2026-04-24T11:59:00.000Z");
    expect(latest()).toMatchObject({ rawEvent: "UserPromptSubmit" });
    expect(latest()).toMatchObject({ rawEvent: "UserPromptSubmit" });
    expect(windowReads).toBe(1);
    post("Stop", 2, "2026-04-24T11:59:30.000Z");
    expect(latest()).toMatchObject({ rawEvent: "Stop" });
    expect(windowReads).toBe(2);
  });

  it("arrival reads recheck time and occupant and observe a new event", () => {
    const { node, sessionName, store, post } = seed();
    post("UserPromptSubmit", 1, "2026-04-24T11:59:00.000Z");
    const latest = (now = NOW) => store.getLatestForNode({ nodeId: node.id, sessionName, now, order: "arrival" });
    expect(latest()).toMatchObject({ rawEvent: "UserPromptSubmit", stale: false });
    expect(latest()).toMatchObject({ rawEvent: "UserPromptSubmit", stale: false });
    expect(latest(new Date("2026-04-24T12:10:00.000Z"))).toMatchObject({ stale: true });
    live = "gen-2";
    expect(latest()).toMatchObject({ reason: "generation_mismatch" });
    live = "gen-1";
    post("Stop", 2, "2026-04-24T11:59:30.000Z");
    expect(latest()).toMatchObject({ rawEvent: "Stop" });
  });

  it("arrival reads observe a noted rewrite and deletion, and never retain rolled-back rows", () => {
    const { node, sessionName, store, post } = seed();
    const latest = () => store.getLatestForNode({ nodeId: node.id, sessionName, now: NOW, order: "arrival" });
    post("UserPromptSubmit", 1, "2026-04-24T11:59:00.000Z");
    expect(latest()).toMatchObject({ rawEvent: "UserPromptSubmit" });
    db.prepare("UPDATE events SET payload = json_set(payload, '$.activity.rawEvent', 'Erased') WHERE node_id = ? AND type = 'agent.activity'").run(node.id);
    noteEventsRewritten();
    expect(latest()).toMatchObject({ rawEvent: "Erased" });
    post("Stop", 2, "2026-04-24T11:59:30.000Z");
    const newest = latest()!;
    expect(newest.rawEvent).toBe("Stop");
    db.prepare("DELETE FROM events WHERE seq = ?").run(newest.eventSeq);
    noteEventsRewritten();
    expect(latest()).toMatchObject({ rawEvent: "Erased" });
    expect(() => db.transaction(() => {
      post("Stop", 3, "2026-04-24T11:59:45.000Z");
      expect(latest()).toMatchObject({ rawEvent: "Stop" });
      throw new Error("roll back");
    })()).toThrow("roll back");
    post("PermissionRequest", 3, "2026-04-24T11:59:45.000Z");
    expect(latest()).toMatchObject({ rawEvent: "PermissionRequest" });
  });

  it("keeps the emitter's order when an older record arrives after the window was read", () => {
    const { post, latest } = seed();
    post("Stop", 2, "2026-04-24T11:59:30.000Z");
    expect(latest()).toMatchObject({ rawEvent: "Stop" });
    post("UserPromptSubmit", 1, "2026-04-24T11:59:00.000Z");
    expect(latest()).toMatchObject({ rawEvent: "Stop" });
    post("UserPromptSubmit", 3, "2026-04-24T11:59:45.000Z");
    expect(latest()).toMatchObject({ rawEvent: "UserPromptSubmit", eventAt: "2026-04-24T11:59:45.000Z" });
  });

  it("decides the occupant on every call from reused rows", () => {
    const { node, sessionName, store, post } = seed();
    post("at_limit", 1, "2026-04-24T11:59:00.000Z");
    const held = () => store.latestHeldUsageLimit({ nodeId: node.id, sessionName, runtime: "codex" });
    expect(held()).toMatchObject({ rawEvent: "at_limit" });
    live = "gen-2";
    expect(held()).toBeNull();
    live = "gen-1";
    expect(held()).toMatchObject({ rawEvent: "at_limit" });
    expect(windowReads).toBe(1);
  });

  it("reads the window again after an in-place rewrite or removal is noted", () => {
    const { node, post, latest } = seed();
    post("UserPromptSubmit", 1, "2026-04-24T11:59:00.000Z");
    post("Stop", 2, "2026-04-24T11:59:30.000Z");
    post("UserPromptSubmit", 3, "2026-04-24T11:58:00.000Z");
    expect(latest()).toMatchObject({ rawEvent: "Stop" });
    // Erasure rewrites a payload and removes an interior record by seq: the window's count and ends stay as they were.
    const seqs = (db.prepare("SELECT seq FROM events WHERE node_id = ? AND type = 'agent.activity' ORDER BY seq").all(node.id) as Array<{ seq: number }>).map(r => r.seq);
    db.prepare("UPDATE events SET payload = json_set(payload, '$.activity.rawEvent', 'Erased') WHERE seq = ?").run(seqs[1]);
    noteEventsRewritten();
    expect(latest()).toMatchObject({ rawEvent: "Erased" });
    db.prepare("DELETE FROM events WHERE seq = ?").run(seqs[1]);
    noteEventsRewritten();
    expect(latest()).toMatchObject({ rawEvent: "UserPromptSubmit", eventAt: "2026-04-24T11:59:00.000Z" });
  });

  it("does not keep a window read inside a transaction that rolls back", () => {
    const { post, latest } = seed();
    post("UserPromptSubmit", 1, "2026-04-24T11:59:00.000Z");
    expect(() => db.transaction(() => {
      post("Stop", 2, "2026-04-24T11:59:30.000Z");
      expect(latest()).toMatchObject({ rawEvent: "Stop" });
      throw new Error("roll back");
    })()).toThrow("roll back");
    // The next record takes the rolled-back record's seq, so the window's count and ends match what was read inside.
    post("PermissionRequest", 2, "2026-04-24T11:59:30.000Z");
    expect(latest()).toMatchObject({ rawEvent: "PermissionRequest" });
  });

  it("reads the window fresh, and keeps nothing, when its key can't be read", () => {
    const { node, sessionName, store, post, latest } = seed();
    post("at_limit", 1, "2026-04-24T11:59:00.000Z");
    const held = () => store.latestHeldUsageLimit({ nodeId: node.id, sessionName, runtime: "codex" });
    expect(latest()).toMatchObject({ rawEvent: "at_limit" });
    expect(held()).toMatchObject({ rawEvent: "at_limit" });
    expect(windowReads).toBe(2);
    // An unnoted change the key can't show: with the key unreadable, neither remembered window is reused.
    db.prepare("UPDATE events SET payload = json_set(payload, '$.activity.rawEvent', 'Stop', '$.activity.state', 'idle') WHERE node_id = ?").run(node.id);
    failKey = true;
    expect(latest()).toMatchObject({ rawEvent: "Stop" });
    expect(held()).toBeNull();
    expect(windowReads).toBe(4);
    expect(latest()).toMatchObject({ rawEvent: "Stop" });
    expect(windowReads).toBe(5);
  });

  it("keeps a read without a session filter apart from one with an empty filter", () => {
    const { node, store, post } = seed();
    post("Stop", 1, "2026-04-24T11:59:00.000Z");
    // No caller passes an empty filter today; the SQL reads null as "any session" and "" as a session named "".
    const rows = (store as unknown as { windowRows: (read: string, nodeId: string, session: string | null, load: () => string[]) => string[] })
      .windowRows.bind(store);
    expect(rows("latest", node.id, null, () => ["any session"])).toEqual(["any session"]);
    expect(rows("latest", node.id, "", () => ["empty session"])).toEqual(["empty session"]);
    expect(rows("latest", node.id, null, () => ["read again"])).toEqual(["any session"]);
  });

  it("keys the window from the node's seq index alone", () => {
    // The full-test fixture leaves out the events index migration; the daemon's database has it.
    db.exec(eventsNodeTypeIndexSchema.sql);
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${WINDOW_KEY_SQL}`).all("n") as Array<{ detail: string }>).map(r => r.detail);
    expect(plan.some(d => /COVERING INDEX idx_events_node_type_seq \(node_id=\? AND type=\?\)/.test(d))).toBe(true);
    expect(plan.some(d => /SCAN events(?! USING COVERING)/.test(d))).toBe(false);
  });

  it("every in-place event rewrite or removal in daemon code notes it, and retention never prunes hook records", () => {
    expect(PRUNABLE_EVENT_TYPES).not.toContain("agent.activity");
    const src = fileURLToPath(new URL("../src", import.meta.url));
    const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
      const full = path.join(dir, e.name);
      return e.isDirectory() ? (e.name === "migrations" ? [] : walk(full)) : full.endsWith(".ts") ? [full] : [];
    });
    const unnoted = walk(src).filter(file => {
      const text = fs.readFileSync(file, "utf8");
      return /UPDATE events\b|DELETE FROM events\b/.test(text) && !text.includes("noteEventsRewritten()")
        && !file.endsWith(path.join("domain", "queue-retention.ts"));
    });
    expect(unnoted.map(f => path.relative(src, f))).toEqual([]);
  });
});
