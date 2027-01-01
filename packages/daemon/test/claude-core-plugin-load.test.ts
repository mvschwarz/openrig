import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { execFile, execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { createServer, type Server } from "node:http";
import Database from "better-sqlite3";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import { PodRigInstantiator } from "../src/domain/rigspec-instantiator.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { RestoreOrchestrator, type RestoreOrchestratorDeps } from "../src/domain/restore-orchestrator.js";
import { DiscoveryRepository } from "../src/domain/discovery-repository.js";
import { SeatHandoverService } from "../src/domain/seat-handover-service.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { ClaudeManagedLaunch as RealManagedLaunch } from "../src/domain/claude-managed-launch.js";
import type { ClaudeManagedLaunch } from "../src/domain/claude-managed-launch.js";
import { SEAT_ENV_KEYS_VAR } from "../src/domain/seat-env.js";
import { SEAT_NODE_ENV, SEAT_PROJECT_DIR_ENV } from "../src/domain/claude-core-plugin-env.js";
import { durableNodeExecutable } from "../src/domain/durable-node-executable.js";
import { SEAT_LAUNCH_DIR_ENV } from "../src/domain/seat-launch-environment.js";
import {
  persistedPluginPaths, pluginPathsOf, seatCorePluginDir, seatCorePluginSelection, vendoredCorePluginDir, withCorePlugin,
} from "../src/domain/claude-core-plugin-env.js";
import { tmuxFixtureName } from "../../../test/tmux-fixture-sweep.js";
import { ensureSeatSkillPlugin, recordSeatSkillFollowing, recordSeatSkillWrite, seatSkillPaths } from "../src/domain/seat-skill-storage.js";
import type { AgentResolverFsOps } from "../src/domain/agent-resolver.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { RigSpec } from "../src/domain/types.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createDb } from "../src/db/connection.js";
import type { TmuxAdapter as TmuxAdapterType } from "../src/adapters/tmux.js";

/** Write a hook's stdin payload the way Claude does, for a hook that may exit without reading it: the seat-project
 *  check returns before stdin is read, so a relay that shouldn't act can close its end first and the write gets EPIPE.
 *  That's the relay doing its job, not a failure; any other write error fails the run. A relay that should have acted
 *  and exited early still fails the test's own assertions (no post, no marker). */
function sendHookInput(child: ChildProcess, input: string, fail: (error: Error) => void): void {
  child.stdin!.on("error", (error: NodeJS.ErrnoException) => { if (error.code !== "EPIPE") fail(error); });
  child.stdin!.end(input);
}

// openrig-core ships hooks (refocus, the compaction-restore pair, the activity relay). Claude loads them
// only from a plugin it was told about, and nothing told it: the plugin sat in OpenRig's state, so a
// seat's PreCompact hook never wrote the restore-pending marker the managed post-compact prompt reads.
// A Claude seat whose resolved plugin selection includes the shipped openrig-core plugin now starts with
// CLAUDE_CODE_PLUGIN_DIRS naming the vendored copy (no launch argument, so the seat's process identity is
// unchanged); a seat that didn't select it starts as before. A seat's own CLAUDE_CODE_PLUGIN_DIRS keeps working and the
// vendored plugin is added to it. The plugin's own activity relay stays quiet for an event only when the seat's
// settings.local.json carries OpenRig's copy of the relay for that event, so each event is reported once either way.

const require = createRequire(import.meta.url);
const PLUGIN_ENV = "CLAUDE_CODE_PLUGIN_DIRS";
const OWN_LIST = "/own/plugins:/more/plugins";

/** A scratch plugins folder with the openrig-core manifest in it, as the daemon's vendoring leaves it. */
function vendoredPlugins(root: string): { pluginsDir: string; vendored: string } {
  const pluginsDir = join(root, "plugins");
  const vendored = join(pluginsDir, "openrig-core");
  mkdirSync(join(vendored, ".claude-plugin"), { recursive: true });
  writeFileSync(join(vendored, ".claude-plugin", "plugin.json"), "{}");
  return { pluginsDir, vendored };
}

/** #3245: runs with launch.claude_sideload off, through its env override, as `rig config set launch.claude_sideload false`. */
async function sideloadOff<T>(fn: () => Promise<T> | T): Promise<T> {
  const saved = process.env["OPENRIG_LAUNCH_CLAUDE_SIDELOAD"];
  process.env["OPENRIG_LAUNCH_CLAUDE_SIDELOAD"] = "false";
  try { return await fn(); } finally {
    if (saved === undefined) delete process.env["OPENRIG_LAUNCH_CLAUDE_SIDELOAD"]; else process.env["OPENRIG_LAUNCH_CLAUDE_SIDELOAD"] = saved;
  }
}

function fakeTmux(created: Array<{ name: string; env: Record<string, string> | undefined }>, sessionEnvCalls: string[] = []): TmuxAdapterType {
  return {
    createSession: async (name: string, _c?: string, env?: Record<string, string>) => { created.push({ name, env }); return { ok: true as const }; },
    setSessionEnv: async (_s: string, key: string, value: string) => { sessionEnvCalls.push(`set ${key}=${value}`); },
    unsetSessionEnv: async (_s: string, key: string) => { sessionEnvCalls.push(`unset ${key}`); },
    killSession: async () => ({ ok: true as const }), listSessions: async () => [], listWindows: async () => [],
    listPanes: async () => [{ id: "%1", index: 0, cwd: "/project", width: 80, height: 24, active: true }],
    getPanePid: async () => 4242, getPaneCommand: async () => "claude",
    hasSession: async () => false, sendText: async () => ({ ok: true as const }), sendKeys: async () => ({ ok: true as const }),
  } as unknown as TmuxAdapterType;
}

describe("which Claude seats load the vendored plugin", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "claude-core-plugin-")); });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

  it("a real daemon startup vendors the plugin and sets nothing for every Claude seat", async () => {
    // Every home the daemon touches at startup is a scratch one: the real ~/.claude and ~/.codex stay out of it.
    vi.stubEnv("HOME", join(root, "home"));
    vi.stubEnv("OPENRIG_HOME", join(root, "openrig"));
    vi.stubEnv("CODEX_HOME", join(root, "codex"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(root, "claude"));
    const { createDaemon } = await import("../src/startup.js");
    const { db, deps } = await createDaemon({ dbPath: ":memory:" });
    try {
      // The plugin is vendored for a seat that selects it to find, and no runtime-wide entry names it.
      expect(vendoredCorePluginDir()).toBe(join(root, "openrig", "plugins", "openrig-core"));
      expect(vendoredCorePluginDir()).not.toContain(":");
      expect(deps.runtimeSessionEnv?.["claude-code"]).toBeUndefined();
      expect(deps.runtimeSessionEnv?.codex).toBeUndefined();
      const scripts = join(vendoredCorePluginDir()!, "hooks", "scripts");
      expect(require(join(scripts, "permission-answer.cjs")).WINDOW_SECONDS).toBe(86400);
      expect(require(join(scripts, "permission-request-id.cjs")).permissionRequestId(
        { nodeId: "node-1", generation: "gen-1" }, { nativeRef: "claude-session-1", requestId: "request-1" },
      )).toBe("qitem-runner-permission-24f300c2040092ae72b93ca9");
    } finally {
      db.close();
    }
  });

  it("#3245: is left out with launch.claude_sideload off, while the seat's selection still reads as selected", async () => {
    const { pluginsDir, vendored } = vendoredPlugins(root);
    const db = new Database(":memory:");
    try {
      const node = { id: "n", runtime: "claude-code" };
      expect(seatCorePluginDir(node, db, false, [vendored], pluginsDir)).toBeUndefined();
      expect(seatCorePluginSelection(node, db, [vendored], pluginsDir)).toBe(vendored);
      expect(seatCorePluginDir(node, db, true, [vendored], pluginsDir)).toBe(vendored);
    } finally { db.close(); }
  });

  it("is left out when the plugin is not vendored", () => {
    expect(vendoredCorePluginDir(join(root, "plugins"))).toBeUndefined();
    mkdirSync(join(root, "plugins", "openrig-core"), { recursive: true });
    expect(vendoredCorePluginDir(join(root, "plugins"))).toBeUndefined();
    const { pluginsDir, vendored } = vendoredPlugins(root);
    expect(vendoredCorePluginDir(pluginsDir)).toBe(vendored);
  });

  it("adds the plugin after a list the seat declared, once, and leaves a seat that didn't select it alone", () => {
    expect(withCorePlugin({}, "/v")).toEqual({ [PLUGIN_ENV]: "/v" });
    expect(withCorePlugin({ A: "1" }, "/v")).toEqual({ A: "1", [PLUGIN_ENV]: "/v" });
    expect(withCorePlugin({ [PLUGIN_ENV]: OWN_LIST }, "/v")).toEqual({ [PLUGIN_ENV]: `${OWN_LIST}:/v` });
    expect(withCorePlugin({ [PLUGIN_ENV]: "/a:/v" }, "/v")).toEqual({ [PLUGIN_ENV]: "/a:/v" });
    const untouched = { [PLUGIN_ENV]: OWN_LIST };
    expect(withCorePlugin(untouched, undefined)).toBe(untouched);
  });

  it("counts a declared entry as the plugin when it names the same folder another way (trailing slash, symlink)", () => {
    const { vendored } = vendoredPlugins(root);
    const link = join(root, "core-link");
    symlinkSync(vendored, link);
    expect(withCorePlugin({ [PLUGIN_ENV]: `/a:${vendored}/` }, vendored)).toEqual({ [PLUGIN_ENV]: `/a:${vendored}/` });
    expect(withCorePlugin({ [PLUGIN_ENV]: `${link}:/a` }, vendored)).toEqual({ [PLUGIN_ENV]: `${link}:/a` });
    expect(withCorePlugin({ [PLUGIN_ENV]: "/a::/b" }, vendored)).toEqual({ [PLUGIN_ENV]: `/a::/b:${vendored}` });
  });

  it("does not count a relative entry as the plugin, since Claude skips relative entries: it stays as written and the absolute path is added", () => {
    const { vendored } = vendoredPlugins(root);
    const rel = relative(process.cwd(), vendored); // resolves to the vendored folder from here, but Claude would skip it
    expect(isAbsolute(rel)).toBe(false);
    expect(withCorePlugin({ [PLUGIN_ENV]: rel }, vendored)).toEqual({ [PLUGIN_ENV]: `${rel}:${vendored}` });
    expect(withCorePlugin({ [PLUGIN_ENV]: `./x:${rel}:/a` }, vendored)).toEqual({ [PLUGIN_ENV]: `./x:${rel}:/a:${vendored}` });
    expect(withCorePlugin({ [PLUGIN_ENV]: `${rel}:${vendored}` }, vendored)).toEqual({ [PLUGIN_ENV]: `${rel}:${vendored}` });
  });

  it("picks the seat's plugin by where its selection resolved, whichever way it was spelled", () => {
    const { pluginsDir, vendored } = vendoredPlugins(root);
    const db = createFullTestDb();
    try {
      const claude = { id: "n", runtime: "claude-code" };
      expect(seatCorePluginDir(claude, db, true, [vendored], pluginsDir)).toBe(vendored);
      // A path that spells the same folder differently, and a symlink to it, are the same plugin.
      expect(seatCorePluginDir(claude, db, true, [`${pluginsDir}/./openrig-core/`], pluginsDir)).toBe(vendored);
      symlinkSync(vendored, join(root, "alias"));
      expect(seatCorePluginDir(claude, db, true, [join(root, "alias")], pluginsDir)).toBe(vendored);
      // Another plugin, even one called openrig-core somewhere else, is not the shipped one.
      expect(seatCorePluginDir(claude, db, true, [join(root, "other", "openrig-core")], pluginsDir)).toBeUndefined();
      expect(seatCorePluginDir(claude, db, true, [], pluginsDir)).toBeUndefined();
      expect(seatCorePluginDir({ id: "n", runtime: "codex" }, db, true, [vendored], pluginsDir)).toBeUndefined();
      expect(seatCorePluginDir({ id: "n", runtime: null }, db, true, [vendored], pluginsDir)).toBeUndefined();
      expect(seatCorePluginDir(claude, db, true, [vendored], join(root, "nowhere"))).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("reads the selection a node saved when a launch isn't given one, and treats nothing readable as not selected", () => {
    const { pluginsDir, vendored } = vendoredPlugins(root);
    const db = createFullTestDb();
    try {
      const rigRepo = new RigRepository(db);
      const rig = rigRepo.createRig("saved");
      const ids = ["selects", "other", "empty", "none", "garbled"].map((l) => rigRepo.addNode(rig.id, l, { runtime: "claude-code" }).id);
      const save = (nodeId: string, json: string) =>
        db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, '[]', '[]', 'claude-code')").run(nodeId, json);
      save(ids[0]!, JSON.stringify([{ category: "skill", absolutePath: "/s" }, { category: "plugin", absolutePath: vendored }]));
      save(ids[1]!, JSON.stringify([{ category: "plugin", absolutePath: "/elsewhere" }, { category: "runtime_resource", absolutePath: vendored }]));
      save(ids[2]!, "[]");
      save(ids[4]!, "{ not json");
      const pick = (id: string) => seatCorePluginDir({ id, runtime: "claude-code" }, db, true, undefined, pluginsDir);
      expect(pick(ids[0]!)).toBe(vendored);
      expect(pick(ids[1]!)).toBeUndefined();
      expect(pick(ids[2]!)).toBeUndefined();
      expect(pick(ids[3]!)).toBeUndefined(); // no saved context
      expect(pick(ids[4]!)).toBeUndefined(); // unreadable context
      expect(persistedPluginPaths(db, ids[0]!)).toEqual([vendored]);
      expect(persistedPluginPaths(db, ids[3]!)).toBeUndefined();
    } finally {
      db.close();
    }
  });

  // A workspace restored onto another home keeps each seat's saved selection, which names the old home's folder. A
  // plugin selected under the OpenRig home (`openrig-home:`) is read in the home that holds pluginsDir, so a relaunch or
  // handover still loads it; one saved as a path of its own is not rewritten.
  it("reads a saved selection made under the OpenRig home in the running home, after the home moved", () => {
    const { pluginsDir, vendored } = vendoredPlugins(root);
    const db = createFullTestDb();
    try {
      const rigRepo = new RigRepository(db);
      const rig = rigRepo.createRig("moved");
      const [underHome, ownPath] = ["under-home", "own-path"].map((l) => rigRepo.addNode(rig.id, l, { runtime: "claude-code" }).id);
      const save = (nodeId: string, entry: Record<string, string>) =>
        db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, '[]', '[]', 'claude-code')").run(nodeId, JSON.stringify([entry]));
      save(underHome!, { category: "plugin", resourcePath: "openrig-home:plugins/openrig-core", absolutePath: "/old-home/.openrig/plugins/openrig-core" });
      save(ownPath!, { category: "plugin", resourcePath: "/old-home/.openrig/plugins/openrig-core", absolutePath: "/old-home/.openrig/plugins/openrig-core" });
      expect(seatCorePluginDir({ id: underHome!, runtime: "claude-code" }, db, true, undefined, pluginsDir)).toBe(vendored);
      expect(persistedPluginPaths(db, underHome!, root)).toEqual([vendored]);
      expect(seatCorePluginDir({ id: ownPath!, runtime: "claude-code" }, db, true, undefined, pluginsDir)).toBeUndefined();
      expect(pluginPathsOf([{ category: "plugin", resourcePath: "openrig-home:plugins/openrig-core", absolutePath: "/old-home/.openrig/plugins/openrig-core" }], "/new-home/.openrig"))
        .toEqual(["/new-home/.openrig/plugins/openrig-core"]);
    } finally {
      db.close();
    }
  });
});

describe("rig up: only a Claude seat whose resolved plugin selection includes openrig-core loads it", () => {
  const RIG_ROOT = "/project/rigs/my-rig";
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "claude-core-rigup-")); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  const agent = (extra: string, plugins: string, resources: string) => `name: a
version: "1.0.0"
${extra}
resources:
  skills: []
${resources}
profiles:
  default:
    uses:
      skills: []
      plugins: ${plugins}`;

  function mockFs(files: Record<string, string>): AgentResolverFsOps {
    return {
      readFile: (p: string) => { if (p in files) return files[p]!; throw new Error(`Not found: ${p}`); },
      exists: (p: string) => p in files,
    };
  }
  const mockAdapter = (runtime: string): RuntimeAdapter => ({
    runtime, listInstalled: vi.fn(async () => []), project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
    deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })), checkReady: vi.fn(async () => ({ ready: true })),
    launchHarness: vi.fn(async () => ({ ok: true })),
  });

  it("covers qualified, unqualified and custom selections, and not a seat that selected nothing or another plugin", async () => {
    const { pluginsDir, vendored } = vendoredPlugins(root);
    const elsewhere = join(root, "elsewhere", "openrig-core");
    const plugin = (id: string, path: string) => `  plugins:\n    - id: ${id}\n      source:\n        kind: local\n        path: ${path}`;
    const files: Record<string, string> = {
      // The shipped shared spec: openrig-core is its plugin.
      [`${RIG_ROOT}/agents/shared/agent.yaml`]: `name: shared\nversion: "1.0"\nresources:\n  skills: []\n${plugin("openrig-core", vendored)}\n`,
      // `shared:openrig-core`, the form the shipped starter agents use.
      [`${RIG_ROOT}/agents/qualified/agent.yaml`]: agent("imports:\n  - ref: local:../shared", "[shared:openrig-core]", ""),
      // The same plugin by its unqualified name, which a single import allows.
      [`${RIG_ROOT}/agents/unqualified/agent.yaml`]: agent("imports:\n  - ref: local:../shared", "[openrig-core]", ""),
      // A resource of another name that points at the vendored copy.
      [`${RIG_ROOT}/agents/custom/agent.yaml`]: agent("", "[team-hooks]", plugin("team-hooks", vendored)),
      // The same name, a different plugin.
      [`${RIG_ROOT}/agents/namesake/agent.yaml`]: agent("", "[openrig-core]", plugin("openrig-core", elsewhere)),
      [`${RIG_ROOT}/agents/other/agent.yaml`]: agent("", "[extras]", plugin("extras", join(root, "extras"))),
      // Imports the shared spec and selects nothing from it.
      [`${RIG_ROOT}/agents/nothing/agent.yaml`]: agent("imports:\n  - ref: local:../shared", "[]", ""),
    };
    const members = ["qualified", "unqualified", "custom", "namesake", "other", "nothing"].map((id) =>
      ({ id, agentRef: `local:agents/${id}`, profile: "default", runtime: "claude-code", cwd: "." }));
    members.push({ id: "codex", agentRef: "local:agents/qualified", profile: "default", runtime: "codex", cwd: "." });
    const spec = { version: "0.2", name: "test-rig", pods: [{ id: "dev", label: "Dev", members, edges: [] }], edges: [] } as RigSpec;

    const db = createFullTestDb();
    try {
      const rigRepo = new RigRepository(db);
      const created: Array<{ name: string; env: Record<string, string> | undefined }> = [];
      const tmux = fakeTmux(created);
      const sessionRegistry = new SessionRegistry(db);
      const eventBus = new EventBus(db);
      const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux, pluginsDir });
      const inst = new PodRigInstantiator({
        db, rigRepo, podRepo: new PodRepository(db), sessionRegistry, eventBus, nodeLauncher,
        startupOrchestrator: new StartupOrchestrator({ db, sessionRegistry, eventBus, tmuxAdapter: tmux, sleep: async () => {} }),
        fsOps: mockFs(files),
        adapters: { "claude-code": mockAdapter("claude-code"), codex: mockAdapter("codex"), terminal: mockAdapter("terminal") },
        tmuxAdapter: tmux,
      });
      const result = await inst.instantiate(RigSpecCodec.serialize(spec), RIG_ROOT);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      const envOf = (member: string) => created.find((c) => c.name === `dev-${member}@test-rig`)?.env;
      expect(created).toHaveLength(members.length);
      // OPR.0.7.0.13: every Claude seat also gets its own skill plugin, after the vendored one when it selected that.
      const entries = (member: string) => (envOf(member)?.[PLUGIN_ENV] ?? "").split(":").filter(Boolean);
      const seatPlugin = (member: string) => new RegExp(`/state/seats/[^/]+/dev\\.${member}/claude-code/plugin$`);
      for (const member of ["qualified", "unqualified", "custom"]) {
        expect(entries(member)[0], member).toBe(vendored);
        expect(entries(member)[1], member).toMatch(seatPlugin(member));
        expect(entries(member), member).toHaveLength(2);
        expect(envOf(member)?.[SEAT_ENV_KEYS_VAR], member).toBe(PLUGIN_ENV);
      }
      for (const member of ["namesake", "other", "nothing"]) {
        expect(entries(member), member).not.toContain(vendored);
        expect(entries(member), member).toHaveLength(1);
        expect(entries(member)[0], member).toMatch(seatPlugin(member));
      }
      expect(envOf("codex"), "codex").not.toHaveProperty(PLUGIN_ENV);
      expect(envOf("codex"), "codex").not.toHaveProperty(SEAT_ENV_KEYS_VAR);
      // The launch's warnings name each Claude seat whose profile selects no openrig-core, with the line that adds it, and
      // the seats start as written. A plugin the profile selects by that name is its choice, and Codex isn't concerned. (A
      // resource of another name counts by where it resolves, the OpenRig home's copy, which this scratch plugins folder
      // isn't, so `custom` is left to rigspec-preflight.test.ts.)
      const warnings = result.ok ? result.result.warnings ?? [] : [];
      const noCore = (member: string) => warnings.filter((w) => w.startsWith(`dev.${member}: this Claude Code seat starts without OpenRig's operating skills, `));
      for (const member of ["qualified", "unqualified", "namesake", "codex"]) expect(noCore(member), member).toEqual([]);
      expect(noCore("nothing")).toEqual([expect.stringContaining(`${RIG_ROOT}/agents/nothing/agent.yaml doesn't select the openrig-core plugin.`
        + " To add them, use this line for profiles.default.uses.plugins in that file: plugins: [shared:openrig-core]. The seat starts anyway.")]);
      expect(noCore("other")).toEqual([expect.stringContaining("in that file: plugins: [extras, openrig-core], and add this entry under resources.plugins: ")]);
    } finally {
      db.close();
    }
  });
});

describe("#3245 rig up with launch.claude_sideload off", () => {
  let root: string;
  let savedHome: string | undefined;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "claude-core-rigup-off-"));
    // The OpenRig home holds the vendored plugin, as on a real install, so every reader finds the same copy.
    savedHome = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = root;
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = savedHome;
    rmSync(root, { recursive: true, force: true });
  });

  // The launch reads the setting once, when its terminal is created: one turned back on during the launch changes nothing in it.
  it.each([["off for the whole launch", false], ["turned back on once the terminal exists", true]] as const)("starts a seat that selected openrig-core without plugin folders, sends it a list naming the plugin's skills, and names its hooks: %s", async (_label, turnedOn) => {
    const RIG_ROOT = "/project/rigs/my-rig";
    const { pluginsDir, vendored } = vendoredPlugins(root);
    mkdirSync(join(vendored, "skills", "refocusing"), { recursive: true });
    writeFileSync(join(vendored, "skills", "refocusing", "SKILL.md"), "---\nname: refocusing\ndescription: Use when a seat may have lost the outcome.\n---\n\nRefocus.\n");
    const files: Record<string, string> = {
      [`${RIG_ROOT}/agents/lead/agent.yaml`]: `name: lead\nversion: "1.0"\nresources:\n  skills: []\n  plugins:\n    - id: openrig-core\n      source:\n        kind: local\n        path: ${vendored}\nprofiles:\n  default:\n    uses:\n      skills: []\n      plugins: [openrig-core]\n`,
    };
    const spec = { version: "0.2", name: "off-rig", pods: [{ id: "dev", label: "Dev", edges: [],
      members: [{ id: "lead", agentRef: "local:agents/lead", profile: "default", runtime: "claude-code", cwd: "." }] }], edges: [] } as RigSpec;
    const db = createFullTestDb();
    try {
      const rigRepo = new RigRepository(db);
      const created: Array<{ name: string; env: Record<string, string> | undefined }> = [];
      const tmux = fakeTmux(created);
      if (turnedOn) {
        const create = tmux.createSession.bind(tmux);
        tmux.createSession = (async (...args: Parameters<typeof create>) => {
          try { return await create(...args); } finally { delete process.env["OPENRIG_LAUNCH_CLAUDE_SIDELOAD"]; }
        }) as typeof tmux.createSession;
      }
      const sessionRegistry = new SessionRegistry(db);
      const eventBus = new EventBus(db);
      const adapter: RuntimeAdapter = {
        runtime: "claude-code", listInstalled: vi.fn(async () => []), project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
        deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })), checkReady: vi.fn(async () => ({ ready: true })),
        launchHarness: vi.fn(async () => ({ ok: true })),
      };
      const inst = new PodRigInstantiator({
        db, rigRepo, podRepo: new PodRepository(db), sessionRegistry, eventBus,
        nodeLauncher: new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux, pluginsDir }),
        startupOrchestrator: new StartupOrchestrator({ db, sessionRegistry, eventBus, tmuxAdapter: tmux, sleep: async () => {} }),
        fsOps: { readFile: (p: string) => { if (p in files) return files[p]!; throw new Error(`Not found: ${p}`); }, exists: (p: string) => p in files },
        adapters: { "claude-code": adapter }, tmuxAdapter: tmux,
      });
      const result = await sideloadOff(() => inst.instantiate(RigSpecCodec.serialize(spec), RIG_ROOT));
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(created[0]!.env).not.toHaveProperty(PLUGIN_ENV);
      expect(vi.mocked(adapter.launchHarness).mock.calls[0]![0]).toMatchObject({ claudeSideload: false });
      expect(JSON.stringify(result)).toContain("claude_sideload_off: openrig-core isn't loaded (launch.claude_sideload is off)");
      const sentFiles = vi.mocked(adapter.deliverStartup).mock.calls.flatMap(([f]) => f);
      const list = sentFiles.find((f) => f.path === "openrig-seat-skills.md");
      expect(list, JSON.stringify(sentFiles.map((f) => f.path))).toBeDefined();
      expect(readFileSync(list!.absolutePath, "utf8")).toContain(`Read before you use it: \`${join(vendored, "skills", "refocusing", "SKILL.md")}\``);
      // The agent is told, in the list it reads, that the plugin's hooks don't run in its session.
      expect(readFileSync(list!.absolutePath, "utf8")).toContain("OpenRig's openrig-core plugin isn't loaded in this session (launch.claude_sideload is off), so its refocus and compaction-restore hooks don't run here.");
    } finally {
      db.close();
    }
  });
});

describe("a Claude seat's launch env, on the launch paths that don't re-resolve the spec", () => {
  const dbs: ReturnType<typeof createFullTestDb>[] = [];
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "claude-core-launch-")); });
  afterEach(() => { for (const db of dbs.splice(0)) db.close(); rmSync(root, { recursive: true, force: true }); });

  it("fresh launch: a seat that selected the plugin has it, and a Codex seat or one that selected nothing does not", async () => {
    const { pluginsDir, vendored } = vendoredPlugins(root);
    const db = createFullTestDb(); dbs.push(db);
    const rigRepo = new RigRepository(db);
    const rig = rigRepo.createRig("plugin-env");
    for (const id of ["selects", "nothing", "other", "codex"]) rigRepo.addNode(rig.id, id, { runtime: id === "codex" ? "codex" : "claude-code" });
    const created: Array<{ name: string; env: Record<string, string> | undefined }> = [];
    const launcher = new NodeLauncher({ db, rigRepo, sessionRegistry: new SessionRegistry(db), eventBus: new EventBus(db),
      tmuxAdapter: fakeTmux(created), sessionEnv: { OPENRIG_HOME: "/state" }, pluginsDir });
    const sel: Record<string, string[] | undefined> = { selects: [vendored], nothing: [], other: ["/elsewhere"], codex: [vendored] };
    for (const id of Object.keys(sel)) expect((await launcher.launchNode(rig.id, id, { pluginPaths: sel[id] })).ok).toBe(true);
    expect(created[0]!.env).toMatchObject({ [PLUGIN_ENV]: vendored, [SEAT_ENV_KEYS_VAR]: PLUGIN_ENV });
    for (const c of created.slice(1)) expect(c.env).not.toHaveProperty(PLUGIN_ENV);
  });

  it("#3245 fresh launch with launch.claude_sideload off: no plugin folder at all, and the seat's own list is left out", async () => {
    const { pluginsDir, vendored } = vendoredPlugins(root);
    const db = createFullTestDb(); dbs.push(db);
    const rigRepo = new RigRepository(db);
    const rig = rigRepo.createRig("plugin-off");
    rigRepo.addNode(rig.id, "selects", { runtime: "claude-code", cwd: "/work/seat" });
    rigRepo.addNode(rig.id, "own", { runtime: "claude-code", env: { [PLUGIN_ENV]: OWN_LIST } });
    rigRepo.addNode(rig.id, "codex", { runtime: "codex", env: { [PLUGIN_ENV]: OWN_LIST } });
    const seat = seatSkillPaths({ rigId: rig.id, logicalId: "selects", runtime: "claude-code" });
    ensureSeatSkillPlugin(seat);
    const created: Array<{ name: string; env: Record<string, string> | undefined }> = [];
    const launcher = new NodeLauncher({ db, rigRepo, sessionRegistry: new SessionRegistry(db), eventBus: new EventBus(db),
      tmuxAdapter: fakeTmux(created), sessionEnv: { OPENRIG_HOME: "/state" }, pluginsDir });
    try {
      await sideloadOff(async () => {
        for (const id of ["selects", "own", "codex"]) expect((await launcher.launchNode(rig.id, id, { pluginPaths: [vendored] })).ok).toBe(true);
      });
      const [selects, own, codex] = created.map((c) => c.env ?? {});
      expect(selects).not.toHaveProperty(PLUGIN_ENV);
      expect(selects).not.toHaveProperty(SEAT_PROJECT_DIR_ENV);
      expect(selects).not.toHaveProperty(SEAT_NODE_ENV);
      expect(own).not.toHaveProperty(PLUGIN_ENV);
      // Another runtime's env is its own: the setting is about Claude seats.
      expect(codex).toMatchObject({ [PLUGIN_ENV]: OWN_LIST });
    } finally { rmSync(seat.root, { recursive: true, force: true }); }
  });

  it("fresh launch: a seat that loads the plugin is told its launch project, and one that doesn't is not", async () => {
    const { pluginsDir, vendored } = vendoredPlugins(root);
    const db = createFullTestDb(); dbs.push(db);
    const rigRepo = new RigRepository(db);
    const rig = rigRepo.createRig("plugin-project");
    rigRepo.addNode(rig.id, "selects", { runtime: "claude-code", cwd: "/work/seat" });
    rigRepo.addNode(rig.id, "elsewhere", { runtime: "claude-code", cwd: "/work/other" });
    rigRepo.addNode(rig.id, "nothing", { runtime: "claude-code", cwd: "/work/none" });
    const created: Array<{ name: string; env: Record<string, string> | undefined }> = [];
    const launcher = new NodeLauncher({ db, rigRepo, sessionRegistry: new SessionRegistry(db), eventBus: new EventBus(db),
      tmuxAdapter: fakeTmux(created), pluginsDir });
    expect((await launcher.launchNode(rig.id, "selects", { pluginPaths: [vendored] })).ok).toBe(true);
    expect((await launcher.launchNode(rig.id, "elsewhere", { pluginPaths: [vendored], cwd: "/work/moved" })).ok).toBe(true);
    expect((await launcher.launchNode(rig.id, "nothing", { pluginPaths: [] })).ok).toBe(true);
    expect(created[0]!.env![SEAT_PROJECT_DIR_ENV]).toBe("/work/seat");
    expect(created[0]!.env![SEAT_NODE_ENV]).toBe(durableNodeExecutable());
    expect(created[1]!.env![SEAT_PROJECT_DIR_ENV]).toBe("/work/moved"); // the folder the session actually starts in
    expect(created[2]!.env).not.toHaveProperty(SEAT_PROJECT_DIR_ENV);
    expect(created[2]!.env).not.toHaveProperty(SEAT_NODE_ENV);
  });

  it("fresh launch: nothing is added when the plugin isn't vendored", async () => {
    const db = createFullTestDb(); dbs.push(db);
    const rigRepo = new RigRepository(db);
    const rig = rigRepo.createRig("plugin-env-absent");
    rigRepo.addNode(rig.id, "selects", { runtime: "claude-code" });
    const created: Array<{ name: string; env: Record<string, string> | undefined }> = [];
    const launcher = new NodeLauncher({ db, rigRepo, sessionRegistry: new SessionRegistry(db), eventBus: new EventBus(db),
      tmuxAdapter: fakeTmux(created), pluginsDir: join(root, "plugins") });
    expect((await launcher.launchNode(rig.id, "selects", { pluginPaths: [join(root, "plugins", "openrig-core")] })).ok).toBe(true);
    expect(created[0]!.env).not.toHaveProperty(PLUGIN_ENV);
  });

  it("a relaunch that isn't given a selection reads the one the node saved", async () => {
    const { pluginsDir, vendored } = vendoredPlugins(root);
    const db = createFullTestDb(); dbs.push(db);
    const rigRepo = new RigRepository(db);
    const rig = rigRepo.createRig("plugin-env-saved");
    const selects = rigRepo.addNode(rig.id, "selects", { runtime: "claude-code" });
    rigRepo.addNode(rig.id, "unsaved", { runtime: "claude-code" });
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, '[]', '[]', 'claude-code')")
      .run(selects.id, JSON.stringify([{ category: "plugin", absolutePath: vendored }]));
    const created: Array<{ name: string; env: Record<string, string> | undefined }> = [];
    const launcher = new NodeLauncher({ db, rigRepo, sessionRegistry: new SessionRegistry(db), eventBus: new EventBus(db),
      tmuxAdapter: fakeTmux(created), pluginsDir });
    expect((await launcher.launchNode(rig.id, "selects")).ok).toBe(true);
    expect((await launcher.launchNode(rig.id, "unsaved")).ok).toBe(true);
    expect(created[0]!.env).toMatchObject({ [PLUGIN_ENV]: vendored });
    expect(created[1]!.env).not.toHaveProperty(PLUGIN_ENV);
  });

  it("fresh launch: a seat's own list keeps working and the vendored plugin is added to it", async () => {
    const { pluginsDir, vendored } = vendoredPlugins(root);
    const db = createFullTestDb(); dbs.push(db);
    const rigRepo = new RigRepository(db);
    const rig = rigRepo.createRig("plugin-env-own");
    rigRepo.addNode(rig.id, "own", { runtime: "claude-code", env: { [PLUGIN_ENV]: OWN_LIST } });
    rigRepo.addNode(rig.id, "has-it", { runtime: "claude-code", env: { [PLUGIN_ENV]: `/own/plugins:${vendored}` } });
    rigRepo.addNode(rig.id, "oneoff", { runtime: "claude-code" });
    rigRepo.addNode(rig.id, "own-not-selected", { runtime: "claude-code", env: { [PLUGIN_ENV]: OWN_LIST } });
    const created: Array<{ name: string; env: Record<string, string> | undefined }> = [];
    const sessionEnvCalls: string[] = [];
    const launcher = new NodeLauncher({ db, rigRepo, sessionRegistry: new SessionRegistry(db), eventBus: new EventBus(db),
      tmuxAdapter: fakeTmux(created, sessionEnvCalls), sessionEnv: { OPENRIG_HOME: "/state" }, pluginsDir });
    for (const id of ["own", "has-it"]) expect((await launcher.launchNode(rig.id, id, { pluginPaths: [vendored] })).ok).toBe(true);
    expect(created[0]!.env![PLUGIN_ENV]).toBe(`${OWN_LIST}:${vendored}`);
    expect(created[1]!.env![PLUGIN_ENV]).toBe(`/own/plugins:${vendored}`);
    // A one-off `rig up --env` list is composed too, and once the first pane has it the session goes back to the vendored plugin.
    const oneOff = await launcher.launchNode(rig.id, "oneoff", { pluginPaths: [vendored], env: { [PLUGIN_ENV]: "/one/off" } });
    expect(oneOff.ok, JSON.stringify(oneOff)).toBe(true);
    expect(created[2]!.env![PLUGIN_ENV]).toBe(`/one/off:${vendored}`);
    expect(sessionEnvCalls).toContain(`set ${PLUGIN_ENV}=${vendored}`);
    // A seat that declared its own list but didn't select the plugin keeps exactly its own list.
    expect((await launcher.launchNode(rig.id, "own-not-selected", { pluginPaths: [] })).ok).toBe(true);
    expect(created[3]!.env![PLUGIN_ENV]).toBe(OWN_LIST);
  });

  function restoreHarness(entries: unknown[], memberEnv?: Record<string, string>, opts: { fresh?: boolean; files?: unknown[]; realFs?: boolean;
    seatSkillSelection?: RestoreOrchestratorDeps["seatSkillSelection"]; armContinuity?: RestoreOrchestratorDeps["armContinuity"];
    /** The seat's saved folder, and a restore's `--cwd` for this run. */
    cwd?: string; cwdOverride?: string;
    /** A seat in no pod: its restore resumes through the legacy path, before startup runs with no resume token. */
    legacy?: boolean } = {}) {
    const { pluginsDir } = vendoredPlugins(root);
    const db = createFullTestDb(); dbs.push(db);
    const rigRepo = new RigRepository(db);
    const sessionRegistry = new SessionRegistry(db);
    const eventBus = new EventBus(db);
    const snapshotRepo = new SnapshotRepository(db);
    const checkpointStore = new CheckpointStore(db);
    const snapshotCapture = new SnapshotCapture({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, checkpointStore });
    const rig = rigRepo.createRig("restore-test");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("restore-pod", rig.id, "Test");
    const node = rigRepo.addNode(rig.id, "test.c", { runtime: "claude-code", ...(opts.legacy ? {} : { podId: "restore-pod" }), ...(memberEnv ? { env: memberEnv } : {}),
      ...(opts.cwd ? { cwd: opts.cwd } : {}) });
    const name = "test-c@restore-test";
    const token = "00000000-0000-4000-8000-000000000006";
    const old = sessionRegistry.registerSession(node.id, name);
    sessionRegistry.updateStatus(old.id, "running");
    if (!opts.fresh) sessionRegistry.updateResumeToken(old.id, "claude_id", token, "scrape");
    sessionRegistry.updateBinding(node.id, { tmuxSession: name, tmuxPane: "%old" });
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, JSON.stringify(entries), JSON.stringify(opts.files ?? []), "[]", "claude-code");
    let live = true;
    const created: Array<Record<string, string> | undefined> = [];
    const tmux = {
      hasSession: vi.fn(async () => live), probeSession: vi.fn(async () => ({ state: live ? "present" : "absent" })),
      killSession: vi.fn(async () => { live = false; return { ok: true }; }),
      createSession: vi.fn(async (_n: string, _c?: string, env?: Record<string, string>) => { live = true; created.push(env); return { ok: true }; }),
      setSessionEnv: vi.fn(async () => {}), unsetSessionEnv: vi.fn(async () => {}),
      listSessions: vi.fn(async () => live ? [{ name }] : []), listWindows: vi.fn(async () => []),
      listPanes: vi.fn(async () => [{ id: "%new", index: 0, cwd: "/", width: 80, height: 24, active: true }]),
      // A real-filesystem fresh restore needs the pane to look like an idle Claude, or startup polls readiness until its
      // timeout; the other cases keep the shell they had.
      getPanePid: vi.fn(async () => 100), getPaneCommand: vi.fn(async () => opts.realFs ? "claude" : "sh"),
      capturePaneContent: vi.fn(async () => opts.realFs ? "❯ \n────────────────────\n⏵⏵ accept edits on (shift+tab to cycle)\n" : "Restored conversation\n❯ \n"),
      sendText: vi.fn(async () => ({ ok: true })), sendShellCommand: vi.fn(async () => ({ ok: true })), sendKeys: vi.fn(async () => ({ ok: true })),
    } as unknown as TmuxAdapterType;
    const listProcesses = async () => [];
    const projected: string[] = [];
    return {
      created,
      rigId: rig.id,
      projected,
      tmux,
      async run() {
        const down = await new RigTeardownOrchestrator({ db, rigRepo, sessionRegistry, eventBus, snapshotCapture, tmuxAdapter: tmux }).teardown(rig.id);
        expect(down.errors).toEqual([]);
        // The node's live context changes after the snapshot; restore follows the snapshot.
        db.prepare("DELETE FROM node_startup_context WHERE node_id = ?").run(node.id);
        const adapter: ClaudeCodeAdapter = new ClaudeCodeAdapter({ tmux, listProcesses, sleep: async () => {},
          claudeManagedLaunch: { prepare: async () => ({ command: (args: readonly string[]) => `claude ${args.join(" ")}`, assertCurrent: () => {}, configDir: "/fixture", executable: "/opt/claude.exe" }) } as unknown as ClaudeManagedLaunch,
          fsOps: opts.realFs
            ? { exists: (p: string) => existsSync(p), readFile: (p: string) => readFileSync(p, "utf8"), writeFile: (p: string, c: string) => writeFileSync(p, c),
              mkdirp: (p: string) => { mkdirSync(p, { recursive: true }); }, copyFile: (a: string, b: string) => writeFileSync(b, readFileSync(a)) }
            : { exists: () => false, readFile: () => "", writeFile: () => {}, mkdirp: () => {}, copyFile: () => {} } });
        const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux, sessionEnv: { OPENRIG_HOME: "/state" }, pluginsDir });
        const restore = new RestoreOrchestrator({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, snapshotCapture,
          checkpointStore, nodeLauncher, tmuxAdapter: tmux, claudeResume: (() => {
            const resume = new ClaudeResumeAdapter(tmux);
            // The legacy path's own resume isn't what's under test: it reports the conversation resumed.
            if (opts.legacy) vi.spyOn(resume, "resume").mockResolvedValue({ ok: true } as Awaited<ReturnType<ClaudeResumeAdapter["resume"]>>);
            return resume;
          })(),
          codexResume: new CodexResumeAdapter(tmux), listProcesses, ...(opts.seatSkillSelection ? { seatSkillSelection: opts.seatSkillSelection } : {}),
          ...(opts.armContinuity ? { armContinuity: opts.armContinuity } : {}) });
        const project = adapter.project.bind(adapter);
        adapter.project = async (plan, b) => { projected.push(...plan.entries.map((e) => e.effectiveId)); return project(plan, b); };
        return await restore.restore(down.snapshotId!, { adapters: { "claude-code": adapter }, ...(opts.fresh ? { freshLogicalIds: ["test.c"] } : {}),
          ...(opts.realFs ? { fsOps: { exists: (p: string) => existsSync(p) } } : {}),
          ...(opts.cwdOverride ? { cwdOverride: opts.cwdOverride } : {}) });
      },
    };
  }

  it("restore: a seat whose saved selection includes the plugin gets it, with its own list first", async () => {
    const { vendored } = vendoredPlugins(root);
    const plain = restoreHarness([{ category: "plugin", absolutePath: vendored }]);
    await plain.run();
    expect(plain.created).toHaveLength(1);
    expect(plain.created[0]).toMatchObject({ [PLUGIN_ENV]: vendored });
    const own = restoreHarness([{ category: "plugin", absolutePath: vendored }], { [PLUGIN_ENV]: OWN_LIST });
    await own.run();
    expect(own.created[0]).toMatchObject({ [PLUGIN_ENV]: `${OWN_LIST}:${vendored}` });
  });

  it("#3245 restore with launch.claude_sideload off: neither the plugin nor the seat's own list", async () => {
    const { vendored } = vendoredPlugins(root);
    const own = restoreHarness([{ category: "plugin", absolutePath: vendored }], { [PLUGIN_ENV]: OWN_LIST });
    await sideloadOff(() => own.run());
    expect(own.created).toHaveLength(1);
    expect(own.created[0]).not.toHaveProperty(PLUGIN_ENV);
  });

  // #3328. This checks the seat terminal's environment (what a classic Claude or Codex launch inherits). A managed Claude
  // launch cds into the saved folder and exports that itself (seat-launch-dir.test.ts), so a restore's --cwd moves only
  // the terminal for such a seat; that divergence predates the variable.
  it("restore: every seat's terminal gets OPENRIG_SEAT_LAUNCH_DIR, the saved folder or this run's --cwd, with or without the plugin", async () => {
    const { vendored } = vendoredPlugins(root);
    for (const entries of [[{ category: "plugin", absolutePath: vendored }], []]) {
      const saved = restoreHarness(entries, undefined, { cwd: "/work/saved seat" });
      await saved.run();
      expect(saved.created).toHaveLength(1);
      expect(saved.created[0]).toMatchObject({ OPENRIG_SEAT_LAUNCH_DIR: "/work/saved seat" });
      const moved = restoreHarness(entries, undefined, { cwd: "/work/saved seat", cwdOverride: "/work/chosen" });
      await moved.run();
      expect(moved.created[0]).toMatchObject({ OPENRIG_SEAT_LAUNCH_DIR: "/work/chosen" });
    }
    // A seat with no saved folder gets none: tmux picks its folder, which OpenRig doesn't know.
    const none = restoreHarness([]);
    await none.run();
    expect(none.created[0]).not.toHaveProperty("OPENRIG_SEAT_LAUNCH_DIR");
  });

  it("restore (native resume): a seat with kept skills gets its seat plugin, from storage keyed by its rig and logical seat", async () => {
    const { vendored } = vendoredPlugins(root);
    const h = restoreHarness([{ category: "plugin", absolutePath: vendored }]);
    const seat = seatSkillPaths({ rigId: h.rigId, logicalId: "test.c", runtime: "claude-code" });
    ensureSeatSkillPlugin(seat);
    // One recorded skill: rig down removes it, and restore puts it and the plugin back before the session starts.
    const file = join(seat.skillsRoot, "queue-handoff", "SKILL.md");
    const src = join(root, "src", "queue-handoff", "SKILL.md");
    for (const path of [src, file]) { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, "skill\n"); }
    recordSeatSkillWrite(seat.skillsRoot, file, src, "skill\n");
    await h.run();
    expect(h.created).toHaveLength(1);
    expect(h.created[0]).toMatchObject({ [PLUGIN_ENV]: `${vendored}:${seat.pluginDir}` });
  });

  it("rig down then restore (native resume): the seat's unchanged skill is removed at down and put back before its session starts", async () => {
    const h = restoreHarness([]);
    const seat = seatSkillPaths({ rigId: h.rigId, logicalId: "test.c", runtime: "claude-code" });
    ensureSeatSkillPlugin(seat);
    const src = join(root, "src", "queue-handoff", "SKILL.md");
    const file = join(seat.skillsRoot, "queue-handoff", "SKILL.md");
    for (const path of [src, file]) { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, "skill\n"); }
    recordSeatSkillWrite(seat.skillsRoot, file, src, "skill\n");
    const result = await h.run();
    // Down removed it; restore put it back from the record and wrote the plugin again, before the session was created.
    expect(readFileSync(file, "utf8")).toBe("skill\n");
    expect(existsSync(seat.pluginManifestPath)).toBe(true);
    expect(h.created[0]).toMatchObject({ [PLUGIN_ENV]: seat.pluginDir });
    expect(JSON.stringify(result)).toContain("put back 1 skill file(s) for test.c");
  });

  it("rig down then restore (native resume): a skill that follows its source comes back with today's bytes, before its session starts", async () => {
    const src = join(root, "src", "infra-review");
    let seen: string | undefined;
    const h = restoreHarness([], undefined, { seatSkillSelection: async () => ({ ok: true, selection: { selected: new Set(["infra-review"]), following: [{ id: "infra-review", source: src }] } }) });
    const seat = seatSkillPaths({ rigId: h.rigId, logicalId: "test.c", runtime: "claude-code" });
    ensureSeatSkillPlugin(seat);
    const file = join(seat.skillsRoot, "infra-review", "SKILL.md");
    for (const path of [join(src, "SKILL.md"), file]) { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, "v1\n"); }
    recordSeatSkillWrite(seat.skillsRoot, file, join(src, "SKILL.md"), "v1\n");
    recordSeatSkillFollowing(seat.skillsRoot, "infra-review", src);
    // axiom-maths/skills moved on while the seat was down.
    writeFileSync(join(src, "SKILL.md"), "v2\n");
    const created = h.created;
    const push = created.push.bind(created);
    created.push = (...envs) => { seen = existsSync(file) ? readFileSync(file, "utf8") : "missing"; return push(...envs); };
    const result = await h.run();
    expect(seen).toBe("v2\n");
    expect(JSON.stringify(result)).toContain("Restore: test.c follows its skills' sources (on_restore: follow_source): refreshed infra-review");
    expect(JSON.stringify(result)).not.toContain("not substituted");
  });

  it("restore (fresh-primed): a seat started fresh by `rig up --existing --fresh` gets its continuity notice armed too (#3579)", async () => {
    const armed: string[] = [];
    const h = restoreHarness([], undefined, { fresh: true, realFs: true, armContinuity: async (_rig, nodeId) => { armed.push(nodeId); return null; } });
    const out = await h.run();
    expect(out.ok, JSON.stringify(out)).toBe(true);
    const nodes = out.ok ? out.result.nodes : [];
    expect(nodes[0]!.status).toBe("fresh-primed");
    expect(armed).toEqual([nodes[0]!.nodeId]);
  });

  it("restore: a continuity notice that can't be armed is a warning on the restore, never a failure of the seat (#3579)", async () => {
    const h = restoreHarness([], undefined, { fresh: true, realFs: true, armContinuity: async () => "continuity policy was not re-armed: spec unreadable" });
    const out = await h.run();
    expect(out.ok && out.result.nodes[0]!.status).toBe("fresh-primed");
    expect(JSON.stringify(out)).toContain("continuity policy was not re-armed: spec unreadable");
    const thrown = restoreHarness([], undefined, { fresh: true, realFs: true, armContinuity: async () => { throw new Error("boom"); } });
    const second = await thrown.run();
    expect(second.ok && second.result.nodes[0]!.status).toBe("fresh-primed");
    expect(JSON.stringify(second)).toContain("continuity policy was not armed for test.c: boom");
  });

  it("restore (native resume): when today's selection can't be read, the seat keeps its saved skills and the restore says why", async () => {
    const src = join(root, "src", "infra-review");
    const h = restoreHarness([], undefined, { seatSkillSelection: async () => ({ ok: false, reason: "agent.yaml not found" }) });
    const seat = seatSkillPaths({ rigId: h.rigId, logicalId: "test.c", runtime: "claude-code" });
    ensureSeatSkillPlugin(seat);
    const file = join(seat.skillsRoot, "infra-review", "SKILL.md");
    for (const path of [join(src, "SKILL.md"), file]) { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, "v1\n"); }
    recordSeatSkillWrite(seat.skillsRoot, file, join(src, "SKILL.md"), "v1\n");
    recordSeatSkillFollowing(seat.skillsRoot, "infra-review", src);
    const result = await h.run();
    expect(readFileSync(file, "utf8")).toBe("v1\n");
    expect(h.created).toHaveLength(1);
    expect(JSON.stringify(result)).toContain("Restore: test.c keeps its saved skills: today's selection can't be read (agent.yaml not found)");
  });

  it("fresh restore does not replay a following skill that today's selection removed", async () => {
    const src = join(root, "src", "infra-review");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "SKILL.md"), "old skill\n");
    const h = restoreHarness([{ category: "skill", effectiveId: "infra-review", absolutePath: src, onRestore: "follow_source" }], undefined,
      { fresh: true, realFs: true, seatSkillSelection: async () => ({ ok: true, selection: { selected: new Set(), following: [] } }) });
    const seat = seatSkillPaths({ rigId: h.rigId, logicalId: "test.c", runtime: "claude-code" });
    ensureSeatSkillPlugin(seat);
    const file = join(seat.skillsRoot, "infra-review", "SKILL.md");
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "old skill\n");
    recordSeatSkillWrite(seat.skillsRoot, file, join(src, "SKILL.md"), "old skill\n");
    recordSeatSkillFollowing(seat.skillsRoot, "infra-review", src);
    const result = await h.run();
    expect(result).toMatchObject({ ok: true, result: { nodes: [{ status: "fresh-primed" }] } });
    expect(h.projected).not.toContain("infra-review");
    expect(existsSync(file)).toBe(false);
  });

  it("fresh restore, end to end: a startup-file skill the person edited is kept through the real startup install", async () => {
    const src = join(root, "src-fresh", "orient", "SKILL.md");
    mkdirSync(join(src, ".."), { recursive: true });
    writeFileSync(src, "orient\n");
    const file = { path: "skills/orient/SKILL.md", absolutePath: src, ownerRoot: join(root, "src-fresh"), deliveryHint: "skill_install", required: false, appliesOn: ["fresh_start", "restore"] };
    const h = restoreHarness([], undefined, { fresh: true, files: [file], realFs: true });
    const seat = seatSkillPaths({ rigId: h.rigId, logicalId: "test.c", runtime: "claude-code" });
    ensureSeatSkillPlugin(seat);
    const target = join(seat.skillsRoot, "orient", "SKILL.md");
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, "orient\n");
    recordSeatSkillWrite(seat.skillsRoot, target, src, "orient\n");
    writeFileSync(target, "someone's edit\n");
    const result = await h.run();
    expect(readFileSync(target, "utf8")).toBe("someone's edit\n");
    // A fresh relaunch rolls up as partially_restored by design (no conversation resumed); the seat itself succeeded.
    expect(result).toMatchObject({ ok: true, result: { rigResult: "partially_restored", nodes: [{ logicalId: "test.c", status: "fresh-primed" }] } });
    expect(JSON.stringify((result as { result: { nodes: unknown[] } }).result.nodes)).not.toContain('"error"');
    expect(JSON.stringify(result)).toContain(`kept ${target}`);
  }, 30_000);

  it("#3245 fresh restore, end to end, with launch.claude_sideload off: the seat is sent its skill list, and no plugin folder", async () => {
    const h = restoreHarness([], undefined, { fresh: true, realFs: true });
    const seat = seatSkillPaths({ rigId: h.rigId, logicalId: "test.c", runtime: "claude-code" });
    ensureSeatSkillPlugin(seat);
    const body = "---\nname: review\ndescription: Use to review a change.\n---\n\nReview it.\n";
    const src = join(root, "src-review", "review", "SKILL.md"), file = join(seat.skillsRoot, "review", "SKILL.md");
    for (const path of [src, file]) { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, body); }
    recordSeatSkillWrite(seat.skillsRoot, file, src, body);
    const result = await sideloadOff(() => h.run());
    expect(result).toMatchObject({ ok: true, result: { nodes: [{ logicalId: "test.c", status: "fresh-primed" }] } });
    expect(h.created[0]).not.toHaveProperty(PLUGIN_ENV);
    const sent = JSON.stringify([...vi.mocked(h.tmux.sendText).mock.calls, ...vi.mocked(h.tmux.sendShellCommand).mock.calls]);
    expect(sent).toContain("These are files to read, not Claude Code skills");
    expect(sent).toContain(join(seat.skillsRoot, "review", "SKILL.md"));
  }, 30_000);

  it("#3245 restore (native resume) with launch.claude_sideload off types nothing into the conversation, and names where the list is", async () => {
    const h = restoreHarness([], undefined, { realFs: true });
    const seat = seatSkillPaths({ rigId: h.rigId, logicalId: "test.c", runtime: "claude-code" });
    ensureSeatSkillPlugin(seat);
    const body = "---\nname: review\ndescription: Use to review a change.\n---\n\nReview it.\n";
    const src = join(root, "src-review", "review", "SKILL.md"), file = join(seat.skillsRoot, "review", "SKILL.md");
    for (const path of [src, file]) { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, body); }
    recordSeatSkillWrite(seat.skillsRoot, file, src, body);
    const result = await sideloadOff(() => h.run());
    expect(JSON.stringify(result)).toContain(`claude_sideload_off: the resumed conversation isn't sent this seat's skill list; it's in ${seat.catalogPath}`);
    expect(readFileSync(seat.catalogPath, "utf8")).toContain("These are files to read, not Claude Code skills");
    expect(JSON.stringify(vi.mocked(h.tmux.sendText).mock.calls)).not.toContain("files to read");
  }, 30_000);

  it("#3245 fresh restore with launch.claude_sideload off sends no skill list whose path is a link out of the seat's storage", async () => {
    const h = restoreHarness([], undefined, { fresh: true, realFs: true });
    const seat = seatSkillPaths({ rigId: h.rigId, logicalId: "test.c", runtime: "claude-code" });
    ensureSeatSkillPlugin(seat);
    const body = "---\nname: review\ndescription: Use to review a change.\n---\n\nReview it.\n";
    const src = join(root, "src-review", "review", "SKILL.md"), file = join(seat.skillsRoot, "review", "SKILL.md");
    for (const path of [src, file]) { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, body); }
    recordSeatSkillWrite(seat.skillsRoot, file, src, body);
    const outside = join(root, "outside-secret.md");
    writeFileSync(outside, "not the seat's to send\n");
    symlinkSync(outside, seat.catalogPath);
    const result = await sideloadOff(() => h.run());
    expect(JSON.stringify(result)).toContain(`seat_catalog_refused: ${seat.catalogPath}`);
    const sent = JSON.stringify([...vi.mocked(h.tmux.sendText).mock.calls, ...vi.mocked(h.tmux.sendShellCommand).mock.calls]);
    expect(sent).not.toContain("not the seat's to send");
    expect(sent).not.toContain(seat.catalogPath);
  }, 30_000);

  it("#3245 legacy restore (native resume, no pod) with launch.claude_sideload off types nothing into the conversation either", async () => {
    const h = restoreHarness([], undefined, { realFs: true, legacy: true });
    const seat = seatSkillPaths({ rigId: h.rigId, logicalId: "test.c", runtime: "claude-code" });
    ensureSeatSkillPlugin(seat);
    const body = "---\nname: review\ndescription: Use to review a change.\n---\n\nReview it.\n";
    const src = join(root, "src-review", "review", "SKILL.md"), file = join(seat.skillsRoot, "review", "SKILL.md");
    for (const path of [src, file]) { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, body); }
    recordSeatSkillWrite(seat.skillsRoot, file, src, body);
    const result = await sideloadOff(() => h.run());
    // The fixture's pane fails the restore's process check afterwards; startup has run by then.
    expect(JSON.stringify(result)).toContain("Exact native session resumed");
    expect(JSON.stringify(result)).toContain(`claude_sideload_off: the resumed conversation isn't sent this seat's skill list; it's in ${seat.catalogPath}`);
    expect(JSON.stringify([...vi.mocked(h.tmux.sendText).mock.calls, ...vi.mocked(h.tmux.sendShellCommand).mock.calls])).not.toContain("files to read");
  }, 30_000);

  it("#3245 fresh restore with the setting on sends no skill list: the seat loads its skills from its plugin", async () => {
    const h = restoreHarness([], undefined, { fresh: true, realFs: true });
    const seat = seatSkillPaths({ rigId: h.rigId, logicalId: "test.c", runtime: "claude-code" });
    ensureSeatSkillPlugin(seat);
    const body = "---\nname: review\ndescription: Use to review a change.\n---\n\nReview it.\n";
    const src = join(root, "src-review", "review", "SKILL.md"), file = join(seat.skillsRoot, "review", "SKILL.md");
    for (const path of [src, file]) { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, body); }
    recordSeatSkillWrite(seat.skillsRoot, file, src, body);
    await h.run();
    expect(h.created[0]).toMatchObject({ [PLUGIN_ENV]: seat.pluginDir });
    const sent = JSON.stringify([...vi.mocked(h.tmux.sendText).mock.calls, ...vi.mocked(h.tmux.sendShellCommand).mock.calls]);
    expect(sent).not.toContain("this seat's skills");
  }, 30_000);

  it("fresh restore, end to end: a file whose recorded source changed comes back as the copy the seat had, never today's bytes", async () => {
    const src = join(root, "src-fresh2", "orient", "SKILL.md");
    mkdirSync(join(src, ".."), { recursive: true });
    writeFileSync(src, "orient\n");
    const file = { path: "skills/orient/SKILL.md", absolutePath: src, ownerRoot: join(root, "src-fresh2"), deliveryHint: "skill_install", required: false, appliesOn: ["fresh_start", "restore"] };
    const h = restoreHarness([], undefined, { fresh: true, files: [file], realFs: true });
    const seat = seatSkillPaths({ rigId: h.rigId, logicalId: "test.c", runtime: "claude-code" });
    ensureSeatSkillPlugin(seat);
    const target = join(seat.skillsRoot, "orient", "SKILL.md");
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, "orient\n");
    recordSeatSkillWrite(seat.skillsRoot, target, src, "orient\n");
    // The source changes before rig down (inside run): down keeps the copy the restore can no longer rebuild.
    writeFileSync(src, "today's bytes\n");
    const result = await h.run();
    expect(readFileSync(target, "utf8")).toBe("orient\n");
    expect(result).toMatchObject({ ok: true, result: { rigResult: "partially_restored", nodes: [{ logicalId: "test.c", status: "fresh-primed" }] } });
    expect(JSON.stringify((result as { result: { nodes: unknown[] } }).result.nodes)).not.toContain('"error"');
    expect(JSON.stringify(result)).not.toContain("today's bytes");
  }, 30_000);

  it("fresh restore, end to end: a missing file whose recorded source has changed isn't put back with today's bytes", async () => {
    const src = join(root, "src-fresh2", "orient", "SKILL.md");
    mkdirSync(join(src, ".."), { recursive: true });
    writeFileSync(src, "orient\n");
    const file = { path: "skills/orient/SKILL.md", absolutePath: src, ownerRoot: join(root, "src-fresh2"), deliveryHint: "skill_install", required: false, appliesOn: ["fresh_start", "restore"] };
    const h = restoreHarness([], undefined, { fresh: true, files: [file], realFs: true });
    const seat = seatSkillPaths({ rigId: h.rigId, logicalId: "test.c", runtime: "claude-code" });
    ensureSeatSkillPlugin(seat);
    const target = join(seat.skillsRoot, "orient", "SKILL.md");
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, "orient\n");
    recordSeatSkillWrite(seat.skillsRoot, target, src, "orient\n");
    // The copy goes missing (someone removed it) and the source changes before the restore.
    rmSync(target);
    writeFileSync(src, "today's bytes\n");
    const result = await h.run();
    expect(existsSync(target)).toBe(false);
    expect(result).toMatchObject({ ok: true, result: { rigResult: "partially_restored", nodes: [{ logicalId: "test.c", status: "fresh-primed" }] } });
    expect(JSON.stringify((result as { result: { nodes: unknown[] } }).result.nodes)).not.toContain('"error"');
    expect(JSON.stringify(result)).toContain(`${target} not installed again: its recorded source is gone or has changed`);
  }, 30_000);

  it("restore: a seat whose saved selection doesn't include the plugin doesn't get it, and keeps its own list", async () => {
    const none = restoreHarness([{ category: "plugin", absolutePath: "/elsewhere" }]);
    await none.run();
    expect(none.created).toHaveLength(1);
    expect(none.created[0]).not.toHaveProperty(PLUGIN_ENV);
    const own = restoreHarness([], { [PLUGIN_ENV]: OWN_LIST });
    await own.run();
    expect(own.created[0]).toMatchObject({ [PLUGIN_ENV]: OWN_LIST });
  });

  // A restore launches each seat from its saved selection and runs no rig preflight, so the warning a launch gives a Claude
  // seat whose profile selects no openrig-core (rigspec-preflight.test.ts) isn't part of a restore. The seat comes back
  // with its saved selection as it was: nothing is added to it.
  it("restore: a saved selection without the plugin comes back as saved, and the restore gives no openrig-core warning", async () => {
    const saved = restoreHarness([{ category: "plugin", absolutePath: "/elsewhere" }]);
    const result = await saved.run();
    expect(saved.created).toHaveLength(1);
    expect(saved.created[0]).not.toHaveProperty(PLUGIN_ENV);
    expect(JSON.stringify(result)).not.toContain("OpenRig's operating skills");
  });

  // The lost-host exercise: the snapshot was taken under /old-home, and the daemon now runs with its home at `root`.
  it("restore onto a moved home: a plugin selected under the OpenRig home is the running home's, and the seat gets it", async () => {
    const { vendored } = vendoredPlugins(root);
    vi.stubEnv("OPENRIG_HOME", root);
    try {
      const moved = restoreHarness([{ category: "plugin", resourcePath: "openrig-home:plugins/openrig-core",
        sourcePath: "/old-home/opt/openrig/daemon/specs/agents/shared", absolutePath: "/old-home/.openrig/plugins/openrig-core" }]);
      await moved.run();
      expect(moved.created).toHaveLength(1);
      expect(moved.created[0]).toMatchObject({ [PLUGIN_ENV]: vendored });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// A handover successor is a respawned pane in the seat's tmux session. This runs the real SeatHandoverService on an
// isolated tmux server (a per-run -L socket, stopped with kill-server at the end) and reads what each
// successor pane's shell has in its environment, at the moment a real harness would be typed into it.
describe("handover successor, on a real tmux server", () => {
  const pexec = promisify(execFile);
  const SOCK = tmuxFixtureName("coreplug");
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  delete cleanEnv.TMUX;
  // A test run from inside a seat that loads the plugin must not hand its own plugin variables to the tmux server under test.
  delete cleanEnv.CLAUDE_CODE_PLUGIN_DIRS;
  delete cleanEnv.OPENRIG_SEAT_PROJECT_DIR;
  delete cleanEnv.OPENRIG_SEAT_LAUNCH_DIR;
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const exec = async (cmd: string): Promise<string> => {
    const safe = cmd.startsWith("tmux ") ? `tmux -L ${SOCK} ${cmd.slice(5)}` : cmd;
    return (await pexec("sh", ["-c", safe], { env: cleanEnv })).stdout;
  };
  const tmux = (a: string) => exec(`tmux ${a}`);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const available = (() => { try { execFileSync("sh", ["-c", "command -v tmux"], { env: cleanEnv, stdio: "ignore" }); return true; } catch { return false; } })();
  const scratch = mkdtempSync(join(tmpdir(), "coreplug-handover-"));
  afterAll(async () => {
    // The adapter starts this server as a bare `tmux -D`, which tmux runs with exit-empty off: it outlives its last
    // session, and only kill-server ends it.
    // tmux() always adds -L ${SOCK}, so this stops this block's private server and no other.
    await tmux("kill-server").catch(() => {});
    rmSync(scratch, { recursive: true, force: true });
  });

  async function paneEnviron(pane: string, tag: string): Promise<Record<string, string>> {
    const file = join(scratch, `${tag}.env`);
    await tmux(`send-keys -t ${q(pane)} -l -- ${q(`env > ${q(file)}.part && mv ${q(file)}.part ${q(file)}`)}`);
    await tmux(`send-keys -t ${q(pane)} Enter`);
    // A successor pane's new shell can take seconds to start on a loaded runner: 5 s wasn't enough on macOS CI, where the
    // file wasn't there yet and the read failed with ENOENT. Wait up to 20 s, and say what the pane shows if it never writes.
    for (let i = 0; i < 200 && !existsSync(file); i++) await sleep(100);
    if (!existsSync(file)) {
      const screen = await tmux(`capture-pane -p -t ${q(pane)}`).catch((error: unknown) => `(capture failed: ${String(error)})`);
      throw new Error(`pane ${pane} (${tag}) didn't write its environment within 20 s; it shows:\n${screen}`);
    }
    const out: Record<string, string> = {};
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const eq = line.indexOf("=");
      if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
    }
    return out;
  }

  let lastHandover: { result: Awaited<ReturnType<SeatHandoverService["handover"]>>; pane: string; catalogPath: string } | undefined;
  async function successorEnviron(rigName: string, saved: unknown[], seatSkills = false, movedTo?: string,
    handover: <T>(fn: () => Promise<T>) => Promise<T> = (fn) => fn()): Promise<Record<string, string>> {
    const { pluginsDir, vendored } = vendoredPlugins(scratch);
    const seat = `dev-impl@${rigName}`;
    const db = createDb(); db.pragma("foreign_keys = ON"); migrate(db, ALL_MIGRATIONS);
    try {
      const rigRepo = new RigRepository(db), sessionRegistry = new SessionRegistry(db);
      const discoveryRepo = new DiscoveryRepository(db), eventBus = new EventBus(db);
      const rig = rigRepo.createRig(rigName);
      const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", cwd: scratch });
      const skillPaths = seatSkillPaths({ rigId: rig.id, logicalId: "dev.impl", runtime: "claude-code" });
      if (seatSkills) ensureSeatSkillPlugin(skillPaths);
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, '[]', '[]', 'claude-code')")
        .run(node.id, JSON.stringify(saved.map((p) => p === "vendored" ? { category: "plugin", absolutePath: vendored } : p)));
      const adapter = new TmuxAdapter(exec);
      const launcher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: adapter, pluginsDir });
      const launched = await launcher.launchNode(rig.id, "dev.impl", { sessionName: seat, cwd: scratch });
      expect(launched.ok).toBe(true);
      await sleep(300);
      const pane = (await tmux(`list-panes -t ${q(seat)} -F '#{pane_id}'`)).trim();
      await tmux(`send-keys -t ${q(pane)} -l -- ${q("trap 'exit 0' TERM")}`);
      await tmux(`send-keys -t ${q(pane)} Enter`);
      await sleep(200);
      sessionRegistry.updateStartupStatus(sessionRegistry.getSessionsForRig(rig.id)[0]!.id, "ready", new Date("2026-08-07T09:00:00Z").toISOString());
      // `rig seat set-cwd`: the seat's next launch, here its successor, starts in the new folder.
      if (movedTo) { mkdirSync(movedTo, { recursive: true }); expect(rigRepo.setNodeCwd(node.id, movedTo, scratch)).toBe(true); }
      // The successor's environment is read where a real harness is launched, before the restore packet is typed. Then a
      // stand-in for its agent (`cat`) takes the pane: OpenRig types no packet into a successor's bare shell, which would
      // run its lines as commands (on a system whose banner names commands such as `brew`, they consumed later keys).
      let successor: Record<string, string> | undefined;
      const runtime = {
        runtime: "claude-code",
        async launchHarness(binding: { tmuxSession: string | null; tmuxPane: string | null }) {
          const target = binding.tmuxPane ?? binding.tmuxSession!;
          successor = await paneEnviron(target, rigName);
          await tmux(`send-keys -t ${q(target)} -l -- ${q("stty -echo 2>/dev/null; cat")}`);
          await tmux(`send-keys -t ${q(target)} Enter`);
          for (let i = 0; i < 200 && (await tmux(`display-message -p -t ${q(target)} '#{pane_current_command}'`)).trim() !== "cat"; i++) await sleep(100);
          return { ok: true, resumeToken: "tok", resumeType: "claude_id" };
        },
        async checkReady() { return { ready: true }; },
      };
      const service = new SeatHandoverService({
        db, rigRepo, sessionRegistry, discoveryRepo, eventBus,
        tmuxAdapter: adapter, runtimeAdapters: { "claude-code": runtime as never }, pluginsDir,
        predecessorRecapResolver: () => ({ recap: [], recordPath: join(scratch, "none.jsonl") }),
        readinessTimeoutMs: 3000, sleep,
      });
      const result = await handover(() => service.handover({ seatRef: seat, reason: "context ~85%", source: "fresh", operator: "orch@seat" }));
      expect(result.ok, (result as { message?: string }).message).toBe(true);
      await sleep(300);
      lastHandover = { result, pane: await tmux(`capture-pane -p -J -S -200 -t ${q(seat)}`), catalogPath: skillPaths.catalogPath };
      return successor!;
    } finally {
      db.close();
    }
  }

  it.runIf(available)("has the vendored plugin when the seat selected it and nothing when it didn't", async () => {
    const { vendored } = vendoredPlugins(scratch);
    const selecting = await successorEnviron("coreplug-yes", ["vendored"]);
    expect(selecting[PLUGIN_ENV]).toBe(vendored);
    expect(selecting[SEAT_PROJECT_DIR_ENV]).toBe(scratch); // the seat's launch project, for the plugin's hooks
    const other = await successorEnviron("coreplug-no", [{ category: "plugin", absolutePath: "/elsewhere" }]);
    expect(other).not.toHaveProperty(PLUGIN_ENV);
    expect(other).not.toHaveProperty(SEAT_PROJECT_DIR_ENV);
    // #3328: the successor's launch folder, whether or not the seat selected the plugin.
    expect(selecting[SEAT_LAUNCH_DIR_ENV]).toBe(scratch);
    expect(other[SEAT_LAUNCH_DIR_ENV]).toBe(scratch);
  }, 90_000);

  it.runIf(available)("#3328: a successor launched after the seat's folder changed carries the new folder, not its predecessor's", async () => {
    const moved = join(scratch, "moved seat");
    const env = await successorEnviron("launchdir-moved", [], false, moved);
    expect(env[SEAT_LAUNCH_DIR_ENV]).toBe(moved);
  }, 90_000);

  it.runIf(available)("#3245: has no plugin folder when launch.claude_sideload is turned off after the predecessor started with it on", async () => {
    // The predecessor's launch left the variable in the seat's tmux session environment, which the respawned pane starts from.
    const env = await successorEnviron("coreplug-flip", ["vendored"], false, undefined, sideloadOff);
    expect((await tmux(`show-environment -t ${q("dev-impl@coreplug-flip")} ${PLUGIN_ENV}`)).trim()).toBe(`-${PLUGIN_ENV}`);
    expect(env).not.toHaveProperty(PLUGIN_ENV);
  }, 90_000);

  it.runIf(available)("#3245: has no plugin folder with launch.claude_sideload off, though the seat selected the plugin and keeps skills", async () => {
    const { vendored } = vendoredPlugins(scratch);
    const coreSkill = join(vendored, "skills", "refocusing", "SKILL.md");
    mkdirSync(dirname(coreSkill), { recursive: true });
    writeFileSync(coreSkill, "---\nname: refocusing\ndescription: Use when a long-running agent may have lost the outcome.\n---\n\nRefocus.\n");
    try {
      const env = await sideloadOff(() => successorEnviron("coreplug-off", ["vendored"], true));
      expect(env).not.toHaveProperty(PLUGIN_ENV);
      expect(env).not.toHaveProperty(SEAT_PROJECT_DIR_ENV);
      const { result, pane, catalogPath } = lastHandover!;
      // The handover names what the successor doesn't get, as a launch does: core's hooks, and no activity relay at all,
      // since the seat's saved selection has no claude_activity_hooks.
      expect(result.ok && result.result.launchAdditionNotes).toEqual(expect.arrayContaining([
        expect.stringContaining("claude_sideload_off: openrig-core isn't loaded"),
        expect.stringContaining("claude_sideload_off: this seat's profile doesn't select claude_activity_hooks"),
      ]));
      // Its first turn points to the skill list, which names core's skill where the vendored plugin keeps it.
      expect(readFileSync(catalogPath, "utf8")).toContain(`Read before you use it: \`${coreSkill}\``);
      expect(readFileSync(catalogPath, "utf8")).toContain("OpenRig's openrig-core plugin isn't loaded in this session (launch.claude_sideload is off), so its refocus and compaction-restore hooks don't run here.");
      expect(pane).toContain(catalogPath);
    } finally {
      rmSync(join(vendored, "skills"), { recursive: true, force: true });
    }
  }, 90_000);

  it.runIf(available)("#3245: rewrites the router a predecessor started with the setting on, so the successor reads it as a file", async () => {
    const { vendored } = vendoredPlugins(scratch);
    const coreSkill = join(vendored, "skills", "refocusing", "SKILL.md");
    mkdirSync(dirname(coreSkill), { recursive: true });
    writeFileSync(coreSkill, "---\nname: refocusing\ndescription: Use when a long-running agent may have lost the outcome.\n---\n\nRefocus.\n");
    try {
      await successorEnviron("coreplug-router", ["vendored"], true, undefined, sideloadOff);
      const router = join(dirname(lastHandover!.catalogPath), "plugin", "skills", "openrig-seat-router", "SKILL.md");
      expect(readFileSync(router, "utf8")).toContain("This file and the skills it lists are files to read, not Claude Code skills");
      expect(readFileSync(router, "utf8")).toContain(coreSkill);
    } finally {
      rmSync(join(vendored, "skills"), { recursive: true, force: true });
    }
  }, 90_000);

  it.runIf(available)("has the seat's own skill plugin, the same storage as its predecessor's", async () => {
    const { vendored } = vendoredPlugins(scratch);
    const env = await successorEnviron("seatskill-yes", ["vendored"], true);
    const [core, seat] = (env[PLUGIN_ENV] ?? "").split(":");
    expect(core).toBe(vendored);
    expect(seat).toMatch(/\/state\/seats\/[^/]+\/dev\.impl\/claude-code\/plugin$/);
    expect(existsSync(join(seat!, ".claude-plugin", "plugin.json"))).toBe(true);
  }, 90_000);
});

// A Claude seat with a permission mode starts through ClaudeManagedLaunch, whose command is `/usr/bin/env -i`: it keeps only
// the keys it lists and forwards the names a seat declared from the pane shell. A seat that selected the plugin has the
// variable in its pane and on that list (the launch puts it there with the seat's declared env), so it reaches Claude
// through the managed launch with no change to that command. These run the command in a real shell and read back what a
// fake claude process was left with.
describe.skipIf(process.platform === "win32")("the managed (env -i) Claude launch", () => {
  const exec = promisify(execFile);
  const cleanup: Array<() => void> = [];
  afterEach(() => { for (const f of cleanup.splice(0)) f(); });

  function fixture(opts: { memberEnv?: object; sessionKeys?: string; saved?: unknown[]; seatSkills?: boolean }) {
    const root = mkdtempSync(join(tmpdir(), "managed-plugin-dirs-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const bin = join(root, "bin"), home = join(root, "home"), cwd = join(root, "work");
    for (const dir of [bin, home, cwd]) mkdirSync(dir);
    writeFileSync(join(bin, "claude"), `#!/bin/sh
if [ "$1" = --help ]; then printf '%s\\n' '--permission-mode <mode> (choices: "auto", "default")'; exit 0; fi
printf '{"PLUGIN_DIRS":"%s","LEAKED":"%s","PROJECT":"%s","NODE":"%s"}' "\${CLAUDE_CODE_PLUGIN_DIRS-absent}" "\${LEAKED-absent}" "\${OPENRIG_SEAT_PROJECT_DIR-absent}" "\${OPENRIG_NODE-absent}"
`);
    chmodSync(join(bin, "claude"), 0o700);
    const db = new Database(":memory:"); cleanup.push(() => { db.close(); });
    db.exec(`CREATE TABLE rigs(id TEXT, env_json TEXT);
      CREATE TABLE nodes(id TEXT, rig_id TEXT, logical_id TEXT, runtime TEXT, cwd TEXT, env_json TEXT);
      CREATE TABLE bindings(id TEXT, node_id TEXT, tmux_session TEXT, tmux_pane TEXT);
      CREATE TABLE occupant_tenures(node_id TEXT, generation_uuid TEXT, generation_ordinal INTEGER);
      CREATE TABLE node_startup_context(node_id TEXT, projection_entries_json TEXT);`);
    const { pluginsDir, vendored } = vendoredPlugins(root);
    if (opts.saved) db.prepare("INSERT INTO node_startup_context VALUES ('node', ?)").run(JSON.stringify(opts.saved.map((p) => p === "vendored" ? { category: "plugin", absolutePath: vendored } : p)));
    db.prepare("INSERT INTO rigs VALUES ('rig', NULL)").run();
    db.prepare("INSERT INTO nodes VALUES ('node', 'rig', 'dev.impl', 'claude-code', ?, ?)").run(cwd, opts.memberEnv ? JSON.stringify(opts.memberEnv) : null);
    const seatSkillDir = opts.seatSkills ? (() => {
      const paths = seatSkillPaths({ rigId: "rig", logicalId: "dev.impl", runtime: "claude-code" });
      ensureSeatSkillPlugin(paths);
      cleanup.push(() => rmSync(paths.root, { recursive: true, force: true }));
      return paths.pluginDir;
    })() : undefined;
    db.exec("INSERT INTO bindings VALUES ('b', 'node', 'seat@rig', '%1'); INSERT INTO occupant_tenures VALUES ('node', 'gen', 1)");
    // The tmux session variable the launch records: the names the seat's declared environment holds.
    const managed = new RealManagedLaunch(db, { PATH: `${bin}:/usr/bin:/bin`, HOME: home }, {},
      async (_session, key) => key === SEAT_ENV_KEYS_VAR ? opts.sessionKeys : undefined, pluginsDir);
    const run = async (command: string, paneEnv: Record<string, string>) => {
      const { stdout } = await exec("/bin/sh", ["-c", command], { env: { PATH: "/usr/bin:/bin", ...paneEnv }, timeout: 5000 });
      return JSON.parse(stdout) as Record<string, string>;
    };
    return { managed, run, vendored, seatSkillDir };
  }
  const target = { nodeId: "node", session: "seat@rig", pane: "%1" };
  const launch = async (f: ReturnType<typeof fixture>, claudeSideload?: boolean) =>
    (await f.managed.prepare({ ...target, ...(claudeSideload !== undefined ? { claudeSideload } : {}) }, "auto")).command(["--permission-mode", "auto"]);

  it("gives a seat that selected the plugin the vendored plugin from its pane, and nothing else the pane holds", async () => {
    const vendored = "/v/plugins/openrig-core";
    // What NodeLauncher hands such a seat: the variable and the list naming it.
    const vars = withCorePlugin({}, vendored);
    const f = fixture({ sessionKeys: PLUGIN_ENV });
    const seen = await f.run(await launch(f), { ...vars, LEAKED: "should-not-pass" });
    expect(seen).toEqual({ PLUGIN_DIRS: vendored, LEAKED: "absent", PROJECT: "absent", NODE: "absent" });
  });

  it("#3245: forwards no plugin folder for a launch with launch.claude_sideload off, whatever the pane holds", async () => {
    const f = fixture({ memberEnv: { [PLUGIN_ENV]: OWN_LIST }, sessionKeys: PLUGIN_ENV, saved: ["vendored"], seatSkills: true });
    const seen = await f.run(await launch(f, false), { [PLUGIN_ENV]: `${OWN_LIST}:${f.vendored}` });
    expect(seen).toEqual({ PLUGIN_DIRS: "absent", LEAKED: "absent", PROJECT: "absent", NODE: "absent" });
    // The launch's own value decides, whatever the setting says by the time it runs.
    const on = await sideloadOff(async () => f.run(await launch(f, true), { [PLUGIN_ENV]: `${OWN_LIST}:${f.vendored}` }));
    expect(on.PLUGIN_DIRS).toBe(`${OWN_LIST}:${f.vendored}`);
  });

  it("gives a seat that declared its own list the composed list, once", async () => {
    const f = fixture({ memberEnv: { [PLUGIN_ENV]: OWN_LIST }, sessionKeys: PLUGIN_ENV });
    const seen = await f.run(await launch(f), { [PLUGIN_ENV]: `${OWN_LIST}:/v/openrig-core` });
    expect(seen.PLUGIN_DIRS).toBe(`${OWN_LIST}:/v/openrig-core`);
  });

  it("forwards a seat's own skill plugin from its pane, even when its session's name list predates the variable", async () => {
    for (const sessionKeys of [undefined, "FOO"]) {
      const f = fixture({ sessionKeys, seatSkills: true });
      const seen = await f.run(await launch(f), { [PLUGIN_ENV]: f.seatSkillDir!, LEAKED: "should-not-pass" });
      expect(seen, String(sessionKeys)).toEqual({ PLUGIN_DIRS: f.seatSkillDir, LEAKED: "absent", PROJECT: "absent", NODE: "absent" });
    }
  });

  it("gives a handover successor the plugin even when its tmux session's name list predates the plugin variable", async () => {
    // The session was created before the daemon was upgraded: its OPENRIG_SEAT_ENV_KEYS lacks the name (or is absent), while the
    // respawned pane's shell has the variable. The seat's saved plugin selection is what says to forward it.
    for (const sessionKeys of [undefined, "FOO"]) {
      const f = fixture({ sessionKeys, saved: ["vendored"] });
      const seen = await f.run(await launch(f), { [PLUGIN_ENV]: f.vendored, [SEAT_PROJECT_DIR_ENV]: "/seat/project", [SEAT_NODE_ENV]: process.execPath, LEAKED: "should-not-pass" });
      expect(seen, String(sessionKeys)).toEqual({ PLUGIN_DIRS: f.vendored, LEAKED: "absent", PROJECT: "/seat/project", NODE: process.execPath });
    }
  });

  it("does not forward the variable for a seat whose saved selection lacks the plugin, even from an old session list", async () => {
    const f = fixture({ sessionKeys: undefined, saved: [{ category: "plugin", absolutePath: "/elsewhere" }] });
    expect((await f.run(await launch(f), { [PLUGIN_ENV]: "/from/the/shell" })).PLUGIN_DIRS).toBe("absent");
  });

  it("changes nothing for a seat that didn't select the plugin, whatever its pane shell happens to hold", async () => {
    const f = fixture({});
    const command = await launch(f);
    expect(command).not.toContain(PLUGIN_ENV);
    const seen = await f.run(command, { [PLUGIN_ENV]: "/from/the/shell", [SEAT_PROJECT_DIR_ENV]: "/from/the/shell" });
    expect(seen.PLUGIN_DIRS).toBe("absent");
    expect(seen.PROJECT).toBe("absent");
  });
});

describe("the plugin's activity relay", () => {
  const relayPath = require.resolve("../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs");
  let server: Server;
  let posts: Array<{ url: string; body: string }>;
  let port: number;
  let project: string;
  let settingsRelay: string; // the copy of the relay OpenRig puts in a seat's state, as settings.local.json names it

  beforeEach(async () => {
    posts = [];
    project = mkdtempSync(join(tmpdir(), "claude-core-relay-"));
    mkdirSync(join(project, ".claude"), { recursive: true });
    settingsRelay = join(project, "state", "claude-activity-hooks", "activity-relay.cjs");
    mkdirSync(join(settingsRelay, ".."), { recursive: true });
    copyFileSync(relayPath, settingsRelay);
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => { posts.push({ url: req.url ?? "", body }); res.end("{}"); });
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    port = (server.address() as { port: number }).port;
  });
  afterEach(async () => { await new Promise<void>((ok) => server.close(() => ok())); rmSync(project, { recursive: true, force: true }); });

  const settingsWithRelay = (events: string[]) => JSON.stringify({
    hooks: Object.fromEntries(events.map((e) => [e, [{ hooks: [{ type: "command", command: `node '${settingsRelay}'` }] }]])),
  });

  function run(payload: Record<string, unknown>, args: string[] = [], extraEnv: Record<string, string> = {}): Promise<void> {
    return new Promise((done, fail) => {
      const child = spawn(process.execPath, [relayPath, ...args], {
        env: { PATH: process.env.PATH ?? "", OPENRIG_SESSION_NAME: "dev-claude@rig", OPENRIG_NODE_ID: "node-1", OPENRIG_RUNTIME: "claude-code",
          OPENRIG_URL: `http://127.0.0.1:${port}`, OPENRIG_ACTIVITY_HOOK_TOKEN: "tok", CLAUDE_PROJECT_DIR: project, ...extraEnv },
        stdio: ["pipe", "ignore", "ignore"],
      });
      child.on("error", fail);
      child.on("close", () => done());
      sendHookInput(child, JSON.stringify(payload), fail);
    });
  }

  it("reports as the plugin's copy when the seat has no settings relay (the resource is optional)", async () => {
    await run({ hook_event_name: "UserPromptSubmit", session_id: "s-1" }, ["--from-plugin"]);
    expect(posts.map((p) => p.url)).toEqual(["/api/activity/hooks"]);
    writeFileSync(join(project, ".claude", "settings.local.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] } }));
    await run({ hook_event_name: "UserPromptSubmit", session_id: "s-1" }, ["--from-plugin"]);
    expect(posts).toHaveLength(2);
  });

  it("reports a session start and its identity as the plugin's copy when nothing registers the settings relay", async () => {
    await run({ hook_event_name: "SessionStart", session_id: "s-1", source: "startup" }, ["--from-plugin"]);
    expect(posts.map((p) => p.url)).toEqual(["/api/activity/hooks", "/api/activity/hooks"]);
  });

  it("stays quiet as the plugin's copy for exactly the events the settings relay is registered for", async () => {
    writeFileSync(join(project, ".claude", "settings.local.json"), settingsWithRelay(["SessionStart", "UserPromptSubmit"]));
    await run({ hook_event_name: "SessionStart", session_id: "s-1", source: "startup" }, ["--from-plugin"]);
    await run({ hook_event_name: "UserPromptSubmit", session_id: "s-1" }, ["--from-plugin"]);
    expect(posts).toEqual([]);
    await run({ hook_event_name: "Stop", session_id: "s-1" }, ["--from-plugin"]);
    expect(posts.map((p) => p.url)).toEqual(["/api/activity/hooks"]);
  });

  // #3416: the settings relay OpenRig writes now starts with `exec`; one written by an earlier version doesn't.
  it.each(["", "exec "])("deduplicates a pinned settings interpreter with no Node on PATH (prefix %j)", async prefix => {
    const quote = (value: string) => "'" + value.replace(/'/g, `'"'"'`) + "'";
    writeFileSync(join(project, ".claude", "settings.local.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{
      type: "command", command: `${prefix}${quote(process.execPath)} ${quote(settingsRelay)}`,
    }] }] } }));
    await run({ hook_event_name: "Stop" }, ["--from-plugin"], { PATH: "" });
    expect(posts).toEqual([]);
  });

  it.each(["missing", "nonexecutable", "directory"])("reports from the plugin when the pinned settings interpreter is %s", async kind => {
    const executable = join(project, "node");
    if (kind === "nonexecutable") { writeFileSync(executable, "not executable"); chmodSync(executable, 0o600); }
    if (kind === "directory") mkdirSync(executable);
    writeFileSync(join(project, ".claude", "settings.local.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{
      type: "command", command: `'${executable}' '${settingsRelay}'`,
    }] }] } }));
    await run({ hook_event_name: "Stop" }, ["--from-plugin"], { PATH: "" });
    expect(posts.map(p => JSON.parse(p.body))).toEqual([expect.objectContaining({ hookEvent: "Stop" })]);
  });

  it("does not suppress the plugin for a legacy bare-node command under a PATH without Node", async () => {
    writeFileSync(join(project, ".claude", "settings.local.json"), settingsWithRelay(["Stop"]));
    await run({ hook_event_name: "Stop" }, ["--from-plugin"], { PATH: "" });
    expect(posts.map(p => JSON.parse(p.body))).toEqual([expect.objectContaining({ hookEvent: "Stop" })]);
  });

  it("reports when the settings relay's group has a matcher, since that group may not run for this event", async () => {
    const withMatcher = (matcher: string) => JSON.stringify({ hooks: { SessionStart: [{ matcher, hooks: [{ type: "command", command: `node '${settingsRelay}'` }] }] } });
    writeFileSync(join(project, ".claude", "settings.local.json"), withMatcher("resume"));
    await run({ hook_event_name: "SessionStart", session_id: "s-1", source: "startup" }, ["--from-plugin"]);
    expect(posts.length).toBeGreaterThan(0);
    posts = [];
    for (const unrestricted of ["", "*"]) {
      writeFileSync(join(project, ".claude", "settings.local.json"), withMatcher(unrestricted));
      await run({ hook_event_name: "SessionStart", session_id: "s-1", source: "startup" }, ["--from-plugin"]);
    }
    expect(posts).toEqual([]);
  });

  it("reports when a settings command only mentions the relay path, since it may not be OpenRig's relay", async () => {
    for (const command of [`node wrapper.cjs '${settingsRelay}'`, `node 'x' '${settingsRelay}'`, `bash -c 'node ${settingsRelay}'`]) {
      writeFileSync(join(project, ".claude", "settings.local.json"),
        JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command }] }] } }));
      await run({ hook_event_name: "UserPromptSubmit", session_id: "s-1" }, ["--from-plugin"]);
    }
    expect(posts).toHaveLength(3);
  });

  it("reports when the settings entry names a relay script that isn't there or isn't the relay", async () => {
    writeFileSync(join(project, ".claude", "settings.local.json"), settingsWithRelay(["UserPromptSubmit"]));
    // As OpenRig wrote it, the entry silences the plugin's run.
    await run({ hook_event_name: "UserPromptSubmit", session_id: "s-1" }, ["--from-plugin"]);
    expect(posts).toEqual([]);
    // The script is gone: that entry reports nothing, so the plugin must.
    rmSync(settingsRelay);
    await run({ hook_event_name: "UserPromptSubmit", session_id: "s-1" }, ["--from-plugin"]);
    expect(posts).toHaveLength(1);
    // A no-op at the path, and an older copy of the relay, are not this script either.
    for (const content of ["// does nothing\n", readFileSync(relayPath, "utf8") + "\n// an older copy\n"]) {
      writeFileSync(settingsRelay, content);
      await run({ hook_event_name: "UserPromptSubmit", session_id: "s-1" }, ["--from-plugin"]);
    }
    expect(posts).toHaveLength(3);
  });

  it("reports when the settings file can't be read, so an unreadable file never leaves a seat silent", async () => {
    writeFileSync(join(project, ".claude", "settings.local.json"), "{ not json");
    await run({ hook_event_name: "UserPromptSubmit", session_id: "s-1" }, ["--from-plugin"]);
    expect(posts).toHaveLength(1);
  });

  it("always reports as the settings copy, the same script started without --from-plugin", async () => {
    writeFileSync(join(project, ".claude", "settings.local.json"), settingsWithRelay(["UserPromptSubmit"]));
    await run({ hook_event_name: "UserPromptSubmit", session_id: "s-1" });
    expect(posts.map((p) => p.url)).toEqual(["/api/activity/hooks"]);
  });

  it("is started with --from-plugin by every Claude and every Codex manifest entry", () => {
    const hookRoot = join(relayPath, "..", "..");
    const commands = (file: string): string[] => {
      const hooks = JSON.parse(readFileSync(join(hookRoot, file), "utf8")).hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>;
      return Object.values(hooks).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command))).filter((c) => c.includes("activity-relay.cjs"));
    };
    expect(commands("claude.json").length).toBeGreaterThan(0);
    expect(commands("claude.json").every((c) => c.endsWith(" --from-plugin"))).toBe(true);
    expect(commands("codex.json").length).toBeGreaterThan(0);
    expect(commands("codex.json").every((c) => c.endsWith(" --from-plugin"))).toBe(true);
  });
});

// A Claude started from inside a seat (its shell, its Bash tool) inherits the seat's environment and so loads the plugin.
// The plugin's seat effects act only when Claude's fixed CLAUDE_PROJECT_DIR is the seat's launch project
// (OPENRIG_SEAT_PROJECT_DIR); the hook's moving cwd is never compared. These run each hook script as Claude would.
describe("the plugin's seat effects stay inside the seat's project", () => {
  const scripts = join(import.meta.dirname, "../assets/plugins/openrig-core");
  const roots: string[] = [];
  afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

  function world() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "seat-boundary-")));
    roots.push(root);
    const seat = join(root, "seat"), nested = join(root, "nested"), sub = join(seat, "sub");
    for (const d of [seat, nested, sub]) mkdirSync(d, { recursive: true });
    symlinkSync(seat, join(root, "seat-link"));
    // The CLAUDE_PROJECT_DIR / OPENRIG_SEAT_PROJECT_DIR pairs, and whether the seat's effects should run.
    const cases: Array<{ label: string; claude: string | undefined; launch: string | undefined; acts: boolean }> = [
      { label: "the same folder", claude: seat, launch: seat, acts: true },
      { label: "a trailing slash", claude: `${seat}/`, launch: seat, acts: true },
      { label: "a symlink to the folder", claude: join(root, "seat-link"), launch: seat, acts: true },
      { label: "a path with a dot segment", claude: `${seat}/./`, launch: seat, acts: true },
      { label: "a nested Claude in another project", claude: nested, launch: seat, acts: false },
      { label: "a nested Claude in a folder under the seat's", claude: sub, launch: seat, acts: false },
      { label: "no launch project (an older or manual launch)", claude: nested, launch: undefined, acts: true },
      { label: "no CLAUDE_PROJECT_DIR", claude: undefined, launch: seat, acts: true },
    ];
    return { root, seat, nested, sub, cases };
  }
  const envFor = (c: { claude?: string; launch?: string }, base: Record<string, string>) => {
    const env: Record<string, string> = { PATH: process.env.PATH ?? "", ...base };
    if (c.claude !== undefined) env.CLAUDE_PROJECT_DIR = c.claude;
    if (c.launch !== undefined) env.OPENRIG_SEAT_PROJECT_DIR = c.launch;
    return env;
  };

  it("the activity relay posts and records the first-launch marker only inside the seat's project, whatever the hook's cwd", async () => {
    const w = world();
    const posts: string[] = [];
    const server = createServer((req, res) => { req.on("data", () => {}); req.on("end", () => { posts.push(req.url ?? ""); res.end("{}"); }); });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const port = (server.address() as { port: number }).port;
    try {
      for (const c of w.cases) {
        posts.length = 0;
        const tmp = join(w.root, `tmp-${c.label.replace(/\W+/g, "-")}`);
        mkdirSync(tmp);
        const out = await new Promise<void>((done, fail) => {
          const child = spawn(process.execPath, [join(scripts, "hooks/scripts/activity-relay.cjs")], {
            env: envFor(c, { TMPDIR: tmp, OPENRIG_SESSION_NAME: "dev-claude@rig", OPENRIG_NODE_ID: "n1", OPENRIG_RUNTIME: "claude-code",
              OPENRIG_OCCUPANT_GENERATION: "gen-1", OPENRIG_RESUME_LAUNCH: "resume-1",
              OPENRIG_URL: `http://127.0.0.1:${port}`, OPENRIG_ACTIVITY_HOOK_TOKEN: "tok" }),
            stdio: ["pipe", "ignore", "ignore"],
          });
          child.on("error", fail); child.on("close", () => done());
          // The hook's cwd has moved into a subfolder; that must not matter either way.
          sendHookInput(child, JSON.stringify({ hook_event_name: "SessionStart", session_id: "s-1", source: "startup", cwd: w.sub }), fail);
        });
        void out;
        const markers = readdirSync(tmp).filter((n) => n.startsWith("openrig-resume-launch-"));
        expect(posts.length > 0, c.label).toBe(c.acts);
        expect(markers.length > 0, `${c.label}: marker`).toBe(c.acts);
      }
    } finally {
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  });

  it("the compaction hooks (PreCompact, the restore bridge) and refocus write nothing outside the seat's project", () => {
    const w = world();
    for (const c of w.cases) {
      const home = join(w.root, `home-${c.label.replace(/\W+/g, "-")}`);
      const out = join(home, "out");
      mkdirSync(out, { recursive: true });
      const transcript = join(home, "transcript.jsonl");
      writeFileSync(transcript, `${JSON.stringify({ sessionId: "s-1", cwd: w.seat, message: { role: "user", content: "x" } })}\n`);
      const base = { OPENRIG_HOME: home, HOME: home, OPENRIG_SESSION_NAME: "seat@rig", OPENRIG_COMPACTION_OUT_ROOT: out, OPENRIG_REFOCUS_ENABLED: "1" };
      const markers = join(home, "compaction", "restore-pending");

      // PreCompact writes the restore-pending marker.
      spawnSync(process.execPath, [join(scripts, "skills/claude-compaction-restore/scripts/precompact-hook.mjs")], {
        input: JSON.stringify({ hook_event_name: "PreCompact", session_id: "s-1", cwd: w.sub, transcript_path: transcript }),
        encoding: "utf8", env: envFor(c, base), timeout: 20_000,
      });
      expect(existsSync(join(markers, "seat@rig.json")), `${c.label}: PreCompact marker`).toBe(c.acts);

      // The bridge delivers a marker once. Give it one to deliver.
      mkdirSync(markers, { recursive: true });
      const markerFile = join(markers, "seat@rig.json");
      const planted = { sessionName: "seat@rig", outputDir: "/packet" };
      writeFileSync(markerFile, JSON.stringify(planted));
      const bridge = spawnSync(process.execPath, [join(scripts, "hooks/scripts/compaction-restore-bridge.cjs")], {
        input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s-1", cwd: w.sub }),
        encoding: "utf8", env: envFor(c, base), timeout: 10_000,
      });
      expect(bridge.stdout.includes("/packet"), `${c.label}: bridge delivery`).toBe(c.acts);
      expect(JSON.parse(readFileSync(markerFile, "utf8")).deliveryCount !== undefined, `${c.label}: bridge marker`).toBe(c.acts);

      // Refocus keeps due-state per seat and session.
      spawnSync(process.execPath, [join(scripts, "hooks/scripts/refocus.cjs"), "--runtime", "claude"], {
        input: JSON.stringify({ hook_event_name: "PostCompact", session_id: "s-1", cwd: w.sub, transcript_path: transcript }),
        encoding: "utf8", env: envFor(c, base), timeout: 10_000,
      });
      expect(existsSync(join(home, "refocus")), `${c.label}: refocus state`).toBe(c.acts);
    }
  });

  it("keeps one copy of the boundary check in the five scripts that have it", () => {
    const files = ["hooks/scripts/activity-relay.cjs", "hooks/scripts/compaction-restore-bridge.cjs", "hooks/scripts/refocus.cjs",
      "skills/claude-compaction-restore/scripts/precompact-hook.mjs", "hooks/scripts/permission-answer.cjs"];
    const block = (file: string) => {
      const text = readFileSync(join(scripts, file), "utf8");
      const start = text.indexOf("// --- seat project boundary");
      const end = text.indexOf("// --- end seat project boundary ---");
      expect(start, file).toBeGreaterThanOrEqual(0);
      expect(end, file).toBeGreaterThan(start);
      return text.slice(start, end);
    };
    const first = block(files[0]!);
    for (const file of files.slice(1)) expect(block(file), file).toBe(first);
    // The disk's own letter case, not the case a path was typed in (see the macOS test below).
    expect(first).toContain("fs.realpathSync.native(");
    expect(first).not.toMatch(/fs\.realpathSync\(/);
  });

  // macOS volumes are case-insensitive by default, and Claude's CLAUDE_PROJECT_DIR carries the case the disk has while a
  // seat's folder may be written in another case. fs.realpathSync keeps the typed case; fs.realpathSync.native gives the
  // disk's. Runs only where that is true (a case-insensitive volume on darwin); skipped everywhere else.
  it.skipIf(process.platform !== "darwin")("treats a case-variant spelling of the seat's folder as the same project (macOS)", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "seat-case-")));
    roots.push(root);
    const seat = join(root, "Seat-Project");
    mkdirSync(seat);
    const variant = join(root, "seat-project");
    if (!existsSync(variant)) return; // a case-sensitive volume: the two names are different folders, nothing to prove
    const posts: string[] = [];
    const server = createServer((req, res) => { req.on("data", () => {}); req.on("end", () => { posts.push(req.url ?? ""); res.end("{}"); }); });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const port = (server.address() as { port: number }).port;
    const post = (launch: string, claude: string) => new Promise<void>((done, fail) => {
      const child = spawn(process.execPath, [join(scripts, "hooks/scripts/activity-relay.cjs")], {
        env: { PATH: process.env.PATH ?? "", OPENRIG_SESSION_NAME: "dev-claude@rig", OPENRIG_NODE_ID: "n1", OPENRIG_RUNTIME: "claude-code",
          OPENRIG_URL: `http://127.0.0.1:${port}`, OPENRIG_ACTIVITY_HOOK_TOKEN: "tok", OPENRIG_SEAT_PROJECT_DIR: launch, CLAUDE_PROJECT_DIR: claude },
        stdio: ["pipe", "ignore", "ignore"],
      });
      child.on("error", fail); child.on("close", () => done());
      sendHookInput(child, JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s-1" }), fail);
    });
    try {
      await post(seat, variant); // the launch folder as typed, Claude's value in the disk's (here: the other) case
      await post(variant, seat);
      expect(posts).toHaveLength(2);
    } finally {
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  });
});
