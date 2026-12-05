// #3395 (Piece 1): the seat-pool job's activation. The daemon arms the job only when the executor it composes has the
// comeback and the attempt-bound compensating stop; armed, the launch and the re-apply ensure one job per model member
// and daemon start reconciles them.
//
// Every case runs the real createDaemon over a file database, closes it and starts it again over the same file: a
// daemon restart. Launch (`instantiate`) and re-apply (`launchMaterialized`) run the real instantiator code over the
// daemon's database with the seat-pool arm the daemon composed (taken from the daemon's own instantiator); the
// terminal, the harness, the process list and the agent files under that instantiator are fakes, as are the daemon's
// tmux and cmux, so a launch completes without starting any process.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type Database from "better-sqlite3";
import { createDaemon } from "../src/startup.js";
import type { AppDeps } from "../src/server.js";
import type { CmuxTransportFactory } from "../src/terminal/cmux-transport.js";
import type { SeatPoolExecutor } from "../src/domain/seat-pool-executor.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import { PodRigInstantiator } from "../src/domain/rigspec-instantiator.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { seatPoolModelOfJob } from "../src/domain/seat-pool-registration.js";
import type { AgentResolverFsOps } from "../src/domain/agent-resolver.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

// Which of the executor's two entry points the daemon's executor goes without; read when createDaemon composes it.
const knobs = vi.hoisted(() => ({ drop: null as null | "comeback" | "compensatingStop" }));
vi.mock("../src/domain/seat-pool-executor.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/domain/seat-pool-executor.js")>();
  return {
    ...real,
    makeSeatPoolExecutor: (deps: Parameters<typeof real.makeSeatPoolExecutor>[0]) => {
      const executor: Partial<SeatPoolExecutor> = real.makeSeatPoolExecutor(deps);
      if (knobs.drop) delete executor[knobs.drop];
      return executor as SeatPoolExecutor;
    },
  };
});

const RIG_ROOT = "/project/rigs/pool-rig";
const BLOCK = { max: 3, min: 0, dispatch_after_s: 45 };
const UNUSABLE = { max: 1, min: 4 };

let scratch: string;
const savedEnv: Record<string, string | undefined> = {};
const opened: Array<() => void> = [];

beforeAll(() => {
  // not "seat-pool…": the daemon's startup warnings can carry this path, and the assertions pick lines by "seat pool"
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pool-activation-"));
  for (const k of ["OPENRIG_HOME", "OPENRIG_DB", "OPENRIG_URL", "OPENRIG_PORT", "OPENRIG_NO_KERNEL", "TMUX_TMPDIR"]) {
    savedEnv[k] = process.env[k];
  }
  process.env.OPENRIG_HOME = path.join(scratch, "home");
  process.env.OPENRIG_DB = path.join(scratch, "stale.sqlite");
  process.env.TMUX_TMPDIR = path.join(scratch, "tmux");
  delete process.env.OPENRIG_URL;
  delete process.env.OPENRIG_PORT;
  process.env.OPENRIG_NO_KERNEL = "1";
});

afterEach(() => {
  for (const close of opened.splice(0)) close();
  knobs.drop = null;
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

/** The production composition over a file database; starting it again over the same file is a daemon restart. */
async function startDaemon(dbPath: string, drop: typeof knobs.drop = null) {
  knobs.drop = drop;
  const cmuxFactory: CmuxTransportFactory = async () => {
    throw Object.assign(new Error("no socket"), { code: "ENOENT" });
  };
  const { db, deps, eventLoopMonitor } = await createDaemon({ cmuxFactory, tmuxExec: async () => "", dbPath });
  let open = true;
  const close = () => {
    if (!open) return;
    open = false;
    eventLoopMonitor.stop();
    db.close();
  };
  opened.push(close);
  return { db, deps, close };
}

function mockTmux(): TmuxAdapter {
  return {
    startServer: vi.fn(async () => {}),
    createSession: vi.fn(async () => ({ ok: true as const })),
    killSession: vi.fn(async () => ({ ok: true as const })),
    sendText: vi.fn(async () => ({ ok: true as const })),
    hasSession: vi.fn(async () => true),
    probeSession: vi.fn(async () => ({ state: "absent" as const })),
    listSessions: vi.fn(async () => []),
    listWindows: vi.fn(async () => []),
    listPanes: vi.fn(async () => [{ id: "%1", index: 0, cwd: "/project", width: 80, height: 24, active: true }]),
    getPanePid: vi.fn(async () => 4242),
    getPaneCommand: vi.fn(async () => "codex"),
    sendKeys: vi.fn(async () => ({ ok: true as const })),
  } as unknown as TmuxAdapter;
}

function mockAdapter(runtime: string): RuntimeAdapter {
  return {
    runtime,
    listInstalled: vi.fn(async () => []),
    project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
    deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
    checkReady: vi.fn(async () => ({ ready: true })),
    launchHarness: vi.fn(async () => ({ ok: true })),
  };
}

const agentYaml = (name: string) =>
  `name: ${name}\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []`;

/** A rig spec with the members `impl` and `qa`, each with its `pool` block only when given. */
function spec(pools: { impl?: unknown; qa?: unknown } = {}, name = "pool-rig"): string {
  const member = (id: "impl" | "qa") => ({
    id, agent_ref: `local:agents/${id}`, profile: "default", runtime: "codex", cwd: ".",
    ...(pools[id] === undefined ? {} : { pool: pools[id] }),
  });
  return stringifyYaml({
    version: "0.2", name,
    pods: [{ id: "dev", label: "Dev", members: [member("impl"), member("qa")], edges: [] }],
    edges: [],
  });
}

/**
 * The instantiator over the daemon's database, with the seat-pool arm the daemon composed for its own instantiator.
 * Its launch and re-apply are the instantiator's real paths; its terminal and harness are fakes.
 */
function launcherOver(db: Database.Database, deps: AppDeps) {
  const seatPoolArm = (deps.podInstantiator as unknown as { deps: { seatPoolArm?: (nodeId: string) => string | null } }).deps.seatPoolArm;
  expect(seatPoolArm, "the daemon's instantiator carries the seat-pool arm").toBeTypeOf("function");
  const rigRepo = new RigRepository(db);
  const sessionRegistry = new SessionRegistry(db);
  const eventBus = new EventBus(db);
  const tmux = mockTmux();
  const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux });
  const startupOrchestrator = new StartupOrchestrator({ db, sessionRegistry, eventBus, tmuxAdapter: tmux, sleep: async () => {},
    listProcesses: async () => [{ pid: 4242, ppid: 1, pgid: 4242, tpgid: 4242, executableName: "codex",
      command: "codex", argv: ["codex"], startedAt: "Sat Jan  1 12:00:00 2000" }] });
  const files: Record<string, string> = {
    [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl"),
    [`${RIG_ROOT}/agents/qa/agent.yaml`]: agentYaml("qa"),
  };
  const fsOps: AgentResolverFsOps = {
    readFile: (p: string) => { if (p in files) return files[p]!; throw new Error(`Not found: ${p}`); },
    exists: (p: string) => p in files,
  };
  const inst = new PodRigInstantiator({
    db, rigRepo, podRepo: new PodRepository(db), sessionRegistry, eventBus, nodeLauncher, startupOrchestrator, fsOps,
    adapters: { "claude-code": mockAdapter("claude-code"), codex: mockAdapter("codex"), terminal: mockAdapter("terminal") },
    tmuxAdapter: tmux,
    seatPoolArm,
  } as unknown as ConstructorParameters<typeof PodRigInstantiator>[0]);
  /** Free the seats so the next launch re-applies the spec instead of refusing a running seat. */
  const clearOccupancy = (rigId: string) => {
    for (const s of sessionRegistry.getSessionsForRig(rigId)) {
      sessionRegistry.markDetached(s.id);
      sessionRegistry.clearBinding(s.nodeId);
    }
  };
  const launch = async (yaml: string) => {
    const outcome = await inst.instantiate(yaml, RIG_ROOT);
    if (!outcome.ok) throw new Error(JSON.stringify(outcome));
    const nodes = rigRepo.getRig(outcome.result.rigId)!.nodes;
    const nodeId = (logicalId: string) => nodes.find((n) => n.logicalId === logicalId)!.id;
    return { rigId: outcome.result.rigId, impl: nodeId("dev.impl"), qa: nodeId("dev.qa"), warnings: outcome.result.warnings ?? [] };
  };
  const reapply = async (rigId: string, yaml: string) => {
    clearOccupancy(rigId);
    const outcome = await inst.launchMaterialized(yaml, RIG_ROOT, rigId);
    if (!outcome.ok) throw new Error(JSON.stringify(outcome));
    return { warnings: outcome.result.warnings ?? [] };
  };
  return { rigRepo, sessionRegistry, clearOccupancy, launch, reapply };
}

type JobRow = { jobId: string; state: string; targetSession: string };
const seatPoolJobs = (db: Database.Database) => db.prepare(
  "SELECT job_id AS jobId, state, target_session AS targetSession FROM watchdog_jobs WHERE policy = 'seat-pool' ORDER BY registered_at, job_id",
).all() as JobRow[];
const nonterminal = (db: Database.Database) => seatPoolJobs(db).filter((row) => row.state !== "terminal");
const contextOf = (db: Database.Database, jobId: string) =>
  (parseYaml(new WatchdogJobsRepository(db).getByIdOrThrow(jobId).specYaml) as { context: Record<string, unknown> }).context;
const poolWarnings = (warnings: string[]) => warnings.filter((w) => /seat[- ]pool/.test(w));
/** The console.warn lines from `from` on that speak of the seat pool. */
const loggedPool = (warn: ReturnType<typeof vi.spyOn>, from = 0) =>
  warn.mock.calls.slice(from).map((args) => args.map(String).join(" ")).filter((line) => /seat[- ]pool/.test(line));

/** A seat-pool job registered by hand, as `rig watchdog register` would, for the given model node. */
function registerByHand(db: Database.Database, targetSession: string, modelNodeId: string | null) {
  return new WatchdogJobsRepository(db).register({
    policy: "seat-pool",
    targetSession,
    intervalSeconds: 60,
    registeredBySession: "operator@pool-rig",
    specYaml: stringifyYaml({
      policy: "seat-pool",
      target: { session: targetSession },
      ...(modelNodeId === null ? {} : { context: { model_node_id: modelNodeId } }),
    }),
  });
}

describe("the seat-pool job's activation (#3395)", () => {
  it("The seat-pool job is armed on launch, re-apply and daemon start only when the comeback and the attempt-bound compensating stop are both in place; with either missing, no seat-pool job is registered, and a launch warning (on launch and re-apply) and the daemon start log name the one that is missing.", async () => {
    for (const drop of [null, "comeback", "compensatingStop"] as const) {
      const missing = drop === "comeback" ? "comeback" : drop === "compensatingStop" ? "compensating stop" : null;
      const dbPath = path.join(scratch, `armed-${drop ?? "both"}.sqlite`);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const first = await startDaemon(dbPath, drop);
      expect(loggedPool(warn), "a daemon with no pool block logs nothing").toEqual([]);
      const launcher = launcherOver(first.db, first.deps);

      // `qa` has a block that can't be used: never a job, and unarmed it is warned like a usable one
      const up = await launcher.launch(spec({ impl: BLOCK, qa: UNUSABLE }));
      const afterLaunch = nonterminal(first.db);
      const again = await launcher.reapply(up.rigId, spec({ impl: { ...BLOCK, max: 5 }, qa: UNUSABLE }));
      const afterReapply = nonterminal(first.db);
      // only daemon start can give the model its job back: the launched job ends before the restart
      for (const row of afterReapply) new WatchdogJobsRepository(first.db).markTerminal(row.jobId, "ended by the test");
      first.close();
      const before = warn.mock.calls.length;
      const second = await startDaemon(dbPath, drop);
      const afterStart = nonterminal(second.db);
      const startLog = loggedPool(warn, before);

      if (missing === null) {
        expect(afterLaunch, "launch").toEqual([{ jobId: afterLaunch[0]?.jobId, state: "active", targetSession: "dev-impl@pool-rig" }]);
        expect(afterReapply, "re-apply").toEqual(afterLaunch);
        expect(afterStart, "daemon start").toEqual([{ jobId: afterStart[0]?.jobId, state: "active", targetSession: "dev-impl@pool-rig" }]);
        expect(afterStart[0]!.jobId).not.toBe(afterLaunch[0]!.jobId);
        expect(contextOf(second.db, afterStart[0]!.jobId)).toMatchObject({ model_node_id: up.impl, pool: { max: 5 } });
        expect(poolWarnings(up.warnings)).toEqual([]);
        expect(poolWarnings(again.warnings)).toEqual([]);
        expect(startLog).toEqual([]);
        for (const daemon of [first, second]) expect(daemon.deps.watchdogPolicyEngine!.resolvePolicy("seat-pool")).toBeDefined();
      } else {
        expect(seatPoolJobs(second.db), `${missing}: no seat-pool job on any path`).toEqual([]);
        expect([afterLaunch, afterReapply, afterStart]).toEqual([[], [], []]);
        const notArmed = [`dev.impl: seat pool not armed: ${missing} missing`, `dev.qa: seat pool not armed: ${missing} missing`];
        expect(poolWarnings(up.warnings), `${missing}: launch`).toEqual(notArmed);
        expect(poolWarnings(again.warnings), `${missing}: re-apply`).toEqual(notArmed);
        expect(startLog, `${missing}: daemon start`).toEqual([`[seat-pool] seat pool not armed: ${missing} missing; no seat-pool job registered`]);
        for (const daemon of [first, second]) expect(daemon.deps.watchdogPolicyEngine!.resolvePolicy("seat-pool")).toBeUndefined();
      }
      second.close();
      warn.mockRestore();
    }
  }, 180_000);

  it("A job the operator stopped stays `stopped` across the real re-apply and daemon start.", async () => {
    const dbPath = path.join(scratch, "operator-stop.sqlite");
    const first = await startDaemon(dbPath);
    const launcher = launcherOver(first.db, first.deps);
    const up = await launcher.launch(spec({ impl: BLOCK }));
    const [job] = nonterminal(first.db);
    expect(first.deps.watchdogJobsRepo!.stop(job!.jobId).state).toBe("stopped");

    const again = await launcher.reapply(up.rigId, spec({ impl: { ...BLOCK, max: 6 } }));
    expect(poolWarnings(again.warnings)).toEqual([]);
    expect(nonterminal(first.db)).toEqual([{ jobId: job!.jobId, state: "stopped", targetSession: "dev-impl@pool-rig" }]);
    expect(contextOf(first.db, job!.jobId)).toMatchObject({ model_node_id: up.impl, pool: { max: 6 } });
    // the re-apply an operator reaches: `rig up <spec>` over the stopped rig archives it and creates new nodes
    launcher.clearOccupancy(up.rigId);
    const reimported = await launcher.launch(spec({ impl: { ...BLOCK, max: 7 } }));
    expect(poolWarnings(reimported.warnings)).toEqual([]);
    expect(nonterminal(first.db)).toEqual([{ jobId: job!.jobId, state: "stopped", targetSession: "dev-impl@pool-rig" }]);
    expect(contextOf(first.db, job!.jobId)).toMatchObject({ model_node_id: reimported.impl, pool: { max: 7 } });
    first.close();

    const second = await startDaemon(dbPath);
    expect(seatPoolJobs(second.db)).toEqual([{ jobId: job!.jobId, state: "stopped", targetSession: "dev-impl@pool-rig" }]);
    const evaluated = await second.deps.watchdogPolicyEngine!.evaluate(second.deps.watchdogJobsRepo!.getByIdOrThrow(job!.jobId));
    expect(evaluated.outcome).toMatchObject({ action: "skip", reason: "job_not_active" });
    expect(second.deps.watchdogJobsRepo!.getByIdOrThrow(job!.jobId).state).toBe("stopped");
  }, 60_000);

  it("At daemon start, a model member with more than one active or stopped seat-pool job, under any of its canonical session names, is left with exactly one active-or-stopped job through the existing stopped-row-wins resolver: a stopped job wins and stays stopped (otherwise the newest active job is kept), and the others end terminal with the warning that names them.", async () => {
    const dbPath = path.join(scratch, "duplicates.sqlite");
    const first = await startDaemon(dbPath);
    const launcher = launcherOver(first.db, first.deps);
    const up = await launcher.launch(spec({ impl: BLOCK, qa: BLOCK }));
    const byTarget = (target: string) => nonterminal(first.db).find((row) => row.targetSession === target)!;
    const implJob = byTarget("dev-impl@pool-rig");
    const qaJob = byTarget("dev-qa@pool-rig");
    // each member's other canonical name: a session recorded under the name it had before (a pod renamed since)
    launcher.sessionRegistry.registerSession(up.impl, "old-impl@pool-rig");
    launcher.sessionRegistry.registerSession(up.qa, "old-qa@pool-rig");
    const stopped = registerByHand(first.db, "old-impl@pool-rig", up.impl);
    new WatchdogJobsRepository(first.db).stop(stopped.jobId);
    const newer = registerByHand(first.db, "old-qa@pool-rig", up.qa);
    first.db.prepare("UPDATE watchdog_jobs SET registered_at = ? WHERE job_id = ?").run("2026-01-01T00:00:00.000Z", qaJob.jobId);
    first.close();

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const second = await startDaemon(dbPath);
    const jobs = new WatchdogJobsRepository(second.db);
    expect(nonterminal(second.db).sort((a, b) => a.targetSession.localeCompare(b.targetSession))).toEqual([
      { jobId: stopped.jobId, state: "stopped", targetSession: "dev-impl@pool-rig" },
      { jobId: newer.jobId, state: "active", targetSession: "dev-qa@pool-rig" },
    ]);
    expect(jobs.getByIdOrThrow(implJob.jobId)).toMatchObject({ state: "terminal", terminalReason: expect.stringContaining(`duplicate of ${stopped.jobId}`) });
    expect(jobs.getByIdOrThrow(qaJob.jobId)).toMatchObject({ state: "terminal", terminalReason: expect.stringContaining(`duplicate of ${newer.jobId}`) });
    const logged = loggedPool(warn);
    expect(logged).toHaveLength(2);
    expect(logged.find((line) => line.includes(`kept ${stopped.jobId} (stopped)`))).toContain(`retired ${implJob.jobId} (active)`);
    // a hand registration does not replace a stopped seat-pool job, so the warning does not send the operator to one
    expect(logged.find((line) => line.includes(`kept ${stopped.jobId} (stopped)`))).toContain("It stays stopped: the daemon never restarts a job an operator stopped.");
    expect(logged.join("\n")).not.toContain("rig watchdog register");
    expect(logged.find((line) => line.includes(`kept ${newer.jobId} (active)`))).toContain(`retired ${qaJob.jobId} (active)`);
  }, 60_000);

  it("The executor and the seat-pool ensure (on launch, re-apply and daemon start) resolve a job to the same model, hand-registered jobs included: a job whose target is another canonical name of the model is the same model's job and never a second, unseen executor; a row that belongs to another live model is never silently adopted; and after a model is deleted and recreated under the same target, its job is ensured again and acts on the new model.", async () => {
    const modelOf = (db: Database.Database, jobId: string) => seatPoolModelOfJob(db, { context: contextOf(db, jobId) });

    // 1. A hand-registered job under the model's other canonical name is the model's job: the re-apply names both
    //    jobs and picks none, daemon start keeps one, and the executor finds the same model for it.
    {
      const dbPath = path.join(scratch, "same-model.sqlite");
      const first = await startDaemon(dbPath);
      const launcher = launcherOver(first.db, first.deps);
      const up = await launcher.launch(spec({ impl: BLOCK }));
      const [own] = nonterminal(first.db);
      launcher.sessionRegistry.registerSession(up.impl, "old-impl@pool-rig");
      const byHand = registerByHand(first.db, "old-impl@pool-rig", up.impl);
      expect(modelOf(first.db, byHand.jobId)).toMatchObject({ found: true, modelNodeId: up.impl });
      const again = await launcher.reapply(up.rigId, spec({ impl: BLOCK }));
      const [warning] = poolWarnings(again.warnings);
      expect(poolWarnings(again.warnings)).toHaveLength(1);
      expect(warning).toContain("dev.impl: seat-pool job not ensured (auto_registration_ambiguous)");
      expect(warning).toContain(own!.jobId);
      expect(warning).toContain(byHand.jobId);
      first.db.prepare("UPDATE watchdog_jobs SET registered_at = ? WHERE job_id = ?").run("2026-01-01T00:00:00.000Z", own!.jobId);
      first.close();

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const second = await startDaemon(dbPath);
      expect(nonterminal(second.db)).toEqual([{ jobId: byHand.jobId, state: "active", targetSession: "dev-impl@pool-rig" }]);
      expect(modelOf(second.db, byHand.jobId)).toMatchObject({ found: true, modelNodeId: up.impl });
      const [resolved] = loggedPool(warn);
      expect(loggedPool(warn)).toHaveLength(1);
      expect(resolved).toContain(`kept ${byHand.jobId} (active) and retired ${own!.jobId} (active)`);
      second.close();
      warn.mockRestore();
    }

    // 2. A job of another live model on the model's canonical session is never adopted: launch, re-apply and daemon
    //    start register nothing for the model, leave that job as it was, and say why.
    {
      const dbPath = path.join(scratch, "other-model.sqlite");
      const first = await startDaemon(dbPath);
      const launcher = launcherOver(first.db, first.deps);
      const other = await launcher.launch(spec({}, "other-rig"));
      const foreign = registerByHand(first.db, "dev-impl@pool-rig", other.impl);
      const conflict = `seat-pool job ${foreign.jobId} on dev-impl@pool-rig belongs to model node_id="${other.impl}"; nothing registered or adopted`;
      const up = await launcher.launch(spec({ impl: BLOCK }));
      expect(poolWarnings(up.warnings)).toEqual([`dev.impl: seat-pool job not ensured: ${conflict}`]);
      const again = await launcher.reapply(up.rigId, spec({ impl: BLOCK }));
      expect(poolWarnings(again.warnings)).toEqual([`dev.impl: seat-pool job not ensured: ${conflict}`]);
      first.close();

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const second = await startDaemon(dbPath);
      expect(loggedPool(warn)).toEqual([`[seat-pool] node_id="${up.impl}": ${conflict}`]);
      expect(seatPoolJobs(second.db)).toEqual([{ jobId: foreign.jobId, state: "active", targetSession: "dev-impl@pool-rig" }]);
      expect(contextOf(second.db, foreign.jobId)).toEqual({ model_node_id: other.impl });
      expect(modelOf(second.db, foreign.jobId)).toMatchObject({ found: true, modelNodeId: other.impl });
      second.close();
      warn.mockRestore();
    }

    // 3. The model deleted and launched again under the same target: its job is ensured again, the same row, and it
    //    now names the new model node, which is the one the executor finds.
    {
      const dbPath = path.join(scratch, "recreated.sqlite");
      const first = await startDaemon(dbPath);
      const launcher = launcherOver(first.db, first.deps);
      const up = await launcher.launch(spec({ impl: BLOCK }));
      const [job] = nonterminal(first.db);
      launcher.clearOccupancy(up.rigId);
      launcher.rigRepo.deleteRig(up.rigId);
      expect(modelOf(first.db, job!.jobId)).toMatchObject({ found: false, cause: "node_gone" });
      const recreated = await launcher.launch(spec({ impl: BLOCK }));
      expect(poolWarnings(recreated.warnings)).toEqual([]);
      expect(recreated.impl).not.toBe(up.impl);
      expect(nonterminal(first.db)).toEqual([{ jobId: job!.jobId, state: "active", targetSession: "dev-impl@pool-rig" }]);
      expect(modelOf(first.db, job!.jobId)).toMatchObject({ found: true, modelNodeId: recreated.impl });
      first.close();

      const second = await startDaemon(dbPath);
      expect(nonterminal(second.db)).toEqual([{ jobId: job!.jobId, state: "active", targetSession: "dev-impl@pool-rig" }]);
      expect(modelOf(second.db, job!.jobId)).toMatchObject({ found: true, modelNodeId: recreated.impl });
      second.close();
    }

    // 4. The stopped rig launched again from its spec (`rig up <spec>`): the import archives the stopped generation,
    //    whose nodes stay, and creates new ones. The archived model is not a live one: its job is the new model's, the
    //    same row, on launch and after a restart, with nothing reported.
    {
      const dbPath = path.join(scratch, "reimported.sqlite");
      const first = await startDaemon(dbPath);
      const launcher = launcherOver(first.db, first.deps);
      const up = await launcher.launch(spec({ impl: BLOCK }));
      const [job] = nonterminal(first.db);
      launcher.clearOccupancy(up.rigId);
      const reimported = await launcher.launch(spec({ impl: BLOCK }));
      expect(reimported.rigId).not.toBe(up.rigId);
      expect(first.db.prepare("SELECT archived_at FROM rigs WHERE id = ?").get(up.rigId)).toEqual({ archived_at: expect.any(String) });
      expect(poolWarnings(reimported.warnings)).toEqual([]);
      expect(nonterminal(first.db)).toEqual([{ jobId: job!.jobId, state: "active", targetSession: "dev-impl@pool-rig" }]);
      expect(modelOf(first.db, job!.jobId)).toMatchObject({ found: true, modelNodeId: reimported.impl });
      first.close();

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const before = warn.mock.calls.length;
      const second = await startDaemon(dbPath);
      expect(loggedPool(warn, before)).toEqual([]);
      expect(nonterminal(second.db)).toEqual([{ jobId: job!.jobId, state: "active", targetSession: "dev-impl@pool-rig" }]);
      expect(modelOf(second.db, job!.jobId)).toMatchObject({ found: true, modelNodeId: reimported.impl });
      second.close();
      warn.mockRestore();
    }

    // 5. A job registered by hand for the model under a name the model never had is still the model's job: the re-apply
    //    that gives the model its block, and daemon start, keep that one job and register no second one.
    {
      const dbPath = path.join(scratch, "own-any-target.sqlite");
      const first = await startDaemon(dbPath);
      const launcher = launcherOver(first.db, first.deps);
      const up = await launcher.launch(spec({}));
      const byHand = registerByHand(first.db, "old-impl@pool-rig", up.impl);
      const again = await launcher.reapply(up.rigId, spec({ impl: BLOCK }));
      expect(poolWarnings(again.warnings)).toEqual([]);
      const ids = (db: Database.Database) => nonterminal(db).map((row) => ({ jobId: row.jobId, state: row.state }));
      expect(ids(first.db)).toEqual([{ jobId: byHand.jobId, state: "active" }]);
      first.close();

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const before = warn.mock.calls.length;
      const second = await startDaemon(dbPath);
      expect(loggedPool(warn, before)).toEqual([]);
      expect(ids(second.db)).toEqual([{ jobId: byHand.jobId, state: "active" }]);
      expect(modelOf(second.db, byHand.jobId)).toMatchObject({ found: true, modelNodeId: up.impl });
      second.close();
      warn.mockRestore();
    }

    // 6. A job of another live model under one of the member's other canonical names (not its own canonical session)
    //    leaves that name out: the member's job is ensured as before, and the other model's job stays its own.
    {
      const dbPath = path.join(scratch, "foreign-other-name.sqlite");
      const first = await startDaemon(dbPath);
      const launcher = launcherOver(first.db, first.deps);
      const other = await launcher.launch(spec({}, "other-rig"));
      const up = await launcher.launch(spec({ impl: BLOCK }));
      const [own] = nonterminal(first.db);
      launcher.sessionRegistry.registerSession(up.impl, "old-impl@pool-rig");
      const foreign = registerByHand(first.db, "old-impl@pool-rig", other.impl);
      const again = await launcher.reapply(up.rigId, spec({ impl: BLOCK }));
      expect(poolWarnings(again.warnings)).toEqual([]);
      expect(nonterminal(first.db).map((r) => r.jobId).sort()).toEqual([own!.jobId, foreign.jobId].sort());
      first.close();

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const before = warn.mock.calls.length;
      const second = await startDaemon(dbPath);
      expect(loggedPool(warn, before)).toEqual([]);
      expect(nonterminal(second.db).map((r) => r.jobId).sort()).toEqual([own!.jobId, foreign.jobId].sort());
      expect(contextOf(second.db, foreign.jobId)).toEqual({ model_node_id: other.impl });
      expect(modelOf(second.db, own!.jobId)).toMatchObject({ found: true, modelNodeId: up.impl });
      second.close();
      warn.mockRestore();
    }

    // 7. A name that holds both a hand-registered job of the member and a job of another live model is a conflict:
    //    re-apply and daemon start register, retire and rewrite nothing, and say why. (a) one of the member's other
    //    names, with the other model's job the newest active one; (b) the other member's canonical name, next to that
    //    member's stopped job.
    {
      const jobsAsTheyWere = (db: Database.Database) => seatPoolJobs(db).map((row) => ({ ...row, context: contextOf(db, row.jobId) }));
      const conflict = (jobId: string, name: string, modelNodeId: string) =>
        `seat-pool job ${jobId} on ${name} belongs to model node_id="${modelNodeId}"; nothing registered or adopted`;

      // (a)
      {
        const dbPath = path.join(scratch, "both-on-an-alias.sqlite");
        const first = await startDaemon(dbPath);
        const launcher = launcherOver(first.db, first.deps);
        const other = await launcher.launch(spec({}, "other-rig"));
        const up = await launcher.launch(spec({ impl: BLOCK }));
        const [own] = nonterminal(first.db);
        launcher.sessionRegistry.registerSession(up.impl, "old-impl@pool-rig");
        const mine = registerByHand(first.db, "old-impl@pool-rig", up.impl);
        const foreign = registerByHand(first.db, "old-impl@pool-rig", other.impl);
        first.db.prepare("UPDATE watchdog_jobs SET registered_at = ? WHERE job_id IN (?, ?)").run("2026-01-01T00:00:00.000Z", own!.jobId, mine.jobId);
        const before = jobsAsTheyWere(first.db);
        const message = conflict(foreign.jobId, "old-impl@pool-rig", other.impl);
        const again = await launcher.reapply(up.rigId, spec({ impl: BLOCK }));
        expect(poolWarnings(again.warnings)).toEqual([`dev.impl: seat-pool job not ensured: ${message}`]);
        expect(jobsAsTheyWere(first.db)).toEqual(before);
        first.close();

        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const from = warn.mock.calls.length;
        const second = await startDaemon(dbPath);
        expect(loggedPool(warn, from)).toEqual([`[seat-pool] node_id="${up.impl}": ${message}`]);
        expect(jobsAsTheyWere(second.db)).toEqual(before);
        second.close();
        warn.mockRestore();
      }

      // (b)
      {
        const dbPath = path.join(scratch, "both-on-a-canonical-name.sqlite");
        const first = await startDaemon(dbPath);
        const launcher = launcherOver(first.db, first.deps);
        const up = await launcher.launch(spec({ impl: BLOCK, qa: BLOCK }));
        const qaJob = nonterminal(first.db).find((row) => row.targetSession === "dev-qa@pool-rig")!;
        new WatchdogJobsRepository(first.db).stop(qaJob.jobId);
        const byHand = registerByHand(first.db, "dev-qa@pool-rig", up.impl);
        const before = jobsAsTheyWere(first.db);
        const expected = [
          `dev.impl: seat-pool job not ensured: ${conflict(qaJob.jobId, "dev-qa@pool-rig", up.qa)}`,
          `dev.qa: seat-pool job not ensured: ${conflict(byHand.jobId, "dev-qa@pool-rig", up.impl)}`,
        ];
        const again = await launcher.reapply(up.rigId, spec({ impl: BLOCK, qa: BLOCK }));
        expect(poolWarnings(again.warnings).sort()).toEqual(expected);
        expect(jobsAsTheyWere(first.db)).toEqual(before);
        first.close();

        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const from = warn.mock.calls.length;
        const second = await startDaemon(dbPath);
        expect(loggedPool(warn, from).sort()).toEqual([
          `[seat-pool] node_id="${up.impl}": ${conflict(qaJob.jobId, "dev-qa@pool-rig", up.qa)}`,
          `[seat-pool] node_id="${up.qa}": ${conflict(byHand.jobId, "dev-qa@pool-rig", up.impl)}`,
        ].sort());
        expect(jobsAsTheyWere(second.db)).toEqual(before);
        second.close();
        warn.mockRestore();
      }
    }

    // 8. The stopped rig launched again from a spec without the block: the archived model's job is held as gone and
    //    adds nothing to the archived rig.
    {
      const dbPath = path.join(scratch, "reimported-without-block.sqlite");
      const first = await startDaemon(dbPath);
      const launcher = launcherOver(first.db, first.deps);
      const up = await launcher.launch(spec({ impl: { max: 2, min: 1, dispatch_after_s: 0 } }));
      const [job] = nonterminal(first.db);
      launcher.clearOccupancy(up.rigId);
      await launcher.launch(spec({}));
      expect(modelOf(first.db, job!.jobId)).toMatchObject({ found: false, cause: "node_gone" });
      first.close();

      const second = await startDaemon(dbPath);
      const evaluated = await second.deps.watchdogPolicyEngine!.evaluate(second.deps.watchdogJobsRepo!.getByIdOrThrow(job!.jobId));
      expect(evaluated.outcome).toMatchObject({ action: "skip", reason: "seat_pool_report", notes: { held: { cause: "model node gone" } } });
      expect((second.db.prepare("SELECT COUNT(*) AS n FROM seat_pool_slots").get() as { n: number }).n).toBe(0);
      second.close();
    }
  }, 360_000);
});
