// A person's Claude Desktop conversation reaches its team through `rig mcp serve --front-door`, under the name
// its person gave it (OPENRIG_SESSION_NAME=desktop@client3), and hands its work over with `returnRoute: "self"`: the route
// is recorded with basis `caller`. Its team seat's question to that address can't be pushed anywhere; the conversation
// reads its own queue, as an issued address's conversation does (#3964). Before, the sweep filed an `undelivered-wake`
// recovery to the seat that asked (client 3, 0.7.26 r1), which only made it chase a delivery the front door handles. Now
// it gets the issued address's treatment: no finding per row, and one standing notice for work left unclaimed. A route
// someone else named stays reported (queue-stuck-sweep-issued-conversation.test.ts), and a stopped seat stays a stopped
// seat even if it once named itself as a route.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository, type QueueItem } from "../src/domain/queue-repository.js";
import { queueRoutes } from "../src/routes/queue.js";
import { createStuckSweepStatus, runStuckSweep, STUCK_SWEEP_FINDING_TAG, unclaimedBacklogTag } from "../src/domain/queue-stuck-sweep.js";
import { selfRoutedConversationTeaching } from "../src/domain/gateway/destination-resolver.js";

const SEAT = "dev-build@client3";
const CONVERSATION = "desktop@client3";

function routes(repo: QueueRepository, bus: EventBus, db: Database.Database): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("db" as never, db as never); c.set("queueRepo" as never, repo as never); c.set("eventBus" as never, bus as never); await next();
  });
  app.route("/api/queue", queueRoutes());
  return app;
}

describe("stuck sweep: a front-door conversation under the name its person gave it", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: QueueRepository;
  let typed: string[];

  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db, ALL_MIGRATIONS);
    bus = new EventBus(db);
    repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    typed = [];
    repo.attachTransport({ send: async (destination: string) => {
      typed.push(destination);
      return { ok: true, verified: true, sent: true, inputPhase: "written" };
    } } as never);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-client3', 'client3')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-build', 'rig-client3', 'dev-build', 'claude-code', '/tmp')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('sess-build', 'node-build', ?, 'running', '2026-11-29 09:00:00')").run(SEAT);
    db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('bind-build', 'node-build', 'tmux', ?, '%1')").run(SEAT);
  });
  afterEach(() => db.close());

  /** The conversation hands its goal to the team seat as the front door's create does: as itself, routed to itself. */
  async function handOver(): Promise<void> {
    const res = await routes(repo, bus, db).request("/api/queue/create", {
      method: "POST",
      headers: { "content-type": "application/json", "x-openrig-session": CONVERSATION },
      body: JSON.stringify({ qitemId: "qitem-waketest-c3x7k2", destinationSession: SEAT, body: "Goal: a wake test", summary: "the goal",
        nudge: false, returnRoute: "self" }),
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ returnRoute: CONVERSATION, returnRouteBasis: "caller" });
  }
  /** The seat's question for the conversation, created and woken as a seat's `rig queue create` is. */
  async function ask(ageMinutes = 0): Promise<QueueItem> {
    const row = await repo.create({ sourceSession: SEAT, destinationSession: CONVERSATION, body: "Which name should the file use?", summary: "the file's name" });
    if (ageMinutes) age(row.qitemId, ageMinutes);
    return repo.getById(row.qitemId)!;
  }
  function age(qitemId: string, minutes: number): void {
    const at = new Date(Date.now() - minutes * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET ts_created = ?, ts_updated = ?, claimed_at = CASE WHEN claimed_at IS NULL THEN NULL ELSE ? END WHERE qitem_id = ?")
      .run(at, at, at, qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(at, qitemId);
  }
  const sweep = () => runStuckSweep({ db, queueRepo: repo, status: createStuckSweepStatus(), unclaimedAgeMinutes: 60, log: () => {},
    isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => null, resolveOperatorSeat: () => null });
  const findings = (): QueueItem[] => repo.list({ limit: 500 }).filter((r) => (r.tags ?? []).includes(STUCK_SWEEP_FINDING_TAG));

  it.each(["named", "carried"])("a %s route does not classify the local spelling as self-routed", async kind => {
    await repo.create({sourceSession: SEAT, destinationSession: SEAT, body: "earlier", nudge: false,
      returnRoute: kind === "named" ? CONVERSATION : CONVERSATION + "@remote-host",
      returnRouteBasis: kind === "named" ? "named" : "caller"});
    expect(repo.isSelfRoutedConversation(CONVERSATION)).toBe(false);
    await ask();
    await sweep();
    expect(findings().map(f => f.body.split("\n")[0])).toEqual(["STUCK SWEEP FINDING (undelivered-wake)"]);
  });

  it("a former self-routed conversation that gains a pane uses the real wake route", async () => {
    await handOver();
    expect(repo.isIssuedConversation(CONVERSATION)).toBe(false);
    const oldQuestion = await ask();
    await sweep();
    expect(findings()).toEqual([]);
    db.prepare("INSERT INTO nodes (id,rig_id,logical_id,runtime,cwd) VALUES ('node-desktop','rig-client3','desktop','claude-code','/tmp')").run();
    db.prepare("INSERT INTO sessions (id,node_id,session_name,status,created_at) VALUES ('sess-desktop','node-desktop',?,'running','2026-11-29T00:00:00Z')").run(CONVERSATION);
    db.prepare("INSERT INTO bindings (id,node_id,attachment_type,tmux_session,tmux_pane) VALUES ('bind-desktop','node-desktop','tmux',?,'%2')").run(CONVERSATION);
    expect(repo.classifyDestinationOf(CONVERSATION).class).not.toBe("unroutable");
    await sweep();
    expect(typed).toContain(CONVERSATION);
    expect(repo.getById(oldQuestion.qitemId)!.lastNudgeResult).not.toMatch(/^unroutable:/);
    typed.length = 0;
    await ask();
    expect(typed).toContain(CONVERSATION);
  });

  it("client 3's case: the seat's question waits for the conversation to read it, with no recovery to the seat and nothing typed", async () => {
    await handOver();
    const question = await ask();
    // Its wake record says the conversation reads its own queue, never to fix the address.
    expect(question.lastNudgeResult).toBe(selfRoutedConversationTeaching(CONVERSATION));
    await sweep();
    expect(findings()).toEqual([]);
    expect(typed).toEqual([]);
  });

  it("before the conversation hands any work over as itself, its address is reported as before", async () => {
    await ask();
    await sweep();
    expect(findings().map((f) => f.body.split("\n")[0])).toEqual(["STUCK SWEEP FINDING (undelivered-wake)"]);
  });

  it("work it leaves unclaimed past the unclaimed age is one standing notice to the seat that asked, saying only what OpenRig knows", async () => {
    await handOver();
    const rows = [await ask(61), await ask(90)];
    await sweep();
    const [notice, ...more] = findings();
    expect(more).toEqual([]);
    expect(notice).toMatchObject({ destinationSession: SEAT, sourceSession: CONVERSATION });
    expect(notice!.tags).toContain(unclaimedBacklogTag(CONVERSATION));
    expect(notice!.body).toContain(`conversation: ${CONVERSATION} (a conversation that named itself as its work's return route, not a seat`);
    for (const row of rows) expect(notice!.body).toContain(`- ${row.qitemId}, unclaimed since ${row.tsCreated}, from ${SEAT}: the file's name`);
    expect(notice!.body).not.toMatch(/hosted member|check-ins|Fix the address|register the human/i);
  });

  it("a question the conversation claimed and hasn't moved goes to the seat that asked, without telling it to fix the address", async () => {
    await handOver();
    const question = await ask();
    repo.claim({ qitemId: question.qitemId, destinationSession: CONVERSATION });
    age(question.qitemId, 20);
    await sweep();
    const [finding, ...more] = findings();
    expect(more).toEqual([]);
    expect(finding).toMatchObject({ destinationSession: SEAT });
    expect(finding!.body).toContain("STUCK SWEEP FINDING (stalled-after-claim)");
    expect(finding!.body).toContain(`; ${CONVERSATION} is a conversation that named itself as its work's return route`);
    expect(finding!.body).not.toMatch(/fix the address|hosted member/i);
  });
});

describe("stuck sweep: a stopped seat that once named itself as a route", () => {
  it("is still a stopped seat: its waiting work keeps its recovery", async () => {
    const db = new Database(":memory:");
    migrate(db, ALL_MIGRATIONS);
    const bus = new EventBus(db);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig', 'team')").run();
    for (const [node, session, status, stopped] of [["sender", "sender@team", "running", 0], ["worker", "worker@team", "exited", 1]] as const) {
      db.prepare("INSERT INTO nodes (id,rig_id,logical_id,runtime,cwd) VALUES (?, 'rig', ?, 'claude-code', '/tmp')").run(node, node);
      db.prepare("INSERT INTO sessions (id,node_id,session_name,status,intentionally_stopped,created_at) VALUES (?,?,?,?,?,'2026-11-29T00:00:00Z')")
        .run(`session-${node}`, node, session, status, stopped);
    }
    db.prepare("INSERT INTO bindings (id,node_id,attachment_type,tmux_session,tmux_pane) VALUES ('binding-sender','sender','tmux','sender@team','%1')").run();
    db.transaction(() => bus.persistWithinTransaction({ type: "session.stopped", rigId: "rig", nodeId: "worker", sessionName: "worker@team",
      sessionId: "session-worker", reason: "idle_reap", operator: "daemon:seat-reaper" }))();
    const repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    repo.attachTransport({ send: async () => ({ ok: true, verified: true, sent: true, inputPhase: "written" }) } as never);
    // Earlier, while it ran, the worker handed work on routed to itself.
    await repo.create({ sourceSession: "worker@team", destinationSession: "sender@team", body: "earlier", nudge: false,
      returnRoute: "worker@team", returnRouteBasis: "caller" });
    // A seat is never a conversation, whatever routes it once recorded.
    expect(repo.isSelfRoutedConversation("worker@team")).toBe(false);
    const res = await routes(repo, bus, db).request("/api/queue/create", { method: "POST", headers: {
      "content-type": "application/json", "x-openrig-session": "sender@team",
    }, body: JSON.stringify({ qitemId: "qitem-stopped", destinationSession: "worker@team", body: "Please check the draft." }) });
    expect(res.status).toBe(201);
    await runStuckSweep({ db, queueRepo: repo, status: createStuckSweepStatus(), unclaimedAgeMinutes: 60, now: new Date(Date.now() + 9_000),
      log: () => {}, isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => null, resolveOperatorSeat: () => null });
    const found = repo.list({ limit: 100 }).filter((item) => (item.tags ?? []).includes(STUCK_SWEEP_FINDING_TAG));
    expect(found).toHaveLength(1);
    expect(found[0]!.body).toContain("work is waiting for a stopped seat");
    db.close();
  });
});

describe("stuck sweep: a hosted member or an attached seat that once named itself as a route", () => {
  const HOSTED = "helper@hub";
  const ATTACHED = "outside@hub";
  let db: Database.Database;
  let repo: QueueRepository;

  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db, ALL_MIGRATIONS);
    const bus = new EventBus(db);
    repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }),
      isHostedMember: (d) => d === HOSTED, hostedWake: () => null, hostedMembers: () => [] });
    repo.attachTransport({ send: async () => ({ ok: true, verified: true, sent: true, inputPhase: "written" }) } as never);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-hub', 'hub')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-lead', 'rig-hub', 'lead', 'claude-code', '/tmp')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('sess-lead', 'node-lead', 'lead@hub', 'running', '2026-11-29 09:00:00')").run();
    db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('bind-lead', 'node-lead', 'tmux', 'lead@hub', '%1')").run();
    // A seat joined with `rig attach` as an external CLI: a binding with no pane.
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-outside', 'rig-hub', 'outside', 'claude-code', '/tmp')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('sess-outside', 'node-outside', ?, 'running', '2026-11-29 09:00:00')").run(ATTACHED);
    db.prepare("INSERT INTO bindings (id, node_id, attachment_type) VALUES ('bind-outside', 'node-outside', 'external_cli')").run();
  });
  afterEach(() => db.close());

  it.each([
    ["a hosted member", HOSTED, "check-ins:"],
    ["an attached seat", ATTACHED, "a seat attached from an outside program"],
  ])("%s keeps its own reading and its own notice", async (_label, address, ownText) => {
    await repo.create({ sourceSession: address, destinationSession: "lead@hub", body: "earlier", nudge: false,
      returnRoute: address, returnRouteBasis: "caller" });
    expect(repo.isSelfRoutedConversation(address)).toBe(false);
    for (const minutes of [61, 90]) {
      const row = await repo.create({ sourceSession: "lead@hub", destinationSession: address, body: "work", summary: "work" });
      const at = new Date(Date.now() - minutes * 60_000).toISOString();
      db.prepare("UPDATE queue_items SET ts_created = ?, ts_updated = ? WHERE qitem_id = ?").run(at, at, row.qitemId);
      db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(at, row.qitemId);
    }
    await runStuckSweep({ db, queueRepo: repo, status: createStuckSweepStatus(), unclaimedAgeMinutes: 60, log: () => {},
      isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => null, resolveOperatorSeat: () => null });
    const [notice, ...more] = repo.list({ limit: 500 }).filter((r) => (r.tags ?? []).includes(unclaimedBacklogTag(address)));
    expect(more).toEqual([]);
    expect(notice!.body).toContain(ownText);
    expect(notice!.body).not.toContain("named itself");
  });
});
