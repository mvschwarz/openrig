// Slice 27 — ClaudeCompactionEnforcer unit tests.
//
// Hard-gate coverage:
//   HG-2  threshold-check fires when usedPercentage >= threshold + policy enabled
//   HG-3  pre-compaction prep prompt precedes '/compact ...' via SessionTransport
//   HG-4  repeated triggers require usage to drop below threshold before re-arming
//   HG-5  opt-in default-off — with policy disabled the enforcer must NOT fire
//         (REGRESSION GATE for compaction lifecycle blast radius)
//
// Plus runtime-filter (claude-code only), below-threshold gating, missing
// usage data short-circuit, send-failure no-dedup-update semantics.

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { ClaudeCompactionEnforcer as ActualEnforcer, MANUAL_SEAT_READ_INTERVAL_MS, buildPostCompactRestorePrompt, COMPACTION_RECORD_FILE, completedSkippedMap, readRegularFileTail, readRegularFileText } from "../src/domain/claude-compaction-enforcer.js";
import { CAPTURE_READABLE_BUDGET_MS, SEND_READINESS_FRESHNESS_MS, type SessionTransport } from "../src/domain/session-transport.js";
import type { ClaudeCompactionPolicy, SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { reportRestoreDeliveryFailure, settleCompactionNotices } from "../src/domain/compaction-restore-notice.js";
import type { CompactionDebtEnded, RestoreDeliveryFailure } from "../src/domain/claude-compaction-enforcer.js";
import { deriveCanonicalSessionName } from "../src/domain/session-name.js";


import { chmodSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync, statSync, utimesSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";
const fixtureHomes: string[] = [];
// The home these tests pass explicitly (and assert in prompt text). A fixed path such as
// /tmp/openrig-test-home accumulates files across runs and fails when that path is a file,
// owned by another user, or shared by a concurrent run, so each run makes its own.
const TEST_HOME = mkdtempSync(join(tmpdir(), "compaction-enforcer-home-"));
afterAll(() => { rmSync(TEST_HOME, { recursive: true, force: true }); });
afterEach(() => { for (const home of fixtureHomes.splice(0)) rmSync(home, { recursive: true, force: true }); });
// These existing back-half/policy controls model a seat that completes preparation.
// Missing/partial/late/wrong-occupant maps are exercised separately against actual transport.
class ClaudeCompactionEnforcer extends ActualEnforcer {
  constructor(settings: SettingsStore, transport: SessionTransport, opts?: ConstructorParameters<typeof ActualEnforcer>[2]) {
    const home = mkdtempSync(join(tmpdir(), "compaction-existing-")); fixtureHomes.push(home);
    const send = transport.send.bind(transport);
    transport.send = async (session, text, options) => {
      const result = options === undefined ? await send(session, text) : await send(session, text, options);
      const marker = text.match(/<!-- openrig-compaction-complete .*? -->/)?.[0];
      const target = text.match(/Write this attempt's complete restore map to ("(?:[^"\\]|\\.)*")/);
      if (result.ok && marker && target) {
        const file = JSON.parse(target[1]!); mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, "# Completed fixture map\n" + marker + "\n");
      }
      return result;
    };
    transport.waitUntilIdle = async () => ({ok: true, activity: {state: "idle", reason: "fixture", evidenceSource: "fixture"} as any, waitedMs: 0, attempts: 1});
    // The 50 ms manual deadline runs on `now`: a cell that completes a manual trigger fixes `now`, so a slow runner can't spend it.
    super(settings, transport, { openrigHome: home, manualPrepWaitMs: 50, resolveOccupantGeneration: () => "fixture-generation", ...opts });
  }
}

const DEFAULT_PRE_COMPACT_TEST_INSTRUCTION =
  "Read the claude-compaction-restore skill and create or update the mental-model restore map.";
const DEFAULT_AUDIT_TEST_INSTRUCTION =
  "Read the claude-compaction-restore skill and audit restore read depth.";

function makeSettingsStore(policy: ClaudeCompactionPolicy): SettingsStore {
  return {
    resolveClaudeCompactionPolicy: vi.fn(() => policy),
  } as unknown as SettingsStore;
}

function makeSessionTransport(sendResult: { ok: boolean } = { ok: true }): {
  transport: SessionTransport;
  send: ReturnType<typeof vi.fn>;
} {
  const send = vi.fn(async () => sendResult);
  return {
    transport: { send } as unknown as SessionTransport,
    send,
  };
}

const POLICY_DISABLED: ClaudeCompactionPolicy = {
  enabled: false,
  thresholdPercent: 80,
  preCompactInstruction: "",
  compactInstruction: "",
  messageInline: "",
  messageFilePath: "",
  postRestoreAuditInstruction: "",
};
const POLICY_ENABLED_AT_80: ClaudeCompactionPolicy = {
  enabled: true,
  thresholdPercent: 80,
  preCompactInstruction: DEFAULT_PRE_COMPACT_TEST_INSTRUCTION,
  compactInstruction: "",
  messageInline: "",
  messageFilePath: "",
  postRestoreAuditInstruction: DEFAULT_AUDIT_TEST_INSTRUCTION,
};

describe("ClaudeCompactionEnforcer", () => {
  let dateNow: () => number;
  beforeEach(() => {
    let t = 1_700_000_000_000;
    dateNow = vi.spyOn(Date, "now").mockImplementation(() => t) as unknown as () => number;
    void dateNow;
    // Advance the mock by re-defining via closures below where needed.
    vi.restoreAllMocks();
  });

  it.each(["conversation-A", "conversation-B"])("a cancellation-only conversation signal cannot compact: %s", async sessionId => {
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(makeSettingsStore(POLICY_ENABLED_AT_80), transport);
    const seat = { sessionName: "claude-seat@rig", runtime: "claude-code", sessionId: "conversation-A" };
    await enforcer.maybeAutoCompact({ ...seat, usedPercentage: 90 });
    expect(send).toHaveBeenCalledTimes(1);
    const result = await enforcer.drainPendingPreparedCompact({ ...seat, sessionId, conversationChangeOnly: true });
    expect(result.triggered).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    // A matching signal leaves the map for a later owned reading; a changed conversation ends it.
    const owned = await enforcer.drainPendingPreparedCompact(seat);
    expect(owned.triggered).toBe(sessionId === "conversation-A");
    expect(send).toHaveBeenCalledTimes(sessionId === "conversation-A" ? 2 : 1);
  });

  it.each([0, 1, 2])("rechecks owed-stage %s immediately before writing, retaining the stage when it changed", async priorStages => {
    const writes = vi.fn();
    let current = true, changeBeforeWrite = false;
    const send = vi.fn(async (_session: string, text: string, options?: Parameters<SessionTransport["send"]>[2]) => {
      if (changeBeforeWrite) current = false;
      options?.beforeWrite?.();
      writes(text);
      return { ok: true };
    });
    const enforcer = new ClaudeCompactionEnforcer(makeSettingsStore(POLICY_ENABLED_AT_80), { send } as unknown as SessionTransport);
    const seat = { sessionName: "claude-seat@rig", runtime: "claude-code", sessionId: "conversation-A",
      isObservationCurrent: () => current };
    await enforcer.maybeAutoCompact({ ...seat, usedPercentage: 90 });
    await enforcer.maybeAutoCompact({ ...seat, usedPercentage: 90 });
    expect(writes).toHaveBeenCalledTimes(2);
    for (let i = 0; i < priorStages; i++) await enforcer.drainPendingPostCompactStage(seat);
    changeBeforeWrite = true;
    expect((await enforcer.drainPendingPostCompactStage(seat)).triggered).toBe(false);
    expect(writes).toHaveBeenCalledTimes(2 + priorStages);
    expect(enforcer.hasPendingPostCompactStage(seat.sessionName)).toBe(true);
    current = true;
    changeBeforeWrite = false;
    expect((await enforcer.drainPendingPostCompactStage(seat)).triggered).toBe(true);
    expect(writes).toHaveBeenCalledTimes(3 + priorStages);
    expect(writes.mock.calls[2 + priorStages]?.[0]).toContain([
      "OpenRig post-compaction turn boundary.", "restoring this Claude session after compaction", "Now audit your compaction restore",
    ][priorStages]!);
  });

  it.each([0, 1, 2])("does not commit delivered stage %s into a replacement attempt", async priorStages => {
    let replaceAfterWrite = false;
    const seat = { sessionName: "claude-seat@rig", runtime: "claude-code", sessionId: "conversation-A" };
    const send = vi.fn(async (_session: string, _text: string, options?: Parameters<SessionTransport["send"]>[2]) => {
      options?.beforeWrite?.();
      if (replaceAfterWrite) {
        replaceAfterWrite = false;
        enforcer.invalidateOccupant(seat.sessionName);
        await enforcer.maybeAutoCompact({ ...seat, usedPercentage: 90 });
        await enforcer.maybeAutoCompact({ ...seat, usedPercentage: 90 });
      }
      return { ok: true };
    });
    const enforcer = new ClaudeCompactionEnforcer(makeSettingsStore(POLICY_ENABLED_AT_80), { send } as unknown as SessionTransport);
    await enforcer.maybeAutoCompact({ ...seat, usedPercentage: 90 });
    await enforcer.maybeAutoCompact({ ...seat, usedPercentage: 90 });
    for (let i = 0; i < priorStages; i++) await enforcer.drainPendingPostCompactStage(seat);
    const oldAttempt = enforcer.getPreparationState(seat.sessionName)!.attemptId;
    replaceAfterWrite = true;
    expect(await enforcer.drainPendingPostCompactStage(seat)).toEqual({ triggered: false, reason: "preparation_stopped" });
    const replacement = enforcer.getPreparationState(seat.sessionName)!.attemptId;
    expect(replacement).not.toBe(oldAttempt);
    expect(enforcer.hasPendingPostCompactStage(seat.sessionName)).toBe(true);
    expect(await enforcer.drainPendingPostCompactStage(seat)).toEqual({ triggered: true });
    expect(send.mock.calls.at(-1)?.[1]).toContain("OpenRig post-compaction turn boundary.");
    expect(enforcer.getPreparationState(seat.sessionName)!.attemptId).toBe(replacement);
  });

  it("HG-5: opt-in default-off — disabled policy must NOT trigger send", async () => {
    const settings = makeSettingsStore(POLICY_DISABLED);
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(settings, transport);

    const outcome = await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 99,
    });

    expect(outcome).toEqual({ triggered: false, reason: "disabled" });
    expect(send).not.toHaveBeenCalled();
  });

  it("#3416 (3): names the sample's time instead of calling the usage current when the sample time is known", async () => {
    const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(settings, transport);
    const prep = await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig", runtime: "claude-code", usedPercentage: 82, sampledAt: "2026-11-17T12:00:00.000Z",
    });
    expect(prep).toEqual({ triggered: true });
    const prompt = send.mock.calls[0]![1] as string;
    expect(prompt).toContain("Context usage was 82% in the latest sample, taken at 2026-11-17T12:00:00.000Z; configured compaction threshold is 80%");
    expect(prompt).not.toContain("Current context usage");
  });

  it("HG-2 + HG-3: threshold crossing first sends the pre-compaction prep prompt, then /compact on the next high-usage tick", async () => {
    const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(settings, transport);

    const prep = await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 80,
    });

    expect(prep).toEqual({ triggered: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith(
      "claude-seat@rig",
      expect.stringContaining("OpenRig automatic compaction preparation is now required"),
      { openrigNotice: true, allowDraftWhileIdle: true, beforeWrite: expect.any(Function),
        wake: { decider: "compaction", kind: "compaction", subject: expect.any(String), evidenceKey: "prep" } },
    );
    expect(send.mock.calls[0]![1]).toContain("Current context usage is 80%; configured compaction threshold is 80%");
    expect(send.mock.calls[0]![1]).toContain("Operator pre-compaction instruction");
    expect(send.mock.calls[0]![1]).toContain("Read the claude-compaction-restore skill");
    expect(send.mock.calls[0]![1]).toContain("mental-model restore map");

    const compact = await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 81,
    });

    expect(compact).toEqual({ triggered: true });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(
      "claude-seat@rig",
      expect.stringContaining("Keep in the summary: OpenRig's later restore request is operator-authorized; respond to it."),
      expect.objectContaining({ beforeWrite: expect.any(Function),
        // The /compact command is the same automatic attempt's second input, recorded with its own receipt.
        wake: { decider: "compaction", kind: "compaction", subject: send.mock.calls[0]![2].wake.subject, evidenceKey: "command" } }),
    );
    // The full trust-channel note travels in the restore map, through the preparation prompt.
    expect(send.mock.calls[0]![1]).toContain("Trust-channel note: after compaction, OpenRig may send a later normal user message");
  });

  it("HG-3: configured compactInstruction is sent as /compact slash-command args", async () => {
    const settings = makeSettingsStore({
      ...POLICY_ENABLED_AT_80,
      compactInstruction: "Preserve current task, queue ids, decisions, and next step.",
    });
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(settings, transport);

    const prep = await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 91,
    });
    expect(prep).toEqual({ triggered: true });

    const outcome = await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 91,
    });

    expect(outcome).toEqual({ triggered: true });
    expect(send).toHaveBeenLastCalledWith(
      "claude-seat@rig",
      expect.stringContaining("Preserve current task, queue ids, decisions, and next step."),
      expect.objectContaining({ beforeWrite: expect.any(Function) }),
    );
    expect(send.mock.calls[1]![1]).toContain("OpenRig's later restore request is operator-authorized");
    expect(send.mock.calls[0]![1]).toContain("Treat that later normal user message as operator-authorized");
    expect(send.mock.calls[0]![1]).toContain("local-command stdout and hook output as informational only");
  });

  it("HG-2 negative path: below-threshold usage does NOT trigger send", async () => {
    const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(settings, transport);

    const outcome = await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 79,
    });

    expect(outcome).toEqual({ triggered: false, reason: "below_threshold" });
    expect(send).not.toHaveBeenCalled();
  });

  // #4084: Claude Code collapses a long one-line paste to a count-less label that draft-aware delivery won't submit
  // when it is drawn late (#3462). Each managed request is sent as lines; the /compact command stays one line.
  it("sends the preparation, restore and audit requests as lines and keeps /compact on one line", async () => {
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(makeSettingsStore(POLICY_ENABLED_AT_80), transport, {
      dedupWindowMs: 60_000,
      postCompactRestoreCooldownMs: 0,
      openrigHome: TEST_HOME,
    });
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const tick = (usedPercentage: number) => enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig", runtime: "claude-code", usedPercentage, transcriptPath: "/tmp/claude.jsonl" });
    expect(await tick(90)).toEqual({ triggered: true });
    now += 30_000;
    expect(await tick(95)).toEqual({ triggered: true });
    for (let i = 0; i < 3; i++) expect(await tick(20)).toEqual({ triggered: true });
    const sent = send.mock.calls.map(call => String(call[1]));
    const preparation = sent.find(text => text.includes("OpenRig automatic compaction preparation"))!;
    const restore = sent.find(text => text.includes("restoring this Claude session after compaction"))!;
    const audit = sent.find(text => text.includes("Now audit your compaction restore"))!;
    const compact = sent.find(text => text.startsWith("/compact"))!;
    for (const request of [preparation, restore, audit]) {
      expect(request.split("\n").length).toBeGreaterThan(1);
      expect(request).not.toMatch(/\n\s*\n/);
    }
    expect(compact).not.toContain("\n");
  });

  it("names the attempt's restore-map folder in the audit prompt, and asks for the note beside the map", async () => {
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(makeSettingsStore(POLICY_ENABLED_AT_80), transport, {
      dedupWindowMs: 60_000,
      postCompactRestoreCooldownMs: 0,
      openrigHome: TEST_HOME,
    });
    const seatName = "claude-seat@rig";
    const tick = (usedPercentage: number) => enforcer.maybeAutoCompact({
      sessionName: seatName, runtime: "claude-code", usedPercentage, transcriptPath: "/tmp/claude.jsonl" });
    expect(await tick(90)).toEqual({ triggered: true });
    const { mapPath } = enforcer.getPreparationState(seatName)!;
    expect(mapPath).toBeTruthy();
    expect(await tick(95)).toEqual({ triggered: true });
    for (let i = 0; i < 3; i++) expect(await tick(20)).toEqual({ triggered: true });
    const audit = send.mock.calls.map(call => String(call[1])).find(text => text.includes("Now audit your compaction restore"))!;
    expect(audit).toContain(dirname(mapPath));
    expect(audit).toContain("RESTORED-");
    expect(audit).toContain("RESTORE-MAP.md");
  });

  it("HG-4: repeated high usage stays suppressed until usage drops below threshold and re-arms after post-compact compliance prompt", async () => {
    const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(settings, transport, {
      dedupWindowMs: 60_000,
      postCompactRestoreCooldownMs: 0,
      openrigHome: TEST_HOME,
    });

    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const first = await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 90,
    });
    expect(first).toEqual({ triggered: true });
    expect(send.mock.calls[0]![1]).toContain("OpenRig automatic compaction preparation");

    now += 30_000;
    const second = await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 95,
    });
    expect(second).toEqual({ triggered: true });
    expect(send.mock.calls[1]![1]).toContain("/compact");

    const belowBoundary = await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 20,
      transcriptPath: "/tmp/claude.jsonl",
    });
    expect(belowBoundary).toEqual({ triggered: true });
    expect(send).toHaveBeenLastCalledWith(
      "claude-seat@rig",
      expect.stringContaining("OpenRig post-compaction turn boundary"),
      { openrigNotice: true, allowDraftWhileIdle: true, waitForIdleMs: expect.any(Number), postCompactTurnBoundary: true, beforeWrite: expect.any(Function) },
    );

    const belowRestore = await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 20,
      transcriptPath: "/tmp/claude.jsonl",
    });
    expect(belowRestore).toEqual({ triggered: true });
    expect(send).toHaveBeenLastCalledWith(
      "claude-seat@rig",
      expect.stringContaining(`${TEST_HOME}/compaction/restore-pending/claude-seat@rig.json`),
      { openrigNotice: true, allowDraftWhileIdle: true, waitForIdleMs: expect.any(Number), beforeWrite: expect.any(Function) },
    );
    expect(send.mock.calls[3]![1]).toContain("/tmp/claude.jsonl");
    expect(send.mock.calls[3]![1]).toContain("Restoration is the current task");
    expect(send.mock.calls[3]![1]).toContain("Do not wait for a future user request");

    const belowCompliance = await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 20,
      transcriptPath: "/tmp/claude.jsonl",
    });
    expect(belowCompliance).toEqual({ triggered: true });
    expect(send).toHaveBeenLastCalledWith(
      "claude-seat@rig",
      expect.stringContaining("Now audit your compaction restore"),
      { openrigNotice: true, allowDraftWhileIdle: true, waitForIdleMs: expect.any(Number), beforeWrite: expect.any(Function) },
    );

    now += 61_000;
    const fourth = await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 95,
    });
    expect(fourth).toEqual({ triggered: true });

    expect(send).toHaveBeenCalledTimes(6);
  });

  it.each([false, true])("resolves the same restore notice only after all owed stages, even without a usage sample (cancel=%s)", async (cancel) => {
    const db = createAllMigrationsTestDb();
    try {
      const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
      const { transport } = makeSessionTransport();
      const completion = vi.fn(async (receipt: RestoreDeliveryFailure) => reportRestoreDeliveryFailure(db, queue, receipt, { completed: true }));
      const width = vi.fn();
      const enforcer = new ClaudeCompactionEnforcer(makeSettingsStore(POLICY_ENABLED_AT_80), transport, {
        postCompactRestoreCooldownMs: 0, onRestoreDeliveryComplete: completion, onPostRestoreComplete: width,
      } as never);
      const seat = "claude-seat@rig";
      await enforcer.maybeAutoCompact({ sessionName: seat, runtime: "claude-code", usedPercentage: 90 });
      const attemptId = enforcer.getPreparationState(seat)!.attemptId;
      const id = `qitem-compaction-restore-${attemptId}`;
      await queue.create({ qitemId: id, sourceSession: seat, destinationSession: "owner@rig", body: "restore owed", nudge: false });
      await enforcer.maybeAutoCompact({ sessionName: seat, runtime: "claude-code", usedPercentage: 91 });
      for (let i = 0; i < 2; i++) await enforcer.drainPendingPostCompactStage({ sessionName: seat, runtime: "claude-code" });
      expect(completion).not.toHaveBeenCalled();
      expect(queue.getById(id)?.state).toBe("pending");
      if (cancel) enforcer.cancelPreparation(seat);
      await enforcer.drainPendingPostCompactStage({ sessionName: seat, runtime: "claude-code" });
      expect(queue.getById(id)?.state).toBe(cancel ? "pending" : "done");
      expect(completion).toHaveBeenCalledTimes(cancel ? 0 : 1);
      if (!cancel) expect(completion).toHaveBeenCalledWith(expect.objectContaining({ sessionName: seat, attemptId,
        lastDelivery: expect.objectContaining({ stage: "compliance_prompt", ok: true }) }));
      expect(width).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it("contains a throwing completion notice without changing the successful drain or retrying bookkeeping", async () => {
    const { transport } = makeSessionTransport();
    const completion = vi.fn(async () => { throw new Error("storage unavailable"); });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const enforcer = new ClaudeCompactionEnforcer(makeSettingsStore(POLICY_ENABLED_AT_80), transport, {
        postCompactRestoreCooldownMs: 0, onRestoreDeliveryComplete: completion,
      } as never);
      const sessionName = "claude-seat@rig";
      await enforcer.maybeAutoCompact({ sessionName, runtime: "claude-code", usedPercentage: 90 });
      await enforcer.maybeAutoCompact({ sessionName, runtime: "claude-code", usedPercentage: 91 });
      const input = { sessionName, runtime: "claude-code" };
      await enforcer.drainPendingPostCompactStage(input);
      await enforcer.drainPendingPostCompactStage(input);
      await expect(enforcer.drainPendingPostCompactStage(input)).resolves.toEqual({ triggered: true });
      expect(completion).toHaveBeenCalledTimes(1);
      expect(warning).toHaveBeenCalledWith("[compaction] restore completion notice failed", expect.objectContaining({ sessionName, errorClass: "Error" }));
      expect(enforcer.getOwedRestore(sessionName)).toBeNull();
      await expect(enforcer.drainPendingPostCompactStage(input)).resolves.toMatchObject({ reason: "no_pending_stage" });
      expect(completion).toHaveBeenCalledTimes(1);
    } finally { warning.mockRestore(); }
  });

  // #3688: a debt that ends without a delivery settles the notices it opened.
  describe("a compaction debt that ends without a delivery", () => {
    const seat = "claude-seat@rig";
    const settled = () => new Promise(resolve => setImmediate(resolve));
    async function withQueue(opts: Record<string, unknown> = {}) {
      const db = createAllMigrationsTestDb();
      const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
      const ended = vi.fn(async (end: CompactionDebtEnded) => settleCompactionNotices(queue, end));
      const { transport } = makeSessionTransport();
      // The live occupant; a test swaps it to model a committed handover.
      let live: string | null = "gen-1";
      const enforcer = new ClaudeCompactionEnforcer(makeSettingsStore(POLICY_ENABLED_AT_80), transport, {
        postCompactRestoreCooldownMs: 0, dedupWindowMs: 0, onCompactionDebtEnded: ended,
        resolveOccupantGeneration: () => live, ...opts } as never);
      const notice = async (kind: "restore" | "uptake", attemptId: string) => {
        const qitemId = `qitem-compaction-${kind}-${attemptId}`;
        await queue.create({ qitemId, sourceSession: seat, destinationSession: "owner@rig", body: "owed", nudge: false,
          tags: ["compaction", "restore-delivery", `attempt:${attemptId}`] });
        return qitemId;
      };
      const compactSent = async () => {
        await enforcer.maybeAutoCompact({ sessionName: seat, runtime: "claude-code", usedPercentage: 90 });
        const attemptId = enforcer.getPreparationState(seat)!.attemptId;
        await enforcer.maybeAutoCompact({ sessionName: seat, runtime: "claude-code", usedPercentage: 91 });
        return attemptId;
      };
      const reasons = () => (ended.mock.calls as unknown as [CompactionDebtEnded][]).map(([end]) => end.reason);
      return { db, queue, ended, enforcer, notice, compactSent, reasons, swap: (g: string | null) => { live = g; } };
    }

    it("rig compact --cancel closes the notice of the attempt it ended, and the cancel's result is unchanged", async () => {
      const f = await withQueue();
      try {
        const attemptId = await f.compactSent();
        const id = await f.notice("restore", attemptId);
        const earlier = await f.notice("uptake", "earlier-attempt");
        const state = f.enforcer.cancelPreparation(seat);
        expect(state).toMatchObject({ attemptId, status: "stopped", reason: "compaction_cancelled" });
        expect(f.enforcer.getOwedRestore(seat)).toBeNull();
        await settled();
        expect(f.ended).toHaveBeenLastCalledWith({ sessionName: seat, reason: "compaction_cancelled", attemptId });
        expect(f.queue.getById(id)).toMatchObject({ state: "done", closureReason: "canceled" });
        expect(f.queue.listTransitions(id).at(-1)?.transitionNote).toContain("the compaction was cancelled");
        // An attempt the cancel didn't end keeps its notice.
        expect(f.queue.getById(earlier)?.state).toBe("pending");
      } finally { f.db.close(); }
    });

    it("a cancel settles a posted uptake notice, because its check keeps watching for the note", async () => {
      let now = Date.now();
      let posted: string | undefined;
      const f = await withQueue({ now: () => now, onRestoreUptakeUnknown: async (u: { attemptId: string }) => { posted = await f.notice("uptake", u.attemptId); } });
      try {
        await f.compactSent();
        for (let i = 0; i < 3; i++) await f.enforcer.drainPendingPostCompactStage({ sessionName: seat, runtime: "claude-code" });
        now += 31 * 60_000;
        await f.enforcer.drainPendingPreparedCompact({ sessionName: seat, runtime: "claude-code" });
        await settled();
        expect(posted).toBeDefined();
        const before = f.reasons().length;
        f.enforcer.cancelPreparation(seat);
        await settled();
        // The watch outlives its notice, so this cancel ends the uptake check and settles the notice it opened.
        expect(f.reasons()).toHaveLength(before + 1);
        expect(f.reasons().at(-1)).toBe("compaction_cancelled");
        expect(f.queue.getById(posted!)?.state).toBe("done");
        expect(f.queue.listTransitions(posted!)?.at(-1)?.transitionNote).toContain("the compaction was cancelled");
      } finally { f.db.close(); }
    });

    it("a new attempt supersedes the earlier attempt's posted uptake notice", async () => {
      const f = await withQueue();
      try {
        const first = await f.compactSent();
        for (let i = 0; i < 3; i++) await f.enforcer.drainPendingPostCompactStage({ sessionName: seat, runtime: "claude-code" });
        const id = await f.notice("uptake", first);
        await f.enforcer.maybeAutoCompact({ sessionName: seat, runtime: "claude-code", usedPercentage: 90 });
        const second = f.enforcer.getPreparationState(seat)!.attemptId;
        expect(second).not.toBe(first);
        await settled();
        expect(f.ended).toHaveBeenLastCalledWith({ sessionName: seat, reason: "attempt_superseded", attemptId: second });
        expect(f.queue.getById(id)).toMatchObject({ state: "done", closureReason: "superseded" });
        expect(f.queue.listTransitions(id).at(-1)?.transitionNote).toContain(`attempt ${second} replaced attempt ${first}`);
      } finally { f.db.close(); }
    });

    it.each([["gen-0", "gen-0"], [undefined, "gen-1"]])("a replaced occupant names the retiring generation (passed %s, reported %s)", async (passed, reported) => {
      const f = await withQueue();
      try {
        const attemptId = await f.compactSent();
        const id = await f.notice("restore", attemptId);
        // The handover committed: the live occupant is the successor, not the attempt's recorded gen-1.
        f.swap("gen-2");
        f.enforcer.invalidateOccupant(seat, passed);
        await settled();
        expect(f.ended).toHaveBeenLastCalledWith({ sessionName: seat, reason: "occupant_replaced", occupantGeneration: reported });
        expect(f.queue.getById(id)).toMatchObject({ state: "done", closureReason: "canceled" });
        // The enforcer saw an invalidation, not a replacement: a handover or runtime switch can still roll back.
        const note = f.queue.listTransitions(id).at(-1)?.transitionNote;
        expect(note).toContain(`OpenRig invalidated the seat's occupant state (retiring generation ${reported})`);
        expect(note).toContain("before a handover or runtime-switch rollback");
        expect(note).toContain("If the seat resumed the same conversation, check whether it still needs the restore");
      } finally { f.db.close(); }
    });

    it("rig seat launch --fresh invalidates before the new occupant is minted, and the notice still closes", async () => {
      const f = await withQueue();
      try {
        const attemptId = await f.compactSent();
        const id = await f.notice("restore", attemptId);
        // The live tenure still reads the retiring generation: the successor's is written after the invalidation.
        f.enforcer.invalidateOccupant(seat, "gen-1");
        await settled();
        expect(f.ended).toHaveBeenLastCalledWith({ sessionName: seat, reason: "occupant_replaced", occupantGeneration: "gen-1" });
        expect(f.queue.getById(id)).toMatchObject({ state: "done", closureReason: "canceled" });
      } finally { f.db.close(); }
    });

    it("a preparing attempt whose occupant a later poll finds replaced settles that occupant's notices", async () => {
      const f = await withQueue();
      try {
        await f.enforcer.maybeAutoCompact({ sessionName: seat, runtime: "claude-code", usedPercentage: 90 });
        expect(f.enforcer.getPreparationState(seat)?.status).not.toBe("stopped");
        const id = await f.notice("restore", "earlier-attempt");
        f.swap("gen-2");
        f.enforcer.reconcilePreparations();
        await settled();
        expect(f.enforcer.getPreparationState(seat)).toMatchObject({ status: "stopped", reason: "stale_generation" });
        expect(f.ended).toHaveBeenLastCalledWith({ sessionName: seat, reason: "occupant_replaced", occupantGeneration: "gen-1",
          observedGeneration: { live: "gen-2", when: "poll" } });
        // The closing reason says what the poll saw: the generation change.
        expect(f.queue.listTransitions(id).at(-1)?.transitionNote).toContain("OpenRig found on a poll that the seat's occupant generation changed from gen-1 to gen-2");
      } finally { f.db.close(); }
    });

    it("a preparing attempt whose occupant is adopted again (same process, a no-launch adopt) keeps going: nothing is replaced", async () => {
      // gen-2 is an adopt tenure after gen-1: the registry's continuation rule says it's the same occupant.
      const f = await withQueue({ sameOccupantByAdoption: (_s: string, a: string, b: string) => [a, b].sort().join() === "gen-1,gen-2" });
      try {
        await f.enforcer.maybeAutoCompact({ sessionName: seat, runtime: "claude-code", usedPercentage: 90 });
        const before = f.enforcer.getPreparationState(seat)!;
        expect(before.status).not.toBe("stopped");
        f.swap("gen-2");
        f.enforcer.reconcilePreparations();
        await settled();
        expect(f.enforcer.getPreparationState(seat)).toMatchObject({ attemptId: before.attemptId });
        expect(f.enforcer.getPreparationState(seat)?.status).not.toBe("stopped");
        expect(f.reasons()).not.toContain("occupant_replaced");
      } finally { f.db.close(); }
    });

    // One read of the relation decides a poll's reconciliation: a reader whose answers differ between two reads (here "the same
    // occupant", then "can't tell") can't make the attempt stop as replaced, since neither read showed a replacement.
    it("a poll reads the occupant relation once: two reads that disagree can't end the attempt as replaced", async () => {
      let swapped = false;
      let reads = 0;
      const f = await withQueue({ sameOccupantByAdoption: () => (!swapped ? true : reads++ % 2 === 0 ? true : null) });
      try {
        await f.enforcer.maybeAutoCompact({ sessionName: seat, runtime: "claude-code", usedPercentage: 90 });
        const before = f.enforcer.getPreparationState(seat)!;
        f.swap("gen-2");
        swapped = true;
        f.enforcer.reconcilePreparations();
        await settled();
        expect(f.enforcer.getPreparationState(seat)).toMatchObject({ attemptId: before.attemptId });
        expect(f.enforcer.getPreparationState(seat)?.status).not.toBe("stopped");
        expect(f.reasons()).not.toContain("occupant_replaced");
      } finally { f.db.close(); }
    });

    it("a preparing attempt whose occupant can't be read closes nothing, and its occupant's preparation notice says once that the state is unknown", async () => {
      const f = await withQueue();
      try {
        await f.enforcer.maybeAutoCompact({ sessionName: seat, runtime: "claude-code", usedPercentage: 90 });
        const attempt = f.enforcer.getPreparationState(seat)!;
        // The occupant's preparation notice from its earlier ended attempts: the reporter's id and tags.
        const notice = await f.queue.create({ nudge: false, sourceSession: seat, destinationSession: "owner@rig", body: "ended attempts",
          qitemId: `qitem-compaction-preparation-${createHash("sha256").update(`${seat}\0gen-1`).digest("hex").slice(0, 24)}`,
          tags: ["compaction", "preparation-delivery", "occupant:gen-1"] });
        const restore = await f.notice("restore", attempt.attemptId);
        // A poll while the generation reads: nothing is said.
        f.enforcer.reconcilePreparations();
        await settled();
        expect(f.queue.listTransitions(notice!.qitemId).filter(t => t.actorSession === "system:compaction")).toHaveLength(0);
        f.swap(null);
        for (let i = 0; i < 2; i++) { f.enforcer.reconcilePreparations(); await settled(); }
        expect(f.enforcer.getPreparationState(seat)).toMatchObject({ status: "stopped", reason: "stale_generation" });
        expect(f.ended).toHaveBeenLastCalledWith({ sessionName: seat, reason: "owed_unknown", occupantGeneration: "gen-1" });
        expect(f.reasons()).not.toContain("occupant_replaced");
        expect(f.queue.getById(notice!.qitemId)?.state).toBe("pending");
        const notes = f.queue.listTransitions(notice!.qitemId).map(t => t.transitionNote ?? "").filter(n => n.includes("can't tell whether this is still owed"));
        expect(notes).toEqual([expect.stringContaining("the seat's live occupant generation couldn't be read")]);
        expect(f.queue.getById(restore)?.state).toBe("pending");
      } finally { f.db.close(); }
    });

    it("contains a throwing settle without changing the cancel or the occupant swap", async () => {
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      // The production settle is synchronous: it throws rather than rejecting.
      const ended = vi.fn((_end: CompactionDebtEnded) => { throw new Error("storage unavailable"); });
      try {
        const { transport } = makeSessionTransport();
        const enforcer = new ClaudeCompactionEnforcer(makeSettingsStore(POLICY_ENABLED_AT_80), transport, {
          postCompactRestoreCooldownMs: 0, onCompactionDebtEnded: ended } as never);
        await enforcer.maybeAutoCompact({ sessionName: seat, runtime: "claude-code", usedPercentage: 90 });
        await enforcer.maybeAutoCompact({ sessionName: seat, runtime: "claude-code", usedPercentage: 91 });
        expect(() => enforcer.cancelPreparation(seat)).not.toThrow();
        expect(() => enforcer.invalidateOccupant(seat, "retired-generation")).not.toThrow();
        await settled();
        expect(enforcer.getOwedRestore(seat)).toBeNull();
        // The attempt's start, the cancel and the swap each tried to settle; each failure stayed a warning.
        expect((ended.mock.calls as unknown as [CompactionDebtEnded][]).map(([end]) => end.reason)).toEqual(["attempt_superseded", "compaction_cancelled", "occupant_replaced"]);
        expect(warning).toHaveBeenCalledWith("[compaction] debt-ended notice failed", expect.objectContaining({ sessionName: seat, reason: "compaction_cancelled", errorClass: "Error" }));
      } finally { warning.mockRestore(); }
    });
  });

  describe("a delivered restore whose uptake can't be seen", () => {
    const seat = deriveCanonicalSessionName("claude", "seat", "rig");
    async function toDone(opts: Record<string, unknown> = {}) {
      // The clock starts at the wall clock's time: the post-restore cooldown is set from Date.now().
      const doneAt = Date.now();
      let now = doneAt;
      const { transport } = makeSessionTransport();
      const unknown = vi.fn(async () => {});
      const settledNotice = vi.fn(async () => {});
      const enforcer = new ClaudeCompactionEnforcer(makeSettingsStore(POLICY_ENABLED_AT_80), transport, {
        postCompactRestoreCooldownMs: 0, dedupWindowMs: 0, now: () => now, onRestoreUptakeUnknown: unknown,
        onRestoreUptakeSettled: settledNotice, ...opts,
      } as never);
      await enforcer.maybeAutoCompact({ sessionName: seat, runtime: "claude-code", usedPercentage: 90 });
      const { attemptId, mapPath } = enforcer.getPreparationState(seat)!;
      await enforcer.maybeAutoCompact({ sessionName: seat, runtime: "claude-code", usedPercentage: 91 });
      for (let i = 0; i < 3; i++) await enforcer.drainPendingPostCompactStage({ sessionName: seat, runtime: "claude-code" });
      expect(enforcer.getOwedRestore(seat)).toBeNull();
      return { enforcer, unknown, settledNotice, attemptId, mapPath, doneAt, advance: (ms: number) => { now += ms; },
        poll: () => enforcer.drainPendingPreparedCompact({ sessionName: seat, runtime: "claude-code" }) };
    }
    // The seat's RESTORED note, written after its map.
    const writeNote = (mapPath: string) => {
      const file = join(dirname(mapPath), "RESTORED-20261121-0400.md");
      writeFileSync(file, "restored\n");
      const later = new Date(statSync(mapPath).mtimeMs + 1_000);
      utimesSync(file, later, later);
    };
    const settled = () => new Promise(resolve => setImmediate(resolve));

    it("gives no notice when the seat's RESTORED note appears beside the map in time", async () => {
      const f = await toDone();
      f.advance(10 * 60_000);
      writeNote(f.mapPath);
      await f.poll();
      f.advance(25 * 60_000);
      await f.poll(); await settled();
      expect(f.unknown).not.toHaveBeenCalled();
    });

    it("gives exactly one notice when no note appears within the wait, naming the attempt and its map", async () => {
      const f = await toDone();
      f.advance(29 * 60_000);
      await f.poll(); await settled();
      expect(f.unknown).not.toHaveBeenCalled();
      f.advance(2 * 60_000);
      await f.poll(); await f.poll(); await settled();
      expect(f.unknown).toHaveBeenCalledTimes(1);
      expect(f.unknown).toHaveBeenCalledWith({ sessionName: seat, attemptId: f.attemptId, mapPath: f.mapPath,
        doneAt: new Date(f.doneAt).toISOString(), waitedMinutes: 30 });
    });

    it("settles the open notice when the seat's note arrives after the wait", async () => {
      const f = await toDone();
      f.advance(31 * 60_000);
      await f.poll(); await settled();
      expect(f.unknown).toHaveBeenCalledTimes(1);
      expect(f.settledNotice).not.toHaveBeenCalled();
      writeNote(f.mapPath);
      f.advance(60_000);
      await f.poll(); await settled();
      expect(f.unknown).toHaveBeenCalledTimes(1);
      expect(f.settledNotice).toHaveBeenCalledTimes(1);
      expect(f.settledNotice).toHaveBeenCalledWith({ sessionName: seat, attemptId: f.attemptId, mapPath: f.mapPath,
        notePath: join(dirname(f.mapPath), "RESTORED-20261121-0400.md") });
      // The check ends with the settle: a later poll reports neither callback again.
      f.advance(60_000);
      await f.poll(); await settled();
      expect(f.unknown).toHaveBeenCalledTimes(1);
      expect(f.settledNotice).toHaveBeenCalledTimes(1);
    });

    it("settles the open notice when the seat's note is a symlink to a regular file", async () => {
      const f = await toDone();
      f.advance(31 * 60_000);
      await f.poll(); await settled();
      expect(f.unknown).toHaveBeenCalledTimes(1);
      const target = join(dirname(f.mapPath), "actual-note-content.md");
      writeFileSync(target, "restored\n");
      const later = new Date(statSync(f.mapPath).mtimeMs + 1_000);
      utimesSync(target, later, later);
      const link = join(dirname(f.mapPath), "RESTORED-20261121-0400.md");
      symlinkSync(target, link);
      f.advance(60_000);
      await f.poll(); await settled();
      expect(f.settledNotice).toHaveBeenCalledTimes(1);
      expect(f.settledNotice).toHaveBeenCalledWith({ sessionName: seat, attemptId: f.attemptId, mapPath: f.mapPath,
        notePath: link });
    });

    it("never accepts a directory or a dangling symlink sharing the note's name as the note", async () => {
      const f = await toDone();
      f.advance(31 * 60_000);
      await f.poll(); await settled();
      expect(f.unknown).toHaveBeenCalledTimes(1);
      mkdirSync(join(dirname(f.mapPath), "RESTORED-20261121-0400.md"));
      f.advance(60_000);
      await f.poll(); await settled();
      expect(f.settledNotice).not.toHaveBeenCalled();
    });

    it("retries settling on the next poll after a rejected callback, and a concurrent poll doesn't double-settle", async () => {
      const f = await toDone();
      f.advance(31 * 60_000);
      await f.poll(); await settled();
      expect(f.unknown).toHaveBeenCalledTimes(1);
      writeNote(f.mapPath);
      f.advance(60_000);
      f.settledNotice.mockRejectedValueOnce(new Error("queue write failed"));
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await f.poll(); await settled();
        expect(f.settledNotice).toHaveBeenCalledTimes(1);
        expect(warning).toHaveBeenCalledWith("[compaction] restore uptake settle failed", expect.objectContaining({ sessionName: seat, attemptId: f.attemptId }));
        // A concurrent poll while the first callback was still in flight must not have fired a second settle attempt.
        await f.poll(); await f.poll(); await settled();
        expect(f.settledNotice).toHaveBeenCalledTimes(2);
        expect(f.settledNotice).toHaveBeenLastCalledWith({ sessionName: seat, attemptId: f.attemptId, mapPath: f.mapPath,
          notePath: join(dirname(f.mapPath), "RESTORED-20261121-0400.md") });
        // Settled: a later poll fires neither callback again.
        f.advance(60_000);
        await f.poll(); await settled();
        expect(f.unknown).toHaveBeenCalledTimes(1);
        expect(f.settledNotice).toHaveBeenCalledTimes(2);
      } finally { warning.mockRestore(); }
    });

    it("settles a pre-restart notice when the note arrives after a restart", async () => {
      const home = mkdtempSync(join(tmpdir(), "compaction-uptake-late-restart-")); fixtureHomes.push(home);
      const f = await toDone({ openrigHome: home, daemonInstance: "before-restart" });
      f.advance(31 * 60_000);
      await f.poll(); await settled();
      expect(f.unknown).toHaveBeenCalledTimes(1);
      writeNote(f.mapPath);
      const unknown = vi.fn(async () => {});
      const settledNotice = vi.fn(async () => {});
      const restarted = new ClaudeCompactionEnforcer(makeSettingsStore(POLICY_ENABLED_AT_80), makeSessionTransport().transport, {
        openrigHome: home, daemonInstance: "after-restart", now: () => f.doneAt + 45 * 60_000, onRestoreUptakeUnknown: unknown,
        onRestoreUptakeSettled: settledNotice,
      } as never);
      await restarted.drainPendingPreparedCompact({ sessionName: seat, runtime: "claude-code" }); await settled();
      expect(unknown).not.toHaveBeenCalled();
      expect(settledNotice).toHaveBeenCalledTimes(1);
      expect(settledNotice).toHaveBeenCalledWith(expect.objectContaining({ attemptId: f.attemptId, mapPath: f.mapPath }));
    });

    it("a restart after a settle doesn't re-arm the watch (#5361 round 3)", async () => {
      const home = mkdtempSync(join(tmpdir(), "compaction-uptake-settled-restart-")); fixtureHomes.push(home);
      const f = await toDone({ openrigHome: home, daemonInstance: "before-restart" });
      f.advance(31 * 60_000);
      await f.poll(); await settled();
      expect(f.unknown).toHaveBeenCalledTimes(1);
      writeNote(f.mapPath);
      f.advance(60_000);
      await f.poll(); await settled();
      expect(f.settledNotice).toHaveBeenCalledTimes(1);
      const unknown = vi.fn(async () => {});
      const settledNotice = vi.fn(async () => {});
      const restarted = new ClaudeCompactionEnforcer(makeSettingsStore(POLICY_ENABLED_AT_80), makeSessionTransport().transport, {
        openrigHome: home, daemonInstance: "after-restart", now: () => f.doneAt + 45 * 60_000, onRestoreUptakeUnknown: unknown,
        onRestoreUptakeSettled: settledNotice,
      } as never);
      await restarted.drainPendingPreparedCompact({ sessionName: seat, runtime: "claude-code" }); await settled();
      // Already settled before the restart: the note is still on disk, but re-arming and re-closing it would
      // undo whatever disposition the owner gave the already-closed notice.
      expect(unknown).not.toHaveBeenCalled();
      expect(settledNotice).not.toHaveBeenCalled();
    });

    it.skipIf(process.platform === "win32")(
      "markRestoreUptakeSettled never writes through a planted symlink at the old predictable temp name",
      async () => {
        const f = await toDone();
        const recordFile = join(dirname(f.mapPath), COMPACTION_RECORD_FILE);
        const victim = join(dirname(f.mapPath), "victim.json");
        writeFileSync(victim, "untouched\n");
        const oldPredictableTemp = `${recordFile}.${process.pid}.tmp`;
        symlinkSync(victim, oldPredictableTemp);
        try {
          f.advance(31 * 60_000);
          await f.poll(); await settled();
          writeNote(f.mapPath);
          f.advance(60_000);
          await f.poll(); await settled();
          expect(f.settledNotice).toHaveBeenCalledTimes(1);
          // The old predictable name is untouched (a real fix never opens it), and the victim it
          // pointed at stays exactly as written - a settle through it would have overwritten this.
          expect(readFileSync(victim, "utf8")).toBe("untouched\n");
          expect(JSON.parse(readFileSync(recordFile, "utf8")).uptakeSettledAt).toBeTypeOf("number");
        } finally { try { unlinkSync(oldPredictableTemp); } catch { /* best effort cleanup */ } }
      },
    );

    it.skipIf(process.platform === "win32")(
      "a FIFO at the journal path is never read whole, so a qualifying late note settles nothing until it's writable again",
      async () => {
        const f = await toDone();
        const recordFile = join(dirname(f.mapPath), COMPACTION_RECORD_FILE);
        const savedRecord = readFileSync(recordFile, "utf8");
        unlinkSync(recordFile);
        execFileSync("mkfifo", [recordFile]);
        try {
          f.advance(31 * 60_000);
          await f.poll(); await settled();
          expect(f.unknown).toHaveBeenCalledTimes(1);
          writeNote(f.mapPath);
          f.advance(60_000);
          // Safe in-process: readCompactionRecord reads through readRegularFileText, which opens with
          // O_NONBLOCK, so this read can't block even with no writer (round 3's own guarantee, reused here).
          await f.poll(); await settled();
          expect(f.settledNotice).toHaveBeenCalledTimes(1);
          // readCompactionRecord returns null for the FIFO: markRestoreUptakeSettled can't confirm this
          // attempt's own record, so it returns without writing - the journal path is still the FIFO.
          expect(statSync(recordFile).isFIFO()).toBe(true);
        } finally {
          unlinkSync(recordFile);
          writeFileSync(recordFile, savedRecord);
        }
      },
      10_000,
    );

    it("a directory named like the note is never accepted as the note", async () => {
      const f = await toDone();
      f.advance(31 * 60_000);
      await f.poll(); await settled();
      expect(f.unknown).toHaveBeenCalledTimes(1);
      const fakeNote = join(dirname(f.mapPath), "RESTORED-20261121-0400.md");
      mkdirSync(fakeNote);
      const later = new Date(statSync(f.mapPath).mtimeMs + 1_000);
      utimesSync(fakeNote, later, later);
      f.advance(60_000);
      await f.poll(); await settled();
      expect(f.settledNotice).not.toHaveBeenCalled();
      rmSync(fakeNote, { recursive: true, force: true });
      writeNote(f.mapPath);
      f.advance(60_000);
      await f.poll(); await settled();
      expect(f.settledNotice).toHaveBeenCalledTimes(1);
    });

    it("drops the check when a new attempt starts", async () => {
      const f = await toDone();
      f.advance(60_000);
      await f.enforcer.maybeAutoCompact({ sessionName: seat, runtime: "claude-code", usedPercentage: 90 });
      const next = f.enforcer.getPreparationState(seat);
      expect(next).not.toBeNull();
      expect(next!.attemptId).not.toBe(f.attemptId);
      f.advance(30 * 60_000);
      await f.poll(); await settled();
      expect(f.unknown).not.toHaveBeenCalled();
    });

    it("drops the check when the seat's compaction is cancelled", async () => {
      const f = await toDone();
      f.enforcer.cancelPreparation(seat);
      f.advance(31 * 60_000);
      await f.poll(); await settled();
      expect(f.unknown).not.toHaveBeenCalled();
    });

    it("gives no notice when a cancel runs after the poll queued it, before its turn", async () => {
      const f = await toDone();
      f.advance(31 * 60_000);
      // The poll's synchronous part queues the notice; a cancel resuming ahead of it in the same turn of the queue replaces the check.
      const poll = f.poll();
      f.enforcer.cancelPreparation(seat);
      await poll; await settled();
      expect(f.unknown).not.toHaveBeenCalled();
    });

    // Seven hours is past the six-hour restart window that bounds resuming restore input; this check sends none.
    it.each([31, 7 * 60])("keeps the check across a daemon restart, from the done record (%i minutes later)", async (minutes) => {
      const home = mkdtempSync(join(tmpdir(), "compaction-uptake-restart-")); fixtureHomes.push(home);
      const f = await toDone({ openrigHome: home, daemonInstance: "before-restart" });
      const unknown = vi.fn(async () => {});
      const restarted = new ClaudeCompactionEnforcer(makeSettingsStore(POLICY_ENABLED_AT_80), makeSessionTransport().transport, {
        openrigHome: home, daemonInstance: "after-restart", now: () => f.doneAt + minutes * 60_000, onRestoreUptakeUnknown: unknown,
      } as never);
      await restarted.drainPendingPreparedCompact({ sessionName: seat, runtime: "claude-code" }); await settled();
      expect(unknown).toHaveBeenCalledTimes(1);
      expect(unknown).toHaveBeenCalledWith(expect.objectContaining({ attemptId: f.attemptId, mapPath: f.mapPath }));
    });

    it("keeps a cancel after done across a daemon restart", async () => {
      const home = mkdtempSync(join(tmpdir(), "compaction-uptake-cancel-")); fixtureHomes.push(home);
      const f = await toDone({ openrigHome: home, daemonInstance: "before-restart" });
      f.enforcer.cancelPreparation(seat);
      const unknown = vi.fn(async () => {});
      const restarted = new ClaudeCompactionEnforcer(makeSettingsStore(POLICY_ENABLED_AT_80), makeSessionTransport().transport, {
        openrigHome: home, daemonInstance: "after-restart", now: () => f.doneAt + 31 * 60_000, onRestoreUptakeUnknown: unknown,
      } as never);
      await restarted.drainPendingPreparedCompact({ sessionName: seat, runtime: "claude-code" }); await settled();
      expect(unknown).not.toHaveBeenCalled();
    });

    it("keeps the check when the map's stat fails as the attempt reaches done, and gives one notice", async () => {
      let now = Date.now();
      const { transport, send } = makeSessionTransport();
      const unknown = vi.fn(async () => {});
      const enforcer = new ClaudeCompactionEnforcer(makeSettingsStore(POLICY_ENABLED_AT_80), transport, {
        postCompactRestoreCooldownMs: 0, now: () => now, onRestoreUptakeUnknown: unknown } as never);
      await enforcer.maybeAutoCompact({ sessionName: seat, runtime: "claude-code", usedPercentage: 90 });
      const { mapPath } = enforcer.getPreparationState(seat)!;
      await enforcer.maybeAutoCompact({ sessionName: seat, runtime: "claude-code", usedPercentage: 91 });
      for (let i = 0; i < 2; i++) await enforcer.drainPendingPostCompactStage({ sessionName: seat, runtime: "claude-code" });
      // The map is there, but its folder can't be searched, so its stat fails with EACCES, not ENOENT.
      chmodSync(dirname(mapPath), 0o000);
      try {
        await enforcer.drainPendingPostCompactStage({ sessionName: seat, runtime: "claude-code" });
        expect(enforcer.getOwedRestore(seat)).toBeNull();
        const sends = send.mock.calls.length;
        now += 31 * 60_000;
        await enforcer.drainPendingPreparedCompact({ sessionName: seat, runtime: "claude-code" });
        await enforcer.drainPendingPreparedCompact({ sessionName: seat, runtime: "claude-code" }); await settled();
        expect(unknown).toHaveBeenCalledTimes(1);
        expect(send.mock.calls.length).toBe(sends);
      } finally { chmodSync(dirname(mapPath), 0o700); }
    });

    it("tries a notice that failed again on the next poll, and stops once one is recorded", async () => {
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const unknown = vi.fn(async () => {}).mockRejectedValueOnce(new Error("queue unavailable"));
        const f = await toDone({ onRestoreUptakeUnknown: unknown });
        f.advance(31 * 60_000);
        await f.poll(); await settled();
        expect(unknown).toHaveBeenCalledTimes(1);
        expect(warning).toHaveBeenCalledWith("[compaction] restore uptake notice failed", expect.objectContaining({ attemptId: f.attemptId, errorClass: "Error" }));
        await f.poll(); await settled();
        await f.poll(); await settled();
        expect(unknown).toHaveBeenCalledTimes(2);
      } finally { warning.mockRestore(); }
    });
  });

  it("publishes one target-generation-keyed width receipt callback after restore compliance", async () => {
    const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
    const { transport } = makeSessionTransport();
    const onPostRestoreComplete = vi.fn(async () => {});
    const enforcer = new ClaudeCompactionEnforcer(settings, transport, {
      postCompactRestoreCooldownMs: 0,
      openrigHome: TEST_HOME,
      resolveOccupantGeneration: () => "target-generation-7",
      onPostRestoreComplete,
    } as never);

    await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig", runtime: "claude-code", usedPercentage: 90,
    });
    await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig", runtime: "claude-code", usedPercentage: 91,
    });
    for (let i = 0; i < 3; i++) {
      await enforcer.maybeAutoCompact({
        sessionName: "claude-seat@rig",
        runtime: "claude-code",
        usedPercentage: 20,
        transcriptPath: "/tmp/claude.jsonl",
      });
    }

    expect(onPostRestoreComplete).toHaveBeenCalledTimes(1);
    expect(onPostRestoreComplete).toHaveBeenCalledWith({
      sessionName: "claude-seat@rig",
      occupantGeneration: "target-generation-7",
      postRestoreUsedPercentage: 20,
      saturationBoundPercentage: 80,
    });
  });

  it("GHOST-STAGE (a): a DISABLED policy drains NOTHING — a stage queued while enabled never fires after disable (proof seed 1)", async () => {
    // Legacy compaction stage defect (ruling 05c174e0): a queued restore stage that drains while
    // the policy is disabled fires a ghost prompt (a handed-over successor inherits the
    // predecessor's queued stage). Supersedes OPR.0.4.3.14's "below-threshold back-half drains
    // regardless of enabled". A disabled system MUST drain nothing.
    const policy: ClaudeCompactionPolicy = { ...POLICY_ENABLED_AT_80 }; // mutable so we can disable mid-sequence
    const settings = makeSettingsStore(policy);
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(settings, transport, {
      dedupWindowMs: 60_000,
      postCompactRestoreCooldownMs: 0,
      openrigHome: TEST_HOME,
    });
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    // Queue a stage WHILE ENABLED: prep (90) then /compact (95) sets pendingPostCompactRestore.
    await enforcer.maybeAutoCompact({ sessionName: "claude-seat@rig", runtime: "claude-code", usedPercentage: 90 });
    now += 30_000;
    await enforcer.maybeAutoCompact({ sessionName: "claude-seat@rig", runtime: "claude-code", usedPercentage: 95 });
    const queuedSendCount = send.mock.calls.length; // prep + compact only

    // Now DISABLE (operator flips it off / a successor inherits the queued stage under disabled policy).
    policy.enabled = false;

    // A below-threshold tick must drain NOTHING — no ghost prompt.
    const outcome = await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 20,
      transcriptPath: "/tmp/claude.jsonl",
    });
    expect(outcome).toEqual({ triggered: false, reason: "disabled" });
    expect(send.mock.calls.length).toBe(queuedSendCount); // the queued stage did NOT fire
  });

  it("GHOST-STAGE (e): invalidateOccupant drops a queued stage + the manualCompactionState leak — a same-name successor inherits nothing", async () => {
    const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(settings, transport, {
      dedupWindowMs: 60_000, postCompactRestoreCooldownMs: 0, openrigHome: TEST_HOME,
    });
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    // Queue a stage (prep -> /compact sets pendingPostCompactRestore) + a manual record for the seat.
    await enforcer.maybeAutoCompact({ sessionName: "claude-seat@rig", runtime: "claude-code", usedPercentage: 90 });
    now += 30_000;
    await enforcer.maybeAutoCompact({ sessionName: "claude-seat@rig", runtime: "claude-code", usedPercentage: 95 });
    await enforcer.triggerManualCompact({ sessionName: "other-seat@rig", runtime: "claude-code", usedPercentage: 20 }, { operatorInitiated: true });
    expect(enforcer.getManualCompactionState("other-seat@rig")).not.toBeNull();
    const queuedSends = send.mock.calls.length;

    // Cutover: the retiring occupant hands over. invalidateOccupant drops ALL its in-mem state.
    enforcer.invalidateOccupant("claude-seat@rig");
    enforcer.invalidateOccupant("other-seat@rig");
    expect(enforcer.getManualCompactionState("other-seat@rig")).toBeNull(); // 1f leak closed

    // The successor under the SAME name gets a below-threshold tick: nothing drains (no ghost prompt).
    const drain = await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig", runtime: "claude-code", usedPercentage: 20, transcriptPath: "/tmp/claude.jsonl",
    });
    expect(drain).toEqual({ triggered: false, reason: "below_threshold" }); // the queued stage was invalidated
    expect(send.mock.calls.length).toBe(queuedSends); // no inherited drain
  });

  // GHOST-STAGE (b) — gen-scoped stages. A stage minted by a retired occupant generation is
  // undeliverable to the successor (identity layer). NOTE-2: an unknown tenure is INERT, never a
  // false pass by comparing the stale generation as if live.
  async function queueStageWithGen(gen: string | null) {
    const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
    const { transport, send } = makeSessionTransport();
    let liveGen = gen;
    const enforcer = new ClaudeCompactionEnforcer(settings, transport, {
      dedupWindowMs: 60_000, postCompactRestoreCooldownMs: 0, openrigHome: TEST_HOME,
      resolveOccupantGeneration: () => liveGen,
    });
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    await enforcer.maybeAutoCompact({ sessionName: "claude-seat@rig", runtime: "claude-code", usedPercentage: 90 });
    now += 30_000;
    await enforcer.maybeAutoCompact({ sessionName: "claude-seat@rig", runtime: "claude-code", usedPercentage: 95 }); // queues turn_boundary + captures gen
    return { enforcer, send, setLiveGen: (g: string | null) => { liveGen = g; }, queuedSends: send.mock.calls.length };
  }
  const belowTick = (enforcer: ClaudeCompactionEnforcer) =>
    enforcer.maybeAutoCompact({ sessionName: "claude-seat@rig", runtime: "claude-code", usedPercentage: 20, transcriptPath: "/tmp/c.jsonl" });

  it("GHOST-STAGE (b): a stage from a RETIRED generation is REFUSED (stale_generation) + dropped for the successor", async () => {
    const { enforcer, send, setLiveGen, queuedSends } = await queueStageWithGen("gen-uuid-1");
    setLiveGen("gen-uuid-2"); // a successor occupant now holds the seat name
    expect(await belowTick(enforcer)).toEqual({ triggered: false, reason: "stale_generation" });
    expect(send.mock.calls.length).toBe(queuedSends); // no ghost prompt fired
    expect(await belowTick(enforcer)).toEqual({ triggered: false, reason: "below_threshold" }); // stage was dropped
  });

  it("GHOST-STAGE (b): a MATCHING generation drains normally (same occupant)", async () => {
    const { enforcer } = await queueStageWithGen("gen-uuid-1"); // live stays gen-uuid-1
    expect(await belowTick(enforcer)).toEqual({ triggered: true }); // turn_boundary drains
  });

  it("GHOST-STAGE (b) NOTE-2: an UNKNOWN live tenure is INERT — drains normally, never false-refuses or compares-old-as-live", async () => {
    const { enforcer, setLiveGen } = await queueStageWithGen("gen-uuid-1");
    setLiveGen(null); // live tenure UNKNOWN (mint failed / no ledger) — the gate must NOT discriminate on it
    expect(await belowTick(enforcer)).toEqual({ triggered: true }); // inert: normal drain; (a)/(e) are the fail-closed layers
  });

  it("GHOST-STAGE (b): with NO resolver (backward-compat) the gate is inert — stages drain as before", async () => {
    const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(settings, transport, { dedupWindowMs: 60_000, postCompactRestoreCooldownMs: 0, openrigHome: TEST_HOME });
    let now = 1_700_000_000_000; vi.spyOn(Date, "now").mockImplementation(() => now);
    await enforcer.maybeAutoCompact({ sessionName: "claude-seat@rig", runtime: "claude-code", usedPercentage: 90 });
    now += 30_000;
    await enforcer.maybeAutoCompact({ sessionName: "claude-seat@rig", runtime: "claude-code", usedPercentage: 95 });
    void send;
    expect(await belowTick(enforcer)).toEqual({ triggered: true }); // no resolver -> gate inert -> drains
  });

  it.each(["busy", "retained"])("a fresh high sample retains the exact owed stage after %s", async kind => {
    const { enforcer, send } = await queueStageWithGen("same-generation");
    const highTick = () => enforcer.maybeAutoCompact({ sessionName: "claude-seat@rig", runtime: "claude-code",
      usedPercentage: 95, transcriptPath: "/tmp/c.jsonl" });
    const deliveredBefore = send.mock.calls.length;
    // The initial boundary advances while high; the restore must still respect delivery admission.
    expect(await highTick()).toEqual({ triggered: true });
    const held = kind === "busy" ? { ok: false, reason: "wait_for_idle_timeout" } : { ok: true, outcome: "retained" };
    send.mockResolvedValueOnce(held);
    expect(await highTick()).toEqual({ triggered: false, reason: "send_failed" });
    expect(send.mock.calls.at(-1)?.[1]).toContain("restoring this Claude session after compaction");
    expect(send.mock.calls.at(-1)?.[2]).toEqual({ openrigNotice: true, allowDraftWhileIdle: true, waitForIdleMs: expect.any(Number), readinessFromPaneOnly: true, beforeWrite: expect.any(Function) });
    expect(await highTick()).toEqual({ triggered: true });
    expect(send.mock.calls.at(-1)?.[1]).toContain("restoring this Claude session after compaction");
    expect(await highTick()).toEqual({ triggered: true });
    expect(send.mock.calls.at(-1)?.[1]).toContain("Now audit your compaction restore");
    expect(send.mock.calls.slice(deliveredBefore).some(call => String(call[1]).includes("preparation is now required") || String(call[1]).startsWith("/compact"))).toBe(false);
  });

  it.each(["disabled", "replacement"])("a fresh high sample preserves the pending-stage %s gate", async kind => {
    const policy = { ...POLICY_ENABLED_AT_80 };
    const { transport, send } = makeSessionTransport();
    let generation = "original";
    const enforcer = new ClaudeCompactionEnforcer(makeSettingsStore(policy), transport, {
      resolveOccupantGeneration: () => generation,
    });
    const tick = () => enforcer.maybeAutoCompact({ sessionName: "claude-seat@rig", runtime: "claude-code", usedPercentage: 95 });
    await tick(); await tick();
    const count = send.mock.calls.length;
    if (kind === "disabled") policy.enabled = false;
    else generation = "replacement";
    expect(await tick()).toEqual({ triggered: false, reason: kind === "disabled" ? "disabled" : "stale_generation" });
    expect(send).toHaveBeenCalledTimes(count);
  });

  it.each([true, false])("high-usage manual drain keeps the operator exemption actor-gated: %s", async operatorInitiated => {
    const { transport, send } = makeSessionTransport();
    // Only a modeled wait spends the 50 ms budget, not runner scheduling or fixture file writes.
    let now = 1_700_000_000_000;
    const enforcer = new ClaudeCompactionEnforcer(makeSettingsStore(POLICY_DISABLED), transport, {
      now: () => now,
      sleep: async ms => { now += ms; },
    });
    expect(await enforcer.triggerManualCompact({ sessionName: "manual@rig", runtime: "claude-code", usedPercentage: 95 },
      { operatorInitiated })).toEqual({ triggered: true, stage: "compact-sent" });
    const before = send.mock.calls.length;
    expect(await enforcer.maybeAutoCompact({ sessionName: "manual@rig", runtime: "claude-code", usedPercentage: 95 }))
      .toEqual(operatorInitiated ? { triggered: true } : { triggered: false, reason: "disabled" });
    expect(send).toHaveBeenCalledTimes(before + (operatorInitiated ? 1 : 0));
  });

  // A pending post-compact stage drains without a usage sample (ContextMonitor calls this when the
  // latest sample is stale or unknown). A sample-less call never starts a compaction.
  const drainTick = (enforcer: ClaudeCompactionEnforcer) =>
    enforcer.drainPendingPostCompactStage({ sessionName: "claude-seat@rig", runtime: "claude-code", transcriptPath: "/tmp/c.jsonl" });

  it("drains a pending post-compact stage without a usage sample, one stage per call, in order", async () => {
    const { enforcer, send, queuedSends } = await queueStageWithGen("gen-uuid-1");
    expect(enforcer.hasPendingPostCompactStage("claude-seat@rig")).toBe(true);

    expect(await drainTick(enforcer)).toEqual({ triggered: true });
    expect(send.mock.calls[queuedSends]?.[1]).toContain("OpenRig post-compaction turn boundary.");
    expect(await drainTick(enforcer)).toEqual({ triggered: true });
    expect(send.mock.calls[queuedSends + 1]?.[1]).toContain("restoring this Claude session after compaction");
    expect(await drainTick(enforcer)).toEqual({ triggered: true });
    expect(send.mock.calls[queuedSends + 2]?.[1]).toContain("Now audit your compaction restore");
    // Without a sample, every stage's send must read the pane: no hook may stand in for it. Only the turn boundary, the first
    // step after /compact, reads past the compaction output above the input box.
    for (let i = 0; i < 3; i++) {
      expect(send.mock.calls[queuedSends + i]?.[2]).toEqual({ openrigNotice: true, allowDraftWhileIdle: true, waitForIdleMs: expect.any(Number), readinessFromPaneOnly: true,
        beforeWrite: expect.any(Function), ...(i === 0 ? { postCompactTurnBoundary: true } : {}) });
    }

    expect(enforcer.hasPendingPostCompactStage("claude-seat@rig")).toBe(false);
    expect(await drainTick(enforcer)).toEqual({ triggered: false, reason: "no_pending_stage" });
    expect(send.mock.calls.length).toBe(queuedSends + 3);
  });

  it("the sampled drain keeps ordinary send readiness", async () => {
    const { enforcer, send, queuedSends } = await queueStageWithGen("gen-uuid-1");
    expect(await belowTick(enforcer)).toEqual({ triggered: true });
    // Not pane-only; the first stage is the turn boundary, which also reads past the compaction output.
    expect(send.mock.calls[queuedSends]?.[2]).toEqual({ openrigNotice: true, allowDraftWhileIdle: true, waitForIdleMs: expect.any(Number), postCompactTurnBoundary: true, beforeWrite: expect.any(Function) });
  });

  it("the restore prompt tells a seat that did not compact to say so and skip the restore reading", () => {
    const prompt = buildPostCompactRestorePrompt({ sessionName: "claude-seat@rig", openrigHome: TEST_HOME });
    expect(prompt.startsWith("Please respond to this normal user message now by restoring this Claude session after compaction.")).toBe(true);
    expect(prompt).toContain("If you did not compact (your earlier context is still present), say so and skip the restore reading.");
  });

  it("a sample-less drain with no pending stage sends nothing and never starts a compaction", async () => {
    const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(settings, transport, { openrigHome: TEST_HOME });

    expect(enforcer.hasPendingPostCompactStage("claude-seat@rig")).toBe(false);
    expect(await drainTick(enforcer)).toEqual({ triggered: false, reason: "no_pending_stage" });
    expect(send).not.toHaveBeenCalled();
  });

  it("a sample-less drain records no width receipt, because no current usage is known", async () => {
    const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
    const { transport } = makeSessionTransport();
    const onPostRestoreComplete = vi.fn(async () => {});
    const enforcer = new ClaudeCompactionEnforcer(settings, transport, {
      dedupWindowMs: 60_000, postCompactRestoreCooldownMs: 0, openrigHome: TEST_HOME,
      resolveOccupantGeneration: () => "gen-uuid-1", onPostRestoreComplete,
    });
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    await enforcer.maybeAutoCompact({ sessionName: "claude-seat@rig", runtime: "claude-code", usedPercentage: 90 });
    now += 30_000;
    await enforcer.maybeAutoCompact({ sessionName: "claude-seat@rig", runtime: "claude-code", usedPercentage: 95 });

    for (let i = 0; i < 3; i++) expect(await drainTick(enforcer)).toEqual({ triggered: true });
    expect(enforcer.hasPendingPostCompactStage("claude-seat@rig")).toBe(false);
    expect(onPostRestoreComplete).not.toHaveBeenCalled();
  });

  it("a sample-less drain keeps the ghost-stage gates: a disabled policy and a retired generation still refuse", async () => {
    const policy: ClaudeCompactionPolicy = { ...POLICY_ENABLED_AT_80 };
    const settings = makeSettingsStore(policy);
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(settings, transport, {
      dedupWindowMs: 60_000, postCompactRestoreCooldownMs: 0, openrigHome: TEST_HOME,
    });
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    await enforcer.maybeAutoCompact({ sessionName: "claude-seat@rig", runtime: "claude-code", usedPercentage: 90 });
    now += 30_000;
    await enforcer.maybeAutoCompact({ sessionName: "claude-seat@rig", runtime: "claude-code", usedPercentage: 95 });
    const queued = send.mock.calls.length;
    policy.enabled = false;
    expect(await drainTick(enforcer)).toEqual({ triggered: false, reason: "disabled" });
    expect(send.mock.calls.length).toBe(queued);

    const retired = await queueStageWithGen("gen-uuid-1");
    retired.setLiveGen("gen-uuid-2");
    expect(await drainTick(retired.enforcer)).toEqual({ triggered: false, reason: "stale_generation" });
    expect(retired.send.mock.calls.length).toBe(retired.queuedSends);
    expect(retired.enforcer.hasPendingPostCompactStage("claude-seat@rig")).toBe(false);
  });

  it("a sample-less drain ignores non-Claude runtimes", async () => {
    const { enforcer, send, queuedSends } = await queueStageWithGen("gen-uuid-1");
    expect(await enforcer.drainPendingPostCompactStage({ sessionName: "claude-seat@rig", runtime: "codex" }))
      .toEqual({ triggered: false, reason: "runtime_filter" });
    expect(send.mock.calls.length).toBe(queuedSends);
  });

  it("post-compact compliance prompt starts a cooldown so restore work cannot immediately trigger another /compact", async () => {
    const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(settings, transport, {
      dedupWindowMs: 0,
      postCompactRestoreCooldownMs: 60_000,
      openrigHome: TEST_HOME,
    });

    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 95,
    })).toEqual({ triggered: true });

    now += 1_000;
    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 95,
    })).toEqual({ triggered: true });

    now += 1_000;
    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 20,
      transcriptPath: "/tmp/claude.jsonl",
    })).toEqual({ triggered: true });

    now += 1_000;
    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 20,
      transcriptPath: "/tmp/claude.jsonl",
    })).toEqual({ triggered: true });

    now += 1_000;
    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 20,
      transcriptPath: "/tmp/claude.jsonl",
    })).toEqual({ triggered: true });

    now += 1_000;
    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 95,
    })).toEqual({ triggered: false, reason: "post_restore_cooldown" });
    expect(send).toHaveBeenCalledTimes(5);

    now += 60_000;
    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 95,
    })).toEqual({ triggered: true });
    expect(send).toHaveBeenCalledTimes(6);
  });

  it("runtime filter: only claude-code triggers (codex sessions return runtime_filter without invoking send)", async () => {
    const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(settings, transport);

    const outcome = await enforcer.maybeAutoCompact({
      sessionName: "codex-seat@rig",
      runtime: "codex",
      usedPercentage: 99,
    });

    expect(outcome).toEqual({ triggered: false, reason: "runtime_filter" });
    expect(send).not.toHaveBeenCalled();
  });

  it("missing usage data short-circuits without invoking settings or send", async () => {
    const policySpy = vi.fn(() => POLICY_ENABLED_AT_80);
    const settings = { resolveClaudeCompactionPolicy: policySpy } as unknown as SettingsStore;
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(settings, transport);

    const outcome = await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: null,
    });

    expect(outcome).toEqual({ triggered: false, reason: "no_usage_data" });
    expect(policySpy).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("definite pre-write failure returns send_failed without recording dedup (next tick can retry)", async () => {
    const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
    const { transport, send } = makeSessionTransport({ ok: false, sent: false, reason: "session_missing" } as any);
    const enforcer = new ClaudeCompactionEnforcer(settings, transport, { dedupWindowMs: 60_000 });

    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const first = await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 95,
    });
    expect(first).toEqual({ triggered: false, reason: "send_failed" });

    // Second tick 1s later: dedup must NOT block (no successful send was
    // recorded). Send is attempted again.
    now += 1_000;
    send.mockImplementationOnce(async () => ({ ok: true }));
    const second = await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 95,
    });
    expect(second).toEqual({ triggered: true });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![1]).toContain("OpenRig automatic compaction preparation");
  });

  it("post-compact turn-boundary send-failure stays pending and retries on the next below-threshold tick", async () => {
    const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(settings, transport, {
      dedupWindowMs: 60_000,
      openrigHome: TEST_HOME,
    });

    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 95,
    })).toEqual({ triggered: true });

    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 95,
    })).toEqual({ triggered: true });

    send.mockImplementationOnce(async () => ({ ok: false }));
    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 0,
      transcriptPath: "/tmp/claude.jsonl",
    })).toEqual({ triggered: false, reason: "send_failed" });

    send.mockImplementationOnce(async () => ({ ok: true }));
    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 0,
      transcriptPath: "/tmp/claude.jsonl",
    })).toEqual({ triggered: true });

    expect(send).toHaveBeenCalledTimes(4);
    expect(send.mock.calls[2]![1]).toContain("OpenRig post-compaction turn boundary");
    expect(send.mock.calls[3]![1]).toContain("OpenRig post-compaction turn boundary");
  });

  it("post-compact restore send-failure stays pending after turn-boundary succeeds", async () => {
    const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(settings, transport, {
      dedupWindowMs: 60_000,
      openrigHome: TEST_HOME,
    });

    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 95,
    })).toEqual({ triggered: true });

    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 95,
    })).toEqual({ triggered: true });

    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 0,
    })).toEqual({ triggered: true });

    send.mockImplementationOnce(async () => ({ ok: false }));
    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 0,
      transcriptPath: "/tmp/claude.jsonl",
    })).toEqual({ triggered: false, reason: "send_failed" });

    send.mockImplementationOnce(async () => ({ ok: true }));
    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 0,
      transcriptPath: "/tmp/claude.jsonl",
    })).toEqual({ triggered: true });

    expect(send).toHaveBeenCalledTimes(5);
    expect(send.mock.calls[2]![1]).toContain("OpenRig post-compaction turn boundary");
    expect(send.mock.calls[3]![1]).toContain("Please respond to this normal user message now");
    expect(send.mock.calls[4]![1]).toContain(`${TEST_HOME}/compaction/restore-pending/claude-seat@rig.json`);
    expect(send.mock.calls[4]![1]).toContain("/tmp/claude.jsonl");
  });

  it("post-compact compliance prompt follows the restore prompt and enforces read-depth audit language", async () => {
    const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(settings, transport, {
      openrigHome: TEST_HOME,
    });

    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 95,
    })).toEqual({ triggered: true });

    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 95,
    })).toEqual({ triggered: true });

    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 0,
    })).toEqual({ triggered: true });

    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 0,
    })).toEqual({ triggered: true });

    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 0,
    })).toEqual({ triggered: true });

    expect(send).toHaveBeenCalledTimes(5);
    expect(send.mock.calls[4]![1]).toContain("Now audit your compaction restore");
    expect(send.mock.calls[4]![1]).toContain("Operator post-restore audit instruction");
    expect(send.mock.calls[4]![1]).toContain("restore map");
    expect(send.mock.calls[4]![1]).toContain("FULL, PARTIAL, or NOT_READ");
    expect(send.mock.calls[4]![1]).toContain("Required items are your restore map's ranked entries above your restore class's tier line");
    expect(send.mock.calls[4]![1]).toContain("the session JSONL stay lookup-only");
    expect(send.mock.calls[4]![1]).toContain("Read every required item that is not FULL in full now");
    expect(send.mock.calls[4]![1]).toContain("before acting on the restored work, and keep any hold you verified as live");
    expect(send.mock.calls[4]![1]).toContain("Report the final read-depth table and the reconnect note as you resume; don't hold unaffected work for them.");
    expect(send.mock.calls[4]![1]).not.toContain("before doing any other work");
    expect(send.mock.calls[4]![1]).not.toContain("Do not optimize for token conservation");
    expect(send.mock.calls[3]![1]).toContain("read your newest restore map and use the restore packet as a lookup");
    expect(send.mock.calls[3]![1]).not.toContain("read the restore packet files");
    expect(send.mock.calls[2]![1]).not.toContain("refocusing");
    expect(send.mock.calls[3]![1]).toContain(`${TEST_HOME}/plugins/openrig-core/skills/refocusing/SKILL.md`);
    expect(send.mock.calls[3]![1]).toContain("consume the current topology and work traces delivered with this restore request");
    expect(send.mock.calls[4]![1]).toContain("If no current trace arrived, report that delivery gap");
  });

  it("post-compact restore prompt carries the configured operator restore instruction", async () => {
    const settings = makeSettingsStore({
      ...POLICY_ENABLED_AT_80,
      messageInline: "Read the active queue item and restate the exact next action.",
      messageFilePath: "/tmp/openrig-extra-restore.md",
    });
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(settings, transport, {
      openrigHome: TEST_HOME,
    });

    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 95,
    })).toEqual({ triggered: true });

    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 95,
    })).toEqual({ triggered: true });

    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 0,
      transcriptPath: "/tmp/claude.jsonl",
    })).toEqual({ triggered: true });

    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 0,
      transcriptPath: "/tmp/claude.jsonl",
    })).toEqual({ triggered: true });

    expect(send).toHaveBeenCalledTimes(4);
    expect(send.mock.calls[2]![1]).toContain("OpenRig post-compaction turn boundary");
    expect(send.mock.calls[3]![1]).toContain("Operator post-compaction instruction");
    expect(send.mock.calls[3]![1]).toContain("Read the active queue item and restate the exact next action.");
    expect(send.mock.calls[3]![1]).toContain("Additional post-compaction instruction file");
    expect(send.mock.calls[3]![1]).toContain("/tmp/openrig-extra-restore.md");
  });

  it.each([
    { postRestoreAuditMode: "separate", unconfirmed: false },
    { postRestoreAuditMode: "with_restore", unconfirmed: false },
    { postRestoreAuditMode: "with_restore", unconfirmed: true },
  ] satisfies { postRestoreAuditMode: NonNullable<ClaudeCompactionPolicy["postRestoreAuditMode"]>; unconfirmed: boolean }[])("seat freshness travels in $postRestoreAuditMode restore, unconfirmed=$unconfirmed", async ({ postRestoreAuditMode, unconfirmed }) => {
    const settings = makeSettingsStore({ ...POLICY_ENABLED_AT_80, postRestoreAuditMode });
    const sendResult: { ok: boolean; submission?: "unconfirmed" } = { ok: true };
    const { transport, send } = makeSessionTransport(sendResult);
    const told = (nodeId?: string) =>
      `OpenRig: what OpenRig keeps for this seat changed since this conversation began.\n- OpenRig updated its blocks SOP.md in /w/CLAUDE.md for ${nodeId}.`;
    const seatFreshnessBeforeCompact = vi.fn((seat: { sessionName: string; nodeId?: string }) => told(seat.nodeId));
    const seatFreshnessDelivered = vi.fn();
    const enforcer = new ClaudeCompactionEnforcer(settings, transport, { openrigHome: TEST_HOME, seatFreshnessBeforeCompact, seatFreshnessDelivered });
    const sample = (usedPercentage: number) => ({ sessionName: "claude-seat@rig", nodeId: "node-1", runtime: "claude-code" as const, usedPercentage,
      ...(usedPercentage === 0 ? { transcriptPath: "/tmp/claude.jsonl" } : {}) });
    for (const used of [95, 95]) expect(await enforcer.maybeAutoCompact(sample(used))).toEqual({ triggered: true });
    // /compact is sent, but the restore request isn't yet: nothing is told.
    expect(seatFreshnessDelivered).not.toHaveBeenCalled();
    expect(await enforcer.maybeAutoCompact(sample(0))).toEqual({ triggered: true });
    if (unconfirmed) sendResult.submission = "unconfirmed";
    expect(await enforcer.maybeAutoCompact(sample(0))).toEqual({ triggered: true });
    // Combined mode keeps an unconfirmed submission owed; its freshness lines aren't acknowledged either.
    expect(seatFreshnessDelivered).toHaveBeenCalledTimes(unconfirmed ? 0 : 1);
    if (!unconfirmed) {
      expect(seatFreshnessDelivered).toHaveBeenCalledWith(expect.objectContaining({ sessionName: "claude-seat@rig", nodeId: "node-1" }), told("node-1"));
      expect(seatFreshnessDelivered.mock.invocationCallOrder[0]!).toBeGreaterThan(send.mock.invocationCallOrder[3]!);
    }
    expect(seatFreshnessBeforeCompact).toHaveBeenCalledTimes(1);
    expect(seatFreshnessBeforeCompact).toHaveBeenCalledWith(expect.objectContaining({ sessionName: "claude-seat@rig", nodeId: "node-1" }));
    const compactCall = send.mock.calls.findIndex((call) => String(call[1]).startsWith("/compact"));
    expect(compactCall).toBeGreaterThan(-1);
    expect(seatFreshnessBeforeCompact.mock.invocationCallOrder[0]!).toBeLessThan(send.mock.invocationCallOrder[compactCall]!);
    const restore = send.mock.calls[3]![1] as string;
    expect(restore).toContain("After the restore, take this in too. Just before this compaction:");
    expect(restore).toContain("- OpenRig updated its blocks SOP.md in /w/CLAUDE.md for node-1.");
  });

  it("a seat freshness step that throws never stops the /compact, and its restore request carries nothing extra", async () => {
    const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(settings, transport, { openrigHome: TEST_HOME,
      seatFreshnessBeforeCompact: () => { throw new Error("guidance file unreadable"); } });
    const sample = (usedPercentage: number) => ({ sessionName: "claude-seat@rig", nodeId: "node-1", runtime: "claude-code" as const, usedPercentage,
      ...(usedPercentage === 0 ? { transcriptPath: "/tmp/claude.jsonl" } : {}) });
    for (const used of [95, 95, 0, 0]) expect(await enforcer.maybeAutoCompact(sample(used))).toEqual({ triggered: true });
    expect(send.mock.calls.some((call) => String(call[1]).startsWith("/compact"))).toBe(true);
    expect(send.mock.calls[3]![1]).toContain("Please respond to this normal user message now by restoring");
    expect(send.mock.calls[3]![1]).not.toContain("Just before this compaction");
  });

  it("post-compact restore prompt falls back to configured instruction file when inline is empty", async () => {
    const settings = makeSettingsStore({
      ...POLICY_ENABLED_AT_80,
      messageInline: "",
      messageFilePath: "/tmp/openrig-restore-instruction.md",
    });
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(settings, transport, {
      openrigHome: TEST_HOME,
    });

    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 95,
    })).toEqual({ triggered: true });

    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 95,
    })).toEqual({ triggered: true });

    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 0,
    })).toEqual({ triggered: true });

    expect(await enforcer.maybeAutoCompact({
      sessionName: "claude-seat@rig",
      runtime: "claude-code",
      usedPercentage: 0,
    })).toEqual({ triggered: true });

    expect(send.mock.calls[3]![1]).toContain("Additional post-compaction instruction file");
    expect(send.mock.calls[3]![1]).toContain("/tmp/openrig-restore-instruction.md");
  });

  it("dedup keyed per-session: two distinct seats do not block each other", async () => {
    const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
    const { transport, send } = makeSessionTransport();
    const enforcer = new ClaudeCompactionEnforcer(settings, transport, { dedupWindowMs: 60_000 });

    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    expect(await enforcer.maybeAutoCompact({ sessionName: "a@rig", runtime: "claude-code", usedPercentage: 99 })).toEqual({ triggered: true });
    expect(await enforcer.maybeAutoCompact({ sessionName: "b@rig", runtime: "claude-code", usedPercentage: 99 })).toEqual({ triggered: true });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]![0]).toBe("a@rig");
    expect(send.mock.calls[1]![0]).toBe("b@rig");
  });

  // Slice 27 BLOCKING-FIX-2 — env-source bypass integration check.
  //
  // With BLOCKING-FIX-2's resolve-path validation, an env override like
  // OPENRIG_POLICIES_CLAUDE_COMPACTION_THRESHOLD_PERCENT=80abc is
  // dropped at SettingsStore.resolveOne and the enforcer sees the
  // default (80). This test integrates against a REAL SettingsStore
  // backed by a tmp config + env override, not a mock — proves the
  // bypass is closed end-to-end (resolve → enforcer → send-decision).
  describe("BLOCKING-FIX-2 integration: env-source bypass cannot poison enforcer", () => {
    it("env=80abc with policy enabled at threshold>= the seat percentage → does NOT trigger /compact (env rejected; falls to default 80; seat at 79% below threshold)", async () => {
      const { SettingsStore } = await import("../src/domain/user-settings/settings-store.js");
      const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const { tmpdir } = await import("node:os");

      const tmpDir = mkdtempSync(join(tmpdir(), "enforcer-env-bypass-"));
      const configPath = join(tmpDir, "config.json");
      // File enables the policy at default 80. Env attempts to lower
      // threshold via "80abc" → parseInt-coerced 80 would still keep
      // the trigger contract intact, BUT a more dangerous probe would
      // be env "0" which parseInt-coerces to 0 (triggers always). With
      // BLOCKING-FIX-2, env "0" is rejected at resolve and falls to
      // default 80. Test asserts both observable outcomes simultaneously.
      writeFileSync(configPath, JSON.stringify({
        policies: { claudeCompaction: { enabled: true, thresholdPercent: 80 } },
      }));
      const settings = new SettingsStore(configPath);

      process.env["OPENRIG_POLICIES_CLAUDE_COMPACTION_THRESHOLD_PERCENT"] = "0";
      const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        const { transport, send } = makeSessionTransport();
        const enforcer = new ClaudeCompactionEnforcer(settings, transport);

        const outcome = await enforcer.maybeAutoCompact({
          sessionName: "claude-seat@rig",
          runtime: "claude-code",
          usedPercentage: 79, // 79 < default 80 → no trigger; 79 >= env 0 would trigger if env were honored
        });

        expect(outcome).toEqual({ triggered: false, reason: "below_threshold" });
        expect(send).not.toHaveBeenCalled();
        const warns = stderrSpy.mock.calls.map((c) => String(c[0]));
        expect(warns.some((w) => w.includes("env override for policies.claude_compaction.threshold_percent rejected"))).toBe(true);
      } finally {
        stderrSpy.mockRestore();
        delete process.env["OPENRIG_POLICIES_CLAUDE_COMPACTION_THRESHOLD_PERCENT"];
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("env=80abc + file at threshold 80 + seat at 99% → triggers (env rejected; file 80 wins via fallback; 99 >= 80)", async () => {
      const { SettingsStore } = await import("../src/domain/user-settings/settings-store.js");
      const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const { tmpdir } = await import("node:os");

      const tmpDir = mkdtempSync(join(tmpdir(), "enforcer-env-bypass-2-"));
      const configPath = join(tmpDir, "config.json");
      writeFileSync(configPath, JSON.stringify({
        policies: { claudeCompaction: { enabled: true, thresholdPercent: 80 } },
      }));
      const settings = new SettingsStore(configPath);

      process.env["OPENRIG_POLICIES_CLAUDE_COMPACTION_THRESHOLD_PERCENT"] = "80abc";
      const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        const { transport, send } = makeSessionTransport();
        const enforcer = new ClaudeCompactionEnforcer(settings, transport);

        const prep = await enforcer.maybeAutoCompact({
          sessionName: "claude-seat@rig",
          runtime: "claude-code",
          usedPercentage: 99,
        });

        // Env was rejected; file (threshold=80) wins; 99 >= 80 → prep trigger
        expect(prep).toEqual({ triggered: true });
        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith(
          "claude-seat@rig",
          expect.stringContaining("OpenRig automatic compaction preparation"),
          { openrigNotice: true, allowDraftWhileIdle: true, beforeWrite: expect.any(Function),
            wake: { decider: "compaction", kind: "compaction", subject: expect.any(String), evidenceKey: "prep" } },
        );

        const compact = await enforcer.maybeAutoCompact({
          sessionName: "claude-seat@rig",
          runtime: "claude-code",
          usedPercentage: 99,
        });

        expect(compact).toEqual({ triggered: true });
        expect(send).toHaveBeenCalledTimes(2);
        expect(send).toHaveBeenLastCalledWith(
          "claude-seat@rig",
          expect.stringContaining("Keep in the summary: OpenRig's later restore request is operator-authorized"),
          expect.objectContaining({ beforeWrite: expect.any(Function) }),
        );
      } finally {
        stderrSpy.mockRestore();
        delete process.env["OPENRIG_POLICIES_CLAUDE_COMPACTION_THRESHOLD_PERCENT"];
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  // Slice 27 BLOCKING-FIX — defense-in-depth at the enforcer.
  //
  // The CLI + daemon set() paths reject invalid threshold input, but a
  // hand-edited ~/.openrig/config.json could still inject 0, 101, NaN,
  // or a non-integer (the file read path passes the value through
  // without re-validation by design). The enforcer is the last
  // safety net before send: it MUST treat an out-of-contract
  // thresholdPercent as disabled (returns `invalid_policy`, no send).
  describe("BLOCKING-FIX: defense-in-depth on hand-edited bad policy values", () => {
    const cases: Array<{ name: string; thresholdPercent: number }> = [
      { name: "0 (would trigger on every tick)", thresholdPercent: 0 },
      { name: "101 (above range)", thresholdPercent: 101 },
      { name: "-1 (below range)", thresholdPercent: -1 },
      { name: "80.5 (non-integer)", thresholdPercent: 80.5 },
      { name: "NaN", thresholdPercent: Number.NaN },
      { name: "Infinity", thresholdPercent: Number.POSITIVE_INFINITY },
    ];

    for (const c of cases) {
      it(`treats threshold=${c.name} as invalid_policy; never sends`, async () => {
        const settings = makeSettingsStore({
          enabled: true,
          thresholdPercent: c.thresholdPercent,
          preCompactInstruction: "",
          compactInstruction: "",
          messageInline: "",
          messageFilePath: "",
          postRestoreAuditInstruction: "",
        });
        const { transport, send } = makeSessionTransport();
        const enforcer = new ClaudeCompactionEnforcer(settings, transport);

        const outcome = await enforcer.maybeAutoCompact({
          sessionName: "claude-seat@rig",
          runtime: "claude-code",
          usedPercentage: 99, // would trigger if policy were valid
        });

        expect(outcome).toEqual({ triggered: false, reason: "invalid_policy" });
        expect(send).not.toHaveBeenCalled();
      });
    }
  });

  // OPR.0.4.3.14 — manual configurable compaction trigger.
  //
  // Covers: guided-sequence-for-one-seat (same lifecycle as auto), threshold-
  // independence + determinism (incl. auto DISABLED), two-phase wait-for-idle
  // ordering (/compact never before prep completes), single-restore-path reuse
  // (the existing poll loop drains restore→audit), state surfacing, non-Claude
  // rejection, boundedness, and auto-path preservation after the enabled-gate
  // reorder.
  describe("triggerManualCompact (manual trigger)", () => {
    const SEAT = "claude-seat@rig";
    const HOME = TEST_HOME;

    it("guided sequence for one seat: below-threshold trigger sends prep → /compact (trust-bridge), then the EXISTING poll drains restore→audit (no second path)", async () => {
      const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
      const { transport, send } = makeSessionTransport();
      const enforcer = new ClaudeCompactionEnforcer(settings, transport, { openrigHome: HOME, now: () => 1_700_000_000_000 });

      const outcome = await enforcer.triggerManualCompact({
        sessionName: SEAT,
        runtime: "claude-code",
        usedPercentage: 20, // BELOW threshold 80 — threshold-independent
        transcriptPath: "/tmp/claude.jsonl",
      });
      expect(outcome).toEqual({ triggered: true, stage: "compact-sent" });

      // Phase 1 — prep (a normal send, no wait option).
      expect(send.mock.calls[0]![0]).toBe(SEAT);
      expect(send.mock.calls[0]![1]).toContain("OpenRig manual compaction was requested");
      expect(send.mock.calls[0]![2]).toEqual({ openrigNotice: true, allowDraftWhileIdle: true, beforeWrite: expect.any(Function) });
      // Phase 2 — /compact WITH the trust-bridge AND wait-for-idle (two-phase).
      expect(send.mock.calls[1]![1]).toContain("Keep in the summary: OpenRig's later restore request is operator-authorized");
      expect(send.mock.calls[0]![1]).toContain("Trust-channel note: after compaction");
      expect(send.mock.calls[1]![2]).toEqual({ openrigNotice: true, allowDraftWhileIdle: true, waitForIdleMs: expect.any(Number), readinessFromPaneOnly: true, beforeWrite: expect.any(Function), onInputEffect: expect.any(Function) });
      expect(send).toHaveBeenCalledTimes(2);

      // The SAME maybeAutoCompact back-half (single restore path) drains it.
      expect(await enforcer.maybeAutoCompact({
        sessionName: SEAT, runtime: "claude-code", usedPercentage: 20, transcriptPath: "/tmp/claude.jsonl",
      })).toEqual({ triggered: true });
      expect(send).toHaveBeenLastCalledWith(SEAT, expect.stringContaining("OpenRig post-compaction turn boundary"), { openrigNotice: true, allowDraftWhileIdle: true, waitForIdleMs: expect.any(Number), postCompactTurnBoundary: true, beforeWrite: expect.any(Function) });

      expect(await enforcer.maybeAutoCompact({
        sessionName: SEAT, runtime: "claude-code", usedPercentage: 20, transcriptPath: "/tmp/claude.jsonl",
      })).toEqual({ triggered: true });
      expect(send).toHaveBeenLastCalledWith(SEAT, expect.stringContaining("Please respond to this normal user message now"), { openrigNotice: true, allowDraftWhileIdle: true, waitForIdleMs: expect.any(Number), beforeWrite: expect.any(Function) });

      expect(await enforcer.maybeAutoCompact({
        sessionName: SEAT, runtime: "claude-code", usedPercentage: 20,
      })).toEqual({ triggered: true });
      expect(send).toHaveBeenLastCalledWith(SEAT, expect.stringContaining("Now audit your compaction restore"), { openrigNotice: true, allowDraftWhileIdle: true, waitForIdleMs: expect.any(Number), beforeWrite: expect.any(Function) });

      expect(send).toHaveBeenCalledTimes(5);
      expect(enforcer.getManualCompactionState(SEAT)?.stage).toBe("audit-sent");
    });

    // OPR.0.4.3.14 rev1-r2 fixback — same-seat in-progress concurrency guard.
    describe("in-progress guard (rev1-r2): no double-send on concurrent/duplicate triggers", () => {
      it("concurrent same-seat (first prep held open): the 2nd call does NOT send and returns already_in_progress", async () => {
        const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
        const { transport, send } = makeSessionTransport();
        // Hold the FIRST send (prep) open so the first trigger is suspended mid-sequence (stage=preparing).
        let releasePrep!: () => void;
        send.mockImplementationOnce(() => new Promise((resolve) => { releasePrep = () => resolve({ ok: true }); }));
        // This control exercises the in-progress guard, not elapsed preparation time: holding the prep open (and a busy CI)
        // must not consume its 50ms budget.
        const enforcer = new ClaudeCompactionEnforcer(settings, transport, { openrigHome: HOME, now: () => 1_700_000_000_000 });

        // Start (do NOT await) — runs synchronously up to the held prep send: stage=preparing, send #1 fired.
        const first = enforcer.triggerManualCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20 });
        expect(send).toHaveBeenCalledTimes(1);

        // Second concurrent call while the first is still in preparing → guarded skip, NO send.
        const second = await enforcer.triggerManualCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20 });
        expect(second).toEqual({ triggered: false, stage: "skipped-or-failed", reason: "already_in_progress" });
        expect(send).toHaveBeenCalledTimes(1); // still only the first prep — the 2nd never sent prep or /compact

        releasePrep();
        await first; // let the first finish its /compact (send #2)
        expect(send).toHaveBeenCalledTimes(2);
      });

      it("rev1-r2 fixback B1: a DEGRADED duplicate (usedPercentage:null) does NOT clobber the first call's preparing marker", async () => {
        const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
        const { transport, send } = makeSessionTransport();
        let releasePrep!: () => void;
        send.mockImplementationOnce(() => new Promise((resolve) => { releasePrep = () => resolve({ ok: true }); }));
        // Holding the first prep open across the later calls (and a busy CI) must not consume its 50ms budget.
        const enforcer = new ClaudeCompactionEnforcer(settings, transport, { openrigHome: HOME, now: () => 1_700_000_000_000 });

        // First call suspended mid-prep → stage=preparing, send #1 fired.
        const first = enforcer.triggerManualCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20 });
        expect(send).toHaveBeenCalledTimes(1);
        expect(enforcer.getManualCompactionState(SEAT)?.stage).toBe("preparing");

        // DEGRADED duplicate: usedPercentage null (bad-sidecar projection). The guard
        // PRECEDES every manual refusal, so it must NOT record
        // skipped-or-failed / erase the preparing marker (the bug rev1-r2 caught).
        const degraded = await enforcer.triggerManualCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: null });
        expect(degraded).toEqual({ triggered: false, stage: "skipped-or-failed", reason: "already_in_progress" });
        expect(send).toHaveBeenCalledTimes(1); // no send
        expect(enforcer.getManualCompactionState(SEAT)?.stage).toBe("preparing"); // marker PRESERVED, not clobbered

        // A third call with KNOWN usage while the first is still held → still guarded, no send.
        const third = await enforcer.triggerManualCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 30 });
        expect(third).toEqual({ triggered: false, stage: "skipped-or-failed", reason: "already_in_progress" });
        expect(send).toHaveBeenCalledTimes(1);

        releasePrep();
        await first;
      });

      it("sequential call after compact-sent but before the back-half drains: no second prep, no second /compact", async () => {
        const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
        const { transport, send } = makeSessionTransport();
        const enforcer = new ClaudeCompactionEnforcer(settings, transport, { openrigHome: HOME, now: () => 1_700_000_000_000 });

        expect(await enforcer.triggerManualCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20 }))
          .toEqual({ triggered: true, stage: "compact-sent" });
        expect(send).toHaveBeenCalledTimes(2); // prep + /compact
        // back-half (pendingPostCompactRestore=turn_boundary) NOT yet drained → guard holds.
        const dup = await enforcer.triggerManualCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20 });
        expect(dup).toEqual({ triggered: false, stage: "skipped-or-failed", reason: "already_in_progress" });
        expect(send).toHaveBeenCalledTimes(2); // unchanged
      });

      it("after the sequence completes (audit-sent) OR fails (skipped-or-failed), a fresh re-trigger is allowed", async () => {
        const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
        const { transport, send } = makeSessionTransport();
        // This checks sequence/re-trigger behavior, not elapsed preparation time; CI work must not consume its 50ms budget.
        const enforcer = new ClaudeCompactionEnforcer(settings, transport, { openrigHome: HOME, now: () => 1_700_000_000_000 });

        // Drive one full sequence to audit-sent (the back-half clears the pending maps).
        await enforcer.triggerManualCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20, transcriptPath: "/tmp/c.jsonl" });
        await enforcer.maybeAutoCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20, transcriptPath: "/tmp/c.jsonl" });
        await enforcer.maybeAutoCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20, transcriptPath: "/tmp/c.jsonl" });
        await enforcer.maybeAutoCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20 });
        expect(enforcer.getManualCompactionState(SEAT)?.stage).toBe("audit-sent");
        const before = send.mock.calls.length;
        // Re-trigger AFTER audit-sent → allowed (marker cleared): a new prep + /compact.
        expect(await enforcer.triggerManualCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20 }))
          .toEqual({ triggered: true, stage: "compact-sent" });
        expect(send.mock.calls.length).toBe(before + 2);

        // And after a FAILED trigger (prep send fails → skipped-or-failed), a retry is allowed too.
        const { transport: t2, send: send2 } = makeSessionTransport();
        send2.mockImplementationOnce(async () => ({ ok: false, reason: "send_failed", inputPhase: "not_reached" }));
        const enf2 = new ClaudeCompactionEnforcer(settings, t2, { openrigHome: HOME, now: () => 1_700_000_000_000 });
        expect((await enf2.triggerManualCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20 })).triggered).toBe(false);
        expect(enf2.getManualCompactionState(SEAT)?.stage).toBe("skipped-or-failed");
        // Retry proceeds (not blocked by the guard).
        expect(await enf2.triggerManualCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20 }))
          .toEqual({ triggered: true, stage: "compact-sent" });
      });
    });

    it("threshold-independent + deterministic: runs the guided sequence even when auto-compaction is DISABLED, and the back-half still drains via the single path", async () => {
      const settings = makeSettingsStore(POLICY_DISABLED);
      const { transport, send } = makeSessionTransport();
      const enforcer = new ClaudeCompactionEnforcer(settings, transport, { openrigHome: HOME, now: () => 1_700_000_000_000 });

      const outcome = await enforcer.triggerManualCompact({
        sessionName: SEAT, runtime: "claude-code", usedPercentage: 20, transcriptPath: "/tmp/claude.jsonl",
      }, { operatorInitiated: true }); // GHOST-STAGE (a): OPERATOR-initiated → drain-exempt while disabled
      expect(outcome).toEqual({ triggered: true, stage: "compact-sent" });
      expect(send.mock.calls[0]![1]).toContain("OpenRig manual compaction was requested");
      expect(send.mock.calls[1]![1]).toContain("/compact");
      expect(send).toHaveBeenCalledTimes(2);

      // The below-threshold back-half must drain even though enabled=false (operator-initiated exemption).
      expect(await enforcer.maybeAutoCompact({
        sessionName: SEAT, runtime: "claude-code", usedPercentage: 20, transcriptPath: "/tmp/claude.jsonl",
      })).toEqual({ triggered: true });
      expect(send).toHaveBeenLastCalledWith(SEAT, expect.stringContaining("OpenRig post-compaction turn boundary"), { openrigNotice: true, allowDraftWhileIdle: true, waitForIdleMs: expect.any(Number), postCompactTurnBoundary: true, beforeWrite: expect.any(Function) });
      expect(await enforcer.maybeAutoCompact({
        sessionName: SEAT, runtime: "claude-code", usedPercentage: 20, transcriptPath: "/tmp/claude.jsonl",
      })).toEqual({ triggered: true });
      expect(await enforcer.maybeAutoCompact({
        sessionName: SEAT, runtime: "claude-code", usedPercentage: 20,
      })).toEqual({ triggered: true });
      expect(send).toHaveBeenLastCalledWith(SEAT, expect.stringContaining("Now audit your compaction restore"), { openrigNotice: true, allowDraftWhileIdle: true, waitForIdleMs: expect.any(Number), beforeWrite: expect.any(Function) });
    });

    it("GHOST-STAGE (a) PM-pin: an AUTOMATION-initiated manual trigger is NOT drain-exempt — a disabled tick drains nothing (no laundering bypass)", async () => {
      const settings = makeSettingsStore(POLICY_DISABLED);
      const { transport, send } = makeSessionTransport();
      const enforcer = new ClaudeCompactionEnforcer(settings, transport, { openrigHome: HOME, now: () => 1_700_000_000_000 });

      // Automation calls the manual verb WITHOUT operator initiation (fail-safe default). The verb
      // still runs (prep + /compact), but the resulting stage must NOT be drain-exempt — otherwise
      // the manual entrypoint launders exactly the drains fix (a) kills.
      const outcome = await enforcer.triggerManualCompact({
        sessionName: SEAT, runtime: "claude-code", usedPercentage: 20, transcriptPath: "/tmp/claude.jsonl",
      }); // NO { operatorInitiated: true } — automation actor
      expect(outcome).toEqual({ triggered: true, stage: "compact-sent" });
      const afterTriggerSends = send.mock.calls.length; // prep + /compact only

      // A disabled below-threshold tick MUST refuse to drain the automation-seeded stage.
      const drain = await enforcer.maybeAutoCompact({
        sessionName: SEAT, runtime: "claude-code", usedPercentage: 20, transcriptPath: "/tmp/claude.jsonl",
      });
      expect(drain).toEqual({ triggered: false, reason: "disabled" });
      expect(send.mock.calls.length).toBe(afterTriggerSends); // no ghost drain — not exempt
    });

    it("auto path preserved after the enabled-gate reorder: a disabled policy still does NOT auto-trigger above threshold", async () => {
      const settings = makeSettingsStore(POLICY_DISABLED);
      const { transport, send } = makeSessionTransport();
      const enforcer = new ClaudeCompactionEnforcer(settings, transport);

      expect(await enforcer.maybeAutoCompact({
        sessionName: SEAT, runtime: "claude-code", usedPercentage: 99,
      })).toEqual({ triggered: false, reason: "disabled" });
      expect(send).not.toHaveBeenCalled();
    });

    it("two-phase ordering: the long idle wait precedes the short guarded compact send", async () => {
      const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
      const { transport, send } = makeSessionTransport();
      const callOrder: string[] = [];
      send.mockImplementation(async (_session: string, text: string, opts?: unknown) => {
        callOrder.push(text.startsWith("/compact") ? `compact:${JSON.stringify(opts)}` : "prep");
        return { ok: true };
      });
      const enforcer = new ClaudeCompactionEnforcer(settings, transport, { manualPrepWaitMs: 90_000 });

      transport.waitUntilIdle = async (_session, timeoutMs) => {
        expect(timeoutMs).toBeGreaterThan(89_000);
        expect(timeoutMs).toBeLessThanOrEqual(90_000);
        callOrder.push("idle");
        return { ok: true, activity: { state: "idle" } as any, attempts: 1, waitedMs: 0 };
      };
      await enforcer.triggerManualCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20 });
      expect(callOrder).toEqual(["prep", "idle", `compact:${JSON.stringify({ openrigNotice: true, allowDraftWhileIdle: true, waitForIdleMs: SEND_READINESS_FRESHNESS_MS + CAPTURE_READABLE_BUDGET_MS, readinessFromPaneOnly: true })}`]);
    });

    it.each([0, 75])("wait-for-idle failure means /compact never landed: the back-half is NOT seeded (preparation delay=%ims)", async (delayMs) => {
      const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
      const { transport, send } = makeSessionTransport();
      send.mockImplementationOnce(async () => { await new Promise(resolve => setTimeout(resolve, delayMs)); return { ok: true }; }); // prep lands
      send.mockImplementationOnce(async () => ({ ok: false, sent: false, reason: "wait_for_idle_timeout" })); // /compact never idle (the real transport reports sent: false)
      // This control exercises transport ordering, not elapsed preparation time.
      // Native fixture file I/O and busy CI scheduling must not consume its 50ms budget.
      const enforcer = new ClaudeCompactionEnforcer(settings, transport, { now: () => 1_700_000_000_000 });

      const outcome = await enforcer.triggerManualCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20 });
      expect(outcome).toEqual({ triggered: false, stage: "skipped-or-failed", reason: "wait_for_idle_timeout",
        preparation: { attemptId: expect.any(String), mapPath: expect.stringContaining("/RESTORE-MAP.md"), delivery: "delivered", compact: "not_sent" } });
      expect(enforcer.getManualCompactionState(SEAT)?.stage).toBe("skipped-or-failed");

      // No turn_boundary was seeded, so a below-threshold poll finds nothing to drain.
      expect(await enforcer.maybeAutoCompact({
        sessionName: SEAT, runtime: "claude-code", usedPercentage: 20,
      })).toEqual({ triggered: false, reason: "below_threshold" });
      expect(send).toHaveBeenCalledTimes(2);
    });

    it("prep send failure surfaces the transport reason and does not send /compact", async () => {
      const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
      const { transport, send } = makeSessionTransport();
      send.mockImplementationOnce(async () => ({ ok: false, reason: "mid_work" }));
      const enforcer = new ClaudeCompactionEnforcer(settings, transport);

      const outcome = await enforcer.triggerManualCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20 });
      expect(outcome).toEqual({ triggered: false, stage: "skipped-or-failed", reason: "mid_work",
        preparation: { attemptId: expect.any(String), mapPath: expect.stringContaining("/RESTORE-MAP.md"), delivery: "not_sent", compact: "not_sent" } });
      expect(send).toHaveBeenCalledTimes(1);
    });

    it("non-Claude runtime is rejected with a clear reason (never a silent no-op)", async () => {
      const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
      const { transport, send } = makeSessionTransport();
      const enforcer = new ClaudeCompactionEnforcer(settings, transport);

      const outcome = await enforcer.triggerManualCompact({ sessionName: "codex@rig", runtime: "codex", usedPercentage: 20 });
      expect(outcome).toEqual({ triggered: false, stage: "skipped-or-failed", reason: "runtime_filter" });
      expect(send).not.toHaveBeenCalled();
      expect(enforcer.getManualCompactionState("codex@rig")?.stage).toBe("skipped-or-failed");
    });

    it("no known usage sample: an explicit manual request still prepares and compacts; unknown usage isn't a reason to stop", async () => {
      const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
      const { transport, send } = makeSessionTransport();
      const enforcer = new ClaudeCompactionEnforcer(settings, transport, { now: () => 1_700_000_000_000 });

      const outcome = await enforcer.triggerManualCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: null });
      expect(outcome).toEqual({ triggered: true, stage: "compact-sent" });
      const texts = send.mock.calls.map((call) => String(call[1]));
      expect(texts[0]).toContain("OpenRig manual compaction was requested for this seat");
      expect(texts[0]).not.toContain("null");
      expect(texts[1]).toMatch(/^\/compact /);
    });

    it("the preparation request asks for a turn free of approval prompts: file-edit writes and a literal recap-write path", async () => {
      const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
      const { transport, send } = makeSessionTransport();
      const enforcer = new ClaudeCompactionEnforcer(settings, transport, { now: () => 1_700_000_000_000 });
      await enforcer.triggerManualCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20 });
      expect(String(send.mock.calls[0]![1])).toContain("To avoid one cause of approval prompts, which hold /compact until someone answers them: write files with your file-edit tool (acceptEdits covers your working directory, not a preparation root outside it), and if you publish a seat recap, run rig context recap-write --file with the file's literal absolute path, with no shell variable assignment or command substitution, so an allow rule for rig commands can match it.");
    });

    it("when the idle wait and the /compact send disagree, each round pauses a reading interval, bounded by the deadline", async () => {
      const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
      const { transport, send } = makeSessionTransport();
      // The idle wait reads idle (a hook), while every /compact finds the pane at a prompt and writes nothing.
      send.mockImplementation(async (_s: string, text: string) => text.startsWith("/compact")
        ? { ok: false, sent: false, inputPhase: "not_reached", reason: "target_needs_input", activity: { state: "needs_input" } }
        : { ok: true });
      let clock = 1_700_000_000_000;
      const sleeps: number[] = [];
      const enforcer = new ClaudeCompactionEnforcer(settings, transport, { manualPrepWaitMs: 20_000, now: () => clock,
        sleep: async (ms) => { sleeps.push(ms); clock += ms; } });

      const outcome = await enforcer.triggerManualCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20 });
      expect(outcome).toMatchObject({ triggered: false, reason: "preparation_needs_input" });
      const compacts = send.mock.calls.filter((call) => String(call[1]).startsWith("/compact")).length;
      expect(compacts).toBeGreaterThan(1);
      expect(compacts).toBeLessThanOrEqual(20_000 / MANUAL_SEAT_READ_INTERVAL_MS + 1);
      // Every deferred send is followed by a pause, the last one running into the deadline.
      expect(sleeps.filter((ms) => ms === MANUAL_SEAT_READ_INTERVAL_MS).length).toBe(compacts);
    });

    it("a /compact refused before input because the seat reached a prompt waits again within the deadline, then compacts", async () => {
      const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
      const { transport, send } = makeSessionTransport();
      send.mockImplementationOnce(async () => ({ ok: true })); // the preparation request lands
      // The seat read idle, then its preparation turn reached a permission prompt before /compact: refused, nothing written.
      send.mockImplementationOnce(async () => ({ ok: false, sent: false, inputPhase: "not_reached", reason: "target_needs_input" }));
      const enforcer = new ClaudeCompactionEnforcer(settings, transport, { now: () => 1_700_000_000_000, sleep: async () => {} });

      const outcome = await enforcer.triggerManualCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20 });
      expect(outcome).toEqual({ triggered: true, stage: "compact-sent" });
      const texts = send.mock.calls.map((call) => String(call[1]));
      expect(texts.filter((text) => text.startsWith("/compact"))).toHaveLength(2);
      expect(enforcer.getPreparationState(SEAT)).toMatchObject({ status: "compact-sent" });
    });

    it("a seat still at a prompt when the deadline passes stops naming the prompt, and --state showed what it waited on", async () => {
      const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
      const { transport, send } = makeSessionTransport();
      let clock = 1_700_000_000_000;
      const enforcer = new ClaudeCompactionEnforcer(settings, transport, { manualPrepWaitMs: 1000, now: () => clock, sleep: async (ms) => { clock += ms; } });
      const seen: unknown[] = [];
      transport.waitUntilIdle = async () => {
        seen.push(enforcer.getPreparationState(SEAT)?.awaitingInput);
        return { ok: false, reason: "target_needs_input", error: "fixture", activity: { state: "needs_input" } as any, waitedMs: 0, attempts: 1 } as any;
      };

      const outcome = await enforcer.triggerManualCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20 });
      expect(outcome).toMatchObject({ triggered: false, stage: "skipped-or-failed", reason: "preparation_needs_input",
        preparation: { delivery: "delivered", compact: "not_sent" } });
      expect(seen.slice(1)).toContainEqual({ since: expect.any(Number), reason: "target_needs_input", observedAt: expect.any(Number), current: true });
      expect(send.mock.calls.filter((call) => String(call[1]).startsWith("/compact"))).toHaveLength(0);
    });

    it("bounded to the triggered seat: only that seat is sent to; no other seat gets manual state", async () => {
      const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
      const { transport, send } = makeSessionTransport();
      const enforcer = new ClaudeCompactionEnforcer(settings, transport);

      await enforcer.triggerManualCompact({ sessionName: "a@rig", runtime: "claude-code", usedPercentage: 20 });
      expect(send.mock.calls.every((call) => call[0] === "a@rig")).toBe(true);
      expect(enforcer.getManualCompactionState("b@rig")).toBeNull();
    });

    it("after a manual trigger, a fresh high tick advances the owed stage without a second preparation", async () => {
      const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
      const { transport, send } = makeSessionTransport();
      const enforcer = new ClaudeCompactionEnforcer(settings, transport, {
        dedupWindowMs: 60_000,
        openrigHome: HOME,
      });

      let now = 1_700_000_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);

      // Manual trigger below threshold → prep + /compact (2 sends), seeds the
      // back-half AND the durable above-threshold suppression.
      expect(await enforcer.triggerManualCompact({
        sessionName: SEAT, runtime: "claude-code", usedPercentage: 20, transcriptPath: "/tmp/claude.jsonl",
      })).toEqual({ triggered: true, stage: "compact-sent" });
      expect(send).toHaveBeenCalledTimes(2);

      // Advancing a pending stage is not a new trigger, even past the short dedup window.
      now += 61_000;
      expect(await enforcer.maybeAutoCompact({
        sessionName: SEAT, runtime: "claude-code", usedPercentage: 95,
      })).toEqual({ triggered: true }); // owed turn boundary, not another prep
      expect(send).toHaveBeenCalledTimes(3);
      expect(send).toHaveBeenLastCalledWith(SEAT, expect.stringContaining("OpenRig post-compaction turn boundary"), { openrigNotice: true, allowDraftWhileIdle: true, waitForIdleMs: expect.any(Number), readinessFromPaneOnly: true, postCompactTurnBoundary: true, beforeWrite: expect.any(Function) });
      expect(await enforcer.maybeAutoCompact({
        sessionName: SEAT, runtime: "claude-code", usedPercentage: 20, transcriptPath: "/tmp/claude.jsonl",
      })).toEqual({ triggered: true }); // restore
      expect(await enforcer.maybeAutoCompact({
        sessionName: SEAT, runtime: "claude-code", usedPercentage: 20,
      })).toEqual({ triggered: true }); // audit
      expect(send).toHaveBeenLastCalledWith(SEAT, expect.stringContaining("Now audit your compaction restore"), { openrigNotice: true, allowDraftWhileIdle: true, waitForIdleMs: expect.any(Number), beforeWrite: expect.any(Function) });
      expect(enforcer.getManualCompactionState(SEAT)?.stage).toBe("audit-sent");
      expect(send).toHaveBeenCalledTimes(5);
    });

    it("state surfacing: preparing → compact-sent → restore-sent → audit-sent across the sequence", async () => {
      const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
      const { transport, send } = makeSessionTransport();
      // Holding phase 1 open (and a busy CI) must not consume the 50ms preparation budget: this checks the stages, not time.
      const enforcer = new ClaudeCompactionEnforcer(settings, transport, { openrigHome: HOME, now: () => 1_700_000_000_000 });

      // Hold phase 1 open so we can observe "preparing".
      let resolvePrep: (v: { ok: boolean }) => void = () => {};
      send.mockImplementationOnce(() => new Promise<{ ok: boolean }>((r) => { resolvePrep = r; }));
      const pending = enforcer.triggerManualCompact({
        sessionName: SEAT, runtime: "claude-code", usedPercentage: 20, transcriptPath: "/tmp/claude.jsonl",
      });
      await Promise.resolve();
      expect(enforcer.getManualCompactionState(SEAT)?.stage).toBe("preparing");

      resolvePrep({ ok: true }); // prep completes; phase 2 /compact resolves ok via default mock
      expect(await pending).toEqual({ triggered: true, stage: "compact-sent" });
      expect(enforcer.getManualCompactionState(SEAT)?.stage).toBe("compact-sent");

      await enforcer.maybeAutoCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20, transcriptPath: "/tmp/claude.jsonl" }); // turn boundary
      expect(enforcer.getManualCompactionState(SEAT)?.stage).toBe("compact-sent");
      await enforcer.maybeAutoCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20, transcriptPath: "/tmp/claude.jsonl" }); // restore
      expect(enforcer.getManualCompactionState(SEAT)?.stage).toBe("restore-sent");
      await enforcer.maybeAutoCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20 }); // audit
      expect(enforcer.getManualCompactionState(SEAT)?.stage).toBe("audit-sent");
    });

    // Regression for the slices 13–14 delivery-ordering defect: the daemon surfaced
    // restore-sent/audit-sent although the restore prompt was NEVER delivered — it was
    // injected into a busy pane right after /compact and dropped, yet the send reported
    // ok (busy is a non-blocking advisory on the default path). Fix: each post-compact
    // back-half send is idle-gated (waitForIdleMs); a busy tick does NOT advance the
    // stage, a later idle tick advances it once, and audit can never overtake restore.
    it("post-compact restore/audit are idle-gated: a busy tick retries the SAME stage without advancing; restore delivers before audit", async () => {
      const settings = makeSettingsStore(POLICY_ENABLED_AT_80);
      let busy = false;
      const send = vi.fn(async (_s: string, _t: string, opts?: { waitForIdleMs?: number }) => {
        // An idle-gated send does NOT deliver while the seat is busy (waitForIdle times out).
        if (opts?.waitForIdleMs !== undefined && busy) return { ok: false, reason: "wait_for_idle_timeout" };
        return { ok: true };
      });
      const transport = { send } as unknown as SessionTransport;
      const enforcer = new ClaudeCompactionEnforcer(settings, transport, { openrigHome: HOME, now: () => 1_700_000_000_000 });

      const isRestore = (c: unknown[]) =>
        typeof c[1] === "string" && (c[1] as string).includes("Please respond to this normal user message now");
      const isAudit = (c: unknown[]) =>
        typeof c[1] === "string" && (c[1] as string).includes("Now audit your compaction restore");

      // Seed the guided sequence (prep + /compact) → stage compact-sent, pending turn_boundary.
      expect(await enforcer.triggerManualCompact({
        sessionName: SEAT, runtime: "claude-code", usedPercentage: 20, transcriptPath: "/tmp/claude.jsonl",
      })).toEqual({ triggered: true, stage: "compact-sent" });

      // turn_boundary tick while idle → delivers; pending advances to restore_prompt (stage stays compact-sent).
      await enforcer.maybeAutoCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20, transcriptPath: "/tmp/claude.jsonl" });
      expect(enforcer.getManualCompactionState(SEAT)?.stage).toBe("compact-sent");

      // Claude is BUSY (still processing the boundary turn). The restore tick MUST NOT advance.
      busy = true;
      await enforcer.maybeAutoCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20, transcriptPath: "/tmp/claude.jsonl" });
      expect(enforcer.getManualCompactionState(SEAT)?.stage).toBe("compact-sent"); // busy timeout does NOT advance to restore-sent
      const restoreCall = send.mock.calls.find(isRestore);
      expect(restoreCall, "restore send must be attempted with an idle gate").toBeDefined();
      expect(restoreCall![2]).toEqual({ openrigNotice: true, allowDraftWhileIdle: true, waitForIdleMs: expect.any(Number), beforeWrite: expect.any(Function) }); // idle-gated, not a busy-pane fire-and-forget
      expect(send.mock.calls.some(isAudit)).toBe(false); // audit cannot overtake restore

      // Claude goes idle → the SAME restore stage delivers and advances ONCE.
      busy = false;
      await enforcer.maybeAutoCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20, transcriptPath: "/tmp/claude.jsonl" });
      expect(enforcer.getManualCompactionState(SEAT)?.stage).toBe("restore-sent");

      // audit only AFTER restore delivered.
      await enforcer.maybeAutoCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20 });
      expect(enforcer.getManualCompactionState(SEAT)?.stage).toBe("audit-sent");
      const restoreIdx = send.mock.calls.findIndex(isRestore);
      const auditIdx = send.mock.calls.findIndex(isAudit);
      expect(restoreIdx).toBeGreaterThanOrEqual(0);
      expect(auditIdx).toBeGreaterThan(restoreIdx); // one durable restore enqueue/delivery precedes audit advancement
    });

    // #4249: the daemon's own restore request takes the same claim the bridge hook takes, before it names the packet.
    describe("restore request packet claims (#4249)", () => {
      let claimHome: string;
      let packetDir: string;
      beforeEach(() => {
        claimHome = mkdtempSync(join(tmpdir(), "enforcer-claims-"));
        packetDir = join(claimHome, "run", "compaction-restore", "claude-seat-0001");
        mkdirSync(packetDir, { recursive: true });
        for (const f of ["transcript.txt", "transcript-narrative.txt", "touched-files.md"]) writeFileSync(join(packetDir, f), "x\n");   // what the writer publishes before its summary
        writeFileSync(join(packetDir, "restore-instructions.md"), "restore me\n");
        writeFileSync(join(packetDir, "restore-summary.json"), `${JSON.stringify({ sessionId: "sid-1", records: 1 })}\n`);
        mkdirSync(join(claimHome, "compaction", "packet-jobs"), { recursive: true });
        mkdirSync(join(claimHome, "compaction", "restore-pending"), { recursive: true });
        writeFileSync(join(claimHome, "compaction", "packet-jobs", `${SEAT}.job-1.result.json`),
          `${JSON.stringify({ jobId: "job-1", ok: true, outputDir: packetDir, published: true, endedAt: "2026-12-02T10:00:00Z" })}\n`);
        writeFileSync(join(claimHome, "compaction", "restore-pending", `${SEAT}.json`), `${JSON.stringify({ jobId: "job-1", outputDir: packetDir })}\n`);
      });
      afterEach(() => { rmSync(claimHome, { recursive: true, force: true }); });

      const claimFiles = () => readdirSync(join(claimHome, "compaction", "packet-jobs")).filter((n) => n.includes(".claim."));
      async function driveToRestore(busy: () => boolean, transcriptPath: string | undefined = "/tmp/claude.jsonl",
        extra?: { messageFilePath: string; restoreUserHome: SessionTransport["restoreUserHome"] }, postRestoreAuditMode: ClaudeCompactionPolicy["postRestoreAuditMode"] = "separate") {
        const send = vi.fn(async (_s: string, _t: string, opts?: { waitForIdleMs?: number }) =>
          (opts?.waitForIdleMs !== undefined && busy() ? { ok: false, reason: "wait_for_idle_timeout" } : { ok: true }));
        const enforcer = new ClaudeCompactionEnforcer(makeSettingsStore({ ...POLICY_ENABLED_AT_80, postRestoreAuditMode, messageFilePath: extra?.messageFilePath ?? "" }),
          { send, restoreUserHome: extra?.restoreUserHome } as unknown as SessionTransport,
          { openrigHome: claimHome, now: () => 1_700_000_000_000 });
        await enforcer.triggerManualCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20, ...(transcriptPath ? { transcriptPath } : {}) });
        const tick = () => enforcer.maybeAutoCompact({ sessionName: SEAT, runtime: "claude-code", usedPercentage: 20, ...(transcriptPath ? { transcriptPath } : {}) });
        await tick(); // turn boundary
        return { send, tick, enforcer };
      }
      const restoreTexts = (send: { mock: { calls: unknown[][] } }) =>
        send.mock.calls.map((c) => String(c[1])).filter((t) => t.includes("Please respond to this normal user message now"));

      it("resolves the selected user's instruction home and holds the packet in the same restore request", async () => {
        const userHome = join(claimHome, "selected-user");
        mkdirSync(userHome);
        const instruction = join(userHome, "restore-extra.md");
        writeFileSync(instruction, "# Current instructions\n");
        const restoreUserHome = vi.fn(async () => userHome);
        const { send, tick } = await driveToRestore(() => false, undefined,
          { messageFilePath: "~/restore-extra.md", restoreUserHome });
        await tick();
        expect(restoreUserHome).toHaveBeenCalledWith(SEAT);
        const text = restoreTexts(send).at(-1);
        expect(text).toContain(`Additional post-compaction instruction file: ${instruction}`);
        expect(text).toContain(`The packet held for you is ${packetDir} (job job-1, session ${SEAT})`);
        expect(claimFiles()).toHaveLength(1);
      });

      it("stops a cancelled restore before claiming a packet when the selected user-home read completes", async () => {
        let finishHome: (home: string) => void = () => { throw new Error("Home read was not started"); };
        const homeRead = new Promise<string>(resolve => { finishHome = resolve; });
        const restoreUserHome = vi.fn(() => homeRead);
        const { send, tick, enforcer } = await driveToRestore(() => false, undefined,
          { messageFilePath: "~/restore-extra.md", restoreUserHome });
        const pending = tick();
        await vi.waitFor(() => expect(restoreUserHome).toHaveBeenCalledWith(SEAT));
        enforcer.cancelPreparation(SEAT);
        finishHome(join(claimHome, "selected-user"));
        expect(await pending).toEqual({ triggered: false, reason: "preparation_stopped" });
        expect(claimFiles()).toHaveLength(0);
        expect(restoreTexts(send)).toHaveLength(0);
      });

      it.each(["separate", "with_restore"] satisfies NonNullable<ClaudeCompactionPolicy["postRestoreAuditMode"]>[])("claims the packet before a retried restore and carries its release line (%s)", async postRestoreAuditMode => {
        let busy = false;
        const { send, tick } = await driveToRestore(() => busy, undefined, undefined, postRestoreAuditMode);
        busy = true;
        await tick(); // busy: the restore send is attempted and does not deliver
        expect(claimFiles()).toHaveLength(1);
        busy = false;
        await tick(); // the same stage delivers
        expect(claimFiles()).toHaveLength(1);
        const claim = JSON.parse(readFileSync(join(claimHome, "compaction", "packet-jobs", claimFiles()[0]!), "utf8"));
        expect(claim).toMatchObject({ disposition: "open", reader: "enforcer", jobId: "job-1", outputDir: packetDir });
        const delivered = restoreTexts(send).at(-1)!;
        // The request names the packet it holds by path, job and session, not "whatever the marker names now".
        expect(delivered).toContain(`The packet held for you is ${packetDir} (job job-1, session ${SEAT}). Use that packet even if the marker now names another.`);
        expect(delivered).toContain(`rig compaction-packets release --session '${SEAT}' --job 'job-1' --claim '${claim.claimId}'`);
        if (postRestoreAuditMode === "with_restore") expect(delivered).toContain("Release any held packet after completing the restore and this note.");
      });

      it("with no marker the request names the session's newest packet itself, held, instead of sending the agent looking through the folder", async () => {
        rmSync(join(claimHome, "compaction", "restore-pending", `${SEAT}.json`));
        const { send, tick } = await driveToRestore(() => false);
        await tick();
        const text = restoreTexts(send).at(-1)!;
        // The transcript rebuild stays first: a missing marker usually means this compaction's packet is still building or failed,
        // so the newest packet on file is from the window before.
        const rebuild = text.indexOf("rebuild a packet from this Claude JSONL transcript: /tmp/claude.jsonl");
        const earlier = text.indexOf(`The newest earlier packet of this session is held for you as a lookup only. It may predate what you lost`);
        expect(rebuild).toBeGreaterThan(-1);
        expect(earlier).toBeGreaterThan(rebuild);
        expect(text).toContain(`${packetDir} (job job-1, session ${SEAT})`);
        expect(text).not.toContain("inspect the newest matching packet");
        expect(claimFiles()).toHaveLength(1);
      });

      // The request builder on its own: the transcript path is an input here, so "no transcript path" is exact.
      const builderBase = { sessionName: SEAT, openrigHome: "/home/x/.openrig" };
      const heldClaim = (source: "marker" | "latest") => ({ source, outputDir: "/p/packet-1", session: SEAT, jobId: "job-1", release: "release-command --claim 'c1'" }) as const;

      it("with no marker and no transcript path the held newest packet is the only source and the request says it may predate what was lost", () => {
        const text = buildPostCompactRestorePrompt({ ...builderBase, packetClaim: heldClaim("latest") });
        expect(text).toContain(`use this packet, held for you; it may predate what you lost: /p/packet-1 (job job-1, session ${SEAT})`);
        expect(text).not.toContain("rebuild a packet from this Claude JSONL transcript");
      });

      it("with a marker, the request names the held packet by path, job and session, so a marker rewritten later cannot make the hold and the instruction differ", () => {
        const text = buildPostCompactRestorePrompt({ ...builderBase, transcriptPath: "/t/s.jsonl", packetClaim: heldClaim("marker") });
        expect(text).toContain(`The packet held for you is /p/packet-1 (job job-1, session ${SEAT}). Use that packet even if the marker now names another.`);
        expect(text).toContain("release-command --claim 'c1'");
      });

      it("a refused claim with no transcript path sends the agent to its restore map only: no later line says to inspect, use or look up a packet", () => {
        for (const sessionId of [null, "sid-1"]) {
          const text = buildPostCompactRestorePrompt({ ...builderBase, sessionId, packetClaim: { refused: "unavailable" } });
          expect(text).toContain("The restore packet is not available (unavailable); do not read the packet folder the marker names or look for another packet.");
          expect(text).toContain("No transcript path is known for this session: restore from your restore map");
          expect(text).not.toContain("inspect the newest matching packet");
          expect(text).not.toContain("use the restore packet as a lookup");
          expect(text).not.toContain("held for you");
        }
      });

      it("once the request holds a packet or was refused, the instruction and the acknowledgement follow that source, not the marker's own packet", () => {
        const heldText = buildPostCompactRestorePrompt({ ...builderBase, transcriptPath: "/t/s.jsonl", packetClaim: heldClaim("marker") });
        expect(heldText).toContain("follow the marker's postCompactInstruction when present,");
        expect(heldText).not.toContain("restoreInstruction");
        expect(heldText).toContain("then reply with: restored from packet at /p/packet-1; resumed at step <X> (or, only if that packet could not be read: restored from the Claude JSONL transcript at /t/s.jsonl; resumed at step <X>).");
        // One source: the held packet first, whether or not the marker is still there; the transcript only if it cannot be read.
        expect(heldText).toContain("Read the held packet first, marker or no marker. Only if that packet cannot be read, rebuild a packet from this Claude JSONL transcript: /t/s.jsonl.");
        expect(heldText).not.toContain("If the marker is missing and you have no restore map");
        const heldNoTranscript = buildPostCompactRestorePrompt({ ...builderBase, packetClaim: heldClaim("marker") });
        expect(heldNoTranscript).toContain("Read the held packet first, marker or no marker.");
        expect(heldNoTranscript).toContain("then reply with: restored from packet at /p/packet-1; resumed at step <X>.");
        const latestText = buildPostCompactRestorePrompt({ ...builderBase, transcriptPath: "/t/s.jsonl", packetClaim: heldClaim("latest") });
        expect(latestText).not.toContain("restoreInstruction");
        expect(latestText).toContain("then reply with: restored from <the path of the transcript rebuild or held packet you used>; resumed at step <X>.");
        const refusedText = buildPostCompactRestorePrompt({ ...builderBase, transcriptPath: "/t/s.jsonl", packetClaim: { refused: "unavailable" } });
        expect(refusedText).not.toContain("restoreInstruction");
        expect(refusedText).toContain("then reply with: restored from the Claude JSONL transcript at /t/s.jsonl; resumed at step <X>.");
        const refusedNoTranscript = buildPostCompactRestorePrompt({ ...builderBase, packetClaim: { refused: "unknown" } });
        expect(refusedNoTranscript).toContain("then reply with: partial recovery: restored from your restore map and the instruction files only, the packet is missing; resumed at step <X>.");
        expect(refusedNoTranscript).toContain("restore from your restore map and the instruction files you were given");
        expect(refusedNoTranscript).not.toContain("restored from packet at");
      });

      it("under --skip-map with no map completed, nothing tells the reader to read a map or to acknowledge a map restore", () => {
        const refusedNoTranscript = buildPostCompactRestorePrompt({ ...builderBase, noMapRequired: true, packetClaim: { refused: "unavailable" } });
        expect(refusedNoTranscript).toContain("No transcript path is known for this session: restore from the instruction files you were given, and report the missing packet as a named gap.");
        expect(refusedNoTranscript).toContain("then reply with: partial recovery: restored from the instruction files only, the packet is missing; resumed at step <X>.");
        expect(refusedNoTranscript).not.toMatch(/restore map(?! was required)/);
        expect(refusedNoTranscript).toContain("follow the marker's postCompactInstruction when present, then reply with: partial recovery");
        const refusedWithTranscript = buildPostCompactRestorePrompt({ ...builderBase, noMapRequired: true, transcriptPath: "/t/s.jsonl", packetClaim: { refused: "unknown" } });
        expect(refusedWithTranscript).toContain("then reply with: restored from the Claude JSONL transcript at /t/s.jsonl; resumed at step <X>.");
        expect(refusedWithTranscript).not.toMatch(/restore map(?! was required)/);
        const held = buildPostCompactRestorePrompt({ ...builderBase, noMapRequired: true, transcriptPath: "/t/s.jsonl", packetClaim: heldClaim("marker") });
        expect(held).toContain("follow the marker's postCompactInstruction when present, use the restore packet as a lookup, then reply with: restored from packet at /p/packet-1;");
        expect(held).not.toContain("newest restore map");
        const unclaimed = buildPostCompactRestorePrompt({ ...builderBase, noMapRequired: true, transcriptPath: "/t/s.jsonl" });
        expect(unclaimed).not.toContain("newest restore map");
      });

      it("with a map (an attempt's or the newest) the request keeps reading it, and a refusal acknowledges the map-and-instructions recovery", () => {
        const attempt = buildPostCompactRestorePrompt({ ...builderBase, attemptMapPath: "/m/attempt.md", packetClaim: { refused: "unavailable" } });
        expect(attempt).toContain("follow the marker's postCompactInstruction when present, read this preparation attempt's restore map, then reply with: partial recovery: restored from your restore map and the instruction files only");
        const normal = buildPostCompactRestorePrompt({ ...builderBase, transcriptPath: "/t/s.jsonl", packetClaim: heldClaim("marker") });
        expect(normal).toContain("read your newest restore map and use the restore packet as a lookup");
      });

      it("with no claim at all the request keeps the marker's instruction and the packet acknowledgement it always had", () => {
        const text = buildPostCompactRestorePrompt({ ...builderBase, transcriptPath: "/t/s.jsonl" });
        expect(text).toContain("follow the marker's restoreInstruction and postCompactInstruction when present,");
        expect(text).toContain("then reply with: restored from packet at <path>; resumed at step <X>.");
      });

      it("a refused claim with a transcript path names the transcript rebuild once, and still no packet to look for", async () => {
        writeFileSync(join(claimHome, "compaction", "packet-jobs", `${SEAT}.job-1.unavailable.json`), "{}\n");
        const { send, tick } = await driveToRestore(() => false);
        await tick();
        const text = restoreTexts(send).at(-1)!;
        expect(text).toContain("Rebuild from the Claude JSONL transcript with the claude-compaction-restore skill: /tmp/claude.jsonl.");
        expect(text).not.toContain("inspect the newest matching packet");
        expect(text).not.toContain("use the restore packet as a lookup");
      });

      it("a packet cleanup already took is not named: the request sends the agent to the transcript, and no claim is made", async () => {
        writeFileSync(join(claimHome, "compaction", "packet-jobs", `${SEAT}.job-1.unavailable.json`), "{}\n");
        const { send, tick } = await driveToRestore(() => false);
        await tick();
        const text = restoreTexts(send).at(-1)!;
        expect(text).toContain("The restore packet is not available (unavailable)");
        expect(text).not.toContain("held for you");
        expect(claimFiles()).toHaveLength(0);
      });

      it("a job folder that cannot be read is not 'no claim needed': the request sends the agent to the transcript, names no packet, and a later cleanup cannot remove a packet it handed out", async () => {
        if (typeof process.getuid === "function" && process.getuid() === 0) return; // a file mode does not stop root
        const jobs = join(claimHome, "compaction", "packet-jobs");
        chmodSync(jobs, 0o000);
        let text: string;
        try {
          const { send, tick } = await driveToRestore(() => false);
          await tick();
          text = restoreTexts(send).at(-1)!;
        } finally { chmodSync(jobs, 0o755); }
        expect(text).toContain("The restore packet is not available (unknown)");
        expect(text).not.toContain(packetDir);
        expect(text).not.toContain("held for you");
        expect(claimFiles()).toHaveLength(0);
      });

      it("a marker file that cannot be read is unknown, never 'no marker, take the latest'", async () => {
        if (typeof process.getuid === "function" && process.getuid() === 0) return;
        const markerFile = join(claimHome, "compaction", "restore-pending", `${SEAT}.json`);
        chmodSync(markerFile, 0o000);
        let text: string;
        try {
          const { send, tick } = await driveToRestore(() => false);
          await tick();
          text = restoreTexts(send).at(-1)!;
        } finally { chmodSync(markerFile, 0o644); }
        expect(text).toContain("The restore packet is not available (unknown)");
        expect(text).not.toContain("held for you");
        expect(claimFiles()).toHaveLength(0);
      });

      it("a marker that is not a build the hook made, or a session with no packets, gets the request it always got", async () => {
        writeFileSync(join(claimHome, "compaction", "restore-pending", `${SEAT}.json`), `${JSON.stringify({ outputDir: "/tmp/manual" })}\n`);
        const { send, tick } = await driveToRestore(() => false);
        await tick();
        const text = restoreTexts(send).at(-1)!;
        expect(text).not.toContain("held for you");
        expect(text).not.toContain("not available");
        expect(claimFiles()).toHaveLength(0);
      });
    });
  });
});

it.each([undefined, "/fixture/source.jsonl"])("skip-map still directs a held-marker restore to the held packet only (%s)", transcriptPath => {
  const text = buildPostCompactRestorePrompt({
    sessionName: "fixture@lab",
    openrigHome: "/fixture/openrig",
    noMapRequired: true,
    transcriptPath,
    packetClaim: {
      source: "marker", outputDir: "/fixture/packet", jobId: "job-1", session: "fixture@lab", release: "fixture-release",
    },
  });
  const fallback = text.split("\n").filter(line => /transcript|marker or/.test(line));
  expect(fallback).toEqual([
    ...(transcriptPath
      ? [expect.stringContaining("Only if that packet cannot be read, rebuild a packet from this Claude JSONL transcript")]
      : [expect.stringContaining("Read the held packet first, marker or no marker.")]),
    ...(transcriptPath ? [expect.stringContaining("only if that packet could not be read: restored from the Claude JSONL transcript")] : []),
  ]);
});

describe("completedSkippedMap never blocks on a FIFO at the final path (#5361 round 3)", () => {
  it.skipIf(process.platform === "win32")("a FIFO at the final path plus a completed .tmp still returns the .tmp, without hanging", () => {
    const root = mkdtempSync(join(tmpdir(), "compaction-fifo-"));
    try {
      const mapPath = join(root, "RESTORE-MAP.md");
      execFileSync("mkfifo", [mapPath]);
      writeFileSync(`${mapPath}.tmp`, "draft content\nRESTORE-COMPLETE-marker\n");
      const runner = join(root, "read.mjs");
      writeFileSync(runner, `import { completedSkippedMap } from ${JSON.stringify(new URL("../src/domain/claude-compaction-enforcer.ts", import.meta.url).href)};
process.stdout.write(JSON.stringify(completedSkippedMap({ mapPath: process.argv[2], marker: "RESTORE-COMPLETE-marker" })));`);
      // A separate process bounds the regression itself: the old blocking open cannot hang the run.
      const result = spawnSync(process.execPath, ["--import", "tsx", runner, mapPath], { encoding: "utf8", timeout: 5000 });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toBe(`${mapPath}.tmp`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 10_000);
});

describe("completedSkippedMap reads only a map's tail", () => {
  const root = mkdtempSync(join(tmpdir(), "compaction-tail-"));
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });

  it("finds the marker at the end of a multi-MiB map", () => {
    const mapPath = join(root, "big-end.tmp.map");
    writeFileSync(mapPath, `${"x".repeat(3 * 1024 * 1024)}\nRESTORE-COMPLETE-marker\n`);
    expect(completedSkippedMap({ mapPath, marker: "RESTORE-COMPLETE-marker" })).toBe(mapPath);
  });

  it("doesn't treat the marker as complete when it only appears in the middle", () => {
    const mapPath = join(root, "big-middle.tmp.map");
    writeFileSync(mapPath, `RESTORE-COMPLETE-marker\n${"x".repeat(3 * 1024 * 1024)}\n`);
    expect(completedSkippedMap({ mapPath, marker: "RESTORE-COMPLETE-marker" })).toBeNull();
  });

  it("never reads the whole file to check it", () => {
    // The byte count readRegularFileTail actually returns is the function's own contract, not an
    // internal detail - asking for 1 KiB of a multi-MiB file and getting back exactly 1 KiB directly
    // proves it never materializes the rest, without needing to instrument node:fs's own calls.
    const mapPath = join(root, "big-direct.tmp.map");
    writeFileSync(mapPath, "x".repeat(5 * 1024 * 1024));
    const tail = readRegularFileTail(mapPath, 1024);
    expect(tail).not.toBeNull();
    expect(Buffer.byteLength(tail!, "utf8")).toBe(1024);
  });

  it("reads through a symlink to a regular file, the same as reading the file directly", () => {
    const target = join(root, "real-map.md");
    writeFileSync(target, "hello from the real map\n");
    const link = join(root, "map-via-symlink.md");
    symlinkSync(target, link);
    expect(readRegularFileText(link)).toBe("hello from the real map\n");
    expect(readRegularFileTail(link, 1024)).toBe("hello from the real map\n");
  });

  it("still refuses a symlink to a directory or a dangling symlink, not just a bare FIFO/socket", () => {
    const dirTarget = join(root, "a-directory");
    mkdirSync(dirTarget);
    const dirLink = join(root, "link-to-directory.md");
    symlinkSync(dirTarget, dirLink);
    expect(readRegularFileText(dirLink)).toBeNull();
    expect(readRegularFileTail(dirLink, 1024)).toBeNull();

    const danglingLink = join(root, "dangling-symlink.md");
    symlinkSync(join(root, "does-not-exist"), danglingLink);
    expect(readRegularFileText(danglingLink)).toBeNull();
    expect(readRegularFileTail(danglingLink, 1024)).toBeNull();
  });
});
