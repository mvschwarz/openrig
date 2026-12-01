// A queue event refreshes only the waits blocked on its row. Before, each event loaded and parsed every active
// watchdog job, so a stuck-sweep pass filing N findings re-read every wait N times. Same waits, same wakes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";

describe("a queue event refreshes only the waits blocked on its row", () => {
  let db: Database.Database, queue: QueueRepository, jobs: WatchdogJobsRepository, stop: () => void;
  beforeEach(() => {
    db = new Database(":memory:"); migrate(db, ALL_MIGRATIONS);
    queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    queue.attachOutbox(new OutboxHandler(db));
    jobs = new WatchdogJobsRepository(db); queue.attachWatchdogJobsRepository(jobs);
    stop = queue.startWaitReminders();
  });
  afterEach(() => { stop(); db.close(); vi.restoreAllMocks(); });

  async function wait(n: number, blockerId?: string) {
    const blocker = await queue.create({ sourceSession: "owner@rig", destinationSession: `worker${n}@rig`, body: "produce the result", nudge: false,
      ...(blockerId ? { qitemId: blockerId } : {}) });
    queue.claim({ qitemId: blocker.qitemId, destinationSession: `worker${n}@rig` });
    const waiter = await queue.create({ sourceSession: "owner@rig", destinationSession: "owner@rig", body: `wait ${n}`, nudge: false });
    await queue.update({ qitemId: waiter.qitemId, actorSession: "owner@rig", state: "blocked", blockedOn: blocker.qitemId,
      wakeAfterSeconds: 300, wakeMaxSeconds: 2400, wakeMessage: `wait ${n}` });
    return { blocker: blocker.qitemId, waiter: waiter.qitemId, job: queue.getParkWakeStatus(waiter.qitemId)!.ref };
  }
  const waitParses = (spy: ReturnType<typeof vi.spyOn>) =>
    spy.mock.calls.filter(([text]) => typeof text === "string" && text.includes("\"queue_wait\"")).length;

  it("unrelated queue events (a sweep's new findings) parse no wait at all", async () => {
    for (let n = 0; n < 5; n++) await wait(n);
    expect(jobs.listActive().filter((job) => job.specYaml.includes("\"queue_wait\""))).toHaveLength(5);
    const parse = vi.spyOn(JSON, "parse");
    const listAll = vi.spyOn(jobs, "listActive");
    for (let n = 0; n < 20; n++) {
      await queue.create({ sourceSession: "sender@rig", destinationSession: "seat@rig", body: `finding ${n}`, nudge: false,
        tags: ["stuck-sweep-finding"] });
    }
    expect(waitParses(parse)).toBe(0);
    expect(listAll).not.toHaveBeenCalled();
  });

  it("a change on a blocker still reaches its wait, and only its wait", async () => {
    const first = await wait(1);
    const second = await wait(2);
    const before = jobs.getById(second.job)!;
    const parse = vi.spyOn(JSON, "parse");
    await queue.update({ qitemId: first.blocker, actorSession: "worker1@rig", transitionNote: "result evidence changed" });
    const parsedByEvent = waitParses(parse);
    parse.mockRestore();
    const changed = jobs.getById(first.job)!;
    expect(JSON.parse(changed.specYaml).context.queue_wait.eventPending).toBe(true);
    expect(changed.lastEvaluationAt).toBe(new Date(0).toISOString()); // wake now, as before
    expect(jobs.getById(second.job)).toEqual(before);
    expect(parsedByEvent).toBe(1); // only the wait the event concerns
  });

  it("an event on an id that is the start of a wait's blocker id doesn't read that wait", async () => {
    // The wait is blocked on the longer id; the event is on the shorter one, which an unquoted match would also find.
    const longer = await wait(1, "qitem-fixture-blocker-2");
    const shorter = await queue.create({ qitemId: "qitem-fixture-blocker", sourceSession: "owner@rig", destinationSession: "worker2@rig",
      body: "another row", nudge: false });
    const before = jobs.getById(longer.job)!;
    const parse = vi.spyOn(JSON, "parse");
    await queue.update({ qitemId: shorter.qitemId, actorSession: "worker2@rig", transitionNote: "unrelated change" });
    expect(waitParses(parse)).toBe(0);
    parse.mockRestore();
    expect(jobs.getById(longer.job)).toEqual(before);
    await queue.update({ qitemId: longer.blocker, actorSession: "worker1@rig", transitionNote: "its own change" });
    expect(JSON.parse(jobs.getById(longer.job)!.specYaml).context.queue_wait.eventPending).toBe(true);
  });
});
