import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ClaudeCompactionEnforcer,
  COMPACTION_RECORD_FILE,
  formatPendingDuration,
  type CompactSignal,
  type EnforcerInput,
  type RestoreDeliveryFailure,
} from "../src/domain/claude-compaction-enforcer.js";
import { reportRestoreDeliveryFailure } from "../src/domain/compaction-restore-notice.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { HumanFragment } from "../src/domain/gateway/human-registry.js";
import * as queueOwner from "../src/domain/queue-owner.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { DeliveryGuardError } from "../src/domain/seat-delivery-guard.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import type { SessionTransport, SendResult } from "../src/domain/session-transport.js";
import type { ClaudeCompactionPolicy, SettingsStore } from "../src/domain/user-settings/settings-store.js";
import * as humanSelection from "../src/domain/workflow-human-destination.js";
import { compactionRoutes } from "../src/routes/compaction.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SEAT = "writer@busy-restore";
const OWNER = "owner@busy-restore";
const SESSION_ID = "conv-5231-main";

describe("pending restore step over threshold (#5231)", () => {
  let home: string;
  let clock: number;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "openrig-5231-"));
    clock = Date.parse("2026-12-23T19:35:00.000Z");
    vi.spyOn(queueOwner, "readReceivingAgentSetting").mockReturnValue({ session: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  function makeHarness(opts?: {
    thresholdPercent?: number;
    useCompactSignal?: boolean;
    onRestoreDeliveryFailure?: (failure: RestoreDeliveryFailure) => Promise<void>;
    onRestoreDeliveryComplete?: (receipt: RestoreDeliveryFailure) => Promise<void>;
    typingPaused?: () => boolean;
  }) {
    const policy: ClaudeCompactionPolicy = {
      enabled: true,
      thresholdPercent: opts?.thresholdPercent ?? 40,
      preCompactInstruction: "",
      compactInstruction: "",
      messageInline: "",
      messageFilePath: "",
      postRestoreAuditInstruction: "",
    };
    const settings = { resolveClaudeCompactionPolicy: () => policy } as unknown as SettingsStore;
    const sent: string[] = [];
    let busy = false;
    let sendOverride: ((text: string, sendOpts?: { beforeWrite?: () => void }) => Promise<SendResult>) | null = null;
    const signals: CompactSignal[] = [];
    const deliveryGuard = opts?.typingPaused
      ? {
          target: () => ({ nodeId: "node-1", occupant: "gen-1", pane: "%1" }),
          maybeTarget: () => ({ nodeId: "node-1", occupant: "gen-1", pane: "%1" }),
          queueOnly: () => false,
          configuration: () => ({ desired: { mode: "off" }, effective: { mode: "off" } }),
          custody: async <T>(_ids: string[], fn: () => Promise<T>) => fn(),
          lifecycle: async <T>(_ids: string[], fn: () => Promise<T>) => {
            if (opts.typingPaused!()) throw new DeliveryGuardError("typing_guard_enabled", "Typing paused");
            return fn();
          },
        }
      : undefined;
    const transport = {
      ...(deliveryGuard ? { deliveryGuard } : {}),
      capture: vi.fn(async () => ({ ok: true, inputBox: { status: "empty" } })),
      send: vi.fn(async (_session: string, text: string, sendOpts?: { beforeWrite?: () => void }): Promise<SendResult> => {
        if (sendOverride) return sendOverride(text, sendOpts);
        const isPrep = text.includes("Write this attempt's complete restore map to");
        const isCompact = text.startsWith("/compact");
        if (!isPrep && !isCompact && busy) {
          return {
            ok: false,
            sessionName: SEAT,
            sent: false,
            reason: "wait_for_idle_timeout",
            activity: { state: "running", reason: "pane_active", evidenceSource: "pane_heuristic", sampledAt: new Date(clock).toISOString() },
          };
        }
        sendOpts?.beforeWrite?.();
        sent.push(text);
        const marker = text.match(/<!-- openrig-compaction-complete .*? -->/)?.[0];
        const target = text.match(/Write this attempt's complete restore map to ("(?:[^"\\]|\\.)*")/);
        if (marker && target) {
          const file = JSON.parse(target[1]!) as string;
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, `# Restore map\n${marker}\n`);
        }
        return { ok: true, sessionName: SEAT, sent: true };
      }),
    } as unknown as SessionTransport;

    const makeEnforcer = (daemonInstance: string) => new ClaudeCompactionEnforcer(settings, transport, {
      openrigHome: home,
      daemonInstance,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      resolveOccupantGeneration: () => "gen-1",
      ...(opts?.useCompactSignal ? {
        compactSignalSince: (_session, sinceMs, gen) => signals.find((s) => s.generation === gen && s.observedAt >= sinceMs) ?? null,
      } : {}),
      onRestoreDeliveryFailure: opts?.onRestoreDeliveryFailure,
      onRestoreDeliveryComplete: opts?.onRestoreDeliveryComplete,
    });

    const sample = (usedPercentage: number, overrides?: Partial<EnforcerInput>): EnforcerInput => ({
      sessionName: SEAT,
      runtime: "claude-code",
      usedPercentage,
      sampledAt: new Date(clock).toISOString(),
      sessionId: SESSION_ID,
      ...overrides,
    });

    return {
      policy,
      settings,
      sent,
      signals,
      transport,
      makeEnforcer,
      sample,
      setBusy: (value: boolean) => { busy = value; },
      setSendOverride: (fn: ((text: string, sendOpts?: { beforeWrite?: () => void }) => Promise<SendResult>) | null) => { sendOverride = fn; },
    };
  }

  async function flushNotices() {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  }

  it("formats pending durations accurately across seconds, minutes and hours", () => {
    expect(formatPendingDuration(-500)).toBe("0 seconds");
    expect(formatPendingDuration(Number.NaN)).toBe("0 seconds");
    expect(formatPendingDuration(0)).toBe("0 seconds");
    expect(formatPendingDuration(1_000)).toBe("1 second");
    expect(formatPendingDuration(59_999)).toBe("59 seconds");
    expect(formatPendingDuration(60_000)).toBe("1 minute");
    expect(formatPendingDuration(49 * 60_000)).toBe("49 minutes");
    expect(formatPendingDuration(60 * 60_000)).toBe("1 hour");
    expect(formatPendingDuration((2 * 60 + 33) * 60_000)).toBe("2 hours 33 minutes");
  });

  it("exposes pending elapsed time in --state and reports once through the existing restore-delivery notice without dropping the restore", async () => {
    const db = createAllMigrationsTestDb();
    try {
      const rigs = new RigRepository(db);
      const sessions = new SessionRegistry(db);
      const rig = rigs.createRig("busy-restore");
      const ownerNode = rigs.addNode(rig.id, "owner", { runtime: "claude-code" });
      const seatNode = rigs.addNode(rig.id, "writer", { runtime: "claude-code" });
      sessions.registerSession(ownerNode.id, OWNER);
      sessions.updateBinding(ownerNode.id, { tmuxSession: OWNER });
      sessions.registerSession(seatNode.id, SEAT);
      rigs.addEdge(rig.id, ownerNode.id, seatNode.id, "delegates_to");

      const wakeSend = vi.fn(async () => ({ ok: true, verified: true }));
      const queue = new QueueRepository(db, new EventBus(db), {
        validateRig: () => true,
        loadHumanRegistry: () => ({ ok: true, entities: [] }),
        transport: { send: wakeSend },
      });

      const reported: RestoreDeliveryFailure[] = [];
      const h = makeHarness({
        thresholdPercent: 40,
        useCompactSignal: true,
        onRestoreDeliveryFailure: async (failure) => {
          reported.push(failure);
          await reportRestoreDeliveryFailure(db, queue, failure);
        },
        onRestoreDeliveryComplete: async (receipt) => {
          await reportRestoreDeliveryFailure(db, queue, receipt, { completed: true });
        },
      });
      const enforcer = h.makeEnforcer("daemon-1");

      // Trigger automatic preparation and submit /compact at 19:36.
      await enforcer.maybeAutoCompact(h.sample(42));
      clock += 60_000;
      const preCompactSampleAt = new Date(clock).toISOString();
      await enforcer.maybeAutoCompact(h.sample(42, { sampledAt: preCompactSampleAt }));
      expect(h.sent.filter((t) => t.startsWith("/compact"))).toHaveLength(1);
      const attemptId = enforcer.getPreparationState(SEAT)!.attemptId;

      // While awaiting the seat's compaction signal, a fresh high sample must not report or stamp pendingSince yet.
      clock += 30_000;
      h.setBusy(true);
      expect(await enforcer.maybeAutoCompact(h.sample(45))).toEqual({ triggered: false, reason: "awaiting_compact_signal" });
      await flushNotices();
      expect(reported).toHaveLength(0);
      expect(enforcer.getOwedRestore(SEAT)?.pendingSince).toBeUndefined();
      expect(enforcer.getOwedRestore(SEAT)?.pendingMs).toBeUndefined();

      // Compaction confirmed at 19:37; turn_boundary becomes pending while the seat stays busy.
      clock += 30_000;
      const pendingStart = clock;
      h.signals.push({ observedAt: clock, generation: "gen-1" });
      await enforcer.maybeAutoCompact(h.sample(42, { sampledAt: preCompactSampleAt }));
      await flushNotices();
      // The pre-compact reading predates compaction confirmation, so it does not trigger the notice.
      expect(reported).toHaveLength(0);

      // Seat works busy for 55 minutes with usage still below threshold (39%).
      clock += 55 * 60_000;
      await enforcer.maybeAutoCompact(h.sample(39));
      await flushNotices();
      expect(reported).toHaveLength(0);

      // Verify GET /api/compaction/state exposes pendingSince (fixed at 19:37) and pendingMs (55 min),
      // distinct from lastDelivery.at (which is the latest busy poll).
      const app = new Hono();
      app.use("*", async (c, next) => {
        c.set("compactionEnforcer" as never, enforcer);
        c.set("db" as never, db);
        await next();
      });
      app.route("/api/compaction", compactionRoutes());
      const stateRes = await app.request(`/api/compaction/state?session=${encodeURIComponent(SEAT)}`);
      const stateBody = await stateRes.json();
      expect(stateBody.owedRestore).toMatchObject({
        stage: "turn_boundary",
        held: false,
        pendingSince: new Date(pendingStart).toISOString(),
        pendingMs: 55 * 60_000,
        lastDelivery: { stage: "turn_boundary", reason: "wait_for_idle_timeout", failures: 0, at: new Date(clock).toISOString() },
      });
      expect(stateBody.owedRestore.detail).toContain("Pending for 55 minutes");
      expect(stateBody.owedRestore.detail).toContain(new Date(pendingStart).toISOString());

      // 8 minutes later (63 minutes pending = 1 hour 3 minutes), fresh reading from the same conversation hits 43% >= 40%.
      clock += 8 * 60_000;
      const crossSampledAt = new Date(clock).toISOString();
      await enforcer.maybeAutoCompact(h.sample(43, { sampledAt: crossSampledAt }));
      await flushNotices();

      expect(reported).toHaveLength(1);
      expect(reported[0]!.pendingOverThreshold).toEqual({
        stage: "turn_boundary",
        pendingSince: new Date(pendingStart).toISOString(),
        pendingMs: 63 * 60_000,
        usedPercentage: 43,
        thresholdPercent: 40,
        sampledAt: crossSampledAt,
      });
      const qitemId = `qitem-compaction-restore-${attemptId}`;
      const row = queue.getById(qitemId)!;
      expect(row).toBeDefined();
      expect(row.destinationSession).toBe(OWNER);
      expect(row.state).toBe("pending");
      expect(row.tags).toEqual(expect.arrayContaining(["compaction", "restore-delivery", `attempt:${attemptId}`]));
      expect(row.summary).toContain(SEAT);
      expect(row.summary).toContain("turn_boundary");
      expect(row.summary).toContain("1 hour 3 minutes");
      expect(row.summary).toContain("43%");
      expect(row.summary).toContain("40%");
      expect(row.body).toContain(new Date(pendingStart).toISOString());
      expect(row.body).toContain(crossSampledAt);
      expect(row.body).toContain("No new automatic compaction starts while this restore step is pending");
      expect(wakeSend).toHaveBeenCalledTimes(1);

      // The unfinished restore is kept and no second /compact is issued.
      expect(enforcer.hasPendingPostCompactStage(SEAT)).toBe(true);
      expect(h.sent.filter((t) => t.startsWith("/compact"))).toHaveLength(1);

      // Usage keeps climbing (58%, 82%) and even across a daemon restart, it is NOT reported again,
      // and pendingSince stays fixed at 19:37.
      clock += 50 * 60_000;
      await enforcer.maybeAutoCompact(h.sample(58));
      await flushNotices();
      expect(reported).toHaveLength(1);

      const restarted = h.makeEnforcer("daemon-2");
      clock += 40 * 60_000; // total 2 hours 33 minutes pending
      await restarted.maybeAutoCompact(h.sample(82));
      await flushNotices();
      expect(reported).toHaveLength(1);
      expect(wakeSend).toHaveBeenCalledTimes(1);
      expect(restarted.getOwedRestore(SEAT)).toMatchObject({
        stage: "turn_boundary",
        pendingSince: new Date(pendingStart).toISOString(),
        pendingMs: 153 * 60_000,
      });
      expect(restarted.getOwedRestore(SEAT)?.detail).toContain("Pending for 2 hours 33 minutes");

      // Even if a restart lost thresholdNoticeReportedAt on disk, SQLite idempotency prevents a duplicate threshold transition.
      const prep = enforcer.getPreparationState(SEAT)!;
      const recordPath = join(dirname(prep.mapPath), COMPACTION_RECORD_FILE);
      const raw = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>;
      delete raw["thresholdNoticeReportedAt"];
      writeFileSync(recordPath, `${JSON.stringify(raw)}\n`);
      const transitionsBefore = queue.listTransitions(qitemId).length;
      const restartedAgain = h.makeEnforcer("daemon-3");
      clock += 5 * 60_000;
      await restartedAgain.maybeAutoCompact(h.sample(88));
      await flushNotices();
      expect(queue.listTransitions(qitemId)).toHaveLength(transitionsBefore);
      expect(wakeSend).toHaveBeenCalledTimes(1);

      // Once the seat finally goes idle, all three steps deliver and the notice closes automatically.
      h.setBusy(false);
      clock += 60_000;
      await restartedAgain.maybeAutoCompact(h.sample(88));
      // Advancing to restore_prompt resets pendingSince to now.
      expect(restartedAgain.getOwedRestore(SEAT)).toMatchObject({
        stage: "restore_prompt",
        pendingSince: new Date(clock).toISOString(),
        pendingMs: 0,
      });
      clock += 60_000;
      await restartedAgain.maybeAutoCompact(h.sample(88));
      expect(restartedAgain.getOwedRestore(SEAT)).toMatchObject({
        stage: "compliance_prompt",
        pendingSince: new Date(clock).toISOString(),
        pendingMs: 0,
      });
      clock += 60_000;
      await restartedAgain.maybeAutoCompact(h.sample(88));
      await flushNotices();
      expect(restartedAgain.getOwedRestore(SEAT)).toBeNull();
      expect(queue.getById(qitemId)).toMatchObject({ state: "done", closureReason: "no-follow-on" });
    } finally {
      db.close();
    }
  });

  it("ignores stale/unsampled polls, unknown conversations, different conversations, and stale observations", async () => {
    const reported: RestoreDeliveryFailure[] = [];
    const h = makeHarness({
      thresholdPercent: 40,
      onRestoreDeliveryFailure: async (failure) => { reported.push(failure); },
    });
    const enforcer = h.makeEnforcer("daemon-1");

    await enforcer.maybeAutoCompact(h.sample(50));
    await enforcer.maybeAutoCompact(h.sample(50));
    h.setBusy(true);

    // 1. Stale/unsampled poll (no usage reading).
    clock += 10 * 60_000;
    await enforcer.drainPendingPostCompactStage({ sessionName: SEAT, runtime: "claude-code", sessionId: SESSION_ID });
    await flushNotices();
    expect(reported).toHaveLength(0);

    // 2. Missing sessionId (cannot prove same conversation).
    clock += 10 * 60_000;
    await enforcer.maybeAutoCompact(h.sample(60, { sessionId: null }));
    await flushNotices();
    expect(reported).toHaveLength(0);

    // 3. Missing sampledAt (cannot prove reading postdates compaction).
    clock += 10 * 60_000;
    await enforcer.maybeAutoCompact(h.sample(60, { sampledAt: null }));
    await flushNotices();
    expect(reported).toHaveLength(0);

    // 4. Observation becomes stale during busy wait (e.g., /clear or /resume mid-poll): suppress notice.
    clock += 10 * 60_000;
    let current = true;
    h.setSendOverride(async () => {
      current = false;
      return { ok: false, sessionName: SEAT, sent: false, reason: "wait_for_idle_timeout",
        activity: { state: "running", reason: "pane_active", evidenceSource: "pane_heuristic", sampledAt: new Date(clock).toISOString() } };
    });
    await enforcer.maybeAutoCompact(h.sample(65, { isObservationCurrent: () => current }));
    await flushNotices();
    expect(reported).toHaveLength(0);
    h.setSendOverride(null);

    // 5. Different conversation retires the owed restore instead of firing a threshold notice.
    clock += 10 * 60_000;
    expect(await enforcer.maybeAutoCompact(h.sample(70, { sessionId: "conv-other" }))).toEqual({ triggered: false, reason: "preparation_stopped" });
    await flushNotices();
    expect(reported).toHaveLength(0);
    expect(enforcer.hasPendingPostCompactStage(SEAT)).toBe(false);
  });

  it("reconciles an already-confirmed compaction under custody while typing is paused", async () => {
    let paused = false;
    const reported: RestoreDeliveryFailure[] = [];
    const h = makeHarness({
      thresholdPercent: 40,
      useCompactSignal: true,
      typingPaused: () => paused,
      onRestoreDeliveryFailure: async (failure) => { reported.push(failure); },
    });
    const enforcer = h.makeEnforcer("daemon-1");

    await enforcer.maybeAutoCompact(h.sample(45));
    clock += 60_000;
    await enforcer.maybeAutoCompact(h.sample(45));
    expect(enforcer.getOwedRestore(SEAT)?.pendingSince).toBeUndefined();

    // Compaction confirms, then typing is paused before the next poll.
    clock += 30_000;
    h.signals.push({ observedAt: clock, generation: "gen-1" });
    paused = true;

    clock += 5 * 60_000;
    const releasedAt = clock;
    expect(await enforcer.maybeAutoCompact(h.sample(50))).toEqual({ triggered: false, reason: "typing_guard_enabled" });
    await flushNotices();

    expect(enforcer.getOwedRestore(SEAT)).toMatchObject({
      stage: "turn_boundary",
      pendingSince: new Date(releasedAt).toISOString(),
      pendingMs: 0,
    });
    expect(reported).toHaveLength(1);
    expect(reported[0]!.pendingOverThreshold).toMatchObject({
      stage: "turn_boundary",
      usedPercentage: 50,
      thresholdPercent: 40,
    });
  });

  it("does not consume the one-shot threshold notice while compaction is disabled under a typing hold", async () => {
    let paused = false;
    const reported: RestoreDeliveryFailure[] = [];
    const h = makeHarness({
      thresholdPercent: 40,
      typingPaused: () => paused,
      onRestoreDeliveryFailure: async (failure) => { reported.push(failure); },
    });
    const enforcer = h.makeEnforcer("daemon-1");

    await enforcer.maybeAutoCompact(h.sample(45));
    await enforcer.maybeAutoCompact(h.sample(45));

    // Disable automatic compaction and pause typing: high reading must not consume the one-shot threshold notice.
    h.policy.enabled = false;
    paused = true;
    clock += 5 * 60_000;
    expect(await enforcer.maybeAutoCompact(h.sample(55))).toEqual({ triggered: false, reason: "typing_guard_enabled" });
    await flushNotices();
    expect(reported).toHaveLength(0);

    // Re-enabling compaction allows a fresh reading to report once.
    h.policy.enabled = true;
    paused = false;
    h.setBusy(true);
    clock += 5 * 60_000;
    await enforcer.maybeAutoCompact(h.sample(60));
    await flushNotices();
    expect(reported).toHaveLength(1);
    expect(reported[0]!.pendingOverThreshold).toMatchObject({
      stage: "turn_boundary",
      usedPercentage: 60,
      thresholdPercent: 40,
    });
  });

  it("rejects samples taken between paste and an uncertain /compact settling", async () => {
    const reported: RestoreDeliveryFailure[] = [];
    const h = makeHarness({
      thresholdPercent: 40,
      onRestoreDeliveryFailure: async (failure) => { reported.push(failure); },
    });
    const enforcer = h.makeEnforcer("daemon-1");

    await enforcer.maybeAutoCompact(h.sample(50));
    let midWriteSampleAt = "";
    h.setSendOverride(async (text, sendOpts) => {
      if (text.startsWith("/compact")) {
        sendOpts?.beforeWrite?.();
        clock += 5_000;
        midWriteSampleAt = new Date(clock).toISOString();
        clock += 5_000;
        return { ok: false, sessionName: SEAT, sent: true, inputPhase: "written", reason: "submit_failed" };
      }
      return { ok: false, sessionName: SEAT, sent: false, reason: "wait_for_idle_timeout",
        activity: { state: "running", reason: "pane_active", evidenceSource: "pane_heuristic", sampledAt: new Date(clock).toISOString() } };
    });
    await enforcer.maybeAutoCompact(h.sample(50));
    expect(enforcer.hasPendingPostCompactStage(SEAT)).toBe(true);

    // Sample taken between paste and the uncertain send settling must NOT trigger the threshold notice.
    clock += 10_000;
    await enforcer.maybeAutoCompact(h.sample(55, { sampledAt: midWriteSampleAt }));
    await flushNotices();
    expect(reported).toHaveLength(0);

    // A reading taken after the restore became owed does trigger once.
    clock += 10_000;
    await enforcer.maybeAutoCompact(h.sample(55));
    await flushNotices();
    expect(reported).toHaveLength(1);
  });

  it("labels a first unreadable-pane threshold notice as pending rather than undeliverable", async () => {
    const db = createAllMigrationsTestDb();
    try {
      const rigs = new RigRepository(db);
      const sessions = new SessionRegistry(db);
      const rig = rigs.createRig("unreadable");
      const ownerNode = rigs.addNode(rig.id, "owner", { runtime: "claude-code" });
      const seatNode = rigs.addNode(rig.id, "writer", { runtime: "claude-code" });
      sessions.registerSession(ownerNode.id, OWNER);
      sessions.updateBinding(ownerNode.id, { tmuxSession: OWNER });
      sessions.registerSession(seatNode.id, SEAT);
      rigs.addEdge(rig.id, ownerNode.id, seatNode.id, "delegates_to");
      const queue = new QueueRepository(db, new EventBus(db), {
        validateRig: () => true,
        loadHumanRegistry: () => ({ ok: true, entities: [] }),
      });

      const h = makeHarness({
        thresholdPercent: 40,
        onRestoreDeliveryFailure: async (failure) => reportRestoreDeliveryFailure(db, queue, failure),
      });
      const enforcer = h.makeEnforcer("daemon-1");
      await enforcer.maybeAutoCompact(h.sample(50));
      await enforcer.maybeAutoCompact(h.sample(50));
      const attemptId = enforcer.getPreparationState(SEAT)!.attemptId;

      h.setSendOverride(async () => ({
        ok: false,
        sessionName: SEAT,
        sent: false,
        reason: "target_activity_unknown",
        activity: { state: "unknown", reason: "no_activity_signal", evidenceSource: "pane_heuristic", sampledAt: new Date(clock).toISOString() },
      }));
      clock += 15 * 60_000;
      await enforcer.maybeAutoCompact(h.sample(55));
      await flushNotices();

      const row = queue.getById(`qitem-compaction-restore-${attemptId}`)!;
      expect(row).toBeDefined();
      expect(row.summary).toContain("turn_boundary pending for 15 minutes");
      expect(row.summary).not.toContain("undeliverable");
    } finally {
      db.close();
    }
  });

  it("fires for a later stuck stage (restore_prompt) using that stage's own pending time and stays human-safe", async () => {
    const db = createAllMigrationsTestDb();
    const human = {
      entityId: "human-owner",
      class: "human",
      displayName: "Owner",
      address: "owner@external",
      connectorBindings: [],
      prefs: {},
      subscriptions: [],
    } as unknown as HumanFragment;
    const selected = vi.spyOn(humanSelection, "workflowHumanDestination").mockReturnValue(human.address);
    try {
      const queue = new QueueRepository(db, new EventBus(db), {
        validateRig: () => true,
        loadHumanRegistry: () => ({ ok: true, entities: [human] }),
      });
      const h = makeHarness({
        thresholdPercent: 40,
        onRestoreDeliveryFailure: async (failure) => reportRestoreDeliveryFailure(db, queue, failure),
      });
      const enforcer = h.makeEnforcer("daemon-1");

      await enforcer.maybeAutoCompact(h.sample(50));
      await enforcer.maybeAutoCompact(h.sample(50));
      const attemptId = enforcer.getPreparationState(SEAT)!.attemptId;

      // Deliver turn_boundary cleanly after 10 minutes; restore_prompt starts pending now.
      clock += 10 * 60_000;
      await enforcer.maybeAutoCompact(h.sample(20));
      const restoreStartedAt = clock;
      expect(enforcer.getOwedRestore(SEAT)?.stage).toBe("restore_prompt");

      // Now seat becomes busy for 45 minutes and reaches 44% >= 40%.
      h.setBusy(true);
      clock += 45 * 60_000;
      await enforcer.maybeAutoCompact(h.sample(44));
      await flushNotices();

      const row = queue.getById(`qitem-compaction-restore-${attemptId}`)!;
      expect(row).toBeDefined();
      expect(row.destinationSession).toBe(human.address);
      expect(row.evidenceRef).toBeNull();
      expect(row.summary).toContain("restore_prompt");
      expect(row.summary).toContain("45 minutes");
      expect(row.summary).toContain("44%");
      expect(row.summary).toContain("40%");
      expect(row.body).toContain(new Date(restoreStartedAt).toISOString());
      expect(row.body).toContain("rig compact 'writer@busy-restore' --state");
      // Human-safe: no local paths or session IDs leak into human notice text.
      for (const text of [row.summary ?? "", row.body ?? ""]) {
        expect(text).not.toContain(home);
        expect(text).not.toContain(SESSION_ID);
      }
    } finally {
      selected.mockRestore();
      db.close();
    }
  });

  it("retries a transiently failed threshold notice even on an unsampled poll and preserves legacy record pendingSince across restart", async () => {
    let failFirst = true;
    const reported: RestoreDeliveryFailure[] = [];
    const h = makeHarness({
      thresholdPercent: 40,
      onRestoreDeliveryFailure: async (failure) => {
        if (failFirst) {
          failFirst = false;
          throw new RangeError("transient queue error");
        }
        reported.push(failure);
      },
    });
    const first = h.makeEnforcer("daemon-1");
    await first.maybeAutoCompact(h.sample(50));
    await first.maybeAutoCompact(h.sample(50));
    const prep = first.getPreparationState(SEAT)!;
    const recordPath = join(dirname(prep.mapPath), COMPACTION_RECORD_FILE);

    // Simulate a pre-upgrade record on disk lacking stagePendingSince and restoreOwedSince.
    const raw = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>;
    const legacyPendingSince = clock;
    delete raw["stagePendingSince"];
    delete raw["restoreOwedSince"];
    writeFileSync(recordPath, `${JSON.stringify(raw)}\n`);

    const restarted = h.makeEnforcer("daemon-2");
    h.setBusy(true);
    clock += 20 * 60_000;
    await restarted.maybeAutoCompact(h.sample(45));
    await flushNotices();
    expect(reported).toHaveLength(0);
    expect(restarted.getOwedRestore(SEAT)?.lastDelivery?.noticeErrorClass).toBe("RangeError");
    // Legacy record kept its original pendingSince even after the busy retry updated updatedAt.
    expect(restarted.getOwedRestore(SEAT)?.pendingSince).toBe(new Date(legacyPendingSince).toISOString());
    expect(restarted.getOwedRestore(SEAT)?.pendingMs).toBe(20 * 60_000);

    // Next poll is unsampled (e.g. statusline sample went stale), yet still retries the captured threshold notice.
    clock += 5 * 60_000;
    await restarted.drainPendingPostCompactStage({ sessionName: SEAT, runtime: "claude-code", sessionId: SESSION_ID });
    await flushNotices();
    expect(reported).toHaveLength(1);
    expect(reported[0]!.pendingOverThreshold).toMatchObject({
      stage: "turn_boundary",
      pendingSince: new Date(legacyPendingSince).toISOString(),
      pendingMs: 25 * 60_000,
      usedPercentage: 45,
      thresholdPercent: 40,
    });

    // Subsequent poll does not fire again.
    clock += 5 * 60_000;
    await restarted.maybeAutoCompact(h.sample(55));
    await flushNotices();
    expect(reported).toHaveLength(1);
  });

  it("opens the threshold notice when a restore send is retained by a draft hold (ok: true, outcome: retained)", async () => {
    const db = createAllMigrationsTestDb();
    try {
      const rigs = new RigRepository(db);
      const sessions = new SessionRegistry(db);
      const rig = rigs.createRig("retained-draft");
      const ownerNode = rigs.addNode(rig.id, "owner", { runtime: "claude-code" });
      const seatNode = rigs.addNode(rig.id, "writer", { runtime: "claude-code" });
      sessions.registerSession(ownerNode.id, OWNER);
      sessions.updateBinding(ownerNode.id, { tmuxSession: OWNER });
      sessions.registerSession(seatNode.id, SEAT);
      rigs.addEdge(rig.id, ownerNode.id, seatNode.id, "delegates_to");
      const queue = new QueueRepository(db, new EventBus(db), {
        validateRig: () => true,
        loadHumanRegistry: () => ({ ok: true, entities: [] }),
      });

      const h = makeHarness({
        thresholdPercent: 40,
        onRestoreDeliveryFailure: async (failure) => reportRestoreDeliveryFailure(db, queue, failure),
      });
      const enforcer = h.makeEnforcer("daemon-1");
      await enforcer.maybeAutoCompact(h.sample(50));
      await enforcer.maybeAutoCompact(h.sample(50));
      const attemptId = enforcer.getPreparationState(SEAT)!.attemptId;

      h.setSendOverride(async () => ({
        ok: true,
        sessionName: SEAT,
        sent: false,
        outcome: "retained",
        reason: "draft_input_busy",
      }));
      clock += 12 * 60_000;
      await enforcer.maybeAutoCompact(h.sample(55));
      await flushNotices();

      const row = queue.getById(`qitem-compaction-restore-${attemptId}`)!;
      expect(row).toBeDefined();
      expect(row.state).toBe("pending");
      expect(row.summary).toContain("turn_boundary pending for 12 minutes");
      expect(row.summary).toContain("55%");
    } finally {
      db.close();
    }
  });

  it("does not record an uncertain /compact failure as a failed restore delivery or admit a pre-restart in-flight sample", async () => {
    const reported: RestoreDeliveryFailure[] = [];
    const h = makeHarness({
      thresholdPercent: 40,
      onRestoreDeliveryFailure: async (failure) => { reported.push(failure); },
    });
    const first = h.makeEnforcer("daemon-1");
    await first.maybeAutoCompact(h.sample(50));
    h.setSendOverride(async (text, sendOpts) => {
      if (text.startsWith("/compact")) {
        sendOpts?.beforeWrite?.();
        return { ok: false, sessionName: SEAT, sent: true, inputPhase: "written", reason: "submit_failed" };
      }
      return { ok: false, sessionName: SEAT, sent: false, reason: "wait_for_idle_timeout",
        activity: { state: "running", reason: "pane_active", evidenceSource: "pane_heuristic", sampledAt: new Date(clock).toISOString() } };
    });
    await first.maybeAutoCompact(h.sample(50));
    await flushNotices();

    // No restore send was attempted yet, so lastDelivery must remain undefined (not failures: 1).
    expect(first.getOwedRestore(SEAT)?.stage).toBe("turn_boundary");
    expect(first.getOwedRestore(SEAT)?.lastDelivery).toBeUndefined();
    expect(reported).toHaveLength(0);

    // Simulate a daemon crash right after beforeWrite wrote phase: "preparing", compactSending: true.
    const prep = first.getPreparationState(SEAT)!;
    const recordPath = join(dirname(prep.mapPath), COMPACTION_RECORD_FILE);
    const raw = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>;
    raw["phase"] = "preparing";
    raw["compactSending"] = true;
    delete raw["uncertainCompact"];
    delete raw["stagePendingSince"];
    delete raw["restoreOwedSince"];
    raw["updatedAt"] = clock;
    writeFileSync(recordPath, `${JSON.stringify(raw)}\n`);

    clock += 10_000;
    const preRestartSampleAt = new Date(clock).toISOString();
    clock += 10_000;
    const restarted = h.makeEnforcer("daemon-2");
    await restarted.maybeAutoCompact(h.sample(55, { sampledAt: preRestartSampleAt }));
    await flushNotices();
    expect(reported).toHaveLength(0);

    clock += 10_000;
    await restarted.maybeAutoCompact(h.sample(55));
    await flushNotices();
    expect(reported).toHaveLength(1);
  });

  it("does not resurrect a stale threshold reading if a generic-only escalation callback rejects", async () => {
    let rejectOnce = true;
    const seen: RestoreDeliveryFailure[] = [];
    const reported: RestoreDeliveryFailure[] = [];
    const h = makeHarness({
      thresholdPercent: 40,
      onRestoreDeliveryFailure: async (failure) => {
        seen.push(failure);
        if (rejectOnce) {
          rejectOnce = false;
          throw new RangeError("generic notice failed");
        }
        reported.push(failure);
      },
    });
    const enforcer = h.makeEnforcer("daemon-1");
    await enforcer.maybeAutoCompact(h.sample(50));
    await enforcer.maybeAutoCompact(h.sample(50));

    // Poll 1: ordinary failure below threshold (failures: 1).
    h.setSendOverride(async () => ({ ok: false, sessionName: SEAT, sent: false, reason: "draft_input_busy" }));
    clock += 60_000;
    await enforcer.maybeAutoCompact(h.sample(20));
    await flushNotices();

    // Poll 2: failures reaches 2 (generic escalation) AND reading is >= threshold,
    // but observation becomes stale right at the dispatch-time recheck, so the threshold payload
    // is stripped and the generic-only callback rejects.
    clock += 60_000;
    let sendReturned = false;
    let postSendChecks = 0;
    h.setSendOverride(async () => {
      sendReturned = true;
      return { ok: false, sessionName: SEAT, sent: false, reason: "draft_input_busy" };
    });
    await enforcer.maybeAutoCompact(h.sample(55, {
      isObservationCurrent: () => {
        if (!sendReturned) return true;
        postSendChecks++;
        // First post-send check is pendingThresholdNotice(); second is the microtask dispatch recheck.
        return postSendChecks === 1;
      },
    }));
    await flushNotices();
    expect(postSendChecks).toBe(2);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.pendingOverThreshold).toBeUndefined();

    // Next unsampled poll is merely busy (failures: 0); discarded stale threshold payload must NOT be resurrected.
    h.setSendOverride(null);
    h.setBusy(true);
    clock += 60_000;
    await enforcer.drainPendingPostCompactStage({ sessionName: SEAT, runtime: "claude-code", sessionId: SESSION_ID });
    await flushNotices();
    expect(reported).toHaveLength(0);
  });

  it("drops a failed turn_boundary threshold retry once the stage advances to restore_prompt", async () => {
    let failOnce = true;
    const reported: RestoreDeliveryFailure[] = [];
    const h = makeHarness({
      thresholdPercent: 40,
      onRestoreDeliveryFailure: async (failure) => {
        if (failOnce) {
          failOnce = false;
          throw new RangeError("transient failure");
        }
        reported.push(failure);
      },
    });
    const enforcer = h.makeEnforcer("daemon-1");
    await enforcer.maybeAutoCompact(h.sample(50));
    await enforcer.maybeAutoCompact(h.sample(50));

    // turn_boundary fails busy over threshold; notice callback rejects and caches retry for turn_boundary.
    h.setBusy(true);
    clock += 10 * 60_000;
    const turnBoundarySampleAt = new Date(clock).toISOString();
    await enforcer.maybeAutoCompact(h.sample(55, { sampledAt: turnBoundarySampleAt }));
    await flushNotices();
    expect(reported).toHaveLength(0);

    // Seat briefly goes idle and turn_boundary delivers -> advances to restore_prompt.
    h.setBusy(false);
    clock += 60_000;
    await enforcer.maybeAutoCompact(h.sample(55, { sampledAt: turnBoundarySampleAt }));
    expect(enforcer.getOwedRestore(SEAT)?.stage).toBe("restore_prompt");

    // Seat goes busy again; neither an unsampled poll nor the old pre-restore_prompt sample may consume the one-shot notice.
    h.setBusy(true);
    clock += 15 * 60_000;
    await enforcer.drainPendingPostCompactStage({ sessionName: SEAT, runtime: "claude-code", sessionId: SESSION_ID });
    await enforcer.maybeAutoCompact(h.sample(55, { sampledAt: turnBoundarySampleAt }));
    await flushNotices();
    expect(reported).toHaveLength(0);

    // A genuinely new reading taken while restore_prompt is pending does report once for restore_prompt.
    clock += 5 * 60_000;
    await enforcer.maybeAutoCompact(h.sample(60));
    await flushNotices();
    expect(reported).toHaveLength(1);
    expect(reported[0]!.pendingOverThreshold).toMatchObject({
      stage: "restore_prompt",
      pendingMs: 20 * 60_000,
      usedPercentage: 60,
      thresholdPercent: 40,
    });
  });

  it("discards a failed threshold notice when a newer reading arrives while the callback is in flight", async () => {
    let rejectInFlight!: (error: Error) => void;
    let inFlightStarted!: () => void;
    const started = new Promise<void>(resolve => { inFlightStarted = resolve; });
    const reported: RestoreDeliveryFailure[] = [];
    let attemptCount = 0;
    const h = makeHarness({
      thresholdPercent: 40,
      onRestoreDeliveryFailure: async (failure) => {
        attemptCount++;
        if (attemptCount === 1) {
          inFlightStarted();
          await new Promise<void>((_resolve, reject) => { rejectInFlight = reject; });
        }
        reported.push(failure);
      },
    });
    const enforcer = h.makeEnforcer("daemon-1");
    await enforcer.maybeAutoCompact(h.sample(50));
    await enforcer.maybeAutoCompact(h.sample(50));

    // Busy poll reaches threshold and starts the async notice callback.
    h.setBusy(true);
    clock += 10 * 60_000;
    await enforcer.maybeAutoCompact(h.sample(55));
    await started;

    // A newer same-conversation below-threshold reading arrives before the callback settles.
    clock += 60_000;
    await enforcer.maybeAutoCompact(h.sample(25));

    // Now the earlier in-flight 55% callback rejects.
    rejectInFlight(new RangeError("transient failure"));
    await flushNotices();
    expect(reported).toHaveLength(0);

    // An unsampled follow-up poll must not dispatch the superseded 55% reading.
    clock += 60_000;
    await enforcer.drainPendingPostCompactStage({ sessionName: SEAT, runtime: "claude-code", sessionId: SESSION_ID });
    await flushNotices();
    expect(reported).toHaveLength(0);
    expect(attemptCount).toBe(1);
  });

  it("drops a retained threshold retry when threshold_percent changes before an unsampled poll", async () => {
    let failFirst = true;
    const reported: RestoreDeliveryFailure[] = [];
    const h = makeHarness({
      thresholdPercent: 40,
      onRestoreDeliveryFailure: async (failure) => {
        if (failFirst) {
          failFirst = false;
          throw new RangeError("transient failure");
        }
        reported.push(failure);
      },
    });
    const enforcer = h.makeEnforcer("daemon-1");
    await enforcer.maybeAutoCompact(h.sample(50));
    await enforcer.maybeAutoCompact(h.sample(50));

    // Fail once at 55% against threshold 40% so a retry is retained.
    h.setBusy(true);
    clock += 10 * 60_000;
    await enforcer.maybeAutoCompact(h.sample(55));
    await flushNotices();
    expect(reported).toHaveLength(0);

    // Change the policy threshold before the next unsampled poll.
    h.policy.thresholdPercent = 65;
    clock += 60_000;
    await enforcer.drainPendingPostCompactStage({ sessionName: SEAT, runtime: "claude-code", sessionId: SESSION_ID });
    await flushNotices();
    expect(reported).toHaveLength(0);

    // A fresh sample meeting the new threshold reports using the current threshold.
    clock += 60_000;
    await enforcer.maybeAutoCompact(h.sample(70));
    await flushNotices();
    expect(reported).toHaveLength(1);
    expect(reported[0]!.pendingOverThreshold).toMatchObject({
      stage: "turn_boundary",
      usedPercentage: 70,
      thresholdPercent: 65,
    });
  });

  it("drops a retained retry when threshold_percent lowers so an unsampled poll does not report the stale threshold", async () => {
    let failFirst = true;
    const reported: RestoreDeliveryFailure[] = [];
    const h = makeHarness({
      thresholdPercent: 50,
      onRestoreDeliveryFailure: async (failure) => {
        if (failFirst) {
          failFirst = false;
          throw new RangeError("transient failure");
        }
        reported.push(failure);
      },
    });
    const enforcer = h.makeEnforcer("daemon-1");
    await enforcer.maybeAutoCompact(h.sample(60));
    await enforcer.maybeAutoCompact(h.sample(60));

    h.setBusy(true);
    clock += 10 * 60_000;
    await enforcer.maybeAutoCompact(h.sample(55));
    await flushNotices();
    expect(reported).toHaveLength(0);

    // Lower threshold_percent: the retained retry carries the old 50% threshold and must be dropped.
    h.policy.thresholdPercent = 35;
    clock += 60_000;
    await enforcer.drainPendingPostCompactStage({ sessionName: SEAT, runtime: "claude-code", sessionId: SESSION_ID });
    await flushNotices();
    expect(reported).toHaveLength(0);
  });

  it("discards an in-flight retry when a newer poll enters before rejection even if that poll's restore send throws", async () => {
    let rejectInFlight!: (error: Error) => void;
    let inFlightStarted!: () => void;
    const started = new Promise<void>(resolve => { inFlightStarted = resolve; });
    const reported: RestoreDeliveryFailure[] = [];
    let attemptCount = 0;
    const h = makeHarness({
      thresholdPercent: 40,
      onRestoreDeliveryFailure: async (failure) => {
        attemptCount++;
        if (attemptCount === 1) {
          inFlightStarted();
          await new Promise<void>((_resolve, reject) => { rejectInFlight = reject; });
        }
        reported.push(failure);
      },
    });
    const enforcer = h.makeEnforcer("daemon-1");
    await enforcer.maybeAutoCompact(h.sample(50));
    await enforcer.maybeAutoCompact(h.sample(50));

    h.setBusy(true);
    clock += 10 * 60_000;
    await enforcer.maybeAutoCompact(h.sample(55));
    await started;

    // A newer below-threshold poll enters and pauses in send() while the 55% callback rejects, then throws.
    let failSecondSend!: (err: Error) => void;
    let secondSendEntered!: () => void;
    const secondEntered = new Promise<void>(resolve => { secondSendEntered = resolve; });
    h.setSendOverride(() => {
      secondSendEntered();
      return new Promise((_resolve, reject) => { failSecondSend = reject; });
    });
    clock += 60_000;
    const secondPoll = enforcer.maybeAutoCompact(h.sample(25));
    await secondEntered;
    rejectInFlight(new RangeError("transient failure"));
    await flushNotices();
    failSecondSend(new Error("transport glitch"));
    await expect(secondPoll).rejects.toThrow("transport glitch");

    h.setSendOverride(null);
    clock += 60_000;
    await enforcer.drainPendingPostCompactStage({ sessionName: SEAT, runtime: "claude-code", sessionId: SESSION_ID });
    await flushNotices();
    expect(reported).toHaveLength(0);
    expect(attemptCount).toBe(1);
  });

  it("skips dispatching a selected threshold notice if threshold_percent changes before the microtask runs", async () => {
    const reported: RestoreDeliveryFailure[] = [];
    const h = makeHarness({
      thresholdPercent: 40,
      onRestoreDeliveryFailure: async (failure) => { reported.push(failure); },
    });
    const enforcer = h.makeEnforcer("daemon-1");
    await enforcer.maybeAutoCompact(h.sample(50));
    await enforcer.maybeAutoCompact(h.sample(50));

    let sendReturned = false;
    let postSendPolicyReads = 0;
    const origResolve = h.settings.resolveClaudeCompactionPolicy.bind(h.settings);
    vi.spyOn(h.settings, "resolveClaudeCompactionPolicy").mockImplementation(() => {
      const current = origResolve();
      if (sendReturned) {
        postSendPolicyReads++;
        if (postSendPolicyReads === 2) {
          // Read #1 is drainPendingStage's isCurrent(); read #2 is pendingThresholdNotice() selection.
          // Flip threshold after selection reads 40% so read #3 (the dispatch microtask) observes 65%.
          const snapshot = { ...current };
          h.policy.thresholdPercent = 65;
          return snapshot;
        }
      }
      return current;
    });
    h.setSendOverride(async () => {
      sendReturned = true;
      return {
        ok: false,
        sessionName: SEAT,
        sent: false,
        reason: "wait_for_idle_timeout",
        activity: { state: "running", reason: "pane_active", evidenceSource: "pane_heuristic", sampledAt: new Date(clock).toISOString() },
      };
    });
    clock += 10 * 60_000;
    await enforcer.maybeAutoCompact(h.sample(55));
    await flushNotices();
    expect(postSendPolicyReads).toBe(3);
    expect(reported).toHaveLength(0);
  });

  it("drops a retained automatic threshold retry if compaction is disabled and later re-enabled", async () => {
    let failFirst = true;
    const reported: RestoreDeliveryFailure[] = [];
    const h = makeHarness({
      thresholdPercent: 40,
      onRestoreDeliveryFailure: async (failure) => {
        if (failFirst) {
          failFirst = false;
          throw new RangeError("transient failure");
        }
        reported.push(failure);
      },
    });
    const enforcer = h.makeEnforcer("daemon-1");
    await enforcer.maybeAutoCompact(h.sample(50));
    await enforcer.maybeAutoCompact(h.sample(50));

    h.setBusy(true);
    clock += 10 * 60_000;
    await enforcer.maybeAutoCompact(h.sample(55));
    await flushNotices();
    expect(reported).toHaveLength(0);

    // Disable automatic compaction during a poll, then re-enable before an unsampled busy poll.
    h.policy.enabled = false;
    clock += 60_000;
    await enforcer.maybeAutoCompact(h.sample(55, { sampledAt: new Date(clock - 60_000).toISOString() }));
    h.policy.enabled = true;
    clock += 60_000;
    await enforcer.drainPendingPostCompactStage({ sessionName: SEAT, runtime: "claude-code", sessionId: SESSION_ID });
    await flushNotices();
    expect(reported).toHaveLength(0);
  });

  it("drops a retained automatic threshold retry if compaction is disabled mid-send on an unsampled poll", async () => {
    let failFirst = true;
    const reported: RestoreDeliveryFailure[] = [];
    const h = makeHarness({
      thresholdPercent: 40,
      onRestoreDeliveryFailure: async (failure) => {
        if (failFirst) {
          failFirst = false;
          throw new RangeError("transient failure");
        }
        reported.push(failure);
      },
    });
    const enforcer = h.makeEnforcer("daemon-1");
    await enforcer.maybeAutoCompact(h.sample(50));
    await enforcer.maybeAutoCompact(h.sample(50));

    h.setBusy(true);
    clock += 10 * 60_000;
    await enforcer.maybeAutoCompact(h.sample(55));
    await flushNotices();
    expect(reported).toHaveLength(0);

    // Poll starts enabled, then compaction is disabled while send() is awaiting.
    h.setSendOverride(async () => {
      h.policy.enabled = false;
      return {
        ok: false,
        sessionName: SEAT,
        sent: false,
        reason: "wait_for_idle_timeout",
        activity: { state: "running", reason: "pane_active", evidenceSource: "pane_heuristic", sampledAt: new Date(clock).toISOString() },
      };
    });
    clock += 60_000;
    await enforcer.drainPendingPostCompactStage({ sessionName: SEAT, runtime: "claude-code", sessionId: SESSION_ID });
    await flushNotices();
    expect(reported).toHaveLength(0);

    // Re-enabling must not resurrect the dropped retry on a later unsampled busy poll.
    h.setSendOverride(null);
    h.policy.enabled = true;
    clock += 60_000;
    await enforcer.drainPendingPostCompactStage({ sessionName: SEAT, runtime: "claude-code", sessionId: SESSION_ID });
    await flushNotices();
    expect(reported).toHaveLength(0);
  });

  it("preserves a retained threshold retry when a later unsampled poll goes stale at dispatch", async () => {
    let failFirst = true;
    const reported: RestoreDeliveryFailure[] = [];
    const h = makeHarness({
      thresholdPercent: 40,
      onRestoreDeliveryFailure: async (failure) => {
        if (failFirst) {
          failFirst = false;
          throw new RangeError("transient failure");
        }
        reported.push(failure);
      },
    });
    const enforcer = h.makeEnforcer("daemon-1");
    await enforcer.maybeAutoCompact(h.sample(50));
    await enforcer.maybeAutoCompact(h.sample(50));

    // Poll 1: 55% notice fails transiently and is retained for retry.
    h.setBusy(true);
    clock += 10 * 60_000;
    await enforcer.maybeAutoCompact(h.sample(55));
    await flushNotices();
    expect(reported).toHaveLength(0);

    // Poll 2: unsampled poll selects the retry, but its observation goes stale at dispatch.
    let sendReturned = false;
    let postSendChecks = 0;
    h.setSendOverride(async () => {
      sendReturned = true;
      return {
        ok: false,
        sessionName: SEAT,
        sent: false,
        reason: "wait_for_idle_timeout",
        activity: { state: "running", reason: "pane_active", evidenceSource: "pane_heuristic", sampledAt: new Date(clock).toISOString() },
      };
    });
    clock += 60_000;
    await enforcer.drainPendingPostCompactStage({
      sessionName: SEAT,
      runtime: "claude-code",
      sessionId: SESSION_ID,
      isObservationCurrent: () => {
        if (!sendReturned) return true;
        postSendChecks++;
        return postSendChecks === 1;
      },
    });
    await flushNotices();
    expect(postSendChecks).toBe(2);
    expect(reported).toHaveLength(0);

    // Poll 3: a subsequent current unsampled poll must still deliver the preserved 55% retry.
    h.setSendOverride(null);
    clock += 60_000;
    await enforcer.drainPendingPostCompactStage({ sessionName: SEAT, runtime: "claude-code", sessionId: SESSION_ID });
    await flushNotices();
    expect(reported).toHaveLength(1);
    expect(reported[0]!.pendingOverThreshold).toMatchObject({
      stage: "turn_boundary",
      usedPercentage: 55,
      thresholdPercent: 40,
    });
  });

  it("retains a newer qualifying reading that arrives while an earlier threshold notice callback is in flight and rejects", async () => {
    let rejectInFlight!: (error: Error) => void;
    let inFlightStarted!: () => void;
    const started = new Promise<void>(resolve => { inFlightStarted = resolve; });
    const reported: RestoreDeliveryFailure[] = [];
    let attemptCount = 0;
    const h = makeHarness({
      thresholdPercent: 40,
      onRestoreDeliveryFailure: async (failure) => {
        attemptCount++;
        if (attemptCount === 1) {
          inFlightStarted();
          await new Promise<void>((_resolve, reject) => { rejectInFlight = reject; });
        }
        reported.push(failure);
      },
    });
    const enforcer = h.makeEnforcer("daemon-1");
    await enforcer.maybeAutoCompact(h.sample(50));
    await enforcer.maybeAutoCompact(h.sample(50));

    h.setBusy(true);
    clock += 10 * 60_000;
    await enforcer.maybeAutoCompact(h.sample(55));
    await started;

    // A newer qualifying reading arrives while the 55% callback is still in flight.
    clock += 60_000;
    const replacementSampleAt = new Date(clock).toISOString();
    await enforcer.maybeAutoCompact(h.sample(60, { sampledAt: replacementSampleAt }));

    // When the earlier 55% callback rejects, the 60% reading must be retained for an unsampled retry.
    rejectInFlight(new RangeError("transient failure"));
    await flushNotices();
    expect(reported).toHaveLength(0);

    clock += 60_000;
    await enforcer.drainPendingPostCompactStage({ sessionName: SEAT, runtime: "claude-code", sessionId: SESSION_ID });
    await flushNotices();
    expect(reported).toHaveLength(1);
    expect(reported[0]!.pendingOverThreshold).toMatchObject({
      stage: "turn_boundary",
      usedPercentage: 60,
      thresholdPercent: 40,
      sampledAt: replacementSampleAt,
    });
  });

  it("discards a queued in-flight replacement if a later below-threshold reading arrives before rejection", async () => {
    let rejectInFlight!: (error: Error) => void;
    let inFlightStarted!: () => void;
    const started = new Promise<void>(resolve => { inFlightStarted = resolve; });
    const reported: RestoreDeliveryFailure[] = [];
    let attemptCount = 0;
    const h = makeHarness({
      thresholdPercent: 40,
      onRestoreDeliveryFailure: async (failure) => {
        attemptCount++;
        if (attemptCount === 1) {
          inFlightStarted();
          await new Promise<void>((_resolve, reject) => { rejectInFlight = reject; });
        }
        reported.push(failure);
      },
    });
    const enforcer = h.makeEnforcer("daemon-1");
    await enforcer.maybeAutoCompact(h.sample(50));
    await enforcer.maybeAutoCompact(h.sample(50));

    h.setBusy(true);
    clock += 10 * 60_000;
    await enforcer.maybeAutoCompact(h.sample(55));
    await started;

    // Newer 60% reading queues a replacement, then a still-newer 25% reading clears it.
    clock += 60_000;
    await enforcer.maybeAutoCompact(h.sample(60));
    clock += 60_000;
    await enforcer.maybeAutoCompact(h.sample(25));

    rejectInFlight(new RangeError("transient failure"));
    await flushNotices();
    clock += 60_000;
    await enforcer.drainPendingPostCompactStage({ sessionName: SEAT, runtime: "claude-code", sessionId: SESSION_ID });
    await flushNotices();
    expect(reported).toHaveLength(0);
    expect(attemptCount).toBe(1);
  });
});
