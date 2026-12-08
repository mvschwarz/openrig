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
import { UNREADABLE_DETAIL, RECOVERY } from "../src/domain/policies/context-usage-threshold.js";
import { readCompactionCondition, resetCompactionReadCache } from "../src/domain/compaction-observations.js";

const T0 = Date.parse("2026-04-24T12:00:00.000Z");
const at = (min: number) => new Date(T0 + min * 60000).toISOString();
const usage = (n: number) => JSON.stringify({ input_tokens: n, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });

describe("the count/floor reading: runtime x seat state matrix (#4219 r4)", () => {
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

  // Runtime x seat state. The expectation per cell is stated, not computed: a seat's launch is its newest non-adoption tenure
  // (adoption keeps it, a real launch, handover or restart changes it); a seat with tenures but no launch is never counted,
  // whatever its runtime has yet to report; with no tenure at all the reader's own reason stands.
  const STATES: Array<[string, Array<[string, string]>, string | null, string]> = [
    // name, tenures, expected launch key, newest generation (where own reports are made)
    ["launched", [["g1", "initial"]], "g1", "g1"],
    ["adopted, no launch", [["g1", "adopt"]], null, "g1"],
    ["launched then adopted", [["g1", "initial"], ["g2", "adopt"]], "g1", "g2"],
    ["no tenure", [], null, "g1"],
    ["handover", [["g1", "initial"], ["g2", "handover"]], "g2", "g2"],
    ["restart (fresh launch)", [["g1", "initial"], ["g2", "fresh"]], "g2", "g2"],
  ];
  const RUNTIMES: Array<[string, string | null, string]> = [
    // label, runtime, the reader's reason where the runtime reports nothing usable ("" = Claude Code reads known)
    ["claude-code", "claude-code", ""],
    ["codex", "codex", "codex_signal_not_confirmed"],
    ["pi (no usage facts)", "pi", "pi_usage_facts_not_reported"],
    ["terminal", "terminal", "runtime_not_integrated"],
    ["no runtime", null, "runtime_not_integrated"],
  ];
  const CELLS = RUNTIMES.flatMap(([rl, runtime, readerReason]) => STATES.map(([sl, rows, key, gen]) => ({ rl, runtime, readerReason, sl, rows, key, gen })));

  it.each(CELLS)("$rl x $sl", ({ runtime, readerReason, rows, key, gen, sl }) => {
    tenures(rows);
    if (runtime === "claude-code" && rows.length > 0) report(1, "own", gen);
    const got = cond(runtime);
    if (sl === "adopted, no launch") {
      expect(got).toEqual({ status: "unknown", reason: "no_recorded_launch", launchKey: null });
    } else if (readerReason) {
      expect(got).toEqual({ status: "unknown", reason: readerReason, launchKey: key });
    } else if (rows.length === 0) {
      expect(got).toEqual({ status: "unknown", reason: "no_live_occupant", launchKey: null });
    } else {
      expect(got).toMatchObject({ status: "known", launchKey: key, occupantGeneration: gen, count: 1 });
    }
  });

  it("a Claude Code seat's own report from before a handover stays with its old occupant", () => {
    tenures([["g1", "initial"]]);
    report(1, "own", "g1");
    tenures([["g1", "initial"], ["g2", "handover"]]);
    expect(cond()).toMatchObject({ status: "known", launchKey: "g2", count: 0 });
  });

  it("a broken record keeps its own reason whatever the seat state", () => {
    tenures([["g1", "adopt"]]);
    db.exec("DROP TABLE compaction_readings");
    resetCompactionReadCache();
    // Claude Code reads the table that is gone: the broken record is named as such, not as the missing launch.
    expect(cond()).toEqual({ status: "unknown", reason: "record_unavailable", launchKey: null });
  });

  it("every reason a notice can name is classified: a new reason must say whether a reading can recover it", () => {
    // no_recorded_launch has its own notice (it promises nothing), so it is not in RECOVERY.
    expect(Object.keys(UNREADABLE_DETAIL).sort()).toEqual([...Object.keys(RECOVERY), "no_recorded_launch"].sort());
  });
});
