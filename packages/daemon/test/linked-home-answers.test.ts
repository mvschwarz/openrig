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
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const ASKER = "writer@team";
const HOME = "host-9c4e7a21";
const PERSON = "maya@external";
const SHIP = [{ id: "ship", question: "Ship the draft?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }];
const vouch = (extra: Record<string, unknown> = {}) => ({ operationId: "op-1", route: "linked-home", person: { name: "Maya Lin", id: PERSON }, home: "Maya's Studio", ...extra });

describe("a linked computer takes its home's forwarded act for a person the home admitted", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let home: string;
  let app: Hono;
  let linkedTo: string | null;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "linked-home-answers-"));
    vi.stubEnv("OPENRIG_HOME", home);
    db = createAllMigrationsTestDb();
    const bus = new EventBus(db);
    repo = new QueueRepository(db, bus, { validateRig: () => true });
    linkedTo = HOME;
    const contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo, actionLog: new MissionControlActionLog(db), homeHostId: () => linkedTo });
    app = new Hono();
    app.use("*", async (c, next) => { c.set("queueRepo" as never, repo as never); c.set("eventBus" as never, bus as never); c.set("missionControlWriteContract" as never, contract as never); await next(); });
    app.route("/api/mission-control", missionControlRoutes());
  });
  afterEach(() => { vi.unstubAllEnvs(); db.close(); rmSync(home, { recursive: true, force: true }); });

  const ask = (to = "sam@external", extra: Record<string, unknown> = {}) => repo.create({ sourceSession: ASKER, destinationSession: to,
    body: "Ship the draft?", summary: "Ship the draft?", humanIntent: "decision", evidenceRef: "/fixture/ask", nudge: false, ...extra } as never);
  /** The home's forward as it arrives here over the link: the home's relay stamp and its re-stamped session, claimed. */
  async function act(body: Record<string, unknown>, relay: string | null = HOME) {
    const response = await app.request("/api/mission-control/action", { method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": String(body.actorSession), "X-OpenRig-Provenance": "claimed:v1",
        ...(relay ? { "X-OpenRig-Relay": relay } : {}) },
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
    expect(last(sams.qitemId).transition_note).toContain(`reply from ${PERSON}, a person this computer's home vouched for, on sam@external's ask; not answered by sam@external`);
    const [reply] = replies(sams.qitemId);
    expect(reply).toMatchObject({ sourceSession: PERSON, destinationSession: ASKER, summary: "Maya Lin on Maya's Studio answered sam@external's ask: Ship the draft?" });
    expect(reply!.body).toContain("Answered by Maya Lin on Maya's Studio, on sam@external's ask in OpenRig.");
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
    expect(reply!.body).toContain("Answered by visitor@example.com for Maya Lin on Maya's Studio, on sam@external's ask in OpenRig.");
  });

  it("the person's own ask reads as answered by them on the home; a retry finds the first answer", async () => {
    const mayas = await ask(PERSON);
    expect((await act({ verb: "answer", qitemId: mayas.qitemId, actorSession: PERSON, decision: "Ship it", auditNotes: vouch() })).status).toBe(200);
    expect(replies(mayas.qitemId)[0]!.body).toContain("Answered by Maya Lin on Maya's Studio in OpenRig.");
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
    expect(last(parked.qitemId).transition_note).toContain("by Maya Lin on Maya's Studio, on sam@external's ask");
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

  it.each([
    ["no relay stamp (asked here, not over the link)", null, () => vouch()],
    ["another host's relay stamp", "host-0b1d2e3f", () => vouch()],
    ["a person other than the one acting", HOME, () => vouch({ person: { name: "Maya Lin", id: "pat@external" } })],
    ["no name for the person", HOME, () => vouch({ person: { id: PERSON } })],
    ["no home", HOME, () => vouch({ home: "" })],
    ["a name across lines", HOME, () => vouch({ person: { name: "Maya\nLin", id: PERSON } })],
  ] as const)("refused, recording nothing: %s", async (_what, relay, notes) => {
    const sams = await ask();
    expect(await act({ verb: "answer", qitemId: sams.qitemId, actorSession: PERSON, decision: "Ship it", auditNotes: notes() }, relay))
      .toMatchObject({ status: 400, body: { error: "answer_not_recorded" } });
    expect(replies(sams.qitemId)).toHaveLength(0);
    expect(repo.getById(sams.qitemId)?.state).toBe("pending");
  });

  it("refused on a computer that isn't linked to a home", async () => {
    linkedTo = null;
    const sams = await ask();
    expect(await act({ verb: "answer", qitemId: sams.qitemId, actorSession: PERSON, decision: "Ship it", auditNotes: vouch() }))
      .toMatchObject({ status: 400, body: { error: "answer_not_recorded" } });
  });
});
