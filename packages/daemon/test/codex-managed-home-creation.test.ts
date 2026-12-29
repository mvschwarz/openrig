// Which node-creation paths ask for a new Codex seat's home, and what they record. The choice itself is tested on its own
// (codex-managed-home.test.ts); here a recording fake stands in for it, so each path shows that it asks, with which facts,
// stores what it's given, and tells the person when a seat keeps their own Codex home. Adopting a running session, which
// a materialize-only import leads to, is not a new conversation and doesn't ask.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import { PodRigInstantiator, RigInstantiator } from "../src/domain/rigspec-instantiator.js";
import { RigSpecPreflight } from "../src/domain/rigspec-preflight.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { RigSpec } from "../src/domain/types.js";

const RIG_ROOT = "/fixture/rigs/home-rig";
const MANAGED = "/fixture/openrig/codex-home";
const closers: Array<() => void> = [];
afterEach(() => { for (const close of closers.splice(0)) close(); });

const agentYaml = (name: string) => `name: ${name}\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []`;

function adapter(runtime: string): RuntimeAdapter {
  return { runtime, listInstalled: vi.fn(async () => []), project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
    deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })), checkReady: vi.fn(async () => ({ ready: true })),
    launchHarness: vi.fn(async () => ({ ok: true })) };
}

function tmux(): TmuxAdapter {
  return { createSession: vi.fn(async () => ({ ok: true as const })), killSession: vi.fn(async () => ({ ok: true as const })),
    sendText: vi.fn(async () => ({ ok: true as const })), hasSession: vi.fn(async () => true), listSessions: vi.fn(async () => []),
    listWindows: vi.fn(async () => []), sendKeys: vi.fn(async () => ({ ok: true as const })), getPanePid: vi.fn(async () => 4242),
    listPanes: vi.fn(async () => [{ id: "%1", index: 0, cwd: "/fixture", width: 80, height: 24, active: true }]),
    getPaneCommand: vi.fn(async () => "codex") } as unknown as TmuxAdapter;
}

/** The fake choice: a Codex member that declares nothing gets the managed home, unless it selects a profile, which keeps
 *  the person's home and says so. Every call is kept, so a test can see what each path asked with. */
function recordingChooser() {
  return vi.fn((input: { runtime?: string | null; env?: Record<string, string>; rigEnv?: Record<string, string> | null; codexConfigProfile?: string | null; sessionSource?: unknown }) => {
    if (input.runtime !== "codex" || input.env?.CODEX_HOME || input.rigEnv?.CODEX_HOME) return input.env ? { env: input.env } : {};
    if (input.codexConfigProfile) return { ...(input.env ? { env: input.env } : {}), shared: { home: "/fixture/home/.codex", why: "it selects a Codex profile" } };
    return { env: { ...(input.env ?? {}), CODEX_HOME: MANAGED } };
  });
}

function setup(files: Record<string, string> = {}) {
  const db = createFullTestDb(); closers.push(() => db.close());
  const rigRepo = new RigRepository(db), podRepo = new PodRepository(db), sessionRegistry = new SessionRegistry(db), eventBus = new EventBus(db);
  const t = tmux();
  const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: t });
  const startupOrchestrator = new StartupOrchestrator({ db, sessionRegistry, eventBus, tmuxAdapter: t, sleep: async () => {},
    listProcesses: async () => [{ pid: 4242, ppid: 1, pgid: 4242, tpgid: 4242, executableName: "codex", command: "codex", argv: ["codex"], startedAt: "Sat Jan  1 12:00:00 2000" }] });
  const all: Record<string, string> = { [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl"), ...files };
  const codexSeatHome = recordingChooser();
  const inst = new PodRigInstantiator({ db, rigRepo, podRepo, sessionRegistry, eventBus, nodeLauncher, startupOrchestrator,
    fsOps: { readFile: (p: string) => { if (p in all) return all[p]!; throw new Error(`Not found: ${p}`); }, exists: (p: string) => p in all },
    adapters: { codex: adapter("codex"), "claude-code": adapter("claude-code"), terminal: adapter("terminal") }, tmuxAdapter: t,
    codexSeatHome } as never);
  return { db, rigRepo, inst, codexSeatHome };
}

const member = (id: string, runtime: string, extra: Record<string, unknown> = {}) =>
  ({ id, agentRef: runtime === "terminal" ? "builtin:terminal" : "local:agents/impl", profile: runtime === "terminal" ? "none" : "default", runtime, cwd: ".", ...extra });
const spec = (members: Array<Record<string, unknown>>, extra: Partial<RigSpec> = {}): RigSpec =>
  ({ version: "0.2", name: "home-rig", pods: [{ id: "dev", label: "Dev", members, edges: [] }], edges: [], ...extra }) as RigSpec;
const envOf = (rigRepo: RigRepository, rigId: string, logicalId: string) =>
  rigRepo.getRig(rigId)!.nodes.find((node) => node.logicalId === logicalId)!.env;

describe("a new Codex seat's home at creation", () => {
  it("rig up records the managed home for a Codex member, and nothing for Claude or a terminal", async () => {
    const { rigRepo, inst, codexSeatHome } = setup();
    const result = await inst.instantiate(RigSpecCodec.serialize(spec([member("impl", "codex", { env: { KEEP: "1" } }),
      member("qa", "claude-code"), member("shell", "terminal")])), RIG_ROOT);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(envOf(rigRepo, result.result.rigId, "dev.impl")).toEqual({ KEEP: "1", CODEX_HOME: MANAGED });
    expect(envOf(rigRepo, result.result.rigId, "dev.qa")?.CODEX_HOME).toBeUndefined();
    expect(envOf(rigRepo, result.result.rigId, "dev.shell")?.CODEX_HOME).toBeUndefined();
    expect(codexSeatHome).toHaveBeenCalledWith(expect.objectContaining({ runtime: "codex", env: { KEEP: "1" } }));
  });

  it("rig up passes the rig's env, the profile and the session source, and says which seats keep the person's home", async () => {
    const { rigRepo, inst, codexSeatHome } = setup();
    const result = await inst.instantiate(RigSpecCodec.serialize(spec([member("impl", "codex", { codexConfigProfile: "fast" })],
      { env: { RIG_ONLY: "r" } })), RIG_ROOT);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(codexSeatHome).toHaveBeenCalledWith(expect.objectContaining({ runtime: "codex", rigEnv: { RIG_ONLY: "r" }, codexConfigProfile: "fast" }));
    expect(envOf(rigRepo, result.result.rigId, "dev.impl")?.CODEX_HOME).toBeUndefined();
    expect(result.result.warnings).toEqual(expect.arrayContaining([expect.stringContaining("Codex seat dev.impl uses the Codex home /fixture/home/.codex")]));
  });

  it("an explicit CODEX_HOME in the rig's env is kept as the seat's home", async () => {
    const { rigRepo, inst } = setup();
    const result = await inst.instantiate(RigSpecCodec.serialize(spec([member("impl", "codex")], { env: { CODEX_HOME: "/chosen/codex" } })), RIG_ROOT);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(envOf(rigRepo, result.result.rigId, "dev.impl")?.CODEX_HOME).toBeUndefined();
    expect(rigRepo.getEffectiveSeatEnv(rigRepo.getRig(result.result.rigId)!.nodes[0]!.id).CODEX_HOME).toBe("/chosen/codex");
  });

  it("adding a member to a running team records it too", async () => {
    const files = { [`${RIG_ROOT}/agents/worker/agent.yaml`]: agentYaml("worker") };
    const { rigRepo, inst } = setup(files);
    const created = await inst.instantiate(RigSpecCodec.serialize(spec([member("impl", "codex", { env: { CODEX_HOME: "/chosen/codex" } })])), RIG_ROOT);
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok) return;
    const added = await inst.addMemberToPod(created.result.rigId, "dev", { id: "worker", agent_ref: "local:agents/worker", profile: "default", runtime: "codex", cwd: "." }, RIG_ROOT);
    expect(added.ok, JSON.stringify(added)).toBe(true);
    expect(envOf(rigRepo, created.result.rigId, "dev.worker")).toEqual({ CODEX_HOME: MANAGED });
  });

  it("a materialize-only import, which rig adopt binds to sessions already running, records nothing", async () => {
    const { rigRepo, inst, codexSeatHome } = setup();
    const materialized = await inst.materialize(RigSpecCodec.serialize(spec([member("impl", "codex")])), RIG_ROOT);
    expect(materialized.ok, JSON.stringify(materialized)).toBe(true);
    if (!materialized.ok) return;
    expect(envOf(rigRepo, materialized.result.rigId, "dev.impl")?.CODEX_HOME).toBeUndefined();
    expect(codexSeatHome).not.toHaveBeenCalled();
  });

  it("the first start of a never-occupied materialized Codex seat records it before that seat's launch", async () => {
    const { rigRepo, inst, codexSeatHome } = setup();
    const materialized = await inst.materialize(RigSpecCodec.serialize(spec([member("impl", "codex")])), RIG_ROOT);
    expect(materialized.ok, JSON.stringify(materialized)).toBe(true);
    if (!materialized.ok) return;
    const t = (inst as unknown as { deps: { tmuxAdapter: Record<string, unknown> } }).deps.tmuxAdapter;
    t.startServer = vi.fn(async () => ({ ok: true }));
    t.probeSession = vi.fn(async () => ({ state: "absent" }));
    const node = rigRepo.getRig(materialized.result.rigId)!.nodes[0]!;
    const started = await inst.launchFirstMaterializedNode(materialized.result.rigId, node.id);
    expect(started, JSON.stringify(started)).toMatchObject({ ok: true });
    expect(envOf(rigRepo, materialized.result.rigId, "dev.impl")).toEqual({ CODEX_HOME: MANAGED });
    expect(codexSeatHome).toHaveBeenCalledTimes(1);
  });

  it("a materialize whose seats OpenRig starts itself (the kernel's first setup) records it", async () => {
    const { rigRepo, inst } = setup();
    const materialized = await inst.materialize(RigSpecCodec.serialize(spec([member("impl", "codex")])), RIG_ROOT, { freshSeats: true } as never);
    expect(materialized.ok, JSON.stringify(materialized)).toBe(true);
    if (!materialized.ok) return;
    expect(envOf(rigRepo, materialized.result.rigId, "dev.impl")).toEqual({ CODEX_HOME: MANAGED });
  });

  it("the legacy flat-spec instantiate records it for its Codex nodes", async () => {
    const db = createFullTestDb(); closers.push(() => db.close());
    const rigRepo = new RigRepository(db), sessionRegistry = new SessionRegistry(db), eventBus = new EventBus(db);
    const t = { ...tmux(), hasSession: vi.fn(async () => false) } as unknown as TmuxAdapter;
    const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: t });
    const preflight = new RigSpecPreflight({ rigRepo, tmuxAdapter: t, exec: async () => "", cmuxExec: async () => "" });
    const legacy = new RigInstantiator({ db, rigRepo, sessionRegistry, eventBus, nodeLauncher, preflight, codexSeatHome: recordingChooser() } as never);
    const outcome = await legacy.instantiate({ schemaVersion: 1, name: "flat", version: "1.0.0", edges: [],
      nodes: [{ id: "worker", runtime: "codex", role: "worker", cwd: "/" }, { id: "lead", runtime: "claude-code", role: "orchestrator", cwd: "/" }] } as never);
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    if (!outcome.ok) return;
    const nodes = rigRepo.getRig(outcome.result.rigId)!.nodes;
    expect(nodes.find((n) => n.logicalId === "worker")!.env).toEqual({ CODEX_HOME: MANAGED });
    expect(nodes.find((n) => n.logicalId === "lead")!.env?.CODEX_HOME).toBeUndefined();
  });
});
