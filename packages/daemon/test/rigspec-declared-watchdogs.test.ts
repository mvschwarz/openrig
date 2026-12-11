// #4398: a RigSpec `watchdogs:` list. Validation, the codec, export and the bundle path carry the declaration only;
// a target's start registers its job, one per rig name and declaration id.
//
// The lifecycle cases run the real createDaemon over a file database (closing it and starting it again is a daemon
// restart). Apply is the real instantiator over the daemon's database and rig repository (so archive and delete reach the
// daemon's hooks), with the daemon's own declared-watchdog wiring; `rig down` is the real teardown orchestrator with the
// daemon's stop hook; `rig remove` is the real lifecycle service over the daemon's rig repository; `rig up <name>` calls
// the daemon's own seat-start arm, the function restore calls once a seat runs again. The terminal, harness, process
// list and agent files are fakes, so no process starts. The recurring wake runs the real scheduler and periodic-reminder
// policy on a moved clock, with a recording transport.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type Database from "better-sqlite3";
import { createDaemon } from "../src/startup.js";
import { createApp } from "../src/server.js";
import type { AppDeps } from "../src/server.js";
import type { CmuxTransportFactory } from "../src/terminal/cmux-transport.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import { PodRigInstantiator } from "../src/domain/rigspec-instantiator.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { RigLifecycleService } from "../src/domain/rig-lifecycle-service.js";
import { WatchdogJobsRepository, type WatchdogJob } from "../src/domain/watchdog-jobs-repository.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import { WatchdogPolicyEngine, type DeliveryRequest } from "../src/domain/watchdog-policy-engine.js";
import { WatchdogScheduler } from "../src/domain/watchdog-scheduler.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { parseStoredRigWatchdogs, validateRigSpecWatchdogs } from "../src/domain/rigspec-watchdogs.js";
import { validateRigSpecImport } from "../src/domain/spec-validation-service.js";
import { PodBundleAssembler, type PodAssemblerFsOps } from "../src/domain/pod-bundle-assembler.js";
import type { AgentResolverFsOps } from "../src/domain/agent-resolver.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

const RIG_ROOT = "/project/rigs/ops-rig";
const TWO_HOURS = 7200;

let scratch: string;
const savedEnv: Record<string, string | undefined> = {};
const opened: Array<() => void> = [];

beforeAll(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "declared-watchdogs-"));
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
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

async function startDaemon(dbPath: string) {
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

/** Session names whose terminal can't be created: their seat's start fails. */
function mockTmux(failing: Set<string>): TmuxAdapter {
  return {
    startServer: vi.fn(async () => {}),
    createSession: vi.fn(async (name: string) => failing.has(name)
      ? { ok: false as const, code: "create_failed", message: `cannot create ${name}` }
      : { ok: true as const }),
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

type Decl = { id: string; policy?: string; target: string; interval_seconds: number; message: string };
const REVIEW: Decl = { id: "rig-review", policy: "periodic-reminder", target: "ops.optimiser", interval_seconds: TWO_HOURS, message: "Run the rig review." };

function spec(watchdogs: Decl[] | undefined, name = "ops-rig"): string {
  const member = (id: string) => ({ id, agent_ref: `local:agents/${id}`, profile: "default", runtime: "codex", cwd: "." });
  return stringifyYaml({
    version: "0.2", name,
    pods: [{ id: "ops", label: "Ops", members: [member("optimiser"), member("worker")], edges: [] }],
    edges: [],
    ...(watchdogs ? { watchdogs: watchdogs.map((w) => ({ policy: "periodic-reminder", ...w })) } : {}),
  });
}

/** Apply, `rig down` and `rig up <name>` over the daemon's database, with the daemon's own declared-watchdog wiring. */
function rigOver(db: Database.Database, deps: AppDeps) {
  const declaredWatchdogs = (deps.podInstantiator as unknown as { deps: { declaredWatchdogs?: unknown } }).deps.declaredWatchdogs;
  expect(declaredWatchdogs, "the daemon's instantiator carries the declared watchdogs").toBeDefined();
  const stopDeclaredWatchdogs = (deps.teardownOrchestrator as unknown as { deps: { stopDeclaredWatchdogs?: (rigId: string) => void } })
    .deps.stopDeclaredWatchdogs;
  expect(stopDeclaredWatchdogs, "the daemon's teardown stops declared watchdogs").toBeTypeOf("function");
  const { rigRepo, sessionRegistry, eventBus } = deps;
  const failing = new Set<string>();
  const tmux = mockTmux(failing);
  const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux });
  const startupOrchestrator = new StartupOrchestrator({ db, sessionRegistry, eventBus, tmuxAdapter: tmux, sleep: async () => {},
    listProcesses: async () => [{ pid: 4242, ppid: 1, pgid: 4242, tpgid: 4242, executableName: "codex",
      command: "codex", argv: ["codex"], startedAt: "Sat Jan  1 12:00:00 2000" }] });
  const files: Record<string, string> = {
    [`${RIG_ROOT}/agents/optimiser/agent.yaml`]: agentYaml("optimiser"),
    [`${RIG_ROOT}/agents/worker/agent.yaml`]: agentYaml("worker"),
  };
  const fsOps: AgentResolverFsOps = {
    readFile: (p: string) => { if (p in files) return files[p]!; throw new Error(`Not found: ${p}`); },
    exists: (p: string) => p in files,
  };
  const inst = new PodRigInstantiator({
    db, rigRepo, podRepo: new PodRepository(db), sessionRegistry, eventBus, nodeLauncher, startupOrchestrator, fsOps,
    adapters: { codex: mockAdapter("codex"), terminal: mockAdapter("terminal") },
    tmuxAdapter: tmux,
    declaredWatchdogs,
  } as unknown as ConstructorParameters<typeof PodRigInstantiator>[0]);
  const teardown = new RigTeardownOrchestrator({ db, rigRepo, sessionRegistry, eventBus, snapshotCapture: deps.snapshotCapture,
    tmuxAdapter: tmux, stopDeclaredWatchdogs });
  const lifecycle = new RigLifecycleService({ db, rigRepo, sessionRegistry, discoveryRepo: deps.discoveryRepo, eventBus,
    queueRepo: deps.queueRepo!, tmuxAdapter: tmux });

  const up = async (yaml: string) => {
    const outcome = await inst.instantiate(yaml, RIG_ROOT);
    if (!outcome.ok) throw new Error(JSON.stringify(outcome));
    const nodes = rigRepo.getRig(outcome.result.rigId)!.nodes;
    const nodeId = (logicalId: string) => nodes.find((n) => n.logicalId === logicalId)!.id;
    return { rigId: outcome.result.rigId, optimiser: nodeId("ops.optimiser"), warnings: outcome.result.warnings ?? [] };
  };
  const down = async (rigId: string) => {
    const result = await teardown.teardown(rigId);
    expect(result.errors).toEqual([]);
    return result;
  };
  /** `rig up <name>` for one seat: a session runs again, then the daemon's seat-start arm runs, as restore does. */
  const restoreSeat = async (rigId: string, nodeId: string, sessionName: string) => {
    const session = sessionRegistry.registerSession(nodeId, sessionName);
    sessionRegistry.updateStatus(session.id, "running");
    return deps.armSeatContinuity!(rigId, nodeId);
  };
  return { inst, up, down, restoreSeat, failing, rigRepo, lifecycle };
}

const declaredJobs = (db: Database.Database, rigName = "ops-rig"): WatchdogJob[] => new WatchdogJobsRepository(db).listDeclared(rigName);
const live = (jobs: WatchdogJob[]) => jobs.filter((job) => job.state !== "terminal");

/** A periodic reminder someone registered by hand for the same seat, as `rig watchdog register` does. */
function registerByHand(db: Database.Database): WatchdogJob {
  return new WatchdogJobsRepository(db).register({
    policy: "periodic-reminder",
    targetSession: "ops-optimiser@ops-rig",
    intervalSeconds: 600,
    registeredBySession: "operator@ops-rig",
    specYaml: stringifyYaml({ target: { session: "ops-optimiser@ops-rig" }, message: "hand reminder" }),
  });
}

describe("rig spec validate: watchdogs (#4398)", () => {
  it("accepts the two-hour periodic-reminder and reports every declaration it can't apply instead of dropping it", () => {
    expect(validateRigSpecImport(spec([REVIEW]))).toMatchObject({ valid: true, errors: [] });
    const result = validateRigSpecImport(spec([
      { ...REVIEW, id: "a", target: "ops.ghost" },
      { ...REVIEW, id: "a" },
      { ...REVIEW, id: "c", policy: "artifact-pool-ready" },
      { ...REVIEW, id: "d", policy: "nightly-thing" },
      { ...REVIEW, id: "e", message: "" },
      { ...REVIEW, id: "f", interval_seconds: 0 },
      { ...REVIEW, id: "g", active_wake_interval_seconds: 30 } as Decl,
    ]));
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual(expect.arrayContaining([
      expect.stringMatching(/^watchdogs\[0\]\.target: "ops\.ghost" is not a member of this rig/),
      expect.stringMatching(/^watchdogs\[1\]\.id: "a" is declared more than once/),
      expect.stringMatching(/^watchdogs\[2\]\.policy: "artifact-pool-ready" can't be declared in a rig spec yet/),
      expect.stringMatching(/^watchdogs\[3\]\.policy: unknown watchdog policy "nightly-thing"/),
      expect.stringMatching(/^watchdogs\[4\]\.message: periodic-reminder: message is required/),
      expect.stringMatching(/^watchdogs\[5\]\.interval_seconds: interval_seconds must be a positive integer/),
      expect.stringMatching(/^watchdogs\[6\]\.active_wake_interval_seconds: unknown key/),
    ]));
    expect(result.errors).toHaveLength(7);
  });

  it("a spec without the block normalizes and serializes exactly as before", () => {
    const normalized = RigSpecSchema.normalize(parseYaml(spec(undefined)));
    expect("watchdogs" in normalized).toBe(false);
    expect(parseYaml(RigSpecCodec.serialize(normalized))).not.toHaveProperty("watchdogs");
  });

  it("a stored list with an entry that isn't an object reads as an error instead of throwing", () => {
    expect(parseStoredRigWatchdogs("[null]")).toEqual({ error: expect.stringMatching(/^stored watchdogs are not valid: /) });
    expect(parseStoredRigWatchdogs(JSON.stringify([7, "x"]))).toMatchObject({ error: expect.any(String) });
    // an interval that isn't a number is reported, not handed to the cadence check (whose message would String() it)
    expect(validateRigSpecWatchdogs([{ ...REVIEW, interval_seconds: { toString: 0 } }], null))
      .toEqual(["watchdogs[0].interval_seconds: must be a number of seconds"]);
    expect(parseStoredRigWatchdogs(JSON.stringify([{ ...REVIEW, intervalSeconds: { toString: 0 } }])))
      .toEqual({ error: "stored watchdogs are not valid: watchdogs[0].interval_seconds: must be a number of seconds" });
  });

  it("a bundle's rig.yaml carries the declaration", () => {
    const written: Record<string, string> = {};
    const files: Record<string, string> = {
      [`${RIG_ROOT}/rig.yaml`]: spec([REVIEW]),
      [`${RIG_ROOT}/agents/optimiser/agent.yaml`]: agentYaml("optimiser"),
      [`${RIG_ROOT}/agents/worker/agent.yaml`]: agentYaml("worker"),
    };
    const read = (p: string) => { const v = files[p] ?? written[p]; if (v === undefined) throw new Error(`File not found: ${p}`); return v; };
    const fsOps = {
      readFile: read, readFileBuffer: (p: string) => Buffer.from(read(p)), fileMode: () => 0o644, realpath: (p: string) => path.resolve(p),
      exists: (p: string) => p in files || p in written, mkdirp: () => {}, copyDir: () => {}, listFiles: () => [],
      writeFile: (p: string, content: string | Uint8Array) => { written[p] = String(content); },
    } as unknown as PodAssemblerFsOps;
    new PodBundleAssembler({ fsOps }).assemble({ rigRoot: RIG_ROOT, rigSpecPath: `${RIG_ROOT}/rig.yaml`, outputDir: "/out",
      bundleName: "ops", bundleVersion: "1.0.0" });
    expect(parseYaml(written["/out/rig.yaml"]!).watchdogs).toEqual([
      { id: "rig-review", policy: "periodic-reminder", target: "ops.optimiser", interval_seconds: TWO_HOURS, message: "Run the rig review." },
    ]);
  });
});

describe("declared watchdog jobs (#4398)", () => {
  it("one job per rig and id across apply, repeated and concurrent apply, daemon restart, edits, rig down and up, and a hand stop", async () => {
    const dbPath = path.join(scratch, "lifecycle.sqlite");
    const first = await startDaemon(dbPath);
    const rig = rigOver(first.db, first.deps);
    const byHand = registerByHand(first.db);

    // validating and exporting never start a job; the first apply registers once the target started
    expect(declaredJobs(first.db)).toEqual([]);
    const a = await rig.up(spec([REVIEW]));
    const [job] = declaredJobs(first.db);
    expect(declaredJobs(first.db)).toHaveLength(1);
    expect(job).toMatchObject({
      policy: "periodic-reminder", state: "active", targetSession: "ops-optimiser@ops-rig", intervalSeconds: TWO_HOURS,
      registeredBySession: "daemon@kernel", declaredRigName: "ops-rig", declaredRigId: a.rigId, declarationId: "rig-review",
    });
    expect(parseYaml(job!.specYaml)).toMatchObject({ target: { session: "ops-optimiser@ops-rig" }, message: "Run the rig review." });
    expect(a.warnings.filter((w) => /watchdog/.test(w))).toEqual([]);
    // the scheduler has run the job once: its timing is what a re-apply must keep
    new WatchdogJobsRepository(first.db).recordEvaluation(job!.jobId, "2026-01-01T00:00:00.000Z", true);

    // export writes the declaration back, with no job id, timestamp or history
    const exported = parseYaml(RigSpecCodec.serialize(first.deps.rigSpecExporter.exportRig(a.rigId) as never));
    expect(exported.watchdogs).toEqual([
      { id: "rig-review", policy: "periodic-reminder", target: "ops.optimiser", interval_seconds: TWO_HOURS, message: "Run the rig review." },
    ]);
    expect(declaredJobs(first.db)).toHaveLength(1);
    // a stored declaration whose target is no longer a member is left out of the export and named, and stays stored
    const stored = first.deps.rigRepo.getRigWatchdogs(a.rigId);
    if (!("list" in stored)) throw Error(stored.error);
    first.deps.rigRepo.setRigWatchdogs(a.rigId, [...stored.list,
      { id: "gone-check", policy: "periodic-reminder", target: "ops.gone", intervalSeconds: TWO_HOURS, message: "Check." }]);
    expect(parseYaml(RigSpecCodec.serialize(first.deps.rigSpecExporter.exportRig(a.rigId) as never)).watchdogs).toEqual(exported.watchdogs);
    expect(first.deps.rigSpecExporter.watchdogsNotCarried(a.rigId)).toEqual([
      '"gone-check": its target ops.gone is not an exported member; it stays stored',
    ]);
    expect(first.deps.rigRepo.getRigWatchdogs(a.rigId)).toMatchObject({ list: [{ id: "rig-review" }, { id: "gone-check" }] });
    first.deps.rigRepo.setRigWatchdogs(a.rigId, stored.list);

    // a daemon restart neither adds a job nor changes it
    first.close();
    const second = await startDaemon(dbPath);
    expect(declaredJobs(second.db)).toEqual([expect.objectContaining({ jobId: job!.jobId, state: "active", lastEvaluationAt: "2026-01-01T00:00:00.000Z" })]);
    const rig2 = rigOver(second.db, second.deps);

    // rig down stops it; a hand stop of another declared job survives down and up
    await rig2.down(a.rigId);
    expect(declaredJobs(second.db)).toEqual([expect.objectContaining({ jobId: job!.jobId, state: "stopped", terminalReason: "rig down" })]);

    // rig up <name>: the seat runs again, the job resumes with its id and timing
    expect(await rig2.restoreSeat(a.rigId, a.optimiser, "ops-optimiser@ops-rig")).toBeNull();
    expect(declaredJobs(second.db)).toEqual([expect.objectContaining({ jobId: job!.jobId, state: "active", lastEvaluationAt: "2026-01-01T00:00:00.000Z" })]);

    // re-applying the same spec (down, then up from the file): a new rig generation, the same job and timing
    await rig2.down(a.rigId);
    const b = await rig2.up(spec([REVIEW]));
    expect(b.rigId).not.toBe(a.rigId);
    expect(declaredJobs(second.db)).toEqual([expect.objectContaining({
      jobId: job!.jobId, state: "active", declaredRigId: b.rigId, lastEvaluationAt: "2026-01-01T00:00:00.000Z",
    })]);

    // an interval or message change updates the same job; a person's stop is kept through down, edit and up
    new WatchdogJobsRepository(second.db).stop(job!.jobId, "operator_stopped");
    await rig2.down(b.rigId);
    const c = await rig2.up(spec([{ ...REVIEW, interval_seconds: 3600, message: "Review the rigs." }]));
    const edited = declaredJobs(second.db);
    expect(edited).toEqual([expect.objectContaining({
      jobId: job!.jobId, state: "stopped", terminalReason: "operator_stopped", intervalSeconds: 3600, declaredRigId: c.rigId,
      lastEvaluationAt: "2026-01-01T00:00:00.000Z",
    })]);
    expect(parseYaml(edited[0]!.specYaml).message).toBe("Review the rigs.");
    // the person resumes it by hand; the next edit is in place and keeps running
    new WatchdogJobsRepository(second.db).resumeStopped(job!.jobId, "operator_stopped");

    // a target change retires the old job and registers its replacement: never two live jobs
    await rig2.down(c.rigId);
    const d = await rig2.up(spec([{ ...REVIEW, target: "ops.worker" }]));
    const moved = declaredJobs(second.db);
    expect(live(moved)).toEqual([expect.objectContaining({ state: "active", targetSession: "ops-worker@ops-rig", declaredRigId: d.rigId })]);
    expect(moved.find((j) => j.jobId === job!.jobId)).toMatchObject({ state: "terminal", terminalReason: expect.stringMatching(/changed .*replaced/) });

    // concurrent apply of a fresh rig: still one live job for that rig and id
    await rig2.down(d.rigId);
    const both = await Promise.allSettled([rig2.up(spec([REVIEW], "twin-rig")), rig2.up(spec([REVIEW], "twin-rig"))]);
    expect(both.some((r) => r.status === "fulfilled")).toBe(true);
    expect(live(declaredJobs(second.db, "twin-rig"))).toHaveLength(1);

    // the hand-registered job for the same seat was never touched
    expect(new WatchdogJobsRepository(second.db).getByIdOrThrow(byHand.jobId)).toEqual(byHand);
  });

  it("a rig without pods exports no watchdogs and names each one it leaves out", async () => {
    const { deps } = await startDaemon(path.join(scratch, "legacy.sqlite"));
    const legacy = deps.rigRepo.createRig("legacy-rig");
    deps.rigRepo.addNode(legacy.id, "worker", { runtime: "codex" });
    deps.rigRepo.setRigWatchdogs(legacy.id, [
      { id: "rig-review", policy: "periodic-reminder", target: "ops.optimiser", intervalSeconds: TWO_HOURS, message: "Run the rig review." }]);
    expect(deps.rigSpecExporter.exportRig(legacy.id)).not.toHaveProperty("watchdogs");
    expect(deps.rigSpecExporter.watchdogsNotCarried(legacy.id)).toEqual(['"rig-review": a rig without pods can\'t carry watchdogs']);

    // a reason that quotes stored text with line breaks stays inside one YAML comment line
    deps.rigRepo.setRigWatchdogs(legacy.id, [
      { id: "rig-review", policy: "bad\npods: []\n#\u0000", target: "ops.optimiser", intervalSeconds: TWO_HOURS, message: "x" } as never]);
    const yaml = await (await createApp(deps).request(`/api/rigs/${legacy.id}/spec`)).text();
    const header = yaml.slice(0, yaml.search(/^[^#]/m)).trimEnd().split("\n");
    expect(header).toEqual([expect.stringMatching(/^# Not carried: watchdogs: stored watchdogs are not valid: .*bad\\npods: \[\]\\n#\\u0000/)]);
    expect(yaml).not.toContain("\u0000");
    expect(parseYaml(yaml)).not.toHaveProperty("pods");
  });

  it("a person's stop after rig down keeps the job stopped when its target starts again", async () => {
    const { db, deps } = await startDaemon(path.join(scratch, "stop-after-down.sqlite"));
    const rig = rigOver(db, deps);
    const a = await rig.up(spec([REVIEW]));
    const [job] = declaredJobs(db);
    await rig.down(a.rigId);
    expect(new WatchdogJobsRepository(db).stop(job!.jobId)).toMatchObject({ state: "stopped", terminalReason: "operator_stopped" });
    expect(await rig.restoreSeat(a.rigId, a.optimiser, "ops-optimiser@ops-rig")).toBeNull();
    expect(declaredJobs(db)).toEqual([expect.objectContaining({ jobId: job!.jobId, state: "stopped", terminalReason: "operator_stopped" })]);
  });

  it("a replacement that drops a declaration and fails prelaunch leaves the stopped job as it was", async () => {
    const { db, deps } = await startDaemon(path.join(scratch, "replacement-rollback.sqlite"));
    const rig = rigOver(db, deps);
    const a = await rig.up(spec([REVIEW]));
    const [job] = declaredJobs(db);
    db.prepare("UPDATE watchdog_jobs SET last_evaluation_at = ?, last_fire_at = ? WHERE job_id = ?")
      .run("2026-12-01T08:00:00.000Z", "2026-12-01T06:00:00.000Z", job!.jobId);
    await rig.down(a.rigId);
    new WatchdogJobsRepository(db).stop(job!.jobId);
    const before = declaredJobs(db);
    expect(before).toEqual([expect.objectContaining({ jobId: job!.jobId, state: "stopped", terminalReason: "operator_stopped" })]);

    const outcome = await rig.inst.instantiate(spec(undefined), RIG_ROOT, {
      prelaunchHook: async () => ({ ok: false, code: "service_boot_failed", message: "services refused" }),
    });
    expect(outcome).toMatchObject({ ok: false, code: "service_boot_failed" });
    expect(rig.rigRepo.findUnarchivedRigsByName("ops-rig").map((r) => r.id)).toEqual([a.rigId]);
    expect(declaredJobs(db)).toEqual(before);

    expect(await rig.restoreSeat(a.rigId, a.optimiser, "ops-optimiser@ops-rig")).toBeNull();
    expect(declaredJobs(db)).toEqual(before);
  });

  it("two rigs share a declaration id without touching each other's job", async () => {
    const { db, deps } = await startDaemon(path.join(scratch, "two-rigs.sqlite"));
    const rig = rigOver(db, deps);
    const one = await rig.up(spec([REVIEW], "rig-one"));
    const two = await rig.up(spec([REVIEW], "rig-two"));
    const [jobOne] = declaredJobs(db, "rig-one");
    const [jobTwo] = declaredJobs(db, "rig-two");
    expect(jobOne).toMatchObject({ state: "active", targetSession: "ops-optimiser@rig-one", declaredRigId: one.rigId });
    expect(jobTwo).toMatchObject({ state: "active", targetSession: "ops-optimiser@rig-two", declaredRigId: two.rigId });
    await rig.down(one.rigId);
    expect(declaredJobs(db, "rig-one")[0]!.state).toBe("stopped");
    expect(declaredJobs(db, "rig-two")[0]!.state).toBe("active");
  });

  it("a target that fails to start leaves its job unregistered and says so; its next start registers it", async () => {
    const { db, deps } = await startDaemon(path.join(scratch, "failed-start.sqlite"));
    const rig = rigOver(db, deps);
    rig.failing.add("ops-optimiser@ops-rig");
    const first = await rig.up(spec([REVIEW]));
    expect(declaredJobs(db)).toEqual([]);
    expect(first.warnings).toContain(
      'declared watchdog "rig-review" not registered: its target ops.optimiser did not start; it registers when ops.optimiser starts');

    rig.failing.clear();
    expect(await rig.restoreSeat(first.rigId, first.optimiser, "ops-optimiser@ops-rig")).toBeNull();
    expect(declaredJobs(db)).toEqual([expect.objectContaining({ state: "active", declaredRigId: first.rigId })]);
  });

  it("removing the declaration, archiving or deleting the rig leaves no live declared job and keeps the history; a hand job is untouched", async () => {
    const { db, deps } = await startDaemon(path.join(scratch, "retire.sqlite"));
    const rig = rigOver(db, deps);
    const byHand = registerByHand(db);
    const jobs = new WatchdogJobsRepository(db);

    // removed from the spec
    const a = await rig.up(spec([REVIEW]));
    const removedId = declaredJobs(db)[0]!.jobId;
    await rig.down(a.rigId);
    const b = await rig.up(spec(undefined));
    expect(live(declaredJobs(db))).toEqual([]);
    expect(jobs.getByIdOrThrow(removedId)).toMatchObject({ state: "terminal", terminalReason: expect.stringMatching(/removed/) });

    // archived, then brought back by the rig's next start: the same job
    await rig.down(b.rigId);
    const c = await rig.up(spec([REVIEW]));
    const archivedId = live(declaredJobs(db))[0]!.jobId;
    expect(archivedId).not.toBe(removedId);
    await rig.down(c.rigId);
    expect(rig.rigRepo.archiveRig(c.rigId)).toBe(true);
    expect(jobs.getByIdOrThrow(archivedId)).toMatchObject({ state: "terminal", terminalReason: "rig archived" });
    expect(live(declaredJobs(db))).toEqual([]);

    // deleted
    rig.rigRepo.unarchiveRig(c.rigId);
    await rig.restoreSeat(c.rigId, rig.rigRepo.getRig(c.rigId)!.nodes.find((n) => n.logicalId === "ops.optimiser")!.id, "ops-optimiser@ops-rig");
    expect(jobs.getByIdOrThrow(archivedId)).toMatchObject({ state: "active" });
    await rig.down(c.rigId);
    rig.rigRepo.deleteRig(c.rigId);
    expect(jobs.getByIdOrThrow(archivedId)).toMatchObject({ state: "terminal", terminalReason: "rig deleted" });
    expect(live(declaredJobs(db))).toEqual([]);
    expect(declaredJobs(db).map((j) => j.jobId)).toEqual([removedId, archivedId]);
    expect(jobs.getByIdOrThrow(byHand.jobId)).toEqual(byHand);
  });

  it("removing a member retires its rig's jobs for it and adding it back revives them; a refusal, a person's stop and other jobs are untouched", async () => {
    const { db, deps } = await startDaemon(path.join(scratch, "member-remove.sqlite"));
    const rig = rigOver(db, deps);
    const lifecycle = rig.lifecycle;
    const jobs = new WatchdogJobsRepository(db);
    const byHand = registerByHand(db);
    const HELD: Decl = { ...REVIEW, id: "held-review" };
    const WORK: Decl = { ...REVIEW, id: "work-review", target: "ops.worker" };
    await rig.up(spec([REVIEW], "other-rig"));
    const otherJob = declaredJobs(db, "other-rig")[0]!;
    const a = await rig.up(spec([REVIEW, HELD, WORK]));
    const byId = (id: string) => declaredJobs(db).find((job) => job.declarationId === id)!;
    const review = byId("rig-review");
    const held = jobs.stop(byId("held-review").jobId);
    const work = byId("work-review");

    // queue work for the seat refuses the removal, and the refusal retires nothing
    const before = declaredJobs(db);
    const queued = await deps.queueRepo!.create({ sourceSession: "orch@ops-rig", destinationSession: "ops-optimiser@ops-rig", body: "work" });
    expect(await lifecycle.removeNode(a.rigId, "ops.optimiser")).toMatchObject({ ok: false, code: "active_qitems" });
    expect(declaredJobs(db)).toEqual(before);
    db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id = ?").run(queued.qitemId);

    // after rig down: the rig-down stop is retired, the person's stop stays, the other member's job stays stopped
    await rig.down(a.rigId);
    expect(await lifecycle.removeNode(a.rigId, "ops.optimiser")).toMatchObject({ ok: true });
    expect(jobs.getByIdOrThrow(review.jobId)).toMatchObject({ state: "terminal", terminalReason: "member removed" });
    expect(jobs.getByIdOrThrow(held.jobId)).toMatchObject({ state: "stopped", terminalReason: "operator_stopped" });
    expect(jobs.getByIdOrThrow(work.jobId)).toMatchObject({ state: "stopped", terminalReason: "rig down" });

    // adding the member back puts the same jobs back, as an unarchive does
    const added = await rig.inst.addMemberToPod(a.rigId, "ops",
      { id: "optimiser", agent_ref: "local:agents/optimiser", profile: "default", runtime: "codex", cwd: "." }, RIG_ROOT);
    expect(added).toMatchObject({ ok: true });
    expect(jobs.getByIdOrThrow(review.jobId)).toMatchObject({ state: "active", terminalReason: null });
    expect(jobs.getByIdOrThrow(held.jobId)).toMatchObject({ state: "stopped", terminalReason: "operator_stopped" });
    expect(live(declaredJobs(db)).map((job) => job.jobId).sort()).toEqual([review.jobId, held.jobId, work.jobId].sort());

    // an active job is retired too
    const worker = rig.rigRepo.getRig(a.rigId)!.nodes.find((n) => n.logicalId === "ops.worker")!.id;
    expect(await rig.restoreSeat(a.rigId, worker, "ops-worker@ops-rig")).toBeNull();
    expect(jobs.getByIdOrThrow(work.jobId)).toMatchObject({ state: "active" });
    expect(await lifecycle.removeNode(a.rigId, "ops.worker")).toMatchObject({ ok: true });
    expect(jobs.getByIdOrThrow(work.jobId)).toMatchObject({ state: "terminal", terminalReason: "member removed" });

    expect(jobs.getByIdOrThrow(otherJob.jobId)).toEqual(otherJob);
    expect(jobs.getByIdOrThrow(byHand.jobId)).toEqual(byHand);
  });

  it("removing a member keeps the jobs of another member that derives the same session name", async () => {
    const { db, deps } = await startDaemon(path.join(scratch, "member-remove-collision.sqlite"));
    const rig = rigOver(db, deps);
    const jobs = new WatchdogJobsRepository(db);
    const member = (id: string) => ({ id, agent_ref: "local:agents/worker", profile: "default", runtime: "codex", cwd: "." });
    // ops.worker-x and ops-worker.x both derive ops-worker-x@ops-rig, which the schema only warns about
    const a = await rig.up(stringifyYaml({
      version: "0.2", name: "ops-rig",
      pods: [
        { id: "ops", label: "Ops", members: [member("optimiser"), member("worker-x")], edges: [] },
        { id: "ops-worker", label: "Ops worker", members: [member("x")], edges: [] },
      ],
      edges: [],
      watchdogs: [{ ...REVIEW, target: "ops-worker.x" }],
    }));
    // ops-worker.x took the session; ops.worker-x never started
    expect(a.warnings).not.toContainEqual(expect.stringContaining("not registered"));
    const review = declaredJobs(db)[0]!;
    expect(review).toMatchObject({ state: "active", targetSession: "ops-worker-x@ops-rig" });

    expect(await rig.lifecycle.removeNode(a.rigId, "ops.worker-x")).toMatchObject({ ok: true });
    expect(jobs.getByIdOrThrow(review.jobId)).toEqual(review);
  });

  it("an exported spec makes a fresh rig with its own job for its own member, which wakes it on its interval", async () => {
    const { db, deps } = await startDaemon(path.join(scratch, "round-trip.sqlite"));
    const rig = rigOver(db, deps);
    const source = await rig.up(spec([REVIEW], "source-rig"));
    const exported = RigSpecCodec.serialize(deps.rigSpecExporter.exportRig(source.rigId) as never);
    const fresh = await rig.up(exported.replace(/^name: source-rig$/m, "name: fresh-rig"));
    const [sourceJob] = declaredJobs(db, "source-rig");
    const [freshJob] = declaredJobs(db, "fresh-rig");
    expect(freshJob).toMatchObject({ state: "active", targetSession: "ops-optimiser@fresh-rig", declaredRigId: fresh.rigId });
    expect(freshJob!.jobId).not.toBe(sourceJob!.jobId);

    // the real scheduler and periodic-reminder policy, on a moved clock; the transport records what it would deliver
    const jobsRepo = new WatchdogJobsRepository(db);
    for (const other of jobsRepo.listActive()) if (other.jobId !== freshJob!.jobId) jobsRepo.stop(other.jobId, "not under test");
    let nowMs = Date.parse(freshJob!.registeredAt);
    const now = () => new Date(nowMs);
    const delivered: Array<{ session: string; message: string }> = [];
    const engine = new WatchdogPolicyEngine({
      jobsRepo, historyLog: new WatchdogHistoryLog(db), eventBus: deps.eventBus, now,
      deliver: async (req: DeliveryRequest) => {
        delivered.push({ session: req.targetSession, message: req.message });
        return { status: "ok" as const };
      },
    } as never);
    const scheduler = new WatchdogScheduler({ jobsRepo, policyEngine: engine, now });
    await scheduler.runTickNow();
    expect(delivered, "not before its first interval").toEqual([]);
    nowMs += TWO_HOURS * 1000;
    await scheduler.runTickNow();
    nowMs += 60_000;
    await scheduler.runTickNow();
    nowMs += TWO_HOURS * 1000;
    await scheduler.runTickNow();
    expect(delivered).toEqual([
      { session: "ops-optimiser@fresh-rig", message: "Run the rig review." },
      { session: "ops-optimiser@fresh-rig", message: "Run the rig review." },
    ]);
  });
});
