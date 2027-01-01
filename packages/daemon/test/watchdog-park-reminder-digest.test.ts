// Due parked-row reminders for one seat, through the daemon's own composition: `createDaemon`'s scheduler, policy
// engine and watchdog delivery, down to the session transport's `send`, which is the only stub. Timers are made due by
// moving their recorded start back in the store; nothing fires at a live seat.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { createDaemon } from "../src/startup.js";
import type { AppDeps } from "../src/server.js";
import type { CmuxTransportFactory } from "../src/terminal/cmux-transport.js";
import type { ExecFn } from "../src/domain/tmux-adapter.js";
import { WatchdogScheduler } from "../src/domain/watchdog-scheduler.js";

let db: Database.Database;
let deps: AppDeps;
let scratch: string;
const savedEnv: Record<string, string | undefined> = {};
const sends: Array<{ session: string; text: string }> = [];
/** What the stubbed transport answers next. */
let reply: () => Record<string, unknown> | Promise<Record<string, unknown>> = () => ({ ok: true, verified: true });

beforeAll(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "park-digest-"));
  for (const k of ["OPENRIG_HOME", "OPENRIG_DB", "OPENRIG_URL", "OPENRIG_PORT", "OPENRIG_NO_KERNEL"]) savedEnv[k] = process.env[k];
  process.env.OPENRIG_HOME = path.join(scratch, "home");
  process.env.OPENRIG_DB = path.join(scratch, "daemon.sqlite");
  delete process.env.OPENRIG_URL;
  delete process.env.OPENRIG_PORT;
  process.env.OPENRIG_NO_KERNEL = "1";
  const cmuxFactory: CmuxTransportFactory = async () => { throw Object.assign(new Error("no socket"), { code: "ENOENT" }); };
  const tmuxExec: ExecFn = async () => "";
  const result = await createDaemon({ cmuxFactory, tmuxExec, dbPath: process.env.OPENRIG_DB! });
  db = result.db;
  deps = result.deps;
  vi.spyOn(deps.sessionTransport, "send").mockImplementation(async (session: string, text: string) => {
    sends.push({ session, text });
    return { sessionName: session, ...(await reply()) } as never;
  });
}, 60000);

afterAll(() => {
  deps?.watchdogScheduler?.stop?.();
  db?.close();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => { sends.length = 0; reply = () => ({ ok: true, verified: true }); });

let seq = 0;
/** A seat in a real rig, so the queue accepts it as a destination. */
function seat(): string {
  const rigName = `digest${++seq}`;
  const rig = deps.rigRepo.createRig(rigName);
  const node = deps.rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code" });
  const session = `dev-impl@${rigName}`;
  deps.sessionRegistry.registerSession(node.id, session);
  // Bound to its tmux session, as the reminders' receiver check (the queue wake's) requires: an address nothing is bound
  // to has no receiver, and nothing is typed there.
  deps.sessionRegistry.updateBinding(node.id, { tmuxSession: session });
  return session;
}

/** A row parked by its owner with an ordinary `--wake-after` timer; returns the row and its timer's job id. */
async function park(owner: string, summary: string, wakeAfterSeconds = 600) {
  const row = await deps.queueRepo.create({ sourceSession: "orch@rig", destinationSession: owner, body: `work ${++seq}`, summary, nudge: false } as never) as unknown as { qitemId: string };
  deps.queueRepo.update({ qitemId: row.qitemId, actorSession: owner, state: "blocked", blockedOn: "external:wait",
    transitionNote: "parked", wakeAfterSeconds } as never);
  const jobId = deps.queueRepo.getParkWakeStatus(row.qitemId)!.ref;
  return { qitemId: row.qitemId, jobId };
}

/** Make a timer due now, as though its interval had passed. */
function due(jobId: string) {
  const past = new Date(Date.now() - 3_600_000).toISOString();
  db.prepare("UPDATE watchdog_jobs SET last_evaluation_at = ?, registered_at = ? WHERE job_id = ?").run(past, past, jobId);
}

/** What each job's own record shows after a pass: its state, its latest history, and its row's wake receipt. */
function disposition(jobId: string, qitemId: string) {
  const job = deps.watchdogJobsRepo!.getByIdOrThrow(jobId);
  const [history] = deps.watchdogHistoryLog!.listForJob(jobId, 1);
  const wake = deps.queueRepo.getParkWakeStatus(qitemId);
  return {
    state: job.state, terminalReason: job.terminalReason ?? null,
    outcome: history?.outcome ?? null, deliveryStatus: history?.deliveryStatus ?? null, skipReason: history?.skipReason ?? null,
    wakePhase: wake?.phase ?? null, wakeDelivery: (wake as { deliveryStatus?: string } | null)?.deliveryStatus ?? null,
    rowState: deps.queueRepo.getById(qitemId)?.state,
  };
}

describe("due parked-row reminders for one seat", () => {
  it("terminalizes a fenced park timer and delivers only its unfenced peers", async () => {
    const owner = seat();
    const stale = await park(owner, "transferred");
    const live = await park(owner, "still local");
    db.exec(`INSERT INTO queue_transfer_ledger (record_id, side, kind, transfer_id, archive_digest, origin_host_id,
      origin_minted_at, destination_host_id, authorization_digest, mapping_digest, actor, recorded_at)
      VALUES ('park-rel', 'origin', 'relinquished', 'transfer', 'digest', 'origin', 'minted', 'target', 'auth', 'map', 'operator', '1')`);
    db.prepare(`INSERT INTO queue_transfer_relinquished (qitem_id, record_id, archive_digest, destination_host_id, source_state)
      VALUES (?, 'park-rel', 'digest', 'target', 'blocked')`).run(stale.qitemId);
    due(stale.jobId);
    due(live.jobId);

    await deps.watchdogScheduler!.runTickNow();

    expect(sends).toEqual([{ session: owner, text: expect.stringContaining(live.qitemId) }]);
    expect(sends[0]?.text).not.toContain(stale.qitemId);
    expect(disposition(stale.jobId, stale.qitemId)).toMatchObject({ state: "terminal", terminalReason: "park_timer_target_terminal", wakePhase: "armed" });
  });

  it("a park that only moved to another timer is live work, not a superseded delivery", async () => {
    const owner = seat();
    // The row stays open but its wait moves to a new timer: the old job's broad terminal reason still ends the job,
    // while the delivery-time check (what a send under way consults) must not call this a closed or transferred row.
    const moved = await park(owner, "moved");
    deps.queueRepo.update({ qitemId: moved.qitemId, actorSession: owner, state: "in-progress", transitionNote: "resumed" } as never);
    deps.queueRepo.update({ qitemId: moved.qitemId, actorSession: owner, state: "blocked", blockedOn: "external:other",
      transitionNote: "parked again", wakeAfterSeconds: 900 } as never);
    const next = deps.queueRepo.getParkWakeStatus(moved.qitemId)!.ref;
    expect(next).not.toBe(moved.jobId);
    expect(deps.queueRepo.resolveWatchdogPreDeliveryTerminalReason(moved.jobId)).toBe("park_timer_target_terminal");
    expect(deps.queueRepo.watchdogReminderSuperseded(moved.jobId)).toBe(false);

    const gone = await park(owner, "closed");
    deps.queueRepo.update({ qitemId: gone.qitemId, actorSession: owner, state: "done", closureReason: "no-follow-on" } as never);
    expect(deps.queueRepo.watchdogReminderSuperseded(gone.jobId)).toBe(true);

    const transferred = await park(owner, "transferred");
    db.exec(`INSERT INTO queue_transfer_ledger (record_id, side, kind, transfer_id, archive_digest, origin_host_id,
      origin_minted_at, destination_host_id, authorization_digest, mapping_digest, actor, recorded_at)
      VALUES ('moved-rel', 'origin', 'relinquished', 'transfer', 'moved-digest', 'origin', 'minted', 'target', 'auth', 'map', 'operator', '1')`);
    db.prepare(`INSERT INTO queue_transfer_relinquished (qitem_id, record_id, archive_digest, destination_host_id, source_state)
      VALUES (?, 'moved-rel', 'moved-digest', 'target', 'blocked')`).run(transferred.qitemId);
    expect(deps.queueRepo.watchdogReminderSuperseded(transferred.jobId)).toBe(true);
  });

  it.each([false, true])("keeps a fenced generating row's timer only for live attachments (all fenced: %s)", async (allFenced) => {
    const owner = seat();
    const origin = await park(owner, "timer origin");
    const attach = async (body: string) => {
      const row = await deps.queueRepo.create({ sourceSession: "orch@rig", destinationSession: owner, body, nudge: false });
      deps.queueRepo.update({ qitemId: row.qitemId, actorSession: owner, state: "blocked", blockedOn: "external:wait",
        transitionNote: "attached to timer", wakeWatchdogId: origin.jobId });
      return row.qitemId;
    };
    const stale = await attach("transferred attachment");
    const live = await attach("local attachment");
    db.exec(`INSERT INTO queue_transfer_ledger (record_id, side, kind, transfer_id, archive_digest, origin_host_id,
      origin_minted_at, destination_host_id, authorization_digest, mapping_digest, actor, recorded_at)
      VALUES ('shared-park-rel-${seq}', 'origin', 'relinquished', 'transfer', 'shared-digest-${seq}', 'origin', 'minted', 'target', 'auth', 'map', 'operator', '1')`);
    const fence = db.prepare(`INSERT INTO queue_transfer_relinquished (qitem_id, record_id, archive_digest, destination_host_id, source_state)
      VALUES (?, ?, ?, 'target', 'blocked')`);
    for (const id of [origin.qitemId, stale, ...(allFenced ? [live] : [])]) fence.run(id, `shared-park-rel-${seq}`, `shared-digest-${seq}`);
    due(origin.jobId);

    expect(deps.queueRepo.resolveWatchdogPreDeliveryTerminalReason(origin.jobId)).toBe(allFenced ? "park_timer_target_terminal" : null);
    await deps.watchdogScheduler!.runTickNow();

    expect(sends).toEqual(allFenced ? [] : [{ session: owner, text: expect.stringContaining(live) }]);
    if (!allFenced) {
      expect(sends[0]?.text).not.toContain(origin.qitemId);
      expect(sends[0]?.text).not.toContain(stale);
    }
    expect(disposition(origin.jobId, stale).wakePhase).toBe("armed");
    expect(disposition(origin.jobId, live).wakePhase).toBe(allFenced ? "armed" : "fired");
  });

  it("arrive as one message per scheduler pass, naming every row", async () => {
    const owner = seat();
    const rows = [await park(owner, "first wait"), await park(owner, "second wait"), await park(owner, "third wait")];
    for (const r of rows) due(r.jobId);
    await deps.watchdogScheduler!.runTickNow();
    const toOwner = sends.filter((s) => s.session === owner);
    expect(toOwner).toHaveLength(1);
    for (const r of rows) expect(toOwner[0]!.text).toContain(r.qitemId);
    for (const summary of ["first wait", "second wait", "third wait"]) expect(toOwner[0]!.text).toContain(summary);
    // Every member keeps its own record of the one attempt, and its one-shot timer retires as before.
    for (const r of rows) {
      expect(disposition(r.jobId, r.qitemId)).toMatchObject({
        state: "terminal", terminalReason: "park_timer_fired_once", outcome: "sent", deliveryStatus: "ok",
        wakePhase: "fired", rowState: "blocked",
      });
      const [history] = deps.watchdogHistoryLog!.listForJob(r.jobId, 1);
      expect(history!.evaluationNotes).toMatchObject({ digestSize: 3 });
      expect(history!.deliveryMessage).toMatch(new RegExp(`^- ${r.qitemId} — `));
    }
    // Nothing is sent again on the next pass.
    await deps.watchdogScheduler!.runTickNow();
    expect(sends.filter((s) => s.session === owner)).toHaveLength(1);
  });

  it("keeps another seat's reminders apart", async () => {
    const a = seat();
    const b = seat();
    const rows = [await park(a, "a1"), await park(b, "b1"), await park(a, "a2"), await park(b, "b2")];
    for (const r of rows) due(r.jobId);
    await deps.watchdogScheduler!.runTickNow();
    expect(sends.map((s) => s.session).sort()).toEqual([a, b].sort());
    expect(sends.find((s) => s.session === a)!.text).toContain(rows[0]!.qitemId);
    expect(sends.find((s) => s.session === a)!.text).not.toContain(rows[1]!.qitemId);
  });

  it("leaves a reminder that isn't due pending, and sends it when it falls due in a later pass", async () => {
    const owner = seat();
    const [first, second, later] = [await park(owner, "one"), await park(owner, "two"), await park(owner, "later")];
    due(first!.jobId);
    due(second!.jobId);
    await deps.watchdogScheduler!.runTickNow();
    expect(sends).toHaveLength(1);
    expect(sends[0]!.text).not.toContain(later!.qitemId);
    expect(deps.watchdogJobsRepo!.getByIdOrThrow(later!.jobId).state).toBe("active");
    due(later!.jobId);
    await deps.watchdogScheduler!.runTickNow();
    expect(sends).toHaveLength(2);
    expect(sends[1]!.text).toBe(`[OpenRig watchdog scheduler · policy: periodic-reminder · job: ${later!.jobId}]\n`
      + `Wake timer fired for parked qitem ${later!.qitemId}. Resume the recorded continuation and update the row.`);
  });

  it("sends a lone tracked reminder without a repeat-delivery warning", async () => {
    const owner = seat();
    const only = await park(owner, "alone");
    due(only.jobId);
    await deps.watchdogScheduler!.runTickNow();
    expect(sends).toEqual([{ session: owner, text: `[OpenRig watchdog scheduler · policy: periodic-reminder · job: ${only.jobId}]\n`
      + `Wake timer fired for parked qitem ${only.qitemId}. Resume the recorded continuation and update the row.` }]);
    expect(disposition(only.jobId, only.qitemId)).toMatchObject({ state: "terminal", terminalReason: "park_timer_fired_once", deliveryStatus: "ok" });
  });

  it("keeps a custom-message timer's own send, and leaves stale and generation-bound jobs to their existing dispositions", async () => {
    const owner = seat();
    const [a, b] = [await park(owner, "a"), await park(owner, "b")];
    // A custom instruction is never merged into a digest.
    const custom = await deps.queueRepo.create({ sourceSession: "orch@rig", destinationSession: owner, body: "custom", nudge: false } as never) as unknown as { qitemId: string };
    deps.queueRepo.update({ qitemId: custom.qitemId, actorSession: owner, state: "blocked", blockedOn: "external:wait",
      transitionNote: "parked", wakeAfterSeconds: 600, wakeMessage: "Check the release notes first." } as never);
    const customJob = deps.queueRepo.getParkWakeStatus(custom.qitemId)!.ref;
    // Legacy residue: a timer whose row has already left its park, with nothing left to retire it.
    const stale = await park(owner, "stale");
    db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id = ?").run(stale.qitemId);
    // A reminder armed for an earlier occupant of the seat.
    const bound = deps.watchdogJobsRepo!.register({
      policy: "periodic-reminder", targetSession: owner, intervalSeconds: 600, registeredBySession: owner,
      specYaml: `policy: periodic-reminder\ntarget:\n  session: ${JSON.stringify(owner)}\nmessage: "for the previous occupant"\n`,
      targetGenerationUuid: "an-earlier-occupant",
    } as never);
    expect(deps.sessionRegistry.currentOccupantGenerationForSession(owner)).not.toBeNull();
    for (const jobId of [a.jobId, b.jobId, customJob, stale.jobId, bound.jobId]) due(jobId);
    await deps.watchdogScheduler!.runTickNow();
    const texts = sends.filter((s) => s.session === owner).map((s) => s.text);
    expect(texts).toHaveLength(2);
    expect(texts.filter((t) => t.includes(a.qitemId) && t.includes(b.qitemId))).toHaveLength(1);
    expect(texts.filter((t) => t.includes("Check the release notes first.") && !t.includes(a.qitemId))).toHaveLength(1);
    expect(texts.join("\n")).not.toContain(stale.qitemId);
    expect(texts.join("\n")).not.toContain("for the previous occupant");
    expect(deps.watchdogJobsRepo!.getByIdOrThrow(stale.jobId)).toMatchObject({ state: "terminal", terminalReason: "park_timer_target_terminal" });
    expect(deps.watchdogHistoryLog!.listForJob(bound.jobId, 1)[0]).toMatchObject({ outcome: "skipped", skipReason: "target_generation_mismatch" });
  });

  it.each([
    ["delivered", () => ({ ok: true, verified: true })],
    ["failed", () => ({ ok: false, error: "pane gone" })],
    ["uncertain (it timed out)", () => ({ ok: false, error: "timeout: send-keys did not return" })],
    ["retained by the typing guard", () => ({ ok: true, outcome: "retained", outboxIds: ["guard-1"] })],
  ])("accounts a digest that was %s to every member exactly as a lone reminder's own attempt", async (_label, answer) => {
    reply = answer as never;
    const alone = seat();
    const lone = await park(alone, "alone");
    due(lone.jobId);
    await deps.watchdogScheduler!.runTickNow();
    const expected = disposition(lone.jobId, lone.qitemId);
    const owner = seat();
    const rows = [await park(owner, "x"), await park(owner, "y")];
    for (const r of rows) due(r.jobId);
    await deps.watchdogScheduler!.runTickNow();
    expect(sends.filter((s) => s.session === owner)).toHaveLength(1);
    for (const r of rows) expect(disposition(r.jobId, r.qitemId)).toEqual(expected);
    // The one attempt is never replayed whole by the next pass.
    await deps.watchdogScheduler!.runTickNow();
    expect(sends.filter((s) => s.session === owner)).toHaveLength(1);
  });

  it("ends unconfirmed digest occurrences without replay and sends only a newly due reminder", async () => {
    const owner = seat();
    const [a, b, c] = [await park(owner, "a"), await park(owner, "b"), await park(owner, "c")];
    due(a!.jobId);
    due(b!.jobId);
    // The send goes out but its outcome never returns: the daemon stops with A and B unaccounted.
    let abandon!: () => void;
    reply = () => new Promise((done) => { abandon = () => done({ ok: false, error: "the process ended" }); });
    const interrupted = new WatchdogScheduler({ jobsRepo: deps.watchdogJobsRepo!, policyEngine: deps.watchdogPolicyEngine! });
    const lost = interrupted.runTickNow();
    await vi.waitFor(() => expect(sends.filter((s) => s.session === owner)).toHaveLength(1));
    expect(sends[0]!.text).toContain(a!.qitemId);
    // The store is reopened by a fresh daemon, where C has fallen due as well.
    const again = await createDaemon({ cmuxFactory: async () => { throw Object.assign(new Error("no socket"), { code: "ENOENT" }); },
      tmuxExec: async () => "", dbPath: process.env.OPENRIG_DB! });
    const later: Array<{ session: string; text: string }> = [];
    vi.spyOn(again.deps.sessionTransport, "send").mockImplementation(async (session: string, text: string) => {
      later.push({ session, text });
      return { sessionName: session, ok: true, verified: true } as never;
    });
    due(c!.jobId);
    await again.deps.watchdogScheduler!.runTickNow();
    expect(later).toHaveLength(1);
    expect(later[0]!.session).toBe(owner);
    expect(later[0]!.text).not.toContain("Delivery may repeat after an unconfirmed attempt.");
    expect(later[0]!.text).toContain(c!.qitemId);
    for (const r of [a!, b!]) {
      expect(later[0]!.text).not.toContain(r.qitemId);
      expect(again.deps.watchdogHistoryLog!.listForJob(r.jobId, 1)[0]).toMatchObject({ deliveryStatus: "failed" });
      expect(again.deps.watchdogHistoryLog!.listForJob(r.jobId, 1)[0]?.evaluationNotes?.nextAction).toContain("unconfirmed");
      expect(again.db.prepare("SELECT delivery_state FROM outbox_entries WHERE audit_pointer=?").get(r.jobId)).toEqual({ delivery_state: "indeterminate" });
      expect(again.deps.queueRepo.getParkWakeStatus(r.qitemId)).toMatchObject({ phase: "fired", deliveryStatus: "failed", live: false });
    }
    for (const r of [a!, b!, c!]) {
      expect(again.deps.watchdogJobsRepo!.getByIdOrThrow(r.jobId)).toMatchObject({ state: "terminal", terminalReason: "park_timer_fired_once" });
    }
    expect(again.deps.watchdogHistoryLog!.listForJob(c!.jobId, 1)[0]).toMatchObject({ deliveryStatus: "ok" });
    again.deps.watchdogScheduler?.stop?.();
    again.db.close();
    // Let the first process's abandoned pass end, so it holds nothing in this file's later tests.
    abandon();
    await lost;
  });

  it("reconciles confirmed members whose accounting failed after a digest send without input replay", async () => {
    const owner = seat();
    const [a, b] = [await park(owner, "a"), await park(owner, "b")];
    due(a.jobId);
    due(b.jobId);
    const original = deps.queueRepo.recordWatchdogWakeAttempt.bind(deps.queueRepo);
    const spy = vi.spyOn(deps.queueRepo, "recordWatchdogWakeAttempt").mockImplementationOnce(() => { throw new Error("accounting interrupted"); });
    await deps.watchdogScheduler!.runTickNow();
    spy.mockImplementation(original);
    expect(sends.filter((s) => s.session === owner)).toHaveLength(1);
    // B is still due; its confirmed occurrence repairs accounting without repeating terminal input.
    expect(deps.watchdogJobsRepo!.getByIdOrThrow(b.jobId).state).toBe("active");
    due(b.jobId);
    await deps.watchdogScheduler!.runTickNow();
    expect(sends.filter((s) => s.session === owner)).toHaveLength(1);
    expect(sends.filter((s) => s.session === owner)[0]!.text).toContain(b.qitemId);
    expect(disposition(a.jobId, a.qitemId)).toMatchObject({ state: "terminal", terminalReason: "park_timer_fired_once", deliveryStatus: "ok", wakePhase: "fired" });
    expect(disposition(b.jobId, b.qitemId)).toMatchObject({ state: "terminal", terminalReason: "park_timer_fired_once", deliveryStatus: "ok", wakePhase: "fired" });
  });

  it("re-checks eligibility at the send: a timer another row attached to meanwhile keeps its ordinary send", async () => {
    const owner = seat();
    const [a, b, c] = [await park(owner, "a"), await park(owner, "b"), await park(owner, "c")];
    for (const r of [a, b, c]) due(r.jobId);
    const engine = deps.watchdogPolicyEngine!;
    const flush = engine.deliverHeldReminders.bind(engine);
    let attached = "";
    vi.spyOn(engine, "deliverHeldReminders").mockImplementationOnce(async (...args) => {
      // Between the hold and the send, another parked row attaches to A's watchdog.
      const other = await deps.queueRepo.create({ sourceSession: "orch@rig", destinationSession: owner, body: "attached", nudge: false } as never) as unknown as { qitemId: string };
      deps.queueRepo.update({ qitemId: other.qitemId, actorSession: owner, state: "blocked", blockedOn: "external:wait",
        transitionNote: "attach", wakeWatchdogId: a.jobId } as never);
      attached = other.qitemId;
      return flush(...args);
    });
    await deps.watchdogScheduler!.runTickNow();
    const texts = sends.filter((s) => s.session === owner).map((s) => s.text);
    expect(texts).toHaveLength(2);
    const digest = texts.find((t) => t.includes("parked rows"))!;
    expect(digest).toContain(b.qitemId);
    expect(digest).toContain(c.qitemId);
    expect(digest).not.toContain(a.qitemId);
    expect(texts).toContain(`[OpenRig watchdog scheduler · policy: periodic-reminder · job: ${a.jobId}]\n`
      + `Wake timer fired for parked qitem ${a.qitemId}. Resume the recorded continuation and update the row.`);
    expect(deps.queueRepo.getParkWakeStatus(attached)).toMatchObject({ phase: "fired" });
  });

  it("a held reminder paused, or paused and resumed, before the flush isn't sent and keeps the resume's boundary (#5132)", async () => {
    const owner = seat();
    const [a, b, c] = [await park(owner, "a"), await park(owner, "b"), await park(owner, "c")];
    for (const r of [a, b, c]) due(r.jobId);
    const engine = deps.watchdogPolicyEngine!;
    const jobs = deps.watchdogJobsRepo!;
    const flush = engine.deliverHeldReminders.bind(engine);
    const resumedAt = new Date(Date.now() + 1000).toISOString();
    vi.spyOn(engine, "deliverHeldReminders").mockImplementationOnce(async (...args) => {
      jobs.pause(a.jobId, new Date().toISOString(), null, null);
      jobs.resume(a.jobId, resumedAt);
      jobs.pause(b.jobId, new Date().toISOString(), null, null);
      return flush(...args);
    });
    await deps.watchdogScheduler!.runTickNow();
    const texts = sends.filter((s) => s.session === owner).map((s) => s.text);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain(c.qitemId);
    expect(texts[0]).not.toContain(a.qitemId);
    expect(texts[0]).not.toContain(b.qitemId);
    expect(jobs.getByIdOrThrow(a.jobId)).toMatchObject({ state: "active", pausedAt: null, lastEvaluationAt: resumedAt });
    expect(jobs.getByIdOrThrow(b.jobId)).toMatchObject({ state: "active" });
    expect(jobs.getByIdOrThrow(b.jobId).pausedAt).not.toBeNull();
    expect(deps.watchdogHistoryLog!.listForJob(a.jobId, 1)).toEqual([]);
    expect(deps.watchdogHistoryLog!.listForJob(b.jobId, 1)).toEqual([]);
  });

  it("stops between seats at shutdown: the send in flight finishes and is accounted, and later seats stay due", async () => {
    const [first, second] = [seat(), seat()];
    const rows = [await park(first, "f1"), await park(first, "f2"), await park(second, "s1"), await park(second, "s2")];
    for (const r of rows) due(r.jobId);
    const scheduler = new WatchdogScheduler({ jobsRepo: deps.watchdogJobsRepo!, policyEngine: deps.watchdogPolicyEngine!,
      setTimer: () => ({}) as NodeJS.Timeout, clearTimer: () => {} });
    scheduler.start();
    let release!: () => void;
    reply = () => new Promise((done) => { release = () => done({ ok: true, verified: true }); });
    const pass = scheduler.runTickNow();
    await vi.waitFor(() => expect(sends).toHaveLength(1));
    const stopping = scheduler.stop();
    release();
    await pass;
    await stopping;
    expect(sends.map((s) => s.session)).toEqual([first]);
    for (const r of rows.slice(0, 2)) expect(deps.watchdogJobsRepo!.getByIdOrThrow(r.jobId).state).toBe("terminal");
    for (const r of rows.slice(2)) {
      expect(deps.watchdogJobsRepo!.getByIdOrThrow(r.jobId).state).toBe("active");
      expect(deps.watchdogHistoryLog!.listForJob(r.jobId, 1)).toEqual([]);
    }
  });

  /** Attach another parked row to a timer, which makes it shared and no longer eligible for a digest. */
  async function attachTo(owner: string, jobId: string) {
    const other = await deps.queueRepo.create({ sourceSession: "orch@rig", destinationSession: owner, body: "attached", nudge: false } as never) as unknown as { qitemId: string };
    deps.queueRepo.update({ qitemId: other.qitemId, actorSession: owner, state: "blocked", blockedOn: "external:wait",
      transitionNote: "attach", wakeWatchdogId: jobId } as never);
  }

  it("re-checks the remaining members after each lone send in a seat's group, before the next send", async () => {
    const owner = seat();
    const [a, b, c] = [await park(owner, "a"), await park(owner, "b"), await park(owner, "c")];
    for (const r of [a, b, c]) due(r.jobId);
    const engine = deps.watchdogPolicyEngine!;
    const flush = engine.deliverHeldReminders.bind(engine);
    vi.spyOn(engine, "deliverHeldReminders").mockImplementationOnce(async (...args) => {
      await attachTo(owner, b.jobId); // B is shared before the flush, so it goes alone first.
      return flush(...args);
    });
    let firstSend = true;
    reply = async () => {
      // A is shared while this seat's first send (B's) is in flight. Other seats' due reminders may go first.
      if (firstSend && sends.at(-1)?.session === owner) { firstSend = false; await attachTo(owner, a.jobId); }
      return { ok: true, verified: true };
    };
    await deps.watchdogScheduler!.runTickNow();
    const texts = sends.filter((s) => s.session === owner).map((s) => s.text);
    const lone = (r: { jobId: string; qitemId: string }) => `[OpenRig watchdog scheduler · policy: periodic-reminder · job: ${r.jobId}]\n`
      + `Wake timer fired for parked qitem ${r.qitemId}. Resume the recorded continuation and update the row.`;
    expect(texts).toEqual([lone(b), lone(a), lone(c)]);
  });

  it("honours a stop at every send within a seat: the send in flight is accounted, the rest stay due", async () => {
    const owner = seat();
    const [a, b, c] = [await park(owner, "a"), await park(owner, "b"), await park(owner, "c")];
    for (const r of [a, b, c]) due(r.jobId);
    const engine = deps.watchdogPolicyEngine!;
    const flush = engine.deliverHeldReminders.bind(engine);
    vi.spyOn(engine, "deliverHeldReminders").mockImplementationOnce(async (...args) => {
      await attachTo(owner, b.jobId);
      return flush(...args);
    });
    const scheduler = new WatchdogScheduler({ jobsRepo: deps.watchdogJobsRepo!, policyEngine: engine,
      setTimer: () => ({}) as NodeJS.Timeout, clearTimer: () => {} });
    scheduler.start();
    let release!: () => void;
    reply = () => new Promise((done) => { release = () => done({ ok: true, verified: true }); });
    const pass = scheduler.runTickNow();
    await vi.waitFor(() => expect(sends).toHaveLength(1));
    const stopping = scheduler.stop();
    release();
    await pass;
    await stopping;
    expect(sends).toHaveLength(1);
    expect(sends[0]!.text).toContain(`job: ${b.jobId}]`);
    expect(deps.watchdogJobsRepo!.getByIdOrThrow(b.jobId).state).toBe("terminal");
    for (const r of [a, c]) {
      expect(deps.watchdogJobsRepo!.getByIdOrThrow(r.jobId).state).toBe("active");
      expect(deps.watchdogHistoryLog!.listForJob(r.jobId, 1)).toEqual([]);
    }
  });
});

describe("a park wake shows the park's recorded continuation", () => {
  const header = (jobId: string) => `[OpenRig watchdog scheduler · policy: periodic-reminder · job: ${jobId}]\n`;
  // Earlier tests leave other seats' reminders due on purpose, so each test reads only its own seat's sends.
  const to = (owner: string) => sends.filter((s) => s.session === owner);
  const guidance = "Check the row's current state and blocker first, then resume only that recorded work and record the "
    + "outcome, or park it again with a wake. Work already done is recorded, not repeated.";

  /** A row parked with an ordinary `--wake-after` timer and a recorded continuation, as `rig queue block --continuation` writes it. */
  async function parkWith(owner: string, summary: string, continuation: string, extra: Record<string, unknown> = {}) {
    const row = await deps.queueRepo.create({ sourceSession: "orch@rig", destinationSession: owner, body: `work ${++seq}`, summary, nudge: false } as never) as unknown as { qitemId: string };
    deps.queueRepo.update({ qitemId: row.qitemId, actorSession: owner, state: "blocked", blockedOn: "external:wait",
      transitionNote: `continuation: ${continuation}`, wakeAfterSeconds: 600, ...extra } as never);
    return { qitemId: row.qitemId, jobId: deps.queueRepo.getParkWakeStatus(row.qitemId)!.ref };
  }

  it("a lone wake carries the preview and how to act on it, and its history records what went", async () => {
    const owner = seat();
    const r = await parkWith(owner, "rebase", "Rebase onto main, then hand off to the planner with the new head.");
    due(r.jobId);
    await deps.watchdogScheduler!.runTickNow();
    const text = `Wake timer fired for parked qitem ${r.qitemId}. Resume the recorded continuation and update the row.\n`
      + "Recorded continuation: Rebase onto main, then hand off to the planner with the new head.\n" + guidance;
    expect(to(owner)).toEqual([{ session: owner, text: header(r.jobId) + text }]);
    expect(deps.watchdogHistoryLog!.listForJob(r.jobId, 1)[0]!.deliveryMessage).toBe(text);
    expect(disposition(r.jobId, r.qitemId)).toMatchObject({ state: "terminal", terminalReason: "park_timer_fired_once", deliveryStatus: "ok" });
  });

  it("flattens a multi-line continuation and cuts a long one at 300 characters, saying so and how to read the rest", async () => {
    const owner = seat();
    const long = "First check the CI run.\nThen:\n  - rebase\n  - push\n" + "x".repeat(400);
    const r = await parkWith(owner, "long", long);
    due(r.jobId);
    await deps.watchdogScheduler!.runTickNow();
    const flat = long.replace(/\s+/g, " ").trim();
    expect(to(owner)[0]!.text).toContain(`Recorded continuation (the first 300 of ${flat.length} characters; read the rest with `
      + `rig queue show ${r.qitemId} --full): ${flat.slice(0, 300)}…\n${guidance}`);
    expect(to(owner)[0]!.text).not.toContain(flat.slice(0, 301));
  });

  it("shows only the current park's continuation, never an earlier park's", async () => {
    const owner = seat();
    const r = await parkWith(owner, "replanned", "the old plan");
    deps.queueRepo.update({ qitemId: r.qitemId, actorSession: owner, state: "in-progress", transitionNote: "resumed" } as never);
    deps.queueRepo.update({ qitemId: r.qitemId, actorSession: owner, state: "blocked", blockedOn: "external:wait",
      transitionNote: "parked again", wakeAfterSeconds: 600 } as never);
    const jobId = deps.queueRepo.getParkWakeStatus(r.qitemId)!.ref;
    due(jobId);
    await deps.watchdogScheduler!.runTickNow();
    expect(to(owner)).toEqual([{ session: owner, text: header(jobId)
      + `Wake timer fired for parked qitem ${r.qitemId}. Resume the recorded continuation and update the row.` }]);

    sends.length = 0;
    deps.queueRepo.update({ qitemId: r.qitemId, actorSession: owner, state: "in-progress", transitionNote: "resumed" } as never);
    deps.queueRepo.update({ qitemId: r.qitemId, actorSession: owner, state: "blocked", blockedOn: "external:wait",
      transitionNote: "continuation: the new plan", wakeAfterSeconds: 600 } as never);
    const next = deps.queueRepo.getParkWakeStatus(r.qitemId)!.ref;
    due(next);
    await deps.watchdogScheduler!.runTickNow();
    expect(to(owner)[0]!.text).toContain("Recorded continuation: the new plan");
    expect(to(owner)[0]!.text).not.toContain("the old plan");
  });

  it("a digest carries each row's preview; a row without one keeps its line, and every member is accounted", async () => {
    const owner = seat();
    const [a, b] = [await parkWith(owner, "first", "Hand the head to the planner."), await park(owner, "second")];
    for (const r of [a, b]) due(r.jobId);
    await deps.watchdogScheduler!.runTickNow();
    expect(to(owner)).toHaveLength(1);
    const text = to(owner)[0]!.text;
    expect(text).toContain(`- ${a.qitemId} — first\n  Recorded continuation: Hand the head to the planner.`);
    expect(text).toContain(`- ${b.qitemId} — second\n`);
    expect(text.endsWith(guidance)).toBe(true);
    for (const r of [a, b]) {
      expect(disposition(r.jobId, r.qitemId)).toMatchObject({ state: "terminal", outcome: "sent", deliveryStatus: "ok", wakePhase: "fired" });
      const [history] = deps.watchdogHistoryLog!.listForJob(r.jobId, 1);
      expect(history!.evaluationNotes).toMatchObject({ digestSize: 2 });
      expect(history!.deliveryMessage).toMatch(new RegExp(`^- ${r.qitemId} — `));
    }
  });

  it("keeps an explicit wake message verbatim, with no preview, and out of the digest", async () => {
    const owner = seat();
    const [a, b] = [await park(owner, "a"), await park(owner, "b")];
    const custom = await parkWith(owner, "custom", "a recorded plan", { wakeMessage: "Check the release notes first." });
    for (const r of [a, b, custom]) due(r.jobId);
    await deps.watchdogScheduler!.runTickNow();
    const texts = sends.filter((s) => s.session === owner).map((s) => s.text);
    expect(texts).toHaveLength(2);
    expect(texts).toContain(header(custom.jobId) + "Check the release notes first.");
    expect(texts.join("\n")).not.toContain("a recorded plan");
  });

  it("leaves a plain reminder that isn't a park unchanged", async () => {
    const owner = seat();
    const plain = deps.watchdogJobsRepo!.register({
      policy: "periodic-reminder", targetSession: owner, intervalSeconds: 600, registeredBySession: owner,
      specYaml: `policy: periodic-reminder\ntarget:\n  session: ${JSON.stringify(owner)}\nmessage: "check the dashboard"\n`,
    } as never);
    due(plain.jobId);
    await deps.watchdogScheduler!.runTickNow();
    expect(sends.filter((s) => s.session === owner).map((s) => s.text)).toEqual([header(plain.jobId) + "check the dashboard"]);
  });
});
