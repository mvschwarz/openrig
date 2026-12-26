// A Codex handover that stops after its successor was launched (here at Codex's hook review, the reported case) leaves
// that successor running in the seat's pane, never adopted: its reserved generation is never registered. `recover`
// adopts it and keeps its conversation, typing nothing into the pane. A Codex launch names no conversation, so the
// successor is proven by the generation its handover reserved, which the respawned pane's environment passed to it.
// A Codex seat whose failed handover left no record (OpenRig recorded none for Codex before) is recovered from that
// process alone, with what only the record knew said as unknown.
// The pane's processes and their launch environments are modeled; no native Codex.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { DiscoveryRepository } from "../src/domain/discovery-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatHandoverService } from "../src/domain/seat-handover-service.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import type { NativeProcessLaunch } from "../src/domain/native-process-arguments.js";
import { openHandoverAttempt } from "../src/domain/seat-handover-attempts.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SEAT = "dev-impl@seat-rig";
const previousThread = "0199aaaa-1111-7111-8111-111111111111";
const successorThread = "01a26468-5059-7a03-9ee5-7d712f06df85";
const startedAt = "Tue Dec 22 09:12:00 2026";

describe("Codex recover: adopt the running successor of a failed Codex handover", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let discoveryRepo: DiscoveryRepository;
  let eventBus: EventBus;
  let nodeId: string;
  let sessionId: string;
  let requested: boolean;
  let panes: () => Array<{ id: string; index: number; cwd: string; width: number; height: number; active: boolean }>;
  let codexRows: () => NativeProcessRow[];
  let launchEnv: () => Record<string, string> | null;
  let thread: string | undefined;
  const calls = { respawnPane: vi.fn(), sendText: vi.fn(), sendKeys: vi.fn(), killSession: vi.fn(), signalPaneProcess: vi.fn() };

  const codexIn = (pid = 102, argv = ["codex", "-C", "/project"]): NativeProcessRow =>
    ({ pid, ppid: 100, pgid: 102, tpgid: 102, command: argv.join(" "), argv, executableName: "codex", startedAt } as NativeProcessRow);
  const paneProcesses = (): NativeProcessRow[] => {
    const codex = requested ? codexRows() : [];
    return [{ pid: 100, ppid: 1, pgid: 100, tpgid: codex.length ? 102 : 100, command: "-zsh", executableName: "zsh", startedAt } as NativeProcessRow, ...codex];
  };

  function tmux(): TmuxAdapter {
    return {
      hasSession: vi.fn(async () => true),
      createSession: vi.fn(async () => ({ ok: true })),
      listPanes: vi.fn(async () => panes()),
      killSession: vi.fn(async (...a: unknown[]) => { calls.killSession(...a); return { ok: true }; }),
      respawnPane: vi.fn(async (...a: unknown[]) => { calls.respawnPane(...a); return { ok: true }; }),
      setRemainOnExit: vi.fn(async () => ({ ok: true })),
      signalPaneProcess: vi.fn(async (...a: unknown[]) => { calls.signalPaneProcess(...a); return { ok: true }; }),
      isPaneDead: vi.fn(async () => true),
      sendText: vi.fn(async (...a: unknown[]) => { calls.sendText(...a); return { ok: true }; }),
      sendKeys: vi.fn(async (...a: unknown[]) => { calls.sendKeys(...a); return { ok: true }; }),
      capturePaneScreen: vi.fn(async () => "› "),
      capturePaneContent: vi.fn(async () => "› "),
      getSessionEnv: async () => undefined,
      setSessionEnv: vi.fn(async () => {}),
      unsetSessionEnv: vi.fn(async () => {}),
      getDefaultShell: vi.fn(async () => "/bin/zsh"),
      getPaneCommand: vi.fn(async () => requested ? "codex" : "zsh"),
      getPanePid: vi.fn(async () => 100),
    } as unknown as TmuxAdapter;
  }
  let tmuxRef: TmuxAdapter;

  // Codex launches, then stops at its hook review: the launch's readiness says so and never becomes ready.
  const codex = () => ({
    runtime: "codex",
    launchHarness: vi.fn(async () => { requested = true; return { ok: true }; }),
    checkReady: vi.fn(async () => ({ ready: false, code: "hook_trust_gate", reason: "Codex is waiting for its hooks to be reviewed." })),
  }) as unknown as RuntimeAdapter;

  function service(): SeatHandoverService {
    return new SeatHandoverService({ db, rigRepo, sessionRegistry, discoveryRepo, eventBus,
      tmuxAdapter: tmuxRef, now: () => new Date("2026-12-22T09:12:00Z"), newSuccessorId: () => "01SUCCID0",
      runtimeAdapters: { codex: codex() },
      contextUsageStore: { readSidecar: () => ({ ok: false, reason: "missing_sidecar" }) } as never,
      resumeTokenCapturer: { captureCodexThreadId: async () => thread } as never,
      occupantInvalidator: { invalidateRetiringOccupant: vi.fn() }, activityOracle: { declareOccupantSwap: vi.fn() },
      predecessorRecapResolver: (() => ({ unavailableReason: "test: no record" })) as never,
      readinessTimeoutMs: 50, sleep: async () => {},
      listProcesses: () => paneProcesses(),
      readProcessLaunch: async (pid: number): Promise<NativeProcessLaunch | null> => {
        const env = launchEnv();
        return pid === 102 && env ? { argv: ["codex", "-C", "/project"], env } : null;
      },
    });
  }

  const state = () => ({
    sessions: db.prepare("SELECT id, session_name, status, origin, resume_token FROM sessions ORDER BY id").all(),
    tenures: db.prepare("SELECT generation_uuid, kind FROM occupant_tenures ORDER BY generation_ordinal").all(),
    node: db.prepare("SELECT handover_result, continuity_outcome, previous_occupant FROM nodes WHERE id = ?").get(nodeId),
    attempts: db.prepare("SELECT phase, resume_token FROM seat_handover_attempts ORDER BY created_at").all(),
    handovers: db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'seat.handover_completed'").get(),
  });
  const inputs = () => ({ respawn: calls.respawnPane.mock.calls.length, text: calls.sendText.mock.calls.length,
    keys: calls.sendKeys.mock.calls.length, kill: calls.killSession.mock.calls.length, signal: calls.signalPaneProcess.mock.calls.length });
  const envFor = (generation: string) => ({ OPENRIG_OCCUPANT_GENERATION: generation, OPENRIG_NODE_ID: nodeId, OPENRIG_SESSION_NAME: SEAT });

  /** The reported failure: a fresh Codex handover whose successor stops at its hook review. */
  async function failedHandover(): Promise<string> {
    const result = await service().handover({ seatRef: SEAT, source: "fresh", reason: "context-wall" });
    expect(result).toMatchObject({ ok: false, code: "successor_create_failed", replacementStarted: true, successorPane: "%9" });
    const generation = (calls.respawnPane.mock.calls[0]?.[2] as { env?: Record<string, string> } | undefined)?.env?.OPENRIG_OCCUPANT_GENERATION;
    expect(generation).toBeTruthy();
    expect(sessionRegistry.isOccupantGenerationRegistered(nodeId, generation!)).toBe(false);
    launchEnv = () => envFor(generation!);
    return generation!;
  }

  beforeEach(() => {
    for (const fn of Object.values(calls)) fn.mockReset();
    db = createAllMigrationsTestDb();
    rigRepo = new RigRepository(db);
    sessionRegistry = new SessionRegistry(db);
    discoveryRepo = new DiscoveryRepository(db);
    eventBus = new EventBus(db);
    const rig = rigRepo.createRig("seat-rig");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "codex", cwd: "/project" });
    nodeId = node.id;
    const session = sessionRegistry.registerSession(node.id, SEAT);
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateStartupStatus(session.id, "ready", "2026-12-21T12:00:00Z");
    sessionRegistry.updateBinding(node.id, { tmuxSession: SEAT, tmuxPane: "%9" });
    sessionRegistry.updateResumeToken(session.id, "codex_id", previousThread, "hook");
    sessionId = session.id;
    requested = false;
    panes = () => [{ id: "%9", index: 0, cwd: "/project", width: 80, height: 24, active: true }];
    codexRows = () => [codexIn()];
    launchEnv = () => null;
    thread = successorThread;
    tmuxRef = tmux();
  });

  afterEach(() => { db.close(); });

  it("a Codex handover stopped at its hook review records the attempt, with no thread, and its guidance leads with --recover", async () => {
    const result = await service().handover({ seatRef: SEAT, source: "fresh", reason: "context-wall" });
    expect(result).toMatchObject({ ok: false, code: "successor_create_failed", replacementStarted: true, successorPane: "%9" });
    if (result.ok) throw new Error("expected the failure");
    expect(result.guidance).toMatch(new RegExp(`^If the successor is running there, adopt it .*rig seat handover '${SEAT}' --recover --reason`));
    const generation = (calls.respawnPane.mock.calls[0]?.[2] as { env?: Record<string, string> } | undefined)?.env?.OPENRIG_OCCUPANT_GENERATION;
    expect(openHandoverAttempt(db, nodeId)).toMatchObject({ runtime: "codex", pane: "%9", successorGeneration: generation,
      resumeToken: null, failedStep: "start_agent", failureCode: "successor_attention_required" });
  });

  it("adopts the successor with its reserved generation, reads its conversation once it is the seat's occupant, and types nothing", async () => {
    const generation = await failedHandover();
    const before = inputs();

    // A fresh service: a daemon restarted since the failure keeps nothing in memory.
    const result = await service().recover({ seatRef: SEAT, reason: "adopt the running successor" });

    expect(result).toMatchObject({ ok: true });
    if (!result.ok || !("result" in result)) throw new Error(`expected a committed recovery: ${JSON.stringify(result)}`);
    expect(result.result.recoveredFrom).toMatchObject({ failedStep: "start_agent", failureCode: "successor_attention_required" });
    expect(result.result.recoveredFrom?.attemptId).toEqual(expect.any(String));
    expect(sessionRegistry.currentOccupantTenure(nodeId)).toMatchObject({ generationUuid: generation, kind: "handover" });
    const sessions = db.prepare("SELECT id, status, origin, resume_token FROM sessions WHERE node_id = ? ORDER BY id").all(nodeId) as Array<Record<string, unknown>>;
    expect(sessions.find((s) => s["id"] === sessionId)).toMatchObject({ status: "superseded", resume_token: previousThread });
    expect(sessions.at(-1)).toMatchObject({ status: "running", origin: "launched", resume_token: successorThread });
    expect(db.prepare("SELECT handover_result, continuity_outcome FROM nodes WHERE id = ?").get(nodeId))
      .toEqual({ handover_result: "complete", continuity_outcome: "fresh" });
    expect(result.result.warnings).toEqual(expect.arrayContaining([expect.stringContaining("proven by the occupant generation the failed handover reserved")]));
    expect((result.result.warnings ?? []).join("\n")).not.toContain("couldn't be read from Codex's records");
    // Nothing typed, respawned, signalled or killed: the successor's work is untouched.
    expect(inputs()).toEqual(before);
    expect(db.prepare("SELECT phase, resume_token FROM seat_handover_attempts").all()).toEqual([{ phase: "adopted", resume_token: null }]);
    const events = db.prepare("SELECT payload FROM events WHERE type = 'seat.handover_completed'").all() as Array<{ payload: string }>;
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!.payload)).toMatchObject({ recoveredFrom: { failedStep: "start_agent", failureCode: "successor_attention_required" } });
    // Nothing left to recover: the record is closed and the generation is the seat's.
    expect(await service().recover({ seatRef: SEAT, reason: "again" })).toMatchObject({ ok: false, code: "no_handover_to_recover" });
  });

  it("a conversation Codex's records don't show yet is said, and no resume target is recorded for it", async () => {
    await failedHandover();
    thread = undefined;
    const result = await service().recover({ seatRef: SEAT, reason: "adopt the running successor" });
    expect(result).toMatchObject({ ok: true });
    if (!result.ok || !("result" in result)) throw new Error("expected a committed recovery");
    expect(result.result.warnings).toEqual(expect.arrayContaining([expect.stringContaining("couldn't be read from Codex's records")]));
    const latest = db.prepare("SELECT status, resume_token FROM sessions WHERE node_id = ? ORDER BY rowid DESC LIMIT 1").get(nodeId);
    expect(latest).toEqual({ status: "running", resume_token: null });
  });

  it.each([
    ["its Codex carries another generation", () => { launchEnv = () => envFor("another-generation"); }, "doesn't carry the occupant generation"],
    ["its Codex's environment can't be read", () => { launchEnv = () => null; }, "environment couldn't be read"],
    ["its Codex was launched for another seat", () => { const env = launchEnv()!; launchEnv = () => ({ ...env, OPENRIG_NODE_ID: "another-node" }); }, "launched for another seat"],
    ["two Codexes hold the foreground", () => { codexRows = () => [codexIn(102), { ...codexIn(103), ppid: 100 }]; }, "exactly one Codex"],
    ["the pane is no longer the session's only pane", () => {
      panes = () => [{ id: "%9", index: 0, cwd: "/project", width: 80, height: 24, active: true }, { id: "%10", index: 1, cwd: "/project", width: 80, height: 24, active: false }];
    }, "no longer the only pane"],
  ] as const)("refuses when %s, changing nothing", async (_label, arm, said) => {
    await failedHandover();
    arm();
    const before = state();
    const result = await service().recover({ seatRef: SEAT, reason: "adopt" });
    expect(result).toMatchObject({ ok: false, code: "successor_identity_unproven", message: expect.stringContaining(said) });
    expect(state()).toEqual(before);
    expect(openHandoverAttempt(db, nodeId)).not.toBeNull();
  });

  describe("a Codex seat whose failed handover left no record", () => {
    /** An older OpenRig's failed handover: the pane's Codex carries a reserved generation, and nothing was recorded. */
    function unrecorded(): string {
      const generation = sessionRegistry.reserveOccupantGeneration();
      requested = true;
      launchEnv = () => envFor(generation);
      return generation;
    }

    it("is recovered from the pane's process alone, with what only the record knew left unknown", async () => {
      const generation = unrecorded();
      const before = inputs();
      const result = await service().recover({ seatRef: SEAT, reason: "adopt the successor the earlier handover left running" });
      expect(result).toMatchObject({ ok: true });
      if (!result.ok || !("result" in result)) throw new Error(`expected a committed recovery: ${JSON.stringify(result)}`);
      expect(result.result.recoveredFrom).toEqual({ attemptId: null, failedStep: null, failureCode: null, failedAt: null, evidence: "live_process" });
      expect(result.result.sideEffects).toMatchObject({ startupContextDelivered: false, departingProcess: "unknown", provenanceRecordWritten: true });
      expect(sessionRegistry.currentOccupantTenure(nodeId)).toMatchObject({ generationUuid: generation, kind: "handover" });
      // How the successor started isn't known (fresh or rebuilt): unknown, never claimed.
      expect(db.prepare("SELECT handover_result, continuity_outcome FROM nodes WHERE id = ?").get(nodeId))
        .toEqual({ handover_result: "complete", continuity_outcome: null });
      expect(db.prepare("SELECT resume_token FROM sessions WHERE node_id = ? ORDER BY rowid DESC LIMIT 1").get(nodeId)).toEqual({ resume_token: successorThread });
      expect(result.result.warnings).toEqual(expect.arrayContaining([expect.stringContaining("left no record"),
        expect.stringContaining("proven by the occupant generation")]));
      expect(inputs()).toEqual(before);
      // Nothing was fabricated: no attempt row, before or after.
      expect(db.prepare("SELECT COUNT(*) AS n FROM seat_handover_attempts").get()).toEqual({ n: 0 });
      const events = db.prepare("SELECT payload FROM events WHERE type = 'seat.handover_completed'").all() as Array<{ payload: string }>;
      expect(JSON.parse(events[0]!.payload)).toMatchObject({ recoveredFrom: { attemptId: null, evidence: "live_process" } });
      // A repeat finds the generation registered: nothing left to recover.
      expect(await service().recover({ seatRef: SEAT, reason: "again" })).toMatchObject({ ok: false, code: "no_handover_to_recover",
        message: expect.stringContaining("its pane holds no Codex carrying the occupant generation of a handover that never committed") });
    });

    it.each([
      ["the pane's Codex is the seat's own occupant", () => { requested = true; launchEnv = () => envFor(sessionRegistry.currentOccupantTenure(nodeId)!.generationUuid!); }, "no_handover_to_recover"],
      ["no Codex runs in the pane", () => { unrecorded(); requested = false; }, "no_handover_to_recover"],
      ["its Codex carries no generation", () => { requested = true; launchEnv = () => ({ OPENRIG_NODE_ID: nodeId, OPENRIG_SESSION_NAME: SEAT }); }, "no_handover_to_recover"],
      ["its Codex's environment names another seat", () => { const g = unrecorded(); launchEnv = () => ({ ...envFor(g), OPENRIG_SESSION_NAME: "other@seat-rig" }); }, "successor_identity_unproven"],
      ["its Codex's environment can't be read", () => { unrecorded(); launchEnv = () => null; }, "successor_identity_unproven"],
      ["its launch resumes a conversation", () => { unrecorded(); codexRows = () => [codexIn(102, ["codex", "resume", previousThread])]; }, "successor_identity_unproven"],
      // A Codex-to-Codex runtime switch (a new account home) whose commit and swap back failed: its successor is the switch's.
      ["its Codex is an unfinished runtime switch's successor", () => {
        const g = unrecorded();
        db.prepare(`INSERT INTO seat_runtime_switches (id, node_id, canonical_session, staging_session, predecessor_pane, predecessor_generation,
          successor_generation, from_runtime, to_runtime, phase, reason, plan_json, deadline_at, attention)
          VALUES ('sw-1', ?, ?, 'stage-1', '%9', ?, ?, 'codex', 'codex', 'confirmed', 'new account', '{}', '2026-12-23T00:00:00Z', 'swap back failed')`)
          .run(nodeId, SEAT, sessionRegistry.currentOccupantTenure(nodeId)!.generationUuid!, g);
      }, "no_handover_to_recover"],
    ] as const)("isn't recovered when %s, and nothing changes", async (_label, arm, code) => {
      arm();
      const before = state();
      expect(await service().recover({ seatRef: SEAT, reason: "adopt" })).toMatchObject({ ok: false, code });
      expect(state()).toEqual(before);
    });
  });
});
