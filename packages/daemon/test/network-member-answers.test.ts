// A network member's agent answers a person's question as itself: a seat here with an active network binding settles a
// person's ask, recorded as the agent (never as a person), with the asked person kept and the person it's associated
// with, if any, named beside it; a retry finds the first answer; a seat whose binding ended, or that never had one, is
// refused as any agent seat is. Real SQLite (all migrations), people registered in a temporary home, and the real Mission
// Control route and write contract.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import { addHumanFragment } from "../src/domain/gateway/human-registry.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const ASKER = "writer@team";
const AGENT = "helper-agent@team";

describe("a network member's agent answers a person's question as itself", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let home: string;
  let app: Hono;
  let agentNode: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "network-member-answers-"));
    vi.stubEnv("OPENRIG_HOME", home);
    db = createAllMigrationsTestDb();
    const bus = new EventBus(db);
    repo = new QueueRepository(db, bus, { validateRig: () => true });
    const contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo, actionLog: new MissionControlActionLog(db) });
    app = new Hono();
    app.use("*", async (c, next) => { c.set("queueRepo" as never, repo as never); c.set("eventBus" as never, bus as never); c.set("missionControlWriteContract" as never, contract as never); await next(); });
    app.route("/api/mission-control", missionControlRoutes());
    // The agent's seat here, bound to its network's hub seat.
    const rigs = new RigRepository(db);
    const rig = rigs.createRig("team");
    agentNode = rigs.addNode(rig.id, "helper.agent", { role: "worker", runtime: "claude-code" }).id;
    new SessionRegistry(db).registerSession(agentNode, AGENT);
    bind("active");
  });
  afterEach(() => { vi.unstubAllEnvs(); db.close(); rmSync(home, { recursive: true, force: true }); });

  function bind(state: "active" | "revoked" | "disconnected") {
    db.prepare("UPDATE network_bindings SET state = 'disconnected' WHERE node_id = ? AND state = 'active'").run(agentNode);
    db.prepare(`INSERT INTO network_bindings (id, node_id, local_session, hub_url, hub_seat, state, created_at, updated_at)
      VALUES (?, ?, ?, 'https://hub.example/mcp', 'helper@team', ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`)
      .run(`netb-${Math.random().toString(16).slice(2)}`, agentNode, AGENT, state);
  }
  const register = (...ids: string[]) => {
    for (const entityId of ids) expect(addHumanFragment({
      entityId, class: "human", displayName: entityId, address: `${entityId}@external`,
      connectorBindings: [{ kind: "slack", connectorRef: "primary", secretsRef: `vault://slack/${entityId}`, role: "primary", handle: `U${entityId.toUpperCase()}` }],
      prefs: { deliveryClass: "B" },
    }, home)).toMatchObject({ ok: true });
  };
  const ask = (to: string) => repo.create({ sourceSession: ASKER, destinationSession: to, body: "Ship the draft?",
    summary: "Ship the draft?", humanIntent: "decision", evidenceRef: "/fixture/ask", nudge: false } as never);
  async function act(body: Record<string, unknown>) {
    const response = await app.request("/api/mission-control/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  }
  const last = (qitemId: string) => db.prepare("SELECT state, actor_session, transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id DESC LIMIT 1")
    .get(qitemId) as { state: string; actor_session: string; transition_note: string };
  const audit = (qitemId: string) => {
    const row = db.prepare("SELECT actor_session, audit_notes_json FROM mission_control_actions WHERE qitem_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(qitemId) as { actor_session: string; audit_notes_json: string | null };
    return { actor: row.actor_session, notes: row.audit_notes_json ? JSON.parse(row.audit_notes_json) : null };
  };
  const replies = (qitemId: string) => repo.list({ limit: 100 }).filter((item) => item.replyTo === qitemId);

  it("with no person associated: recorded as the agent on the person's ask, and the asker reads exactly that", async () => {
    register("sam");
    const sams = await ask("sam@external");
    const result = await act({ verb: "answer", qitemId: sams.qitemId, actorSession: AGENT, decision: "Ship it", auditNotes: { route: "network-member", association: null } });
    expect(result.status).toBe(200);
    expect(last(sams.qitemId)).toMatchObject({ state: "done", actor_session: AGENT });
    expect(last(sams.qitemId).transition_note).toContain(`reply from ${AGENT}, a network member's agent, on sam@external's ask; not answered by sam@external`);
    expect(audit(sams.qitemId)).toEqual({ actor: AGENT, notes: { route: "network-member", asked: "sam@external", association: null } });
    const [reply] = replies(sams.qitemId);
    expect(reply).toMatchObject({ sourceSession: AGENT, destinationSession: ASKER, summary: `${AGENT} answered sam@external's ask: Ship the draft?` });
    expect(reply!.body).toContain(`Answered by ${AGENT}, a network member's agent, on sam@external's ask in OpenRig.`);
  });

  it("associated with a person: shown as the agent associated with them, never as that person answering", async () => {
    register("sam", "pat");
    const sams = await ask("sam@external");
    expect((await act({ verb: "answer", qitemId: sams.qitemId, actorSession: AGENT, decision: "Ship it",
      auditNotes: { route: "network-member", association: "pat@external" } })).status).toBe(200);
    expect(last(sams.qitemId).actor_session).toBe(AGENT);
    expect(audit(sams.qitemId)).toEqual({ actor: AGENT, notes: { route: "network-member", asked: "sam@external", association: "pat@external" } });
    const [reply] = replies(sams.qitemId);
    expect(reply!.sourceSession).toBe(AGENT);
    expect(reply!.body).toContain(`Answered by ${AGENT}, a network member's agent associated with pat@external, on sam@external's ask in OpenRig.`);
    expect(reply!.body).not.toContain("Answered by pat@external");
  });

  it("a retry of the same answer finds the first: no second reply, and the ask closed once", async () => {
    register("sam");
    const sams = await ask("sam@external");
    const first = await act({ verb: "answer", qitemId: sams.qitemId, actorSession: AGENT, decision: "Ship it" });
    const again = await act({ verb: "answer", qitemId: sams.qitemId, actorSession: AGENT, decision: "Ship it" });
    expect(first.status).toBe(200);
    expect(again).toMatchObject({ status: 200, body: { answer: { outcome: "answered", message: expect.stringContaining("Already answered") } } });
    expect(replies(sams.qitemId)).toHaveLength(1);
    expect((db.prepare("SELECT COUNT(*) AS n FROM queue_transitions WHERE qitem_id = ? AND state = 'done'").get(sams.qitemId) as { n: number }).n).toBe(1);
  });

  it("a seat whose binding was revoked or disconnected, or that never had one, can't answer: nothing is recorded", async () => {
    register("sam");
    for (const ended of ["revoked", "disconnected"] as const) {
      bind(ended);
      const sams = await ask("sam@external");
      expect(await act({ verb: "answer", qitemId: sams.qitemId, actorSession: AGENT, decision: "Ship it" }))
        .toMatchObject({ status: 400, body: { error: "answer_not_recorded" } });
      expect(repo.getById(sams.qitemId)?.state).toBe("pending");
      expect(replies(sams.qitemId)).toHaveLength(0);
    }
    const sams = await ask("sam@external");
    expect(await act({ verb: "answer", qitemId: sams.qitemId, actorSession: "other-agent@team", decision: "Ship it" }))
      .toMatchObject({ status: 400, body: { error: "answer_not_recorded" } });
    expect(replies(sams.qitemId)).toHaveLength(0);
  });
});
