import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { ProviderHoldsStore, WakeAttemptsStore, wakeDecisionReader } from "../src/domain/wake-records.js";
import { WakeGate } from "../src/domain/wake-gate.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { createFullTestDb } from "./helpers/test-app.js";

// The wake record at the two shared send points: a transport send that carries `wake`, and the queue's wake funnel.
describe("wake records at the send points", () => {
  let db: Database.Database;
  let sessionRegistry: SessionRegistry;
  let transport: SessionTransport;
  let gate: WakeGate;
  let screen: string;
  let bus: EventBus;

  beforeEach(() => {
    db = createFullTestDb();
    const rigRepo = new RigRepository(db);
    sessionRegistry = new SessionRegistry(db);
    const rig = rigRepo.createRig("my-rig");
    const node = rigRepo.addNode(rig.id, "dev.impl", { role: "worker", runtime: "synth" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@my-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateBinding(node.id, { tmuxSession: "dev-impl@my-rig" });
    sessionRegistry.recordCommunityHarnessSelection(session.id, "synth");
    screen = "custom harness screen";
    const tmux = {
      hasSession: async () => true, probeSession: async () => ({ state: "present" as const }),
      sendText: vi.fn(async (_t: string, text: string) => { screen = text; return { ok: true as const }; }),
      sendKeys: vi.fn(async () => ({ ok: true as const })), capturePaneContent: async () => screen,
      listPanes: async () => [], getPaneCommand: async () => "node", isPaneInMode: async () => false,
      cancelPaneMode: async () => ({ ok: true as const }), getPanePid: async () => null,
    } as unknown as TmuxAdapter;
    bus = new EventBus(db);
    transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux, sleep: async () => {}, eventBus: bus });
    const attempts = new WakeAttemptsStore(db);
    const nodeOf = db.prepare("SELECT node_id FROM sessions WHERE session_name = ? ORDER BY id DESC LIMIT 1");
    gate = new WakeGate({ reader: wakeDecisionReader({ drainHolds: () => false, holds: new ProviderHoldsStore(db), attempts }), attempts,
      seatOf: (name) => {
        const row = nodeOf.get(name) as { node_id: string } | undefined;
        return row ? { nodeId: row.node_id, generation: null, sessionName: name } : null;
      } });
    transport.attachWakeGate(gate);
  });
  afterEach(() => db.close());

  const rows = () => db.prepare("SELECT decider, kind, subject, verdict, enforced, fact IS NOT NULL AS completed FROM wake_attempts ORDER BY rowid").all();
  const facts = () => db.prepare("SELECT fact, route, transport_attempt_id FROM wake_attempts ORDER BY rowid").all() as Array<{ fact: string; route: string | null; transport_attempt_id: string | null }>;

  it("records one attempt for a send that carries `wake`, with its receipt, and none for one that doesn't", async () => {
    await transport.send("dev-impl@my-rig", "a notice", { openrigNotice: true,
      wake: { decider: "attention-probe", kind: "notice", subject: "dev-impl@my-rig", evidenceKey: "p-1" } });
    await transport.send("dev-impl@my-rig", "plain", { openrigNotice: true });
    expect(rows()).toEqual([{ decider: "attention-probe", kind: "notice", subject: "dev-impl@my-rig", verdict: "deliver", enforced: 0, completed: 1 }]);
  });

  it("records a queue wake once, at the funnel, with what the route said", async () => {
    const queue = new QueueRepository(db, new EventBus(db), { transport, validateRig: () => true });
    queue.attachWakeGate(gate);
    const item = await queue.create({ sourceSession: "sender@my-rig", destinationSession: "dev-impl@my-rig", body: "assigned task", nudge: false });
    await queue.maybeNudge(item.qitemId, item.destinationSession, true, item.sourceSession);
    expect(rows()).toEqual([{ decider: "queue", kind: "work-wake", subject: item.qitemId, verdict: "deliver", enforced: 0, completed: 1 }]);
  });

  it("names the transport's own delivery-evidence attempt, so the two records of one send join", async () => {
    const evidence: string[] = [];
    bus.subscribe((event) => { if (event.type === "transport.delivery_evidence") evidence.push((event as { attemptId: string }).attemptId); });
    await transport.send("dev-impl@my-rig", "a notice", { openrigNotice: true,
      wake: { decider: "attention-probe", kind: "notice", subject: "dev-impl@my-rig", evidenceKey: "p-1" } });
    expect(evidence).toHaveLength(1);
    expect(facts()).toEqual([{ fact: "accepted", route: "terminal", transport_attempt_id: evidence[0] }]);
  });

  it("a refusal before any input is recorded not delivered, not uncertain", async () => {
    await expect(transport.send("dev-impl@my-rig", "a notice", { openrigNotice: true,
      wake: { decider: "compaction", kind: "compaction", subject: "attempt-1", evidenceKey: "prep" },
      beforeWrite: () => { throw Object.assign(new Error("preparation stopped"), { code: "preparation_stopped" }); } })).rejects.toThrow();
    expect(facts().map((r) => r.fact)).toEqual(["not-delivered"]);
  });

  it("a queue wake the transport deposits for the hook bridge is queued, on the bridge's route", async () => {
    const bridged = { send: vi.fn(async () => ({ ok: true, outcome: "bridged", sent: false, inputPhase: "not_reached" })) };
    const queue = new QueueRepository(db, new EventBus(db), { transport: bridged as never, validateRig: () => true });
    queue.attachWakeGate(gate);
    const item = await queue.create({ sourceSession: "sender@my-rig", destinationSession: "dev-impl@my-rig", body: "assigned task", nudge: false });
    await queue.maybeNudge(item.qitemId, item.destinationSession, true, item.sourceSession);
    expect(bridged.send).toHaveBeenCalledTimes(1);
    expect(facts()).toEqual([{ fact: "queued-not-started", route: "hook-bridge", transport_attempt_id: null }]);
  });
});
