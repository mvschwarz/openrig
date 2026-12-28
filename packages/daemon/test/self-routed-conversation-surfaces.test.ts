// A conversation that handed its work over naming itself as the return route (basis `caller`), as a front-door
// conversation under the name its person gave it does, reads its own queue. The stuck sweep already treats it so (#4163).
// The other two places a sender meets that address say so too: the wake record a create or handoff stores ("awaiting-pickup",
// never "Fix the address, or register the human") and the destination status a create, handoff or send prints
// ("conversation", never "No live seat by this name"). A route someone else named, a person's address and a stopped seat
// read as they did.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { createDaemon } from "../src/startup.js";
import { selfRoutedConversationTeaching } from "../src/domain/gateway/destination-resolver.js";
import { addHumanFragment, humansDir } from "../src/domain/gateway/human-registry.js";
import { OPENRIG_HOME } from "../src/openrig-compat.js";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const CONVERSATION = "desktop@client3";

describe("a self-routed conversation in the create receipt and destination status", () => {
  it("reads as a conversation that reads its own queue for a create, its wake record and a direct send; before it routes to itself, as before", async () => {
    const daemon = await createDaemon({ cmuxFactory: async () => { throw Object.assign(new Error("no socket"), { code: "ENOENT" }); }, tmuxExec: async () => "" });
    const { app, deps } = daemon;
    const post = (path: string, body: Record<string, unknown>, sender?: string) => app.request(path, {
      method: "POST", headers: { "content-type": "application/json", ...(sender ? { "x-openrig-session": sender } : {}) },
      body: JSON.stringify(body),
    });
    try {
      deps.rigRepo.createRig("client3");
      // This daemon has no bound seat, so its wake path fails open to a terminal; the wake record is read where a seat is
      // bound (queue-stuck-sweep-self-routed-conversation.test.ts, and the cases below). Here: the destination status.
      // Before the conversation hands any work over as itself, a question to it reads as today.
      const early = await post("/api/queue/create", { destinationSession: CONVERSATION, body: "Are you there?", summary: "early", nudge: false }, "dev-build@client3");
      expect(JSON.stringify((await early.json() as { advisories?: unknown }).advisories)).toContain("No live seat");

      // The front door hands its goal over as itself, routed to itself.
      const goal = await post("/api/queue/create", { destinationSession: "dev-build@client3", body: "Goal: a wake test", summary: "the goal",
        nudge: false, returnRoute: "self" }, CONVERSATION);
      expect(goal.status).toBe(201);
      expect(await goal.json()).toMatchObject({ returnRoute: CONVERSATION, returnRouteBasis: "caller" });

      // The team seat's question: its wake record and its destination status say the conversation reads its own queue.
      const ask = await post("/api/queue/create", { destinationSession: CONVERSATION, body: "Which name should the file use?",
        summary: "a question", nudge: false }, "dev-build@client3");
      const asked = await ask.json() as { advisories?: Array<Record<string, unknown>> };
      // Beside it, whether the conversation is listening now (an open wait): it isn't, and no wake reaches a conversation.
      expect(asked.advisories).toEqual([{ code: "destination_status", status: "conversation", destinationSession: CONVERSATION,
        availableDestinations: [], message: `${selfRoutedConversationTeaching(CONVERSATION)} A direct send can't reach a conversation; send work there as a queue item.` },
      expect.objectContaining({ code: "destination_reachability", destinationSession: CONVERSATION, listening: false, wakeReceiver: "none" })]);
      expect(JSON.stringify(asked)).not.toMatch(/No live seat|Fix the address|register the human/);

      // A direct send is recorded, not delivered, with the same status.
      const sent = await post("/api/transport/send", { session: CONVERSATION, text: "hello" }, "dev-build@client3");
      expect(sent.status).toBe(200);
      const sendBody = await sent.json() as { sent: boolean; destinationStatus?: { status?: string; message?: string } };
      expect(sendBody.sent).toBe(false);
      expect(sendBody.destinationStatus).toMatchObject({ status: "conversation" });
      expect(sendBody.destinationStatus?.message).not.toContain("No live seat");

      // An unknown seat in the same rig still warns, unchanged.
      expect(deps.queueRepo.destinationAdvisory("nobody@client3")).toMatchObject({ code: "unmatched_destination_seat", status: "missing" });
    } finally {
      vi.restoreAllMocks(); daemon.eventLoopMonitor.stop(); daemon.contextMonitor.stop();
      deps.seatActivityService?.stop(); daemon.db.close();
    }
  });

  it("a registered person's alias that routed work to itself before they were registered reads as the person's, not as a conversation", async () => {
    const daemon = await createDaemon({ cmuxFactory: async () => { throw Object.assign(new Error("no socket"), { code: "ENOENT" }); }, tmuxExec: async () => "" });
    const { app, deps } = daemon;
    try {
      deps.rigRepo.createRig("client3");
      // A bound seat, so an address with no binding classifies as it does on a daemon (an empty topology fails open).
      daemon.db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-lead', 'lead')").run();
      daemon.db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-lead', 'rig-lead', 'lead', 'claude-code', '/tmp')").run();
      daemon.db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('sess-lead', 'node-lead', 'lead@lead', 'running', '2026-11-29 09:00:00')").run();
      daemon.db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('bind-lead', 'node-lead', 'tmux', 'lead@lead', '%1')").run();
      const goal = await app.request("/api/queue/create", { method: "POST",
        headers: { "content-type": "application/json", "x-openrig-session": "sam@client3" },
        body: JSON.stringify({ destinationSession: "dev-build@client3", body: "Goal: a wake test", summary: "the goal", nudge: false, returnRoute: "self" }) });
      expect(goal.status).toBe(201);
      expect(await goal.json()).toMatchObject({ returnRoute: "sam@client3", returnRouteBasis: "caller" });
      // Then Sam is registered: their name at a rig resolves through the registry to sam@external, which the gateway delivers to.
      expect(addHumanFragment({ entityId: "sam", class: "human", displayName: "Sam", address: "sam@external",
        connectorBindings: [{ kind: "slack", connectorRef: "primary", secretsRef: "vault://slack/sam", role: "primary", handle: "USAM" }],
        prefs: { deliveryClass: "B" } }, OPENRIG_HOME)).toMatchObject({ ok: true });
      expect(deps.queueRepo.classifyDestinationOf("sam@client3")).toMatchObject({ class: "gateway-routable", resolvedHuman: "sam@external" });
      expect(deps.queueRepo.destinationAdvisory("sam@client3")).toBeNull();
    } finally {
      vi.restoreAllMocks(); daemon.eventLoopMonitor.stop(); daemon.contextMonitor.stop();
      deps.seatActivityService?.stop(); daemon.db.close();
      rmSync(join(OPENRIG_HOME, "gateway"), { recursive: true, force: true });
    }
  });

  it("with the human registry unreadable, an address that routed work to itself reads unknown, since it may be a person's alias", async () => {
    const daemon = await createDaemon({ cmuxFactory: async () => { throw Object.assign(new Error("no socket"), { code: "ENOENT" }); }, tmuxExec: async () => "" });
    const { app, deps } = daemon;
    try {
      deps.rigRepo.createRig("client3");
      const goal = await app.request("/api/queue/create", { method: "POST",
        headers: { "content-type": "application/json", "x-openrig-session": "sam@client3" },
        body: JSON.stringify({ destinationSession: "dev-build@client3", body: "Goal: a wake test", summary: "the goal", nudge: false, returnRoute: "self" }) });
      expect(goal.status).toBe(201);
      // A fragment that can't be read leaves the registry unreadable (not "nobody registered").
      mkdirSync(humansDir(OPENRIG_HOME), { recursive: true });
      writeFileSync(join(humansDir(OPENRIG_HOME), "broken.yaml"), "entityId: [unclosed\n");
      expect(deps.queueRepo.destinationAdvisory("sam@client3")).toMatchObject({ status: "unknown" });
      // Readable again, with nobody registered: the conversation reading is back.
      rmSync(join(OPENRIG_HOME, "gateway"), { recursive: true, force: true });
      expect(deps.queueRepo.destinationAdvisory("sam@client3")).toMatchObject({ status: "conversation" });
    } finally {
      vi.restoreAllMocks(); daemon.eventLoopMonitor.stop(); daemon.contextMonitor.stop();
      deps.seatActivityService?.stop(); daemon.db.close();
      rmSync(join(OPENRIG_HOME, "gateway"), { recursive: true, force: true });
    }
  });
});

describe("what still reads as before", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    // A bound seat, so an address with no binding classifies as it does on a daemon (an empty topology fails open).
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-lead', 'lead')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-lead', 'rig-lead', 'lead', 'claude-code', '/tmp')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('sess-lead', 'node-lead', 'lead@lead', 'running', '2026-11-29 09:00:00')").run();
    db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('bind-lead', 'node-lead', 'tmux', 'lead@lead', '%1')").run();
  });
  afterEach(() => db.close());

  const teachingOf = (address: string) => {
    const cls = repo.classifyDestinationOf(address);
    return cls.class === "unroutable" ? cls.teaching : cls.class;
  };

  it("a self-routed conversation's wake record says it reads its own queue; before it routes to itself, as today", async () => {
    expect(teachingOf(CONVERSATION)).toMatch(/^unroutable: .*Otherwise fix the address\.$/);
    await repo.create({ sourceSession: CONVERSATION, destinationSession: "lead@lead", body: "goal", nudge: false,
      returnRoute: CONVERSATION, returnRouteBasis: "caller" });
    expect(teachingOf(CONVERSATION)).toBe(selfRoutedConversationTeaching(CONVERSATION));
  });

  it("an address that names another host isn't this daemon's conversation, even with a route carried from there", async () => {
    const remote = `${CONVERSATION}@host-b`;
    const carried = await repo.create({ sourceSession: "lead@lead", destinationSession: "lead@lead", body: "carried", nudge: false });
    db.prepare("UPDATE queue_items SET return_route = ?, return_route_basis = 'caller' WHERE qitem_id = ?").run(remote, carried.qitemId);
    expect(repo.isSelfRoutedConversation(remote)).toBe(false);
    expect(teachingOf(remote)).toMatch(/^unroutable: .*Otherwise fix the address\.$/);
  });

  it("with no topology, a conversation that routed work to itself reads as one, and any other address fails open as before", async () => {
    for (const table of ["bindings", "sessions", "nodes", "rigs"]) db.prepare(`DELETE FROM ${table}`).run();
    expect(repo.classifyDestinationOf(CONVERSATION)).toMatchObject({ class: "pane-bound" });
    await repo.create({ sourceSession: CONVERSATION, destinationSession: "lead@lead", body: "goal", nudge: false,
      returnRoute: CONVERSATION, returnRouteBasis: "caller" });
    expect(teachingOf(CONVERSATION)).toBe(selfRoutedConversationTeaching(CONVERSATION));
    expect(repo.classifyDestinationOf("lead@lead")).toMatchObject({ class: "pane-bound" });
  });

  it("with no topology and the registry or rosters unread, a conversation that routed work to itself fails open to pane-bound, as before", async () => {
    for (const table of ["bindings", "sessions", "nodes", "rigs"]) db.prepare(`DELETE FROM ${table}`).run();
    await repo.create({ sourceSession: CONVERSATION, destinationSession: "lead@lead", body: "goal", nudge: false,
      returnRoute: CONVERSATION, returnRouteBasis: "caller" });
    const classOf = (opts: { loadHumanRegistry: () => { ok: true; entities: [] } | { ok: false; error: string }; hostedRosterUnavailable?: () => boolean }) =>
      new QueueRepository(db, new EventBus(db), { validateRig: () => true, ...opts }).classifyDestinationOf(CONVERSATION);
    // Not established either way, so the wake goes as it did before the conversation reading existed.
    expect(classOf({ loadHumanRegistry: () => ({ ok: false, error: "registry unreadable" }) })).toMatchObject({ class: "pane-bound" });
    expect(classOf({ loadHumanRegistry: () => ({ ok: true, entities: [] }), hostedRosterUnavailable: () => true })).toMatchObject({ class: "pane-bound" });
    // Both read: the conversation reading on an empty topology stays.
    expect(teachingOf(CONVERSATION)).toBe(selfRoutedConversationTeaching(CONVERSATION));
  });

  it("with the human registry unreadable or the rosters unavailable, an alias that routed work to itself gets no conversation teaching", async () => {
    const repoWith = (opts: { loadHumanRegistry: () => { ok: true; entities: [] } | { ok: false; error: string; noHumans?: true }; hostedRosterUnavailable?: () => boolean }) =>
      new QueueRepository(db, new EventBus(db), { validateRig: () => true, ...opts });
    await repo.create({ sourceSession: "sam@client3", destinationSession: "lead@lead", body: "goal", nudge: false,
      returnRoute: "sam@client3", returnRouteBasis: "caller" });
    const teaching = (r: QueueRepository) => { const cls = r.classifyDestinationOf("sam@client3"); return cls.class === "unroutable" ? cls.teaching : cls.class; };
    // Sam may be a registered person: neither reading is established, so it reads as it did before the conversation reading.
    expect(teaching(repoWith({ loadHumanRegistry: () => ({ ok: false, error: "registry unreadable" }) }))).toMatch(/^unroutable: .*Otherwise fix the address\.$/);
    expect(teaching(repoWith({ loadHumanRegistry: () => ({ ok: true, entities: [] }), hostedRosterUnavailable: () => true }))).toMatch(/^unroutable: .*Otherwise fix the address\.$/);
    // Nobody registered is a registry that was read.
    expect(teaching(repoWith({ loadHumanRegistry: () => ({ ok: false, error: "no human configured", noHumans: true }) })))
      .toBe(selfRoutedConversationTeaching("sam@client3"));
  });

  // An address naming nobody gets the general teaching, which points to the registered people
  // first, names the default only when there is one (a way to find the recipient, not proof the address means them), and
  // never asks for a made-up person. Nothing is registered or rerouted.
  it("the general teaching points to the registered people, naming the default only when there is one", () => {
    const owner = ["owner", "external"].join("@");
    const person = { entityId: "owner", class: "human", displayName: "Owner", address: owner, connectorBindings: [], prefs: {} };
    const teachingWith = (loadHumanRegistry: () => unknown) => {
      const cls = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: loadHumanRegistry as never })
        .classifyDestinationOf(CONVERSATION);
      return cls.class === "unroutable" ? cls.teaching : cls.class;
    };
    const checked = `unroutable: '${CONVERSATION}' has no terminal transport on this daemon and names no registered human — `
      + "no transport can hold this address (checked: tmux bindings + the human registry). ";
    // Can't read the registry: point to it, name nobody.
    expect(teachingWith(() => ({ ok: false, error: "registry unreadable" }))).toBe(checked
      + "If it's meant for a person, `rig gateway human list --json` lists who's registered, with their addresses; use the one you mean. Otherwise fix the address.");
    // One person registered: that's the default.
    expect(teachingWith(() => ({ ok: true, entities: [person] }))).toBe(checked
      + `If it's meant for a person, \`rig gateway human list --json\` lists who's registered, with their addresses; the default person is ${owner}, which finds a `
      + `recipient but doesn't prove '${CONVERSATION}' means them. Otherwise fix the address.`);
    // Nobody registered: say so, and that registering is the operator's setup step, not a name to make up.
    for (const empty of [() => ({ ok: true, entities: [] }), () => ({ ok: false, error: "no human configured", noHumans: true })]) {
      expect(teachingWith(empty)).toBe(checked + "If it's meant for a person, `rig gateway human list --json` shows nobody registered here yet. "
        + "Registering one is the operator's setup step (`rig gateway human add <id> --display-name \"<name>\" --delivery-class <A|B|C|D> --default`; "
        + "Studio does it for the person who installs it), not a new name to make up for this address. Otherwise fix the address.");
    }
  });

  it("a route someone else named isn't the address naming itself", async () => {
    await repo.create({ sourceSession: "lead@team", destinationSession: "worker@team", body: "goal", nudge: false,
      returnRoute: CONVERSATION, returnRouteBasis: "named" });
    expect(repo.isSelfRoutedConversation(CONVERSATION)).toBe(false);
    expect(teachingOf(CONVERSATION)).toMatch(/^unroutable: .*Otherwise fix the address\.$/);
  });

  it("a person's address that once routed to itself is still the gateway's to classify", async () => {
    await repo.create({ sourceSession: "human@kernel", destinationSession: "worker@team", body: "goal", nudge: false,
      returnRoute: "human@kernel", returnRouteBasis: "caller" });
    expect(repo.isSelfRoutedConversation("human@kernel")).toBe(false);
    expect(teachingOf("human@kernel")).toMatch(/^unroutable: /);
  });

  it("a stopped seat that once routed to itself keeps its stopped-seat reading", async () => {
    const bus = new EventBus(db);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig', 'team')").run();
    db.prepare("INSERT INTO nodes (id,rig_id,logical_id,runtime,cwd) VALUES ('worker', 'rig', 'worker', 'claude-code', '/tmp')").run();
    db.prepare("INSERT INTO sessions (id,node_id,session_name,status,intentionally_stopped,created_at) VALUES ('session-worker','worker','worker@team','exited',1,'2026-11-29T00:00:00Z')").run();
    db.transaction(() => bus.persistWithinTransaction({ type: "session.stopped", rigId: "rig", nodeId: "worker", sessionName: "worker@team",
      sessionId: "session-worker", reason: "idle_reap", operator: "daemon:seat-reaper" }))();
    await repo.create({ sourceSession: "worker@team", destinationSession: "lead@team", body: "earlier", nudge: false,
      returnRoute: "worker@team", returnRouteBasis: "caller" });
    expect(repo.isSelfRoutedConversation("worker@team")).toBe(false);
    const cls = repo.classifyDestinationOf("worker@team");
    expect(cls).toMatchObject({ class: "unroutable", stopped: true });
    expect(teachingOf("worker@team")).toContain("is a stopped seat (recorded reason: idle_reap)");
  });
});
