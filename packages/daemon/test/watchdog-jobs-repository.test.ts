import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { watchdogHistorySchema } from "../src/db/migrations/032_watchdog_history.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { occupantGenerationStampsSchema } from "../src/db/migrations/063_occupant_generation_stamps.js";
import { watchdogTargetGenerationSchema } from "../src/db/migrations/066_watchdog_target_generation.js";
import { contextUsageWatchdogSchema } from "../src/db/migrations/074_context_usage_watchdog.js";
import { contextUsageWatchdogGenerationSchema } from "../src/db/migrations/075_context_usage_watchdog_generation.js";
import {
  PHASE_C_POLICIES,
  WatchdogJobsError,
  WatchdogJobsRepository,
  sameSpecApartFromRecipient,
} from "../src/domain/watchdog-jobs-repository.js";
import { createFullTestDb } from "./helpers/test-app.js";

describe("WatchdogJobsRepository (PL-004 Phase C)", () => {
  let db: Database.Database;
  let repo: WatchdogJobsRepository;

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      coreSchema,
      eventsSchema,
      watchdogJobsSchema,
      watchdogHistorySchema,
      contextUsageWatchdogSchema,
      contextUsageWatchdogGenerationSchema,
    ]);
    repo = new WatchdogJobsRepository(db);
  });

  afterEach(() => db.close());

  function validInput(overrides: Record<string, unknown> = {}) {
    return {
      policy: "periodic-reminder",
      specYaml: "policy: periodic-reminder\ntarget: a@rig\ninterval_seconds: 60\ncontext:\n  target:\n    session: a@rig\n  message: hello\n",
      targetSession: "a@rig",
      intervalSeconds: 60,
      registeredBySession: "ops@kernel",
      ...overrides,
    };
  }

  it.each([["intervalSeconds", 0], ["scanIntervalSeconds", "invalid"]])("auto-registration refuses invalid %s without changing the saved schedule", (field, value) => {
    const input = validInput({ registeredBySession: "daemon@kernel", scanIntervalSeconds: 30, activeWakeIntervalSeconds: 90 });
    const original = repo.ensureAutoRegistration(input);
    expect(() => repo.ensureAutoRegistration({ ...input, [field]: value })).toThrow(WatchdogJobsError);
    expect(repo.getById(original.jobId)).toEqual(original);
  });

  it.each([
    ["above signed range", 2n ** 63n],
    ["below signed range", -(2n ** 63n) - 1n],
    ["singleton above signed range", [2n ** 63n]],
    ["singleton below signed range", [-(2n ** 63n) - 1n]],
  ])("rejects %s scan with a named error and preserves auto-registration", (_name, value) => {
    const input = validInput({ registeredBySession: "daemon@kernel", scanIntervalSeconds: 30 });
    const original = repo.ensureAutoRegistration(input);
    for (const register of [
      () => repo.register({ ...input, scanIntervalSeconds: value as never }),
      () => repo.ensureAutoRegistration({ ...input, scanIntervalSeconds: value as never }),
    ]) {
      let error: unknown;
      try { register(); } catch (caught) { error = caught; }
      expect(error).toBeInstanceOf(WatchdogJobsError);
      expect(error).toMatchObject({ code: "interval_invalid", details: { field: "scan_interval_seconds" } });
      expect(repo.listAll()).toEqual([original]);
    }
  });

  it.each([
    ["signed maximum", 2n ** 63n - 1n],
    ["signed minimum", -(2n ** 63n)],
    ["singleton signed maximum", [2n ** 63n - 1n]],
    ["singleton signed minimum", [-(2n ** 63n)]],
  ])("retains native SQLite binding for %s scan", (_name, value) => {
    const bound = Array.isArray(value) ? value[0] : value;
    const job = repo.register(validInput({ scanIntervalSeconds: value }));
    expect(job.scanIntervalSeconds).toBe(Number(bound));
    expect(repo.getById(job.jobId)?.scanIntervalSeconds).toBe(Number(bound));
  });

  it("register stores every accepted policy + actionable defaults to false", () => {
    for (const p of PHASE_C_POLICIES) {
      const job = repo.register(validInput({
        policy: p,
        ...(p === "context-usage-threshold"
          ? { watchedFilePath: "/tmp/transcript.jsonl", thresholdBytes: 1 }
          : {}),
      }));
      expect(job.policy).toBe(p);
      expect(job.state).toBe("active");
      expect(job.actionable).toBe(false);
      expect(job.lastActionableAt).toBeNull();
      expect(job.jobId).toMatch(/^[0-9A-Z]{26}$/);
    }
  });

  // PL-004 Phase D: registration-rejection for workflow-keepalive REPLACED
  // with positive registration-accept. workflow-keepalive is now an
  // accepted policy enum value (orch-ratified Phase D extension).
  it("register accepts workflow-keepalive (Phase D enum extension)", () => {
    const job = repo.register(validInput({ policy: "workflow-keepalive" }));
    expect(job.policy).toBe("workflow-keepalive");
    expect(job.state).toBe("active");
  });

  it("register accepts seat-pool, the job the daemon ensures for each pool model member", () => {
    const job = repo.register(validInput({ policy: "seat-pool", targetSession: "dev-impl@pool-rig", registeredBySession: "daemon@kernel" }));
    expect(job.policy).toBe("seat-pool");
    expect(job.state).toBe("active");
    expect(repo.getById(job.jobId)?.policy).toBe("seat-pool");
  });

  it("register rejects unknown policy with policy_unknown", () => {
    try {
      repo.register(validInput({ policy: "totally-bogus" }));
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(WatchdogJobsError);
      expect((err as WatchdogJobsError).code).toBe("policy_unknown");
    }
  });

  it("register rejects non-positive interval_seconds with interval_invalid", () => {
    for (const bad of [0, -1, 1.5]) {
      try {
        repo.register(validInput({ intervalSeconds: bad }));
        throw new Error(`should have thrown for ${bad}`);
      } catch (err) {
        expect(err).toBeInstanceOf(WatchdogJobsError);
        expect((err as WatchdogJobsError).code).toBe("interval_invalid");
      }
    }
  });

  it("register rejects target_session without @ as target_session_invalid", () => {
    try {
      repo.register(validInput({ targetSession: "no-at-here" }));
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(WatchdogJobsError);
      expect((err as WatchdogJobsError).code).toBe("target_session_invalid");
    }
  });

  it("listActive returns only state=active jobs in registration order", () => {
    const a = repo.register(validInput({ targetSession: "a@rig" }));
    const b = repo.register(validInput({ targetSession: "b@rig" }));
    const c = repo.register(validInput({ targetSession: "c@rig" }));
    repo.stop(b.jobId);
    const active = repo.listActive();
    expect(active.map((j) => j.jobId)).toEqual([a.jobId, c.jobId]);
  });

  it("recordEvaluation(fired=true) updates last_evaluation_at + last_fire_at", () => {
    const job = repo.register(validInput());
    repo.recordEvaluation(job.jobId, "2026-05-03T07:00:00.000Z", true);
    const after = repo.getByIdOrThrow(job.jobId);
    expect(after.lastEvaluationAt).toBe("2026-05-03T07:00:00.000Z");
    expect(after.lastFireAt).toBe("2026-05-03T07:00:00.000Z");
  });

  it.each(["unchanged", "spec", "interval", "due"])("records a fire while preserving the %s schedule", (change) => {
    const job = repo.register(validInput());
    const nextSpec = change === "spec" ? `${job.specYaml}\n# revised wait` : job.specYaml;
    const nextInterval = change === "interval" ? 300 : job.intervalSeconds;
    const nextDue = change === "due" ? "1970-01-01T00:00:00.000Z" : job.lastEvaluationAt;
    repo.updateSchedule(job.jobId, nextSpec, nextInterval, nextDue);
    const firedAt = "2026-05-03T07:00:00.000Z";

    repo.recordEvaluation(job.jobId, firedAt, true, job);

    expect(repo.getByIdOrThrow(job.jobId)).toMatchObject({
      specYaml: nextSpec, intervalSeconds: nextInterval,
      lastEvaluationAt: change === "unchanged" ? firedAt : nextDue,
      lastFireAt: firedAt,
    });
  });

  it("recordEvaluation(fired=false) updates only last_evaluation_at", () => {
    const job = repo.register(validInput());
    repo.recordEvaluation(job.jobId, "2026-05-03T07:00:00.000Z", false);
    const after = repo.getByIdOrThrow(job.jobId);
    expect(after.lastEvaluationAt).toBe("2026-05-03T07:00:00.000Z");
    expect(after.lastFireAt).toBeNull();
  });

  it("markTerminal sets state=terminal + terminal_reason", () => {
    const job = repo.register(validInput());
    repo.markTerminal(job.jobId, "policy_returned_terminal");
    const after = repo.getByIdOrThrow(job.jobId);
    expect(after.state).toBe("terminal");
    expect(after.terminalReason).toBe("policy_returned_terminal");
  });

  it("stop sets state=stopped + records reason", () => {
    const job = repo.register(validInput());
    const stopped = repo.stop(job.jobId, "operator stop reason");
    expect(stopped.state).toBe("stopped");
    expect(stopped.terminalReason).toBe("operator stop reason");
  });

  it("stop on already-terminal job throws job_terminal", () => {
    const job = repo.register(validInput());
    repo.markTerminal(job.jobId, "done");
    try {
      repo.stop(job.jobId);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(WatchdogJobsError);
      expect((err as WatchdogJobsError).code).toBe("job_terminal");
    }
  });

  it("setActionable(true) sets actionable=1 + last_actionable_at to evaluatedAt by default", () => {
    const job = repo.register(validInput());
    repo.setActionable(job.jobId, true, "2026-05-03T07:00:00.000Z");
    const after = repo.getByIdOrThrow(job.jobId);
    expect(after.actionable).toBe(true);
    expect(after.lastActionableAt).toBe("2026-05-03T07:00:00.000Z");
  });

  it("setActionable(true) preserves last_actionable_at when preserve arg passed (continued window)", () => {
    const job = repo.register(validInput());
    repo.setActionable(job.jobId, true, "2026-05-03T07:00:00.000Z");
    repo.setActionable(job.jobId, true, "2026-05-03T07:01:00.000Z", "2026-05-03T07:00:00.000Z");
    const after = repo.getByIdOrThrow(job.jobId);
    expect(after.lastActionableAt).toBe("2026-05-03T07:00:00.000Z");
  });

  it("setActionable(false) clears actionable + last_actionable_at", () => {
    const job = repo.register(validInput());
    repo.setActionable(job.jobId, true, "2026-05-03T07:00:00.000Z");
    repo.setActionable(job.jobId, false, "2026-05-03T07:01:00.000Z");
    const after = repo.getByIdOrThrow(job.jobId);
    expect(after.actionable).toBe(false);
    expect(after.lastActionableAt).toBeNull();
  });

  it("getByIdOrThrow throws job_not_found for unknown id", () => {
    try {
      repo.getByIdOrThrow("does-not-exist");
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(WatchdogJobsError);
      expect((err as WatchdogJobsError).code).toBe("job_not_found");
    }
  });
});

// ── GHOST-STAGE (e/Class-B): occupant-generation stamp + gen-scoped swap drop ──
describe("WatchdogJobsRepository — generation stamps (Class-B)", () => {
  let db: Database.Database;
  let repo: WatchdogJobsRepository;
  let genBySession: Map<string, string | null>;

  beforeEach(() => {
    db = createDb();
    // 063 ALTERs BOTH queue_items + watchdog_jobs (one migration), so both tables must exist first.
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, watchdogJobsSchema, watchdogHistorySchema, occupantGenerationStampsSchema]);
    genBySession = new Map();
    repo = new WatchdogJobsRepository(db, undefined, (s) => genBySession.get(s) ?? null);
  });
  afterEach(() => db.close());

  const input = (overrides: Record<string, unknown> = {}) => ({
    policy: "periodic-reminder",
    specYaml: "policy: periodic-reminder\ntarget: a@rig\ninterval_seconds: 60\ncontext:\n  target:\n    session: a@rig\n  message: hi\n",
    targetSession: "a@rig",
    intervalSeconds: 60,
    registeredBySession: "seat@rig",
    ...overrides,
  });

  it("stamps the ARMING occupant's generation at register", () => {
    genBySession.set("seat@rig", "gen-1");
    expect(repo.register(input()).registeredByGeneration).toBe("gen-1");
  });

  it("an unresolved arming generation stays NULL (UNKNOWN — never a false stamp)", () => {
    expect(repo.register(input({ registeredBySession: "unknown@rig" })).registeredByGeneration).toBeNull();
  });

  const wakesSeat = (job: { targetSession: string }) => job.targetSession === "seat@rig";

  it("drops ONLY armed jobs of the retiring generation — the successor's own job (same name, live gen) survives", () => {
    genBySession.set("seat@rig", "gen-retired");
    const retired = repo.register(input({ targetSession: "seat@rig" }));
    genBySession.set("seat@rig", "gen-live"); // successor resumes into the SAME seat name, new gen
    const live = repo.register(input({ targetSession: "seat@rig" }));

    const stopped = repo.dropArmedByRegisteringGeneration("gen-retired", wakesSeat);
    expect(stopped).toBe(1);
    expect(repo.getById(retired.jobId)!.state).toBe("stopped");
    expect(repo.getById(retired.jobId)!.terminalReason).toContain("retired");
    expect(repo.getById(live.jobId)!.state).toBe("active"); // NOT name-scoped — successor untouched
  });

  it("#1775: a job the retiring generation registered for ANOTHER seat (the caller's predicate says no) keeps running", () => {
    genBySession.set("seat@rig", "gen-retired");
    const own = repo.register(input({ targetSession: "seat@rig" }));
    const forOther = repo.register(input({ targetSession: "a@rig" }));

    expect(repo.dropArmedByRegisteringGeneration("gen-retired", wakesSeat)).toBe(1);
    expect(repo.getById(own.jobId)!.state).toBe("stopped");
    expect(repo.getById(forOther.jobId)!.state).toBe("active");
  });

  it("an empty generation is a no-op (never a catch-all drop)", () => {
    genBySession.set("seat@rig", "gen-1");
    repo.register(input({ targetSession: "seat@rig" }));
    expect(repo.dropArmedByRegisteringGeneration("", wakesSeat)).toBe(0);
  });

  it("NULL-generation jobs are never matched (UNKNOWN != retired)", () => {
    const job = repo.register(input({ registeredBySession: "unknown@rig", targetSession: "unknown@rig" }));
    expect(repo.dropArmedByRegisteringGeneration("gen-anything", () => true)).toBe(0);
    expect(repo.getById(job.jobId)!.state).toBe("active");
  });

  it("pre-063 db (no gen column) degrades: register succeeds, gen NULL, drop no-ops (blast-radius containment)", () => {
    const bareDb = createDb();
    migrate(bareDb, [coreSchema, eventsSchema, watchdogJobsSchema, watchdogHistorySchema]); // NO 063
    const bareRepo = new WatchdogJobsRepository(bareDb, undefined, () => "gen-x");
    const job = bareRepo.register(input());
    expect(job.registeredByGeneration).toBeNull();
    expect(bareRepo.dropArmedByRegisteringGeneration("gen-x", () => true)).toBe(0);
    bareDb.close();
  });
});

// ── GHOST-STAGE (i-c): opt-in TARGET-generation stamp (fire-time gen-gate input) ──
describe("WatchdogJobsRepository — target-generation stamp (i-c, opt-in)", () => {
  let db: Database.Database;
  let repo: WatchdogJobsRepository;

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, watchdogJobsSchema, watchdogHistorySchema, occupantGenerationStampsSchema, watchdogTargetGenerationSchema]);
    repo = new WatchdogJobsRepository(db);
  });
  afterEach(() => db.close());

  const input = (overrides: Record<string, unknown> = {}) => ({
    policy: "periodic-reminder",
    specYaml: "policy: periodic-reminder\ntarget: a@rig\ninterval_seconds: 60\ncontext:\n  target:\n    session: a@rig\n  message: hi\n",
    targetSession: "a@rig",
    intervalSeconds: 60,
    registeredBySession: "seat@rig",
    ...overrides,
  });

  // THE CRUX PIN (ratified): a job with no target generation is ROLE-bound — NULL, fires unchanged.
  it("defaults to NULL (role-bound) when no target generation is supplied", () => {
    expect(repo.register(input()).targetGeneration).toBeNull();
  });

  it("stamps + round-trips an opt-in target generation (generation-bound wake)", () => {
    const job = repo.register(input({ targetGenerationUuid: "gen-target-7" }));
    expect(job.targetGeneration).toBe("gen-target-7");
    expect(repo.getById(job.jobId)!.targetGeneration).toBe("gen-target-7");
  });

  it("role-bound stays role-bound alongside a generation-bound sibling (independent columns)", () => {
    const roleBound = repo.register(input());
    const genBound = repo.register(input({ targetGenerationUuid: "gen-9" }));
    expect(repo.getById(roleBound.jobId)!.targetGeneration).toBeNull();
    expect(repo.getById(genBound.jobId)!.targetGeneration).toBe("gen-9");
  });

  it("retargets only the spec target with the expected old target and spec hash, preserving job schedule and history", () => {
    const specYaml = "policy: periodic-reminder\ntarget:\n  session: a@rig\nmessage: keep me\ncontext:\n  watched_file: /tmp/keep\n";
    const job = repo.register(input({ specYaml, targetSession: "a@rig", intervalSeconds: 73, targetGenerationUuid: "gen-old" }));
    repo.recordEvaluation(job.jobId, "2026-01-01T00:01:00.000Z", false);
    repo.recordEvaluation(job.jobId, "2026-01-01T00:02:00.000Z", true);
    db.prepare(`INSERT INTO watchdog_history (history_id, job_id, evaluated_at, outcome, delivery_status)
      VALUES ('history-retarget', ?, '2026-01-01T00:02:00.000Z', 'sent', 'ok')`).run(job.jobId);
    const historyBefore = db.prepare("SELECT COUNT(*) AS n FROM watchdog_history WHERE job_id = ?").get(job.jobId) as { n: number };
    const hash = createHash("sha256").update(specYaml).digest("hex");

    expect(repo.retargetForMove({ jobId: job.jobId, expectedTargetSession: "wrong@rig", expectedSpecHash: hash, destinationSession: "b@rig" })).toBe(false);
    expect(repo.retargetForMove({ jobId: job.jobId, expectedTargetSession: "a@rig", expectedSpecHash: "stale", destinationSession: "b@rig" })).toBe(false);
    expect(repo.retargetForMove({ jobId: job.jobId, expectedTargetSession: "a@rig", expectedSpecHash: hash, destinationSession: "b@rig" })).toBe(true);

    const moved = repo.getByIdOrThrow(job.jobId);
    expect(moved).toMatchObject({ jobId: job.jobId, policy: "periodic-reminder", targetSession: "b@rig", intervalSeconds: 73,
      lastEvaluationAt: "2026-01-01T00:02:00.000Z", lastFireAt: "2026-01-01T00:02:00.000Z", targetGeneration: null,
      registeredBySession: job.registeredBySession });
    expect(moved.specYaml).toContain("session: b@rig");
    expect(moved.specYaml).toContain("message: keep me");
    expect(moved.specYaml).toContain("watched_file: /tmp/keep");
    expect(db.prepare("SELECT COUNT(*) AS n FROM watchdog_history WHERE job_id = ?").get(job.jobId)).toEqual(historyBefore);
    expect(repo.retargetForMove({ jobId: job.jobId, expectedTargetSession: "a@rig", expectedSpecHash: hash, destinationSession: "c@rig" })).toBe(false);
    expect(repo.getByIdOrThrow(job.jobId).targetSession).toBe("b@rig");
  });

  it("keeps a move retarget in-flight but treats an explicit recipient-only schedule edit as a reschedule", () => {
    const specYaml = "policy: periodic-reminder\ntarget: { session: a@rig }\nmessage: keep me\n";
    const job = repo.register(input({ specYaml, targetSession: "a@rig", intervalSeconds: 600, lastEvaluationAt: "2026-01-01T00:00:00.000Z" }));
    const snapshot = repo.deliverySchedule(job.jobId);
    const hash = createHash("sha256").update(specYaml).digest("hex");
    expect(repo.retargetForMove({ jobId: job.jobId, expectedTargetSession: "a@rig", expectedSpecHash: hash, destinationSession: "b@rig" })).toBe(true);
    expect(repo.scheduleUnchanged(repo.getByIdOrThrow(job.jobId), snapshot)).toBe(true);

    const current = repo.getByIdOrThrow(job.jobId);
    repo.updateSchedule(job.jobId, current.specYaml.replace("b@rig", "c@rig"), current.intervalSeconds, current.lastEvaluationAt);
    expect(repo.scheduleUnchanged(repo.getByIdOrThrow(job.jobId), snapshot)).toBe(false);
  });

  it("does not mistake a non-session target edit for a recipient-only retarget", () => {
    const original = "policy: periodic-reminder\ntarget: { session: a@rig, transport: tmux }\nmessage: keep me\n";
    const job = repo.register(input({ specYaml: original, targetSession: "a@rig" }));
    const snapshot = repo.deliverySchedule(job.jobId);
    db.prepare("UPDATE watchdog_jobs SET spec_yaml = ? WHERE job_id = ?")
      .run("policy: periodic-reminder\ntarget: { session: b@rig, transport: native }\nmessage: keep me\n", job.jobId);

    expect(repo.scheduleUnchanged(repo.getByIdOrThrow(job.jobId), snapshot)).toBe(false);
  });

  it("does not rewrite an artifact pool path that aliases the recipient scalar", () => {
    const specYaml = "policy: artifact-pool-ready\ntarget:\n  session: &recipient a@rig\ncontext:\n  pools:\n    - path: *recipient\n";
    const job = repo.register(input({ policy: "artifact-pool-ready", targetSession: "a@rig", specYaml }));
    const hash = createHash("sha256").update(specYaml).digest("hex");

    expect(repo.retargetForMove({ jobId: job.jobId, expectedTargetSession: "a@rig", expectedSpecHash: hash, destinationSession: "b@rig" })).toBe(true);

    const moved = parseYaml(repo.getByIdOrThrow(job.jobId).specYaml) as { target: { session: string }; context: { pools: Array<{ path: string }> } };
    expect(moved.target.session).toBe("b@rig");
    expect(moved.context.pools[0]!.path).toBe("a@rig");
  });

  it("pre-066 db (no target-gen column) degrades: register succeeds, targetGeneration NULL", () => {
    const bareDb = createDb();
    migrate(bareDb, [coreSchema, eventsSchema, watchdogJobsSchema, watchdogHistorySchema]); // NO 066
    const bareRepo = new WatchdogJobsRepository(bareDb);
    const job = bareRepo.register(input({ targetGenerationUuid: "gen-x" }));
    expect(job.targetGeneration).toBeNull(); // column absent → opt-in silently degrades to role-bound
    bareDb.close();
  });
});

// OPR.0.5.1 51-06 W2c — auto-registration is an exact-tuple ensure, not a blind
// register. These are deliberately repository-altitude: a newer terminal row
// must not hide an older runnable duplicate, and stopped is a durable operator
// opt-out rather than a row to resurrect.
describe("WatchdogJobsRepository — W2c exact-tuple auto-registration", () => {
  let db: Database.Database;
  let repo: WatchdogJobsRepository;

  beforeEach(() => {
    db = createFullTestDb();
    repo = new WatchdogJobsRepository(db);
  });
  afterEach(() => db.close());

  const input = (targetSession: string) => ({
    policy: "idle-gate-qitem",
    specYaml:
      `policy: idle-gate-qitem\n` +
      `generated_by: openrig-daemon\n` +
      `target:\n  session: ${targetSession}\n` +
      `interval_seconds: 60\n` +
      `scan_interval_seconds: 60\n` +
      `active_wake_interval_seconds: 900\n`,
    targetSession,
    intervalSeconds: 60,
    scanIntervalSeconds: 60,
    activeWakeIntervalSeconds: 900,
    registeredBySession: "daemon@kernel",
    targetGenerationUuid: null,
  });

  function ensureFn() {
    const ensure = (repo as unknown as {
      ensureAutoRegistration?: (
        value: ReturnType<typeof input>,
        historicalTargetSessions?: string[],
      ) => ReturnType<WatchdogJobsRepository["register"]>;
    }).ensureAutoRegistration;
    expect(ensure, "repository must expose the state-aware W2c exact-tuple ensure").toBeTypeOf("function");
    return ensure!.bind(repo);
  }

  it("reuses the sole active row and preserves role-bound daemon identity across handover", () => {
    const first = repo.register(input("active@rig"));
    const ensured = ensureFn()(input("active@rig"));
    expect(ensured.jobId).toBe(first.jobId);
    expect(ensured).toMatchObject({
      state: "active",
      registeredBySession: "daemon@kernel",
      registeredByGeneration: null,
      targetGeneration: null,
    });
    expect(repo.dropArmedByRegisteringGeneration("retiring-generation", () => true)).toBe(0);
    expect(repo.getById(first.jobId)?.state).toBe("active");
  });

  it("preserves the sole stopped row as an operator opt-out", () => {
    const stopped = repo.register(input("stopped@rig"));
    repo.stop(stopped.jobId, "operator_stopped");
    const ensured = ensureFn()(input("stopped@rig"));
    expect(ensured.jobId).toBe(stopped.jobId);
    expect(ensured.state).toBe("stopped");
    expect(repo.listAll().filter((job) => job.targetSession === "stopped@rig")).toHaveLength(1);
  });

  it("terminal-only history creates one replacement and subsequent ensure reuses it", () => {
    const terminal = repo.register(input("terminal@rig"));
    repo.markTerminal(terminal.jobId, "completed");
    const ensure = ensureFn();
    const replacement = ensure(input("terminal@rig"));
    expect(replacement.jobId).not.toBe(terminal.jobId);
    expect(replacement.state).toBe("active");
    expect(ensure(input("terminal@rig")).jobId).toBe(replacement.jobId);
    expect(repo.listAll().filter((job) => job.targetSession === "terminal@rig")).toHaveLength(2);
  });

  it("inspects full history: older active plus newer terminal reuses the active row", () => {
    const active = repo.register(input("history@rig"));
    const terminal = repo.register(input("history@rig"));
    repo.markTerminal(terminal.jobId, "newer terminal history");
    const ensured = ensureFn()(input("history@rig"));
    expect(ensured.jobId).toBe(active.jobId);
    expect(repo.listAll().filter((job) => job.targetSession === "history@rig")).toHaveLength(2);
  });

  it("fails loudly on every ambiguous nonterminal cardinality with all job ids and states", () => {
    const scenarios = [
      { target: "two-active@rig", states: ["active", "active"] as const },
      { target: "two-stopped@rig", states: ["stopped", "stopped"] as const },
      { target: "active-stopped@rig", states: ["active", "stopped"] as const },
    ];
    const ensure = ensureFn();

    for (const scenario of scenarios) {
      const rows = scenario.states.map((state) => {
        const row = repo.register(input(scenario.target));
        if (state === "stopped") repo.stop(row.jobId, "operator_stopped");
        return repo.getByIdOrThrow(row.jobId);
      });
      try {
        ensure(input(scenario.target));
        throw new Error("expected ambiguous auto-registration to fail");
      } catch (error) {
        expect(error).toBeInstanceOf(WatchdogJobsError);
        expect((error as WatchdogJobsError).code).toBe("auto_registration_ambiguous");
        expect((error as WatchdogJobsError).details).toMatchObject({
          targetSession: scenario.target,
          rows: expect.arrayContaining(rows.map((row) => ({ jobId: row.jobId, state: row.state }))),
        });
      }
      expect(repo.listAll().filter((job) => job.targetSession === scenario.target)).toHaveLength(2);
    }
  });

  it.each(["active", "stopped"] as const)(
    "retargets the sole %s role-bound historical alias without changing job identity",
    (state) => {
      const old = repo.register(input("old-seat@rig"));
      if (state === "stopped") repo.stop(old.jobId, "operator_stopped");
      const ensured = ensureFn()(input("new-seat@rig"), ["old-seat@rig", "new-seat@rig"]);
      expect(ensured).toMatchObject({ jobId: old.jobId, state, targetSession: "new-seat@rig" });
      expect(ensured.specYaml).toContain("session: new-seat@rig");
      expect(ensured.specYaml).not.toContain("session: old-seat@rig");
      expect(repo.listAll().filter((job) => job.state !== "terminal")).toHaveLength(1);
    },
  );

  it("rejects conflicts across historical aliases with every row in structured details", () => {
    const old = repo.register(input("old-seat@rig"));
    const current = repo.register(input("new-seat@rig"));
    try {
      ensureFn()(input("new-seat@rig"), ["old-seat@rig", "new-seat@rig"]);
      throw new Error("expected alias conflict");
    } catch (error) {
      expect(error).toBeInstanceOf(WatchdogJobsError);
      expect((error as WatchdogJobsError).code).toBe("auto_registration_ambiguous");
      expect((error as WatchdogJobsError).details).toMatchObject({
        targetSession: "new-seat@rig",
        rows: expect.arrayContaining([
          { jobId: old.jobId, state: "active" },
          { jobId: current.jobId, state: "active" },
        ]),
      });
    }
  });

  it("terminal-only alias history creates one replacement for the current seat", () => {
    const old = repo.register(input("old-seat@rig"));
    repo.markTerminal(old.jobId, "completed");
    const replacement = ensureFn()(input("new-seat@rig"), ["old-seat@rig", "new-seat@rig"]);
    expect(replacement).toMatchObject({ state: "active", targetSession: "new-seat@rig" });
    expect(replacement.jobId).not.toBe(old.jobId);
    expect(repo.listAll()).toHaveLength(2);
  });

  it("refuses any persisted state outside active, stopped, and terminal", () => {
    const invalid = repo.register(input("paused@rig"));
    db.prepare("UPDATE watchdog_jobs SET state = 'paused' WHERE job_id = ?").run(invalid.jobId);
    try {
      ensureFn()(input("paused@rig"));
      throw new Error("expected invalid state refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(WatchdogJobsError);
      expect((error as WatchdogJobsError).code).toBe("auto_registration_state_invalid");
      expect((error as WatchdogJobsError).details).toMatchObject({
        targetSession: "paused@rig",
        rows: [{ jobId: invalid.jobId, state: "paused" }],
      });
    }
  });
});

// #3437 — stop-then-register left two nonterminal rows for an auto-registered tuple, and the next
// daemon start threw auto_registration_ambiguous and exited.
describe("WatchdogJobsRepository — duplicate auto-registration rows (#3437)", () => {
  let db: Database.Database;
  let repo: WatchdogJobsRepository;
  let clock: number;

  beforeEach(() => {
    db = createFullTestDb();
    clock = Date.parse("2026-11-01T00:00:00.000Z");
    repo = new WatchdogJobsRepository(db, () => new Date((clock += 1000)));
  });
  afterEach(() => db.close());

  const job = (registeredBySession: string) => ({
    policy: "parked-owner-consumer",
    targetSession: "parked-owner-consumer@demo",
    registeredBySession,
    intervalSeconds: 120,
    activeWakeIntervalSeconds: null,
    scanIntervalSeconds: null,
    specYaml: "policy: parked-owner-consumer\ntarget:\n  session: parked-owner-consumer@demo\ncontext:\n  rig: demo\n",
  });
  const nonterminal = () => repo.listAll().filter((row) => row.state !== "terminal");

  it("register over a stopped auto-registered row replaces it, so the next start finds one row", () => {
    const first = repo.ensureAutoRegistration(job("daemon@kernel"));
    repo.stop(first.jobId);
    const { job: again, replaced } = repo.registerReplacing(job("operator@demo"));
    expect(replaced).toEqual([{ jobId: first.jobId, state: "stopped" }]);
    expect(repo.getById(first.jobId)).toMatchObject({ state: "terminal", terminalReason: expect.stringContaining(again.jobId) });
    expect(repo.ensureAutoRegistration(job("daemon@kernel")).jobId).toBe(again.jobId);
    expect(nonterminal()).toHaveLength(1);
  });

  it("register leaves other policies' rows for the same target alone", () => {
    const reminder = { ...job("operator@demo"), policy: "periodic-reminder", specYaml: "policy: periodic-reminder\n" };
    const first = repo.register(reminder);
    const { replaced } = repo.registerReplacing(reminder);
    expect(replaced).toEqual([]);
    expect(repo.getById(first.jobId)?.state).toBe("active");
    expect(nonterminal()).toHaveLength(2);
  });

  it("startup keeps the newest stopped row, retires the rest, warns, and does not throw", () => {
    const stoppedOld = repo.register(job("daemon@kernel"));
    repo.stop(stoppedOld.jobId);
    const stoppedNew = repo.register(job("operator@demo"));
    repo.stop(stoppedNew.jobId);
    const active = repo.register(job("operator@demo"));
    const warnings: string[] = [];
    const kept = repo.ensureAutoRegistrationResolvingDuplicates(job("daemon@kernel"), (m) => warnings.push(m));
    expect(kept).toMatchObject({ jobId: stoppedNew.jobId, state: "stopped" });
    expect(repo.getById(stoppedOld.jobId)?.state).toBe("terminal");
    expect(repo.getById(active.jobId)?.state).toBe("terminal");
    expect(nonterminal()).toHaveLength(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(stoppedNew.jobId);
    expect(warnings[0]).toContain(stoppedOld.jobId);
    expect(warnings[0]).toContain(active.jobId);
    expect(warnings[0]).toContain("rig watchdog register");
  });

  it("startup keeps the newest row when none is stopped", () => {
    const older = repo.register(job("daemon@kernel"));
    const newer = repo.register(job("operator@demo"));
    const warnings: string[] = [];
    const kept = repo.ensureAutoRegistrationResolvingDuplicates(job("daemon@kernel"), (m) => warnings.push(m));
    expect(kept).toMatchObject({ jobId: newer.jobId, state: "active" });
    expect(repo.getById(older.jobId)?.state).toBe("terminal");
    expect(warnings).toHaveLength(1);
  });

  it("startup warns on a target with a row in an unknown state, leaves it, and still ensures the next target", () => {
    const bad = repo.register(job("daemon@kernel"));
    db.prepare("UPDATE watchdog_jobs SET state = 'paused' WHERE job_id = ?").run(bad.jobId);
    const healthy = { ...job("daemon@kernel"), targetSession: "parked-owner-consumer@other" };
    const warnings: string[] = [];
    expect(repo.ensureAutoRegistrationAtStartup(job("daemon@kernel"), (m) => warnings.push(m))).toBeNull();
    expect(repo.ensureAutoRegistrationAtStartup(healthy, (m) => warnings.push(m))).toMatchObject({
      targetSession: "parked-owner-consumer@other",
      state: "active",
    });
    expect(db.prepare("SELECT state FROM watchdog_jobs WHERE job_id = ?").get(bad.jobId)).toEqual({ state: "paused" });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("parked-owner-consumer/parked-owner-consumer@demo");
    expect(warnings[0]).toContain("auto_registration_state_invalid");
    expect(warnings[0]).toContain(bad.jobId);
  });

  it("startup failing after the duplicates were retired keeps the retirement and claims no unchanged state", () => {
    const older = repo.register(job("daemon@kernel"));
    const newer = repo.register(job("operator@demo"));
    const original = repo.ensureAutoRegistration.bind(repo);
    let calls = 0;
    vi.spyOn(repo, "ensureAutoRegistration").mockImplementation((input, historical) => {
      calls += 1;
      if (calls === 2) throw new Error("second ensure failed");
      return original(input, historical);
    });
    const warnings: string[] = [];
    expect(repo.ensureAutoRegistrationAtStartup(job("daemon@kernel"), (m) => warnings.push(m))).toBeNull();
    expect(calls).toBe(2);
    expect(repo.getById(older.jobId)?.state).toBe("terminal");
    expect(repo.getById(newer.jobId)?.state).toBe("active");
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain(`retired ${older.jobId}`);
    expect(warnings[1]).toContain("could not finish ensuring parked-owner-consumer/parked-owner-consumer@demo and continued: second ensure failed");
    expect(warnings[1]).not.toMatch(/as they are|unchanged/);
  });

  it("register does not replace idle-gate-qitem rows, whose key is the seat's alias set", () => {
    const idle = { ...job("operator@demo"), policy: "idle-gate-qitem", specYaml: "policy: idle-gate-qitem\n" };
    const first = repo.register(idle);
    expect(repo.registerReplacing(idle).replaced).toEqual([]);
    expect(repo.getById(first.jobId)?.state).toBe("active");
  });

  it("startup given a target's other names counts the rows under every name as one tuple: of two rows under two names of the same member, the stopped row is kept at the target's name and the other retired; without the names, each name is its own tuple", () => {
    const pool = {
      policy: "seat-pool",
      targetSession: "dev-impl@demo",
      registeredBySession: "daemon@kernel",
      intervalSeconds: 60,
      activeWakeIntervalSeconds: null,
      scanIntervalSeconds: null,
      specYaml: "policy: seat-pool\ntarget:\n  session: dev-impl@demo\n",
    };
    const names = ["dev-impl@demo", "old-impl@demo"];
    const elsewhere = repo.register({ ...pool, targetSession: "old-impl@demo", registeredBySession: "operator@demo" });
    repo.stop(elsewhere.jobId);
    const own = repo.register(pool);
    const warnings: string[] = [];

    // the default: only the target's own name, as before
    expect(repo.ensureAutoRegistrationResolvingDuplicates(pool, (m) => warnings.push(m)).jobId).toBe(own.jobId);
    expect(warnings).toEqual([]);
    expect(nonterminal()).toHaveLength(2);

    const kept = repo.ensureAutoRegistrationAtStartup(pool, (m) => warnings.push(m), names);
    expect(kept).toMatchObject({ jobId: elsewhere.jobId, state: "stopped", targetSession: "dev-impl@demo" });
    expect(repo.getById(own.jobId)).toMatchObject({ state: "terminal", terminalReason: expect.stringContaining(`duplicate of ${elsewhere.jobId}`) });
    expect(nonterminal().map((row) => row.jobId)).toEqual([elsewhere.jobId]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`kept ${elsewhere.jobId} (stopped)`);
    expect(warnings[0]).toContain(`retired ${own.jobId} (active)`);
  });

  it("startup with one row does not warn", () => {
    const first = repo.register(job("daemon@kernel"));
    const warnings: string[] = [];
    expect(repo.ensureAutoRegistrationResolvingDuplicates(job("daemon@kernel"), (m) => warnings.push(m)).jobId).toBe(first.jobId);
    expect(warnings).toEqual([]);
  });
});

// The maintainer, on the #4420 follow-up: a canonical comparison, so key order alone doesn't make otherwise equal
// schedules differ; it reads the stored YAML and writes nothing back.
describe("sameSpecApartFromRecipient", () => {
  const spec = "target:\n  session: a@rig\nmessage: check CI\ncontext:\n  steps: !!set { build, test }\n  tries: 3\n";
  // Five sets, each holding the next one and the one after it.
  const setRing = "&a0 !!set { &a1 !!set { &a2 !!set { &a3 !!set { &a4 !!set { *a0, *a1 }, *a0 }, *a4 }, *a3 }, *a2, mark }";
  it.each([
    { name: "the same spec", other: spec, same: true },
    { name: "only the recipient changed", other: spec.replace("a@rig", "b@rig"), same: true },
    { name: "a target name in place of a target mapping", other: spec.replace("target:\n  session: a@rig\n", "target: b@rig\n"), same: true },
    { name: "the same keys in another order", other: "context:\n  tries: 3\n  steps: !!set { build, test }\nmessage: check CI\ntarget:\n  session: b@rig\n", same: true },
    { name: "another message", other: spec.replace("check CI", "check the release"), same: false },
    { name: "a set with other members", other: spec.replace("{ build, test }", "{ build, lint }"), same: false },
    { name: "a set with the same members in another order", other: spec.replace("{ build, test }", "{ test, build }"), same: true },
    { name: "a set whose members match the other's only one way", first: spec.replace("{ build, test }", "{ [build], [build] }"),
      other: spec.replace("{ build, test }", "{ [lint], [build] }"), same: false },
    { name: "a set that holds one value twice", first: spec.replace("{ build, test }", "{ [build], [build] }"),
      other: spec.replace("{ build, test }", "{ [build] }"), same: true },
    // `&s [*s, 1]` matches no member of the first set; a failed try against `&p [*p]` must leave nothing that a later
    // try against `[*p, 1]` reads as equal.
    { name: "a recursive set member that matches none of the other's", first: spec.replace("{ build, test }", "{ &p [*p], [*p, 1] }"),
      other: spec.replace("{ build, test }", "{ &r [*r], &s [*s, 1], [*r, 1] }"), same: false },
    // `*x` and `*y` read as equal only while `m1` against `o1` is taken as equal; that try fails on `b`, so what it took
    // as equal inside must not count when `*y` is matched later (`*y` matches nothing; `*x` matches `*x2`).
    { name: "a set member that equals another only through a failed try", first: spec.replace("{ build, test }",
      "{ &m1 { a: &x { back: *m1 }, b: 1 }, *x, &n1 { a: { back: *n1 }, b: 2 } }"), other: spec.replace("{ build, test }",
      "{ &m2 { a: &x2 { back: *m2 }, b: 1 }, *x2, &o1 { a: &y { back: *o1 }, b: 2 }, *y }"), same: false },
    { name: "a number written as a string", other: spec.replace("tries: 3", "tries: \"3\""), same: false },
    { name: "another target fact beside the session", other: spec.replace("  session: a@rig\n", "  session: a@rig\n  pane: \"%2\"\n"), same: false },
    { name: "the same recursive alias written in another shape", first: `${spec}loop: &a { next: *a }\n`,
      other: `${spec.replace("a@rig", "b@rig")}loop: &a { next: &b { next: *a } }\n`, same: true },
    { name: "a ring of sets that hold each other", first: `${spec}ring: ${setRing}\n`,
      other: `${spec.replace("a@rig", "b@rig")}ring: ${setRing}\n`, same: true },
  ])("compares two specs apart from the recipient: $name", ({ first = spec, other, same }) => {
    expect(sameSpecApartFromRecipient(first, other)).toBe(same);
    expect(sameSpecApartFromRecipient(other, first)).toBe(same);
  });
});
