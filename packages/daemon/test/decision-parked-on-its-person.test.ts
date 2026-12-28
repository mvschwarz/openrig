// Route-level: the real Mission Control route and write contract over a migrated SQLite. A decision to a person that its
// asker also parked on a person (`rig queue create ... --blocked-on human`, the person's own address, or a person seat) still
// waits on a person's answer, so their Decide answers it on the first try: one answer, one reply to the asker, and the ask
// closes. That's the rule Slack already applies to a decision parked on a person (QueueRepository.answersPark). A park on
// anything else (another row, a typed gate, any other gate name) isn't a person's to answer, and stays as it is.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { ANSWER_NOT_RETURNED_PREFIX, QueueRepository } from "../src/domain/queue-repository.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const PERSON = "qa-owner@external", ASKER = "dev-build@starter";
const registry = { ok: true as const, entities: [{ entityId: "qa-owner", class: "human" as const, displayName: "QA owner", address: PERSON,
  connectorBindings: [{ kind: "slack" as const, connectorRef: "primary", secretsRef: "unused", role: "primary" as const, handle: "UQA" }],
  prefs: { deliveryClass: "A" as const } }] };
const questions = [{ id: "match", question: "How should word matching work?",
  options: [{ id: "normalize", label: "Normalize case and punctuation" }, { id: "exact", label: "Exact match" }] }];

const closes: Array<() => void> = [];
afterEach(() => { for (const close of closes.splice(0).reverse()) close(); });

type Sent = { ok: true; verified: true; sent: true };
/** `send` delivers the asker's wake (a test can hold it); `askerRigKnown` says whether this daemon knows the asker's rig. */
function fixture(opts: { send?: () => Promise<Sent>; askerRigKnown?: () => boolean } = {}) {
  const db = cloneAllMigrationsTestDb();
  const bus = new EventBus(db);
  const repo = new QueueRepository(db, bus, {
    validateRig: (session: string) => !session.endsWith("@starter") || (opts.askerRigKnown?.() ?? true), loadHumanRegistry: () => registry,
    transport: { send: opts.send ?? (async (): Promise<Sent> => ({ ok: true, verified: true, sent: true })) } });
  const contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo, actionLog: new MissionControlActionLog(db) });
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("queueRepo" as never, repo as never); c.set("eventBus" as never, bus as never);
    c.set("missionControlWriteContract" as never, contract as never);
    await next();
  });
  app.route("/api/mission-control", missionControlRoutes());
  closes.push(() => db.close());
  // The asker's decision, as `rig queue create --human-intent decision --human-questions-file ... [--blocked-on <blocker>]`.
  const ask = async (blockedOn?: string, humanQuestions = questions) => (await repo.create({ sourceSession: ASKER, destinationSession: PERSON,
    body: "Word matching for wordcount.py", summary: "Needs you decision: word matching for wordcount.py", humanIntent: "decision",
    humanQuestions, evidenceRef: "/fixture/brief.md", nudge: false, ...(blockedOn ? { blockedOn } : {}) })).qitemId;
  // The person's Decide, as the TUI and other Mission Control apps send it: a choice, or their words.
  const decide = async (qitemId: string, answer: Record<string, string> = { questionId: "match", optionId: "normalize" }) => {
    const response = await app.request("/api/mission-control/action", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verb: "answer", actorSession: PERSON, authority: "primary-user", qitemId, ...answer }) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const replies = (qitemId: string) => repo.list({ limit: 100 }).filter((item) => item.replyTo === qitemId);
  // An earlier park answered and resumed, as Slack leaves it (the choice on the decision, a complete set, and the reply row
  // keyed to that park, then in-progress), then parked again by its asker on `blocker`.
  const answeredThenParkedAgain = async (blocker: string) => {
    const qitemId = await ask(PERSON);
    const first = repo.currentHumanRequiredEpisode(qitemId)!.key;
    repo.update({ qitemId, actorSession: PERSON, state: "pending", expectState: "blocked", transitionNote: "fixture: the earlier answer" });
    expect(repo.recordHumanAnswer({ qitemId, actorSession: PERSON, questionId: "match", optionId: "exact" }))
      .toMatchObject({ status: "recorded", complete: true });
    await repo.createHumanAnswer({ sourceSession: PERSON, destinationSession: ASKER, body: "Exact match", summary: "answered",
      inboundReplyTo: qitemId, episodeKey: first, nudge: false });
    repo.update({ qitemId, actorSession: PERSON, state: "in-progress", transitionNote: "resumed with the answer" });
    repo.update({ qitemId, actorSession: ASKER, state: "blocked", blockedOn: blocker, summary: "And for titles?", transitionNote: "parked again" });
    return qitemId;
  };
  return { repo, ask, decide, replies, answeredThenParkedAgain };
}

describe("a decision its asker parked on the person it asks", () => {
  it.each([["the bare word its asker wrote", "human"], ["the person's own address", PERSON], ["a person seat", "human@host"]])(
    "parked on %s, is answered on the first Decide: one answer, one reply to the asker, and the ask closes",
    async (_case, blocker) => {
      const f = fixture();
      const qitemId = await f.ask(blocker);
      expect(f.repo.getById(qitemId)).toMatchObject({ state: "blocked", blockedOn: blocker });
      const decided = await f.decide(qitemId);
      expect(decided.status).toBe(200);
      expect(f.repo.getById(qitemId)).toMatchObject({ state: "done", humanAnswers: { match: "normalize" } });
      const [reply, ...more] = f.replies(qitemId);
      expect(more).toEqual([]);
      expect(reply).toMatchObject({ destinationSession: ASKER, state: "pending" });
      // The close is on the record as the answer to that park, so the row's history says why a parked decision closed.
      const notes = f.repo.listTransitions(qitemId).map((t) => t.transitionNote ?? "");
      expect(notes.some((note) => note.includes(`it was parked on ${blocker}, and this answer closes that park`))).toBe(true);
    });

  it("a decision that wasn't parked is answered as before (the control)", async () => {
    const f = fixture();
    const qitemId = await f.ask();
    expect((await f.decide(qitemId)).status).toBe(200);
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "done", humanAnswers: { match: "normalize" } });
    expect(f.replies(qitemId)).toHaveLength(1);
  });

  it("a second Decide records no second answer and sends no second reply", async () => {
    const f = fixture();
    const qitemId = await f.ask("human");
    expect((await f.decide(qitemId)).status).toBe(200);
    const again = await f.decide(qitemId);
    expect(again.status).toBe(200);
    expect(JSON.stringify(again.body)).toContain("Already answered");
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "done", humanAnswers: { match: "normalize" } });
    expect(f.replies(qitemId)).toHaveLength(1);
  });

  it.each([["the person's own address", PERSON], ["the bare word its asker wrote", "human"]])(
    "answered once and parked again on %s, records the person's current answer once, keeps the earlier one, and a retry sends nothing new",
    async (_case, blocker) => {
      const f = fixture();
      const qitemId = await f.answeredThenParkedAgain(blocker);
      const [earlier] = f.replies(qitemId);
      const decided = await f.decide(qitemId);
      expect(decided.status).toBe(200);
      expect(JSON.stringify(decided.body)).not.toContain("Already answered");
      // The current choice is the answer, over the earlier park's complete set, and it goes back once.
      expect(f.repo.getById(qitemId)).toMatchObject({ state: "done", humanAnswers: { match: "normalize" } });
      const returned = f.replies(qitemId);
      expect(returned).toHaveLength(2);
      const current = returned.filter((r) => r.body.includes("Normalize case and punctuation"));
      expect(current).toHaveLength(1);
      // The earlier answer stays as it was.
      expect(f.repo.getById(earlier!.qitemId)).toMatchObject({ body: "Exact match" });
      // A retry finds this park's answer: nothing new is recorded or sent.
      const again = await f.decide(qitemId);
      expect(again.status).toBe(200);
      expect(JSON.stringify(again.body)).toContain("Already answered");
      expect(JSON.stringify(again.body)).toContain(current[0]!.qitemId);
      expect(f.replies(qitemId)).toHaveLength(2);
      expect(f.repo.getById(qitemId)).toMatchObject({ state: "done", humanAnswers: { match: "normalize" } });
    });

  it("a refused Decide (an unknown option, or no choice and no words) leaves the park as it is", async () => {
    const f = fixture();
    const qitemId = await f.ask("human");
    const transitions = f.repo.listTransitions(qitemId).length;
    for (const answer of [{ questionId: "match", optionId: "no-such-option" }, {}]) {
      const refused = await f.decide(qitemId, answer);
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(f.repo.getById(qitemId)).toMatchObject({ state: "blocked", blockedOn: "human" });
    }
    expect(f.repo.listTransitions(qitemId)).toHaveLength(transitions);
    expect(f.repo.getById(qitemId)?.humanAnswers ?? {}).toEqual({});
    expect(f.replies(qitemId)).toEqual([]);
    // The park still takes the person's answer.
    expect((await f.decide(qitemId)).status).toBe(200);
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "done", humanAnswers: { match: "normalize" } });
  });

  it("a park with two questions stays parked after the first answer and closes, with one reply, on the second", async () => {
    const f = fixture();
    const both = [...questions, { id: "titles", question: "Count titles too?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }];
    const qitemId = await f.ask(PERSON, both);
    expect((await f.decide(qitemId)).status).toBe(200);
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "blocked", blockedOn: PERSON, humanAnswers: { match: "normalize" } });
    expect(f.replies(qitemId)).toEqual([]);
    expect((await f.decide(qitemId, { questionId: "titles", optionId: "no" })).status).toBe(200);
    expect(f.repo.getById(qitemId)).toMatchObject({ state: "done", humanAnswers: { match: "normalize", titles: "no" } });
    expect(f.replies(qitemId)).toHaveLength(1);
  });

  it("a decision parked on something else is refused, nothing is recorded, and the refusal names what it waits on", async () => {
    const f = fixture();
    const other = await f.ask();
    for (const blocker of ["external:ci-run-4242", other, "review-signoff"]) {
      const qitemId = await f.ask(blocker);
      const refused = await f.decide(qitemId);
      expect(refused.status).toBe(409);
      expect(String(refused.body.message ?? refused.body.error)).toContain(blocker);
      expect(String(refused.body.message ?? "")).not.toContain("may already be answered");
      expect(f.repo.getById(qitemId)).toMatchObject({ state: "blocked", blockedOn: blocker });
      expect(f.repo.getById(qitemId)?.humanAnswers ?? {}).toEqual({});
      expect(f.replies(qitemId)).toEqual([]);
    }
  });

  // The answer's return awaits its delivery to the asker, and meanwhile the asker can read it and park its next question on the
  // same person. The first answer's close then finds a different park, so it closes nothing: the answer it returned stands, and
  // the new question stays waiting. Without the re-park, the same held return closes its park as usual.
  it.each([["parked again before the close", true], ["the same park, as a control", false]])(
    "a park answered while its return is still being delivered: %s", async (_case, reparks) => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let holding = true;
      const f = fixture({ send: async (): Promise<Sent> => {
        if (holding) { holding = false; await held; }
        return { ok: true, verified: true, sent: true };
      } });
      const qitemId = await f.ask(PERSON);
      const decided = f.decide(qitemId);
      await vi.waitFor(() => expect(f.replies(qitemId)).toHaveLength(1));
      if (reparks) {
        f.repo.update({ qitemId, actorSession: PERSON, state: "pending", expectState: "blocked", transitionNote: "fixture: the asker read it" });
        f.repo.update({ qitemId, actorSession: PERSON, state: "in-progress", transitionNote: "resumed with the answer" });
        f.repo.update({ qitemId, actorSession: ASKER, state: "blocked", blockedOn: PERSON, summary: "And for titles?", transitionNote: "parked again" });
      }
      release();
      const result = await decided;
      if (reparks) {
        expect(result.status).toBe(409);
        expect(f.repo.getById(qitemId)).toMatchObject({ state: "blocked", blockedOn: PERSON, summary: "And for titles?" });
      } else {
        expect(result.status).toBe(200);
        expect(f.repo.getById(qitemId)).toMatchObject({ state: "done", humanAnswers: { match: "normalize" } });
      }
      // The answer that went back is the person's, once.
      expect(f.replies(qitemId)).toHaveLength(1);
      expect(f.replies(qitemId)[0]!.body).toContain("Normalize case and punctuation");
    });

  // An answer kept on the decision (the asker's rig wasn't known here) answers its own park only. Parked again, the person's
  // different answer is this park's: it's recorded, kept for this park while the rig is still unknown or returned once it's
  // known, the earlier one stays in the history, and a retry adds nothing.
  it.each([["the asker's rig still unknown", false], ["the asker's rig known again", true]])(
    "an earlier park's kept answer doesn't answer the next park: %s", async (_case, knownAgain) => {
      let known = false;
      const f = fixture({ askerRigKnown: () => known });
      const qitemId = await f.ask(PERSON);
      const first = f.repo.currentHumanRequiredEpisode(qitemId)!.key;
      f.repo.update({ qitemId, actorSession: PERSON, state: "pending", expectState: "blocked", transitionNote: "fixture: the earlier answer" });
      expect(f.repo.recordHumanAnswer({ qitemId, actorSession: PERSON, questionId: "match", optionId: "exact" }))
        .toMatchObject({ status: "recorded", complete: true });
      await f.repo.createHumanAnswer({ sourceSession: PERSON, destinationSession: ASKER, body: "Exact match", summary: "answered",
        inboundReplyTo: qitemId, episodeKey: first, nudge: false });
      expect(f.repo.keptAnswer(qitemId)?.words).toBe("Exact match");
      f.repo.update({ qitemId, actorSession: PERSON, state: "in-progress", transitionNote: "resumed with the kept answer" });
      f.repo.update({ qitemId, actorSession: ASKER, state: "blocked", blockedOn: PERSON, summary: "And for titles?", transitionNote: "parked again" });
      known = knownAgain;
      const kept = () => f.repo.listTransitions(qitemId).map((t) => t.transitionNote ?? "").filter((n) => n.startsWith(ANSWER_NOT_RETURNED_PREFIX));

      const decided = await f.decide(qitemId);
      expect(decided.status).toBe(200);
      expect(JSON.stringify(decided.body)).not.toContain("wasn't recorded");
      expect(f.repo.getById(qitemId)).toMatchObject({ state: "done", humanAnswers: { match: "normalize" } });
      expect(kept()[0]).toContain("Exact match");
      if (knownAgain) {
        expect(kept()).toHaveLength(1);
        expect(f.replies(qitemId)).toHaveLength(1);
        expect(f.replies(qitemId)[0]!.body).toContain("Normalize case and punctuation");
      } else {
        expect(kept()).toHaveLength(2);
        expect(kept()[1]).toContain("Normalize case and punctuation");
        expect(f.replies(qitemId)).toEqual([]);
      }
      // A retry records and sends nothing new.
      const before = { kept: kept().length, replies: f.replies(qitemId).length };
      await f.decide(qitemId);
      expect({ kept: kept().length, replies: f.replies(qitemId).length }).toEqual(before);
      expect(f.repo.getById(qitemId)).toMatchObject({ state: "done", humanAnswers: { match: "normalize" } });
    });
});
