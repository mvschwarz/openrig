// A network member's agent answers a person's question in its room as itself: a seat here with an active network binding
// settles a person's ask from a seat bound to the same network, recorded as the agent (never as a person), with the asked
// person kept and the person it's associated with, if any, named beside it; a retry finds the first answer; a seat whose
// binding ended, or that never had one, is refused as any agent seat is. An ask from another network's seat or an unbound
// seat isn't its room's, and a runner's permission request or a host pairing request stays a person's (an agent's answer
// isn't their consent). Real SQLite (all migrations), people registered in a temporary home, and the real Mission Control
// route and write contract.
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
import { queueRoutes } from "../src/routes/queue.js";
import { addHumanFragment } from "../src/domain/gateway/human-registry.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const ASKER = "writer@team";
const AGENT = "helper-agent@team";
const OTHER_NETWORK = "scout@team";
const UNBOUND = "lead@team";
/** The networks the hub said its participants are on, and the agent's address on them. */
const CREW = "net7f3a9c";
const ELSEWHERE = "net2b8e01";
const AGENT_ADDRESS = `${AGENT}@host-1a2b3c4d`;

describe("a network member's agent answers a person's question as itself", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let home: string;
  let app: Hono;
  let agentNode: string;
  let askerNode: string;
  /** A seat on the fixture's rig: its node, with a session of that name. */
  let seat: (logicalId: string, session: string) => string;
  let rigs: RigRepository;
  let rigId: string;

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
    app.route("/api/queue", queueRoutes());
    // The agent's seat and the asking seat here, both bound to the network CREW (the network the hub said, never read from
    // an address), and a seat bound to another network on the same hub. The unbound seat has no binding.
    rigs = new RigRepository(db);
    rigId = rigs.createRig("team").id;
    seat = (logicalId: string, session: string) => {
      const nodeId = rigs.addNode(rigId, logicalId, { role: "worker", runtime: "claude-code" }).id;
      new SessionRegistry(db).registerSession(nodeId, session);
      return nodeId;
    };
    agentNode = seat("helper.agent", AGENT);
    askerNode = seat("writer.ask", ASKER);
    bind("active");
    bindTo(askerNode, ASKER, "con_writer");
    bindTo(seat("scout.other", OTHER_NETWORK), OTHER_NETWORK, "con_scout", { network: ELSEWHERE });
  });
  afterEach(() => { vi.unstubAllEnvs(); db.close(); rmSync(home, { recursive: true, force: true }); });

  /** Bind a seat, ending its earlier binding, to the participant the hub issued `connection`, on the network it said
   *  (CREW unless given), at the address it answered (the seat's own name at this machine's id unless given): with a hub
   *  URL, or `through` an enrollment here (its id here, and the account's installation its name was listed under), as rig
   *  network connect does. Each bind is a new binding. */
  function bindTo(nodeId: string, session: string, connection: string, opts: { network?: string | null; hubSeat?: string;
    state?: "active" | "revoked" | "disconnected"; hubUrl?: string; through?: { enrollment: string; listedUnder: string } } = {}): string {
    db.prepare("UPDATE network_bindings SET state = 'disconnected' WHERE node_id = ? AND state = 'active'").run(nodeId);
    const id = `netb-${Math.random().toString(16).slice(2)}`;
    const network = opts.network === undefined ? CREW : opts.network;
    db.prepare(`INSERT INTO network_bindings (id, node_id, local_session, hub_url, hub_seat, connection_id, network_id, state, created_at, updated_at,
      installation_id, participant_name, account_installation_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ?, ?, ?)`)
      .run(id, nodeId, session, opts.hubUrl ?? "https://hub.example/mcp", opts.hubSeat ?? `${session}@host-1a2b3c4d`, connection, network,
        opts.state ?? "active", opts.through?.enrollment ?? null, opts.through ? session : null, opts.through?.listedUnder ?? null);
    return id;
  }
  const bind = (state: "active" | "revoked" | "disconnected") => bindTo(agentNode, AGENT, "con_helper", { state });
  const register = (...ids: string[]) => {
    for (const entityId of ids) expect(addHumanFragment({
      entityId, class: "human", displayName: entityId, address: `${entityId}@external`,
      connectorBindings: [{ kind: "slack", connectorRef: "primary", secretsRef: `vault://slack/${entityId}`, role: "primary", handle: `U${entityId.toUpperCase()}` }],
      prefs: { deliveryClass: "B" },
    }, home)).toMatchObject({ ok: true });
  };
  const ask = (to: string, from = ASKER, extra: Record<string, unknown> = {}) => repo.create({ sourceSession: from, destinationSession: to,
    body: "Ship the draft?", summary: "Ship the draft?", humanIntent: "decision", evidenceRef: "/fixture/ask", nudge: false, ...extra } as never);
  const SHIP = [{ id: "ship", question: "Ship the draft?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }];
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

  it.each([false, true])("a room seat's question in a person's own conversation: its answer is said as the agent's, never as given in Studio or as its conversation (parts: %s)", async parts => {
    // The person's conversation hands its goal to the room seat with `--return-route auto`, and OpenRig issues it an address.
    const created = await app.request("/api/queue/create", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationSession: ASKER, body: "Help with this project", summary: "goal", nudge: false, returnRoute: "auto" }) },
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } });
    expect(created.status).toBe(201);
    const conversation = (await created.json() as { returnRoute: string }).returnRoute;
    const question = await ask(conversation, ASKER, parts ? { humanQuestions: SHIP } : {});
    const result = await act({ verb: "answer", qitemId: question.qitemId, actorSession: AGENT, decision: "Ship it",
      ...(parts ? { questionId: "ship" } : {}), auditNotes: { route: "network-member", association: null } });
    expect(result.status).toBe(200);
    const message = (result.body.answer as { message: string }).message;
    expect(message).toContain(", and the person's conversation shows it answered.");
    expect(message).not.toContain("your conversation");
    expect(last(question.qitemId)).toEqual({ state: "done", actor_session: AGENT, transition_note: `answered by ${AGENT}, a network member's agent` });
    const [reply] = replies(question.qitemId);
    expect(reply).toMatchObject({ sourceSession: AGENT, destinationSession: ASKER });
    expect(reply!.body).toContain(`\nAnswered by ${AGENT}, a network member's agent, with these words; ${conversation} shows it answered.`);
    expect(reply!.body).not.toContain("in Studio");
    expect(repo.conversationAnswer(repo.getById(question.qitemId)!)).toMatchObject({ by: AGENT, place: "elsewhere" });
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

  it("only its room's asks: one from another network's seat or an unbound seat is refused on every answer path, while a registered person still answers it", async () => {
    register("sam", "pat");
    for (const asker of [OTHER_NETWORK, UNBOUND]) {
      const sams = await ask("sam@external", asker, { humanQuestions: SHIP });
      expect(repo.answersAsk(sams, AGENT)).toBe(false);
      expect(await act({ verb: "answer", qitemId: sams.qitemId, actorSession: AGENT, decision: "Ship it" }))
        .toMatchObject({ status: 400, body: { error: "answer_not_recorded" } });
      // The queue's own answer record, as a click arrives, refuses it too.
      expect(await repo.recordHumanAnswer({ qitemId: sams.qitemId, actorSession: AGENT, questionId: "ship", optionId: "yes" }))
        .toMatchObject({ status: "not-applicable", reason: "not-the-asked-human" });
      expect(repo.getById(sams.qitemId)?.state).toBe("pending");
      expect(replies(sams.qitemId)).toHaveLength(0);
      expect(repo.answersAsk(sams, "pat@external")).toBe(true);
    }
  });

  it("a runner's permission request or a host pairing request from its room stays a person's: the agent's approve, deny or answer is refused, and nothing is recorded", async () => {
    register("sam", "pat");
    const permission = await ask("sam@external", ASKER, { summary: "Allow a command?", body: "Run the migration?",
      tags: ["runner-permission", `permission-node:${askerNode}`, "permission-generation:g1"] });
    // The same asking seat's ordinary ask is the agent's to answer; its permission request isn't.
    expect(repo.answersAsk(await ask("sam@external"), AGENT)).toBe(true);
    expect(repo.answersAsk(permission, AGENT)).toBe(false);
    expect(repo.answersAsk(permission, "pat@external")).toBe(true);
    for (const body of [{ verb: "approve" }, { verb: "deny" }, { verb: "answer", decision: "yes" }]) {
      const result = await act({ ...body, qitemId: permission.qitemId, actorSession: AGENT });
      expect(result.status).toBeGreaterThanOrEqual(400);
      expect(repo.getById(permission.qitemId)?.state).toBe("pending");
    }
    expect(replies(permission.qitemId)).toHaveLength(0);
    const pairing = await ask("sam@external", "host-pair@kernel", { evidenceRef: "pair-request:fixture" });
    expect(repo.answersAsk(pairing, AGENT)).toBe(false);
    expect(repo.answersAsk(pairing, "pat@external")).toBe(true);
  });

  it.each([false, true])("an answer stays recorded after its binding ends (released name: %s), while a new answer is refused", async released => {
    register("sam");
    for (const ended of ["disconnected", "revoked"] as const) {
      bind("active");
      const sams = await ask("sam@external");
      expect((await act({ verb: "answer", qitemId: sams.qitemId, actorSession: AGENT, decision: "Ship it" })).status).toBe(200);
      bind(ended);
      if (released) {
        // The rename writer has moved every session row; the already-recorded answer keeps its source spelling.
        db.prepare("UPDATE sessions SET session_name = 'helper-renamed@team' WHERE node_id = ?").run(agentNode);
        db.prepare("INSERT OR REPLACE INTO seat_address_releases VALUES (?, ?, 'fixture-rename')").run(agentNode, AGENT);
      }
      expect(repo.answersForAsk(sams.qitemId)).toEqual([expect.objectContaining({ by: AGENT })]);
      const next = await ask("sam@external");
      expect((await act({ verb: "answer", qitemId: next.qitemId, actorSession: AGENT, decision: "Ship it" })).status).toBe(400);
      if (released) {
        db.prepare("UPDATE sessions SET session_name = ? WHERE node_id = ?").run(AGENT, agentNode);
        db.prepare("DELETE FROM seat_address_releases WHERE node_id = ?").run(agentNode);
      }
    }
  });

  it("the bound seat is its node's current address: an address the node had before doesn't answer", async () => {
    register("sam");
    const renamed = "helper-renamed@team";
    new SessionRegistry(db).registerSession(agentNode, renamed);
    const sams = await ask("sam@external");
    expect(repo.answersAsk(sams, AGENT)).toBe(false);
    expect(repo.answersAsk(sams, renamed)).toBe(true);
    expect(await act({ verb: "answer", qitemId: sams.qitemId, actorSession: AGENT, decision: "Ship it" }))
      .toMatchObject({ status: 400, body: { error: "answer_not_recorded" } });
    expect((await act({ verb: "answer", qitemId: sams.qitemId, actorSession: renamed, decision: "Ship it" })).status).toBe(200);
  });

  const SECOND_HUB = "https://hub-two.example/mcp";
  const MEMBER = { route: "network-member", association: null };

  it("a room is one network on one hub: a seat bound to a network of the same id on another hub, even at the agent's own address, isn't in its room", async () => {
    register("sam");
    // The asking seat moves to a second hub's network of the same id; a third seat there has the agent's own address string
    // (its own connection: the hub's id for it).
    bindTo(askerNode, ASKER, "con_writer", { hubUrl: SECOND_HUB });
    const twin = "twin@team";
    bindTo(seat("twin.agent", twin), twin, "con_twin", { hubUrl: SECOND_HUB, hubSeat: AGENT_ADDRESS });
    const fromAsker = await ask("sam@external");
    const fromTwin = await ask("sam@external", twin);
    expect(repo.answersAsk(fromAsker, AGENT)).toBe(false);
    expect(repo.answersAsk(fromTwin, AGENT)).toBe(false);
    expect(await act({ verb: "answer", qitemId: fromAsker.qitemId, actorSession: AGENT, decision: "Ship it", auditNotes: MEMBER }))
      .toMatchObject({ status: 400, body: { error: "answer_not_recorded" } });
    expect(replies(fromAsker.qitemId)).toHaveLength(0);
    // Two seats bound to the same network on one hub are one room.
    expect(repo.answersAsk(fromAsker, twin)).toBe(true);
    bindTo(askerNode, ASKER, "con_writer");
    expect(repo.answersAsk(fromAsker, AGENT)).toBe(true);
  });

  it("a hub binding's room is the network the hub said, never one read from its address: another network on the same hub isn't the room, and a binding still waiting for the hub's ids is in none", async () => {
    register("sam");
    // The asker's address on the hub is the agent's own location and rig, but the hub said it's on another network.
    bindTo(askerNode, ASKER, "con_writer", { network: ELSEWHERE, hubSeat: "writer@team@host-1a2b3c4d" });
    const elsewhere = await ask("sam@external");
    expect(repo.answersAsk(elsewhere, AGENT)).toBe(false);
    expect(await act({ verb: "answer", qitemId: elsewhere.qitemId, actorSession: AGENT, decision: "Ship it", auditNotes: MEMBER }))
      .toMatchObject({ status: 400, body: { error: "answer_not_recorded" } });
    // Bound with a hub URL and token, the hub hasn't said its ids yet: no network, so no room, and the seat isn't a member.
    bindTo(askerNode, ASKER, "con_writer", { network: null });
    expect(repo.isNetworkMember(ASKER)).toBe(false);
    expect(repo.answersAsk(await ask("sam@external"), AGENT)).toBe(false);
    bindTo(agentNode, AGENT, "con_helper", { network: null });
    expect(repo.isNetworkMember(AGENT)).toBe(false);
    // Once the hub says it's on CREW, the asker is in the agent's room again.
    bindTo(askerNode, ASKER, "con_writer");
    bind("active");
    expect(repo.answersAsk(await ask("sam@external"), AGENT)).toBe(true);
  });

  it("the participant a member's request was admitted as is its connection, not its address: a rename that moves the address keeps it, and another connection at the same address isn't it", async () => {
    register("sam");
    const asMember = (qitemId: string) => act({ verb: "answer", qitemId, actorSession: AGENT, decision: "Ship it",
      auditNotes: { ...MEMBER, connection: "con_helper", hubSeat: AGENT_ADDRESS } });
    // The hub moved the agent's address (its seat was renamed) on the same connection.
    db.prepare("UPDATE network_bindings SET hub_seat = ? WHERE node_id = ? AND state = 'active'").run("helper-renamed@team@host-1a2b3c4d", agentNode);
    const renamed = await ask("sam@external");
    expect((await asMember(renamed.qitemId)).status).toBe(200);
    expect(audit(renamed.qitemId).notes).toMatchObject({ connection: "con_helper", hubSeat: AGENT_ADDRESS });
    // Another participant (another connection) now holds the agent's old address: not the one the request was admitted as.
    const next = await ask("sam@external");
    bindTo(agentNode, AGENT, "con_other", { hubSeat: AGENT_ADDRESS });
    expect(await asMember(next.qitemId)).toMatchObject({ status: 400,
      body: { error: "answer_not_recorded", message: expect.stringContaining(`${AGENT} isn't bound to ${AGENT_ADDRESS} now, the participant this request was admitted as.`) } });
    expect(repo.getById(next.qitemId)?.state).toBe("pending");
    expect(replies(next.qitemId)).toHaveLength(0);
    // A request that names its participant by address alone, as one from before connections were kept, can't be checked.
    bind("active");
    const byAddress = await ask("sam@external");
    expect(await act({ verb: "answer", qitemId: byAddress.qitemId, actorSession: AGENT, decision: "Ship it", auditNotes: { ...MEMBER, hubSeat: AGENT_ADDRESS } }))
      .toMatchObject({ status: 400, body: { error: "answer_not_recorded",
        message: `This request names its participant ${AGENT_ADDRESS} without its connection, which this version of OpenRig admits a network member by, so it isn't admitted. Nothing was recorded on qitem ${byAddress.qitemId}.` } });
    expect(repo.getById(byAddress.qitemId)?.state).toBe("pending");
    expect(replies(byAddress.qitemId)).toHaveLength(0);
  });

  it("a room seat is its node's current queue address as well as its session: an attached seat's ask under either is the agent's room's", async () => {
    register("sam");
    // An attached seat: its session is its terminal's own name, and its queue address its pod and member on its rig.
    const sessions = new SessionRegistry(db);
    const attached = rigs.addNode(rigId, "crew.attached", { role: "worker", runtime: "claude-code" }).id;
    sessions.updateBinding(attached, { tmuxSession: "attached-terminal", tmuxPane: "%3" });
    sessions.registerClaimedSession(attached, "attached-terminal");
    bindTo(attached, "attached-terminal", "con_attached");
    const byAddress = await ask("sam@external", "crew-attached@team");
    const bySession = await ask("sam@external", "attached-terminal");
    expect(repo.answersAsk(byAddress, AGENT)).toBe(true);
    expect(repo.answersAsk(bySession, AGENT)).toBe(true);
    expect((await act({ verb: "answer", qitemId: byAddress.qitemId, actorSession: AGENT, decision: "Ship it", auditNotes: MEMBER })).status).toBe(200);
    expect(last(byAddress.qitemId)).toMatchObject({ state: "done", actor_session: AGENT });
  });

  it("a member's resolve is admitted again when it's recorded: only a park a room seat holds, while the agent's binding is active and in that room", async () => {
    register("sam");
    const parkedBy = async (owner: string) => {
      const { qitemId } = await repo.create({ sourceSession: ASKER, destinationSession: owner, body: "Run it.", nudge: false } as never);
      repo.update({ qitemId, actorSession: owner, state: "blocked", blockedOn: "sam@external", summary: "Run it?",
        evidenceRef: "https://example.test/run", transitionNote: "Asking Sam." } as never);
      return qitemId as string;
    };
    // The request names the participant it was admitted as (its connection, with its address for the words), as the
    // member's MCP connection does.
    const resolveAsMember = (qitemId: string) => act({ verb: "resolve", qitemId, actorSession: AGENT, decision: "Yes, go ahead.",
      auditNotes: { ...MEMBER, connection: "con_helper", hubSeat: AGENT_ADDRESS } });
    const stateOf = (qitemId: string) => repo.getById(qitemId)!.state;
    // A park a room seat holds is the room's: resolved as the agent.
    const inRoom = await parkedBy(ASKER);
    expect((await resolveAsMember(inRoom)).status).toBe(200);
    expect(last(inRoom)).toMatchObject({ state: "in-progress", actor_session: AGENT });
    // A room seat's work parked by a seat outside the room isn't, though the room seat sent it.
    const outside = await parkedBy(UNBOUND);
    expect(await resolveAsMember(outside)).toMatchObject({ status: 400, body: { error: "answer_not_recorded" } });
    expect(stateOf(outside)).toBe("blocked");
    // The agent's seat is bound again, to another participant of the same room, after the request was read: it isn't
    // the participant the request was admitted as, so nothing is recorded.
    const pending = await parkedBy(ASKER);
    bindTo(agentNode, AGENT, "con_helper2");
    expect(await resolveAsMember(pending)).toMatchObject({ status: 400, body: { error: "answer_not_recorded" } });
    expect(stateOf(pending)).toBe("blocked");
    // The agent's binding is revoked after its request was read and before this write: nothing is recorded, and the
    // request isn't taken as an ordinary seat's.
    bind("revoked");
    expect(await resolveAsMember(pending)).toMatchObject({ status: 400, body: { error: "answer_not_recorded" } });
    expect(stateOf(pending)).toBe("blocked");
    // Bound again, to another network: neither the participant it was admitted as, nor the park's room.
    bindTo(agentNode, AGENT, "con_helper3", { network: ELSEWHERE });
    expect(await resolveAsMember(pending)).toMatchObject({ status: 400, body: { error: "answer_not_recorded" } });
    expect(stateOf(pending)).toBe("blocked");
    // Its earlier resolve stays its own.
    expect(db.prepare("SELECT actor_session FROM queue_transitions WHERE qitem_id = ? AND state = 'in-progress'").get(inRoom)).toEqual({ actor_session: AGENT });
    // A registered person, and an ordinary seat acting with no member route, resolve as before.
    expect((await act({ verb: "resolve", qitemId: outside, actorSession: "sam@external", decision: "Yes." })).status).toBe(200);
    expect(stateOf(outside)).toBe("in-progress");
    expect((await act({ verb: "resolve", qitemId: pending, actorSession: UNBOUND, decision: "Go." })).status).toBe(200);
    expect(stateOf(pending)).toBe("in-progress");
  });

  it("a posted ask still reads posted after the agent answers it: the answer is the agent's, the delivery stays the asked person's", async () => {
    register("sam");
    const sams = await ask("sam@external", ASKER, { humanAlert: true });
    const notice = repo.transitionLog.latestOwnerNotificationForQitem(sams.qitemId)!;
    expect(notice.ownerNotificationKind).toBe("human-required");
    repo.update({ qitemId: sams.qitemId, actorSession: "daemon@kernel",
      transitionNote: `slack-owner-notification-posted notification_key=${sams.qitemId}:${notice.transitionId} level=ALERT message_ts=1.2` } as never);
    expect(repo.deliveryOutcomeFor(sams.qitemId)?.outcome).toBe("posted");
    expect((await act({ verb: "answer", qitemId: sams.qitemId, actorSession: AGENT, decision: "Ship it", auditNotes: MEMBER })).status).toBe(200);
    expect(last(sams.qitemId)).toMatchObject({ state: "done", actor_session: AGENT });
    expect(repo.deliveryOutcomeFor(sams.qitemId)?.outcome).toBe("posted");
    expect(repo.list({ limit: 100, state: "done" }).find((item) => item.qitemId === sams.qitemId)?.deliveryOutcome).toBe("posted");
  });

  // Enrollments here (rig network enroll): each has the account's installation id for this instance in its network. A seat
  // connected through one stores the account's front for the network's handle as its hub URL.
  const ONE = `ins${"a".repeat(26)}`;
  const TWO = `ins${"b".repeat(26)}`;
  const FIRST = "neti-00000000000000000001";
  const SECOND = "neti-00000000000000000002";
  const FRONT = "https://account.example/n/crew/mcp";
  const enroll = (id: string, accountInstallation: string, site: string) => db.prepare(`INSERT INTO network_installations (id, site, installation_id,
    allow_http, created_at) VALUES (?, ?, ?, 0, '2026-01-01T00:00:00Z')`).run(id, site, accountInstallation);

  it("a member's request names the binding it was admitted by: that binding ended and made again before the answer is recorded, as a new row or in place, records nothing", async () => {
    register("sam");
    enroll(FIRST, ONE, "https://account.example");
    enroll(SECOND, TWO, "https://account-two.example");
    const through = { enrollment: FIRST, listedUnder: ONE };
    const admitted = bindTo(agentNode, AGENT, "con_helper", { hubUrl: FRONT, through });
    bindTo(askerNode, ASKER, "con_writer", { hubUrl: FRONT, through });
    // As the member's MCP connection sends it: the participant (its connection, and its address for the words) and the
    // binding it was admitted by.
    const asMember = (qitemId: string, binding: Record<string, unknown>) => act({ verb: "answer", qitemId, actorSession: AGENT, decision: "Ship it",
      auditNotes: { ...MEMBER, connection: "con_helper", hubSeat: AGENT_ADDRESS, binding } });
    const notAdmitted = { status: 400, body: { error: "answer_not_recorded", message: expect.stringContaining("the binding this request was admitted by") } };
    const byEnrollment = { id: admitted, enrollment: FIRST, basis: "connection" };
    // The binding it holds: recorded, with that binding beside the answer.
    const recorded = await ask("sam@external");
    expect((await asMember(recorded.qitemId, byEnrollment)).status).toBe(200);
    expect(audit(recorded.qitemId).notes).toMatchObject({ connection: "con_helper", hubSeat: AGENT_ADDRESS, binding: byEnrollment });
    // Revoked after the request was read, then connected again for the same connection, through the same enrollment and
    // front: a new binding, so the same participant and room, but not the binding the request was admitted by.
    const pending = await ask("sam@external");
    bindTo(agentNode, AGENT, "con_helper", { state: "revoked", hubUrl: FRONT, through });
    const again = bindTo(agentNode, AGENT, "con_helper", { hubUrl: FRONT, through });
    expect(await asMember(pending.qitemId, byEnrollment)).toMatchObject(notAdmitted);
    expect(repo.getById(pending.qitemId)?.state).toBe("pending");
    // A binding that kept its row and moved to another enrollment isn't the one a request was admitted by either.
    db.prepare("UPDATE network_bindings SET installation_id = ?, account_installation_id = ? WHERE id = ?").run(SECOND, TWO, again);
    expect(await asMember(pending.qitemId, { id: again, enrollment: FIRST, basis: "connection" })).toMatchObject(notAdmitted);
    expect(repo.getById(pending.qitemId)?.state).toBe("pending");
    // A binding made with a hub URL is named by that URL: the same row moved to another hub, with the asking seat, isn't it.
    const direct = bindTo(agentNode, AGENT, "con_helper");
    bindTo(askerNode, ASKER, "con_writer");
    const byHub = { id: direct, hubUrl: "https://hub.example/mcp", basis: "connection" };
    const onHub = await ask("sam@external");
    expect((await asMember(onHub.qitemId, byHub)).status).toBe(200);
    db.prepare("UPDATE network_bindings SET hub_url = ? WHERE state = 'active' AND node_id IN (?, ?)").run(SECOND_HUB, agentNode, askerNode);
    expect(await asMember(pending.qitemId, byHub)).toMatchObject(notAdmitted);
    // A binding named in a shape that can't be read admits nothing.
    expect(await asMember(pending.qitemId, { basis: "assumed" })).toMatchObject({ status: 400, body: { error: "answer_not_recorded" } });
    expect(repo.getById(pending.qitemId)?.state).toBe("pending");
    // A request that names only its participant, as one sent before the binding was named, is checked as before: the
    // seat is still bound to that participant's connection, in the asking seat's room, so it's recorded.
    expect((await act({ verb: "answer", qitemId: pending.qitemId, actorSession: AGENT, decision: "Ship it",
      auditNotes: { ...MEMBER, connection: "con_helper", hubSeat: AGENT_ADDRESS } })).status).toBe(200);
  });

  it("a seat connected through an enrollment is in that enrollment's room, whatever front its binding stores; a seat bound with a hub URL isn't, even to the same front", async () => {
    register("sam");
    enroll(FIRST, ONE, "https://account.example");
    // The agent was connected before the network's handle was renamed and the asker after, so their fronts differ.
    bindTo(agentNode, AGENT, "con_helper", { hubUrl: FRONT, through: { enrollment: FIRST, listedUnder: ONE } });
    bindTo(askerNode, ASKER, "con_writer", { hubUrl: "https://account.example/n/crew-renamed/mcp", through: { enrollment: FIRST, listedUnder: ONE } });
    const direct = "direct@team";
    bindTo(seat("direct.seat", direct), direct, "con_direct", { hubUrl: FRONT });
    const fromAsker = await ask("sam@external");
    const fromDirect = await ask("sam@external", direct);
    expect(repo.answersAsk(fromAsker, AGENT)).toBe(true);
    expect(repo.answersAsk(fromDirect, AGENT)).toBe(false);
    expect((await act({ verb: "answer", qitemId: fromAsker.qitemId, actorSession: AGENT, decision: "Ship it", auditNotes: MEMBER })).status).toBe(200);
    expect(await act({ verb: "answer", qitemId: fromDirect.qitemId, actorSession: AGENT, decision: "Ship it", auditNotes: MEMBER }))
      .toMatchObject({ status: 400, body: { error: "answer_not_recorded" } });
    expect(replies(fromDirect.qitemId)).toHaveLength(0);
  });
});
