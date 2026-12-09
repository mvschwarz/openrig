// #3871: a Claude member's `claude_remote_control` is stored on the seat, exported, and sent as
// `remoteControlAtStartup` in the launch's one --settings value. Real persistence and launch/restore
// orchestration; only tmux and Claude are simulated.
import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFullTestDb } from "./helpers/test-app.js";
import { mockShellCommand } from "./helpers/shell-command-mock.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { migrate } from "../src/db/migrate.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { operationalLaunchArgs } from "../src/adapters/kernel-authority.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import { PodRigInstantiator } from "../src/domain/rigspec-instantiator.js";
import { LegacyRigSpecCodec, RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { LegacyRigSpecSchema, RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { RigSpecExporter } from "../src/domain/rigspec-exporter.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { ClaudeManagedLaunch } from "../src/domain/claude-managed-launch.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const withMember = (fields: Record<string, unknown>, runtime = "claude-code") => ({
  version: "0.2", name: "rc-rig",
  pods: [{ id: "dev", label: "Dev", members: [{ id: "lead", runtime, cwd: ".", agent_ref: "local:agents/lead", profile: "default", ...fields }], edges: [] }],
  edges: [],
});

/** The JSON of a launch command's --settings value, as the shell passes it to Claude. */
function launchSettings(command: string): Record<string, unknown> {
  const argv = execFileSync("/bin/sh", ["-c", `claude() { for a; do printf '%s\\0' "$a"; done; }; ${command}`], { encoding: "utf8" }).split("\0");
  const at = argv.indexOf("--settings");
  return at < 0 ? {} : JSON.parse(argv[at + 1]!) as Record<string, unknown>;
}

describe("claude_remote_control in the spec (#3871)", () => {
  it.each([true, false])("accepts %s on a Claude member and round-trips it through the codec", (value) => {
    const spec = withMember({ claude_remote_control: value });
    expect(RigSpecSchema.validate(spec).errors).toEqual([]);
    const normalized = RigSpecSchema.normalize(spec);
    expect(normalized.pods[0]!.members[0]!.claudeRemoteControl).toBe(value);
    const yaml = RigSpecCodec.serialize(normalized);
    expect(yaml).toContain(`claude_remote_control: ${value}`);
    expect(RigSpecSchema.normalize(RigSpecCodec.parse(yaml) as Record<string, unknown>).pods[0]!.members[0]!.claudeRemoteControl).toBe(value);
  });

  it("leaves an absent key absent", () => {
    const normalized = RigSpecSchema.normalize(withMember({}));
    expect(normalized.pods[0]!.members[0]!.claudeRemoteControl).toBeUndefined();
    expect(RigSpecCodec.serialize(normalized)).not.toContain("claude_remote_control");
  });

  it.each(["true", 1, null, {}])("refuses %j", (value) => {
    expect(RigSpecSchema.validate(withMember({ claude_remote_control: value })).errors)
      .toEqual(["pods[0].members[0].claude_remote_control: must be true or false"]);
  });

  it("refuses the key on a member that isn't Claude", () => {
    expect(RigSpecSchema.validate(withMember({ claude_remote_control: false }, "codex")).errors)
      .toContain('pods[0].members[0].claude_remote_control: only valid when runtime is "claude-code"');
  });

  it("is accepted and round-tripped on a legacy flat spec", () => {
    const raw = { version: "0.1", name: "legacy-rc", nodes: [{ id: "lead", runtime: "claude-code", cwd: ".", claude_remote_control: false }], edges: [] };
    expect(LegacyRigSpecSchema.validate(raw).errors).toEqual([]);
    const normalized = LegacyRigSpecSchema.normalize(raw);
    expect(normalized.nodes[0]!.claudeRemoteControl).toBe(false);
    expect(LegacyRigSpecCodec.serialize(normalized)).toContain("claude_remote_control: false");
  });
});

describe("the stored choice (#3871)", () => {
  it("migration 217 adds a nullable column, and a database without it refuses to store a choice", () => {
    const db = new Database(":memory:"); cleanups.push(() => db.close());
    migrate(db, ALL_MIGRATIONS.filter((m) => m.name !== "217_node_claude_remote_control.sql"));
    const repo = new RigRepository(db), rig = repo.createRig("pre-217");
    const legacy = repo.addNode(rig.id, "legacy", { runtime: "claude-code" });
    expect(repo.getNodeClaudeRemoteControl(legacy.id)).toBeNull();
    expect(repo.setNodeClaudeRemoteControl(legacy.id, null)).toBe(false);
    expect(() => repo.setNodeClaudeRemoteControl(legacy.id, false)).toThrow(/migration/i);
    expect(() => repo.addNode(rig.id, "unmigrated", { runtime: "claude-code", claudeRemoteControl: true })).toThrow(/migration/i);
    expect(db.prepare("SELECT id FROM nodes WHERE logical_id = 'unmigrated'").get()).toBeUndefined();

    migrate(db, ALL_MIGRATIONS);
    for (const value of [true, false, null]) {
      const node = repo.addNode(rig.id, `seat-${value}`, { runtime: "claude-code", claudeRemoteControl: value });
      expect(repo.getNodeClaudeRemoteControl(node.id)).toBe(value);
      expect(repo.getRig(rig.id)!.nodes.find(n => n.id === node.id)!.claudeRemoteControl).toBe(value ?? undefined);
    }
    expect(() => repo.addNode(rig.id, "codex", { runtime: "codex", claudeRemoteControl: false })).toThrow(/claude-code/);
  });
});

describe("the launch's --settings value (#3871)", () => {
  it.each([[true, true], [false, false], [null, undefined]] as const)("a seat set to %s sends remoteControlAtStartup %s", (value, sent) => {
    const args = operationalLaunchArgs("claude-code", { remoteControl: value });
    const at = args.indexOf("--settings");
    const settings = at < 0 ? {} : JSON.parse(args[at + 1]!) as Record<string, unknown>;
    expect(settings.remoteControlAtStartup).toBe(sent);
    if (value === null) expect(args).toEqual(operationalLaunchArgs("claude-code", {}));
  });

  it("merges into the one --settings value beside the seat's permission rules", () => {
    const args = operationalLaunchArgs("claude-code", { remoteControl: false, claudePermissions: { allow: ["Bash(git status)"], deny: [] } });
    expect(args.filter(arg => arg === "--settings")).toHaveLength(1);
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]!) as { remoteControlAtStartup: boolean; permissions: { allow: string[] } };
    expect(settings.remoteControlAtStartup).toBe(false);
    expect(settings.permissions.allow).toContain("Bash(git status)");
  });
});

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-rc-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home"), configDir = path.join(home, ".claude");
  fs.mkdirSync(configDir, { recursive: true });
  vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ projects: { [root]: { hasTrustDialogAccepted: true } }, hasCompletedOnboarding: true }));
  for (const name of ["lead", "worker", "other"]) {
    fs.mkdirSync(path.join(root, "agents", name), { recursive: true });
    fs.writeFileSync(path.join(root, "agents", name, "agent.yaml"), JSON.stringify({ name, version: "1.0.0",
      resources: { skills: [] }, profiles: { default: { uses: { skills: [] } } } }));
  }
  const fsOps = { readFile: (p: string) => fs.readFileSync(p, "utf8"), writeFile: (p: string, value: string) => fs.writeFileSync(p, value),
    exists: fs.existsSync, mkdirp: (p: string) => { fs.mkdirSync(p, { recursive: true }); }, copyFile: fs.copyFileSync,
    listFiles: (p: string) => fs.readdirSync(p), readdir: (p: string) => fs.readdirSync(p), homedir: home };
  const live = new Set<string>(), panes = new Map<string, number>(), launched = new Map<string, string>();
  const commands: Array<{ session: string; command: string }> = [];
  let nextPid = 100;
  const listProcesses = async (): Promise<NativeProcessRow[]> => [...live].flatMap(session => {
    const pid = panes.get(session)!, command = launched.get(session), startedAt = "Sun Oct 11 12:00:00 2026";
    return [{ pid, ppid: 1, pgid: pid, tpgid: command ? pid + 1 : pid, executableName: "bash", command: "bash", startedAt },
      ...(command ? [{ pid: pid + 1, ppid: pid, pgid: pid + 1, tpgid: pid + 1, executableName: "claude", command, startedAt }] : [])];
  });
  const tmux = mockShellCommand({
    createSession: vi.fn(async (session: string) => { live.add(session); panes.set(session, nextPid += 2); launched.delete(session); return { ok: true }; }),
    killSession: vi.fn(async (session: string) => { live.delete(session); launched.delete(session); return { ok: true }; }),
    hasSession: vi.fn(async (session: string) => live.has(session)), listSessions: vi.fn(async () => []), listWindows: vi.fn(async () => []),
    listPanes: vi.fn(async (session: string) => live.has(session) ? [{ id: `%${panes.get(session)}`, index: 0, active: true, cwd: root, width: 100, height: 30 }] : []),
    getPanePid: vi.fn(async (target: string) => target.startsWith("%") ? Number(target.slice(1)) : panes.get(target) ?? null),
    sendKeys: vi.fn(async () => ({ ok: true })), getPaneCommand: vi.fn(async (session: string) => launched.has(session) ? "claude" : "bash"),
    capturePaneContent: vi.fn(async () => "Claude Code\n>"),
    sendText: vi.fn(async (session: string, command: string) => {
      commands.push({ session, command });
      const native = command.match(/\bclaude (.*(?:--session-id|--resume).*)/s);
      if (native) launched.set(session, `claude ${native[1]!.replaceAll("'", "")}`);
      return { ok: true };
    }),
  } as unknown as TmuxAdapter);
  const db = createFullTestDb(); cleanups.push(() => db.close());
  const rigRepo = new RigRepository(db), podRepo = new PodRepository(db), sessionRegistry = new SessionRegistry(db), eventBus = new EventBus(db);
  // As startup.ts wires it: each launch and restore reads the seat's stored choice.
  const remoteControlLaunch = (nodeId: string) => rigRepo.getNodeClaudeRemoteControl(nodeId);
  const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux });
  const adapter = new ClaudeCodeAdapter({ tmux, fsOps, sessionIdFactory: randomUUID, sleep: async () => {}, listProcesses, remoteControlLaunch });
  const startupOrchestrator = new StartupOrchestrator({ db, sessionRegistry, eventBus, tmuxAdapter: tmux, listProcesses, sleep: async () => {} });
  const inst = new PodRigInstantiator({ db, rigRepo, podRepo, sessionRegistry, eventBus, nodeLauncher, startupOrchestrator,
    fsOps, adapters: { "claude-code": adapter }, tmuxAdapter: tmux, onboardingEnabledResolver: () => false });
  const snapshotRepo = new SnapshotRepository(db), checkpointStore = new CheckpointStore(db);
  const snapshotCapture = new SnapshotCapture({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, checkpointStore });
  const restore = new RestoreOrchestrator({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, snapshotCapture, checkpointStore,
    nodeLauncher, tmuxAdapter: tmux, listProcesses,
    claudeResume: new ClaudeResumeAdapter(tmux, { sleep: async () => {}, listProcesses, remoteControlLaunch }), codexResume: new CodexResumeAdapter(tmux) });
  const exporter = new RigSpecExporter({ rigRepo, sessionRegistry, podRepo });
  const raw = { version: "0.2", name: "rc-rig", pods: [{ id: "dev", label: "Dev", edges: [], members: [
    { id: "lead", agent_ref: "local:agents/lead", profile: "default", runtime: "claude-code", cwd: root, claude_remote_control: true as boolean | undefined },
    { id: "worker", agent_ref: "local:agents/worker", profile: "default", runtime: "claude-code", cwd: root, claude_remote_control: false as boolean | undefined },
    { id: "other", agent_ref: "local:agents/other", profile: "default", runtime: "claude-code", cwd: root },
  ] }], edges: [] };
  const sent = (prefix: string, flag: "--session-id" | "--resume") =>
    launchSettings(commands.find(c => c.session.startsWith(prefix) && c.command.includes(flag))!.command).remoteControlAtStartup;
  return { root, db, rigRepo, sessionRegistry, inst, adapter, fsOps, snapshotCapture, restore, exporter, raw, live, commands, sent };
}

describe("a seat's Remote Control choice through rig up, export and restore (#3871)", () => {
  it("sends each seat's own choice, exports it, and resends it on restore", async () => {
    const f = setup();
    const start = await f.inst.instantiate(JSON.stringify(f.raw), f.root);
    expect(start, JSON.stringify(start)).toMatchObject({ ok: true });
    if (!start.ok) throw Error("fixture did not start");
    const rigId = start.result.rigId;
    const nodes = f.rigRepo.getRig(rigId)!.nodes;
    expect(nodes.find(n => n.logicalId === "dev.lead")!.claudeRemoteControl).toBe(true);
    expect(nodes.find(n => n.logicalId === "dev.worker")!.claudeRemoteControl).toBe(false);
    expect(nodes.find(n => n.logicalId === "dev.other")!.claudeRemoteControl).toBeUndefined();
    expect(f.sent("dev-lead", "--session-id")).toBe(true);
    expect(f.sent("dev-worker", "--session-id")).toBe(false);
    expect(f.sent("dev-other", "--session-id")).toBeUndefined();

    const exported = RigSpecSchema.normalize(RigSpecCodec.parse(RigSpecCodec.serialize(f.exporter.exportRig(rigId))) as Record<string, unknown>);
    const member = (id: string) => exported.pods[0]!.members.find(m => m.id === id)!;
    expect([member("lead").claudeRemoteControl, member("worker").claudeRemoteControl, member("other").claudeRemoteControl]).toEqual([true, false, undefined]);

    const snapshot = f.snapshotCapture.captureSnapshot(rigId, "manual");
    f.live.clear(); f.commands.length = 0;
    const restored = await f.restore.restore(snapshot.id, { adapters: { "claude-code": f.adapter }, fsOps: f.fsOps });
    expect(restored, JSON.stringify(restored)).toMatchObject({ ok: true });
    expect(f.sent("dev-lead", "--resume")).toBe(true);
    expect(f.sent("dev-worker", "--resume")).toBe(false);
    expect(f.sent("dev-other", "--resume")).toBeUndefined();
  });

  it("a later launch from a spec without the key clears the stored choice and sends nothing", async () => {
    const f = setup();
    const start = await f.inst.instantiate(JSON.stringify(f.raw), f.root);
    if (!start.ok) throw Error(JSON.stringify(start));
    delete f.raw.pods[0]!.members[0]!.claude_remote_control;
    f.live.clear(); f.commands.length = 0;
    for (const session of f.sessionRegistry.getSessionsForRig(start.result.rigId)) {
      f.sessionRegistry.markDetached(session.id); f.sessionRegistry.clearBinding(session.nodeId);
    }
    expect(await f.inst.launchMaterialized(JSON.stringify(f.raw), f.root, start.result.rigId)).toMatchObject({ ok: true });
    const nodes = f.rigRepo.getRig(start.result.rigId)!.nodes;
    expect(nodes.find(n => n.logicalId === "dev.lead")!.claudeRemoteControl).toBeUndefined();
    expect(nodes.find(n => n.logicalId === "dev.worker")!.claudeRemoteControl).toBe(false);
    expect(f.sent("dev-lead", "--session-id")).toBeUndefined();
    expect(f.sent("dev-worker", "--session-id")).toBe(false);
  });

  it("a launch refused because the seat is already bound keeps the stored choice", async () => {
    const f = setup();
    const start = await f.inst.instantiate(JSON.stringify(f.raw), f.root);
    if (!start.ok) throw Error(JSON.stringify(start));
    delete f.raw.pods[0]!.members[0]!.claude_remote_control;
    f.raw.pods[0]!.members[1]!.claude_remote_control = true;
    await f.inst.launchMaterialized(JSON.stringify(f.raw), f.root, start.result.rigId);
    const nodes = f.rigRepo.getRig(start.result.rigId)!.nodes;
    expect(nodes.find(n => n.logicalId === "dev.lead")!.claudeRemoteControl).toBe(true);
    expect(nodes.find(n => n.logicalId === "dev.worker")!.claudeRemoteControl).toBe(false);
  });

  it("a fresh launch from the saved recipe uses the stored choice", async () => {
    const f = setup();
    const start = await f.inst.materialize(JSON.stringify(f.raw), f.root);
    if (!start.ok) throw Error(JSON.stringify(start));
    const lead = f.rigRepo.getRig(start.result.rigId)!.nodes.find(n => n.logicalId === "dev.lead")!;
    f.rigRepo.setNodeClaudeRemoteControl(lead.id, false);
    const result = await f.inst.launchPersistedFresh(start.result.rigId, lead.id);
    expect(result, JSON.stringify(result)).toMatchObject({ status: "launched" });
    expect(f.sent("dev-lead", "--session-id")).toBe(false);
    expect(f.rigRepo.getNodeClaudeRemoteControl(lead.id)).toBe(false);
  });
});

/** A fresh launch, a resume and a restore of one seat, each run by /bin/sh against an argv-printing fake Claude. */
function argvFixture(remoteControl: boolean | null) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "claude-rc-argv-")));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "seat"), bin = path.join(root, "bin"), home = path.join(root, "home");
  for (const dir of [cwd, bin, home]) fs.mkdirSync(dir);
  const executable = path.join(bin, "claude");
  fs.writeFileSync(executable, `#!${process.execPath}\nif (process.argv.includes('--help')) console.log('--permission-mode <mode> (choices: "auto", "acceptEdits", "default")'); else console.log(JSON.stringify(process.argv.slice(2)));\n`);
  fs.chmodSync(executable, 0o700);
  const db = new Database(":memory:"); cleanups.push(() => db.close());
  db.exec(`CREATE TABLE nodes(id TEXT, runtime TEXT, cwd TEXT);
    CREATE TABLE bindings(id TEXT, node_id TEXT, tmux_session TEXT, tmux_pane TEXT);
    CREATE TABLE occupant_tenures(node_id TEXT, generation_uuid TEXT, generation_ordinal INTEGER);`);
  db.prepare("INSERT INTO nodes VALUES ('node', 'claude-code', ?)").run(cwd);
  db.exec("INSERT INTO bindings VALUES ('binding', 'node', 'seat', '%1'); INSERT INTO occupant_tenures VALUES ('node', 'generation-1', 1)");
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home };
  const launcher = new ClaudeManagedLaunch(db, env, {});
  let args: string[] = [];
  const send = async (_target: string, command: string, check?: () => void) => {
    check?.();
    args = JSON.parse(execFileSync("/bin/sh", ["-c", command], { cwd, env, encoding: "utf8", timeout: 5000 }));
    return { ok: true as const };
  };
  const tmux = { sendShellCommand: vi.fn(send), sendText: vi.fn(send), sendKeys: vi.fn(async () => ({ ok: true as const })),
    getPaneCommand: async () => "claude", capturePaneContent: async () => "Claude Code\n>", getPanePid: async () => 100,
    hasSession: async () => true } as unknown as TmuxAdapter;
  const listProcesses = async (): Promise<NativeProcessRow[]> => [
    { pid: 100, ppid: 1, pgid: 100, tpgid: 101, executableName: "bash", command: "bash", startedAt: "stable" },
    { pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: "claude", command: `claude ${args.join(" ")}`, startedAt: "stable" },
  ];
  const fsOps = { readFile: (p: string) => fs.readFileSync(p, "utf8"), writeFile: () => {}, exists: (p: string) => fs.existsSync(p),
    mkdirp: () => {}, copyFile: () => {} };
  const remoteControlLaunch = (nodeId: string) => nodeId === "node" ? remoteControl : null;
  const adapter = new ClaudeCodeAdapter({ tmux, fsOps, claudeManagedLaunch: launcher, sessionIdFactory: () => "fresh-id",
    listProcesses, sleep: async () => {}, remoteControlLaunch });
  const resume = new ClaudeResumeAdapter(tmux, { claudeManagedLaunch: launcher, listProcesses, sleep: async () => {}, remoteControlLaunch });
  const binding: NodeBinding = { id: "binding", nodeId: "node", cwd, tmuxSession: "seat", tmuxPane: "%1", tmuxWindow: null,
    cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", permissionMode: "auto" };
  const launch = (mode: string) => mode === "restore"
    ? resume.resume("seat", "claude_id", "history-id", cwd, undefined, undefined, binding.permissionMode, "node")
    : adapter.launchHarness(binding, { name: "seat", ...(mode === "resume" ? { resumeToken: "history-id" } : {}) });
  const settings = () => {
    const at = args.indexOf("--settings");
    return at < 0 ? {} : JSON.parse(args[at + 1]!) as Record<string, unknown>;
  };
  return { launch, args: () => args, settings };
}

describe("the argv Claude receives (#3871)", () => {
  it.skipIf(process.platform === "win32").each(["fresh", "resume", "restore"].flatMap(mode =>
    ([true, false, null] as const).map(value => [mode, value] as const)))("a %s launch of a seat set to %s", async (mode, value) => {
    const f = argvFixture(value);
    const result = await f.launch(mode);
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    expect(f.args().filter(arg => arg === "--settings").length).toBeLessThanOrEqual(1);
    if (value === null) expect(f.settings()).not.toHaveProperty("remoteControlAtStartup");
    else expect(f.settings().remoteControlAtStartup).toBe(value);
  });
});
