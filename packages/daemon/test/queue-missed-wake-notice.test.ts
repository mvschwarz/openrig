// A seat that starts running again (relaunched after it exited, say) with open rows whose wake failed while it couldn't take
// one gets one ordinary notice listing them, with the wake a created row gets. A row's own wake can't be staged twice (its
// intent id is the row's), and nothing else woke the seat for them: in a three-network run, a relaunched lead's two pending
// rows waited until a person nudged it.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { MISSED_WAKE_NOTICE_TAG, QueueRepository } from "../src/domain/queue-repository.js";

let db: Database.Database;
let queue: QueueRepository;
const SEAT = "team-lead@teama";
beforeEach(() => {
  db = cloneAllMigrationsTestDb();
  db.prepare("INSERT INTO rigs (id, name) VALUES ('r-1', 'teama')").run();
  queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [], warnings: [] }) });
  queue.attachOutbox(new OutboxHandler(db));
});
afterEach(() => db.close());

async function row(summary: string, wake: string | null, state: "pending" | "in-progress" | "done" = "pending") {
  const { qitemId } = await queue.create({ sourceSession: "peer@teamb", destinationSession: SEAT, body: summary, summary, nudge: false });
  db.prepare("UPDATE queue_items SET last_nudge_result = ?, state = ? WHERE qitem_id = ?").run(wake, state, qitemId);
  return qitemId;
}
const notices = () => db.prepare("SELECT qitem_id, source_session, destination_session, body, tags, state FROM queue_items WHERE tags LIKE ?")
  .all(`%"${MISSED_WAKE_NOTICE_TAG}"%`) as Array<{ qitem_id: string; source_session: string; destination_session: string; body: string; tags: string; state: string }>;

it("lists the open rows whose wake failed, in one notice with its own wake; a row that was woken, or is closed, isn't listed", async () => {
  const missed1 = await row("Answer the release question", "failed:Refused: The bound foreground is an idle shell with no receiving child. No text was sent.");
  const missed2 = await row("Review the draft", "failed:Session 'team-lead@teama' not found", "in-progress");
  const woken = await row("Already seen", "delivered");
  const closed = await row("Done already", "failed:Session gone", "done");
  const id = queue.noticeMissedWakes(SEAT);
  expect(id).toBeTruthy();
  const [notice, ...more] = notices();
  expect(more).toHaveLength(0);
  expect(notice).toMatchObject({ qitem_id: id, destination_session: SEAT, state: "pending" });
  expect(notice!.body).toContain(`- ${missed1} (pending): Answer the release question: rig queue show ${missed1}`);
  expect(notice!.body).toContain(`- ${missed2} (in-progress): Review the draft`);
  expect(notice!.body).not.toContain(woken);
  expect(notice!.body).not.toContain(closed);
  const wake = db.prepare("SELECT destination_session, tags FROM outbox_entries WHERE outbox_id = ?").get(`wake-intent-${id}`) as { destination_session: string; tags: string } | undefined;
  expect(wake?.destination_session).toBe(SEAT);
  expect(JSON.parse(wake!.tags)).toContain("queue:wake-trigger:openrig");
});

it("a seat with no missed wake gets no notice; a row is listed once, and a notice is never listed", async () => {
  await row("Seen", "delivered");
  expect(queue.noticeMissedWakes(SEAT)).toBeNull();
  const missed = await row("Answer", "failed:Session gone");
  const first = queue.noticeMissedWakes(SEAT)!;
  db.prepare("UPDATE queue_items SET last_nudge_result = 'failed:Session gone' WHERE qitem_id = ?").run(first);
  // A repeated running status (or a later start) lists nothing again: the first notice recorded the row it covered.
  expect(queue.noticeMissedWakes(SEAT)).toBeNull();
  // Closing that notice doesn't make the row new either.
  db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id = ?").run(first);
  expect(queue.noticeMissedWakes(SEAT)).toBeNull();
  // A row whose wake fails later is listed, alone.
  const later = await row("Review", "failed:Session gone");
  const second = queue.noticeMissedWakes(SEAT)!;
  const body = (db.prepare("SELECT body FROM queue_items WHERE qitem_id = ?").get(second) as { body: string }).body;
  expect(body).toContain(later);
  expect(body).not.toContain(missed);
  expect(body).not.toContain(first);
});

// A pending row whose own failed intent carries typed proof it never reached input is the reachable-seat retry's: it re-sends
// that wake once the seat runs, so the notice leaves it out. A claimed (in-progress) row, which that retry doesn't take, is listed.
it("leaves a row the reachable-seat retry owns to it, and lists one it doesn't", async () => {
  const bound = "%9";
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('n-lead', 'r-1', 'team.lead', 'claude-code')").run();
  db.prepare("INSERT INTO bindings (id, node_id, tmux_session, tmux_pane) VALUES ('b-lead', 'n-lead', ?, ?)").run(SEAT, bound);
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s-lead', 'n-lead', ?, 'running')").run(SEAT);
  const retried = await row("Retried by its own wake", "failed:Refused: no receiving child");
  db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, tags, urgency, ts_dispatched, audit_pointer, delivery_state)
    VALUES (?, 'peer@teamb', ?, 'wake', ?, 'routine', ?, ?, 'failed')`).run(`wake-intent-${retried}`, SEAT, JSON.stringify(["queue:wake-pre-input-failure"]), new Date().toISOString(), retried);
  const claimed = await row("Claimed before it went down", "failed:Session gone", "in-progress");
  db.prepare("UPDATE queue_items SET claimed_at = ? WHERE qitem_id = ?").run(new Date().toISOString(), claimed);
  const id = queue.noticeMissedWakes(SEAT)!;
  const body = (db.prepare("SELECT body FROM queue_items WHERE qitem_id = ?").get(id) as { body: string }).body;
  expect(body).toContain(claimed);
  expect(body).not.toContain(retried);
});

// The retry owns a row by any of its wake intents, by the row they wake: an un-park's blocker intent that failed with the
// proof, or an intent in flight (a claimed retry is `sending`, its proof tag cleared, before its transport answers).
describe("the retry's other current wakes", () => {
  const bindSeat = () => {
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('n-lead', 'r-1', 'team.lead', 'claude-code')").run();
    db.prepare("INSERT INTO bindings (id, node_id, tmux_session, tmux_pane) VALUES ('b-lead', 'n-lead', ?, '%9')").run(SEAT);
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s-lead', 'n-lead', ?, 'running')").run(SEAT);
  };
  const intent = (outboxId: string, qitemId: string, state: string, tags: string[]) => db.prepare(`INSERT INTO outbox_entries
    (outbox_id, sender_session, destination_session, body, tags, urgency, ts_dispatched, audit_pointer, delivery_state)
    VALUES (?, 'peer@teamb', ?, 'wake', ?, 'routine', ?, ?, ?)`).run(outboxId, SEAT, JSON.stringify(tags), new Date().toISOString(), qitemId, state);

  it("leaves a row whose un-park blocker intent failed before input to the retry", async () => {
    bindSeat();
    const unparked = await row("Unparked", "failed:Refused: no receiving child");
    intent("wake-intent-blocker-42", unparked, "failed", ["queue:wake-pre-input-failure"]);
    const listed = await row("Listed", "failed:Session gone", "in-progress");
    db.prepare("UPDATE queue_items SET claimed_at = ? WHERE qitem_id = ?").run(new Date().toISOString(), listed);
    const body = (db.prepare("SELECT body FROM queue_items WHERE qitem_id = ?").get(queue.noticeMissedWakes(SEAT)!) as { body: string }).body;
    expect(body).toContain(listed);
    expect(body).not.toContain(unparked);
  });

  it("leaves a row whose retry is in flight to it", async () => {
    bindSeat();
    const inFlight = await row("Being retried", "failed:Refused: no receiving child");
    intent(`wake-intent-${inFlight}`, inFlight, "sending", []);
    expect(queue.noticeMissedWakes(SEAT)).toBeNull();
  });
});

// Only the seat's own notices say a row was covered.
it("lists a row another seat's notice names", async () => {
  const missed = await row("Answer", "failed:Session gone");
  await queue.create({ sourceSession: "openrig@system", destinationSession: "other@teamb", body: "elsewhere", summary: "elsewhere", nudge: false,
    tags: ["missed-wake-notice", `missed-wake-of:${missed}`] });
  const id = queue.noticeMissedWakes(SEAT);
  expect(id).not.toBeNull();
  expect((db.prepare("SELECT body FROM queue_items WHERE qitem_id = ?").get(id!) as { body: string }).body).toContain(missed);
});

// The daemon's own hook: a seat that starts running (here registered and set running, as a relaunch does) gets the notice.
it("a seat that starts running in a daemon gets the notice for its missed wakes", async () => {
  const { createDaemon } = await import("../src/startup.js");
  const previous = process.env.OPENRIG_NO_KERNEL;
  process.env.OPENRIG_NO_KERNEL = "1";
  const { db: daemonDb, deps, eventLoopMonitor } = await createDaemon({ dbPath: ":memory:", tmuxExec: async () => "", cmuxExec: async () => "" });
  try {
    const rig = deps.rigRepo.createRig("teama");
    const node = deps.rigRepo.addNode(rig.id, "team.lead", { runtime: "claude-code" });
    const { qitemId } = await deps.queueRepo.create({ sourceSession: "peer@teamb", destinationSession: "team-lead@teama", body: "Answer", summary: "Answer", nudge: false });
    daemonDb.prepare("UPDATE queue_items SET last_nudge_result = 'failed:Session gone' WHERE qitem_id = ?").run(qitemId);
    const session = deps.sessionRegistry.registerSession(node.id, "team-lead@teama");
    deps.sessionRegistry.updateStatus(session.id, "running");
    // The notice runs after the registration's own transaction, on the next turn.
    await new Promise((resolve) => setImmediate(resolve));
    const found = daemonDb.prepare("SELECT body FROM queue_items WHERE destination_session = 'team-lead@teama' AND tags LIKE ?")
      .all(`%"${MISSED_WAKE_NOTICE_TAG}"%`) as Array<{ body: string }>;
    expect(found).toHaveLength(1);
    expect(found[0]!.body).toContain(qitemId);
    // A start inside a transaction that rolls back writes and announces no notice.
    const other = deps.rigRepo.addNode(rig.id, "team.second", { runtime: "claude-code" });
    const { qitemId: second } = await deps.queueRepo.create({ sourceSession: "peer@teamb", destinationSession: "team-second@teama", body: "Answer", summary: "Answer", nudge: false });
    daemonDb.prepare("UPDATE queue_items SET last_nudge_result = 'failed:Session gone' WHERE qitem_id = ?").run(second);
    const announced: string[] = [];
    const unsubscribe = deps.eventBus.subscribe((event: { type: string; destinationSession?: string }) => {
      if (event.type === "queue.created" && event.destinationSession === "team-second@teama") announced.push(event.type);
    });
    expect(() => daemonDb.transaction(() => {
      const s = deps.sessionRegistry.registerSession(other.id, "team-second@teama");
      deps.sessionRegistry.updateStatus(s.id, "running");
      throw new Error("launch rolled back");
    })()).toThrow("launch rolled back");
    await new Promise((resolve) => setImmediate(resolve));
    expect(daemonDb.prepare("SELECT 1 FROM queue_items WHERE destination_session = 'team-second@teama' AND tags LIKE ?").all(`%"${MISSED_WAKE_NOTICE_TAG}"%`)).toHaveLength(0);
    unsubscribe();
    // Nor is one announced: the rolled-back start's notice event never reached a subscriber.
    expect(announced).toEqual([]);
  } finally {
    eventLoopMonitor.stop();
    daemonDb.close();
    if (previous === undefined) delete process.env.OPENRIG_NO_KERNEL; else process.env.OPENRIG_NO_KERNEL = previous;
  }
});
