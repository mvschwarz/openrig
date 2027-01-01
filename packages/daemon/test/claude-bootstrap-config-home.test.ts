// Maintainer-owned file/launch fixtures only: no native Claude, daemon, tmux,
// provider or real user configuration. The fake reads the selected state; this
// proves OpenRig's routing, not Claude ingestion or successful login.
import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";
import { ClaudeManagedLaunch } from "../src/domain/claude-managed-launch.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import type { SessionRegistry } from "../src/domain/session-registry.js";
import type { EventBus } from "../src/domain/event-bus.js";
import { ClaudeCodeAdapter, type ClaudeAdapterFsOps } from "../src/adapters/claude-code-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { seatIdentityVerdictsSchema } from "../src/db/migrations/046_seat_identity_verdicts.js";
import { seatIdentityPanePidSchema } from "../src/db/migrations/119_seat_identity_pane_pid.js";
import { seatIdentityProcessEvidenceSchema } from "../src/db/migrations/135_seat_identity_process_evidence.js";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const selections = ["unset", "default-looking", "alternate", "relative", "empty"] as const;
type Selection = typeof selections[number];
const sentinel = { syntheticAccount: { value: "fixture-only-preserve-me" }, theme: "chosen", arbitrary: [1, 2],
  projects: { elsewhere: { untouched: true } } };

function fixture(selection: Selection, separateHomes: boolean, populated: boolean) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "claude-bootstrap-")));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "seat's project");
  const home = path.join(root, "managed-home");
  const daemonHome = separateHomes ? path.join(root, "daemon-home") : home;
  const bin = path.join(root, "bin");
  for (const dir of [cwd, home, daemonHome, bin]) fs.mkdirSync(dir, { recursive: true });
  const env: Record<string, string> = { PATH: bin, HOME: home };
  if (selection !== "unset") env.CLAUDE_CONFIG_DIR = selection === "default-looking" ? path.join(home, ".claude")
    : selection === "alternate" ? path.join(root, "selected-config") : selection === "empty" ? "" : "./relative-config";
  const configDir = path.resolve(cwd, env.CLAUDE_CONFIG_DIR ?? path.join(home, ".claude"));
  const statePath = env.CLAUDE_CONFIG_DIR === undefined ? path.join(home, ".claude.json") : path.join(configDir, ".claude.json");
  const untouched = new Map<string, string>();
  for (const file of new Set([path.join(daemonHome, ".claude.json"), path.join(home, ".claude.json"), path.join(home, ".claude", ".claude.json")])) {
    if (file === statePath) continue;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const text = JSON.stringify({ ...sentinel, location: file });
    fs.writeFileSync(file, text); untouched.set(file, text);
  }
  if (populated) { fs.mkdirSync(path.dirname(statePath), { recursive: true }); fs.writeFileSync(statePath, JSON.stringify(sentinel)); }
  const executable = path.join(bin, "claude");
  fs.writeFileSync(executable, `#!${process.execPath}\nconst fs = require('node:fs'), path = require('node:path');
if (process.argv.includes('--help')) { console.log('--permission-mode <mode> (choices: "acceptEdits", "default")'); process.exit(0); }
const dir = process.env.CLAUDE_CONFIG_DIR;
const statePath = dir === undefined ? path.join(process.env.HOME, '.claude.json') : path.join(dir, '.claude.json');
if (process.argv.includes('--fork-session')) {
  const sessions = path.join(dir ?? path.join(process.env.HOME, '.claude'), 'sessions'); fs.mkdirSync(sessions, {recursive:true});
  fs.writeFileSync(path.join(sessions, 'fixture.json'), JSON.stringify({name:'seat',sessionId:'fixture-fork'}));
}
console.log(JSON.stringify({env:{HOME:process.env.HOME,CLAUDE_CONFIG_DIR:dir}, statePath,
  state:fs.existsSync(statePath)?JSON.parse(fs.readFileSync(statePath,'utf8')):null,args:process.argv.slice(2)}));\n`);
  fs.chmodSync(executable, 0o700);
  const db = new Database(":memory:"); cleanup.push(() => db.close());
  db.exec(`CREATE TABLE nodes(id TEXT, runtime TEXT, cwd TEXT);
    CREATE TABLE bindings(id TEXT, node_id TEXT, tmux_session TEXT, tmux_pane TEXT);
    CREATE TABLE occupant_tenures(node_id TEXT, generation_uuid TEXT, generation_ordinal INTEGER);`);
  db.prepare("INSERT INTO nodes VALUES ('node','claude-code',?)").run(cwd);
  db.exec("INSERT INTO bindings VALUES ('binding','node','seat','%1'); INSERT INTO occupant_tenures VALUES ('node','generation',1)");
  const managed = new ClaudeManagedLaunch(db, env, {});
  const reads: string[] = [], writes: string[] = [], launches: any[] = [];
  const fsOps: ClaudeAdapterFsOps = {
    homedir: daemonHome, exists: fs.existsSync, mkdirp: p => { fs.mkdirSync(p, { recursive: true }); },
    readFile: p => { reads.push(p); return fs.readFileSync(p, "utf8"); },
    writeFile: (p, text) => { writes.push(p); fs.writeFileSync(p, text); },
    copyFile: fs.copyFileSync, readdir: p => fs.readdirSync(p),
  };
  const tmux = { sendShellCommand: async (_target: string, command: string, check?: () => void) => {
    check?.(); launches.push(JSON.parse(execFileSync("/bin/sh", ["-c", command], { encoding: "utf8", env: { HOME: daemonHome, PATH: `${bin}:/usr/bin:/bin` } })));
    return { ok: true as const };
  }, getPaneCommand: async () => "claude", capturePaneContent: async () => "Claude Code\n>" } as unknown as TmuxAdapter;
  const adapter = new ClaudeCodeAdapter({ tmux, fsOps, claudeManagedLaunch: managed, sessionIdFactory: () => "fixture-fresh", sleep: async () => {} });
  const binding = { id: "binding", nodeId: "node", cwd, tmuxSession: "seat", tmuxPane: "%1", permissionMode: "acceptEdits" } as NodeBinding;
  return { root, cwd, env, statePath, untouched, reads, writes, launches, adapter, binding, fsOps, tmux, db, managed };
}

describe.skipIf(process.platform === "win32")("Claude managed bootstrap selects the launch config home", () => {
  it.each(["managed", "classic"])("%s API successor bootstraps and checks its selected home, leaving predecessor credentials alone", async route => {
    const f = fixture("unset", false, true);
    const old = path.join(f.root, "old-home"), selected = path.join(f.root, "new-home");
    fs.mkdirSync(old); fs.mkdirSync(selected);
    fs.writeFileSync(path.join(old, "settings.json"), JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "synthetic-old-conflict" } }));
    fs.writeFileSync(path.join(selected, "settings.json"), JSON.stringify({ apiKeyHelper: "synthetic-unused-helper" }));
    const tokenFile = path.join(f.root, "new-api"); fs.writeFileSync(tokenFile, "synthetic-selected-api", { mode: 0o600 });
    f.db.exec("ALTER TABLE nodes ADD COLUMN account_home TEXT; ALTER TABLE nodes ADD COLUMN claude_token_ref TEXT");
    f.db.prepare("UPDATE nodes SET account_home = ?, claude_token_ref = ? WHERE id = 'node'").run(old,
      JSON.stringify({ label: "old-api", tokenFile: path.join(old, "missing-key"), kind: "api-key" }));
    const cli = path.join(f.root, "rig"); fs.writeFileSync(cli, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const executable = path.join(f.root, "bin", "claude");
    fs.writeFileSync(executable, fs.readFileSync(executable, "utf8").replace("JSON.stringify({env:", "JSON.stringify({api:process.env.ANTHROPIC_API_KEY==='synthetic-selected-api',env:"));
    f.tmux.getPaneCommand = async () => "sh";
    const identity: Record<string, string> = { OPENRIG_NODE_ID: "node", OPENRIG_SESSION_NAME: "seat" };
    f.tmux.getSessionEnv = async (_session, key) => identity[key];
    const launch = new SeatLaunchEnvironment(f.tmux, { ...f.env, OPENRIG_HOME: path.join(f.root, "instance") }, f.cwd, cli, undefined, () => old);
    const adapter = new ClaudeCodeAdapter({ tmux: f.tmux, fsOps: f.fsOps, claudeManagedLaunch: f.managed, seatLaunchEnvironment: launch, sleep: async () => {} });
    const binding = { ...f.binding, ...(route === "classic" ? { permissionMode: undefined } : {}), accountHome: selected,
      accountToken: { label: "new-api", tokenFile, kind: "api-key" as const } };
    await adapter.deliverStartup([], binding);
    expect(await adapter.launchHarness(binding, { name: "seat" })).toMatchObject({ ok: true });
    expect(f.launches[0]).toMatchObject({ api: true, statePath: path.join(selected, ".claude.json"), state: { hasCompletedOnboarding: true } });
    expect(f.writes).toEqual([path.join(selected, ".claude.json")]);
    expect(JSON.parse((f.db.prepare("SELECT claude_token_ref AS ref FROM nodes WHERE id = 'node'").get() as { ref: string }).ref).label).toBe("old-api");
  });
  for (const route of ["managed", "classic"]) for (const selection of ["persisted", "staged", "cleared"] as const) {
    it(`${route}: ${selection} account home bootstraps only the state its child reads`, async () => {
      const f = fixture("unset", false, true);
      const stored = path.join(f.root, "stored-account");
      const staged = path.join(f.root, "staged-account");
      fs.mkdirSync(stored); fs.mkdirSync(staged);
      f.db.exec("ALTER TABLE nodes ADD COLUMN account_home TEXT");
      f.db.prepare("UPDATE nodes SET account_home = ? WHERE id = 'node'").run(stored);
      const cli = path.join(f.root, "rig");
      fs.writeFileSync(cli, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      f.tmux.getPaneCommand = async () => "sh";
      const identity: Record<string, string> = { OPENRIG_NODE_ID: "node", OPENRIG_SESSION_NAME: "seat" };
      f.tmux.getSessionEnv = async (_session, key) => identity[key];
      const launch = new SeatLaunchEnvironment(f.tmux, { ...f.env, OPENRIG_HOME: path.join(f.root, "instance") }, f.cwd, cli, undefined,
        (_node, _runtime, ignoreAccountHome) => ignoreAccountHome ? undefined : stored);
      const adapter = new ClaudeCodeAdapter({ tmux: f.tmux, fsOps: f.fsOps, claudeManagedLaunch: f.managed,
        seatLaunchEnvironment: launch, sleep: async () => {} });
      const binding = { ...f.binding, ...(route === "classic" ? { permissionMode: undefined } : {}),
        ...(selection === "staged" ? { accountHome: staged } : selection === "cleared" ? { accountHome: null } : {}) };
      const selectedState = selection === "cleared" ? f.statePath : path.join(selection === "staged" ? staged : stored, ".claude.json");
      const defaultBefore = fs.readFileSync(f.statePath, "utf8");
      expect(await adapter.deliverStartup([], binding)).toEqual({ delivered: 0, failed: [] });
      expect(await adapter.launchHarness(binding, { name: "seat" })).toMatchObject({ ok: true });
      expect(f.launches[0].statePath).toBe(selectedState);
      expect(f.launches[0].state).toMatchObject({ hasCompletedOnboarding: true, projects: { [f.cwd]: { hasTrustDialogAccepted: true } } });
      expect(new Set(f.writes)).toEqual(new Set([selectedState]));
      if (selection !== "cleared") expect(fs.readFileSync(f.statePath, "utf8")).toBe(defaultBefore);
    });
  }
  it.each(["fresh", "resume"])("classic %s child reading its inherited default home gets bootstrap there", async mode => {
    const f = fixture("alternate", false, true);
    const alternateBefore = fs.readFileSync(f.statePath, "utf8");
    let pending = "";
    f.tmux.sendText = async (_target, text) => { pending = text; return { ok: true }; };
    f.tmux.sendKeys = async () => {
      f.launches.push(JSON.parse(execFileSync("/bin/sh", ["-c", pending], {
        encoding: "utf8", cwd: f.cwd, env: { HOME: f.env.HOME, PATH: f.env.PATH + ":/usr/bin:/bin" },
      })));
      return { ok: true };
    };
    const binding = { ...f.binding, permissionMode: undefined };
    await f.adapter.deliverStartup([], binding);
    expect(await f.adapter.launchHarness(binding, { name: "seat", ...(mode === "resume" ? { resumeToken: "fixture-original" } : {}) })).toMatchObject({ ok: true });
    const observed = f.launches[0];
    expect(observed.env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
    expect(observed.statePath).toBe(path.join(f.env.HOME, ".claude.json"));
    expect(observed.state).toMatchObject({ ...sentinel, hasCompletedOnboarding: true, projects: { ...sentinel.projects, [f.cwd]: { hasTrustDialogAccepted: true } } });
    // Deliberately replaces #565's "writes exactly one file / selected home untouched": the bootstrap
    // cannot see the classic child's environment, so the daemon's selected home is provisioned too,
    // with the same two flags and every other field preserved.
    expect(new Set(f.writes)).toEqual(new Set([observed.statePath, f.statePath]));
    expect(JSON.parse(fs.readFileSync(f.statePath, "utf8"))).toEqual({ ...JSON.parse(alternateBefore), hasCompletedOnboarding: true,
      projects: { ...JSON.parse(alternateBefore).projects, [f.cwd]: { hasTrustDialogAccepted: true } } });
  });
  it.each(["{broken", "[]", "null", '{"projects":[]}', "invalid project"])("classic bootstrap preserves unmergeable state (%s)", async value => {
    const f = fixture("alternate", false, true);
    const file = path.join(f.env.HOME, ".claude.json");
    const before = value === "invalid project" ? JSON.stringify({ projects: { [f.cwd]: [] } }) : value;
    fs.writeFileSync(file, before);
    await f.adapter.deliverStartup([], { ...f.binding, permissionMode: undefined });
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(f.writes).toEqual([f.statePath]);
  });
  it.each(["relative", "unset"] as const)("startup with missing binding cwd bootstraps the stored node's %s selection", async selection => {
    const f = fixture(selection, true, true);
    f.db.exec(`CREATE TABLE node_permission_selections(node_id TEXT, runtime TEXT, mode TEXT, actor TEXT, reason TEXT);
      CREATE TABLE node_startup_context(node_id TEXT PRIMARY KEY, projection_entries_json TEXT, resolved_files_json TEXT, startup_actions_json TEXT, runtime TEXT);
      CREATE TABLE sessions(id TEXT, node_id TEXT, session_name TEXT);
      CREATE TABLE bootstrap_runs(rig_id TEXT, source_kind TEXT, source_ref TEXT, created_at TEXT);
      INSERT INTO sessions VALUES ('session', 'node', 'seat');`);
    for (const schema of [seatIdentityVerdictsSchema, seatIdentityPanePidSchema, seatIdentityProcessEvidenceSchema]) f.db.exec(schema.sql);
    const statuses: string[] = [];
    // Persistence/readiness boundaries are synthetic; orchestration, projection,
    // bootstrap, prepare and the emitted child command are the production path.
    const registry = { db: f.db, currentOccupantTenure: () => null,
      updateStartupStatus: (_id: string, state: string) => statuses.push(state),
      getSessionsForRig: () => [{ id: "session", nodeId: "node", status: "running" }],
      getBindingForNode: () => f.binding, updateBinding: () => f.binding,
      updateResumeToken: () => {}, setContinuity: () => {}, setRecap: () => {} } as unknown as SessionRegistry;
    const eventBus = { db: f.db, emit: () => {} } as unknown as EventBus;
    f.adapter.checkReady = async () => ({ ready: true });
    f.tmux.listPanes = async () => [{ id: "%1", index: 0, cwd: f.cwd, width: 80, height: 24, active: true }];
    f.tmux.getPanePid = async () => 4242;
    const orchestrator = new StartupOrchestrator({ db: f.db, sessionRegistry: registry, eventBus, tmuxAdapter: f.tmux });
    const binding = { ...f.binding };
    delete (binding as Partial<NodeBinding>).cwd;
    const result = await orchestrator.startNode({ rigId: "rig", nodeId: "node", sessionId: "session",
      binding, adapter: f.adapter,
      plan: { runtime: "claude-code", cwd: f.cwd, entries: [], startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] },
      resolvedStartupFiles: [], startupActions: [], isRestore: false });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    expect(statuses).toEqual(["pending", "ready"]);
    expect(f.launches[0].statePath).toBe(f.statePath);
    expect(f.launches[0].state).toMatchObject({ ...sentinel, hasCompletedOnboarding: true,
      projects: { ...sentinel.projects, [f.cwd]: { hasTrustDialogAccepted: true } } });
    expect(new Set(f.writes)).toEqual(new Set([f.statePath]));
    for (const [file, before] of f.untouched) expect(fs.readFileSync(file, "utf8")).toBe(before);
  });
  it("classic bootstrap without cwd preserves known-home onboarding", () => {
    const f = fixture("alternate", false, true);
    f.adapter.ensureManagedBootstrap({ ...f.binding, cwd: undefined, permissionMode: undefined });
    expect(JSON.parse(fs.readFileSync(path.join(f.env.HOME, ".claude.json"), "utf8")))
      .toMatchObject({ ...sentinel, hasCompletedOnboarding: true });
  });
  it.each(["projects", "project entry"])("preserves an unmergeable %s field", async field => {
    const f = fixture("alternate", true, true);
    const state = { ...sentinel, projects: field === "projects" ? [] : { [f.cwd]: [] } };
    const before = JSON.stringify(state);
    fs.writeFileSync(f.statePath, before);
    expect(await f.adapter.deliverStartup([], f.binding)).toEqual({ delivered: 0, failed: [] });
    expect(fs.readFileSync(f.statePath, "utf8")).toBe(before);
    expect(f.writes).toEqual([]);
  });
  it.each(["{broken", "[]", "null"])("preserves unmergeable selected state (%s), without falling back", async text => {
    const f = fixture("alternate", true, true);
    fs.writeFileSync(f.statePath, text);
    expect(await f.adapter.deliverStartup([], f.binding)).toEqual({ delivered: 0, failed: [] });
    expect(fs.readFileSync(f.statePath, "utf8")).toBe(text);
    expect(f.writes).toEqual([]);
    for (const [file, before] of f.untouched) expect(fs.readFileSync(file, "utf8")).toBe(before);
  });
  it.each(["managed", "classic"])("%s: a seat's own CLAUDE_CONFIG_DIR gets the bootstrap and the launch, not the daemon's selection", async route => {
    const f = fixture("alternate", true, false);
    const seatDir = path.join(f.root, "seat's config");
    // The seat's stored env (migration 111's columns), declaring its own home over the daemon's selection.
    f.db.exec("CREATE TABLE rigs(id TEXT, env_json TEXT); ALTER TABLE nodes ADD COLUMN rig_id TEXT; ALTER TABLE nodes ADD COLUMN env_json TEXT;");
    f.db.prepare("INSERT INTO rigs VALUES ('rig', NULL)").run();
    f.db.prepare("UPDATE nodes SET rig_id = 'rig', env_json = ? WHERE id = 'node'").run(JSON.stringify({ CLAUDE_CONFIG_DIR: seatDir }));
    const seatState = path.join(seatDir, ".claude.json");
    const binding = route === "managed" ? f.binding : { ...f.binding, permissionMode: undefined };
    expect(await f.adapter.deliverStartup([], binding)).toEqual({ delivered: 0, failed: [] });
    expect(f.writes).toContain(seatState);
    expect(f.writes).not.toContain(f.statePath);
    expect(JSON.parse(fs.readFileSync(seatState, "utf8"))).toMatchObject({ hasCompletedOnboarding: true, projects: { [f.cwd]: { hasTrustDialogAccepted: true } } });
    if (route === "managed") {
      expect(await f.adapter.launchHarness(binding, { name: "seat" })).toMatchObject({ ok: true });
      expect(f.launches[0].env.CLAUDE_CONFIG_DIR).toBe(seatDir);
      expect(f.launches[0].statePath).toBe(seatState);
    }
    expect(fs.existsSync(f.statePath)).toBe(false);
  });
  it("preserves unreadable selected state without writing another home", async () => {
    const f = fixture("alternate", true, true);
    f.fsOps.readFile = () => { throw Error("synthetic read refusal"); };
    expect(await f.adapter.deliverStartup([], f.binding)).toEqual({ delivered: 0, failed: [] });
    expect(JSON.parse(fs.readFileSync(f.statePath, "utf8"))).toEqual(sentinel);
    expect(f.writes).toEqual([]);
  });
  for (const selection of selections) for (const separateHomes of [false, true]) for (const populated of [false, true]) {
    it(`${selection}; ${separateHomes ? "two homes" : "same home"}; ${populated ? "populated" : "fresh"}`, async () => {
      const f = fixture(selection, separateHomes, populated);
      // The ordinary prelaunch delivery + launch seams, with no rigbundle involved.
      expect(await f.adapter.deliverStartup([], f.binding)).toEqual({ delivered: 0, failed: [] });
      expect(await f.adapter.launchHarness(f.binding, { name: "seat" })).toMatchObject({ ok: true });
      const observed = f.launches[0];
      if (process.env.BOOTSTRAP_FIXTURE_RECEIPTS) fs.appendFileSync(process.env.BOOTSTRAP_FIXTURE_RECEIPTS, JSON.stringify({
        selection, separateHomes, populated, expected: f.statePath, reads: f.reads, writes: f.writes,
        launchSelection: observed.env, selectedStatePresent: observed.state !== null,
        onboarding: observed.state?.hasCompletedOnboarding, trust: observed.state?.projects?.[f.cwd]?.hasTrustDialogAccepted,
      }) + "\n");
      expect.soft(observed.state).toMatchObject({ hasCompletedOnboarding: true, projects: { [f.cwd]: { hasTrustDialogAccepted: true } } });
      expect.soft(new Set(f.writes)).toEqual(new Set([f.statePath]));
      expect.soft(f.reads.filter(p => p.endsWith(".claude.json")).every(p => p === f.statePath)).toBe(true);
      for (const [file, text] of f.untouched) expect.soft(fs.readFileSync(file, "utf8")).toBe(text);
      if (populated) expect.soft(observed.state).toMatchObject(sentinel);
      expect(observed.env.HOME).toBe(f.env.HOME);
      if (selection === "unset") expect(observed.env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
      else expect(observed.env.CLAUDE_CONFIG_DIR).toBe(path.dirname(f.statePath));
      expect(observed.args.slice(0, 2)).toEqual(["--permission-mode", "acceptEdits"]);
    });
  }
  it.each(["resume", "fork"])("%s uses the same selected bootstrap path", async mode => {
    const f = fixture("relative", true, true);
    await f.adapter.deliverStartup([], f.binding);
    const result = await f.adapter.launchHarness(f.binding, mode === "resume"
      ? { name: "seat", resumeToken: "fixture-original" }
      : { name: "seat", forkSource: { kind: "native_id", value: "fixture-original" } });
    expect(result).toMatchObject({ ok: true });
    expect(f.launches[0].state).toMatchObject({ ...sentinel, hasCompletedOnboarding: true, projects: { ...sentinel.projects, [f.cwd]: { hasTrustDialogAccepted: true } } });
    expect(new Set(f.writes)).toEqual(new Set([f.statePath]));
    for (const [file, text] of f.untouched) expect(fs.readFileSync(file, "utf8")).toBe(text);
  });
});
// A classic (omitted permission mode) seat types `claude` into its pane's shell, which inherits the tmux
// server's environment, not the daemon's. The bootstrap cannot see that environment, so when the daemon
// has CLAUDE_CONFIG_DIR it provisions both homes the classic child might read.
function classicLaunch(f: ReturnType<typeof fixture>, childEnv: Record<string, string>) {
  let pending = "";
  f.tmux.sendText = async (_target, text) => { pending = text; return { ok: true }; };
  f.tmux.sendKeys = async () => {
    f.launches.push(JSON.parse(execFileSync("/bin/sh", ["-c", pending], {
      encoding: "utf8", cwd: f.cwd, env: { ...childEnv, PATH: f.env.PATH + ":/usr/bin:/bin" },
    })));
    return { ok: true };
  };
  return { ...f.binding, permissionMode: undefined };
}

describe.skipIf(process.platform === "win32")("classic bootstrap when the daemon selects CLAUDE_CONFIG_DIR", () => {
  it("child inheriting the daemon's default-looking selection gets onboarding and trust (a reported shape)", async () => {
    const f = fixture("default-looking", false, false);
    const binding = classicLaunch(f, { HOME: f.env.HOME, CLAUDE_CONFIG_DIR: f.env.CLAUDE_CONFIG_DIR });
    await f.adapter.deliverStartup([], binding);
    expect(await f.adapter.launchHarness(binding, { name: "seat" })).toMatchObject({ ok: true });
    const observed = f.launches[0];
    expect(observed.statePath).toBe(f.statePath);
    expect(observed.state).toMatchObject({ hasCompletedOnboarding: true, projects: { [f.cwd]: { hasTrustDialogAccepted: true } } });
  });
  it("provisions both homes, preserving every other field in each", async () => {
    const f = fixture("alternate", false, true);
    const homeFile = path.join(f.env.HOME, ".claude.json");
    const homeBefore = JSON.parse(fs.readFileSync(homeFile, "utf8"));
    const selectedBefore = JSON.parse(fs.readFileSync(f.statePath, "utf8"));
    await f.adapter.deliverStartup([], classicLaunch(f, { HOME: f.env.HOME }));
    for (const [file, before] of [[homeFile, homeBefore], [f.statePath, selectedBefore]] as const) {
      expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ ...before, hasCompletedOnboarding: true,
        projects: { ...before.projects, [f.cwd]: { hasTrustDialogAccepted: true } } });
    }
    expect(new Set(f.writes)).toEqual(new Set([homeFile, f.statePath]));
  });
  it.each(["{broken", "[]", "null"])("unmergeable selected-home state (%s) is preserved with a warning; HOME is still provisioned", async text => {
    const f = fixture("alternate", false, true);
    fs.writeFileSync(f.statePath, text);
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    cleanup.push(() => warn.mockRestore());
    expect(await f.adapter.deliverStartup([], classicLaunch(f, { HOME: f.env.HOME }))).toEqual({ delivered: 0, failed: [] });
    expect(fs.readFileSync(f.statePath, "utf8")).toBe(text);
    const homeFile = path.join(f.env.HOME, ".claude.json");
    expect(f.writes).toEqual([homeFile]);
    expect(JSON.parse(fs.readFileSync(homeFile, "utf8"))).toMatchObject({ ...sentinel, hasCompletedOnboarding: true });
    expect(warn.mock.calls.flat().join(" ")).toContain(f.statePath);
  });
  it("unmergeable state in both homes is preserved, and the warning names both", async () => {
    const f = fixture("alternate", false, true);
    const homeFile = path.join(f.env.HOME, ".claude.json");
    fs.writeFileSync(homeFile, "[]"); fs.writeFileSync(f.statePath, "{broken");
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    cleanup.push(() => warn.mockRestore());
    await f.adapter.deliverStartup([], classicLaunch(f, { HOME: f.env.HOME }));
    expect(fs.readFileSync(homeFile, "utf8")).toBe("[]");
    expect(fs.readFileSync(f.statePath, "utf8")).toBe("{broken");
    expect(f.writes).toEqual([]);
    const message = warn.mock.calls.flat().join(" ");
    expect(message).toContain(homeFile);
    expect(message).toContain(f.statePath);
  });
  it.each(["unset", "empty"] as const)("a daemon with %s CLAUDE_CONFIG_DIR provisions only HOME/.claude.json", async selection => {
    const f = fixture(selection, false, false);
    await f.adapter.deliverStartup([], classicLaunch(f, { HOME: f.env.HOME }));
    expect(f.writes).toEqual([path.join(f.env.HOME, ".claude.json")]);
  });
});

// Live Claude processes read and write these files, so a file that already carries both flags is
// never rewritten: no lost concurrent field, no truncated read, and the formatting stays the user's.
describe.skipIf(process.platform === "win32")("an already-provisioned state file is not rewritten", () => {
  const provisioned = (cwd: string, extra: Record<string, unknown> = {}) => JSON.stringify({ ...sentinel, ...extra,
    hasCompletedOnboarding: true, projects: { ...sentinel.projects, [cwd]: { hasTrustDialogAccepted: true, kept: 1 } } });
  it.each(["managed", "classic"])("%s: both flags present means no write, byte-identical", async route => {
    const f = fixture("alternate", false, true);
    const files = route === "managed" ? [f.statePath] : [path.join(f.env.HOME, ".claude.json"), f.statePath];
    for (const file of files) fs.writeFileSync(file, provisioned(f.cwd, { location: file }));
    const before = files.map(file => fs.readFileSync(file, "utf8"));
    const binding = route === "managed" ? f.binding : classicLaunch(f, { HOME: f.env.HOME });
    expect(await f.adapter.deliverStartup([], binding)).toEqual({ delivered: 0, failed: [] });
    expect(f.writes).toEqual([]);
    expect(files.map(file => fs.readFileSync(file, "utf8"))).toEqual(before);
  });
  it.each([
    ["onboarding", (cwd: string) => ({ ...JSON.parse(provisioned(cwd)), hasCompletedOnboarding: undefined })],
    ["trust", (cwd: string) => ({ ...JSON.parse(provisioned(cwd)), projects: { ...sentinel.projects, [cwd]: { kept: 1 } } })],
  ] as const)("a missing %s flag means exactly one write, every other field kept", async (_flag, state) => {
    const f = fixture("alternate", true, true);
    fs.writeFileSync(f.statePath, JSON.stringify(state(f.cwd)));
    await f.adapter.deliverStartup([], f.binding);
    expect(f.writes).toEqual([f.statePath]);
    expect(JSON.parse(fs.readFileSync(f.statePath, "utf8"))).toEqual(JSON.parse(provisioned(f.cwd)));
  });
  it("the post-launch delivery after a provisioning write makes no second write", async () => {
    const f = fixture("relative", true, false);
    await f.adapter.deliverStartup([], f.binding);
    await f.adapter.deliverStartup([], f.binding);
    expect(f.writes).toEqual([f.statePath]);
  });
});
