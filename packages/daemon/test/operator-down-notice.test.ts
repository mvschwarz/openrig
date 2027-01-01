// The kernel's Operator whose start fails or ends needing attention is told to its person once per episode, in Needs you: an update
// from OpenRig at the default person's address, with the recorded stage and error and a next step that runs as written. A new Claude
// Operator that stopped at sign-in is waiting, and OpenRig's own retry finishes its start once it's signed in and its terminal is idle.
// A later failed start in the same episode updates the open item's words; a closed item is left as it is. A recovery (a ready start,
// or attention cleared from the start) ends an episode. Other seats raise nothing new. The real startup
// orchestrator, event bus and queue over a migrated database; the runtime and terminal are fakes, and the person is an invented
// registry entry.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { StartupOrchestrator, type StartupInput } from "../src/domain/startup-orchestrator.js";
import type { NodeBinding, ReadinessResult, RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { ProjectionPlan } from "../src/domain/projection-planner.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import type { LoadResult } from "../src/domain/gateway/human-registry.js";
import {
  OPERATOR_DOWN_CLAUDE_SIGN_IN_STEP, OPERATOR_DOWN_CODEX_SIGN_IN_STEP, OPERATOR_DOWN_LOOK_STEP, OPERATOR_DOWN_NO_REASON,
  OPERATOR_DOWN_RETRY_STEP, OPERATOR_DOWN_SUMMARY, OPERATOR_SIGN_IN_SUMMARY, watchOperatorDown,
  type OperatorDownOutcome, type OperatorDownWatch,
} from "../src/domain/operator-down-notice.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const PEOPLE: LoadResult = { ok: true, entities: [{ entityId: "maya", class: "human", displayName: "Maya", address: "maya@external",
  connectorBindings: [], prefs: { deliveryClass: "B" } }] };

function mockTmux(): TmuxAdapter {
  return {
    sendText: vi.fn(async () => ({ ok: true as const })),
    hasSession: vi.fn(async () => true),
    createSession: vi.fn(async () => ({ ok: true as const })),
    killSession: vi.fn(async () => ({ ok: true as const })),
    listSessions: vi.fn(async () => []),
    listWindows: vi.fn(async () => []),
    listPanes: vi.fn(async () => [{ id: "%1", index: 0, cwd: "/project", width: 80, height: 24, active: true }]),
    getPanePid: vi.fn(async () => 4242),
    getPaneCommand: vi.fn(async () => "claude"),
    sendKeys: vi.fn(async () => ({ ok: true as const })),
    capturePaneContent: vi.fn(async () => "❯ \n────────────────────\n⏵⏵ accept edits on (shift+tab to cycle)\n"),
  } as unknown as TmuxAdapter;
}

function adapterReading(readiness: ReadinessResult): RuntimeAdapter {
  return {
    runtime: "claude-code",
    listInstalled: vi.fn(async () => []),
    project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
    deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
    checkReady: vi.fn(async () => readiness),
    launchHarness: vi.fn(async () => ({ ok: true as const })),
  };
}

const emptyPlan = (): ProjectionPlan => ({ runtime: "claude-code", cwd: ".", entries: [], startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] });

type Seat = { rigId: string; nodeId: string; sessionId: string; session: string };

describe("the Operator is down: one Needs-you item per episode", () => {
  let db: Database.Database;
  let eventBus: EventBus;
  let rigRepo: RigRepository;
  let sessions: SessionRegistry;
  let queue: QueueRepository;
  let orchestrator: StartupOrchestrator;
  let watch: OperatorDownWatch;
  let outcomes: OperatorDownOutcome[];
  let home: string;

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    eventBus = new EventBus(db);
    rigRepo = new RigRepository(db);
    sessions = new SessionRegistry(db);
    home = mkdtempSync(join(tmpdir(), "operator-down-"));
    queue = new QueueRepository(db, eventBus, { loadHumanRegistry: () => PEOPLE });
    orchestrator = new StartupOrchestrator({ db, sessionRegistry: sessions, eventBus, tmuxAdapter: mockTmux(), sleep: async () => {},
      listProcesses: async () => [],
      readinessSettings: { resolveOne: () => ({ value: 30, source: "default", defaultValue: 30 }) } as unknown as Pick<SettingsStore, "resolveOne"> });
    outcomes = [];
    watch = watchOperatorDown({ db, eventBus, queue, registry: () => PEOPLE, home, onOutcome: (o) => outcomes.push(o) });
  });
  afterEach(() => { watch.stop(); db.close(); rmSync(home, { recursive: true, force: true }); });

  function seat(rigName: string, logicalId: string, session: string, runtime = "claude-code"): Seat {
    const rig = rigRepo.listRigs().find((r) => r.name === rigName) ?? rigRepo.createRig(rigName);
    const node = rigRepo.addNode(rig.id, logicalId, { runtime });
    const registered = sessions.registerSession(node.id, session);
    sessions.updateStatus(registered.id, "running");
    return { rigId: rig.id, nodeId: node.id, sessionId: registered.id, session };
  }
  /** The seat launched again: its earlier session ends and a new one runs. */
  function relaunch(s: Seat): Seat {
    sessions.updateStatus(s.sessionId, "exited");
    const registered = sessions.registerSession(s.nodeId, s.session);
    sessions.updateStatus(registered.id, "running");
    return { ...s, sessionId: registered.id };
  }
  const bindingOf = (s: Seat, extra: Partial<NodeBinding> = {}): NodeBinding => ({ id: "b1", nodeId: s.nodeId, tmuxSession: s.session, tmuxWindow: null,
    tmuxPane: null, cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: ".", ...extra });
  async function start(s: Seat, readiness: ReadinessResult, extra: Partial<StartupInput> = {}) {
    const result = await orchestrator.startNode({
      rigId: s.rigId, nodeId: s.nodeId, sessionId: s.sessionId, binding: bindingOf(s),
      adapter: adapterReading(readiness), plan: emptyPlan(), resolvedStartupFiles: [], startupActions: [], isRestore: false, ...extra,
    });
    await watch.settled();
    return result;
  }
  /** A failed start recorded as the orchestrator and restore record one: the session's status, then its event. */
  async function recordFailure(s: Seat, event: Record<string, unknown>) {
    sessions.updateStartupStatus(s.sessionId, "attention_required");
    eventBus.emit({ type: "node.startup_failed", rigId: s.rigId, nodeId: s.nodeId, sessionId: s.sessionId, error: "", ...event } as never);
    await watch.settled();
  }
  const notices = () => db.prepare(
    "SELECT qitem_id, source_session, destination_session, human_intent, summary, body, state FROM queue_items WHERE qitem_id LIKE 'qitem-operator-down-%' ORDER BY ts_created, qitem_id",
  ).all() as Array<{ qitem_id: string; source_session: string; destination_session: string; human_intent: string; summary: string; body: string; state: string }>;
  const GATE: ReadinessResult = { ready: false, code: "trust_gate", reason: "Claude is waiting for workspace trust approval" };
  const MCP: ReadinessResult = { ready: false, code: "mcp_gate", reason: "Claude is waiting for project MCP server approval" };

  it("an Operator start that ends needing attention raises one update for its person with the recorded stage and error, and a later failed start in the same episode updates that open item instead of raising a second", async () => {
    const op = seat("kernel", "operator.agent", "operator-agent@kernel");
    expect((await start(op, GATE)).startupStatus).toBe("attention_required");

    const [notice, ...more] = notices();
    expect(more).toEqual([]);
    expect(notice).toMatchObject({ source_session: "daemon@kernel", destination_session: "maya@external", human_intent: "update",
      summary: OPERATOR_DOWN_SUMMARY, state: "pending" });
    expect(notice!.body).toContain(`${OPERATOR_DOWN_SUMMARY}: readiness check: Startup requires attention: Claude is waiting for workspace trust approval`);
    expect(notice!.body).toContain(OPERATOR_DOWN_LOOK_STEP);
    expect(notice!.body).not.toMatch(/rig setup|rig daemon start/);

    // The same failed start reported again changes nothing. A relaunch that fails for another reason before the Operator was ready
    // again is the same episode: the open item's words take the new reason, with no second item.
    expect((await start(op, GATE)).startupStatus).toBe("attention_required");
    expect((await start(relaunch(op), MCP)).startupStatus).toBe("attention_required");
    const [updated, ...others] = notices();
    expect(others).toEqual([]);
    expect(updated).toMatchObject({ qitem_id: notice!.qitem_id, state: "pending", summary: OPERATOR_DOWN_SUMMARY });
    expect(updated!.body).toContain("readiness check: Startup requires attention: Claude is waiting for project MCP server approval");
    expect(updated!.body).not.toContain("workspace trust approval");
    // The change is noted on the item's history, with no wake.
    const note = queue.listTransitions(notice!.qitem_id).at(-1);
    expect(note?.transitionNote).toContain("Updated with the newest start's reason: readiness check: Startup requires attention: Claude is waiting for project MCP server approval");
    expect(note?.wake).toBeFalsy();
    expect(outcomes.map((o) => o.outcome)).toEqual(["raised", "already-raised", "updated"]);
  });

  it("a closed item is neither reopened nor rewritten by a later failed start in the same episode", async () => {
    const op = seat("kernel", "operator.agent", "operator-agent@kernel");
    await start(op, GATE);
    const [notice] = notices();
    // Closed as done, as mission control's dismiss closes an update. (Studio's FYI Hide is the viewer's own record and closes nothing.)
    queue.update({ qitemId: notice!.qitem_id, actorSession: "maya@external", state: "done", closureReason: "no-follow-on" });
    await start(relaunch(op), MCP);

    expect(notices()).toEqual([{ ...notice!, state: "done" }]);
    expect(outcomes.map((o) => o.outcome)).toEqual(["raised", "already-raised"]);
  });

  it("a failed start after the Operator was ready again is a new episode, with its own item", async () => {
    const op = seat("kernel", "operator.agent", "operator-agent@kernel");
    await start(op, GATE);
    // Ready again, as the orchestrator records a ready start.
    const back = relaunch(op);
    sessions.updateStartupStatus(back.sessionId, "ready");
    eventBus.emit({ type: "node.startup_ready", rigId: back.rigId, nodeId: back.nodeId });
    await start(relaunch(back), GATE);

    const all = notices();
    expect(all).toHaveLength(2);
    expect(new Set(all.map((n) => n.qitem_id)).size).toBe(2);
    expect(outcomes.map((o) => o.outcome)).toEqual(["raised", "raised"]);
  });

  /** Attention cleared as the reconciler clears it (seat-attention-reconciler: `rig seat clear-attention`): the session reads ready
   *  and `seat.attention_cleared` names what was cleared, a startup status or only a waiting hook. */
  function clearAttention(s: Seat, from: string) {
    if (from !== "needs_input_hook") sessions.updateStartupStatus(s.sessionId, "ready");
    eventBus.emit({ type: "seat.attention_cleared", rigId: s.rigId, nodeId: s.nodeId, sessionName: s.session, from, to: "ready",
      clearedBy: "operator_attestation", reason: "fixed by hand", previousError: null });
  }

  it("a failed start after the Operator's attention was cleared is a new episode, with its own item, even after the earlier item closed", async () => {
    const op = seat("kernel", "operator.agent", "operator-agent@kernel");
    await start(op, GATE);
    const [first] = notices();
    queue.update({ qitemId: first!.qitem_id, actorSession: "maya@external", state: "done", closureReason: "no-follow-on" });
    // The person repairs the Operator and clears its attention: the reconciler records it ready, with no node.startup_ready.
    clearAttention(op, "attention_required");
    await start(relaunch(op), MCP);

    const all = notices();
    expect(all).toHaveLength(2);
    expect(all.find((n) => n.qitem_id !== first!.qitem_id)).toMatchObject({ state: "pending", summary: OPERATOR_DOWN_SUMMARY });
    expect(outcomes.map((o) => o.outcome)).toEqual(["raised", "raised"]);
  });

  it("clearing only a waiting hook doesn't end the episode: the next failed start updates the same open item", async () => {
    const op = seat("kernel", "operator.agent", "operator-agent@kernel");
    await start(op, GATE);
    clearAttention(op, "needs_input_hook");
    await start(relaunch(op), MCP);

    const [only, ...more] = notices();
    expect(more).toEqual([]);
    expect(only!.body).toContain("Claude is waiting for project MCP server approval");
    expect(outcomes.map((o) => o.outcome)).toEqual(["raised", "updated"]);
  });

  it("an update whose history note can't be written changes nothing: the words and the note land together or not at all", async () => {
    const op = seat("kernel", "operator.agent", "operator-agent@kernel");
    await start(op, GATE);
    const [before] = notices();
    const transitions = queue.listTransitions(before!.qitem_id).length;
    const update = vi.spyOn(queue, "updateWithinTransaction").mockImplementationOnce(() => { throw new Error("synthetic history failure"); });
    await start(relaunch(op), MCP);

    expect(update).toHaveBeenCalledTimes(1);
    expect(notices()).toEqual([before]);
    expect(queue.listTransitions(before!.qitem_id)).toHaveLength(transitions);
    expect(outcomes.at(-1)).toMatchObject({ outcome: "failed", qitemId: before!.qitem_id });
  });

  it("subscribers hear of an update's new words only once they're committed", async () => {
    const op = seat("kernel", "operator.agent", "operator-agent@kernel");
    await start(op, GATE);
    const [notice] = notices();
    const heard: Array<{ inTransaction: boolean }> = [];
    const stop = eventBus.subscribe((event) => {
      if (event.type === "queue.updated" && event.qitemId === notice!.qitem_id) heard.push({ inTransaction: db.inTransaction });
    });
    await start(relaunch(op), MCP);
    stop();

    expect(outcomes.at(-1)).toMatchObject({ outcome: "updated", qitemId: notice!.qitem_id });
    expect(heard).toEqual([{ inTransaction: false }]);
  });

  it("a report that throws doesn't stop the next failed start's item", async () => {
    watch.stop();
    let reports = 0;
    watch = watchOperatorDown({ db, eventBus, queue, registry: () => PEOPLE, home, onOutcome: (o) => {
      outcomes.push(o);
      if (reports++ === 0) throw new Error("synthetic report failure");
    } });
    const op = seat("kernel", "operator.agent", "operator-agent@kernel");
    sessions.updateStartupStatus(op.sessionId, "attention_required");
    eventBus.emit({ type: "node.startup_failed", rigId: op.rigId, nodeId: op.nodeId, sessionId: op.sessionId, error: "first failure" } as never);
    // Ready again, then a second failure: a new episode, delivered right behind the first.
    eventBus.emit({ type: "node.startup_ready", rigId: op.rigId, nodeId: op.nodeId });
    eventBus.emit({ type: "node.startup_failed", rigId: op.rigId, nodeId: op.nodeId, sessionId: op.sessionId, error: "second failure" } as never);
    await watch.settled().catch(() => {});

    const all = notices();
    expect(all).toHaveLength(2);
    expect(all.map((n) => n.body).join("\n")).toContain("second failure");
    expect(outcomes.map((o) => o.outcome)).toEqual(["raised", "raised"]);
  });

  it("with no reason recorded, the item says the reason wasn't recorded and is still raised once", async () => {
    const op = seat("kernel", "operator.agent", "operator-agent@kernel");
    // As restore records a seat it left needing attention, here with no error text.
    await recordFailure(op, {});

    const [notice, ...more] = notices();
    expect(more).toEqual([]);
    expect(notice!.body).toBe(`${OPERATOR_DOWN_SUMMARY}: ${OPERATOR_DOWN_NO_REASON}. ${OPERATOR_DOWN_LOOK_STEP}`);
    expect(notice!.destination_session).toBe("maya@external");
  });

  it("a new Claude Operator stopped at sign-in is waiting: the item names the /login step and OpenRig's start once it's signed in, never that it couldn't start again", async () => {
    const op = seat("kernel", "operator.agent", "operator-agent@kernel");
    const signIn: ReadinessResult = { ready: false, code: "login_required", reason: "Claude refused the request: Not logged in · Please run /login" };
    // A real binding (its pane and launch generation), so the start records OpenRig's retry after sign-in.
    const binding = bindingOf(op, { tmuxPane: "%1", launchGeneration: sessions.currentOccupantTenure(op.nodeId)!.generationUuid });
    expect((await start(op, signIn, { binding })).startupStatus).toBe("attention_required");

    const recorded = JSON.parse((db.prepare("SELECT payload FROM events WHERE node_id = ? AND type = 'node.startup_failed' ORDER BY seq DESC LIMIT 1")
      .get(op.nodeId) as { payload: string }).payload);
    expect(recorded.signinContinuation).toMatchObject({ bindingId: "b1", tmuxSession: "operator-agent@kernel", tmuxPane: "%1" });

    const [notice, ...more] = notices();
    expect(more).toEqual([]);
    expect(notice!.summary).toBe(OPERATOR_SIGN_IN_SUMMARY);
    expect(notice!.body).toContain(`${OPERATOR_SIGN_IN_SUMMARY}: readiness check: Startup requires attention: Claude refused the request: Not logged in`);
    expect(notice!.body).toContain("Open your Operator's terminal and type /login there: `rig terminal open seat:kernel/operator.agent` opens it.");
    expect(notice!.body).toContain(OPERATOR_DOWN_CLAUDE_SIGN_IN_STEP);
    expect(notice!.body.endsWith(`${OPERATOR_DOWN_CLAUDE_SIGN_IN_STEP} ${OPERATOR_DOWN_RETRY_STEP}`)).toBe(true);
    // The retry finishes the start only when the terminal is idle and empty (seat-lifecycle-service's checkAutomaticInput), so the
    // sentence says so rather than promising a start.
    expect(OPERATOR_DOWN_RETRY_STEP).toBe("Once it's signed in, OpenRig finishes its start when its terminal is idle with nothing typed in it.");
    expect(notice!.body).not.toContain("couldn't start again");
    expect(notice!.body).not.toMatch(/rig setup|rig daemon start/);
  });

  it.each([
    ["Claude at its sign-in, with no retry recorded", "claude-code", "login_required", OPERATOR_DOWN_CLAUDE_SIGN_IN_STEP],
    ["Codex at its sign-in prompt", "codex", "login_required", OPERATOR_DOWN_CODEX_SIGN_IN_STEP],
    ["Codex whose stored sign-in can't be refreshed", "codex", "codex_auth_refusal", OPERATOR_DOWN_LOOK_STEP],
  ])("%s: the item gives its own next step and promises no start", async (_name, runtime, readinessCode, step) => {
    const op = seat("kernel", "operator.agent", "operator-agent@kernel", runtime);
    await recordFailure(op, { error: "Startup requires attention: fixture sign-in", stage: "readiness_check", readinessCode });

    const [notice, ...more] = notices();
    expect(more).toEqual([]);
    expect(notice!.summary).toBe(OPERATOR_DOWN_SUMMARY);
    expect(notice!.body).toBe(`${OPERATOR_DOWN_SUMMARY}: readiness check: Startup requires attention: fixture sign-in. ${step}`);
    expect(notice!.body).not.toContain(OPERATOR_DOWN_RETRY_STEP);
  });

  it.each([
    ["the kernel's Advisor", "kernel", "advisor.lead", "advisor-lead@kernel"],
    ["another team's operator.agent seat", "team", "operator.agent", "operator-agent@team"],
  ])("%s ending needing attention raises nothing new", async (_name, rigName, logicalId, session) => {
    const other = seat(rigName, logicalId, session);
    expect((await start(other, GATE)).startupStatus).toBe("attention_required");
    expect(notices()).toEqual([]);
    expect(outcomes).toEqual([]);
  });

  it("an Operator start that plainly fails raises the item too, with its reason", async () => {
    const op = seat("kernel", "operator.agent", "operator-agent@kernel");
    const shell: ReadinessResult = { ready: false, code: "returned_to_shell", reason: "the pane returned to a shell" };
    expect((await start(op, shell, { readinessTimeoutMs: 0 })).startupStatus).toBe("failed");

    const [notice, ...more] = notices();
    expect(more).toEqual([]);
    expect(notice).toMatchObject({ destination_session: "maya@external", human_intent: "update", summary: OPERATOR_DOWN_SUMMARY, state: "pending" });
    expect(notice!.body).toContain(`${OPERATOR_DOWN_SUMMARY}: readiness check: Readiness timeout after 0s`);
    expect(notice!.body).toContain("harness did not become interactive: the pane returned to a shell");
    expect(notice!.body).toContain(OPERATOR_DOWN_LOOK_STEP);
    expect(outcomes.map((o) => o.outcome)).toEqual(["raised"]);
  });
});
