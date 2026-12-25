// A computer linked to a home (rig host dial-home) takes an act its home forwards for a person the home admitted, with no person
// record here: the home's forward names them in its audit notes (route "linked-home", person { name, id }, home, and actedBy for a
// visitor acting for them), and the link is the door. Only a request whose relay stamp is the home this computer linked to is
// admitted; it's recorded as "<name> on <home>", and it stays that person's answer in the ask's history. Anything else records
// nothing, as before. Real SQLite (all migrations), a temporary home, and the real Mission Control route and write contract.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { LINKED_HOME_TAG, QueueRepository } from "../src/domain/queue-repository.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import { queueRoutes } from "../src/routes/queue.js";
import { HOME_LINK_HEADER, homeLinkMark } from "../src/domain/hosts/home-link-mark.js";
import { addHumanFragment } from "../src/domain/gateway/human-registry.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const ASKER = "writer@team";
const HOME = "host-9c4e7a21";
const PERSON = "maya@external";
const TOKEN = "this-machines-operator-token";
const SAID = "Maya Lin on Maya's Studio, as Maya's Studio reported";
const SHIP = [{ id: "ship", question: "Ship the draft?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }];
const vouch = (extra: Record<string, unknown> = {}) => ({ operationId: "op-1", route: "linked-home", person: { name: "Maya Lin", id: PERSON }, home: "Maya's Studio", ...extra });

describe("a linked computer takes its home's forwarded act for a person the home admitted", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let home: string;
  let app: Hono;
  let linkedTo: string | null;
  let bus: EventBus;
  let contract: MissionControlWriteContract;
  /** The route as this daemon mounts it: with its operator token, or (a daemon with none) with no bearer check at all. */
  const mount = (bearerToken: string | null = TOKEN) => {
    app = new Hono();
    app.use("*", async (c, next) => { c.set("queueRepo" as never, repo as never); c.set("eventBus" as never, bus as never); c.set("missionControlWriteContract" as never, contract as never); await next(); });
    app.route("/api/mission-control", missionControlRoutes(bearerToken ? { bearerToken } : {}));
    app.route("/api/queue", queueRoutes());
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "linked-home-answers-"));
    vi.stubEnv("OPENRIG_HOME", home);
    db = createAllMigrationsTestDb();
    bus = new EventBus(db);
    repo = new QueueRepository(db, bus, { validateRig: () => true });
    linkedTo = HOME;
    contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo, actionLog: new MissionControlActionLog(db), homeHostId: () => linkedTo });
    mount();
  });
  afterEach(() => { vi.unstubAllEnvs(); db.close(); rmSync(home, { recursive: true, force: true }); });

  const ask = (to = "sam@external", extra: Record<string, unknown> = {}) => repo.create({ sourceSession: ASKER, destinationSession: to,
    body: "Ship the draft?", summary: "Ship the draft?", humanIntent: "decision", evidenceRef: "/fixture/ask", nudge: false, ...extra } as never);
  /** The home's forward as it arrives here over the link: this machine's bearer (the home's pairing token), the home's relay stamp, its
   *  re-stamped session (claimed), and the dialer's per-boot mark (only the reverse channel adds it). */
  async function act(body: Record<string, unknown>, relay: string | null = HOME, { mark = homeLinkMark() as string | null } = {}) {
    const response = await app.request("/api/mission-control/action", { method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}`, "X-OpenRig-Session": String(body.actorSession), "X-OpenRig-Provenance": "claimed:v1",
        ...(relay ? { "X-OpenRig-Relay": relay } : {}), ...(mark ? { [HOME_LINK_HEADER]: mark } : {}) },
      body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  }
  const last = (qitemId: string) => db.prepare("SELECT state, actor_session, transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id DESC LIMIT 1")
    .get(qitemId) as { state: string; actor_session: string; transition_note: string };
  const replies = (qitemId: string) => repo.list({ limit: 100 }).filter((item) => item.replyTo === qitemId);

  it("an answer in words: recorded as the person on the home, with no person record here, and the asker reads exactly that", async () => {
    const sams = await ask();
    const result = await act({ verb: "answer", qitemId: sams.qitemId, actorSession: PERSON, decision: "Ship it", auditNotes: vouch() });
    expect(result.status).toBe(200);
    expect(last(sams.qitemId)).toMatchObject({ state: "done", actor_session: PERSON });
    expect(last(sams.qitemId).transition_note).toContain(`reply from ${SAID} (${PERSON}), a person this computer's home vouched for, on sam@external's ask; not answered by sam@external`);
    const [reply] = replies(sams.qitemId);
    expect(reply).toMatchObject({ sourceSession: PERSON, destinationSession: ASKER, summary: `${SAID} answered sam@external's ask: Ship the draft?` });
    expect(reply!.body).toContain(`Answered by ${SAID}, on sam@external's ask in OpenRig.`);
    expect(reply!.tags).toContain(LINKED_HOME_TAG);
    // It stays the person's answer in the ask's history, though no person record names them here.
    expect(repo.answersForAsk(sams.qitemId).map((a) => ("by" in a ? a.by : null))).toEqual([PERSON]);
  });

  it("a choice on the ask's question, and a visitor acting for the person is named as acting for them", async () => {
    const sams = await ask("sam@external", { humanQuestions: SHIP });
    const result = await act({ verb: "answer", qitemId: sams.qitemId, actorSession: PERSON, questionId: "ship", optionId: "yes",
      auditNotes: vouch({ actedBy: "visitor@example.com" }) });
    expect(result.status).toBe(200);
    expect(repo.getById(sams.qitemId)?.humanAnswers).toMatchObject({ ship: "yes" });
    const [reply] = replies(sams.qitemId);
    expect(reply!.body).toContain(`Answered by visitor@example.com for ${SAID}, on sam@external's ask in OpenRig.`);
  });

  it("the person's own ask reads as answered by them on the home; a retry finds the first answer", async () => {
    const mayas = await ask(PERSON);
    expect((await act({ verb: "answer", qitemId: mayas.qitemId, actorSession: PERSON, decision: "Ship it", auditNotes: vouch() })).status).toBe(200);
    expect(replies(mayas.qitemId)[0]!.body).toContain(`Answered by ${SAID} in OpenRig.`);
    const again = await act({ verb: "answer", qitemId: mayas.qitemId, actorSession: PERSON, decision: "Ship it", auditNotes: vouch() });
    expect(again.status).toBe(200);
    expect(replies(mayas.qitemId)).toHaveLength(1);
  });

  it("a decision parked on a person resolves with the person named on the home", async () => {
    const parked = await ask("sam@external");
    repo.update({ qitemId: parked.qitemId, actorSession: ASKER, state: "blocked", blockedOn: "sam@external", transitionNote: "waiting on sam" } as never);
    const result = await act({ verb: "resolve", qitemId: parked.qitemId, actorSession: PERSON, decision: "Go ahead", auditNotes: vouch() });
    expect(result.status).toBe(200);
    expect(last(parked.qitemId)).toMatchObject({ state: "in-progress", actor_session: PERSON });
    expect(last(parked.qitemId).transition_note).toContain(`by ${SAID}, on sam@external's ask`);
  });

  it("a note that leaves the card open is attributed to the person on the home too", async () => {
    const sams = await ask();
    const result = await act({ verb: "annotate", qitemId: sams.qitemId, actorSession: PERSON, annotation: "Looking at it", auditNotes: vouch() });
    expect(result.status).toBe(200);
    expect(repo.getById(sams.qitemId)?.state).toBe("pending");
    const note = db.prepare("SELECT audit_notes_json FROM mission_control_actions WHERE qitem_id = ? ORDER BY rowid DESC LIMIT 1").get(sams.qitemId) as { audit_notes_json: string };
    expect(JSON.parse(note.audit_notes_json)).toMatchObject({ route: "linked-home", person: { name: "Maya Lin", id: PERSON }, home: "Maya's Studio" });
  });

  it("without the home's route, an unregistered person's answer is refused as before", async () => {
    const sams = await ask();
    expect(await act({ verb: "answer", qitemId: sams.qitemId, actorSession: PERSON, decision: "Ship it", auditNotes: { operationId: "op-1" } }))
      .toMatchObject({ status: 400, body: { error: "answer_not_recorded" } });
    expect(replies(sams.qitemId)).toHaveLength(0);
  });

  const as = (id: string) => vouch({ person: { name: "Maya Lin", id } });
  it.each([
    ["no relay stamp", PERSON, null, true, () => vouch()],
    ["another host's relay stamp", PERSON, "host-0b1d2e3f", true, () => vouch()],
    ["the home's relay stamp without the link's mark (any caller with the token can send the header)", PERSON, HOME, false, () => vouch()],
    ["the home's relay stamp with a mark that isn't this boot's", PERSON, HOME, "0".repeat(64), () => vouch()],
    ["a mark of the right length in characters but not in bytes", PERSON, HOME, "é".repeat(64), () => vouch()],
    ["the asking agent's own seat as the person", ASKER, HOME, true, () => as(ASKER)],
    ["the unnamed person at the terminal", "human@host", HOME, true, () => as("human@host")],
    ["a seat's address that isn't a person's", "helper@team", HOME, true, () => as("helper@team")],
    ["a person other than the one acting", PERSON, HOME, true, () => vouch({ person: { name: "Maya Lin", id: "pat@external" } })],
    ["no name for the person", PERSON, HOME, true, () => vouch({ person: { id: PERSON } })],
    ["no home", PERSON, HOME, true, () => vouch({ home: "" })],
    ["a name across lines", PERSON, HOME, true, () => vouch({ person: { name: "Maya\nLin", id: PERSON } })],
    ["a name with a hidden direction override", PERSON, HOME, true, () => vouch({ person: { name: "Maya\u202eniL", id: PERSON } })],
  ] as const)("refused, recording nothing: %s", async (_what, actor, relay, mark, notes) => {
    const sams = await ask();
    expect(await act({ verb: "answer", qitemId: sams.qitemId, actorSession: actor, decision: "Ship it", auditNotes: notes() }, relay,
      { mark: mark === true ? homeLinkMark() : mark === false ? null : mark }))
      .toMatchObject({ status: 400, body: { error: "answer_not_recorded" } });
    expect(replies(sams.qitemId)).toHaveLength(0);
    expect(repo.getById(sams.qitemId)?.state).toBe("pending");
  });

  it.each(["drop", "dismiss", "hold"] as const)("refused, recording nothing: %s, which a person from the home doesn't do", async (verb) => {
    // dismiss closes an update to a person, so its row is one.
    const sams = await ask("sam@external", verb === "dismiss" ? { humanIntent: "update" } : {});
    expect(await act({ verb, qitemId: sams.qitemId, actorSession: PERSON, reason: "not needed", auditNotes: vouch() }))
      .toMatchObject({ status: 400, body: { error: "answer_not_recorded" } });
    expect(repo.getById(sams.qitemId)?.state).toBe("pending");
  });

  it("refused, recording nothing, when the act is the person at the terminal's", async () => {
    // The route sets primary-user only for the terminal's own claim (no seat header), which a forward never is: the contract refuses it too.
    const sams = await ask();
    await expect(contract.act({ verb: "answer", qitemId: sams.qitemId, actorSession: PERSON, decision: "Ship it", authority: "primary-user",
      relayedFrom: HOME, viaHomeLink: true, operatorTokenSet: true, auditNotes: vouch() } as never)).rejects.toMatchObject({ code: "answer_not_recorded" });
    expect(replies(sams.qitemId)).toHaveLength(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM mission_control_actions WHERE qitem_id = ?").get(sams.qitemId)).toMatchObject({ n: 0 });
  });

  it("refused on a daemon with no operator token: with no bearer check, anyone could send what the link sends", async () => {
    mount(null);
    const sams = await ask();
    expect(await act({ verb: "answer", qitemId: sams.qitemId, actorSession: PERSON, decision: "Ship it", auditNotes: vouch() }))
      .toMatchObject({ status: 400, body: { error: "answer_not_recorded" } });
    expect(replies(sams.qitemId)).toHaveLength(0);
  });

  it("without this machine's bearer, nothing is recorded", async () => {
    const sams = await ask();
    const response = await app.request("/api/mission-control/action", { method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": PERSON, "X-OpenRig-Relay": HOME, [HOME_LINK_HEADER]: homeLinkMark() },
      body: JSON.stringify({ verb: "answer", qitemId: sams.qitemId, actorSession: PERSON, decision: "Ship it", auditNotes: vouch() }) });
    expect(response.status).toBe(401);
    expect(replies(sams.qitemId)).toHaveLength(0);
  });

  it("a person registered on this computer answers as themselves, on the ordinary path, whatever the home calls them", async () => {
    expect(addHumanFragment({ entityId: "maya", class: "human", displayName: "maya", address: PERSON,
      connectorBindings: [{ kind: "slack", connectorRef: "primary", secretsRef: "vault://slack/maya", role: "primary", handle: "UMAYA" }],
      prefs: { deliveryClass: "B" } }, home)).toMatchObject({ ok: true });
    const sams = await ask();
    expect((await act({ verb: "answer", qitemId: sams.qitemId, actorSession: PERSON, decision: "Ship it", auditNotes: vouch() })).status).toBe(200);
    const [reply] = replies(sams.qitemId);
    expect(reply!.body).toContain(`Answered by ${PERSON}, a registered person, on sam@external's ask`);
    expect(reply!.body).not.toContain("as Maya's Studio reported");
    expect(reply!.tags).not.toContain(LINKED_HOME_TAG);
    expect(last(sams.qitemId).transition_note).toContain(`reply from ${PERSON}, a registered person`);
    // The record stays true about the hop.
    expect(last(sams.qitemId).transition_note).toContain("it came through Maya's Studio, the home this computer is linked to");
  });

  it("the linked-home tag is OpenRig's own: no request can set it, so no seat can pass a row off as a vouched answer", async () => {
    // A person's own ask (sam asks pat): an update replying to it, from any seat, would be its answer if the tag were trusted.
    const sams = await ask("pat@external", { sourceSession: "sam@external" });
    const forged = { sourceSession: "rogue@team", destinationSession: "sam@external", replyTo: sams.qitemId, humanIntent: "update", body: "Ship it",
      summary: "forged", nudge: false, tags: ["human-answer", LINKED_HOME_TAG] };
    await expect(repo.create(forged as never)).rejects.toMatchObject({ code: "reserved_tag" });
    const viaRoute = await app.request("/api/queue/create", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(forged) },
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } });
    expect(viaRoute.status).toBe(400);
    expect(await viaRoute.json()).toMatchObject({ error: "reserved_tag" });
    const plain = await repo.create({ ...forged, tags: ["human-answer"] } as never);
    expect(() => repo.addTags({ qitemId: plain.qitemId, actorSession: "rogue@team", tags: [LINKED_HOME_TAG] } as never)).toThrow(/OpenRig's own/);
    expect(repo.getById(plain.qitemId)?.tags).not.toContain(LINKED_HOME_TAG);
    // A handoff can't carry it on, either way it's made.
    const work = await repo.create({ sourceSession: ASKER, destinationSession: "rogue@team", body: "Some work", summary: "work", nudge: false } as never);
    await expect(repo.handoff({ qitemId: work.qitemId, fromSession: "rogue@team", toSession: "helper@team", tags: [LINKED_HOME_TAG] } as never))
      .rejects.toMatchObject({ code: "reserved_tag" });
    await expect(repo.handoffAndComplete({ qitemId: work.qitemId, fromSession: "rogue@team", toSession: "helper@team", tags: ["human-answer", LINKED_HOME_TAG] } as never))
      .rejects.toMatchObject({ code: "reserved_tag" });
    expect(repo.getById(work.qitemId)?.state).toBe("pending");
    // A create from another host isn't refused for it: it arrives, without OpenRig's own tag (no host's word sets one here).
    const relayed = await app.request("/api/queue/create", { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "rogue@team",
      "X-OpenRig-Relay": "host-0b1d2e3f", "X-OpenRig-Provenance": "transport:v1" }, body: JSON.stringify({ ...forged, summary: "relayed" }) },
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } });
    expect(relayed.status).toBe(201);
    const arrived = repo.list({ limit: 100 }).find((r) => r.summary === "relayed");
    expect(arrived?.tags).toContain("human-answer");
    expect(arrived?.tags).not.toContain(LINKED_HOME_TAG);
    // Nor can tags given to the reply writer itself (an operator's configured tags, say): only the write contract's in-process flag adds it.
    await expect(repo.createHumanAnswer({ ...forged, inboundReplyTo: sams.qitemId } as never)).rejects.toMatchObject({ code: "reserved_tag" });
    // None of these rows is anyone's answer to the ask.
    expect(repo.answersForAsk(sams.qitemId)).toEqual([]);
  });

  it("a team's question in a person's own conversation: the person on the home answers it, and the asker reads the home's words", async () => {
    const created = await app.request("/api/queue/create", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationSession: ASKER, body: "Help with this project", summary: "goal", nudge: false, returnRoute: "auto" }) },
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } });
    expect(created.status).toBe(201);
    const conversation = (await created.json() as { returnRoute: string }).returnRoute;
    const question = await ask(conversation);
    const result = await act({ verb: "answer", qitemId: question.qitemId, actorSession: PERSON, decision: "Ship it", auditNotes: vouch() });
    expect(result.status).toBe(200);
    expect(last(question.qitemId)).toMatchObject({ state: "done", actor_session: PERSON, transition_note: `answered by ${SAID}` });
    const [reply] = replies(question.qitemId);
    expect(reply).toMatchObject({ sourceSession: PERSON, destinationSession: ASKER, summary: `${SAID} answered: Ship the draft?` });
    expect(reply!.body).toContain(`\nAnswered by ${SAID} with these words; ${conversation} shows it answered.`);
    expect(reply!.body).not.toContain("in Studio");
  });

  it("refused on a computer that isn't linked to a home", async () => {
    linkedTo = null;
    const sams = await ask();
    expect(await act({ verb: "answer", qitemId: sams.qitemId, actorSession: PERSON, decision: "Ship it", auditNotes: vouch() }))
      .toMatchObject({ status: 400, body: { error: "answer_not_recorded" } });
  });
});
