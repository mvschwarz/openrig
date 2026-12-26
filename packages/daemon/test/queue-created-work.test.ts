// Live: queue.created carries the request's mission and slice from its tags, so the board places it without a read per event.
import { describe, it, expect } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { QueueRepository, workOfTags, gatesOfTags, missionsOfTags } from "../src/domain/queue-repository.js";
import { EventBus } from "../src/domain/event-bus.js";

describe("queue.created's humanIntent", () => {
  // A live reader (Studio's Live) tells an update for a person to read from a decision to make, without a read per event.
  it("carries what a request to a person is for (decision or update), and null when it says nothing", () => {
    const db = createFullTestDb(), bus = new EventBus(db), repo = new QueueRepository(db, bus);
    const update = repo.createWithinTransaction({ sourceSession: "lead@ops", destinationSession: "rosa@external", body: "The menu page is live", humanIntent: "update" } as never);
    const decision = repo.createWithinTransaction({ sourceSession: "lead@ops", destinationSession: "rosa@external", body: "Which logo?", humanIntent: "decision" } as never);
    const plain = repo.createWithinTransaction({ sourceSession: "lead@ops", destinationSession: "maker@ops", body: "b" });
    expect(update.persistedEvent).toMatchObject({ type: "queue.created", humanIntent: "update" });
    expect(decision.persistedEvent).toMatchObject({ type: "queue.created", humanIntent: "decision" });
    expect(plain.persistedEvent).toMatchObject({ type: "queue.created", humanIntent: null });   // always present
    db.close();
  });
});

describe("queue.created's mission and slice", () => {
  it("the newest place tag wins (tags are add-only): a re-file from A to B reads filed in B, from A", () => {
    expect(workOfTags(JSON.stringify(["mission:A", "slice:1", "mission:B"]))).toEqual({ project: null, mission: "B", slice: "1" });
    const db = createFullTestDb(), bus = new EventBus(db), repo = new QueueRepository(db, bus), updates: Record<string, unknown>[] = [];
    bus.subscribe((e) => { if (e.type === "queue.updated") updates.push(e as never); });
    const row = repo.createWithinTransaction({ sourceSession: "lead@ops", destinationSession: "maker@ops", body: "b", tags: ["mission:A"] });
    repo.addTags({ qitemId: row.qitemId, tags: ["mission:B"], actorSession: "lead@ops" } as never);
    expect(updates.at(-1)).toMatchObject({ mission: "B", filedFrom: { mission: "A" } });
    db.close();
  });

  it("come from the tags, and are null when untagged", () => {
    expect(workOfTags(JSON.stringify(["project:p", "mission:launch", "slice:01-board"]))).toEqual({ project: "p", mission: "launch", slice: "01-board" });
    expect(workOfTags(JSON.stringify(["mission:"]))).toEqual({ project: null, mission: null, slice: null });
    expect(workOfTags(JSON.stringify(["service:press"]))).toEqual({ project: null, mission: null, slice: null }, "a service is a mission, never a tag");
    expect(workOfTags(null)).toEqual({ project: null, mission: null, slice: null });
    expect(workOfTags("not json")).toEqual({ project: null, mission: null, slice: null });
    const db = createFullTestDb(), bus = new EventBus(db), repo = new QueueRepository(db, bus), seen: unknown[] = [];
    bus.subscribe((e) => { if (e.type === "queue.created") seen.push(e); });
    const tagged = repo.createWithinTransaction({ sourceSession: "lead@ops", destinationSession: "maker@ops", body: "b", tags: ["project:p1", "mission:m1", "slice:s1"] });
    const plain = repo.createWithinTransaction({ sourceSession: "lead@ops", destinationSession: "maker@ops", body: "b" });
    expect(tagged.persistedEvent).toMatchObject({ type: "queue.created", project: "p1", mission: "m1", slice: "s1" });
    expect(plain.persistedEvent).toMatchObject({ project: null, mission: null, slice: null });   // always present: an event without them is from an older daemon
    // Filed later (rig queue tag --add): the queue.updated carries its mission and slice after the add, its state unchanged.
    const updates: Record<string, unknown>[] = [];
    bus.subscribe((e) => { if (e.type === "queue.updated") updates.push(e as never); });
    repo.addTags({ qitemId: plain.qitemId, tags: ["mission:m2", "slice:s2"], actorSession: "lead@ops" } as never);
    expect(updates.at(-1)).toMatchObject({ type: "queue.updated", fromState: "pending", toState: "pending", mission: "m2", slice: "s2", filedFrom: { project: null, mission: null, slice: null }, actorSession: "lead@ops" });
    repo.addTags({ qitemId: plain.qitemId, tags: ["note:x"], actorSession: "lead@ops" } as never);
    expect(updates.length).toBe(2);
    expect("mission" in updates.at(-1)!).toBe(false);   // a tag that files nothing is no filing: Live draws nothing for it
    repo.addTags({ qitemId: plain.qitemId, tags: ["project:p2"], actorSession: "lead@ops" } as never);
    expect(updates.at(-1)).toMatchObject({ project: "p2", mission: "m2", slice: "s2", filedFrom: { mission: "m2", slice: "s2" } });
    db.close();
  });

  it("carries every mission the row is in (a service's row has both homes; always present), on creation and on each filing", () => {
    expect(missionsOfTags(JSON.stringify(["mission:build", "slice:s1", "mission:support", "mission:build"]))).toEqual({ missions: ["build", "support"] });
    expect(missionsOfTags(JSON.stringify(["mission:", "slice:s"]))).toEqual({ missions: [] });
    expect(missionsOfTags(null)).toEqual({ missions: [] });
    const db = createFullTestDb(), bus = new EventBus(db), repo = new QueueRepository(db, bus);
    const row = repo.createWithinTransaction({ sourceSession: "lead@ops", destinationSession: "maker@ops", body: "b", tags: ["project:p", "mission:build", "slice:s1"] });
    expect(row.persistedEvent).toMatchObject({ type: "queue.created", mission: "build", missions: ["build"] });
    const bare = repo.createWithinTransaction({ sourceSession: "lead@ops", destinationSession: "maker@ops", body: "b" });
    expect(bare.persistedEvent).toMatchObject({ missions: [] });
    // The service's receiver adds the service's tag: the row is in both now (the single field keeps the newest, for one-home readers).
    const updates: Record<string, unknown>[] = [];
    bus.subscribe((e) => { if (e.type === "queue.updated") updates.push(e as never); });
    repo.addTags({ qitemId: row.qitemId, tags: ["mission:support"], actorSession: "support-lead@ops" } as never);
    expect(updates.at(-1)).toMatchObject({ mission: "support", missions: ["build", "support"], slice: "s1", filedFrom: { mission: "build" } });
    db.close();
  });

  it("carries the gates it was asked with (always present), and a gate added later, so a log reader can date a review or QA step", () => {
    expect(gatesOfTags(JSON.stringify(["gate:review", "mission:m", "gate:qa", "gate:review"]))).toEqual({ gates: ["review", "qa"] });
    expect(gatesOfTags(JSON.stringify(["gate:", "mission:m"]))).toEqual({ gates: [] });
    expect(gatesOfTags(null)).toEqual({ gates: [] });
    expect(gatesOfTags("not json")).toEqual({ gates: [] });
    const db = createFullTestDb(), bus = new EventBus(db), repo = new QueueRepository(db, bus);
    const gated = repo.createWithinTransaction({ sourceSession: "lead@ops", destinationSession: "reviewer@ops", body: "b", tags: ["mission:m1", "gate:review"] });
    const plain = repo.createWithinTransaction({ sourceSession: "lead@ops", destinationSession: "maker@ops", body: "b", tags: ["mission:m1"] });
    expect(gated.persistedEvent).toMatchObject({ type: "queue.created", mission: "m1", gates: ["review"] });
    expect(plain.persistedEvent).toMatchObject({ gates: [] });   // always present: an event without it is from an older daemon (unknown)
    // A gate added later goes on the tag-add's queue.updated (the row's gates after the add), so a log reader dates it from there.
    const updates: Record<string, unknown>[] = [];
    bus.subscribe((e) => { if (e.type === "queue.updated") updates.push(e as never); });
    repo.addTags({ qitemId: plain.qitemId, tags: ["gate:qa"], actorSession: "lead@ops" } as never);
    expect(updates.at(-1)).toMatchObject({ type: "queue.updated", fromState: "pending", toState: "pending", gates: ["qa"] });
    expect("mission" in updates.at(-1)!).toBe(false);   // a gate alone files nothing
    repo.addTags({ qitemId: plain.qitemId, tags: ["note:y"], actorSession: "lead@ops" } as never);
    expect("gates" in updates.at(-1)!).toBe(false);   // no gate added: no gates on that event
    db.close();
  });
});
