// A post-compact stage without a completion-indicating sample must not trust the hook that came before
// /compact. Managed /compact relays no hook of its own, so until compaction ends the newest hook
// is the preparation turn's Stop (idle). These tests compose the real monitor, usage store,
// enforcer, activity store and SessionTransport over an inert tmux adapter.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { ContextMonitor } from "../src/domain/context-monitor.js";
import { ClaudeCompactionEnforcer } from "../src/domain/claude-compaction-enforcer.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { SessionTransport, classifyPaneActivity } from "../src/domain/session-transport.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

// A synthetic busy pane: proves the mechanism (an active pane blocks the drain), not Claude's screen.
const COMPACTING_PANE = "⠋ Compacting conversation\nesc to interrupt";
const IDLE_PANE = "Conversation compacted\n❯ ";
// Claude's real shape for a compaction's first seconds: the status row has no timer yet, a
// progress row sits below it, and the framed composer is empty.
const BORDER = "─".repeat(60);
const COMPACTION_START_PANE = [
  "⏺ The restore map is written.",
  "",
  "✻ Compacting conversation…",
  "  ▰▰▰▰▰▰▰▱▱▱▱▱▱▱▱▱▱▱▱▱ 34%",
  "",
  BORDER,
  "❯ ",
  BORDER,
  "  ⏵⏵ accept edits on (shift+tab to cycle)",
].join("\n");
const COMPACTED_PANE = [
  "✻ Conversation compacted (ctrl+o for history)",
  "",
  BORDER,
  "❯ ",
  BORDER,
  "  ⏵⏵ accept edits on (shift+tab to cycle)",
].join("\n");

describe.each([false, true])("post-compact drain readiness (guarded=%s)", (guarded) => {
  let db: Database.Database;
  let home: string;
  let monitor: ContextMonitor;
  let enforcer: ClaudeCompactionEnforcer;
  let activity: AgentActivityStore;
  let realTransport: SessionTransport;
  let tmux: {
    capturePaneContent: ReturnType<typeof vi.fn>;
    sendText: ReturnType<typeof vi.fn>;
    sendKeys: ReturnType<typeof vi.fn>;
    [key: string]: unknown;
  };
  let sessionName: string;
  let clock: number;
  let pane: string;
  let deliver: boolean;
  let preparation: string[];
  let restoreNotice: ReturnType<typeof vi.fn>;

  const sidecar = () => join(home, "state", "context-usage", `${sessionName}.json`);
  const usage = (value: number | null, ageMs = 0) => writeFileSync(sidecar(), JSON.stringify({
    session_id: "fixture-session",
    session_name: sessionName,
    transcript_path: null,
    sampled_at: new Date(Date.now() - ageMs).toISOString(),
    context_window: { context_window_size: 200000, used_percentage: value, remaining_percentage: value == null ? null : 100 - value },
  }));
  const hook = (event: string, ageMs = 0, subtype?: string) => {
    const result = activity.recordHookEvent({
      runtime: "claude-code", sessionName, hookEvent: event, subtype, generation: "gen-1",
      occurredAt: new Date(clock - ageMs).toISOString(),
    });
    expect(result.ok).toBe(true);
  };
  const boundaryWrites = () => tmux.sendText.mock.calls
    .map((call) => String(call[1]))
    .filter((text) => text.includes("OpenRig post-compaction turn boundary."));

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    home = mkdtempSync(join(tmpdir(), "compaction-drain-readiness-"));
    mkdirSync(join(home, "state", "context-usage"), { recursive: true });
    const rigRepo = new RigRepository(db);
    const sessionRegistry = new SessionRegistry(db);
    const rig = rigRepo.createRig("drain");
    const node = rigRepo.addNode(rig.id, "worker", { runtime: "claude-code" });
    sessionName = "worker@drain";
    const session = sessionRegistry.registerSession(node.id, sessionName);
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, "claude_id", "fixture-session", "hook");
    sessionRegistry.updateBinding(node.id, { tmuxSession: sessionName });
    clock = Date.now();
    // Keep the enforcer, transport and idle deadline on the same simulated clock.
    // Host scheduling pauses must not consume this fixture's 40 ms idle budget.
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    pane = COMPACTING_PANE;
    deliver = false;
    preparation = [];
    restoreNotice = vi.fn(async () => undefined);
    activity = new AgentActivityStore({
      db, eventBus: new EventBus(db), now: () => new Date(clock),
      resolveOccupantGeneration: () => "gen-1", isRegisteredOccupantGeneration: () => true,
    });
    tmux = {
      hasSession: async () => true,
      readWindow: async () => null,
      probeSession: async () => ({ state: "present" }),
      getPanePid: async () => null,
      getPaneCommand: async () => null,
      capturePaneContent: vi.fn(async () => pane),
      sendText: vi.fn(async () => ({ ok: true })),
      sendKeys: vi.fn(async () => ({ ok: true })),
      listSessions: async () => [],
      listWindows: async () => [],
      listPanes: async () => [],
    };
    if (guarded) Object.assign(tmux, { deliveryGuard: new SeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name)) });
    realTransport = new SessionTransport({
      db, rigRepo, sessionRegistry, tmuxAdapter: tmux, agentActivityStore: activity,
      now: () => new Date(clock), sleep: async (ms: number) => { clock += ms; }, waitForIdlePollMs: 10,
    } as never);
    // Preparation and /compact go to a recording fake; after /compact the real transport delivers.
    const transport = {
      deliveryGuard: realTransport.deliveryGuard,
      send: async (name: string, text: string, opts: unknown) => {
        if (deliver) return realTransport.send(name, text, opts as never);
        preparation.push(text);
        const marker = text.match(/<!-- openrig-compaction-complete .*? -->/)?.[0];
        const target = text.match(/Write this attempt's complete restore map to ("(?:[^"\\]|\\.)*")/);
        if (marker && target) {
          const file = JSON.parse(target[1]!) as string;
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, `# Completed fixture map\n${marker}\n`);
        }
        return { ok: true };
      },
    } as unknown as SessionTransport;
    const settings = new SettingsStore(join(home, "settings.json"));
    settings.set("policies.claude_compaction.enabled", "true");
    settings.set("policies.claude_compaction.threshold_percent", "80");
    enforcer = new ClaudeCompactionEnforcer(settings, transport, {
      openrigHome: home, resolveOccupantGeneration: () => "gen-1", postCompactSendWaitMs: 40,
      onRestoreDeliveryFailure: restoreNotice,
    });
    monitor = new ContextMonitor(db, new ContextUsageStore(db, { stateDir: home, codexHomeDir: home }), undefined, enforcer);
  });

  afterEach(() => {
    monitor.stop();
    db.close();
    rmSync(home, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  async function compact() {
    usage(80);
    await monitor.pollOnce();
    await monitor.pollOnce();
    expect(preparation).toHaveLength(2);
    expect(preparation[1]).toMatch(/^\/compact/);
    expect(enforcer.hasPendingPostCompactStage(sessionName)).toBe(true);
    deliver = true;
  }

  it.each([
    ["a missing sidecar", "missing", 1_000],
    ["a malformed sidecar", "parse", 30_000],
    ["a null percentage", "null", 30_000],
  ])("with %s and the pre-compact idle hook, sends nothing while the pane is compacting, then drains once it is idle", async (_name, kind, hookAgeMs) => {
    await compact();
    hook("Stop", Number(hookAgeMs));
    if (kind === "missing") rmSync(sidecar(), { force: true });
    else if (kind === "parse") writeFileSync(sidecar(), "{");
    else usage(null);
    expect(classifyPaneActivity(pane).state).toBe("agent_active");

    await monitor.pollOnce();
    expect(tmux.sendText).not.toHaveBeenCalled();
    expect(tmux.sendKeys).not.toHaveBeenCalled();
    expect(enforcer.hasPendingPostCompactStage(sessionName)).toBe(true);

    // Compaction finishes: the pane shows an empty composer. No new hook is needed.
    pane = IDLE_PANE;
    await monitor.pollOnce();
    expect(boundaryWrites()).toHaveLength(1);
    await monitor.pollOnce();
    expect(boundaryWrites()).toHaveLength(1);
  });

  it.each(Object.entries({ busy: COMPACTING_PANE, timerless: COMPACTION_START_PANE, unreadable: "" })
    .flatMap(([name, screen]) => [1_000, 30_000].map(age => ({ name, screen, age }))))(
    "fresh high usage with a $age-ms old Stop and $name pane holds each owed stage until live idle",
    async ({ screen, age }) => {
      await compact(); // Retain the trigger's known, fresh 80% sample at the 80% policy.
      hook("Stop", age);
      const stages = ["compacting", "compacted", "restoring"];
      const messages = ["OpenRig post-compaction turn boundary.", "restoring this Claude session after compaction",
        "Now audit your compaction restore"];
      for (let index = 0; index < stages.length; index++) {
        pane = screen;
        const before = enforcer.observedCompaction(sessionName);
        expect(before?.stage).toBe(stages[index]);
        await monitor.pollOnce();
        expect(tmux.sendText).toHaveBeenCalledTimes(index);
        expect(tmux.sendKeys).toHaveBeenCalledTimes(index);
        expect(enforcer.observedCompaction(sessionName)?.stage).toBe(before?.stage);

        // No new hook/sample authorizes this advance: the actual pane becomes idle.
        pane = COMPACTED_PANE;
        await monitor.pollOnce();
        expect(tmux.sendText).toHaveBeenCalledTimes(index + 1);
        expect(tmux.sendKeys).toHaveBeenCalledTimes(index + 1);
        expect(tmux.sendText.mock.calls[index]?.[1]).toContain(messages[index]);
      }
      expect(boundaryWrites()).toHaveLength(1);
      expect(enforcer.hasPendingPostCompactStage(sessionName)).toBe(false);
      await monitor.pollOnce();
      expect(tmux.sendText).toHaveBeenCalledTimes(3);
      expect(tmux.sendKeys).toHaveBeenCalledTimes(3);
    },
  );

  it("Claude's timer-less compaction row reads as work only for pane-only readiness", () => {
    expect(classifyPaneActivity(COMPACTION_START_PANE).state).toBe("agent_idle");
    expect(classifyPaneActivity(COMPACTION_START_PANE, { timerlessStatusIsLive: true }).state).toBe("agent_active");
    expect(classifyPaneActivity(COMPACTION_START_PANE.replace("Compacting conversation…", "Running PreCompact hooks…"), { timerlessStatusIsLive: true }).state).toBe("agent_active");
    // A completed row has no trailing ellipsis, so the composer below it is still idle.
    expect(classifyPaneActivity(COMPACTED_PANE, { timerlessStatusIsLive: true }).state).toBe("agent_idle");
    expect(classifyPaneActivity(COMPACTED_PANE.replace("✻ Conversation compacted (ctrl+o for history)", "✻ Crunched for 2s"), { timerlessStatusIsLive: true }).state).toBe("agent_idle");
  });

  it("the real timer-less compaction screen sends nothing and keeps the stage pending, then drains once when the composer is alone", async () => {
    await compact();
    hook("Stop", 30_000);
    rmSync(sidecar(), { force: true });
    pane = COMPACTION_START_PANE;

    await monitor.pollOnce();
    expect(tmux.sendText).not.toHaveBeenCalled();
    expect(tmux.sendKeys).not.toHaveBeenCalled();
    expect(enforcer.hasPendingPostCompactStage(sessionName)).toBe(true);

    pane = COMPACTED_PANE;
    await monitor.pollOnce();
    expect(boundaryWrites()).toHaveLength(1);
    await monitor.pollOnce();
    expect(boundaryWrites()).toHaveLength(1);
  });

  it("an ordinary send's readiness on the same timer-less frame is unchanged", async () => {
    pane = COMPACTION_START_PANE;
    const result = await realTransport.send(sessionName, "ordinary message", { waitForIdleMs: 40 });
    expect(result.ok).toBe(true);
    expect(tmux.sendText).toHaveBeenCalledTimes(1);
  });

  it("a fresh permission-prompt hook refuses the drain even when the pane reads idle, as it does an ordinary send", async () => {
    await compact();
    rmSync(sidecar(), { force: true });
    pane = COMPACTED_PANE;
    hook("Notification", 1_000, "permission_prompt");

    await monitor.pollOnce();
    expect(tmux.sendText).not.toHaveBeenCalled();
    expect(tmux.sendKeys).not.toHaveBeenCalled();
    expect(enforcer.hasPendingPostCompactStage(sessionName)).toBe(true);
    const ordinary = await realTransport.send(sessionName, "ordinary message", { waitForIdleMs: 40 });
    expect(ordinary.ok).toBe(false);
    expect(tmux.sendText).not.toHaveBeenCalled();
  });

  it.each(["missing", "high"])("an unreadable pane with %s usage drains each owed stage after two unknown polls and reports it", async (sample) => {
    await compact();
    hook("Stop", 30_000);
    if (sample === "missing") rmSync(sidecar(), { force: true });
    pane = "";
    const map = JSON.parse(preparation[0]!.match(/Write this attempt's complete restore map to ("(?:[^"\\]|\\.)*")/)![1]!) as string;
    for (const [index, stage] of ["turn_boundary", "restore_prompt", "compliance_prompt"].entries()) {
      for (let poll = 0; poll < 2; poll++) {
        await monitor.pollOnce();
        expect(tmux.sendText).toHaveBeenCalledTimes(index);
        expect(enforcer.getOwedRestore(sessionName)?.lastDelivery?.reason).toBe("target_activity_unknown");
      }
      await monitor.pollOnce();
      expect(tmux.sendText).toHaveBeenCalledTimes(index + 1);
      expect(tmux.sendKeys).toHaveBeenCalledTimes(index + 1);
      const record = JSON.parse(readFileSync(join(dirname(map), "COMPACTION-STATE.json"), "utf8"));
      expect(record.lastDelivery).toMatchObject({ stage, ok: true, reason: "delivered_over_unreadable_pane", activity: { state: "unknown" } });
      if (index < 2) expect(enforcer.getOwedRestore(sessionName)?.detail).toContain("over a pane OpenRig couldn't read");
      await Promise.resolve();
      expect(restoreNotice.mock.calls.some(([failure]) => failure.lastDelivery.stage === stage && failure.lastDelivery.reason === "delivered_over_unreadable_pane")).toBe(true);
    }
    expect(enforcer.hasPendingPostCompactStage(sessionName)).toBe(false);
    await monitor.pollOnce();
    expect(tmux.sendText).toHaveBeenCalledTimes(3);
  });

  // Unknown readiness from an attempt without #2818's bounded fallback waits for that fallback, not an undeliverable
  // stage: no person is told it failed before the fallback attempt (still subject to the ordinary guards) has run.
  const failureNotices = () => restoreNotice.mock.calls.filter(([failure]) => !failure.lastDelivery.ok);

  it("two unknown polls and then the fallback delivering file no undeliverable notice", async () => {
    await compact();
    hook("Stop", 30_000);
    rmSync(sidecar(), { force: true });
    pane = "";
    await monitor.pollOnce();
    await monitor.pollOnce();
    await Promise.resolve();
    expect(enforcer.getOwedRestore(sessionName)?.lastDelivery).toMatchObject({ reason: "target_activity_unknown", failures: 2 });
    expect(failureNotices()).toEqual([]);
    await monitor.pollOnce();
    await Promise.resolve();
    expect(boundaryWrites()).toHaveLength(1);
    expect(failureNotices()).toEqual([]);
  });

  it("unknown polls and then a failed fallback attempt file one undeliverable notice", async () => {
    await compact();
    hook("Stop", 30_000);
    rmSync(sidecar(), { force: true });
    pane = "";
    tmux.sendText.mockResolvedValue({ ok: false, code: "send_failed", message: "the paste was refused" });
    await monitor.pollOnce();
    await monitor.pollOnce();
    await monitor.pollOnce();
    await Promise.resolve();
    expect(failureNotices()).toHaveLength(1);
    expect(failureNotices()[0]![0].lastDelivery).toMatchObject({ unknownAllowed: true, failures: 3 });
  });

  it("an ordinary refusal twice still files one undeliverable notice, as before", async () => {
    await compact();
    rmSync(sidecar(), { force: true });
    pane = COMPACTED_PANE;
    hook("Notification", 1_000, "permission_prompt");
    await monitor.pollOnce();
    await Promise.resolve();
    expect(failureNotices()).toEqual([]);
    await monitor.pollOnce();
    await Promise.resolve();
    expect(tmux.sendText).not.toHaveBeenCalled();
    expect(failureNotices()).toHaveLength(1);
    expect(failureNotices()[0]![0].lastDelivery.reason).not.toBe("target_activity_unknown");
  });

  it("an unreadable pane observation that exceeds the wait still gets bounded restore delivery", async () => {
    await compact();
    hook("Stop", 30_000);
    rmSync(sidecar(), { force: true });
    pane = "";
    tmux.capturePaneContent.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 70));
      return pane;
    });
    await monitor.pollOnce();
    await monitor.pollOnce();
    expect(tmux.sendText).not.toHaveBeenCalled();
    await monitor.pollOnce();
    expect(boundaryWrites()).toHaveLength(1);
    expect(enforcer.getOwedRestore(sessionName)?.lastDelivery?.reason).toBe("delivered_over_unreadable_pane");
  });

  it("positive busy evidence still holds after two unknown polls and breaks their run", async () => {
    await compact();
    hook("Stop", 30_000);
    rmSync(sidecar(), { force: true });
    pane = "";
    await monitor.pollOnce();
    await monitor.pollOnce();
    pane = COMPACTING_PANE;
    await monitor.pollOnce();
    expect(tmux.sendText).not.toHaveBeenCalled();
    pane = "";
    await monitor.pollOnce();
    await monitor.pollOnce();
    expect(tmux.sendText).not.toHaveBeenCalled();
    await monitor.pollOnce();
    expect(boundaryWrites()).toHaveLength(1);
  });

  it("ordinary wait-for-idle sends keep trusting a fresh idle hook", async () => {
    hook("Stop", 1_000);
    const result = await realTransport.send(sessionName, "ordinary message", { waitForIdleMs: 40 });
    expect(result.ok).toBe(true);
    expect(tmux.sendText).toHaveBeenCalledTimes(1);
  });
});

// #1641, traced by sk91: `rig compact` on a Claude seat whose hooks are silent and whose pane reads unknown. The real
// enforcer and SessionTransport over an inert tmux adapter; only the seat's arbitrated state is a stand-in. The seat's own
// idle report, given after the preparation request was written, lets the idle wait and the /compact send go. Today the
// attempt ends map_complete_seat_never_idle, and so does one whose report is from before that request.
describe("#1641: rig compact takes the seat's own idle report when the pane reads unknown", () => {
  const SESSION = "worker@my-team";
  const UNKNOWN_PANE = ["❯", "custom status line 1", "custom status line 2", "-- INSERT -- ⏵⏵ auto mode on",
    "Update available · run brew upgrade claude-code", "/rc"].join("\n");
  let db: Database.Database;
  let home: string;
  let clock: number;
  let writes: string[];
  let idleAt: number | null;
  let enforcer: ClaudeCompactionEnforcer;

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    home = mkdtempSync(join(tmpdir(), "compaction-self-report-"));
    const rigRepo = new RigRepository(db);
    const sessionRegistry = new SessionRegistry(db);
    const rig = rigRepo.createRig("my-team");
    const node = rigRepo.addNode(rig.id, "worker", { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, SESSION);
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, "claude_id", "fixture-session", "hook");
    sessionRegistry.updateBinding(node.id, { tmuxSession: SESSION });
    clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    writes = [];
    idleAt = null;
    let mapWritten = false;
    const tmux = {
      hasSession: async () => true,
      readWindow: async () => null,
      probeSession: async () => ({ state: "present" }),
      getPanePid: async () => null,
      getPaneCommand: async () => null,
      capturePaneContent: vi.fn(async () => UNKNOWN_PANE),
      // The seat answers the preparation request: it writes its map, and once the request is submitted (Enter) its own
      // status turns idle.
      sendText: vi.fn(async (_target: string, text: string) => {
        writes.push(text);
        const marker = text.match(/<!-- openrig-compaction-complete .*? -->/)?.[0];
        const target = text.match(/Write this attempt's complete restore map to ("(?:[^"\\]|\\.)*")/);
        if (marker && target) {
          const file = JSON.parse(target[1]!) as string;
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, `# Completed fixture map\n${marker}\n`);
          mapWritten = true;
        }
        return { ok: true };
      }),
      sendKeys: vi.fn(async () => {
        if (mapWritten && idleAt === null) idleAt = clock + 1;
        return { ok: true };
      }),
      listSessions: async () => [],
      listWindows: async () => [],
      listPanes: async () => [],
    };
    const seatActivity = {
      getSeatStateBySession: (name: string) => {
        if (name !== SESSION || idleAt === null) return null;
        const at = new Date(idleAt).toISOString();
        return { seatNodeId: node.id, activity: "idle-at-prompt", needsInput: { count: 0, reason: null }, needsInputEvidence: null,
          decidedBy: "self-report", decidedAt: at, seq: 2, changedAt: at, lastSwap: null,
          rungs: [{ rung: "self-report", sourceId: "claude:pid-json", trust: "authoritative", lastEvidenceAt: at }] };
      },
    };
    const transport = new SessionTransport({
      db, rigRepo, sessionRegistry, tmuxAdapter: tmux, seatActivity,
      now: () => new Date(clock), sleep: async (ms: number) => { clock += ms; }, waitForIdlePollMs: 100,
    } as never);
    const settings = new SettingsStore(join(home, "settings.json"));
    settings.set("policies.claude_compaction.enabled", "true");
    settings.set("policies.claude_compaction.threshold_percent", "80");
    enforcer = new ClaudeCompactionEnforcer(settings, transport, {
      openrigHome: home, resolveOccupantGeneration: () => "gen-1", manualPrepWaitMs: 3_000,
      now: () => clock, sleep: async (ms: number) => { clock += ms; },
    });
  });

  afterEach(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const compacts = () => writes.filter((text) => text.startsWith("/compact"));
  const manual = () => enforcer.triggerManualCompact({ sessionName: SESSION, runtime: "claude-code", usedPercentage: 90 }, { operatorInitiated: true });

  it("premise: the pane reads unknown", () => {
    expect(classifyPaneActivity(UNKNOWN_PANE, { runtime: "claude-code" })).toMatchObject({ state: "unknown", reason: "no_activity_signal" });
  });

  it("an idle report given after the preparation request sends /compact", async () => {
    expect(await manual()).toMatchObject({ triggered: true, stage: "compact-sent" });
    expect(writes[0]).toContain("OpenRig manual compaction was requested");
    expect(compacts()).toHaveLength(1);
  });

  it("an idle report from before the preparation request sends no /compact, as today", async () => {
    idleAt = clock - 60_000;
    // Today's ending for this seat: the idle wait reads unknown until the deadline, which then stops the attempt.
    expect(await manual()).toMatchObject({ triggered: false, reason: "map_complete_seat_never_idle" });
    expect(writes[0]).toContain("OpenRig manual compaction was requested");
    expect(compacts()).toEqual([]);
  });
});
