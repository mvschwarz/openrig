// A person's alert and open-ask listings read their rows as one batch: one select and one listing projection, however
// many rows they cover. Each row's read (getById) ran that projection on its one row, so a listing over thousands of open
// rows to a person paid the projection's reads once per row on every digest flush. Real SQLite (all migrations) and the
// real queue; the projection is counted.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { makeQueuePorts } from "../src/domain/gateway/slack/queue-access.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const person = {
  entityId: "person", class: "human" as const, displayName: "Person", address: "person@external",
  connectorBindings: [{ kind: "slack" as const, connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary" as const, handle: "UPERSON" }],
  prefs: { deliveryClass: "C", availability: "available" },
};
const registry = () => ({ ok: true as const, entities: [person] });
const channels = [{ entityId: "ops", address: "ops@external", channelId: "C-OPS", connectorRef: "primary" }];
const QUESTIONS = [{ id: "day", question: "Which day?", options: [{ id: "fri", label: "Friday" }, { id: "mon", label: "Monday" }] }];
const ALL = { minimumLevel: "NOTICE" } as const;

describe("a person's listings read their rows as one batch, however many rows they cover", () => {
  let db: Database.Database;
  let repo: QueueRepository;

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: registry as never });
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); db.close(); });

  const ports = () => makeQueuePorts(repo, { loadHumanRegistry: registry, sharedChannels: () => channels } as never);
  async function openNotices(n: number, from = 0): Promise<void> {
    for (let i = from; i < from + n; i++) {
      await repo.create({ sourceSession: "agent@r", destinationSession: "person@external", body: `note ${i}`,
        summary: `Notice ${i}`, evidenceRef: `/proof/${i}.md`, nudge: false });
    }
  }
  /** How many times the listing projection ran: its owner-notification read runs once per projection. */
  async function projectionsFor(read: () => Promise<unknown>): Promise<number> {
    const spy = vi.spyOn(repo.transitionLog, "ownerNotificationsForQitems");
    try { await read(); return spy.mock.calls.length; } finally { spy.mockRestore(); }
  }
  /** The same read through the ports' fallback for a queue without getByIds: one getById per row, as before the batch. */
  async function oneByOne<T>(read: () => Promise<T>): Promise<T> {
    Object.defineProperty(repo, "getByIds", { value: undefined, configurable: true, writable: true });
    try { return await read(); } finally { delete (repo as { getByIds?: unknown }).getByIds; }
  }
  /** Each shape a listing reads: notices, an ask parked on the person, a reply in a thread, a notice its sender closed
   *  before it was posted, a posted ask, and a row to a registered shared channel. */
  async function mixedRows(): Promise<Record<string, string>> {
    await openNotices(2);
    const ask = await repo.create({ sourceSession: "author@rig", destinationSession: "person@external", summary: "Release day",
      body: "Pick the release day.", humanIntent: "decision", humanQuestions: QUESTIONS, evidenceRef: "/proof/ask.md", nudge: false });
    repo.update({ qitemId: ask.qitemId, actorSession: "author@rig", state: "blocked", blockedOn: "person@external", transitionNote: "Need the pick." });
    const reply = await repo.create({ sourceSession: "agent@r", destinationSession: "person@external", body: "Following up.", summary: "Reply", evidenceRef: "/proof/reply.md", nudge: false });
    db.prepare("UPDATE queue_items SET reply_to = ? WHERE qitem_id = ?").run(ask.qitemId, reply.qitemId);
    const closed = await repo.create({ sourceSession: "worker@rig", destinationSession: "person@external", summary: "Answer: Friday",
      body: "Friday works.", humanIntent: "update", evidenceRef: "/proof/closed.md", nudge: false });
    repo.update({ qitemId: closed.qitemId, actorSession: "worker@rig", state: "done", closureReason: "no-follow-on", resolution: "Told them.", transitionNote: "Answered." });
    const posted = await repo.create({ sourceSession: "author@rig", destinationSession: "person@external", summary: "Posted ask",
      body: "Already on Slack.", humanIntent: "decision", humanQuestions: QUESTIONS, evidenceRef: "/proof/posted.md", nudge: false });
    const postedTransition = repo.transitionLog.listForQitem(posted.qitemId).find((t) => t.ownerNotificationKind)!;
    db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, 'pending', 'daemon@system', ?)")
      .run(posted.qitemId, new Date().toISOString(), `slack-owner-notification-posted notification_key=${posted.qitemId}:${postedTransition.transitionId} level=ALERT kind=${postedTransition.ownerNotificationKind} message_ts=T1 thread_ts=T1`);
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body)
      VALUES ('qitem-shared', ?, ?, 'agent@r', 'ops@external', 'pending', 'For the channel.')`).run(now, now);
    db.prepare(`INSERT INTO queue_transitions (qitem_id, ts, state, actor_session, owner_notification_kind, owner_notification_level)
      VALUES ('qitem-shared', ?, 'pending', 'agent@r', 'human-required', 'ALERT')`).run(now);
    return { ask: ask.qitemId, reply: reply.qitemId, closed: closed.qitemId, posted: posted.qitemId, shared: "qitem-shared" };
  }

  it("listing alerts and open asks runs the row projection as often for 12 open rows as for 3", async () => {
    await openNotices(3);
    expect(await ports().listHumanAlerts(ALL)).toHaveLength(3);
    const alertsAt3 = await projectionsFor(() => ports().listHumanAlerts(ALL));
    const asksAt3 = await projectionsFor(() => ports().listOpenAsks(ALL));
    expect(alertsAt3).toBeGreaterThan(0);
    expect(asksAt3).toBeGreaterThan(0);
    await openNotices(9, 3);
    expect(await ports().listHumanAlerts(ALL)).toHaveLength(12);
    expect(await projectionsFor(() => ports().listHumanAlerts(ALL))).toBe(alertsAt3);
    expect(await projectionsFor(() => ports().listOpenAsks(ALL))).toBe(asksAt3);
  });

  it("each row from getByIds is what getById returns for it, with and without the waiting view; an unknown id is left out", async () => {
    const shapes = await mixedRows();
    const ids = (db.prepare("SELECT qitem_id FROM queue_items").all() as Array<{ qitem_id: string }>).map((r) => r.qitem_id);
    expect(ids).toEqual(expect.arrayContaining(Object.values(shapes)));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now());
    for (const waiting of [false, true]) {
      const batch = repo.getByIds([...ids, "qitem-unknown", ids[0]!], { waiting });
      expect(batch.has("qitem-unknown")).toBe(false);
      expect([...batch.keys()].sort()).toEqual([...ids].sort());
      for (const id of ids) expect(batch.get(id)).toEqual(repo.getById(id, { waiting }));
    }
    expect(repo.getByIds([]).size).toBe(0);
    expect(repo.getByIds([shapes.reply]).get(shapes.reply)).toHaveProperty("replyToFallback");
  });

  it("the alert and open-ask listings are exactly what reading each row one by one gives, for every shape a listing reads", async () => {
    const shapes = await mixedRows();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now());
    const alerts = await ports().listHumanAlerts(ALL);
    const asks = await ports().listOpenAsks(ALL);
    expect(alerts).toEqual(await oneByOne(() => ports().listHumanAlerts(ALL)));
    expect(asks).toEqual(await oneByOne(() => ports().listOpenAsks(ALL)));
    // The fixture reaches each shape it names, in the listing a person's alerts come from.
    const alert = (id: string) => alerts.find((a) => a.qitemId === id);
    expect(alert(shapes.ask)?.ownerNotificationKind).toBe("human-required");
    expect(alert(shapes.reply)).toBeDefined();
    expect(alert(shapes.closed)?.closedNotice).toBeDefined();
    expect(alert(shapes.shared)?.sharedChannel).toBe(true);
    expect(alert(shapes.posted)).toBeUndefined();
    expect(asks.find((a) => a.item.qitemId === shapes.posted)?.posted).toBe(true);
  });
});
