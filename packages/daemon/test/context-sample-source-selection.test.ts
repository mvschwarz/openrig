import { describe, expect, it } from "vitest";
import { EventBus } from "../src/domain/event-bus.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { ActivityGrantStore } from "../src/domain/activity-grants.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createFullTestDb } from "./helpers/test-app.js";

/**
 * A context watchdog that silently stops firing is the worst failure mode for the
 * context-usage feature: it drives compaction and alerts. A runner report that carries
 * tokens but no window cannot answer a percentage question, so it must not pre-empt a
 * stored sample that can.
 */
describe("context sample source selection", () => {
  it("reads the stored percentage when a fresher runner report carries only a count", () => {
    const db = createFullTestDb();
    try {
      const rigs = new RigRepository(db);
      const rig = rigs.createRig("ctx-rig");
      const node = rigs.addNode(rig.id, "dev.ctx", { runtime: "synth" });
      const sessions = new SessionRegistry(db);
      const session = sessions.registerSession(node.id, "dev-ctx@ctx-rig");
      const generation = sessions.currentOccupantTenure(node.id)!.generationUuid;
      db.prepare("INSERT INTO bindings (id,node_id,tmux_session,tmux_pane) VALUES ('b',?,'dev-ctx@ctx-rig','%1')").run(node.id);
      const grants = new ActivityGrantStore(db);
      const issued = grants.issue({ nodeId: node.id, generation, issuedBy: "test", scope: "context_report",
        run: { runId: "run-1", sessionId: session.id, binding: { runtime: "synth", runner: 0, pane: "%1", panePid: 101 } } });
      expect(grants.activate(issued.grantId)).toBe(true);

      // The seat has an eligible stored percentage for its current occupant.
      const storedAt = new Date().toISOString();
      db.prepare(`INSERT INTO context_usage(node_id,session_name,availability,source,used_percentage,context_window_size,sampled_at,occupant_generation)
        VALUES (?,'dev-ctx@ctx-rig','known','claude_statusline_json',75,1000000,?,?)`).run(node.id, storedAt, generation);

      // A fresher runner report arrives carrying a count but no window.
      const store = new AgentActivityStore({ db, eventBus: new EventBus(db) });
      const recorded = store.recordRunnerObservation(issued, { runId: "run-1", sequence: 1,
        occurredAt: new Date().toISOString(), observations: { context: { usedTokens: 5000 } } });
      expect(recorded.ok).toBe(true);

      const repo = new WatchdogJobsRepository(db);
      const sample = repo.findContextUsageForSession("dev-ctx@ctx-rig", generation);
      // A percentage rule must be able to evaluate: the stored percentage answers it.
      expect(sample?.usedPercentage).toBe(75);
    } finally {
      db.close();
    }
  });

  it("returns the token-only runner reading when no stored sample can answer", () => {
    const db = createFullTestDb();
    try {
      const rigs = new RigRepository(db);
      const rig = rigs.createRig("ctx-rig");
      const node = rigs.addNode(rig.id, "dev.ctx", { runtime: "synth" });
      const sessions = new SessionRegistry(db);
      const session = sessions.registerSession(node.id, "dev-ctx@ctx-rig");
      const generation = sessions.currentOccupantTenure(node.id)!.generationUuid;
      db.prepare("INSERT INTO bindings (id,node_id,tmux_session,tmux_pane) VALUES ('b',?,'dev-ctx@ctx-rig','%1')").run(node.id);
      const grants = new ActivityGrantStore(db);
      const issued = grants.issue({ nodeId: node.id, generation, issuedBy: "test", scope: "context_report",
        run: { runId: "run-1", sessionId: session.id, binding: { runtime: "synth", runner: 0, pane: "%1", panePid: 101 } } });
      expect(grants.activate(issued.grantId)).toBe(true);

      const store = new AgentActivityStore({ db, eventBus: new EventBus(db) });
      const recorded = store.recordRunnerObservation(issued, { runId: "run-1", sequence: 1,
        occurredAt: new Date().toISOString(), observations: { context: { usedTokens: 5000 } } });
      expect(recorded.ok).toBe(true);

      const repo = new WatchdogJobsRepository(db);
      const sample = repo.findContextUsageForSession("dev-ctx@ctx-rig", generation);
      // A count stays a count: no percentage is invented for it.
      expect(sample?.usedTokens).toBe(5000);
      expect(sample?.usedPercentage).toBeNull();
    } finally {
      db.close();
    }
  });

  it("reads the fresh stored percentage over a stale runner report that also carries a percentage", () => {
    const db = createFullTestDb();
    try {
      const rigs = new RigRepository(db);
      const rig = rigs.createRig("ctx-rig");
      const node = rigs.addNode(rig.id, "dev.ctx", { runtime: "synth" });
      const sessions = new SessionRegistry(db);
      const session = sessions.registerSession(node.id, "dev-ctx@ctx-rig");
      const generation = sessions.currentOccupantTenure(node.id)!.generationUuid;
      db.prepare("INSERT INTO bindings (id,node_id,tmux_session,tmux_pane) VALUES ('b',?,'dev-ctx@ctx-rig','%1')").run(node.id);

      // The seat booted, and its grant was issued, 20 minutes ago - before CONTEXT_SAMPLE_FRESHNESS_MS (10 min)
      // is even relevant, so a report from that window is valid but will read as stale against "now".
      const bootedAt = new Date(Date.now() - 20 * 60_000);
      db.prepare("UPDATE occupant_tenures SET boot_at = ? WHERE node_id = ? AND generation_uuid = ?")
        .run(bootedAt.toISOString(), node.id, generation);
      const grants = new ActivityGrantStore(db, () => bootedAt);
      const issued = grants.issue({ nodeId: node.id, generation, issuedBy: "test", scope: "context_report",
        run: { runId: "run-1", sessionId: session.id, binding: { runtime: "synth", runner: 0, pane: "%1", panePid: 101 } } });
      expect(grants.activate(issued.grantId)).toBe(true);

      // A fresh stored percentage for the seat's current occupant.
      const storedAt = new Date().toISOString();
      db.prepare(`INSERT INTO context_usage(node_id,session_name,availability,source,used_percentage,context_window_size,sampled_at,occupant_generation)
        VALUES (?,'dev-ctx@ctx-rig','known','claude_statusline_json',40,1000000,?,?)`).run(node.id, storedAt, generation);

      // A runner report filed 15 minutes ago (after boot/issuance, so it's a valid sample) - stale against "now"
      // by CONTEXT_SAMPLE_FRESHNESS_MS's 10-minute bar - that carries its own, different percentage.
      const store = new AgentActivityStore({ db, eventBus: new EventBus(db) });
      const staleOccurredAt = new Date(Date.now() - 15 * 60_000).toISOString();
      const recorded = store.recordRunnerObservation(issued, { runId: "run-1", sequence: 1,
        occurredAt: staleOccurredAt, observations: { context: { usedPercentage: 90 } } });
      expect(recorded.ok).toBe(true);

      const repo = new WatchdogJobsRepository(db);
      const sample = repo.findContextUsageForSession("dev-ctx@ctx-rig", generation);
      // The fresh stored sample must win: a stale runner percentage must not silently outrank it.
      expect(sample?.usedPercentage).toBe(40);
    } finally {
      db.close();
    }
  });
});
