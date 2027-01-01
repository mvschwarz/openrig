import { NativePermissionSupportUnavailable } from "../src/domain/native-permission-selection.js";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { ClaudeCodeAdapter, type ClaudeAdapterFsOps } from "../src/adapters/claude-code-adapter.js";
import { claudeManagedSettingsPath } from "../src/domain/claude-core-plugin-env.js";
import { SeatLaunchEnvironment, WRAPPED_CLAUDE_LOOKUP_REFUSAL } from "../src/domain/seat-launch-environment.js";
import type { NodeBinding, ResolvedStartupFile } from "../src/domain/runtime-adapter.js";
import { isAttentionRequiredReadinessCode } from "../src/domain/runtime-adapter.js";
import type { ProjectionPlan, ProjectionEntry } from "../src/domain/projection-planner.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { claudePostureFlag } from "../src/adapters/yolo-mode.js";
import { resolveReadinessTimeoutMs } from "../src/domain/readiness-timeout.js";
import { claudeCommandSessionToken } from "../src/domain/native-process-lineage.js";
import * as windowsFacts from "../src/domain/windows-process-facts.js";
import { ObservationPass } from "../src/domain/process-observation-pass.js";
import { CLAUDE_PROCESS_ONLY_RESUME, claudeResumeSignInMessage } from "../src/domain/native-resume-probe.js";
import { lastClaudeSettingsEntry, transportClaudeSettings, withClaudeSeatFolder } from "../src/adapters/claude-settings-transport.js";
import type { ClaudeLaunchRecord } from "../src/domain/claude-launch-record.js";
import { compactionPacketRoot } from "../src/domain/managed-restore-read-access.js";
import { prepareCodexSeatFolder } from "../src/domain/codex-team-workspace.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { shellWords } from "../src/adapters/shell-quote.js";

const notesRoots: string[] = [];
function blockedLaunchTelemetry(): import("../src/adapters/claude-launch-telemetry.js").ClaudeLaunchTelemetry {
  const configDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "claude-block-policy-")); notesRoots.push(configDir);
  fs.writeFileSync(nodePath.join(configDir, "settings.json"), JSON.stringify({ permissions: { blockWritesOutsideWorkingDirectories: true } }));
  return async input => withClaudeSeatFolder(input.args, input.seatFolder, { session: input.session }, input.cwd,
    input.warnings, { configDir, onSeatFolderAdded: input.onSeatFolderAdded });
}
function readLaunchSettings(args: string[]) {
  const value = lastClaudeSettingsEntry(args)?.value ?? "{}";
  return JSON.parse(value.startsWith("{") ? value : fs.readFileSync(value, "utf8"));
}
afterEach(() => { for (const root of notesRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe("Claude's own topology folder", () => {
  const name = "dev-builder@lab";
  const argvOf = (command: string) => execFileSync("/bin/sh", ["-c",
    `claude() { printf '%s\\n' "$@"; }; ${command}`], { encoding: "utf8" }).trimEnd().split("\n");

  it.each([false, true].flatMap(managed => ["fresh", "resume", "fork"].map(kind => ({ managed, kind }))))(
    "$kind (managed: $managed) adds only the destination seat folder in launch settings", async ({ managed, kind }) => {
      const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "claude-seat's folder-"));
      try {
        const folder = nodePath.join(root, "rigs", "lab", "seats", "dev-builder");
        const tmux = { ...mockTmux(), sendShellCommand: vi.fn(async () => ({ ok: true as const })) } as unknown as TmuxAdapter;
        let args: string[] = [];
        const prepareSeatFolder = vi.fn((seat: string) => prepareCodexSeatFolder(seat, root));
        const adapter = new ClaudeCodeAdapter({ launchTelemetry: blockedLaunchTelemetry(), tmux, fsOps: mockFs(), sleep: async () => {}, prepareSeatFolder,
          ...(managed ? { claudeManagedLaunch: { prepare: async () => ({ command: (sent: readonly string[]) => {
            args = [...sent]; return "managed-claude";
          }, configDir: "/fixture" }) } as never } : {}) });
        const result = await adapter.launchHarness({ ...makeBinding(), ...(managed ? { permissionMode: "plan" } : {}) }, {
          name, ...(kind === "resume" ? { resumeToken: "old" } : {}),
          ...(kind === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent" } } : {}),
        });
        expect(result.ok).toBe(true);
        if (!managed) args = argvOf(vi.mocked(tmux.sendText).mock.calls[0]![1]);
        expect(prepareSeatFolder).toHaveBeenCalledExactlyOnceWith(name, true);
        expect(args).not.toContain("--add-dir");
        const settings = readLaunchSettings(args);
        expect(settings.permissions.additionalDirectories).toEqual([folder]);
        expect(fs.statSync(folder).isDirectory()).toBe(true);
        if (managed) expect(args.slice(0, 2)).toEqual(["--permission-mode", "plan"]);
        if (kind === "fork") expect(args).toContain("--fork-session");
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });

  it.each([[], ["--add-dir", "/authored", "--settings", JSON.stringify({ permissions: {
    additionalDirectories: ["/kept"], deny: ["Write(/blocked/**)"] }, env: { EDITOR: "fixture" } })],
    [`--settings=${JSON.stringify({ permissions: { additionalDirectories: ["/topology/own"] } })}`]].map(captured => ({ captured })))(
    "a captured continuation preserves authored settings and adds its own folder only once: $captured", async ({ captured }) => {
      const folder = "/topology/own";
      const tmux = { ...mockTmux(), sendShellCommand: vi.fn(async () => ({ ok: true as const })) } as unknown as TmuxAdapter;
      let args: string[] = [];
      const adapter = new ClaudeCodeAdapter({ launchTelemetry: blockedLaunchTelemetry(), tmux, fsOps: mockFs(), sleep: async () => {}, prepareSeatFolder: () => folder,
        claudeManagedLaunch: { prepare: async () => ({ command: (sent: readonly string[]) => { args = [...sent]; return "managed"; }, configDir: "/fixture" }) } as never });
      expect((await adapter.launchHarness({ ...makeBinding(), permissionMode: "plan", claudeLaunch: { args: captured, warnings: [] } },
        { name, resumeToken: "same" })).ok).toBe(true);
      const settings = readLaunchSettings(args);
      expect(settings.permissions.additionalDirectories.filter((dir: string) => dir === folder)).toEqual([folder]);
      expect(args.filter(arg => arg === "--settings" || arg.startsWith("--settings="))).toHaveLength(1);
      if (captured.includes("/authored")) {
        expect(args.slice(0, 2)).toEqual(["--add-dir", "/authored"]);
        expect(settings).toMatchObject({ permissions: { additionalDirectories: ["/kept", folder], deny: ["Write(/blocked/**)"] }, env: { EDITOR: "fixture" } });
      } else expect(args).not.toContain("--add-dir");
      expect(args).toContain("same");
    });

  it("a linked seat folder adds no directory and leaves the link target untouched", async () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "claude-seat-link-"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const target = nodePath.join(root, "elsewhere"), seats = nodePath.join(root, "rigs/lab/seats");
      fs.mkdirSync(target); fs.mkdirSync(seats, { recursive: true });
      fs.symlinkSync(target, nodePath.join(seats, "dev-builder"));
      const tmux = mockTmux();
      const prepareSeatFolder = vi.fn((seat: string) => prepareCodexSeatFolder(seat, root));
      const adapter = new ClaudeCodeAdapter({ launchTelemetry: blockedLaunchTelemetry(), tmux, fsOps: mockFs(), prepareSeatFolder });
      expect((await adapter.launchHarness(makeBinding(), { name })).ok).toBe(true);
      expect(prepareSeatFolder).toHaveBeenCalledExactlyOnceWith(name, true);
      const args = argvOf(vi.mocked(tmux.sendText).mock.calls[0]![1]);
      expect(args).not.toContain("--add-dir");
      expect(readLaunchSettings(args).permissions?.additionalDirectories).toBeUndefined();
      expect(fs.readdirSync(target)).toEqual([]);
    } finally { warn.mockRestore(); fs.rmSync(root, { recursive: true, force: true }); }
  });

  it("an in-place restart prepares its current folder while keeping captured directories", async () => {
    const prepareSeatFolder = vi.fn(() => "/new-topology/own");
    const adapter = new ClaudeCodeAdapter({ launchTelemetry: blockedLaunchTelemetry(), tmux: mockTmux(), fsOps: mockFs(), prepareSeatFolder });
    const result = await adapter.buildRestartCommand(makeBinding(), { resumeToken: "same", executable: "claude", configDir: null,
      args: ["--settings", JSON.stringify({ permissions: { additionalDirectories: ["/recorded/own"] } }), "--permission-mode", "plan"] });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const settings = readLaunchSettings(shellWords(result.command)!);
      expect(settings.permissions.additionalDirectories).toEqual(["/recorded/own", "/new-topology/own"]);
    }
    expect(prepareSeatFolder).toHaveBeenCalledExactlyOnceWith(makeBinding().tmuxSession, true);
  });

  it.each([false, true])("in-place restart (managed: %s) survives a malformed folder configuration", async managed => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "claude-restart-config-"));
    try {
      const config = nodePath.join(root, "config.json"); fs.writeFileSync(config, "{broken");
      const prepareSeatFolder = vi.fn(() => String(new SettingsStore(config).resolveOne("topology.root").value));
      const adapter = new ClaudeCodeAdapter({ launchTelemetry: blockedLaunchTelemetry(), tmux: mockTmux(), fsOps: mockFs(), prepareSeatFolder, ...(managed ? {
        claudeManagedLaunch: { prepare: async () => ({ warnings: [], command: () => "managed-claude" }) } as never,
      } : {}) });
      const result = await adapter.buildRestartCommand({ ...makeBinding(), ...(managed ? { permissionMode: "plan" } : {}) }, {
        resumeToken: "same", executable: "claude", configDir: null, args: ["--model", "kept"] });
      expect(result).toMatchObject({ ok: true, warnings: [expect.stringContaining("seat folder")] });
      expect(prepareSeatFolder).toHaveBeenCalledExactlyOnceWith(makeBinding().tmuxSession, true);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it.each([false, true].flatMap(managed => ["fresh", "resume", "fork"].map(kind => ({ managed, kind }))))(
    "$kind (managed: $managed) still starts when the folder lookup fails", async ({ managed, kind }) => {
      const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "claude-folder-config-"));
      try {
        const config = nodePath.join(root, "config.json");
        fs.writeFileSync(config, "{broken");
        const tmux = { ...mockTmux(), sendShellCommand: vi.fn(async () => ({ ok: true as const })) } as unknown as TmuxAdapter;
        const deps = { tmux, fsOps: mockFs(), sleep: async () => {}, ...(managed ? {
          claudeManagedLaunch: { prepare: async () => ({ command: () => "managed-claude", configDir: "/fixture" }) } as never,
        } : {}) };
        const binding = { ...makeBinding(), ...(managed ? { permissionMode: "plan" as const } : {}) };
        const opts = { name, ...(kind === "resume" ? { resumeToken: "same" } : {}),
          ...(kind === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent" } } : {}) };
        const baseline = await new ClaudeCodeAdapter(deps).launchHarness(binding, opts);
        expect(baseline.ok).toBe(true);
        vi.mocked(tmux.sendText).mockClear(); vi.mocked(tmux.sendShellCommand).mockClear();
        const prepareSeatFolder = vi.fn((seat: string) => prepareCodexSeatFolder(seat,
          String(new SettingsStore(config).resolveOne("topology.root").value)));
        const result = await new ClaudeCodeAdapter({ launchTelemetry: blockedLaunchTelemetry(), ...deps, prepareSeatFolder }).launchHarness(binding, opts);
        expect(result).toMatchObject({ ok: true, warnings: [expect.stringContaining("seat folder"),
          ...(baseline.ok ? baseline.warnings ?? [] : [])] });
        expect(prepareSeatFolder).toHaveBeenCalledExactlyOnceWith(name, true);
        expect(managed ? tmux.sendShellCommand : tmux.sendText).toHaveBeenCalledOnce();
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });
});

// Exact command assertions describe default launches; managed-restore-read-access covers explicit daemon/seat roots.
beforeEach(() => { vi.stubEnv("OPENRIG_COMPACTION_OUT_ROOT", undefined); });
afterEach(() => { vi.unstubAllEnvs(); });

const probeEvidence = expect.objectContaining({
  status: expect.any(String), code: expect.any(String),
  capture: { lines: expect.any(Number), bytes: expect.any(Number), sha256: expect.stringMatching(/^[a-f0-9]{64}$/), columns: null, rows: null },
});

describe("Claude directory trust is never ready or auto-driven", () => {
  const dialog = fs.readFileSync(new URL("./fixtures/claude-additional-directory-2.1.357.txt", import.meta.url), "utf8")
    .split("\n").filter(row => !row.startsWith("# ")).join("\n");

  it("checkReady reports the native dialog as attention, not a ready process", async () => {
    const tmux = mockTmux();
    vi.mocked(tmux.capturePaneContent).mockResolvedValue(dialog);
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), autoDriveProviderPrompts: true });
    expect(await adapter.checkReady(makeBinding())).toMatchObject({ ready: false, code: "claude_additional_directory_gate" });
    expect(isAttentionRequiredReadinessCode("claude_additional_directory_gate")).toBe(true);
    expect(tmux.sendText).not.toHaveBeenCalled();
    expect(tmux.sendKeys).not.toHaveBeenCalled();
  });

  it.each([false, true])("resume reports attention without choosing an option (autoDrive: %s)", async autoDriveProviderPrompts => {
    const tmux = mockTmux();
    vi.mocked(tmux.capturePaneContent).mockResolvedValue(dialog);
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), autoDriveProviderPrompts, sleep: async () => {} });
    expect(await adapter.launchHarness(makeBinding(), { name: "dev-builder@demo", resumeToken: "same" }))
      .toMatchObject({ ok: false, recovery: "attention_required" });
    expect(tmux.sendText).toHaveBeenCalledTimes(1);
    expect(vi.mocked(tmux.sendKeys).mock.calls.map(call => call[1])).toEqual([["Enter"]]);
  });
});

// The launch these resume tests dispatch (the acceptEdits floor, no auto-mode block): a resume kept
// for attention now carries it on the result (claude-code-adapter.ts:705), so the exact-result
// expectations below pin it.
const keptAppliedLaunch = {
  runtime: "claude-code",
  axis: "permission",
  state: "observed",
  value: "acceptEdits",
  reason: "emitted_launch_arguments",
  claudeAutoMode: null,
};

function mockTmux(): TmuxAdapter {
  return {
    sendText: vi.fn(async () => ({ ok: true as const })),
    hasSession: vi.fn(async () => true),
    getPaneCommand: vi.fn(async () => "claude"),
    capturePaneContent: vi.fn(async () => ""),
    createSession: vi.fn(async () => ({ ok: true as const })),
    killSession: vi.fn(async () => ({ ok: true as const })),
    listSessions: vi.fn(async () => []),
    listWindows: vi.fn(async () => []),
    listPanes: vi.fn(async () => []),
    getPanePid: vi.fn(async () => null),
    sendKeys: vi.fn(async () => ({ ok: true as const })),
  } as unknown as TmuxAdapter;
}

function mockFs(files?: Record<string, string>): ClaudeAdapterFsOps {
  const store: Record<string, string> = { ...files };
  return {
    readFile: (p: string) => { if (p in store) return store[p]!; throw new Error(`Not found: ${p}`); },
    readBytes: (p: string) => { if (p in store) return Buffer.from(store[p]!); throw new Error(`Not found: ${p}`); },
    writeFile: (p: string, c: string) => { store[p] = c; },
    exists: (p: string) => p in store,
    mkdirp: () => {},
    copyFile: (from: string, to: string) => { if (!(from in store)) throw new Error(`Not found: ${from}`); store[to] = store[from]!; },
    listFiles: (dir: string) => Object.keys(store).filter((k) => k.startsWith(dir + "/")).map((k) => k.slice(dir.length + 1)),
    _store: store,
  } as ClaudeAdapterFsOps & { _store: Record<string, string> };
}

function makeBinding(cwd = "/project"): NodeBinding {
  return {
    id: "b1", nodeId: "n1", tmuxSession: "r01-impl", tmuxWindow: null, tmuxPane: null,
    cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd,
  };
}

it.each(["fresh", "resume", "fork"] as const)("delivers oversized composed Claude settings by file on %s input", async kind => {
  const stateDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "claude-settings-"));
  const tmux = mockTmux();
  // A resume of a blank pane under Claude's process runs the longer wait; this cell is about the command sent.
  const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), stateDir, sleep: async () => {} });
  const deny = Array.from({ length: 2000 }, (_, i) => `Read(/example/restricted/${i}/${"x".repeat(70)}/**)`);
  const result = await adapter.launchHarness({ ...makeBinding(), claudePermissions: { deny } }, {
    name: "dev-builder@workshop", ...(kind === "resume" ? { resumeToken: "previous" } : {}),
    ...(kind === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent" } } : {}),
  });
  try {
    expect(result).toMatchObject({ ok: true });
    const command = vi.mocked(tmux.sendText).mock.calls[0]![1];
    const file = /--settings'? '([^']+\.json)'/.exec(command)?.[1];
    expect(file).toBeDefined();
    expect(JSON.parse(fs.readFileSync(file!, "utf8")).permissions.deny).toEqual(deny);
    expect(fs.statSync(file!).mode & 0o777).toBe(0o600);
    expect(command).not.toContain(deny[0]);
  } finally { fs.rmSync(stateDir, { recursive: true, force: true }); }
});

// A classic launch that types `claude` names the file its pane shell writes the lookup to, on every route, so startup
// records the start path the shell found (an alias or function included) rather than reconstructing it.
it.each(["fresh", "resume", "fork"] as const)("a classic %s launch returns its lookup file", async kind => {
  const stateDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "claude-lookup-"));
  try {
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: mockFs(), stateDir, sleep: async () => {} });
    const result = await adapter.launchHarness(makeBinding(), { name: "seat", ...(kind === "resume" ? { resumeToken: "previous" } : {}),
      ...(kind === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent" } } : {}) });
    expect(result).toMatchObject({ ok: true, classicLookupFile: expect.stringContaining(nodePath.join(stateDir, "run", "claude-lookup", "n1-")) });
  } finally { fs.rmSync(stateDir, { recursive: true, force: true }); }
});

describe("automatic new-team Auto availability", () => {
  const fallback = { kernelAuthority: false, teamPermissionDefault: true };
  it.each(["missing", "context", "capability"] as const)("reports %s support and sends the prior launch arguments", async kind => {
    const tmux = mockTmux();
    const prepare = vi.fn(async () => { throw new NativePermissionSupportUnavailable(kind + " unavailable"); });
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {},
      ...(kind === "missing" ? {} : { claudeManagedLaunch: { prepare } as never }) });
    const result = await adapter.launchHarness({ ...makeBinding(), permissionMode: "auto", automaticPermissionFallback: fallback }, { name: "seat" });
    expect(result).toMatchObject({ ok: true });
    expect(result.warnings?.join(" ")).toMatch(/Native Auto default unavailable/);
    const command = vi.mocked(tmux.sendText).mock.calls[0]![1];
    expect(command).toContain("--permission-mode acceptEdits");
    expect(command).not.toContain("--permission-mode auto");
  });
  it.each(["manual", "auto"])("keeps an explicit %s choice when support is unavailable", async mode => {
    const tmux = mockTmux();
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs() });
    expect(await adapter.launchHarness({ ...makeBinding(), permissionMode: mode }, { name: "seat" })).toMatchObject({ ok: false });
    expect(tmux.sendText).not.toHaveBeenCalled();
  });
  it("does not treat a conflicting target as unavailable support", async () => {
    const tmux = mockTmux();
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), claudeManagedLaunch: {
      prepare: async () => { throw new Error("Claude managed launch target disagrees with the current binding"); },
    } as never });
    expect(await adapter.launchHarness({ ...makeBinding(), permissionMode: "auto", automaticPermissionFallback: fallback }, { name: "seat" }))
      .toMatchObject({ ok: false, error: expect.stringContaining("disagrees") });
    expect(tmux.sendText).not.toHaveBeenCalled();
  });
  it("still sends native Auto when the managed launch is available", async () => {
    const tmux = mockTmux(); tmux.sendShellCommand = vi.fn(async () => ({ ok: true as const }));
    const command = vi.fn((_args: string[]) => "managed-launch");
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), claudeManagedLaunch: {
      prepare: async () => ({ command, warnings: [], assertCurrent: () => {} }),
    } as never });
    const result = await adapter.launchHarness({ ...makeBinding(), permissionMode: "auto", automaticPermissionFallback: fallback }, { name: "seat" });
    expect(result).toMatchObject({ ok: true });
    expect(command.mock.calls[0]![0]).toEqual(expect.arrayContaining(["--permission-mode", "auto"]));
    expect(result.warnings?.join(" ") ?? "").not.toContain("Auto default unavailable");
  });
  it("does not put a POSIX folder guard around a Windows restart fallback", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      const command = vi.fn(async () => "WINDOWS_RENDERED_LAUNCH");
      const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: mockFs(),
        seatLaunchEnvironment: { command } as unknown as SeatLaunchEnvironment });
      const result = await adapter.buildRestartCommand({ ...makeBinding("C:\\work"), permissionMode: "auto", automaticPermissionFallback: fallback },
        { resumeToken: "11111111-2222-4333-8444-555555555555", executable: "claude", args: [], configDir: null });
      expect(result).toMatchObject({ ok: true, command: "WINDOWS_RENDERED_LAUNCH", posix: false });
      expect(command).toHaveBeenCalledTimes(1);
    } finally { Object.defineProperty(process, "platform", platform); }
  });
  it.each([true, false].flatMap(hasCwd => ["plain", "token", "account", "account-token-wrapper", "fish", "no-envelope"].map(prefix => ({ hasCwd, prefix }))))(
    "rebuilds a restart with the prior mode, restore reads and cwd ($hasCwd, $prefix)", async ({ hasCwd, prefix }) => {
    const tmux = mockTmux();
    const stateDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "restart-fallback-"));
    try {
      const cwd = nodePath.join(stateDir, "project's folder"); fs.mkdirSync(cwd);
      const account = prefix.startsWith("account"), tokenStep = prefix.includes("token"), wrapped = prefix.includes("wrapper");
      const identity = { OPENRIG_NODE_ID: "n1", OPENRIG_SESSION_NAME: "r01-impl", OPENRIG_RUNTIME: "claude-code", OPENRIG_OCCUPANT_GENERATION: "old-generation" };
      tmux.getSessionEnv = vi.fn(async (_session, key) => identity[key as keyof typeof identity] ?? null);
      tmux.getPaneCommand = vi.fn(async () => prefix === "fish" ? "fish" : "sh");
      const rig = nodePath.join(stateDir, "rig"); fs.writeFileSync(rig, "#!/bin/sh\nprintf paired-rig\n", { mode: 0o700 });
      const wrapper = nodePath.join(stateDir, "wrapper");
      fs.writeFileSync(wrapper, '#!/bin/sh\nexport WRAPPER_CWD="$PWD"\nexec "$@"\n', { mode: 0o700 });
      const launch = new SeatLaunchEnvironment(tmux, { OPENRIG_HOME: stateDir, OPENRIG_URL: "http://127.0.0.1:1", PATH: process.env.PATH }, stateDir, rig,
        undefined, () => account ? nodePath.join(stateDir, "account") : undefined);
      const managed = { prepare: async () => { throw new NativePermissionSupportUnavailable("fixture support unavailable"); },
        seatTokenLaunch: () => tokenStep ? { step: 'export TOKEN_STEP_CWD="$PWD"', warnings: [], ref: { kind: "api-key" } } : null };
      const executable = nodePath.join(stateDir, "claude");
      fs.writeFileSync(executable, `#!${process.execPath}\nconsole.log(JSON.stringify({cwd:process.cwd(),args:process.argv.slice(2),packetRoot:process.env.OPENRIG_COMPACTION_PACKET_ROOT,node:process.env.OPENRIG_NODE_ID,session:process.env.OPENRIG_SESSION_NAME,runtime:process.env.OPENRIG_RUNTIME,generation:process.env.OPENRIG_OCCUPANT_GENERATION,path:process.env.PATH,config:process.env.CLAUDE_CONFIG_DIR,resume:process.env.OPENRIG_RESUME_LAUNCH,tokenCwd:process.env.TOKEN_STEP_CWD,wrapperCwd:process.env.WRAPPER_CWD,providerPresent:!!process.env.ANTHROPIC_API_KEY}));\n`, { mode: 0o700 });
      const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), stateDir, restoreReadPolicy: () => ({ workspaceRoot: "/team" }),
        ...(prefix === "no-envelope" ? {} : { seatLaunchEnvironment: launch, claudeManagedLaunch: managed as never }) });
      const token = "11111111-1111-4111-8111-111111111111";
      const result = await adapter.buildRestartCommand({ ...makeBinding(hasCwd ? cwd : ""), launchGeneration: "current-generation", ...(wrapped ? { launchWrapper: [wrapper] } : {}), permissionMode: "auto", automaticPermissionFallback: fallback }, {
        resumeToken: token, executable, configDir: prefix === "no-envelope" ? null : nodePath.join(stateDir, "running config"),
        args: ["--permission-mode", "auto", "--model", "sonnet", "--settings", JSON.stringify({ custom: "kept", permissions: { allow: ["Read(/old-restore)"] } })],
      });
      expect(result.ok).toBe(true); if (!result.ok) return;
      expect(result.command).toContain("'--permission-mode' 'acceptEdits'");
      expect(result.command).not.toContain("'auto'");
      expect(result.command).toContain("'--model' 'sonnet'");
      // Execute the exact built command from a different directory; the stand-in only reports its own argv/env/cwd.
      const inherited = { PATH: "/usr/bin:/bin", OPENRIG_NODE_ID: "inherited-node", OPENRIG_SESSION_NAME: "inherited-session", OPENRIG_RUNTIME: "inherited-runtime", OPENRIG_OCCUPANT_GENERATION: "inherited-generation", ANTHROPIC_API_KEY: "fixture-only" };
      // Exercise fish itself when installed, as well as its command-composer branch on every platform.
      const shell = prefix === "fish" && fs.existsSync("/usr/bin/fish") ? "/usr/bin/fish" : "/bin/sh";
      const shellArgs = shell.endsWith("/fish") ? ["--no-config", "-c"] : ["-c"];
      const sent = JSON.parse(execFileSync(shell, [...shellArgs, result.command], { cwd: stateDir, env: inherited, encoding: "utf8" }));
      expect(sent.cwd).toBe(hasCwd ? cwd : stateDir);
      if (prefix !== "no-envelope") {
        expect(sent).toMatchObject({ node: "n1", session: "r01-impl", runtime: "claude-code", generation: "current-generation", config: nodePath.join(stateDir, "running config") });
        const [owned, ...rest] = sent.path.split(":");
        expect(rest.join(":")).toBe(inherited.PATH);
        expect(fs.realpathSync(nodePath.join(owned, "rig"))).toBe(fs.realpathSync(rig));
        expect(sent.providerPresent).toBe(!account);
      }
      expect(sent.resume).toBe(token);
      expect(sent.tokenCwd).toBe(tokenStep ? sent.cwd : undefined);
      expect(sent.wrapperCwd).toBe(wrapped ? sent.cwd : undefined);
      expect(result.posix).toBe(hasCwd || tokenStep);
      tmux.sendShellCommand = vi.fn(async () => ({ ok: true as const }));
      vi.spyOn(adapter, "verifyRestartInPane").mockResolvedValue({ ok: true });
      await adapter.sendRestartCommand(makeBinding(hasCwd ? cwd : ""), result, { resumeToken: token, executable });
      expect(tmux.sendShellCommand).toHaveBeenCalledWith("r01-impl", result.command, undefined,
        { sourceInPane: true, ...(hasCwd || tokenStep ? { posix: true } : {}) });
      // The cwd guard must also stop every setup statement when the folder is gone.
      if (hasCwd) {
        fs.rmdirSync(cwd);
        expect(() => execFileSync(shell, [...shellArgs, result.command], { cwd: stateDir, env: inherited, stdio: "pipe" })).toThrow();
      }
      expect(sent.args[sent.args.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
      expect(sent.args[sent.args.indexOf("--model") + 1]).toBe("sonnet");
      expect(sent.args.slice(-2)).toEqual(["--resume", token]);
      const settings = JSON.parse(sent.args[sent.args.indexOf("--settings") + 1]);
      expect(settings.custom).toBe("kept");
      expect(sent.packetRoot).toBeUndefined();
      // Both an explicit runner root and the ordinary home default keep their grant without a launch override.
      expect(settings.permissions.allow).toContain(`Read(/${compactionPacketRoot(stateDir)}/${token}-*/restore-instructions.md)`);
      expect(settings.permissions.allow).toContain(`Read(/${stateDir}/compaction/restore-pending/r01-impl.json)`);
      expect(result.warnings.join(" ")).toContain("Native Auto default unavailable");
      expect(result).toMatchObject({ appliedLaunch: { value: "acceptEdits", state: "observed", claudeAutoMode: null } });
    } finally { fs.rmSync(stateDir, { recursive: true, force: true }); }
  });
});

it("checks the captured settings actually sent on a provider continuation", async () => {
  const tmux = mockTmux();
  const stateDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "claude-settings-"));
  const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), stateDir, sleep: async () => {} });
  const result = await adapter.launchHarness({ ...makeBinding(), claudeExecutable: "/native/claude",
    claudeLaunch: { args: [`--settings=${JSON.stringify({ custom: "x".repeat(131072) })}`], warnings: [] } },
  { name: "dev-builder@workshop", resumeToken: "previous" });
  try {
    expect(result).toMatchObject({ ok: true });
    const command = vi.mocked(tmux.sendText).mock.calls[0]![1];
    const file = /--settings=([^']+\.json)'/.exec(command)?.[1];
    expect(file).toBeDefined();
    expect(JSON.parse(fs.readFileSync(file!, "utf8"))).toEqual({ custom: "x".repeat(131072) });
  } finally { fs.rmSync(stateDir, { recursive: true, force: true }); }
});

it("a continuation of an OpenRig settings file sends the new auto-mode block and retains the live file", async () => {
  const stateDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "claude-settings-"));
  const name = "builder@fixture", context = { openrigHome: stateDir, session: name };
  const live = transportClaudeSettings(["--settings", JSON.stringify({ custom: "x".repeat(70000), autoMode: { environment: ["old"] } })], context, []);
  const tmux = mockTmux(), adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), stateDir, sleep: async () => {} });
  try {
    const result = await adapter.launchHarness({ ...makeBinding(), claudeExecutable: "/native/claude",
      claudeLaunch: { args: live, warnings: [] }, claudeAutoMode: { environment: ["new"] } }, { name, resumeToken: "same" });
    expect(result).toMatchObject({ ok: true, appliedLaunch: { claudeAutoMode: { environment: ["new"] } } });
    const file = /--settings' '([^']+\.json)'/.exec(vi.mocked(tmux.sendText).mock.calls[0]![1])?.[1];
    expect(JSON.parse(fs.readFileSync(file!, "utf8"))).toEqual({ custom: "x".repeat(70000), autoMode: { environment: ["new"] } });
    expect(fs.existsSync(live[1]!)).toBe(true);
  } finally { fs.rmSync(stateDir, { recursive: true, force: true }); }
});

it("shares a poll's Claude idle-shell listings without collapsing each two-sample proof", async () => {
  let reads = 0;
  const startedAt = "Sat Jan  1 12:00:00 2000";
  const listProcesses = vi.fn(async () => {
    reads++;
    return [900, 910, 920].map((pid) => ({
      pid, ppid: 1, pgid: pid, tpgid: pid === 910 && reads === 3 ? 911 : pid,
      executableName: "bash", command: "/bin/bash", startedAt,
    }));
  });
  const tmux = mockTmux();
  tmux.getPaneCommand = vi.fn(async () => "bash");
  tmux.capturePaneContent = vi.fn(async () => "$ ");
  tmux.getPanePid = vi.fn(async (target) => Number(target));
  const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), listProcesses });
  const pass = new ObservationPass({ now: () => 0 });
  const codes = [];
  for (const pid of [900, 910, 920]) {
    const result = await adapter.checkReady({ ...makeBinding(), tmuxSession: String(pid) }, { observationPass: pass });
    codes.push("code" in result ? result.code : "ready");
  }
  expect(codes).toEqual(["returned_to_shell", "awaiting_runtime", "returned_to_shell"]);
  expect(reads).toBe(4);
});

// A fork handover's successor whose Claude runs as a child of a non-interactive inner shell (a launch the pane's shell
// sourced in a subshell, or a claude alias or function): the pane reads `bash`, the inner shell holds the foreground, and the
// screen has Claude's prompt but not its header. Readiness proves it by the fork's own --session-id, as it does a fresh launch,
// and a Claude naming another conversation there isn't this fork.
it.each([
  ["the fork's own session id", true],
  ["another conversation's session id", false],
] as const)("readiness of a forked Claude under an inner shell, when it names %s", async (_case, own) => {
  const forkId = "11111111-2222-4333-8444-555555555555";
  const named = own ? forkId : "99999999-8888-4777-8666-555555555555";
  const startedAt = "Sat Jan  1 12:00:00 2000";
  const rows = [
    { pid: 100, ppid: 1, pgid: 100, tpgid: 200, executableName: "bash", command: "-bash", startedAt },
    { pid: 200, ppid: 100, pgid: 200, tpgid: 200, executableName: "bash", command: "/bin/bash", startedAt },
    { pid: 300, ppid: 200, pgid: 200, tpgid: 200, executableName: "claude",
      command: `claude --permission-mode acceptEdits --resume parent --fork-session --session-id ${named} --name seat`, startedAt },
  ];
  const tmux = mockTmux();
  tmux.getPaneCommand = vi.fn(async () => "bash");
  tmux.capturePaneContent = vi.fn(async () => "earlier output\n❯ \n  ⏵⏵ bypass permissions on (shift+tab to cycle)");
  tmux.listPanes = vi.fn(async () => [{ id: "%1" }]) as unknown as TmuxAdapter["listPanes"];
  tmux.getPanePid = vi.fn(async () => 100);
  const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), listProcesses: async () => rows, sessionIdFactory: () => forkId });
  const binding = { ...makeBinding(), tmuxPane: "%1" };
  expect(await adapter.launchHarness(binding, { name: "seat", forkSource: { kind: "native_id", value: "parent" } }))
    .toMatchObject({ ok: true, resumeToken: forkId });
  const ready = await adapter.checkReady(binding);
  if (own) expect(ready).toMatchObject({ ready: true });
  else expect(ready).toMatchObject({ ready: false, code: "awaiting_runtime" });
});

// A Windows npm Claude runs as Node with the package's cli.js. A managed in-place launch that selected that pair (a reused
// start path) is ready only once its current-launch proof finds Node running that script, on a fork as on a fresh launch,
// and its result names both, so the launch's record can observe it and name Claude's file.
it.each(["fresh", "fork"] as const)("a managed in-place %s launch of a Windows npm Claude is proved as Node running its cli.js", async kind => {
  const node = "C:\\Program Files\\nodejs\\node.exe";
  const cli = "C:\\Users\\person\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js";
  const token = "11111111-2222-4333-8444-555555555555";
  const pane = { pid: 100, ppid: 1, platform: "win32" as const, executableName: "pwsh.exe", executablePath: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    command: "pwsh.exe", startedAt: "2026-01-01T00:00:00.000Z" };
  const claude = (script: string) => ({ pid: 200, ppid: 100, platform: "win32" as const, executableName: "node.exe", executablePath: node,
    command: `"${node}" "${script}" --permission-mode acceptEdits${kind === "fork" ? " --resume parent --fork-session" : ""} --session-id ${token} --name seat`,
    startedAt: "2026-01-01T00:00:01.000Z" });
  let rows = [pane, claude(cli)];
  const tmux = { ...mockTmux(), sendShellCommand: vi.fn(async () => ({ ok: true as const })) } as unknown as TmuxAdapter;
  tmux.getPaneCommand = vi.fn(async () => "node");
  // The pane's history, and the in-place launch's own current frame, which in-place readiness reads.
  tmux.capturePaneContent = vi.fn(async () => "Claude Code v2.1.330\n─────────\n❯ predecessor finished turn\n─────────\n  ⏵⏵ accept edits on (shift+tab to cycle)");
  (tmux as unknown as { capturePaneScreen: () => Promise<string> }).capturePaneScreen =
    vi.fn(async () => "Restored conversation\n─────────\n❯ \n─────────\n  ⏵⏵ accept edits on");
  tmux.listPanes = vi.fn(async () => [{ id: "%1" }]) as unknown as TmuxAdapter["listPanes"];
  tmux.getPanePid = vi.fn(async () => 100);
  const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, listProcesses: async () => rows as never, sessionIdFactory: () => token,
    claudeManagedLaunch: { prepare: async () => ({ command: () => "claude", assertCurrent: () => {}, configDir: "/fixture",
      executable: node, executableIsScript: false, selectedScript: cli }) } as never });
  const binding = { ...makeBinding(), tmuxPane: "%1", permissionMode: "acceptEdits" };
  const launch = { name: "seat", inPlace: true, ...(kind === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent" } } : {}) };
  const result = await adapter.launchHarness(binding, launch);
  expect(result).toMatchObject({ ok: true, resumeToken: token });
  const ready = await adapter.checkReady(binding);
  expect(ready, JSON.stringify(ready)).toMatchObject({ ready: true });
  expect(result).toMatchObject({ launchedExecutable: { path: node, isScript: false, script: cli } });
  // Node running another script, with the same conversation, isn't this launch's Claude.
  rows = [pane, claude("C:\\work\\tools\\helper.js")];
  await adapter.launchHarness(binding, launch);
  const other = await adapter.checkReady(binding);
  expect(other, JSON.stringify(other)).toMatchObject({ ready: false });
});

it("reduces enumerations for a sequential poll of Claude idle shells", async () => {
  const rows = Array.from({ length: 90 }, (_, i) => ({
    pid: 1000 + i, ppid: 1, pgid: 1000 + i, tpgid: 1000 + i,
    executableName: "bash", command: "/bin/bash", startedAt: "Sat Jan  1 12:00:00 2000",
  }));
  const listProcesses = vi.fn(async () => rows);
  const tmux = mockTmux();
  tmux.getPaneCommand = vi.fn(async () => "bash");
  tmux.capturePaneContent = vi.fn(async () => "$ ");
  tmux.getPanePid = vi.fn(async (target) => Number(target));
  const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), listProcesses });
  const poll = async (pass?: ObservationPass) => {
    for (let pid = 1000; pid < 1090; pid++) {
      const result = await adapter.checkReady({ ...makeBinding(), tmuxSession: String(pid) }, pass ? { observationPass: pass } : undefined);
      expect(result).toMatchObject({ ready: false, code: "returned_to_shell" });
    }
  };
  await poll();
  expect(listProcesses).toHaveBeenCalledTimes(180);
  listProcesses.mockClear();
  await poll(new ObservationPass({ now: () => 0 }));
  expect(listProcesses).toHaveBeenCalledTimes(91);
});

function makeEntry(overrides?: Partial<ProjectionEntry>): ProjectionEntry {
  return {
    category: "skill", effectiveId: "test-skill", sourceSpec: "base", sourcePath: "/agents/base",
    resourcePath: "skills/test", absolutePath: "/agents/base/skills/test/SKILL.md",
    classification: "safe_projection", ...overrides,
  };
}

it("warning-only capture on a classic pod-aware resume still dispatches the ordinary command", async () => {
  const tmux = mockTmux();
  const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });
  await adapter.launchHarness({ ...makeBinding(), launchPosture: "floor", claudeExecutable: "/native/claude", claudeLaunch: { warnings: ["capture unavailable"] } }, { name: "seat", resumeToken: "same" });
  expect(tmux.sendText).toHaveBeenCalledWith(expect.any(String), expect.stringContaining("--permission-mode acceptEdits"));
  expect(tmux.sendText).toHaveBeenCalledWith(expect.any(String), expect.stringContaining("--resume 'same'"));
});

it.each([false, true])("provider continuation keeps native options on the pod-aware path (private environment: %s)", async privateEnvironment => {
  const tmux = mockTmux();
  const stage = vi.fn(async (_session: string, command: string) => command);
  tmux.sendShellCommand = vi.fn(async () => ({ ok: true as const }));
  const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {},
    ...(privateEnvironment ? { seatLaunchEnvironment: { command: stage } as never } : {}) });
  const args = ["--settings", "/custom rules/settings.json", "--model", "opus", "--permission-mode", "auto"];
  const result = await adapter.launchHarness({ ...makeBinding(), claudeExecutable: "/native/claude",
    claudeLaunch: { args, configDir: "/custom config", warnings: [] } }, { name: "seat", resumeToken: "same" });
  const command = privateEnvironment ? stage.mock.calls[0]![1] : vi.mocked(tmux.sendText).mock.calls[0]![1];
  expect(command).toContain("'--settings' '/custom rules/settings.json' '--model' 'opus'");
  expect(command).toContain("'--resume' 'same'");
  expect(command).toContain("OPENRIG_RESUME_LAUNCH='same'");
  if (privateEnvironment) expect(command).toContain("CLAUDE_CONFIG_DIR='/custom config'");
  else {
    expect(command).not.toContain("CUSTOM_SETTING");
    expect(result.warnings?.join(" ")).toContain("cannot privately apply");
  }
});

it("the pod-aware managed continuation retains custom options and the current resume marker", async () => {
  const tmux = mockTmux();
  tmux.sendShellCommand = vi.fn(async () => ({ ok: true as const }));
  const command = vi.fn(() => "private-launch");
  const prepare = vi.fn(async () => ({ command, assertCurrent: () => {}, warnings: [] }));
  const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, claudeManagedLaunch: { prepare } as never });
  const launch = { args: ["--settings", "/custom rules.json", "--model", "opus"], configDir: "/custom config", warnings: [] };
  await adapter.launchHarness({ ...makeBinding(), permissionMode: "auto", claudeExecutable: "/native/claude", claudeLaunch: launch }, { name: "seat", resumeToken: "same" });
  expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ continuationConfigDir: launch.configDir }), "auto");
  expect(command).toHaveBeenCalledWith([...launch.args, "--permission-mode", "auto", "--resume", "same"], { OPENRIG_RESUME_LAUNCH: "same" });
});

// The pod-aware resume of captured arguments carries the model the one continuation rule picks (resolveContinuationModel),
// and its notes say which evidence decided it, only when those arguments were what it sent.
describe("a pod-aware continuation of captured arguments carries the model the continuation rule picks", () => {
  async function continueWith(running: string[], extra: Partial<NodeBinding> = {}, opts: { resumeToken?: string } = { resumeToken: "same" }) {
    const tmux = mockTmux();
    tmux.sendShellCommand = vi.fn(async () => ({ ok: true as const }));
    const command = vi.fn((_args: string[]) => "private-launch");
    const prepare = vi.fn(async () => ({ command, assertCurrent: () => {}, warnings: [] }));
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, claudeManagedLaunch: { prepare } as never });
    vi.spyOn(adapter as any, "verifyResumeLaunch").mockResolvedValue({ ok: true });
    const result = await adapter.launchHarness({ ...makeBinding(), permissionMode: "auto", claudeExecutable: "/native/claude",
      claudeLaunch: { args: running, configDir: null, warnings: [] }, ...extra }, { name: "seat", ...opts });
    return { sent: command.mock.calls[0]![0], warnings: (result as { warnings?: string[] }).warnings ?? [] };
  }

  it("keeps the running --model over a differing saved model, and says the saved one isn't applied", async () => {
    const { sent, warnings } = await continueWith(["--settings", "/custom rules.json", "--model", "opus"], { model: "sonnet" });
    expect(sent).toEqual(["--settings", "/custom rules.json", "--model", "opus", "--permission-mode", "auto", "--resume", "same"]);
    expect(warnings).toContain("The running --model opus is kept; the saved model sonnet isn't applied.");
  });

  it("carries the saved model when the running launch had no --model", async () => {
    const { sent, warnings } = await continueWith(["--settings", "/custom rules.json"], { model: "sonnet" });
    expect(sent).toEqual(["--settings", "/custom rules.json", "--model", "sonnet", "--permission-mode", "auto", "--resume", "same"]);
    expect(warnings).toContain("Carries the saved model sonnet (the running launch had no --model).");
  });

  it("carries no --model when the running launch had none and none is saved, and doesn't call that kept", async () => {
    const { sent, warnings } = await continueWith(["--settings", "/custom rules.json"]);
    expect(sent).not.toContain("--model");
    expect(warnings).toContain("No --model is carried: no model is saved, so Claude's own resume choice applies.");
    expect(warnings.join(" ")).not.toMatch(/--model\S* is kept|no --model flag/);
  });

  it("a model kept for this launch replaces the running --model", async () => {
    const { sent, warnings } = await continueWith(["--model", "opus", "--settings", "/custom rules.json"],
      { model: "fable", claudeLaunch: { args: ["--model", "opus", "--settings", "/custom rules.json"], configDir: null, warnings: [], keepModel: "fable" } });
    expect(sent).toEqual(["--model", "fable", "--settings", "/custom rules.json", "--permission-mode", "auto", "--resume", "same"]);
    expect(warnings).toContain("Carries the model fable kept for this launch, in place of the running --model opus.");
  });

  it("a fresh launch is unchanged: it sends the saved model and no continuation notes", async () => {
    const { sent, warnings } = await continueWith(["--model", "opus"], { model: "sonnet" }, {});
    expect(sent).not.toContain("opus");
    expect(sent[sent.indexOf("--model") + 1]).toBe("sonnet");
    expect(warnings.join(" ")).not.toMatch(/is kept|replaces the running|Carries|No --model is carried/);
  });

  it("a resume that sends its ordinary arguments carries the saved model and no notes about the captured ones", async () => {
    // A classic resume without the running Claude's executable sends the seat's ordinary command, not the captured one.
    const tmux = mockTmux();
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });
    vi.spyOn(adapter as any, "verifyResumeLaunch").mockResolvedValue({ ok: true });
    const result = await adapter.launchHarness({ ...makeBinding(), launchPosture: "floor", model: "sonnet",
      claudeLaunch: { args: ["--model", "opus", "--dangerously-skip-permissions"], warnings: [] } }, { name: "seat", resumeToken: "same" });
    const typed = vi.mocked(tmux.sendText).mock.calls[0]![1];
    expect(typed).toContain("--model 'sonnet'");
    expect(typed).not.toContain("opus");
    expect(((result as { warnings?: string[] }).warnings ?? []).join(" ")).not.toMatch(/running --model|is kept|replaces the running/);
  });
});

it.each([
  ["replaces the running block with the saved one", { environment: ["$defaults", "Saved B"] }],
  ["drops the running block after a clear", undefined],
  ["drops the running block when the saved one can't be read", { unreadable: "Seat n1: the saved claude_auto_mode can't be read (broken), so launches don't send it." }],
] as const)("a managed continuation from captured arguments %s, and records what it sent", async (_label, choice) => {
  const tmux = mockTmux();
  tmux.sendShellCommand = vi.fn(async () => ({ ok: true as const }));
  const command = vi.fn((_args: string[]) => "private-launch");
  const prepare = vi.fn(async () => ({ command, assertCurrent: () => {}, warnings: [] }));
  const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, claudeManagedLaunch: { prepare } as never });
  const running = { permissions: { deny: ["Read(./private/**)"] }, autoMode: { environment: ["Running A"] } };
  const launch = { args: ["--settings", JSON.stringify(running), "--model", "opus"], configDir: null, warnings: [] };
  const result = await adapter.launchHarness({ ...makeBinding(), permissionMode: "auto", claudeExecutable: "/native/claude", claudeLaunch: launch,
    ...(choice ? { claudeAutoMode: choice as never } : {}) }, { name: "seat", resumeToken: "same" });
  const sent = command.mock.calls[0]![0];
  const block = choice && !("unreadable" in choice) ? choice : undefined;
  expect(JSON.parse(sent[sent.indexOf("--settings") + 1]!)).toEqual({ permissions: running.permissions, ...(block ? { autoMode: block } : {}) });
  expect(result).toMatchObject({ ok: true, appliedLaunch: { claudeAutoMode: block ?? null } });
});

// #4488: a launch that names no executable (a move back, a mode change, a fresh relaunch) starts through the seat's
// most recent recorded start path, on either route; with no usable record, each route keeps its own lookup.
describe("a launch that names no executable reuses the seat's recorded start path", () => {
  const record = (launcher: string | null, extra: Partial<ClaudeLaunchRecord> = {}): ClaudeLaunchRecord =>
    ({ pid: 1, startedAt: "Sat Jan  1 12:00:00 2000", launcher, launcherHow: "the pane shell's `claude`", executable: launcher, version: "2.1.1", by: "startup", ...extra });
  function launcherFile(name = "claude"): { launcher: string; done: () => void } {
    const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "claude-start-path-"));
    const launcher = nodePath.join(dir, name);
    fs.mkdirSync(nodePath.dirname(launcher), { recursive: true });
    fs.writeFileSync(launcher, "#!/bin/sh\nexec true\n", { mode: 0o755 });
    return { launcher, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
  }

  it("classic: runs the recorded launcher and records it as the start path again", async () => {
    const { launcher, done } = launcherFile();
    try {
      const tmux = mockTmux();
      const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, seatStartPath: () => record(launcher) });
      const result = await adapter.launchHarness(makeBinding(), { name: "seat", resumeToken: "same" });
      // The launcher is resolved at this launch (an update repoints it), and the record names both.
      const selected = fs.realpathSync(launcher);
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true,
        launchedExecutable: { path: selected, isScript: true, launcher, launcherHow: "the seat's recorded start path, reused" } });
      expect(vi.mocked(tmux.sendText).mock.calls[0]![1]).toContain(`exec '${selected}'`);
    } finally { done(); }
  });

  it("a native installer's launcher repointed by an update: the next launch runs the new version through the same launcher", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "claude-start-path-")));
    try {
      const versions = nodePath.join(dir, "share", "claude", "versions"), launcher = nodePath.join(dir, "bin", "claude");
      fs.mkdirSync(versions, { recursive: true }); fs.mkdirSync(nodePath.dirname(launcher));
      for (const v of ["2.1.300", "2.1.301"]) fs.writeFileSync(nodePath.join(versions, v), "\x7fELF", { mode: 0o755 });
      fs.symlinkSync(nodePath.join(versions, "2.1.300"), launcher);
      const tmux = mockTmux();
      const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, seatStartPath: () => record(launcher) });
      const first = await adapter.launchHarness(makeBinding(), { name: "seat", resumeToken: "same" });
      fs.rmSync(launcher); fs.symlinkSync(nodePath.join(versions, "2.1.301"), launcher);
      const second = await adapter.launchHarness(makeBinding(), { name: "seat", resumeToken: "same" });
      expect(first).toMatchObject({ launchedExecutable: { path: nodePath.join(versions, "2.1.300"), launcher } });
      expect(second).toMatchObject({ launchedExecutable: { path: nodePath.join(versions, "2.1.301"), launcher } });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("managed: hands the recorded launcher to the managed launch instead of OpenRig's PATH", async () => {
    const { launcher, done } = launcherFile();
    try {
      const tmux = mockTmux();
      tmux.sendShellCommand = vi.fn(async () => ({ ok: true as const }));
      const prepare = vi.fn(async () => ({ command: vi.fn(() => "private-launch"), assertCurrent: () => {}, warnings: [] }));
      const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, claudeManagedLaunch: { prepare } as never,
        seatStartPath: () => record(launcher) });
      await adapter.launchHarness({ ...makeBinding(), permissionMode: "auto" }, { name: "seat", resumeToken: "same" });
      expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ executable: fs.realpathSync(launcher) }), "auto");
    } finally { done(); }
  });

  it.each([
    ["a version file", "versions/2.1.300"],
    ["a launcher that's gone", null],
  ] as const)("%s isn't reused: the classic launch looks `claude` up in its shell", async (_label, name) => {
    const made = name ? launcherFile(name) : null;
    try {
      const tmux = mockTmux();
      const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {},
        seatStartPath: () => record(made?.launcher ?? "/no/such/install/claude") });
      const result = await adapter.launchHarness(makeBinding(), { name: "seat", resumeToken: "same" });
      expect(result).toMatchObject({ ok: true });
      expect(result.ok && result.launchedExecutable).toBeFalsy();
      expect(vi.mocked(tmux.sendText).mock.calls[0]![1]).not.toContain("exec '");
    } finally { made?.done(); }
  });

  it("an executable the launch names wins over the record", async () => {
    const { launcher, done } = launcherFile();
    try {
      const tmux = mockTmux();
      const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, seatStartPath: () => record(launcher) });
      await adapter.launchHarness({ ...makeBinding(), claudeExecutable: "/native/claude" }, { name: "seat", resumeToken: "same" });
      const command = vi.mocked(tmux.sendText).mock.calls[0]![1];
      expect(command).toContain("'/native/claude'");
      expect(command).not.toContain(launcher);
    } finally { done(); }
  });

  it.each(["alias", "function"] as const)("a recorded shell %s: a managed launch says it ran OpenRig's `claude`; a classic one says nothing", async (kind) => {
    const tmux = mockTmux();
    tmux.sendShellCommand = vi.fn(async () => ({ ok: true as const }));
    const prepare = vi.fn(async () => ({ command: vi.fn(() => "private-launch"), assertCurrent: () => {}, warnings: [] }));
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, claudeManagedLaunch: { prepare } as never,
      seatStartPath: () => record(null, { paneShell: kind }) });
    const managed = await adapter.launchHarness({ ...makeBinding(), permissionMode: "auto" }, { name: "seat", resumeToken: "same" });
    expect(prepare).toHaveBeenCalledWith(expect.not.objectContaining({ executable: expect.anything() }), "auto");
    expect(managed.ok && managed.warnings?.join(" ")).toContain(`a shell ${kind} in its pane`);
    const classic = await adapter.launchHarness(makeBinding(), { name: "seat", resumeToken: "same" });
    expect(classic.ok && (classic.warnings ?? []).join(" ")).not.toContain("in its pane");
  });

  // When a new team's automatic Auto default isn't available, the launch falls back to a classic one, and the pane's shell
  // runs its own alias or function: no warning says OpenRig's `claude` ran instead.
  it.each(["alias", "function"] as const)("a recorded shell %s with an automatic Auto default that falls back to a classic launch: no PATH warning", async (kind) => {
    const tmux = mockTmux();
    const prepare = vi.fn(async () => { throw new NativePermissionSupportUnavailable("capability unavailable"); });
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, claudeManagedLaunch: { prepare } as never,
      seatStartPath: () => record(null, { paneShell: kind }) });
    const result = await adapter.launchHarness({ ...makeBinding(), permissionMode: "auto",
      automaticPermissionFallback: { kernelAuthority: false, teamPermissionDefault: true } }, { name: "seat", resumeToken: "same" });
    expect(result).toMatchObject({ ok: true });
    expect(result.warnings?.join(" ")).toMatch(/Native Auto default unavailable/);
    expect(result.warnings?.join(" ")).not.toContain("in its pane");
  });
});

// 51-07 A1 — a per-agent model declared in the spec must reach the claude launch command.
// binding.model already arrives (resolver → instantiator :1728); this pins the ADAPTER emitting it
// on all three launch builders. RED-first: the three --model tests fail on main (0 model refs in the
// adapter); the byte-identical + posture pins are invariants that stay green through the change.
describe("launchHarness — per-agent --model reaches the claude launch (51-07 A1)", () => {
  const MODEL = "claude-haiku-4-5";
  const POSTURE = claudePostureFlag(process.env, undefined); // the acceptEdits floor — the posture pin baseline

  const withModel = (model?: string): NodeBinding => ({ ...makeBinding(), model } as NodeBinding);
  const adapterWith = (tmux: TmuxAdapter) => new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });
  const lastCmd = (tmux: TmuxAdapter): string => {
    const calls = (tmux.sendText as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    return (calls[calls.length - 1]?.[1] as string) ?? "";
  };

  it("uses the retained executable for a same-conversation continuation", async () => {
    const tmux = mockTmux();
    await adapterWith(tmux).launchHarness({ ...makeBinding(), claudeExecutable: "/native tools/claude" }, { name: "seat", resumeToken: "original" });
    expect(lastCmd(tmux)).toContain("exec '/native tools/claude'");
    expect(lastCmd(tmux)).toContain("--resume 'original'");
  });

  it("FRESH launch emits --model when the binding declares one", async () => {
    const tmux = mockTmux();
    await adapterWith(tmux).launchHarness(withModel(MODEL), { name: "seat" });
    expect(lastCmd(tmux)).toContain(`--model '${MODEL}'`);
  });

  it("RESUME launch emits --model", async () => {
    const tmux = mockTmux();
    await adapterWith(tmux).launchHarness(withModel(MODEL), { name: "seat", resumeToken: "tok-123" });
    expect(lastCmd(tmux)).toContain(`--model '${MODEL}'`);
  });

  it("FORK launch emits --model", async () => {
    const tmux = mockTmux();
    await adapterWith(tmux).launchHarness(withModel(MODEL), { name: "seat", forkSource: { kind: "native_id", value: "parent-xyz" } });
    expect(lastCmd(tmux)).toContain(`--model '${MODEL}'`);
  });

  // absent → deterministic bytes (no --model added). Baseline now carries the OPR.0.5.3.1
  // classic-renderer prefix by default (see the scrollback-restore describe below).
  it("absent model → the resume command is exact bytes (no --model, posture intact)", async () => {
    const tmux = mockTmux();
    await adapterWith(tmux).launchHarness(withModel(undefined), { name: "seat", resumeToken: "tok-123" });
    expect(lastCmd(tmux)).toBe(`OPENRIG_RESUME_LAUNCH='tok-123' CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 claude ${POSTURE} --resume 'tok-123' --name seat`);
  });

  // D1 pin — posture BYTE-UNCHANGED both directions: the ONLY delta with/without model is the
  // additive ` --model '<x>'`; posture and every other token are byte-identical.
  it("adds ONLY --model — posture and structure byte-unchanged (additive-only)", async () => {
    const tmuxNo = mockTmux(); await adapterWith(tmuxNo).launchHarness(withModel(undefined), { name: "seat", resumeToken: "T" });
    const tmuxYes = mockTmux(); await adapterWith(tmuxYes).launchHarness(withModel(MODEL), { name: "seat", resumeToken: "T" });
    const noModel = lastCmd(tmuxNo), withMdl = lastCmd(tmuxYes);
    expect(noModel).toContain(POSTURE);
    expect(withMdl).toContain(POSTURE);
    expect(withMdl.replace(` --model '${MODEL}'`, "")).toBe(noModel);
  });
});

describe("launchHarness — per-agent --effort reaches the claude launch (#75)", () => {
  const EFFORT = "high";
  const POSTURE = claudePostureFlag(process.env, undefined);

  const withEffort = (effort?: string, model?: string): NodeBinding => ({ ...makeBinding(), effort, model } as NodeBinding);
  const adapterWith = (tmux: TmuxAdapter) => new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });
  const lastCmd = (tmux: TmuxAdapter): string => {
    const calls = (tmux.sendText as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    return (calls[calls.length - 1]?.[1] as string) ?? "";
  };

  it("FRESH launch emits --effort when the binding declares one", async () => {
    const tmux = mockTmux();
    await adapterWith(tmux).launchHarness(withEffort(EFFORT), { name: "seat" });
    expect(lastCmd(tmux)).toContain(`--effort '${EFFORT}'`);
  });

  it("RESUME launch emits --effort", async () => {
    const tmux = mockTmux();
    await adapterWith(tmux).launchHarness(withEffort(EFFORT), { name: "seat", resumeToken: "tok-123" });
    expect(lastCmd(tmux)).toContain(`--effort '${EFFORT}'`);
  });

  it("FORK launch emits --effort", async () => {
    const tmux = mockTmux();
    await adapterWith(tmux).launchHarness(withEffort(EFFORT), { name: "seat", forkSource: { kind: "native_id", value: "parent-xyz" } });
    expect(lastCmd(tmux)).toContain(`--effort '${EFFORT}'`);
  });

  it("emits both --model and --effort when both declared", async () => {
    const tmux = mockTmux();
    await adapterWith(tmux).launchHarness(withEffort(EFFORT, "claude-haiku-4-5"), { name: "seat", resumeToken: "tok-123" });
    expect(lastCmd(tmux)).toContain(`--model 'claude-haiku-4-5'`);
    expect(lastCmd(tmux)).toContain(`--effort '${EFFORT}'`);
  });

  it("absent effort → command byte-identical", async () => {
    const tmuxNo = mockTmux(); await adapterWith(tmuxNo).launchHarness(withEffort(undefined), { name: "seat", resumeToken: "T" });
    const tmuxYes = mockTmux(); await adapterWith(tmuxYes).launchHarness(withEffort(EFFORT), { name: "seat", resumeToken: "T" });
    const noEffort = lastCmd(tmuxNo), withEff = lastCmd(tmuxYes);
    expect(noEffort).toContain(POSTURE);
    expect(withEff).toContain(POSTURE);
    expect(withEff.replace(` --effort '${EFFORT}'`, "")).toBe(noEffort);
  });
});

// OPR.0.5.3.1 slice 01 — Claude scrollback restore. Every managed launch path must prepend
// CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 by default (classic renderer -> native scrollback);
// an explicit OPENRIG_CLAUDE_DISABLE_ALTERNATE_SCREEN=0 opts back into fullscreen (byte-identical
// to pre-change). RED-first: the default-prefix pins fail on main (adapter emits no prefix).
describe("launchHarness — classic-renderer env prefix (OPR.0.5.3.1 scrollback restore)", () => {
  const POSTURE = claudePostureFlag(process.env, undefined);
  const adapterWith = (tmux: TmuxAdapter) => new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });
  const lastCmd = (tmux: TmuxAdapter): string => {
    const calls = (tmux.sendText as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    return (calls[calls.length - 1]?.[1] as string) ?? "";
  };
  const PREFIX = "CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 ";

  afterEach(() => {
    delete process.env.OPENRIG_CLAUDE_DISABLE_ALTERNATE_SCREEN;
  });

  it("FRESH launch prepends the classic-renderer prefix by default", async () => {
    const tmux = mockTmux();
    await adapterWith(tmux).launchHarness(makeBinding(), { name: "seat" });
    expect(lastCmd(tmux).startsWith(PREFIX + "claude ")).toBe(true);
  });

  it("RESUME launch carries the prefix", async () => {
    const tmux = mockTmux();
    await adapterWith(tmux).launchHarness(makeBinding(), { name: "seat", resumeToken: "tok-123" });
    expect(lastCmd(tmux)).toBe(`OPENRIG_RESUME_LAUNCH='tok-123' ${PREFIX}claude ${POSTURE} --resume 'tok-123' --name seat`);
  });

  it("FORK launch carries the prefix", async () => {
    const tmux = mockTmux();
    await adapterWith(tmux).launchHarness(makeBinding(), { name: "seat", forkSource: { kind: "native_id", value: "parent-xyz" } });
    expect(lastCmd(tmux).startsWith(PREFIX + "claude ")).toBe(true);
  });

  it("override OPENRIG_CLAUDE_DISABLE_ALTERNATE_SCREEN=0 omits the renderer prefix; the resume keeps its launch marker (#1077)", async () => {
    process.env.OPENRIG_CLAUDE_DISABLE_ALTERNATE_SCREEN = "0";
    const tmux = mockTmux();
    await adapterWith(tmux).launchHarness(makeBinding(), { name: "seat", resumeToken: "tok-123" });
    expect(lastCmd(tmux)).toBe(`OPENRIG_RESUME_LAUNCH='tok-123' claude ${POSTURE} --resume 'tok-123' --name seat`);
  });
});

// The non-managed launch command is parsed by the pane shell, so the resume token must stay one
// argument whatever it contains — the same quoting as the restore path (claude-resume.ts).
describe("launchHarness — the resume token is one shell argument", () => {
  const adapterWith = (tmux: TmuxAdapter) => new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });
  const lastCmd = (tmux: TmuxAdapter): string => {
    const calls = (tmux.sendText as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    return (calls[calls.length - 1]?.[1] as string) ?? "";
  };
  // Parse the command with a real shell; `claude` is a function that prints its argv, one per line.
  const argvOf = (cmd: string): string[] =>
    execFileSync("/bin/sh", ["-c", `claude() { printf '%s\\n' "$@"; }; ${cmd}`], { encoding: "utf8" }).split("\n").slice(0, -1);

  it.each(["tok; echo injected", "$(echo injected)", "two words", "it's"])("keeps %j after --resume as one argument", async (token) => {
    const tmux = mockTmux();
    await adapterWith(tmux).launchHarness(makeBinding(), { name: "seat", resumeToken: token });
    const argv = argvOf(lastCmd(tmux));
    expect(argv.slice(argv.indexOf("--resume"))).toEqual(["--resume", token, "--name", "seat"]);
  });

  it("gives a UUID token the same argv as the unquoted form", async () => {
    const token = "11111111-1111-4111-8111-111111111111";
    const tmux = mockTmux();
    await adapterWith(tmux).launchHarness(makeBinding(), { name: "seat", resumeToken: token });
    const cmd = lastCmd(tmux);
    expect(argvOf(cmd)).toEqual(argvOf(cmd.replace(`'${token}'`, token)));
    expect(argvOf(cmd).slice(-4)).toEqual(["--resume", token, "--name", "seat"]);
  });
});

// The seat name is parsed by the pane shell as well: a name that needs quoting is quoted, and one that doesn't stays bare.
describe("launchHarness — the seat name is one shell argument", () => {
  const adapterWith = (tmux: TmuxAdapter) => new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });
  const lastCmd = (tmux: TmuxAdapter): string => {
    const calls = (tmux.sendText as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    return (calls[calls.length - 1]?.[1] as string) ?? "";
  };
  const argvOf = (cmd: string): string[] =>
    execFileSync("/bin/sh", ["-c", `claude() { printf '%s\\n' "$@"; }; ${cmd}`], { encoding: "utf8" }).split("\n").slice(0, -1);
  const launch = (kind: string) => kind === "resume" ? { resumeToken: "tok-1" }
    : kind === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent-1" } } : {};
  const kinds = ["fresh", "resume", "fork"];

  it.each(kinds.flatMap((kind) => ["my seat", "it's", "a;b", "$(echo hi)"].map((name) => [kind, name])))(
    "%s launch keeps the name %j after --name as one argument", async (kind, name) => {
      const tmux = mockTmux();
      await adapterWith(tmux).launchHarness(makeBinding(), { name: name!, ...launch(kind!) });
      const argv = argvOf(lastCmd(tmux));
      expect(argv.slice(argv.indexOf("--name"))).toEqual(["--name", name]);
    });

  it.each(kinds)("%s launch prints a name that needs no quoting as it is", async (kind) => {
    const tmux = mockTmux();
    await adapterWith(tmux).launchHarness(makeBinding(), { name: "release-0.7", ...launch(kind) });
    expect(lastCmd(tmux).endsWith(" --name release-0.7")).toBe(true);
  });
});

// OPR.0.7.0.9: a seat's own launch additions (from its seat storage) reach every Claude launch builder: fresh, resume
// and fork, managed and not. Without them the command is byte-identical (the tests above).
describe("launchHarness — a seat's launch additions", () => {
  const additions = { agent: "openrig:reviewer", appendSystemPromptFile: "/home/u/Open Rig/state/seats/r/dev.impl/claude-code/additions/system-prompt.md", pluginDirs: [] };
  const binding = (): NodeBinding => ({ ...makeBinding(), launchAdditions: additions });
  const lastCmd = (tmux: TmuxAdapter): string => {
    const calls = (tmux.sendText as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    return (calls[calls.length - 1]?.[1] as string) ?? "";
  };
  const argvOf = (cmd: string): string[] =>
    execFileSync("/bin/sh", ["-c", `claude() { printf '%s\\n' "$@"; }; ${cmd}`], { encoding: "utf8" }).split("\n").slice(0, -1);
  const expected = ["--agent", "openrig:reviewer", "--append-system-prompt-file", additions.appendSystemPromptFile];
  const between = (argv: string[], flag: string) => argv.slice(argv.indexOf("--agent"), argv.indexOf(flag));

  it.each([
    ["fresh", {}, "--session-id"],
    ["resume", { resumeToken: "tok-1" }, "--resume"],
    ["fork", { forkSource: { kind: "native_id" as const, value: "parent-1" } }, "--resume"],
  ])("%s: the agent and the prompt file are passed, each one argument, before the identity", async (_name, opts, identityFlag) => {
    const tmux = mockTmux();
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });
    const result = await adapter.launchHarness(binding(), { name: "seat", ...opts });
    expect(result.ok).toBe(true);
    expect(between(argvOf(lastCmd(tmux)), identityFlag)).toEqual(expected);
  });

  it("managed: the same arguments reach the managed command", async () => {
    const tmux = { ...mockTmux(), sendShellCommand: vi.fn(async () => ({ ok: true as const })) } as unknown as TmuxAdapter;
    const seen: string[][] = [];
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, sessionIdFactory: () => "fresh-1",
      claudeManagedLaunch: { prepare: async () => ({ command: (args: readonly string[]) => { seen.push([...args]); return "claude"; }, assertCurrent: () => {}, configDir: "/fixture" }) } as never });
    const result = await adapter.launchHarness({ ...binding(), permissionMode: "acceptEdits" }, { name: "seat" });
    expect(result.ok).toBe(true);
    const args = seen[0]!;
    expect(args.slice(args.indexOf("--agent"), args.indexOf("--session-id"))).toEqual(expected);
  });
});

// OPR.0.7.0.9 (K1): the strict identity reader keeps its earlier behaviour for the flags OpenRig already emits. A saved
// model `-custom`, a spec effort `-x` or a session name `-dev-impl@demo` still proves the session it launched, as it did
// before this slice; only `--agent` and `--append-system-prompt-file` use the new value rule.
describe("launchHarness — existing flags with a dash-led value keep their identity proof", () => {
  const argvOf = (cmd: string): string[] =>
    execFileSync("/bin/sh", ["-c", `claude() { printf '%s\\n' "$@"; }; ${cmd}`], { encoding: "utf8" }).split("\n").slice(0, -1);
  it.each([
    [{ model: "-custom" }, "seat"],
    [{ effort: "-x" }, "seat"],
    [{}, "-dev-impl@demo"],
  ])("%j, name %s: the launched argv, as ps shows it, still names its session", async (fields, name) => {
    const tmux = mockTmux();
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, sessionIdFactory: () => "11111111-1111-4111-8111-111111111111" });
    expect((await adapter.launchHarness({ ...makeBinding(), ...fields }, { name })).ok).toBe(true);
    const calls = (tmux.sendText as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const argv = argvOf(calls[calls.length - 1]![1] as string);
    expect(claudeCommandSessionToken(["claude", ...argv].join(" "))).toBe("11111111-1111-4111-8111-111111111111");
  });
});

describe("Claude Code runtime adapter", () => {
  // T1: implements all four methods
  it("implements all four methods", () => {
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: mockFs() });
    expect(typeof adapter.listInstalled).toBe("function");
    expect(typeof adapter.project).toBe("function");
    expect(typeof adapter.deliverStartup).toBe("function");
    expect(typeof adapter.checkReady).toBe("function");
    expect(adapter.runtime).toBe("claude-code");
  });

  it("checkReady returns false when the pane has fallen back to a shell prompt", async () => {
    const tmux = mockTmux();
    (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("zsh");
    (tmux.getPanePid as ReturnType<typeof vi.fn>).mockResolvedValue(900);
    (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue("user@example.test rigged %");
    const adapter = new ClaudeCodeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "/bin/zsh", pgid: 900, tpgid: 900, executableName: "zsh", startedAt: "Sat Jan  1 12:00:00 2000" },
      ],
    });

    const result = await adapter.checkReady(makeBinding());

    expect(result).toEqual({
      ready: false,
      reason: "The probe pane returned to a shell instead of staying inside the runtime.",
      code: "returned_to_shell",
    });
  });

  // #2277: `claude` was missing when the launch ran (an update re-linking it, say). The shell's own not-found line is the
  // reason. It stays an ordinary wait: the line may be an earlier launch's, left on screen while a new command is still
  // being dispatched into the same pane, so it never ends readiness by itself.
  const idleShellAfter = async (line: string, claudeExecutable?: string, files?: Record<string, string>) => {
    const tmux = mockTmux();
    (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("bash");
    (tmux.getPanePid as ReturnType<typeof vi.fn>).mockResolvedValue(900);
    (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue(`$ claude --name dev-impl@test-rig\n${line}\nuser@example.test:~/project$ `);
    const adapter = new ClaudeCodeAdapter({
      tmux,
      fsOps: mockFs(files),
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-bash", pgid: 900, tpgid: 900, executableName: "bash", startedAt: "Sat Jan  1 12:00:00 2000" },
      ],
    });
    return adapter.checkReady({ ...makeBinding(), ...(claudeExecutable ? { claudeExecutable } : {}) });
  };
  const versioned = "/home/u/.local/share/claude/versions/2.1.3";

  it.each([
    ["the shell can't find claude", "bash: claude: command not found", undefined],
    ["the managed launch's executable is gone", `/usr/bin/env: ‘${versioned}’: No such file or directory`, versioned],
    ["zsh can't find the managed launch's executable", `zsh: no such file or directory: ${versioned}`, versioned],
  ])("checkReady names a missing claude when %s, and keeps waiting", async (_label, line, claudeExecutable) => {
    expect(await idleShellAfter(line, claudeExecutable)).toEqual({
      ready: false,
      reason: `the pane shows that claude wasn't found (${line}). If that line is from this launch, Claude Code may have been updating or being reinstalled at that moment; relaunch this seat once claude is back.`,
      code: "returned_to_shell",
    });
  });

  it("checkReady doesn't read another executable's missing file as the launch's own (#2277)", async () => {
    expect(await idleShellAfter(`/usr/bin/env: ‘${versioned}0’: No such file or directory`, versioned)).toEqual({
      ready: false,
      reason: "The probe pane returned to a shell instead of staying inside the runtime.",
      code: "returned_to_shell",
    });
  });

  // #3245: an organization's Claude Code managed settings set disableSideloadFlags, so Claude refuses the plugin folders
  // OpenRig passes and exits at startup. The variable's line is the reported one and the flag's is the one Claude's plugin
  // troubleshooting gives; these are tmux fixtures, not a native run. Only the refusal itself is quoted.
  const sideloadRefusalCore = "CLAUDE_CODE_PLUGIN_DIRS is disabled by your organization's managed settings (disableSideloadFlags)";
  const sideloadRefusal = `${sideloadRefusalCore}. Unset it to continue.`;
  const sideloadReason = (line: string) => `the pane shows Claude Code's refusal (${line}). If that line is from this launch, Claude Code's managed settings turn on disableSideloadFlags, which rejects the plugin folders (CLAUDE_CODE_PLUGIN_DIRS) and launch flags OpenRig uses to load this seat's skills and plugins, so this seat can't start while that setting applies.`;

  it.each([
    ["the plugin-folder variable, as reported", sideloadRefusal, sideloadRefusalCore],
    ["a rejected flag, as Claude's troubleshooting gives it", "--plugin-dir is disabled by your organization's managed settings (disableSideloadFlags)",
      "--plugin-dir is disabled by your organization's managed settings (disableSideloadFlags)"],
    ["a refusal after other text on its line, which isn't quoted", `Error: token=example ${sideloadRefusal}`, sideloadRefusalCore],
  ])("checkReady names Claude's sideload refusal for %s on a pane back at its shell, and keeps waiting (#3245)", async (_label, line, quoted) => {
    expect(await idleShellAfter(line)).toEqual({ ready: false, reason: sideloadReason(quoted), code: "returned_to_shell" });
  });

  // #3245: the machine's managed settings file is the only evidence read; with it, the reason names the setting a person can
  // turn off. Nothing is changed and nothing retried.
  const policyPath = claudeManagedSettingsPath();
  it.runIf(policyPath !== undefined)("checkReady suggests launch.claude_sideload only when the managed settings file sets disableSideloadFlags (#3245)", async () => {
    // The setting is set for each case here, so an inherited OPENRIG_LAUNCH_CLAUDE_SIDELOAD can't change the result.
    const saved = process.env["OPENRIG_LAUNCH_CLAUDE_SIDELOAD"];
    try {
      process.env["OPENRIG_LAUNCH_CLAUDE_SIDELOAD"] = "true";
      const withPolicy = await idleShellAfter(sideloadRefusal, undefined, { [policyPath!]: '{ "disableSideloadFlags": true }' });
      expect(withPolicy).toMatchObject({ ready: false, code: "returned_to_shell" });
      expect((withPolicy as { reason: string }).reason).toBe(`${sideloadReason(sideloadRefusalCore)} ${policyPath} sets disableSideloadFlags. To start Claude seats under it, run \`rig config set launch.claude_sideload false\` and relaunch: seats then start without OpenRig's plugin folders, get their skills as a list to read, and each launch names what they don't get (such as openrig-core's refocus and compaction-restore hooks).`);
      // A file that doesn't set it is no evidence: the reason stays as it was.
      expect(await idleShellAfter(sideloadRefusal, undefined, { [policyPath!]: '{ "disableSideloadFlags": false }' }))
        .toEqual({ ready: false, reason: sideloadReason(sideloadRefusalCore), code: "returned_to_shell" });
      process.env["OPENRIG_LAUNCH_CLAUDE_SIDELOAD"] = "false";
      const alreadyOff = await idleShellAfter(sideloadRefusal, undefined, { [policyPath!]: '{ "disableSideloadFlags": true }' });
      expect((alreadyOff as { reason: string }).reason).toContain("launch.claude_sideload is already off, so OpenRig passed no plugin folders");
    } finally {
      if (saved === undefined) delete process.env["OPENRIG_LAUNCH_CLAUDE_SIDELOAD"]; else process.env["OPENRIG_LAUNCH_CLAUDE_SIDELOAD"] = saved;
    }
  });

  it("checkReady keeps a wrapped sideload refusal whole by reading the joined capture (#3245)", async () => {
    const tmux = mockTmux();
    (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("bash");
    (tmux.getPanePid as ReturnType<typeof vi.fn>).mockResolvedValue(900);
    const shown = (joined: boolean) => `$ claude --name dev-impl@test-rig\n${joined ? sideloadRefusal
      : `${sideloadRefusal.slice(0, 80)}\n${sideloadRefusal.slice(80)}`}\nuser@example.test:~/project$ `;
    (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockImplementation(async (_t: string, _n?: number, opts?: { joinWrappedLines?: boolean }) =>
      shown(opts?.joinWrappedLines === true));
    const adapter = new ClaudeCodeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-bash", pgid: 900, tpgid: 900, executableName: "bash", startedAt: "Sat Jan  1 12:00:00 2000" },
      ],
    });
    expect(await adapter.checkReady(makeBinding())).toEqual({ ready: false, reason: sideloadReason(sideloadRefusalCore), code: "returned_to_shell" });
  });

  it.each([
    ["an ordinary failed start", "Error: something else went wrong"],
    ["a settings file printed in the shell", `"disableSideloadFlags": true`],
    ["settings output holding both terms with a false value", `{"managed settings":{"disableSideloadFlags":false}}`],
    ["a sentence that discusses the setting", "# disableSideloadFlags in managed settings rejects CLAUDE_CODE_PLUGIN_DIRS"],
  ])("checkReady keeps the plain returned-to-shell reason for %s (#3245)", async (_label, line) => {
    expect(await idleShellAfter(line)).toEqual({
      ready: false,
      reason: "The probe pane returned to a shell instead of staying inside the runtime.",
      code: "returned_to_shell",
    });
  });

  // #3746: a wrapped classic launch refuses a claude that is a shell function or alias, since a launch_wrapper needs claude's
  // executable file and the function may carry the person's settings. The ready check names that refusal and its remedy.
  const lookupReason = (line: string, kind: string) => `the pane shows OpenRig's launch refusal (${line}) A launch_wrapper starts Claude's executable file, and OpenRig doesn't look past a shell ${kind} named claude, which may set this seat's account, endpoint or hooks. Make claude an executable file on PATH (for example a script that applies the same settings and then execs Claude), or remove the ${kind} from the shell OpenRig's panes start, then relaunch this seat.`;

  it.each(["function", "alias"] as const)("checkReady names the wrapped launch's refusal of a claude %s and its remedy (#3746)", async (kind) => {
    const line = WRAPPED_CLAUDE_LOOKUP_REFUSAL(kind);
    expect(await idleShellAfter(line)).toEqual({ ready: false, reason: lookupReason(line, kind), code: "returned_to_shell" });
  });

  it("checkReady keeps a wrapped launch refusal whole by reading the joined capture (#3746)", async () => {
    const line = WRAPPED_CLAUDE_LOOKUP_REFUSAL("function");
    const tmux = mockTmux();
    (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("zsh");
    (tmux.getPanePid as ReturnType<typeof vi.fn>).mockResolvedValue(900);
    (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockImplementation(async (_t: string, _n?: number, opts?: { joinWrappedLines?: boolean }) =>
      `${opts?.joinWrappedLines ? line : `${line.slice(0, 70)}\n${line.slice(70)}`}\n% `);
    const adapter = new ClaudeCodeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh", pgid: 900, tpgid: 900, executableName: "zsh", startedAt: "Sat Jan  1 12:00:00 2000" },
      ],
    });
    expect(await adapter.checkReady(makeBinding())).toEqual({ ready: false, reason: lookupReason(line, "function"), code: "returned_to_shell" });
  });

  it.each([
    ["the generic wrapper refusal", "OpenRig: launch_wrapper unavailable; no agent started."],
    ["a line that only quotes the refusal", `# why: ${WRAPPED_CLAUDE_LOOKUP_REFUSAL("function")}`],
  ])("checkReady keeps the plain returned-to-shell reason for %s (#3746)", async (_label, line) => {
    expect(await idleShellAfter(line)).toEqual({
      ready: false,
      reason: "The probe pane returned to a shell instead of staying inside the runtime.",
      code: "returned_to_shell",
    });
  });

  it("checkReady stays ready when a working Claude conversation quotes the sideload refusal (#3245)", async () => {
    const tmux = mockTmux();
    (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue(
      `Claude Code v2.1.325\n> Why did my seat print "${sideloadRefusal}"?\n● It's a managed setting.\n❯ `);
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs() });
    expect(await adapter.checkReady(makeBinding())).toEqual({ ready: true });
  });

  it("checkReady returns awaiting_runtime when the shell label is a launch script still starting Claude", async () => {
    const tmux = mockTmux();
    (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("sh");
    (tmux.getPanePid as ReturnType<typeof vi.fn>).mockResolvedValue(900);
    (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue("booting wrapper...");
    const adapter = new ClaudeCodeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "/bin/sh /tmp/launch.sh", pgid: 900, tpgid: 901, executableName: "sh", startedAt: "Sat Jan  1 12:00:00 2000" },
        { pid: 901, ppid: 900, command: "claude", pgid: 901, tpgid: 901, executableName: "claude", startedAt: "Sat Jan  1 12:00:00 2000" },
      ],
    });

    const result = await adapter.checkReady(makeBinding());

    expect(result).toEqual({
      ready: false,
      reason: "The pane shows a shell that is not a proven idle shell; a launch script may still be starting Claude.",
      code: "awaiting_runtime",
    });
  });

  it("checkReady does not call the pane a shell when the process listing is unavailable", async () => {
    const tmux = mockTmux();
    (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("sh");
    (tmux.getPanePid as ReturnType<typeof vi.fn>).mockResolvedValue(900);
    (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue("");
    const adapter = new ClaudeCodeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: () => { throw new Error("ps unavailable"); },
    });

    const result = await adapter.checkReady(makeBinding());

    expect(result.ready).toBe(false);
    expect(result.code).toBe("awaiting_runtime");
  });

  it("checkReady returns false when Claude is blocked on the workspace trust prompt", async () => {
    const tmux = mockTmux();
    (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("claude");
    (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue(
      [
        "Accessing workspace:",
        "/some/workspace",
        "",
        "Quick safety check: Is this a project you created or one you trust?",
        "1. Yes, I trust this folder",
        "2. No, exit",
      ].join("\n")
    );
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs() });

    const result = await adapter.checkReady(makeBinding());

    expect(result).toEqual({
      ready: false,
      reason: "Claude is waiting for workspace trust approval before the session can become interactive.",
      code: "trust_gate",
    });
  });

  // T3: auto guidance merge for .md file
  it("auto chooses guidance_merge for .md startup file", async () => {
    const fs = mockFs({ "/rig/startup/guide.md": "# Guide content" });
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fs });
    const file: ResolvedStartupFile = {
      path: "startup/guide.md", absolutePath: "/rig/startup/guide.md", ownerRoot: "/rig",
      deliveryHint: "auto", required: true, appliesOn: ["fresh_start", "restore"],
    };
    const result = await adapter.deliverStartup([file], makeBinding());
    expect(result.delivered).toBe(1);
    const store = (fs as unknown as { _store: Record<string, string> })._store;
    expect(store["/project/CLAUDE.md"]).toContain("Guide content");
  });

  it("replaces legacy using-openrig managed block when delivering openrig-start guidance", async () => {
    const fs = mockFs({
      "/rig/openrig-start.md": "# OpenRig Start\n\nNew guidance",
      "/project/CLAUDE.md": [
        "<!-- BEGIN OpenRig MANAGED BLOCK: using-openrig.md -->",
        "# Using OpenRig",
        "Old guidance",
        "<!-- END OpenRig MANAGED BLOCK: using-openrig.md -->",
      ].join("\n"),
    });
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fs });
    const file: ResolvedStartupFile = {
      path: "openrig-start.md",
      absolutePath: "/rig/openrig-start.md",
      ownerRoot: "/rig",
      deliveryHint: "guidance_merge",
      required: true,
      appliesOn: ["fresh_start", "restore"],
    };

    await adapter.deliverStartup([file], makeBinding());

    const store = (fs as unknown as { _store: Record<string, string> })._store;
    const content = store["/project/CLAUDE.md"]!;
    expect(content).toContain("BEGIN OpenRig MANAGED BLOCK: openrig-start.md");
    expect(content).not.toContain("BEGIN OpenRig MANAGED BLOCK: using-openrig.md");
    expect(content).toContain("New guidance");
  });

  // T4: auto skill install for SKILL.md
  it("auto chooses skill_install for SKILL.md content", async () => {
    const fs = mockFs({ "/rig/skills/deep/SKILL.md": "# SKILL Deep PR Review" });
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fs });
    const file: ResolvedStartupFile = {
      path: "skills/deep/SKILL.md", absolutePath: "/rig/skills/deep/SKILL.md", ownerRoot: "/rig",
      deliveryHint: "auto", required: true, appliesOn: ["fresh_start", "restore"],
    };
    const result = await adapter.deliverStartup([file], makeBinding());
    expect(result.delivered).toBe(1);
  });

  // T5: auto send-text for generic content
  it("auto falls back to send_text for generic file", async () => {
    const tmux = mockTmux();
    const fs = mockFs({ "/rig/startup/init.sh": "echo hello" });
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: fs, sleep: async () => {} });
    const file: ResolvedStartupFile = {
      path: "startup/init.sh", absolutePath: "/rig/startup/init.sh", ownerRoot: "/rig",
      deliveryHint: "auto", required: true, appliesOn: ["fresh_start", "restore"],
    };
    await adapter.deliverStartup([file], makeBinding());
    expect(tmux.sendText).toHaveBeenCalledWith("r01-impl", "echo hello");
    expect(tmux.sendKeys).toHaveBeenCalledWith("r01-impl", ["Enter"]);
  });

  // OPR.0.3.3.16 - a >100KB send_text startup pack must still travel through the
  // sendText -> sleep -> sendKeys(["Enter"]) sequence unchanged. The large-payload
  // buffer mechanics live in TmuxAdapter; the adapter's job is to hand the full
  // content to sendText and fire the single trailing submit.
  it("delivers a large (>100KB) send_text startup file via sendText then submits with Enter", async () => {
    const tmux = mockTmux();
    const big = "L".repeat(120 * 1024);
    const fs = mockFs({ "/rig/startup/big-pack.md": big });
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: fs, sleep: async () => {} });
    const file: ResolvedStartupFile = {
      path: "startup/big-pack.md", absolutePath: "/rig/startup/big-pack.md", ownerRoot: "/rig",
      deliveryHint: "send_text", required: true, appliesOn: ["fresh_start", "restore"],
    };

    const result = await adapter.deliverStartup([file], makeBinding());

    expect(result.delivered).toBe(1);
    expect(result.failed).toEqual([]);
    // The full payload is handed to sendText (TmuxAdapter routes it to the buffer path).
    expect(tmux.sendText).toHaveBeenCalledWith("r01-impl", big);
    // Single trailing submit preserved.
    expect(tmux.sendKeys).toHaveBeenCalledWith("r01-impl", ["Enter"]);
  });

  // T6: duplicate delivery is idempotent
  it("duplicate projection is idempotent via hash check", async () => {
    const fs = mockFs({
      "/agents/base/skills/test/SKILL.md": "skill content",
      "/project/.claude/skills/test-skill/SKILL.md": "skill content", // same content
    });
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fs });
    const plan: ProjectionPlan = {
      runtime: "claude-code", cwd: "/project",
      entries: [makeEntry({ absolutePath: "/agents/base/skills/test/SKILL.md" })],
      startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
    };
    const result = await adapter.project(plan, makeBinding());
    // Same hash — should be projected (copy is idempotent but still counted)
    expect(result.failed).toHaveLength(0);
  });

  // T9: projection handles directory-shaped skill resources
  it("projects skill directory to .claude/skills/{id}/", async () => {
    const fs = mockFs({
      "/agents/base/skills/test/SKILL.md": "skill content",
      "/agents/base/skills/test/helper.ts": "export default {}",
    });
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fs });
    const plan: ProjectionPlan = {
      runtime: "claude-code", cwd: "/project",
      entries: [makeEntry({ absolutePath: "/agents/base/skills/test" })],
      startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
    };
    await adapter.project(plan, makeBinding());
    const store = (fs as unknown as { _store: Record<string, string> })._store;
    expect(store["/project/.claude/skills/test-skill/SKILL.md"]).toBe("skill content");
    expect(store["/project/.claude/skills/test-skill/helper.ts"]).toBe("export default {}");
  });

  // T9b: file-shaped subagent projects correctly
  it("projects file-shaped subagent to .claude/agents/", async () => {
    const fs = mockFs({ "/agents/base/subagents/reviewer.yaml": "name: reviewer" });
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fs });
    const plan: ProjectionPlan = {
      runtime: "claude-code", cwd: "/project",
      entries: [makeEntry({ category: "subagent", effectiveId: "reviewer", absolutePath: "/agents/base/subagents/reviewer.yaml", resourcePath: "subagents/reviewer.yaml" })],
      startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
    };
    await adapter.project(plan, makeBinding());
    const store = (fs as unknown as { _store: Record<string, string> })._store;
    expect(store["/project/.claude/agents/reviewer.yaml"]).toBe("name: reviewer");
  });

  it("projects two subagents whose source files share a name to two files, the added one under its entry's file name (#4352)", async () => {
    const fs = mockFs({ "/stock/agents/rev.md": "stock rev", "/mine/other/rev.md": "wrapper rev" });
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fs });
    const plan: ProjectionPlan = {
      runtime: "claude-code", cwd: "/project",
      entries: [
        makeEntry({ category: "subagent", effectiveId: "implementer:rev", absolutePath: "/stock/agents/rev.md", resourcePath: "agents/rev.md" }),
        makeEntry({ category: "subagent", effectiveId: "rev", absolutePath: "/mine/other/rev.md", resourcePath: "other/rev.md", fileName: "local-builder-rev.md" }),
      ],
      startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
    };
    await adapter.project(plan, makeBinding());
    const store = (fs as unknown as { _store: Record<string, string> })._store;
    expect(store["/project/.claude/agents/rev.md"]).toBe("stock rev");
    expect(store["/project/.claude/agents/local-builder-rev.md"]).toBe("wrapper rev");
  });

  // T9c: file-shaped subagent under PRODUCTION listFiles semantics. The in-memory
  // mockFs above returns [] for a file path, but production wires listFiles to a
  // recursive fs.readdirSync walk (startup.ts), which throws ENOTDIR on a file —
  // an unguarded probe lands the entry in ProjectionResult.failed and it is never
  // projected. This drives project() through a real-fs-backed listFiles.
  it("projects file-shaped subagent when listFiles throws ENOTDIR (production readdirSync semantics)", async () => {
    const tempRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-claude-projection-"));
    const srcFile = nodePath.join(tempRoot, "agents", "base", "subagents", "reviewer.yaml");
    fs.mkdirSync(nodePath.dirname(srcFile), { recursive: true });
    fs.writeFileSync(srcFile, "name: reviewer");
    const cwd = nodePath.join(tempRoot, "project");
    fs.mkdirSync(cwd, { recursive: true });

    const adapter = new ClaudeCodeAdapter({
      tmux: mockTmux(),
      fsOps: {
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
        readBytes: (p: string) => fs.readFileSync(p),
        writeFile: (p: string, c: string) => fs.writeFileSync(p, c, "utf-8"),
        exists: (p: string) => fs.existsSync(p),
        mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }),
        copyFile: (src: string, dest: string) => fs.copyFileSync(src, dest),
        listFiles: (dir: string) => fs.readdirSync(dir),
      },
    });
    const plan: ProjectionPlan = {
      runtime: "claude-code", cwd,
      entries: [makeEntry({ category: "subagent", effectiveId: "reviewer", absolutePath: srcFile, resourcePath: "subagents/reviewer.yaml" })],
      startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
    };

    const result = await adapter.project(plan, makeBinding(cwd));

    expect(result.failed).toEqual([]);
    expect(result.projected).toEqual(["reviewer"]);
    expect(fs.readFileSync(nodePath.join(cwd, ".claude", "agents", "reviewer.yaml"), "utf-8")).toBe("name: reviewer");
  });

  it.each(["auto", "denyAll"])("keeps a worktree's %s permission selection when projecting shared settings", async mode => {
    const source = "/shared/claude-settings.fragment.json";
    const target = "/project/.claude/settings.local.json";
    const permissions = { defaultMode: mode, allow: ["Read(.)"], deny: ["Read(/private/**)"] };
    const files = mockFs({
      [source]: fs.readFileSync(new URL("../specs/agents/shared/runtime/claude-settings.fragment.json", import.meta.url), "utf8"),
      [target]: JSON.stringify({ permissions, userSetting: "keep" }),
    });
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: files });
    const plan: ProjectionPlan = { runtime: "claude-code", cwd: "/project", entries: [makeEntry({
      category: "runtime_resource", effectiveId: "claude-default-settings", resourceType: "claude_settings_fragment", absolutePath: source,
    })], startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] };
    await adapter.project(plan, makeBinding());
    await adapter.project(plan, makeBinding());
    const result = JSON.parse((files as unknown as { _store: Record<string, string> })._store[target]!);
    expect(result.permissions).toEqual(permissions);
    expect(result.userSetting).toBe("keep");
    expect(result.enabledMcpjsonServers).toEqual(["exa", "context7"]);
  });

  it("applies claude_settings_fragment runtime resources to project-local Claude settings", async () => {
    const fs = mockFs({
      "/agents/base/runtime/claude-settings.json": JSON.stringify({
        permissions: {
          defaultMode: "acceptEdits",
          allow: ["Bash(npm:*)"],
          ask: ["Bash(rig up:*)"],
        },
        enabledMcpjsonServers: ["context7"],
      }),
      "/project/.claude/settings.local.json": JSON.stringify({
        customSetting: true,
        permissions: {
          allow: ["Bash(existing:*)"],
          ask: ["Bash(existing-ask:*)"],
        },
        enabledMcpjsonServers: ["existing"],
      }),
    });
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fs });
    const plan: ProjectionPlan = {
      runtime: "claude-code", cwd: "/project",
      entries: [makeEntry({
        category: "runtime_resource",
        effectiveId: "claude-settings",
        resourceType: "claude_settings_fragment",
        absolutePath: "/agents/base/runtime/claude-settings.json",
        resourcePath: "runtime/claude-settings.json",
      })],
      startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
    };

    const result = await adapter.project(plan, makeBinding());

    expect(result).toEqual({ projected: ["claude-settings"], skipped: [], failed: [] });
    const store = (fs as unknown as { _store: Record<string, string> })._store;
    const settings = JSON.parse(store["/project/.claude/settings.local.json"]!);
    expect(settings.customSetting).toBe(true);
    expect(settings.permissions.defaultMode).toBe("acceptEdits");
    expect(settings.permissions.allow).toEqual(["Bash(existing:*)", "Bash(npm:*)"]);
    expect(settings.permissions.ask).toEqual(["Bash(existing-ask:*)", "Bash(rig up:*)"]);
    expect(settings.enabledMcpjsonServers).toEqual(["existing", "context7"]);
    expect(store["/project/.claude/extensions/claude-settings/claude-settings.json"]).toBeUndefined();
  });

  it("applies claude_mcp_fragment runtime resources to project-local MCP config", async () => {
    const fs = mockFs({
      "/agents/base/runtime/claude-mcp.json": JSON.stringify({
        mcpServers: {
          context7: { type: "http", url: "https://mcp.context7.com/mcp" },
        },
      }),
      "/project/.mcp.json": JSON.stringify({
        mcpServers: {
          existing: { type: "http", url: "https://example.com/mcp" },
        },
      }),
    });
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fs });
    const plan: ProjectionPlan = {
      runtime: "claude-code", cwd: "/project",
      entries: [makeEntry({
        category: "runtime_resource",
        effectiveId: "claude-mcp",
        resourceType: "claude_mcp_fragment",
        absolutePath: "/agents/base/runtime/claude-mcp.json",
        resourcePath: "runtime/claude-mcp.json",
      })],
      startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
    };

    const result = await adapter.project(plan, makeBinding());

    expect(result).toEqual({ projected: ["claude-mcp"], skipped: [], failed: [] });
    const store = (fs as unknown as { _store: Record<string, string> })._store;
    const mcp = JSON.parse(store["/project/.mcp.json"]!);
    expect(Object.keys(mcp.mcpServers)).toEqual(["existing", "context7"]);
    expect(mcp.mcpServers.existing.url).toBe("https://example.com/mcp");
    expect(mcp.mcpServers.context7.url).toBe("https://mcp.context7.com/mcp");
  });

  it("fails projection honestly for malformed Claude runtime settings fragments", async () => {
    const fs = mockFs({ "/agents/base/runtime/claude-settings.json": "[]" });
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fs });
    const plan: ProjectionPlan = {
      runtime: "claude-code", cwd: "/project",
      entries: [makeEntry({
        category: "runtime_resource",
        effectiveId: "claude-settings",
        resourceType: "claude_settings_fragment",
        absolutePath: "/agents/base/runtime/claude-settings.json",
        resourcePath: "runtime/claude-settings.json",
      })],
      startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
    };

    const result = await adapter.project(plan, makeBinding());

    expect(result.projected).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]!.effectiveId).toBe("claude-settings");
    expect(result.failed[0]!.error).toContain("must be a JSON object");
  });

  // NS-T04: launchHarness tests
  it("launchHarness sends correct fresh launch command", async () => {
    const tmux = mockTmux();
    const adapter = new ClaudeCodeAdapter({
      tmux,
      fsOps: mockFs(),
      sessionIdFactory: () => "11111111-1111-4111-8111-111111111111",
    });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-impl@test-rig" });

    expect(result.ok).toBe(true);
    const sendText = tmux.sendText as ReturnType<typeof vi.fn>;
    expect(sendText).toHaveBeenCalledWith(
      "r01-impl",
      "CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 claude --permission-mode acceptEdits --session-id 11111111-1111-4111-8111-111111111111 --name dev-impl@test-rig"
    );
    if (result.ok) {
      expect(result.resumeToken).toBe("11111111-1111-4111-8111-111111111111");
      expect(result.resumeType).toBe("claude_id");
    }
  });

  it("launchHarness sends correct resume command with token", async () => {
    const tmux = mockTmux();
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-impl@test-rig", resumeToken: "abc-123" });

    expect(result.ok).toBe(true);
    const sendText = tmux.sendText as ReturnType<typeof vi.fn>;
    expect(sendText).toHaveBeenCalledWith(
      "r01-impl",
      "OPENRIG_RESUME_LAUNCH='abc-123' CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 claude --permission-mode acceptEdits --resume 'abc-123' --name dev-impl@test-rig"
    );
  });

  // A resumed conversation whose latest reply is Claude's login refusal is a seat waiting for its person to sign in: the
  // launch is kept (attention_required) with the same diagnostics, never "timed out waiting for Claude to become active".
  it("reports a resumed conversation at Claude's login refusal as waiting for sign-in, with the captured diagnostics", async () => {
    const tmux = mockTmux();
    const content = "❯ fixture-private-prompt\n● Login expired · Please run /login\n\n❯";
    vi.mocked(tmux.capturePaneContent).mockResolvedValue(content);
    vi.mocked(tmux.listPanes).mockResolvedValue([{ id: "%1", index: 0, cwd: "/project", width: 100, height: 30, active: true }]);
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, listProcesses: () => [] });
    const result = await adapter.launchHarness(makeBinding(), { name: "dev-impl@test-rig", resumeToken: "abc-123" });
    expect(result).toEqual({
      ok: false, recovery: "attention_required",
      error: "The resumed Claude conversation's latest reply is Claude's login refusal (\"Login expired · Please run /login\"). "
        + "If this seat isn't signed in, open its terminal and run /login there. The conversation was kept, and nothing was typed into it.",
      evidence: "● Login expired · Please run /login",
      probe: { status: "failed", code: "login_required", loginRefusal: { message: "Login expired · Please run /login", row: "response" },
        capture: { lines: 4, bytes: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex"), columns: 100, rows: 30 } },
      appliedLaunch: keptAppliedLaunch,
    });
    // The refused turn may be the seat's own startup text: the report names the refusal, never the screen around it.
    expect(JSON.stringify(result)).not.toContain("fixture-private-prompt");
  });

  it("launchHarness returns retry_fresh when Claude reports no conversation found for the requested resume token", async () => {
    const tmux = mockTmux();
    (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("zsh");
    (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue(
      "No conversation found with session ID: abc-123\nuser@example.test %"
    );
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-impl@test-rig", resumeToken: "abc-123" });

    expect(result).toEqual({
      ok: false,
      probe: probeEvidence,
      error: "Claude resume failed: no conversation found for the requested session",
      recovery: "retry_fresh",
      missingConversation: true,
    });
  });

  it("launchHarness keeps polling past a foreground Claude, so the missing conversation it then reports is marked", async () => {
    const tmux = mockTmux();
    const command = tmux.getPaneCommand as ReturnType<typeof vi.fn>;
    const capture = tmux.capturePaneContent as ReturnType<typeof vi.fn>;
    // A resume of a conversation that doesn't exist: Claude is the foreground process with nothing drawn, then prints
    // "No conversation found" and the pane is back at its shell. The foreground reads alone aren't a resumed seat.
    for (let read = 0; read < 3; read++) { command.mockResolvedValueOnce("claude"); capture.mockResolvedValueOnce(""); }
    command.mockResolvedValue("zsh");
    capture.mockResolvedValue("No conversation found with session ID: abc-123\nuser@example.test %");
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-impl@test-rig", resumeToken: "abc-123" });

    expect(capture).toHaveBeenCalledTimes(4);
    expect(result).toEqual({
      ok: false,
      probe: probeEvidence,
      error: "Claude resume failed: no conversation found for the requested session",
      recovery: "retry_fresh",
      missingConversation: true,
    });
  });

  it("launchHarness still accepts a foreground Claude with nothing drawn when the wait ends (control)", async () => {
    const tmux = mockTmux();
    (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("claude");
    const capture = tmux.capturePaneContent as ReturnType<typeof vi.fn>;
    capture.mockResolvedValue("");
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-impl@test-rig", resumeToken: "abc-123" });

    // The quick window's 16 reads, then the longer wait a process alone gets (its trust dialog can be drawn after the window),
    // then the final read accepts it as before, saying the resume rests on the process alone.
    expect(capture.mock.calls.length).toBeGreaterThan(17);
    expect(result).toMatchObject({ ok: true, warnings: expect.arrayContaining([CLAUDE_PROCESS_ONLY_RESUME]) });
  });

  it("launchHarness marks a missing conversation that first shows on the read after the wait", async () => {
    const tmux = mockTmux();
    (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("zsh");
    const capture = tmux.capturePaneContent as ReturnType<typeof vi.fn>;
    // The wait reads the pane 16 times; the report first appears on the final read after it.
    for (let read = 0; read < 16; read++) capture.mockResolvedValueOnce("claude --resume abc-123\nuser@example.test %");
    capture.mockResolvedValue("No conversation found with session ID: abc-123\nuser@example.test %");
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-impl@test-rig", resumeToken: "abc-123" });

    expect(capture).toHaveBeenCalledTimes(17);
    expect(result).toEqual({
      ok: false,
      probe: probeEvidence,
      error: "Claude resume failed: no conversation found for the requested session",
      recovery: "retry_fresh",
      missingConversation: true,
    });
  });

  it("launchHarness leaves a pane that is back at its shell unmarked", async () => {
    const tmux = mockTmux();
    (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("zsh");
    (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue("Error: Claude exited\nuser@example.test %");
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-impl@test-rig", resumeToken: "abc-123" });

    expect(result).toEqual({
      ok: false,
      probe: probeEvidence,
      error: "Claude resume failed: pane returned to shell instead of entering Claude",
      recovery: "retry_fresh",
    });
  });

  it("launchHarness names a missing claude when a resume's pane is back at its shell (#2277)", async () => {
    const tmux = mockTmux();
    (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("zsh");
    (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue("zsh: command not found: claude\nuser@example.test %");
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-impl@test-rig", resumeToken: "abc-123" });

    expect(result).toMatchObject({
      ok: false,
      error: "Claude resume failed: the pane shows that claude wasn't found (zsh: command not found: claude). If that line is from this launch, Claude Code may have been updating or being reinstalled at that moment; relaunch this seat once claude is back.",
      recovery: "retry_fresh",
    });
  });

  it("launchHarness names Claude's sideload refusal when a resume's pane is back at its shell (#3245)", async () => {
    const tmux = mockTmux();
    (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("zsh");
    (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue(`${sideloadRefusal}\nuser@example.test %`);
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-impl@test-rig", resumeToken: "abc-123" });

    expect(result).toMatchObject({ ok: false, error: `Claude resume failed: ${sideloadReason(sideloadRefusalCore)}`, recovery: "retry_fresh" });
  });

  it("launchHarness names the wrapped launch's refusal of a claude function when a resume's pane is back at its shell (#3746)", async () => {
    const line = WRAPPED_CLAUDE_LOOKUP_REFUSAL("function");
    const tmux = mockTmux();
    (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("zsh");
    (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue(`${line}\n% `);
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });

    const result = await adapter.launchHarness(makeBinding(), { name: ["dev-impl", "test-rig"].join("@"), resumeToken: "abc-123" });

    expect(result).toMatchObject({ ok: false, error: `Claude resume failed: ${lookupReason(line, "function")}`, recovery: "retry_fresh" });
  });

  describe("a resume still starting is watched, not failed (pane command is sh for every OpenRig launch)", () => {
    const startedAt = "Fri Oct 16 15:00:00 2026";
    const pane = { pid: 10, ppid: 1, pgid: 10, tpgid: 10, command: "-zsh", executableName: "zsh", startedAt };
    const launchScript = { pid: 11, ppid: 10, pgid: 11, tpgid: 11, command: "/bin/sh /tmp/openrig-tmux-send.txt", executableName: "sh", startedAt };
    const claude = { pid: 12, ppid: 11, pgid: 11, tpgid: 11, executableName: "claude", startedAt,
      command: "claude --permission-mode acceptEdits --resume abc-123 --name dev-impl@test-rig" };
    const occupied = [{ ...pane, tpgid: 11 }, launchScript, claude];
    const tui = ["Claude Code v2.1.89", "❯ Ready", "  ? for shortcuts"].join("\n");
    // A staged launch's script name, and the line the pane's shell shows once it reads the launch (after its prompt).
    const launchName = "openrig-tmux-send-4242-0f0e0d0c-1111-4222-8333-444455556666.txt";
    const typed = `( . '/tmp/${launchName}' )`;
    // 30 polls of 200 ms: the bound this test gives the wait (the daemon passes runtime.readiness_timeout_seconds).
    const WAIT_MS = 6_000;

    // `screen(read)` is the pane text on the nth capture; `rows(read)` the process list at that point.
    // `command(read)`, when given, is the pane's foreground command before the nth capture.
    // `launchScript.readAt`, when given: the launch goes as a staged script (sendShellCommand, as in production), which the
    // pane's shell reads before the nth capture (never, when undefined); the tmux adapter says whether it's still unread,
    // and gives the exact line it typed to run the script (`typed`), which the pane shows once the shell reads it.
    const run = async (opts: { screen?: (read: number) => string; rows?: (read: number) => typeof occupied; paneCommand?: string; command?: (read: number) => string; readinessTimeoutMs?: number; autoDrive?: boolean; launchScript?: { readAt?: number }; windows?: boolean; listsPane?: boolean } = {}) => {
      let reads = 0;
      const tmux = Object.assign(mockTmux(), opts.windows ? { isNativeWindows: true } : {});
      // The session's one pane, so readiness's process proof can run (and pin what it finds).
      if (opts.listsPane) vi.mocked(tmux.listPanes).mockResolvedValue([{ id: "%1" }] as never);
      const staged = opts.launchScript;
      if (staged) {
        tmux.sendShellCommand = vi.fn(async () => ({ ok: true as const }));
        tmux.stagedLaunchUnread = vi.fn((target: string) => target === "r01-impl" && (staged.readAt === undefined || reads < staged.readAt));
        tmux.stagedLaunchTypedLine = vi.fn((target: string) => (target === "r01-impl" ? typed : undefined));
      }
      (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockImplementation(async () => opts.command?.(reads) ?? opts.paneCommand ?? "sh");
      (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockImplementation(async () => (opts.screen ?? (() => ""))(reads++));
      (tmux as unknown as { getPanePid: unknown }).getPanePid = vi.fn(async () => 10);
      const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, autoDriveProviderPrompts: opts.autoDrive, readinessTimeoutMs: "readinessTimeoutMs" in opts ? opts.readinessTimeoutMs : WAIT_MS,
        listProcesses: () => (opts.rows ?? (() => occupied))(reads),
        ...(staged ? { seatLaunchEnvironment: { command: async (_session: string, command: string) => command } as never } : {}) });
      const result = await adapter.launchHarness({ ...makeBinding(), tmuxPane: "%1" }, { name: "dev-impl@test-rig", resumeToken: "abc-123" });
      return { result, reads, tmux, adapter };
    };

    it("doesn't end the wait on Claude's process alone, and lets it stand with a note when the longer wait ends", async () => {
      const { result, reads } = await run({ paneCommand: "claude" });
      expect(result).toMatchObject({ ok: true, resumeToken: "abc-123", warnings: expect.arrayContaining([CLAUDE_PROCESS_ONLY_RESUME]) });
      // The 30 polls the readiness bound gives, then the final read; no budget past the existing longer wait.
      expect(reads).toBe(31);
    });

    it("gives Claude's process alone the longer wait when the first window ends, so a trust dialog drawn after it is met", async () => {
      const dialog = fs.readFileSync(new URL("./fixtures/claude-trust-2.1.310.txt", import.meta.url), "utf8");
      // Claude's process from the first read, nothing drawn through the 16-read window, then its trust dialog.
      const { result } = await run({ paneCommand: "claude", screen: (read) => (read < 20 ? "" : dialog) });
      expect(result).toMatchObject({ ok: false, recovery: "attention_required",
        error: "Claude is waiting for workspace trust approval before the session can become interactive." });
    });

    it("meets the trust dialog Claude draws after its process starts, instead of reporting a resume", async () => {
      const dialog = fs.readFileSync(new URL("./fixtures/claude-trust-2.1.310.txt", import.meta.url), "utf8");
      const { result } = await run({ paneCommand: "claude", screen: (read) => (read < 2 ? "" : dialog) });
      expect(result).toMatchObject({ ok: false, recovery: "attention_required",
        error: "Claude is waiting for workspace trust approval before the session can become interactive." });
    });

    it("keeps the longer wait on Claude's process alone too, so a trust dialog drawn after it is still met", async () => {
      const dialog = fs.readFileSync(new URL("./fixtures/claude-trust-2.1.310.txt", import.meta.url), "utf8");
      // The first window passes on the launch script; then Claude's process shows with nothing drawn, then its trust dialog.
      const { result } = await run({ command: (read) => (read < 20 ? "sh" : "claude"),
        rows: (read) => (read < 20 ? [{ ...pane, tpgid: 11 }, launchScript] : occupied), screen: (read) => (read < 23 ? "" : dialog) });
      expect(result).toMatchObject({ ok: false, recovery: "attention_required",
        error: "Claude is waiting for workspace trust approval before the session can become interactive." });
    });

    it("lets a shell proven idle keep the shell result when the trust dialog's text is left above it", async () => {
      const dialog = fs.readFileSync(new URL("./fixtures/claude-trust-2.1.310.txt", import.meta.url), "utf8");
      // Claude exited (its dialog answered "No, exit", say) and its last frame stayed above the shell.
      const { result } = await run({ rows: () => [pane], screen: () => `${dialog}\n$ ` });
      expect(result).toEqual({
        ok: false,
        probe: probeEvidence,
        error: "Claude resume failed: pane returned to shell instead of entering Claude",
        recovery: "retry_fresh",
      });
    });

    it("meets the project MCP approval Claude draws after its process starts the same way", async () => {
      const approval = "new MCP servers found in .mcp.json\nSelect any you wish to enable\nEnter to confirm";
      const { result } = await run({ paneCommand: "claude", screen: (read) => (read < 2 ? "" : approval) });
      expect(result).toMatchObject({ ok: false, recovery: "attention_required",
        error: "Claude is waiting for project MCP server approval before the session can become interactive." });
    });

    // A known gate waits on the person; it's attention, not a resume OpenRig couldn't prove.
    it.each([
      ["workspace trust", "Accessing workspace:\nYes, I trust this folder"],
      ["a project MCP server's approval", "new MCP servers found in .mcp.json\nSelect any you wish to enable\nEnter to confirm"],
    ])("isn't marked an unproven resume when Claude waits at %s", async (_gate, screen) => {
      for (const paneCommand of [undefined, "node", "claude"]) {
        const { result } = await run({ ...(paneCommand ? { paneCommand } : {}), screen: (read) => (read < 2 ? "" : screen) });
        expect(result, String(paneCommand)).toMatchObject({ ok: false, recovery: "attention_required" });
        expect(result, String(paneCommand)).not.toHaveProperty("resumeUnproven");
      }
    });

    it("marks the seat resumed when Claude draws its screen after the first window", async () => {
      const { result, reads } = await run({ screen: (read) => (read < 24 ? "" : tui) });
      expect(result).toMatchObject({ ok: true, resumeToken: "abc-123" });
      expect(reads).toBeGreaterThan(17);
      expect(reads).toBeLessThan(30);
    });

    it("marks the seat resumed when the launch script is still running Claude's start when the first window ends", async () => {
      const { result } = await run({ rows: () => [{ ...pane, tpgid: 11 }, launchScript], screen: (read) => (read < 20 ? "" : tui) });
      expect(result).toMatchObject({ ok: true });
    });

    it("ends attention_required, session kept, when Claude runs but its screen is never recognised", async () => {
      const { result, reads } = await run({ screen: () => "something Claude draws that no probe knows" });
      expect(result).toEqual({
        ok: false,
        probe: probeEvidence,
        error: "Claude resume did not finish within 6s; Claude may still be starting, so the launch was kept",
        recovery: "attention_required",
        resumeUnproven: true,
        evidence: "something Claude draws that no probe knows",
        appliedLaunch: keptAppliedLaunch,
      });
      // The bound: the 30 polls plus the one read after them, not an open-ended wait.
      expect(reads).toBe(31);
    });

    it("ends attention_required when the launch script never starts Claude", async () => {
      const { result } = await run({ rows: () => [{ ...pane, tpgid: 11 }, launchScript] });
      expect(result).toMatchObject({ ok: false, recovery: "attention_required" });
    });

    it("waits, then ends attention_required, when the process list can't be read", async () => {
      const tmux = mockTmux();
      (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("sh");
      (tmux as unknown as { getPanePid: unknown }).getPanePid = vi.fn(async () => 10);
      const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, readinessTimeoutMs: WAIT_MS,
        listProcesses: () => { throw new Error("ps unavailable"); } });
      const result = await adapter.launchHarness({ ...makeBinding(), tmuxPane: "%1" }, { name: "dev-impl@test-rig", resumeToken: "abc-123" });
      expect(result).toMatchObject({ ok: false, recovery: "attention_required" });
      expect(tmux.capturePaneContent).toHaveBeenCalledTimes(31);
    });

    it("keeps the bound the setting gives: a longer setting waits for more polls", async () => {
      const { result, reads } = await run({ readinessTimeoutMs: 10_000 });
      expect(result).toMatchObject({ recovery: "attention_required" });
      expect(reads).toBe(51);
    });

    it("still ends in the missing-conversation result when Claude reports it during the extra wait", async () => {
      const { result } = await run({ screen: (read) => (read < 22 ? "" : "No conversation found with session ID: abc-123") });
      expect(result).toEqual({
        ok: false,
        probe: probeEvidence,
        error: "Claude resume failed: no conversation found for the requested session",
        recovery: "retry_fresh",
        missingConversation: true,
      });
    });

    // The launch script holds the pane through the quick window, so the wait is extended; then Claude is the foreground
    // process with nothing drawn. That alone isn't a resumed conversation in the longer wait either.
    const foregroundAfterWindow = (read: number) => (read < 16 ? "sh" : "claude");

    it("keeps the longer wait going past a foreground Claude, so the missing conversation it then reports is marked", async () => {
      const { result, reads } = await run({ command: foregroundAfterWindow,
        screen: (read) => (read < 19 ? "" : "No conversation found with session ID: abc-123") });
      expect(result).toEqual({
        ok: false,
        probe: probeEvidence,
        error: "Claude resume failed: no conversation found for the requested session",
        recovery: "retry_fresh",
        missingConversation: true,
      });
      expect(reads).toBe(20);
    });

    it("still accepts a foreground Claude with nothing drawn at the longer wait's end (control)", async () => {
      const { result, reads } = await run({ command: foregroundAfterWindow });
      expect(result).toMatchObject({ ok: true });
      // The 30 polls of the bound, then the final read accepts it as before.
      expect(reads).toBe(31);
    });

    it("still stops at a resume-selection prompt that shows up during the extra wait", async () => {
      const chooser = "Choose a conversation to resume:\n  1. First conversation\n  2. Second conversation";
      const { result, reads } = await run({ screen: (read) => (read < 22 ? "" : chooser) });
      expect(result).toMatchObject({ ok: false, recovery: "attention_required" });
      expect((result as { error: string }).error).toContain("resume-selection prompt");
      // Ended at the prompt, not at the bound.
      expect(reads).toBeLessThan(25);
    });

    // Reported on 0.7.18: a single-seat launch returned "pane returned to shell" while, a moment later, the original
    // conversation was running in the new pane. A new pane's shell still running its startup files holds the terminal
    // alone, as an idle shell does, so both of the idle-shell samples agree; it reads the launch only when it's done.
    describe("a shell that hasn't read the launch yet", () => {
      const shellOnly = () => [pane];

      it("isn't reported back at its shell: the resume it then starts is marked resumed", async () => {
        const { result, reads } = await run({ launchScript: { readAt: 24 }, command: (read) => (read < 24 ? "zsh" : "claude"),
          rows: (read) => (read < 24 ? shellOnly() : occupied), screen: (read) => (read < 24 ? "" : tui) });
        expect(result, JSON.stringify({ error: (result as { error?: string }).error, recovery: (result as { recovery?: string }).recovery }))
          .toMatchObject({ ok: true, resumeToken: "abc-123" });
        expect(reads).toBeGreaterThan(24);
      });

      it("keeps the launch and its token when the shell still hasn't read it at the end of the wait", async () => {
        const { result } = await run({ launchScript: {}, paneCommand: "zsh", rows: shellOnly });
        expect(result, JSON.stringify({ error: (result as { error?: string }).error, recovery: (result as { recovery?: string }).recovery }))
          .toMatchObject({ ok: false, recovery: "attention_required",
          error: "Claude resume did not finish within 6s; Claude may still be starting, so the launch was kept", resumeUnproven: true });
      });

      // An earlier launch's "No conversation found" can still be on screen in a reused pane. While the staged launch is
      // unread Claude hasn't run, so that text isn't this launch's: no fresh retry abandons the stored conversation.
      const earlierNotFound = "No conversation found with session ID: old-1\nzsh$ ";
      it("doesn't retry fresh on an earlier launch's \"No conversation found\" while the launch is unread: the launch is kept", async () => {
        const { result } = await run({ launchScript: {}, paneCommand: "zsh", rows: shellOnly, screen: () => earlierNotFound });
        expect(result, JSON.stringify({ error: (result as { error?: string }).error, recovery: (result as { recovery?: string }).recovery }))
          .toMatchObject({ ok: false, recovery: "attention_required",
          error: "Claude resume did not finish within 6s; Claude may still be starting, so the launch was kept", resumeUnproven: true });
      });

      it("resumes when the shell then reads the launch past an earlier launch's \"No conversation found\"", async () => {
        const { result } = await run({ launchScript: { readAt: 24 }, command: (read) => (read < 24 ? "zsh" : "claude"),
          rows: (read) => (read < 24 ? shellOnly() : occupied), screen: (read) => (read < 24 ? earlierNotFound : tui) });
        expect(result, JSON.stringify({ error: (result as { error?: string }).error, recovery: (result as { recovery?: string }).recovery }))
          .toMatchObject({ ok: true, resumeToken: "abc-123" });
      });

      it("retries fresh on this launch's own \"No conversation found\", printed after an earlier launch's", async () => {
        const { result } = await run({ launchScript: { readAt: 24 }, paneCommand: "zsh", rows: shellOnly,
          screen: (read) => (read < 24 ? earlierNotFound : `${earlierNotFound}${typed}\nNo conversation found with session ID: abc-123\nzsh$ `) });
        expect(result).toMatchObject({ ok: false, recovery: "retry_fresh", missingConversation: true });
      });

      // #3843 r2: the report is placed by this launch's own typed line, not by how many reports are on screen. Only one
      // below the last line showing the launch's script name is this launch's; one above it is an earlier launch's.
      describe("an earlier launch's \"No conversation found\" is told apart by the launch's typed line", () => {
        // A shell already at its prompt reads the launch before the first poll, so it's never seen unread.
        it("a shell that read the launch before the first poll: an earlier report above its typed line isn't this launch's", async () => {
          const { result } = await run({ launchScript: { readAt: 0 }, paneCommand: "claude", screen: () => `${earlierNotFound}${typed}\n${tui}` });
          expect(result, JSON.stringify(result)).toMatchObject({ ok: true, resumeToken: "abc-123" });
        });

        it("a shell that read the launch before the first poll: a report below its typed line is this launch's", async () => {
          const { result } = await run({ launchScript: { readAt: 0 }, paneCommand: "zsh", rows: shellOnly,
            screen: () => `${earlierNotFound}${typed}\nNo conversation found with session ID: abc-123\nzsh$ ` });
          expect(result).toMatchObject({ ok: false, recovery: "retry_fresh", missingConversation: true });
        });

        // Readiness after the launch judges the report the same way: the startup orchestrator's wait calls checkReady, which
        // reads the pane again, so an earlier report above the typed line mustn't fail a seat that resumed below it.
        it("readiness after the launch: an earlier report above the typed line doesn't fail the resumed seat", async () => {
          const { result, adapter } = await run({ launchScript: { readAt: 0 }, paneCommand: "claude", screen: () => `${earlierNotFound}${typed}\n${tui}` });
          expect(result).toMatchObject({ ok: true, resumeToken: "abc-123" });
          const ready = await adapter.checkReady({ ...makeBinding(), tmuxPane: "%1" });
          expect(ready, JSON.stringify(ready)).toMatchObject({ ready: true });
        });

        it("readiness after the launch: a report below the typed line is still this launch's", async () => {
          const { adapter } = await run({ launchScript: { readAt: 0 }, paneCommand: "zsh", rows: shellOnly,
            screen: () => `${earlierNotFound}${typed}\nNo conversation found with session ID: abc-123\nzsh$ ` });
          const ready = await adapter.checkReady({ ...makeBinding(), tmuxPane: "%1" });
          expect(ready, JSON.stringify(ready)).toMatchObject({ ready: false, code: "no_conversation_found" });
        });

        // The restore path resumes through ClaudeResumeAdapter, so this adapter holds no launch of its own for the seat; the
        // tmux adapter's record of the line it staged still places the report.
        it("readiness for a resume another adapter staged: an earlier report above its typed line doesn't fail it, and with no staged line the report stands", async () => {
          const tmux = mockTmux();
          tmux.stagedLaunchUnread = vi.fn(() => false);
          tmux.stagedLaunchTypedLine = vi.fn((target: string) => (target === "r01-impl" ? typed : undefined));
          (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("claude");
          (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue(`${earlierNotFound}${typed}\n${tui}`);
          (tmux as unknown as { getPanePid: unknown }).getPanePid = vi.fn(async () => 10);
          const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, listProcesses: () => occupied });
          const ready = await adapter.checkReady({ ...makeBinding(), tmuxPane: "%1" });
          expect(ready, JSON.stringify(ready)).toMatchObject({ ready: true });
          tmux.stagedLaunchTypedLine = vi.fn(() => undefined);
          const unplaced = await adapter.checkReady({ ...makeBinding(), tmuxPane: "%1" });
          expect(unplaced, JSON.stringify(unplaced)).toMatchObject({ ready: false, code: "no_conversation_found" });
        });

        it("an earlier report still above the typed line is waited past while Claude starts below it", async () => {
          // The launch script is still starting Claude, with nothing drawn below the typed line yet.
          const { result } = await run({ launchScript: { readAt: 0 }, rows: () => [{ ...pane, tpgid: 11 }, launchScript],
            screen: () => `${earlierNotFound}${typed}\n` });
          expect(result, JSON.stringify(result)).toMatchObject({ ok: false, recovery: "attention_required",
            error: "Claude resume did not finish within 6s; Claude may still be starting, so the launch was kept", resumeUnproven: true });
        });

        // The reviewer's cells (review50-r2, reviewer-count-edges.patch), with the typed line the pane shows once the
        // shell has read the launch.
        it("an old report that scrolled out (or was replaced), then this launch's own report below its typed line: retried fresh", async () => {
          const { result, reads } = await run({ launchScript: { readAt: 4 },
            command: read => read < 4 ? "zsh" : "claude", rows: read => read < 4 ? shellOnly() : occupied,
            screen: read => read < 2 ? earlierNotFound : read < 4 ? "starting..." : `zsh$ ${typed}\nNo conversation found with session ID: abc-123` });
          expect(result, JSON.stringify({ result, reads })).toMatchObject({ ok: false, recovery: "retry_fresh", missingConversation: true });
        });

        it("a redraw that reprints the old report twice above the typed line isn't this launch's report", async () => {
          const { result, reads } = await run({ launchScript: { readAt: 4 },
            command: read => read < 4 ? "zsh" : "claude", rows: read => read < 4 ? shellOnly() : occupied,
            screen: read => read < 2 ? earlierNotFound : read < 4 ? "starting..." : read < 6 ? `${earlierNotFound}${earlierNotFound}${typed}\n` : tui });
          expect(result, JSON.stringify({ result, reads })).toMatchObject({ ok: true, resumeToken: "abc-123" });
        });

        it("a redraw that reprints the old report once above the typed line still reaches the ready screen", async () => {
          const { result } = await run({ launchScript: { readAt: 4 },
            command: read => read < 4 ? "zsh" : "claude", rows: read => read < 4 ? shellOnly() : occupied,
            screen: read => read < 2 ? earlierNotFound : read < 4 ? "starting..." : read < 6 ? `${earlierNotFound}${typed}\n` : tui });
          expect(result).toMatchObject({ ok: true, resumeToken: "abc-123" });
        });

        it("two launches in one pane: the second doesn't take the first one's report for its own", async () => {
          const lines = ["aaaaaaaa", "bbbbbbbb"].map(id => `( . '/tmp/openrig-tmux-send-4242-${id}-1111-4222-8333-444455556666.txt' )`);
          const first = `zsh$ ${lines[0]}\nNo conversation found with session ID: old-1\nzsh$ `;
          let launches = 0;
          const tmux = mockTmux();
          tmux.sendShellCommand = vi.fn(async () => { launches++; return { ok: true as const }; });
          tmux.stagedLaunchUnread = vi.fn(() => false);
          tmux.stagedLaunchTypedLine = vi.fn(() => lines[launches - 1]);
          (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockImplementation(async () => (launches === 1 ? "zsh" : "claude"));
          (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockImplementation(async () =>
            (launches === 1 ? first : `${first}${lines[1]}\n${tui}`));
          (tmux as unknown as { getPanePid: unknown }).getPanePid = vi.fn(async () => 10);
          const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, readinessTimeoutMs: WAIT_MS,
            listProcesses: () => (launches === 1 ? shellOnly() : occupied),
            seatLaunchEnvironment: { command: async (_session: string, command: string) => command } as never });
          const binding = { ...makeBinding(), tmuxPane: "%1" };
          expect(await adapter.launchHarness(binding, { name: "dev-impl@test-rig", resumeToken: "old-1" }))
            .toMatchObject({ ok: false, recovery: "retry_fresh", missingConversation: true });
          expect(await adapter.launchHarness(binding, { name: "dev-impl@test-rig", resumeToken: "abc-123" }))
            .toMatchObject({ ok: true, resumeToken: "abc-123" });
          expect(launches).toBe(2);
        });

        // review50-r2 (reviewer-tests.patch): the script's name in output isn't the typed line, so it moves nothing.
        it("reviewer anchor: a later message naming the script doesn't hide this launch's missing report", async () => {
          const { result, reads } = await run({ launchScript: { readAt: 0 }, paneCommand: "claude",
            screen: () => `${typed}\nNo conversation found with session ID: abc-123\ndiagnostic: ${launchName} finished\nzsh$ ` });
          expect(result, JSON.stringify({ result, reads })).toMatchObject({ ok: false, recovery: "retry_fresh", missingConversation: true });
        });

        it("reviewer anchor: the script's name in output alone leaves whose report it is unknown", async () => {
          const { result, reads } = await run({ launchScript: { readAt: 0 }, paneCommand: "claude",
            screen: () => `diagnostic: ${launchName}\nNo conversation found with session ID: old-1` });
          expect(result, JSON.stringify({ result, reads })).toMatchObject({ ok: false, recovery: "attention_required" });
        });

        it("reviewer anchor: a typed line split inside the script's name still places this launch's report", async () => {
          const wrap = typed.replace(launchName, launchName.slice(0, 23) + "\n" + launchName.slice(23));
          const { result } = await run({ launchScript: { readAt: 0 }, paneCommand: "claude",
            screen: () => `${wrap}\nNo conversation found with session ID: abc-123` });
          expect(result).toMatchObject({ ok: false, recovery: "retry_fresh", missingConversation: true });
        });

        // Whose report it is can't be told without the typed line: never a missing conversation, never an earlier one.
        it("a report with the typed line out of view keeps the wait, and ends in the launch-kept result while Claude runs", async () => {
          const { result, reads } = await run({ launchScript: { readAt: 0 }, paneCommand: "claude",
            screen: () => "No conversation found with session ID: abc-123\n" });
          expect(result, JSON.stringify(result)).toEqual({
            ok: false,
            probe: probeEvidence,
            error: "Claude resume did not finish within 6s; Claude may still be starting, so the launch was kept",
            recovery: "attention_required",
            resumeUnproven: true,
            evidence: "No conversation found with session ID: abc-123\n",
            appliedLaunch: keptAppliedLaunch,
          });
          expect(reads).toBe(31);
        });

        it("a report with the typed line out of view at a proven idle shell ends as the return to the shell, not a missing conversation", async () => {
          const { result } = await run({ launchScript: { readAt: 0 }, paneCommand: "zsh", rows: shellOnly,
            screen: () => "No conversation found with session ID: abc-123\nzsh$ " });
          expect(result).toEqual({
            ok: false,
            probe: probeEvidence,
            error: "Claude resume failed: pane returned to shell instead of entering Claude",
            recovery: "retry_fresh",
          });
        });
      });

      // Controls: once the shell has read the launch, its verdicts are as before.
      it("a shell that read the launch and is back at its prompt still reports the return", async () => {
        const { result } = await run({ launchScript: { readAt: 0 }, paneCommand: "zsh", rows: shellOnly });
        expect(result).toEqual({
          ok: false,
          probe: probeEvidence,
          error: "Claude resume failed: pane returned to shell instead of entering Claude",
          recovery: "retry_fresh",
        });
      });

      it("an ordinary resume the shell reads at once is marked resumed", async () => {
        const { result } = await run({ launchScript: { readAt: 0 }, paneCommand: "claude", screen: () => tui });
        expect(result).toMatchObject({ ok: true, resumeToken: "abc-123" });
      });
    });

    it("reports a return to the shell when the pane is back at its shell by the end of the wait", async () => {
      const { result } = await run({ rows: (read) => (read < 25 ? occupied : [pane]) });
      expect(result).toEqual({
        ok: false,
        probe: probeEvidence,
        error: "Claude resume failed: pane returned to shell instead of entering Claude",
        recovery: "retry_fresh",
      });
    });

    it("ends the wait early when Claude exits after the first window: the shell is proven idle, not waited out", async () => {
      // Claude is under the launch script when the first window ends, then exits at read 19; the pane label stays a shell.
      const { result, reads } = await run({ rows: (read) => (read < 19 ? occupied : [pane]) });
      expect(result).toEqual({
        ok: false,
        probe: probeEvidence,
        error: "Claude resume failed: pane returned to shell instead of entering Claude",
        recovery: "retry_fresh",
      });
      // Found at the next once-a-second check, not at the bound (31 reads).
      expect(reads).toBeLessThan(25);
    });

    it("looks at the process table about once a second during the extra wait, not on every poll", async () => {
      let listings = 0;
      const { result } = await run({ rows: () => { listings++; return [{ ...pane, tpgid: 11 }, launchScript]; } });
      expect(result).toMatchObject({ ok: false, recovery: "attention_required" });
      // The 14 extra polls of this bound would cost 28 listings if every one checked.
      expect(listings).toBeLessThan(16);
    });

    // The readiness setting runs 1 to 600 s; the quick window is 3.2 s, so 1 to 3 s leave no room for extra polls.
    describe.each([1000, 2000, 3000])("with a readiness setting of %i ms, no longer than the quick window", (readinessTimeoutMs) => {
      const stuck = [{ ...pane, tpgid: 11 }, launchScript];

      it("still ends attention_required for an unresolved own launch, not the failure that loses the token", async () => {
        const { result, reads } = await run({ readinessTimeoutMs, screen: () => "something Claude draws that no probe knows" });
        expect(result).toMatchObject({ ok: false, recovery: "attention_required" });
        expect(reads).toBe(17);
      });

      it("still ends attention_required when the process list can't be read", async () => {
        const { result } = await run({ readinessTimeoutMs, rows: () => { throw new Error("ps unavailable"); } });
        expect(result).toMatchObject({ ok: false, recovery: "attention_required" });
      });

      it("keeps real failures distinct: a shell proven idle, another occupant and a gate are not attention", async () => {
        expect((await run({ readinessTimeoutMs, rows: () => [pane] })).result).toMatchObject({ ok: false, recovery: "retry_fresh" });
        const other = { ...claude, command: "claude --permission-mode acceptEdits --resume some-other-session --name other" };
        expect((await run({ readinessTimeoutMs, rows: () => [{ ...pane, tpgid: 11 }, launchScript, other] })).result)
          .toEqual({ ok: false, probe: probeEvidence, error: "Claude resume failed: timed out waiting for Claude to become active" });
        // A login refusal waits for sign-in like the gates: the launch is kept for its person (see "waits for sign-in" below).
        expect((await run({ readinessTimeoutMs, rows: () => stuck, screen: () => "● Not logged in · Please run /login" })).result)
          .toMatchObject({ ok: false, recovery: "attention_required", error: expect.stringMatching(/^The resumed Claude conversation's latest reply is Claude's login refusal /) });
      });
    });

    it("with 4 s, just above the quick window, waits the four polls that fit, then attention_required", async () => {
      const { result, reads } = await run({ readinessTimeoutMs: 4_000 });
      expect(result).toMatchObject({ ok: false, recovery: "attention_required" });
      expect(reads).toBe(21);
    });

    it("with the default setting, waits the polls its bound gives after the quick window, then attention_required", async () => {
      const { result, reads } = await run({ readinessTimeoutMs: undefined });
      expect(result).toMatchObject({ ok: false, recovery: "attention_required" });
      expect(reads).toBe(16 + Math.floor((resolveReadinessTimeoutMs(undefined) - 3_200) / 200) + 1);
    });

    describe("a different occupant keeps main's result (timed out, no token): only unknown observations get attention", () => {
      const timedOut = { ok: false, probe: probeEvidence, error: "Claude resume failed: timed out waiting for Claude to become active" };
      const codex = { pid: 13, ppid: 11, pgid: 11, tpgid: 11, executableName: "codex", startedAt,
        command: "codex resume some-codex-session", argv: ["codex", "resume", "some-codex-session"] };
      const otherClaude = { ...claude, command: "claude --permission-mode acceptEdits --resume some-other-session --name other" };
      const booting = [{ ...pane, tpgid: 11 }, launchScript];

      // "slow" turns red when a resume keeps asking a console that takes 15 s to fail.
      it.each(["unavailable", "timeout", "slow", "one good read"])(
        "keeps a slow Windows resume behind a child's label when the console read fails (%s)", async failure => {
        const executablePath = "C:\\bin\\claude.exe";
        const tmux = Object.assign(mockTmux(), { isNativeWindows: true });
        vi.mocked(tmux.getPaneCommand).mockResolvedValue("git");
        vi.mocked(tmux.getPanePid).mockResolvedValue(pane.pid);
        vi.mocked(tmux.listPanes).mockResolvedValue([{ id: "%1" }] as never);
        if (failure !== "unavailable") vi.mocked(tmux.capturePaneContent).mockResolvedValue("Restored conversation\n❯\n  ⏵⏵ bypass permissions on");
        const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, readinessTimeoutMs: WAIT_MS,
          listProcesses: () => [
            { pid: pane.pid, ppid: 1, command: "pwsh.exe", platform: "win32", startedAt: "2026-01-01T00:00:00Z" },
            { pid: claude.pid, ppid: pane.pid, platform: "win32", executablePath, executableName: "claude.exe",
              command: executablePath + " --resume abc-123", startedAt: "2026-01-01T00:00:01Z" },
          ] });
        let clock = Date.now();
        const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
        let goodReads = failure === "one good read" ? 1 : 0;
        const occupant = vi.spyOn(adapter as unknown as { paneOccupant: (...args: unknown[]) => Promise<string> }, "paneOccupant");
        const consoleRead = vi.spyOn(windowsFacts, "readWindowsConsoleProcesses").mockImplementation(async () => {
          if (failure === "timeout") throw new Error("console timed out");
          if (failure === "slow") clock += 15_000;
          // The one good read shows this launch's own Claude under its drawn screen, as the quick window ends.
          return occupant.mock.calls.length > 0 && goodReads-- > 0 ? [pane.pid, claude.pid] : null;
        });
        try {
          const result = await adapter.launchHarness({ ...makeBinding(), tmuxPane: "%1" }, { name: "dev-impl@test-rig", resumeToken: "abc-123" });
          expect(result).toMatchObject({ ok: false, recovery: "attention_required" });
          expect(tmux.capturePaneContent).toHaveBeenCalledTimes(31);
          expect(consoleRead).toHaveBeenCalledWith(pane.pid);
          if (failure === "slow") expect(consoleRead).toHaveBeenCalledTimes(1);
        } finally { consoleRead.mockRestore(); now.mockRestore(); }
      });

      // Red when the check for a return to the shell keeps asking a console that took 15 s to fail.
      it("asks a slow failing console once while it checks for a return to a Windows shell", async () => {
        const shellPath = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
        const tmux = Object.assign(mockTmux(), { isNativeWindows: true });
        vi.mocked(tmux.getPaneCommand).mockResolvedValue("pwsh");
        vi.mocked(tmux.getPanePid).mockResolvedValue(pane.pid);
        vi.mocked(tmux.listPanes).mockResolvedValue([{ id: "%1" }] as never);
        const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, readinessTimeoutMs: WAIT_MS,
          listProcesses: () => [{ pid: pane.pid, ppid: 1, platform: "win32", executablePath: shellPath, executableName: "pwsh.exe",
            command: `"${shellPath}" -NoLogo`, startedAt: "2026-01-01T00:00:00Z" }] });
        let clock = Date.now();
        const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
        const consoleRead = vi.spyOn(windowsFacts, "readWindowsConsoleProcesses").mockImplementation(async () => { clock += 15_000; return null; });
        try {
          const result = await adapter.launchHarness({ ...makeBinding(), tmuxPane: "%1" }, { name: "dev-impl@test-rig", resumeToken: "abc-123" });
          expect(result).toMatchObject({ ok: false, recovery: "attention_required" });
          expect(consoleRead).toHaveBeenCalledTimes(1);
        } finally { consoleRead.mockRestore(); now.mockRestore(); }
      });

      // Red when the resume wait's Codex checks ask a console that took 15 s to fail again.
      it("asks a slow failing console once while it checks for a Codex under a Windows shell", async () => {
        const shellPath = "C:\\Program Files\\PowerShell\\7\\pwsh.exe", codexPath = "C:\\bin\\codex.exe";
        const tmux = Object.assign(mockTmux(), { isNativeWindows: true });
        vi.mocked(tmux.getPaneCommand).mockResolvedValue("pwsh");
        vi.mocked(tmux.getPanePid).mockResolvedValue(pane.pid);
        vi.mocked(tmux.listPanes).mockResolvedValue([{ id: "%1" }] as never);
        const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, readinessTimeoutMs: WAIT_MS,
          listProcesses: () => [{ pid: pane.pid, ppid: 1, platform: "win32", executablePath: shellPath, executableName: "pwsh.exe",
            command: `"${shellPath}" -NoLogo`, startedAt: "2026-01-01T00:00:00Z" },
          { pid: 13, ppid: pane.pid, platform: "win32", executablePath: codexPath, executableName: "codex.exe",
            command: `"${codexPath}" resume some-codex-session`, startedAt: "2026-01-01T00:00:01Z" }] });
        let clock = Date.now();
        const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
        const consoleRead = vi.spyOn(windowsFacts, "readWindowsConsoleProcesses").mockImplementation(async () => { clock += 15_000; return null; });
        try {
          const result = await adapter.launchHarness({ ...makeBinding(), tmuxPane: "%1" }, { name: "dev-impl@test-rig", resumeToken: "abc-123" });
          expect(result).toMatchObject({ ok: false });
          expect(consoleRead).toHaveBeenCalledTimes(1);
        } finally { consoleRead.mockRestore(); now.mockRestore(); }
      });

      it("a stable Codex under the shell is not waited for", async () => {
        const { result, reads } = await run({ rows: () => [...booting, codex] });
        expect(result).toEqual(timedOut);
        expect(reads).toBe(17);
      });

      it("a Codex under the shell is not waited for at a 1 s setting either", async () => {
        const { result } = await run({ readinessTimeoutMs: 1_000, rows: () => [...booting, codex] });
        expect(result).toEqual(timedOut);
      });

      it("a Claude that names another conversation, there when the first window ends, is not waited for", async () => {
        const { result, reads } = await run({ rows: () => [...booting, otherClaude] });
        expect(result).toEqual(timedOut);
        expect(reads).toBe(17);
      });

      it.each([["a Claude that names another conversation", otherClaude], ["a Codex", codex]])(
        "%s that arrives during the longer wait ends it, at the next check", async (_label, arrival) => {
          const { result, reads } = await run({ rows: (read) => (read < 19 ? booting : [...booting, arrival]) });
          expect(result).toEqual(timedOut);
          expect(reads).toBeLessThan(25);
        });

      // The periodic check ends at attempt 145 of 150 (default) and never fits in 4 s (20 attempts): the occupant changes after it.
      it.each([
        ["4 s setting", 4_000, 18],
        ["default setting", undefined, 148],
      ] as const)("%s: a different occupant arriving after the last periodic check still keeps main's result", async (_label, readinessTimeoutMs, arriveAt) => {
        for (const arrival of [otherClaude, codex]) {
          const { result } = await run({ readinessTimeoutMs, rows: (read) => (read < arriveAt ? booting : [...booting, arrival]) });
          expect(result).toEqual(timedOut);
        }
      });

      describe("with provider-prompt auto-driving on, a trust prompt in the longer wait", () => {
        const trust = "Accessing workspace:\n/fixture\n❯ 1. Yes, I trust this folder\n  2. No, exit";

        it.each([["a Codex", codex], ["another conversation's Claude", otherClaude]])(
          "from %s that took the pane is not answered: main's result, no Enter", async (_label, arrival) => {
            const { result, tmux } = await run({ autoDrive: true, rows: (read) => (read < 19 ? booting : [...booting, arrival]),
              screen: (read) => (read < 20 ? "" : trust) });
            expect(result).toEqual(timedOut);
            expect(tmux.sendKeys).toHaveBeenCalledTimes(1); // the launch command's own Enter, none for the prompt
          });

        // The first poll's headerless screen pins Claude 12 for this launch on readiness's first sample; its second sample
        // finds no Claude, so the resume goes on. The pane then shows only the launch script until the prompt is drawn (read
        // 20), so the check before the key is the first to see the Claude at the prompt. A Claude naming this launch's
        // conversation is this launch's occupant, the pinned process or a changed one (the treatment before #5577): both are
        // answered. A different conversation's Claude and a Codex still aren't (the test above).
        // Red (no Enter, a timeout) when a changed process with the same conversation is taken as another.
        it.each([["the Claude this launch pinned is answered", 12, true], ["a changed process naming the same conversation is answered too", 13, true]] as const)(
          "%s", async (_label, atPrompt, answered) => {
            const headerless = "Restored conversation\n❯\u00a0\n  ⏵⏵ bypass permissions on (shift+tab to cycle)";
            let listings = 0;
            // `read` counts screen reads made so far: above 20, the prompt is on screen.
            const { result, tmux } = await run({ autoDrive: true, listsPane: true,
              rows: (read) => (++listings === 1 ? occupied : listings === 2 || read <= 20 ? booting : [...booting, { ...claude, pid: atPrompt }]),
              screen: (read) => (read === 0 ? headerless : read < 20 ? "" : read < 23 ? trust : tui) });
            expect(listings).toBeGreaterThan(2);
            if (answered) {
              expect(result).toMatchObject({ ok: true });
              expect((tmux.sendKeys as ReturnType<typeof vi.fn>).mock.calls.slice(1).map(call => call[1][0])).toContain("Enter");
            } else {
              // The timed-out result, with the process this launch pinned.
              expect(result).toEqual({ ...timedOut, launchedProcess: { pid: 12, startedAt } });
              expect(tmux.sendKeys).toHaveBeenCalledTimes(1);
            }
          });

        it("with nothing seen under the pane (an occupant the wait hasn't checked) is not answered either", async () => {
          const { result, tmux } = await run({ autoDrive: true, rows: () => booting, screen: (read) => (read < 20 ? "" : trust) });
          // An unknown occupant at a trust prompt gets attention, as an unknown occupant does at the end of the wait.
          expect(result).toMatchObject({ ok: false, recovery: "attention_required" });
          expect(tmux.sendKeys).toHaveBeenCalledTimes(1);
        });

        it("drawn heading first, from this launch's own Claude, is answered once its options are drawn", async () => {
          const heading = "Accessing workspace:\n/fixture";
          const { result, tmux } = await run({ autoDrive: true, screen: (read) => (read < 20 ? "" : read < 22 ? heading : read < 25 ? trust : tui) });
          expect(result).toMatchObject({ ok: true });
          expect((tmux.sendKeys as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(1);
        });

        it("drawn one option at a time, from this launch's own Claude, is answered once both are drawn", async () => {
          const heading = "Accessing workspace:\n/fixture";
          const oneOption = `${heading}\n❯ 1. Yes, I trust this folder`;
          const { result, tmux } = await run({ autoDrive: true,
            screen: (read) => (read < 20 ? "" : read < 22 ? heading : read < 24 ? oneOption : read < 27 ? trust : tui) });
          expect(result).toMatchObject({ ok: true });
          expect((tmux.sendKeys as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(1);
        });

        it("takes its key from the options under the new heading, never from an earlier prompt's options above it", async () => {
          // An earlier prompt (its focus on Yes) stayed above the shell; the new launch's heading is drawn, then its options.
          const above = `${trust}\n$ claude --resume abc-123\nAccessing workspace:\n/fixture`;
          const onNo = `${above}\n  1. Yes, I trust this folder\n❯ 2. No, exit`;
          const onYes = `${above}\n❯ 1. Yes, I trust this folder\n  2. No, exit`;
          const { result, tmux } = await run({ autoDrive: true,
            screen: (read) => (read < 20 ? "" : read < 23 ? above : read < 25 ? onNo : read < 27 ? onYes : tui) });
          expect(result).toMatchObject({ ok: true });
          // After the launch command's own Enter: Down on the new prompt's "No, exit", then Enter on its "Yes".
          expect((tmux.sendKeys as ReturnType<typeof vi.fn>).mock.calls.slice(1).map(call => call[1][0])).toEqual(["Down", "Enter"]);
        });

        it("from this launch's own Claude is answered, and the seat resumes", async () => {
          const { result, tmux } = await run({ autoDrive: true, screen: (read) => (read < 20 ? "" : read < 23 ? trust : tui) });
          expect(result).toMatchObject({ ok: true });
          expect((tmux.sendKeys as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(1);
        });

        it("with no key to send (a prompt drawn without a cursor) ends the longer wait as it does without the auto-drive", async () => {
          const cursorless = "Accessing workspace:\n/fixture\n1. Yes, I trust this folder\n2. No, exit";
          const screen = (read: number) => (read < 20 ? "" : cursorless);
          const driven = await run({ autoDrive: true, screen });
          const plain = await run({ screen });
          expect(driven.result).toEqual(plain.result);
          expect(driven.reads).toBe(plain.reads);
          expect(driven.tmux.sendKeys).toHaveBeenCalledTimes(1);
        });

        // The occupant check can take seconds on native Windows (a console read, up to 15 s). Red when the key comes from the
        // screen read before it: here Enter, sent to a prompt whose focus has moved to "No, exit".
        const focusMoves = (windows: boolean) => {
          const onNo = "Accessing workspace:\n/fixture\n  1. Yes, I trust this folder\n❯ 2. No, exit";
          let moved = false;
          return run({ autoDrive: true, windows, rows: (read) => { if (read === 21) moved = true; return occupied; },
            screen: (read) => (read < 20 ? "" : !moved ? trust : read < 25 ? onNo : tui) });
        };
        it("on native Windows, takes no key from a screen that changed while the occupant was checked", async () => {
          const { result, tmux } = await focusMoves(true);
          expect(result).toMatchObject({ ok: true });
          // After the launch command's own Enter: only the fresh screen's Down.
          expect((tmux.sendKeys as ReturnType<typeof vi.fn>).mock.calls.slice(1).map(call => call[1][0])).toEqual(["Down"]);
        });
        // Red when macOS and Linux read the screen again too: they send keys as on main, from the screen read before the check.
        it("on macOS and Linux, takes the key from the screen read before the occupant check, as on main", async () => {
          const { result, tmux } = await focusMoves(false);
          expect(result).toMatchObject({ ok: true });
          expect((tmux.sendKeys as ReturnType<typeof vi.fn>).mock.calls.slice(1).map(call => call[1][0])).toEqual(["Enter", "Down"]);
        });

        it("in the quick window is answered as before, whoever holds the pane", async () => {
          const { tmux } = await run({ autoDrive: true, rows: () => [...booting, codex], screen: (read) => (read < 3 ? trust : "") });
          expect((tmux.sendKeys as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(1);
        });
      });

      describe("a ready-looking screen with an unreadable process list is unknown, not another occupant", () => {
        const ready = "Restored conversation\n❯\u00a0\n  ⏵⏵ bypass permissions on (shift+tab to cycle)";
        const unreadable = () => { throw new Error("ps unavailable"); };

        it("when the first window ends: attention_required, token kept", async () => {
          const { result } = await run({ rows: unreadable, screen: () => ready });
          expect(result).toMatchObject({ ok: false, recovery: "attention_required" });
        });

        it("when it first draws during the longer wait: keeps waiting, then attention_required", async () => {
          const { result, reads } = await run({ rows: unreadable, screen: (read) => (read < 20 ? "" : ready) });
          expect(result).toMatchObject({ ok: false, recovery: "attention_required" });
          expect(reads).toBe(31);
        });

        it("with a list that can be read and shows a look-alike, it is still main's result", async () => {
          const lookAlike = { ...claude, executableName: "printf" };
          const { result } = await run({ rows: (read) => (read < 20 ? booting : [...booting, lookAlike]), screen: (read) => (read < 20 ? "" : ready) });
          expect(result).toEqual(timedOut);
        });
      });

      it("an unknown occupant (nothing seen, own launch script only) is waited for, then attention_required", async () => {
        const { result, reads } = await run({ rows: () => booting });
        expect(result).toMatchObject({ ok: false, recovery: "attention_required" });
        expect(reads).toBe(31);
      });
    });

    it("does not wait at all for a pane that is provably back at its shell when the first window ends", async () => {
      const { result, reads } = await run({ rows: () => [pane] });
      expect(result).toMatchObject({ ok: false, recovery: "retry_fresh" });
      expect(reads).toBe(17);
    });

    it("does not wait for a Claude that names another conversation: another occupant, timed out as before", async () => {
      const other = { ...claude, command: "claude --permission-mode acceptEdits --resume some-other-session --name other" };
      const { result, reads } = await run({ rows: () => [{ ...pane, tpgid: 11 }, launchScript, other] });
      expect(result).toEqual({ ok: false, probe: probeEvidence, error: "Claude resume failed: timed out waiting for Claude to become active" });
      expect(reads).toBe(17);
    });

    it("does not wait for a ready-looking screen whose lineage failed the check: timed out as before", async () => {
      // Claude's composer and footer are on the pane, but the process under it is a look-alike, not this launch's Claude.
      const lookAlike = { ...claude, executableName: "printf" };
      const ready = "Restored conversation\n❯\u00a0\n  ⏵⏵ bypass permissions on (shift+tab to cycle)";
      const { result, reads } = await run({ rows: () => [{ ...pane, tpgid: 11 }, launchScript, lookAlike], screen: () => ready });
      expect(result).toEqual({ ok: false, probe: probeEvidence, error: "Claude resume failed: timed out waiting for Claude to become active" });
      expect(reads).toBe(17);
    });

    it("a look-alike that draws a ready-looking screen during the extra wait ends it, as at the window's end", async () => {
      // Only the launch script under the pane while it boots; at read 20 a look-alike process and Claude's composer appear.
      const lookAlike = { ...claude, executableName: "printf" };
      const ready = "Restored conversation\n❯\u00a0\n  ⏵⏵ bypass permissions on (shift+tab to cycle)";
      const { result, reads } = await run({
        rows: (read) => (read < 20 ? [{ ...pane, tpgid: 11 }, launchScript] : [{ ...pane, tpgid: 11 }, launchScript, lookAlike]),
        screen: (read) => (read < 20 ? "" : ready),
      });
      expect(result).toEqual({ ok: false, probe: probeEvidence, error: "Claude resume failed: timed out waiting for Claude to become active" });
      expect(reads).toBeLessThan(25);
    });

    it("does not wait longer for a Claude that says it needs a login: it waits for sign-in", async () => {
      const { result, reads } = await run({ screen: () => "● Not logged in · Please run /login" });
      expect(result).toEqual({ ok: false, probe: probeEvidence, recovery: "attention_required",
        error: claudeResumeSignInMessage({ loginRefusal: { message: "Not logged in · Please run /login", row: "response" } }),
        evidence: "● Not logged in · Please run /login", appliedLaunch: keptAppliedLaunch });
      expect(reads).toBe(17);
    });

    // Claude Code 2.1.330, never signed in, resumed to the conversation its login refusal saved (fixtures/claude-login-resume-2.1.330.md).
    describe("a resume of Claude Code 2.1.330 that was never signed in", () => {
      const screen = (name: string) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
      const signIn = claudeResumeSignInMessage({ loginRefusal: { message: "Not logged in · Please run /login", row: "result" } });

      it.each(["claude-login-resume-2.1.330.txt", "claude-login-resume-2.1.330-80x24.txt"])("waits for its person to sign in: %s", async (name) => {
        const { result, tmux } = await run({ paneCommand: "claude", screen: () => screen(name) });
        expect(result).toEqual({ ok: false, probe: probeEvidence, recovery: "attention_required", error: signIn,
          evidence: "  ⎿  Not logged in · Please run /login", appliedLaunch: keptAppliedLaunch });
        expect(signIn).toBe("The resumed Claude conversation's latest reply is Claude's login refusal (\"Not logged in · Please run /login\"). "
          + "If this seat isn't signed in, open its terminal and run /login there. The conversation was kept, and nothing was typed into it.");
        // Nothing is typed into the login screen: the launch line and its own Enter are all that's sent.
        expect(tmux.sendText).toHaveBeenCalledTimes(1);
        expect(tmux.sendKeys).toHaveBeenCalledExactlyOnceWith("r01-impl", ["Enter"]);
        // The report names no turn of the conversation.
        expect(JSON.stringify(result)).not.toContain("hello");
      });

      it("a conversation whose latest reply came after the refusal resumes as before", async () => {
        const { result } = await run({ paneCommand: "claude", screen: () => screen("claude-login-resume-later-turn-2.1.330-80x24.txt") });
        expect(result).toMatchObject({ ok: true });
      });

      it("another conversation's Claude in the pane keeps today's result", async () => {
        const other = { ...claude, command: "claude --permission-mode acceptEdits --resume some-other-session --name other" };
        const { result } = await run({ paneCommand: "claude", rows: () => [{ ...pane, tpgid: 11 }, launchScript, other],
          screen: () => screen("claude-login-resume-2.1.330.txt") });
        expect(result).toEqual({ ok: false, probe: probeEvidence, error: "Claude resume failed: timed out waiting for Claude to become active" });
      });

      it("a pane provably back at its idle shell, under the refusal Claude left, keeps today's result", async () => {
        const { result } = await run({ paneCommand: "zsh", rows: () => [pane], screen: () => `${screen("claude-login-resume-2.1.330.txt")}\nuser@host:~/project$ ` });
        expect(result).toMatchObject({ ok: false, recovery: "retry_fresh", error: expect.stringMatching(/^Claude resume failed: /) });
      });
    });

    it("stops waiting as soon as a real prompt appears during the extra wait: a gate won't clear itself", async () => {
      // A trust prompt that shows up at read 22 ends the wait there; it is not a start in progress.
      const gate = ["Accessing workspace:", "/project", "❯ 1. Yes, I trust this folder", "  2. No, exit"].join("\n");
      const { result, reads } = await run({ screen: (read) => (read < 22 ? "" : gate) });
      // The gate waits on a person, so the launch is kept for one, with the probe's reading.
      expect(result).toEqual({ ok: false, probe: probeEvidence, recovery: "attention_required",
        error: "Claude is waiting for workspace trust approval before the session can become interactive.", evidence: gate,
        appliedLaunch: keptAppliedLaunch });
      expect(reads).toBeLessThan(26);
    });

    it("the bound is per seat: three stuck seats launched one after another each wait their full bound", async () => {
      const reads = [(await run()).reads, (await run()).reads, (await run()).reads];
      // 16 quick polls, 14 more up to the 6 s test bound, and the read after them: 31 each, nothing carried over.
      expect(reads).toEqual([31, 31, 31]);
    });

    it("waits and ends attention_required when tmux names Claude's version string and the screen is never recognised (#86)", async () => {
      const { result } = await run({ paneCommand: "2.1.301", screen: () => "" });
      expect(result).toMatchObject({ ok: false, recovery: "attention_required" });
    });
  });

  it("launchHarness auto-accepts Claude workspace trust prompt only when explicitly configured", async () => {
    const tmux = mockTmux();
    (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("claude");
    (tmux.capturePaneContent as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce([
        "Accessing workspace:",
        "/project",
        "❯ 1. Yes, I trust this folder",
        "  2. No, exit",
      ].join("\n"))
      .mockResolvedValue([
        "Claude Code v2.1.89",
        "❯ Ready",
      ].join("\n"));
    const adapter = new ClaudeCodeAdapter({
      tmux,
      fsOps: mockFs(),
      sleep: async () => {},
      autoDriveProviderPrompts: true,
    });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-impl@test-rig", resumeToken: "abc-123" });

    expect(result).toEqual({
      ok: true,
      resumeToken: "abc-123",
      resumeType: "claude_id",
      appliedLaunch: { runtime: "claude-code", axis: "permission", state: "observed", value: "acceptEdits", reason: "emitted_launch_arguments", claudeAutoMode: null },
    });
    expect(tmux.sendKeys).toHaveBeenCalledTimes(2);
    expect(tmux.sendKeys).toHaveBeenNthCalledWith(2, "r01-impl", ["Enter"]);
  });

  it("launchHarness treats a live Claude TUI as success even when tmux reports a version-string foreground command", async () => {
    const tmux = mockTmux();
    (tmux.getPaneCommand as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce("zsh")
      .mockResolvedValue("2.1.89");
    (tmux.capturePaneContent as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce("")
      .mockResolvedValue(
        [
          "Claude Code v2.1.89",
          "❯ Baseline warmup 4/6 for dev.impl.",
          "────────────────────────────────────────────────────────────────────────────────",
          "  ? for shortcuts                                             ● high · /effort",
        ].join("\n")
      );
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });

    const result = await adapter.launchHarness(makeBinding(), {
      name: "dev-impl@test-rig",
      resumeToken: "abc-123",
    });

    expect(result).toEqual({
      ok: true,
      resumeToken: "abc-123",
      resumeType: "claude_id",
      appliedLaunch: { runtime: "claude-code", axis: "permission", state: "observed", value: "acceptEdits", reason: "emitted_launch_arguments", claudeAutoMode: null },
    });
  });

  it.each<[string, string[]]>([
    ["the only same-name file matches", ["assigned.json"]],
    ["another same-name seat is first", ["other.json", "assigned.json"]],
    ["only another same-name seat has written its file", ["other.json"]],
  ])("fresh launch retains its assigned ID when %s", async (_case, files) => {
    const tmux = mockTmux();
    const assignedId = "11111111-1111-4111-8111-111111111111";
    const otherId = "22222222-2222-4222-8222-222222222222";
    const sessionData: Record<string, string> = {
      "assigned.json": JSON.stringify({ pid: 12345, sessionId: assignedId, name: "dev-impl@test-rig" }),
      "other.json": JSON.stringify({ pid: 67890, sessionId: otherId, name: "dev-impl@test-rig" }),
    };
    const fs = mockFs({});
    const fsWithDir = {
      ...fs,
      readdir: (dir: string) => dir.includes("sessions") ? files : [],
      homedir: "/mock-home",
      readFile: (p: string) => {
        const data = sessionData[nodePath.basename(p)];
        if (data) return data;
        return fs.readFile(p);
      },
      exists: (p: string) => p.includes("sessions") || fs.exists(p),
    };
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: fsWithDir, sessionIdFactory: () => assignedId });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-impl@test-rig" });

    expect(tmux.sendText).toHaveBeenCalledWith("r01-impl", expect.stringContaining(`--session-id ${assignedId}`));
    expect(result).toMatchObject({ ok: true, resumeToken: assignedId, resumeType: "claude_id" });
  });

  it("launchHarness returns error when no tmux session bound", async () => {
    const tmux = mockTmux();
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs() });
    const binding = { ...makeBinding(), tmuxSession: null };

    const result = await adapter.launchHarness(binding, { name: "test" });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("No tmux session");
  });

  // --- Regenerator bug repair: rig-role managed-block skip ---
  //
  // The rig-role managed-block injector pairs target-file × spec independently
  // of seat identity, causing CLAUDE.md to receive the wrong seat's body on
  // multi-seat pods. Per architect SHAPE 1: skip mergeManagedBlock when the
  // block id is `rig-role`. Per-seat delivery travels via startup.files
  // send_text path instead. Skip must be logged (never silent).

  it("projectEntry skips rig-role guidance managed block; CLAUDE.md is not written", async () => {
    const fs = mockFs({ "/agents/impl/guidance/role.md": "# You are `impl`\nTDD discipline." });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fs });
    const plan: ProjectionPlan = {
      runtime: "claude-code", cwd: "/project",
      entries: [makeEntry({
        category: "guidance", effectiveId: "rig-role", mergeStrategy: "managed_block",
        absolutePath: "/agents/impl/guidance/role.md", resourcePath: "guidance/role.md",
      })],
      startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
    };

    const result = await adapter.project(plan, makeBinding());

    const store = (fs as unknown as { _store: Record<string, string> })._store;
    expect(store["/project/CLAUDE.md"]).toBeUndefined();
    // ProjectionResult contract: rig-role must appear in `skipped`, NOT `projected` —
    // otherwise the adapter reports work it did not do (violates honest-detection).
    expect(result.skipped).toContain("rig-role");
    expect(result.projected).not.toContain("rig-role");
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining("skip: effectiveId is rig-role")
    );
    logSpy.mockRestore();
  });

  it("projectEntry skips a legacy `role` projection of the seat's own role file, and still merges shared guidance named `role`", async () => {
    const fs = mockFs({ "/agents/analyst/guidance/role.md": "# You are the analyst", "/rig/guidance/team-role.md": "# Our team's role" });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const project = (absolutePath: string, cwd: string) => new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fs }).project({
      runtime: "claude-code", cwd,
      entries: [makeEntry({ category: "guidance", effectiveId: "role", mergeStrategy: "managed_block", absolutePath, resourcePath: "guidance/role.md" })],
      startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
    }, makeBinding(cwd));
    const store = (fs as unknown as { _store: Record<string, string> })._store;

    // Saved before the id became rig-role: the analyst's own role must not land in the file every pod-mate reads.
    const own = await project("/agents/analyst/guidance/role.md", "/project");
    expect(store["/project/CLAUDE.md"]).toBeUndefined();
    expect(own.skipped).toContain("role");
    // A spec saved that way may have had no other route for the role, so the result says what happened.
    expect(own.warnings).toEqual([expect.stringContaining("role: not merged into /project/CLAUDE.md")]);
    // Guidance that is genuinely shared and happens to be named role still merges.
    const shared = await project("/rig/guidance/team-role.md", "/shared");
    expect(store["/shared/CLAUDE.md"]).toContain("Our team's role");
    expect(shared.projected).toContain("role");
    expect(shared.warnings).toBeUndefined();
    logSpy.mockRestore();
  });

  it("projectEntry reports non-rig-role guidance in `projected`, not `skipped` (regression on contract)", async () => {
    const fs = mockFs({ "/agents/base/guidance/using-openrig.md": "# Using OpenRig\nhub guidance" });
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fs });
    const plan: ProjectionPlan = {
      runtime: "claude-code", cwd: "/project",
      entries: [makeEntry({
        category: "guidance", effectiveId: "using-openrig.md", mergeStrategy: "managed_block",
        absolutePath: "/agents/base/guidance/using-openrig.md", resourcePath: "guidance/using-openrig.md",
      })],
      startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
    };

    const result = await adapter.project(plan, makeBinding());

    expect(result.projected).toContain("using-openrig.md");
    expect(result.skipped).not.toContain("using-openrig.md");
  });

  it("projectEntry still merges non-rig-role guidance blocks (regression)", async () => {
    const fs = mockFs({ "/agents/base/guidance/using-openrig.md": "# Using OpenRig\nhub guidance" });
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fs });
    const plan: ProjectionPlan = {
      runtime: "claude-code", cwd: "/project",
      entries: [makeEntry({
        category: "guidance", effectiveId: "using-openrig.md", mergeStrategy: "managed_block",
        absolutePath: "/agents/base/guidance/using-openrig.md", resourcePath: "guidance/using-openrig.md",
      })],
      startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
    };

    await adapter.project(plan, makeBinding());

    const store = (fs as unknown as { _store: Record<string, string> })._store;
    expect(store["/project/CLAUDE.md"]).toContain("BEGIN OpenRig MANAGED BLOCK: using-openrig.md");
    expect(store["/project/CLAUDE.md"]).toContain("hub guidance");
  });

  it("deliverStartup skips rig-role guidance_merge; delivered is NOT incremented (honest metrics)", async () => {
    const fs = mockFs({ "/rig/rig-role": "# You are `impl`\nrole body" });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fs });
    const file: ResolvedStartupFile = {
      path: "rig-role", absolutePath: "/rig/rig-role", ownerRoot: "/rig",
      deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start", "restore"],
    };

    const result = await adapter.deliverStartup([file], makeBinding());

    // StartupDeliveryResult contract: skip does NOT count as delivered —
    // otherwise delivered drifts from actual writes (violates honest-detection).
    expect(result.delivered).toBe(0);
    expect(result.failed).toEqual([]);
    const store = (fs as unknown as { _store: Record<string, string> })._store;
    expect(store["/project/CLAUDE.md"]).toBeUndefined();
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining("skip: effectiveId is rig-role")
    );
    logSpy.mockRestore();
  });

  // OPR.0.4.8.2 agnostic rip-out: the whole "Permission-config-at-spawn: Bash convenience
  // baseline provisioning" section (7 provisionRigPermissions tests) is REMOVED — the writer
  // (assessment C2) is deleted. Replacement coverage: agnostic-rip-out.test.ts asserts (a) a
  // fresh startup authors no ~/.claude/settings.json for permissions; (b) a pre-existing
  // provenance-marked settings file is left byte-identical (no retro-scrub).

  // Pre-rip 'provisions project-local Claude hooks without clobbering
  // existing local settings or persisting the hook token' test removed in
  // plugin-primitive Phase 3a slice 3.1 — activity-hook auto-injection
  // ripped (provisionActivityHooks gone). Replacement coverage:
  // activity-hook-rip-proof.test.ts asserts (a) no .openrig/activity-hook-relay.cjs
  // file written; (b) no OpenRig-injected hook entries in settings.local.json;
  // (c) pre-existing user-authored hooks PRESERVED untouched; (d) source
  // grep confirms provisionActivityHooks/upsertCommandHook/etc. removed
  // from adapter source.
});

// #2820 item 2: with recovery.auto_drive_provider_prompts on, the plain workspace trust prompt is answered with Enter,
// but Claude Code's "gated grants" backstop never is: its default choice declines the folder's pre-approved tool
// permissions (or exits), and approving them is the person's call. The launch stops as attention_required, with the
// screen as evidence, and no key goes to the pane after the launch command.
describe("Claude gated grants backstop is never auto-driven (#2820 item 2)", () => {
  const capture = JSON.parse(fs.readFileSync(new URL("./fixtures/claude-trust-git-root/trust-checks.json", import.meta.url), "utf8")) as { gatedGrantsScreen: string[] };
  const backstop = capture.gatedGrantsScreen.join("\n");

  async function launch(screens: string[], cwd = "/project") {
    const tmux = mockTmux();
    (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("claude");
    const capturePane = tmux.capturePaneContent as ReturnType<typeof vi.fn>;
    for (const screen of screens.slice(0, -1)) capturePane.mockResolvedValueOnce(screen);
    capturePane.mockResolvedValue(screens.at(-1));
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, autoDriveProviderPrompts: true });
    const result = await adapter.launchHarness(makeBinding(cwd), { name: "dev-impl@test-rig", resumeToken: "abc-123" });
    return { tmux, result };
  }

  it("stops as attention_required and sends nothing after the launch command", async () => {
    const { tmux, result } = await launch([backstop]);
    expect(result).toMatchObject({ ok: false, recovery: "attention_required" });
    // The launch command is the only call (it ends with its own Enter); the plain trust prompt takes a 2nd one.
    expect(tmux.sendKeys).toHaveBeenCalledTimes(1);
  });

  it("sends nothing when the seat's git root is the home folder", async () => {
    const { tmux, result } = await launch([backstop.replace("<lab>/repo/cadeiras/rig/seat", "/home/agent")], "/home/agent");
    expect(result).toMatchObject({ ok: false, recovery: "attention_required" });
    expect(tmux.sendKeys).toHaveBeenCalledTimes(1);
  });

  it("sends nothing while the backstop is still being drawn, nor once it is complete", async () => {
    const partial = capture.gatedGrantsScreen.slice(0, -3).join("\n");
    const { tmux, result } = await launch([partial, partial, backstop]);
    expect(result).toMatchObject({ ok: false, recovery: "attention_required" });
    expect(tmux.sendKeys).toHaveBeenCalledTimes(1);
  });

  // Claude Code 2.1.322's plain trust prompt (no pre-approved permissions) opens with the focus on "No, exit": an
  // Enter there quits Claude. The auto-drive moves the selection down once and presses Enter only once the focused row
  // reads "Yes, I trust this folder".
  const plainCapture = fs.readFileSync(new URL("./fixtures/claude-trust-git-root/plain-trust-2.1.322.txt", import.meta.url), "utf8")
    .split("\n").filter(row => !row.startsWith("# ")).join("\n");
  const plainNo = plainCapture;
  const plainYes = plainCapture.replace("❯ No, exit", "  No, exit").replace("  Yes, I trust this folder", "❯ Yes, I trust this folder");
  const ready = ["Claude Code v2.1.322", "❯ Ready"].join("\n");
  const keys = (tmux: TmuxAdapter) => (tmux.sendKeys as ReturnType<typeof vi.fn>).mock.calls.map(call => (call[1] as string[]).join(" "));

  it("moves the plain trust prompt's focus from 'No, exit' to 'Yes' before pressing Enter (2.1.322)", async () => {
    const { tmux, result } = await launch([plainNo, plainYes, ready]);
    expect(result).toMatchObject({ ok: true });
    expect(keys(tmux)).toEqual(["Enter", "Down", "Enter"]);
  });

  it("never presses Enter on 'No, exit', and moves it only once: a 2nd Down would wrap back to 'No, exit'", async () => {
    const { tmux, result } = await launch([plainNo]);
    expect(result).toMatchObject({ ok: false });
    expect(keys(tmux)).toEqual(["Enter", "Down"]);
  });

  // A Claude-like select: Down moves the focus and wraps after the last option, and each key is drawn only some reads
  // later (stale frames). Enter on "No, exit" quits Claude; Enter on "Yes" goes on to the session.
  it("with stale frames and a wrapping select, sends one Down and presses Enter on 'Yes' only", async () => {
    const tmux = mockTmux();
    let calls = 0, focusYes = false, entered: "yes" | "no" | null = null, staleReads = 0, last = "";
    (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      if (staleReads > 0 && last) { staleReads -= 1; return last; }
      last = entered === "yes" ? ready : entered === "no" ? "" : focusYes ? plainYes : plainNo;
      return last;
    });
    (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockImplementation(async () => (entered === "no" ? "zsh" : "claude"));
    (tmux.sendKeys as ReturnType<typeof vi.fn>).mockImplementation(async (_session: string, keysSent: string[]) => {
      calls += 1;
      if (calls === 1) return { ok: true as const }; // the launch command's own Enter
      if (keysSent.join(" ") === "Down") { focusYes = !focusYes; staleReads = 3; }
      if (keysSent.join(" ") === "Enter" && entered === null) { entered = focusYes ? "yes" : "no"; staleReads = 2; }
      return { ok: true as const };
    });
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, autoDriveProviderPrompts: true });
    const result = await adapter.launchHarness(makeBinding("/project"), { name: "dev-impl@test-rig", resumeToken: "abc-123" });
    expect(entered).toBe("yes");
    expect(keys(tmux).slice(1)).toEqual(["Down", "Enter"]);
    expect(result).toMatchObject({ ok: true });
  });

  it("drives a plain prompt drawn below an earlier session that quoted the backstop's words", async () => {
    const earlier = ["⏺ The folder's backstop reads \"This folder pre-approves 2 tool permissions\" and focuses",
      "  \"No, continue without these permissions\".", "", "────────────────", "❯ ", "────────────────", ""].join("\n");
    const { tmux, result } = await launch([earlier + plainNo, earlier + plainYes, ready]);
    expect(result).toMatchObject({ ok: true });
    expect(keys(tmux)).toEqual(["Enter", "Down", "Enter"]);
  });

  it("sends nothing to the 40-column backstop whose warning a long permission list scrolled out", async () => {
    const rows = fs.readFileSync(new URL("./fixtures/claude-trust-git-root/backstop-40col-2.1.322.txt", import.meta.url), "utf8")
      .split("\n").filter(row => !row.startsWith("# "));
    const from = rows.findIndex(row => row.includes("⚠ This folder pre-approves"));
    const to = rows.findIndex(row => row.includes("configuration."));
    const { tmux, result } = await launch([[...rows.slice(0, from), ...rows.slice(to + 1)].join("\n")]);
    expect(result).toMatchObject({ ok: false, recovery: "attention_required" });
    expect(keys(tmux)).toEqual(["Enter"]);
  });

  it("sends nothing to a trust prompt drawn without a cursor: the label cannot be checked", async () => {
    const cursorless = plainCapture.replace("❯ No, exit", "  No, exit");
    const { tmux, result } = await launch([cursorless]);
    expect(result).toMatchObject({ ok: false });
    expect(keys(tmux)).toEqual(["Enter"]);
  });

  it("sends nothing to the backstop in a 40-column pane, whose rows wrap and cut its marks (real capture)", async () => {
    const narrow = fs.readFileSync(new URL("./fixtures/claude-trust-git-root/backstop-40col-2.1.322.txt", import.meta.url), "utf8")
      .split("\n").filter(row => !row.startsWith("# ")).join("\n");
    const { tmux, result } = await launch([narrow]);
    expect(result).toMatchObject({ ok: false, recovery: "attention_required" });
    expect(keys(tmux)).toEqual(["Enter"]);
  });

  it("is a readiness code that stops startup waiting for attention", () => {
    expect(isAttentionRequiredReadinessCode("claude_gated_grants_gate")).toBe(true);
  });
});
