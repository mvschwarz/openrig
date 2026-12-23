// #4712 — two rows parked on each other are accepted, but nothing on the loop can release the next. The wake read finds
// the loop (never live, named as walked), so the parked query reads each row as an unhealthy hold, names the loop, and
// the stuck sweep reports a row that waits on the loop from outside it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { diagnoseSeatParked } from "../src/domain/parked-query.js";
import { createStuckSweepStatus, findingDedupTag, runStuckSweep, STUCK_SWEEP_FINDING_TAG } from "../src/domain/queue-stuck-sweep.js";
import { recoveryTag } from "../src/domain/queue-recovery.js";
import { makeParkedOwnerConsumerPolicy, makeRigAnchor, PARKED_OWNER_POLICY_NAME } from "../src/domain/policies/parked-owner-consumer.js";
import type { PolicyJob } from "../src/domain/policies/types.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import type { QueueWakeRepository } from "../src/domain/queue-wake-repository.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import { watchdogHistorySchema } from "../src/db/migrations/032_watchdog_history.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

let db: Database.Database;
let repo: QueueRepository;

beforeEach(() => {
  db = cloneAllMigrationsTestDb();
  repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
  repo.attachTransport({ send: async () => ({ ok: true, verified: true, sent: true, inputPhase: "written" }) });
});
afterEach(async () => {
  await new Promise<void>((resolve) => setImmediate(resolve));
  db.close();
});

async function claimed(seat: string): Promise<string> {
  const row = await repo.create({ sourceSession: "orch@rig", destinationSession: seat, body: `work for ${seat}`, nudge: false });
  repo.update({ qitemId: row.qitemId, actorSession: seat, state: "in-progress", transitionNote: "on it" });
  return row.qitemId;
}

function park(qitemId: string, seat: string, on: string): void {
  repo.update({ qitemId, actorSession: seat, state: "blocked", blockedOn: on, transitionNote: `waits on ${on}` });
}

/** The parked-owner reminder built from the seat's real diagnosis; null when it sends nothing. */
async function reminder(seat: string): Promise<string | null> {
  const d = seatDiagnosis(seat);
  const ids = [...d.obligations.items.map((r) => r.qitemId), ...d.obligations.held.map((r) => r.qitemId)];
  const result = await makeParkedOwnerConsumerPolicy({
    diagnoseRig: () => ({ seats: [d] }),
    history: { listForJob: () => [], countForJob: () => 0, latestAcceptedSendTo: () => null, refusedAttemptSince: () => false },
    rows: { listTransitions: () => [], appendNote: () => ({ ok: true }), recordNudgeResult: () => {}, listOpenIds: () => ids },
    occupantGeneration: () => "gen-1",
  }).evaluate({ jobId: "job-loop", policy: PARKED_OWNER_POLICY_NAME, target: { session: makeRigAnchor("rig") },
    intervalSeconds: 120, activeWakeIntervalSeconds: null, scanIntervalSeconds: null, context: {}, lastEvaluationAt: null,
    lastFireAt: null, registeredBySession: "daemon@kernel", registeredAt: "2026-01-01T00:00:00.000Z" } as PolicyJob);
  return result.action === "send" ? result.message : null;
}

function seatDiagnosis(seat: string) {
  return diagnoseSeatParked({
    getSeatState: () => ({ activity: "idle-at-prompt", needsInput: { count: 0, reason: null }, decidedBy: "test" }) as never,
    listOpenObligations: (destination, limit) => ({ rows: repo.list({ limit: 500 })
      .filter((r) => r.destinationSession === destination && ["pending", "in-progress", "blocked"].includes(r.state))
      .map((r) => ({ qitemId: r.qitemId, state: r.state as "blocked", blockedOn: r.blockedOn })), limit }),
    getParkWake: (id) => repo.getParkWakeStatus(id),
  }, { seatNodeId: seat, sessionName: seat });
}

describe("#4712 blocker loops", () => {
  it("accepts the park that closes a loop, and reads both rows as a loop that is never live", async () => {
    const x = await claimed("a@rig");
    const y = await claimed("b@rig");
    park(x, "a@rig", y);
    expect(repo.getParkWakeStatus(x)).toMatchObject({ kind: "blocker", ref: y, live: true });
    expect(repo.getParkWakeStatus(x)?.blockerLoop).toBeUndefined();

    expect(() => park(y, "b@rig", x)).not.toThrow();
    expect(repo.getById(y)?.state).toBe("blocked");
    expect(repo.getParkWakeStatus(x)).toMatchObject({ ref: y, live: false, blockerLoop: [y, x, y] });
    expect(repo.getParkWakeStatus(y)).toMatchObject({ ref: x, live: false, blockerLoop: [x, y, x] });
  });

  it("reads a row parked on itself as a loop of one row", async () => {
    const x = await claimed("a@rig");
    park(x, "a@rig", x);
    expect(repo.getParkWakeStatus(x)).toMatchObject({ kind: "blocker", ref: x, live: false, blockerLoop: [x, x] });
  });

  it("the parked query reads each row in the loop as an unhealthy hold and names the loop", async () => {
    const x = await claimed("a@rig");
    const y = await claimed("b@rig");
    park(x, "a@rig", y);
    park(y, "b@rig", x);
    const d = seatDiagnosis("a@rig");
    expect(d.parked).toBe(true);
    expect(d.obligations.held).toEqual([expect.objectContaining({ qitemId: x, healthy: false })]);
    expect(d.reason).toContain(`${x} is in a blocker loop (${y} -> ${x} -> ${y})`);
  });

  it("a row waiting on the loop is unhealthy too, and the loop lifts when one row in it closes", async () => {
    const x = await claimed("a@rig");
    const y = await claimed("b@rig");
    const z = await claimed("c@rig");
    park(x, "a@rig", y);
    park(y, "b@rig", x);
    park(z, "c@rig", x);
    expect(repo.getParkWakeStatus(z)).toMatchObject({ ref: x, live: false, blockerLoop: [x, y, x] });
    expect(seatDiagnosis("c@rig").reason).toContain(`${z} waits on ${x}, which leads into a blocker loop (${x} -> ${y} -> ${x})`);

    repo.update({ qitemId: y, actorSession: "b@rig", state: "done", closureReason: "no-follow-on", transitionNote: "dropped" });
    expect(repo.getParkWakeStatus(z)?.blockerLoop).toBeUndefined();
    expect(repo.getParkWakeStatus(x)?.blockerLoop).toBeUndefined();
  });

  it("a chain that ends on a row that isn't blocked is not a loop", async () => {
    const x = await claimed("a@rig");
    const y = await claimed("b@rig");
    const z = await claimed("c@rig");
    park(x, "a@rig", y);
    park(y, "b@rig", z);
    expect(repo.getParkWakeStatus(x)).toMatchObject({ ref: y, live: true });
    expect(repo.getParkWakeStatus(x)?.blockerLoop).toBeUndefined();
  });

  describe("when the loop check can't be read", () => {
    const failPersonLookups = (blocker: string) => {
      const real = repo.isPersonAddress.bind(repo);
      vi.spyOn(repo, "isPersonAddress").mockImplementation((value: string) => {
        if (value === blocker) throw new Error("person lookup failed");
        return real(value);
      });
    };
    afterEach(() => { vi.restoreAllMocks(); });

    it("a timer park still reads as its live timer, marked loop-unavailable rather than loop-free", async () => {
      const x = await claimed("a@rig");
      const y = await claimed("b@rig");
      repo.update({ qitemId: x, actorSession: "a@rig", state: "blocked", blockedOn: y, wakeAfterSeconds: 3600, transitionNote: "wait" });
      failPersonLookups(y);
      const wake = repo.getParkWakeStatus(x)!;
      expect(wake).toMatchObject({ kind: "timer", live: true, intervalSeconds: 3600, blockerLoopUnavailable: true });
      expect(wake.blockerLoop).toBeUndefined();
    });

    it("a loop that can be read is still reported, with no unavailable mark", async () => {
      const x = await claimed("a@rig");
      const y = await claimed("b@rig");
      repo.update({ qitemId: x, actorSession: "a@rig", state: "blocked", blockedOn: y, wakeAfterSeconds: 3600, transitionNote: "wait" });
      park(y, "b@rig", x);
      failPersonLookups("unrelated@elsewhere");
      const wake = repo.getParkWakeStatus(x)!;
      expect(wake).toMatchObject({ kind: "timer", live: true, blockerLoop: [y, x, y] });
      expect(wake.blockerLoopUnavailable).toBeUndefined();
    });

    /** Every blocker walk fails, as a failed row lookup would. */
    const failLoopReads = () => {
      const wakeRepo = (repo as unknown as { wakeRepo: QueueWakeRepository }).wakeRepo;
      vi.spyOn(wakeRepo, "blockerWalk").mockImplementation(() => { throw new Error("row lookup failed"); });
    };

    it("a blocker park on an open row is not live, and the diagnosis says the loop check couldn't be read", async () => {
      const x = await claimed("a@rig");
      const y = await claimed("b@rig");
      park(x, "a@rig", y);
      failLoopReads();
      expect(repo.getParkWakeStatus(x)).toMatchObject({ kind: "blocker", ref: y, live: false, blockerLoopUnavailable: true });
      const d = seatDiagnosis("a@rig");
      expect(d.obligations.held).toEqual([expect.objectContaining({ qitemId: x, healthy: false })]);
      expect(d.reason).toContain(`${x} waits on ${y}, but whether its blocker chain loops couldn't be read`);
    });

    it("keeps an open blocker-loop finding while the loop can't be read, and makes no new one from it", async () => {
      const x = await claimed("a@rig");
      const y = await claimed("b@rig");
      const z = await claimed("c@rig");
      park(x, "a@rig", y);
      park(y, "b@rig", x);
      park(z, "c@rig", x);
      const later = new Date(Date.now() + 6 * 60 * 60_000);
      const sweep = () => runStuckSweep({
        db, queueRepo: repo, status: createStuckSweepStatus(), now: later, unclaimedAgeMinutes: 60, log: () => {},
        isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => null, resolveOperatorSeat: () => null,
      });
      const created = (await sweep()).findings.find((f) => f.kind === "blocker-loop")!;
      expect(created).toMatchObject({ qitemId: z, action: "created" });

      failLoopReads();
      expect(repo.getParkWakeStatus(z)).toMatchObject({ kind: "blocker", live: false, blockerLoopUnavailable: true });
      const during = await sweep();
      expect(repo.getById(created.findingQitemId!)?.state).toBe("pending");
      expect(during.findings.filter((f) => f.kind === "blocker-loop" && f.action === "created")).toEqual([]);

      // Once the loop reads again and is gone, the finding resolves as usual.
      vi.restoreAllMocks();
      repo.update({ qitemId: y, actorSession: "b@rig", state: "done", closureReason: "no-follow-on", transitionNote: "dropped" });
      await sweep();
      expect(repo.getById(created.findingQitemId!)?.state).toBe("done");
    });
  });

  describe("a park whose wake is a timer or watchdog still carries its loop", () => {
    it("live timer: the timer stays live and keeps the row healthy, and the diagnosis names the loop", async () => {
      const x = await claimed("a@rig");
      const y = await claimed("b@rig");
      repo.update({ qitemId: x, actorSession: "a@rig", state: "blocked", blockedOn: y, wakeAfterSeconds: 3600, transitionNote: "wait" });
      park(y, "b@rig", x);
      const wake = repo.getParkWakeStatus(x)!;
      expect(wake).toMatchObject({ kind: "timer", phase: "armed", live: true, blockerLoop: [y, x, y], blockerPath: [y, x] });
      const d = seatDiagnosis("a@rig");
      expect(d.parked).toBe(false);
      expect(d.obligations.held).toEqual([expect.objectContaining({ qitemId: x, healthy: true })]);
      expect(d.reason).toContain(`${x} is in a blocker loop (${y} -> ${x} -> ${y})`);
      expect(d.reason).toContain(`Its timer ${wake.ref} still wakes the owner.`);
      // The live timer is still the row's wake: no parked-owner reminder for a healthy hold.
      expect(await reminder("a@rig")).toBeNull();
    });

    it("attached watchdog: a row waiting on the loop keeps its live watchdog and names the loop", async () => {
      const x = await claimed("a@rig");
      const y = await claimed("b@rig");
      const z = await claimed("c@rig");
      const job = new WatchdogJobsRepository(db).register({ policy: "periodic-reminder",
        specYaml: "policy: periodic-reminder\nmessage: resume\n", targetSession: "c@rig", intervalSeconds: 600, registeredBySession: "c@rig" });
      park(x, "a@rig", y);
      park(y, "b@rig", x);
      repo.update({ qitemId: z, actorSession: "c@rig", state: "blocked", blockedOn: x, wakeWatchdogId: job.jobId, transitionNote: "wait" });
      expect(repo.getParkWakeStatus(z)).toMatchObject({ kind: "watchdog", ref: job.jobId, live: true,
        blockerLoop: [x, y, x], blockerPath: [x, y] });
      const d = seatDiagnosis("c@rig");
      expect(d.obligations.held).toEqual([expect.objectContaining({ qitemId: z, healthy: true })]);
      expect(d.reason).toContain(`${z} waits on ${x}, which leads into a blocker loop (${x} -> ${y} -> ${x})`);
      expect(d.reason).toContain(`Its watchdog ${job.jobId} still wakes the owner.`);
    });

    it("spent timer: after the one-shot fires, the hold is unhealthy and the reminder explains the loop", async () => {
      const x = await claimed("a@rig");
      const y = await claimed("b@rig");
      repo.update({ qitemId: x, actorSession: "a@rig", state: "blocked", blockedOn: y, wakeAfterSeconds: 3600, transitionNote: "wait" });
      park(y, "b@rig", x);
      const jobId = repo.getParkWakeStatus(x)!.ref;
      repo.recordWatchdogWakeAttempt(jobId, "verified");
      expect(repo.getParkWakeStatus(x)).toMatchObject({ kind: "timer", phase: "fired", live: false, unconsumed: true,
        blockerLoop: [y, x, y] });
      const d = seatDiagnosis("a@rig");
      expect(d.parked).toBe(true);
      expect(d.obligations.held).toEqual([expect.objectContaining({ qitemId: x, healthy: false })]);
      expect(d.reason).toContain(`${x} is in a blocker loop (${y} -> ${x} -> ${y})`);
      expect(d.reason).not.toContain("still wakes the owner");
      const message = await reminder("a@rig");
      expect(message).toContain(`${x} is in a blocker loop (${y} -> ${x} -> ${y})`);
      expect(message).toContain("Close one row in the loop, or re-park it");
    });
  });

  it("the stuck sweep reports the row waiting on the loop, not the rows in it, once it is past the pickup age", async () => {
    const x = await claimed("a@rig");
    const y = await claimed("b@rig");
    const z = await claimed("c@rig");
    park(x, "a@rig", y);
    park(y, "b@rig", x);
    park(z, "c@rig", x);
    const sweep = (now: Date) => runStuckSweep({
      db, queueRepo: repo, status: createStuckSweepStatus(), now, unclaimedAgeMinutes: 60, log: () => {},
      isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => null, resolveOperatorSeat: () => null,
    });
    const loopFindings = (r: Awaited<ReturnType<typeof sweep>>) => r.findings.filter((f) => f.kind === "blocker-loop");

    expect(loopFindings(await sweep(new Date()))).toEqual([]);

    const later = await sweep(new Date(Date.now() + 6 * 60 * 60_000));
    expect(loopFindings(later)).toEqual([{ kind: "blocker-loop", qitemId: z, findingQitemId: expect.any(String), action: "created" }]);
    const finding = repo.getById(loopFindings(later)[0]!.findingQitemId!);
    expect(finding?.tags).toContain(STUCK_SWEEP_FINDING_TAG);
    expect(finding?.body).toContain("STUCK SWEEP FINDING (blocker-loop)");
    expect(finding?.body).toContain(`blocker loop (${x} -> ${y} -> ${x})`);
  });

  it("the stuck sweep leaves out a waiting row whose own timer is live, and reports it once the one-shot has fired", async () => {
    const x = await claimed("a@rig");
    const y = await claimed("b@rig");
    const z = await claimed("c@rig");
    park(x, "a@rig", y);
    park(y, "b@rig", x);
    repo.update({ qitemId: z, actorSession: "c@rig", state: "blocked", blockedOn: x, wakeAfterSeconds: 86_400, transitionNote: "wait" });
    const later = new Date(Date.now() + 6 * 60 * 60_000);
    const sweep = () => runStuckSweep({
      db, queueRepo: repo, status: createStuckSweepStatus(), now: later, unclaimedAgeMinutes: 60, log: () => {},
      isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => null, resolveOperatorSeat: () => null,
    });
    const loopFindings = async () => (await sweep()).findings.filter((f) => f.kind === "blocker-loop");

    const wake = repo.getParkWakeStatus(z)!;
    expect(wake).toMatchObject({ kind: "timer", live: true, blockerLoop: [x, y, x] });
    expect(await loopFindings()).toEqual([]);

    // The one-shot fires: z has no backstop left, and the sweep reports it.
    repo.recordWatchdogWakeAttempt(wake.ref, "verified");
    expect(repo.getParkWakeStatus(z)).toMatchObject({ kind: "timer", live: false, blockerLoop: [x, y, x] });
    expect(await loopFindings()).toEqual([{ kind: "blocker-loop", qitemId: z, findingQitemId: expect.any(String), action: "created" }]);
  });

  it("the stuck sweep leaves out a waiting row its own repeating reminder still serves after a delivered fire", async () => {
    db.exec(watchdogHistorySchema.sql);
    const x = await claimed("a@rig");
    const y = await claimed("b@rig");
    const z = await claimed("c@rig");
    const job = new WatchdogJobsRepository(db).register({ policy: "periodic-reminder",
      specYaml: "policy: periodic-reminder\nmessage: resume\n", targetSession: "c@rig", intervalSeconds: 600, registeredBySession: "c@rig" });
    park(x, "a@rig", y);
    park(y, "b@rig", x);
    repo.update({ qitemId: z, actorSession: "c@rig", state: "blocked", blockedOn: x, wakeWatchdogId: job.jobId, transitionNote: "wait" });
    // The reminder fires and reaches c@rig, as the engine records it: the wake reads spent, the job stays active.
    new WatchdogHistoryLog(db).record({ jobId: job.jobId, evaluatedAt: new Date().toISOString(), outcome: "sent",
      deliveryStatus: "ok", deliveryTargetSession: "c@rig" } as never);
    repo.recordWatchdogWakeAttempt(job.jobId, "ok");
    expect(repo.getParkWakeStatus(z)).toMatchObject({ kind: "watchdog", live: false, blockerLoop: [x, y, x] });
    expect(repo.parkWakeServedByOwnReminder(z)).toBe(true);
    const findings = await runStuckSweep({
      db, queueRepo: repo, status: createStuckSweepStatus(), now: new Date(Date.now() + 6 * 60 * 60_000), unclaimedAgeMinutes: 60,
      log: () => {}, isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => null, resolveOperatorSeat: () => null,
    });
    expect(findings.findings.filter((f) => f.kind === "blocker-loop")).toEqual([]);
  });

  it("keeps an open blocker-loop finding while the waiting row's destination is held and the loop still holds", async () => {
    const x = await claimed("a@rig");
    const y = await claimed("b@rig");
    const z = await claimed("c@rig");
    park(x, "a@rig", y);
    park(y, "b@rig", x);
    park(z, "c@rig", x);
    const later = new Date(Date.now() + 6 * 60 * 60_000);
    const sweep = () => runStuckSweep({
      db, queueRepo: repo, status: createStuckSweepStatus(), now: later, unclaimedAgeMinutes: 60, log: () => {},
      isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => null, resolveOperatorSeat: () => null,
    });
    const created = (await sweep()).findings.find((f) => f.kind === "blocker-loop")!;
    expect(created).toMatchObject({ qitemId: z, action: "created" });

    // A delivery hold on c@rig leaves z out of this pass's candidates; the loop is still there.
    repo.deliveryDrains.holds = (destination) => destination === "c@rig";
    await sweep();
    expect(repo.getById(created.findingQitemId!)?.state).toBe("pending");
  });

  it("recovers an open blocker-loop finding whose destination rig goes missing, like the other per-row findings", async () => {
    const x = await claimed("a@rig");
    const y = await claimed("b@rig");
    const z = await claimed("c@rig");
    park(x, "a@rig", y);
    park(y, "b@rig", x);
    park(z, "c@rig", x);
    const later = new Date(Date.now() + 6 * 60 * 60_000);
    const sweep = () => runStuckSweep({
      db, queueRepo: repo, status: createStuckSweepStatus(), now: later, unclaimedAgeMinutes: 60, log: () => {},
      isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => null, resolveOperatorSeat: () => null,
    });
    const created = (await sweep()).findings.find((f) => f.kind === "blocker-loop")!;
    const finding = repo.getById(created.findingQitemId!)!;
    const real = repo.acceptsDestination.bind(repo);
    vi.spyOn(repo, "acceptsDestination").mockImplementation((seat: string) => seat !== finding.destinationSession && real(seat));

    const recovered = await sweep();
    vi.restoreAllMocks();
    expect(recovered.findings).toContainEqual(expect.objectContaining({ kind: "blocker-loop", qitemId: finding.qitemId,
      action: "unreported", destination: finding.destinationSession }));
  });

  describe("on a moving clock", () => {
    const start = Date.parse("2026-01-01T00:00:00.000Z");
    const at = (minutes: number) => vi.setSystemTime(start + minutes * 60_000);
    const sweep = () => runStuckSweep({
      db, queueRepo: repo, status: createStuckSweepStatus(), now: new Date(), unclaimedAgeMinutes: 60, log: () => {},
      isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => null, resolveOperatorSeat: () => null,
    });
    const loopFinding = async () => (await sweep()).findings.find((f) => f.kind === "blocker-loop");
    beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); at(0); });
    afterEach(() => { vi.useRealTimers(); });

    it("keeps an open finding when the waiting row moves without leaving the loop", async () => {
      const x = await claimed("a@rig");
      const y = await claimed("b@rig");
      const z = await claimed("c@rig");
      park(x, "a@rig", y);
      park(y, "b@rig", x);
      park(z, "c@rig", x);
      at(6 * 60);
      const created = (await loopFinding())!;
      expect(created).toMatchObject({ qitemId: z, action: "created" });

      // A note on z is newer than the pickup age, but z still waits on the same loop.
      at(6 * 60 + 1);
      repo.update({ qitemId: z, actorSession: "c@rig", transitionNote: "still waiting on the loop" });
      at(6 * 60 + 2);
      await sweep();
      expect(repo.getById(created.findingQitemId!)?.state).toBe("pending");
    });

    it("reports the waiting row again when the loop it waits on clears and forms again", async () => {
      const x = await claimed("a@rig");
      const y = await claimed("b@rig");
      const z = await claimed("c@rig");
      park(x, "a@rig", y);
      park(y, "b@rig", x);
      park(z, "c@rig", x);
      at(6 * 60);
      const first = (await loopFinding())!;
      expect(first).toMatchObject({ qitemId: z, action: "created" });

      at(6 * 60 + 1);
      repo.update({ qitemId: y, actorSession: "b@rig", state: "done", closureReason: "no-follow-on", transitionNote: "dropped" });
      at(6 * 60 + 2);
      await sweep();
      expect(repo.getById(first.findingQitemId!)?.state).toBe("done");

      // The loop comes back downstream of z, which itself never changed.
      at(6 * 60 + 3);
      const w = await claimed("d@rig");
      park(x, "a@rig", w);
      park(w, "d@rig", x);
      expect(repo.getParkWakeStatus(z)?.blockerLoop).toEqual([x, w, x]);
      at(12 * 60 + 4);
      const second = await loopFinding();
      expect(second).toMatchObject({ qitemId: z, action: "created" });
      expect(second?.findingQitemId).not.toBe(first.findingQitemId);
    });

    it("reports the waiting row again when an intermediate row breaks the chain and re-parks back into the loop", async () => {
      const a = await claimed("a@rig");
      const b = await claimed("b@rig");
      const d = await claimed("d@rig");
      const z = await claimed("c@rig");
      const w = await claimed("w@rig");
      park(a, "a@rig", b);
      park(b, "b@rig", a);
      park(d, "d@rig", a);
      park(z, "c@rig", d);
      expect(repo.getParkWakeStatus(z)).toMatchObject({ blockerLoop: [a, b, a], blockerPath: [d, a, b] });
      // D waits on the loop from outside too and gets its own finding: follow Z's.
      const findingFor = async (id: string) => (await sweep()).findings.find((f) => f.kind === "blocker-loop" && f.qitemId === id);
      at(6 * 60);
      const first = (await findingFor(z))!;
      expect(first).toMatchObject({ qitemId: z, action: "created" });

      // D leaves the loop for ordinary live work: Z's finding closes.
      at(6 * 60 + 1);
      park(d, "d@rig", w);
      at(6 * 60 + 2);
      await sweep();
      expect(repo.getById(first.findingQitemId!)?.state).toBe("done");

      // D is re-parked on A; Z, A and B never changed.
      at(6 * 60 + 3);
      park(d, "d@rig", a);
      expect(repo.getParkWakeStatus(z)?.blockerLoop).toEqual([a, b, a]);
      at(12 * 60 + 4);
      const second = await findingFor(z);
      expect(second).toMatchObject({ qitemId: z, action: "created" });
      expect(second?.findingQitemId).not.toBe(first.findingQitemId);
    });

    it("reports the waiting row again when a later one-shot timer that closed its finding fires", async () => {
      const x = await claimed("a@rig");
      const y = await claimed("b@rig");
      const z = await claimed("c@rig");
      park(x, "a@rig", y);
      park(y, "b@rig", x);
      park(z, "c@rig", x);
      at(6 * 60);
      const first = (await loopFinding())!;
      expect(first).toMatchObject({ qitemId: z, action: "created" });

      // z is re-parked on the same loop with a timer: a live backstop, so the finding closes.
      at(6 * 60 + 1);
      repo.update({ qitemId: z, actorSession: "c@rig", state: "blocked", blockedOn: x, wakeAfterSeconds: 3600, transitionNote: "wait" });
      at(6 * 60 + 2);
      await sweep();
      expect(repo.getById(first.findingQitemId!)?.state).toBe("done");

      // The one-shot fires and nothing else changes: the backstop is gone, and the loop is reported again.
      at(7 * 60 + 1);
      repo.recordWatchdogWakeAttempt(repo.getParkWakeStatus(z)!.ref, "verified");
      expect(repo.getParkWakeStatus(z)).toMatchObject({ kind: "timer", phase: "fired", live: false, blockerLoop: [x, y, x] });
      at(7 * 60 + 2);
      expect(await loopFinding()).toBeUndefined(); // within the pickup age of the fire
      at(13 * 60);
      const second = await loopFinding();
      expect(second).toMatchObject({ qitemId: z, action: "created" });
      expect(second?.findingQitemId).not.toBe(first.findingQitemId);
    });

    it("does not reopen a finding its owner closed while the loop has no newer evidence", async () => {
      const x = await claimed("a@rig");
      const y = await claimed("b@rig");
      const z = await claimed("c@rig");
      park(x, "a@rig", y);
      park(y, "b@rig", x);
      park(z, "c@rig", x);
      at(6 * 60);
      const first = (await loopFinding())!;
      expect(first).toMatchObject({ qitemId: z, action: "created" });

      at(6 * 60 + 1);
      repo.update({ qitemId: first.findingQitemId!, actorSession: "orch@rig", state: "done", closureReason: "no-follow-on", transitionNote: "dismissed" });
      at(12 * 60 + 4);
      expect(await loopFinding()).toBeUndefined();
      expect(repo.getById(first.findingQitemId!)?.state).toBe("done");
    });

    it("reports a loop that forms again after the owner closed its finding, as a new episode", async () => {
      const x = await claimed("a@rig");
      const y = await claimed("b@rig");
      const z = await claimed("c@rig");
      park(x, "a@rig", y);
      park(y, "b@rig", x);
      park(z, "c@rig", x);
      at(6 * 60);
      const first = (await loopFinding())!;
      at(6 * 60 + 1);
      repo.update({ qitemId: first.findingQitemId!, actorSession: "orch@rig", state: "done", closureReason: "no-follow-on", transitionNote: "dismissed" });

      // The loop lifts and returns on the same rows: new evidence after the closure.
      at(6 * 60 + 2);
      repo.update({ qitemId: x, actorSession: "a@rig", state: "in-progress", transitionNote: "unpark" });
      at(6 * 60 + 3);
      park(x, "a@rig", y);
      at(12 * 60 + 4);
      const second = await loopFinding();
      expect(second).toMatchObject({ qitemId: z, action: "created" });
      expect(second?.findingQitemId).not.toBe(first.findingQitemId);
    });

    /** A recovery of another kind on the row, as the sweep writes one. */
    const otherRecovery = async (qitemId: string): Promise<string> => (await repo.create({
      sourceSession: "orch@rig", destinationSession: "ops@rig", nudge: false,
      body: `STUCK SWEEP FINDING (unconsumed-wait)\n${qitemId} waits on a wake nobody consumed`,
      tags: [STUCK_SWEEP_FINDING_TAG, findingDedupTag("unconsumed-wait", qitemId), recoveryTag(qitemId)],
    })).qitemId;
    const closeRow = (qitemId: string) =>
      repo.update({ qitemId, actorSession: "ops@rig", state: "done", closureReason: "no-follow-on", transitionNote: "handled" });

    it("reports a loop that formed under a recovery of another kind once that recovery closes", async () => {
      const x = await claimed("a@rig");
      const y = await claimed("b@rig");
      const z = await claimed("c@rig");
      const other = await otherRecovery(z);
      park(x, "a@rig", y);
      park(y, "b@rig", x);
      park(z, "c@rig", x);
      // The open recovery owns z: the loop is only noted on it.
      at(6 * 60);
      expect(await loopFinding()).toMatchObject({ qitemId: z, findingQitemId: other, action: "refreshed" });

      // It closes; nothing on the loop's path changes, and the loop is reported to its own recipient.
      at(6 * 60 + 1);
      closeRow(other);
      at(6 * 60 + 2);
      const created = await loopFinding();
      expect(created).toMatchObject({ qitemId: z, action: "created" });
      expect(created?.findingQitemId).not.toBe(other);
      expect(repo.getById(created!.findingQitemId!)?.body).toContain("STUCK SWEEP FINDING (blocker-loop)");
      at(6 * 60 + 3);
      expect(await loopFinding()).toMatchObject({ qitemId: z, findingQitemId: created!.findingQitemId, action: "refreshed" });
    });

    it("does not report a loop again after a recovery of another kind closes, when the loop was already reported", async () => {
      const x = await claimed("a@rig");
      const y = await claimed("b@rig");
      const z = await claimed("c@rig");
      park(x, "a@rig", y);
      park(y, "b@rig", x);
      park(z, "c@rig", x);
      at(6 * 60);
      const first = (await loopFinding())!;
      expect(first).toMatchObject({ qitemId: z, action: "created" });
      at(6 * 60 + 1);
      closeRow(first.findingQitemId!);

      // A recovery of another kind comes and goes on z; the loop has nothing newer than its own closed finding.
      at(6 * 60 + 2);
      const other = await otherRecovery(z);
      at(6 * 60 + 3);
      closeRow(other);
      at(12 * 60 + 4);
      expect(await loopFinding()).toBeUndefined();
    });
  });
});
