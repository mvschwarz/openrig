import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { WatchdogPolicyEngine } from "../src/domain/watchdog-policy-engine.js";
import { migrate } from "../src/db/migrate.js";
import { watchdogHistorySchema } from "../src/db/migrations/032_watchdog_history.js";
import { contextUsageWatchdogSchema } from "../src/db/migrations/074_context_usage_watchdog.js";
import { contextUsageWatchdogGenerationSchema } from "../src/db/migrations/075_context_usage_watchdog_generation.js";
import { idleGateFiredConditionSchema } from "../src/db/migrations/078_idle_gate_fired_condition.js";
import { contextUsageWatchdogUnitsSchema } from "../src/db/migrations/124_context_usage_watchdog_units.js";
import { resetCompactionReadCache } from "../src/domain/compaction-observations.js";

/** Issue #4219 — a count watchdog over the real reader, the real finder and real events (nothing stubbed but delivery). */
const T0 = Date.parse("2026-04-24T12:00:00.000Z");
const at = (min: number) => new Date(T0 + min * 60000).toISOString();

describe("a count watchdog reading real compaction events", () => {
  let db: Database.Database, store: AgentActivityStore, repo: WatchdogJobsRepository, nodeId: string;
  let sent: Array<{ targetSession: string; message: string }>, clock: Date;

  beforeEach(() => {
    resetCompactionReadCache();
    db = createFullTestDb();
    // The core fixture leaves the watchdog extensions out; the suites that need them migrate them, as this one does.
    migrate(db, [watchdogHistorySchema, contextUsageWatchdogSchema, contextUsageWatchdogGenerationSchema, idleGateFiredConditionSchema, contextUsageWatchdogUnitsSchema]);
    db.exec("CREATE INDEX IF NOT EXISTS idx_events_node_type_seq ON events(node_id, type, seq)");
    const rigRepo = new RigRepository(db), registry = new SessionRegistry(db);
    nodeId = rigRepo.addNode(rigRepo.createRig("test-rig").id, "dev.impl", { runtime: "claude-code" }).id;
    registry.updateStatus(registry.registerSession(nodeId, "dev-impl@test-rig").id, "running");
    db.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = 'own' WHERE node_id = ?").run(nodeId);
    const other = rigRepo.addNode(rigRepo.createRig("other-rig").id, "dev.other", { runtime: "claude-code" });
    db.prepare("INSERT INTO sessions (node_id, session_name, status, resume_type, resume_token) VALUES (?, 'o@r', 'running', 'claude_id', 'theirs')").run(other.id);
    tenures([["g1", "initial"]]);
    store = new AgentActivityStore({ db, eventBus: new EventBus(db), now: () => new Date("2026-04-24T12:00:30.000Z") });
    repo = new WatchdogJobsRepository(db);
    sent = [];
    clock = new Date("2026-04-24T13:00:00.000Z");
  });
  afterEach(() => { db.close(); });

  const tenures = (rows: Array<[string, string]>) => {
    db.prepare("DELETE FROM occupant_tenures WHERE node_id = ?").run(nodeId);
    rows.forEach(([uuid, kind], i) => db.prepare("INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind, boot_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(`t${i}`, nodeId, i + 1, uuid, kind, "2026-04-24 11:00:00"));
  };
  const report = (min: number, sid: string | null, gen = "g1") =>
    store.recordHookEvent({ runtime: "claude-code", sessionName: "dev-impl@test-rig", hookEvent: "SessionStart", subtype: "compact", occurredAt: at(min), generation: gen, sessionId: sid ?? undefined });
  const generationNow = () => (db.prepare("SELECT generation_uuid AS g FROM occupant_tenures WHERE node_id = ? ORDER BY generation_ordinal DESC LIMIT 1").get(nodeId) as { g: string }).g;
  const engine = () => new WatchdogPolicyEngine({
    jobsRepo: repo, historyLog: new WatchdogHistoryLog(db), eventBus: new EventBus(db),
    deliver: async (request) => { sent.push(request); return { status: "ok" as const }; },
    resolveTargetGeneration: generationNow,
    resolveCompactionReading: (s) => repo.findCompactionConditionForSession(s),
    now: () => clock,
  });
  const job = (n: number) => repo.register({ policy: "context-usage-threshold", specYaml: "policy: context-usage-threshold\ntarget:\n  session: dev-impl@test-rig\n",
    targetSession: "dev-impl@test-rig", intervalSeconds: 60, registeredBySession: "ops@kernel", thresholdCompactions: n });
  const floorJob = (tokens: number) => repo.register({ policy: "context-usage-threshold", specYaml: "policy: context-usage-threshold\ntarget:\n  session: dev-impl@test-rig\n",
    targetSession: "dev-impl@test-rig", intervalSeconds: 60, registeredBySession: "ops@kernel", thresholdFloorTokens: tokens });
  const tick = (id: string) => engine().evaluate(repo.getByIdOrThrow(id));

  it("counts only the seat's own reports, once each, whatever order they arrive in", async () => {
    const j = job(3);
    report(5, "theirs");           // another seat's session
    report(6, "unmatched");        // unattributable
    report(2, "own");
    report(2, "own");              // a replay
    expect((await tick(j.jobId)).outcome).toMatchObject({ action: "skip", notes: { observedCompactions: 1, unresolvedCount: 1, foreignCount: 1 } });
    report(1, "own");              // a report that arrives late, with an earlier time
    expect((await tick(j.jobId)).outcome).toMatchObject({ action: "skip", notes: { observedCompactions: 2 } });
    expect(sent).toHaveLength(0);
    report(8, "own");
    const fired = await tick(j.jobId);
    expect(fired.outcome).toMatchObject({ action: "send", notes: { observedCompactions: 3, unresolvedCount: 1, foreignCount: 1, lastReportAt: at(8) } });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.message).toContain("a lower bound: 1 more");
    const lastSeq = (db.prepare("SELECT MAX(seq) AS s FROM events WHERE node_id = ?").get(nodeId) as { s: number }).s;
    expect((fired.outcome as { notes: { asOfSeq: number } }).notes.asOfSeq).toBe(lastSeq);
  });

  it("a late report from the replaced occupant cannot push the new one over the threshold, and a handover arms it again", async () => {
    const j = job(2);
    report(1, "own"); report(2, "own");
    await tick(j.jobId);
    expect(sent).toHaveLength(1);
    tenures([["g1", "initial"], ["g2", "handover"]]);
    report(3, "own", "g1");        // the old occupant, late
    report(4, "own", "g1");
    expect((await tick(j.jobId)).outcome).toMatchObject({ action: "skip", notes: { observedCompactions: 0 } });
    report(5, "own", "g2");
    report(6, "own", "g2");
    await tick(j.jobId);
    expect(sent).toHaveLength(2);
    await tick(j.jobId);
    expect(sent).toHaveLength(2);
  });

  it("a no-launch adoption after the notice does not send it again", async () => {
    const j = job(1);
    report(1, "own");
    await tick(j.jobId);
    tenures([["g1", "initial"], ["g2", "adopt"]]);
    report(2, "own", "g2");
    await tick(j.jobId);
    expect(sent).toHaveLength(1);
  });

  it("a seat adopted with no OpenRig launch is told once that count watches can't act on it, and its reports never fire", async () => {
    tenures([["g1", "adopt"]]);
    const j = job(1);
    report(1, "own", "g1");
    expect((await tick(j.jobId)).outcome).toMatchObject({ action: "send", notice: true, notes: { unreadable: "no_recorded_launch" } });
    report(2, "own", "g1");
    await tick(j.jobId);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.message).toContain("recorded OpenRig launch");
    expect(sent[0]!.message).not.toMatch(/acts on the next/);
  });

  it.each(["count", "floor"])("an adopted Pi seat with no usage facts and no OpenRig launch is told it has no recorded launch, not that a next reading will act (%s watch)", async (kind) => {
    db.prepare("UPDATE nodes SET runtime = 'pi' WHERE id = ?").run(nodeId);
    tenures([["g1", "adopt"]]);
    const j = kind === "count" ? job(1) : floorJob(1000);
    expect((await tick(j.jobId)).outcome).toMatchObject({ action: "send", notice: true, notes: { unreadable: "no_recorded_launch" } });
    await tick(j.jobId);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.message).toContain("recorded OpenRig launch");
    expect(sent[0]!.message).not.toMatch(/acts on the next/);
  });

  it("a Pi seat with a recorded launch and no usage facts is still told the next reading will act", async () => {
    db.prepare("UPDATE nodes SET runtime = 'pi' WHERE id = ?").run(nodeId);
    tenures([["g1", "initial"]]);
    const j = job(1);
    expect((await tick(j.jobId)).outcome).toMatchObject({ action: "send", notice: true, notes: { unreadable: "pi_usage_facts_not_reported" } });
    expect(sent[0]!.message).toMatch(/acts on the next reading/);
  });

  it("a seat OpenRig launched and then adopted keeps its launch, so the count fires as before", async () => {
    tenures([["g1", "initial"], ["g2", "adopt"]]);
    const j = job(1);
    report(1, "own", "g2");
    expect((await tick(j.jobId)).outcome).toMatchObject({ action: "send", notes: { observedCompactions: 1 } });
  });

  it("a seat of another runtime is told once that its compactions are unknown, and never fires", async () => {
    db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(nodeId);
    const j = job(1);
    expect((await tick(j.jobId)).outcome).toMatchObject({ action: "send", notice: true, notes: { unreadable: "codex_signal_not_confirmed" } });
    await tick(j.jobId);
    expect(sent).toHaveLength(1);
  });
});
