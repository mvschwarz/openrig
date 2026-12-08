import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { bindingsSessionsSchema } from "../src/db/migrations/002_bindings_sessions.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { contextUsageSchema } from "../src/db/migrations/018_context_usage.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { watchdogHistorySchema } from "../src/db/migrations/032_watchdog_history.js";
import { occupantTenuresSchema } from "../src/db/migrations/060_occupant_tenures.js";
import { contextUsageWatchdogSchema } from "../src/db/migrations/074_context_usage_watchdog.js";
import { contextUsageWatchdogGenerationSchema } from "../src/db/migrations/075_context_usage_watchdog_generation.js";
import { idleGateFiredConditionSchema } from "../src/db/migrations/078_idle_gate_fired_condition.js";
import { contextUsageWatchdogUnitsSchema } from "../src/db/migrations/124_context_usage_watchdog_units.js";
import { watchdogCompactionUnitsSchema } from "../src/db/migrations/214_watchdog_compaction_units.js";
import { EventBus } from "../src/domain/event-bus.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { WatchdogPolicyEngine } from "../src/domain/watchdog-policy-engine.js";
import type { CompactionCondition } from "../src/domain/compaction-observations.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";

/** Issue #4219 — the count and floor units of the context-usage-threshold policy, with the reading stubbed. */

const BASE = [coreSchema, bindingsSessionsSchema, eventsSchema, contextUsageSchema, watchdogJobsSchema, watchdogHistorySchema,
  occupantTenuresSchema, contextUsageWatchdogSchema, contextUsageWatchdogGenerationSchema, idleGateFiredConditionSchema, contextUsageWatchdogUnitsSchema];

type Known = Extract<CompactionCondition, { status: "known" }>;
const known = (over: Partial<Known> = {}): Known => ({
  status: "known", launchKey: "launch-1", occupantGeneration: "gen-1", count: 0, unresolvedCount: 0, foreignCount: 0, asOfSeq: 4100,
  lastReportAt: null, floor: { status: "unknown", reason: "no_own_compaction_yet" }, ...over,
});
const CONTINUITY = "context:\n  continuity_action:\n    type: create-cutover-baton\n    destination: next@rig\n    body: Take over.\n";

describe("count and floor units of context-usage-threshold", () => {
  let db: Database.Database, repo: WatchdogJobsRepository, history: WatchdogHistoryLog, bus: EventBus;
  let generation: string, reading: CompactionCondition | null, deliveries: Array<{ targetSession: string; message: string; continuityAction?: unknown }>, clock: Date;
  let completedActions: boolean;

  beforeEach(() => {
    db = createDb();
    migrate(db, [...BASE, watchdogCompactionUnitsSchema]);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'rig')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('node-1', 'rig-1', 'target')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name) VALUES ('session-1', 'node-1', 'target@rig')").run();
    db.prepare("INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind, boot_at) VALUES ('t1', 'node-1', 1, 'gen-1', 'initial', '2026-08-28T09:00:00.000Z')").run();
    generation = "gen-1";
    repo = new WatchdogJobsRepository(db, undefined, () => generation);
    history = new WatchdogHistoryLog(db);
    bus = new EventBus(db);
    reading = known();
    deliveries = [];
    completedActions = true;
    clock = new Date("2026-08-28T09:31:00.000Z");
  });
  afterEach(() => { db.close(); });

  const engine = () => new WatchdogPolicyEngine({
    jobsRepo: repo, historyLog: history, eventBus: bus,
    deliver: async (request) => { deliveries.push(request); return { status: "ok" as const, ...(request.continuityAction ? { continuityActionCompleted: completedActions } : {}) }; },
    resolveTargetGeneration: () => generation,
    resolveCompactionReading: () => reading,
    now: () => clock,
  });
  const register = (units: { thresholdCompactions?: number; thresholdFloorTokens?: number }, extraSpec = "", by = "ops@kernel") => repo.register({
    policy: "context-usage-threshold",
    specYaml: `policy: context-usage-threshold\ntarget:\n  session: target@rig\n` + extraSpec,
    targetSession: "target@rig", intervalSeconds: 60, registeredBySession: by,
    thresholdCompactions: units.thresholdCompactions ?? null, thresholdFloorTokens: units.thresholdFloorTokens ?? null,
  });
  const run = (jobId: string) => engine().evaluate(repo.getByIdOrThrow(jobId));

  describe("registration", () => {
    it("persists each unit and requires exactly one of the five", () => {
      expect(register({ thresholdCompactions: 3 })).toMatchObject({ thresholdCompactions: 3, thresholdFloorTokens: null, thresholdBytes: null, thresholdTokens: null });
      expect(register({ thresholdFloorTokens: 60000 })).toMatchObject({ thresholdFloorTokens: 60000, thresholdCompactions: null });
      expect(() => register({})).toThrow(/exactly one of/);
      expect(() => register({ thresholdCompactions: 3, thresholdFloorTokens: 60000 })).toThrow(/exactly one of/);
      for (const mixed of [{ thresholdBytes: 1000 }, { thresholdTokens: 1000 }, { thresholdPercent: 50 }]) {
        expect(() => repo.register({ policy: "context-usage-threshold", specYaml: "policy: context-usage-threshold\n", targetSession: "target@rig",
          intervalSeconds: 60, registeredBySession: "ops@kernel", thresholdCompactions: 3, watchedFilePath: "/tmp/x", ...mixed })).toThrow(/exactly one of/);
      }
    });

    it.each([0, -1, 1.5, Number.NaN, Infinity, 2 ** 60])("rejects %s as a compaction count or a floor", (bad) => {
      expect(() => register({ thresholdCompactions: bad })).toThrow(/positive integer/);
      expect(() => register({ thresholdFloorTokens: bad })).toThrow(/positive integer/);
    });

    it("refuses the units on a database without migration 214, and leaves the other units working there", () => {
      const old = createDb();
      migrate(old, BASE);
      old.prepare("INSERT INTO rigs (id, name) VALUES ('r', 'rig')").run();
      const oldRepo = new WatchdogJobsRepository(old);
      expect(() => oldRepo.register({ policy: "context-usage-threshold", specYaml: "policy: context-usage-threshold\n", targetSession: "target@rig",
        intervalSeconds: 60, registeredBySession: "ops@kernel", thresholdCompactions: 3 })).toThrow(/214_watchdog_compaction_units/);
      expect(oldRepo.register({ policy: "context-usage-threshold", specYaml: "policy: context-usage-threshold\n", targetSession: "target@rig",
        intervalSeconds: 60, registeredBySession: "ops@kernel", thresholdTokens: 1000 }).thresholdTokens).toBe(1000);
      old.close();
    });

    it("the launch key uses an index, and its statement is in the source verbatim", async () => {
      const { readFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const launch = "SELECT generation_uuid FROM occupant_tenures WHERE node_id = ? AND kind <> 'adopt' ORDER BY generation_ordinal DESC LIMIT 1";
      const squash = (t: string) => t.replace(/\s+/g, " ");
      expect(squash(readFileSync(join(__dirname, "../src/domain/session-registry.ts"), "utf8")), "launch statement drifted from the source").toContain(squash(launch));
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${launch}`).all("node-1") as Array<{ detail: string }>).map((r) => r.detail).join(" | ");
      expect(plan).toMatch(/USING (COVERING )?INDEX|USING INTEGER PRIMARY KEY/);
      expect(plan).not.toMatch(/SCAN (sessions|occupant_tenures|nodes)\b/);
    });
  });

  describe("count", () => {
    it("stays below N, then notifies once at N with the unit, the as-of and what the count leaves out", async () => {
      const job = register({ thresholdCompactions: 3 });
      reading = known({ count: 2, lastReportAt: "2026-08-28T09:10:00.000Z" });
      const below = await run(job.jobId);
      expect(below.outcome).toMatchObject({ action: "skip", reason: "context_usage_below_threshold", notes: { observedCompactions: 2, threshold: 3, unit: "compactions", asOfSeq: 4100 } });
      expect(deliveries).toHaveLength(0);
      reading = known({ count: 3, unresolvedCount: 2, foreignCount: 1, lastReportAt: "2026-08-28T09:30:00.000Z" });
      const fired = await run(job.jobId);
      expect(fired.outcome).toMatchObject({ action: "send", conditionReceipt: "compactions:launch-1",
        notes: { observedCompactions: 3, threshold: 3, unit: "compactions", asOfSeq: 4100, lastReportAt: "2026-08-28T09:30:00.000Z", unresolvedCount: 2, foreignCount: 1 } });
      expect(deliveries).toHaveLength(1);
      const text = deliveries[0]!.message;
      expect(text).toContain("3 observed own compactions");
      expect(text).toContain("as of event 4100");
      expect(text).toContain("last report at 2026-08-28T09:30:00.000Z");
      expect(text).toContain("a lower bound: 2 more could not be attributed");
      expect(text).toContain("1 from another seat's session not counted");
      expect(deliveries[0]).not.toHaveProperty("continuityAction");
      expect(repo.getByIdOrThrow(job.jobId).lastFiredCondition).toBe("compactions:launch-1");
    });

    it("an owner's own message is kept, with the facts after it", async () => {
      const job = register({ thresholdCompactions: 1 }, "message: Time to hand over.\n");
      reading = known({ count: 1, lastReportAt: "2026-08-28T09:00:00.000Z" });
      await run(job.jobId);
      expect(deliveries[0]!.message.startsWith("Time to hand over.")).toBe(true);
      expect(deliveries[0]!.message).toContain("as of event 4100");
    });

    it("acts once per occupant: not again on a later scan, after an adoption, or after a restart", async () => {
      const job = register({ thresholdCompactions: 2 });
      reading = known({ count: 2 });
      await run(job.jobId);
      await run(job.jobId);
      expect(deliveries).toHaveLength(1);
      // A no-launch adoption: the newest generation changes, the launch key does not.
      generation = "gen-2";
      reading = known({ count: 5, occupantGeneration: "gen-2" });
      await run(job.jobId);
      expect(deliveries).toHaveLength(1);
      // A fresh engine over the same persisted job, and a cold reading, sends nothing more.
      await run(job.jobId);
      expect(deliveries).toHaveLength(1);
    });

    it("arms again for the next occupant after a real handover, and counts that occupant from 0", async () => {
      const job = register({ thresholdCompactions: 2 });
      reading = known({ count: 2 });
      await run(job.jobId);
      expect(deliveries).toHaveLength(1);
      generation = "gen-3";
      reading = known({ launchKey: "launch-3", occupantGeneration: "gen-3", count: 0 });
      expect((await run(job.jobId)).outcome).toMatchObject({ action: "skip", reason: "context_usage_below_threshold", notes: { observedCompactions: 0 } });
      reading = known({ launchKey: "launch-3", occupantGeneration: "gen-3", count: 2 });
      await run(job.jobId);
      expect(deliveries).toHaveLength(2);
      expect(repo.getByIdOrThrow(job.jobId).lastFiredCondition).toBe("compactions:launch-3");
    });

    it("a delivery that did not reach the seat leaves the condition unbanked, so the next scan tries again", async () => {
      const job = register({ thresholdCompactions: 1 });
      reading = known({ count: 1 });
      const failing = new WatchdogPolicyEngine({ jobsRepo: repo, historyLog: history, eventBus: bus, deliver: async () => ({ status: "failed" as const, error: "no tty" }),
        resolveTargetGeneration: () => generation, resolveCompactionReading: () => reading, now: () => clock });
      await failing.evaluate(repo.getByIdOrThrow(job.jobId));
      expect(repo.getByIdOrThrow(job.jobId).lastFiredCondition).toBeNull();
      await run(job.jobId);
      expect(deliveries).toHaveLength(1);
    });
  });

  describe("floor", () => {
    const withFloor = (tokens: number | null, over: Partial<Known> = {}) => known({ count: 1, lastReportAt: "2026-08-28T09:20:00.000Z", ...over,
      floor: tokens === null ? { status: "unknown", reason: "after_not_settled" }
        : { status: "known", tokens, compactionAt: "2026-08-28T09:20:00.000Z", afterAt: "2026-08-28T09:21:00.000Z", afterBasis: "first_statusline_context_reading_after_compaction; may_include_restore_work" } });

    it("is unknown, and fires nothing and says nothing, until the latest own compaction's after has settled", async () => {
      const job = register({ thresholdFloorTokens: 50000 });
      for (const r of [known(), withFloor(null)]) {
        reading = r;
        const out = await run(job.jobId);
        expect(out.outcome).toMatchObject({ action: "skip", reason: "compaction_floor_not_known" });
      }
      expect(deliveries).toHaveLength(0);
    });

    it("a floor that is unknown because a newer unresolved compaction exists is a quiet skip, never a fire, and writes no history per scan", async () => {
      const job = register({ thresholdFloorTokens: 50000 });
      reading = known({ count: 1, floor: { status: "unknown", reason: "newer_unresolved" } });
      const first = await run(job.jobId);
      expect(first.outcome).toMatchObject({ action: "skip", reason: "compaction_floor_newer_unresolved", notes: { floorUnknown: "newer_unresolved" } });
      await run(job.jobId);
      await run(job.jobId);
      expect(deliveries).toHaveLength(0);
      expect(db.prepare("SELECT COUNT(*) AS n FROM watchdog_history WHERE job_id = ?").get(job.jobId)).toEqual({ n: 0 });
      // The not-yet-known floor of a fresh occupant is quiet in the same way.
      reading = known();
      await run(job.jobId);
      expect(db.prepare("SELECT COUNT(*) AS n FROM watchdog_history WHERE job_id = ?").get(job.jobId)).toEqual({ n: 0 });
    });

    it("stays quiet below the floor and notifies once at it, naming the unit and the basis", async () => {
      const job = register({ thresholdFloorTokens: 50000 });
      reading = withFloor(49999);
      expect((await run(job.jobId)).outcome).toMatchObject({ action: "skip", reason: "context_usage_below_threshold", notes: { observedFloorTokens: 49999, unit: "floor" } });
      reading = withFloor(52000);
      const fired = await run(job.jobId);
      expect(fired.outcome).toMatchObject({ action: "send", conditionReceipt: "floor:launch-1",
        notes: { observedFloorTokens: 52000, compactionAt: "2026-08-28T09:20:00.000Z", afterAt: "2026-08-28T09:21:00.000Z", afterBasis: expect.stringContaining("may_include_restore_work") } });
      expect(deliveries[0]!.message).toContain("52000 tokens in the first context reading after the latest compaction");
      expect(deliveries[0]!.message).toContain("absolute tokens; may include restore work");
      await run(job.jobId);
      expect(deliveries).toHaveLength(1);
    });
  });

  describe("unknown readings", () => {
    // The promise a notice makes follows from whether a new reading can recover the reason: "next" = it can (so the notice says
    // it acts on the next reading), "ifever" = nothing in sight brings one (so it says it acts only if a usable reading ever exists), "when" = mixed (a missing table is an upgrade matter, a transient failure recovers), so it says only that it acts when a usable reading exists.
    const UNKNOWN_REASONS: Array<[string, string, "next" | "ifever" | "when"]> = [
      ["codex_signal_not_confirmed", "Codex's compactions are not observed yet", "ifever"],
      ["runtime_not_integrated", "does not report compactions", "ifever"],
      ["pi_usage_facts_not_reported", "reports no usage facts", "next"],
      ["record_unavailable", "can't be read", "when"],
      ["no_live_occupant", "no live occupant", "next"],
      ["compaction_record_unavailable", "no compaction reading was available", "next"],
    ];
    const UNITS: Array<[string, { thresholdCompactions?: number; thresholdFloorTokens?: number }]> = [
      ["count", { thresholdCompactions: 1 }], ["floor", { thresholdFloorTokens: 1000 }],
    ];
    it.each(UNKNOWN_REASONS.flatMap(([reason, words, promise]) => UNITS.map(([unit, spec]) => [reason, words, promise, unit, spec] as const)))(
      "%s (%s, promise %s), %s watch: one notice, never a fire, never repeated for this occupant", async (reason, words, promise, _unit, spec) => {
      reading = reason === "compaction_record_unavailable" ? null : { status: "unknown", reason, launchKey: "launch-1" };
      const job = register(spec);
      const first = await run(job.jobId);
      expect(first.outcome).toMatchObject({ action: "send", notice: true, notes: { unreadable: reason } });
      expect(deliveries).toHaveLength(1);
      if (promise === "next") {
        expect(deliveries[0]!.message).toContain("It acts on the next reading.");
      } else if (promise === "when") {
        expect(deliveries[0]!.message).toContain("It acts when a usable compaction reading exists.");
        expect(deliveries[0]!.message).not.toMatch(/acts on the next/);
      } else {
        expect(deliveries[0]!.message).toContain("It acts only if a usable compaction reading ever exists for this seat.");
        expect(deliveries[0]!.message).not.toMatch(/acts on the next/);
      }
      expect(deliveries[0]!.message).toContain("can't read");
      expect(deliveries[0]!.message).toContain(words);
      expect(deliveries[0]!.message).toContain("This watch won't repeat this notice for this occupant.");
      expect(repo.getByIdOrThrow(job.jobId).lastFiredGeneration).toBeNull();
      expect(await run(job.jobId)).toMatchObject({ history: null, meaningful: false });
      expect(deliveries).toHaveLength(1);
    });

    it.each([
      ["count", { thresholdCompactions: 1 }, "1-compaction"],
      ["floor", { thresholdFloorTokens: 1000 }, "1000-token floor"],
    ])("a seat with no OpenRig launch on record is told so once (%s watch), the notice makes no promise, and the watch never fires", async (_n, spec, level) => {
      reading = { status: "unknown", reason: "no_recorded_launch", launchKey: null };
      const job = register(spec as any);
      const first = await run(job.jobId);
      expect(first.outcome).toMatchObject({ action: "send", notice: true, notes: { unreadable: "no_recorded_launch" } });
      expect(deliveries).toHaveLength(1);
      const text = deliveries[0]!.message;
      expect(text).toContain("recorded OpenRig launch");
      expect(text).toContain("will not act on");
      expect(text).toContain(level);
      expect(text).toContain("This watch won't repeat this notice for this occupant.");
      expect(text).not.toContain("no live occupant");
      expect(text).not.toMatch(/acts on the next/);
      expect(repo.getByIdOrThrow(job.jobId).lastFiredGeneration).toBeNull();
      expect(await run(job.jobId)).toMatchObject({ history: null, meaningful: false });
      expect(deliveries).toHaveLength(1);
    });

    it.each([[999, false], [1000, true], [1001, true]])("a floor of %i tokens against a threshold of 1000 acts: %s (the threshold itself counts)", async (tokens, acts) => {
      reading = known({ floor: { status: "known", tokens, compactionAt: "2026-08-28T09:00:00.000Z", afterAt: "2026-08-28T09:01:00.000Z", afterBasis: "b" } });
      const job = register({ thresholdFloorTokens: 1000 });
      const r = await run(job.jobId);
      if (acts) expect(r.outcome).toMatchObject({ action: "send", conditionReceipt: "floor:launch-1" });
      else expect(r.outcome).toMatchObject({ action: "skip", reason: "context_usage_below_threshold" });
    });

    it("no reading at all is unknown too, and a later known one still acts", async () => {
      reading = null;
      const job = register({ thresholdFloorTokens: 1000 });
      expect((await run(job.jobId)).outcome).toMatchObject({ action: "send", notice: true, notes: { unreadable: "compaction_record_unavailable" } });
      reading = known({ floor: { status: "known", tokens: 2000, compactionAt: "2026-08-28T09:00:00.000Z", afterAt: "2026-08-28T09:01:00.000Z", afterBasis: "b" } });
      expect((await run(job.jobId)).outcome).toMatchObject({ action: "send", conditionReceipt: "floor:launch-1" });
      expect(deliveries).toHaveLength(2);
    });

    it("a known count of 0 is a known 0: below the threshold, with no notice", async () => {
      reading = known({ count: 0 });
      const job = register({ thresholdCompactions: 1 });
      expect((await run(job.jobId)).outcome).toMatchObject({ action: "skip", reason: "context_usage_below_threshold", notes: { observedCompactions: 0 } });
      expect(deliveries).toHaveLength(0);
    });

    const UNKNOWN_READINGS: Array<[string, CompactionCondition | null]> = [
      ["record_unavailable, with its launch key", { status: "unknown", reason: "record_unavailable", launchKey: "launch-1" }],
      ["codex_signal_not_confirmed, with its launch key", { status: "unknown", reason: "codex_signal_not_confirmed", launchKey: "launch-1" }],
      ["runtime_not_integrated, with its launch key", { status: "unknown", reason: "runtime_not_integrated", launchKey: "launch-1" }],
      ["pi_usage_facts_not_reported, with its launch key", { status: "unknown", reason: "pi_usage_facts_not_reported", launchKey: "launch-1" }],
      ["an unknown reading with no launch key", { status: "unknown", reason: "record_unavailable", launchKey: null }],
      ["no reading at all (the finder found no seat)", null],
    ];
    it.each(UNKNOWN_READINGS)("a fired occupant stays quiet through %s, and the next known reading does not fire again", async (_name, unknown) => {
      const job = register({ thresholdCompactions: 2 });
      reading = known({ count: 2 });
      await run(job.jobId);
      expect(deliveries).toHaveLength(1);
      reading = unknown;
      await run(job.jobId);
      await run(job.jobId);
      expect(deliveries).toHaveLength(1);
      expect(repo.getByIdOrThrow(job.jobId).lastFiredCondition).toBe("compactions:launch-1");
      reading = known({ count: 3 });
      await run(job.jobId);
      expect(deliveries).toHaveLength(1);
    });

    it.each(UNKNOWN_READINGS)("%s first (one notice), then the fire, then unknown again: one fire in all", async (_name, unknown) => {
      const job = register({ thresholdFloorTokens: 1000 });
      reading = unknown;
      await run(job.jobId);
      expect(deliveries).toHaveLength(1); // the notice
      reading = known({ floor: { status: "known", tokens: 2000, compactionAt: "2026-08-28T09:00:00.000Z", afterAt: "2026-08-28T09:01:00.000Z", afterBasis: "b" } });
      await run(job.jobId);
      expect(deliveries).toHaveLength(2); // the fire
      reading = unknown;
      await run(job.jobId);
      reading = known({ floor: { status: "known", tokens: 2500, compactionAt: "2026-08-28T09:00:00.000Z", afterAt: "2026-08-28T09:01:00.000Z", afterBasis: "b" } });
      await run(job.jobId);
      expect(deliveries).toHaveLength(2);
    });

    it("an unknown reading after a fire in an earlier launch is told once for the new launch, then the new launch can fire", async () => {
      const job = register({ thresholdCompactions: 1 });
      reading = known({ count: 1 });
      await run(job.jobId);
      reading = { status: "unknown", reason: "record_unavailable", launchKey: "launch-3" };
      await run(job.jobId);
      await run(job.jobId);
      expect(deliveries).toHaveLength(2); // the fire, then one notice for launch-3
      reading = known({ launchKey: "launch-3", occupantGeneration: "gen-3", count: 1 });
      await run(job.jobId);
      expect(deliveries).toHaveLength(3);
    });

    it("tells each reason once per occupant even when the reasons alternate", async () => {
      const job = register({ thresholdCompactions: 1 });
      for (const reason of ["record_unavailable", "no_live_occupant", "record_unavailable", "no_live_occupant"]) {
        reading = { status: "unknown", reason, launchKey: "launch-1" };
        await run(job.jobId);
      }
      expect(deliveries).toHaveLength(2);
    });
  });

  describe("what a fire does", () => {
    it("sends only the notice unless the job's own spec declares a continuity action", async () => {
      reading = known({ count: 2 });
      const plain = register({ thresholdCompactions: 2 });
      await run(plain.jobId);
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]).not.toHaveProperty("continuityAction");
    });

    it("runs a declared continuity action exactly once per occupant launch", async () => {
      reading = known({ count: 2 });
      const job = register({ thresholdCompactions: 2 }, CONTINUITY);
      await run(job.jobId);
      await run(job.jobId);
      expect(deliveries.filter((d) => d.continuityAction)).toHaveLength(1);
      expect(deliveries[0]).toMatchObject({ continuityAction: { type: "create-cutover-baton", destination: "next@rig", occupantGeneration: "gen-1" } });
      generation = "gen-3";
      reading = known({ launchKey: "launch-3", occupantGeneration: "gen-3", count: 2 });
      await run(job.jobId);
      expect(deliveries.filter((d) => d.continuityAction)).toHaveLength(2);
    });

    it("a continuity action that did not complete is not banked, and is tried again", async () => {
      reading = known({ count: 2 });
      completedActions = false;
      const job = register({ thresholdCompactions: 2 }, CONTINUITY);
      await run(job.jobId);
      expect(repo.getByIdOrThrow(job.jobId).lastFiredCondition).toBeNull();
      completedActions = true;
      await run(job.jobId);
      expect(deliveries).toHaveLength(2);
      expect(repo.getByIdOrThrow(job.jobId).lastFiredCondition).toBe("compactions:launch-1");
      await run(job.jobId);
      expect(deliveries).toHaveLength(2);
    });

    it("says to register it from the owner's seat only when the watched seat registered it", async () => {
      reading = known({ count: 1 });
      const self = register({ thresholdCompactions: 1 }, "", "target@rig");
      await run(self.jobId);
      expect(deliveries[0]!.message).toContain("registered by the watched seat itself");
      const owner = register({ thresholdCompactions: 1 }, "", "ops@kernel");
      await run(owner.jobId);
      expect(deliveries[1]!.message).not.toContain("registered by the watched seat itself");
    });
  });

  describe("handover", () => {
    it("a job the owner registered survives the watched seat's handover; one the seat registered for itself stops (existing behaviour)", () => {
      // The registering generation is stamped by migration 063 (whose other half is the queue); the column alone is enough here.
      db.exec("ALTER TABLE watchdog_jobs ADD COLUMN registered_by_generation_uuid TEXT");
      repo = new WatchdogJobsRepository(db, undefined, (session) => (session === "target@rig" ? "gen-1" : null));
      const self = register({ thresholdCompactions: 2 }, "", "target@rig");
      const owner = register({ thresholdCompactions: 2 }, "", "ops@kernel");
      const stopped = repo.dropArmedByRegisteringGeneration("gen-1", (job) => job.targetSession === "target@rig");
      expect(stopped).toBe(1);
      expect(repo.getByIdOrThrow(self.jobId).state).toBe("stopped");
      expect(repo.getByIdOrThrow(owner.jobId).state).toBe("active");
    });
  });

  it("leaves the byte, token and percent jobs as they were: a token job still reads the sample, not the compaction reading", async () => {
    let read = 0;
    const tokenEngine = new WatchdogPolicyEngine({ jobsRepo: repo, historyLog: history, eventBus: bus,
      deliver: async (request) => { deliveries.push(request); return { status: "ok" as const }; },
      resolveTargetGeneration: () => generation,
      resolveContextUsage: () => ({ usedTokens: 500000, usedPercentage: 50, contextWindowSize: 1000000, sampledAt: "2026-08-28T09:30:00.000Z", fresh: true }),
      resolveCompactionReading: () => { read++; return known({ count: 99 }); }, now: () => clock });
    const job = repo.register({ policy: "context-usage-threshold", specYaml: "policy: context-usage-threshold\ntarget:\n  session: target@rig\n",
      targetSession: "target@rig", intervalSeconds: 60, registeredBySession: "ops@kernel", thresholdTokens: 400000 });
    const out = await tokenEngine.evaluate(repo.getByIdOrThrow(job.jobId));
    expect(out.outcome).toMatchObject({ action: "send", notes: { observedTokens: 500000, sampledAt: "2026-08-28T09:30:00.000Z", threshold: 400000, unit: "tokens" } });
    expect(out.outcome).not.toHaveProperty("conditionReceipt");
    expect(read).toBe(0);
  });
});
