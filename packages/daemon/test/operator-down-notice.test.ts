// The kernel's Operator whose start ends needing attention is told to its person once per episode, in Needs you: an update from
// OpenRig at the default person's address, with the recorded stage and error and a next step. Other seats, and a start that plainly
// fails, raise nothing new. The real startup orchestrator, event bus and queue over a migrated database; the runtime and terminal
// are fakes, and the person is an invented registry entry.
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
import type { ReadinessResult, RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { ProjectionPlan } from "../src/domain/projection-planner.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import type { LoadResult } from "../src/domain/gateway/human-registry.js";
import {
  OPERATOR_DOWN_LOOK_STEP, OPERATOR_DOWN_NO_REASON, OPERATOR_DOWN_SIGN_IN_STEP, OPERATOR_DOWN_SUMMARY, watchOperatorDown,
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
    const queue = new QueueRepository(db, eventBus, { loadHumanRegistry: () => PEOPLE });
    orchestrator = new StartupOrchestrator({ db, sessionRegistry: sessions, eventBus, tmuxAdapter: mockTmux(), sleep: async () => {},
      listProcesses: async () => [],
      readinessSettings: { resolveOne: () => ({ value: 30, source: "default", defaultValue: 30 }) } as unknown as Pick<SettingsStore, "resolveOne"> });
    outcomes = [];
    watch = watchOperatorDown({ db, eventBus, queue, registry: () => PEOPLE, home, onOutcome: (o) => outcomes.push(o) });
  });
  afterEach(() => { watch.stop(); db.close(); rmSync(home, { recursive: true, force: true }); });

  function seat(rigName: string, logicalId: string, session: string): Seat {
    const rig = rigRepo.listRigs().find((r) => r.name === rigName) ?? rigRepo.createRig(rigName);
    const node = rigRepo.addNode(rig.id, logicalId, { runtime: "claude-code" });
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
  async function start(s: Seat, readiness: ReadinessResult, extra: Partial<StartupInput> = {}) {
    const result = await orchestrator.startNode({
      rigId: s.rigId, nodeId: s.nodeId, sessionId: s.sessionId,
      binding: { id: "b1", nodeId: s.nodeId, tmuxSession: s.session, tmuxWindow: null, tmuxPane: null, cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: "." },
      adapter: adapterReading(readiness), plan: emptyPlan(), resolvedStartupFiles: [], startupActions: [], isRestore: false, ...extra,
    });
    await watch.settled();
    return result;
  }
  const notices = () => db.prepare(
    "SELECT qitem_id, source_session, destination_session, human_intent, summary, body, state FROM queue_items WHERE qitem_id LIKE 'qitem-operator-down-%' ORDER BY ts_created, qitem_id",
  ).all() as Array<{ qitem_id: string; source_session: string; destination_session: string; human_intent: string; summary: string; body: string; state: string }>;
  const GATE: ReadinessResult = { ready: false, code: "trust_gate", reason: "Claude is waiting for workspace trust approval" };

  it("an Operator start that ends needing attention raises one update for its person with the recorded stage and error, and a repeat of that start raises no second", async () => {
    const op = seat("kernel", "operator.agent", "operator-agent@kernel");
    expect((await start(op, GATE)).startupStatus).toBe("attention_required");

    const [notice, ...more] = notices();
    expect(more).toEqual([]);
    expect(notice).toMatchObject({ source_session: "daemon@kernel", destination_session: "maya@external", human_intent: "update",
      summary: OPERATOR_DOWN_SUMMARY, state: "pending" });
    expect(notice!.body).toContain(`${OPERATOR_DOWN_SUMMARY}: readiness check: Startup requires attention: Claude is waiting for workspace trust approval`);
    expect(notice!.body).toContain(OPERATOR_DOWN_LOOK_STEP);
    expect(notice!.body).not.toContain(OPERATOR_DOWN_SIGN_IN_STEP);

    // The same failed start reported again (its startup run once more and stopping at the same gate), and a relaunch that fails
    // before the Operator was ready again: the same episode, so no second item.
    expect((await start(op, GATE)).startupStatus).toBe("attention_required");
    expect((await start(relaunch(op), GATE)).startupStatus).toBe("attention_required");
    expect(notices()).toHaveLength(1);
    expect(outcomes.map((o) => o.outcome)).toEqual(["raised", "already-raised", "already-raised"]);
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

  it("with no reason recorded, the item says the reason wasn't recorded and is still raised once", async () => {
    const op = seat("kernel", "operator.agent", "operator-agent@kernel");
    // As restore records a seat it left needing attention, here with no error text.
    sessions.updateStartupStatus(op.sessionId, "attention_required");
    eventBus.emit({ type: "node.startup_failed", rigId: op.rigId, nodeId: op.nodeId, sessionId: op.sessionId, error: "" });
    await watch.settled();

    const [notice, ...more] = notices();
    expect(more).toEqual([]);
    expect(notice!.body).toBe(`${OPERATOR_DOWN_SUMMARY}: ${OPERATOR_DOWN_NO_REASON}. ${OPERATOR_DOWN_LOOK_STEP}`);
    expect(notice!.destination_session).toBe("maya@external");
  });

  it("a start that stopped at sign-in gives the rig setup and rig daemon start next step", async () => {
    const op = seat("kernel", "operator.agent", "operator-agent@kernel");
    const signIn: ReadinessResult = { ready: false, code: "login_required", reason: "Claude refused the request: Not logged in · Please run /login" };
    expect((await start(op, signIn)).startupStatus).toBe("attention_required");

    const [notice, ...more] = notices();
    expect(more).toEqual([]);
    expect(notice!.body).toContain("readiness check: Startup requires attention: Claude refused the request: Not logged in");
    expect(notice!.body).toContain(OPERATOR_DOWN_SIGN_IN_STEP);
    expect(notice!.body).toContain("Run `rig setup` and `rig daemon start` in your own terminal.");
    expect(notice!.body).not.toContain(OPERATOR_DOWN_LOOK_STEP);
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

  it("an Operator start that plainly fails, without needing attention, raises nothing new", async () => {
    const op = seat("kernel", "operator.agent", "operator-agent@kernel");
    const shell: ReadinessResult = { ready: false, code: "returned_to_shell", reason: "the pane returned to a shell" };
    expect((await start(op, shell, { readinessTimeoutMs: 0 })).startupStatus).toBe("failed");
    expect(notices()).toEqual([]);
    expect(outcomes).toEqual([]);
  });
});
