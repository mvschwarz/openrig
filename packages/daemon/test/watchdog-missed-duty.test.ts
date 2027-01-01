// A scheduled duty (a recurring reminder no park made) whose seat can't take it: the real scheduler, policy engine,
// delivery receipts and queue repository on one database, with a test transport that refuses at a prompt, finds no
// session, or delivers.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { makeWatchdogDeliver } from "../src/domain/watchdog-delivery.js";
import { WatchdogPolicyEngine } from "../src/domain/watchdog-policy-engine.js";
import { WatchdogScheduler } from "../src/domain/watchdog-scheduler.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import type { SendResult } from "../src/domain/session-transport.js";
import { MISSED_DUTY_TAG, missedDutyNoticeId, missedDutyNoticeRetry, recordMissedDuty } from "../src/domain/watchdog-missed-duty.js";
import { Hono } from "hono";
import { watchdogRoutes } from "../src/routes/watchdog.js";

const SEAT = "dev-build@team";
const OPERATOR = "operator@team";
const LEAD = "lead@team";
const DAY = 86_400;

describe("a scheduled duty its seat can't take", () => {
  let db: Database.Database;
  let sessions: SessionRegistry;
  let queue: QueueRepository;
  let jobs: WatchdogJobsRepository;
  let scheduler: WatchdogScheduler;
  let mode: "prompt" | "missing" | "uncertain" | "ok";
  let sent: Array<{ session: string; body: string }>;
  let pending: Array<Promise<unknown>>;
  let errors: unknown[];
  let failures: unknown[];
  let dropNext: boolean;
  /** While set, a send waits on it before answering: a send in flight. */
  let gate: Promise<void> | null;
  let reports: Array<Parameters<typeof recordMissedDuty>[1]>;
  /** What the engine told the queue about each wake attempt (its status, and a retry it promised). */
  let wakeAttempts: Array<{ jobId: string; deliveryStatus: string; retryAt?: string }>;
  let person: () => string;
  const sessionIds = new Map<string, string>();
  const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
  const tick = async () => { await scheduler.runTickNow(); await Promise.all(pending.splice(0)); };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T06:45:00Z"));
    db = new Database(":memory:");
    migrate(db, ALL_MIGRATIONS);
    const rigs = new RigRepository(db);
    sessions = new SessionRegistry(db);
    const rig = rigs.createRig("team");
    for (const [logicalId, session] of [["dev.build", SEAT], ["operator.agent", OPERATOR], ["lead.agent", LEAD]] as const) {
      const node = rigs.addNode(rig.id, logicalId, { runtime: "claude-code" });
      const registered = sessions.registerSession(node.id, session);
      sessions.updateStatus(registered.id, "running");
      sessions.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: session, tmuxPane: "%1" });
      sessionIds.set(session, registered.id);
    }
    // One event bus for the queue and the engine, as startup wires them, so the notice's writes meet the wake's accounting.
    const bus = new EventBus(db);
    queue = new QueueRepository(db, bus, { validateRig: () => true });
    jobs = new WatchdogJobsRepository(db);
    queue.attachWatchdogJobsRepository(jobs);
    queue.attachOutbox(new OutboxHandler(db));
    mode = "ok"; sent = []; pending = []; errors = []; failures = []; dropNext = false; reports = []; gate = null; wakeAttempts = [];
    person = () => { throw new Error("no person registered"); };
    const send = async (session: string, body: string): Promise<SendResult> => {
      if (gate) await gate;
      if (mode === "prompt") return { ok: false, sessionName: session, sent: false, inputPhase: "not_reached", reason: "target_needs_input",
        error: `Refused: '${session}' is at an interactive prompt (selection_prompt). No text was sent.` } as SendResult;
      if (mode === "missing") return { ok: false, sessionName: session, sent: false, inputPhase: "not_reached", reason: "session_missing",
        error: `Session '${session}' not found` } as SendResult;
      // The text may have reached the seat, and its submission couldn't be confirmed.
      if (mode === "uncertain") return { ok: false, sessionName: session, sent: true, inputPhase: "attempted",
        error: "The reminder was pasted, and its submission couldn't be confirmed." } as SendResult;
      sent.push({ session, body });
      return { ok: true, sessionName: session, sent: true };
    };
    const engine = new WatchdogPolicyEngine({ jobsRepo: jobs, historyLog: new WatchdogHistoryLog(db), eventBus: bus,
      deliver: makeWatchdogDeliver({ sessionTransport: { send }, outbox: new OutboxHandler(db), now: () => new Date(), retryIntervalSeconds: 300, retryCap: 3 }),
      // As startup wires them: the wake's record, and, after its accounting commits, a missed duty's notice, whose failure is
      // logged, not thrown. `dropNext` loses one call, as a daemon stopping between the two would.
      onWakeAttempt: (attempt) => { wakeAttempts.push(attempt); queue.recordWatchdogWakeAttempt(attempt.jobId, attempt.deliveryStatus, attempt.retryAt); },
      onMissedDuty: (input) => {
        reports.push(input);
        if (dropNext) { dropNext = false; return; }
        pending.push(recordMissedDuty(queue, { ...input, person }).catch((error) => { failures.push(error); }));
      } });
    // As startup wires it: a report no notice recorded is offered again at the first tick and then every retry interval.
    const retry = missedDutyNoticeRetry(queue, { everyMs: 300_000, person: () => person(), onError: (_job, error) => failures.push(error) });
    scheduler = new WatchdogScheduler({ jobsRepo: jobs, policyEngine: engine, onTickError: (e) => errors.push(e),
      beforeTick: () => { const pass = retry(); if (pass) pending.push(pass); } });
  });
  afterEach(() => { vi.useRealTimers(); db.close(); });

  const register = (intervalSeconds = DAY, registeredBySession = OPERATOR) => jobs.register({ policy: "periodic-reminder",
    specYaml: "message: \"Morning report: today's run. Follow RUNBOOK.md.\"\n", targetSession: SEAT, intervalSeconds, registeredBySession });
  /** The occurrences a notice has told the person about. */
  const told = (qitemId: string) => (JSON.parse((db.prepare("SELECT tags FROM queue_items WHERE qitem_id = ?").get(qitemId) as { tags: string }).tags) as string[])
    .filter((tag) => tag.startsWith("watchdog-occurrence:"));
  const notices = () => db.prepare("SELECT qitem_id, state, destination_session, summary, body FROM queue_items WHERE tags LIKE ? ORDER BY ts_created")
    .all(`%${MISSED_DUTY_TAG}%`) as Array<{ qitem_id: string; state: string; destination_session: string; summary: string; body: string }>;
  const notes = (qitemId: string) => (db.prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id")
    .all(qitemId) as Array<{ transition_note: string | null }>).map((row) => row.transition_note ?? "").join("\n");
  const attempts = (jobId: string) => (db.prepare("SELECT COUNT(*) AS n FROM watchdog_history WHERE job_id = ?").get(jobId) as { n: number }).n;
  /** Its regular tries: the one at the due time and three retries 5 minutes apart, all refused. */
  const regularTries = async () => { later(DAY); await tick(); for (let i = 0; i < 3; i++) { later(300); await tick(); } };

  it.each(["prompt", "missing"] as const)("(%s) one notice once its regular tries are used up, tries for the rest of its day, settled when the seat takes it, and its schedule kept", async (kind) => {
    const job = register();
    const dueAt = new Date(Date.parse(job.registeredAt) + DAY * 1000).toISOString();
    mode = kind;
    await regularTries();
    expect(sent).toEqual([]);
    expect(notices()).toHaveLength(1);
    const [notice] = notices();
    expect(notice).toMatchObject({ state: "pending", destination_session: OPERATOR });
    expect(notice!.summary).toBe(`A scheduled reminder for ${SEAT} didn't reach it (due ${dueAt})`);
    expect(notice!.body).toContain(`was due at ${dueAt}`);
    expect(notice!.body).toContain("The reminder says: \"Morning report: today's run. Follow RUNBOOK.md.\"");
    expect(notice!.body).toContain("about every 30 minutes");
    expect(notice!.body).toContain(kind === "prompt" ? "interactive prompt" : "not found");
    expect(notice!.body).toContain("isn't proof its work ran");

    // A daily duty's owed pace is 30 minutes: 5 minutes later nothing is tried; 30 minutes later it's tried, still once noticed.
    later(300); await tick();
    expect(attempts(job.jobId)).toBe(4);
    later(1500); await tick();
    expect(attempts(job.jobId)).toBe(5);
    expect(notices()).toHaveLength(1);

    // The seat can take it again: the next owed try delivers it, once, and the notice settles saying so.
    mode = "ok";
    later(1800); await tick();
    expect(sent.map((s) => s.session)).toEqual([SEAT]);
    expect(notices()[0]!.state).toBe("done");
    expect(notes(notice!.qitem_id)).toContain(`The reminder due at ${dueAt} reached ${SEAT} at`);
    expect(told(notice!.qitem_id)).toHaveLength(1);
    // The next regular occurrence counts from this one's due time, not from its late delivery.
    expect(jobs.getById(job.jobId)!.lastEvaluationAt).toBe(dueAt);
    later(60); await tick();
    expect(sent).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it("a day that ends without delivery: the notice says so and stays open, and the next regular occurrence's miss is added to it", async () => {
    const job = register();
    const dueAt = Date.parse(job.registeredAt) + DAY * 1000;
    mode = "prompt";
    await regularTries();
    const [first] = notices();
    // The rest of the day passes with the seat at its prompt.
    later(DAY - 900); await tick();
    expect(notices()[0]).toMatchObject({ qitem_id: first!.qitem_id, state: "pending" });
    expect(notes(first!.qitem_id)).toContain(`didn't reach it by ${new Date(dueAt + DAY * 1000).toISOString()}, when the next regular reminder was due`);
    expect(jobs.getById(job.jobId)!.lastEvaluationAt).toBe(new Date(dueAt).toISOString());
    // The next regular occurrence is due now; its regular tries use up, and its miss is told on the same open notice.
    later(1); await tick();
    for (let i = 0; i < 3; i++) { later(300); await tick(); }
    expect(notices()).toHaveLength(1);
    expect(notes(first!.qitem_id)).toContain(`was due at ${new Date(dueAt + DAY * 1000).toISOString()} and hasn't reached it`);
    expect(told(first!.qitem_id)).toHaveLength(2);
    expect(sent).toEqual([]);
    expect(errors).toEqual([]);
    expect(failures).toEqual([]);
  });

  it("a day that ends after the duty's job moved to another seat names the seat it was tried at, in the notice and its history", async () => {
    const job = register();
    const dueAt = new Date(Date.parse(job.registeredAt) + DAY * 1000).toISOString();
    mode = "prompt";
    await regularTries();
    const [notice] = notices();
    expect(db.prepare("SELECT source_session FROM queue_items WHERE qitem_id = ?").get(notice!.qitem_id)).toEqual({ source_session: SEAT });
    // The seat's work moves (#4707): the job's reminder now goes to LEAD, and nothing tries the owed occurrence before its day ends.
    expect(jobs.retargetForMove({ jobId: job.jobId, expectedTargetSession: SEAT, destinationSession: LEAD,
      expectedSpecHash: createHash("sha256").update(job.specYaml).digest("hex") })).toBe(true);
    later(DAY - 900); await tick();
    const last = db.prepare("SELECT delivery_target_session, delivery_status FROM watchdog_history WHERE job_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(job.jobId) as { delivery_target_session: string | null; delivery_status: string | null };
    expect(last.delivery_target_session).toBe(SEAT);
    expect(notes(notice!.qitem_id)).toContain(`A scheduled reminder for ${SEAT} was due at ${dueAt} and didn't reach it by`);
    expect(notes(notice!.qitem_id)).not.toContain(`A scheduled reminder for ${LEAD}`);
    expect(sent).toEqual([]);
    expect(errors).toEqual([]);
    expect(failures).toEqual([]);
  });

  it("a seat stopped on purpose keeps its regular tries only: no notice, and its schedule kept", async () => {
    sessions.markIntentionallyStopped(sessionIds.get(SEAT)!);
    const job = register();
    mode = "missing";
    await regularTries();
    expect(notices()).toEqual([]);
    const last = db.prepare("SELECT evaluation_notes FROM watchdog_history WHERE job_id = ? ORDER BY evaluated_at DESC LIMIT 1").get(job.jobId) as { evaluation_notes: string };
    expect(JSON.parse(last.evaluation_notes).nextAction).toContain("retry budget exhausted");
    expect(jobs.getById(job.jobId)!.lastEvaluationAt).toBe(new Date(Date.parse(job.registeredAt) + DAY * 1000).toISOString());
    expect(errors).toEqual([]);
  });

  it("a duty delivered at its first try is unchanged: no notice, and its schedule counts from that try", async () => {
    const job = register();
    later(DAY); await tick();
    expect(sent).toHaveLength(1);
    expect(notices()).toEqual([]);
    expect(jobs.getById(job.jobId)!.lastEvaluationAt).toBe(new Date().toISOString());
  });

  it("the notice goes to the registered person when there is one, and to nobody when only the seat itself could hear it", async () => {
    const duty = { occurrenceId: "occ-1", phase: "owed" as const, dueAt: "2026-01-02T06:45:00.000Z", owedUntil: "2026-01-03T06:45:00.000Z", retryEverySeconds: 1800 };
    const id = await recordMissedDuty(queue, { jobId: "job-1", duty, seat: SEAT, registeredBy: OPERATOR, person: () => LEAD });
    expect(id).toBe(missedDutyNoticeId("occ-1"));
    expect(notices()[0]).toMatchObject({ destination_session: LEAD });
    // Opened once: a second report of the same occurrence finds it.
    expect(await recordMissedDuty(queue, { jobId: "job-1", duty, seat: SEAT, registeredBy: OPERATOR, person: () => LEAD })).toBe(id);
    expect(notices()).toHaveLength(1);
    expect(await recordMissedDuty(queue, { jobId: "job-2", duty: { ...duty, occurrenceId: "occ-2" }, seat: SEAT, registeredBy: SEAT, person })).toBeNull();
  });

  // A frequent reminder on a seat held for hours tells the person once per missed occurrence, on one item, not one item each.
  it("a 30-minute duty held at a prompt for 3 hours leaves one notice, telling each missed occurrence once, closed when one gets through", async () => {
    const job = register(1800);
    mode = "prompt";
    for (let i = 0; i < 36; i++) { later(300); await tick(); }
    expect(notices()).toHaveLength(1);
    const [notice] = notices();
    expect(notice!.state).toBe("pending");
    expect(told(notice!.qitem_id).length).toBeGreaterThanOrEqual(5);
    expect(new Set(told(notice!.qitem_id)).size).toBe(told(notice!.qitem_id).length);
    mode = "ok";
    later(300); await tick();
    expect(sent).toHaveLength(1);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]!.state).toBe("done");
    expect(jobs.getById(job.jobId)!.state).toBe("active");
    expect(errors).toEqual([]);
    expect(failures).toEqual([]);
  });

  // A duty whose regular tries outlast its interval is still told, and its old occurrence is never typed late.
  it("a 10-minute duty that misses before another try fits: told once, the stale occurrence isn't sent, and the next one is", async () => {
    const job = register(600);
    const dueAt = Date.parse(job.registeredAt) + 600_000;
    mode = "prompt";
    later(600); await tick();
    later(300); await tick();
    expect(notices()).toEqual([]);
    // At the next regular due time the seat can take input again: the old occurrence ends as missed, unsent, and is told.
    mode = "ok";
    later(300); await tick();
    expect(sent).toEqual([]);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]!.body).toContain(`was due at ${new Date(dueAt).toISOString()} and didn't reach it by ${new Date(dueAt + 600_000).toISOString()}`);
    // The next occurrence goes out once and closes the notice.
    later(1); await tick();
    expect(sent).toHaveLength(1);
    expect(notices()[0]!.state).toBe("done");
    expect(errors).toEqual([]);
    expect(failures).toEqual([]);
  });

  // A duty first tried long after its due time (a daemon that was down) isn't born expired: its window runs to the next
  // point on its schedule. When it ends, the schedule resumes at the current due time; the missed hour isn't replayed.
  it("a duty first tried an hour late isn't born expired, and no backlog of missed occurrences is replayed after it", async () => {
    register(600);
    mode = "prompt";
    later(600 + 3600); await tick();
    later(300); await tick();
    expect(notices()).toEqual([]);
    later(300); await tick();
    expect(notices()).toHaveLength(1);
    expect(told(notices()[0]!.qitem_id)).toHaveLength(1);
    mode = "ok";
    later(1); await tick();
    expect(sent).toHaveLength(1);
    expect(notices()[0]!.state).toBe("done");
    later(1); await tick();
    expect(sent).toHaveLength(1);
    expect(errors).toEqual([]);
    expect(failures).toEqual([]);
  });

  // A report no notice recorded (a failed write, a lost call, no one to tell yet) is completed later, once, without
  // another send.
  it("a notice that failed to open, or whose report was lost, is opened by the next pass, once", async () => {
    register();
    mode = "prompt";
    const create = vi.spyOn(queue, "create").mockRejectedValueOnce(new Error("queue busy"));
    await regularTries();
    expect(create).toHaveBeenCalledTimes(1);
    expect(failures).toHaveLength(1);
    expect(notices()).toEqual([]);
    // The next owed try's own report is lost too; the pass at its tick opens the notice from the first report.
    dropNext = true;
    later(1800); await tick();
    expect(notices()).toHaveLength(1);
    later(1800); await tick();
    expect(notices()).toHaveLength(1);
    expect(told(notices()[0]!.qitem_id)).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  it("a final missed report that was lost is told by the next pass, without another send", async () => {
    const job = register(600);
    const dueAt = new Date(Date.parse(job.registeredAt) + 600_000).toISOString();
    mode = "prompt";
    later(600); await tick();
    later(300); await tick();
    // The occurrence ends at its next regular due time, and that one report is lost.
    dropNext = true;
    later(300); await tick();
    expect(reports.map((r) => r.duty.phase)).toEqual(["missed"]);
    expect(notices()).toEqual([]);
    later(300); await tick();
    expect(notices()).toHaveLength(1);
    expect(notices()[0]!.body).toContain(`was due at ${dueAt} and didn't reach it by`);
    expect(notices()[0]!.body).toContain("Nothing was typed into the seat for it");
    // Told once: later passes and the next occurrence's own reports don't repeat it.
    later(300); await tick();
    const [notice] = notices();
    expect(`${notice!.body}\n${notes(notice!.qitem_id)}`.split(`was due at ${dueAt}`)).toHaveLength(2);
    expect(sent).toEqual([]);
    expect(failures).toEqual([]);
  });

  it("a late delivery whose report was lost closes the notice at the next pass, without another send", async () => {
    register();
    mode = "prompt";
    await regularTries();
    const [notice] = notices();
    mode = "ok";
    dropNext = true;
    later(1800); await tick();
    expect(sent).toHaveLength(1);
    expect(notices()[0]!.state).toBe("pending");
    later(300); await tick();
    expect(notices()[0]).toMatchObject({ qitem_id: notice!.qitem_id, state: "done" });
    expect(notes(notice!.qitem_id)).toContain(`reached ${SEAT} at`);
    expect(sent).toHaveLength(1);
    expect(failures).toEqual([]);
  });

  it("a seat that registered its own duty, with no person yet: told once a person is registered", async () => {
    register(DAY, SEAT);
    mode = "prompt";
    await regularTries();
    expect(notices()).toEqual([]);
    person = () => LEAD;
    later(1800); await tick();
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toMatchObject({ destination_session: LEAD });
  });

  it("a final missed report with no one to tell yet is told when a person is registered", async () => {
    register(600, SEAT);
    mode = "prompt";
    later(600); await tick();
    later(300); await tick();
    later(300); await tick();
    expect(notices()).toEqual([]);
    person = () => LEAD;
    later(300); await tick();
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toMatchObject({ destination_session: LEAD });
    expect(notices()[0]!.body).toContain("didn't reach it by");
  });

  it("a notice whose close failed is closed by the next pass, without another send", async () => {
    register();
    mode = "prompt";
    await regularTries();
    const [notice] = notices();
    const original = queue.updateWithinTransaction.bind(queue);
    let fail = true;
    vi.spyOn(queue, "updateWithinTransaction").mockImplementation((input) => {
      if (fail && input.qitemId === notice!.qitem_id && input.state === "done") { fail = false; throw new Error("queue busy"); }
      return original(input);
    });
    mode = "ok";
    later(1800); await tick();
    expect(fail).toBe(false);
    expect(failures).toHaveLength(1);
    expect(notices()[0]!.state).toBe("pending");
    later(300); await tick();
    expect(notices()[0]).toMatchObject({ qitem_id: notice!.qitem_id, state: "done" });
    expect(sent).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  // A report's note and its occurrence's tag are written together, and a report is told once, on any notice.
  it("a note that fails after its tag leaves neither, and the next report writes both once", async () => {
    const job = register(1800);
    const second = new Date(Date.parse(job.registeredAt) + 3_600_000).toISOString();
    mode = "prompt";
    // The first occurrence: owed, then missed, on one notice.
    for (let i = 0; i < 6; i++) { later(i === 0 ? 1800 : 300); await tick(); }
    const [notice] = notices();
    expect(told(notice!.qitem_id)).toHaveLength(1);
    const original = queue.updateWithinTransaction.bind(queue);
    let fail = true;
    vi.spyOn(queue, "updateWithinTransaction").mockImplementation((input) => {
      if (fail && String(input.transitionNote ?? "").includes(`was due at ${second} and hasn't reached it`)) { fail = false; throw new Error("queue busy"); }
      return original(input);
    });
    // The second occurrence becomes owed; its note fails, so its tag isn't left behind either.
    for (let i = 0; i < 4; i++) { later(300); await tick(); }
    expect(fail).toBe(false);
    expect(told(notice!.qitem_id)).toHaveLength(1);
    later(300); await tick();
    expect(told(notice!.qitem_id)).toHaveLength(2);
    expect(notes(notice!.qitem_id).split(`was due at ${second} and hasn't reached it`)).toHaveLength(2);
  });

  it("a report repeated after its result was lost, or replayed after a newer notice opened, writes nothing", async () => {
    register(600);
    mode = "prompt";
    later(600); await tick();
    later(300); await tick();
    later(300); await tick();
    const [first] = notices();
    const missed = reports.find((r) => r.duty.phase === "missed")!;
    const before = notes(first!.qitem_id);
    expect(await recordMissedDuty(queue, { ...missed, person })).toBeNull();
    expect(notes(first!.qitem_id)).toBe(before);
    // The next occurrence reaches the seat and closes the notice; the one after misses and opens a new notice.
    mode = "ok";
    later(1); await tick();
    expect(notices()[0]!.state).toBe("done");
    mode = "prompt";
    later(600); await tick();
    later(300); await tick();
    later(300); await tick();
    expect(notices()).toHaveLength(2);
    const newer = notices()[1]!;
    const newerNotes = notes(newer.qitem_id);
    expect(await recordMissedDuty(queue, { ...missed, person })).toBeNull();
    expect(notes(newer.qitem_id)).toBe(newerNotes);
    expect(told(newer.qitem_id)).toHaveLength(1);
  });

  // The notice says what's known about the seat's input.
  it("an owed occurrence that ends on an unconfirmed try says it may have reached the seat, and isn't sent again", async () => {
    const job = register();
    mode = "prompt";
    await regularTries();
    const [notice] = notices();
    mode = "uncertain";
    later(1800); await tick();
    const said = notes(notice!.qitem_id);
    expect(said).toContain("its last try may have reached it, but that couldn't be confirmed");
    expect(said).toContain("before sending it again by hand");
    expect(said).not.toContain("Nothing was typed into the seat for it");
    expect(notices()[0]!.state).toBe("pending");
    // Not replayed: nothing more is tried for that occurrence, and the next regular one counts from its due time.
    const tries = attempts(job.jobId);
    mode = "ok";
    later(1800); await tick();
    expect(attempts(job.jobId)).toBe(tries);
    expect(sent).toEqual([]);
    expect(jobs.getById(job.jobId)!.lastEvaluationAt).toBe(new Date(Date.parse(job.registeredAt) + DAY * 1000).toISOString());
  });

  // One schedule anchor by outcome, with no double send, no skipped window and no backlog.
  it("a reminder first tried an hour late, refused once, then delivered, is sent once in that window", async () => {
    const job = register(600);
    const dueAt = Date.parse(job.registeredAt) + 600_000;
    mode = "prompt";
    later(600 + 3600); await tick();
    mode = "ok";
    later(300); await tick();
    expect(sent).toHaveLength(1);
    // The window it was delivered in isn't due again; the next schedule point is.
    later(1); await tick();
    expect(sent).toHaveLength(1);
    expect(jobs.getById(job.jobId)!.lastEvaluationAt).toBe(new Date(dueAt + 3_600_000).toISOString());
    later(299); await tick();
    expect(sent).toHaveLength(2);
    expect(notices()).toEqual([]);
  });

  it("a reminder whose interval is shorter than the retry, refused once, sends the current window once and no stale one", async () => {
    register(60);
    mode = "prompt";
    later(60); await tick();
    // The seat can take input again at the next regular due time: the old occurrence ends unsent, and the current one is due.
    mode = "ok";
    later(60); await tick();
    expect(sent).toEqual([]);
    expect(notices()).toHaveLength(1);
    later(1); await tick();
    expect(sent).toHaveLength(1);
    later(1); await tick();
    expect(sent).toHaveLength(1);
    expect(notices()[0]!.state).toBe("done");
  });

  it("a restart after one failed try sends the current window once, and no stale or backlogged one", async () => {
    register(600);
    mode = "prompt";
    later(600); await tick();
    // The daemon is down for an hour; the seat can take input when it comes back.
    mode = "ok";
    later(3600); await tick();
    expect(sent).toEqual([]);
    later(1); await tick();
    expect(sent).toHaveLength(1);
    later(1); await tick();
    expect(sent).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  // A report told later says what was true then, and isn't shown as the duty's state now.
  it("a lost final miss told after the next reminder reached the seat is told once, on a notice that closes at once", async () => {
    const job = register(600);
    const first = new Date(Date.parse(job.registeredAt) + 600_000).toISOString();
    const second = new Date(Date.parse(job.registeredAt) + 1_200_000).toISOString();
    mode = "prompt";
    later(600); await tick();
    later(300); await tick();
    // The first occurrence ends at the second's due time, and that report is lost.
    dropNext = true;
    later(300); await tick();
    // The second reaches the seat at its first try, before the next pass.
    mode = "ok";
    later(1); await tick();
    const reachedAt = new Date().toISOString();
    expect(sent).toHaveLength(1);
    expect(notices()).toEqual([]);
    // The job is stopped after it; the next pass tells the first miss, on a notice that closes saying the later one reached it.
    jobs.stop(job.jobId);
    later(299); await tick();
    expect(notices()).toHaveLength(1);
    const [notice] = notices();
    expect(notice!.state).toBe("done");
    expect(notice!.body).toContain(`was due at ${first} and didn't reach it`);
    expect(notes(notice!.qitem_id)).toContain(`A later reminder, due at ${second}, reached ${SEAT} at ${reachedAt}.`);
    later(300); await tick();
    expect(notices()).toHaveLength(1);
    expect(told(notice!.qitem_id)).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(failures).toEqual([]);
  });

  it("a recovered miss whose close failed doesn't close the notice once a newer occurrence misses on it", async () => {
    const job = register(600);
    mode = "prompt";
    later(600); await tick();
    later(300); await tick();
    // A's final miss is lost; B reaches the seat at its first try.
    dropNext = true;
    later(300); await tick();
    mode = "ok";
    later(1); await tick();
    // B reached the seat at its first try, so C is due an interval after that try.
    const third = new Date(Date.parse(jobs.getById(job.jobId)!.lastEvaluationAt!) + 600_000).toISOString();
    // The next passes open A's notice but can't close it, and C, newer than B, misses and is told on that open notice.
    const original = queue.updateWithinTransaction.bind(queue);
    let failClose = true;
    vi.spyOn(queue, "updateWithinTransaction").mockImplementation((input) => {
      if (failClose && input.state === "done") throw new Error("queue busy");
      return original(input);
    });
    later(299); await tick();
    expect(notices()).toHaveLength(1);
    const [notice] = notices();
    expect(notice!.state).toBe("pending");
    mode = "prompt";
    for (let i = 0; i < 4; i++) { later(300); await tick(); }
    expect(notes(notice!.qitem_id)).toContain(`was due at ${third} and didn't reach it`);
    // Closes work again; A's next pass doesn't close the notice over C's open miss, or write A again.
    failClose = false;
    const before = `${notices()[0]!.body}\n${notes(notice!.qitem_id)}`;
    later(300); await tick();
    expect(notices()).toHaveLength(1);
    expect(notices()[0]!.state).toBe("pending");
    expect(`${notices()[0]!.body}\n${notes(notice!.qitem_id)}`).toBe(before);
    expect(told(notice!.qitem_id)).toHaveLength(2);
    expect(sent).toHaveLength(1);
  });

  it("a late delivery whose report was lost is closed by the next pass with the time it reached the seat, not the pass's", async () => {
    register();
    mode = "prompt";
    await regularTries();
    const [notice] = notices();
    mode = "ok";
    dropNext = true;
    later(1800); await tick();
    const reachedAt = new Date().toISOString();
    expect(sent).toHaveLength(1);
    later(300); await tick();
    expect(notices()[0]).toMatchObject({ qitem_id: notice!.qitem_id, state: "done" });
    expect(notes(notice!.qitem_id)).toContain(`reached ${SEAT} at ${reachedAt}.`);
    expect(notes(notice!.qitem_id)).not.toContain(`at ${new Date().toISOString()}`);
  });

  it("a notice first opened by an unconfirmed final try says in its title that the reminder may not have reached the seat", async () => {
    const job = register(DAY, SEAT);
    const dueAt = new Date(Date.parse(job.registeredAt) + DAY * 1000).toISOString();
    mode = "prompt";
    await regularTries();
    // No one to tell yet: the reports stay owed. The next owed try may have typed it, and that ends the occurrence.
    mode = "uncertain";
    later(1800); await tick();
    expect(notices()).toEqual([]);
    person = () => LEAD;
    later(300); await tick();
    const [notice] = notices();
    expect(notice).toMatchObject({ destination_session: LEAD, summary: `A scheduled reminder for ${SEAT} may not have reached it (due ${dueAt})` });
    expect(notice!.body).toContain("its last try may have reached it, but that couldn't be confirmed");
  });

  // An operator records that one occurrence's duty was done elsewhere (another agent covered it): that occurrence's retries stop,
  // its phase is accounted once, the job keeps its schedule, and nothing claims the reminder was delivered.
  describe("one occurrence fulfilled elsewhere", () => {
    const api = () => {
      const app = new Hono();
      app.use("*", async (c, next) => { c.set("watchdogJobsRepo" as never, jobs); c.set("watchdogHistoryLog" as never, new WatchdogHistoryLog(db));
        c.set("eventBus" as never, new EventBus(db)); c.set("db" as never, db); await next(); });
      app.route("/api/watchdog", watchdogRoutes());
      return async (jobId: string, body: Record<string, unknown>, session: string | null = OPERATOR) => {
        const res = await app.request(`/api/watchdog/${jobId}/fulfill`, { method: "POST", body: JSON.stringify(body),
          headers: { "Content-Type": "application/json", ...(session ? { "X-OpenRig-Session": session } : {}) } });
        return { status: res.status, body: await res.json() as Record<string, any> };
      };
    };
    const occurrenceOf = (jobId: string, lastFireAt: string | null) => createHash("sha256").update(JSON.stringify([jobId, null, lastFireAt])).digest("hex");
    const row = (occurrence: string) => db.prepare("SELECT delivery_state, guard_delivery FROM outbox_entries WHERE outbox_id = ?")
      .get(`watchdog-occurrence-${occurrence}`) as { delivery_state: string; guard_delivery: string };
    const fulfilledRows = (jobId: string) => db.prepare("SELECT outcome, delivery_status, evaluation_notes FROM watchdog_history WHERE job_id = ? AND skip_reason = 'occurrence_fulfilled_elsewhere' ORDER BY rowid")
      .all(jobId) as Array<{ outcome: string; delivery_status: string; evaluation_notes: string }>;
    const cover = { evidence: "journal written and read back at /home/2026-01-02/journals/payments", reason: "the usual seat was at a prompt; the lead wrote it" };

    it("an exact cover stops that occurrence's retries, keeps its tries and its phase, and the next occurrence comes on schedule", async () => {
      const fulfill = api();
      const job = register();
      const dueAt = new Date(Date.parse(job.registeredAt) + DAY * 1000).toISOString();
      mode = "prompt";
      later(DAY); await tick();
      const occ = occurrenceOf(job.jobId, null);
      expect(row(occ).delivery_state).toBe("failed");
      const r = await fulfill(job.jobId, { occurrence: occ, ...cover, completedAt: new Date().toISOString() });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ ok: true, already: false, delivered: false, currentOccurrence: true, jobState: "active", attempts: 1,
        recorded: { actor: OPERATOR, ...cover } });
      expect(r.body.said).toMatch(/its retries stop, and the job keeps its schedule; no reminder is recorded as delivered/);
      for (let i = 0; i < 6; i++) { later(300); await tick(); }
      expect(sent).toEqual([]);
      // The refused try and the row stay as they were; nothing says delivered.
      expect(row(occ).delivery_state).toBe("failed");
      expect(JSON.parse(row(occ).guard_delivery).watchdog).toMatchObject({ attempts: 1, ended: true, fulfilled: { actor: OPERATOR } });
      expect(fulfilledRows(job.jobId).map((h) => [h.outcome, h.delivery_status])).toEqual([["skipped", "occurrence_fulfilled_elsewhere"], ["skipped", "occurrence_fulfilled_elsewhere"]]);
      expect(notices()).toEqual([]);
      // Its phase is accounted once and kept: the job counts from the due time, so the next occurrence is due a day after it.
      expect(jobs.getById(job.jobId)).toMatchObject({ state: "active", lastEvaluationAt: dueAt, intervalSeconds: DAY, targetSession: SEAT });
      mode = "ok";
      vi.setSystemTime(Date.parse(dueAt) + DAY * 1000 + 1000); await tick();
      expect(sent.map((s) => s.session)).toEqual([SEAT]);
      expect(errors).toEqual([]);
    });

    it("a repeat records nothing new, and a restart accounts the phase once", async () => {
      const fulfill = api();
      const job = register();
      mode = "prompt";
      later(DAY); await tick();
      const occ = occurrenceOf(job.jobId, null);
      expect((await fulfill(job.jobId, { occurrence: occ, ...cover })).body.already).toBe(false);
      const again = await fulfill(job.jobId, { occurrence: `watchdog-occurrence-${occ}`, evidence: "another", reason: "again" });
      expect(again.body).toMatchObject({ ok: true, already: true, recorded: { evidence: cover.evidence } });
      await tick();
      const accounted = jobs.getById(job.jobId)!.lastEvaluationAt;
      // A restarted daemon: a new engine and scheduler on the same database find the occurrence complete and account nothing more.
      const engine = new WatchdogPolicyEngine({ jobsRepo: jobs, historyLog: new WatchdogHistoryLog(db), eventBus: new EventBus(db),
        deliver: makeWatchdogDeliver({ sessionTransport: { send: async () => { throw new Error("no send after a cover"); } }, outbox: new OutboxHandler(db),
          now: () => new Date(), retryIntervalSeconds: 300, retryCap: 3 }) });
      const restarted = new WatchdogScheduler({ jobsRepo: jobs, policyEngine: engine, onTickError: (e) => errors.push(e) });
      for (let i = 0; i < 3; i++) { later(300); await restarted.runTickNow(); }
      expect(jobs.getById(job.jobId)!.lastEvaluationAt).toBe(accounted);
      expect(fulfilledRows(job.jobId)).toHaveLength(2);
      expect(errors).toEqual([]);
    });

    it("a late cover for an earlier occurrence leaves the newer one owed", async () => {
      const fulfill = api();
      const job = register();
      mode = "prompt";
      await regularTries();
      // Its day ends: the occurrence is missed, and the next regular one is owed now.
      later(DAY); await tick();
      const first = occurrenceOf(job.jobId, null);
      const before = attempts(job.jobId);
      const r = await fulfill(job.jobId, { occurrence: first, ...cover });
      expect(r.body).toMatchObject({ ok: true, currentOccurrence: false });
      expect(r.body.said).toMatch(/one that's due is still owed/);
      later(300); await tick();
      expect(attempts(job.jobId)).toBeGreaterThan(before + 1);
    });

    it("delivery facts stay honest: a delivered occurrence stays delivered, an uncertain one stays uncertain", async () => {
      const fulfill = api();
      const job = register();
      later(DAY); await tick();
      const delivered = occurrenceOf(job.jobId, null);
      expect(row(delivered).delivery_state).toBe("delivered");
      const d = await fulfill(job.jobId, { occurrence: delivered, ...cover });
      expect(d.body).toMatchObject({ ok: true, delivered: true });
      expect(d.body.said).toMatch(/Recorded beside its delivery/);
      expect(row(delivered).delivery_state).toBe("delivered");
      const uncertainJob = register(DAY, LEAD);
      mode = "uncertain";
      later(DAY); await tick();
      const uncertain = occurrenceOf(uncertainJob.jobId, null);
      expect(row(uncertain).delivery_state).toBe("indeterminate");
      const u = await fulfill(uncertainJob.jobId, { occurrence: uncertain, ...cover });
      expect(u.body).toMatchObject({ ok: true, deliveryUncertain: true });
      expect(u.body.said).toMatch(/whether its reminder reached the seat is still unknown/);
      expect(row(uncertain).delivery_state).toBe("indeterminate");
    });

    // Completion recorded while the real send is in flight: both facts stay. The send's own result (refused, uncertain or
    // delivered) is recorded as it comes, the occurrence isn't tried again or counted twice, and no missed-duty notice opens.
    it.each(["prompt", "uncertain", "ok"] as const)("completion recorded during a send in flight that settles %s", async (settles) => {
      const fulfill = api();
      const job = register();
      const dueAt = new Date(Date.parse(job.registeredAt) + DAY * 1000).toISOString();
      let release!: () => void;
      gate = new Promise<void>((resolve) => { release = resolve; });
      mode = settles;
      later(DAY);
      const running = scheduler.runTickNow();
      const occ = occurrenceOf(job.jobId, null);
      await vi.waitFor(() => expect(row(occ)?.delivery_state).toBe("sending"));
      const r = await fulfill(job.jobId, { occurrence: occ, ...cover });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ ok: true, already: false, deliveryState: "sending" });
      expect(r.body.said).toMatch(/Recorded while its reminder was being sent/);
      gate = null; release();
      await running; await Promise.all(pending.splice(0));
      const settled = row(occ).delivery_state;
      expect(settled).toBe(settles === "ok" ? "delivered" : settles === "uncertain" ? "indeterminate" : "failed");
      expect(JSON.parse(row(occ).guard_delivery).watchdog.fulfilled).toMatchObject({ actor: OPERATOR });
      const tries = attempts(job.jobId);
      for (let i = 0; i < 6; i++) { later(300); await tick(); }
      // Not tried again: only the engine's one accounting row follows a refused send, nothing more.
      expect(attempts(job.jobId)).toBeLessThanOrEqual(tries + 1);
      expect(sent).toHaveLength(settles === "ok" ? 1 : 0);
      expect(notices()).toEqual([]);
      expect(jobs.getById(job.jobId)!.lastEvaluationAt).toBe(dueAt);
      expect(errors).toEqual([]);
    });

    it("a stopped job stays stopped, and a job changed since its occurrence says so", async () => {
      const fulfill = api();
      const job = register();
      mode = "prompt";
      later(DAY); await tick();
      const occ = occurrenceOf(job.jobId, null);
      const cur = jobs.getById(job.jobId)!;
      jobs.updateInPlace(job.jobId, cur.specYaml, DAY * 2, cur.lastEvaluationAt);
      const changed = await fulfill(job.jobId, { occurrence: occ, ...cover });
      expect(changed.body.changedSince).toEqual(["interval"]);
      expect(changed.body.said).toMatch(/The job's interval changed since this occurrence/);
      const other = register(DAY, LEAD);
      later(DAY); await tick();
      jobs.stop(other.jobId, "operator_stopped");
      const stopped = await fulfill(other.jobId, { occurrence: occurrenceOf(other.jobId, null), ...cover });
      expect(stopped.body).toMatchObject({ ok: true, jobState: "stopped" });
      expect(stopped.body.said).toMatch(/The job is stopped: nothing is rescheduled or restarted/);
      later(300); await tick();
      expect(jobs.getById(other.jobId)!.state).toBe("stopped");
    });

    // The cover's phase is the occurrence's own window: a reconcile after the next due time (a daemon down across it, or a
    // cover recorded late, before any tick) leaves that next window owed, so its reminder still goes.
    it.each(["cover, then downtime across the next due time", "a late cover recorded before any tick"] as const)("%s: the next window stays due", async (kind) => {
      const fulfill = api();
      const job = register();
      const dueAt = Date.parse(job.registeredAt) + DAY * 1000;
      mode = "prompt";
      later(DAY); await tick();
      const occ = occurrenceOf(job.jobId, null);
      if (kind === "cover, then downtime across the next due time") {
        expect((await fulfill(job.jobId, { occurrence: occ, ...cover })).status).toBe(200);
        vi.setSystemTime(dueAt + DAY * 1000 + 7_200_000);
      } else {
        vi.setSystemTime(dueAt + DAY * 1000 + 7_200_000);
        expect((await fulfill(job.jobId, { occurrence: occ, ...cover })).status).toBe(200);
      }
      mode = "ok";
      await tick(); await tick();
      expect(sent.map((s) => s.session)).toEqual([SEAT]);
      expect(errors).toEqual([]);
    });

    it("a report the person wasn't told yet is settled with the cover: the notice retry opens nothing", async () => {
      const fulfill = api();
      const job = register();
      mode = "prompt";
      later(DAY); await tick();
      dropNext = true;
      for (let i = 0; i < 3; i++) { later(300); await tick(); }
      // The report was lost on its way (as a daemon stopping between the two would): it's owed on the receipt, no notice yet.
      expect(notices()).toEqual([]);
      const occ = occurrenceOf(job.jobId, null);
      expect(JSON.parse(row(occ).guard_delivery).watchdog.notice).toBeDefined();
      expect((await fulfill(job.jobId, { occurrence: occ, ...cover })).status).toBe(200);
      expect(JSON.parse(row(occ).guard_delivery).watchdog.notice).toBeUndefined();
      expect(JSON.parse(row(occ).guard_delivery).watchdog.attempts).toBeGreaterThan(1);
      for (let i = 0; i < 3; i++) { later(300); await tick(); }
      expect(notices()).toEqual([]);
      expect(failures).toEqual([]);
    });

    it("a reminder whose words changed since its occurrence says so", async () => {
      const fulfill = api();
      const job = register();
      mode = "prompt";
      later(DAY); await tick();
      const cur = jobs.getById(job.jobId)!;
      jobs.updateInPlace(job.jobId, "message: \"Evening report instead.\"\n", cur.intervalSeconds, cur.lastEvaluationAt);
      const r = await fulfill(job.jobId, { occurrence: occurrenceOf(job.jobId, null), ...cover });
      expect(r.body.changedSince).toEqual(["message"]);
      expect(r.body.said).toMatch(/The job's message changed since this occurrence/);
    });

    it("the record and its history row commit together: a failed history write leaves neither, and the retry records both", async () => {
      const fulfill = api();
      const job = register();
      mode = "prompt";
      later(DAY); await tick();
      const occ = occurrenceOf(job.jobId, null);
      const spy = vi.spyOn(WatchdogHistoryLog.prototype, "record").mockImplementationOnce(() => { throw new Error("disk full"); });
      expect((await fulfill(job.jobId, { occurrence: occ, ...cover })).status).toBeGreaterThanOrEqual(500);
      spy.mockRestore();
      expect(JSON.parse(row(occ).guard_delivery).watchdog.fulfilled).toBeUndefined();
      const retry = await fulfill(job.jobId, { occurrence: occ, ...cover });
      expect(retry.body).toMatchObject({ ok: true, already: false });
      expect(fulfilledRows(job.jobId)).toHaveLength(1);
      expect(JSON.parse(fulfilledRows(job.jobId)[0]!.evaluation_notes)).toMatchObject({ fulfilledBy: OPERATOR, actorProvenance: "transport:v1" });
    });

    it("a body that isn't an object, or fields of the wrong type, get the route's own answers, and a transport identity still decides the actor", async () => {
      const app = new Hono();
      app.use("*", async (c, next) => { c.set("watchdogJobsRepo" as never, jobs); c.set("watchdogHistoryLog" as never, new WatchdogHistoryLog(db));
        c.set("eventBus" as never, new EventBus(db)); c.set("db" as never, db); await next(); });
      app.route("/api/watchdog", watchdogRoutes());
      const post = async (jobId: string, raw: string, session: string | null = OPERATOR) => {
        const res = await app.request(`/api/watchdog/${jobId}/fulfill`, { method: "POST", body: raw,
          headers: { "Content-Type": "application/json", ...(session ? { "X-OpenRig-Session": session } : {}) } });
        return { status: res.status, body: await res.json() as Record<string, any> };
      };
      const job = register();
      mode = "prompt";
      later(DAY); await tick();
      const occ = occurrenceOf(job.jobId, null);
      for (const raw of ["null", "[]", "7", "\"text\""]) {
        expect(await post(job.jobId, raw)).toMatchObject({ status: 400, body: { error: "occurrence_required" } });
      }
      expect(await post(job.jobId, JSON.stringify({ occurrence: occ, ...cover, completedAt: 1767250000000 })))
        .toMatchObject({ status: 400, body: { error: "invalid_completed_at" } });
      expect(await post(job.jobId, JSON.stringify({ occurrence: occ, ...cover, actor: 42 }), null))
        .toMatchObject({ status: 400, body: { error: "actor_required" } });
      const r = await post(job.jobId, JSON.stringify({ occurrence: occ, ...cover, actor: 42 }));
      expect(r).toMatchObject({ status: 200, body: { ok: true, recorded: { actor: OPERATOR } } });
    });

    // A delivered occurrence whose accounting didn't commit (its history write failed) and that is recorded fulfilled later: the
    // reconcile keeps the delivery, and the schedule counts from the occurrence's own window, so the next one is still due.
    it("a delivered occurrence accounted late after a cover keeps the next window due, with no second send of it", async () => {
      const fulfill = api();
      const job = register();
      const dueAt = Date.parse(job.registeredAt) + DAY * 1000;
      const spy = vi.spyOn(WatchdogHistoryLog.prototype, "record").mockImplementationOnce(() => { throw new Error("disk full"); });
      later(DAY); await tick();
      spy.mockRestore();
      const occ = occurrenceOf(job.jobId, null);
      expect(row(occ).delivery_state).toBe("delivered");
      expect(sent).toHaveLength(1);
      expect((await fulfill(job.jobId, { occurrence: occ, ...cover })).body).toMatchObject({ ok: true, delivered: true });
      vi.setSystemTime(dueAt + DAY * 1000 + 7_200_000);
      await tick();
      expect(row(occ).delivery_state).toBe("delivered");
      expect(jobs.getById(job.jobId)!.lastEvaluationAt).toBe(new Date(dueAt).toISOString());
      await tick();
      // The next regular occurrence goes, once: the delivered one isn't sent again.
      expect(sent).toHaveLength(2);
      await tick();
      expect(sent).toHaveLength(2);
      // Only the injected history failure was reported, once.
      expect(errors.map((e) => String((e as Error).message))).toEqual([expect.stringContaining("recording it failed (disk full)")]);
    });

    // A send in flight that delivers on its first try, late: with a cover recorded during it, the schedule counts from the
    // occurrence's own window, as the cover's reconcile does, not from the late send.
    it("a late first-try delivery with a cover recorded during it keeps the occurrence's window", async () => {
      const fulfill = api();
      const job = register();
      const dueAt = Date.parse(job.registeredAt) + DAY * 1000;
      let release!: () => void;
      gate = new Promise<void>((resolve) => { release = resolve; });
      vi.setSystemTime(dueAt + 7_200_000);
      const running = scheduler.runTickNow();
      const occ = occurrenceOf(job.jobId, null);
      await vi.waitFor(() => expect(row(occ)?.delivery_state).toBe("sending"));
      expect((await fulfill(job.jobId, { occurrence: occ, ...cover })).status).toBe(200);
      gate = null; release();
      await running; await Promise.all(pending.splice(0));
      expect(row(occ).delivery_state).toBe("delivered");
      expect(jobs.getById(job.jobId)!.lastEvaluationAt).toBe(new Date(dueAt).toISOString());
      expect(errors).toEqual([]);
    });

    // A reminder attached to live work (a parked row waits on it) isn't a scheduled duty, so it has no missed-duty service day,
    // yet its occurrence still has its own window: a cover recorded late keeps the next window due for it just as for an
    // otherwise equal unattached reminder.
    it.each(["unattached", "attached to a parked row"] as const)("a reminder %s: a late cover keeps the next window due", async (kind) => {
      const fulfill = api();
      const job = register();
      const dueAt = Date.parse(job.registeredAt) + DAY * 1000;
      if (kind === "attached to a parked row") {
        const work = await queue.create({ sourceSession: LEAD, destinationSession: SEAT, body: "work" } as never);
        queue.update({ qitemId: work.qitemId, actorSession: SEAT, state: "blocked", blockedOn: "external:ci",
          transitionNote: "continuation: check CI", wakeWatchdogId: job.jobId } as never);
      }
      mode = "prompt";
      later(DAY); await tick();
      const occ = occurrenceOf(job.jobId, null);
      vi.setSystemTime(dueAt + DAY * 1000 + 7_200_000);
      expect((await fulfill(job.jobId, { occurrence: occ, ...cover })).status).toBe(200);
      mode = "ok";
      await tick();
      expect(jobs.getById(job.jobId)!.lastEvaluationAt).toBe(new Date(dueAt).toISOString());
      await tick();
      expect(sent.map((s) => s.session)).toEqual([SEAT]);
      expect(errors).toEqual([]);
    });

    // A refused send that settles after a cover was recorded during it: the refusal and its try stay, but nothing says it's
    // still owed or promises a retry, on the receipt, in its history or to the queue, and the schedule keeps its window.
    it("a refused send that settles after a cover promises no retry anywhere", async () => {
      const fulfill = api();
      const job = register();
      const dueAt = Date.parse(job.registeredAt) + DAY * 1000;
      let release!: () => void;
      gate = new Promise<void>((resolve) => { release = resolve; });
      mode = "prompt";
      later(DAY);
      const running = scheduler.runTickNow();
      const occ = occurrenceOf(job.jobId, null);
      await vi.waitFor(() => expect(row(occ)?.delivery_state).toBe("sending"));
      expect((await fulfill(job.jobId, { occurrence: occ, ...cover })).status).toBe(200);
      gate = null; release();
      await running; await Promise.all(pending.splice(0));
      const receipt = JSON.parse(row(occ).guard_delivery).watchdog;
      expect(row(occ).delivery_state).toBe("failed");
      expect(receipt).toMatchObject({ attempts: 1, ended: true, fulfilled: { actor: OPERATOR } });
      expect(receipt.retryAt).toBeUndefined();
      expect(receipt.usageLimit).toBeUndefined();
      expect(receipt.nextAction ?? "").not.toMatch(/remains owed|retry at/i);
      const last = db.prepare("SELECT outcome, evaluation_notes FROM watchdog_history WHERE job_id = ? AND skip_reason IS NOT 'occurrence_fulfilled_elsewhere' ORDER BY rowid DESC LIMIT 1")
        .get(job.jobId) as { outcome: string; evaluation_notes: string };
      expect(last.outcome).toBe("refused");
      expect(JSON.parse(last.evaluation_notes).retryAt).toBeUndefined();
      expect(wakeAttempts.filter((a) => a.jobId === job.jobId).map((a) => a.retryAt)).toEqual([undefined]);
      expect(jobs.getById(job.jobId)!.lastEvaluationAt).toBe(new Date(dueAt).toISOString());
      expect(errors).toEqual([]);
    });

    it("names what's missing: an actor, the evidence, the reason, an occurrence of this job", async () => {
      const fulfill = api();
      const job = register();
      mode = "prompt";
      later(DAY); await tick();
      const occ = occurrenceOf(job.jobId, null);
      expect((await fulfill(job.jobId, { occurrence: occ, ...cover }, null)).body.error).toBe("actor_required");
      expect((await fulfill(job.jobId, { occurrence: occ, reason: "r" })).body.error).toBe("evidence_required");
      expect((await fulfill(job.jobId, { occurrence: occ, evidence: "e" })).body.error).toBe("reason_required");
      expect((await fulfill(job.jobId, { occurrence: "0".repeat(64), ...cover })).status).toBe(404);
      expect((await fulfill("no-such-job", { occurrence: occ, ...cover })).status).toBe(404);
    });
  });
});
