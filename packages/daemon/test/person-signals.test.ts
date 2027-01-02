import { afterEach, describe, expect, it } from "vitest";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { personSignals } from "../src/domain/gateway/person-signals.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

// What a person did with their cards, read from Core's own records (queue rows, answers, mission-control actions including feedback),
// as the distiller of their Needs you notes reads it: titles and the person's own words, never a card's body.
const PERSON = "maya@external", ASKER = "dev-build@greystone";
const registry = { ok: true as const, entities: [{ entityId: "maya", class: "human" as const, displayName: "Maya", address: PERSON,
  connectorBindings: [], prefs: { deliveryClass: "B" as const } }, { entityId: "rosa", class: "human" as const, displayName: "Rosa", address: "rosa@external",
  connectorBindings: [], prefs: { deliveryClass: "B" as const } }] };
const questions = [{ id: "q1", question: "Merge the README edit?", options: [{ id: "yes", label: "Merge it" }, { id: "no", label: "Not yet" }] }];

const closes: Array<() => void> = [];
afterEach(() => { for (const close of closes.splice(0)) close(); });

function fixture(now = new Date("2026-12-26T12:00:00.000Z")) {
  const db = cloneAllMigrationsTestDb();
  closes.push(() => db.close());
  const bus = new EventBus(db);
  const repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => registry,
    transport: { send: async () => ({ ok: true, verified: true, sent: true }) } });
  const contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo, actionLog: new MissionControlActionLog(db) });
  const ask = async (summary: string, tags: string[] = ["project:shop"], body = "SECRET BODY TEXT") => (await repo.create({ sourceSession: ASKER,
    destinationSession: PERSON, body, summary, humanIntent: "decision", humanQuestions: questions, evidenceRef: "/fixture", tags, nudge: false })).qitemId;
  const age = (qitemId: string, iso: string) => db.prepare("UPDATE queue_items SET ts_created = ?, ts_updated = ? WHERE qitem_id = ?").run(iso, iso, qitemId);
  return { db, repo, contract, ask, age, now };
}

describe("a person's signals", () => {
  it("reads each card's title, asker, tags, what the person did and how fast, and their own words; never a body", async () => {
    const f = fixture();
    const merged = await f.ask("README edit", ["project:shop", "workstream:docs"]);
    await f.contract.act({ verb: "answer", qitemId: merged, actorSession: PERSON, questionId: "q1", optionId: "yes" });
    await f.contract.act({ verb: "feedback", qitemId: merged, actorSession: PERSON, signal: "fewer", annotation: "README edits never need me" });
    const done = await f.ask("Rerun the flaky test");
    await f.contract.act({ verb: "answer", qitemId: done, actorSession: PERSON, decision: "Already done." });
    await f.contract.act({ verb: "feedback", qitemId: done, actorSession: PERSON, signal: "already-done" });
    const later = await f.ask("Refund over $500");
    await f.contract.act({ verb: "feedback", qitemId: later, actorSession: PERSON, signal: "more", annotation: "always bring me refunds this size" });

    const read = personSignals(f.db, "maya", { since: "2026-01-01T00:00:00.000Z", now: f.now });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(JSON.stringify(read)).not.toContain("SECRET BODY TEXT");
    const byTitle = Object.fromEntries(read.cards.map((c) => [c.title, c]));
    expect(byTitle["README edit"]).toMatchObject({ asker: ASKER, kind: "decision", tags: { project: "shop", workstream: "docs" },
      answer: { choices: ["Merge it"] }, signals: [{ signal: "fewer", words: "README edits never need me" }] });
    expect(byTitle["README edit"]!.answeredAfterSeconds).toBeGreaterThanOrEqual(0);
    expect(byTitle["Rerun the flaky test"]).toMatchObject({ answer: { words: "Already done." }, signals: [{ signal: "already-done" }] });
    expect(byTitle["Refund over $500"]).toMatchObject({ open: true, stale: false, signals: [{ signal: "more", words: "always bring me refunds this size" }] });
    expect(read.counts).toMatchObject({ cards: 3, answered: 2, open: 1, stale: 0, more: 1, fewer: 1, "already-done": 1 });
  });

  it("an open card untouched for 7 days is stale (a weak 'didn't need this'); a newer one isn't", async () => {
    const f = fixture();
    const old = await f.ask("Old ask");
    f.age(old, "2026-12-18T12:00:00.000Z");
    const fresh = await f.ask("Fresh ask");
    f.age(fresh, "2026-12-24T12:00:00.000Z");
    const read = personSignals(f.db, "maya", { since: "2026-12-01T00:00:00.000Z", now: f.now });
    if (!read.ok) throw new Error(read.error);
    expect(read.cards.find((c) => c.title === "Old ask")).toMatchObject({ open: true, stale: true });
    expect(read.cards.find((c) => c.title === "Fresh ask")).toMatchObject({ open: true, stale: false });
    expect(read.counts.stale).toBe(1);
  });

  it("only cards since the time given, or with something the person did since; only this person's", async () => {
    const f = fixture();
    const before = await f.ask("Before the last distill");
    f.age(before, "2026-12-10T12:00:00.000Z");
    const touched = await f.ask("Old but touched since");
    f.age(touched, "2026-12-10T12:00:00.000Z");
    await f.contract.act({ verb: "feedback", qitemId: touched, actorSession: PERSON, signal: "fewer" });
    await f.repo.create({ sourceSession: ASKER, destinationSession: "rosa@external", body: "b", summary: "Rosa's card", humanIntent: "update", nudge: false })
      .catch(() => undefined);
    const read = personSignals(f.db, "maya", { since: "2026-12-20T00:00:00.000Z", now: f.now });
    if (!read.ok) throw new Error(read.error);
    expect(read.cards.map((c) => c.title)).toEqual(["Old but touched since"]);
  });

  it("counts only cards someone brought them: not their own rows, a stuck-sweep finding, or the update saying their notes changed", async () => {
    const f = fixture();
    await f.ask("Refund over $500");
    const make = (source: string, summary: string, tags: string[]) => f.repo.create({ sourceSession: source, destinationSession: PERSON,
      body: "b", summary, humanIntent: "update", evidenceRef: "/fixture", tags, nudge: false });
    await make(PERSON, "Checked on qitem-human-answer-x: its owner couldn't be woken", ["stuck-sweep-finding", "recovery-for:qitem-human-answer-x"]);
    await make("operator-agent@kernel", "Checked on qitem-y: nobody picked it up", ["stuck-sweep-finding"]);
    await make("operator-agent@kernel", "I'll group routine build updates into one a day", ["person-notes", "person-notes-revision:abc123"]);
    const read = personSignals(f.db, "maya", { since: "2026-01-01T00:00:00.000Z", now: f.now });
    expect(read.ok && read.cards.map((c) => c.title)).toEqual(["Refund over $500"]);
  });

  it("refuses an id that isn't a person id", () => {
    const f = fixture();
    expect(personSignals(f.db, "../x", { since: "2026-12-01T00:00:00.000Z", now: f.now })).toMatchObject({ ok: false });
  });
  // A teammate may answer or close another person's ask as themselves: that's not what the person wants, so it's set apart.
  it("an answer someone else gave the person's card isn't theirs: set apart, and not counted as answered", async () => {
    const f = fixture();
    const card = await f.ask("Merge the release notes");
    await f.contract.act({ verb: "answer", qitemId: card, actorSession: "rosa@external", questionId: "q1", optionId: "no" });
    const read = personSignals(f.db, "maya", { since: "2026-01-01T00:00:00.000Z", now: f.now });
    if (!read.ok) throw new Error(read.error);
    const c = read.cards.find((x) => x.title === "Merge the release notes");
    expect(c?.answer).toBeUndefined();
    expect(c).toMatchObject({ answeredBySomeoneElse: true });
    expect(read.counts.answered).toBe(0);
  });

  it("an answer relayed from Slack is the person's only when it's attributed to them; someone else's is set apart", async () => {
    const f = fixture();
    const theirs = await f.ask("Ship the pricing page");
    f.repo.writeRelayedAnswer({ qitemId: theirs, actorSession: ASKER, nudge: false,
      relay: { attributedTo: "rosa@external", channel: "slack", questionId: "q1", optionId: "no", text: "Not yet" } });
    const mine = await f.ask("Ship the docs page");
    f.repo.writeRelayedAnswer({ qitemId: mine, actorSession: ASKER, nudge: false,
      relay: { attributedTo: PERSON, channel: "slack", questionId: "q1", optionId: "yes", text: "Merge it" } });
    const read = personSignals(f.db, "maya", { since: "2026-01-01T00:00:00.000Z", now: f.now });
    if (!read.ok) throw new Error(read.error);
    const other = read.cards.find((x) => x.title === "Ship the pricing page");
    expect(other?.answer).toBeUndefined();
    expect(other).toMatchObject({ answeredBySomeoneElse: true });
    const theirOwn = read.cards.find((x) => x.title === "Ship the docs page");
    expect(theirOwn?.answeredBySomeoneElse).toBeUndefined();
    expect(theirOwn?.answer).toEqual({ choices: ["Merge it"] });
    expect(read.counts.answered).toBe(1);
  });

  it("a Slack click or a Slack reply someone else gave the person's card is theirs, set apart; the person's own Slack answer is the person's", async () => {
    const f = fixture();
    const clicked = await f.ask("Clicked in Slack by Rosa");
    const r = f.repo.recordHumanAnswer({ qitemId: clicked, actorSession: "rosa@external", questionId: "q1", optionId: "no", primaryUser: true });
    expect(r.status).toBe("recorded");
    // A Slack reply to a pending card (not parked on a person) closes it directly, as the Slack subsystem does after Mission control's
    // resolve refuses it: no Mission control act, only the close by whoever replied.
    const replied = await f.ask("Replied in Slack by Rosa");
    expect(f.repo.resolveDirectHumanReply({ qitemId: replied, actorSession: "rosa@external", decision: "Not yet", primaryUser: true })).toBe(true);
    const mine = await f.ask("Clicked in Slack by Maya");
    expect(f.repo.recordHumanAnswer({ qitemId: mine, actorSession: PERSON, questionId: "q1", optionId: "yes" }).status).toBe("recorded");
    const myReply = await f.ask("Replied in Slack by Maya");
    expect(f.repo.resolveDirectHumanReply({ qitemId: myReply, actorSession: PERSON, decision: "Ship it Monday" })).toBe(true);
    const read = personSignals(f.db, "maya", { since: "2026-01-01T00:00:00.000Z", now: f.now });
    if (!read.ok) throw new Error(read.error);
    for (const title of ["Clicked in Slack by Rosa", "Replied in Slack by Rosa"]) {
      const c = read.cards.find((x) => x.title === title);
      expect(c?.answer, title).toBeUndefined();
      expect(c, title).toMatchObject({ answeredBySomeoneElse: true });
    }
    const own = read.cards.find((x) => x.title === "Clicked in Slack by Maya");
    expect(own?.answeredBySomeoneElse).toBeUndefined();
    expect(own?.answer).toEqual({ choices: ["Merge it"] });
    const ownReply = read.cards.find((x) => x.title === "Replied in Slack by Maya");
    expect(ownReply?.answeredBySomeoneElse).toBeUndefined();
    expect(ownReply?.answer).toEqual({ words: "Ship it Monday" });
    expect(read.counts.answered).toBe(2);
  });

  // A direct correction replaces the relayed answer it corrects, with a question or without one.
  it("a relayed answer the person corrected directly is read as corrected, never as both", async () => {
    const f = fixture();
    const picked = await f.ask("Merge the release notes");
    f.repo.writeRelayedAnswer({ qitemId: picked, actorSession: ASKER, nudge: false,
      relay: { attributedTo: PERSON, channel: "slack", questionId: "q1", optionId: "yes", text: "Merge it" } });
    f.repo.writeRelayedAnswer({ qitemId: picked, actorSession: PERSON, nudge: false, direct: { questionId: "q1", optionId: "no" } });
    const plain = (await f.repo.create({ sourceSession: ASKER, destinationSession: PERSON, body: "b", summary: "When do we ship?", humanIntent: "decision",
      evidenceRef: "/fixture", nudge: false })).qitemId;
    f.repo.writeRelayedAnswer({ qitemId: plain, actorSession: ASKER, nudge: false, relay: { attributedTo: PERSON, channel: "slack", text: "Ship Friday" } });
    f.repo.writeRelayedAnswer({ qitemId: plain, actorSession: PERSON, nudge: false, direct: { text: "Ship Monday" } });
    const read = personSignals(f.db, "maya", { since: "2026-01-01T00:00:00.000Z", now: f.now });
    if (!read.ok) throw new Error(read.error);
    expect(read.cards.find((x) => x.title === "Merge the release notes")?.answer).toEqual({ choices: ["Not yet"] });
    expect(read.cards.find((x) => x.title === "When do we ship?")?.answer).toEqual({ words: "Ship Monday" });
  });

  it("a context repair OpenRig's context check asks about teaches nothing: not read, not stale", async () => {
    const f = fixture();
    const repair = await f.ask("Fix the missing context", ["context-repair:0123456789abcdef"]);
    f.age(repair, "2026-12-18T12:00:00.000Z");
    const read = personSignals(f.db, "maya", { since: "2026-12-01T00:00:00.000Z", now: f.now });
    if (!read.ok) throw new Error(read.error);
    expect(read.cards.map((c) => c.title)).not.toContain("Fix the missing context");
    expect(read.counts.stale).toBe(0);
  });

  it("a repeated signal answers with the first one's record and its time, writing nothing", async () => {
    const f = fixture();
    const card = await f.ask("Refund over $500");
    const first = await f.contract.act({ verb: "feedback", qitemId: card, actorSession: PERSON, signal: "more" });
    await new Promise((ok) => setTimeout(ok, 5));
    const again = await f.contract.act({ verb: "feedback", qitemId: card, actorSession: PERSON, signal: "more" });
    expect(again.actionId).toBe(first.actionId);
    expect(again.auditedAt).toBe(first.auditedAt);
  });

  it("a person's own words that happen to start with 'answered' are their answer", async () => {
    const f = fixture();
    const plain = (await f.repo.create({ sourceSession: ASKER, destinationSession: PERSON, body: "b", summary: "Which day?", humanIntent: "decision",
      evidenceRef: "/fixture", nudge: false })).qitemId;
    await f.contract.act({ verb: "answer", qitemId: plain, actorSession: PERSON, decision: "answered Monday" });
    const read = personSignals(f.db, "maya", { since: "2026-01-01T00:00:00.000Z", now: f.now });
    if (!read.ok) throw new Error(read.error);
    expect(read.cards.find((x) => x.title === "Which day?")?.answer).toEqual({ words: "answered Monday" });
  });

  it("on a card two people answered, each question's answer is its own answerer's: never someone else's in the person's signal", async () => {
    const f = fixture();
    const two = (await f.repo.create({ sourceSession: ASKER, destinationSession: PERSON, body: "b", summary: "Two calls", humanIntent: "decision", evidenceRef: "/fixture",
      humanQuestions: [questions[0]!, { id: "q2", question: "Ship it?", options: [{ id: "go", label: "Ship it" }, { id: "wait", label: "Not yet" }] }], nudge: false })).qitemId;
    await f.contract.act({ verb: "answer", qitemId: two, actorSession: PERSON, questionId: "q1", optionId: "yes" });
    await f.contract.act({ verb: "answer", qitemId: two, actorSession: "rosa@external", questionId: "q2", optionId: "wait" });
    const read = personSignals(f.db, "maya", { since: "2026-01-01T00:00:00.000Z", now: f.now });
    if (!read.ok) throw new Error(read.error);
    expect(read.cards.find((x) => x.title === "Two calls")?.answer).toEqual({ choices: ["Merge it"] });
  });

  it("a typed close by someone else after the person's own answer doesn't put their words in the person's answer", async () => {
    const f = fixture();
    const two = (title: string) => f.repo.create({ sourceSession: ASKER, destinationSession: PERSON, body: "b", summary: title, humanIntent: "decision", evidenceRef: "/fixture",
      humanQuestions: [questions[0]!, { id: "q2", question: "Ship it?", options: [{ id: "go", label: "Ship it" }, { id: "wait", label: "Not yet" }] }], nudge: false }).then((x) => x.qitemId);
    const card = await two("Answered, then closed by Rosa");
    await f.contract.act({ verb: "answer", qitemId: card, actorSession: PERSON, questionId: "q1", optionId: "yes" });
    expect(f.repo.resolveDirectHumanReply({ qitemId: card, actorSession: "rosa@external", decision: "Rosa says hold it", primaryUser: true })).toBe(true);
    const mine = await two("Answered, then closed by Maya");
    await f.contract.act({ verb: "answer", qitemId: mine, actorSession: PERSON, questionId: "q1", optionId: "yes" });
    expect(f.repo.resolveDirectHumanReply({ qitemId: mine, actorSession: PERSON, decision: "And ship it Monday" })).toBe(true);
    const read = personSignals(f.db, "maya", { since: "2026-01-01T00:00:00.000Z", now: f.now });
    if (!read.ok) throw new Error(read.error);
    const theirs = read.cards.find((x) => x.title === "Answered, then closed by Rosa");
    expect(JSON.stringify(theirs?.answer ?? {})).not.toContain("Rosa says hold it");
    expect(theirs?.answer?.choices).toEqual(["Merge it"]);
    const own = read.cards.find((x) => x.title === "Answered, then closed by Maya");
    expect(own?.answer).toEqual({ choices: ["Merge it"], words: "And ship it Monday" });
  });

  // Times are milliseconds, not an order: Maya's pick and Rosa's closing reply in the same millisecond still leave the words Rosa's.
  it("a typed close in the same millisecond as the person's pick is still the closer's words, never the person's", async () => {
    const f = fixture();
    const card = (await f.repo.create({ sourceSession: ASKER, destinationSession: PERSON, body: "b", summary: "Same moment", humanIntent: "decision", evidenceRef: "/fixture",
      humanQuestions: [questions[0]!, { id: "q2", question: "Ship it?", options: [{ id: "go", label: "Ship it" }, { id: "wait", label: "Not yet" }] }], nudge: false })).qitemId;
    await f.contract.act({ verb: "answer", qitemId: card, actorSession: PERSON, questionId: "q1", optionId: "yes" });
    expect(f.repo.resolveDirectHumanReply({ qitemId: card, actorSession: "rosa@external", decision: "Rosa says hold it", primaryUser: true })).toBe(true);
    const at = "2026-12-26T10:00:00.000Z";
    f.db.prepare("UPDATE mission_control_actions SET acted_at = ? WHERE qitem_id = ?").run(at, card);
    f.db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(at, card);
    const read = personSignals(f.db, "maya", { since: "2026-01-01T00:00:00.000Z", now: f.now });
    if (!read.ok) throw new Error(read.error);
    const c = read.cards.find((x) => x.title === "Same moment");
    expect(JSON.stringify(c?.answer ?? {})).not.toContain("Rosa says hold it");
    expect(c?.answer?.choices).toEqual(["Merge it"]);
  });

  // A tag added to a closed card writes a transition in the same closed state: it isn't the close. The close is the entry into the card's
  // current closed run, in the transition log's order (its id, never its time); after a reopen, the new close.
  it("who closed a card is who entered its closed state, never a later tag's writer; after a reopen, the new close", async () => {
    const f = fixture();
    const card = (await f.repo.create({ sourceSession: ASKER, destinationSession: PERSON, body: "b", summary: "The oven is fixed", humanIntent: "update", evidenceRef: "/fixture", nudge: false })).qitemId;
    await f.contract.act({ verb: "dismiss", qitemId: card, actorSession: PERSON });
    const dismissedAt = (f.db.prepare("SELECT ts FROM queue_transitions WHERE qitem_id = ? AND state = 'done' ORDER BY transition_id LIMIT 1").get(card) as { ts: string }).ts;
    f.repo.addTags({ qitemId: card, actorSession: "rosa@external", tags: ["kitchen:oven"] });
    f.db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_id > (SELECT MIN(transition_id) FROM queue_transitions WHERE qitem_id = ? AND state = 'done')").run("2026-12-26T11:00:00.000Z", card, card);
    const first = personSignals(f.db, "maya", { since: "2026-01-01T00:00:00.000Z", now: f.now });
    if (!first.ok) throw new Error(first.error);
    expect(first.cards.find((x) => x.title === "The oven is fixed")?.closed).toMatchObject({ by: "them", at: dismissedAt });
    // Reopened, closed by Rosa, then tagged by the person, all in one millisecond: the close is Rosa's.
    await f.repo.update({ qitemId: card, actorSession: ASKER, state: "pending", reopen: true, transitionNote: "reopened to try again" });
    await f.repo.update({ qitemId: card, actorSession: "rosa@external", state: "done", closureReason: "no-follow-on" });
    f.repo.addTags({ qitemId: card, actorSession: PERSON, tags: ["kitchen:done"] });
    f.db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run("2026-12-26T11:30:00.000Z", card);
    const again = personSignals(f.db, "maya", { since: "2026-01-01T00:00:00.000Z", now: f.now });
    if (!again.ok) throw new Error(again.error);
    expect(again.cards.find((x) => x.title === "The oven is fixed")?.closed).toMatchObject({ by: "someone else" });
  });

  // Send and close on a card that already has a relay: the person's whole-card reply is kept in the journal (directAnswers, no question),
  // and it's theirs: their words beside the relayed choice. Someone else's close there is never the person's.
  it("a whole-card reply that closes a card with a relay is in the person's answer, beside the relayed choice", async () => {
    const f = fixture();
    const two = (title: string) => f.repo.create({ sourceSession: ASKER, destinationSession: PERSON, body: "b", summary: title, humanIntent: "decision", evidenceRef: "/fixture",
      humanQuestions: [questions[0]!, { id: "q2", question: "Ship it?", options: [{ id: "go", label: "Ship it" }, { id: "wait", label: "Not yet" }] }], nudge: false }).then((x) => x.qitemId);
    const mine = await two("Relayed, then closed by Maya");
    f.repo.writeRelayedAnswer({ qitemId: mine, actorSession: ASKER, nudge: false, relay: { attributedTo: PERSON, channel: "slack", questionId: "q1", optionId: "yes", text: "Merge it" } });
    f.repo.writeRelayedAnswer({ qitemId: mine, actorSession: PERSON, nudge: false, direct: { text: "Merge it, and hold the release", closeAsk: true } });
    const read = personSignals(f.db, "maya", { since: "2026-01-01T00:00:00.000Z", now: f.now });
    if (!read.ok) throw new Error(read.error);
    expect(read.cards.find((x) => x.title === "Relayed, then closed by Maya")?.answer).toEqual({ choices: ["Merge it"], words: "Merge it, and hold the release" });
  });

  it("a question corrected after a whole-card reply keeps the correction's words beside the earlier whole-card words", async () => {
    const f = fixture();
    const two = (title: string) => f.repo.create({ sourceSession: ASKER, destinationSession: PERSON, body: "b", summary: title, humanIntent: "decision", evidenceRef: "/fixture",
      humanQuestions: [questions[0]!, { id: "q2", question: "Ship it?", options: [{ id: "go", label: "Ship it" }, { id: "wait", label: "Not yet" }] }], nudge: false }).then((x) => x.qitemId);
    const card = await two("Closed whole, then corrected");
    f.repo.writeRelayedAnswer({ qitemId: card, actorSession: ASKER, nudge: false, relay: { attributedTo: PERSON, channel: "slack", questionId: "q1", optionId: "yes", text: "Merge it" } });
    f.repo.writeRelayedAnswer({ qitemId: card, actorSession: PERSON, nudge: false, direct: { text: "Hold the release", closeAsk: true } });
    // The card is closed by the relay; the person then corrects q1 in their own words (the writer allows it without a reopen).
    f.repo.writeRelayedAnswer({ qitemId: card, actorSession: PERSON, nudge: false, direct: { text: "Ship Monday instead", questionId: "q1" } });
    const read = personSignals(f.db, "maya", { since: "2026-01-01T00:00:00.000Z", now: f.now });
    if (!read.ok) throw new Error(read.error);
    const words = read.cards.find((x) => x.title === "Closed whole, then corrected")?.answer?.words ?? "";
    expect(words).toContain("Ship Monday instead");
    expect(words).toContain("Hold the release");
    expect(words.indexOf("Hold the release")).toBeLessThan(words.indexOf("Ship Monday instead"));
  });

  it("a whole-card reply long enough to fill the word bound leaves room for a later correction, and the answer stays within the bound", async () => {
    const f = fixture();
    const card = await f.repo.create({ sourceSession: ASKER, destinationSession: PERSON, body: "b", summary: "A long close, then corrected", humanIntent: "decision", evidenceRef: "/fixture",
      humanQuestions: [questions[0]!, { id: "q2", question: "Ship it?", options: [{ id: "go", label: "Ship it" }, { id: "wait", label: "Not yet" }] }], nudge: false }).then((x) => x.qitemId);
    const long = `Hold the release. ${"We need another week of testing on the importer before anyone ships it. ".repeat(10)}`.slice(0, 600);
    f.repo.writeRelayedAnswer({ qitemId: card, actorSession: ASKER, nudge: false, relay: { attributedTo: PERSON, channel: "slack", questionId: "q1", optionId: "yes", text: "Merge it" } });
    f.repo.writeRelayedAnswer({ qitemId: card, actorSession: PERSON, nudge: false, direct: { text: long, closeAsk: true } });
    f.repo.writeRelayedAnswer({ qitemId: card, actorSession: PERSON, nudge: false, direct: { text: "Ship Monday instead", questionId: "q1" } });
    const read = personSignals(f.db, "maya", { since: "2026-01-01T00:00:00.000Z", now: f.now });
    if (!read.ok) throw new Error(read.error);
    const words = read.cards.find((x) => x.title === "A long close, then corrected")?.answer?.words ?? "";
    expect(words).toContain("Ship Monday instead");
    expect(words.startsWith("Hold the release")).toBe(true);
    expect(words.length).toBeLessThanOrEqual(600);
  });

  it("an answer to an ask with no questions keeps the person's words", async () => {
    const f = fixture();
    const plain = (await f.repo.create({ sourceSession: ASKER, destinationSession: PERSON, body: "b", summary: "When should we ship?", humanIntent: "decision",
      evidenceRef: "/fixture", nudge: false })).qitemId;
    await f.contract.act({ verb: "answer", qitemId: plain, actorSession: PERSON, decision: "Ship it on Monday" });
    const read = personSignals(f.db, "maya", { since: "2026-01-01T00:00:00.000Z", now: f.now });
    if (!read.ok) throw new Error(read.error);
    expect(read.cards.find((x) => x.title === "When should we ship?")).toMatchObject({ answer: { words: "Ship it on Monday" } });
    expect(read.counts.answered).toBe(1);
  });

  it("feedback is a touch: an old open card the person just gave a signal on isn't stale; an untouched one is", async () => {
    const f = fixture();
    const touched = await f.ask("Old, but the person said more like this");
    f.age(touched, "2026-12-10T12:00:00.000Z");
    f.db.prepare("INSERT INTO mission_control_actions (action_id, action_verb, qitem_id, actor_session, acted_at, audit_notes_json) VALUES ('a-1', 'feedback', ?, ?, '2026-12-25T12:00:00.000Z', '{\"signal\":\"more\"}')").run(touched, PERSON);
    const untouched = await f.ask("Old and untouched");
    f.age(untouched, "2026-12-10T12:00:00.000Z");
    const read = personSignals(f.db, "maya", { since: "2026-12-01T00:00:00.000Z", now: f.now });
    if (!read.ok) throw new Error(read.error);
    expect(read.cards.find((x) => x.title === "Old, but the person said more like this")).toMatchObject({ stale: false });
    expect(read.cards.find((x) => x.title === "Old and untouched")).toMatchObject({ stale: true });
  });

  it("a card that went stale after the last distill is news: read again, as stale", async () => {
    const f = fixture();
    const quiet = await f.ask("Nobody touched this");
    f.age(quiet, "2026-12-17T12:00:00.000Z");   // stale from 12-24, after a distill on 12-20
    const read = personSignals(f.db, "maya", { since: "2026-12-20T00:00:00.000Z", now: f.now });
    if (!read.ok) throw new Error(read.error);
    expect(read.cards.find((x) => x.title === "Nobody touched this")).toMatchObject({ open: true, stale: true });
    // Already stale at the last distill (it was read then): not again.
    const older = personSignals(f.db, "maya", { since: "2026-12-25T00:00:00.000Z", now: f.now });
    expect(older.ok && older.cards.map((x) => x.title)).toEqual([]);
  });

  it("a read past its limit holds the oldest cards, and its through leaves none behind: the next read from there has the rest", () => {
    const f = fixture();
    const insert = f.db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, summary, human_intent)
      VALUES (?, ?, ?, ?, ?, 'done', 'routine', 'b', ?, 'update')`);
    for (let n = 0; n < 501; n++) {
      const at = new Date(Date.parse("2026-12-01T00:00:00.000Z") + n * 60_000).toISOString();
      insert.run(`q-${n}`, at, at, ASKER, PERSON, `Card ${n}`);
    }
    const first = personSignals(f.db, "maya", { since: "2026-11-01T00:00:00.000Z", now: f.now });
    if (!first.ok) throw new Error(first.error);
    expect(first.truncated).toBe(true);
    expect(first.cards).toHaveLength(500);
    expect(first.cards.some((c) => c.title === "Card 500")).toBe(false);
    expect(first.cards[0]!.title).toBe("Card 499");   // newest first, of the oldest 500
    expect(first.through).toBe(first.cards[0]!.createdAt);
    const next = personSignals(f.db, "maya", { since: first.through, now: f.now });
    expect(next.ok && next.cards.map((c) => c.title)).toEqual(["Card 500", "Card 499"]);
    expect(next.ok && next.truncated).toBe(false);
  });
  // More than 500 cards arriving at one moment (CodeRabbit on #5602): the read is cut inside that moment, so `through` alone would start
  // the next read at the same 500. The read also gives the last held card (throughAfter), and the next read from (through, after) goes on
  // from it: every card is reached, none twice.
  it("past its limit inside one arrival time, the next read from `through` and `throughAfter` goes on from the last card held", () => {
    const f = fixture();
    const insert = f.db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, summary, human_intent)
      VALUES (?, ?, ?, ?, ?, 'done', 'routine', 'b', ?, 'update')`);
    const at = "2026-12-21T00:00:00.000Z";
    for (let n = 0; n < 1200; n++) insert.run(`q-tie-${String(n).padStart(4, "0")}`, at, at, ASKER, PERSON, `Tie ${n}`);
    insert.run("q-after", "2026-12-22T00:00:00.000Z", "2026-12-22T00:00:00.000Z", ASKER, PERSON, "After the tie");
    let read = personSignals(f.db, "maya", { since: "2026-12-20T00:00:00.000Z", now: f.now });
    const seen: string[] = [];
    for (let i = 0; i < 5; i++) {
      if (!read.ok) throw new Error(read.error);
      seen.push(...read.cards.map((c) => c.title));
      if (!read.truncated) break;
      expect(read.through).toBe(at);
      expect(read.throughAfter).toBe(read.cards[0]!.qitemId);   // the last card held (the cards are newest first)
      read = personSignals(f.db, "maya", { since: read.through, after: read.throughAfter, now: f.now });
    }
    expect(new Set(seen).size).toBe(1201);
    expect(seen).toHaveLength(1201);   // none twice
    expect(read.ok && read.truncated).toBe(false);
    expect(read.ok && read.throughAfter).toBeUndefined();
  });
  // Cards created long before the last look and touched since (a week away, then 600 old updates acknowledged) arrive when they were
  // touched: the read is cut by that, so `through` never goes back before `since`, and the read after it reaches a new card.
  it("past its limit with old cards touched since, `through` stays at or after `since` and the next read reaches the new card", () => {
    const f = fixture();
    const insert = f.db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, summary, human_intent)
      VALUES (?, ?, ?, ?, ?, 'done', 'routine', 'b', ?, 'update')`);
    const since = "2026-12-20T00:00:00.000Z";
    for (let n = 0; n < 600; n++) {
      const made = new Date(Date.parse("2026-11-01T00:00:00.000Z") + n * 60_000).toISOString(), touched = new Date(Date.parse("2026-12-21T00:00:00.000Z") + n * 1000).toISOString();
      insert.run(`q-old-${n}`, made, touched, ASKER, PERSON, `Old ${n}`);
    }
    insert.run("q-new", "2026-12-22T00:00:00.000Z", "2026-12-22T00:00:00.000Z", ASKER, PERSON, "New card");
    const first = personSignals(f.db, "maya", { since, now: f.now });
    if (!first.ok) throw new Error(first.error);
    expect(first.truncated).toBe(true);
    expect(first.through >= since).toBe(true);
    let at = first.through, seen = new Set(first.cards.map((c) => c.title));
    for (let i = 0; i < 3 && !seen.has("New card"); i++) {
      const next = personSignals(f.db, "maya", { since: at, now: f.now });
      if (!next.ok) throw new Error(next.error);
      expect(next.through >= at).toBe(true);
      for (const c of next.cards) seen.add(c.title);
      at = next.through;
    }
    expect(seen.has("New card")).toBe(true);
    expect(seen.size).toBe(601);
  });
  // An open card the person acted on (feedback, Later) without the card changing: its touch is the act, for the stale arm as for its
  // arrival, so a read never skips it and never goes back before `since` for it.
  const cardsAt = (f: ReturnType<typeof fixture>) => ({
    insert: f.db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, summary, human_intent)
      VALUES (?, ?, ?, ?, ?, ?, 'routine', 'b', ?, 'update')`),
    act: f.db.prepare(`INSERT INTO mission_control_actions (action_id, action_verb, qitem_id, actor_session, acted_at, audit_notes_json) VALUES (?, ?, ?, ?, ?, ?)`),
  });
  it("an old open card the person gave feedback on after `since`, cut behind 500 later cards, is reached by the next read once it's stale", () => {
    const f = fixture(new Date("2026-12-29T00:00:00.000Z")), { insert, act } = cardsAt(f), since = "2026-12-20T00:00:00.000Z";
    insert.run("q-fed", "2026-12-10T00:00:00.000Z", "2026-12-10T00:00:00.000Z", ASKER, PERSON, "pending", "Fewer like this one");
    act.run("a-fed", "feedback", "q-fed", PERSON, "2026-12-21T00:00:00.000Z", '{"signal":"less"}');
    for (let n = 0; n < 500; n++) {
      const at = new Date(Date.parse("2026-12-22T00:00:00.000Z") + n * 60_000).toISOString();
      insert.run(`q-c-${n}`, at, at, ASKER, PERSON, "done", `Closed ${n}`);
    }
    const first = personSignals(f.db, "maya", { since, now: f.now });
    if (!first.ok) throw new Error(first.error);
    expect(first.truncated).toBe(true);
    expect(first.cards.some((c) => c.title === "Fewer like this one")).toBe(false);   // it arrives when it went stale, 12-28
    let at = first.through, seen = new Set(first.cards.map((c) => c.title));
    for (let i = 0; i < 3 && !seen.has("Fewer like this one"); i++) {
      const next = personSignals(f.db, "maya", { since: at, now: f.now });
      if (!next.ok) throw new Error(next.error);
      expect(next.through >= at).toBe(true);
      for (const c of next.cards) seen.add(c.title);
      at = next.through;
    }
    expect(seen.has("Fewer like this one")).toBe(true);
  });
  it("open cards changed before `since` and put off (Later) before it aren't read again by the stale arm, and `through` never goes back", () => {
    const f = fixture(new Date("2026-12-25T00:00:00.000Z")), { insert, act } = cardsAt(f), since = "2026-12-20T00:00:00.000Z";
    for (let n = 0; n < 501; n++) {
      insert.run(`q-l-${n}`, "2026-12-17T00:00:00.000Z", "2026-12-17T00:00:00.000Z", ASKER, PERSON, "pending", `Later ${n}`);
      act.run(`a-l-${n}`, "later", `q-l-${n}`, PERSON, new Date(Date.parse("2026-12-19T00:00:00.000Z") + n * 1000).toISOString(), null);
    }
    const read = personSignals(f.db, "maya", { since, now: f.now });
    if (!read.ok) throw new Error(read.error);
    expect(read.through >= since).toBe(true);
    expect(read.cards).toEqual([]);   // touched 12-19, before since; stale only from 12-26, after now
  });

});
