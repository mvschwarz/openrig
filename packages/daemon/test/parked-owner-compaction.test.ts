// The real managed-compaction state, parked-owner policy, queue and watchdog engine;
// recording transport only. No tmux server or native Claude Code is exercised.
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository, isBlockerLive } from "../src/domain/queue-repository.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import { WatchdogPolicyEngine } from "../src/domain/watchdog-policy-engine.js";
import { ClaudeCompactionEnforcer } from "../src/domain/claude-compaction-enforcer.js";
import { runStuckSweep } from "../src/domain/queue-stuck-sweep.js";
import { COMPACTION_RESTORE_GRACE_MINUTES } from "../src/domain/queue-pickup.js";
import { ViewProjector } from "../src/domain/view-projector.js";
import type { SessionTransport } from "../src/domain/session-transport.js";
import {
  makeParkedOwnerConsumerPolicy, makeRigAnchor, RESERVE_PREFIX,
  type ParkedSeatDiagnosisView,
} from "../src/domain/policies/parked-owner-consumer.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const seat = "worker@demo";
const high = { sessionName: seat, runtime: "claude-code", usedPercentage: 90 };
const disposers: Array<() => void> = [];
afterEach(() => { for (const dispose of disposers.splice(0)) dispose(); });

async function fixture(mode: "separate" | "with_restore" = "separate") {
  const home = mkdtempSync(join(tmpdir(), "parked-compaction-"));
  const db = cloneAllMigrationsTestDb();
  disposers.push(() => { db.close(); rmSync(home, { recursive: true, force: true }); });
  const bus = new EventBus(db);
  const rows = new QueueRepository(db, bus, { validateRig: () => true } as never);
  const addSeat = async (sessionName: string) => {
    const row = await rows.create({ sourceSession: "sender@demo", destinationSession: sessionName, body: "Resume my work" });
    rows.claim({ qitemId: row.qitemId, destinationSession: sessionName });
    return { sessionName, parked: true,
      activity: { value: "idle-at-prompt", needsInput: { count: 0, reason: null } },
      obligations: { items: [{ qitemId: row.qitemId, state: "in-progress", summary: null }], held: [] },
    } satisfies ParkedSeatDiagnosisView;
  };
  const seats: ParkedSeatDiagnosisView[] = [await addSeat(seat)];
  const qitem = seats[0]!.obligations.items[0]!.qitemId;
  let clock = Date.now();
  const writes: string[] = [];
  let restoring = false;
  const transport = {
    send: async (_session: string, text: string, opts?: { beforeWrite?: () => void }) => {
      opts?.beforeWrite?.(); writes.push(text);
      if (mode === "with_restore" && text.includes("restoring this Claude session")) restoring = true;
      return { ok: true };
    },
    waitUntilIdle: async () => ({ ok: !restoring, activity: {state: restoring ? "running" : "idle", reason: "fixture", evidenceSource: "fixture"} }),
    waitForRestoreReadiness: async () => ({ ok: !restoring, reason: restoring ? "wait_for_idle_timeout" : undefined, activity: {state: restoring ? "running" : "idle", reason: "fixture", evidenceSource: "fixture"} }),
  } as unknown as SessionTransport;
  const e = new ClaudeCompactionEnforcer({ resolveClaudeCompactionPolicy: () => ({
    enabled: true, thresholdPercent: 80, preCompactInstruction: "Write a restore map.",
    compactInstruction: "", messageInline: "", messageFilePath: "", postRestoreAuditInstruction: "", postRestoreAuditMode: mode,
  }) } as never, transport, { openrigHome: home, resolveOccupantGeneration: () => "gen-1", now: () => clock });
  const jobs = new WatchdogJobsRepository(db);
  const history = new WatchdogHistoryLog(db);
  const job = jobs.register({ policy: "parked-owner-consumer", targetSession: makeRigAnchor("demo"),
    specYaml: "policy: parked-owner-consumer\ntarget:\n  session: parked-owner-consumer@demo\ninterval_seconds: 120\n",
    intervalSeconds: 120, registeredBySession: "daemon@kernel" });
  const deps = {
    diagnoseRig: () => ({ seats }), history,
    rows: {
      listTransitions: (id: string) => rows.listTransitions(id),
      appendNote: (id: string, note: string) => {
        const row = rows.getById(id);
        if (!row || !isBlockerLive(row.state)) return { ok: false };
        rows.update({ qitemId: id, actorSession: "watchdog@system", transitionNote: note });
        return { ok: true };
      },
      recordNudgeResult: (id: string, result: string) => rows.recordNudgeAttempt(id, result),
      listOpenIds: (session: string) => rows.listOpenObligations(session, 500).map(r => r.qitemId),
    },
    occupantGeneration: () => "gen-1",
    hasPendingPostCompactStage: (session: string) => e.hasPendingPostCompactStage(session),
  };
  const deliveries: Array<{ targetSession: string; message: string }> = [];
  const engine = new WatchdogPolicyEngine({ jobsRepo: jobs, historyLog: history, eventBus: bus,
    now: () => new Date(clock), additionalPolicies: [makeParkedOwnerConsumerPolicy(deps)],
    deliver: async (request) => { deliveries.push(request); return { status: "ok" }; },
  });
  const tick = () => { clock += 120_000; return engine.evaluate(jobs.getByIdOrThrow(job.jobId)); };
  const reserveNotes = () => rows.listTransitions(qitem).filter(t => t.transitionNote?.startsWith(RESERVE_PREFIX));
  const compact = async () => {
    expect(await e.triggerManualCompact(high, { operatorInitiated: true, skipMap: true })).toMatchObject({ triggered: true });
    expect(writes.some(text => text.startsWith("/compact"))).toBe(true);
  };
  const drain = () => e.drainPendingPostCompactStage(high);
  const pickupCompaction = (session: string) => e.pickupCompaction(session);
  rows.attachCompactionReader(pickupCompaction);
  const views = new ViewProjector(db, bus);
  views.setExecutionDeps({ db, slicesRoot: () => null, pickupCompaction });
  return { e, home, rows, views, jobs, job, deliveries, tick, reserveNotes, compact, drain, qitem, writes, idle: () => { restoring = false; },
    addOtherSeat: async () => { seats.push(await addSeat("z-reviewer@demo")); },
  };
}

it("combined restoration holds real parked-owner reminders until idle without another input", async () => {
  const f = await fixture("with_restore");
  await f.compact(); await f.drain(); await f.drain();
  const count = f.writes.length;
  expect(f.e.hasPendingPostCompactStage(seat)).toBe(true);
  expect((await f.tick()).outcome.action).toBe("skip");
  expect(f.deliveries).toHaveLength(0); expect(f.reserveNotes()).toHaveLength(0);
  expect(await f.drain()).toEqual({triggered:false, reason:"waiting_for_idle"});
  expect((await f.tick()).outcome.action).toBe("skip");
  f.idle(); expect(await f.drain()).toEqual({triggered:true});
  expect(f.writes).toHaveLength(count);
  expect((await f.tick()).outcome.action).toBe("send");
  expect(f.deliveries).toHaveLength(1);
});

it("defers the parked row from submission through boundary/restore/audit without reserving its wake, then waits for a change after recorded success", async () => {
  const f = await fixture();
  await f.compact();
  for (const stage of ["compacting", "compacted", "restoring"]) {
    expect(f.e.observedCompaction(seat)?.stage).toBe(stage);
    const r = await f.tick();
    expect(r.outcome.action).toBe("skip");
    expect(JSON.stringify(r.outcome.notes)).toContain("managed-compaction-pending");
    expect(f.deliveries).toEqual([]);
    expect(f.reserveNotes()).toEqual([]);
    expect(f.jobs.getByIdOrThrow(f.job.jobId).lastFireAt).toBeNull();
    expect(await f.drain()).toEqual({ triggered: true });
  }
  expect(f.e.hasPendingPostCompactStage(seat)).toBe(false);
  expect(f.rows.getById(f.qitem)?.state).toBe("in-progress");
  expect((await f.tick()).outcome.action).toBe("send");
  expect(f.deliveries).toHaveLength(1);
  expect(f.deliveries[0]).toMatchObject({ targetSession: seat });
  expect(f.deliveries[0]!.message).toContain(f.qitem);
  expect(f.reserveNotes()).toHaveLength(1);
  expect((await f.tick()).outcome.action).toBe("skip");
  expect(f.deliveries).toHaveLength(1);
});

for (const end of ["cancel", "invalidate"] as const) {
  it(`a deferred row is eligible after ${end}, without a consumed episode receipt`, async () => {
    const f = await fixture();
    await f.compact(); await f.drain(); // exact boundary-acknowledged / restore-owed state
    expect(f.e.observedCompaction(seat)?.stage).toBe("compacted");
    expect((await f.tick()).outcome.action).toBe("skip");
    expect(f.reserveNotes()).toEqual([]);
    if (end === "cancel") f.e.cancelPreparation(seat); else f.e.invalidateOccupant(seat);
    expect((await f.tick()).outcome.action).toBe("send");
    expect(f.deliveries).toHaveLength(1);
  });
}

for (const preparation of [false, true]) {
  it(`ordinary parked owners still wake before any compact submission (preparation=${preparation})`, async () => {
    const f = await fixture();
    if (preparation) {
      await f.e.maybeAutoCompact(high);
      expect(f.e.observedCompaction(seat)?.stage).toBe("preparing");
    }
    expect(f.e.hasPendingPostCompactStage(seat)).toBe(false);
    expect((await f.tick()).outcome.action).toBe("send");
    expect(f.deliveries).toHaveLength(1);
  });
}

it("passes the compacting owner to wake another parked owner on the same pass", async () => {
  const f = await fixture();
  await f.compact(); await f.drain(); await f.addOtherSeat();
  const r = await f.tick();
  expect(r.outcome.action).toBe("send");
  expect(f.deliveries[0]?.targetSession).toBe("z-reviewer@demo");
  expect(f.reserveNotes()).toEqual([]);
  expect(JSON.stringify(r.outcome.notes)).toContain("managed-compaction-pending");
});

it("startup reads pending stages from the same late-bound compaction enforcer used by routes and monitoring", () => {
  const source = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
  expect(source).toMatch(/hasPendingPostCompactStage:\s*\(sessionName\)\s*=>\s*deps\.compactionEnforcer\?\.hasPendingPostCompactStage\(sessionName\)\s*\?\?\s*false/);
  expect(source).toContain("deps.compactionEnforcer = compactionEnforcer;");
});

it("#2661 (c): postCompactStageOwedSince is the /compact's clock while a stage is owed, and null before and after", async () => {
  const f = await fixture();
  expect(f.e.postCompactStageOwedSince(seat)).toBeNull();
  await f.compact();
  const owed = f.e.postCompactStageOwedSince(seat);
  expect(typeof owed).toBe("number");
  for (const _stage of ["compacting", "compacted", "restoring"]) {
    await f.tick(); // the clock moves; the anchor does not
    expect(f.e.postCompactStageOwedSince(seat)).toBe(owed);
    expect(await f.drain()).toEqual({ triggered: true });
  }
  expect(f.e.hasPendingPostCompactStage(seat)).toBe(false);
  expect(f.e.postCompactStageOwedSince(seat)).toBeNull();
});

it.each(["cancel", "replace occupant", "expire", "require input"])("the stuck sweep grants bounded grace during live preparation and detects the stall after %s", async (end) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = Date.now();
    const f = await fixture();
    expect(await f.e.maybeAutoCompact({ ...high, cwd: f.home })).toMatchObject({ triggered: true });
    expect(f.e.observedCompaction(seat)?.stage).toBe("preparing");
    expect(f.e.hasPendingPostCompactStage(seat)).toBe(false);
    const sweep = () => runStuckSweep({ db: f.rows.db, queueRepo: f.rows, log: () => {} });
    vi.setSystemTime(start + 4 * 60_000);
    const pickup = f.rows.getById(f.qitem)?.pickup;
    expect(pickup).toMatchObject({ state: "working", grace: "compaction-preparing" });
    expect(f.views.show("pickup").rows).toContainEqual(expect.objectContaining({
      qitem_id: f.qitem, pickup_state: "working", pickup_evidence: pickup?.evidence,
    }));
    const during = await sweep();
    expect(during.error).toBeUndefined();
    expect(during.findings).not.toContainEqual(expect.objectContaining({ qitemId: f.qitem, kind: "stalled-after-claim" }));

    if (end === "cancel") f.e.cancelPreparation(seat);
    if (end === "replace occupant") f.e.invalidateOccupant(seat);
    if (end === "require input") f.rows.attachActivityReader(() => ({
      activity: "idle-at-prompt", needsInput: { count: 1, reason: "permission_prompt" }, decidedBy: "self-report", backgroundWork: null,
    }));
    if (end === "expire") {
      vi.setSystemTime(start + COMPACTION_RESTORE_GRACE_MINUTES * 60_000);
      expect(f.rows.getById(f.qitem)?.pickup?.grace).toBe("compaction-preparing");
      vi.setSystemTime(Date.now() + 1);
    }
    expect(f.rows.getById(f.qitem)).toMatchObject({
      state: "in-progress", pickup: { state: end === "require input" ? "needs-input" : "stalled-after-claim" },
    });
    const after = await sweep();
    expect(after.findings).toContainEqual(expect.objectContaining({ qitemId: f.qitem, kind: "stalled-after-claim", action: "created" }));
  } finally {
    vi.useRealTimers();
  }
});
