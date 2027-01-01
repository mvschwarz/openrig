// A managed Codex seat leaves the person's conversation plugin (openrig@openrig-app) out of its own process: that plugin
// brings the team's replies into the person's conversation, and loaded in a seat its hook review stops the seat at
// startup. The launch override is added only when the seat's Codex home names the plugin, and nothing is written.
import { describe, expect, it, vi } from "vitest";
import { mockShellCommand } from "./helpers/shell-command-mock.js";
import { CodexRuntimeAdapter, type CodexAdapterFsOps } from "../src/adapters/codex-runtime-adapter.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { compileRoleMcp, type RoleMcpReader } from "../src/domain/role-mcp.js";
import { parse } from "smol-toml";
import {
  CODEX_CONVERSATION_PLUGIN_OFF, codexConversationPluginPlan, codexHonoursPluginOverride, type CodexVisibleLayer,
} from "../src/domain/codex-core-plugin-install.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { provenCodexResume } from "./helpers/codex-resume-proof.js";

const OFF = " -c 'plugins.openrig@openrig-app.enabled=false'";
const NAMED = '[marketplaces.openrig-app]\nsource_type = "local"\nsource = "/opt/openrig/plugins/openrig-codex"\n\n'
  + '[plugins."openrig@openrig-app"]\nenabled = true\n\n[plugins."openrig-core@openrig"]\nenabled = true\n';
const CORE_ONLY = '[plugins."openrig-core@openrig"]\nenabled = true\n';

function layer(content: string | null, name = "user config", managed = false): CodexVisibleLayer {
  const base = { name, path: `/x/${name}`, ...(managed ? { managed: true } : {}) };
  return content === null ? { ...base, state: "absent" } : { ...base, state: "read", content };
}
const SUPPORTED = { value: "0.171.0" };

function mockTmux(overrides?: Partial<TmuxAdapter>): TmuxAdapter {
  return mockShellCommand({
    sendText: vi.fn(async () => ({ ok: true as const })),
    hasSession: vi.fn(async () => true),
    getPaneCommand: vi.fn(async () => "codex"),
    capturePaneContent: vi.fn(async () => "OpenAI Codex (v0.0.0)\n› Ask Codex to do anything"),
    createSession: vi.fn(async () => ({ ok: true as const })),
    killSession: vi.fn(async () => ({ ok: true as const })),
    listSessions: vi.fn(async () => []),
    listWindows: vi.fn(async () => []),
    listPanes: vi.fn(async () => []),
    sendKeys: vi.fn(async () => ({ ok: true as const })),
    getPanePid: vi.fn(async () => null),
    ...overrides,
  } as unknown as TmuxAdapter);
}

/** `unreadable`: paths that exist but can't be read. */
function mockFs(files: Record<string, string>, unreadable: string[] = []): CodexAdapterFsOps & { _store: Record<string, string> } {
  const store: Record<string, string> = { ...files };
  for (const path of unreadable) store[path] = "";
  return {
    readFile: (p: string) => { if (unreadable.includes(p)) throw new Error("EACCES: permission denied"); if (p in store) return store[p]!; throw new Error(`Not found: ${p}`); },
    writeFile: (p: string, c: string) => { store[p] = c; },
    exists: (p: string) => p in store,
    mkdirp: () => {},
    listFiles: (dir: string) => Object.keys(store).filter((k) => k.startsWith(dir + "/")).map((k) => k.slice(dir.length + 1)),
    _store: store,
  } as CodexAdapterFsOps & { _store: Record<string, string> };
}

function binding(overrides: Partial<NodeBinding> = {}): NodeBinding {
  return { id: "b1", nodeId: "n1", tmuxSession: "r01-qa", tmuxWindow: null, tmuxPane: null,
    cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: "/project", ...overrides };
}

function adapter(files: Record<string, string>, extra: Partial<ConstructorParameters<typeof CodexRuntimeAdapter>[0]> = {}, unreadable: string[] = []) {
  const tmux = (extra.tmux as TmuxAdapter | undefined) ?? mockTmux();
  const fsOps = mockFs(files, unreadable);
  const codex = new CodexRuntimeAdapter({ tmux, fsOps, codexHome: "/codex-home", codexSystemConfigDir: "/codex-system",
    listProcesses: () => [], sleep: async () => {}, resolveManagedConfigSettings: async () => ({ enabled: false, codexVersion: "0.171.0" }), ...extra });
  return { codex, tmux, fsOps, sent: () => (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[1] as string) };
}

describe("what a managed launch does about the conversation plugin", () => {
  it("leaves it out when any file Codex loads names it, a profile table or a managed file included, and says nothing more on a supported Codex", () => {
    expect(codexConversationPluginPlan([layer(null, "system config"), layer(NAMED)], SUPPORTED)).toEqual({ off: true, notes: [] });
    expect(codexConversationPluginPlan([layer('[plugins."openrig@openrig-app"]\nenabled = false\n', "system config")], SUPPORTED).off).toBe(true);
    expect(codexConversationPluginPlan([layer('[profiles.work.plugins."openrig@openrig-app"]\nenabled = true\n')], SUPPORTED).off).toBe(true);
  });

  it("says nothing and adds nothing when the plugin is plainly absent, whatever the version", () => {
    for (const files of [[layer(CORE_ONLY)], [layer(null)], [layer('[plugins."openrig@other"]\nenabled = true\n')],
      [layer('[hooks.state."openrig@openrig-app:hooks/codex.json:session_start:0:0"]\nenabled = false\n')]]) {
      expect(codexConversationPluginPlan(files, {})).toEqual({ off: false, notes: [] });
    }
  });

  it("names a file it couldn't read or parse that could enable the plugin where the flag doesn't reach, and refuses nothing", () => {
    const unread: CodexVisibleLayer = { name: "user config", path: "/x/user", state: "unreadable", reason: "EACCES" };
    const absent = codexConversationPluginPlan([unread], SUPPORTED);
    expect(absent.off).toBe(false);
    expect(absent.notes).toEqual([expect.stringContaining("OpenRig couldn't read /x/user (EACCES), so it can't tell whether that file enables your conversation plugin openrig@openrig-app")]);
    expect(codexConversationPluginPlan([layer("[plugins\nbroken")], SUPPORTED).notes[0]).toContain("OpenRig couldn't read /x/user config (");
    // With the flag passed, a plain unread file can't outrank it; an unread managed file can.
    expect(codexConversationPluginPlan([layer(NAMED), unread], SUPPORTED)).toEqual({ off: true, notes: [] });
    const managedUnread = codexConversationPluginPlan([layer(NAMED), { ...unread, path: "/x/managed", managed: true }], SUPPORTED);
    expect(managedUnread.notes).toEqual([expect.stringContaining("OpenRig couldn't read /x/managed (EACCES)")]);
  });

  it("says Codex's managed config outranks the flag when it enables the plugin, and still passes the flag", () => {
    const plan = codexConversationPluginPlan([layer(NAMED), layer('[plugins."openrig@openrig-app"]\nenabled = true\n', "managed", true)], SUPPORTED);
    expect(plan.off).toBe(true);
    expect(plan.notes).toEqual([expect.stringContaining("Codex's managed config /x/managed enables your conversation plugin openrig@openrig-app, and it outranks launch flags")]);
    expect(codexConversationPluginPlan([layer(NAMED), layer('[plugins."openrig@openrig-app"]\nenabled = false\n', "managed", true)], SUPPORTED).notes).toEqual([]);
  });

  it("says when the Codex version is unknown or unreadable, and when it's older than 0.151.0", () => {
    for (const version of [{}, { error: "codex --version failed" }, { value: "codex-cli" }]) {
      const plan = codexConversationPluginPlan([layer(NAMED)], version);
      expect(plan.off).toBe(true);
      expect(plan.notes).toEqual([expect.stringContaining("OpenRig couldn't read this seat's Codex version")]);
    }
    expect(codexConversationPluginPlan([layer(NAMED)], { error: "codex --version failed" }).notes[0]).toContain("(codex --version failed)");
    expect(codexConversationPluginPlan([layer(NAMED)], { value: "0.150.1" }).notes).toEqual([
      expect.stringContaining("Codex 0.150.1 can't leave your conversation plugin openrig@openrig-app out of this seat (that needs Codex 0.151.0 or later)")]);
  });

  it("keeps the key unquoted with .enabled, the form Codex's dot-splitting override parser targets", () => {
    expect(CODEX_CONVERSATION_PLUGIN_OFF).toBe("plugins.openrig@openrig-app.enabled=false");
  });

  it("the override reaches plugin loading from Codex 0.151.0", () => {
    for (const v of ["0.151.0", "0.153.4", "0.171.0", "0.174.0", "1.0.0", " 0.164.0\n"]) expect(codexHonoursPluginOverride(v), v).toBe(true);
    for (const v of ["0.150.1", "0.126.0", "codex-cli", ""]) expect(codexHonoursPluginOverride(v), v).toBe(false);
  });
});

describe("a managed Codex launch leaves the conversation plugin out", () => {
  it("the first staged Codex launch uses the target role selection", async () => {
    const entries = [{ category: "runtime_resource" as const, effectiveId: "role:target", sourceSpec: "role", sourcePath: "/fixture",
      resourcePath: "tools.json", absolutePath: "/fixture/tools.json", resourceType: "mcp_servers", classification: "safe_projection" as const }];
    const f = adapter({ "/codex-home/config.toml": CORE_ONLY }, { roleMcp: (_node, runtime, selected) => selected === entries
      ? compileRoleMcp({ text: JSON.stringify({ mcpServers: { docs: { type: "stdio", command: "target-fixture" } } }), resourceId: "role:target", runtime })
      : { args: [], warnings: [] } });
    expect(await f.codex.launchHarness(binding({ roleMcpEntries: entries }), { name: "r01-qa" })).toMatchObject({ ok: true });
    expect(f.sent().join(" ")).toContain("target-fixture");
  });

  it.each(["fresh", "resume", "fork", "legacy", "inplace"])("role MCP overrides reach %s without changing native configuration", async mode => {
    const proof = provenCodexResume("history-id");
    const roleMcp: RoleMcpReader = (node, runtime) => {
      expect(node).toBe("n1");
      return compileRoleMcp({ text: JSON.stringify({ mcpServers: { docs: { type: "stdio", command: "fixture-docs", env_vars: ["DOCS_TOKEN"] } } }),
        resourceId: "role:lead", runtime });
    };
    const tmux = mockTmux({ getPanePid: proof.getPanePid });
    const f = adapter({ "/codex-home/config.toml": CORE_ONLY }, { tmux, roleMcp,
      listProcesses: proof.listProcesses, readResumeEvidence: proof.readResumeEvidence, readThreadIdByPid: () => "child-id" });
    const before = { ...f.fsOps._store };
    const legacy = new CodexResumeAdapter(tmux, { roleMcp, sleep: async () => {} });
    const result = mode === "legacy"
      ? await legacy.resume("r01-qa", "codex_id", "history-id", "/project", undefined, undefined, undefined,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "n1")
      : mode === "inplace"
        ? await f.codex.buildResumeCommand(binding(), { name: "r01-qa", resumeToken: "history-id", preview: true })
        : await f.codex.launchHarness(binding(), { name: "r01-qa",
          ...(mode === "resume" ? { resumeToken: "history-id" } : {}),
          ...(mode === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent-id", pendingIdAllowed: true } } : {}) });
    const command = "command" in result ? result.command : f.sent().join(" ");
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    const configs = (command.match(/'mcp_servers\.[^']+'/g) ?? []).map(text => parse(text.slice(1, -1)));
    expect(configs).toHaveLength(1);
    expect(Object.values(configs[0]?.mcp_servers ?? {})).toEqual([
      { command: "fixture-docs", env_vars: ["DOCS_TOKEN"], enabled: true },
    ]);
    expect(f.fsOps._store).toEqual(before);
    expect(result.warnings?.join(" ")).toContain("not verified");
  });
  it("fresh: adds the override right after OpenRig's operational flags, and writes nothing", async () => {
    const { codex, sent, fsOps } = adapter({ "/codex-home/config.toml": NAMED });
    const result = await codex.launchHarness(binding(), { name: "dev-qa@test-rig" });
    expect(result.ok).toBe(true);
    expect(sent()[0]).toContain(`'-c' 'check_for_update_on_startup=false'${OFF} -c 'approvals_reviewer="user"' -c 'allow_login_shell=false'`);
    expect(sent()[0]).not.toContain("openrig-core@openrig");
    expect(fsOps._store["/codex-home/config.toml"]).toBe(NAMED);
    expect(result.ok && result.warnings).toBeFalsy();
  });

  it("fork and resume compose the same override", async () => {
    const forked = adapter({ "/codex-home/config.toml": NAMED });
    await forked.codex.launchHarness(binding(), { name: "dev-qa@test-rig", forkSource: { kind: "native_id", value: "parent-thread-id" } });
    expect(forked.sent()[0]).toMatch(/ codex .*-c 'plugins\.openrig@openrig-app\.enabled=false'.* fork /);

    const proof = provenCodexResume("sess-456");
    const tmux = mockTmux({ getPanePid: proof.getPanePid });
    const resumed = new CodexRuntimeAdapter({ tmux, fsOps: mockFs({ "/codex-home/config.toml": NAMED }), codexHome: "/codex-home",
      codexSystemConfigDir: "/codex-system", listProcesses: proof.listProcesses as never, readResumeEvidence: proof.readResumeEvidence });
    const result = await resumed.launchHarness(binding(), { name: "dev-qa@test-rig", resumeToken: "sess-456" });
    expect(result.ok).toBe(true);
    const command = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls[0]![1] as string;
    expect(command).toMatch(/ codex .*-c 'plugins\.openrig@openrig-app\.enabled=false'.* resume 'sess-456'/);
  });

  it("adds nothing when the Codex home doesn't name it, so a person without the plugin sees no change", async () => {
    const { codex, sent } = adapter({ "/codex-home/config.toml": CORE_ONLY });
    await codex.launchHarness(binding(), { name: "dev-qa@test-rig" });
    expect(sent()[0]).not.toContain("openrig@openrig-app");
  });

  it("reads the Codex home the seat runs in: its own CODEX_HOME, not the default one", async () => {
    const seatHome = (id: string) => id === "n1" ? "/seat-home" : undefined;
    const own = adapter({ "/codex-home/config.toml": NAMED, "/seat-home/config.toml": CORE_ONLY }, { seatHome });
    const ownResult = await own.codex.launchHarness(binding(), { name: "dev-qa@test-rig" });
    expect(ownResult.ok, JSON.stringify(ownResult)).toBe(true);
    expect(own.sent()[0]).toContain("CODEX_HOME='/seat-home'");
    expect(own.sent()[0]).not.toContain("openrig@openrig-app");

    const ownNamed = adapter({ "/codex-home/config.toml": CORE_ONLY, "/seat-home/config.toml": NAMED }, { seatHome });
    await ownNamed.codex.launchHarness(binding(), { name: "dev-qa@test-rig" });
    expect(ownNamed.sent()[0]).toContain(OFF);
  });

  it("counts the system config Codex reads too", async () => {
    const { codex, sent } = adapter({ "/codex-system/config.toml": NAMED });
    await codex.launchHarness(binding(), { name: "dev-qa@test-rig" });
    expect(sent()[0]).toContain(OFF);
  });

  it("on a Codex older than 0.151.0 still passes it, and says the seat may stop at the plugin's hook review", async () => {
    const { codex } = adapter({ "/codex-home/config.toml": NAMED },
      { resolveManagedConfigSettings: async () => ({ enabled: false, codexVersion: "0.150.1" }) });
    const result = await codex.launchHarness(binding(), { name: "dev-qa@test-rig" });
    expect(result.ok && result.warnings).toEqual([expect.stringContaining(
      "Codex 0.150.1 can't leave your conversation plugin openrig@openrig-app out of this seat (that needs Codex 0.151.0 or later)")]);

    const current = adapter({ "/codex-home/config.toml": NAMED },
      { resolveManagedConfigSettings: async () => ({ enabled: false, codexVersion: "0.171.0" }) });
    const ok = await current.codex.launchHarness(binding(), { name: "dev-qa@test-rig" });
    expect(ok.ok && ok.warnings).toBeFalsy();
  });
});

describe("which files a launch reads, and what it reports", () => {
  const HOOK_REVIEW = "Hooks need review\n1. Review hooks\n2. Trust all and continue\n3. Continue without trusting";
  const OLD = { resolveManagedConfigSettings: async () => ({ enabled: false, codexVersion: "0.150.1" }) };

  it("reads the selected profile's file and each project .codex/config.toml from cwd up", async () => {
    const profile = adapter({ "/codex-home/config.toml": CORE_ONLY, "/codex-home/work.config.toml": NAMED });
    expect((await profile.codex.conversationPluginOff("/codex-home", { cwd: "/project", profile: "work" })).arg).toBe(OFF);
    expect((await profile.codex.conversationPluginOff("/codex-home", { cwd: "/project" })).arg).toBe("");
    const project = adapter({ "/codex-home/config.toml": CORE_ONLY, "/repo/.codex/config.toml": NAMED });
    expect((await project.codex.conversationPluginOff("/codex-home", { cwd: "/repo/packages/app" })).arg).toBe(OFF);
    expect((await project.codex.conversationPluginOff("/codex-home", { cwd: "/elsewhere" })).arg).toBe("");
  });

  it("a launch says what it couldn't read, and still starts", async () => {
    const { codex, sent } = adapter({}, {}, ["/codex-home/config.toml"]);
    const result = await codex.launchHarness(binding(), { name: "dev-qa@test-rig" });
    expect(result.ok).toBe(true);
    expect(sent()[0]).not.toContain("openrig@openrig-app");
    expect(result.ok && result.warnings).toEqual([expect.stringContaining("OpenRig couldn't read /codex-home/config.toml (EACCES: permission denied)")]);
  });

  it("a launch says when it couldn't read the Codex version, and still passes the flag", async () => {
    for (const resolve of [async () => ({ enabled: false }), async () => { throw new Error("codex --version failed"); }]) {
      const { codex, sent } = adapter({ "/codex-home/config.toml": NAMED }, { resolveManagedConfigSettings: resolve });
      const result = await codex.launchHarness(binding(), { name: "dev-qa@test-rig" });
      expect(sent()[0]).toContain(OFF);
      expect(result.ok && result.warnings).toEqual([expect.stringContaining("OpenRig couldn't read this seat's Codex version")]);
    }
  });

  it("the in-place restart's command carries the notes", async () => {
    const { codex } = adapter({ "/codex-home/config.toml": NAMED }, OLD);
    const built = await codex.buildResumeCommand(binding(), { name: "dev-qa@test-rig", resumeToken: "sess-456",
      running: { networkOverride: false, daemonOptOut: false, nonLoginShell: true, addDirs: [] } });
    expect(built.ok && built.core).toContain(OFF);
    expect(built.ok && built.warnings).toEqual([expect.stringContaining("Codex 0.150.1 can't leave your conversation plugin")]);
  });

  it("a managed resume held at Codex's hook review keeps the notes with the attention it reports", async () => {
    const capture = vi.fn(async () => HOOK_REVIEW);
    const tmux = mockTmux({ capturePaneContent: capture, capturePaneScreen: capture, getPaneCommand: vi.fn(async () => "codex"), getPanePid: vi.fn(async () => 901) });
    const { codex } = adapter({ "/codex-home/config.toml": NAMED }, { ...OLD, tmux });
    const result = await codex.launchHarness(binding(), { name: "dev-qa@test-rig", resumeToken: "sess-456" });
    expect(result).toMatchObject({ ok: false, recovery: "attention_required", gate: "hook_trust_gate" });
    expect((result as { warnings?: string[] }).warnings).toEqual([expect.stringContaining("Codex 0.150.1 can't leave your conversation plugin")]);
  });
});

describe("restore's resume path leaves it out the same way", () => {
  it("asks for the home it resumes in and carries the override and any note", async () => {
    const sendText = vi.fn(async () => ({ ok: true as const }));
    const tmux = mockShellCommand({
      sendText, sendKeys: vi.fn(async () => ({ ok: true as const })),
      getPaneCommand: vi.fn(async () => "codex"),
      capturePaneContent: vi.fn(async () => "OpenAI Codex (v0.0.0)\n› Ask Codex to do anything"),
      createSession: async () => ({ ok: true as const }), killSession: async () => ({ ok: true as const }),
      listSessions: async () => [], listWindows: async () => [], listPanes: async () => [], hasSession: async () => false,
    } as unknown as TmuxAdapter);
    const asked: Array<[string | undefined, { cwd: string; profile?: string }]> = [];
    const resume = new CodexResumeAdapter(tmux, { codexHome: "/codex-home",
      conversationPluginOff: async (home, seat) => { asked.push([home, seat]); return { arg: OFF, notes: ["a note"] }; } });
    const result = await resume.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo");
    expect(asked).toEqual([["/codex-home", { cwd: "/repo" }]]);
    expect(sendText.mock.calls[0]![1]).toContain(`'-c' 'check_for_update_on_startup=false'${OFF}`);
    expect(result.ok && result.warnings).toEqual(["a note"]);
  });

  it("keeps the notes on a resume that stops at Codex's hook review", async () => {
    const review = "Hooks need review\n1. Review hooks\n2. Trust all and continue\n3. Continue without trusting";
    const tmux = mockShellCommand({
      sendText: vi.fn(async () => ({ ok: true as const })), sendKeys: vi.fn(async () => ({ ok: true as const })),
      getPaneCommand: vi.fn(async () => "codex"), capturePaneContent: vi.fn(async () => review),
      createSession: async () => ({ ok: true as const }), killSession: async () => ({ ok: true as const }),
      listSessions: async () => [], listWindows: async () => [], listPanes: async () => [], hasSession: async () => false,
    } as unknown as TmuxAdapter);
    const resume = new CodexResumeAdapter(tmux, { codexHome: "/codex-home", sleep: async () => {}, maxWaitMs: 0,
      conversationPluginOff: async () => ({ arg: OFF, notes: ["a note"] }) });
    const result = await resume.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo");
    expect(result).toMatchObject({ ok: false, warnings: ["a note"] });
  });
});
