// `POST /api/queue/:id/tags` with `remove`: an agent corrects where a row is filed on that same row. Only project:, mission:
// and slice: tags can be removed, together with the tags added, in one write and one history line; everything else about
// the row stays. A removed tag the row no longer has means the caller read an older filing: nothing is written, unless the
// whole correction is already in place (its retry).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { queueRoutes } from "../src/routes/queue.js";
import { trackJsonBodyParseErrors } from "../src/middleware/json-body-error.js";

describe("correcting where a queue row is filed", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let app: Hono;

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();   // every shipped migration, the filing version's column (241) included
    const bus = new EventBus(db);
    repo = new QueueRepository(db, bus);
    app = new Hono();
    app.use("*", trackJsonBodyParseErrors);
    app.use("*", async (c, next) => { c.set("eventBus" as never, bus); c.set("queueRepo" as never, repo); await next(); });
    app.route("/api/queue", queueRoutes());
  });
  afterEach(() => db.close());

  const row = (tags: string[]) => repo.create({ sourceSession: "desk@rig", destinationSession: "builder@rig", body: "Work", tags, nudge: false });
  const change = (qitemId: string, body: Record<string, unknown>, session = "builder@rig") => app.request(`/api/queue/${qitemId}/tags`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": session }, body: JSON.stringify(body),
  });
  const history = (qitemId: string) => repo.transitionLog.listForQitem(qitemId);
  const tagsOf = (qitemId: string) => repo.getById(qitemId)!.tags;
  const updates = (qitemId: string) => (db.prepare("SELECT payload FROM events WHERE type = 'queue.updated'").all() as Array<{ payload: string }>)
    .map((r) => JSON.parse(r.payload)).filter((p) => p.qitemId === qitemId);

  it("answers a waiting read with the filing version of the tags it read, though a correction lands before that read resumes", async () => {
    const item = await row(["mission:old"]);
    repo.claim({ qitemId: item.qitemId, destinationSession: "builder@rig" });
    const before = (await (await app.request(`/api/queue/${item.qitemId}`)).json() as Record<string, any>).filingTransitionId;
    const waiting = app.request(`/api/queue/${item.qitemId}?waitSeconds=5`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // One synchronous step: the close answers the waiting read, and a correction lands before that read resumes.
    repo.update({ qitemId: item.qitemId, actorSession: "builder@rig", state: "done", closureReason: "no-follow-on" });
    repo.addTags({ qitemId: item.qitemId, actorSession: "desk@rig", tags: ["mission:new"], remove: ["mission:old"] });
    const read = await (await waiting).json() as Record<string, any>;
    expect(read.state).toBe("done");
    expect(read.tags).toContain("mission:old");
    expect(read.filingTransitionId, "the version of the tags this read holds").toBe(before);
    const now = await (await app.request(`/api/queue/${item.qitemId}`)).json() as Record<string, any>;
    expect(now.tags).toContain("mission:new");
    expect(typeof now.filingTransitionId).toBe("number");
    expect(now.filingTransitionId).not.toBe(before);
  });

  it("moves a row from one mission to another on the same row, in one write, keeping its other tags, state and claim", async () => {
    const item = await row(["project:p", "mission:release", "slice:notes", "pr-42"]);
    repo.claim({ qitemId: item.qitemId, destinationSession: "builder@rig" });
    const before = history(item.qitemId).length;
    const res = await change(item.qitemId, { remove: ["mission:release", "slice:notes"], add: ["mission:film"] });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ qitemId: item.qitemId, state: "in-progress", removed: ["mission:release", "slice:notes"], added: ["mission:film"], changed: true });
    expect(tagsOf(item.qitemId)).toEqual(["project:p", "pr-42", "mission:film"]);
    const after = history(item.qitemId);
    expect(after).toHaveLength(before + 1);
    expect(after.at(-1)).toMatchObject({ state: "in-progress", actorSession: "builder@rig",
      transitionNote: 'tags changed: removed ["mission:release","slice:notes"]; added ["mission:film"]' });
    expect(repo.getById(item.qitemId)).toMatchObject({ state: "in-progress", destinationSession: "builder@rig" });
    expect(updates(item.qitemId).at(-1)).toMatchObject({ tagsRemoved: ["mission:release", "slice:notes"], tagsAdded: ["mission:film"],
      mission: "film", missions: ["film"], filedFrom: { project: "p", mission: "release", slice: "notes" } });
  });

  it("A to B to A really restores A, and records both corrections", async () => {
    const item = await row(["mission:a"]);
    expect((await change(item.qitemId, { remove: ["mission:a"], add: ["mission:b"] })).status).toBe(200);
    expect(tagsOf(item.qitemId)).toEqual(["mission:b"]);
    expect((await change(item.qitemId, { remove: ["mission:b"], add: ["mission:a"] })).status).toBe(200);
    expect(tagsOf(item.qitemId)).toEqual(["mission:a"]);
    expect(history(item.qitemId).filter((t) => t.transitionNote?.startsWith("tags changed:")).map((t) => t.transitionNote)).toEqual([
      'tags changed: removed ["mission:a"]; added ["mission:b"]', 'tags changed: removed ["mission:b"]; added ["mission:a"]']);
  });

  it("removes a wrong service home and keeps the mission and slice it was filed under beside it", async () => {
    const item = await row(["project:p", "mission:launch", "mission:ops", "slice:checkout"]);
    expect((await change(item.qitemId, { remove: ["mission:ops"] })).status).toBe(200);
    expect(tagsOf(item.qitemId)).toEqual(["project:p", "mission:launch", "slice:checkout"]);
  });

  it("never overwrites a newer correction: a stale one writes nothing and says what the row has now", async () => {
    const item = await row(["mission:a"]);
    expect((await change(item.qitemId, { remove: ["mission:a"], add: ["mission:c"] }, "lead@rig")).status).toBe(200);   // the newer one
    const before = history(item.qitemId).length;
    const stale = await change(item.qitemId, { remove: ["mission:a"], add: ["mission:b"] });   // read when it still had mission:a
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: "tags_changed", tags: ["mission:c"], missing: ["mission:a"] });
    expect(tagsOf(item.qitemId)).toEqual(["mission:c"]);
    expect(history(item.qitemId)).toHaveLength(before);
  });

  const read = async (qitemId: string) =>
    (await (await app.request(`/api/queue/${qitemId}`, { headers: { "X-OpenRig-Session": "builder@rig" } })).json()) as Record<string, any>;

  it("a correction based on an earlier view never overwrites a newer one, even one back to the same tags (A to B to A)", async () => {
    const item = await row(["project:p", "mission:a"]);
    const view = (await read(item.qitemId)).filingTransitionId;                       // the earlier view: never corrected yet
    expect(view).toBeNull();
    expect((await change(item.qitemId, { remove: ["mission:a"], add: ["mission:b"] }, "lead@rig")).status).toBe(200);
    expect((await change(item.qitemId, { remove: ["mission:b"], add: ["mission:a"] }, "lead@rig")).status).toBe(200);
    const before = history(item.qitemId).length, events = updates(item.qitemId).length;
    const stale = await change(item.qitemId, { remove: ["mission:a"], add: ["mission:c"], expectFilingTransitionId: view });
    expect(stale.status).toBe(409);
    const now = await read(item.qitemId);
    expect(typeof now.filingTransitionId).toBe("number");
    expect(await stale.json()).toMatchObject({ error: "tags_changed", tags: ["project:p", "mission:a"], filingTransitionId: now.filingTransitionId });
    expect(tagsOf(item.qitemId)).toEqual(["project:p", "mission:a"]);
    expect(history(item.qitemId)).toHaveLength(before);
    expect(updates(item.qitemId)).toHaveLength(events);
  });

  it("the filing's version moves only with a filing change: a note, a claim or another tag leaves it, so a fresh correction goes through", async () => {
    const item = await row(["mission:a"]);
    expect((await change(item.qitemId, { remove: ["mission:a"], add: ["mission:b"] })).status).toBe(200);
    const view = (await read(item.qitemId)).filingTransitionId;
    expect(typeof view).toBe("number");
    repo.claim({ qitemId: item.qitemId, destinationSession: "builder@rig" });
    repo.update({ qitemId: item.qitemId, actorSession: "builder@rig", transitionNote: "working on it" });
    // A note can say anything, a tag change's own record included: it changes no tag, so the version stays.
    repo.update({ qitemId: item.qitemId, actorSession: "builder@rig", transitionNote: 'tags changed: removed ["mission:b"]; added ["mission:z"]' });
    repo.update({ qitemId: item.qitemId, actorSession: "builder@rig", transitionNote: 'tags added: ["mission:q"]' });
    expect((await change(item.qitemId, { add: ["review"] })).status).toBe(200);
    expect((await read(item.qitemId)).filingTransitionId).toBe(view);
    const fresh = await change(item.qitemId, { remove: ["mission:b"], add: ["mission:c"], expectFilingTransitionId: view });
    expect(fresh.status).toBe(200);
    const body = await fresh.json();
    expect(body.filingTransitionId).toBe((await read(item.qitemId)).filingTransitionId);
    expect(body.filingTransitionId).not.toBe(view);
    expect(tagsOf(item.qitemId)).toEqual(["review", "mission:c"]);
  });

  it("an addition from an earlier view isn't a correction: it lands after a newer filing change, and still moves the version", async () => {
    const item = await row(["mission:a"]);
    const view = (await read(item.qitemId)).filingTransitionId;
    expect((await change(item.qitemId, { remove: ["mission:a"], add: ["mission:b"] }, "lead@rig")).status).toBe(200);
    const moved = (await read(item.qitemId)).filingTransitionId;
    const late = await change(item.qitemId, { add: ["slice:notes"], expectFilingTransitionId: view });
    expect(late.status).toBe(200);
    expect(tagsOf(item.qitemId)).toEqual(["mission:b", "slice:notes"]);
    const after = (await read(item.qitemId)).filingTransitionId;
    expect(typeof after).toBe("number");
    expect(after).not.toBe(moved);
    expect((await late.json()).filingTransitionId).toBe(after);
  });

  it("a retry of a correction that landed, sent with the same earlier view, is answered as already in place, not as a conflict", async () => {
    const item = await row(["mission:a"]);
    expect((await change(item.qitemId, { remove: ["mission:a"], add: ["mission:c"], expectFilingTransitionId: null })).status).toBe(200);
    const before = history(item.qitemId).length;
    const again = await change(item.qitemId, { remove: ["mission:a"], add: ["mission:c"], expectFilingTransitionId: null });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ changed: false, added: [], removed: [] });
    expect(history(item.qitemId)).toHaveLength(before);
  });

  it("an expectation that isn't a transition id or null is refused, and nothing is written", async () => {
    const item = await row(["mission:a"]);
    for (const bad of ["12", 0, -1, 1.5]) {
      const res = await change(item.qitemId, { remove: ["mission:a"], add: ["mission:b"], expectFilingTransitionId: bad });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("invalid_expectation");
    }
    expect(tagsOf(item.qitemId)).toEqual(["mission:a"]);
  });

  it("answers a retry of a correction already in place without writing it twice", async () => {
    const item = await row(["mission:a"]);
    expect((await change(item.qitemId, { remove: ["mission:a"], add: ["mission:b"] })).status).toBe(200);
    const before = history(item.qitemId).length, events = updates(item.qitemId).length;
    const again = await change(item.qitemId, { remove: ["mission:a"], add: ["mission:b"] });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ removed: [], added: [], changed: false });
    expect(history(item.qitemId)).toHaveLength(before);
    expect(updates(item.qitemId)).toHaveLength(events);
  });

  it("corrects a closed row and leaves it closed", async () => {
    const item = await row(["mission:a"]);
    repo.claim({ qitemId: item.qitemId, destinationSession: "builder@rig" });
    repo.update({ qitemId: item.qitemId, actorSession: "builder@rig", state: "done", closureReason: "no-follow-on", transitionNote: "done" });
    expect((await change(item.qitemId, { remove: ["mission:a"], add: ["mission:b"] })).status).toBe(200);
    expect(repo.getById(item.qitemId)).toMatchObject({ state: "done", tags: ["mission:b"] });
  });

  it("removes only filing tags, refuses a tag named both ways and an empty change, and writes nothing then", async () => {
    const item = await row(["mission:a", "gate:review", "cross-host"]);
    const before = history(item.qitemId).length;
    for (const [body, error] of [
      [{ remove: ["gate:review"] }, "tag_not_removable"],
      [{ remove: ["cross-host"], add: ["mission:b"] }, "tag_not_removable"],
      [{ remove: ["mission:a"], add: ["mission:a"] }, "tag_add_and_remove"],
      [{ remove: [] }, "tags_required"],
      [{ remove: ["  "] }, "tags_required"],
    ] as const) {
      const res = await change(item.qitemId, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await res.json()).error).toBe(error);
    }
    expect(tagsOf(item.qitemId)).toEqual(["mission:a", "gate:review", "cross-host"]);
    expect(history(item.qitemId)).toHaveLength(before);
  });

  it("keeps add-only as it was: no removed or changed fields, and the same history line", async () => {
    const item = await row(["mission:a"]);
    const res = await change(item.qitemId, { add: ["ref:X-1"] });
    const body = await res.json();
    expect(body.added).toEqual(["ref:X-1"]); expect(body.removed).toBeUndefined(); expect(body.changed).toBeUndefined();
    expect(history(item.qitemId).at(-1)?.transitionNote).toBe('tags added: ["ref:X-1"]');
    expect(updates(item.qitemId).at(-1)?.tagsRemoved).toBeUndefined();
  });
});
