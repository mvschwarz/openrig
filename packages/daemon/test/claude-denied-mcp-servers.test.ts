import { describe, expect, it, vi } from "vitest";
import { LegacyRigSpecSchema, RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { ClaudeCodeAdapter, type ClaudeAdapterFsOps } from "../src/adapters/claude-code-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { operationalLaunchArgs } from "../src/adapters/kernel-authority.js";
import { resumedClaudeArguments, sentClaudeDeniedMcpServers } from "../src/domain/claude-continuation-launch.js";

const names = ["claude.ai Gmail", "github"];
const rig = (runtime: string, list: unknown, mcp?: string) => ({
  version: "0.2", name: "denied-test", pods: [{ id: "dev", label: "Dev", members: [
    { id: "claude", agent_ref: "local:agents/claude", profile: "default", runtime, cwd: ".",
      claude_denied_mcp_servers: list, ...(mcp ? { claude_mcp: mcp } : {}) },
  ], edges: [] }],
});
const settings = (args: string[]) => {
  expect(args.filter(arg => arg === "--settings")).toHaveLength(1);
  return JSON.parse(args[args.indexOf("--settings") + 1]!) as Record<string, unknown>;
};

describe("a Claude seat's denied MCP servers", () => {
  it("T1 accepts exact names and keeps their order in the normalised member", () => {
    const raw = rig("claude-code", names);
    expect(RigSpecSchema.validate(raw).valid).toBe(true);
    expect((RigSpecSchema.normalize(raw).pods[0]!.members[0] as unknown as Record<string, unknown>).claudeDeniedMcpServers).toEqual(names);
  });

  it.each([
    ["codex", names, /claude-code/],
    ["claude-code", [], /: expected at least one server name; use --clear-denied-mcp-servers to clear the list$/],
    ["claude-code", "github", /: expected at least one server name; use --clear-denied-mcp-servers to clear the list$/],
    ["claude-code", ["github", ""], /claude_denied_mcp_servers\[1\]: an empty name is not allowed/],
    ["claude-code", [" github"], /whitespace|padding/],
    ["claude-code", [3], /string/],
    ["claude-code", ["git\u0007hub"], /control characters/],
    ["claude-code", ["git\u001fhub"], /control characters/],
    ["claude-code", ["git\u007fhub"], /control characters/],
  ])("T2 refuses invalid list %j", (runtime, list, reason) => {
    const result = RigSpecSchema.validate(rig(runtime as string, list));
    expect(result.valid).toBe(false);
    expect(result.errors.join(" ")).toMatch(/dev\.claude|pods\[0\]\.members\[0\]/);
    expect(result.errors.join(" ")).toMatch(reason as RegExp);
  });

  it("accepts a name with a letter outside ASCII", () => {
    expect(RigSpecSchema.validate(rig("claude-code", ["é"]))).toMatchObject({ valid: true });
  });

  it("T3 advises that claude_mcp none leaves nothing to deny", () => {
    const result = RigSpecSchema.validate(rig("claude-code", names, "none"));
    expect(result.valid).toBe(true);
    expect((result.advisories ?? []).join(" ")).toMatch(/nothing to deny/i);
    expect((RigSpecSchema.validate(rig("claude-code", names)).advisories ?? []).join(" ")).not.toMatch(/nothing to deny/i);
  });

  it.each([
    ["101 names", Array.from({ length: 101 }, (_, index) => `server-${index}`)],
    ["a 201-character name", ["x", "y".repeat(201)]],
    ["a repeated name", ["github", "github"]],
    ["C1 control characters", ["git\u0085hub", "git\u009fhub"]],
  ])("accepts %s and keeps the list exactly as given, through to the launch", (_name, list) => {
    expect(RigSpecSchema.validate(rig("claude-code", list))).toMatchObject({ valid: true });
    expect(RigSpecSchema.normalize(rig("claude-code", list)).pods[0]!.members[0]!.claudeDeniedMcpServers).toEqual(list);
    const sent = operationalLaunchArgs("claude-code", { claudeDeniedMcpServers: list } as never);
    expect(sentClaudeDeniedMcpServers(sent)).toEqual(list);
  });

  it("checks and normalises the list in a rig spec of nodes", () => {
    const spec = (runtime: string, list: unknown, mcp?: string) => ({ schema_version: 1, version: "1.0", name: "denied-test", edges: [],
      nodes: [{ id: "worker", runtime, claude_denied_mcp_servers: list, ...(mcp ? { claude_mcp: mcp } : {}) }] });
    const plain = LegacyRigSpecSchema.validate(spec("claude-code", names));
    expect(plain).toMatchObject({ valid: true });
    expect((plain.advisories ?? []).join(" ")).not.toMatch(/nothing to deny/);
    expect(LegacyRigSpecSchema.normalize(spec("claude-code", names)).nodes[0]!.claudeDeniedMcpServers).toEqual(names);
    expect((LegacyRigSpecSchema.validate(spec("claude-code", names, "none")).advisories ?? []).join(" "))
      .toContain("nodes.worker.claude_denied_mcp_servers: claude_mcp: none starts no MCP servers, so there is nothing to deny");
    const codex = LegacyRigSpecSchema.validate(spec("codex", names));
    expect(codex.valid).toBe(false);
    expect(codex.errors.join(" ")).toContain('nodes.worker.claude_denied_mcp_servers: only valid when runtime is "claude-code"');
    const padded = LegacyRigSpecSchema.validate(spec("claude-code", [" github"]));
    expect(padded.valid).toBe(false);
    expect(padded.errors.join(" ")).toContain("nodes.worker.claude_denied_mcp_servers[0]: leading or trailing whitespace");
  });

  it("T4 composes one settings value beside auto mode and changes no absent-list launch", () => {
    const base = { managedCompaction: true, claudeAutoMode: { soft_deny: ["$defaults"] } };
    const before = operationalLaunchArgs("claude-code", base);
    const after = operationalLaunchArgs("claude-code", { ...base, claudeDeniedMcpServers: names } as never);
    expect(settings(after)).toEqual({ ...settings(before), deniedMcpServers: names.map(serverName => ({ serverName })) });
    // No list: the key is absent, not empty or null.
    expect(settings(before)).not.toHaveProperty("deniedMcpServers");
    expect(before.join(" ")).not.toContain("deniedMcpServers");
  });

  it("T5 replaces and clears the captured list while preserving other settings", () => {
    const launch = { args: ["--settings", JSON.stringify({ keep: true, deniedMcpServers: [{ serverName: "old" }] })], warnings: [] };
    const withList = resumedClaudeArguments(launch, [], "same", undefined, undefined, undefined, undefined, undefined, [], [], names);
    expect(settings(withList)).toEqual({ keep: true, deniedMcpServers: names.map(serverName => ({ serverName })) });
    const cleared = resumedClaudeArguments(launch, [], "same", undefined, undefined, undefined, undefined, undefined, [], [], null);
    expect(settings(cleared)).toEqual({ keep: true });
    const file = { args: ["--settings", "/tmp/foreign-settings.json"], warnings: [] };
    expect(resumedClaudeArguments(file, [], "same", undefined, undefined, undefined, undefined, undefined, [], [], names))
      .toEqual(["--settings", "/tmp/foreign-settings.json", "--resume", "same"]);
    expect(sentClaudeDeniedMcpServers(withList)).toEqual(names);
    expect(sentClaudeDeniedMcpServers(cleared)).toBeNull();
    expect(sentClaudeDeniedMcpServers(file.args)).toBeUndefined();
    // No choice at all (the automatic permission fallback) leaves the captured list as it runs.
    expect(settings(resumedClaudeArguments(launch, [], "same"))).toEqual({ keep: true, deniedMcpServers: [{ serverName: "old" }] });
  });

  it("puts the list in the last of two settings values, and in a new one when there is none", () => {
    const args = (launch: string[], list: string[] | null) =>
      resumedClaudeArguments({ args: launch, warnings: [] }, [], "same", undefined, undefined, undefined, undefined, undefined, [], [], list);
    const two = args(["--settings", JSON.stringify({ first: 1, deniedMcpServers: [{ serverName: "old" }] }), `--settings=${JSON.stringify({ second: 2 })}`], names);
    expect(JSON.parse(two[1]!)).toEqual({ first: 1 });
    expect(JSON.parse(two[2]!.slice("--settings=".length))).toEqual({ second: 2, deniedMcpServers: names.map(serverName => ({ serverName })) });
    expect(sentClaudeDeniedMcpServers(two)).toEqual(names);
    expect(settings(args(["--model", "opus"], names))).toEqual({ deniedMcpServers: names.map(serverName => ({ serverName })) });
    expect(args(["--model", "opus"], null)).toEqual(["--model", "opus", "--resume", "same"]);
  });

  it("reports a sent list as unknown when it isn't a list of server names", () => {
    const value = (deniedMcpServers: unknown) => ["--settings", JSON.stringify({ deniedMcpServers })];
    const github = value([{ serverName: "github" }]);
    expect(sentClaudeDeniedMcpServers(github)).toEqual(["github"]);
    expect(sentClaudeDeniedMcpServers([...github, ...github])).toEqual(["github"]);
    for (const malformed of ["github", {}, ["github"], [null], [{ serverName: 3 }], [{ serverName: "github" }, { serverCommand: ["npx"] }]])
      expect(sentClaudeDeniedMcpServers(value(malformed))).toBeUndefined();
  });

  it("reports the list in the last of several settings values, and unknown only when the last is an unreadable file", () => {
    const value = (settings: unknown) => ["--settings", JSON.stringify(settings)];
    const list = (name: string) => value({ deniedMcpServers: [{ serverName: name }] });
    expect(sentClaudeDeniedMcpServers([...list("github"), ...list("github")])).toEqual(["github"]);
    expect(sentClaudeDeniedMcpServers([...list("github"), ...value({})])).toBeNull();
    expect(sentClaudeDeniedMcpServers([...list("github"), ...list("slack")])).toEqual(["slack"]);
    const file = ["--settings", "/tmp/foreign-settings.json"];
    expect(sentClaudeDeniedMcpServers([...file, ...list("github")])).toEqual(["github"]);
    expect(sentClaudeDeniedMcpServers([...list("github"), ...file])).toBeUndefined();
  });
});

describe("what a launch sends and records for denied MCP servers", () => {
  const drawn = `Claude Code v2.1.310\n${"─".repeat(60)}\n❯ \n${"─".repeat(60)}\n  ⏵⏵ accept edits on (shift+tab to cycle)`;
  const tmux = () => ({
    sendText: vi.fn(async () => ({ ok: true as const })), sendShellCommand: vi.fn(async () => ({ ok: true as const })),
    sendKeys: vi.fn(async () => ({ ok: true as const })), hasSession: async () => true, getPaneCommand: async () => "claude",
    capturePaneContent: async () => drawn, getPanePid: async () => null, setSessionEnv: async () => {},
    createSession: async () => ({ ok: true as const }), killSession: async () => ({ ok: true as const }),
    listSessions: async () => [], listWindows: async () => [], listPanes: async () => [],
  }) as unknown as TmuxAdapter;
  const files: ClaudeAdapterFsOps = { readFile: file => { throw new Error(`Not found: ${file}`); }, writeFile: () => {}, exists: () => false,
    mkdirp: () => {}, copyFile: () => {}, listFiles: () => [] } as unknown as ClaudeAdapterFsOps;
  const binding = { id: "b1", nodeId: "n1", tmuxSession: "seat", tmuxWindow: null, tmuxPane: null, cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: "/project" };
  const running = JSON.stringify({ keep: true, deniedMcpServers: [{ serverName: "old" }] });
  const fileWarning = "can't set or check its denied MCP server list";
  type Launched = { ok: boolean; warnings?: string[]; appliedLaunch?: { claudeDeniedMcpServers?: unknown; claudeAutoMode?: unknown } };
  type Input = { list?: unknown; captured?: string[]; managed: boolean };

  const launch = async (input: Input) => {
    const command = vi.fn((_args: string[]) => "private-launch"), terminal = tmux();
    const adapter = new ClaudeCodeAdapter({ tmux: terminal, fsOps: files, sleep: async () => {},
      ...(input.managed ? { claudeManagedLaunch: { prepare: async () => ({ command, assertCurrent: () => {}, warnings: [] }) } as never } : {}) });
    const result = await adapter.launchHarness({ ...binding, ...(input.managed ? { permissionMode: "auto" } : {}), claudeDeniedMcpServers: input.list,
      ...(input.captured ? { claudeExecutable: "/native/claude", claudeLaunch: { args: input.captured, configDir: null, warnings: [] } } : {}) } as never,
    { name: "seat", ...(input.captured ? { resumeToken: "same" } : {}) }) as unknown as Launched;
    return { result, sent: input.managed ? command.mock.calls[0]![0].join(" ") : JSON.stringify([vi.mocked(terminal.sendText).mock.calls, vi.mocked(terminal.sendShellCommand).mock.calls]) };
  };
  const resume = async (input: Input) => {
    const command = vi.fn((_args: string[]) => "private-launch"), terminal = tmux();
    const adapter = new ClaudeResumeAdapter(terminal, { pollMs: 0, maxWaitMs: 0, sleep: async () => {},
      ...(input.managed ? { claudeManagedLaunch: { prepare: async () => ({ command, assertCurrent: () => {}, warnings: [] }) } as never } : {}) });
    const args: Parameters<ClaudeResumeAdapter["resume"]> = ["seat", "claude_id", "same", "/project"];
    if (input.managed) { args[6] = "auto"; args[7] = "n1"; }
    if (input.captured) { args[16] = "/native/claude"; args[19] = { args: input.captured, configDir: null, warnings: [] } as never; }
    args[26] = input.list as never;
    const result = await adapter.resume(...args) as unknown as Launched;
    return { result, sent: input.managed ? command.mock.calls[0]![0].join(" ") : JSON.stringify([vi.mocked(terminal.sendText).mock.calls, vi.mocked(terminal.sendShellCommand).mock.calls]) };
  };

  describe.each([["a launch", launch], ["a resume", resume]] as const)("%s", (_name, start) => {
    it.each([true, false])("sends and records the saved list in place of the running one (managed: %s)", async managed => {
      const { result, sent } = await start({ list: names, captured: ["--settings", running], managed });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      for (const name of names) expect(sent).toContain(name);
      expect(sent).not.toContain("old");
      expect(result.appliedLaunch!.claudeDeniedMcpServers).toEqual(names);
      expect((result.warnings ?? []).join(" ")).not.toContain("denied MCP server");
    });

    it.each([true, false])("strips the running list and records none when the seat saves none (managed: %s)", async managed => {
      const { result, sent } = await start({ captured: ["--settings", running], managed });
      expect(sent).not.toContain("deniedMcpServers");
      expect(sent).toContain("keep");
      expect(result.appliedLaunch!.claudeDeniedMcpServers).toBeNull();
    });

    it.each([true, false])("says it can't change a settings file, and records the list as unknown (managed: %s)", async managed => {
      const { result, sent } = await start({ list: names, captured: ["--settings", "/custom/settings.json"], managed });
      expect(sent).not.toContain("github");
      expect(result.appliedLaunch).toMatchObject({ claudeDeniedMcpServers: { unknown: "settings_file" }, claudeAutoMode: { unknown: "settings_file" } });
      expect(result.warnings!.join(" ")).toContain(fileWarning);
    });

    it("without captured arguments records the list it sends", async () => {
      const { result, sent } = await start({ list: names, managed: false });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(sent).toContain("claude.ai Gmail");
      expect(result.appliedLaunch!.claudeDeniedMcpServers).toEqual(names);
      expect((await start({ managed: false })).result.appliedLaunch!.claudeDeniedMcpServers).toBeNull();
    });

    it("warns about an unreadable list, sends none and records none", async () => {
      const { result, sent } = await start({ list: { unreadable: "the saved list is broken" }, managed: false });
      expect(result.ok).toBe(true);
      expect(result.warnings).toContain("the saved list is broken");
      expect(sent).not.toContain("deniedMcpServers");
      expect(result.appliedLaunch!.claudeDeniedMcpServers).toBeNull();
    });
  });

  it.each([[names, names], [undefined, null]])("a forked conversation's launch records its own list (%j)", async (list, recorded) => {
    const terminal = tmux(), adapter = new ClaudeCodeAdapter({ tmux: terminal, fsOps: files, sleep: async () => {} });
    const result = await adapter.launchHarness({ ...binding, claudeDeniedMcpServers: list } as never,
      { name: "seat", forkSource: { kind: "native_id", value: "parent" } }) as unknown as Launched;
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(JSON.stringify(vi.mocked(terminal.sendText).mock.calls).includes("claude.ai Gmail")).toBe(list !== undefined);
    expect(result.appliedLaunch!.claudeDeniedMcpServers).toEqual(recorded);
  });

  it.each([
    ["the running list", running, ["old"]],
    ["none", JSON.stringify({ keep: true }), null],
    ["unknown for a settings file", "/custom/settings.json", { unknown: "settings_file" }],
  ])("an automatic permission fallback's restart records %s", async (_name, value, recorded) => {
    const adapter = new ClaudeCodeAdapter({ tmux: tmux(), fsOps: files, sleep: async () => {} });
    const result = await adapter.buildRestartCommand({ ...binding, permissionMode: "auto",
      automaticPermissionFallback: { kernelAuthority: false, teamPermissionDefault: true } } as never,
    { resumeToken: "11111111-2222-4333-8444-555555555555", executable: "claude", args: ["--settings", value], configDir: null } as never) as unknown as Launched;
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result.appliedLaunch!.claudeDeniedMcpServers).toEqual(recorded);
    expect(result.appliedLaunch!.claudeAutoMode).toEqual(value.startsWith("{") ? null : recorded);
  });
});
