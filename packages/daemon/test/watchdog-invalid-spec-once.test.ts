// A stored watchdog job whose spec the daemon can't use failed the same way on every scheduler pass, and each failure was
// logged with its stack, so one bad job could fill a disk. It's now reported once for that spec and shown in
// `rig watchdog list` and `status` with its code and field, and the other jobs keep running. Evaluating it again cost a
// full evaluation on every pass while the spec stayed the same (2,357 such jobs kept a daemon's main thread busy); now a
// pass leaves it out until its spec changes. Any other error is still retried on each pass.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import { WatchdogPolicyEngine, parseWatchdogSpec } from "../src/domain/watchdog-policy-engine.js";
import { WatchdogScheduler } from "../src/domain/watchdog-scheduler.js";
import { updateWatchdogJob } from "../src/domain/watchdog-job-update.js";
import { watchdogRoutes } from "../src/routes/watchdog.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("a watchdog job whose stored spec can't be used", () => {
  let db: Database.Database;
  let bus: EventBus;
  let jobsRepo: WatchdogJobsRepository;
  let log: WatchdogHistoryLog;
  let deliveries: Array<{ targetSession: string }>;
  let errors: unknown[];
  let parsed: string[];
  let clock: number;
  // Runs inside an evaluation, as it parses its job's spec: work done "during an earlier job's evaluation".
  let onParse: ((specYaml: string) => void) | undefined;

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    bus = new EventBus(db);
    jobsRepo = new WatchdogJobsRepository(db);
    log = new WatchdogHistoryLog(db);
    deliveries = [];
    errors = [];
    parsed = [];
    clock = Date.now();
    onParse = undefined;
  });
  afterEach(() => db.close());

  const register = (target: string) => jobsRepo.register({
    policy: "periodic-reminder", specYaml: `target: { session: ${target} }\nmessage: ping\n`,
    targetSession: target, intervalSeconds: 60, registeredBySession: "ops@kernel",
  });
  // Registration refuses a bad spec, so it's stored the way a hand edit, another version or a truncated write would.
  const store = (jobId: string, specYaml: string) =>
    db.prepare("UPDATE watchdog_jobs SET spec_yaml = ? WHERE job_id = ?").run(specYaml, jobId);

  // With a queue, the engine reads park timers through it as the daemon does (startup.ts).
  function setup(queue?: QueueRepository) {
    const engine = new WatchdogPolicyEngine({
      jobsRepo, historyLog: log, eventBus: bus, now: () => new Date(clock),
      deliver: async (req) => { deliveries.push(req); return { status: "ok" }; },
      // Each evaluation parses its job's spec first, so the specs parsed are the evaluations made.
      parseSpec: (specYaml) => { parsed.push(specYaml); onParse?.(specYaml); return parseWatchdogSpec(specYaml); },
      ...(queue ? {
        resolvePreDeliveryTerminalReason: ({ jobId }: { jobId: string }) => queue.resolveWatchdogPreDeliveryTerminalReason(jobId),
        resolveQueueWait: (input: { jobId: string }) => queue.evaluateWaitReminder(input),
      } : {}),
    });
    const scheduler = new WatchdogScheduler({ jobsRepo, policyEngine: engine, now: () => new Date(clock),
      onTickError: (err) => errors.push(err) });
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("watchdogJobsRepo" as never, jobsRepo);
      c.set("watchdogHistoryLog" as never, log);
      c.set("eventBus" as never, bus);
      c.set("watchdogPolicyEngine" as never, engine);
      await next();
    });
    app.route("/api/watchdog", watchdogRoutes());
    const passes = async (n: number) => {
      for (let i = 0; i < n; i++) { clock += 61_000; await scheduler.runTickNow(); }
    };
    const listed = async () => (await (await app.request("/api/watchdog/list")).json()) as Array<Record<string, unknown>>;
    const status = async (jobId: string) =>
      (await (await app.request(`/api/watchdog/${jobId}/status`)).json()) as Record<string, unknown>;
    return { passes, listed, status, engine };
  }
  const reaching = (target: string) => deliveries.filter((d) => d.targetSession === target).length;

  it("one that doesn't parse (spec_invalid) is reported once, shown in list and status, and the valid job runs on", async () => {
    const bad = register("bad@rig");
    store(bad.jobId, "- not\n- a mapping\n");
    register("good@rig");
    const { passes, listed, status } = setup();

    await passes(6);

    expect(errors).toHaveLength(1);
    expect(String((errors[0] as Error).message)).toContain(`watchdog job ${bad.jobId} (periodic-reminder) can't be used: spec_invalid`);
    expect(String((errors[0] as Error).message)).toContain(`rig watchdog update ${bad.jobId} --spec <file>`);
    expect(((errors[0] as Error).cause as { code?: string }).code).toBe("spec_invalid");
    expect(reaching("good@rig")).toBe(6);
    expect(reaching("bad@rig")).toBe(0);
    // The unusable spec was evaluated once; the next five passes left it out. The valid job was evaluated on each.
    expect(parsed.filter((s) => s === "- not\n- a mapping\n")).toHaveLength(1);
    expect(parsed.filter((s) => s.includes("good@rig"))).toHaveLength(6);

    const jobs = await listed();
    expect(jobs.find((j) => j.jobId === bad.jobId)?.invalid).toMatchObject({
      code: "spec_invalid", field: null, message: "watchdog spec must be a YAML mapping", count: 6,
    });
    expect(jobs.find((j) => j.targetSession === "good@rig")).not.toHaveProperty("invalid");
    expect((await status(bad.jobId)).invalid).toMatchObject({ code: "spec_invalid", count: 6 });
    // Nothing was stopped or changed: the job is still active, with its spec as stored.
    expect(jobsRepo.getById(bad.jobId)).toMatchObject({ state: "active", specYaml: "- not\n- a mapping\n" });
  });

  it("one its policy refuses (policy_spec_invalid) is reported once with its field, and the valid job runs on", async () => {
    const bad = register("bad@rig");
    store(bad.jobId, "target: { session: bad@rig }\n");
    register("good@rig");
    const { passes, listed, status } = setup();

    await passes(6);

    expect(errors).toHaveLength(1);
    expect(String((errors[0] as Error).message)).toContain("can't be used: policy_spec_invalid (message): periodic-reminder: message is required");
    expect(reaching("good@rig")).toBe(6);
    expect(parsed.filter((s) => s === "target: { session: bad@rig }\n")).toHaveLength(1);
    expect((await listed()).find((j) => j.jobId === bad.jobId)?.invalid).toMatchObject({ code: "policy_spec_invalid", field: "message" });
    expect((await status(bad.jobId)).invalid).toMatchObject({ code: "policy_spec_invalid", field: "message", count: 6 });
  });

  it("a change to the stored spec reports it once more, and fixing it with rig watchdog update clears it", async () => {
    const bad = register("bad@rig");
    store(bad.jobId, "- not\n- a mapping\n");
    const { passes, listed } = setup();

    await passes(3);
    expect(errors).toHaveLength(1);

    store(bad.jobId, "target: { session: bad@rig }\n");
    await passes(3);
    expect(errors).toHaveLength(2);
    expect(String((errors[1] as Error).message)).toContain("policy_spec_invalid (message)");
    expect((await listed()).find((j) => j.jobId === bad.jobId)?.invalid).toMatchObject({ code: "policy_spec_invalid", count: 3 });

    // Each stored spec was evaluated once, the changed one on the first pass after the change.
    expect(parsed.filter((s) => s === "- not\n- a mapping\n")).toHaveLength(1);
    expect(parsed.filter((s) => s === "target: { session: bad@rig }\n")).toHaveLength(1);

    updateWatchdogJob(jobsRepo, bad.jobId, { specYaml: "target: { session: bad@rig }\nmessage: fixed\n" });
    // The list reads the job's current spec, so the old problem is gone before the next pass.
    expect((await listed()).find((j) => j.jobId === bad.jobId)).not.toHaveProperty("invalid");
    await passes(1);
    // The replaced spec is evaluated on the next pass, without a restart.
    expect(reaching("bad@rig")).toBe(1);
    await passes(1);
    expect(errors).toHaveLength(2);
    expect(reaching("bad@rig")).toBe(2);
    expect((await listed()).find((j) => j.jobId === bad.jobId)).not.toHaveProperty("invalid");
  });

  // The repair the line names is the one the job supports: `update --spec` is refused for these, so it isn't offered.
  it.each([
    {
      kind: "a daemon-owned job",
      register: () => jobsRepo.register({ policy: "periodic-reminder", specYaml: "target: { session: owned@rig }\nmessage: ping\n",
        targetSession: "owned@rig", intervalSeconds: 60, registeredBySession: "daemon@kernel" }),
      repair: (id: string) => `The daemon owns this job, so it can't be edited; rig watchdog stop ${id} stops it.`,
      refusal: "policy_not_updatable",
    },
    {
      kind: "a context-usage-threshold job",
      register: () => jobsRepo.register({ policy: "context-usage-threshold", specYaml: "message: compact now\n",
        targetSession: "busy@rig", intervalSeconds: 60, registeredBySession: "ops@kernel", thresholdTokens: 100_000 }),
      repair: (id: string) => `Its spec can't be replaced in place; stop it with rig watchdog stop ${id} and register it again with rig watchdog register.`,
      refusal: "spec_not_updatable",
    },
  ])("for $kind, the line names the repair it supports, not update --spec", async ({ register: make, repair, refusal }) => {
    const job = make();
    store(job.jobId, "- not\n- a mapping\n");
    const { passes } = setup();

    await passes(2);

    expect(errors).toHaveLength(1);
    expect(String((errors[0] as Error).message)).toContain(repair(job.jobId));
    expect(String((errors[0] as Error).message)).not.toContain("--spec");
    // The route it doesn't name really is closed to this job.
    let refused: unknown;
    try { updateWatchdogJob(jobsRepo, job.jobId, { specYaml: "message: fixed\n" }); } catch (err) { refused = err; }
    expect((refused as { code?: string } | undefined)?.code).toBe(refusal);
  });

  it("a missing target.session, which the job's own target can supply, is evaluated on each pass, so a target set later is used", async () => {
    const bad = register("bad@rig");
    store(bad.jobId, "message: ping\n");
    db.prepare("UPDATE watchdog_jobs SET target_session = '' WHERE job_id = ?").run(bad.jobId);
    const { passes, listed } = setup();

    await passes(3);
    expect(errors).toHaveLength(1);
    expect(String((errors[0] as Error).message)).toContain("policy_spec_invalid (target.session)");
    expect(parsed.filter((s) => s === "message: ping\n")).toHaveLength(3);

    db.prepare("UPDATE watchdog_jobs SET target_session = 'bad@rig' WHERE job_id = ?").run(bad.jobId);
    await passes(1);
    expect(reaching("bad@rig")).toBe(1);
    expect((await listed()).find((j) => j.jobId === bad.jobId)).not.toHaveProperty("invalid");
  });

  it("a park timer its policy refuses is still retired once its row is transferred to another host, as its evaluation retired it", async () => {
    const queue = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    queue.attachOutbox(new OutboxHandler(db));
    queue.attachWatchdogJobsRepository(jobsRepo);
    const row = await queue.create({ sourceSession: "orch@rig", destinationSession: "owner@rig", body: "work", nudge: false });
    await queue.update({ qitemId: row.qitemId, actorSession: "owner@rig", state: "blocked", blockedOn: "external:cooldown",
      wakeAfterSeconds: 60 });
    const timer = (db.prepare("SELECT wake_ref FROM queue_transition_wakes WHERE qitem_id = ? AND wake_kind = 'timer'")
      .get(row.qitemId) as { wake_ref: string }).wake_ref;
    // An empty message, as an older version or a hand edit leaves it (a park refuses one today): the reminder policy refuses it.
    const emptyMessage = "target: { session: owner@rig }\nmessage: \"\"\n";
    store(timer, emptyMessage);
    const { passes, status } = setup(queue);

    await passes(2);
    expect((await status(timer)).invalid).toMatchObject({ code: "policy_spec_invalid", field: "message", count: 2 });
    expect(jobsRepo.getById(timer)?.state).toBe("active");

    // Transferred to another host: the row keeps its state and its wait here, and its timer wakes no one.
    db.prepare(`INSERT INTO queue_transfer_ledger (record_id, side, kind, transfer_id, archive_digest, origin_host_id,
      origin_minted_at, destination_host_id, authorization_digest, mapping_digest, actor, recorded_at)
      VALUES ('rel-work', 'origin', 'relinquished', 'xfer-1', 'digest', 'origin', 'minted', 'target', 'auth', 'map', 'operator', '1')`).run();
    db.prepare(`INSERT INTO queue_transfer_relinquished (qitem_id, record_id, archive_digest, destination_host_id, source_state)
      VALUES (?, 'rel-work', 'digest', 'target', 'blocked')`).run(row.qitemId);
    await passes(1);

    expect(jobsRepo.getById(timer)).toMatchObject({ state: "terminal", terminalReason: "park_timer_target_terminal" });
    expect(log.listForJob(timer, 5)[0]).toMatchObject({ outcome: "terminal", skipReason: "park_timer_target_terminal" });
    expect((await status(timer)).invalid).toBeUndefined();
    // Retired without being evaluated again: its spec was parsed only on the pass that found the problem.
    expect(parsed.filter((s) => s === emptyMessage)).toHaveLength(1);
    expect(reaching("owner@rig")).toBe(0);
    expect(errors).toHaveLength(1);
  });

  it("a failure reading whether a passed-over job is still needed is reported for that job, and the pass goes on", async () => {
    const queue = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    const bad = register("bad@rig");
    store(bad.jobId, "target: { session: bad@rig }\nmessage: \"\"\n");
    const good = register("good@rig");
    // The passed-over job comes first in the pass, so the job after it shows whether the pass went on.
    db.prepare("UPDATE watchdog_jobs SET registered_at = ? WHERE job_id = ?").run("2026-01-01T00:00:00.000Z", bad.jobId);
    db.prepare("UPDATE watchdog_jobs SET registered_at = ? WHERE job_id = ?").run("2026-01-02T00:00:00.000Z", good.jobId);
    const fault = new Error("queue read failed");
    let failing = false;
    const read = queue.resolveWatchdogPreDeliveryTerminalReason.bind(queue);
    vi.spyOn(queue, "resolveWatchdogPreDeliveryTerminalReason").mockImplementation((jobId) => {
      if (failing && jobId === bad.jobId) throw fault;
      return read(jobId);
    });
    const { passes, engine } = setup(queue);
    const heldFlushes = vi.spyOn(engine, "deliverHeldReminders");

    await passes(1);
    expect(reaching("good@rig")).toBe(1);
    expect(errors).toHaveLength(1);

    failing = true;
    await passes(1);

    // The pass didn't reject: the failure was reported for the bad job, the next job delivered, and held reminders went.
    expect(errors).toHaveLength(2);
    expect(errors[1]).toBe(fault);
    expect(reaching("good@rig")).toBe(2);
    expect(heldFlushes).toHaveBeenCalledTimes(2);
    expect(jobsRepo.getById(bad.jobId)?.state).toBe("active");
  });

  // A parked row's timer, its message emptied the way an older version or a hand edit leaves it, so its policy refuses it.
  async function emptyMessageParkTimer(queue: QueueRepository, owner: string) {
    const row = await queue.create({ sourceSession: "orch@rig", destinationSession: owner, body: "work", nudge: false });
    await queue.update({ qitemId: row.qitemId, actorSession: owner, state: "blocked", blockedOn: "external:cooldown", wakeAfterSeconds: 60 });
    const timer = (db.prepare("SELECT wake_ref FROM queue_transition_wakes WHERE qitem_id = ? AND wake_kind = 'timer'")
      .get(row.qitemId) as { wake_ref: string }).wake_ref;
    store(timer, `target: { session: ${owner} }\nmessage: ""\n`);
    return { row, timer };
  }
  const queueFor = () => {
    const queue = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    queue.attachOutbox(new OutboxHandler(db));
    queue.attachWatchdogJobsRepository(jobsRepo);
    return queue;
  };
  // What a row's park ending does in one step: the row leaves its park and its timer ends with the park's reason.
  const endPark = (qitemId: string, timer: string) => {
    db.prepare("UPDATE queue_items SET state = 'done', blocked_on = NULL WHERE qitem_id = ?").run(qitemId);
    jobsRepo.markTerminal(timer, "park_ended:done");
  };
  const terminalRows = (jobId: string) => log.listForJob(jobId, 20).filter((h) => h.outcome === "terminal");

  it("a park that ends while an earlier job is evaluated keeps its own ending; the pass doesn't retire it again", async () => {
    const queue = queueFor();
    const good = register("good@rig");
    db.prepare("UPDATE watchdog_jobs SET registered_at = ? WHERE job_id = ?").run("2026-01-01T00:00:00.000Z", good.jobId);
    const { row, timer } = await emptyMessageParkTimer(queue, "owner@rig");
    const { passes } = setup(queue);
    await passes(1);
    expect((errors[0] as Error).message).toContain(`watchdog job ${timer} (periodic-reminder) can't be used: policy_spec_invalid (message)`);

    // The pass lists both jobs; while it evaluates the first, the second one's park ends.
    onParse = (specYaml) => { if (specYaml.includes("good@rig") && jobsRepo.getById(timer)?.state === "active") endPark(row.qitemId, timer); };
    await passes(1);

    expect(jobsRepo.getById(timer)).toMatchObject({ state: "terminal", terminalReason: "park_ended:done" });
    expect(terminalRows(timer)).toEqual([]);
    expect(reaching("good@rig")).toBe(2);
  });

  it("passing over a job that ended after the pass's list was read leaves the job's own ending", async () => {
    const queue = queueFor();
    const { row, timer } = await emptyMessageParkTimer(queue, "owner@rig");
    const { passes, engine } = setup(queue);
    await passes(1);
    const listed = jobsRepo.getById(timer)!;
    endPark(row.qitemId, timer);

    // The job as the pass listed it, still active there, now ended in the store.
    engine.passOverInvalidSpec(listed);

    expect(jobsRepo.getById(timer)).toMatchObject({ state: "terminal", terminalReason: "park_ended:done" });
    expect(terminalRows(timer)).toEqual([]);
  });

  it("passing over jobs whose policy refused their spec takes an event-loop turn before each one's queue check", async () => {
    const queue = queueFor();
    const ids = ["one", "two", "three"].map((name, i) => {
      const job = register(`${name}@rig`);
      store(job.jobId, `target: { session: ${name}@rig }\nmessage: ""\n`);
      db.prepare("UPDATE watchdog_jobs SET registered_at = ? WHERE job_id = ?").run(`2026-01-0${i + 1}T00:00:00.000Z`, job.jobId);
      return job.jobId;
    });
    const order: string[] = [];
    let measuring = false;
    const read = queue.resolveWatchdogPreDeliveryTerminalReason.bind(queue);
    vi.spyOn(queue, "resolveWatchdogPreDeliveryTerminalReason").mockImplementation((jobId) => {
      if (measuring) { order.push(jobId); setImmediate(() => order.push("turn")); }
      return read(jobId);
    });
    const { passes, status } = setup(queue);
    await passes(1);
    expect(errors).toHaveLength(3);

    measuring = true;
    await passes(1);

    // Each check ran on its own turn, not all of them back to back. The jobs stay listed as invalid, counted twice.
    expect(order.slice(0, 5)).toEqual([ids[0], "turn", ids[1], "turn", ids[2]]);
    for (const id of ids) expect((await status(id)).invalid).toMatchObject({ code: "policy_spec_invalid", count: 2 });
  });

  it("any other evaluation error is still logged and retried on each pass, as before", async () => {
    register("good@rig");
    let failures = 3;
    const engine = new WatchdogPolicyEngine({
      jobsRepo, historyLog: log, eventBus: bus, now: () => new Date(clock),
      deliver: async (req) => { deliveries.push(req); return { status: "ok" }; },
      parseSpec: (specYaml) => {
        if (failures > 0) { failures -= 1; throw new Error("disk read failed"); }
        return parseWatchdogSpec(specYaml);
      },
    });
    const scheduler = new WatchdogScheduler({ jobsRepo, policyEngine: engine, now: () => new Date(clock),
      onTickError: (err) => errors.push(err) });
    for (let i = 0; i < 4; i++) { clock += 61_000; await scheduler.runTickNow(); }
    expect(errors.map((err) => (err as Error).message)).toEqual(["disk read failed", "disk read failed", "disk read failed"]);
    // Retried on the next pass, which worked.
    expect(reaching("good@rig")).toBe(1);
  });
});
