// #3927 with the blocked create. A late answer's delivery create and its follow-up close are delivered after commit through
// the create's notify envelope, and the create response reads its late-answer status from the park snapshot it returns.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { queueRoutes } from "../src/routes/queue.js";

const QID = "qitem-late-answer-park";
const LEAD = "lead@team";
const CALLER = "caller@team";
const RECIPIENT = "fixture-person@external";
const ANSWER = "The selected lead answered.";

describe("a blocked create of an opted-in question", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: QueueRepository;

  beforeEach(() => {
    db = createDb(":memory:");
    migrate(db, ALL_MIGRATIONS);
    bus = new EventBus(db);
    repo = new QueueRepository(db, bus, {
      validateRig: () => true,
      loadHumanRegistry: () => ({ ok: true, entities: [{ entityId: "fixture-person", class: "human", address: RECIPIENT,
        displayName: "Fixture Person", connectorBindings: [{ kind: "slack", connectorRef: "fixture", secretsRef: "fixture",
          role: "primary", handle: "U123456" }], prefs: { deliveryClass: "A" } }] }),
    } as ConstructorParameters<typeof QueueRepository>[2]);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  function closeQuestion(): void {
    repo.update({ qitemId: QID, actorSession: LEAD, identityProvenance: "transport:v1", state: "done",
      closureReason: "no-follow-on", resolution: ANSWER });
  }

  // An opted-in question whose wait stopped, answered by the lead: the delivery create is the late answer's update.
  async function answeredQuestion() {
    const question = await repo.create({ qitemId: QID, sourceSession: CALLER, destinationSession: LEAD, body: "Question",
      identityProvenance: "principal:v1", identityPrincipal: "fixture", lateAnswerRecipient: RECIPIENT, nudge: false });
    const { deliveryId, followUpId } = repo.stopLateAnswerWait(question.qitemId, CALLER, "fixture", RECIPIENT);
    closeQuestion();
    expect(repo.getById(followUpId)!.state).toBe("pending");
    return { deliveryId, followUpId, input: { qitemId: deliveryId, sourceSession: LEAD, destinationSession: RECIPIENT, body: ANSWER,
      humanIntent: "update" as const, identityProvenance: "transport:v1" as const, nudge: false } };
  }

  it.each([false, true])("delivers the delivery create and its follow-up close after commit, in order, with errors isolated (blocked: %s)", async (blocked) => {
    const { deliveryId, followUpId, input } = await answeredQuestion();
    const start = bus.maxSeq();
    const seen: Array<{ seq: number; inTransaction: boolean; qitemId: string | undefined; followUp: string | undefined }> = [];
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    bus.subscribe(() => { throw new Error("fixture subscriber"); });
    bus.subscribe((event) => seen.push({ seq: event.seq, inTransaction: db.inTransaction, qitemId: (event as { qitemId?: string }).qitemId,
      followUp: repo.getById(followUpId)?.state }));
    const request = { ...input, ...(blocked ? { blockedOn: "external:release", wakeAfterSeconds: 90 } : {}) };

    expect((await repo.create(request)).state).toBe(blocked ? "blocked" : "pending");
    // The create, then (blocked) its park, then the follow-up close: each once, outside the transaction, after the commit.
    expect(seen.map((s) => s.qitemId)).toEqual(blocked ? [deliveryId, deliveryId, followUpId] : [deliveryId, followUpId]);
    expect(seen.every((s) => !s.inTransaction && s.followUp === "done")).toBe(true);
    expect(seen.map((s) => s.seq)).toEqual(bus.replayAll(start).map((event) => event.seq));
    // A throwing subscriber is logged for each event and doesn't stop the other one.
    expect(logged).toHaveBeenCalledTimes(seen.length);
    // A same-ID retry adds no event.
    const end = bus.maxSeq();
    await repo.create(request);
    expect(bus.maxSeq()).toBe(end);
  });

  it("rolls the blocked delivery create, the queued flag and every event back when the follow-up close fails", async () => {
    const { deliveryId, followUpId, input } = await answeredQuestion();
    const start = bus.maxSeq();
    const seen: number[] = [];
    bus.subscribe((event) => seen.push(event.seq));
    db.exec("CREATE TEMP TRIGGER reject_follow BEFORE UPDATE OF state ON queue_items WHEN NEW.qitem_id LIKE '%-follow-up' "
      + "BEGIN SELECT RAISE(ABORT, 'injected follow-up failure'); END");

    await expect(repo.create({ ...input, blockedOn: "external:gate", wakeAfterSeconds: 90 })).rejects.toThrow("injected follow-up failure");
    expect(repo.getById(deliveryId)).toBeNull();
    expect(repo.getById(followUpId)!.state).toBe("pending");
    expect((db.prepare("SELECT queued FROM queue_late_answers WHERE question_id = ?").get(QID) as { queued: number }).queued).toBe(0);
    expect(bus.maxSeq()).toBe(start);
    expect(seen).toEqual([]);

    db.exec("DROP TRIGGER reject_follow");
    await repo.create(input);
    expect(repo.getById(followUpId)!.state).toBe("done");
  });

  it("delivers an event a subscriber stores while handling the delivery create after the follow-up, in stored order", async () => {
    // main notified the create and the follow-up separately, so it delivered create, subscriber event, follow-up.
    // The create's notify envelope delivers committed rows in sequence: create, follow-up, then the subscriber's event.
    const { deliveryId, followUpId, input } = await answeredQuestion();
    const seen: Array<string | undefined> = [];
    bus.subscribe((event) => {
      if (event.type === "queue.created" && (event as { qitemId?: string }).qitemId === deliveryId) {
        bus.emit({ type: "view.changed", viewName: "child", cause: "fixture" });
      }
    });
    bus.subscribe((event) => seen.push((event as { qitemId?: string }).qitemId ?? (event as { viewName?: string }).viewName));

    await repo.create(input);
    expect(seen).toEqual([deliveryId, followUpId, "child"]);
  });

  it("reports the late-answer status of the park snapshot it returns when the question closes before the snapshot", async () => {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("db" as never, db as never);
      c.set("queueRepo" as never, repo as never);
      await next();
    });
    app.route("/api/queue", queueRoutes());
    // The lead closes the question with its answer after the create commits and before the route reads the park snapshot.
    bus.subscribe((event) => {
      if (event.type !== "queue.created" || event.qitemId !== QID) return;
      queueMicrotask(() => repo.update({ qitemId: QID, actorSession: LEAD, identityProvenance: "transport:v1", state: "done",
        closureReason: "no-follow-on", resolution: ANSWER }));
    });

    const response = await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": CALLER,
        "X-OpenRig-Principal": JSON.stringify({ source: "file", id: "fixture" }) },
      body: JSON.stringify({ qitemId: QID, destinationSession: LEAD, body: "Question", nudge: false,
        lateAnswerRecipient: RECIPIENT, blockedOn: "external:gate", wakeAfterSeconds: 90 }),
    }, { incoming: { socket: { remoteAddress: "127.0.0.1" } } });

    const receipt = await response.json() as { state: string; resolution: string; lateAnswer: { hasAnswer: boolean } };
    expect(response.status, JSON.stringify(receipt)).toBe(201);
    expect(receipt).toMatchObject({ state: "done", resolution: ANSWER, parkWarning: { code: "qitem_park_not_confirmed" } });
    const stored = repo.lateAnswerStatus(repo.getById(QID)!);
    expect(stored.hasAnswer).toBe(true);
    expect(receipt.lateAnswer.hasAnswer).toBe(stored.hasAnswer);
  });
});
