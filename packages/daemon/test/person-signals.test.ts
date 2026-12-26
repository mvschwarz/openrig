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
});
