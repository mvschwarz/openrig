// OBS1 (11-28): a fresh Claude can lose its first startup Enter while its paste hasn't drawn yet. The first look then finds
// the input box empty, which used to count as submitted, and ready was published with the prompt left staged. A seat that
// runs Claude's activity hooks now counts it submitted only on Claude's own UserPromptSubmit report, or looks again.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { seatDeliveryGuardSchema } from "../src/db/migrations/087_seat_delivery_guard.js";
import { SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";
import { AgentActivityStore, occupantRuntimeHookRecorded } from "../src/domain/agent-activity-store.js";
import * as activityStore from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { StartupOrchestrator, type StartupInput } from "../src/domain/startup-orchestrator.js";
import { STARTUP_SUBMIT_EVIDENCE_WAIT_MS } from "../src/domain/startup-submission-evidence.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

type Scenario = {
  /** The seat's plan selects Claude's activity hooks. */
  hooks?: boolean;
  /** Claude's hooks report SessionStart at the first Enter. */
  sessionStart?: boolean;
  /** Claude reports UserPromptSubmit when it takes a prompt. */
  reports?: boolean;
  /** The first paste draws only by this capture (1-based): until then the box is empty and Enter is lost. */
  drawsAtCapture?: number;
  /** What the box shows when the late paste draws (default: our paste). */
  drawnInstead?: string;
};

describe("a fresh Claude start's first send waits for Claude's own report", () => {
  const dbs: ReturnType<typeof createFullTestDb>[] = [];
  afterEach(() => { vi.restoreAllMocks(); for (const db of dbs.splice(0)) db.close(); });

  function fixture({ hooks = true, sessionStart = true, reports = true, drawsAtCapture, drawnInstead }: Scenario) {
    const db = createFullTestDb(); dbs.push(db); db.exec(outboxEntriesSchema.sql); db.exec(seatDeliveryGuardSchema.sql);
    const registry = new SessionRegistry(db), eventBus = new EventBus(db);
    const repo = new RigRepository(db), rig = repo.createRig("obs1");
    const node = repo.addNode(rig.id, "worker", { runtime: "claude-code" });
    const name = "worker@obs1", session = registry.registerSession(node.id, name);
    registry.updateStatus(session.id, "running");
    registry.updateBinding(node.id, { tmuxSession: name, tmuxPane: "%1" });
    const hook = (rawEvent: string) => eventBus.emit({ type: "agent.activity", rigId: rig.id, nodeId: node.id, sessionName: name, runtime: "claude-code",
      activity: { state: "running", reason: rawEvent, evidenceSource: "runtime_hook", sampledAt: new Date().toISOString(), eventAt: new Date().toISOString(), rawEvent } } as never);
    let composer = "", pending: string | null = null, enters = 0, captures = 0;
    const submitted: string[] = [];
    const guard = new SeatDeliveryGuard(db, (target) => target === name || target === node.id
      ? { nodeId: node.id, session: name, occupant: null, pane: "%1" } : null);
    const tmux = {
      deliveryGuard: guard,
      probeSession: vi.fn(async () => ({ state: "present" as const })),
      listPanes: vi.fn(async () => [{ id: "%1", index: 0, cwd: "/fixture", width: 80, height: 24, active: true }]),
      getPanePid: vi.fn(async () => 4242),
      getPaneCommand: vi.fn(async () => "claude"),
      sendText: vi.fn(async (_name: string, text: string) => {
        if (drawsAtCapture !== undefined && pending === null && !submitted.length && !composer) pending = text; else composer += text;
        return { ok: true as const };
      }),
      sendKeys: vi.fn(async (_name: string, keys: string[]) => {
        expect(keys).toEqual(["Enter"]);
        if (++enters === 1 && sessionStart) hook("SessionStart");
        if (composer) { submitted.push(composer); composer = ""; if (reports) hook("UserPromptSubmit"); }
        return { ok: true as const };
      }),
      capturePaneContent: vi.fn(async (_target: string, scrollback = 50): Promise<string | null> => {
        if (pending !== null && ++captures >= drawsAtCapture!) { composer = drawnInstead ?? pending; pending = null; }
        const screen = `Previous turn\n────────────────────\n❯ ${composer}\n────────────────────\n⏵⏵ accept edits on (shift+tab to cycle)\n`;
        return screen.split("\n").slice(-(scrollback + 24)).join("\n");
      }),
      capturePaneScreen: vi.fn(async () => `────────────────────\n❯ ${composer}\n────────────────────\n⏵⏵ accept edits on (shift+tab to cycle)\n`),
    };
    const sleep = vi.fn(async (_ms: number) => {});
    const adapter = {
      runtime: "claude-code", project: vi.fn(async () => ({ projected: [], skipped: [], failed: [], warnings: [] as string[] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      launchHarness: vi.fn(async () => ({ ok: true })), checkReady: vi.fn(async () => ({ ready: true })),
    } as unknown as RuntimeAdapter;
    const orch = new StartupOrchestrator({ db, sessionRegistry: registry, eventBus, tmuxAdapter: tmux as unknown as TmuxAdapter,
      readFile: () => "", sleep, listProcesses: async () => [] });
    const entries = hooks ? [{ category: "runtime_resource", resourceType: "claude_activity_hooks", effectiveId: "claude-activity-hooks" }] : [];
    const start = (overrides: Partial<StartupInput> = {}) => orch.startNode({ rigId: rig.id, nodeId: node.id, sessionId: session.id,
      binding: { id: "binding", nodeId: node.id, tmuxSession: name, tmuxPane: "%1", tmuxWindow: null, cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: "/fixture" },
      adapter, plan: { runtime: "claude-code", cwd: "/fixture", entries, startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] } as unknown as StartupInput["plan"],
      resolvedStartupFiles: [],
      startupActions: [{ type: "send_text", builtin: "session_identity", value: "OpenRig session identity: worker@obs1", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true }],
      isRestore: false, ...overrides,
    });
    return { start, tmux, sleep, submitted, db, node, eventBus, registry, hook, setComposer: (text: string) => { composer = text; pending = null; }, composer: () => composer, unsent: () => composer || pending || "", enters: () => enters };
  }

  const waits = (sleep: ReturnType<typeof vi.fn>) => sleep.mock.calls.filter(([ms]) => ms === 100).length;

  it("a delayed prior occupant report cannot confirm this occupant's undrawn prompt", async () => {
    const f = fixture({ drawsAtCapture: 2 });
    const prior = f.registry.mintOccupantTenure(f.node.id, "initial").generationUuid;
    f.registry.mintOccupantTenure(f.node.id, "fresh");
    const store = new AgentActivityStore({ db: f.db, eventBus: f.eventBus });
    let ticks = 0;
    f.sleep.mockImplementation(async ms => {
      if (ms === 100 && ++ticks === 1) store.recordHookEvent({ runtime: "claude-code", sessionName: "worker@obs1", hookEvent: "UserPromptSubmit", generation: prior });
    });
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(f.unsent()).toBe("");
    expect(f.submitted).toHaveLength(1);
    expect(f.enters()).toBe(2);
  });

  it.each([false, true])("accepts the current process report after adoption=%s", async adopted => {
    const f = fixture({ reports: false, sessionStart: false });
    const generation = f.registry.mintOccupantTenure(f.node.id, "initial").generationUuid;
    if (adopted) f.registry.mintOccupantTenure(f.node.id, "adopt");
    const store = new AgentActivityStore({ db: f.db, eventBus: f.eventBus });
    f.sleep.mockImplementation(async ms => {
      if (ms === 100) store.recordHookEvent({ runtime: "claude-code", sessionName: "worker@obs1", hookEvent: "UserPromptSubmit", generation });
    });
    const result = await f.start();
    expect((result as { submission?: unknown }).submission).toBeUndefined();
    expect(waits(f.sleep)).toBe(1);
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(1);
  });

  it("a submit report arriving during the second capture confirms the prompt", async () => {
    const f = fixture({ reports: false });
    const capture = f.tmux.capturePaneContent.getMockImplementation()!;
    let looks = 0;
    f.tmux.capturePaneContent.mockImplementation(async (...args) => {
      const result = await capture(...args);
      if (++looks === 2) f.hook("UserPromptSubmit");
      return result;
    });
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect((result as { submission?: unknown }).submission).toBeUndefined();
    expect(f.enters()).toBe(1);
  });

  it("a fault setting up the watch keeps the single look: the prompt is still submitted, never left between paste and Enter", async () => {
    const f = fixture({});
    const tenure = f.registry.currentOccupantTenure.bind(f.registry);
    let faulted = false;
    vi.spyOn(f.registry, "currentOccupantTenure").mockImplementation((nodeId: string) => {
      if (!faulted && f.tmux.sendText.mock.calls.length > 0) { faulted = true; throw new Error("fixture ledger fault"); }
      return tenure(nodeId);
    });
    const result = await f.start();
    expect(faulted).toBe(true);
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(f.enters()).toBe(1);
    expect(f.unsent()).toBe("");
    expect(waits(f.sleep)).toBe(0);   // no watch, so no wait: today's single look
  });

  it("an Enter exception releases the observer", async () => {
    const f = fixture({});
    const before = f.eventBus.subscriberCount;
    f.tmux.sendKeys.mockRejectedValueOnce(new Error("fixture Enter failure"));
    await f.start().catch(() => {});
    expect(f.eventBus.subscriberCount).toBe(before);
  });

  it("a report while the guarded retry looks confirms without another Enter", async () => {
    const f = fixture({ drawsAtCapture: 2 });
    const capture = f.tmux.capturePaneContent.getMockImplementation()!;
    let looks = 0;
    f.tmux.capturePaneContent.mockImplementation(async (...args) => {
      if (++looks === 3) { f.setComposer(""); f.hook("UserPromptSubmit"); }
      return capture(...args);
    });
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect((result as { submission?: unknown }).submission).toBeUndefined();
    expect(f.enters()).toBe(1);
    expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
  });

  it("the reported failure, repaired: an Enter lost before the paste drew is retried once the prompt shows, and ready follows Claude's report", async () => {
    const f = fixture({ drawsAtCapture: 2 });
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect((result as { submission?: unknown }).submission).toBeUndefined();
    expect(f.submitted).toHaveLength(1);
    expect(f.submitted[0]).toContain("OpenRig session identity");
    expect(f.composer()).toBe("");
    expect(f.enters()).toBe(2);                       // the lost Enter, then one guarded retry; nothing is pasted twice
    expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
    expect(waits(f.sleep)).toBe(STARTUP_SUBMIT_EVIDENCE_WAIT_MS / 100);
  });

  it("a prompt Claude reports taking is confirmed at once, with no extra wait or look", async () => {
    const storedRead = vi.spyOn(activityStore, "occupantRuntimeHookRecorded");
    const f = fixture({});
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect((result as { submission?: unknown }).submission).toBeUndefined();
    expect(waits(f.sleep)).toBe(0);
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(1);
    expect(storedRead).not.toHaveBeenCalled();
  });

  it("a report arriving in the wait confirms the prompt without reading retained hooks", async () => {
    const storedRead = vi.spyOn(activityStore, "occupantRuntimeHookRecorded");
    const f = fixture({ sessionStart: false, reports: false });
    const store = new AgentActivityStore({ db: f.db, eventBus: f.eventBus });
    const generation = f.registry.currentOccupantTenure(f.node.id)!.generationUuid;
    f.sleep.mockImplementation(async ms => {
      if (ms === 100) store.recordHookEvent({ runtime: "claude-code", sessionName: "worker@obs1", hookEvent: "UserPromptSubmit", generation });
    });
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect((result as { submission?: unknown }).submission).toBeUndefined();
    expect(waits(f.sleep)).toBe(1);
    expect(storedRead).not.toHaveBeenCalled();
  });

  it("an empty box without Claude's report, from a seat whose hooks run, makes ready say the submission is unverified", async () => {
    const f = fixture({ reports: false });
    const result = await f.start() as { ok: boolean; startupStatus: string; submission?: { status: string; reasons: string[] } };
    expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "unverified" } });
    expect(result.submission!.reasons.join(" ")).toContain("Claude did not report taking the prompt");
    expect(f.enters()).toBe(1);
  });

  it("a seat that selected the hooks but reports nothing keeps the empty box's reading after looking again", async () => {
    const f = fixture({ sessionStart: false, reports: false });
    const result = await f.start();
    expect((result as { submission?: unknown }).submission).toBeUndefined();
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(2);
  });

  // CodeRabbit on #4096: Claude's SessionStart can land before startup starts listening for this send's report.
  const recordedBeforeListening = (f: ReturnType<typeof fixture>, generation: string) =>
    new AgentActivityStore({ db: f.db, eventBus: f.eventBus })
      .recordHookEvent({ runtime: "claude-code", sessionName: "worker@obs1", hookEvent: "SessionStart", generation });

  it("this occupant's SessionStart, reported before listening began, still shows its hooks run: an unreported empty box is unverified", async () => {
    const storedRead = vi.spyOn(activityStore, "occupantRuntimeHookRecorded");
    const f = fixture({ sessionStart: false, reports: false });
    recordedBeforeListening(f, f.registry.mintOccupantTenure(f.node.id, "initial").generationUuid);
    const result = await f.start() as { submission?: { status: string; reasons: string[] } };
    expect(result.submission).toMatchObject({ status: "unverified" });
    expect(result.submission!.reasons.join(" ")).toContain("Claude did not report taking the prompt");
    expect(f.enters()).toBe(1);
    expect(storedRead).toHaveBeenCalledTimes(1);
  });

  it("the same after a guarded retry: an earlier SessionStart and no report make it unverified", async () => {
    const f = fixture({ sessionStart: false, reports: false, drawsAtCapture: 2 });
    recordedBeforeListening(f, f.registry.mintOccupantTenure(f.node.id, "initial").generationUuid);
    const result = await f.start() as { submission?: { status: string; reasons: string[] } };
    expect(result.submission).toMatchObject({ status: "unverified" });
    expect(result.submission!.reasons.join(" ")).toContain("after the guarded retry");
    expect(f.enters()).toBe(2);
  });

  it("a previous occupant's stored SessionStart doesn't count as this occupant's hooks", async () => {
    const f = fixture({ sessionStart: false, reports: false });
    const prior = f.registry.mintOccupantTenure(f.node.id, "initial").generationUuid;
    f.registry.mintOccupantTenure(f.node.id, "fresh");
    recordedBeforeListening(f, prior);
    const result = await f.start();
    expect((result as { submission?: unknown }).submission).toBeUndefined();   // the reading a seat with silent hooks keeps
  });

  it("this occupant's stored hook is not lost behind a burst of delayed previous-occupant hooks", async () => {
    const f = fixture({ sessionStart: false, reports: false });
    const prior = f.registry.mintOccupantTenure(f.node.id, "initial").generationUuid;
    const current = f.registry.mintOccupantTenure(f.node.id, "fresh").generationUuid;
    recordedBeforeListening(f, current);
    const store = new AgentActivityStore({ db: f.db, eventBus: f.eventBus });
    for (let i = 0; i < 200; i++) {
      store.recordHookEvent({ runtime: "claude-code", sessionName: "worker@obs1", hookEvent: "Stop", generation: prior });
    }
    const result = await f.start() as { submission?: { status: string; reasons: string[] } };
    expect(result.submission).toMatchObject({ status: "unverified" });
    expect(result.submission!.reasons.join(" ")).toContain("Claude did not report taking the prompt");
    expect(f.enters()).toBe(1);
  });

  it.each([
    { kind: "adopted", rawEvent: "SessionStart", unverified: true },
    { kind: "earlier submit", rawEvent: "UserPromptSubmit", unverified: true },
    { kind: "unstamped", rawEvent: "SessionStart", unverified: false },
  ])("a stored $kind hook identifies hook availability, never this prompt's submission", async ({ kind, rawEvent, unverified }) => {
    const f = fixture({ sessionStart: false, reports: false });
    const generation = f.registry.mintOccupantTenure(f.node.id, "initial").generationUuid;
    new AgentActivityStore({ db: f.db, eventBus: f.eventBus }).recordHookEvent({ runtime: "claude-code",
      sessionName: "worker@obs1", hookEvent: rawEvent, ...(kind === "unstamped" ? {} : { generation }) });
    if (kind === "adopted") {
      // The same process's recorded hook can be older than its latest no-launch adoption.
      f.db.prepare("UPDATE events SET created_at = datetime('now', '-10 minutes') WHERE node_id = ? AND type = 'agent.activity'").run(f.node.id);
      f.registry.mintOccupantTenure(f.node.id, "adopt");
    }
    const result = await f.start() as { submission?: { status: string } };
    if (unverified) expect(result.submission).toMatchObject({ status: "unverified" });
    else expect(result.submission).toBeUndefined();
    expect(f.enters()).toBe(1);
  });

  it("only a stamped runtime hook in this node's retained records establishes hook availability", () => {
    const f = fixture({});
    const append = f.db.prepare("INSERT INTO events (type, node_id, payload) VALUES ('agent.activity', ?, ?)");
    for (const payload of ["{", "null", "{}",
      JSON.stringify({ activity: { evidenceSource: "runtime_hook", generation: 42 } }),
      JSON.stringify({ activity: { evidenceSource: "runtime_hook", generation: null } }),
      JSON.stringify({ activity: { evidenceSource: "pane", generation: "current" } }),
      JSON.stringify({ activity: { evidenceSource: "runtime_hook", generation: "old" } }),
    ]) append.run(f.node.id, payload);
    const current = JSON.stringify({ activity: { evidenceSource: "runtime_hook", generation: "current" } });
    append.run("another-node", current);
    expect(occupantRuntimeHookRecorded(f.db, f.node.id, (generation) => generation === "current")).toBe(false);
    append.run(f.node.id, current);
    expect(occupantRuntimeHookRecorded(f.db, f.node.id, (generation) => generation === "current")).toBe(true);
  });

  it("a seat without the hooks keeps today's single look (the remaining limit)", async () => {
    const f = fixture({ hooks: false, drawsAtCapture: 2 });
    const result = await f.start();
    expect((result as { submission?: unknown }).submission).toBeUndefined();
    expect(waits(f.sleep)).toBe(0);
    expect(f.unsent()).toContain("OpenRig session identity");   // still unsent: no report to wait for on this seat
  });

  it("a person's text in the box when it draws is never submitted", async () => {
    const f = fixture({ drawsAtCapture: 2, drawnInstead: "a person's draft" });
    const result = await f.start() as { submission?: { status: string; reasons: string[] } };
    expect(result.submission).toMatchObject({ status: "unverified" });
    expect(f.enters()).toBe(1);
    expect(f.composer()).toBe("a person's draft");
    expect(f.submitted).toEqual([]);
  });
});
