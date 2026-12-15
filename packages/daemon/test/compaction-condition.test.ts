import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { readCompactionCondition, resetCompactionReadCache } from "../src/domain/compaction-observations.js";

const T0 = Date.parse("2026-04-24T12:00:00.000Z");
const at = (min: number) => new Date(T0 + min * 60000).toISOString();
const usage = (n: number) => JSON.stringify({ input_tokens: n, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });

describe("the count and floor reading for a watchdog condition (#4219)", () => {
  let db: Database.Database, nodeId: string, store: AgentActivityStore, ctx: ContextUsageStore, dir: string, registry: SessionRegistry;
  beforeEach(() => {
    resetCompactionReadCache();
    db = createFullTestDb();
    db.exec("CREATE INDEX IF NOT EXISTS idx_events_node_type_seq ON events(node_id, type, seq)");
    const rigRepo = new RigRepository(db);
    registry = new SessionRegistry(db);
    nodeId = rigRepo.addNode(rigRepo.createRig("test-rig").id, "dev.impl", { runtime: "claude-code" }).id;
    registry.updateStatus(registry.registerSession(nodeId, "dev-impl@test-rig").id, "running");
    db.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = 'own' WHERE node_id = ?").run(nodeId);
    store = new AgentActivityStore({ db, eventBus: new EventBus(db), now: () => new Date("2026-04-24T12:00:30.000Z") });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-cond-"));
    ctx = new ContextUsageStore(db, { stateDir: dir });
    tenures([["g1", "initial"]]);
    const other = rigRepo.addNode(rigRepo.createRig("other-rig").id, "dev.other", { runtime: "claude-code" });
    db.prepare("INSERT INTO sessions (node_id, session_name, status, resume_type, resume_token) VALUES (?, 'o@r', 'running', 'claude_id', 'theirs')").run(other.id);
  });
  afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const tenures = (rows: Array<[string, string]>) => {
    db.prepare("DELETE FROM occupant_tenures WHERE node_id = ?").run(nodeId);
    rows.forEach(([uuid, kind], i) => db.prepare("INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind, boot_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(`t${i}`, nodeId, i + 1, uuid, kind, "2026-04-24 11:00:00"));
  };
  const report = (min: number, sid: string | null, gen = "g1") =>
    store.recordHookEvent({ runtime: "claude-code", sessionName: "dev-impl@test-rig", hookEvent: "SessionStart", subtype: "compact", occurredAt: at(min), generation: gen, sessionId: sid ?? undefined });
  const sample = (n: number, min: number, generation = "g1") => ({
    availability: "known" as const, reason: null, source: "claude_statusline_json" as const, usedPercentage: 10, remainingPercentage: 90,
    contextWindowSize: 200000, totalInputTokens: 1, totalOutputTokens: 1, currentUsage: usage(n), transcriptPath: null,
    sessionId: "s", sessionName: "dev-impl@test-rig", sampledAt: at(min), fresh: true, occupantGeneration: generation,
  });
  const cond = (runtime: string | null = "claude-code") => readCompactionCondition(db, nodeId, runtime) as any;

  it("the occupant launch key is the newest launch tenure, and an adoption keeps it", () => {
    expect(registry.occupantLaunchKey(nodeId)).toBe("g1");
    tenures([["g1", "initial"], ["g2", "adopt"]]);
    expect(registry.occupantLaunchKey(nodeId)).toBe("g1");
    tenures([["g1", "initial"], ["g2", "adopt"], ["g3", "handover"]]);
    expect(registry.occupantLaunchKey(nodeId)).toBe("g3");
    db.prepare("DELETE FROM occupant_tenures WHERE node_id = ?").run(nodeId);
    expect(registry.occupantLaunchKey(nodeId)).toBeNull();
  });

  it("counts the current occupant's own reports only, with the as-of and the lower-bound parts", () => {
    expect(cond()).toMatchObject({ status: "known", launchKey: "g1", count: 0, unresolvedCount: 0, foreignCount: 0, lastReportAt: null });
    report(1, "own");
    report(2, "own");
    report(2, "own"); // a replay
    report(3, "theirs"); // another seat's session
    report(4, "unmatched"); // unresolved
    const c = cond();
    expect(c).toMatchObject({ status: "known", count: 2, foreignCount: 1, unresolvedCount: 1, lastReportAt: at(2) });
    expect(c.asOfSeq).toBe((db.prepare("SELECT MAX(seq) AS s FROM events WHERE node_id = ?").get(nodeId) as { s: number }).s);
  });

  it("a late report from the predecessor does not count for the current occupant; an adoption keeps the count; a handover starts at 0", () => {
    tenures([["g1", "initial"], ["g2", "handover"]]);
    report(1, "own", "g2");
    report(2, "own", "g1"); // late, from the replaced occupant
    expect(cond()).toMatchObject({ launchKey: "g2", count: 1 });
    tenures([["g1", "initial"], ["g2", "handover"], ["g3", "adopt"]]);
    report(3, "own", "g3");
    expect(cond()).toMatchObject({ launchKey: "g2", count: 2 });
    tenures([["g1", "initial"], ["g2", "handover"], ["g3", "adopt"], ["g4", "handover"]]);
    expect(cond()).toMatchObject({ launchKey: "g4", count: 0 });
  });

  it("the floor is the latest own compaction's own after, and never an older compaction's", () => {
    expect(cond().floor).toEqual({ status: "unknown", reason: "no_own_compaction_yet" });
    ctx.persist(nodeId, sample(90000, -1));
    report(0, "own");
    expect(cond().floor).toEqual({ status: "unknown", reason: "after_not_settled" });
    ctx.persist(nodeId, sample(40000, 1));
    expect(cond().floor).toMatchObject({ status: "known", tokens: 40000, compactionAt: at(0), afterAt: at(1) });
    expect(cond().floor.afterBasis).toContain("may_include_restore_work");
    report(30, "own"); // a newer compaction whose after is not settled yet: the older 40000 must not stand in for it
    expect(cond().floor).toEqual({ status: "unknown", reason: "after_not_settled" });
    ctx.persist(nodeId, sample(25000, 31));
    expect(cond().floor).toMatchObject({ status: "known", tokens: 25000, compactionAt: at(30) });
  });

  it("a foreign report is ignored for the floor", () => {
    report(0, "own");
    ctx.persist(nodeId, sample(40000, 1));
    report(11, "theirs"); // newer, but another seat's
    expect(cond().floor).toMatchObject({ status: "known", tokens: 40000, compactionAt: at(0) });
  });


  it("an unresolved compaction newer than the latest own one makes the floor unknown; foreign ones, and unresolved ones from before it, do not", () => {
    ctx.persist(nodeId, sample(90000, -1));
    report(0, "unmatched");          // unresolved, BEFORE the own one
    report(2, "own");
    ctx.persist(nodeId, sample(40000, 3));
    expect(cond().floor).toMatchObject({ status: "known", tokens: 40000, compactionAt: at(2) });
    report(5, "theirs");             // foreign, after: another seat's, ignored
    expect(cond().floor).toMatchObject({ status: "known", tokens: 40000 });
    report(7, "unmatched");          // unresolved, AFTER the own one: it could be the seat's own latest
    expect(cond().floor).toEqual({ status: "unknown", reason: "newer_unresolved" });
    expect(cond()).toMatchObject({ count: 1, unresolvedCount: 2, foreignCount: 1 }); // the count is unaffected
    report(9, "own");                // a newer own one takes over (its after not settled yet)
    expect(cond().floor).toEqual({ status: "unknown", reason: "after_not_settled" });
  });

  it("an unknown reading names its reason and is never a zero", () => {
    // An unknown reading still names the occupant's launch, so "already told for this launch" never depends on the reading.
    expect(cond("codex")).toEqual({ status: "unknown", reason: "codex_signal_not_confirmed", launchKey: "g1" });
    expect(cond("pi")).toMatchObject({ status: "unknown", launchKey: "g1" });
    expect(cond("terminal")).toMatchObject({ status: "unknown", reason: "runtime_not_integrated" });
    expect(cond(null)).toMatchObject({ status: "unknown", reason: "runtime_not_integrated" });
    expect(cond("pi")).toMatchObject({ status: "unknown", reason: "pi_usage_facts_not_reported" });
    db.prepare("DELETE FROM occupant_tenures WHERE node_id = ?").run(nodeId);
    expect(cond()).toMatchObject({ status: "unknown", reason: "no_live_occupant", launchKey: null });
    db.exec("DROP TABLE compaction_readings");
    resetCompactionReadCache();
    expect(cond()).toMatchObject({ status: "unknown" });
  });

  it("a live occupant with only adoption tenures has no launch key, so its own report still reads unknown, never a count", () => {
    tenures([["g1", "adopt"]]);
    report(1, "own", "g1");
    // Its own reason, not "no live occupant": the seat is live, OpenRig has simply no launch of it on record.
    expect(cond()).toEqual({ status: "unknown", reason: "no_recorded_launch", launchKey: null });
  });

  it("an adopted seat whose runtime reports nothing yet (Pi without usage facts, Codex) still has no recorded launch to count from", () => {
    tenures([["g1", "adopt"]]);
    // The launch check comes first: the missing launch, not the missing facts, is why the watch can never act.
    expect(cond("pi")).toEqual({ status: "unknown", reason: "no_recorded_launch", launchKey: null });
    expect(cond("codex")).toEqual({ status: "unknown", reason: "no_recorded_launch", launchKey: null });
    // A seat with no tenure at all and a broken record keep their own reasons.
    db.prepare("DELETE FROM occupant_tenures WHERE node_id = ?").run(nodeId);
    expect(cond("pi")).toMatchObject({ status: "unknown", reason: "pi_usage_facts_not_reported", launchKey: null });
  });

  it("a Pi seat WITH a recorded launch and no usage facts keeps its own reason and its launch key", () => {
    tenures([["g1", "initial"], ["g2", "adopt"]]);
    expect(cond("pi")).toEqual({ status: "unknown", reason: "pi_usage_facts_not_reported", launchKey: "g1" });
  });

  it("an OpenRig launch followed by an adoption keeps the launch's key and reads known", () => {
    tenures([["g1", "initial"], ["g2", "adopt"]]);
    report(1, "own", "g2");
    expect(cond()).toMatchObject({ status: "known", launchKey: "g1", count: 1 });
  });
});
