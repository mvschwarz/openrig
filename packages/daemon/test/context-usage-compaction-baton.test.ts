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
import { QueueRepository } from "../src/domain/queue-repository.js";
import { createContinuityCutoverBaton } from "../src/domain/continuity-policy-materializer.js";
import { resetCompactionReadCache } from "../src/domain/compaction-observations.js";

const T0 = Date.parse("2026-04-24T12:00:00.000Z");
const at = (min: number) => new Date(T0 + min * 60000).toISOString();

describe("a count watchdog with a continuity action (cutover baton), once per launch", () => {
  let db: Database.Database, store: AgentActivityStore, repo: WatchdogJobsRepository, nodeId: string;
  let sent: Array<{ targetSession: string; message: string }>, clock: Date, queue: QueueRepository, deliveryStatus: "ok" | "failed" | "retained";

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
    deliveryStatus = "failed";
    queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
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
    deliver: async (request) => {
      sent.push(request);
      // What the real delivery does: the action first, then the notification, whose outcome the test chooses.
      if (request.continuityAction) await createContinuityCutoverBaton(request.continuityAction, queue);
      return { status: deliveryStatus, continuityActionCompleted: request.continuityAction !== undefined, ...(deliveryStatus === "ok" ? {} : { error: "seat unreachable" }) };
    },
    resolveTargetGeneration: generationNow,
    resolveCompactionReading: (s) => repo.findCompactionConditionForSession(s),
    now: () => clock,
  });
  const job = (n: number) => repo.register({ policy: "context-usage-threshold",
    specYaml: "policy: context-usage-threshold\ntarget:\n  session: dev-impl@test-rig\ncontext:\n  continuity_action:\n    type: create-cutover-baton\n    destination: mechanic@test-rig\n    body: Owned cutover baton with one-active-walker and authority-effective-at-effect-receipt.\n",
    targetSession: "dev-impl@test-rig", intervalSeconds: 60, registeredBySession: "ops@kernel", thresholdCompactions: n });
  const tick = (id: string) => engine().evaluate(repo.getByIdOrThrow(id));
  const batons = () => (db.prepare("SELECT qitem_id AS id FROM queue_items ORDER BY qitem_id").all() as Array<{ id: string }>).map((r) => r.id);

  it.each(["failed", "retained"] as const)("a %s notice never makes a no-launch adoption create a second baton for the same launch", async (status) => {
    deliveryStatus = status;
    const j = job(2);
    report(1, "own"); report(2, "own");
    await tick(j.jobId);
    expect(batons()).toHaveLength(1);
    tenures([["g1", "initial"], ["g2", "adopt"]]);        // the generation changes, the launch does not
    await tick(j.jobId);
    expect(batons()).toHaveLength(1);                     // the owed notice is retried; the baton is the same one
    expect(sent.length).toBeGreaterThanOrEqual(2);
    const retry = (sent[1] as { continuityAction?: { launchKey?: string; occupantGeneration: string } }).continuityAction;
    expect(retry).toMatchObject({ launchKey: "g1", occupantGeneration: "g2" });   // the adoption changed the generation, not the launch
    expect(repo.getByIdOrThrow(j.jobId).lastFiredCondition).toBeNull();   // a notice that failed or is held is not delivered
  });

  it("a delivered notice leaves one baton across an adoption, and a real handover makes the next launch's own", async () => {
    deliveryStatus = "ok";
    const j = job(2);
    report(1, "own"); report(2, "own");
    await tick(j.jobId);
    tenures([["g1", "initial"], ["g2", "adopt"]]);
    await tick(j.jobId);
    expect(batons()).toHaveLength(1);
    tenures([["g1", "initial"], ["g2", "adopt"], ["g3", "handover"]]);
    report(5, "own", "g3"); report(6, "own", "g3");
    await tick(j.jobId);
    // Each baton is named for its launch, not its generation: the first launch's key, then the new launch's.
    expect(batons()).toEqual([`qitem-continuity-${j.jobId}-g1`, `qitem-continuity-${j.jobId}-g3`]);
    // The action itself carries the launch key a count job's fire names, so a rename of that note cannot silently fall back
    // to generation-keyed ids.
    const actions = sent.map((r) => (r as { continuityAction?: { launchKey?: string; occupantGeneration: string } }).continuityAction);
    expect(actions.map((a) => a?.launchKey)).toEqual(["g1", "g3"]);
  });
});
