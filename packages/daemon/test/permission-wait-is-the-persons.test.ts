// A seat stopped at a permission prompt is waiting on the person, not stuck. The wake ladder's alert for it says so, asks
// whoever holds it to tell the person rather than answer, and carries the seat's own claimed work, so the stuck sweep leaves
// that work to the alert instead of calling it stalled. Once the prompt reads clear, the alert retires and the sweep takes
// the work back. A real queue and SQLite store; only the prompt reading is supplied.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { QueueRepository, type QueueItem } from "../src/domain/queue-repository.js";
import { QueueWakeRepository } from "../src/domain/queue-wake-repository.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OPENRIG_SENDER } from "../src/lib/pane-envelope.js";
import { runWakeLadderTick, PROMPT_ALERT_TAG } from "../src/domain/queue-wake-ladder.js";
import { runStuckSweep, createStuckSweepStatus } from "../src/domain/queue-stuck-sweep.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SEAT = "dev-review@starter";
const LEAD = "dev-build@starter";

describe("a permission prompt is the person's to answer", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let needsInput: { count: number; reason: string | null };

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    needsInput = { count: 1, reason: "permission_prompt" };
    repo.attachActivityReader(() => ({ activity: "idle", needsInput, decidedBy: "self-report" }) as never);
  });
  afterEach(() => db.close());

  /** Work the lead handed the seat, claimed an hour ago with nothing since: past the stall threshold. */
  async function claimedWork(): Promise<QueueItem> {
    const row = await repo.create({ sourceSession: LEAD, destinationSession: SEAT, body: "review the change", nudge: false });
    repo.claim({ qitemId: row.qitemId, destinationSession: SEAT });
    const past = new Date(Date.now() - 60 * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET claimed_at = ?, ts_created = ? WHERE qitem_id = ?").run(past, past, row.qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(past, row.qitemId);
    return row;
  }

  const prompt = (state: "blocked" | "clear") => () => [{ destination: SEAT, episode: "e1", state,
    observedAt: new Date().toISOString(), evidenceRef: "permission hook" }];
  const ladder = (state: "blocked" | "clear") => {
    repo.attachPermissionPromptReader(prompt(state));
    return runWakeLadderTick({ db, queueRepo: repo, resolveOrchestrator: () => LEAD,
    readPermissionPrompts: prompt(state), attemptWake: async () => "failed:inert", retryIntervalSeconds: 300, retryCap: 3,
    unconfirmedWindowMinutes: 30, swapGraceSeconds: 0, log: () => {} });
  };
  const sweep = () => runStuckSweep({ db, queueRepo: repo, status: createStuckSweepStatus(), resolveOrchestrator: () => LEAD,
    unclaimedAgeMinutes: 60, log: () => {}, isRegisteredHost: () => false });
  const alerts = () => repo.list({ limit: 500 }).filter(r => (r.tags ?? []).includes(PROMPT_ALERT_TAG)
    && (r.tags ?? []).includes(`prompt-destination:${SEAT}`));
  const sweepFindingsFor = (qitemId: string) => repo.list({ limit: 500 })
    .filter(r => (r.tags ?? []).includes(`stuck-sweep:stalled-after-claim:${qitemId}`));

  it("its alert asks the person while current permission evidence keeps claimed work out of the sweep", async () => {
    const work = await claimedWork();
    await ladder("blocked");
    const [alert] = alerts();
    expect(alert).toBeDefined();
    // The seat's lead holds it, as before, to tell the person; never the prompted seat itself.
    expect(alert!.destinationSession).toBe(LEAD);
    expect(alert!.summary).toMatch(/^Waiting on the person: Seat dev-review@starter is waiting on the person at a permission prompt/);
    expect(alert!.body).toContain("WAITING ON THE PERSON (a permission prompt)");
    expect(alert!.body).toContain("Tell them what it asks; don't answer it for them.");
    expect(alert!.body).not.toContain("WAKE ESCALATION");
    expect(repo.waitingView(work.qitemId)?.nextBackstop.mechanism).toBe("waiting on the person at a permission prompt");

    const result = await sweep();
    expect(result.findings.filter(f => f.qitemId === work.qitemId && f.action === "created")).toEqual([]);
    expect(sweepFindingsFor(work.qitemId)).toEqual([]);
  });

  it.each(["pending", "in-progress", "blocked"] as const)("a permission prompt updates an existing %s alert without replacing its history", async state => {
    const alert = await repo.create({ sourceSession: OPENRIG_SENDER, destinationSession: LEAD,
      body: "Earlier choice alert body", summary: "Wake escalation: a choice waits",
      tags: [PROMPT_ALERT_TAG, `prompt-destination:${SEAT}`], nudge: false });
    db.prepare("UPDATE queue_items SET state = ?, last_nudge_result = ? WHERE qitem_id = ?")
      .run(state, "delivered:original-receipt", alert.qitemId);
    await ladder("blocked");
    const updated = repo.getById(alert.qitemId)!;
    expect(updated.summary).toMatch(/^Waiting on the person:/);
    expect(updated.body).toBe("Earlier choice alert body");
    expect(updated.lastNudgeResult).toBe("delivered:original-receipt");
    const notes = repo.listTransitions(alert.qitemId);
    expect(notes.some(note => note.transitionNote?.includes("Tell them what it asks; don't answer it for them."))).toBe(true);
    await ladder("blocked");
    const next = repo.listTransitions(alert.qitemId);
    expect(next.filter(note => note.transitionNote?.includes("Tell them what it asks; don't answer it for them."))).toHaveLength(1);
  });


  it.each(["parked-external", "parked-row", "claimed"] as const)("guidance preserves an owner's %s gate and wake", async disposition => {
    const alert = await repo.create({ sourceSession: LEAD, destinationSession: LEAD,
      body: "Earlier choice alert body", summary: "A choice waits",
      tags: [PROMPT_ALERT_TAG, `prompt-destination:${SEAT}`], nudge: false });
    const blocker = disposition === "parked-external" ? "external:person-answer"
      : (await repo.create({ sourceSession: LEAD, destinationSession: LEAD, body: "Wait for the person's reply", nudge: false })).qitemId;
    await repo.update({ qitemId: alert.qitemId, actorSession: LEAD, state: "blocked",
      blockedOn: blocker, wakeAfterSeconds: 90, transitionNote: "Owner will revisit the prompt" });
    const wakes = new QueueWakeRepository(db);
    const jobs = new WatchdogJobsRepository(db);
    if (disposition === "claimed") repo.claim({ qitemId: alert.qitemId, destinationSession: LEAD });
    const before = repo.getById(alert.qitemId)!;
    const wake = wakes.getStatus(alert.qitemId);
    expect(wake?.ref).toBeTruthy();
    const job = jobs.getById(wake!.ref);
    const gate = repo.retainedClaimBlocker(alert.qitemId);
    if (disposition === "claimed") expect(gate).toBe(blocker);
    await ladder("blocked");
    const after = repo.getById(alert.qitemId)!;
    expect(after.summary).toBe(before.summary);
    expect(after.evidenceRef).toBe("permission hook");
    expect(after.state).toBe(before.state);
    expect(after.blockedOn).toBe(before.blockedOn);
    expect(wakes.getStatus(alert.qitemId)).toEqual(wake);
    expect(jobs.getById(wake!.ref)).toEqual(job);
    expect(repo.retainedClaimBlocker(alert.qitemId)).toBe(gate);
  });

  it.each([
    ["Person will answer after lunch", undefined],
    ["Wake escalation: owner will answer after lunch", "Owner changed the title"],
    ["Wake escalation: a choice waits", undefined],
  ])("keeps the owner's title %s before the first permission guidance", async (summary, transitionNote) => {
    const alert = await repo.create({ sourceSession: OPENRIG_SENDER, destinationSession: LEAD,
      body: "Earlier choice alert body", summary: "Wake escalation: a choice waits",
      tags: [PROMPT_ALERT_TAG, `prompt-destination:${SEAT}`], nudge: false });
    await repo.update({ qitemId: alert.qitemId, actorSession: LEAD, summary, transitionNote });
    await ladder("blocked");
    expect(repo.getById(alert.qitemId)).toMatchObject({ summary, body: alert.body, state: alert.state,
      evidenceRef: "permission hook" });
    await ladder("blocked");
    expect(repo.getById(alert.qitemId)!.summary).toBe(summary);
    expect(repo.listTransitions(alert.qitemId).filter(t => t.transitionNote?.includes("Tell them what it asks; don't answer it for them.")))
      .toHaveLength(1);
  });

  it("keeps an owner's title supplied with a park before guidance arrives", async () => {
    const alert = await repo.create({ sourceSession: OPENRIG_SENDER, destinationSession: LEAD,
      body: "Earlier choice alert body", summary: "Wake escalation: a choice waits",
      tags: [PROMPT_ALERT_TAG, `prompt-destination:${SEAT}`], nudge: false });
    const summary = "Wake escalation: owner will answer after lunch";
    await repo.update({ qitemId: alert.qitemId, actorSession: LEAD, state: "blocked", summary,
      blockedOn: "external:person-answer", wakeAfterSeconds: 90, transitionNote: "Park until the person replies" });
    const wake = new QueueWakeRepository(db).getStatus(alert.qitemId);
    await ladder("blocked");
    expect(repo.getById(alert.qitemId)).toMatchObject({ summary, state: "blocked", blockedOn: "external:person-answer" });
    expect(new QueueWakeRepository(db).getStatus(alert.qitemId)).toEqual(wake);
    expect(repo.listTransitions(alert.qitemId).filter(t => t.transitionNote?.includes("Tell them what it asks; don't answer it for them.")))
      .toHaveLength(1);
  });

  it("does not treat an authored generated-looking title as the ladder's title", async () => {
    const alert = await repo.create({ sourceSession: LEAD, destinationSession: LEAD,
      body: "Owner's alert", summary: "Wake escalation: owner will answer after lunch",
      tags: [PROMPT_ALERT_TAG, `prompt-destination:${SEAT}`], nudge: false });
    await ladder("blocked");
    expect(repo.getById(alert.qitemId)!.summary).toBe(alert.summary);
    expect(repo.listTransitions(alert.qitemId).some(t => t.transitionNote?.includes("Tell them what it asks; don't answer it for them."))).toBe(true);
  });

  it("does not repeat permission guidance or undo the owner's later title", async () => {
    const alert = await repo.create({ sourceSession: LEAD, destinationSession: LEAD,
      body: "Earlier choice alert body", summary: "A choice waits",
      tags: [PROMPT_ALERT_TAG, `prompt-destination:${SEAT}`], nudge: false });
    await ladder("blocked");
    await repo.update({ qitemId: alert.qitemId, actorSession: LEAD, summary: "Person will answer after lunch" });
    await ladder("blocked");
    expect(repo.getById(alert.qitemId)!.summary).toBe("Person will answer after lunch");
    expect(repo.listTransitions(alert.qitemId).filter(t => t.transitionNote?.includes("Tell them what it asks; don't answer it for them.")))
      .toHaveLength(1);
  });

  it.each(["stalled-after-claim", "overdue-claim"] as const)("keeps an existing %s finding through a temporary permission wait", async kind => {
    needsInput = { count: 0, reason: null };
    repo.attachPermissionPromptReader(prompt("clear"));
    const work = await claimedWork();
    db.prepare("UPDATE queue_items SET state = 'in-progress', closure_required_at = ? WHERE qitem_id = ?")
      .run(kind === "overdue-claim" ? new Date(Date.now() - 30 * 60_000).toISOString() : null, work.qitemId);
    // A recent heartbeat leaves only the deadline overdue, so the stall candidate does not replace it.
    if (kind === "overdue-claim") db.prepare("UPDATE queue_items SET last_heartbeat = ? WHERE qitem_id = ?")
      .run(new Date().toISOString(), work.qitemId);
    const first = await sweep();
    const created = first.findings.find(f => f.qitemId === work.qitemId && f.kind === kind && f.action === "created");
    expect(created, JSON.stringify(first)).toBeDefined();
    const id = created!.findingQitemId!;
    const original = repo.getById(id)!;

    needsInput = { count: 1, reason: "permission_prompt" };
    repo.attachPermissionPromptReader(prompt("blocked"));
    const held = await sweep();
    expect(held.outcome).not.toBe("failed");
    expect(repo.getById(id)?.state).toBe(original.state);
    expect(held.findings.some(f => f.findingQitemId === id && f.action === "closed")).toBe(false);

    needsInput = { count: 0, reason: null };
    repo.attachPermissionPromptReader(prompt("clear"));
    const resumed = await sweep();
    expect(resumed.outcome).not.toBe("failed");
    expect(repo.getById(id)?.state).toBe(original.state);
    expect(repo.list({ limit: 500 }).filter(r => r.tags?.includes(`stuck-sweep:${kind}:${work.qitemId}`)))
      .toHaveLength(1);

    await repo.update({ qitemId: work.qitemId, actorSession: SEAT, state: "done", closureReason: "no-follow-on" });
    repo.attachPermissionPromptReader(prompt("blocked"));
    await sweep();
    expect(repo.getById(id)?.state).toBe("done");
  });

  it("once the prompt reads clear, the alert retires and the sweep takes the work back", async () => {
    const work = await claimedWork();
    await ladder("blocked");
    const [alert] = alerts();
    expect(alert).toBeDefined();

    needsInput = { count: 0, reason: null };
    await ladder("clear");
    expect(repo.getById(alert!.qitemId)?.state).toBe("done");
    // The retired alert no longer holds the seat's own work: a stall after the answer is ordinary stuck work.
    expect(repo.getById(alert!.qitemId)?.tags).not.toContain(`recovery-for:${work.qitemId}`);

    const result = await sweep();
    expect(result.findings).toContainEqual(expect.objectContaining({ kind: "stalled-after-claim", qitemId: work.qitemId, action: "created" }));
  });
});
