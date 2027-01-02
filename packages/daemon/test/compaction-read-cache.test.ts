import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { readObservedCompactions, resetCompactionReadCache, compactionReadCacheSize, SUBAGENT_REPORT_EXCLUDED } from "../src/domain/compaction-observations.js";

const T0 = Date.parse("2026-04-24T12:00:00.000Z");
const at = (min: number) => new Date(T0 + min * 60000).toISOString();

describe("the observed-compaction reader's incremental cache (#4219)", () => {
  let db: Database.Database, nodeId: string, store: AgentActivityStore;

  beforeEach(() => {
    resetCompactionReadCache();
    db = createFullTestDb();
    // The shipped index (migration 047); the shared fixture leaves it out, as the other index-sensitive suites add it inline.
    db.exec("CREATE INDEX IF NOT EXISTS idx_events_node_type_seq ON events(node_id, type, seq)");
    const rigRepo = new RigRepository(db), registry = new SessionRegistry(db);
    const node = rigRepo.addNode(rigRepo.createRig("test-rig").id, "dev.impl", { runtime: "claude-code" });
    nodeId = node.id;
    const s = registry.registerSession(node.id, "dev-impl@test-rig");
    registry.updateStatus(s.id, "running");
    db.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = 'own' WHERE node_id = ?").run(nodeId);
    store = new AgentActivityStore({ db, eventBus: new EventBus(db), now: () => new Date("2026-04-24T12:00:30.000Z") });
    tenures([["g1", "initial"]]);
    const other = rigRepo.addNode(rigRepo.createRig("other-rig").id, "dev.other", { runtime: "claude-code" });
    db.prepare("INSERT INTO sessions (node_id, session_name, status, resume_type, resume_token) VALUES (?, 'o@r', 'running', 'claude_id', 'theirs')").run(other.id);
  });
  afterEach(() => { db.close(); });

  const tenures = (rows: Array<[string, string]>) => {
    db.prepare("DELETE FROM occupant_tenures WHERE node_id = ?").run(nodeId);
    rows.forEach(([uuid, kind], i) => db.prepare("INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind, boot_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(`t${i}`, nodeId, i + 1, uuid, kind, "2026-04-24 11:00:00"));
  };
  const report = (min: number, sid: string | null, gen: string | null = "g1", subtype = "compact") =>
    store.recordHookEvent({ runtime: "claude-code", sessionName: "dev-impl@test-rig", hookEvent: "SessionStart", subtype, occurredAt: at(min), generation: gen ?? undefined, sessionId: sid ?? undefined });
  const read = () => readObservedCompactions(db, nodeId, "claude-code") as any;
  const fresh = () => { resetCompactionReadCache(); return read(); }; // a full scan; the cache is rebuilt and current afterwards

  it("an incremental read equals a fresh full scan after every insert, in several arrival orders", () => {
    tenures([["g1", "initial"], ["g2", "adopt"]]);
    const steps: Array<() => void> = [
      () => report(0, "own", "g1"),
      () => report(0, "own", "g1"),                 // a replay arriving later
      () => report(0, "theirs", "g1"),              // another seat's session, same moment
      () => report(1, "unmatched", "g1"),           // unresolved
      () => report(2, null, "g1"),                  // legacy, no id
      () => report(30, "own", "g2"),                // a later generation (the adoption)
      () => report(10, "own", "g1"),                // a late report from the predecessor
      () => report(30, "own", "g2"),                // a replay of the newest
      () => report(31, "own", null),                // no generation
      () => report(40, "own", "g2", "startup"),     // not a compact report at all
      () => store.recordHookEvent({ runtime: "claude-code", sessionName: "dev-impl@test-rig", hookEvent: "Stop", subtype: null, occurredAt: at(41), generation: "g2" }),
    ];
    expect(read().occupants[0].count).toBe(0); // nothing yet: also cached as empty
    for (const step of steps) {
      step();
      const cached = read();
      expect(cached).toEqual(fresh());
    }
    expect(read().occupants[0]).toMatchObject({ occupantGeneration: "g2", current: true });
    expect(read().occupants[0].count).toBeGreaterThan(2);
  });

  it("an unchanged node reads the same, and a report between two reads is seen exactly once", () => {
    report(0, "own");
    const a = read();
    expect(read()).toEqual(a);
    report(5, "own");
    expect(read().occupants[0].observations).toHaveLength(2);
    expect(read().occupants[0].observations).toHaveLength(2);
    // The cache itself holds each compact report once, even when the newest event of the node is a compact report
    // and other events follow it (the dedup of observations would hide a report read twice).
    store.recordHookEvent({ runtime: "claude-code", sessionName: "dev-impl@test-rig", hookEvent: "Stop", subtype: null, occurredAt: at(6), generation: "g1" });
    read();
    report(7, "own");
    store.recordHookEvent({ runtime: "claude-code", sessionName: "dev-impl@test-rig", hookEvent: "Stop", subtype: null, occurredAt: at(8), generation: "g1" });
    read();
    expect(compactionReadCacheSize(db, nodeId)).toBe(3);
  });

  it("an event that lands between the max(seq) check and the top-up is not read a second time", () => {
    report(0, "own");
    read();
    report(3, "own"); // newer than the cache, so the next read tops up
    let injected = false;
    const original = db.prepare.bind(db);
    (db as any).prepare = (sql: string) => {
      const st = original(sql);
      if (injected || !sql.includes("MAX(seq)")) return st;
      return new Proxy(st, { get(target: any, prop) {
        if (prop !== "get") return typeof target[prop] === "function" ? target[prop].bind(target) : target[prop];
        return (...args: unknown[]) => { const r = target.get(...args); injected = true; (db as any).prepare = original; report(5, "own"); return r; };
      } });
    };
    try { read(); } finally { (db as any).prepare = original; }
    expect(injected).toBe(true);
    read();
    expect(compactionReadCacheSize(db, nodeId)).toBe(3);
    expect(read().occupants[0].observations).toHaveLength(3);
  });

  it("the current occupant and the grouping follow the tenures at read time, though the cached reports are unchanged", () => {
    report(0, "own", "g1");
    expect(read().occupants.map((o: any) => [o.occupantGeneration, o.current, o.count])).toEqual([["g1", true, 1]]);
    tenures([["g1", "initial"], ["g2", "handover"]]);
    expect(read().occupants.map((o: any) => [o.occupantGeneration, o.current, o.count])).toEqual([["g2", true, 0], ["g1", false, 1]]);
    tenures([["g1", "initial"], ["g2", "adopt"]]);
    expect(read().occupants.map((o: any) => [o.occupantGeneration, o.current, o.count])).toEqual([["g2", true, 1]]);
  });

  it("a settled tokens-after shows in the next read", () => {
    report(0, "own");
    expect(read().occupants[0].observations[0].tokensAfter).toBeNull();
    db.prepare("UPDATE compaction_readings SET tokens_after = 40000, after_at = ?, after_basis = 'b' WHERE node_id = ?").run(at(1), nodeId);
    expect(read().occupants[0].observations[0]).toMatchObject({ tokensAfter: 40000, afterAt: at(1) });
  });

  it("the provenance is the stamp recorded with the report: a later change of the seat's stored session does not re-judge it", () => {
    report(0, "own");
    report(1, "theirs");
    const before = read();
    expect(before.occupants[0]).toMatchObject({ count: 1, foreignCount: 1 });
    db.prepare("UPDATE sessions SET resume_token = 'replaced' WHERE node_id = ?").run(nodeId); // claude_id replaced in place
    expect(read()).toEqual(before);
    expect(fresh()).toEqual(before); // the same as a full scan, which also reads the stamp and never the sessions
  });

  it("events that disappear, or a lower max(seq), drop the entry and rescan", () => {
    report(0, "own"); report(5, "own");
    expect(read().occupants[0].count).toBe(2);
    const newest = db.prepare("SELECT MAX(seq) AS s FROM events WHERE node_id = ? AND payload LIKE '%compact%'").get(nodeId) as { s: number };
    db.prepare("DELETE FROM events WHERE seq = ?").run(newest.s); // the newest compact report is gone, max(seq) may or may not fall
    expect(read().occupants[0].count).toBe(1);
    db.prepare("DELETE FROM events WHERE node_id = ?").run(nodeId); // everything gone: max(seq) is below what was read
    expect(read().occupants[0].count).toBe(0);
    report(9, "own");
    expect(read().occupants[0].count).toBe(1);
  });

  it("each guard acts alone: a lower max(seq) with nothing cached to check, and a vanished newest report with newer events after it", () => {
    const stop = (min: number) => store.recordHookEvent({ runtime: "claude-code", sessionName: "dev-impl@test-rig", hookEvent: "Stop", subtype: null, occurredAt: at(min), generation: "g1" });
    // (1) Only other events cached; the history is replaced by one with lower seqs (a restored or recreated database).
    for (let i = 0; i < 5; i++) stop(i);
    expect(read().occupants[0].count).toBe(0);
    db.prepare("DELETE FROM events WHERE node_id = ?").run(nodeId);
    db.prepare("DELETE FROM sqlite_sequence WHERE name = 'events'").run();
    report(10, "own");
    expect(read().occupants[0].count).toBe(1);
    // (2) The newest cached report is removed but newer events follow, so max(seq) has not fallen.
    report(11, "own");
    expect(read().occupants[0].count).toBe(2);
    const newest = db.prepare("SELECT MAX(seq) AS s FROM events WHERE node_id = ? AND payload LIKE '%compact%'").get(nodeId) as { s: number };
    db.prepare("DELETE FROM events WHERE seq = ?").run(newest.s);
    stop(12); stop(13);
    expect(read().occupants[0].count).toBe(1);
  });

  it("the cache holds a bounded number of nodes", () => {
    const rigRepo = new RigRepository(db);
    const rig = rigRepo.createRig("many");
    for (let i = 0; i < 300; i++) readObservedCompactions(db, rigRepo.addNode(rig.id, `dev.n${i}`, { runtime: "claude-code" }).id, "claude-code");
    expect(compactionReadCacheSize(db)).toBe(256);
    // The first node read was dropped: its next read is a cold one, and still correct.
    report(0, "own");
    expect(read().occupants[0].count).toBe(1);
    expect(compactionReadCacheSize(db)).toBe(256);
  });

  it("the top-up and max(seq) statements use the (node, type, seq) index, and the source still contains them verbatim", () => {
    // As the source writes them (the top-up names the sub-agent exclusion by its constant), and as they run.
    const written = {
      max: "SELECT MAX(seq) AS m FROM events WHERE node_id = ? AND type = 'agent.activity'",
      topUp: `SELECT seq, json_extract(payload, '$.activity.generation') AS gen, json_extract(payload, '$.activity.eventAt') AS at,
        json_extract(payload, '$.activity.sessionOwnership') AS ownership, json_extract(payload, '$.activity.hookSessionId') AS sid FROM events
      WHERE node_id = ? AND type = 'agent.activity' AND seq > ? AND instr(payload, 'compact') > 0
        AND json_extract(payload, '$.activity.rawEvent') = 'SessionStart' AND json_extract(payload, '$.activity.rawSubtype') = 'compact'
        AND \${SUBAGENT_REPORT_EXCLUDED}
      ORDER BY seq ASC`,
    };
    const args: Record<string, unknown[]> = { max: [nodeId], topUp: [nodeId, 0] };
    const squash = (t: string) => t.replace(/\s+/g, " ");
    const source = squash(fs.readFileSync(path.join(__dirname, "../src/domain/compaction-observations.ts"), "utf8"));
    for (const [name, text] of Object.entries(written)) {
      expect(source, `${name} statement drifted from the source`).toContain(squash(text));
      const sql = text.replace("${SUBAGENT_REPORT_EXCLUDED}", SUBAGENT_REPORT_EXCLUDED);
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args[name]!) as Array<{ detail: string }>).map((r) => r.detail).join(" | ");
      expect(plan, name).toMatch(/idx_events_node_type_seq/);
      expect(plan, name).not.toMatch(/SCAN events/);
    }
  });

  it("a warm read of an unchanged node reads no event payloads: only the max(seq) check and a lookup of the newest cached report by key", () => {
    for (let i = 0; i < 5; i++) report(i, "own");
    read();
    const prepared: string[] = [];
    const original = db.prepare.bind(db);
    (db as any).prepare = (sql: string) => { prepared.push(sql); return original(sql); };
    try { read(); } finally { (db as any).prepare = original; }
    const eventReads = prepared.filter((s) => /FROM events/.test(s));
    expect(eventReads).toHaveLength(2);
    expect(eventReads[0]).toContain("MAX(seq)");
    expect(eventReads[1]).toContain("WHERE seq = ?");
    expect(eventReads.some((s) => /json_extract/.test(s))).toBe(false);
  });
});
