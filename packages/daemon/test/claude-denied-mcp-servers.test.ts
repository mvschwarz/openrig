import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { withClaudeLaunchTelemetry, type ClaudeLaunchTelemetry } from "../src/adapters/claude-launch-telemetry.js";
import { LegacyRigSpecSchema, RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { ClaudeCodeAdapter, type ClaudeAdapterFsOps } from "../src/adapters/claude-code-adapter.js";
import { compileRoleMcp, type RoleMcpReader } from "../src/domain/role-mcp.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { operationalLaunchArgs } from "../src/adapters/kernel-authority.js";
import { handwrittenClaudeDeniedMcpServers, resumedClaudeArguments, sentClaudeAutoMode, sentClaudeDeniedMcpServers } from "../src/domain/claude-continuation-launch.js";
import { readClaudeDeniedMcpServersForLaunch, validateClaudeDeniedMcpServers } from "../src/domain/claude-denied-mcp-servers.js";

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

// The launch's complete settings value, rather than the list alone, determines whether Claude can start with it.
const LIMIT = 1_048_576;
const overhead = Buffer.byteLength(JSON.stringify([{ serverName: "" }]));
const ofSize = (bytes: number) => ["a".repeat(bytes - overhead)];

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

  it("A16.1 accepts a list over 1 MiB in a rig spec and keeps it exactly", () => {
    expect(validateClaudeDeniedMcpServers(ofSize(LIMIT))).toHaveLength(1);
    const longer = ofSize(LIMIT + 1);
    expect(validateClaudeDeniedMcpServers(longer)).toEqual(longer);
    const spec = RigSpecSchema.validate(rig("claude-code", longer));
    expect(spec.valid).toBe(true);
    expect(RigSpecSchema.normalize(rig("claude-code", longer)).pods[0]!.members[0]!.claudeDeniedMcpServers).toEqual(longer);
  });

  it.each([
    // Each name is under the limit counted in characters and over it in bytes of the settings form.
    ["a name of two-byte characters", ["é".repeat(LIMIT / 2)]],
    ["a name of quotes, which JSON escapes", ['"'.repeat(LIMIT / 2)]],
    ["many short names", Array.from({ length: 60_000 }, (_, index) => `s${index}`)],
  ])("A16.1 accepts a long list without imposing a fixed size: %s", (_name, list) => {
    expect(validateClaudeDeniedMcpServers(list)).toEqual(list);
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
    const withList = resumedClaudeArguments(launch, [], "same", undefined, undefined, undefined, undefined, undefined, [], [], undefined, names);
    expect(settings(withList)).toEqual({ keep: true, deniedMcpServers: names.map(serverName => ({ serverName })) });
    const cleared = resumedClaudeArguments({ ...launch, appliedDeniedMcpServers: ["old"] } as never, [], "same", undefined, undefined, undefined, undefined, undefined, [], [], undefined, null);
    expect(settings(cleared)).toEqual({ keep: true });
    const file = { args: ["--settings", "/tmp/foreign-settings.json"], warnings: [] };
    expect(resumedClaudeArguments(file, [], "same", undefined, undefined, undefined, undefined, undefined, [], [], undefined, names))
      .toEqual(["--settings", "/tmp/foreign-settings.json", "--resume", "same"]);
    expect(sentClaudeDeniedMcpServers(withList)).toEqual(names);
    expect(sentClaudeDeniedMcpServers(cleared)).toBeNull();
    expect(sentClaudeDeniedMcpServers(file.args)).toBeUndefined();
    // No choice at all (the automatic permission fallback) leaves the captured list as it runs.
    expect(settings(resumedClaudeArguments(launch, [], "same"))).toEqual({ keep: true, deniedMcpServers: [{ serverName: "old" }] });
  });

  it("changes only the last of two settings values, and adds one when there is none", () => {
    const args = (launch: string[], list: string[] | null) =>
      resumedClaudeArguments({ args: launch, warnings: [] }, [], "same", undefined, undefined, undefined, undefined, undefined, [], [], undefined, list);
    const two = args(["--settings", JSON.stringify({ first: 1, deniedMcpServers: [{ serverName: "old" }] }), `--settings=${JSON.stringify({ second: 2 })}`], names);
    expect(two[1]).toBe(JSON.stringify({ first: 1, deniedMcpServers: [{ serverName: "old" }] }));
    expect(JSON.parse(two[2]!.slice("--settings=".length))).toEqual({ second: 2, deniedMcpServers: names.map(serverName => ({ serverName })) });
    expect(sentClaudeDeniedMcpServers(two)).toEqual(names);
    expect(settings(args(["--model", "opus"], names))).toEqual({ deniedMcpServers: names.map(serverName => ({ serverName })) });
    expect(args(["--model", "opus"], null)).toEqual(["--model", "opus", "--resume", "same"]);
    // Clearing a setting that no --settings holds adds none.
    expect(resumedClaudeArguments({ args: ["--model", "opus"], warnings: [] }, [], "same", undefined, undefined, null))
      .toEqual(["--model", "opus", "--resume", "same"]);
  });

  const managedKeys = [
    { key: "deniedMcpServers", old: [{ serverName: "old" }], next: names.map(serverName => ({ serverName })),
      write: (args: string[], set: boolean) => resumedClaudeArguments({ args, warnings: [], appliedDeniedMcpServers: ["old"] } as never, [], "same",
        undefined, undefined, undefined, undefined, undefined, [], [], undefined, set ? names : null),
      sent: (args: string[]) => sentClaudeDeniedMcpServers(args), saved: names as unknown },
    { key: "autoMode", old: { soft_deny: ["old"] }, next: { soft_deny: ["new"] },
      write: (args: string[], set: boolean) => resumedClaudeArguments({ args, warnings: [] }, [], "same",
        undefined, undefined, set ? { soft_deny: ["new"] } as never : null),
      sent: (args: string[]) => sentClaudeAutoMode(args), saved: { soft_deny: ["new"] } as unknown },
  ];
  describe.each(managedKeys)("$key beside an unreadable settings value", ({ key, old, next, write, sent, saved }) => {
    const inline = JSON.stringify({ keep: true, [key]: old });
    const file = "/custom/settings.json";

    it.each([true, false])("writes the last value after a file (set: %s)", set => {
      const result = write(["--settings", file, "--settings", inline], set);
      expect(result.slice(0, 3)).toEqual(["--settings", file, "--settings"]);
      expect(JSON.parse(result[3]!)).toEqual(set ? { keep: true, [key]: next } : { keep: true });
      expect(sent(result)).toEqual(set ? saved : null);
    });

    it.each([true, false])("can't write when the last value is a file (set: %s)", set => {
      const args = ["--settings", inline, "--settings", file];
      const result = write(args, set);
      expect(result.slice(0, 4)).toEqual(args);
      expect(sent(result)).toBeUndefined();
    });

    it.each([true, false])("leaves an earlier inline value byte for byte (set: %s)", set => {
      const first = `{ "first": 1, "${key}": ${JSON.stringify(old)} }`;
      const result = write(["--settings", first, "--settings", inline], set);
      expect(result[1]).toBe(first);
      expect(JSON.parse(result[3]!)).toEqual(set ? { keep: true, [key]: next } : { keep: true });
    });
  });

  it.each([
    ["names only", [{ serverName: "github" }], ["github"]],
    ["an entry with another field", [{ serverName: "github", note: "n" }], null],
    ["an entry without a name", [{}], null],
    ["a name that isn't text", [{ serverName: "github" }, { serverName: 3 }], null],
    ["a value that isn't a list", "github", null],
  ])("A16.3 records a kept handwritten list with %s", (_case, value, names) => {
    expect(handwrittenClaudeDeniedMcpServers(value)).toEqual({ handwritten: names });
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
  const keptStart = "has a deniedMcpServers that OpenRig didn't send";
  const keptWarning = "The running Claude's --settings has a deniedMcpServers that OpenRig didn't send, and this seat has no saved claude_denied_mcp_servers, so the relaunch kept it. To replace it, run `rig seat set-permissions seat --denied-mcp-servers <names...> --reason \"<why>\"`.";
  type Launched = { ok: boolean; warnings?: string[]; appliedLaunch?: { claudeDeniedMcpServers?: unknown; claudeAutoMode?: unknown } };
  type Input = { list?: unknown; captured?: string[]; recorded?: unknown; managed: boolean; roleMcp?: RoleMcpReader; keepModel?: string };

  const launch = async (input: Input) => {
    const command = vi.fn((_args: string[]) => "private-launch"), terminal = tmux();
    const adapter = new ClaudeCodeAdapter({ tmux: terminal, fsOps: files, sleep: async () => {}, roleMcp: input.roleMcp,
      ...(input.managed ? { claudeManagedLaunch: { prepare: async () => ({ command, assertCurrent: () => {}, warnings: [] }) } as never } : {}) });
    const result = await adapter.launchHarness({ ...binding, ...(input.managed ? { permissionMode: "auto" } : {}), claudeDeniedMcpServers: input.list,
      ...(input.captured ? { claudeExecutable: "/native/claude", claudeLaunch: { args: input.captured, configDir: null, warnings: [], appliedDeniedMcpServers: input.recorded, keepModel: input.keepModel } } : {}) } as never,
    { name: "seat", ...(input.captured ? { resumeToken: "same" } : {}) }) as unknown as Launched;
    return { result, sent: input.managed ? command.mock.calls[0]![0].join(" ") : JSON.stringify([vi.mocked(terminal.sendText).mock.calls, vi.mocked(terminal.sendShellCommand).mock.calls]) };
  };
  const resume = async (input: Input) => {
    const command = vi.fn((_args: string[]) => "private-launch"), terminal = tmux();
    const adapter = new ClaudeResumeAdapter(terminal, { pollMs: 0, maxWaitMs: 0, sleep: async () => {}, roleMcp: input.roleMcp,
      ...(input.managed ? { claudeManagedLaunch: { prepare: async () => ({ command, assertCurrent: () => {}, warnings: [] }) } as never } : {}) });
    const args: Parameters<ClaudeResumeAdapter["resume"]> = ["seat", "claude_id", "same", "/project"];
    if (input.managed) { args[6] = "auto"; args[7] = "n1"; }
    if (input.captured) { args[16] = "/native/claude"; args[19] = { args: input.captured, configDir: null, warnings: [], appliedDeniedMcpServers: input.recorded, keepModel: input.keepModel } as never; }
    args[26] = input.list as never;
    const result = await adapter.resume(...args) as unknown as Launched;
    return { result, sent: input.managed ? command.mock.calls[0]![0].join(" ") : JSON.stringify([vi.mocked(terminal.sendText).mock.calls, vi.mocked(terminal.sendShellCommand).mock.calls]) };
  };

  describe.each([
    ["a fresh launch", {}],
    ["a fork", { forkSource: { kind: "native_id" as const, value: "parent" } }],
  ])("%s with a saved list that takes the settings over 2 MiB", (_name, opts) => {
    it.each([true, false])("A16.2 A16.6 sends no list, records none and warns once (managed: %s)", async managed => {
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-denied-"));
      try {
        const command = vi.fn((_args: string[]) => "private-launch"), terminal = tmux();
        const launchTelemetry: ClaudeLaunchTelemetry = async input => withClaudeLaunchTelemetry(input.args, {
          openrigHome: stateDir, session: input.session, cwd: input.cwd, configDir: stateDir, collector: undefined, relay: "relay",
          events: undefined, throttleSeconds: null, denied: input.denied,
        }, input.warnings);
        const adapter = new ClaudeCodeAdapter({ tmux: terminal, fsOps: files, sleep: async () => {}, stateDir, launchTelemetry,
          ...(managed ? { claudeManagedLaunch: { prepare: async () => ({ command, assertCurrent: () => {}, warnings: [] }) } as never } : {}) });
        const result = await adapter.launchHarness({ ...binding, ...(managed ? { permissionMode: "auto" } : {}),
          claudeDeniedMcpServers: ["x".repeat(2_097_152)] } as never, { name: "seat", ...opts }) as unknown as Launched;
        expect(result.ok, result.warnings?.join(" ")).toBe(true);
        const sent = managed ? command.mock.calls[0]![0].join(" ") : JSON.stringify([vi.mocked(terminal.sendText).mock.calls, vi.mocked(terminal.sendShellCommand).mock.calls]);
        expect(sent).not.toContain("deniedMcpServers");
        expect(result.appliedLaunch!.claudeDeniedMcpServers).toBeNull();
        expect(result.appliedLaunch).toMatchObject({ claudeDeniedMcpNotApplied: { bytes: expect.any(Number), digest: expect.any(String) } });
        expect(result.warnings!.filter(warning => warning.includes("was not applied"))).toHaveLength(1);
      } finally { fs.rmSync(stateDir, { recursive: true, force: true }); }
    });
  });

  describe.each(["a relaunch", "a resume"])("%s with captured arguments and a saved list that does not fit", path_ => {
    it.each([
      ["OpenRig's own list", true, ["old"], ["old"]],
      ["a handwritten list", true, undefined, { handwritten: ["old"] }],
      ["no list", false, undefined, null],
    ] as const)("A16.3 keeps %s unchanged", async (_case, hasList, recorded, applied) => {
      const old = "old";
      for (const managed of [true, false]) {
        const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-denied-"));
        try {
          const command = vi.fn((_args: string[]) => "private-launch"), terminal = tmux(), list = ["x".repeat(2_097_152)];
          const launchTelemetry: ClaudeLaunchTelemetry = async input => withClaudeLaunchTelemetry(input.args, {
            openrigHome: stateDir, session: input.session, cwd: input.cwd, configDir: stateDir, collector: undefined, relay: "relay",
            events: undefined, throttleSeconds: null, denied: input.denied,
          }, input.warnings);
          const claudeManagedLaunch = managed ? { prepare: async () => ({ command, assertCurrent: () => {}, warnings: [] }) } as never : undefined;
          const captured = ["--settings", JSON.stringify({ keep: true, ...(hasList ? { deniedMcpServers: [{ serverName: "old" }] } : {}) })];
          const claudeLaunch = { args: captured, configDir: null, warnings: [], appliedDeniedMcpServers: recorded };
          let result: Launched;
          if (path_ === "a relaunch") {
            const adapter = new ClaudeCodeAdapter({ tmux: terminal, fsOps: files, sleep: async () => {}, stateDir, launchTelemetry, claudeManagedLaunch });
            result = await adapter.launchHarness({ ...binding, ...(managed ? { permissionMode: "auto" } : {}), claudeDeniedMcpServers: list,
              claudeExecutable: "/native/claude", claudeLaunch } as never, { name: "seat", resumeToken: "same" }) as unknown as Launched;
          } else {
            const adapter = new ClaudeResumeAdapter(terminal, { pollMs: 0, maxWaitMs: 0, sleep: async () => {}, openrigHome: stateDir, launchTelemetry, claudeManagedLaunch });
            const args: Parameters<ClaudeResumeAdapter["resume"]> = ["seat", "claude_id", "same", "/project"];
            if (managed) args[6] = "auto";
            args[7] = "n1"; args[16] = "/native/claude"; args[19] = claudeLaunch as never; args[26] = list as never;
            result = await adapter.resume(...args) as unknown as Launched;
          }
          const argv = managed ? command.mock.calls[0]![0].join(" ")
            : [...vi.mocked(terminal.sendText).mock.calls, ...vi.mocked(terminal.sendShellCommand).mock.calls].flat().join(" ");
          // Settings that went into a private staged file are read back from it.
          const sent = argv + (argv.match(/[^\s'"=]+\.json\b/g) ?? []).filter(file => file.startsWith(stateDir))
            .map(file => fs.readFileSync(file, "utf8")).join(" ");
          expect(sent).toContain('"keep":true');
          expect(sent.includes(`"deniedMcpServers":[{"serverName":"${old}"}]`)).toBe(hasList);
          expect(sent.includes('"deniedMcpServers"')).toBe(hasList);
          expect(sent).not.toContain("xxxx");
          expect(result.appliedLaunch!.claudeDeniedMcpServers).toEqual(applied);
          expect(result.appliedLaunch).toMatchObject({ claudeDeniedMcpNotApplied: { bytes: expect.any(Number) } });
          expect(result.warnings!.filter(warning => warning.includes("was not applied"))).toHaveLength(1);
        } finally { fs.rmSync(stateDir, { recursive: true, force: true }); }
      }
    });
  });

  it.each([
    ["a relaunch", "sends nothing in place of OpenRig's own", true], ["a relaunch", "keeps a handwritten one", false],
    ["a resume", "sends nothing in place of OpenRig's own", true], ["a resume", "keeps a handwritten one", false],
  ])("A16.3b when the captured list doesn't fit either, %s %s", async (path_, _case, own) => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-denied-"));
    try {
      const terminal = tmux(), earlier = "y".repeat(2_097_152), list = ["x".repeat(2_097_152)];
      const launchTelemetry: ClaudeLaunchTelemetry = async input => withClaudeLaunchTelemetry(input.args, {
        openrigHome: stateDir, session: input.session, cwd: input.cwd, configDir: stateDir, collector: undefined, relay: "relay",
        events: undefined, throttleSeconds: null, denied: input.denied,
      }, input.warnings);
      const claudeLaunch = { args: ["--settings", JSON.stringify({ deniedMcpServers: [{ serverName: earlier }] })], configDir: null, warnings: [],
        appliedDeniedMcpServers: own ? [earlier] : undefined };
      let result: Launched;
      if (path_ === "a relaunch") {
        const adapter = new ClaudeCodeAdapter({ tmux: terminal, fsOps: files, sleep: async () => {}, stateDir, launchTelemetry });
        result = await adapter.launchHarness({ ...binding, claudeDeniedMcpServers: list, claudeExecutable: "/native/claude", claudeLaunch } as never,
          { name: "seat", resumeToken: "same" }) as unknown as Launched;
      } else {
        const adapter = new ClaudeResumeAdapter(terminal, { pollMs: 0, maxWaitMs: 0, sleep: async () => {}, openrigHome: stateDir, launchTelemetry });
        const args: Parameters<ClaudeResumeAdapter["resume"]> = ["seat", "claude_id", "same", "/project"];
        args[7] = "n1"; args[16] = "/native/claude"; args[19] = claudeLaunch as never; args[26] = list as never;
        result = await adapter.resume(...args) as unknown as Launched;
      }
      const argv = [...vi.mocked(terminal.sendText).mock.calls, ...vi.mocked(terminal.sendShellCommand).mock.calls].flat().join(" ");
      const sent = argv + (argv.match(/[^\s'"=]+\.json\b/g) ?? []).filter(file => file.startsWith(stateDir))
        .map(file => fs.readFileSync(file, "utf8")).join(" ");
      expect(sent.includes(earlier)).toBe(!own);
      expect(sent).not.toContain(list[0]);
      expect(sent.includes('"deniedMcpServers"')).toBe(!own);
      expect(result.appliedLaunch!.claudeDeniedMcpServers).toEqual(own ? null : { handwritten: [earlier] });
      expect(result.warnings!.filter(warning => warning.includes("was not applied"))).toHaveLength(1);
      expect(result.warnings!.join(" ")).not.toContain("can't set or check its denied MCP server list");
    } finally { fs.rmSync(stateDir, { recursive: true, force: true }); }
  });

  const HARD_LIMIT = 2_097_152;
  // Starts a seat through one adapter's real path, with the real composition of launch settings.
  const through = async (adapterName: "launch" | "resume", stateDir: string, input: { list: string[]; captured?: string[];
    resume: boolean; relay?: string; events?: boolean; folder?: string; noComposer?: boolean }) => {
    const terminal = tmux(), composed: string[] = [];
    // Claude writes outside its working directory only where a listed folder grants it, so this launch gets one.
    const prepareSeatFolder = input.folder ? () => input.folder! : undefined;
    if (input.folder) fs.writeFileSync(path.join(stateDir, "settings.json"), JSON.stringify({ permissions: { blockWritesOutsideWorkingDirectories: true } }));
    const launchTelemetry: ClaudeLaunchTelemetry | undefined = input.noComposer ? undefined : async material => {
      composed.push(material.args[material.args.lastIndexOf("--settings") + 1]!);
      return withClaudeLaunchTelemetry(material.args, {
        openrigHome: stateDir, session: material.session, cwd: material.cwd, configDir: stateDir, collector: undefined,
        relay: input.relay ?? "relay", events: input.events ? [{ event: "Stop" }] : undefined, throttleSeconds: null, denied: material.denied,
        seatFolder: material.seatFolder, onSeatFolderAdded: material.onSeatFolderAdded,
      }, material.warnings);
    };
    const claudeLaunch = input.captured ? { args: input.captured, configDir: null, warnings: [] } : undefined;
    let result: Launched;
    if (adapterName === "launch") {
      const adapter = new ClaudeCodeAdapter({ tmux: terminal, fsOps: files, sleep: async () => {}, stateDir, launchTelemetry, prepareSeatFolder });
      result = await adapter.launchHarness({ ...binding, claudeDeniedMcpServers: input.list,
        ...(claudeLaunch ? { claudeExecutable: "/native/claude", claudeLaunch } : {}) } as never,
      { name: "seat", ...(input.resume ? { resumeToken: "same" } : {}) }) as unknown as Launched;
    } else {
      const adapter = new ClaudeResumeAdapter(terminal, { pollMs: 0, maxWaitMs: 0, sleep: async () => {}, openrigHome: stateDir, launchTelemetry, prepareSeatFolder });
      const args: Parameters<ClaudeResumeAdapter["resume"]> = ["seat", "claude_id", "same", "/project"];
      args[7] = "n1"; args[26] = input.list as never;
      if (claudeLaunch) { args[16] = "/native/claude"; args[19] = claudeLaunch as never; }
      result = await adapter.resume(...args) as unknown as Launched;
    }
    const argv = [...vi.mocked(terminal.sendText).mock.calls, ...vi.mocked(terminal.sendShellCommand).mock.calls].flat().join(" ");
    const staged = (argv.match(/[^\s'"=]+\.json\b/g) ?? []).filter(file => file.startsWith(stateDir));
    return { result, argv, staged, composed };
  };
  const inDirectory = async (run: (stateDir: string) => Promise<void>) => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-denied-"));
    try { await run(stateDir); } finally { fs.rmSync(stateDir, { recursive: true, force: true }); }
  };

  describe.each([
    ["a new launch through the launch adapter", "launch", false, false],
    ["a relaunch with captured arguments through the launch adapter", "launch", true, true],
    ["a resume through the launch adapter", "launch", true, false],
    ["a resume with captured arguments through the resume adapter", "resume", true, true],
    ["a resume through the resume adapter", "resume", true, false],
  ] as const)("%s", (_name, adapterName, resumes, captured) => {
    const args = captured ? ["--settings", JSON.stringify({ keep: true })] : undefined;

    it.each(["over 1 MiB", "exactly 2 MiB"])("A19.6 sends a list that takes the settings %s", size => inDirectory(async stateDir => {
      let name = "x".repeat(1_100_000);
      if (size === "exactly 2 MiB") {
        const probe = await through(adapterName, stateDir, { list: ["x"], captured: args, resume: resumes });
        name = "x".repeat(HARD_LIMIT - Buffer.byteLength(probe.composed[0]!) + 1);
      }
      const { result, staged } = await through(adapterName, stateDir, { list: [name], captured: args, resume: resumes });
      expect(result.ok, result.warnings?.join(" ").slice(0, 500)).toBe(true);
      expect(staged).toHaveLength(1);
      const sent = fs.readFileSync(staged[0]!, "utf8");
      if (size === "exactly 2 MiB") expect(Buffer.byteLength(sent)).toBe(HARD_LIMIT);
      expect((JSON.parse(sent) as { deniedMcpServers: unknown }).deniedMcpServers).toEqual([{ serverName: name }]);
      expect(result.appliedLaunch!.claudeDeniedMcpServers).toEqual([name]);
      expect(result.appliedLaunch).not.toHaveProperty("claudeDeniedMcpNotApplied");
    }));
  });

  const FOLDER = "/topology/rigs/denied-test/seats/claude/own notes";
  type Sent = { permissions?: { additionalDirectories?: string[] }; deniedMcpServers?: unknown };
  const sentSettings = (file: string) => JSON.parse(fs.readFileSync(file, "utf8")) as Sent;
  const listOf = (name: string) => [{ serverName: name }];

  describe.each([
    ["a new launch through the launch adapter", "launch", false],
    ["a resume through the resume adapter", "resume", true],
  ] as const)("%s of a seat with a notes folder", (_name, adapterName, resume) => {
    it("A20.1 sends the saved list and the notes folder in one settings value and records both", () => inDirectory(async stateDir => {
      const { result, staged } = await through(adapterName, stateDir, { list: names, resume, folder: FOLDER });
      expect(result.ok, result.warnings?.join(" ")).toBe(true);
      expect(staged).toHaveLength(1);
      expect(sentSettings(staged[0]!).permissions!.additionalDirectories).toEqual([FOLDER]);
      expect(sentSettings(staged[0]!).deniedMcpServers).toEqual(names.map(serverName => ({ serverName })));
      expect(result.appliedLaunch).toMatchObject({ claudeDeniedMcpServers: names, claudeNotesFolder: FOLDER });
    }));

    it("A20.2 leaves out only the list when the two fit without it and not with it", () => inDirectory(async stateDir => {
      const probe = await through(adapterName, stateDir, { list: ["x"], resume, folder: FOLDER });
      // One byte over the limit with the folder, and under it without.
      const name = "x".repeat(HARD_LIMIT - fs.statSync(probe.staged[0]!).size + 2);
      const { result, staged } = await through(adapterName, stateDir, { list: [name], resume, folder: FOLDER });
      expect(result.ok, result.warnings?.join(" ").slice(0, 500)).toBe(true);
      expect(staged).toHaveLength(1);
      expect(sentSettings(staged[0]!).permissions!.additionalDirectories).toEqual([FOLDER]);
      expect(sentSettings(staged[0]!)).not.toHaveProperty("deniedMcpServers");
      expect(result.appliedLaunch).toMatchObject({ claudeNotesFolder: FOLDER, claudeDeniedMcpServers: null,
        claudeDeniedMcpNotApplied: { bytes: HARD_LIMIT + 1 } });
      expect(result.warnings!.filter(warning => warning.includes("was not applied"))).toHaveLength(1);
      expect(result.warnings!.filter(warning => warning.includes("added its notes folder"))).toHaveLength(1);
    }));

    it("A20.3 sends the original and records no folder when the settings are too large without the list too", () => inDirectory(async stateDir => {
      const captured = ["--settings", JSON.stringify({ filler: "y".repeat(HARD_LIMIT) })];
      const { result, argv, staged } = await through(adapterName, stateDir,
        { list: ["github"], captured, resume: true, folder: FOLDER });
      expect(result.ok, result.warnings?.join(" ").slice(0, 500)).toBe(true);
      // A long inline value goes through a file, which holds the original without the list or the folder.
      expect(staged).toHaveLength(1);
      expect(sentSettings(staged[0]!)).toEqual({ filler: "y".repeat(HARD_LIMIT) });
      expect(argv).not.toContain(FOLDER);
      expect(result.appliedLaunch).not.toHaveProperty("claudeNotesFolder");
      // Settings this large can't be read back from their file, so what was sent is recorded as unknown.
      expect(result.appliedLaunch).toMatchObject({ claudeDeniedMcpServers: { unknown: "settings_file" },
        claudeDeniedMcpNotApplied: { bytes: expect.any(Number) } });
      expect(result.warnings!.join(" ")).not.toContain("added its notes folder");
    }));

    it.each(["over", "exactly at"])("A20.4 keeps the list of a person's own file when the folder takes the settings %s the limit",
      size => inDirectory(async stateDir => {
        const mine = path.join(stateDir, "mine.json");
        const write = (name: string) => fs.writeFileSync(mine, JSON.stringify({ deniedMcpServers: listOf(name) }));
        write("x");
        const probe = await through(adapterName, stateDir, { list: ["x"], captured: ["--settings", mine], resume: true, folder: FOLDER });
        const name = "x".repeat(HARD_LIMIT - fs.statSync(probe.staged[0]!).size + (size === "over" ? 2 : 1));
        write(name);
        const before = fs.readFileSync(mine, "utf8");
        const { result, argv, staged } = await through(adapterName, stateDir,
          { list: [name], captured: ["--settings", mine], resume: true, folder: FOLDER });
        expect(result.ok, result.warnings?.join(" ").slice(0, 500)).toBe(true);
        expect(fs.readFileSync(mine, "utf8")).toBe(before);
        expect(result.warnings!.join(" ")).not.toContain("was not applied");
        if (size === "over") {
          expect(argv).toContain(mine);
          expect(staged).toEqual([mine]);
          expect(result.appliedLaunch).not.toHaveProperty("claudeNotesFolder");
        } else {
          expect(staged).toHaveLength(1);
          expect(fs.statSync(staged[0]!).size).toBe(HARD_LIMIT);
          expect(sentSettings(staged[0]!).permissions!.additionalDirectories).toEqual([FOLDER]);
          expect(sentSettings(staged[0]!).deniedMcpServers).toEqual(listOf(name));
          expect(result.appliedLaunch).toMatchObject({ claudeNotesFolder: FOLDER });
        }
      }));
  });

  it.each(["launch", "resume"] as const)("A20.2 holds through the %s adapter with no telemetry composer", adapterName => inDirectory(async stateDir => {
    const captured = ["--settings", JSON.stringify({ permissions: { blockWritesOutsideWorkingDirectories: true } })];
    const input = { captured, resume: true, folder: FOLDER, noComposer: true };
    const probe = await through(adapterName, stateDir, { ...input, list: ["x"] });
    const name = "x".repeat(HARD_LIMIT - fs.statSync(probe.staged[0]!).size + 2);
    const { result, staged } = await through(adapterName, stateDir, { ...input, list: [name] });
    expect(result.ok, result.warnings?.join(" ").slice(0, 500)).toBe(true);
    expect(staged).toHaveLength(1);
    expect(sentSettings(staged[0]!).permissions!.additionalDirectories).toEqual([FOLDER]);
    expect(sentSettings(staged[0]!)).not.toHaveProperty("deniedMcpServers");
    expect(result.appliedLaunch).toMatchObject({ claudeNotesFolder: FOLDER, claudeDeniedMcpServers: null,
      claudeDeniedMcpNotApplied: { bytes: HARD_LIMIT + 1 } });
  }));

  describe.each(["the launch adapter", "the resume adapter", "an in-place restart"])("a seat started with both, then continued by %s", how => {
    it("A20.5 still has the list and the folder, once", () => inDirectory(async stateDir => {
      const started = await through("launch", stateDir, { list: names, resume: false, folder: FOLDER });
      const captured = ["--settings", started.staged[0]!];
      let file: string, folder: unknown;
      if (how === "an in-place restart") {
        const adapter = new ClaudeCodeAdapter({ tmux: tmux(), fsOps: files, sleep: async () => {}, stateDir, prepareSeatFolder: () => FOLDER });
        const built = await adapter.buildRestartCommand(binding as never,
          { args: captured, resumeToken: "same", executable: "/native/claude", configDir: stateDir });
        if (!built.ok) throw new Error(built.error);
        file = built.command.match(/[^\s'"=]+\.json\b/g)!.find(entry => entry.startsWith(stateDir))!;
        folder = built.claudeNotesFolder;
      } else {
        const next = await through(how === "the launch adapter" ? "launch" : "resume", stateDir,
          { list: names, captured, resume: true, folder: FOLDER });
        expect(next.staged).toHaveLength(1);
        file = next.staged[0]!;
        folder = next.result.appliedLaunch!.claudeNotesFolder;
      }
      expect(sentSettings(file).permissions!.additionalDirectories).toEqual([FOLDER]);
      expect(sentSettings(file).deniedMcpServers).toEqual(names.map(serverName => ({ serverName })));
      expect(folder).toBe(FOLDER);
    }));
  });

  describe.each([["a relaunch through the launch adapter", "launch"], ["a resume through the resume adapter", "resume"]] as const)(
    "%s of a seat that runs with a person's own settings file", (_name, adapterName) => {
      it.each(["the file itself", "a private stage of it"])("A19.4 sends the person's list once the settings have grown too large, from %s",
        kind => inDirectory(async stateDir => {
          const name = "x".repeat(HARD_LIMIT - 1500), mine = path.join(stateDir, "mine.json");
          fs.writeFileSync(mine, JSON.stringify({ deniedMcpServers: [{ serverName: name }] }));
          const before = { text: fs.readFileSync(mine, "utf8"), modified: fs.statSync(mine).mtimeMs };
          let captured = ["--settings", mine];
          if (kind === "a private stage of it") {
            const fitting = await through(adapterName, stateDir, { list: [name], captured, resume: true, events: true });
            expect(fitting.staged).toHaveLength(1);
            expect(JSON.parse(fs.readFileSync(fitting.staged[0]!, "utf8"))).toMatchObject({ deniedMcpServers: [{ serverName: name }], hooks: {} });
            captured = ["--settings", fitting.staged[0]!];
          }
          const { result, argv, staged } = await through(adapterName, stateDir,
            { list: [name], captured, resume: true, events: true, relay: "r".repeat(3000) });
          expect(result.ok, result.warnings?.join(" ").slice(0, 500)).toBe(true);
          expect(argv).toContain(mine);
          expect(staged).toEqual([mine]);
          expect(result.warnings!.filter(warning => warning.includes("kept the original --settings file"))).toHaveLength(1);
          expect(result.warnings!.join(" ")).not.toContain("was not applied");
          expect(result.appliedLaunch).not.toHaveProperty("claudeDeniedMcpNotApplied");
          expect(result.appliedLaunch!.claudeDeniedMcpServers).toEqual({ unknown: "settings_file" });
          expect({ text: fs.readFileSync(mine, "utf8"), modified: fs.statSync(mine).mtimeMs }).toEqual(before);
        }));
    });

  describe.each([["a launch", launch], ["a resume", resume]] as const)("%s", (_name, start) => {
    it.each([true, false])("sends and records the saved list in place of the running one (managed: %s)", async managed => {
      const { result, sent } = await start({ list: names, captured: ["--settings", running], managed });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      for (const name of names) expect(sent).toContain(name);
      expect(sent).not.toContain("old");
      expect(result.appliedLaunch!.claudeDeniedMcpServers).toEqual(names);
      expect((result.warnings ?? []).join(" ")).not.toContain("denied MCP server");
    });

    it("carries the chosen model and the saved list in the last --settings of one relaunch", async () => {
      const first = JSON.stringify({ first: true });
      const { result, sent } = await start({ list: names, captured: ["--settings", first, "--settings", running, "--model", "opus"],
        keepModel: "claude-opus-5-5", managed: true });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(sent).toContain("--model claude-opus-5-5");
      expect(sent).not.toContain("--model opus");
      expect(sent).toContain(`--settings ${first} `);
      expect(sent).toContain(`"deniedMcpServers":${JSON.stringify(names.map(serverName => ({ serverName })))}`);
    });

    it.each([true, false])("launches without a saved list that fails its checks and says it can't be read (managed: %s)", async managed => {
      const stored = { logical_id: "dev.claude", claude_denied_mcp_servers_json: JSON.stringify([" padded"]) };
      const list = readClaudeDeniedMcpServersForLaunch({ prepare: () => ({ get: () => stored }) } as never, "n1");
      const { result, sent } = await start({ list, managed });
      expect(result.ok).toBe(true);
      expect(sent).not.toContain("deniedMcpServers");
      expect(result.warnings!.join(" ")).toContain("the saved claude_denied_mcp_servers can't be read");
      expect(result.warnings!.join(" ")).toContain("leading or trailing whitespace is not allowed");
      expect(result.appliedLaunch!.claudeDeniedMcpServers).toBeNull();
    });

    it.each([true, false])("strips the running list and records none when the seat saves none (managed: %s)", async managed => {
      const { result, sent } = await start({ captured: ["--settings", running], recorded: ["old"], managed });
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

    describe.each([true, false])("with a settings file among the captured values (managed: %s)", managed => {
      const file = "/custom/settings.json";
      const last = JSON.stringify({ keep: true, deniedMcpServers: [{ serverName: "old" }], autoMode: { soft_deny: ["old"] } });

      it.each([["sets", names], ["clears", undefined]] as const)("%s the last inline value after a file", async (_case, list) => {
        const { result, sent } = await start({ list, captured: ["--settings", file, "--settings", last], recorded: ["old"], managed });
        expect(result.ok, JSON.stringify(result)).toBe(true);
        expect(sent).toContain(file);
        expect(sent).toContain("keep");
        expect(sent).not.toContain("old");
        for (const name of list ?? []) expect(sent).toContain(name);
        expect(result.appliedLaunch).toMatchObject({ claudeDeniedMcpServers: list ?? null, claudeAutoMode: null });
        expect((result.warnings ?? []).join(" ")).not.toContain("can't set or check");
      });

      it.each([["set", names], ["clear", undefined]] as const)("can't %s the list when a file is last", async (_case, list) => {
        const { result, sent } = await start({ list, captured: ["--settings", last, "--settings", file], recorded: ["old"], managed });
        expect(sent).toContain("old");
        expect(result.appliedLaunch).toMatchObject({ claudeDeniedMcpServers: { unknown: "settings_file" }, claudeAutoMode: { unknown: "settings_file" } });
        expect(result.warnings!.join(" ")).toContain(fileWarning);
        expect(result.warnings!.join(" ")).not.toContain(keptStart);
      });
    });

    describe.each([true, false])("a list OpenRig didn't send (managed: %s)", managed => {
      const hand = [{ serverName: "hand" }];
      const holding = (deniedMcpServers: unknown) => ["--settings", JSON.stringify({ keep: true, deniedMcpServers })];

      it.each([
        ["differs from the record", hand, ["old"], ["hand"]],
        ["has no record", hand, undefined, ["hand"]],
        ["has a record of none", hand, null, ["hand"]],
        ["has an unknown record", hand, { unknown: "settings_file" }, ["hand"]],
        ["has a record of a kept list", hand, { handwritten: ["hand"] }, ["hand"]],
        ["is the record in another order", [{ serverName: "b" }, { serverName: "a" }], ["a", "b"], ["b", "a"]],
        ["is the record with an extra field", [{ serverName: "hand", note: 1 }], ["hand"], null],
        ["names a server by URL", [{ serverUrl: "https://example.test/mcp" }], ["hand"], null],
        ["names a server by command", [{ serverName: "hand" }, { serverCommand: ["npx", "server"] }], ["hand"], null],
      ])("that %s is kept, warned about once and recorded as hand-written", async (_case, list, recorded, kept) => {
        const { result, sent } = await start({ captured: holding(list), recorded, managed });
        expect(result.ok, JSON.stringify(result)).toBe(true);
        expect(sent).toContain("deniedMcpServers");
        expect(result.appliedLaunch!.claudeDeniedMcpServers).toEqual({ handwritten: kept });
        expect((result.warnings ?? []).filter(warning => warning.includes(keptStart))).toEqual([keptWarning]);
        expect(result.warnings!.join(" ")).not.toContain("can't set or check");
      });

      it("that matches the record is removed without a warning", async () => {
        const { result, sent } = await start({ captured: holding(hand), recorded: ["hand"], managed });
        expect(sent).not.toContain("deniedMcpServers");
        expect(result.appliedLaunch!.claudeDeniedMcpServers).toBeNull();
        expect((result.warnings ?? []).join(" ")).not.toContain("deniedMcpServers");
      });

      it("is replaced by a saved list", async () => {
        const { result, sent } = await start({ list: names, captured: holding(hand), managed });
        expect(sent).not.toContain("hand");
        expect(result.appliedLaunch!.claudeDeniedMcpServers).toEqual(names);
        expect((result.warnings ?? []).join(" ")).not.toContain(keptStart);
      });

      it("counts an unreadable saved list as none: a recorded list is removed", async () => {
        const { result, sent } = await start({ list: { unreadable: "the saved list is broken" }, captured: holding(hand), recorded: ["hand"], managed });
        expect(sent).not.toContain("deniedMcpServers");
        expect(result.warnings).toContain("the saved list is broken");
        expect(result.warnings!.join(" ")).not.toContain(keptStart);
      });

      it("counts an unreadable saved list as none: a hand-written list is kept, with the kept warning second", async () => {
        const { result, sent } = await start({ list: { unreadable: "the saved list is broken" }, captured: holding(hand), managed });
        expect(sent).toContain("hand");
        expect(result.appliedLaunch!.claudeDeniedMcpServers).toEqual({ handwritten: ["hand"] });
        const unreadableKept = keptWarning.replace("this seat has no saved claude_denied_mcp_servers", "this seat's saved claude_denied_mcp_servers can't be read");
        expect(result.warnings!.filter(warning => warning === "the saved list is broken" || warning.includes(keptStart)))
          .toEqual(["the saved list is broken", unreadableKept]);
      });

      it("isn't mentioned when the captured arguments are not sent again", async () => {
        // Neither managed nor with a captured executable: the launch composes its own arguments.
        const terminal = tmux(), command = vi.fn((_args: string[]) => "private-launch");
        const adapter = new ClaudeCodeAdapter({ tmux: terminal, fsOps: files, sleep: async () => {} });
        const launched = await adapter.launchHarness({ ...binding, claudeLaunch: { args: holding(hand), configDir: null, warnings: [] } } as never,
          { name: "seat", resumeToken: "same" }) as unknown as Launched;
        const resumer = new ClaudeResumeAdapter(tmux(), { pollMs: 0, maxWaitMs: 0, sleep: async () => {} });
        const args: Parameters<ClaudeResumeAdapter["resume"]> = ["seat", "claude_id", "same", "/project"];
        args[19] = { args: holding(hand), configDir: null, warnings: [] } as never;
        const resumed = await resumer.resume(...args) as unknown as Launched;
        for (const result of [launched, resumed]) {
          expect(result.appliedLaunch!.claudeDeniedMcpServers).toBeNull();
          expect((result.warnings ?? []).join(" ")).not.toContain(keptStart);
        }
        expect(command).not.toHaveBeenCalled();
      });
    });

    it.each([true, false])("sends a role's MCP servers and the saved list together (managed: %s)", async managed => {
      const declared = compileRoleMcp({ text: JSON.stringify({ mcpServers: { docs: { type: "stdio", command: "docs-server" } } }),
        resourceId: "role:builder", runtime: "claude-code" });
      const { result, sent } = await start({ list: names, captured: ["--settings", running], managed, roleMcp: () => declared });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(sent.split("--settings")).toHaveLength(2);
      expect(sent).toContain("deniedMcpServers");
      for (const name of names) expect(sent).toContain(name);
      expect(sent).toContain("--mcp-config");
      expect(sent).toMatch(/openrig_[a-f0-9]{12}_docs/);
      expect(result.appliedLaunch!.claudeDeniedMcpServers).toEqual(names);
    });

    it.each([true, false])("removes a saved list that was sent and then cleared (managed: %s)", async managed => {
      const first = await start({ list: names, captured: ["--settings", JSON.stringify({ keep: true })], managed });
      const next = await start({ captured: ["--settings", JSON.stringify({ keep: true, deniedMcpServers: names.map(serverName => ({ serverName })) })],
        recorded: first.result.appliedLaunch!.claudeDeniedMcpServers, managed });
      expect(next.sent).not.toContain("deniedMcpServers");
      expect(next.result.appliedLaunch!.claudeDeniedMcpServers).toBeNull();
    });

    it.each([true, false])("still removes a hand-written auto mode block when none is saved (managed: %s)", async managed => {
      const { result, sent } = await start({ captured: ["--settings", JSON.stringify({ keep: true, autoMode: { soft_deny: ["hand"] } })], managed });
      expect(sent).not.toContain("autoMode");
      expect(result.appliedLaunch!.claudeAutoMode).toBeNull();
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

  it.each([
    ["has no record", undefined, [{ serverName: "hand" }], ["hand"]],
    ["differs from the record", ["old"], [{ serverName: "hand" }], ["hand"]],
    ["names a server by URL", ["old"], [{ serverUrl: "https://example.test/mcp" }], null],
  ])("an automatic permission fallback's restart leaves a list that %s, and records it as hand-written", async (_name, applied, list, kept) => {
    const adapter = new ClaudeCodeAdapter({ tmux: tmux(), fsOps: files, sleep: async () => {} });
    const result = await adapter.buildRestartCommand({ ...binding, permissionMode: "auto",
      automaticPermissionFallback: { kernelAuthority: false, teamPermissionDefault: true } } as never,
    { resumeToken: "11111111-2222-4333-8444-555555555555", executable: "claude", args: ["--settings", JSON.stringify({ deniedMcpServers: list })],
      configDir: null, appliedDeniedMcpServers: applied } as never) as unknown as Launched & { command: string };
    expect(result.command).toContain("deniedMcpServers");
    expect(result.appliedLaunch!.claudeDeniedMcpServers).toEqual({ handwritten: kept });
    expect((result.warnings ?? []).join(" ")).not.toContain("denied");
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
    { resumeToken: "11111111-2222-4333-8444-555555555555", executable: "claude", args: ["--settings", value], configDir: null,
      appliedDeniedMcpServers: ["old"] } as never) as unknown as Launched;
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result.appliedLaunch!.claudeDeniedMcpServers).toEqual(recorded);
    expect(result.appliedLaunch!.claudeAutoMode).toEqual(value.startsWith("{") ? null : recorded);
  });
});
