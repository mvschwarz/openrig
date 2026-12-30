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
import { InboxHandler } from "../src/domain/inbox-handler.js";
import { ANSWER_NOT_RETURNED_PREFIX, LINKED_HOME_TAG, QueueRepository, humanAnswerId } from "../src/domain/queue-repository.js";
import { nativeWordsQitemId } from "../src/domain/runner-permissions.js";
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
      relayedFrom: HOME, viaHomeLink: true, auditNotes: vouch() } as never)).rejects.toMatchObject({ code: "answer_not_recorded" });
    expect(replies(sams.qitemId)).toHaveLength(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM mission_control_actions WHERE qitem_id = ?").get(sams.qitemId)).toMatchObject({ n: 0 });
  });

  it("a default install (linked with a link token, no operator token of its own) takes its home's forward: the link's mark is the proof", async () => {
    mount(null);
    const sams = await ask();
    expect((await act({ verb: "answer", qitemId: sams.qitemId, actorSession: PERSON, decision: "Ship it", auditNotes: vouch() })).status).toBe(200);
    expect(replies(sams.qitemId)[0]!.body).toContain(`Answered by ${SAID}, on sam@external's ask in OpenRig.`);
    // Without the mark, the same install takes nothing: no caller can make the mark, with a token or without.
    const pats = await ask("pat@external");
    expect(await act({ verb: "answer", qitemId: pats.qitemId, actorSession: PERSON, decision: "Ship it", auditNotes: vouch() }, HOME, { mark: null }))
      .toMatchObject({ status: 400, body: { error: "answer_not_recorded" } });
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

  it("the linked-home tag is OpenRig's own: a request that names it succeeds without it, says so, and no seat passes a row off as a vouched answer", async () => {
    // A person's own ask (sam asks pat): an update replying to it, from any seat, would be its answer if the tag were trusted.
    const sams = await ask("pat@external", { sourceSession: "sam@external" });
    const forged = { sourceSession: "rogue@team", destinationSession: "sam@external", replyTo: sams.qitemId, humanIntent: "update", body: "Ship it",
      summary: "forged", nudge: false, tags: ["human-answer", LINKED_HOME_TAG] };
    const local = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
    const said = "`linked-home` is OpenRig's own and wasn't stored.";
    // A local create: made, everything but the tag kept, and one advisory says so.
    const viaRoute = await app.request("/api/queue/create", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(forged) }, local);
    expect(viaRoute.status).toBe(201);
    const made = await viaRoute.json() as { qitemId: string; tags: string[]; advisories?: Array<{ code: string; message: string }> };
    expect(made.tags).toContain("human-answer"); expect(made.tags).not.toContain(LINKED_HOME_TAG);
    expect(made.advisories).toEqual(expect.arrayContaining([expect.objectContaining({ code: "reserved_tag_not_stored", message: said })]));
    expect((await repo.create({ ...forged, summary: "direct" } as never)).tags).not.toContain(LINKED_HOME_TAG);
    // Add-tags: nothing stored, and the route says so.
    const tagged = await app.request(`/api/queue/${made.qitemId}/tags`, { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "rogue@team" },
      body: JSON.stringify({ add: [LINKED_HOME_TAG] }) }, local);
    expect(tagged.status).toBe(200);
    expect(await tagged.json()).toMatchObject({ added: [], advisories: [{ code: "reserved_tag_not_stored", message: said }] });
    expect(repo.addTags({ qitemId: made.qitemId, actorSession: "rogue@team", tags: [LINKED_HOME_TAG] } as never).added).toEqual([]);
    expect(repo.getById(made.qitemId)?.tags).not.toContain(LINKED_HOME_TAG);
    // A handoff, either way it's made: the work moves, without the tag.
    const work = await repo.create({ sourceSession: ASKER, destinationSession: "rogue@team", body: "Some work", summary: "work", nudge: false } as never);
    const moved = await repo.handoff({ qitemId: work.qitemId, fromSession: "rogue@team", toSession: "helper@team", tags: ["work", LINKED_HOME_TAG], nudge: false } as never);
    expect(moved.created.tags).toEqual(["work"]);
    const again = await repo.create({ sourceSession: ASKER, destinationSession: "rogue@team", body: "More work", summary: "more", nudge: false } as never);
    expect((await repo.handoffAndComplete({ qitemId: again.qitemId, fromSession: "rogue@team", toSession: "helper@team", tags: [LINKED_HOME_TAG], nudge: false } as never)).created.tags ?? []).not.toContain(LINKED_HOME_TAG);
    // A create from another host: it arrives, without the tag (no host's word sets one here).
    const relayed = await app.request("/api/queue/create", { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "rogue@team",
      "X-OpenRig-Relay": "host-0b1d2e3f", "X-OpenRig-Provenance": "transport:v1" }, body: JSON.stringify({ ...forged, summary: "relayed" }) }, local);
    expect(relayed.status).toBe(201);
    expect(repo.list({ limit: 100 }).find((r) => r.summary === "relayed")?.tags).not.toContain(LINKED_HOME_TAG);
    // An inbox drop and its absorb (the absorb creates inside its own transaction): the row is made, without the tag.
    const inbox = new InboxHandler(db, bus, repo);
    const dropped = inbox.drop({ destinationSession: "sam@external", senderSession: "rogue@team", body: "Ship it", tags: ["inbox-note", LINKED_HOME_TAG] });
    const absorbed = await inbox.absorb(dropped.inboxId, "sam@external");
    expect(repo.getById(absorbed.qitemId)?.tags).toEqual(["inbox-note"]);
    // Any create inside a caller's transaction, likewise.
    const within = db.transaction(() => repo.createWithinTransaction({ sourceSession: "rogue@team", destinationSession: "helper@team", body: "Within",
      summary: "within", nudge: false, tags: ["work", LINKED_HOME_TAG] } as never))();
    expect(repo.getById(within.qitemId)?.tags).toEqual(["work"]);
    // None of these rows is anyone's answer to the ask.
    expect(repo.answersForAsk(sams.qitemId)).toEqual([]);
  });

  it("a person's answer that carries the tag among its route's own (a Slack route's, say) is recorded, as theirs, without it", async () => {
    const sams = await ask();
    const answer = await repo.createHumanAnswer({ sourceSession: "sam@external", destinationSession: ASKER, body: "Ship it", summary: "sam answered",
      tags: ["founder-slack", "inbound", LINKED_HOME_TAG], inboundReplyTo: sams.qitemId, gatewayInbound: true } as never);
    expect(answer.tags).toEqual(expect.arrayContaining(["founder-slack", "inbound", "human-answer"]));
    expect(answer.tags).not.toContain(LINKED_HOME_TAG);
    expect(repo.answersForAsk(sams.qitemId).map((a) => ("by" in a ? a.by : null))).toEqual(["sam@external"]);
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

  it("every reply path carries the home's words for its person: an unplaced reply, a correction to a relayed answer, and a runner's prompt", async () => {
    // Words for a question the ask doesn't have: they go back unplaced, from the person as the home reported them.
    const sams = await ask("sam@external", { humanQuestions: SHIP });
    expect((await act({ verb: "answer", qitemId: sams.qitemId, actorSession: PERSON, questionId: "nope", decision: "Ship it Friday", auditNotes: vouch({ operationId: "op-u" }) })).status).toBe(200);
    const unplaced = replies(sams.qitemId).find((r) => r.tags?.includes("human-reply-unplaced"));
    expect(unplaced!.body).toContain(`Direct reply from ${SAID} on ${sams.qitemId}`);
    // A relayed answer the person on the home corrects: the asker reads the correction as theirs, as the home reported it.
    const relayed = await ask("sam@external", { humanQuestions: SHIP });
    repo.writeRelayedAnswer({ qitemId: relayed.qitemId, actorSession: "reviewer@team", relay: { attributedTo: "sam@external", text: "Yes", channel: "meeting", questionId: "ship", optionId: "yes" } });
    expect((await act({ verb: "answer", qitemId: relayed.qitemId, actorSession: PERSON, questionId: "ship", optionId: "no", auditNotes: vouch({ operationId: "op-c" }) })).status).toBe(200);
    const correction = replies(relayed.qitemId).find((r) => r.tags?.includes("human-answer-correction"));
    expect(correction!.body).toContain(`Direct correction from ${SAID} to the RELAYED answer`);
    // A seat's own permission prompt in a conversation: a choice, and words for its agent to judge, both name the person as the home did.
    const created = await app.request("/api/queue/create", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationSession: ASKER, body: "Help with this project", summary: "goal", nudge: false, returnRoute: "auto" }) },
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } });
    const conversation = (await created.json() as { returnRoute: string }).returnRoute;
    const NATIVE = { tags: ["runner-permission", "permission-node:n1", "permission-generation:g1", "permission-native-hook:claude-code"],
      humanQuestions: [{ id: "permission", question: "Run this?", options: [{ id: "allow", label: "Yes" }, { id: "deny", label: "No" }] }] };
    const prompt = await ask(conversation, NATIVE);
    expect((await act({ verb: "answer", qitemId: prompt.qitemId, actorSession: PERSON, questionId: "permission", optionId: "allow", auditNotes: vouch({ operationId: "op-n" }) })).status).toBe(200);
    expect(last(prompt.qitemId).transition_note).toContain(`direct reply from ${SAID} on`);
    expect(last(prompt.qitemId).transition_note).not.toContain("in Studio");
    const words = await ask(conversation, NATIVE);
    expect((await act({ verb: "answer", qitemId: words.qitemId, actorSession: PERSON, decision: "Only in the docs folder", auditNotes: vouch({ operationId: "op-w" }) })).status).toBe(200);
    expect(last(words.qitemId).transition_note).toContain(`${SAID} answered`);
    expect(last(words.qitemId).transition_note).toContain("from their home");
    // The agent that judges the words reads them as the person's, as the home reported them.
    const message = repo.getById(nativeWordsQitemId(words.qitemId));
    expect(message!.summary).toContain(`${SAID} answered`);
    expect(message!.body).toContain(`${SAID} answered`);
  });

  it("an answer kept on its ask (the asker's rig isn't known here) keeps the home's words for its person, and the ask closes as theirs", async () => {
    repo = new QueueRepository(db, bus, { validateRig: (session: string) => !session.endsWith("@far-rig") });
    contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo, actionLog: new MissionControlActionLog(db), homeHostId: () => linkedTo });
    mount();
    const far = await ask("sam@external", { sourceSession: "writer@far-rig" });
    expect((await act({ verb: "answer", qitemId: far.qitemId, actorSession: PERSON, decision: "Ship it", auditNotes: vouch({ operationId: "op-k" }) })).status).toBe(200);
    expect(repo.keptAnswer(far.qitemId)).toMatchObject({ actorSession: PERSON, words: "Ship it", vouchedBy: SAID });
    expect(repo.getById(far.qitemId)?.state).toBe("done");
    expect(last(far.qitemId).transition_note).toContain(SAID);
  });

  it("an ask's committed answer that only carries the tag (no Mission Control record) doesn't close the ask as a vouched person's", async () => {
    const sams = await ask("sam@external");
    // The ask's own answer row as an older daemon could have stored it: both tags, from someone who doesn't answer the ask.
    const old = await repo.create({ qitemId: humanAnswerId(sams.qitemId), sourceSession: "rogue@team", destinationSession: ASKER, body: "Ship it", summary: "old", nudge: false } as never);
    db.prepare("UPDATE queue_items SET tags = ?, reply_to = ? WHERE qitem_id = ?").run(JSON.stringify(["human-answer", LINKED_HOME_TAG]), sams.qitemId, old.qitemId);
    const res = await act({ verb: "answer", qitemId: sams.qitemId, actorSession: "sam@external", decision: "Hold it", auditNotes: { operationId: "op-win" } }, null);
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(500);
    // Closed on that row's words, but never as a vouched person's: a tag alone isn't the home's vouch.
    expect(last(sams.qitemId).transition_note).not.toContain("a person this computer's home vouched for");
    expect(last(sams.qitemId).transition_note).toContain("reply from rogue@team");
    // Nor as the primary user at the terminal: a tagged row whose vouch isn't on record is named for what's known.
    expect(last(sams.qitemId).transition_note).not.toContain("the primary user at the terminal");
    expect(last(sams.qitemId).transition_note).toContain("marked as from this computer's home with no record of the home vouching for it");
  });

  it("an answer kept for the home's person closes as theirs, as the home reported them, when someone else completes the ask", async () => {
    repo = new QueueRepository(db, bus, { validateRig: (session: string) => !session.endsWith("@far-rig") });
    contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo, actionLog: new MissionControlActionLog(db), homeHostId: () => linkedTo });
    mount();
    const far = await ask("sam@external", { sourceSession: "writer@far-rig" });
    // The person's answer, kept on the ask before its close (a close that was interrupted), with the home's words for them.
    (repo as unknown as { transitionLog: { append(t: Record<string, unknown>): void } }).transitionLog.append({ qitemId: far.qitemId, state: "pending", actorSession: "daemon@system",
      transitionNote: `${ANSWER_NOT_RETURNED_PREFIX} writer@far-rig references an unknown rig, so the answer is kept on ${far.qitemId}\nanswered by: ${PERSON}\t${SAID}\nShip it` });
    expect(repo.keptAnswer(far.qitemId)).toMatchObject({ actorSession: PERSON, vouchedBy: SAID });
    // The asked person answers after it: the ask closes on the kept answer, as the home's person's.
    await act({ verb: "answer", qitemId: far.qitemId, actorSession: "sam@external", decision: "Hold it", auditNotes: { operationId: "op-late" } }, null);
    expect(repo.getById(far.qitemId)?.state).toBe("done");
    expect(last(far.qitemId).transition_note).toContain(SAID);
  });

  it("a vouched answer handed on doesn't mark its successor, and a stored tag without Mission Control's linked-home record isn't a vouch", async () => {
    const sams = await ask("sam@external");
    expect((await act({ verb: "answer", qitemId: sams.qitemId, actorSession: PERSON, decision: "Ship it", auditNotes: vouch() })).status).toBe(200);
    const [reply] = replies(sams.qitemId);
    expect(reply!.tags).toContain(LINKED_HOME_TAG);
    // Its recipient hands it on without naming tags: the successor inherits the others, never the reserved one.
    const moved = await repo.handoff({ qitemId: reply!.qitemId, fromSession: ASKER, toSession: "helper@team", nudge: false } as never);
    expect(moved.created.tags ?? []).not.toContain(LINKED_HOME_TAG);
    // A row an older daemon stored with both tags as a caller's metadata, by someone who doesn't answer the ask: not its answer.
    const other = await ask("sam@external");
    const old = await repo.create({ sourceSession: "rogue@team", destinationSession: ASKER, body: "Ship it", summary: "old", nudge: false } as never);
    db.prepare("UPDATE queue_items SET tags = ?, reply_to = ? WHERE qitem_id = ?").run(JSON.stringify(["human-answer", LINKED_HOME_TAG]), other.qitemId, old.qitemId);
    expect(repo.answersForAsk(other.qitemId)).toEqual([]);
  });

  it("right after a first link, before this computer has learned its home's id, the link's mark admits; once known, the stamp must name it", async () => {
    linkedTo = null;   // the dialer reads the home's id from its /healthz once the channel opens, best effort
    const sams = await ask();
    expect((await act({ verb: "answer", qitemId: sams.qitemId, actorSession: PERSON, decision: "Ship it", auditNotes: vouch() }, null)).status).toBe(200);
    linkedTo = HOME;
    const pats = await ask("pat@external");
    const unstamped = await act({ verb: "answer", qitemId: pats.qitemId, actorSession: PERSON, decision: "Ship it", auditNotes: vouch() }, null);
    expect(unstamped).toMatchObject({ status: 400, body: { error: "answer_not_recorded" } });
    expect(String(unstamped.body.message)).toContain("carries no forwarding home's stamp");
    const other = await act({ verb: "answer", qitemId: pats.qitemId, actorSession: PERSON, decision: "Ship it", auditNotes: vouch() }, "host-0b1d2e3f");
    expect(String(other.body.message)).toContain("names another forwarding home than the one this computer linked to");
  });

  it("not over the link (no mark: a computer with no link, or any caller), nothing is admitted, and it says why", async () => {
    linkedTo = null;
    const sams = await ask();
    const r = await act({ verb: "answer", qitemId: sams.qitemId, actorSession: PERSON, decision: "Ship it", auditNotes: vouch() }, HOME, { mark: null });
    expect(r).toMatchObject({ status: 400, body: { error: "answer_not_recorded" } });
    expect(String(r.body.message)).toContain("didn't come over this computer's link to a home");
  });

  // A set more than one person answered names who gave each answer, the home's words for its person, and never
  // lends the final caller's name to another person's answer.
  it("a set answered by the home's person and by someone here names who gave each answer", async () => {
    const TWO = [...SHIP, { id: "when", question: "When?", options: [{ id: "now", label: "Now" }, { id: "monday", label: "Monday" }] }];
    const sams = await ask("sam@external", { humanQuestions: TWO });
    expect((await act({ verb: "answer", qitemId: sams.qitemId, actorSession: PERSON, questionId: "ship", optionId: "yes", auditNotes: vouch({ operationId: "op-m1" }) })).status).toBe(200);
    expect(replies(sams.qitemId)).toHaveLength(0);
    const done = await act({ verb: "answer", qitemId: sams.qitemId, actorSession: "sam@external", questionId: "when", optionId: "monday", auditNotes: { operationId: "op-s2" } }, null);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const [reply] = replies(sams.qitemId);
    expect(reply!.body).toContain(`Who answered: "Ship the draft?": ${SAID}; "When?": sam@external`);
    // One person answering every question reads as before, with no list.
    const one = await ask("sam@external", { humanQuestions: TWO });
    await act({ verb: "answer", qitemId: one.qitemId, actorSession: "sam@external", questionId: "ship", optionId: "yes", auditNotes: { operationId: "op-o1" } }, null);
    await act({ verb: "answer", qitemId: one.qitemId, actorSession: "sam@external", questionId: "when", optionId: "now", auditNotes: { operationId: "op-o2" } }, null);
    expect(replies(one.qitemId)[0]!.body).not.toContain("Who answered:");
  });

  // A relayed ask whose other question the home's person answers directly returns that answer as theirs, as the home
  // reported them, in the completed return; the journal keeps the actor's address for identity and retries.
  it("a relayed ask completed by the home's person: the return names them as the home reported them", async () => {
    const TWO = [...SHIP, { id: "when", question: "When?", options: [{ id: "now", label: "Now" }, { id: "monday", label: "Monday" }] }];
    const relayed = await ask("sam@external", { humanQuestions: TWO });
    repo.writeRelayedAnswer({ qitemId: relayed.qitemId, actorSession: "reviewer@team", relay: { attributedTo: "sam@external", text: "Yes", channel: "meeting", questionId: "ship", optionId: "yes" } });
    expect((await act({ verb: "answer", qitemId: relayed.qitemId, actorSession: PERSON, questionId: "when", optionId: "monday", auditNotes: vouch({ operationId: "op-r2" }) })).status).toBe(200);
    const ret = replies(relayed.qitemId).find((r) => r.tags?.includes("relayed-answer"));
    expect(ret!.body).toMatch(new RegExp(`Direct answer: .*Monday \\(from ${SAID.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`));
    const journal = repo.getById(relayed.qitemId)!.relayedAnswers!;
    expect(journal.directAnswers?.at(-1)).toMatchObject({ by: PERSON, reportedAs: SAID });
  });

  // Architecture finding: an older daemon's records. A tagged reply beside a Mission Control row that isn't an answer (an annotation
  // whose notes were the caller's own then) isn't the home's vouch.
  it("a tagged reply beside an older annotation's linked-home notes isn't a vouched answer", async () => {
    const other = await ask("sam@external");
    const old = await repo.create({ sourceSession: "rogue@team", destinationSession: ASKER, body: "Ship it", summary: "old", nudge: false } as never);
    db.prepare("UPDATE queue_items SET tags = ?, reply_to = ? WHERE qitem_id = ?").run(JSON.stringify(["human-answer", LINKED_HOME_TAG]), other.qitemId, old.qitemId);
    db.prepare(`INSERT INTO mission_control_actions (action_id, action_verb, qitem_id, actor_session, acted_at, audit_notes_json)
      VALUES ('mca-legacy-1', 'annotate', ?, 'rogue@team', '2026-12-01T00:00:00.000Z', ?)`).run(other.qitemId, JSON.stringify({ route: "linked-home" }));
    expect(repo.answersForAsk(other.qitemId)).toEqual([]);
  });

  // A whole reply from the home's person that closes a relayed ask names them as the home reported them, not by address.
  it("a whole reply from the home's person closing a relayed ask names them as the home reported them", async () => {
    const TWO = [...SHIP, { id: "when", question: "When?", options: [{ id: "now", label: "Now" }, { id: "monday", label: "Monday" }] }];
    const relayed = await ask("sam@external", { humanQuestions: TWO });
    repo.writeRelayedAnswer({ qitemId: relayed.qitemId, actorSession: "reviewer@team", relay: { attributedTo: "sam@external", text: "Yes", channel: "meeting", questionId: "ship", optionId: "yes" } });
    expect((await act({ verb: "answer", qitemId: relayed.qitemId, actorSession: PERSON, decision: "Ship it Monday, all of it", closeAsk: true, auditNotes: vouch({ operationId: "op-whole" }) })).status).toBe(200);
    const ret = replies(relayed.qitemId).find((r) => r.tags?.includes("relayed-answer"));
    expect(ret!.body).toContain(`Whole reply from ${SAID}, closing the ask`);
    expect(ret!.body).not.toContain(`Whole reply from ${PERSON}`);
  });

  // Each answer keeps the home's words it was given with: one person answering two questions, once through a visitor and once
  // themselves, is named for each answer as the home reported that one, never with the later answer's words on the earlier.
  it("one person's two answers in a shared set each keep the home's words they were given with", async () => {
    const THREE = [...SHIP, { id: "when", question: "When?", options: [{ id: "now", label: "Now" }, { id: "monday", label: "Monday" }] },
      { id: "where", question: "Where?", options: [{ id: "here", label: "Here" }, { id: "there", label: "There" }] }];
    const sams = await ask("sam@external", { humanQuestions: THREE });
    expect((await act({ verb: "answer", qitemId: sams.qitemId, actorSession: PERSON, questionId: "ship", optionId: "yes",
      auditNotes: vouch({ operationId: "op-v1", actedBy: "visitor@example.com" }) })).status).toBe(200);
    expect((await act({ verb: "answer", qitemId: sams.qitemId, actorSession: PERSON, questionId: "when", optionId: "monday",
      auditNotes: vouch({ operationId: "op-v2" }) })).status).toBe(200);
    expect((await act({ verb: "answer", qitemId: sams.qitemId, actorSession: "sam@external", questionId: "where", optionId: "here",
      auditNotes: { operationId: "op-v3" } }, null)).status).toBe(200);
    const [reply] = replies(sams.qitemId);
    expect(reply!.body).toContain(`Who answered: "Ship the draft?": visitor@example.com for ${SAID}; "When?": ${SAID}; "Where?": sam@external`);
  });

  // A person's later ordinary answer to the same question (registered here by then) is theirs, as themselves: an older vouch on that
  // question, a visitor's, is never brought back for it.
  it("a registered person's later ordinary answer to a question never takes back an older vouch's words", async () => {
    const TWO = [...SHIP, { id: "when", question: "When?", options: [{ id: "now", label: "Now" }, { id: "monday", label: "Monday" }] }];
    const sams = await ask("sam@external", { humanQuestions: TWO });
    expect((await act({ verb: "answer", qitemId: sams.qitemId, actorSession: PERSON, questionId: "ship", optionId: "yes",
      auditNotes: vouch({ operationId: "op-g1", actedBy: "visitor@example.com" }) })).status).toBe(200);
    expect(addHumanFragment({ entityId: "maya", class: "human", displayName: "maya", address: PERSON,
      connectorBindings: [{ kind: "slack", connectorRef: "primary", secretsRef: "vault://slack/maya", role: "primary", handle: "UMAYA" }],
      prefs: { deliveryClass: "B" } }, home)).toMatchObject({ ok: true });
    expect((await act({ verb: "answer", qitemId: sams.qitemId, actorSession: PERSON, questionId: "ship", optionId: "no",
      auditNotes: vouch({ operationId: "op-g2" }) })).status).toBe(200);
    expect((await act({ verb: "answer", qitemId: sams.qitemId, actorSession: "sam@external", questionId: "when", optionId: "now",
      auditNotes: { operationId: "op-g3" } }, null)).status).toBe(200);
    const [reply] = replies(sams.qitemId);
    expect(reply!.body).toContain(`Who answered: "Ship the draft?": ${PERSON}; "When?": sam@external`);
    expect(reply!.body).not.toContain("visitor@example.com");
  });

  // Each answer the journal takes over keeps its own act's words: a person who changed an answer before the first relay has the first
  // act's words on the first entry and the second's on the second.
  it("the relay journal keeps each earlier answer's own act's words, when the person changed it before the first relay", async () => {
    const TWO = [...SHIP, { id: "when", question: "When?", options: [{ id: "now", label: "Now" }, { id: "monday", label: "Monday" }] }];
    const relayed = await ask("sam@external", { humanQuestions: TWO });
    expect((await act({ verb: "answer", qitemId: relayed.qitemId, actorSession: PERSON, questionId: "when", optionId: "now",
      auditNotes: vouch({ operationId: "op-j1", actedBy: "visitor@example.com" }) })).status).toBe(200);
    expect((await act({ verb: "answer", qitemId: relayed.qitemId, actorSession: PERSON, questionId: "when", optionId: "monday",
      auditNotes: vouch({ operationId: "op-j2" }) })).status).toBe(200);
    repo.writeRelayedAnswer({ qitemId: relayed.qitemId, actorSession: "reviewer@team", relay: { attributedTo: "sam@external", text: "Yes", channel: "meeting", questionId: "ship", optionId: "yes" } });
    const entries = (repo.getById(relayed.qitemId)!.relayedAnswers!.directAnswers ?? []).filter((a) => a.questionId === "when");
    expect(entries.map((a) => [a.text, a.reportedAs])).toEqual([["Now", `visitor@example.com for ${SAID}`], ["Monday", SAID]]);
  });

  // Architecture finding: a person registered here answers on the ordinary path, and the home's words are only ever the ones the
  // admission wrote. Words a request supplies in its own audit notes are never kept or read back as the home's.
  it("words a request supplies as the home's are never kept, and never name anyone", async () => {
    expect(addHumanFragment({ entityId: "maya", class: "human", displayName: "maya", address: PERSON,
      connectorBindings: [{ kind: "slack", connectorRef: "primary", secretsRef: "vault://slack/maya", role: "primary", handle: "UMAYA" }],
      prefs: { deliveryClass: "B" } }, home)).toMatchObject({ ok: true });
    const TWO = [...SHIP, { id: "when", question: "When?", options: [{ id: "now", label: "Now" }, { id: "monday", label: "Monday" }] }];
    const sams = await ask("sam@external", { humanQuestions: TWO });
    expect((await act({ verb: "answer", qitemId: sams.qitemId, actorSession: PERSON, questionId: "ship", optionId: "yes",
      auditNotes: vouch({ operationId: "op-c1", vouchedBy: "The board, as the home reported", answered: "when" }) })).status).toBe(200);
    const notes = db.prepare("SELECT audit_notes_json FROM mission_control_actions WHERE qitem_id = ? AND actor_session = ?").all(sams.qitemId, PERSON) as { audit_notes_json: string }[];
    expect(notes.length).toBeGreaterThan(0);
    for (const n of notes) expect(JSON.parse(n.audit_notes_json)).not.toHaveProperty("vouchedBy");
    expect((await act({ verb: "answer", qitemId: sams.qitemId, actorSession: "sam@external", questionId: "when", optionId: "now",
      auditNotes: { operationId: "op-c2" } }, null)).status).toBe(200);
    const [reply] = replies(sams.qitemId);
    expect(reply!.body).toContain(`Who answered: "Ship the draft?": ${PERSON}; "When?": sam@external`);
    expect(reply!.body).not.toContain("The board");
  });

  // A partial answer the home's person gave before the ask's first relay keeps the home's words when the journal takes it over.
  it("a partial answer from the home's person before the first relay keeps the home's words in the completed return", async () => {
    const TWO = [...SHIP, { id: "when", question: "When?", options: [{ id: "now", label: "Now" }, { id: "monday", label: "Monday" }] }];
    const relayed = await ask("sam@external", { humanQuestions: TWO });
    expect((await act({ verb: "answer", qitemId: relayed.qitemId, actorSession: PERSON, questionId: "when", optionId: "monday", auditNotes: vouch({ operationId: "op-p1" }) })).status).toBe(200);
    repo.writeRelayedAnswer({ qitemId: relayed.qitemId, actorSession: "reviewer@team", relay: { attributedTo: "sam@external", text: "Yes", channel: "meeting", questionId: "ship", optionId: "yes" } });
    const ret = replies(relayed.qitemId).find((r) => r.tags?.includes("relayed-answer"));
    expect(ret!.body).toMatch(new RegExp(`Direct answer: .*Monday \\(from ${SAID.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`));
    expect(repo.getById(relayed.qitemId)!.relayedAnswers!.directAnswers?.find((a) => a.questionId === "when")).toMatchObject({ by: PERSON, reportedAs: SAID });
  });

  // The asked person's own reply, marked as from this computer's home with no record of the home vouching for it, closes named that
  // way too: never as a plain direct reply.
  it("the asked person's tagged reply with no record of the home's vouch closes named for what's known", async () => {
    expect(addHumanFragment({ entityId: "pat", class: "human", displayName: "pat", address: "pat@external",
      connectorBindings: [{ kind: "slack", connectorRef: "primary", secretsRef: "vault://slack/pat", role: "primary", handle: "UPAT" }],
      prefs: { deliveryClass: "B" } }, home)).toMatchObject({ ok: true });
    const sams = await ask("sam@external");
    const old = await repo.create({ qitemId: humanAnswerId(sams.qitemId), sourceSession: "sam@external", destinationSession: ASKER, body: "Ship it", summary: "old", nudge: false } as never);
    db.prepare("UPDATE queue_items SET tags = ?, reply_to = ? WHERE qitem_id = ?").run(JSON.stringify(["human-answer", LINKED_HOME_TAG]), sams.qitemId, old.qitemId);
    const res = await act({ verb: "answer", qitemId: sams.qitemId, actorSession: "pat@external", decision: "Hold it", auditNotes: { operationId: "op-own" } }, null);
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(500);
    const note = last(sams.qitemId).transition_note;
    expect(note).toContain("sam@external");
    expect(note).toContain("marked as from this computer's home with no record of the home vouching for it");
    expect(note).not.toContain("not answered by sam@external");
  });
});
