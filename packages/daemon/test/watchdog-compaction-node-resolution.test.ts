import { describe, it, expect } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { WatchdogPolicyEngine } from "../src/domain/watchdog-policy-engine.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import { resolveGuardTarget, resolveExternalCliOccupant } from "../src/domain/seat-delivery-guard.js";
import { resetCompactionReadCache } from "../src/domain/compaction-observations.js";

import { migrate } from "../src/db/migrate.js";
import { contextUsageWatchdogSchema } from "../src/db/migrations/074_context_usage_watchdog.js";
import { contextUsageWatchdogGenerationSchema } from "../src/db/migrations/075_context_usage_watchdog_generation.js";
import { idleGateFiredConditionSchema } from "../src/db/migrations/078_idle_gate_fired_condition.js";
import { contextUsageWatchdogUnitsSchema } from "../src/db/migrations/124_context_usage_watchdog_units.js";
import { watchdogHistorySchema } from "../src/db/migrations/032_watchdog_history.js";
import { watchdogCompactionUnitsSchema } from "../src/db/migrations/214_watchdog_compaction_units.js";
const SEAT = "dev-impl@seat-rig";
describe("a count watchdog reads the node its target name addresses, as the target generation does (#4219)", () => {
  it("an archived generation of the same address with the newest session row does not lend its compactions to the current seat", async () => {
    resetCompactionReadCache();
    const db = createFullTestDb();
    for (const m of [watchdogHistorySchema, contextUsageWatchdogSchema, contextUsageWatchdogGenerationSchema, idleGateFiredConditionSchema, contextUsageWatchdogUnitsSchema, watchdogCompactionUnitsSchema]) { try { migrate(db, [m]); } catch (e) { console.log("D6C2 migrate", m.name, String(e).slice(0,120)); } }
    db.exec("CREATE INDEX IF NOT EXISTS idx_events_node_type_seq ON events(node_id, type, seq)");
    const rigs = new RigRepository(db), sessions = new SessionRegistry(db);
    const start = (nodeId: string, claudeId: string) => { const s = sessions.registerSession(nodeId, SEAT); sessions.updateStatus(s.id, "running");
      db.prepare("UPDATE sessions SET resume_type='claude_id', resume_token=? WHERE id=?").run(claudeId, s.id);
      sessions.updateBinding(nodeId, { tmuxSession: SEAT, tmuxPane: "%1" }); return s.id; };
    const down = (nodeId: string, sid: string) => { sessions.markDetached(sid); sessions.clearBinding(nodeId); };
    const old = rigs.createRig("seat-rig"), oldNode = rigs.addNode(old.id, "dev.impl", { runtime: "claude-code" });
    down(oldNode.id, start(oldNode.id, "old-claude"));
    rigs.archiveRig(old.id);
    const cur = rigs.createRig("seat-rig"), node = rigs.addNode(cur.id, "dev.impl", { runtime: "claude-code" });
    down(node.id, start(node.id, "cur-claude")); // the current seat: stopped for now, no compaction reports
    // the old rig restored, run again, archived again: its session row is the newest under SEAT
    rigs.unarchiveRig(old.id);
    await new Promise((r) => setTimeout(r, 2));
    const oldSid = start(oldNode.id, "old-claude2");
    // its three compact reports (hook events carry the old node's own session id)
    const store = new AgentActivityStore({ db, eventBus: new EventBus(db), now: () => new Date("2026-04-24T12:00:30.000Z") });
    for (const m of [1, 2, 3]) store.recordHookEvent({ runtime: "claude-code", sessionName: SEAT, hookEvent: "SessionStart", subtype: "compact",
      occurredAt: new Date(Date.parse("2026-04-24T12:00:00.000Z") + m * 60000).toISOString(), generation: sessions.currentOccupantTenure(oldNode.id)!.generationUuid, sessionId: "old-claude2" });
    down(oldNode.id, oldSid); rigs.archiveRig(old.id);
    const evCount = (n: string) => (db.prepare("SELECT COUNT(*) c FROM events WHERE node_id=? AND type='agent.activity'").get(n) as any).c;
    const addressed = resolveGuardTarget(db, SEAT)!;
    expect(addressed.nodeId).toBe(node.id);
    const repo = new WatchdogJobsRepository(db, undefined, (s) => resolveGuardTarget(db, s)?.occupant ?? null);
    const reading = repo.findCompactionConditionForSession(SEAT);
    expect(reading).toMatchObject({ status: "known", launchKey: sessions.currentOccupantTenure(node.id)!.generationUuid, count: 0 });
    const delivered: any[] = [];
    const engine = new WatchdogPolicyEngine({ jobsRepo: repo, historyLog: new WatchdogHistoryLog(db), eventBus: new EventBus(db),
      deliver: async (req: any) => { delivered.push(req); return { status: "ok", ...(req.continuityAction ? { continuityActionCompleted: true } : {}) } as any; },
      resolveTargetGeneration: (s: string) => { const t = resolveGuardTarget(db, s); return t ? t.occupant ?? null : resolveExternalCliOccupant(db, s); },
      resolveCompactionReading: (s: string) => repo.findCompactionConditionForSession(s), now: () => new Date("2026-04-24T12:10:00.000Z") } as any);
    const job = repo.register({ policy: "context-usage-threshold", specYaml: `policy: context-usage-threshold\ntarget:\n  session: ${SEAT}\ncontext:\n  continuity_action:\n    type: create-cutover-baton\n    destination: next@rig\n    body: Take over.\n`,
      targetSession: SEAT, intervalSeconds: 60, registeredBySession: "ops@kernel", thresholdCompactions: 2, thresholdFloorTokens: null });
    await engine.evaluate(repo.getByIdOrThrow(job.jobId));
    expect(delivered).toHaveLength(0);
    db.close();
  });

  const external = (rigs: RigRepository, sessions: SessionRegistry, rig: string, logical: string, name: string, sessionName = name) => {
    const node = rigs.addNode(rigs.createRig(rig).id, logical, { runtime: "claude-code" });
    sessions.updateStatus(sessions.registerSession(node.id, sessionName).id, "running");
    sessions.updateBinding(node.id, { attachmentType: "external_cli", externalSessionName: name });
    return node;
  };
  const freshDb = () => {
    resetCompactionReadCache();
    const db = createFullTestDb();
    for (const m of [watchdogHistorySchema, contextUsageWatchdogSchema, contextUsageWatchdogGenerationSchema, idleGateFiredConditionSchema, contextUsageWatchdogUnitsSchema, watchdogCompactionUnitsSchema]) migrate(db, [m]);
    db.exec("CREATE INDEX IF NOT EXISTS idx_events_node_type_seq ON events(node_id, type, seq)");
    return { db, rigs: new RigRepository(db), sessions: new SessionRegistry(db) };
  };

  it("an external-CLI seat addressed by its external session name reads its own compactions", () => {
    const { db, rigs, sessions } = freshDb();
    const node = external(rigs, sessions, "ext-rig", "dev.ext", "work-term@ext-rig");
    expect(resolveGuardTarget(db, "work-term@ext-rig")).toBeNull();
    const reading = new WatchdogJobsRepository(db).findCompactionConditionForSession("work-term@ext-rig");
    expect(reading).toMatchObject({ status: "known", launchKey: sessions.currentOccupantTenure(node.id)!.generationUuid });
    db.close();
  });

  it("two unarchived external-CLI seats with that name are ambiguous: neither is read, the reading stays unknown", () => {
    const { db, rigs, sessions } = freshDb();
    external(rigs, sessions, "ext-rig", "dev.ext", "work-term@ext-rig");
    external(rigs, sessions, "ext-rig-2", "dev.ext2", "work-term@ext-rig", "other-term@ext-rig-2");   // the same external name on a second seat
    expect(new WatchdogJobsRepository(db).findCompactionConditionForSession("work-term@ext-rig")).toBeNull();
    db.close();
  });
});
