// #5289: extend the existing parked-owner reminder and waiting view for an idle seat whose only work
// waits on another open agent task. Real SQLite queue, waiting view, parked diagnosis, and watchdog engine;
// recording delivery only (no live tmux or model sessions).
import { describe, it, expect, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository, isBlockerLive } from "../src/domain/queue-repository.js";
import { USAGE_LIMIT_BLOCKER_TAG } from "../src/domain/queue-wake-repository.js";
import { diagnoseRigParked, diagnoseSeatParked, type ParkedQueryDeps } from "../src/domain/parked-query.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import { WatchdogPolicyEngine } from "../src/domain/watchdog-policy-engine.js";
import { addHumanFragment } from "../src/domain/gateway/human-registry.js";
import { OPENRIG_SENDER } from "../src/lib/pane-envelope.js";
import type { ArbitratedSeatState } from "../src/domain/activity-taxonomy.js";
import {
  CLOSE_PREFIX,
  DEPENDENCY_WAIT_DELIVERED_PREFIX,
  DEPENDENCY_WAIT_FAILED_PREFIX,
  DEPENDENCY_WAIT_HELD_PREFIX,
  DEPENDENCY_WAIT_REMINDER_KIND,
  DEPENDENCY_WAIT_UNCONFIRMED_PREFIX,
  FAILED_PREFIX,
  makeParkedOwnerConsumerPolicy,
  makeRigAnchor,
  openPromptRefusals,
  PARKED_OWNER_ESCALATE_AFTER_MS,
  PARKED_OWNER_IDLE_GRACE_MS,
  PARKED_OWNER_POLICY_NAME,
  REFUSED_PREFIX,
  RESERVE_PREFIX,
  type ParkedOwnerConsumerDeps,
} from "../src/domain/policies/parked-owner-consumer.js";
import { queueRecoveryOwnsWake } from "../src/domain/queue-wake-ladder.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const RIG = "demo";
const OWNER = `owner@${RIG}`;
const REVIEWER = `reviewer@${RIG}`;
const PEER = `peer@${RIG}`;

// WatchdogHistoryLog uses a module-level monotonic ULID factory whose timestamps never move backwards,
// so give each test harness its own later starting day on the fake clock.
let nextHarnessDay = Date.parse("2026-12-23T06:00:00.000Z");

function seatState(
  seatNodeId: string,
  activity: ArbitratedSeatState["activity"],
  changedAt: string,
  overrides: Partial<ArbitratedSeatState> = {},
): ArbitratedSeatState {
  return {
    seatNodeId,
    activity,
    needsInput: { count: 0, reason: null },
    needsInputEvidence: null,
    decidedBy: activity === "unknown" ? null : "window-sampling",
    seq: 1,
    changedAt,
    rungs: [],
    lastSwap: null,
    ...overrides,
  };
}

interface Harness {
  db: Database.Database;
  repo: QueueRepository;
  jobs: WatchdogJobsRepository;
  history: WatchdogHistoryLog;
  engine: WatchdogPolicyEngine;
  jobId: string;
  deliveries: Array<{ targetSession: string; message: string }>;
  setClock: (ms: number) => void;
  advance: (ms: number) => void;
  setSeatState: (session: string, state: ArbitratedSeatState | null) => void;
  setGeneration: (session: string, generation: string | null) => void;
  setDeliver: (fn: (req: { targetSession: string; message: string }) => Promise<{ status: "ok" | "failed" | "retained"; error?: string; code?: string; inputPhase?: "not_reached" | "attempted" | "written"; fact?: { fact: "accepted" | "unknown" } }>) => void;
  tick: () => ReturnType<WatchdogPolicyEngine["evaluate"]>;
  diagnoseOwner: () => ReturnType<typeof diagnoseSeatParked>;
}

function createHarness(opts: {
  extraDeps?: Partial<ParkedOwnerConsumerDeps>;
  contextYaml?: string;
  includeReviewerInRig?: boolean;
} = {}): Harness {
  const db = cloneAllMigrationsTestDb();
  const bus = new EventBus(db);
  const repo = new QueueRepository(db, bus, { validateRig: () => true } as never);
  const jobs = new WatchdogJobsRepository(db);
  const history = new WatchdogHistoryLog(db);

  vi.useFakeTimers({ toFake: ["Date"] });
  let clock = nextHarnessDay;
  nextHarnessDay += 24 * 3_600_000;
  vi.setSystemTime(clock);
  const idleSince = new Date(clock - PARKED_OWNER_IDLE_GRACE_MS - 60_000).toISOString();

  const states = new Map<string, ArbitratedSeatState | null>([
    [OWNER, seatState("node-owner", "idle-at-prompt", idleSince)],
    [REVIEWER, seatState("node-reviewer", "working", idleSince)],
    [PEER, seatState("node-peer", "working", idleSince)],
  ]);
  const generations = new Map<string, string | null>([
    [OWNER, "gen-owner-1"],
    [REVIEWER, "gen-reviewer-1"],
    [PEER, "gen-peer-1"],
  ]);

  repo.attachActivityReader((session) => {
    const s = states.get(session);
    if (!s) return null;
    return { activity: s.activity, needsInput: s.needsInput, decidedBy: s.decidedBy, backgroundWork: s.backgroundWork ?? null };
  });

  const parkedDeps: ParkedQueryDeps = {
    getSeatState: (seatNodeId) => {
      for (const s of states.values()) {
        if (s && s.seatNodeId === seatNodeId) return s;
      }
      return null;
    },
    listOpenObligations: (destination, limit) => ({ rows: repo.listOpenObligations(destination, limit), limit }),
    getParkWake: (qitemId) => repo.getParkWakeStatus(qitemId),
    servedByOwnReminder: (qitemId) => repo.parkWakeServedByOwnReminder(qitemId),
  };

  const consumerDeps: ParkedOwnerConsumerDeps = {
    diagnoseRig: () =>
      diagnoseRigParked(parkedDeps, [
        { seatNodeId: "node-owner", sessionName: OWNER },
        ...(opts.includeReviewerInRig ? [{ seatNodeId: "node-reviewer", sessionName: REVIEWER }] : []),
      ]) as never,
    diagnoseSeat: (seat) => diagnoseSeatParked(parkedDeps, seat) as never,
    history: {
      listForJob: (jobId, limit) => history.listForJob(jobId, limit),
      countForJob: (jobId) => history.countForJob(jobId),
      latestAcceptedSendTo: (jobId, targetSession, gen, opts) => history.latestAcceptedSendTo(jobId, targetSession, gen, opts),
      refusedAttemptSince: (jobId, targetSession, afterId, gen) => history.refusedAttemptSince(jobId, targetSession, afterId, gen),
    },
    rows: {
      listTransitions: (qitemId) =>
        repo.listTransitions(qitemId).map((t) => ({
          ts: t.ts,
          transitionNote: t.transitionNote ?? null,
          actorSession: t.actorSession,
          state: t.state,
          transitionId: t.transitionId,
        })),
      appendNote: (qitemId, note) => {
        const row = repo.getById(qitemId, { waiting: false });
        if (!row || !isBlockerLive(row.state)) return { ok: false };
        repo.update({ qitemId, actorSession: "watchdog@system", transitionNote: note });
        return { ok: true };
      },
      appendNotes: (qitemId, notes) => repo.appendNotesIfLive(qitemId, "watchdog@system", notes),
      recordNudgeResult: (qitemId, result) => repo.recordNudgeAttempt(qitemId, result),
      listOpenIds: (dest) => repo.listOpenObligations(dest, 500).map((r) => r.qitemId),
      readDependencyWait: (qitemId) => repo.dependencyWaitView(qitemId),
    },
    occupantGeneration: (session) => generations.get(session) ?? null,
    now: () => clock,
    ...opts.extraDeps,
  };

  const deliveries: Array<{ targetSession: string; message: string }> = [];
  let deliverImpl: (req: { targetSession: string; message: string }) => Promise<{
    status: "ok" | "failed" | "retained";
    error?: string;
    code?: string;
    inputPhase?: "not_reached" | "attempted" | "written";
    fact?: { fact: "accepted" | "unknown" };
  }> = async (req) => {
    deliveries.push(req);
    return { status: "ok", fact: { fact: "accepted" } };
  };

  const job = jobs.register({
    policy: PARKED_OWNER_POLICY_NAME,
    targetSession: makeRigAnchor(RIG),
    specYaml: `policy: ${PARKED_OWNER_POLICY_NAME}\ntarget:\n  session: ${makeRigAnchor(RIG)}\ninterval_seconds: 120\ncontext:\n  rig: ${RIG}\n${opts.contextYaml ?? ""}`,
    intervalSeconds: 120,
    activeWakeIntervalSeconds: null,
    registeredBySession: "daemon@kernel",
  });

  const engine = new WatchdogPolicyEngine({
    jobsRepo: jobs,
    historyLog: history,
    eventBus: bus,
    now: () => new Date(clock),
    additionalPolicies: [makeParkedOwnerConsumerPolicy(consumerDeps)],
    deliver: async (req) => deliverImpl(req),
  });

  return {
    db,
    repo,
    jobs,
    history,
    engine,
    jobId: job.jobId,
    deliveries,
    setClock: (ms) => { clock = ms; vi.setSystemTime(clock); },
    advance: (ms) => { clock += ms; vi.setSystemTime(clock); },
    setSeatState: (session, state) => { states.set(session, state); },
    setGeneration: (session, gen) => { generations.set(session, gen); },
    setDeliver: (fn) => { deliverImpl = fn; },
    tick: () => engine.evaluate(jobs.getByIdOrThrow(job.jobId)),
    diagnoseOwner: () => diagnoseSeatParked(parkedDeps, { seatNodeId: "node-owner", sessionName: OWNER }),
  };
}

async function createBlockedOnTask(
  repo: QueueRepository,
  opts: {
    waitingSummary?: string;
    depOwner?: string;
    depState?: "pending" | "in-progress" | "blocked";
    depTags?: string[];
    continuation?: string;
    wakeAfterSeconds?: number;
  } = {},
) {
  const depOwner = opts.depOwner ?? REVIEWER;
  const dep = await repo.create({
    sourceSession: OWNER,
    destinationSession: depOwner,
    summary: "Independent review",
    body: "Review PR changes",
    tags: opts.depTags,
    nudge: false,
  });
  if (opts.depState === "in-progress" || opts.depState === undefined) {
    repo.claim({ qitemId: dep.qitemId, destinationSession: depOwner });
  } else if (opts.depState === "blocked") {
    repo.claim({ qitemId: dep.qitemId, destinationSession: depOwner });
    repo.update({ qitemId: dep.qitemId, actorSession: depOwner, state: "blocked", blockedOn: "external:ci" });
  }

  const waiting = await repo.create({
    sourceSession: "lead@demo",
    destinationSession: OWNER,
    summary: opts.waitingSummary ?? "Ship parser follow-up",
    body: "Finish follow-up once review finishes",
    nudge: false,
  });
  repo.claim({ qitemId: waiting.qitemId, destinationSession: OWNER });
  repo.update({
    qitemId: waiting.qitemId,
    actorSession: OWNER,
    state: "blocked",
    blockedOn: dep.qitemId,
    transitionNote: opts.continuation !== undefined ? `continuation: ${opts.continuation}` : "waiting on review",
    ...(opts.wakeAfterSeconds ? { wakeAfterSeconds: opts.wakeAfterSeconds } : {}),
  } as never);
  return { waitingId: waiting.qitemId, depId: dep.qitemId };
}

describe("#5289: idle owner whose only work waits on another open task", () => {
  const disposers: Array<() => void> = [];
  afterEach(() => {
    for (const dispose of disposers.splice(0)) dispose();
    vi.useRealTimers();
  });

  const make = (opts?: Parameters<typeof createHarness>[0]) => {
    const h = createHarness(opts);
    disposers.push(() => h.db.close());
    return h;
  };

  it("sends one neutral reminder showing task, dependency, continuation, state and busy-agent activity without changing either task or parked health", async () => {
    const h = make();
    const { waitingId, depId } = await createBlockedOnTask(h.repo, {
      waitingSummary: "Ship parser follow-up",
      depOwner: REVIEWER,
      depState: "in-progress",
      depTags: ["gate:code-review"],
      continuation: "merge PR and update release notes after review",
    });

    // Seat still reads healthy and NOT parked in rig parked.
    const diagnosis = h.diagnoseOwner();
    expect(diagnosis.parked).toBe(false);
    expect(diagnosis.obligations.held).toHaveLength(1);
    expect(diagnosis.obligations.held[0]).toMatchObject({ qitemId: waitingId, healthy: true });

    const beforeWaiting = h.repo.getById(waitingId, { waiting: false })!;
    const beforeDep = h.repo.getById(depId, { waiting: false })!;

    const first = await h.tick();
    expect(first.outcome.action).toBe("send");
    expect(first.outcome.notes).toMatchObject({
      reminderKind: DEPENDENCY_WAIT_REMINDER_KIND,
      primaryRow: waitingId,
      obligations: [waitingId],
    });
    expect(h.deliveries).toHaveLength(1);
    const msg = h.deliveries[0]!.message;
    expect(h.deliveries[0]!.targetSession).toBe(OWNER);
    expect(msg).toContain(waitingId);
    expect(msg).toContain("Ship parser follow-up");
    expect(msg).toContain(depId);
    expect(msg).toContain("state: in-progress");
    expect(msg).toContain(`assigned to ${REVIEWER}`);
    expect(msg).toContain("activity: working");
    expect(msg).toContain("Recorded continuation: merge PR and update release notes after review");
    expect(msg).toContain("your only work is waiting on another open task");
    expect(msg).toContain("Can anything go ahead");
    // Does not claim the dependency is unnecessary, the seat is unhealthy/parked, or work can proceed.
    expect(msg.toLowerCase()).not.toContain("you are parked");
    expect(msg.toLowerCase()).not.toContain("unhealthy");
    expect(msg.toLowerCase()).not.toContain("unnecessary");

    // Both tasks, dependency, tags/review requirements, and parked diagnosis stay unchanged.
    const afterWaiting = h.repo.getById(waitingId, { waiting: false })!;
    const afterDep = h.repo.getById(depId, { waiting: false })!;
    expect(afterWaiting).toMatchObject({
      state: "blocked",
      blockedOn: depId,
      destinationSession: OWNER,
      lastNudgeResult: beforeWaiting.lastNudgeResult,
    });
    expect(afterDep).toMatchObject({
      state: "in-progress",
      destinationSession: REVIEWER,
      tags: beforeDep.tags,
      blockedOn: null,
    });
    expect(h.diagnoseOwner()).toMatchObject({ parked: false });
    expect(h.diagnoseOwner().obligations.held[0]).toMatchObject({ qitemId: waitingId, healthy: true });

    // Second tick reconciles DEPENDENCY_WAIT_DELIVERED_PREFIX and returns quiet skip (no history row spam,
    // and zero parked-owner wake notes on the healthy waiting row).
    h.advance(120_000);
    const second = await h.tick();
    expect(second.outcome).toMatchObject({ action: "skip", reason: "dependency_wait_unchanged" });
    expect(second.history).toBeNull();
    expect(second.meaningful).toBe(false);
    expect(h.deliveries).toHaveLength(1);
    const transitions = h.repo.listTransitions(waitingId);
    expect(transitions.some((t) => t.transitionNote?.startsWith(DEPENDENCY_WAIT_DELIVERED_PREFIX))).toBe(true);
    expect(transitions.some((t) => t.transitionNote?.startsWith("parked-owner"))).toBe(false);
  });

  it("shows unknown dependency activity as unknown, reports idle/needs-input faithfully, and handles missing or long continuations", async () => {
    const h = make({ contextYaml: "  owner_min_interval_s: 0\n" });
    h.setSeatState(REVIEWER, null); // unreadable / stopped -> unknown activity
    const { waitingId: w1, depId: d1 } = await createBlockedOnTask(h.repo, {
      depState: "pending",
      continuation: undefined,
    });

    await h.tick();
    expect(h.deliveries).toHaveLength(1);
    expect(h.deliveries[0]!.message).toContain(d1);
    expect(h.deliveries[0]!.message).toContain("state: pending");
    expect(h.deliveries[0]!.message).toContain("activity: unknown");
    expect(h.deliveries[0]!.message).toContain("Recorded continuation: none recorded");

    // Reconcile w1, then add a second wait whose dependency owner is idle with needsInput and a >300-char continuation.
    h.advance(120_000);
    await h.tick();
    const longContinuation = "finish step ".repeat(40).trim();
    h.setSeatState(PEER, seatState("node-peer", "idle-at-prompt", "2026-12-23T05:00:00.000Z", {
      needsInput: { count: 1, reason: "permission prompt" },
    }));
    const { waitingId: w2 } = await createBlockedOnTask(h.repo, {
      depOwner: PEER,
      depState: "blocked",
      continuation: longContinuation,
    });
    h.advance(120_000);
    await h.tick();
    expect(h.deliveries).toHaveLength(2);
    // Only the new wait w2 is reminded; unchanged w1 is not repeated.
    expect(h.deliveries[1]!.message).toContain(w2);
    expect(h.deliveries[1]!.message).not.toContain(w1);
    expect(h.deliveries[1]!.message).toContain("state: blocked");
    expect(h.deliveries[1]!.message).toContain("activity: idle-at-prompt (needs input: permission prompt)");
    expect(h.deliveries[1]!.message).toContain(`rig queue show ${w2} --full`);
  });

  it("suppresses repeats for an unchanged wait across dependency activity flips, open-state changes, seat wake-and-return, and past owner_min_interval_s", async () => {
    const h = make();
    const { waitingId, depId } = await createBlockedOnTask(h.repo, {
      depState: "pending",
      continuation: "resume when ready",
    });
    h.setSeatState(REVIEWER, seatState("node-reviewer", "idle-at-prompt", "2026-12-23T05:00:00.000Z"));

    expect((await h.tick()).outcome.action).toBe("send");
    expect(h.deliveries).toHaveLength(1);

    // Reconcile delivered note on next tick.
    h.advance(120_000);
    expect((await h.tick()).outcome).toMatchObject({ action: "skip", reason: "dependency_wait_unchanged" });

    // Dependency agent flips working -> unknown -> idle-at-prompt -> needs-input, and claims + notes the dependency.
    h.repo.claim({ qitemId: depId, destinationSession: REVIEWER });
    h.repo.update({ qitemId: depId, actorSession: REVIEWER, transitionNote: "started reviewing" });
    for (const nextState of [
      seatState("node-reviewer", "working", "2026-12-23T06:03:00.000Z"),
      null,
      seatState("node-reviewer", "idle-at-prompt", "2026-12-23T06:05:00.000Z", { needsInput: { count: 1, reason: "choice" } }),
      seatState("node-reviewer", "working", "2026-12-23T06:07:00.000Z"),
    ]) {
      h.setSeatState(REVIEWER, nextState);
      h.advance(120_000);
      expect((await h.tick()).outcome).toMatchObject({ action: "skip", reason: "dependency_wait_unchanged" });
    }

    // Waiting seat wakes up to check, records a note without changing blocker/continuation, and returns to idle.
    h.setSeatState(OWNER, seatState("node-owner", "working", "2026-12-23T06:12:00.000Z"));
    h.advance(120_000);
    const whileWorking = await h.tick();
    expect(whileWorking.outcome).toMatchObject({ action: "skip", reason: "no-parked-owner" });
    h.repo.update({ qitemId: waitingId, actorSession: OWNER, transitionNote: "checked: still needs review" });
    h.setSeatState(OWNER, seatState("node-owner", "idle-at-prompt", "2026-12-23T06:15:00.000Z"));

    // Even 2 hours later (past owner_min_interval_s = 3600s), the unchanged wait stays silent.
    h.advance(2 * 3_600_000);
    const later = await h.tick();
    expect(later.outcome).toMatchObject({ action: "skip", reason: "dependency_wait_unchanged" });
    expect(h.deliveries).toHaveLength(1);
  });

  it("sends one new reminder when the wait genuinely changes (continuation change, blocker custody move, or new occupant), and does not re-send when re-blocked on the same wait", async () => {
    const h = make({ contextYaml: "  owner_min_interval_s: 0\n" });
    const { waitingId, depId } = await createBlockedOnTask(h.repo, {
      continuation: "step one",
    });

    expect((await h.tick()).outcome.action).toBe("send");
    h.advance(120_000);
    expect((await h.tick()).outcome).toMatchObject({ action: "skip", reason: "dependency_wait_unchanged" });

    // 1. Continuation changes while staying blocked -> new wait.
    h.repo.update({
      qitemId: waitingId,
      actorSession: OWNER,
      state: "blocked",
      blockedOn: depId,
      transitionNote: "continuation: step two with updated scope",
    });
    h.advance(120_000);
    expect((await h.tick()).outcome.action).toBe("send");
    expect(h.deliveries.at(-1)!.message).toContain("step two with updated scope");
    h.advance(120_000);
    expect((await h.tick()).outcome).toMatchObject({ action: "skip", reason: "dependency_wait_unchanged" });

    // 2. Dependency hands off -> blocker custody moves to successor -> new wait.
    const handoff = await h.repo.handoff({ qitemId: depId, fromSession: REVIEWER, toSession: PEER, body: "Finish review", nudge: false });
    expect(h.repo.getById(waitingId, { waiting: false })!.blockedOn).toBe(handoff.created.qitemId);
    h.advance(120_000);
    expect((await h.tick()).outcome.action).toBe("send");
    expect(h.deliveries.at(-1)!.message).toContain(handoff.created.qitemId);
    h.advance(120_000);
    expect((await h.tick()).outcome).toMatchObject({ action: "skip", reason: "dependency_wait_unchanged" });

    // 3. Unblock and re-block on the SAME dependency and SAME continuation -> unchanged wait -> NO second reminder.
    h.repo.update({ qitemId: waitingId, actorSession: OWNER, state: "in-progress", transitionNote: "did independent part" });
    h.repo.update({
      qitemId: waitingId,
      actorSession: OWNER,
      state: "blocked",
      blockedOn: handoff.created.qitemId,
      transitionNote: "continuation: step two with updated scope",
    });
    h.advance(120_000);
    expect((await h.tick()).outcome).toMatchObject({ action: "skip", reason: "dependency_wait_unchanged" });
    expect(h.deliveries).toHaveLength(3);

    // 4. New occupant generation gets its own one reminder.
    h.setGeneration(OWNER, "gen-owner-2");
    h.advance(120_000);
    expect((await h.tick()).outcome.action).toBe("send");
    h.advance(120_000);
    expect((await h.tick()).outcome).toMatchObject({ action: "skip", reason: "dependency_wait_unchanged" });
    expect(h.deliveries).toHaveLength(4);
  });

  it("batches multiple open-task waits into one message and does not re-remind the remaining unchanged wait when one finishes", async () => {
    const h = make({ contextYaml: "  owner_min_interval_s: 0\n" });
    const first = await createBlockedOnTask(h.repo, { waitingSummary: "Task A", continuation: "finish A" });
    const second = await createBlockedOnTask(h.repo, { waitingSummary: "Task B", depOwner: PEER, continuation: "finish B" });

    expect((await h.tick()).outcome.action).toBe("send");
    expect(h.deliveries).toHaveLength(1);
    expect(h.deliveries[0]!.message).toContain(first.waitingId);
    expect(h.deliveries[0]!.message).toContain(second.waitingId);

    // Reconcile stamps both rows.
    h.advance(120_000);
    expect((await h.tick()).outcome).toMatchObject({ action: "skip", reason: "dependency_wait_unchanged" });

    // Close the first waiting row; the remaining second wait is unchanged and must NOT re-remind.
    h.repo.update({ qitemId: first.waitingId, actorSession: OWNER, state: "done", closureReason: "no-follow-on" });
    h.advance(120_000);
    expect((await h.tick()).outcome).toMatchObject({ action: "skip", reason: "dependency_wait_unchanged" });
    expect(h.deliveries).toHaveLength(1);
  });

  it("includes an open-task wait that also has a --wake-after backstop timer, and skips non-task waits alongside an open-task wait", async () => {
    const h = make();
    const { waitingId, depId } = await createBlockedOnTask(h.repo, {
      waitingSummary: "Wait with timer backstop",
      continuation: "merge once approved",
      wakeAfterSeconds: 1800,
    });
    const ext = await h.repo.create({ sourceSession: "lead@demo", destinationSession: OWNER, summary: "Watch release", body: "watch", nudge: false });
    h.repo.claim({ qitemId: ext.qitemId, destinationSession: OWNER });
    h.repo.update({ qitemId: ext.qitemId, actorSession: OWNER, state: "blocked", blockedOn: "external:release-window" });

    expect((await h.tick()).outcome.action).toBe("send");
    expect(h.deliveries).toHaveLength(1);
    expect(h.deliveries[0]!.message).toContain(waitingId);
    expect(h.deliveries[0]!.message).toContain(depId);
    expect(h.deliveries[0]!.message).not.toContain(ext.qitemId);
    expect(h.deliveries[0]!.message).not.toContain("external:release-window");
    // Mixed holds must not claim the named wait is the seat's "only work".
    expect(h.deliveries[0]!.message).not.toContain("your only work");
    expect(h.deliveries[0]!.message).toContain("no actionable work; this held task is waiting on another open task");
  });

  it("respects idle grace, owner_min_interval_s, background shell, compaction, sign-out, queue-only and terminal guards", async () => {
    const h = make();
    await createBlockedOnTask(h.repo, { continuation: "merge" });

    // Idle for only 2 minutes (< 5 min grace) -> deferred quietly (no history row).
    h.setSeatState(OWNER, seatState("node-owner", "idle-at-prompt", new Date(Date.now() - 120_000).toISOString()));
    const inGrace = await h.tick();
    expect(inGrace.outcome).toMatchObject({ action: "skip", reason: "no-parked-owner" });
    expect(inGrace.history).toBeNull();
    expect(h.deliveries).toHaveLength(0);

    // Past 5 min grace -> sends.
    h.advance(4 * 60_000);
    expect((await h.tick()).outcome.action).toBe("send");
    expect(h.deliveries).toHaveLength(1);

    // Reconcile, then add a second wait inside owner_min_interval_s (1h default) -> deferred quietly (no history row).
    h.advance(120_000);
    await h.tick();
    await createBlockedOnTask(h.repo, { waitingSummary: "Second wait", depOwner: PEER, continuation: "second" });
    h.advance(10 * 60_000);
    const inInterval = await h.tick();
    expect(inInterval.outcome).toMatchObject({ action: "skip", reason: "no-parked-owner" });
    expect(inInterval.history).toBeNull();
    expect(h.deliveries).toHaveLength(1);

    // Past the 1h interval -> sends for the second wait.
    h.advance(55 * 60_000);
    expect((await h.tick()).outcome.action).toBe("send");
    expect(h.deliveries).toHaveLength(2);

    // Queue-only seat: records held once, stays quiet on subsequent scans, types nothing.
    const q = make({ extraDeps: { isQueueOnlySeat: () => true } });
    const { waitingId: qWait } = await createBlockedOnTask(q.repo, { continuation: "resume" });
    expect((await q.tick()).outcome).toMatchObject({
      action: "skip",
      reason: "all-parked-owners-deferred",
      notes: { skippedSeats: [{ seat: OWNER, why: "queue-only-seat" }] },
    });
    expect(q.deliveries).toHaveLength(0);
    expect(q.repo.listTransitions(qWait).some((t) => t.transitionNote?.startsWith(DEPENDENCY_WAIT_HELD_PREFIX))).toBe(true);
    expect(q.repo.listTransitions(qWait).some((t) => t.transitionNote?.startsWith("parked-owner"))).toBe(false);
    q.advance(120_000);
    expect((await q.tick()).outcome).toMatchObject({ action: "skip", reason: "queue_only_seat_unchanged" });

    // Signed-out, compaction-pending, and terminal waiting seats stay silent (0 sends, 0 history rows across 1 hour).
    for (const [label, extra] of [
      ["signed-out", { seatSignedOut: () => true }],
      ["compaction-pending", { hasPendingPostCompactStage: () => true }],
      ["terminal-seat", { isTerminalSeat: () => true }],
    ] as const) {
      const c = make({ extraDeps: extra });
      await createBlockedOnTask(c.repo, { continuation: "resume" });
      for (let i = 0; i < 30; i++) {
        const res = await c.tick();
        expect(res.outcome, label).toMatchObject({ action: "skip", reason: "no-parked-owner" });
        expect(res.history, label).toBeNull();
        c.advance(120_000);
      }
      expect(c.history.countForJob(c.jobId), label).toBe(0);
      expect(c.deliveries, label).toHaveLength(0);
    }

    // Over retention quota: after the one failed attempt, unchanged quota stays quiet (0 extra history rows across 1 hour).
    const quota = make({ extraDeps: { retentionState: () => "full-1" } });
    let quotaSends = 0;
    quota.setDeliver(async () => {
      quotaSends++;
      return { status: "failed", inputPhase: "not_reached", code: "retained_quota_full", error: "retained quota full" };
    });
    await createBlockedOnTask(quota.repo, { continuation: "resume" });
    expect((await quota.tick()).outcome.action).toBe("send");
    quota.advance(120_000);
    const quotaBefore = quota.history.countForJob(quota.jobId);
    for (let i = 0; i < 30; i++) {
      const res = await quota.tick();
      expect(res.outcome).toMatchObject({ action: "skip", reason: "no-parked-owner" });
      expect(res.history).toBeNull();
      quota.advance(120_000);
    }
    expect(quotaSends).toBe(1);
    expect(quota.history.countForJob(quota.jobId) - quotaBefore).toBe(0);
  });

  it("skips seats waiting at an input prompt, seats with unknown or working activity, and seats with open work", async () => {
    // Input prompt on waiting seat -> skipped silently (no reminder, no notes written).
    const atPrompt = make();
    const { waitingId: wPrompt } = await createBlockedOnTask(atPrompt.repo, { continuation: "merge" });
    atPrompt.setSeatState(OWNER, seatState("node-owner", "idle-at-prompt", "2026-12-23T05:00:00.000Z", {
      needsInput: { count: 1, reason: "permission prompt" },
    }));
    expect((await atPrompt.tick()).outcome).toMatchObject({ action: "skip", reason: "no-parked-owner" });
    expect(atPrompt.deliveries).toHaveLength(0);
    expect(atPrompt.repo.listTransitions(wPrompt).some((t) => t.transitionNote?.startsWith(RESERVE_PREFIX))).toBe(false);

    // Unknown own activity -> skipped (not positively idle).
    const unknown = make();
    await createBlockedOnTask(unknown.repo, { continuation: "merge" });
    unknown.setSeatState(OWNER, seatState("node-owner", "unknown", "2026-12-23T05:00:00.000Z"));
    expect((await unknown.tick()).outcome).toMatchObject({
      action: "skip",
      notes: { skippedSeats: [{ seat: OWNER, why: "no-park-driving-obligation" }] },
    });
    expect(unknown.deliveries).toHaveLength(0);

    // Working seat -> skipped silently.
    const working = make();
    await createBlockedOnTask(working.repo, { continuation: "merge" });
    working.setSeatState(OWNER, seatState("node-owner", "working", "2026-12-23T05:00:00.000Z"));
    expect((await working.tick()).outcome).toMatchObject({ action: "skip", reason: "no-parked-owner" });
    expect(working.deliveries).toHaveLength(0);

    // Seat also has open work -> ordinary parked-owner reminder fires for the open row, NOT dependency-wait.
    const withOpen = make();
    const { waitingId: blockedRow } = await createBlockedOnTask(withOpen.repo, { continuation: "merge" });
    const openRow = await withOpen.repo.create({ sourceSession: "lead@demo", destinationSession: OWNER, body: "Active work", nudge: false });
    const res = await withOpen.tick();
    expect(res.outcome.action).toBe("send");
    expect(res.outcome.notes?.["reminderKind"]).toBeUndefined();
    expect(withOpen.deliveries[0]!.message).toContain(openRow.qitemId);
    expect(withOpen.deliveries[0]!.message).not.toContain(blockedRow);
  });

  it("skips waits on people (direct, indirect @external question, registered human alias, human_intent) and external events or other gates", async () => {
    // 1. Direct wait on external person (with live timer so hold is healthy).
    const directExternal = make();
    const w1 = await directExternal.repo.create({ sourceSession: "lead@demo", destinationSession: OWNER, summary: "Need sign-off", body: "ask", evidenceRef: "ev-1", nudge: false });
    directExternal.repo.claim({ qitemId: w1.qitemId, destinationSession: OWNER });
    directExternal.repo.update({ qitemId: w1.qitemId, actorSession: OWNER, state: "blocked", blockedOn: "alice@external", wakeAfterSeconds: 1800 } as never);
    expect((await directExternal.tick()).outcome).toMatchObject({ action: "skip", reason: "no-parked-owner" });
    expect(directExternal.deliveries).toHaveLength(0);

    // 2. Indirect wait on an open question row addressed to alice@external.
    const indirectExternal = make();
    const qExternal = await indirectExternal.repo.create({
      sourceSession: OWNER, destinationSession: "alice@external", summary: "Approve rollout?", body: "Please decide", nudge: false,
    });
    const w2 = await indirectExternal.repo.create({ sourceSession: "lead@demo", destinationSession: OWNER, body: "rollout", nudge: false });
    indirectExternal.repo.claim({ qitemId: w2.qitemId, destinationSession: OWNER });
    indirectExternal.repo.update({ qitemId: w2.qitemId, actorSession: OWNER, state: "blocked", blockedOn: qExternal.qitemId, wakeAfterSeconds: 1800 } as never);
    expect((await indirectExternal.tick()).outcome).toMatchObject({ action: "skip", reason: "no-parked-owner" });
    expect(indirectExternal.deliveries).toHaveLength(0);

    // 3. Indirect wait on a registered human addressed by seat alias (e.g. alice@demo) via human registry.
    const tmpHome = mkdtempSync(join(tmpdir(), "openrig-5289-human-"));
    disposers.push(() => rmSync(tmpHome, { recursive: true, force: true }));
    const prevHome = process.env.OPENRIG_HOME;
    process.env.OPENRIG_HOME = tmpHome;
    disposers.push(() => {
      if (prevHome === undefined) delete process.env.OPENRIG_HOME;
      else process.env.OPENRIG_HOME = prevHome;
    });
    const added = addHumanFragment({
      entityId: "alice",
      class: "human",
      displayName: "Alice",
      address: "alice@external",
      connectorBindings: [],
      prefs: { deliveryClass: "B" },
    }, tmpHome);
    expect(added.ok).toBe(true);
    const aliasHuman = make();
    const qAlias = await aliasHuman.repo.create({ sourceSession: OWNER, destinationSession: "alice@demo", body: "Question for registered person", nudge: false });
    const wAlias = await aliasHuman.repo.create({ sourceSession: "lead@demo", destinationSession: OWNER, body: "Wait on person alias", nudge: false });
    aliasHuman.repo.claim({ qitemId: wAlias.qitemId, destinationSession: OWNER });
    aliasHuman.repo.update({ qitemId: wAlias.qitemId, actorSession: OWNER, state: "blocked", blockedOn: qAlias.qitemId } as never);
    expect((await aliasHuman.tick()).outcome).toMatchObject({ action: "skip", reason: "no-parked-owner" });
    expect(aliasHuman.deliveries).toHaveLength(0);

    // 4. Indirect wait on a conversation question (human_intent = 'decision' on a non-@external conversation address).
    const convQuestion = make();
    const qConv = await convQuestion.repo.create({ sourceSession: OWNER, destinationSession: REVIEWER, body: "Conversation ask", nudge: false });
    convQuestion.db.prepare("UPDATE queue_items SET human_intent = 'decision' WHERE qitem_id = ?").run(qConv.qitemId);
    const wConv = await convQuestion.repo.create({ sourceSession: "lead@demo", destinationSession: OWNER, body: "Wait on person conversation", nudge: false });
    convQuestion.repo.claim({ qitemId: wConv.qitemId, destinationSession: OWNER });
    convQuestion.repo.update({ qitemId: wConv.qitemId, actorSession: OWNER, state: "blocked", blockedOn: qConv.qitemId } as never);
    expect((await convQuestion.tick()).outcome).toMatchObject({ action: "skip", reason: "no-parked-owner" });
    expect(convQuestion.deliveries).toHaveLength(0);

    // 5. External events (with and without timer), typed gates (fold:, auth:), free-text gate, usage-limit blocker, daemon-owned row.
    for (const gate of ["external:release", "fold:review", "auth:token", "waiting on deploy window"]) {
      const g = make();
      const w = await g.repo.create({ sourceSession: "lead@demo", destinationSession: OWNER, body: "gated", nudge: false });
      g.repo.claim({ qitemId: w.qitemId, destinationSession: OWNER });
      g.repo.update({
        qitemId: w.qitemId,
        actorSession: OWNER,
        state: "blocked",
        blockedOn: gate,
        ...(gate === "external:release" ? {} : { wakeAfterSeconds: 1800 }),
      } as never);
      expect((await g.tick()).outcome, gate).toMatchObject({ action: "skip", reason: "no-parked-owner" });
      expect(g.deliveries, gate).toHaveLength(0);
    }

    // external: with timer too
    const extTimed = make();
    const wExt = await extTimed.repo.create({ sourceSession: "lead@demo", destinationSession: OWNER, body: "external timed", nudge: false });
    extTimed.repo.claim({ qitemId: wExt.qitemId, destinationSession: OWNER });
    extTimed.repo.update({ qitemId: wExt.qitemId, actorSession: OWNER, state: "blocked", blockedOn: "external:ci", wakeAfterSeconds: 1800 } as never);
    expect((await extTimed.tick()).outcome).toMatchObject({ action: "skip", reason: "no-parked-owner" });
    expect(extTimed.deliveries).toHaveLength(0);

    // Usage-limit blocker row
    const usageLimit = make();
    const limitBlocker = await usageLimit.repo.create({
      sourceSession: "wake-ladder@system", destinationSession: `wake-ladder@${RIG}`, body: "rate limit",
      tags: [USAGE_LIMIT_BLOCKER_TAG], nudge: false,
    });
    const wLimit = await usageLimit.repo.create({ sourceSession: "lead@demo", destinationSession: OWNER, body: "limited", nudge: false });
    usageLimit.repo.claim({ qitemId: wLimit.qitemId, destinationSession: OWNER });
    usageLimit.repo.update({ qitemId: wLimit.qitemId, actorSession: OWNER, state: "blocked", blockedOn: limitBlocker.qitemId } as never);
    expect((await usageLimit.tick()).outcome).toMatchObject({ action: "skip", reason: "no-parked-owner" });
    expect(usageLimit.deliveries).toHaveLength(0);

    // Daemon-owned blocker (e.g. network request placeholder owned by daemon@kernel)
    const daemonOwned = make();
    const netBlocker = await daemonOwned.repo.create({
      sourceSession: OWNER, destinationSession: OPENRIG_SENDER, body: "remote request", nudge: false,
    });
    const wNet = await daemonOwned.repo.create({ sourceSession: "lead@demo", destinationSession: OWNER, body: "remote wait", nudge: false });
    daemonOwned.repo.claim({ qitemId: wNet.qitemId, destinationSession: OWNER });
    daemonOwned.repo.update({ qitemId: wNet.qitemId, actorSession: OWNER, state: "blocked", blockedOn: netBlocker.qitemId } as never);
    expect((await daemonOwned.tick()).outcome).toMatchObject({ action: "skip", reason: "no-parked-owner" });
    expect(daemonOwned.deliveries).toHaveLength(0);
  });

  it("handles mid-send prompt refusals, counts written/attempted as sent, paces retained/not_reached retries by owner_min_interval_s, and keeps healthy rows out of wake-ladder recovery", async () => {
    // 1. Mid-send interactive prompt refusal -> writes DEPENDENCY_WAIT_HELD_PREFIX, NEVER REFUSED_PREFIX or CLOSE_PREFIX.
    const refused = make();
    const { waitingId: wRef } = await createBlockedOnTask(refused.repo, { continuation: "merge" });
    refused.setDeliver(async () => ({
      status: "failed",
      inputPhase: "not_reached",
      error: `Refused: '${OWNER}' is at an interactive prompt (target_needs_input). No text was sent.`,
    }));
    expect((await refused.tick()).outcome.action).toBe("send");

    refused.setSeatState(OWNER, seatState("node-owner", "idle-at-prompt", "2026-12-23T05:00:00.000Z", {
      needsInput: { count: 1, reason: "permission prompt" },
    }));
    refused.advance(120_000);
    await refused.tick();
    const refTransitions = refused.repo.listTransitions(wRef);
    expect(refTransitions.some((t) => t.transitionNote?.startsWith(REFUSED_PREFIX))).toBe(false);
    expect(refTransitions.some((t) => t.transitionNote?.startsWith(CLOSE_PREFIX))).toBe(false);
    expect(refTransitions.some((t) => t.transitionNote?.startsWith(DEPENDENCY_WAIT_HELD_PREFIX))).toBe(true);
    expect(openPromptRefusals(refTransitions)).toEqual([]);

    // 2. Written or attempted input where confirmation failed -> counted as sent (1 attempt forever on unchanged wait,
    // 0 parked-owner notes, 1 history row across an hour and even past owner_min_interval_s).
    for (const phase of ["written", "attempted"] as const) {
      const u = make();
      const { waitingId: wUnc } = await createBlockedOnTask(u.repo, { continuation: "merge" });
      let attempts = 0;
      u.setDeliver(async () => {
        attempts++;
        return { status: "failed", inputPhase: phase, error: `unconfirmed after ${phase}` };
      });
      for (let i = 0; i < 30; i++) {
        await u.tick();
        u.advance(120_000);
      }
      // Also past owner_min_interval_s (2 hours later): still never repeats text that may have been typed.
      u.advance(2 * 3_600_000);
      const later = await u.tick();
      expect(later.outcome).toMatchObject({ action: "skip", reason: "dependency_wait_unchanged" });
      expect(attempts).toBe(1);
      expect(u.history.countForJob(u.jobId)).toBe(1);
      const ts = u.repo.listTransitions(wUnc);
      expect(ts.filter((t) => t.transitionNote?.startsWith(DEPENDENCY_WAIT_UNCONFIRMED_PREFIX))).toHaveLength(1);
      expect(ts.some((t) => t.transitionNote?.startsWith("parked-owner"))).toBe(false);
    }

    // 3. status "ok" with unknown deliveryFact -> counted as sent once (1 attempt, 0 parked-owner notes, 1 history row).
    const okUnk = make();
    const { waitingId: wOkUnk } = await createBlockedOnTask(okUnk.repo, { continuation: "merge" });
    let okUnkAttempts = 0;
    okUnk.setDeliver(async () => {
      okUnkAttempts++;
      return { status: "ok", fact: { fact: "unknown" } };
    });
    for (let i = 0; i < 30; i++) {
      await okUnk.tick();
      okUnk.advance(120_000);
    }
    expect(okUnkAttempts).toBe(1);
    expect(okUnk.history.countForJob(okUnk.jobId)).toBe(1);
    expect(okUnk.repo.listTransitions(wOkUnk).some((t) => t.transitionNote?.startsWith("parked-owner"))).toBe(false);

    // 4. Retained (typing guard draft hold) and not_reached transport failure: 1 attempt per owner_min_interval_s,
    // quiet in between (1 history row across 30 scans), 0 parked-owner notes, then retries cleanly once the interval ends.
    for (const [label, failResult, expectedPrefix] of [
      ["retained", { status: "retained" as const, inputPhase: "not_reached" as const }, DEPENDENCY_WAIT_HELD_PREFIX],
      ["not_reached", { status: "failed" as const, inputPhase: "not_reached" as const, error: "transport timeout" }, DEPENDENCY_WAIT_FAILED_PREFIX],
    ] as const) {
      const f = make();
      const { waitingId: wFail } = await createBlockedOnTask(f.repo, { continuation: "merge" });
      const nudgeBefore = f.repo.getById(wFail, { waiting: false })!.lastNudgeResult;
      let shouldHoldOrFail = true;
      let attempts = 0;
      f.setDeliver(async (req) => {
        attempts++;
        if (shouldHoldOrFail) return failResult;
        f.deliveries.push(req);
        return { status: "ok", fact: { fact: "accepted" } };
      });
      // 30 scans across 58 minutes (< 1h owner_min_interval_s): exactly 1 attempt, 1 history row, 1 note.
      for (let i = 0; i < 30; i++) {
        const res = await f.tick();
        if (i > 0) {
          expect(res.outcome, label).toMatchObject({ action: "skip", reason: "no-parked-owner" });
          expect(res.history, label).toBeNull();
        }
        f.advance(120_000);
      }
      expect(attempts, label).toBe(1);
      expect(f.history.countForJob(f.jobId), label).toBe(1);
      const ts = f.repo.listTransitions(wFail);
      expect(ts.filter((t) => t.transitionNote?.startsWith(expectedPrefix)), label).toHaveLength(1);
      expect(ts.some((t) => t.transitionNote?.startsWith("parked-owner")), label).toBe(false);
      expect(f.repo.getById(wFail, { waiting: false })!.lastNudgeResult, label).toBe(nudgeBefore);

      // Now past 1h owner_min_interval_s and delivery recovers -> sends once and goes permanently quiet.
      shouldHoldOrFail = false;
      expect((await f.tick()).outcome.action, label).toBe("send");
      expect(f.deliveries, label).toHaveLength(1);
      f.advance(120_000);
      expect((await f.tick()).outcome, label).toMatchObject({ action: "skip", reason: "dependency_wait_unchanged" });
    }

    // 5. Failed soft reminder does NOT trip queueRecoveryOwnsWake even when the row carries an earlier failed nudge.
    const ladder = make();
    const { waitingId: wLad, depId: dLad } = await createBlockedOnTask(ladder.repo, { continuation: "merge" });
    ladder.repo.recordNudgeAttempt(wLad, "failed: tmux timeout");
    ladder.setDeliver(async () => ({ status: "failed", inputPhase: "not_reached", error: "transport timeout" }));
    for (let i = 0; i < 3; i++) {
      await ladder.tick();
      ladder.advance(120_000);
    }
    expect(ladder.repo.listTransitions(wLad).some((t) => t.transitionNote?.startsWith(FAILED_PREFIX))).toBe(false);
    ladder.repo.update({ qitemId: dLad, actorSession: REVIEWER, state: "done", closureReason: "no-follow-on" });
    ladder.repo.claim({ qitemId: wLad, destinationSession: OWNER });
    expect(queueRecoveryOwnsWake(ladder.db, ladder.repo.getById(wLad)!)).toBe(false);
  });

  it("stays quiet when a dependency-wait seat sits beside another quiet seat (queue-only or terminal-server-unreachable) and skips network-instructions notices", async () => {
    // 1. Two seats in one rig: REVIEWER is queue-only (already noted), OWNER is dependency-wait-unchanged.
    const mixedQueueOnly = make({
      includeReviewerInRig: true,
      extraDeps: { isQueueOnlySeat: (s) => s === REVIEWER },
    });
    await createBlockedOnTask(mixedQueueOnly.repo, { depOwner: REVIEWER, depState: "pending", continuation: "merge" });
    mixedQueueOnly.setSeatState(REVIEWER, seatState("node-reviewer", "idle-at-prompt", new Date(Date.now() - 3_600_000).toISOString()));
    for (let i = 0; i < 4; i++) {
      await mixedQueueOnly.tick();
      mixedQueueOnly.advance(120_000);
    }
    const historyBefore = mixedQueueOnly.history.countForJob(mixedQueueOnly.jobId);
    for (let i = 0; i < 30; i++) {
      const res = await mixedQueueOnly.tick();
      expect(res.outcome).toMatchObject({ action: "skip", reason: "all-parked-owners-quiet" });
      expect(res.history).toBeNull();
      mixedQueueOnly.advance(120_000);
    }
    expect(mixedQueueOnly.history.countForJob(mixedQueueOnly.jobId) - historyBefore).toBe(0);
    expect(mixedQueueOnly.deliveries).toHaveLength(1);

    // 2. Two seats in one rig: REVIEWER has terminalServerUnreachable, OWNER is dependency-wait-unchanged.
    const mixedUnreachable = make({
      includeReviewerInRig: true,
      extraDeps: { terminalServerUnreachable: (s) => s === REVIEWER },
    });
    await createBlockedOnTask(mixedUnreachable.repo, { depOwner: REVIEWER, depState: "pending", continuation: "merge" });
    mixedUnreachable.setSeatState(REVIEWER, seatState("node-reviewer", "idle-at-prompt", new Date(Date.now() - 3_600_000).toISOString()));
    expect((await mixedUnreachable.tick()).outcome.action).toBe("send");
    mixedUnreachable.advance(120_000);
    const unreachableBefore = mixedUnreachable.history.countForJob(mixedUnreachable.jobId);
    for (let i = 0; i < 30; i++) {
      const res = await mixedUnreachable.tick();
      expect(res.outcome).toMatchObject({ action: "skip", reason: "all-parked-owners-quiet" });
      expect(res.history).toBeNull();
      mixedUnreachable.advance(120_000);
    }
    expect(mixedUnreachable.history.countForJob(mixedUnreachable.jobId) - unreachableBefore).toBe(0);

    // 3. Network instructions notice from daemon@kernel (#5333) is skipped by dependencyWaitView.
    const noticeHarness = make();
    const noticeId = "qitem-network-instructions-0123456789abcdef-89abcdef";
    noticeHarness.db.prepare(
      `INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body)
       VALUES (?, ?, ?, ?, ?, 'pending', 'routine', 'standing network instructions')`,
    ).run(noticeId, new Date().toISOString(), new Date().toISOString(), OPENRIG_SENDER, REVIEWER);
    const wNotice = await noticeHarness.repo.create({ sourceSession: "lead@demo", destinationSession: OWNER, body: "wait on notice", nudge: false });
    noticeHarness.repo.claim({ qitemId: wNotice.qitemId, destinationSession: OWNER });
    noticeHarness.repo.update({ qitemId: wNotice.qitemId, actorSession: OWNER, state: "blocked", blockedOn: noticeId });
    expect(noticeHarness.repo.dependencyWaitView(wNotice.qitemId)).toBeNull();
    expect((await noticeHarness.tick()).outcome).toMatchObject({ action: "skip", reason: "no-parked-owner" });
  });

  it("defers while a background shell is recorded, aborts if new open work arrives at delivery boundary, skips self-blocks, and rotates fairly with parked seats", async () => {
    // 1. A recorded background shell stays quiet at any age; clearing it makes the idle wait eligible.
    const bg = make({ extraDeps: { backgroundShellGraceMs: 10 * 60_000 } });
    await createBlockedOnTask(bg.repo, { continuation: "merge" });
    bg.setSeatState(OWNER, seatState("node-owner", "idle-at-prompt", new Date(Date.now() - 3_600_000).toISOString(), {
      backgroundWork: { rung: "pane-shell", observedAt: new Date(Date.now() - 5 * 60_000).toISOString() },
    }));
    const inBg = await bg.tick();
    expect(inBg.outcome).toMatchObject({ action: "skip", reason: "no-parked-owner" });
    expect(inBg.history).toBeNull();
    expect(bg.deliveries).toHaveLength(0);
    bg.advance(6 * 60_000);
    const afterBg = await bg.tick();
    expect(afterBg.outcome).toMatchObject({ action: "skip", reason: "no-parked-owner" });
    expect(afterBg.history).toBeNull();
    expect(bg.deliveries).toHaveLength(0);
    bg.setSeatState(OWNER, seatState("node-owner", "idle-at-prompt", new Date(Date.now() - 3_600_000).toISOString()));
    const clearedBg = await bg.tick();
    expect(clearedBg.outcome.action).toBe("send");
    expect(clearedBg.outcome.notes?.["evidence"]).toBe("arbitrated-idle-at-prompt; dependency-wait");
    expect(bg.deliveries).toHaveLength(1);

    // 2. Delivery-boundary recheck: if a new open task arrives between diagnosis and listOpenIds, abort quietly.
    const race = make();
    const { waitingId: wRace } = await createBlockedOnTask(race.repo, { continuation: "merge" });
    const racePolicy = makeParkedOwnerConsumerPolicy({
      diagnoseRig: () => ({ seats: [race.diagnoseOwner() as never] }),
      history: { listForJob: () => [], countForJob: () => 0 },
      rows: {
        listTransitions: (id) => race.repo.listTransitions(id),
        appendNote: () => ({ ok: true }),
        recordNudgeResult: () => {},
        listOpenIds: () => [wRace, "qitem-just-arrived"],
        readDependencyWait: (id) => race.repo.dependencyWaitView(id),
      },
      occupantGeneration: () => "gen-owner-1",
      now: () => Date.now(),
    });
    expect(await racePolicy.evaluate({
      jobId: "job-race", policy: PARKED_OWNER_POLICY_NAME, target: { session: makeRigAnchor(RIG) },
      intervalSeconds: 120, activeWakeIntervalSeconds: null, scanIntervalSeconds: null, context: {},
      lastEvaluationAt: null, lastFireAt: null, registeredBySession: "daemon@kernel",
      registeredAt: new Date().toISOString(),
    })).toMatchObject({ action: "skip", reason: "no-parked-owner" });

    // 3. Self-blocked row returns null from dependencyWaitView.
    const selfBlock = make();
    const row = await selfBlock.repo.create({ sourceSession: "lead@demo", destinationSession: OWNER, body: "self", nudge: false });
    selfBlock.db.prepare("UPDATE queue_items SET state = 'blocked', blocked_on = ? WHERE qitem_id = ?").run(row.qitemId, row.qitemId);
    expect(selfBlock.repo.dependencyWaitView(row.qitemId)).toBeNull();

    // 4. Rotation: OWNER (dependency-wait) and REVIEWER (parked on pending dep) both get their reminders in turn.
    const rot = make({ includeReviewerInRig: true });
    await createBlockedOnTask(rot.repo, { depState: "pending", continuation: "merge" });
    rot.setSeatState(REVIEWER, seatState("node-reviewer", "idle-at-prompt", new Date(Date.now() - 3_600_000).toISOString()));
    const first = await rot.tick();
    expect(first.outcome.action).toBe("send");
    rot.advance(120_000);
    const second = await rot.tick();
    expect(second.outcome.action).toBe("send");
    expect(rot.deliveries.map((d) => d.targetSession).sort()).toEqual([OWNER, REVIEWER].sort());
  });

  it("does not hold back the real parked-owner reminder or raise a false escalation after the dependency finishes", async () => {
    const escalations: Array<{ seat: string; qitemIds: string[]; deliveredAt: string; episodeKey: string }> = [];
    const h = make({
      extraDeps: {
        escalateUnclaimed: async (input) => {
          escalations.push(input);
          return ["lead@demo"];
        },
      },
    });
    const { waitingId, depId } = await createBlockedOnTask(h.repo, {
      continuation: "merge once review passes",
    });

    // T=0: soft dependency-wait reminder goes out while waitingId is blocked on depId.
    const soft = await h.tick();
    expect(soft.outcome.action).toBe("send");
    expect(soft.outcome.notes?.["reminderKind"]).toBe(DEPENDENCY_WAIT_REMINDER_KIND);
    expect(h.deliveries).toHaveLength(1);

    // Reconcile the soft reminder.
    h.advance(2 * 60_000);
    expect((await h.tick()).outcome).toMatchObject({ action: "skip", reason: "dependency_wait_unchanged" });

    // T=14m: dependency finishes; waitingId unblocks to pending. Seat is now truly parked on waitingId.
    h.advance(12 * 60_000);
    h.repo.update({ qitemId: depId, actorSession: REVIEWER, state: "done", closureReason: "no-follow-on" });
    expect(h.repo.getById(waitingId, { waiting: false })!.state).toBe("pending");
    expect(h.diagnoseOwner().parked).toBe(true);

    // T=16m (past 15m from the soft reminder, well inside the 1h owner_min_interval_s):
    // must send the real "You are parked" reminder immediately, NOT hold it back and NOT escalate to the lead.
    h.advance(2 * 60_000);
    const real = await h.tick();
    expect(real.outcome.action).toBe("send");
    expect(real.outcome.notes?.["reminderKind"]).toBeUndefined();
    expect(h.deliveries).toHaveLength(2);
    expect(h.deliveries[1]!.message).toContain("You are parked");
    expect(h.deliveries[1]!.message).toContain(waitingId);
    expect(escalations).toEqual([]);

    // Reconcile the real parked-owner reminder at T=18m: still no escalation (only 2m since real reminder).
    h.advance(2 * 60_000);
    expect((await h.tick()).outcome).toMatchObject({ action: "skip", reason: "all-parked-owners-deferred" });
    expect(escalations).toEqual([]);

    // Escalation fires ONLY past PARKED_OWNER_ESCALATE_AFTER_MS after the REAL parked-owner reminder.
    h.advance(PARKED_OWNER_ESCALATE_AFTER_MS);
    await h.tick();
    expect(escalations).toHaveLength(1);
    expect(escalations[0]!.qitemIds).toEqual([waitingId]);
    expect(escalations[0]!.episodeKey).toBe(real.outcome.notes?.["episodeKey"]);

    // Filtered latestAcceptedSendTo still finds an earlier ordinary reminder behind a newer dependency-wait send,
    // and plans through idx_watchdog_history_sent_ok with no temporary sort.
    const ordinary = h.history.latestAcceptedSendTo(h.jobId, OWNER, "gen-owner-1", {
      excludeReminderKind: DEPENDENCY_WAIT_REMINDER_KIND,
    });
    expect(ordinary?.evaluationNotes?.["reminderKind"]).toBeUndefined();
    expect(ordinary?.evaluationNotes?.["episodeKey"]).toBe(real.outcome.notes?.["episodeKey"]);
    const plan = (h.db.prepare(
      `EXPLAIN QUERY PLAN SELECT * FROM watchdog_history WHERE job_id = ? AND delivery_target_session = ? AND outcome = 'sent'
         AND delivery_status = 'ok' AND json_extract(evaluation_notes, '$.deliveryFact') = 'accepted'
         AND json_extract(evaluation_notes, '$.occupantGeneration') = ?
         AND COALESCE(json_extract(evaluation_notes, '$.reminderKind'), '') != ?
       ORDER BY history_id DESC LIMIT 1`,
    ).all(h.jobId, OWNER, "gen-owner-1", DEPENDENCY_WAIT_REMINDER_KIND) as Array<{ detail: string }>)
      .map((r) => r.detail)
      .join(" | ");
    expect(plan).toContain("idx_watchdog_history_sent_ok");
    expect(plan).not.toContain("TEMP B-TREE");
  });

  it("stays quiet with an unknown identity, allowing one extra reminder when identity becomes readable", async () => {
    const h = make();
    h.setGeneration(OWNER, null);
    await createBlockedOnTask(h.repo, { continuation: "merge once reviewed" });

    // First scan sends once.
    const first = await h.tick();
    expect(first.outcome.action).toBe("send");
    expect(h.deliveries).toHaveLength(1);
    expect(h.deliveries[0]?.message).toContain("If an unreadable occupant identity becomes known, one more reminder may be sent.");

    // Next 6 scans across 12 minutes stay quiet (no repeat sends, no history noise).
    for (let i = 0; i < 6; i++) {
      h.advance(2 * 60_000);
      const next = await h.tick();
      expect(next.outcome).toMatchObject({ action: "skip", reason: "dependency_wait_unchanged" });
      expect(next.history).toBeNull();
    }
    expect(h.deliveries).toHaveLength(1);

    // Identity recovery is an explicit exception, even without proving that the actual occupant changed.
    h.setGeneration(OWNER, "gen-owner-known");
    h.advance(2 * 60_000);
    expect((await h.tick()).outcome.action).toBe("send");
    expect(h.deliveries).toHaveLength(2);
    h.advance(2 * 60_000);
    expect((await h.tick()).outcome).toMatchObject({ action: "skip", reason: "dependency_wait_unchanged" });

    // Transiently losing generation afterwards does not re-spam either.
    h.setGeneration(OWNER, null);
    h.advance(2 * 60_000);
    expect((await h.tick()).outcome).toMatchObject({ action: "skip", reason: "dependency_wait_unchanged" });
    expect(h.deliveries).toHaveLength(2);
  });

  it("rechecks held-row states and hold health after a between-seat yield while preserving mixed healthy holds", async () => {
    const setupYieldRace = async (opts: {
      withoutDiagnoseSeat?: boolean;
      mutateDuringYield: (repo: QueueRepository, ids: { secondId: string; dep2Id: string }) => void;
    }) => {
      const FIRST = "aaa-lead@demo";
      let mutated = false;
      const h = make({
        extraDeps: {
          diagnoseRig: () =>
            diagnoseRigParked(
              {
                getSeatState: (seatNodeId) =>
                  seatNodeId === "node-first"
                    ? seatState("node-first", "working")
                    : seatState("node-owner", "idle-at-prompt", new Date(Date.now() - 10 * 60_000).toISOString()),
                listOpenObligations: (destination, limit) => ({ rows: h.repo.listOpenObligations(destination, limit), limit }),
                getParkWake: (qitemId) => h.repo.getParkWakeStatus(qitemId),
                servedByOwnReminder: (qitemId) => h.repo.parkWakeServedByOwnReminder(qitemId),
              },
              [
                { seatNodeId: "node-first", sessionName: FIRST },
                { seatNodeId: "node-owner", sessionName: OWNER },
              ],
            ) as never,
          ...(opts.withoutDiagnoseSeat ? { diagnoseSeat: undefined } : {}),
          terminalServerUnreachable: (session) => {
            // Runs synchronously for FIRST before the setImmediate yield to OWNER.
            if (session === FIRST && !mutated) {
              mutated = true;
              setImmediate(() => opts.mutateDuringYield(h.repo, ids));
            }
            return false;
          },
        },
      });
      const firstWait = await createBlockedOnTask(h.repo, {
        waitingSummary: "Wait on review",
        continuation: "merge once approved",
      });
      const secondWait = await createBlockedOnTask(h.repo, {
        waitingSummary: "Wait on second task",
        depOwner: PEER,
        continuation: "run integration",
      });
      const ids = { secondId: secondWait.waitingId, dep2Id: secondWait.depId };
      return { h, firstWait, secondWait };
    };

    // 1. Second held row unparks to pending during the between-seat yield (with diagnoseSeat):
    //    must defer the soft reminder because actionable work now exists.
    const unparked = await setupYieldRace({
      mutateDuringYield: (repo, { dep2Id }) => {
        repo.update({ qitemId: dep2Id, actorSession: PEER, state: "done", closureReason: "no-follow-on" });
      },
    });
    expect(unparked.h.repo.getById(unparked.secondWait.waitingId)?.state).toBe("blocked");
    const unparkedRes = await unparked.h.tick();
    expect(unparked.h.repo.getById(unparked.secondWait.waitingId)?.state).toBe("pending");
    expect(unparkedRes.outcome.action).toBe("skip");
    expect(unparked.h.deliveries).toHaveLength(0);

    // 2. Same blocked -> pending yield race without diagnoseSeat wired: transition-state fallback still defers.
    const unparkedFallback = await setupYieldRace({
      withoutDiagnoseSeat: true,
      mutateDuringYield: (repo, { dep2Id }) => {
        repo.update({ qitemId: dep2Id, actorSession: PEER, state: "done", closureReason: "no-follow-on" });
      },
    });
    const fallbackRes = await unparkedFallback.h.tick();
    expect(unparkedFallback.h.repo.getById(unparkedFallback.secondWait.waitingId)?.state).toBe("pending");
    expect(fallbackRes.outcome.action).toBe("skip");
    expect(unparkedFallback.h.deliveries).toHaveLength(0);

    // 3. Second held row loses its healthy blocker wake during the between-seat yield:
    //    must defer the soft reminder because the seat now has an unhealthy hold.
    const unhealthy = await setupYieldRace({
      mutateDuringYield: (repo, { secondId }) => {
        // Clear blocker reference without unparking so the held row becomes unhealthy.
        repo.db.prepare("UPDATE queue_items SET blocked_on = NULL WHERE qitem_id = ?").run(secondId);
      },
    });
    const unhealthyRes = await unhealthy.h.tick();
    expect(unhealthy.h.repo.getById(unhealthy.secondWait.waitingId)?.blockedOn).toBeNull();
    expect(unhealthyRes.outcome.action).toBe("skip");
    expect(unhealthy.h.deliveries).toHaveLength(0);

    // 4. Positive control: mixed healthy holds (open-task wait + healthy external: hold) unchanged across
    //    the between-seat yield still send the neutral mixed-hold reminder.
    const FIRST = "aaa-lead@demo";
    const mixed = make({
      extraDeps: {
        diagnoseRig: () =>
          diagnoseRigParked(
            {
              getSeatState: (seatNodeId) =>
                seatNodeId === "node-first"
                  ? seatState("node-first", "working")
                  : seatState("node-owner", "idle-at-prompt", new Date(Date.now() - 10 * 60_000).toISOString()),
              listOpenObligations: (destination, limit) => ({ rows: mixed.repo.listOpenObligations(destination, limit), limit }),
              getParkWake: (qitemId) => mixed.repo.getParkWakeStatus(qitemId),
              servedByOwnReminder: (qitemId) => mixed.repo.parkWakeServedByOwnReminder(qitemId),
            },
            [
              { seatNodeId: "node-first", sessionName: FIRST },
              { seatNodeId: "node-owner", sessionName: OWNER },
            ],
          ) as never,
      },
    });
    const { waitingId } = await createBlockedOnTask(mixed.repo, { continuation: "merge once approved" });
    const ext = await mixed.repo.create({ sourceSession: "lead@demo", destinationSession: OWNER, summary: "Watch release", body: "watch", nudge: false });
    mixed.repo.claim({ qitemId: ext.qitemId, destinationSession: OWNER });
    mixed.repo.update({ qitemId: ext.qitemId, actorSession: OWNER, state: "blocked", blockedOn: "external:release-window" });

    const mixedRes = await mixed.tick();
    expect(mixedRes.outcome.action).toBe("send");
    expect(mixed.deliveries).toHaveLength(1);
    expect(mixed.deliveries[0]!.message).toContain(waitingId);
    expect(mixed.deliveries[0]!.message).toContain("no actionable work; this held task is waiting on another open task");
  });

  it.each([
    {
      label: "retained",
      prefix: DEPENDENCY_WAIT_HELD_PREFIX,
      firstDelivery: () => ({ status: "retained" as const, error: "busy" }),
    },
    {
      label: "interactive-refusal",
      prefix: DEPENDENCY_WAIT_HELD_PREFIX,
      firstDelivery: () => ({
        status: "failed" as const,
        inputPhase: "not_reached" as const,
        error: `Refused: '${OWNER}' is at an interactive prompt`,
      }),
    },
    {
      label: "pre-input-failure",
      prefix: DEPENDENCY_WAIT_FAILED_PREFIX,
      firstDelivery: () => ({
        status: "failed" as const,
        inputPhase: "not_reached" as const,
        error: "pane temporarily unavailable",
      }),
    },
  ])("preserves retry pacing on every covered wait after primary closes and history evicts ($label)", async ({ prefix, firstDelivery }) => {
    const h = make({ contextYaml: "  owner_min_interval_s: 600\n" });
    const w1 = await createBlockedOnTask(h.repo, {
      waitingSummary: "Wait A",
      continuation: "finish A",
    });
    const w2 = await createBlockedOnTask(h.repo, {
      waitingSummary: "Wait B",
      depOwner: PEER,
      continuation: "finish B",
    });
    const [primaryId, secondaryId] = [w1.waitingId, w2.waitingId].sort();

    let attempts = 0;
    h.setDeliver(async (req) => {
      attempts += 1;
      if (attempts === 1) return firstDelivery();
      h.deliveries.push(req);
      return { status: "ok", fact: { fact: "accepted" } };
    });

    // Attempt 1 covers both waits and lands in the retriable non-delivered branch.
    await h.tick();
    expect(attempts).toBe(1);

    // Reconcile on the next scan inside owner_min_interval_s: both waits receive the paced attempt note.
    h.advance(60_000);
    expect((await h.tick()).outcome.action).toBe("skip");
    expect(attempts).toBe(1);
    for (const id of [primaryId!, secondaryId!]) {
      expect(h.repo.listTransitions(id).some((t) => t.transitionNote?.startsWith(prefix))).toBe(true);
    }

    // Complete primary wait and push >25 newer history rows so the original attempt is evicted from recent(25).
    h.repo.update({ qitemId: primaryId!, actorSession: OWNER, state: "done", closureReason: "no-follow-on" });
    for (let i = 0; i < 30; i++) {
      h.advance(1_000);
      h.history.record({
        jobId: h.jobId,
        evaluatedAt: new Date(Date.now()).toISOString(),
        outcome: "skipped",
        skipReason: `evict-${i}`,
        evaluationNotes: { filler: i },
      });
    }
    expect(h.history.listForJob(h.jobId, 25).every((e) => e.deliveryStatus === null)).toBe(true);

    // Still within owner_min_interval_s (600s from attempt 1): secondary wait must stay paced from its own transition note.
    h.advance(60_000);
    expect((await h.tick()).outcome.action).toBe("skip");
    expect(attempts).toBe(1);

    // Once owner_min_interval_s elapses, secondary wait retries and delivers cleanly.
    h.advance(500_000);
    const retry = await h.tick();
    expect(retry.outcome.action).toBe("send");
    expect(attempts).toBe(2);
    expect(h.deliveries).toHaveLength(1);
    expect(h.deliveries[0]!.message).toContain(secondaryId!);
    expect(h.deliveries[0]!.message).not.toContain(primaryId!);
  });

  it("defers the soft reminder when obligation diagnosis is incomplete (capped)", async () => {
    let capLimit = 1;
    const h = make({
      extraDeps: {
        diagnoseRig: () =>
          diagnoseRigParked(
            {
              getSeatState: () => seatState("node-owner", "idle-at-prompt", new Date(Date.now() - 10 * 60_000).toISOString()),
              listOpenObligations: (destination) => ({ rows: h.repo.listOpenObligations(destination, capLimit), limit: capLimit }),
              getParkWake: (qitemId) => h.repo.getParkWakeStatus(qitemId),
              servedByOwnReminder: (qitemId) => h.repo.parkWakeServedByOwnReminder(qitemId),
            },
            [{ seatNodeId: "node-owner", sessionName: OWNER }],
          ) as never,
        diagnoseSeat: (seat) =>
          diagnoseSeatParked(
            {
              getSeatState: () => seatState("node-owner", "idle-at-prompt", new Date(Date.now() - 10 * 60_000).toISOString()),
              listOpenObligations: (destination) => ({ rows: h.repo.listOpenObligations(destination, capLimit), limit: capLimit }),
              getParkWake: (qitemId) => h.repo.getParkWakeStatus(qitemId),
              servedByOwnReminder: (qitemId) => h.repo.parkWakeServedByOwnReminder(qitemId),
            },
            seat,
          ) as never,
      },
    });
    // One healthy held wait hitting the read cap (rows.length === limit -> complete: false)
    // must not claim "no actionable work" because older pending rows could sit past the cap.
    const { waitingId } = await createBlockedOnTask(h.repo, { continuation: "merge once ready" });
    expect((await h.tick()).outcome.action).toBe("skip");
    expect(h.deliveries).toHaveLength(0);

    // Once the diagnosis read is complete (rows.length < limit -> complete: true), the reminder sends.
    capLimit = 500;
    const sent = await h.tick();
    expect(sent.outcome.action).toBe("send");
    expect(h.deliveries).toHaveLength(1);
    expect(h.deliveries[0]!.message).toContain(waitingId);
  });

  it("excludes known blocker loops from dependency-wait reminders even when a live timer keeps the hold healthy", async () => {
    const h = make({ contextYaml: "  owner_min_interval_s: 0\n" });
    const { waitingId, depId } = await createBlockedOnTask(h.repo, {
      wakeAfterSeconds: 3600,
      continuation: "resume after dependency",
    });
    // Close the cycle: depId waits back on waitingId while waitingId still has its live timer.
    h.repo.update({
      qitemId: depId,
      actorSession: REVIEWER,
      state: "blocked",
      blockedOn: waitingId,
      transitionNote: "waiting back on owner",
    });

    // Preserve timer liveness and parked-health semantics (#4712): the seat stays healthy and not parked.
    const diag = h.diagnoseOwner();
    expect(diag.parked).toBe(false);
    expect(diag.obligations.held).toHaveLength(1);
    expect(diag.obligations.held[0]).toMatchObject({
      qitemId: waitingId,
      healthy: true,
      wake: expect.objectContaining({
        kind: "timer",
        live: true,
        blockerLoop: expect.arrayContaining([waitingId, depId]),
      }),
    });

    // Despite the live timer keeping the hold healthy, a known blocker loop must not get a soft dependency-wait reminder.
    expect((await h.tick()).outcome.action).toBe("skip");
    expect(h.deliveries).toHaveLength(0);

    // Positive control: once the loop is broken while keeping the live timer, the reminder sends normally.
    h.repo.update({
      qitemId: depId,
      actorSession: REVIEWER,
      state: "blocked",
      blockedOn: "external:ci",
      transitionNote: "waiting on CI instead",
    });
    expect(h.diagnoseOwner().obligations.held[0]?.wake?.blockerLoop).toBeUndefined();
    const sent = await h.tick();
    expect(sent.outcome.action).toBe("send");
    expect(h.deliveries).toHaveLength(1);
    expect(h.deliveries[0]!.message).toContain(waitingId);
  });

  it("reminds a timer-held owner when a deeper blocker-loop read is unavailable and says so", async () => {
    const h = make({ contextYaml: "  owner_min_interval_s: 0\n" });
    const { waitingId, depId } = await createBlockedOnTask(h.repo, {
      wakeAfterSeconds: 3600,
      continuation: "resume after dependency",
    });
    const deeper = await h.repo.create({
      sourceSession: REVIEWER,
      destinationSession: PEER,
      summary: "Dependency's own work",
      body: "Finish the second-hop task",
      nudge: false,
    });
    h.repo.claim({ qitemId: deeper.qitemId, destinationSession: PEER });
    h.repo.update({ qitemId: depId, actorSession: REVIEWER, state: "blocked", blockedOn: deeper.qitemId });
    const isPersonAddress = h.repo.isPersonAddress.bind(h.repo);
    const lookup = vi.spyOn(h.repo, "isPersonAddress").mockImplementation(value => {
      if (value === deeper.qitemId) throw new Error("person lookup unavailable");
      return isPersonAddress(value);
    });
    try {
      const diag = h.diagnoseOwner();
      expect(diag.parked).toBe(false);
      expect(diag.obligations.held).toEqual([expect.objectContaining({
        qitemId: waitingId,
        healthy: true,
        wake: expect.objectContaining({ kind: "timer", live: true, blockerLoopUnavailable: true }),
      })]);
      // The direct wait remains readable, so its own catch cannot mask removal of the loop-unavailable guard.
      expect(h.repo.dependencyWaitView(waitingId)).toMatchObject({
        qitemId: waitingId,
        dependency: { qitemId: depId, state: "blocked", owner: REVIEWER },
      });
      expect((await h.tick()).outcome.action).toBe("send");
      expect(h.deliveries).toHaveLength(1);
      expect(h.deliveries[0]?.message).toContain(waitingId);
      expect(h.deliveries[0]?.message).toContain("The deeper dependency chain could not be checked.");
      expect(h.deliveries[0]?.message).not.toMatch(/no (?:dependency |blocker )?loop/i);
    } finally {
      lookup.mockRestore();
    }

    // The same wait was already reminded: recovering the read does not send it again.
    expect(h.diagnoseOwner().obligations.held[0]?.wake?.blockerLoopUnavailable).toBeUndefined();
    expect((await h.tick()).outcome.action).toBe("skip");
    expect(h.deliveries).toHaveLength(1);
  });
});
