// OPR.0.4.1.10 — rig send interactive-prompt / permission-block guard: KEYSTONE regression.
// Reproduces the 2026-06-20 footgun (a peer rig-send submitted an open AskUserQuestion default and
// shipped a release) and proves it is impossible by default. K-1..K-6 from the impl-prd plus the
// guard-required amendment tests (audit all-or-nothing, danger+wait rejection, send-readiness
// freshness fallback). Detector covered on BOTH the fresh-runtime-hook path and the capture-pane
// fallback (Codex's sole prompt guard — exact render from qa-codex-approval-render-research-20260627).
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport, classifyPaneActivity } from "../src/domain/session-transport.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { RunnerCore } from "../src/adapters/pi-runner.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { createFullTestDb } from "./helpers/test-app.js";
import type { PreparedInput } from "../src/domain/runtime-adapter.js";

// The open ship-authorizing AskUserQuestion from the 2026-06-20 incident (highlighted default first).
const SHIP_PROMPT = [
  "Authorize the 0.4.0 release?",
  "",
  "❯ 1. Authorize publish → @latest (Recommended)",
  "  2. Roll back",
  "  3. Hold",
].join("\n");

// Exact Codex v0.139.0 command-approval render (qa research). Codex does NOT emit a needs_input hook,
// so the capture-pane fallback is its only guard.
const CODEX_APPROVAL = [
  "  Would you like to run the following command?",
  "",
  "  Reason: Do you want to allow running exactly `touch /tmp/x`?",
  "",
  "  $ touch /tmp/x",
  "",
  "› 1. Yes, proceed (y)",
  "  2. Yes, and don't ask again (p)",
  "  3. No, and tell Codex what to do differently (esc)",
  "",
  "  Press enter to confirm or esc to cancel",
].join("\n");

function mockTmux(overrides?: Partial<{
  hasSession: (name: string) => Promise<boolean>;
  sendText: (target: string, text: string) => Promise<TmuxResult>;
  sendKeys: (target: string, keys: string[]) => Promise<TmuxResult>;
  capturePaneContent: TmuxAdapter["capturePaneContent"];
  getPaneCommand: (paneId: string) => Promise<string | null>;
}>): TmuxAdapter {
  return {
    hasSession: overrides?.hasSession ?? (async () => true),
    probeSession: async (name: string) =>
      (await (overrides?.hasSession ?? (async () => true))(name))
        ? { state: "present" as const }
        : { state: "absent" as const },
    sendText: overrides?.sendText ?? (async () => ({ ok: true as const })),
    sendKeys: overrides?.sendKeys ?? (async () => ({ ok: true as const })),
    capturePaneContent: overrides?.capturePaneContent ?? (async () => "idle\n❯ "),
    createSession: async () => ({ ok: true as const }),
    killSession: async () => ({ ok: true as const }),
    listSessions: async () => [],
    listWindows: async () => [],
    listPanes: async () => [],
    startPipePane: async () => ({ ok: true as const }),
    stopPipePane: async () => ({ ok: true as const }),
    getPanePid: async () => null,
    getPaneCommand: overrides?.getPaneCommand ?? (async () => null),
  } as unknown as TmuxAdapter;
}

describe("OPR.0.4.1.10 rig send prompt/permission guard (keystone)", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let agentActivityStore: AgentActivityStore;
  let rigId: string;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(db);
    sessionRegistry = new SessionRegistry(db);
    eventBus = new EventBus(db);
    agentActivityStore = new AgentActivityStore({ db, eventBus });
    const rig = rigRepo.createRig("my-rig");
    rigId = rig.id;
    const node = rigRepo.addNode(rig.id, "dev.impl", { role: "worker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@my-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateBinding(node.id, { tmuxSession: "dev-impl@my-rig" });
  });

  // Seed a Codex seat (Codex emits no needs_input Notification — its guard is the PermissionRequest
  // hook (hook-primary) + the capture-pane fallback).
  function seedCodexSeat(name = "dev-qa@my-rig") {
    const node = rigRepo.addNode(rigId, "dev.qa", { role: "worker", runtime: "codex" });
    const session = sessionRegistry.registerSession(node.id, name);
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateBinding(node.id, { tmuxSession: name });
    return name;
  }
  afterEach(() => db.close());

  function makeTransport(tmux: TmuxAdapter, opts?: {
    withBus?: boolean;
    now?: () => Date;
    activityEndpointFile?: () => { baseUrl: string; token: string } | null;
    prepareInput?: (session: string, text: string) => PreparedInput;
  }) {
    return new SessionTransport({
      db, rigRepo, sessionRegistry, tmuxAdapter: tmux, agentActivityStore,
      runtimeAdapters: { "omp-tui": { prepareInput: opts?.prepareInput ?? (() => async () => {}) } },
      ...(opts?.withBus === false ? {} : { eventBus }),
      ...(opts?.now ? { now: opts.now } : {}),
      ...(opts?.activityEndpointFile ? { activityEndpointFile: opts.activityEndpointFile } : {}),
    });
  }

  function spies() {
    const sendText = vi.fn(async () => ({ ok: true as const }));
    const sendKeys = vi.fn(async () => ({ ok: true as const }));
    return { sendText, sendKeys };
  }

  function overrideEvents(): Array<Record<string, unknown>> {
    const rows = db.prepare("SELECT payload FROM events WHERE type = 'transport.prompt_override' ORDER BY seq").all() as Array<{ payload: string }>;
    return rows.map((r) => JSON.parse(r.payload) as Record<string, unknown>);
  }

  function seedOmp() {
    const seat = "omp-input@my-rig";
    const node = rigRepo.addNode(rigId, "omp.input", { role: "worker", runtime: "omp-tui" });
    const session = sessionRegistry.registerSession(node.id, seat);
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateBinding(node.id, { tmuxSession: seat });
    agentActivityStore.recordHookEvent({ runtime: "omp-tui", sessionName: seat, hookEvent: "Stop", subtype: "end_turn" });
    return seat;
  }

  it.each([["\x1b[B", "Down"], ["\x1bOA", "Up"]])("sends the named OMP menu key for %j once without pasting or submitting", async (sequence, key) => {
    const seat = seedOmp();
    agentActivityStore.recordHookEvent({ runtime: "omp-tui", sessionName: seat, hookEvent: "Notification", subtype: "permission_prompt" });
    const { sendText, sendKeys } = spies();
    const transport = makeTransport(mockTmux({ sendText, sendKeys }));
    const result = await transport.send(seat, sequence, { dangerouslyInteract: true, verify: true, reason: "Inspect the next menu choice" });
    expect(result).toMatchObject({ ok: true, sent: true, verified: false, promptInteraction: "unverified" });
    expect(overrideEvents()).toHaveLength(1);
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys.mock.calls).toHaveLength(1);
    expect(sendKeys).toHaveBeenCalledWith(seat, [key], expect.any(Function), expect.any(Object));
  });

  it("recognizes the OMP approval choices when the activity hook has aged out", async () => {
    const seat = seedOmp();
    const { sendText, sendKeys } = spies();
    const menu = ["│ ❯ Approve │", "│   Approve bash for this session │", "│   Deny │",
      "│ ↑/↓ choose · enter select · ctrl+y approve · esc deny · type to deny and steer │"].join("\n");
    const transport = makeTransport(mockTmux({ capturePaneContent: async () => menu, sendText, sendKeys }),
      { now: () => new Date(Date.now() + 600_000) });
    expect(await transport.send(seat, "\x1b[B", { dangerouslyInteract: true, reason: "Inspect next choice" }))
      .toMatchObject({ ok: true, promptInteraction: "unverified" });
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).toHaveBeenCalledTimes(1);
  });

  // Stock OMP 18.22.0 docks the key hints below a full-width divider.
  const ompApprovalFooter = "│ ↑/↓ choose · ⏎ select · Ctrl+⏎/Ctrl+Q approve · ⎋ deny · Ctrl+O details · type to deny and steer │";
  const ompApprovalChoices = [
    "╭─ Allow tool: bash ─────╮", "│ Command: pwd │",
    "│ ❯ Approve │", "│   Approve bash for this session │", "│   Deny │",
  ];
  it("checks a visible native approval after an idle hook and permits a menu quoted above the editor", async () => {
    const seat = seedOmp();
    const { sendText, sendKeys } = spies();
    let pane = [...ompApprovalChoices, "├────────────────────────┤", ompApprovalFooter, "╰────────────────────────╯"].join("\n");
    const transport = makeTransport(mockTmux({ capturePaneContent: async () => pane, sendText, sendKeys }));
    expect(await transport.send(seat, "first")).toMatchObject({ ok: false, reason: "target_needs_input" });
    expect(sendText).not.toHaveBeenCalled();
    pane += "\nThe operator quoted the old menu above.\n❯ ";
    expect(await transport.send(seat, "second")).toMatchObject({ ok: true });
    expect(sendText).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["Switch Model", "Configuration error", "↓/↑ models · ⏎ use for this session · ⇥ provider · type to search · @ quick roles · ⎋ close"],
    ["Switch Task Model", "Task subagent switch — spawned task agents use this model", "↑/↓ models · ⏎ use for Task subagents · ⇥ provider · type to search · ⎋ close"],
    ["Switch Model", "Quick role switch — applies its model and thinking for this session", "↑/↓ roles · ⏎ apply role model · type to search · ⎋ close"],
    ["Switch Model", "Session-only switch — role…", "↑/↓ models · ⏎ use for…"],
  ])("blocks an ordinary send at a current OMP %s picker after an idle hook (%s)", async (title, status, hints) => {
    const seat = seedOmp();
    const { sendText, sendKeys } = spies();
    let pane = ["╭─ " + title + " ─────────╮", "│ " + status + " │", "│ ❯ provider/model │", "│ " + hints + " │", "╰──────────────────╯"].join("\n");
    const transport = makeTransport(mockTmux({ capturePaneContent: async () => pane, sendText, sendKeys }));
    expect(await transport.send(seat, "hello")).toMatchObject({
      ok: false, reason: "target_needs_input", activity: { reason: "selection_prompt" },
    });
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
    pane += "\nHere is the menu we saw.\n❯ ";
    expect(await transport.send(seat, "hello")).toMatchObject({ ok: true });
  });

  // Stock OMP 18.22 draws its running timer and empty composer gutter below an open approval.
  const ompApprovalFrame = [...ompApprovalChoices, "├────────────────────────┤", ompApprovalFooter, "╰────────────────────────╯"];
  const ompStatusBand = "⠇ 1m > ◔ example-model > 📁 /project > $0.00 ▶─2%────────1M─";
  it.each([
    [15_000, [ompStatusBand, "╰─"], "runtime_hook"],
    [15_001, [ompStatusBand, "╰─"], "pane_heuristic"],
    [100_845, [ompStatusBand, "╰─"], "pane_heuristic"],
    [84_903, [], "pane_heuristic"],
  ] as const)("guards the OMP approval at hook age %d ms with trailer %j", async (age, trailer, evidenceSource) => {
    const seat = seedOmp();
    const occurredAt = new Date();
    agentActivityStore.recordHookEvent({ runtime: "omp-tui", sessionName: seat, hookEvent: "Notification",
      subtype: "permission_prompt", occurredAt: occurredAt.toISOString() });
    const menu = [...ompApprovalFrame, ...trailer].join("\n");
    const { sendText, sendKeys } = spies();
    const transport = makeTransport(mockTmux({ capturePaneContent: async () => menu, sendText, sendKeys }),
      { now: () => new Date(occurredAt.getTime() + age) });
    expect(await transport.send(seat, "ordinary message")).toMatchObject({
      ok: false, reason: "target_needs_input", activity: { reason: "permission_prompt", evidenceSource },
    });
    expect(await transport.send(seat, "\x1b[B", { dangerouslyInteract: true, reason: "Inspect next choice" }))
      .toMatchObject({ ok: true, sent: true, promptInteraction: "unverified" });
    expect(overrideEvents()).toHaveLength(1);
    expect(sendKeys).toHaveBeenCalledExactlyOnceWith(seat, ["Down"], expect.any(Function), expect.any(Object));
    expect(sendText).not.toHaveBeenCalled();
  });

  it.each([
    ["new output", "The tool finished.", ompStatusBand, "╰─"],
    ["operator draft", ompStatusBand, "╰─ working on this"],
    ["ordinary text above the gutter", "The tool finished.", "╰─"],
  ])("does not read an old OMP approval as current with %s below it", (_label, ...tail) => {
    const pane = [...ompApprovalFrame, ...tail].join("\n");
    expect(classifyPaneActivity(pane, { runtime: "omp-tui" }).reason).not.toBe("permission_prompt");
  });

  it.each([
    ["├────────────────────────┤", "│ ⏎ deny and send · Ctrl+Q approve · ⎋ deny │"],
    ["│ unrelated output │", ompApprovalFooter],
  ])("sends an explicit delayed OMP arrow even when the pane no longer shows navigable choices (%s, %s)", async (separator, footer) => {
    const seat = seedOmp();
    agentActivityStore.recordHookEvent({ runtime: "omp-tui", sessionName: seat, hookEvent: "Notification", subtype: "permission_prompt" });
    const menu = [...ompApprovalChoices, separator, footer, "╰────────────────────────╯"].join("\n");
    const { sendText, sendKeys } = spies();
    const transport = makeTransport(mockTmux({ capturePaneContent: async () => menu, sendText, sendKeys }),
      { now: () => new Date(Date.now() + 84_903) });
    expect(await transport.send(seat, "\x1b[B", { dangerouslyInteract: true, reason: "Inspect next choice" }))
      .toMatchObject({ ok: true, sent: true, warning: expect.any(String) });
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).toHaveBeenCalledExactlyOnceWith(seat, ["Down"], expect.any(Function), expect.any(Object));
    expect(overrideEvents()).toHaveLength(1);
  });

  it("refuses a single OMP arrow at an unrecognized pane when the audit cannot be persisted", async () => {
    const seat = seedOmp();
    const { sendText, sendKeys } = spies();
    const transport = makeTransport(mockTmux({ capturePaneContent: async () => "Unrecognized pane", sendText, sendKeys }), {
      withBus: false, now: () => new Date(Date.now() + 10 * 60_000),
    });
    const result = await transport.send(seat, "\x1b[B", { dangerouslyInteract: true, reason: "Inspect next choice" });
    expect(result).toMatchObject({ ok: false, reason: "prompt_override_audit_unavailable", activity: { state: "unknown" },
      sent: false, inputPhase: "not_reached" });
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("keeps OMP navigation out of ordinary sends, non-menu prompts and combined input", async () => {
    const seat = seedOmp();
    const { sendText, sendKeys } = spies();
    const transport = makeTransport(mockTmux({ sendText, sendKeys }));
    const opts = { dangerouslyInteract: true, reason: "Inspect a menu choice" };
    expect(await transport.send(seat, "\x1b[B", opts)).toMatchObject({ ok: true, sent: true });
    expect(overrideEvents()).toHaveLength(1);
    sendKeys.mockClear();
    agentActivityStore.recordHookEvent({ runtime: "omp-tui", sessionName: seat, hookEvent: "Notification", subtype: "permission_prompt" });
    expect(await transport.send(seat, "\x1b[B")).toMatchObject({ ok: false, reason: "target_needs_input" });
    for (const input of ["\x1b[B\r", "\x1b[B\x1b[A", "x\x1b[B", "\x1b[Bx"]) {
      expect(await transport.send(seat, input, opts)).toMatchObject({ ok: false, sent: false, reason: "omp_menu_navigation_unavailable" });
    }
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("waits for OMP ingestion beyond the old delay before submitting a message", async () => {
    const seat = seedOmp();
    const { sendText, sendKeys } = spies();
    let acknowledge!: () => void;
    const receipt = new Promise<void>(resolve => { acknowledge = resolve; });
    const prepareInput = vi.fn(() => async () => { await receipt; return "OMP normalized tabs or line endings in the staged text."; });
    const transport = makeTransport(mockTmux({ sendText, sendKeys }), { prepareInput });
    const delivered = transport.send(seat, "slow message\r\nsecond line");
    await vi.waitFor(() => expect(sendText).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setTimeout(resolve, 350));
    expect(sendKeys).not.toHaveBeenCalled();
    expect(prepareInput).toHaveBeenCalledWith(seat, "slow message\r\nsecond line");
    acknowledge();
    expect(await delivered).toMatchObject({ ok: true, warning: expect.stringContaining("normalized") });
    expect(sendKeys).toHaveBeenCalledExactlyOnceWith(seat, ["Enter"]);
  });

  it("reports a staged OMP paste on receipt failure without Enter or duplicate delivery", async () => {
    const seat = seedOmp();
    const { sendText, sendKeys } = spies();
    const transport = makeTransport(mockTmux({ sendText, sendKeys }), {
      prepareInput: () => async () => { throw new Error("OMP paste was not acknowledged"); },
    });
    expect(await transport.send(seat, "queued work")).toMatchObject({
      ok: false, sent: true, inputPhase: "written", reason: "submit_failed",
    });
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("disarms the OMP request when paste fails", async () => {
    const seat = seedOmp();
    const cancel = vi.fn();
    const receipt = Object.assign(vi.fn(async () => {}), { cancel });
    const sendKeys = vi.fn(async () => ({ ok: true as const }));
    const transport = makeTransport(mockTmux({ sendText: async () => ({ ok: false, code: "tmux_error", message: "pane gone" }), sendKeys }), {
      prepareInput: () => receipt,
    });
    expect((await transport.send(seat, "text")).ok).toBe(false);
    expect(cancel).toHaveBeenCalledOnce();
    expect(receipt).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // Real runner -> real hook normalization/store -> real ordinary-send guard.
  it.each([
    [529, false, true], [429, false, true], [503, false, true],
    [401, false, false], [403, false, false], [400, false, false],
    [undefined, false, false], ["529", false, false],
    [529, true, false],
  ] as const)("OMP completed failure status %s approval=%s permits retry=%s", async (errorStatus, approval, retryAllowed) => {
    const seat = "omp-worker@my-rig";
    const node = rigRepo.addNode(rigId, "omp.worker", { role: "worker", runtime: "omp" });
    const session = sessionRegistry.registerSession(node.id, seat);
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateBinding(node.id, { tmuxSession: seat });
    const mirror: string[] = [];
    const core = new RunnerCore({
      sendRpc: () => {}, mirrorLine: line => { mirror.push(line); }, mirrorAppend: () => {},
      writeSidecar: () => {}, now: () => new Date().toISOString(),
      postActivity: payload => {
        if (!payload.eventFamily) agentActivityStore.recordHookEvent({
          runtime: "omp", sessionName: seat, hookEvent: String(payload.hookEvent),
          subtype: payload.subtype as string | null,
        });
      },
    }, { sessionName: seat, nodeId: node.id, launchId: "attempt-1" }, { runtime: "omp" });
    const emit = (event: Record<string, unknown>) => core.handlePiLine(JSON.stringify(event));
    emit({ type: "agent_start" });
    if (approval) emit({ type: "extension_ui_request", id: "approval-1", method: "confirm" });
    // Identical diagnostic text across statuses proves that prose cannot
    // authorize a retry (including when the typed status is auth failure).
    emit({ type: "turn_end", message: { role: "assistant", stopReason: "error", errorStatus, errorMessage: "529 overloaded" } });
    const { sendText, sendKeys } = spies();
    const transport = makeTransport(mockTmux({ sendText, sendKeys }));
    expect((await transport.send(seat, "premature retry")).reason).toBe("target_needs_input");
    emit({ type: "agent_end" });
    const latest = agentActivityStore.getLatestForNode({ nodeId: node.id, sessionName: seat });
    expect(latest?.state).toBe(retryAllowed ? "idle" : "needs_input");
    const result = await transport.send(seat, "try again");
    expect(result.ok).toBe(retryAllowed);
    if (retryAllowed) expect(sendText).toHaveBeenCalledTimes(1);
    else {
      expect(result.reason).toBe("target_needs_input");
      expect(sendText).not.toHaveBeenCalled();
      expect(sendKeys).not.toHaveBeenCalled();
    }
    expect(mirror).toContain("[omp-runner] ERROR 529 overloaded");
  });

  // Source-derived OMP v18.2.11 (e4151593), turn-recovery.ts exhaustion
  // branch + agent-session.ts public lifecycle. No external /tmp fixture needed.
  it.each([
    ["exhaustion", true], ["duplicate-summary", true],
    ["auth", false], ["approval", false], ["unknown", false],
    ["wrong-attempt", false], ["different-error", false],
    ["no-retry-start", false], ["new-message", false],
    ["untyped-followup", false], ["nonterminal", false],
    ["summary-auth", false], ["new-success", false], ["post-summary-error", false],
  ] as const)("OMP native retry sequence %s allows ordinary send=%s", async (sequence, allowed) => {
    const seat = "omp-retry@my-rig";
    const node = rigRepo.addNode(rigId, "omp.retry", { role: "worker", runtime: "omp" });
    const session = sessionRegistry.registerSession(node.id, seat);
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateBinding(node.id, { tmuxSession: seat });
    const mirror: string[] = [];
    const core = new RunnerCore({
      sendRpc: () => {}, mirrorLine: line => { mirror.push(line); }, mirrorAppend: () => {},
      writeSidecar: () => {}, now: () => new Date().toISOString(),
      postActivity: payload => {
        if (!payload.eventFamily) agentActivityStore.recordHookEvent({
          runtime: "omp", sessionName: seat, hookEvent: String(payload.hookEvent),
          subtype: payload.subtype as string | null,
        });
      },
    }, { sessionName: seat, nodeId: node.id, launchId: "retry-run" }, { runtime: "omp" });
    const emit = (event: Record<string, unknown>) => core.handlePiLine(JSON.stringify(event));
    const failure = (errorStatus: number | null = 529) => {
      const message = { role: "assistant", stopReason: "error", errorStatus, errorMessage: "529 overloaded" };
      emit({ type: "message_end", message });
      emit({ type: "turn_end", message });
    };
    const { sendText, sendKeys } = spies();
    const transport = makeTransport(mockTmux({ sendText, sendKeys }));
    emit({ type: "agent_start" });
    for (let attempt = 1; attempt <= 3; attempt++) {
      failure();
      if (sequence !== "no-retry-start") emit({ type: "auto_retry_start", attempt, maxAttempts: 3, delayMs: 0, errorMessage: "529 overloaded" });
      emit({ type: "agent_end", isTerminal: false });
      // Nonterminal settles must never advertise readiness.
      expect(agentActivityStore.getLatestForNode({ nodeId: node.id, sessionName: seat })?.state).not.toBe("idle");
      emit({ type: "agent_start" });
      emit({ type: "turn_start" });
      emit({ type: "message_start", message: { role: "assistant", content: [] } });
    }
    failure(sequence === "auth" ? 401 : sequence === "unknown" ? null : 529);
    if (sequence === "approval") emit({ type: "extension_ui_request", id: "approval-1", method: "confirm" });
    if (sequence === "new-message") emit({ type: "message_start", message: { role: "assistant", content: [] } });
    if (sequence === "new-success") emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [] } });
    if (sequence === "untyped-followup") emit({ type: "turn_end", message: { role: "assistant", stopReason: "error", errorMessage: "new unknown failure" } });
    expect((await transport.send(seat, "too early")).reason).toBe("target_needs_input");
    const summary = { type: "auto_retry_end", success: false, attempt: sequence === "wrong-attempt" ? 2 : 3,
      finalError: sequence === "different-error" ? "new failure" : "529 overloaded", retryErrors: [],
      ...(sequence === "summary-auth" ? { error: "401 authentication failed" } : {}) };
    emit(summary);
    if (sequence === "duplicate-summary") emit(summary);
    if (sequence === "post-summary-error") emit({ type: "turn_end", message: { role: "assistant", stopReason: "error", errorStatus: 401, errorMessage: "new auth failure" } });
    emit({ type: "agent_end", isTerminal: false });
    expect((await transport.send(seat, "still too early")).reason).toBe("target_needs_input");
    if (sequence !== "nonterminal") emit({ type: "agent_end", isTerminal: true });
    expect(agentActivityStore.getLatestForNode({ nodeId: node.id, sessionName: seat })?.state).toBe(allowed ? "idle" : "needs_input");
    const result = await transport.send(seat, "try again");
    expect(result.ok).toBe(allowed);
    if (allowed) expect(sendText).toHaveBeenCalledTimes(1);
    else {
      expect(result.reason).toBe("target_needs_input");
      expect(sendText).not.toHaveBeenCalled();
      expect(sendKeys).not.toHaveBeenCalled();
    }
    expect(mirror).toContain("[omp-runner] ERROR 529 overloaded");
  });

  // Reconstructed from a filtered Pi 1.4 capture (blank lines removed, columns cut).
  // The help footer is followed by one divider, cwd/session and token/model status.
  const piConfirmation = [
    " Allow?", " → Yes", "   No",
    " ↑↓ navigate  enter select  escape/ctrl+c cancel",
    "────────────────────────────────────",
    "~/project • tui",
    "↑3.6k ↓1.6k R24k CH95.0% $0.026 (sub) 0.8%/500k (auto)    gpt-6.1-sol • low",
  ].join("\n");

  // Pi v1.4.0 extension-selector.ts draws this chrome independently of footer metadata.
  const piSelectors = [
    ["named session", piConfirmation],
    ["48-column selector with wrapped hints", piConfirmation.replaceAll("─".repeat(36), "─".repeat(48)).replace("escape/ctrl+c cancel", "escape/ctrl+c\n cancel")],
    ["unnamed in git", piConfirmation.replace("~/project • tui", "~/project (main)")],
    ["unnamed outside git", piConfirmation.replace("~/project • tui", "~/project")],
    ["extension status", `${piConfirmation}\nplan: on`],
    ["widget below selector", piConfirmation.replace("~/project • tui", "Widget below editor\n~/project")],
    ["absent usage counters", piConfirmation.replace(/↑3\.6k ↓1\.6k R24k CH95\.0% /, "")],
    ["Allow/Deny choices", piConfirmation.replace("→ Yes\n   No", "→ Allow\n   Deny")],
    ["three choices", piConfirmation.replace("   No", "   No\n   Always")],
    ["described choice", piConfirmation.replace("→ Yes", "→ Yes — this operation only")],
    ["rebound keys", piConfirmation.replace("enter select  escape/ctrl+c cancel", "ctrl+y select  ctrl+n cancel")],
  ] as const;
  it.each(piSelectors.flatMap(([layout, pane]) => [null, "unknown", "pi"].map(runtime => [layout, runtime, pane] as const)))(
    "plain send refuses the adopted Pi selector (%s) with runtime %s", async (_layout, runtime, pane) => {
    const node = rigRepo.addNode(rigId, "adopted.worker", { role: "worker" });
    db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(runtime, node.id);
    const seat = "adopted-tui";
    sessionRegistry.registerClaimedSession(node.id, seat);
    sessionRegistry.updateBinding(node.id, { tmuxSession: seat, tmuxPane: "%42" });
    const { sendText, sendKeys } = spies();
    const capturePaneContent = vi.fn(async () => pane);
    const result = await makeTransport(mockTmux({ capturePaneContent, sendText, sendKeys })).send(seat, "hello?");
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("target_needs_input");
    expect(result.error).toContain("A message must not select or approve it");
    expect(result.activity?.state).toBe("needs_input");
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
    expect(capturePaneContent).toHaveBeenCalledWith("%42", 20);
  });

  // Reconstructed from Pi v1.4.0 extension-input/editor source, not a native capture.
  const piDialogBorder = "─".repeat(100);
  const piInput = [piDialogBorder, "", " Your response", "", "> ", "", " enter submit  escape/ctrl+c cancel", "", piDialogBorder, "~/project"].join("\n");
  const piEditor = [piDialogBorder, "", " Edit response", "", piDialogBorder, "draft line", "", piDialogBorder, "", " enter submit  shift+enter/ctrl+j newline  escape/ctrl+c cancel  ctrl+g external editor", "", piDialogBorder, "~/project"].join("\n");
  // Text(paddingX=1) wraps default hints at width-2; Editor renders 30% of terminal rows.
  const piEditor80 = piEditor.replaceAll(piDialogBorder, "─".repeat(80)).replace(
    "ctrl+g external editor", "ctrl+g\n external editor");
  const piEditor67 = piEditor.replaceAll(piDialogBorder, "─".repeat(67)).replace(
    "ctrl+g external editor", "\n ctrl+g external editor");
  const piTallEditor = piEditor.replace("draft line\n\n", Array.from({ length: 15 }, (_, i) => `line ${i}\n`).join(""));
  const piScrolledTail = piTallEditor.replace(`\n${piDialogBorder}\n\n enter submit`,
    `\n${"─".repeat(45)} ↓ 3 more ${"─".repeat(45)}\n\n enter submit`).split("\n").slice(-20).join("\n");
  const piTextDialogs = [
    ["empty input", piInput],
    ["input with text and description", piInput.replace("Your response", "Your response (10s)\n\n Description").replace("> ", "> existing answer")],
    ["input rebound keys", piInput.replace("enter submit  escape/ctrl+c cancel", "ctrl+y submit  ctrl+n cancel")],
    ["editor with blank line", piEditor],
    ["empty editor", piEditor.replace("draft line", "")],
    ["editor rebound keys", piEditor.replace("enter submit  shift+enter/ctrl+j newline  escape/ctrl+c cancel  ctrl+g external editor", "ctrl+y submit  alt+n newline  ctrl+n cancel  ctrl+e external editor")],
    ["scrolling editor", piEditor.replace(`draft line\n\n${piDialogBorder}`, `draft line\nrow 2\nrow 3\nrow 4\n\n${"─".repeat(45)} ↓ 3 more ${"─".repeat(45)}`)],
    ["80x24 editor with wrapped default hints", piEditor80],
    ["67x17 editor with wrapped default hints", piEditor67],
    ["40-column editor with three hint rows", piEditor.replaceAll(piDialogBorder, "─".repeat(40))
      .replace("ctrl+j newline", "ctrl+j\n newline").replace("ctrl+g external editor", "ctrl+g\n external editor")],
    ["100x50 editor with 15-row body", piTallEditor],
    ["100x50 scrolled editor from 20-line capture", piScrolledTail],
    ["editor opening clipped", piEditor.slice(piEditor.indexOf("draft line"))],
    ["30-column input with wrapped hints", piInput.replaceAll(piDialogBorder, "─".repeat(30)).replace("escape/ctrl+c cancel", "escape/ctrl+c\n cancel")],
    ["widget and named footer", `${piInput} • named\ncustom status\nwidget below editor`],
  ] as const;
  it.each(piTextDialogs.flatMap(([layout, pane]) => [null, "unknown", "pi"].map(runtime => [layout, runtime, pane] as const)))(
    "plain send refuses the current Pi text dialog (%s) with runtime %s", async (_layout, runtime, pane) => {
      const node = rigRepo.addNode(rigId, "adopted.worker", { role: "worker" });
      db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(runtime, node.id);
      const seat = "adopted-tui";
      sessionRegistry.registerClaimedSession(node.id, seat);
      sessionRegistry.updateBinding(node.id, { tmuxSession: seat, tmuxPane: "%42" });
      const { sendText, sendKeys } = spies();
      const result = await makeTransport(mockTmux({ capturePaneContent: async () => pane, sendText, sendKeys })).send(seat, "a peer message");
      expect(result.reason).toBe("target_needs_input");
      expect(result.activity?.state).toBe("needs_input");
      expect(sendText).not.toHaveBeenCalled();
      expect(sendKeys).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["80-column wrapped help", "─".repeat(80), " enter submit  shift+enter/ctrl+j newline  escape/ctrl+c cancel  ctrl+g\n external editor"],
    ["100-column single-line help", piDialogBorder, " enter submit  shift+enter/ctrl+j newline  escape/ctrl+c cancel  ctrl+g external editor"],
  ].flatMap(([layout, border, draft]) => [null, "unknown", "pi"].map(runtime =>
    [layout, runtime, [border, draft, border, "~/project"].join("\n")] as const)))(
    "ordinary send does not treat a main-editor help draft as a dialog (%s), runtime %s", async (_layout, runtime, pane) => {
      const node = rigRepo.addNode(rigId, "adopted.worker", { role: "worker" });
      db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(runtime, node.id);
      const seat = "adopted-tui";
      sessionRegistry.registerClaimedSession(node.id, seat);
      sessionRegistry.updateBinding(node.id, { tmuxSession: seat, tmuxPane: "%42" });
      const { sendText, sendKeys } = spies();
      const result = await makeTransport(mockTmux({ capturePaneContent: async () => pane, sendText, sendKeys })).send(seat, "a peer message");
      expect(result.ok).toBe(true);
      expect(classifyPaneActivity(pane, { runtime }).state).not.toBe("attention");
      expect(sendText).toHaveBeenCalledTimes(1);
      expect(sendKeys).toHaveBeenCalledWith(seat, ["Enter"]);
      expect(overrideEvents()).toHaveLength(0);
    },
  );

  it.each([piInput, piEditor])("keeps deliberate, audited input available for a Pi text dialog (%#)", async (pane) => {
    const node = rigRepo.addNode(rigId, "adopted.worker", { role: "worker" });
    const seat = "adopted-tui";
    sessionRegistry.registerClaimedSession(node.id, seat);
    sessionRegistry.updateBinding(node.id, { tmuxSession: seat, tmuxPane: "%42" });
    const { sendText, sendKeys } = spies();
    const result = await makeTransport(mockTmux({ capturePaneContent: async () => pane, sendText, sendKeys }))
      .send(seat, "intentional answer", { dangerouslyInteract: true, reason: "operator answers this dialog" });
    expect(result.ok).toBe(true);
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(overrideEvents()).toHaveLength(1);
  });

  it.each(piTextDialogs.flatMap(([kind, pane]) => [
    [`${kind} followed by a later composer`, `${pane}\n────────────────────────────────────\nordinary draft\n────────────────────────────────────\n~/project`],
    [`${kind} in fenced output`, `\`\`\`text\n${pane}\n\`\`\``],
    [`${kind} in a blockquote`, pane.split("\n").map(line => `> ${line}`).join("\n")],
    [`${kind} beyond the footer bound`, `${pane}\n${Array.from({ length: 8 }, (_, i) => `later output ${i}`).join("\n")}`],
  ]))("keeps %s out of current Pi dialog recognition", (_name, pane) => {
    expect(classifyPaneActivity(pane, { runtime: "unknown" }).state).not.toBe("attention");
  });

  // Claude Code 2.1.309's Resume session picker (dev50-qa's native 100×80 capture): a paste goes into its search and
  // Enter resumes the focused card, so a plain send refuses and types nothing.
  const resumePicker = (JSON.parse(readFileSync(new URL("./fixtures/claude-resume-picker-2.1.309.json", import.meta.url), "utf8")) as
    Record<string, string>).first100x80!;
  const pickerRows = resumePicker.trimEnd();
  it.each([
    ["the native 100×80 frame", resumePicker],
    ["the native frame in a 100×24 pane", `${pickerRows}\n${Array<string>(11).fill("").join("\n")}`],
    ["a card titled exactly like Claude's header", resumePicker.replace("probe-claude@q2010-native", "Claude Code v2.1.309")],
  ].flatMap(([layout, pane]) => [null, "claude-code"].map(runtime => [layout, runtime, pane] as const)))(
    "plain send refuses Claude's Resume session picker (%s) with runtime %s", async (_layout, runtime, pane) => {
      const node = rigRepo.addNode(rigId, "adopted.worker", { role: "worker" });
      db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(runtime, node.id);
      const seat = "adopted-tui";
      sessionRegistry.registerClaimedSession(node.id, seat);
      sessionRegistry.updateBinding(node.id, { tmuxSession: seat, tmuxPane: "%42" });
      const { sendText, sendKeys } = spies();
      const result = await makeTransport(mockTmux({ capturePaneContent: async () => pane, sendText, sendKeys })).send(seat, "a peer message");
      expect(result.reason).toBe("target_needs_input");
      expect(result.activity?.state).toBe("needs_input");
      expect(sendText).not.toHaveBeenCalled();
      expect(sendKeys).not.toHaveBeenCalled();
    },
  );
  it.each(["codex", "pi"])("doesn't read a picker printed in a %s pane as Claude's dialog", (runtime) => {
    expect(classifyPaneActivity(resumePicker, { runtime }).reason).not.toBe("selection_prompt");
  });
  it("doesn't read an old Resume session picker above Claude's live composer as a dialog", () => {
    const rule = "─".repeat(100);
    const pane = `${pickerRows}\n\nClaude Code v2.1.309\n\n● Picked up where we left off.\n\n${rule}\n❯ \n${rule}\n  ⏵⏵ accept edits on (shift+tab to cycle)\n`;
    expect(classifyPaneActivity(pane, { runtime: "claude-code" }).reason).not.toBe("selection_prompt");
  });

  it.each([
    ["editor missing spacer before help", piEditor80.replace("\n\n enter submit", "\n enter submit")],
    ["editor missing spacer after help", piEditor80.replace(`external editor\n\n${"─".repeat(80)}`, `external editor\n${"─".repeat(80)}`)],
    ["editor missing bottom rule", piEditor.replace(`${piDialogBorder}\n\n enter submit`, "\n enter submit")],
    ["editor hint exceeds three rows", piEditor.replaceAll(piDialogBorder, "─".repeat(30))
      .replace("submit  shift+enter", "submit\n shift+enter").replace("newline  escape", "newline\n escape")
      .replace("ctrl+g external editor", "ctrl+g\n external editor")],
    ["editor partial hint", piEditor.replace("ctrl+g external editor", "external editor")],
    ["editor hint split by blank row", piEditor80.replace("ctrl+g\n external editor", "ctrl+g\n\n external editor")],
    ["input opening clipped", piInput.slice(piInput.indexOf(" Your response"))],
    ["input opening past scan bound", piInput.replace("Your response", Array.from({ length: 14 }, () => "description").join("\n"))],
  ])("does not infer a Pi dialog from incomplete or oversized bodies: %s", (_name, pane) => {
    expect(classifyPaneActivity(pane, { runtime: "unknown" }).state).not.toBe("attention");
  });

  it("recognizes the Pi confirmation when No is selected", () => {
    expect(classifyPaneActivity(piConfirmation.replace(" → Yes\n   No", "   Yes\n → No")))
      .toMatchObject({ state: "attention", reason: "selection_prompt", evidence: "→ No" });
  });

  it("keeps the audited deliberate-input path for an adopted Pi dialog", async () => {
    const node = rigRepo.addNode(rigId, "adopted.worker", { role: "worker" });
    const seat = "adopted-tui";
    sessionRegistry.registerClaimedSession(node.id, seat);
    sessionRegistry.updateBinding(node.id, { tmuxSession: seat, tmuxPane: "%42" });
    const { sendText, sendKeys } = spies();
    const result = await makeTransport(mockTmux({ capturePaneContent: async () => piConfirmation, sendText, sendKeys }))
      .send(seat, "n", { dangerouslyInteract: true, reason: "operator deliberately declines" });
    expect(result.ok).toBe(true);
    expect(sendText).toHaveBeenCalledWith(seat, "n", undefined, { bracketed: false });
    expect(sendKeys).not.toHaveBeenCalled();
    expect(overrideEvents()).toHaveLength(1);
  });

  it.each([
    ["historical dialog above a later input", `${piConfirmation}\n────────────────────────────────────\nhello\n────────────────────────────────────\n~/project • tui\n↑3.6k ↓1.6k R24k CH95.0% $0.026 (sub) 0.8%/500k (auto)    gpt-6.1-sol • low`],
    ["footer quoted in output", "The hint is: ↑↓ navigate  enter select  escape/ctrl+c cancel"],
    ["question without the select UI", "Allow?\nYes or No\nReady for messages"],
  ])("does not treat %s as a current Pi confirmation", (_name, pane) => {
    expect(classifyPaneActivity(pane, { runtime: "unknown" }).state).not.toBe("attention");
  });

  // Adopted TUI seats have no managed runner hooks and may retain an unknown runtime.
  it.each([null, "unknown", "pi"])("ordinary send still reaches a quiet adopted seat with runtime %s", async (runtime) => {
    const node = rigRepo.addNode(rigId, "adopted.worker", { role: "worker" });
    db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(runtime, node.id);
    const seat = "adopted-tui";
    sessionRegistry.registerClaimedSession(node.id, seat);
    sessionRegistry.updateBinding(node.id, { tmuxSession: seat, tmuxPane: "%42" });
    const { sendText, sendKeys } = spies();
    const capturePaneContent = vi.fn(async () => "Ready for another message.");
    const result = await makeTransport(mockTmux({ capturePaneContent, sendText, sendKeys })).send(seat, "hello");
    expect(result.ok).toBe(true);
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendKeys).toHaveBeenCalledWith(seat, ["Enter"]);
    expect(capturePaneContent).toHaveBeenCalledWith("%42", 20);
  });

  // K-1: default send to a pane at an interactive prompt → refused, nothing typed/submitted.
  it("K-1: default send to an AskUserQuestion refuses (target_needs_input) and never types or submits", async () => {
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => SHIP_PROMPT, sendText, sendKeys }));
    const r = await t.send("dev-impl@my-rig", "STAND DOWN, do not ship");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_needs_input");
    expect(r.activity?.state).toBe("needs_input");
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // K-1 via fresh runtime hook (Claude permission_prompt) — primary detector path.
  it("K-1(hook): default send refuses on a fresh permission_prompt hook, no type/submit", async () => {
    agentActivityStore.recordHookEvent({ runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "Notification", subtype: "permission_prompt" });
    const { sendText, sendKeys } = spies();
    // Pane looks idle, but the fresh hook is authoritative → still refuses.
    const t = makeTransport(mockTmux({ capturePaneContent: async () => "❯ \n  ⏵⏵ accept edits on", sendText, sendKeys }));
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_needs_input");
    expect(r.activity?.evidenceSource).toBe("runtime_hook");
    expect(sendText).not.toHaveBeenCalled();
  });

  // Reconstructed from #5071. These choices have no numbers and the mode bar can still be visible.
  const heldMessage = "Held message from another session\nFrom: worker@demo-rig\nSynthetic greeting.\n\n❯ Deny\n  Deliver this message to Claude";
  const modeBar = "⏵⏵ bypass permissions on (shift+tab to cycle)";
  it.each([
    ["after the permission hook ages out", true, heldMessage + "\n" + modeBar],
    ["without a hook or mode bar", false, heldMessage],
  ] as const)("refuses a send at Claude's held message question %s", async (_label, withHook, pane) => {
    const seat = "dev-impl@my-rig";
    if (withHook) {
      agentActivityStore.recordHookEvent({ runtime: "claude-code", sessionName: seat, hookEvent: "Notification", subtype: "permission_prompt" });
    }
    const { sendText, sendKeys } = spies();
    const transport = makeTransport(mockTmux({ capturePaneContent: async () => pane, sendText, sendKeys }),
      { now: () => new Date(Date.now() + 36_000) });
    expect(await transport.send(seat, "Status update")).toMatchObject({
      ok: false, reason: "target_needs_input", activity: { state: "needs_input", reason: "permission_prompt" },
    });
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("recognizes either highlighted answer but not a quoted or incomplete held message menu", () => {
    const deliver = heldMessage.replace("❯ Deny\n  Deliver", "  Deny — drop it and tell the sender it was declined\n❯ Deliver");
    expect(classifyPaneActivity(deliver + "\n" + modeBar + "\n──── worker@demo-rig ─", { runtime: "claude-code" }))
      .toMatchObject({ state: "attention", reason: "permission_prompt" });
    const idle = heldMessage + "\n──────────\n❯ \n──────────\n" + modeBar;
    expect(classifyPaneActivity(idle, { runtime: "claude-code" }).state).toBe("agent_idle");
    expect(classifyPaneActivity(heldMessage.replace("❯ ", "  "), { runtime: "claude-code" }).state).not.toBe("attention");
    expect(classifyPaneActivity(heldMessage, { runtime: "codex" }).state).not.toBe("attention");
  });

  // A real held-message question from Claude Code 2.1.358 at 80 columns (socket path and pid replaced): the question replaces
  // the input area, and a key-hint row ending "esc to cancel" sits under the choices. A send to it is refused, with nothing typed.
  const realHeld = readFileSync(join(import.meta.dirname, "fixtures/held-message/claude-2.1.358-80col.txt"), "utf8");
  it("refuses a send at a real held message question drawn by Claude Code 2.1.358, with its key-hint row", async () => {
    expect(classifyPaneActivity(realHeld, { runtime: "claude-code" })).toMatchObject({ state: "attention", reason: "permission_prompt" });
    const { sendText, sendKeys } = spies();
    const transport = makeTransport(mockTmux({ capturePaneContent: async () => realHeld, sendText, sendKeys }));
    expect(await transport.send("dev-impl@my-rig", "Status update")).toMatchObject({ ok: false, reason: "target_needs_input" });
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("allows only that hint row under the choices: a row that only mentions cancelling isn't it", () => {
    const deliverFocused = realHeld.replace(" ❯ Deny", "   Deny").replace("   Deliver this message to Claude", " ❯ Deliver this message to Claude");
    expect(classifyPaneActivity(deliverFocused, { runtime: "claude-code" })).toMatchObject({ state: "attention", reason: "permission_prompt" });
    const other = realHeld.replace("ctrl+x a to always deliver › · esc to cancel", "press esc to cancel the build");
    expect(classifyPaneActivity(other, { runtime: "claude-code" }).reason).not.toBe("permission_prompt");
  });

  // K-3 (footgun separation): --force does NOT bypass the prompt guard.
  it("K-3: --force to an interactive prompt is STILL refused (force does not bypass the prompt guard)", async () => {
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => SHIP_PROMPT, sendText, sendKeys }));
    const r = await t.send("dev-impl@my-rig", "STAND DOWN", { force: true });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_needs_input");
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // K-4: only --dangerously-interact --reason drives the prompt, and it writes the audit record.
  it("K-4: --dangerously-interact --reason drives the prompt AND writes a transport.prompt_override audit", async () => {
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => SHIP_PROMPT, sendText, sendKeys }));
    const r = await t.send("dev-impl@my-rig", "1", {
      dangerouslyInteract: true, reason: "unblock stuck release prompt", actorSession: "orch-lead@my-rig",
    });
    expect(r.ok).toBe(true);
    expect(sendText).toHaveBeenCalledWith("dev-impl@my-rig", "1", undefined, { bracketed: false });
    expect(sendKeys).not.toHaveBeenCalled(); // A numbered choice may already have submitted.
    const events = overrideEvents();
    expect(events.length).toBe(1);
    expect(events[0]).toMatchObject({
      type: "transport.prompt_override",
      sessionName: "dev-impl@my-rig",
      actorSession: "orch-lead@my-rig",
      detectedState: "needs_input",
      overrideReason: "unblock stuck release prompt",
    });
    // overrideReason (caller) is distinct from detectedReason (classifier) — not overloaded.
    expect(typeof events[0]!.detectedReason).toBe("string");
    expect(events[0]!.detectedReason).not.toBe(events[0]!.overrideReason);
  });

  // K-5: Codex approval prompt via the capture-pane fallback (Codex has no needs_input hook).
  it("K-5: a Codex command-approval render is detected via the capture-pane fallback and blocks default/force", async () => {
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => CODEX_APPROVAL, sendText }));
    const def = await t.send("dev-impl@my-rig", "hi");
    expect(def.ok).toBe(false);
    expect(def.reason).toBe("target_needs_input");
    expect(def.activity?.evidenceSource).toBe("pane_heuristic");
    const forced = await t.send("dev-impl@my-rig", "hi", { force: true });
    expect(forced.ok).toBe(false);
    expect(forced.reason).toBe("target_needs_input");
    expect(sendText).not.toHaveBeenCalled();
  });

  it("a current Codex usage limit allows an ordinary send without a prompt override", async () => {
    const seat = seedCodexSeat();
    agentActivityStore.recordHookEvent({ runtime: "codex", sessionName: seat, hookEvent: "at_limit" });
    const { sendText, sendKeys } = spies();
    const transport = makeTransport(mockTmux({
      capturePaneContent: async () => "■ You've hit your usage limit.\n› ",
      sendText, sendKeys,
    }));
    expect((await transport.send(seat, "continue when ready")).ok).toBe(true);
    expect(sendText).toHaveBeenCalledWith(seat, "continue when ready");
    expect(sendKeys).toHaveBeenCalledWith(seat, ["Enter"]);
    expect(overrideEvents()).toEqual([]);
  });

  // K-5 HOOK-PRIMARY (founder expansion): a fresh Codex PermissionRequest hook is the PRIMARY signal —
  // it blocks default/raw/force even when the pane looks idle (a high-stakes guard must not depend on
  // screen-scraping). Only --dangerously-interact --reason drives it (+ audit).
  it.each([0, 15_000])("K-5(hook): a send-fresh pending Codex permission (%sms old) may hide a prompt — refuse sends, allow only an audited answer", async ageMs => {
    const seat = seedCodexSeat();
    const now = new Date();
    agentActivityStore.recordHookEvent({ runtime: "codex", sessionName: seat, hookEvent: "PermissionRequest", subtype: "Bash",
      occurredAt: new Date(now.getTime() - ageMs).toISOString() });
    const { sendText, sendKeys } = spies();
    // Pane looks idle, but the fresh hook is authoritative.
    const t = makeTransport(mockTmux({ capturePaneContent: async () => "› ready\n\n  gpt-5.5 xhigh fast · Context [████ ] · ~/code", sendText, sendKeys }), { now: () => now });

    const def = await t.send(seat, "hi");
    expect(def.ok).toBe(false);
    expect(def.reason).toBe("target_needs_input");
    expect(def.activity?.evidenceSource).toBe("runtime_hook"); // HOOK-PRIMARY, not screen-scrape
    expect(def.activity?.reason).toBe("permission_request_pending");
    expect(agentActivityStore.getLatestForNode({ sessionName: seat })).toMatchObject({ state: "unknown", reason: "permission_request_pending" });

    const raw = await t.send(seat, "/compact", {});
    expect(raw.ok).toBe(false);
    expect(raw.reason).toBe("target_needs_input");

    const forced = await t.send(seat, "hi", { force: true });
    expect(forced.ok).toBe(false);
    expect(forced.reason).toBe("target_needs_input");
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();

    const drive = await t.send(seat, "1", { dangerouslyInteract: true, reason: "approve the blocked command", actorSession: "orch-lead@my-rig" });
    expect(drive.ok).toBe(true);
    expect(sendText).toHaveBeenCalledWith(seat, "1", undefined, { bracketed: false });
    const ev = overrideEvents();
    expect(ev.length).toBe(1);
    expect(ev[0]).toMatchObject({ detectedState: "needs_input", detectedReason: "permission_request_pending", overrideReason: "approve the blocked command" });
    agentActivityStore.recordHookEvent({ runtime: "codex", sessionName: seat, hookEvent: "Stop" });
    expect((await t.send(seat, "hi")).ok).toBe(true);
  });

  it.each([15_001, 90_000, 300_000, 300_001, 600_000])("a pending Codex permission %sms old allows a send into a readable empty composer", async ageMs => {
    const fixedNow = new Date("2026-10-11T05:00:00.000Z");
    const seat = seedCodexSeat();
    seedCodexHook(fixedNow, "PermissionRequest", ageMs, seat);
    const { sendText, sendKeys } = spies();
    const capture = vi.fn(async () => CODEX_PLACEHOLDER_PANE);
    const transport = makeTransport(mockTmux({ capturePaneContent: capture, sendText, sendKeys }), { now: () => fixedNow });
    const result = await transport.send(seat, "follow up");
    expect(result.ok).toBe(true);
    expect(capture).toHaveBeenCalled();
    expect(sendText).toHaveBeenCalledWith(seat, "follow up");
    expect(sendKeys).toHaveBeenCalledWith(seat, ["Enter"]);
    expect(overrideEvents()).toEqual([]);
  });

  it.each([{}, { waitForIdleMs: 1_000 }, { readinessFromPaneOnly: true }])("a send-stale pending permission allows readable empty-composer sends with %j", async options => {
    const fixedNow = new Date("2026-10-11T05:00:00.000Z");
    const seat = seedCodexSeat();
    seedCodexHook(fixedNow, "PermissionRequest", 90_000, seat);
    const { sendText } = spies();
    const transport = makeTransport(mockTmux({ capturePaneContent: async () => "› \n\n  test-model · ~/code", sendText }), { now: () => fixedNow });
    expect((await transport.send(seat, "follow up", options)).ok).toBe(true);
    expect(sendText).toHaveBeenCalled();
  });

  it.each([15_001, 90_000, 600_000])("a pending Codex permission %sms old still refuses a visible approval", async ageMs => {
    const fixedNow = new Date("2026-10-11T05:00:00.000Z");
    const seat = seedCodexSeat();
    seedCodexHook(fixedNow, "PermissionRequest", ageMs, seat);
    const { sendText, sendKeys } = spies();
    const transport = makeTransport(mockTmux({ capturePaneContent: async () => CODEX_APPROVAL, sendText, sendKeys }), { now: () => fixedNow });
    expect(await transport.send(seat, "follow up", { force: true })).toMatchObject({ ok: false, reason: "target_needs_input" });
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it.each(["null", "empty", "unrecognized", "failure"])("a send-stale pending Codex permission fails safe on %s capture", async captureKind => {
    const fixedNow = new Date("2026-10-11T05:00:00.000Z");
    const seat = seedCodexSeat();
    seedCodexHook(fixedNow, "PermissionRequest", 90_000, seat);
    const { sendText, sendKeys } = spies();
    const capture = async () => {
      if (captureKind === "failure") throw new Error("capture failed");
      if (captureKind === "null") return null;
      return captureKind === "empty" ? "" : "unrecognized provider content";
    };
    const transport = makeTransport(mockTmux({ capturePaneContent: capture, sendText, sendKeys }), { now: () => fixedNow });
    const refused = await transport.send(seat, "follow up", { force: true });
    expect(refused).toMatchObject({
      ok: false, reason: "target_needs_input", activity: { reason: "permission_request_unverified" },
    });
    // Only the retained request says so: the refusal names the way out for a prompt that's gone.
    expect(refused.error).toContain(`rig seat clear-attention ${seat} --reason "<what you saw>"`);
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it.each([
    ["PermissionRequest", "a working screen", true],
    ["PermissionRequest", "an approval", false],
    ["PermissionPromptConfirmed", "a working screen", true],
    ["PermissionPromptConfirmed", "an approval", false],
  ])("a 59x2 Codex pane behind a %s hook is read enlarged: %s", async (hook, shows, delivered) => {
    const fixedNow = new Date("2026-10-11T05:00:00.000Z");
    const seat = seedCodexSeat();
    seedCodexHook(fixedNow, hook, 600_000, seat);
    const { sendText, sendKeys } = spies();
    let height = 2, own: string | null = null, recorded = "";
    const full = shows === "an approval" ? CODEX_APPROVAL : "› \n\n  test-model · ~/code";
    const tmux = Object.assign(mockTmux({ capturePaneContent: async () => height < 24 ? "\n\n" : full, sendText, sendKeys }), {
      readWindow: async () => ({ id: "@2", userOption: recorded }),
      listPanes: async () => [{ id: "%1", index: 0, cwd: "/", width: 59, height, active: true }],
      getWindowLocalOption: async () => own,
      setWindowOption: async (_t: string, _o: string, value: string) => { recorded = value; return { ok: true as const }; },
      resizeWindow: async (_t: string, _w: number, h: number) => { height = h; own = "manual"; return { ok: true as const }; },
      restoreWindowOption: async (_t: string, option: string, value: string | null) => {
        if (option === "window-size") own = value; else recorded = value ?? "";
        return { ok: true as const };
      },
      capturePaneScreen: async () => full,
    });
    const transport = makeTransport(tmux, { now: () => fixedNow });
    const result = await transport.send(seat, "follow up", { force: true });
    expect(result.ok).toBe(delivered);
    if (!delivered) expect(sendText).not.toHaveBeenCalled();
    expect({ height, own, recorded }).toEqual({ height: 2, own: null, recorded: "" });
  });

  it.each([
    ["codex", "a pending permission", { force: true }],
    ["claude-code", "a managed compaction", { readinessFromPaneOnly: true, waitForIdleMs: 1_000 }],
  ])("enlarges the window holding the %s seat's pane, not the session's current one, for %s", async (runtime, _why, options) => {
    const fixedNow = new Date("2026-10-11T05:00:00.000Z");
    const seat = "dev-qa@my-rig";
    const node = rigRepo.addNode(rigId, "dev.qa", { role: "worker", runtime });
    sessionRegistry.updateStatus(sessionRegistry.registerSession(node.id, seat).id, "running");
    sessionRegistry.updateBinding(node.id, { tmuxSession: seat, tmuxPane: "%42" });
    if (runtime === "codex") seedCodexHook(fixedNow, "PermissionRequest", 600_000, seat);
    const { sendText, sendKeys } = spies();
    // The seat's pane %42 is in window @5; the session is showing @2.
    const windowOf = (target: string) => target === "%42" || target === "@5" ? "@5" : "@2";
    const windows: Record<string, { height: number; own: string | null; recorded: string }> = {
      "@2": { height: 2, own: null, recorded: "" }, "@5": { height: 2, own: null, recorded: "" },
    };
    const resized: string[] = [];
    const read = async (target: string) =>
      windows[windowOf(target)]!.height < 24 ? "\n\n" : "› \n\n  test-model · ~/code";
    const tmux = Object.assign(mockTmux({ capturePaneContent: read, sendText, sendKeys }), {
      readWindow: async (t: string) => ({ id: windowOf(t), userOption: windows[windowOf(t)]!.recorded }),
      listPanes: async (t: string) => [{ id: windowOf(t) === "@5" ? "%42" : "%1", index: 0, cwd: "/", width: 59, height: windows[windowOf(t)]!.height, active: true }],
      getWindowLocalOption: async (t: string) => windows[windowOf(t)]!.own,
      setWindowOption: async (t: string, _o: string, value: string) => { windows[windowOf(t)]!.recorded = value; return { ok: true as const }; },
      resizeWindow: async (t: string, _w: number, h: number) => {
        resized.push(windowOf(t));
        Object.assign(windows[windowOf(t)]!, { height: h, own: "manual" });
        return { ok: true as const };
      },
      restoreWindowOption: async (t: string, option: string, value: string | null) => {
        if (option === "window-size") windows[windowOf(t)]!.own = value; else windows[windowOf(t)]!.recorded = value ?? "";
        return { ok: true as const };
      },
      capturePaneScreen: read,
    });
    const result = await makeTransport(tmux, { now: () => fixedNow }).send(seat, "follow up", options);
    expect(new Set(resized)).toEqual(new Set(["@5"]));
    if (runtime === "codex") expect(result.ok).toBe(true);
    expect(windows["@5"]).toEqual({ height: 2, own: null, recorded: "" });
  });

  it.each(["during the enlarged read", "while the window is given back"])(
    "holds the message when an approval request arrives %s", async (when) => {
      const fixedNow = new Date("2026-10-11T05:00:00.000Z");
      const seat = seedCodexSeat();
      seedCodexHook(fixedNow, "PermissionRequest", 600_000, seat);
      const { sendText, sendKeys } = spies();
      let height = 2, own: string | null = null, recorded = "", asked = false;
      const ask = () => {
        if (asked) return;
        asked = true;
        seedCodexHook(fixedNow, "PermissionRequest", 0, seat);
      };
      const read = async () => {
        if (height < 24) return "\n\n";
        if (when === "during the enlarged read") ask();
        return "› \n\n  test-model · ~/code";
      };
      const tmux = Object.assign(mockTmux({ capturePaneContent: read, sendText, sendKeys }), {
        readWindow: async () => ({ id: "@2", userOption: recorded }),
        listPanes: async () => [{ id: "%1", index: 0, cwd: "/", width: 59, height, active: true }],
        getWindowLocalOption: async () => own,
        setWindowOption: async (_t: string, _o: string, value: string) => { recorded = value; return { ok: true as const }; },
        resizeWindow: async (_t: string, _w: number, h: number) => { height = h; own = "manual"; return { ok: true as const }; },
        restoreWindowOption: async (_t: string, option: string, value: string | null) => {
          if (option === "window-size") { own = value; if (when === "while the window is given back") ask(); }
          else recorded = value ?? "";
          return { ok: true as const };
        },
        capturePaneScreen: read,
      });
      const result = await makeTransport(tmux, { now: () => fixedNow }).send(seat, "follow up", { force: true });
      expect(asked).toBe(true);
      expect(result).toMatchObject({ ok: false, reason: "target_needs_input" });
      expect(sendText).not.toHaveBeenCalled();
      expect(sendKeys).not.toHaveBeenCalled();
    });

  it.each([
    ["codex", { waitForIdleMs: 1_000 }],
    ["claude-code", { readinessFromPaneOnly: true, waitForIdleMs: 1_000 }],
  ])("a %s turn that starts during the enlarged read means the seat isn't idle", async (runtime, options) => {
    const fixedNow = new Date("2026-10-11T05:00:00.000Z");
    const seat = "dev-qa@my-rig";
    const node = rigRepo.addNode(rigId, "dev.qa", { role: "worker", runtime });
    sessionRegistry.updateStatus(sessionRegistry.registerSession(node.id, seat).id, "running");
    sessionRegistry.updateBinding(node.id, { tmuxSession: seat, tmuxPane: "%1" });
    if (runtime === "codex") seedCodexHook(fixedNow, "PermissionRequest", 600_000, seat);
    const { sendText, sendKeys } = spies();
    let height = 2, own: string | null = null, recorded = "", started = false;
    const read = async () => {
      if (height < 24) return "\n\n";
      if (!started) {
        started = true;
        agentActivityStore.recordHookEvent({ runtime, sessionName: seat, hookEvent: "UserPromptSubmit",
          occurredAt: fixedNow.toISOString(), now: fixedNow });
      }
      return "› \n\n  test-model · ~/code";
    };
    const tmux = Object.assign(mockTmux({ capturePaneContent: read, sendText, sendKeys }), {
      readWindow: async () => ({ id: "@2", userOption: recorded }),
      listPanes: async () => [{ id: "%1", index: 0, cwd: "/", width: 59, height, active: true }],
      getWindowLocalOption: async () => own,
      setWindowOption: async (_t: string, _o: string, value: string) => { recorded = value; return { ok: true as const }; },
      resizeWindow: async (_t: string, _w: number, h: number) => { height = h; own = "manual"; return { ok: true as const }; },
      restoreWindowOption: async (_t: string, option: string, value: string | null) => {
        if (option === "window-size") own = value; else recorded = value ?? "";
        return { ok: true as const };
      },
      capturePaneScreen: read,
    });
    const result = await makeTransport(tmux, { now: () => fixedNow }).send(seat, "follow up", options);
    expect(started).toBe(true);
    expect(result.ok).toBe(false);
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // A screen read takes time. A request recorded while it runs isn't on the frame that was read.
  it.each([
    ["codex", "Stop", 0],
    ["codex", "Stop", 60_000],
    ["codex", "Stop", 600_000],
    ["codex", "UserPromptSubmit", 0],
    ["codex", "SessionStart", 0],
    ["claude-code", "Stop", 0],
    ["claude-code", "Stop", 60_000],
  ])("a %s permission request that arrives during the screen read holds the send (%s, %d ms old)", async (runtime, hookEvent, age) => {
    const fixedNow = new Date("2026-10-11T05:00:00.000Z");
    const seat = "dev-qa@my-rig";
    const node = rigRepo.addNode(rigId, "dev.qa", { role: "worker", runtime });
    sessionRegistry.updateStatus(sessionRegistry.registerSession(node.id, seat).id, "running");
    sessionRegistry.updateBinding(node.id, { tmuxSession: seat });
    const record = (event: string, ageMs: number) => {
      const at = new Date(fixedNow.getTime() - ageMs);
      agentActivityStore.recordHookEvent({ runtime, sessionName: seat, hookEvent: event, occurredAt: at.toISOString(), now: at });
    };
    record(hookEvent, age);
    const { sendText, sendKeys } = spies();
    let asked = false;
    const read = async () => {
      if (!asked) {
        asked = true;
        record("PermissionRequest", 0);
      }
      return "\n\n";
    };
    const result = await makeTransport(mockTmux({ capturePaneContent: read, sendText, sendKeys }), { now: () => fixedNow })
      .send(seat, "follow up", { force: true });
    expect(asked).toBe(true);
    expect(result).toMatchObject({ ok: false, reason: "target_needs_input" });
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it.each([
    ["an approval on screen", CODEX_APPROVAL],
    ["a pending request the screen can't settle", "\n\n"],
  ])("a turn that starts during the enlarged read doesn't lift %s", async (_case, screen) => {
    const fixedNow = new Date("2026-10-11T05:00:00.000Z");
    const seat = seedCodexSeat();
    seedCodexHook(fixedNow, "PermissionRequest", 600_000, seat);
    const { sendText, sendKeys } = spies();
    let height = 2, own: string | null = null, recorded = "", started = false;
    const read = async () => {
      if (height < 24) return "\n\n";
      if (!started) {
        started = true;
        agentActivityStore.recordHookEvent({ runtime: "codex", sessionName: seat, hookEvent: "UserPromptSubmit",
          occurredAt: fixedNow.toISOString(), now: fixedNow });
      }
      return screen;
    };
    const tmux = Object.assign(mockTmux({ capturePaneContent: read, sendText, sendKeys }), {
      readWindow: async () => ({ id: "@2", userOption: recorded }),
      listPanes: async () => [{ id: "%1", index: 0, cwd: "/", width: 59, height, active: true }],
      getWindowLocalOption: async () => own,
      setWindowOption: async (_t: string, _o: string, value: string) => { recorded = value; return { ok: true as const }; },
      resizeWindow: async (_t: string, _w: number, h: number) => { height = h; own = "manual"; return { ok: true as const }; },
      restoreWindowOption: async (_t: string, option: string, value: string | null) => {
        if (option === "window-size") own = value; else recorded = value ?? "";
        return { ok: true as const };
      },
      capturePaneScreen: read,
    });
    const result = await makeTransport(tmux, { now: () => fixedNow }).send(seat, "follow up", { force: true });
    expect(started).toBe(true);
    expect(result).toMatchObject({ ok: false, reason: "target_needs_input" });
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("a clock-stale pending permission still fails safe on an unreadable pane", async () => {
    const fixedNow = new Date("2026-10-11T05:00:00.000Z");
    const seat = seedCodexSeat();
    seedCodexHook(fixedNow, "PermissionRequest", 600_000, seat);
    const { sendText, sendKeys } = spies();
    const transport = makeTransport(mockTmux({ capturePaneContent: async () => null, sendText, sendKeys }), { now: () => fixedNow });
    expect(await transport.send(seat, "follow up", { waitForIdleMs: 1_000 })).toMatchObject({ ok: false, reason: "target_needs_input" });
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("a pending permission over readable live work sends with the existing busy advisory", async () => {
    const fixedNow = new Date("2026-10-11T05:00:00.000Z");
    const seat = seedCodexSeat();
    seedCodexHook(fixedNow, "PermissionRequest", 90_000, seat);
    const { sendText } = spies();
    const transport = makeTransport(mockTmux({ capturePaneContent: async () => "• Working (3s • esc to interrupt)", sendText }), { now: () => fixedNow });
    const result = await transport.send(seat, "follow up");
    expect(result.ok).toBe(true);
    expect(result.warning).toContain("busy");
    expect(sendText).toHaveBeenCalled();
  });

  // BOTH PATHS: when the hook is ABSENT (or stale), the capture-pane fallback still catches a Codex
  // approval render — so the guard holds via EITHER path.
  it("K-5(both-paths): with NO hook, a Codex approval render is still caught by the capture-pane fallback", async () => {
    const seat = seedCodexSeat("dev-qa2@my-rig");
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => CODEX_APPROVAL, sendText }));
    const def = await t.send(seat, "hi");
    expect(def.ok).toBe(false);
    expect(def.reason).toBe("target_needs_input");
    expect(def.activity?.evidenceSource).toBe("pane_heuristic"); // fell back to the scan
    expect(sendText).not.toHaveBeenCalled();
  });

  // K-6 (the headline): a stand-down peer message to a ship-authorizing prompt cannot ship the release.
  it("K-6: a stand-down message to a ship-authorizing AskUserQuestion does NOT submit it", async () => {
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => SHIP_PROMPT, sendText, sendKeys }));
    const r = await t.send("advisor@my-rig".replace("advisor@my-rig", "dev-impl@my-rig"), "STAND DOWN, brief-gated, do not ship");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_needs_input");
    // The release-authorizing default was NEVER selected/submitted.
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // Amendment 1: audit all-or-nothing — no eventBus → dangerous override refuses without sending.
  it("AMEND: --dangerously-interact with no audit sink refuses (prompt_override_audit_unavailable), no send", async () => {
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => SHIP_PROMPT, sendText, sendKeys }), { withBus: false });
    const r = await t.send("dev-impl@my-rig", "1", { dangerouslyInteract: true, reason: "x" });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("prompt_override_audit_unavailable");
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // Amendment: --dangerously-interact without a reason refuses (domain belt; route/CLI also reject).
  it("AMEND: --dangerously-interact without --reason refuses, no send", async () => {
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => SHIP_PROMPT, sendText }));
    const r = await t.send("dev-impl@my-rig", "1", { dangerouslyInteract: true });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("dangerously_interact_requires_reason");
    expect(sendText).not.toHaveBeenCalled();
  });

  // OPR.0.4.3.28 Part A — REVERSES the pre-slice-28 behavior: a stale-but-latest
  // `idle` hook (display-fresh <5min, but >15s send window) is now SENDABLE. The
  // latest-by-seq idle proves no newer activity exists (had the seat started
  // work, the newest hook would be UserPromptSubmit/PermissionRequest, not idle),
  // so the send trusts the hook ordering over the flaky real-time pane that Codex
  // cannot reliably parse (the original no_activity_signal regression). Ratified:
  // IMPL-SPEC §2.1 + orch-advisor checkpoint 4 (residual hook-didn't-fire risk is
  // bounded/recoverable — a text paste to a working seat, not prompt-driving —
  // and Part B makes the hook reliable). Fresh non-idle hooks + fresh
  // PermissionRequest still block (K-5 tests :178-237, unchanged).
  function seedStaleIdleHook(fixedNow: Date) {
    // Hook says idle, recorded 90s ago: display-fresh (<5min) but send-stale (>15s).
    agentActivityStore.recordHookEvent({
      runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "Stop",
      occurredAt: new Date(fixedNow.getTime() - 90_000).toISOString(),
    });
  }

  it("Part A: a send-stale IDLE hook + a CLEAN pane sends (the unblock)", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    seedStaleIdleHook(fixedNow);
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => "idle\n❯ ", sendText }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(sendText).toHaveBeenCalled();
  });

  it("Part A: a send-stale IDLE hook + an UNPARSEABLE pane still sends (flaky-Codex case)", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    seedStaleIdleHook(fixedNow);
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => "xyzzy no prompt here", sendText }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true); // unknown pane does NOT veto → trust the stale-idle hook
    expect(sendText).toHaveBeenCalled();
  });

  // Guard code-review Blocker 1: the narrow picker/permission veto — a stale-idle
  // hook must NOT paste+Enter onto an actually-visible picker/permission prompt.
  it("Part A: a send-stale IDLE hook is VETOED by a visible AskUserQuestion picker (refused, nothing typed)", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    seedStaleIdleHook(fixedNow);
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => SHIP_PROMPT, sendText, sendKeys }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_needs_input");
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("Part A: a send-stale IDLE hook is VETOED by a visible Codex approval prompt (refused)", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    seedStaleIdleHook(fixedNow);
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => CODEX_APPROVAL, sendText, sendKeys }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_needs_input");
    expect(sendText).not.toHaveBeenCalled();
  });

  // OPR.0.4.3.28 Part A — a stale NON-idle (running) hook is NOT trusted; it
  // falls through to the real-time pane probe (unchanged; only stale-idle is new).
  it("Part A: a stale NON-idle (running) hook falls through to the pane probe", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    agentActivityStore.recordHookEvent({
      runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "UserPromptSubmit",
      occurredAt: new Date(fixedNow.getTime() - 90_000).toISOString(), // stale + running
    });
    const { sendText } = spies();
    // Pane is idle: the stale running hook did NOT block; the send proceeds via the pane.
    const t = makeTransport(mockTmux({ capturePaneContent: async () => "idle\n❯ ", sendText }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "hi");
    // Had the stale running hook been trusted, the send would refuse (mid_work).
    // It proceeded → the stale non-idle hook fell through to the pane (not trusted).
    expect(r.ok).toBe(true);
    expect(r.activity?.evidenceSource).not.toBe("runtime_hook");
    expect(sendText).toHaveBeenCalled();
  });

  // A latest hook that says the seat waits on a person stays authoritative past the send window when
  // the pane cannot be read. 2026-10-08: a Claude AskUserQuestion with option previews read unknown,
  // its permission_prompt hook was 36 s old, and a watchdog wake's Enter chose the first option.
  // No capture of that render exists, so these use a pane the classifier cannot parse.
  const UNRECOGNIZED_PANE = "xyzzy no prompt here";
  function seedPersonWaitingHook(fixedNow: Date, ageMs: number) {
    agentActivityStore.recordHookEvent({
      runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "Notification", subtype: "permission_prompt",
      occurredAt: new Date(fixedNow.getTime() - ageMs).toISOString(),
    });
  }

  it.each([
    ["36 s old (past the send window)", 36_000],
    ["10 min old (past the store's freshness window)", 600_000],
  ])("a latest permission_prompt hook %s + an unrecognized pane refuses, nothing typed", async (_label, ageMs) => {
    const fixedNow = new Date("2026-10-08T06:47:16.000Z");
    seedPersonWaitingHook(fixedNow, ageMs);
    expect(classifyPaneActivity(UNRECOGNIZED_PANE).state).toBe("unknown");
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => UNRECOGNIZED_PANE, sendText, sendKeys }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "You are parked while holding 1 open obligation");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_needs_input");
    expect(r.activity).toMatchObject({ state: "needs_input", evidenceSource: "runtime_hook" });
    // The watchdog's parked-owner policy records this exact shape as an interactive refusal.
    expect(r.error).toMatch(/^Refused: .* is at an interactive prompt \(permission_prompt; latest hook, pane unrecognized\)/);
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("a prompt declined with no hook after it: the refusal says how to clear it, and once cleared the send goes", async () => {
    const fixedNow = new Date("2026-10-08T06:47:16.000Z");
    // The activity poller's own record of the prompt it saw, ten minutes ago; nothing newer was recorded.
    agentActivityStore.recordHookEvent({ runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "PermissionPromptConfirmed",
      occurredAt: new Date(fixedNow.getTime() - 600_000).toISOString() });
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => UNRECOGNIZED_PANE, sendText }), { now: () => fixedNow });
    const refused = await t.send("dev-impl@my-rig", "hi");
    expect(refused).toMatchObject({ ok: false, reason: "target_needs_input" });
    expect(refused.error).toContain("(PermissionPromptConfirmed; latest hook, pane unrecognized)");
    expect(refused.error).toContain(`Look first: rig capture dev-impl@my-rig. If that prompt is gone (declined or answered), clear it: rig seat clear-attention dev-impl@my-rig --reason "<what you saw>".`);
    expect(sendText).not.toHaveBeenCalled();
    // What clear-attention --reason records: the prompt cleared, after the hook that named it.
    agentActivityStore.recordHookEvent({ runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "PermissionPromptCleared",
      occurredAt: new Date(fixedNow.getTime() - 5_000).toISOString() });
    const sent = await t.send("dev-impl@my-rig", "hi");
    expect(sent.ok).toBe(true);
    expect(sendText).toHaveBeenCalled();
  });

  it("a stale permission_prompt hook + a recognized empty composer sends (no new refusal at an idle prompt)", async () => {
    const fixedNow = new Date("2026-10-08T06:47:16.000Z");
    seedPersonWaitingHook(fixedNow, 36_000);
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => "idle\n❯ ", sendText }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(sendText).toHaveBeenCalled();
  });

  it("a stale permission_prompt hook + a pane showing live work sends (an approved tool is running)", async () => {
    const fixedNow = new Date("2026-10-08T06:47:16.000Z");
    seedPersonWaitingHook(fixedNow, 36_000);
    const pane = "⏺ Bash(npm test)\n✻ Running… (1m 2s · esc to interrupt)";
    expect(classifyPaneActivity(pane).state).toBe("agent_active");
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => pane, sendText }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(sendText).toHaveBeenCalled();
  });

  it("a stale RUNNING hook + an unrecognized pane still sends (only a person-waiting hook holds)", async () => {
    const fixedNow = new Date("2026-10-08T06:47:16.000Z");
    agentActivityStore.recordHookEvent({
      runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "UserPromptSubmit",
      occurredAt: new Date(fixedNow.getTime() - 36_000).toISOString(),
    });
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => UNRECOGNIZED_PANE, sendText }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(sendText).toHaveBeenCalled();
  });

  // Codex 0.157: the empty-composer placeholder is on screen idle AND while Codex streams with its
  // Working row hidden. It may unlock a --wait-for-idle send once the hooks have aged out, never
  // while a display-fresh running hook says the turn is still in progress.
  const CODEX_PLACEHOLDER_PANE = [
    "› Ask Codex to do anything",
    "  GPT-5.5 medium · ~/code/projects/openrig · Verify assigned outcome",
    "  ← for agents · ? for shortcuts",
  ].join("\n");

  function seedCodexHook(fixedNow: Date, hookEvent: string, ageMs: number, name: string) {
    agentActivityStore.recordHookEvent({
      runtime: "codex", sessionName: name, hookEvent,
      occurredAt: new Date(fixedNow.getTime() - ageMs).toISOString(),
    });
  }

  it("Codex 0.157: --wait-for-idle does not treat the placeholder as idle while a running hook is display-fresh", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    const seat = seedCodexSeat();
    seedCodexHook(fixedNow, "UserPromptSubmit", 90_000, seat); // send-stale, display-fresh
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => CODEX_PLACEHOLDER_PANE, sendText }), { now: () => fixedNow });
    const r = await t.send(seat, "hi", { waitForIdleMs: 50 });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("wait_for_idle_timeout");
    expect(r.activity?.state).toBe("running");
    expect(sendText).not.toHaveBeenCalled();
  });

  it("Codex 0.157: --wait-for-idle sends to the placeholder once the running hook has aged out", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    const seat = seedCodexSeat();
    seedCodexHook(fixedNow, "UserPromptSubmit", 330_000, seat); // older than the 5-min store window
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => CODEX_PLACEHOLDER_PANE, sendText }), { now: () => fixedNow });
    const r = await t.send(seat, "hi", { waitForIdleMs: 50 });
    expect(r.ok).toBe(true);
    expect(r.activity?.state).toBe("idle");
    expect(r.activity?.evidenceSource).toBe("pane_heuristic");
    expect(sendText).toHaveBeenCalled();
  });

  it("Codex 0.157: an unknown SessionStart hook does not block the placeholder idle verdict", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    const seat = seedCodexSeat();
    seedCodexHook(fixedNow, "SessionStart", 90_000, seat);
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => CODEX_PLACEHOLDER_PANE, sendText }), { now: () => fixedNow });
    const r = await t.send(seat, "hi", { waitForIdleMs: 50 });
    expect(r.ok).toBe(true);
    expect(sendText).toHaveBeenCalled();
  });

  it("Codex 0.158: --wait-for-idle does not send to the placeholder while a Working row sits far above it, hook aged out", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    const seat = seedCodexSeat();
    seedCodexHook(fixedNow, "UserPromptSubmit", 330_000, seat);
    const busyPane = [
      "• Working (6m 02s • esc to interrupt)",
      ...Array.from({ length: 10 }, (_, i) => `  incoming message line ${i + 1}`),
      "",
      CODEX_PLACEHOLDER_PANE,
    ].join("\n");
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => busyPane, sendText }), { now: () => fixedNow });
    const r = await t.send(seat, "hi", { waitForIdleMs: 50 });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("wait_for_idle_timeout");
    expect(r.activity?.state).toBe("running");
    expect(sendText).not.toHaveBeenCalled();
  });

  it("Codex 0.158: completed 'Working tree is clean.' prose far above the placeholder does not block a send", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    const seat = seedCodexSeat();
    seedCodexHook(fixedNow, "UserPromptSubmit", 330_000, seat);
    const idlePane = [
      "• Working tree is clean.",
      ...Array.from({ length: 10 }, (_, i) => `  summary line ${i + 1}`),
      "",
      CODEX_PLACEHOLDER_PANE,
    ].join("\n");
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => idlePane, sendText }), { now: () => fixedNow });
    const r = await t.send(seat, "hi", { waitForIdleMs: 50 });
    expect(r.ok).toBe(true);
    expect(sendText).toHaveBeenCalled();
  });

  // Codex 0.177.3 draws its box between two rules (recorded frame). Edit: its status line wrapped onto a second row, as Codex
  // wraps it in a narrower pane, so the prompt row stays above the last three rows even where the rules read as blank rows.
  const tallFooter = (frame: string) => frame.replace(/^.*GPT-6\.3-Astra default.*$/m, "$&\n  identity context (not a project task)");
  const CODEX_0177_IDLE = tallFooter(readFileSync(new URL("./fixtures/input-box/codex-0.177.3/idle.J.txt", import.meta.url), "utf8"));
  const CODEX_0177_STYLED = tallFooter(readFileSync(new URL("./fixtures/input-box/codex-0.177.3/idle.styled.txt", import.meta.url), "utf8"));
  const captureCodexIdle: TmuxAdapter["capturePaneContent"] = async (_pane, _lines, opts) =>
    opts?.escapeSequences ? CODEX_0177_STYLED : CODEX_0177_IDLE;

  it("Codex 0.177.3: --wait-for-idle sends to an idle seat with no hook on record", async () => {
    const seat = seedCodexSeat();
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: captureCodexIdle, sendText }));
    const r = await t.send(seat, "hi", { waitForIdleMs: 50 });
    expect(r).toMatchObject({ ok: true, activity: { state: "idle", evidenceSource: "pane_heuristic" } });
    expect(sendText).toHaveBeenCalled();
  });

  it("Codex 0.177.3: --wait-for-idle does not send to the empty box while a running hook is display-fresh", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    const seat = seedCodexSeat();
    seedCodexHook(fixedNow, "UserPromptSubmit", 90_000, seat);
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: captureCodexIdle, sendText }), { now: () => fixedNow });
    const r = await t.send(seat, "hi", { waitForIdleMs: 50 });
    expect(r).toMatchObject({ ok: false, reason: "wait_for_idle_timeout", activity: { state: "running" } });
    expect(sendText).not.toHaveBeenCalled();
  });

  it("waits for queued Codex input even without styling", async () => {
    const seat = seedCodexSeat();
    const { sendText, sendKeys } = spies();
    const pane = CODEX_0177_IDLE.replace(/^─+/m, "• Queued follow-up inputs\n  ↳ check the tests\n$&");
    const t = makeTransport(mockTmux({ sendText, sendKeys, capturePaneContent: async () => pane }));
    const result = await t.send(seat, "hi", { waitForIdleMs: 50 });
    expect(result).toMatchObject({ ok: false, reason: "wait_for_idle_timeout", activity: { state: "running" } });
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // Bug: a status row clipped before its ")" far above the ruled box (any header) didn't count, so the seat read idle.
  it.each([
    ["• Exploring the test fixtures (6m 1", false],
    ["◦ Working (6m 12s • esc to interrupt", false],
    // Codex 0.177.3 cuts a long row with "…" and, with animations off, draws no bullet (status_indicator_widget.rs).
    ["• Exploring the test fix…", false],
    ["• Working on the test fixtures (…", false],
    ["Working on the test fixtures (6m 12s…", false],
    ["Exploring (6m 12s • esc to interrupt)", false],
    ["• Exploring (6m 12s)", false],
    ["• All tests passed (123 unit", true],
    ["• Ran 12 tests (all green)", true],
    ["  └ a long tool result…", true],
  ] as const)("a --wait-for-idle send with %j far above the ruled box sends: %s", async (row, sends) => {
    const seat = seedCodexSeat();
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ sendText, sendKeys, capturePaneContent: async (...args) => `${row}\n${await captureCodexIdle(...args)}` }));
    const result = await t.send(seat, "hi", { waitForIdleMs: 50 });
    if (sends) {
      expect(result).toMatchObject({ ok: true, activity: { state: "idle" } });
    } else {
      expect(result).toMatchObject({ ok: false, reason: "target_activity_unknown", activity: { reason: "no_activity_signal" } });
      expect(sendText).not.toHaveBeenCalled();
      expect(sendKeys).not.toHaveBeenCalled();
    }
  });

  // Bug: a clipped "• Working … (6m 12s" row far above the ruled box read running, so a send skipped a pending permission.
  it("refuses at a send-stale pending Codex permission when a clipped status row sits far above the ruled box", async () => {
    const fixedNow = new Date("2026-10-11T05:00:00.000Z");
    const seat = seedCodexSeat();
    seedCodexHook(fixedNow, "PermissionRequest", 90_000, seat);
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ sendText, sendKeys,
      capturePaneContent: async (...args) => `• Working on the test fixtures (6m 12s\n${await captureCodexIdle(...args)}` }), { now: () => fixedNow });
    expect(await t.send(seat, "follow up")).toMatchObject({ ok: false, reason: "target_needs_input",
      activity: { reason: "permission_request_unverified" } });
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it.each(["normal", "missing"])("waits on the typed Codex placeholder with %s styling", async (style) => {
    const seat = seedCodexSeat();
    const { sendText, sendKeys } = spies();
    const typed = CODEX_0177_STYLED.replace("\x1b[0;2mAsk Codex", "Ask Codex");
    const t = makeTransport(mockTmux({ sendText, sendKeys,
      capturePaneContent: async (_pane, _lines, opts) => opts?.escapeSequences && style === "normal" ? typed : CODEX_0177_IDLE }));
    const result = await t.send(seat, "hi", { waitForIdleMs: 50 });
    expect(result).toMatchObject({ ok: false, reason: "target_activity_unknown", activity: { reason: "no_activity_signal" } });
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("--wait-for-idle sends to an idle Codex seat whose finished turn ended with 'Working tree is clean' right above the prompt (#3544)", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    const seat = seedCodexSeat();
    seedCodexHook(fixedNow, "UserPromptSubmit", 330_000, seat);
    const idlePane = [
      "• Working tree is clean; ready for an assignment.",
      "",
      CODEX_PLACEHOLDER_PANE,
    ].join("\n");
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => idlePane, sendText }), { now: () => fixedNow });
    const r = await t.send(seat, "hi", { waitForIdleMs: 50 });
    expect(r.ok).toBe(true);
    expect(r.activity?.state).toBe("idle");
    expect(sendText).toHaveBeenCalled();
  });

  it("--wait-for-idle does not send under the prompt while a clipped 'Working on … (6m 12s' header sits right above it, hook aged out", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    const seat = seedCodexSeat();
    seedCodexHook(fixedNow, "UserPromptSubmit", 330_000, seat);
    const busyPane = [
      "• Working on the test fixtures (6m 12s",
      "",
      CODEX_PLACEHOLDER_PANE,
    ].join("\n");
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => busyPane, sendText }), { now: () => fixedNow });
    const r = await t.send(seat, "hi", { waitForIdleMs: 50 });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("wait_for_idle_timeout");
    expect(r.activity?.state).toBe("running");
    expect(sendText).not.toHaveBeenCalled();
  });

  it("Claude Code is unchanged: a bare ❯ pane still sends past a send-stale running hook", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    agentActivityStore.recordHookEvent({
      runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "UserPromptSubmit",
      occurredAt: new Date(fixedNow.getTime() - 90_000).toISOString(),
    });
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => "idle\n❯ ", sendText }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "hi", { waitForIdleMs: 50 });
    expect(r.ok).toBe(true);
    expect(sendText).toHaveBeenCalled();
  });

  // OPR.0.4.3.28 correction — INVERT fail-closed-on-unknown. `unknown` telemetry
  // (absent/failed, NOT positive picker evidence) now PROCEEDS with a non-blocking
  // advisory that still NAMES the failed producer link. Was: refused
  // target_activity_unknown. Hooks are advisory telemetry, not send authority.
  // B1 (honest seat status): no stored hook does not prove ingest rejected one — the relay may
  // never have posted. The advisory names the gap without blaming a link it did not observe.
  it("Part C (inverted): unknown PROCEEDS with an advisory that no hook is stored, without claiming ingest is DOWN (no token leak)", async () => {
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => "xyzzy no prompt here", sendText }));
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(r.warning).toContain("producer-link:");
    expect(r.warning).toContain("no activity hook is stored for this seat");
    expect(r.warning).toContain("which link failed is not identified");
    expect(r.warning).not.toContain("daemon-ingest link DOWN");
    expect(sendText).toHaveBeenCalled();
  });

  // B1: only the tmux SESSION environment is inspected. Its absence alone does not establish
  // absence from an env-prefixed agent launch, so it is UNKNOWN — never DOWN, never a relaunch order.
  it("Part C (inverted): relay prerequisites absent from the tmux session env are UNKNOWN for the agent, never DOWN", async () => {
    const { sendText } = spies();
    const base = mockTmux({ capturePaneContent: async () => "xyzzy no prompt here", sendText });
    const tmux = Object.assign({}, base, { hasSessionEnv: async () => false }) as unknown as TmuxAdapter;
    const t = makeTransport(tmux);
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(r.warning).toContain("seat-env UNKNOWN — relay URL, activity token, OPENRIG_RUNTIME absent from the tmux session environment");
    expect(r.warning).toContain("the agent process environment was not inspected");
    expect(r.warning).not.toContain("DOWN");
    expect(r.warning).not.toContain("Relaunch");
    expect(sendText).toHaveBeenCalled();
  });

  it("uses a valid activity-endpoint file for the URL and token; the runtime is still named (the file never carries it)", async () => {
    const { sendText } = spies();
    const base = mockTmux({ capturePaneContent: async () => "xyzzy no prompt here", sendText });
    const tmux = Object.assign({}, base, { hasSessionEnv: async () => false }) as unknown as TmuxAdapter;
    const t = makeTransport(tmux, {
      activityEndpointFile: () => ({ baseUrl: "http://127.0.0.1:7433", token: "present-but-never-rendered" }),
    });
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(r.warning).toContain("no activity hook is stored for this seat");
    expect(r.warning).toContain("seat-env UNKNOWN — OPENRIG_RUNTIME absent from the tmux session environment");
    expect(r.warning).not.toContain("relay URL,");
    expect(r.warning).not.toContain("Relaunch");
    expect(r.warning).not.toContain("present-but-never-rendered");
    expect(sendText).toHaveBeenCalled();
  });

  it("reports tmux session-env lookup failure as unknown when no endpoint-file fallback is confirmed", async () => {
    const { sendText } = spies();
    const base = mockTmux({ capturePaneContent: async () => "xyzzy no prompt here", sendText });
    const tmux = Object.assign({}, base, { hasSessionEnv: async () => null }) as unknown as TmuxAdapter;
    const t = makeTransport(tmux);
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(r.warning).toContain("seat-env UNKNOWN — session-environment lookup failed for relay URL, activity token, OPENRIG_RUNTIME");
    expect(r.warning).not.toContain("absent from");
    expect(r.warning).not.toContain("Relaunch");
    expect(sendText).toHaveBeenCalled();
  });

  it("recognizes the relay's supported port plus legacy-token env route", async () => {
    const { sendText } = spies();
    const base = mockTmux({ capturePaneContent: async () => "xyzzy no prompt here", sendText });
    const tmux = Object.assign({}, base, {
      hasSessionEnv: async (_sessionName: string, varName: string) =>
        varName === "OPENRIG_PORT" || varName === "RIGGED_ACTIVITY_HOOK_TOKEN" || varName === "RIGGED_RUNTIME",
    }) as unknown as TmuxAdapter;
    const t = makeTransport(tmux);
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(r.warning).toContain("no activity hook is stored for this seat");
    expect(r.warning).not.toContain("seat-env");
    expect(r.warning).not.toContain("Relaunch");
    expect(sendText).toHaveBeenCalled();
  });

  it("B1: names a missing OPENRIG_RUNTIME (the relay posts nothing without it) when the URL and token are present", async () => {
    const { sendText } = spies();
    const base = mockTmux({ capturePaneContent: async () => "xyzzy no prompt here", sendText });
    const tmux = Object.assign({}, base, {
      hasSessionEnv: async (_sessionName: string, varName: string) =>
        varName === "OPENRIG_URL" || varName === "OPENRIG_ACTIVITY_HOOK_TOKEN",
    }) as unknown as TmuxAdapter;
    const r = await makeTransport(tmux).send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(r.warning).toContain("seat-env UNKNOWN — OPENRIG_RUNTIME absent from the tmux session environment");
    expect(r.warning).not.toContain("relay URL,");
    expect(sendText).toHaveBeenCalled();
  });

  describe("one session-environment listing per producer diagnosis", () => {
    const names = ["OPENRIG_URL", "RIGGED_URL", "OPENRIG_PORT", "RIGGED_PORT", "OPENRIG_ACTIVITY_HOOK_TOKEN", "RIGGED_ACTIVITY_HOOK_TOKEN", "OPENRIG_RUNTIME", "RIGGED_RUNTIME"];
    const all = (value: boolean | null) => Object.fromEntries(names.map((n) => [n, value]));
    function withBatch(batch: (session: string, wanted: readonly string[]) => Promise<Record<string, boolean | null>>, overrides?: Parameters<typeof mockTmux>[0]) {
      const { sendText } = spies();
      const hasSessionEnvBatch = vi.fn(batch), hasSessionEnv = vi.fn(async () => true);
      const tmux = Object.assign({}, mockTmux({ capturePaneContent: async () => "xyzzy no prompt here", sendText, ...overrides }), { hasSessionEnvBatch, hasSessionEnv }) as unknown as TmuxAdapter;
      return { sendText, hasSessionEnvBatch, hasSessionEnv, tmux };
    }

    it("reads all eight names in one listing per send, freshly for each send, for an unknown Claude seat", async () => {
      const b = withBatch(vi.fn().mockResolvedValueOnce(all(false)).mockResolvedValueOnce(all(true)));
      const t = makeTransport(b.tmux);
      const first = await t.send("dev-impl@my-rig", "hi");
      expect(first.ok).toBe(true);
      expect(first.warning).toContain("seat-env UNKNOWN — relay URL, activity token, OPENRIG_RUNTIME absent from the tmux session environment");
      const second = await t.send("dev-impl@my-rig", "hi");
      expect(second.ok).toBe(true);
      expect(second.warning).toContain("no activity hook is stored for this seat");
      expect(second.warning).not.toContain("seat-env");
      expect(b.hasSessionEnvBatch).toHaveBeenCalledTimes(2);
      expect(b.hasSessionEnvBatch).toHaveBeenNthCalledWith(1, "dev-impl@my-rig", names);
      expect(b.hasSessionEnv).not.toHaveBeenCalled();
      expect(b.sendText).toHaveBeenCalledTimes(2);
    });

    it("keeps a failed listing unknown, once, with no name-by-name retry and no error text", async () => {
      const b = withBatch(async () => { throw new Error("lookup failed: token=sk-private-value"); });
      const r = await makeTransport(b.tmux).send("dev-impl@my-rig", "hi");
      expect(r.ok).toBe(true);
      expect(r.warning).toContain("session-environment lookup failed for relay URL, activity token, OPENRIG_RUNTIME");
      expect(r.warning).not.toContain("absent from the tmux session environment");
      expect(r.warning).not.toContain("sk-private");
      expect(b.hasSessionEnvBatch).toHaveBeenCalledTimes(1);
      expect(b.hasSessionEnv).not.toHaveBeenCalled();
    });

    it("lets any present alias win, and keeps a missing or unknown entry unknown rather than absent", async () => {
      const b = withBatch(async () => ({ OPENRIG_URL: null, RIGGED_URL: false, OPENRIG_PORT: false, RIGGED_PORT: true,
        OPENRIG_ACTIVITY_HOOK_TOKEN: null, RIGGED_ACTIVITY_HOOK_TOKEN: false, OPENRIG_RUNTIME: false }));
      const r = await makeTransport(b.tmux).send("dev-impl@my-rig", "hi");
      // The URL is covered by a present alias: only the token and runtime are unread, and nothing is called absent.
      expect(r.warning).toContain("seat-env UNKNOWN — session-environment lookup failed for activity token, OPENRIG_RUNTIME;");
      expect(r.warning).not.toContain("absent from the tmux session environment");
    });

    it("keeps the endpoint file's cover for the URL and token, and gives an unknown Codex seat the same one read", async () => {
      const seat = seedCodexSeat();
      const b = withBatch(async () => all(false));
      const r = await makeTransport(b.tmux, { activityEndpointFile: () => ({ baseUrl: "http://127.0.0.1:1", token: "file-token-value" }) }).send(seat, "hi");
      expect(r.ok).toBe(true);
      // The endpoint file covers the URL and token, never the runtime.
      expect(r.warning).toContain("seat-env UNKNOWN — OPENRIG_RUNTIME absent from the tmux session environment;");
      expect(r.warning).not.toContain("file-token-value");
      expect(b.hasSessionEnvBatch).toHaveBeenCalledTimes(1);
    });

    it("does no environment read when a fresh hook shows a prompt: refused before any input", async () => {
      agentActivityStore.recordHookEvent({ runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "Notification", subtype: "permission_prompt" });
      const b = withBatch(async () => all(true), { capturePaneContent: async () => "❯ \n  ⏵⏵ accept edits on" });
      const r = await makeTransport(b.tmux).send("dev-impl@my-rig", "hi");
      expect(r.ok).toBe(false);
      expect(r.reason).toBe("target_needs_input");
      expect(b.hasSessionEnvBatch).not.toHaveBeenCalled();
      expect(b.sendText).not.toHaveBeenCalled();
    });
  });

  describe("B1: a hook's age is checked before it is called recent; its generation verdict is kept", () => {
    const now = new Date("2026-10-03T06:00:00.000Z");
    function storeWith(opts: { generation: string | null; live: string | null; registered?: boolean; resolver?: boolean }) {
      return new AgentActivityStore({
        db, eventBus, now: () => now,
        ...(opts.resolver === false ? {} : {
          resolveOccupantGeneration: () => opts.live,
          isRegisteredOccupantGeneration: () => opts.registered ?? true,
        }),
      });
    }
    async function adviseWith(store: AgentActivityStore, ageMs: number, generation: string | null,
      hasSessionEnv?: (sessionName: string, varName: string) => Promise<boolean | null>, hookEvent = "UserPromptSubmit") {
      store.recordHookEvent({ runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent,
        occurredAt: new Date(now.getTime() - ageMs).toISOString(), generation });
      const { sendText } = spies();
      const base = mockTmux({ capturePaneContent: async () => "xyzzy no prompt here", sendText });
      const tmuxAdapter = (hasSessionEnv ? Object.assign({}, base, { hasSessionEnv }) : base) as unknown as TmuxAdapter;
      const t = new SessionTransport({ db, rigRepo, sessionRegistry, eventBus, agentActivityStore: store, now: () => now, tmuxAdapter });
      const r = await t.send("dev-impl@my-rig", "hi");
      expect(r.ok).toBe(true);
      expect(sendText).toHaveBeenCalled();
      return r.warning ?? "";
    }
    const FOUR_DAYS = 4 * 24 * 3600 * 1000;

    it("an OLD prior-generation hook is STALE with its mismatch kept — never 'a recent hook exists'", async () => {
      const w = await adviseWith(storeWith({ generation: "dead-gen", live: "live-gen" }), FOUR_DAYS, "dead-gen");
      expect(w).toContain("producer link STALE — the last activity hook arrived 345600s ago, beyond the 300s store window");
      expect(w).toContain("it belongs to a PRIOR occupant generation (a dead tenure)");
      expect(w).not.toContain("recent hook exists");
      expect(w).not.toContain("producer link OK");
    });

    it("a RECENT prior-generation hook keeps its generation-distinct verdict, never 'producer link OK'", async () => {
      const w = await adviseWith(storeWith({ generation: "dead-gen", live: "live-gen" }), 20_000, "dead-gen");
      expect(w).toContain("hook received from a prior occupant — a recent hook exists (20s ago) but it belongs to a PRIOR occupant generation");
      expect(w).not.toContain("producer link OK");
    });

    // review-r2's combined-condition regressions on #606 (66305b46): a recent hook that is not the
    // LIVE occupant's says nothing about this occupant's producer, so the env uncertainty stays.
    it("keeps missing-runtime uncertainty when a recent prior-generation hook is stored", async () => {
      const w = await adviseWith(storeWith({ generation: "dead-gen", live: "live-gen" }), 20_000, "dead-gen",
        async (_s, name) => name === "OPENRIG_URL" || name === "OPENRIG_ACTIVITY_HOOK_TOKEN");
      expect(w).toContain("PRIOR occupant generation");
      expect(w).toContain("seat-env UNKNOWN — OPENRIG_RUNTIME absent from the tmux session environment");
      expect(w).not.toContain("producer link OK");
    });

    it("keeps environment-lookup uncertainty with a recent unresolved-generation hook", async () => {
      const w = await adviseWith(storeWith({ generation: "some-gen", live: null }), 20_000, "some-gen",
        async () => { throw new Error("synthetic unavailable lookup"); });
      expect(w).toContain("generation UNRESOLVABLE");
      expect(w).toContain("seat-env UNKNOWN — session-environment lookup failed for relay URL, activity token, OPENRIG_RUNTIME");
      expect(w).toContain("the agent process environment was not inspected");
      expect(w).not.toContain("producer link OK");
    });

    it("an OLD hook with no carried generation is STALE and says so", async () => {
      const w = await adviseWith(storeWith({ generation: null, live: "live-gen" }), FOUR_DAYS, null);
      expect(w).toContain("producer link STALE");
      expect(w).toContain("it carried NO occupant generation");
      expect(w).not.toContain("recent hook exists");
    });

    it("an OLD hook with no generation gate is STALE, not 'producer link OK'", async () => {
      const w = await adviseWith(storeWith({ generation: null, live: null, resolver: false }), FOUR_DAYS, null);
      expect(w).toContain("producer link STALE — the last activity hook arrived 345600s ago (beyond the store window)");
      expect(w).not.toContain("producer link OK");
    });

    // A recent hook of the live occupant with no generation verdict: the diagnosis gives that hook's state and the age of
    // its event (the producer's time, never negative). No step compared identities, and the readiness may come from the
    // hook itself, so it claims no mismatch and no pane result.
    it.each([
      { hookEvent: "UserPromptSubmit", ageMs: 20_000, reason: "no_activity_signal",
        diagnosis: "hook received — the latest activity hook reports state running for an event 20s ago — activity" },
      { hookEvent: "SessionStart", ageMs: 5_000, reason: "session_start_observed",
        diagnosis: "hook received — the latest activity hook reports state unknown for an event 5s ago — activity" },
      { hookEvent: "SessionStart", ageMs: -10_000, reason: "session_start_observed",
        diagnosis: "hook received — the latest activity hook reports state unknown for an event ahead of this daemon's clock — activity" },
    ])("a recent $hookEvent hook of the live occupant, event $ageMs ms old, is reported as seen, with no identity or pane claim", async ({ hookEvent, ageMs, reason, diagnosis }) => {
      const w = await adviseWith(storeWith({ generation: "live-gen", live: "live-gen" }), ageMs, "live-gen", undefined, hookEvent);
      expect(w).toContain(`producer-link: ${diagnosis}`);
      expect(w).toContain(`activity could not be determined (${reason}); sent anyway (telemetry is advisory).`);
      expect(w).not.toMatch(/-\d+s ago/);
      expect(w).not.toContain("identity mismatch");
      expect(w).not.toContain("pane probe");
      expect(w).not.toContain("confirm idle");
      expect(w).not.toContain("producer link OK");
    });
  });

  // OPR.0.4.3.28 correction — --dangerously-interact no longer REQUIRES --reason for
  // `unknown` telemetry (it proceeds normally now); the reason gate scopes to the
  // positive-picker needs_input case only.
  it("correction: --dangerously-interact WITHOUT --reason PROCEEDS on unknown telemetry (no picker) AND still carries the advisory", async () => {
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => "xyzzy no prompt here", sendText }));
    const r = await t.send("dev-impl@my-rig", "hi", { dangerouslyInteract: true });
    expect(r.ok).toBe(true);
    // B1 code-review fix: the advisory attaches on unknown telemetry REGARDLESS of
    // --dangerously-interact — the override branch no longer bypasses unknown handling.
    expect(r.warning).toContain("producer-link:");
    expect(sendText).toHaveBeenCalled();
  });

  // OPR.0.4.3.28 B1 code-review regression — the exact bypass the reviewer caught:
  // --dangerously-interact WITH --reason on an actually-unknown pane must STILL return
  // ok:true WITH the advisory warning (previously the dangerouslyInteract branch skipped
  // the unknown handling and returned no warning).
  it("B1: --dangerously-interact + --reason on unknown telemetry returns ok:true WITH the advisory", async () => {
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => "xyzzy no prompt here", sendText }));
    const r = await t.send("dev-impl@my-rig", "hi", { dangerouslyInteract: true, reason: "driving anyway", actorSession: "orch-lead@my-rig" });
    expect(r.ok).toBe(true);
    expect(r.warning).toContain("producer-link:");
    expect(sendText).toHaveBeenCalled();
  });

  // W2a-1 round-3 — the producer-link advisory must NOT collapse a FRESH generation verdict into a
  // false clock-stale/seat-quiet warning. A resolver-backed store + a hook that carried NO generation
  // ⇒ generation_unverifiable (state unknown, stale:true, but age ~0). The advisory must name the
  // generation cause honestly (UNVERIFIABLE — this emitting path carried none), never "beyond the
  // store window / seat quiet". This is the inert-visible differentiation at the SessionTransport seam.
  it("W2a-1: a FRESH generation_unverifiable read yields a generation-distinct advisory, NOT clock-stale/seat-quiet", async () => {
    const now = new Date("2026-06-27T12:00:00.000Z");
    // The seat HAS a tenure (registerSession minted one), so the live generation resolves; the hook
    // carries NO generation ⇒ generation_unverifiable (fresh, age ~0).
    const genStore = new AgentActivityStore({
      db,
      eventBus,
      now: () => now,
      resolveOccupantGeneration: (nodeId) => sessionRegistry.currentOccupantTenure(nodeId)?.generationUuid ?? null,
    });
    genStore.recordHookEvent({
      runtime: "claude-code",
      sessionName: "dev-impl@my-rig",
      hookEvent: "UserPromptSubmit",
      occurredAt: now.toISOString(),
      // deliberately NO generation carried ⇒ recorded null ⇒ unverifiable
    });
    const { sendText } = spies();
    const t = new SessionTransport({
      db,
      rigRepo,
      sessionRegistry,
      eventBus,
      tmuxAdapter: mockTmux({ capturePaneContent: async () => "xyzzy no prompt here", sendText }),
      agentActivityStore: genStore,
      now: () => now,
    });
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(r.warning).toContain("producer-link:");
    expect(r.warning).toContain("carried NO occupant generation"); // generation-distinct, not clock-stale
    expect(r.warning).toContain("the emitting launch path supplied NO occupant generation");
    expect(r.warning).toContain("UNVERIFIABLE, not a quiet seat");
    expect(r.warning).not.toContain("not yet wired");
    expect(r.warning).not.toContain("beyond the store window");
    expect(r.warning).not.toContain("gone quiet");
    expect(sendText).toHaveBeenCalled();
  });

  it("AMEND: a hook fresh within the send window (idle) is authoritative and the send proceeds", async () => {
    const fixedNow = new Date("2026-06-27T12:00:00.000Z");
    agentActivityStore.recordHookEvent({
      runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "Stop",
      occurredAt: new Date(fixedNow.getTime() - 10_000).toISOString(),
    });
    const { sendText } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => SHIP_PROMPT, sendText }), { now: () => fixedNow });
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(true);
    expect(r.activity === undefined || r.activity?.evidenceSource === "runtime_hook").toBe(true);
    expect(sendText).toHaveBeenCalled();
  });

  // FR-1c: a permission question with no visible selector is still detected (Codex/Claude robustness).
  it("FR-1c: a permission question line with no selector in view is classified needs_input", async () => {
    const { sendText } = spies();
    const t = makeTransport(mockTmux({
      capturePaneContent: async () => ["Do you want to proceed with this deploy?", "", "  gpt-5.5 · Context [████ ] · ~/code"].join("\n"),
      sendText,
    }));
    const r = await t.send("dev-impl@my-rig", "hi");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("target_needs_input");
    expect(sendText).not.toHaveBeenCalled();
  });

  // FORWARD-FIX 1 (research: ntm e28763e / AgentDeck) — a real prompt whose selector is pushed past
  // the bottom 8 lines by Claude Code's tall footer (status bar + permission hint + separators + input
  // box) must still be detected. With the old 8-line scan the selector here (9th non-blank from the
  // bottom) is missed and the ⏵⏵ idle bar on the last line FALSE-IDLES it → a send lands on the prompt.
  // The widened 12-line prompt scan catches it.
  const FOOTER_PUSHED_PROMPT = [
    "Allow this edit to session-transport.ts?",
    "",
    "❯ 1. Yes",
    "  2. Yes, allow all edits in domain/ this session",
    "  3. No, and tell Claude what to do differently",
    "  4. No, and keep this file read-only",
    "",
    "  Use ↑↓ to choose, enter to confirm",
    "",
    "──────────────── dev-impl@my-rig ────────────────",
    "❯ ",
    "──────────────────────────────────────────────────",
    "  ⏵⏵ accept edits on (shift+tab to cycle)",
  ].join("\n");

  it("FORWARD-FIX 1: a prompt pushed past the bottom 8 lines by a tall footer is still needs_input (not false-idle)", () => {
    const c = classifyPaneActivity(FOOTER_PUSHED_PROMPT);
    expect(c.state).toBe("attention");
    expect(c.reason).toBe("selection_prompt");
  });

  // This layout came from other projects' research: a prompt with Claude's empty input box drawn under it. Native checks on
  // Claude Code 2.1.309, 2.1.330 and 2.1.339 saw every dialogue drawn in place of the input box instead, so to a Claude
  // seat's send it is a reply quoting a prompt, and it is delivered (#4648). The read without a runtime above still
  // catches it in the 12-line window; real Claude dialogues stay refused (claude-quoted-prompt-veto.test.ts).
  it("FORWARD-FIX 1: a default send to a Claude seat whose empty input box sits under the constructed prompt is delivered (#4648)", async () => {
    const { sendText, sendKeys } = spies();
    const t = makeTransport(mockTmux({ capturePaneContent: async () => FOOTER_PUSHED_PROMPT, sendText, sendKeys }));
    const r = await t.send("dev-impl@my-rig", "looks good");
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(sendText).toHaveBeenCalledTimes(1);
  });

  // Idle/busy activity does not establish native identity: this fixture has no bound pane or PID.
  it("idle activity sends with a runtime advisory; busy activity adds its advisory with or without force", async () => {
    const runtimeAdvisory = "runtime: Claude runtime observation or older launch binding is unavailable; delivery proceeds without verified native identity.";
    const idleSpy = vi.fn(async () => ({ ok: true as const }));
    const idle = makeTransport(mockTmux({ capturePaneContent: async () => "Done.\n❯ \n  ⏵⏵ accept edits on (shift+tab to cycle)", sendText: idleSpy }));
    const idleRes = await idle.send("dev-impl@my-rig", "hi");
    expect(idleRes.ok).toBe(true);
    expect(idleRes.warning).toContain(runtimeAdvisory);
    expect(idleRes.warning).not.toContain("mid-task");
    expect(idleRes.warning).not.toContain("producer-link:");
    expect(idleSpy).toHaveBeenCalled();

    const runSpy = vi.fn(async () => ({ ok: true as const }));
    const running = makeTransport(mockTmux({ capturePaneContent: async () => "Working on task...\n⠋ Processing\nesc to interrupt", sendText: runSpy }));
    // Default (non-force) send on a running/busy pane now PROCEEDS with a non-blocking advisory
    // (was: ok:false mid_work). The existing prompt refusal remains in force.
    const def = await running.send("dev-impl@my-rig", "hi");
    expect(def.ok).toBe(true);
    expect(def.warning).toContain(runtimeAdvisory);
    expect(def.warning).toContain("mid-task");
    expect(def.warning).toContain("busy is advisory");
    // --force is now a no-op on this path (kept for back-compat) — still delivers.
    const forced = await running.send("dev-impl@my-rig", "hi", { force: true });
    expect(forced.ok).toBe(true);
    expect(forced.warning).toContain(runtimeAdvisory);
    expect(forced.warning).toContain("mid-task");
    expect(forced.warning).toContain("busy is advisory");
    expect(runSpy).toHaveBeenCalled();
  });
});
