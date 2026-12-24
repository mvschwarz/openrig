// #331 items 2-4: a stall on a claimed row reaches its owner first, with the evidence it needs; an owner that can't act
// (waiting on a person, missing) sends it to the claim's parent route at once; an unanswered one moves there once, after
// the ladder's suppression window; a folded row stays real work; and "busy" holds a claim only up to a ceiling.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { QueueRepository, type QueueItem } from "../src/domain/queue-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { derivePickup, WORKING_ACTIVITY_CEILING_MINUTES, type PickupFacts } from "../src/domain/queue-pickup.js";
import { WORKFLOW_STEP_STUCK_THRESHOLD_SECONDS } from "../src/domain/workflow-deadline.js";
import type { SeatEvidence } from "../src/domain/seat-evidence.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const sweepMod = () => import("../src/domain/queue-stuck-sweep.js");

describe("#331 stall findings reach a capable owner first", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let activity: { activity: string; needsInput: { count: number; reason: string | null } };

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    // The durable wake-intent store the daemon attaches at startup: a handoff's wake is recorded there.
    repo.attachOutbox(new OutboxHandler(db));
    activity = { activity: "idle", needsInput: { count: 0, reason: null } };
    repo.attachActivityReader(() => ({ ...activity, decidedBy: "self-report" }) as never);
  });
  afterEach(() => db.close());

  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

  async function stalledClaim(minutes = 60, dest = "worker@r"): Promise<QueueItem> {
    const row = await repo.create({ sourceSession: "sender@r", destinationSession: dest, body: "work", nudge: false });
    repo.claim({ qitemId: row.qitemId, destinationSession: dest });
    db.prepare("UPDATE queue_items SET claimed_at = ?, ts_created = ? WHERE qitem_id = ?").run(minutesAgo(minutes), minutesAgo(minutes + 1), row.qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(minutesAgo(minutes), row.qitemId);
    return row;
  }

  const evidence = (): SeatEvidence => ({
    heldMessages: 2,
    context: {
      availability: "known", reason: null, source: "claude_statusline_json", usedPercentage: 41, remainingPercentage: 59,
      contextWindowSize: null, totalInputTokens: null, totalOutputTokens: null, currentUsage: null, transcriptPath: null,
      sessionId: null, sessionName: "worker@r", sampledAt: "2026-11-29T06:00:00.000Z", fresh: true,
    } as never,
  });

  async function sweep(overrides: Record<string, unknown> = {}) {
    const mod = await sweepMod();
    return mod.runStuckSweep({
      db, queueRepo: repo, status: mod.createStuckSweepStatus(), resolveOrchestrator: () => "orch@r",
      unclaimedAgeMinutes: 60, log: () => {}, isRegisteredHost: () => false, ladderSuppressionMinutes: 30,
      resolveRecoveryAgentSeat: () => null, resolveOperatorSeat: () => null, seatEvidence: evidence, ...overrides,
    });
  }

  async function findingsFor(qitemId: string): Promise<QueueItem[]> {
    const mod = await sweepMod();
    return repo.list({ limit: 500 }).filter((i) => (i.tags ?? []).includes(mod.STUCK_SWEEP_FINDING_TAG)
      && (i.tags ?? []).includes(`recovery-for:${qitemId}`));
  }
  const open = (rows: QueueItem[]) => rows.filter((r) => ["pending", "in-progress", "blocked"].includes(r.state));
  const ageFinding = (id: string, minutes: number) =>
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(minutesAgo(minutes), id);

  it("a stalled claim's finding goes to its owner, with the held count, a dated context sample and what happens next", async () => {
    const row = await stalledClaim();
    await sweep();
    const [finding] = await findingsFor(row.qitemId);
    expect(finding).toMatchObject({ destinationSession: "worker@r", state: "pending" });
    expect(finding!.body).toContain("- messages held for it: 2 (rig seat held-messages worker@r)");
    expect(finding!.body).toContain("- context: 41% used, 59% remaining, sampled 2026-11-29T06:00:00.000Z from claude_statusline_json");
    expect(finding!.body).toContain(`You hold ${row.qitemId}, so this comes to you first.`);
    expect(finding!.body).toContain(`this finding moves once to orch@r`);
    expect(finding!.body).toContain(`If you're still working on ${row.qitemId}, one note on that row answers this alert.`);
  });

  it("an unanswered finding moves once to the parent route after the bound, and never again", async () => {
    const row = await stalledClaim();
    await sweep();
    const [first] = await findingsFor(row.qitemId);
    // Inside the bound: the owner keeps it.
    ageFinding(first!.qitemId, 29);
    const inside = await sweep();
    expect(inside.findings).toContainEqual(expect.objectContaining({ qitemId: row.qitemId, findingQitemId: first!.qitemId, action: "refreshed" }));
    expect(repo.getById(first!.qitemId)!.destinationSession).toBe("worker@r");

    ageFinding(first!.qitemId, 31);
    const moved = await sweep();
    expect(repo.getById(first!.qitemId)).toMatchObject({ state: "handed-off" });
    const [successor] = open(await findingsFor(row.qitemId));
    expect(successor).toMatchObject({ destinationSession: "orch@r", state: "pending", handedOffFrom: first!.qitemId });
    expect(moved.findings).toContainEqual(expect.objectContaining({ qitemId: row.qitemId, findingQitemId: successor!.qitemId, action: "created" }));
    expect(successor!.tags).toEqual(expect.arrayContaining(["stuck-sweep-finding", `stuck-sweep:stalled-after-claim:${row.qitemId}`]));
    expect(successor!.body).toContain("worker@r didn't answer this finding within 30 min");
    expect(successor!.body).toContain("- messages held for it: 2");
    expect(successor!.body).not.toContain("so this comes to you first");
    const note = repo.transitionLog.listForQitem(first!.qitemId).at(-1)!.transitionNote;
    expect(note).toBe("stuck-sweep: finding moved from worker@r to orch@r: no answer from worker@r within 30 min");

    ageFinding(successor!.qitemId, 120);
    const after = await sweep();
    expect(after.findings).toContainEqual(expect.objectContaining({ qitemId: row.qitemId, findingQitemId: successor!.qitemId, action: "refreshed" }));
    expect(open(await findingsFor(row.qitemId))).toEqual([expect.objectContaining({ qitemId: successor!.qitemId })]);
  });

  it("an answer on the row closes the finding, and nothing moves", async () => {
    const row = await stalledClaim();
    await sweep();
    const [finding] = await findingsFor(row.qitemId);
    ageFinding(finding!.qitemId, 31);
    await repo.update({ qitemId: row.qitemId, actorSession: "worker@r", transitionNote: "still on it: waiting for CI" });
    await sweep();
    expect(repo.getById(finding!.qitemId)).toMatchObject({ state: "done", destinationSession: "worker@r" });
    expect(open(await findingsFor(row.qitemId))).toHaveLength(0);
  });

  it("#5218: a working read doesn't retire the finding for an unmoved claim; unanswered, it moves once, and a note closes it", async () => {
    const row = await stalledClaim();
    await sweep();
    const [finding] = open(await findingsFor(row.qitemId));
    expect(finding).toMatchObject({ destinationSession: "worker@r" });
    // A working read with no queue change (a redrawing pane, a short burst) isn't evidence the claimed work moved.
    activity = { activity: "working", needsInput: { count: 0, reason: null } };
    expect(repo.getById(row.qitemId)!.pickup).toEqual({ state: "working" });
    const working = await sweep();
    expect(working.findings).not.toContainEqual(expect.objectContaining({ findingQitemId: finding!.qitemId, action: "closed" }));
    expect(repo.getById(finding!.qitemId)).toMatchObject({ state: "pending" });
    // Idle again and unanswered past the bound: the same recovery moves once to the parent route; no second finding opens.
    activity = { activity: "idle", needsInput: { count: 0, reason: null } };
    ageFinding(finding!.qitemId, 31);
    await sweep();
    const [moved] = open(await findingsFor(row.qitemId));
    expect(moved).toMatchObject({ destinationSession: "orch@r", handedOffFrom: finding!.qitemId });
    expect(open(await findingsFor(row.qitemId))).toHaveLength(1);
    // The owner's note on the row is the answer: the finding closes on the next pass.
    await repo.update({ qitemId: row.qitemId, actorSession: "worker@r", transitionNote: "still on it" });
    await sweep();
    expect(open(await findingsFor(row.qitemId))).toHaveLength(0);
  });

  it("#5218: a heartbeat on the row after the finding opened also closes it on a working read", async () => {
    const row = await stalledClaim();
    await sweep();
    const [finding] = open(await findingsFor(row.qitemId));
    activity = { activity: "working", needsInput: { count: 0, reason: null } };
    db.prepare("UPDATE queue_items SET last_heartbeat = ? WHERE qitem_id = ?").run(new Date(Date.now() + 1_000).toISOString(), row.qitemId);
    await sweep();
    expect(repo.getById(finding!.qitemId)).toMatchObject({ state: "done" });
  });

  it("#5218: a row transition older than the finding but dated after it (a clock that stepped back) doesn't close it", async () => {
    const row = await stalledClaim();
    await sweep();
    const [finding] = open(await findingsFor(row.qitemId));
    // The row's own transitions all came before the finding's first one, but a backward clock step left them dated later.
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(new Date(Date.now() + 60_000).toISOString(), row.qitemId);
    activity = { activity: "working", needsInput: { count: 0, reason: null } };
    await sweep();
    expect(repo.getById(finding!.qitemId)).toMatchObject({ state: "pending" });
  });

  /** The row's current claim, stalled: claimed `minutes` ago with no change since (its transitions keep their order). */
  const stallCurrentClaim = (qitemId: string, minutes = 60) => {
    db.prepare("UPDATE queue_items SET claimed_at = ? WHERE qitem_id = ?").run(minutesAgo(minutes), qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(minutesAgo(minutes), qitemId);
  };
  const idle = () => { activity = { activity: "idle", needsInput: { count: 0, reason: null } }; };
  const working = () => { activity = { activity: "working", needsInput: { count: 0, reason: null } }; };

  it("#5218: a finding its parent closed after the item was claimed again doesn't cover the new claim's stall", async () => {
    const row = await stalledClaim();
    await sweep();
    const [first] = open(await findingsFor(row.qitemId));
    working();
    await sweep(); // the claim hasn't moved: the finding stays open
    idle();
    ageFinding(first!.qitemId, 31);
    await sweep();
    const [atParent] = open(await findingsFor(row.qitemId));
    expect(atParent).toMatchObject({ destinationSession: "orch@r", handedOffFrom: first!.qitemId });
    // The owner releases the item and claims it again; then the parent closes the old claim's finding.
    repo.unclaim(row.qitemId, "worker@r", "starting over");
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    await repo.update({ qitemId: atParent!.qitemId, actorSession: "orch@r", state: "done", closureReason: "no-follow-on", transitionNote: "seen" });
    // The new claim stalls, with no change on the row since.
    stallCurrentClaim(row.qitemId);
    const result = await sweep();
    const fresh = open(await findingsFor(row.qitemId));
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toMatchObject({ destinationSession: "worker@r" });
    expect([first!.qitemId, atParent!.qitemId]).not.toContain(fresh[0]!.qitemId);
    expect(result.findings).toContainEqual(expect.objectContaining({ qitemId: row.qitemId, findingQitemId: fresh[0]!.qitemId, action: "created" }));
  });

  it("#5218: a finding the sweep closed once the claim moved doesn't cover the next claim's stall either", async () => {
    const row = await stalledClaim();
    await sweep();
    const [first] = open(await findingsFor(row.qitemId));
    working();
    await sweep(); // the claim hasn't moved: the finding stays open
    expect(repo.getById(first!.qitemId)).toMatchObject({ state: "pending" });
    // The owner releases the item and claims it again: the fresh claim isn't stalled, so the next pass closes the finding.
    repo.unclaim(row.qitemId, "worker@r", "starting over");
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    idle();
    await sweep();
    expect(repo.getById(first!.qitemId)).toMatchObject({ state: "done" });
    // The new claim stalls, with no change on the row since.
    stallCurrentClaim(row.qitemId);
    await sweep();
    const fresh = open(await findingsFor(row.qitemId));
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toMatchObject({ destinationSession: "worker@r" });
    expect(fresh[0]!.qitemId).not.toBe(first!.qitemId);
  });

  it("#5218: a failed wake's finding, closed once the item was claimed, doesn't cover that claim's stall", async () => {
    const row = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "work", nudge: false });
    db.prepare("UPDATE queue_items SET last_nudge_attempt = ?, last_nudge_result = 'failed:tmux session not found' WHERE qitem_id = ?")
      .run(minutesAgo(5), row.qitemId);
    await sweep();
    const [wake] = open(await findingsFor(row.qitemId));
    expect(wake!.tags).toContain(`stuck-sweep:undelivered-wake:${row.qitemId}`);
    // The owner claims the item: the next pass closes the failed wake's finding, after that claim.
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    await sweep();
    expect(repo.getById(wake!.qitemId)).toMatchObject({ state: "done" });
    // The claim stalls, with no change on the item since.
    stallCurrentClaim(row.qitemId);
    await sweep();
    const fresh = open(await findingsFor(row.qitemId));
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toMatchObject({ destinationSession: "worker@r" });
    expect(fresh[0]!.tags).toContain(`stuck-sweep:stalled-after-claim:${row.qitemId}`);
  });

  it("#5218: with no new claim, a finding its parent closed still covers the claim it was about", async () => {
    const row = await stalledClaim();
    await sweep();
    const [first] = open(await findingsFor(row.qitemId));
    ageFinding(first!.qitemId, 31);
    await sweep();
    const [atParent] = open(await findingsFor(row.qitemId));
    expect(atParent).toMatchObject({ destinationSession: "orch@r" });
    await repo.update({ qitemId: atParent!.qitemId, actorSession: "orch@r", state: "done", closureReason: "no-follow-on", transitionNote: "seen" });
    // The same claim is still stalled: the parent's disposition stands, and nothing new is made.
    await sweep();
    expect(open(await findingsFor(row.qitemId))).toHaveLength(0);
  });

  it("claiming a finding does not hide an unanswered task after the bound", async () => {
    const row = await stalledClaim();
    await sweep();
    const [finding] = await findingsFor(row.qitemId);
    repo.claim({ qitemId: finding!.qitemId, destinationSession: "worker@r" });
    ageFinding(finding!.qitemId, 31);
    await sweep();
    expect(repo.getById(finding!.qitemId)).toMatchObject({ state: "handed-off" });
    expect(open(await findingsFor(row.qitemId))).toEqual([expect.objectContaining({ destinationSession: "orch@r", handedOffFrom: finding!.qitemId })]);
  });

  it("with no parent route, the finding stays with the owner past the bound, and says so", async () => {
    const row = await stalledClaim();
    await sweep({ resolveOrchestrator: () => null });
    const [finding] = await findingsFor(row.qitemId);
    expect(finding!.body).toContain("No other escalation recipient is available for worker@r, so this finding stays with you.");
    ageFinding(finding!.qitemId, 31);
    await sweep({ resolveOrchestrator: () => null });
    expect(repo.getById(finding!.qitemId)).toMatchObject({ state: "pending", destinationSession: "worker@r" });
  });

  it.each(["stopped", "missing", "needs-input"])("a claimed finding moves immediately when its owner becomes %s", async (condition) => {
    const row = await stalledClaim();
    await sweep();
    const [finding] = await findingsFor(row.qitemId);
    repo.claim({ qitemId: finding!.qitemId, destinationSession: "worker@r" });
    const classify = repo.classifyDestinationOf.bind(repo);
    if (condition === "stopped") vi.spyOn(repo, "classifyDestinationOf").mockImplementation(((dest: string) =>
      dest === "worker@r" ? { class: "unroutable", stopped: true, teaching: "stopped" } : classify(dest)) as never);
    if (condition === "needs-input") activity.needsInput = { count: 1, reason: "permission_prompt" };
    await sweep({ sessionConfirmedMissing: (s: string) => condition === "missing" && s === "worker@r" });
    expect(repo.getById(finding!.qitemId)!.state).toBe("handed-off");
    expect(open(await findingsFor(row.qitemId))).toEqual([expect.objectContaining({ destinationSession: "orch@r" })]);
  });

  it.each(["stalled", "overdue"])("a note between passes resets the unanswered interval for a %s claim", async (kind) => {
    const row = await stalledClaim();
    if (kind === "overdue") {
      activity.activity = "working";
      db.prepare("UPDATE queue_items SET closure_required_at = ? WHERE qitem_id = ?").run(minutesAgo(45), row.qitemId);
    }
    await sweep();
    const [finding] = await findingsFor(row.qitemId);
    ageFinding(finding!.qitemId, 31);
    await repo.update({ qitemId: row.qitemId, actorSession: "worker@r", transitionNote: "answer: still investigating" });
    // The normal five-minute sweep can miss the three-minute pickup grace.
    const answer = repo.transitionLog.listForQitem(row.qitemId).at(-1)!;
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE transition_id = ?").run(minutesAgo(5), answer.transitionId);
    await sweep();
    expect(repo.getById(finding!.qitemId)).toMatchObject({ state: "pending", destinationSession: "worker@r" });
    // A note does not cancel an overdue deadline, nor hide the next genuine silence.
    ageFinding(finding!.qitemId, 65);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE transition_id = ?").run(minutesAgo(31), answer.transitionId);
    await sweep();
    expect(repo.getById(finding!.qitemId)!.state).toBe("handed-off");
  });

  it("a stopped owner without an orchestrator reaches the recovery agent even before any failed wake", async () => {
    const row = await stalledClaim();
    const classify = repo.classifyDestinationOf.bind(repo);
    vi.spyOn(repo, "classifyDestinationOf").mockImplementation(((dest: string) =>
      dest === "worker@r" ? { class: "unroutable", stopped: true, teaching: "stopped" } : classify(dest)) as never);
    await sweep({ resolveOrchestrator: () => null, resolveRecoveryAgentSeat: () => "operator@r", sessionConfirmedMissing: () => false });
    expect(open(await findingsFor(row.qitemId))).toEqual([expect.objectContaining({ destinationSession: "operator@r" })]);
  });

  it("an owner waiting on input without an orchestrator reaches the recovery agent", async () => {
    const row = await stalledClaim();
    activity.needsInput = { count: 1, reason: "permission_prompt" };
    await sweep({ resolveOrchestrator: () => null, resolveRecoveryAgentSeat: () => "operator@r" });
    expect(open(await findingsFor(row.qitemId))).toEqual([expect.objectContaining({ destinationSession: "operator@r" })]);
  });

  it("the unanswered interval and the one move survive repository restart", async () => {
    const row = await stalledClaim();
    await sweep();
    const [finding] = await findingsFor(row.qitemId);
    const restart = () => {
      const bytes = db.serialize();
      db.close();
      db = new Database(bytes);
      repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
      repo.attachOutbox(new OutboxHandler(db));
      repo.attachActivityReader(() => ({ ...activity, decidedBy: "self-report" }) as never);
    };
    ageFinding(finding!.qitemId, 29);
    restart();
    await sweep();
    expect(repo.getById(finding!.qitemId)!.state).toBe("pending");
    ageFinding(finding!.qitemId, 31);
    restart();
    await sweep();
    const [successor] = open(await findingsFor(row.qitemId));
    expect(successor).toMatchObject({ destinationSession: "orch@r", handedOffFrom: finding!.qitemId });
    ageFinding(successor!.qitemId, 120);
    restart();
    await sweep();
    expect(open(await findingsFor(row.qitemId))).toEqual([expect.objectContaining({ qitemId: successor!.qitemId })]);
  });

  it("unknown activity still delivers; high context alone does not route the finding away", async () => {
    repo.attachActivityReader(() => null);
    const row = await stalledClaim();
    await sweep({ seatEvidence: () => ({ ...evidence(), context: { ...evidence().context, usedPercentage: 99, remainingPercentage: 1 } }) });
    expect(open(await findingsFor(row.qitemId))).toEqual([expect.objectContaining({ destinationSession: "worker@r" })]);
  });

  it("an owner waiting on a person can't act on a finding: its parent route gets it at once", async () => {
    activity = { activity: "idle", needsInput: { count: 1, reason: "permission_prompt" } };
    const row = await stalledClaim();
    await sweep();
    const [finding] = await findingsFor(row.qitemId);
    expect(finding).toMatchObject({ destinationSession: "orch@r" });
    expect(finding!.body).toContain("owner needs input: permission_prompt");
  });

  it("an owner-addressed finding moves at once when its owner starts waiting on a person", async () => {
    const row = await stalledClaim();
    await sweep();
    const [first] = await findingsFor(row.qitemId);
    expect(first!.destinationSession).toBe("worker@r");
    activity = { activity: "idle", needsInput: { count: 1, reason: "permission_prompt" } };
    await sweep();
    const [successor] = open(await findingsFor(row.qitemId));
    expect(successor).toMatchObject({ destinationSession: "orch@r", handedOffFrom: first!.qitemId });
    expect(repo.transitionLog.listForQitem(first!.qitemId).at(-1)!.transitionNote)
      .toBe("stuck-sweep: finding moved from worker@r to orch@r: worker@r can't act on it now");
  });

  it("a missing owner's finding goes to its parent route, not the operator agent; past a missing parent, the operator agent", async () => {
    const row = await stalledClaim();
    await sweep({ sessionConfirmedMissing: (s: string) => s === "worker@r", resolveRecoveryAgentSeat: () => "operator@r" });
    const [finding] = await findingsFor(row.qitemId);
    expect(finding).toMatchObject({ destinationSession: "orch@r" });
    expect(finding!.body).toContain("worker@r is confirmed missing (session_missing), so this finding goes to its parent route orch@r");

    const other = await stalledClaim(60, "worker2@r");
    await sweep({ sessionConfirmedMissing: (s: string) => s === "worker2@r" || s === "orch@r", resolveRecoveryAgentSeat: () => "operator@r" });
    const [second] = await findingsFor(other.qitemId);
    expect(second).toMatchObject({ destinationSession: "operator@r" });
  });

  it("a stopped owner's finding goes to its parent route at once, and an owner's open finding moves when it stops", async () => {
    const classify = repo.classifyDestinationOf.bind(repo);
    let stopped = new Set(["worker@r"]);
    const spy = vi.spyOn(repo, "classifyDestinationOf").mockImplementation(((dest: string) => stopped.has(dest)
      ? { class: "unroutable", stopped: true, teaching: `awaiting-pickup: '${dest}' is a stopped seat (recorded reason: fixture).` }
      : classify(dest)) as never);
    try {
      const row = await stalledClaim();
      await sweep();
      const [finding] = await findingsFor(row.qitemId);
      expect(finding).toMatchObject({ destinationSession: "orch@r" });
      expect(finding!.body).toContain("worker@r is a stopped seat, so this finding goes to its parent route orch@r");

      stopped = new Set();
      const later = await stalledClaim(60, "worker2@r");
      await sweep();
      const [first] = await findingsFor(later.qitemId);
      expect(first).toMatchObject({ destinationSession: "worker2@r" });
      stopped = new Set(["worker2@r"]);
      await sweep();
      expect(open(await findingsFor(later.qitemId))).toEqual([expect.objectContaining({ destinationSession: "orch@r", handedOffFrom: first!.qitemId })]);
    } finally {
      spy.mockRestore();
    }
  });

  it("an overdue claim's finding goes to its owner first too, and moves once when unanswered", async () => {
    const row = await stalledClaim(60);
    db.prepare("UPDATE queue_items SET closure_required_at = ? WHERE qitem_id = ?").run(minutesAgo(5), row.qitemId);
    activity = { activity: "working", needsInput: { count: 0, reason: null } };
    await sweep();
    const [finding] = open(await findingsFor(row.qitemId));
    expect(finding).toMatchObject({ destinationSession: "worker@r" });
    expect(finding!.body).toMatch(/^STUCK SWEEP FINDING \(overdue-claim\)/);
    ageFinding(finding!.qitemId, 31);
    await sweep();
    expect(open(await findingsFor(row.qitemId))).toEqual([expect.objectContaining({ destinationSession: "orch@r" })]);
  });

  it("an overdue claim whose owner waits on input goes to its parent route at once", async () => {
    const row = await stalledClaim(60);
    db.prepare("UPDATE queue_items SET closure_required_at = ? WHERE qitem_id = ?").run(minutesAgo(5), row.qitemId);
    // A recent note keeps the row inside the stall threshold, so only the overdue rule holds.
    await repo.update({ qitemId: row.qitemId, actorSession: "worker@r", transitionNote: "on it" });
    activity = { activity: "idle", needsInput: { count: 1, reason: "permission_prompt" } };
    expect(repo.getById(row.qitemId)!.pickup).toMatchObject({ state: "needs-input" });
    expect(repo.getById(row.qitemId)!.pickup?.stall).toBeUndefined();
    await sweep();
    const [finding] = open(await findingsFor(row.qitemId));
    expect(finding).toMatchObject({ destinationSession: "orch@r" });
    expect(finding!.body).toMatch(/^STUCK SWEEP FINDING \(overdue-claim\)/);
    expect(finding!.body).toContain("worker@r is waiting for input, so this finding goes to its parent route orch@r");
  });

  it("a folded row stays real work: closing the row its body is mentioned in doesn't close it, and it still stalls", async () => {
    const folded = await stalledClaim();
    const into = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", nudge: false,
      body: `Folded ${folded.qitemId} into this row; ${folded.qitemId} is done as part of it.` });
    repo.claim({ qitemId: into.qitemId, destinationSession: "worker@r" });
    await repo.update({ qitemId: into.qitemId, actorSession: "worker@r", state: "done", closureReason: "no-follow-on" });
    await sweep();
    expect(repo.getById(folded.qitemId)).toMatchObject({ state: "in-progress" });
    const [finding] = await findingsFor(folded.qitemId);
    expect(finding).toMatchObject({ destinationSession: "worker@r", state: "pending" });
  });

  it("working activity holds a claim up to its ceiling, then the stall reaches the owner", async () => {
    activity = { activity: "working", needsInput: { count: 0, reason: null } };
    const busy = await stalledClaim(WORKING_ACTIVITY_CEILING_MINUTES - 5);
    const long = await stalledClaim(WORKING_ACTIVITY_CEILING_MINUTES + 5);
    expect(repo.getById(busy.qitemId)!.pickup).toEqual({ state: "working" });
    expect(repo.getById(long.qitemId)!.pickup?.state).toBe("stalled-after-claim");
    await sweep();
    expect(await findingsFor(busy.qitemId)).toHaveLength(0);
    const [finding] = await findingsFor(long.qitemId);
    expect(finding).toMatchObject({ destinationSession: "worker@r" });
    expect(finding!.body).toContain(`working activity past its ${WORKING_ACTIVITY_CEILING_MINUTES} min ceiling`);
  });
});

describe("#331 the working-activity ceiling in the pickup rule", () => {
  const now = new Date("2026-11-29T12:00:00.000Z");
  const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000).toISOString();
  const claimed = (m: number, over: Partial<PickupFacts> = {}): PickupFacts => ({
    state: "in-progress", claimedAt: minutesAgo(m), lastHeartbeat: null, postClaimMotionCount: 0,
    lastMeaningfulAt: minutesAgo(m), activity: "working", now, thresholdMinutes: 3, ...over,
  });

  it("is the workflow deadline's fallback", () => {
    expect(WORKING_ACTIVITY_CEILING_MINUTES * 60).toBe(WORKFLOW_STEP_STUCK_THRESHOLD_SECONDS);
  });

  it("reads working inside the ceiling and stalled past it, counted from the last meaningful queue change", () => {
    expect(derivePickup(claimed(239))).toEqual({ state: "working" });
    expect(derivePickup(claimed(241))).toEqual({
      state: "stalled-after-claim",
      evidence: "no meaningful queue change for 241 min; owner activity working (queue age does not prove idle); working activity past its 240 min ceiling",
    });
    expect(derivePickup(claimed(300, { lastMeaningfulAt: minutesAgo(10) }))).toEqual({ state: "working" });
    expect(derivePickup(claimed(30, { workingCeilingMinutes: 20 })).state).toBe("stalled-after-claim");
  });

  it("leaves legacy callers without a timestamp, and an owner waiting on input, as they were", () => {
    expect(derivePickup(claimed(600, { lastMeaningfulAt: undefined }))).toEqual({ state: "working" });
    expect(derivePickup(claimed(600, { needsInput: 1, needsInputReason: "permission_prompt" })).state).toBe("needs-input");
  });
});
