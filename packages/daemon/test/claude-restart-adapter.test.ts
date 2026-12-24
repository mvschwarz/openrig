// #3766 — the Claude adapter's half of an in-place restart, run for real: the command buildRestartCommand composes for
// the classic and managed launch shapes (the running arguments as given, one exact-id --resume, the resume marker, the
// config selector, a wrapper, the seat's token step), and verifyRestartInPane, which never answers a native prompt.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeCodeAdapter, type ClaudeAdapterFsOps } from "../src/adapters/claude-code-adapter.js";
import { durableNodeExecutable } from "../src/domain/durable-node-executable.js";
import type { ClaudeManagedLaunch } from "../src/domain/claude-managed-launch.js";
import { SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";
import { ClaudeManagedLaunch as RealClaudeManagedLaunch } from "../src/domain/claude-managed-launch.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createFullTestDb } from "./helpers/test-app.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { managedClaudeNodeCommand } from "../src/domain/claude-activity-hooks.js";
import { contextCollectorPath, contextUsageDirectory, providerUsageDirectory } from "../src/domain/telemetry-state-paths.js";
import { withClaudeLaunchTelemetry, type ClaudeLaunchTelemetry } from "../src/adapters/claude-launch-telemetry.js";
import { transportClaudeSettings } from "../src/adapters/claude-settings-transport.js";

const TOKEN = "11111111-1111-4111-8111-111111111111";
const CLAUDE = "/usr/local/bin/claude";
const ARGS = ["--model", "opus", "--settings", JSON.stringify({ permissions: { allow: ["Read"] } }), "--name", "dev-claude@r"];

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const tmpdir = () => { const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-restart-adapter-")); dirs.push(dir); return dir; };

function mockTmux(): TmuxAdapter {
  return {
    sendText: vi.fn(async () => ({ ok: true as const })),
    sendKeys: vi.fn(async () => ({ ok: true as const })),
    hasSession: vi.fn(async () => true),
    getPaneCommand: vi.fn(async () => "claude"),
    capturePaneContent: vi.fn(async () => ""),
    listPanes: vi.fn(async () => []),
    getPanePid: vi.fn(async () => null),
    getSessionEnv: vi.fn(async () => undefined),
  } as unknown as TmuxAdapter;
}
const fsOps = (): ClaudeAdapterFsOps => ({ readFile: () => { throw new Error("none"); }, writeFile: () => {}, exists: () => false, mkdirp: () => {},
  copyFile: () => {}, listFiles: () => [] }) as unknown as ClaudeAdapterFsOps;
const binding = (over: Partial<NodeBinding> = {}): NodeBinding => ({ id: "b1", nodeId: "n1", tmuxSession: "dev-claude@r", tmuxWindow: null, tmuxPane: "%1",
  cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: "/work", ...over });

/** A seat launch environment with its own PATH of stub executables, never the machine's. */
function launchEnvironment(tmux: TmuxAdapter) {
  const root = tmpdir();
  const bin = nodePath.join(root, "bin");
  fs.mkdirSync(bin);
  for (const name of ["claude", "rig", "mtn"]) fs.writeFileSync(nodePath.join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return { bin, environment: new SeatLaunchEnvironment(tmux, { PATH: bin, OPENRIG_HOME: nodePath.join(root, "home") }, "/work", nodePath.join(bin, "rig"), nodePath.join(root, "home")) };
}

const resumes = (command: string) => command.match(/--resume/g)?.length ?? 0;

describe("buildRestartCommand, classic launch", () => {
  it("runs the executable with the running arguments as given, one exact-id --resume and the resume marker", async () => {
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fsOps(), stateDir: tmpdir(), sleep: async () => {} });
    const built = await adapter.buildRestartCommand(binding(), { resumeToken: TOKEN, executable: CLAUDE, args: ARGS, configDir: null });
    expect(built).toMatchObject({ ok: true });
    if (!built.ok) return;
    expect(built.command).toContain(`OPENRIG_RESUME_LAUNCH='${TOKEN}'`);
    expect(built.command).toContain(`exec '${CLAUDE}' '--model' 'opus' '--settings' '${ARGS[3]}' '--name' 'dev-claude@r' '--resume' '${TOKEN}'`);
    expect(resumes(built.command)).toBe(1);
    expect(built.command).not.toMatch(/--continue|--fork-session|--permission-mode|--dangerously/);
  });

  it("carries the running config selector through the seat launch environment, and says so when it can't", async () => {
    const tmux = mockTmux();
    const { environment } = launchEnvironment(tmux);
    const withEnv = new ClaudeCodeAdapter({ tmux, fsOps: fsOps(), stateDir: tmpdir(), sleep: async () => {}, seatLaunchEnvironment: environment });
    const built = await withEnv.buildRestartCommand(binding(), { resumeToken: TOKEN, executable: CLAUDE, args: ["--model", "opus"], configDir: "/home/u/.claude-seat" });
    expect(built).toMatchObject({ ok: true });
    if (built.ok) expect(built.core).toContain("CLAUDE_CONFIG_DIR='/home/u/.claude-seat' ");
    const bare = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fsOps(), stateDir: tmpdir(), sleep: async () => {} });
    const without = await bare.buildRestartCommand(binding(), { resumeToken: TOKEN, executable: CLAUDE, args: [], configDir: "/home/u/.claude-seat" });
    expect(without).toMatchObject({ ok: true, warnings: [expect.stringContaining("cannot privately apply the running Claude's config selector")] });
    if (without.ok) expect(without.command).not.toContain("CLAUDE_CONFIG_DIR");
  });

  // #3245: with launch.claude_sideload off, the relaunch typed into the pane's shell doesn't inherit the plugin folders a
  // launch with the setting on exported there; Claude Code refuses them under managed disableSideloadFlags.
  it("leaves CLAUDE_CODE_PLUGIN_DIRS out of the environment the classic relaunch inherits from the pane's shell, with the setting off", async () => {
    const root = tmpdir(), claude = nodePath.join(root, "claude");
    fs.writeFileSync(claude, '#!/bin/sh\nprintf "%s|%s" "${CLAUDE_CODE_PLUGIN_DIRS-unset}" "$1"\n', { mode: 0o755 });
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fsOps(), stateDir: tmpdir(), sleep: async () => {} });
    const run = async (claudeSideload: boolean) => {
      const built = await adapter.buildRestartCommand(binding({ claudeSideload }), { resumeToken: TOKEN, executable: claude, args: ["--model", "opus"], configDir: null });
      if (!built.ok) throw new Error(built.error);
      return { core: built.core, out: execFileSync("/bin/sh", ["-c", built.core], { env: { PATH: process.env.PATH!, CLAUDE_CODE_PLUGIN_DIRS: "/seat/plugin" }, encoding: "utf8" }) };
    };
    const off = await run(false);
    expect(off.core).toContain(`exec /usr/bin/env -u CLAUDE_CODE_PLUGIN_DIRS '${claude}' '--model' 'opus'`);
    expect(off.out).toBe("unset|--model");
    expect((await run(true)).out).toBe("/seat/plugin|--model");
  });

  // #3245: the kept arguments can predate the setting, so the relaunch adds the seat's skill reads, once, before --resume.
  it("allows reading the seat's skill list and skills with --allowedTools, with the setting off only, without repeating a carried rule", async () => {
    const reads = { files: ["/home/seat/catalog.md"], trees: ["/home/seat/plugin/skills"] };
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fsOps(), stateDir: tmpdir(), sleep: async () => {}, sideloadOffReads: () => reads });
    const build = async (claudeSideload: boolean, args: string[]) => {
      const built = await adapter.buildRestartCommand(binding({ claudeSideload }), { resumeToken: TOKEN, executable: CLAUDE, args, configDir: null });
      if (!built.ok) throw new Error(built.error);
      return built.core;
    };
    expect(await build(false, ["--model", "opus"])).toContain(
      `'--model' 'opus' '--allowedTools' 'Read(//home/seat/catalog.md)' 'Read(//home/seat/plugin/skills/**)' '--resume' '${TOKEN}'`);
    expect(await build(true, ["--model", "opus"])).not.toContain("--allowedTools");
    const carried = await build(false, ["--allowedTools", "Read(//home/seat/catalog.md)", "Read(//home/seat/plugin/skills/**)"]);
    expect(carried.match(/--allowedTools/g)).toHaveLength(1);
  });

  it("runs through the seat's launch wrapper, resolved on the seat's PATH", async () => {
    const tmux = mockTmux();
    const { bin, environment } = launchEnvironment(tmux);
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: fsOps(), stateDir: tmpdir(), sleep: async () => {}, seatLaunchEnvironment: environment });
    const built = await adapter.buildRestartCommand(binding({ launchWrapper: ["mtn", "run"] }), { resumeToken: TOKEN, executable: CLAUDE, args: [], configDir: null });
    expect(built).toMatchObject({ ok: true });
    if (built.ok) expect(built.core).toContain(`exec '${nodePath.join(bin, "mtn")}' 'run' '${CLAUDE}' '--resume' '${TOKEN}'`);
  });

  it("applies the seat's token step, as any launch of the seat does", async () => {
    const tmux = mockTmux();
    // The token step needs a POSIX shell under the pane; a pane that reads as fish gets the command without it.
    (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("bash");
    // A session that proves it's this seat's keeps the token step.
    const identity: Record<string, string> = { OPENRIG_NODE_ID: "n1", OPENRIG_SESSION_NAME: "dev-claude@r", OPENRIG_RUNTIME: "claude-code" };
    (tmux.getSessionEnv as ReturnType<typeof vi.fn>).mockImplementation(async (_session: string, key: string) => identity[key]);
    const { environment } = launchEnvironment(tmux);
    const step ="export CLAUDE_CODE_OAUTH_TOKEN=\"$(cat /seat/token-file)\"";
    const managed = { seatTokenLaunch: vi.fn(() => ({ step, ref: { kind: "subscription", label: "team-sub" }, warnings: [] })) } as unknown as ClaudeManagedLaunch;
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: fsOps(), stateDir: tmpdir(), sleep: async () => {}, seatLaunchEnvironment: environment, claudeManagedLaunch: managed });
    const built = await adapter.buildRestartCommand(binding(), { resumeToken: TOKEN, executable: CLAUDE, args: [], configDir: null });
    expect(built).toMatchObject({ ok: true });
    if (built.ok) expect(built.command).toContain(step);
    expect(managed.seatTokenLaunch).toHaveBeenCalledWith("n1");
  });
});

// The fresh launch and the in-place restart leave a seat's token step out for the same checks the resume does, and say which.
describe("a fresh launch and a restart that leave the seat's token step out say why", () => {
  const step = "{ __openrig_token_step_fixture; }";
  const managedWith = (tokenNotApplied: (nodeId: string, ref: unknown, reason: string) => string) => ({
    seatTokenLaunch: vi.fn(() => ({ step, ref: { label: "team-sub", tokenFile: "/seat/token-file" }, warnings: [] })), tokenNotApplied,
  }) as unknown as ClaudeManagedLaunch;

  it("a fresh launch in a pane whose tmux session doesn't name the seat", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const tmux = mockTmux();
      // The pane's shell, before Claude starts; the session carries no OpenRig identity (mockTmux's getSessionEnv).
      (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValueOnce("zsh");
      const sendShellCommand = vi.fn(async (_target: string, _command: string, _beforeInput?: () => void, _options?: object) => ({ ok: true as const }));
      (tmux as unknown as { sendShellCommand: typeof sendShellCommand }).sendShellCommand = sendShellCommand;
      const { environment } = launchEnvironment(tmux);
      const tokenNotApplied = vi.fn((_nodeId: string, _ref: unknown, reason: string) => `not applied: ${reason}`);
      const adapter = new ClaudeCodeAdapter({ tmux, fsOps: fsOps(), stateDir: tmpdir(), sleep: async () => {}, seatLaunchEnvironment: environment,
        claudeManagedLaunch: managedWith(tokenNotApplied) });
      await adapter.launchHarness(binding(), { name: "dev-claude@r" });
      expect(tokenNotApplied).toHaveBeenCalledWith("n1", expect.objectContaining({ label: "team-sub" }),
        "the tmux session has no OpenRig identity (OPENRIG_NODE_ID or OPENRIG_SESSION_NAME is unset), so the pane wasn't proven to be this seat's");
      expect(sendShellCommand).toHaveBeenCalled();
      expect(sendShellCommand.mock.calls[0]![1]).not.toContain(step);
    } finally { warn.mockRestore(); }
  });

  it("a restart in a pane whose shell is fish", async () => {
    const tmux = mockTmux();
    (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("fish");
    const identity: Record<string, string> = { OPENRIG_NODE_ID: "n1", OPENRIG_SESSION_NAME: "dev-claude@r" };
    (tmux.getSessionEnv as ReturnType<typeof vi.fn>).mockImplementation(async (_session: string, key: string) => identity[key]);
    const { environment } = launchEnvironment(tmux);
    const tokenNotApplied = vi.fn((_nodeId: string, _ref: unknown, reason: string) => `not applied: ${reason}`);
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: fsOps(), stateDir: tmpdir(), sleep: async () => {}, seatLaunchEnvironment: environment,
      claudeManagedLaunch: managedWith(tokenNotApplied) });
    const built = await adapter.buildRestartCommand(binding(), { resumeToken: TOKEN, executable: CLAUDE, args: [], configDir: null });
    expect(built).toMatchObject({ ok: true, posix: false });
    if (!built.ok) return;
    expect(built.command).not.toContain(step);
    expect(built.warnings).toContain("not applied: the seat's pane shell is fish, which can't run the token step");
  });
});

describe("buildRestartCommand, the settings files the running Claude names", () => {
  // CodeRabbit 4766295033: the composer can turn the running Claude's staged settings file into new inline JSON, so the
  // composed arguments no longer name it; a large value then spills, and the transport prunes the staged files no
  // argument names, before the stop, which can still be refused.
  const big = (tag: string) => JSON.stringify({ env: { TAG: tag, PAD: "x".repeat(70 * 1024) } });
  it("keeps the file named by the running Claude's own arguments while the replacement's settings spill", async () => {
    const stateDir = tmpdir();
    const live = transportClaudeSettings(["--settings", big("running")], { openrigHome: stateDir, session: "dev-claude@r" }, []);
    const liveFile = live[1]!;
    expect(fs.existsSync(liveFile)).toBe(true);
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fsOps(), stateDir, sleep: async () => {} });
    const built = await adapter.buildRestartCommand(binding(), { resumeToken: TOKEN, executable: CLAUDE, args: ["--settings", big("replacement")],
      liveArgs: live, configDir: null });
    expect(built).toMatchObject({ ok: true });
    expect(fs.existsSync(liveFile), "the running Claude's settings file is kept").toBe(true);
  });
});

describe("buildRestartCommand, managed launch (a seat with a permission mode)", () => {
  it("prepares the managed launch in the given folder with the running config selector, and sends the running arguments", async () => {
    const prepare = vi.fn(async () => ({ warnings: ["managed note"],
      command: (args: readonly string[], env: Record<string, string>) => `MANAGED ${Object.entries(env).map(([k, v]) => `${k}=${v}`).join(" ")} :: ${args.join(" ")}` }));
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fsOps(), stateDir: tmpdir(), sleep: async () => {},
      claudeManagedLaunch: { prepare } as unknown as ClaudeManagedLaunch });
    const built = await adapter.buildRestartCommand(binding({ permissionMode: "auto", cwd: "/work/sub" }),
      { resumeToken: TOKEN, executable: CLAUDE, args: ["--model", "opus"], configDir: "/home/u/.claude-seat" });
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ nodeId: "n1", cwd: "/work/sub", executable: CLAUDE, continuationConfigDir: "/home/u/.claude-seat" }), "auto");
    expect(built).toMatchObject({ ok: true, warnings: ["managed note"] });
    if (!built.ok) return;
    expect(built.command).toContain(`OPENRIG_RESUME_LAUNCH=${TOKEN}`);
    expect(built.command).toContain(`:: --model opus --resume ${TOKEN}`);
    expect(resumes(built.command)).toBe(1);
  });

  // The maintainer's item 7, after #3916: the restart runs its arguments through the step every launch runs on its settings
  // (main's withClaudeLaunchTelemetry here), so a collector an earlier launch sent from the seat's folder becomes this
  // install's, and the project's shared settings aren't cleaned while the running Claude may still read them.
  it.each(["collector", "custom", "bare"] as const)("returns the composed restart decision for %s without persisting during the build", async state => {
    const stateDir = tmpdir(), cwd = tmpdir(), configDir = tmpdir();
    if (state === "custom") fs.writeFileSync(nodePath.join(configDir, "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "echo renderer" } }));
    const launchTelemetry: ClaudeLaunchTelemetry = async input => withClaudeLaunchTelemetry(input.args, {
      openrigHome: stateDir, session: input.session, cwd, configDir, collector: contextCollectorPath(stateDir),
      relay: nodePath.join(stateDir, "relay.cjs"), events: [], throttleSeconds: null, onStatusLineDecision: input.onStatusLineDecision,
    }, input.warnings);
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fsOps(), stateDir, launchTelemetry });
    const built = await adapter.buildRestartCommand(binding({ cwd }), { resumeToken: TOKEN, executable: CLAUDE, args: state === "bare" ? ["--bare"] : [], configDir });
    expect(built).toMatchObject({ ok: true, statusLineDecision: state === "custom"
      ? { decision: "kept_custom", layer: "user", collectorAdded: false }
      : state === "collector"
        ? { decision: "collector_added", collectorAdded: true }
        : { decision: "unknown", reason: "settings_disabled", collectorAdded: false } });
  });

  it("the restart's arguments go through the launch's telemetry step, which replaces an earlier launch's collector, and keeps the project's settings", async () => {
    let sent: readonly string[] = [];
    const prepare = vi.fn(async () => ({ warnings: [], command: (args: readonly string[]) => { sent = args; return "MANAGED"; } }));
    const stateDir = tmpdir();
    const cwd = tmpdir();
    const collector = contextCollectorPath(stateDir);
    const inputs: Array<Parameters<ClaudeLaunchTelemetry>[0]> = [];
    const launchTelemetry: ClaudeLaunchTelemetry = async (input) => {
      inputs.push(input);
      return withClaudeLaunchTelemetry(input.args, { openrigHome: stateDir, session: input.session, cwd: input.cwd, configDir: tmpdir(),
        collector, relay: nodePath.join(stateDir, "relay.cjs"), events: [], throttleSeconds: null }, input.warnings);
    };
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fsOps(), stateDir, sleep: async () => {}, launchTelemetry,
      claudeManagedLaunch: { prepare } as unknown as ClaudeManagedLaunch });
    const legacy = managedClaudeNodeCommand("node", nodePath.join(cwd, ".openrig", "context-collector.cjs"), "/s/ctx", "/s/usage");
    const settings = JSON.stringify({ permissions: { allow: ["Read"] }, statusLine: { type: "command", command: legacy } });
    expect(await adapter.buildRestartCommand(binding({ permissionMode: "auto", cwd }),
      { resumeToken: TOKEN, executable: CLAUDE, args: ["--settings", settings], configDir: null })).toMatchObject({ ok: true });
    expect(inputs).toEqual([expect.objectContaining({ nodeId: "n1", cwd, executable: CLAUDE, keepProjectSettings: true })]);
    const composed = JSON.parse(sent[sent.indexOf("--settings") + 1]!);
    expect(composed.permissions).toEqual({ allow: ["Read"] });
    expect(composed.statusLine.command).toBe(managedClaudeNodeCommand(durableNodeExecutable(), collector,
      contextUsageDirectory(stateDir), providerUsageDirectory(stateDir)));
  });

  it("the real managed launch takes the seat's recorded folder as recorded, and refuses the OS's resolved spelling of it", async () => {
    // Why the restart passes the recorded folder once it has checked it is Claude's: /tmp is /private/tmp on macOS, and
    // a seat recorded through a symlink reads back resolved.
    const root = tmpdir();
    const real = nodePath.join(root, "real");
    fs.mkdirSync(real);
    const link = nodePath.join(root, "link");
    fs.symlinkSync(real, link);
    const db = createFullTestDb();
    try {
      const rigRepo = new RigRepository(db);
      const registry = new SessionRegistry(db);
      const node = rigRepo.addNode(rigRepo.createRig("r").id, "dev.claude", { runtime: "claude-code", cwd: link });
      const session = registry.registerSession(node.id, "dev-claude@r");
      registry.updateStatus(session.id, "running");
      registry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: "dev-claude@r", tmuxPane: "%1" });
      const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fsOps(), stateDir: tmpdir(), sleep: async () => {},
        claudeManagedLaunch: new RealClaudeManagedLaunch(db, { PATH: "/nonexistent" }, {}) });
      const build = (cwd: string) => adapter.buildRestartCommand(binding({ nodeId: node.id, permissionMode: "auto", cwd }),
        { resumeToken: TOKEN, executable: CLAUDE, args: [], configDir: null });
      const resolved = await build(fs.realpathSync(real));
      expect(resolved).toMatchObject({ ok: false, error: expect.stringContaining("disagrees with the current binding") });
      const recorded = await build(link);
      // Past the folder check: whatever stops it later (no Claude installed here) isn't the folder.
      expect(recorded.ok ? "" : recorded.error).not.toContain("disagrees with the current binding");
    } finally { db.close(); }
  });

  it("without the managed launch in this daemon, nothing is built", async () => {
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: fsOps(), stateDir: tmpdir(), sleep: async () => {} });
    expect(await adapter.buildRestartCommand(binding({ permissionMode: "auto" }), { resumeToken: TOKEN, executable: CLAUDE, args: [], configDir: null }))
      .toMatchObject({ ok: false, error: expect.stringContaining("managed Claude launch is unavailable") });
  });
});

describe("verifyRestartInPane never answers a native prompt", () => {
  const plain = fs.readFileSync(new URL("./fixtures/claude-trust-git-root/plain-trust-2.1.322.txt", import.meta.url), "utf8")
    .split("\n").filter((row) => !row.startsWith("# ")).join("\n");
  const focusedYes = plain.replace("❯ No, exit", "  No, exit").replace("  Yes, I trust this folder", "❯ Yes, I trust this folder");

  it("leaves the trust prompt for the person, even in a daemon that auto-drives it on ordinary launches", async () => {
    const tmux = mockTmux();
    (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue(focusedYes);
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: fsOps(), stateDir: tmpdir(), sleep: async () => {}, autoDriveProviderPrompts: true });
    const result = await adapter.verifyRestartInPane(binding(), { resumeToken: TOKEN, executable: CLAUDE });
    expect(result.ok).toBe(false);
    expect(tmux.sendKeys).not.toHaveBeenCalled();
    expect(tmux.sendText).not.toHaveBeenCalled();
  });
});
