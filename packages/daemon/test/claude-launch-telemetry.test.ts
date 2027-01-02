import fs from "node:fs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { shellWords } from "../src/adapters/shell-quote.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { durableNodeExecutable } from "../src/domain/durable-node-executable.js";
import { prepareCodexSeatFolder } from "../src/domain/codex-team-workspace.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { withClaudeLaunchTelemetry } from "../src/adapters/claude-launch-telemetry.js";
import { ownClaudeSettings, transportClaudeSettings, sentClaudeDenyInsteadOfPrompting, lastClaudeSettingsEntry } from "../src/adapters/claude-settings-transport.js";
import { sentClaudeAutoMode } from "../src/domain/claude-continuation-launch.js";
import { operationalLaunchArgs, withHookBridge } from "../src/adapters/kernel-authority.js";
import { composeClaudeRestartArguments } from "../src/domain/claude-restart-compose.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { claudeActivityRelayPath, managedClaudeNodeCommand } from "../src/domain/claude-activity-hooks.js";
import { removeOwnedClaudeSettings } from "../src/domain/claude-owned-settings.js";
import { throttledCollectorCommand } from "../src/domain/claude-statusline-throttle.js";
import { contextCollectorPath, contextUsageDirectory, providerUsageDirectory } from "../src/domain/telemetry-state-paths.js";
import { readClaudeDenyInsteadOfPromptingForLaunch } from "../src/domain/claude-permission-rules.js";

const CUSTOM_STATUS_LINE_NOTICE = "OpenRig kept your configured Claude status line and did not add its context collector. If your status line does not already collect OpenRig samples, see the wrapper: https://github.com/mvschwarz/openrig/blob/main/docs/reference/claude-status-line.md#feed-both-commands-the-same-input";

const fixtureRoots: string[] = [];
afterEach(() => { for (const root of fixtureRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-telemetry-"));
  fixtureRoots.push(root);
  const cwd = path.join(root, "project"), configDir = path.join(root, "user"), openrigHome = path.join(root, "state");
  fs.mkdirSync(path.join(cwd, ".claude"), { recursive: true });
  fs.mkdirSync(configDir);
  const onStatusLineDecision = vi.fn();
  const material = { cwd, configDir, openrigHome, onStatusLineDecision, session: "test@rig", collector: contextCollectorPath(openrigHome),
    relay: claudeActivityRelayPath(openrigHome), events: [{ event: "SessionStart", timeout: 5 }], throttleSeconds: null };
  const warnings: string[] = [];
  const local = path.join(cwd, ".claude", "settings.local.json");
  const compose = (args: string[] = []) => withClaudeLaunchTelemetry(args, material, warnings);
  const read = (args: string[]) => {
    const raw = args[args.indexOf("--settings") + 1]!;
    return JSON.parse(raw.trimStart().startsWith("{") ? raw : fs.readFileSync(raw, "utf8"));
  };
  return { ...material, local, material, warnings, compose, read };
}

describe("Claude seat launch telemetry", () => {
  it.each(["--bare", "--safe-mode"])("A16.2 leaves out a list that does not fit on a %s launch, which takes no telemetry", flag => {
    const f = fixture(), name = "x".repeat(2_097_152);
    const args = [flag, "--settings", JSON.stringify({ deniedMcpServers: [{ serverName: name }] })];
    expect(withClaudeLaunchTelemetry(args, { ...f.material, denied: { saved: [name] } }, f.warnings)).toEqual([flag, "--settings", "{}"]);
    expect(f.warnings).toEqual([expect.stringContaining("was not applied")]);
    const small = [flag, "--settings", JSON.stringify({ deniedMcpServers: [{ serverName: "github" }] })];
    expect(withClaudeLaunchTelemetry(small, { ...f.material, denied: { saved: ["github"] } }, f.warnings)).toEqual(small);
  });

  it("A16.4 keeps the hooks and the status line, and leaves out the list they push over 2 MiB", () => {
    const f = fixture(), onNotApplied = vi.fn();
    const name = "x".repeat(2_097_152 - Buffer.byteLength(JSON.stringify({ deniedMcpServers: [{ serverName: "" }] })));
    const args = ["--settings", JSON.stringify({ deniedMcpServers: [{ serverName: name }] })];
    const sent = f.read(withClaudeLaunchTelemetry(args, { ...f.material, denied: { saved: [name], onNotApplied } }, f.warnings));
    expect(sent).not.toHaveProperty("deniedMcpServers");
    expect(sent.hooks.SessionStart).toHaveLength(1);
    expect(sent.statusLine.command).toContain("context");
    expect(f.warnings).toEqual([expect.stringContaining("was not applied")]);
    expect(onNotApplied).toHaveBeenCalledOnce();
  });

  it("adds telemetry to one launch combining permissions, the hook bridge and managed compaction", () => {
    const f = fixture();
    const args = operationalLaunchArgs("claude-code", { teamPermissionDefault: true, managedCompaction: true, hookBridge: true });
    const prior = f.read(args);
    const composed = f.compose(args);
    expect(composed.filter(arg => arg === "--settings")).toHaveLength(1);
    expect(f.read(composed)).toMatchObject({ ...prior, statusLine: { type: "command", command: expect.stringContaining(f.collector) },
      hooks: { ...prior.hooks, SessionStart: [...prior.hooks.SessionStart, { hooks: [{ type: "command", command: expect.stringContaining(f.relay) }] }] } });
    expect(fs.existsSync(f.local)).toBe(false);
    expect(f.warnings).toEqual([]);
    expect(f.material.onStatusLineDecision).toHaveBeenLastCalledWith({ decision: "collector_added", collectorAdded: true });
  });

  it.each(["user", "project", "local", "flag"] as const)("keeps a %s status line while preparing selected activity hooks", layer => {
    const f = fixture();
    const renderer = { statusLine: { type: "command", command: "printf '%s' user-renderer" } };
    const filename = layer === "flag" ? undefined : { user: path.join(f.configDir, "settings.json"), project: path.join(f.cwd, ".claude", "settings.json"),
      local: f.local }[layer];
    if (filename) fs.writeFileSync(filename, JSON.stringify(renderer));
    const result = f.read(f.compose(layer === "flag" ? ["--settings", JSON.stringify(renderer)] : []));
    expect(result.statusLine).toEqual(layer === "flag" ? renderer.statusLine : undefined);
    expect(result.hooks).toHaveProperty("SessionStart");
    expect(f.warnings).toEqual([CUSTOM_STATUS_LINE_NOTICE]);
    expect(f.material.onStatusLineDecision).toHaveBeenLastCalledWith({
      decision: "kept_custom", ...(layer === "flag" ? { layer: "--settings" } : { layer }), collectorAdded: false,
    });
    if (filename) expect(fs.readFileSync(filename, "utf8")).toBe(JSON.stringify(renderer));
  });

  it("conditionally explains an opaque renderer wrapper without inspecting or running it", () => {
    const f = fixture();
    const wrapper = path.join(f.configDir, "wrapper.sh"), marker = path.join(f.configDir, "ran");
    const script = `printf ran > '${marker}'\n`;
    fs.writeFileSync(wrapper, script);
    const settings = JSON.stringify({ statusLine: { type: "command", command: `sh '${wrapper}'` } });
    fs.writeFileSync(path.join(f.configDir, "settings.json"), settings);
    expect(f.read(f.compose()).statusLine).toBeUndefined();
    expect(f.warnings).toEqual([CUSTOM_STATUS_LINE_NOTICE]);
    expect(fs.readFileSync(path.join(f.configDir, "settings.json"), "utf8")).toBe(settings);
    expect(fs.readFileSync(wrapper, "utf8")).toBe(script);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it.each(["user", "project", "launch"] as const)("keeps the complete %s renderer for this launch while a sibling uses the project collector", winner => {
    const f = fixture();
    const user = { type: "command", command: "echo user", padding: 1 };
    const project = { type: "command", command: "echo project", padding: 2 };
    const launch = { type: "command", command: "echo launch", padding: 3 };
    const collector = managedClaudeNodeCommand(process.execPath, f.collector,
      contextUsageDirectory(f.openrigHome), providerUsageDirectory(f.openrigHome));
    const retained = JSON.stringify({ statusLine: { type: "command", command: collector } });
    fs.writeFileSync(path.join(f.configDir, "settings.json"), JSON.stringify({ statusLine: user }));
    if (winner !== "user") fs.writeFileSync(path.join(f.cwd, ".claude", "settings.json"), JSON.stringify({ statusLine: project }));
    fs.writeFileSync(f.local, retained);
    const args = winner === "launch" ? ["--settings", JSON.stringify({ statusLine: launch })] : [];
    const settings = f.read(withClaudeLaunchTelemetry(args, { ...f.material, throttleSeconds: 17 }, f.warnings));
    expect(settings.statusLine).toEqual({ user, project, launch }[winner]);
    expect(f.material.onStatusLineDecision).toHaveBeenLastCalledWith({
      decision: "kept_custom", ...(winner === "launch" ? { layer: "--settings" } : { layer: winner }), collectorAdded: false,
    });
    expect(fs.readFileSync(f.local, "utf8")).toBe(retained);
    expect(f.warnings).toEqual([expect.stringContaining("skipped its context collector throttle")]);
  });

  it("reuses an exact legacy hook command without changing the file older sessions read", () => {
    const f = fixture();
    const command = managedClaudeNodeCommand(process.execPath, f.relay).replace(/^exec /, "");
    const oldSettings = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command }] }] }, other: "keep" });
    fs.writeFileSync(f.local, oldSettings);
    expect(f.read(f.compose()).hooks.SessionStart[0].hooks[0].command).toEqual(command);
    expect(fs.readFileSync(f.local, "utf8")).toBe(oldSettings);
  });

  it("keeps a lifted renderer private and rereads it on resume beside the original launch settings", () => {
    const f = fixture();
    const source = path.join(f.configDir, "settings.json");
    const before = { type: "command", command: "echo private-before", padding: 2 };
    const after = { type: "command", command: "echo private-after", padding: 4 };
    const collector = managedClaudeNodeCommand(process.execPath, f.collector, contextUsageDirectory(f.openrigHome), providerUsageDirectory(f.openrigHome));
    const retained = JSON.stringify({ statusLine: { type: "command", command: collector } });
    fs.writeFileSync(f.local, retained);
    fs.writeFileSync(source, JSON.stringify({ statusLine: before }));
    const explicit = { permissions: { deny: ["Read(/fixture)"] }, hooks: { Stop: [{ hooks: [{ type: "command", command: "echo stopping" }] }] } };
    const first = transportClaudeSettings(f.compose(["--settings", JSON.stringify(explicit)]), f.material, f.warnings);
    expect(first.join(" ")).not.toContain("private-before");
    const staged = first[first.indexOf("--settings") + 1]!;
    expect(fs.statSync(staged).mode & 0o777).toBe(0o600);
    expect(f.read(first)).toMatchObject({ ...explicit, statusLine: before });
    expect(f.warnings).toEqual([CUSTOM_STATUS_LINE_NOTICE]);
    expect(JSON.parse(ownClaudeSettings(staged, f.material)!)).toEqual(explicit);

    fs.writeFileSync(source, JSON.stringify({ statusLine: after }));
    const resumed = transportClaudeSettings(f.compose(["--resume", "native-id", ...first]), f.material, f.warnings, first);
    expect(resumed.join(" ")).not.toContain("private-after");
    expect(f.read(resumed)).toMatchObject({ ...explicit, statusLine: after });
    expect(fs.readFileSync(source, "utf8")).toBe(JSON.stringify({ statusLine: after }));
    expect(fs.readFileSync(f.local, "utf8")).toBe(retained);
    expect(f.warnings).toEqual([CUSTOM_STATUS_LINE_NOTICE, CUSTOM_STATUS_LINE_NOTICE]);
  });

  it("keeps one runnable fallback after local cleanup and leaves core-provided events to the plugin", () => {
    const f = fixture();
    const prior = { type: "command", command: managedClaudeNodeCommand(path.join(f.cwd, "old", "bin", "node"), f.relay) };
    const user = { type: "command", command: "printf observed" };
    const settings = { hooks: { SessionStart: [{ hooks: [prior, user] }], Stop: [{ hooks: [prior] }] } };
    fs.writeFileSync(f.local, JSON.stringify(settings));
    const prepareLocalCleanup = () => ({ file: f.local, apply: () => {
      const local = JSON.parse(fs.readFileSync(f.local, "utf8"));
      removeOwnedClaudeSettings(local);
      fs.writeFileSync(f.local, JSON.stringify(local));
    } });
    const args = ["--settings", JSON.stringify({ hooks: { SessionStart: [{ hooks: [prior] }], Stop: [{ hooks: [prior] }] } })];
    const launch = f.read(withClaudeLaunchTelemetry(args, { ...f.material, events: [{ event: "Stop" }], prepareLocalCleanup }, f.warnings));
    expect(JSON.parse(fs.readFileSync(f.local, "utf8"))).toEqual({ hooks: { SessionStart: [{ hooks: [user] }] } });
    expect(launch.hooks).toEqual({ Stop: [{ hooks: [{ type: "command", command: managedClaudeNodeCommand(durableNodeExecutable(), f.relay) }] }] });
  });

  it.skipIf(process.platform === "win32").each(["cleaned", "linked", "shared", "user"] as const)("keeps the right relay for a %s settings layer", layer => {
    const f = fixture();
    const prefix = fs.realpathSync(path.join(f.cwd, ".."));
    const rack = path.join(prefix, "Cellar", "node@22");
    const opt = path.join(prefix, "opt", "node@22");
    const makeKeg = (version: string, output: string) => {
      const node = path.join(rack, version, "bin", "node");
      fs.mkdirSync(path.dirname(node), { recursive: true });
      fs.writeFileSync(node, `#!/bin/sh\nprintf '%s\\n' '${output}'\n`, { mode: 0o755 });
      return node;
    };
    const oldNode = makeKeg("22.14.0", "old");
    makeKeg("22.14.0_1", "upgraded");
    fs.mkdirSync(path.dirname(opt));
    fs.symlinkSync("../Cellar/node@22/22.14.0", opt);
    const oldCommand = managedClaudeNodeCommand(oldNode, f.relay);
    const original = { hooks: { SessionStart: [{ hooks: [{ type: "command", command: oldCommand }] }] }, env: { KEEP: "yes" } };
    fs.writeFileSync(f.local, JSON.stringify(original));
    const userCommand = oldCommand.replace(/^exec /, "");
    if (layer === "linked") fs.symlinkSync(f.local, path.join(f.cwd, ".claude", "settings.json"));
    if (layer === "user") fs.writeFileSync(path.join(f.configDir, "settings.json"), JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: "command", command: userCommand }] }] },
    }));
    const adapter = new ClaudeCodeAdapter({ tmux: {} as TmuxAdapter, isSharedLegacyCollector: () => layer === "shared",
      fsOps: { exists: fs.existsSync, readFile: file => fs.readFileSync(file, "utf8"), writeFile: fs.writeFileSync,
        mkdirp: dir => { fs.mkdirSync(dir, { recursive: true }); }, copyFile: fs.copyFileSync },
    });
    const daemonNode = process.execPath;
    process.execPath = oldNode;
    try {
      const launch = f.read(withClaudeLaunchTelemetry([], { ...f.material,
        prepareLocalCleanup: () => adapter.prepareLegacyLaunchSettingsCleanup(f.cwd, "seat", f.warnings),
      }, f.warnings));
      expect(JSON.parse(fs.readFileSync(f.local, "utf8"))).toEqual(layer === "shared" ? original : { env: original.env });
      expect(f.warnings).toEqual([]);
      const command = launch.hooks.SessionStart[0].hooks[0].command;
      if (layer === "shared" || layer === "user") {
        expect(command).toBe(layer === "shared" ? oldCommand : userCommand);
        return;
      }
      expect(command).toBe(managedClaudeNodeCommand(path.join(opt, "bin", "node"), f.relay));
      fs.unlinkSync(opt);
      fs.symlinkSync("../Cellar/node@22/22.14.0_1", opt);
      fs.rmSync(path.join(rack, "22.14.0"), { recursive: true });
      expect(durableNodeExecutable()).toBe(path.join(opt, "bin", "node"));
      const result = spawnSync("/bin/sh", ["-c", command], { env: { PATH: "" }, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe("upgraded");
    } finally { process.execPath = daemonNode; }
  });

  it("retains captured and local activity hooks when a selected fallback cannot be staged", () => {
    const f = fixture();
    const hook = { type: "command", command: managedClaudeNodeCommand(process.execPath, f.relay) };
    const previous = JSON.stringify({ hooks: { Stop: [{ hooks: [hook] }] } });
    fs.writeFileSync(f.local, previous);
    const prepareLocalCleanup = vi.fn();
    const launch = f.read(withClaudeLaunchTelemetry(["--settings", previous],
      { ...f.material, events: undefined, prepareLocalCleanup }, f.warnings));
    expect(launch.hooks).toEqual(JSON.parse(previous).hooks);
    expect(fs.readFileSync(f.local, "utf8")).toBe(previous);
    expect(prepareLocalCleanup).not.toHaveBeenCalled();
  });

  it("keeps the local relay when the composed file-backed settings cannot be published", () => {
    const f = fixture();
    const old = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: managedClaudeNodeCommand("node", f.relay) }] }] } });
    fs.writeFileSync(f.local, old);
    const source = path.join(f.cwd, "operator.json"), blockedHome = path.join(f.cwd, "unavailable-state");
    fs.writeFileSync(source, "{}");
    fs.writeFileSync(blockedHome, "not a directory");
    const args = ["--settings", source];
    const apply = vi.fn();
    const prepareLocalCleanup = () => ({ file: f.local, apply });
    const result = withClaudeLaunchTelemetry(args, { ...f.material, openrigHome: blockedHome, prepareLocalCleanup }, f.warnings);
    expect(result).toEqual(args);
    expect(f.warnings).toContainEqual(expect.stringContaining("could not be staged privately"));
    expect(fs.readFileSync(f.local, "utf8")).toBe(old);
    expect(apply).not.toHaveBeenCalled();
  });

  it.each(["file", "inline"])("does not report a preserved renderer when its %s launch override could not be staged", origin => {
    const f = fixture();
    fs.writeFileSync(path.join(f.configDir, "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "echo user" } }));
    const collector = managedClaudeNodeCommand(process.execPath, f.collector, contextUsageDirectory(f.openrigHome), providerUsageDirectory(f.openrigHome));
    fs.writeFileSync(f.local, JSON.stringify({ statusLine: { type: "command", command: collector } }));
    const source = path.join(f.cwd, "chosen.json");
    fs.writeFileSync(source, "{}");
    fs.writeFileSync(f.openrigHome, "unavailable state directory");
    const args = ["--settings", origin === "file" ? source : '{"permissions":{"deny":["Read(/fixture)"]}}'];
    expect(withClaudeLaunchTelemetry(args, { ...f.material, throttleSeconds: 17 }, f.warnings)).toEqual(args);
    expect(f.warnings).toEqual([expect.stringContaining("could not be staged privately")]);
    expect(f.material.onStatusLineDecision).toHaveBeenLastCalledWith({ decision: "unknown", reason: "private_staging_failed", collectorAdded: false });
  });

  it("keeps a malformed project settings file and does not override an unreadable status-line choice", () => {
    const f = fixture();
    fs.writeFileSync(f.local, "{unparseable");
    expect(f.read(f.compose()).statusLine).toBeUndefined();
    expect(f.warnings.join(" ")).toContain("left the status line to Claude");
    expect(fs.readFileSync(f.local, "utf8")).toBe("{unparseable");
    expect(f.material.onStatusLineDecision).toHaveBeenLastCalledWith({ decision: "unknown", reason: "settings_unreadable", collectorAdded: false });
  });

  it.each(["--bare", "--safe-mode"] as const)("reports that the status line could not be told under %s", flag => {
    const f = fixture();
    expect(f.compose([flag])).toEqual([flag]);
    expect(f.material.onStatusLineDecision).toHaveBeenLastCalledWith({ decision: "unknown", reason: "settings_disabled", collectorAdded: false });
  });

  it("keeps a custom line from the launch's own --settings when the settings layers are unreadable", () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.cwd, ".claude", "settings.json"), "{unparseable");
    const renderer = JSON.stringify({ statusLine: { type: "command", command: "echo launch" } });
    expect(f.read(f.compose(["--settings", renderer])).statusLine).toEqual({ type: "command", command: "echo launch" });
    expect(f.material.onStatusLineDecision).toHaveBeenLastCalledWith({ decision: "kept_custom", layer: "--settings", collectorAdded: false });
  });

  it.skipIf(process.platform === "win32")("leaves the status line alone when an enabled settings path is a FIFO", async () => {
    const f = fixture();
    const file = path.join(f.configDir, "settings.json");
    execFileSync("mkfifo", [file]);
    // A writer releases the old blocking reader so the regression fails without hanging the runner.
    const writer = spawn(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], '{}')", file], { stdio: "ignore" });
    const exited = once(writer, "close");
    try {
      const settings = f.read(f.compose());
      expect(settings.statusLine).toBeUndefined();
      expect(settings.hooks).toHaveProperty("SessionStart");
      expect(f.warnings).toEqual([expect.stringContaining("left the status line to Claude")]);
    } finally {
      writer.kill();
      await exited;
    }
  });

  it.skipIf(process.platform === "win32")("preserves a renderer reached through a regular settings symlink", () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.configDir, "renderer.json"), '{"statusLine":{"type":"command","command":"echo custom"}}');
    fs.symlinkSync("renderer.json", path.join(f.configDir, "settings.json"));
    expect(f.read(f.compose()).statusLine).toBeUndefined();
    expect(f.warnings).toEqual([CUSTOM_STATUS_LINE_NOTICE]);
  });

  it.each([true, false])("handles an unreadable worktree root when local settings enabled is %s", localEnabled => {
    const f = fixture();
    const dotGit = path.join(f.cwd, ".git");
    fs.writeFileSync(dotGit, "gitdir: /main/.git/worktrees/project\n");
    const read = vi.spyOn(fs, "readFileSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("unreadable fixture"), { code: "EACCES" });
    });
    try {
      const settings = f.read(f.compose(localEnabled ? [] : ["--setting-sources=user,project"]));
      expect(settings.hooks).toHaveProperty("SessionStart");
      if (localEnabled) {
        expect(read).toHaveBeenCalledWith(dotGit, "utf8");
        expect(settings.statusLine).toBeUndefined();
        expect(f.warnings).toEqual([expect.stringContaining("project root")]);
      } else {
        expect(read).not.toHaveBeenCalledWith(dotGit, "utf8");
        expect(settings.statusLine.command).toContain(f.collector);
        expect(f.warnings).toEqual([]);
      }
    } finally {
      read.mockRestore();
    }
  });

  it("does not skip the collector for a user settings source that the launch excluded", () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.configDir, "settings.json"), '{"statusLine":{"type":"command","command":"echo custom"}}');
    expect(f.read(f.compose(["--setting-sources=project,local"])).statusLine.command).toContain(f.collector);
    expect(f.warnings).toEqual([]);
  });

  it("replaces an earlier launch's own collector when the throttle selection changes", () => {
    const f = fixture();
    const prior = withClaudeLaunchTelemetry([], { ...f.material, throttleSeconds: 17 }, []);
    expect(f.read(prior).statusLine.command).toContain(" -lt 17 ");
    expect(f.read(f.compose(prior)).statusLine.command).toMatch(/^exec /);
  });

  describe("resuming a captured status line after an installation moved", () => {
    const oldNode = "/previous node's bin/node", oldHome = "/previous state";
    const contextDir = contextUsageDirectory(oldHome), providerDir = providerUsageDirectory(oldHome);
    const asset = "/old install/daemon/assets/claude-statusline-context.cjs";
    const plain = managedClaudeNodeCommand(oldNode, asset, contextDir, providerDir);
    const throttle = throttledCollectorCommand({ collectorCommand: plain, contextDir, sessionName: "test@rig", seconds: 17 });

    it.each([
      { name: "plain collector", command: plain, rebase: true },
      { name: "throttled collector", command: throttle, rebase: true },
      { name: "user pipeline", command: `printf '%s' example | ${plain}`, rebase: false },
      { name: "edited wrapper", command: throttle.replace("p=$(cat)", "p=example"), rebase: false },
      { name: "different asset", command: managedClaudeNodeCommand(oldNode, "/personal/assets/claude-statusline-context.cjs",
        contextDir, providerDir), rebase: false },
      { name: "other outputs", command: managedClaudeNodeCommand(oldNode, asset, contextDir, "/personal/output"), rebase: false },
    ])("$name", ({ command, rebase }) => {
      const f = fixture();
      const statusLine = { type: "command", padding: 4, command };
      const captured = JSON.stringify({ statusLine, env: { EXAMPLE: "kept" } });
      const resumed = f.read(f.compose(["--resume", "previous-id", "--settings", captured]));
      const expected = rebase
        ? managedClaudeNodeCommand(durableNodeExecutable(), contextCollectorPath(f.openrigHome),
          contextUsageDirectory(f.openrigHome), providerUsageDirectory(f.openrigHome))
        : command;
      expect(resumed).toMatchObject({ statusLine: { ...statusLine, command: expected }, env: { EXAMPLE: "kept" } });
      expect(f.warnings).toEqual(rebase ? [] : [CUSTOM_STATUS_LINE_NOTICE]);
    });
  });

  it.each(["generated", "custom"])("keeps hooks and user fields when staging fails with a %s status line", kind => {
    const f = fixture();
    const command = kind === "custom" ? "printf example" : managedClaudeNodeCommand("/previous/bin/node",
      "/old/daemon/assets/claude-statusline-context.cjs", "/old/state/context-usage", "/old/state/provider-usage");
    const statusLine = { type: "command", padding: 3, command };
    const args = ["--settings", JSON.stringify({ statusLine, env: { EXAMPLE: "kept" } })];
    const result = f.read(withClaudeLaunchTelemetry(args, { ...f.material, collector: undefined }, f.warnings));
    expect(result.statusLine).toEqual(kind === "custom" ? statusLine : { padding: 3 });
    expect(result.env).toEqual({ EXAMPLE: "kept" });
    expect(result.hooks).toHaveProperty("SessionStart");
  });

  it("uses the person's edited settings when a native resume replays a staged launch", async () => {
    const f = fixture();
    const source = path.join(f.cwd, "operator.json");
    fs.writeFileSync(source, '{"custom":"before"}');
    const captured = f.compose(["--settings", "operator.json"]);
    const edited = '{"env":{"EXAMPLE":"private revision"},"statusLine":{"type":"command","command":"echo custom"}}';
    fs.writeFileSync(source, edited);
    const sendText = vi.fn(async (_session: string, _command: string) => ({ ok: false as const, message: "fixture stops before native dispatch" }));
    const adapter = new ClaudeResumeAdapter({ sendText } as unknown as TmuxAdapter, {
      openrigHome: f.openrigHome, launchTelemetry: async ({ args }) => f.compose(args),
    });
    await adapter.resume(f.session, "claude_id", "same", f.cwd, undefined, undefined, undefined, "node", undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, "/bin/claude", undefined, undefined,
      { args: captured, warnings: [] });
    const command = sendText.mock.calls[0]?.[1] ?? "";
    const file = /'(\/[^']*private-[a-f0-9]{64}\.json)'/.exec(command)?.[1];
    expect(file).toBeDefined();
    expect(JSON.parse(fs.readFileSync(file!, "utf8"))).toMatchObject({ ...JSON.parse(edited), hooks: { SessionStart: expect.any(Array) } });
    expect(command).toContain("'--resume' 'same'");
    expect(command).not.toContain("private revision");
    expect(fs.readFileSync(source, "utf8")).toBe(edited);
  });

  it.each(["fresh", "fork", "restore"] as const)("carries the kept-line decision and sent prompt choice through the %s launch result", async kind => {
    const f = fixture();
    fs.writeFileSync(path.join(f.configDir, "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "echo custom" } }));
    const tmux = { sendText: async () => ({ ok: true as const }), sendKeys: async () => ({ ok: true as const }),
      getPaneCommand: async () => "claude", getPanePid: async () => null,
      capturePaneContent: async () => `Claude Code v2.1.310\n${"─".repeat(60)}\n❯ \n${"─".repeat(60)}\n  ⏵⏵ accept edits on (shift+tab to cycle)` } as unknown as TmuxAdapter;
    const launchTelemetry: import("../src/adapters/claude-launch-telemetry.js").ClaudeLaunchTelemetry = async input =>
      withClaudeLaunchTelemetry(input.args, { ...f.material, denyInsteadOfPrompting: true, onStatusLineDecision: input.onStatusLineDecision }, input.warnings);
    const result = kind === "restore"
      ? await new ClaudeResumeAdapter(tmux, { openrigHome: f.openrigHome, launchTelemetry, maxWaitMs: 1, sleep: async () => {} })
        .resume(f.session, "claude_id", "previous", f.cwd, undefined, undefined, undefined, "node")
      : await new ClaudeCodeAdapter({ tmux, stateDir: f.openrigHome, launchTelemetry,
        fsOps: { readFile: file => fs.readFileSync(file, "utf8"), writeFile: fs.writeFileSync, copyFile: fs.copyFileSync,
          exists: fs.existsSync, mkdirp: dir => { fs.mkdirSync(dir, { recursive: true }); } } })
        .launchHarness({ id: "bind", nodeId: "node", cwd: f.cwd, tmuxSession: f.session }, { name: f.session,
          ...(kind === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent" } } : {}) });
    expect(result).toMatchObject({ ok: true, appliedLaunch: { claudeDenyInsteadOfPrompting: true, statusLineDecision: {
      decision: "kept_custom", layer: "user", collectorAdded: false,
    } }, warnings: [CUSTOM_STATUS_LINE_NOTICE] });
  });

  it.each(["fresh", "fork", "restore"] as const)("returns an unreadable saved prompt choice as a warning on the %s launch result", async kind => {
    const f = fixture(), db = new Database(":memory:");
    try {
      db.exec("CREATE TABLE nodes(id TEXT, claude_deny_instead_of_prompting INTEGER); INSERT INTO nodes VALUES ('node', 2)");
      const tmux = { sendText: vi.fn(async () => ({ ok: true as const })), sendKeys: async () => ({ ok: true as const }),
        getPaneCommand: async () => "claude", getPanePid: async () => null,
        capturePaneContent: async () => `Claude Code v2.1.310\n${"─".repeat(60)}\n❯ \n${"─".repeat(60)}\n  ⏵⏵ accept edits on (shift+tab to cycle)` } as unknown as TmuxAdapter;
      const launchTelemetry: import("../src/adapters/claude-launch-telemetry.js").ClaudeLaunchTelemetry = async input =>
        withClaudeLaunchTelemetry(input.args, { ...f.material,
          denyInsteadOfPrompting: readClaudeDenyInsteadOfPromptingForLaunch(db, input.nodeId, input.warnings) }, input.warnings);
      const result = kind === "restore"
        ? await new ClaudeResumeAdapter(tmux, { openrigHome: f.openrigHome, launchTelemetry, maxWaitMs: 1, sleep: async () => {} })
          .resume(f.session, "claude_id", "previous", f.cwd, undefined, undefined, undefined, "node")
        : await new ClaudeCodeAdapter({ tmux, stateDir: f.openrigHome, launchTelemetry,
          fsOps: { readFile: file => fs.readFileSync(file, "utf8"), writeFile: fs.writeFileSync, copyFile: fs.copyFileSync,
            exists: fs.existsSync, mkdirp: dir => { fs.mkdirSync(dir, { recursive: true }); } } })
          .launchHarness({ id: "bind", nodeId: "node", cwd: f.cwd, tmuxSession: f.session }, { name: f.session,
            ...(kind === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent" } } : {}) });
      expect(result).toMatchObject({ ok: true, appliedLaunch: { claudeDenyInsteadOfPrompting: null },
        warnings: [expect.stringMatching(/denyInsteadOfPrompting.*inherit/)] });
      expect(tmux.sendText).toHaveBeenCalled();
      expect((db.prepare("SELECT claude_deny_instead_of_prompting v FROM nodes").get() as { v: number }).v).toBe(2);
    } finally { db.close(); }
  });

  it.each(["fresh", "fork"] as const)("sends managed telemetry through the %s launch entry point without project settings writes", async kind => {
    const f = fixture();
    const original = '{"user":"kept"}';
    fs.writeFileSync(f.local, original);
    const sendText = vi.fn(async (_session: string, _command: string) => ({ ok: true as const }));
    const adapter = new ClaudeCodeAdapter({ tmux: { sendText, sendKeys: async () => ({ ok: true as const }) } as unknown as TmuxAdapter,
      fsOps: { readFile: file => fs.readFileSync(file, "utf8"), writeFile: fs.writeFileSync, copyFile: fs.copyFileSync,
        exists: fs.existsSync, mkdirp: dir => { fs.mkdirSync(dir, { recursive: true }); } },
      stateDir: f.openrigHome, collectorAssetPath: f.collector,
      launchTelemetry: async ({ args }) => f.compose(args) });
    const binding = { id: "bind", nodeId: "node", cwd: f.cwd, tmuxSession: f.session };
    await adapter.deliverStartup([], binding);
    expect(await adapter.launchHarness(binding, { name: f.session,
      ...(kind === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent" } } : {}) })).toMatchObject({ ok: true });
    expect(sendText.mock.calls[0]?.[1]).toContain(f.collector);
    expect(sendText.mock.calls[0]?.[1]).toContain(f.relay);
    expect(fs.readFileSync(f.local, "utf8")).toBe(original);
    expect(fs.existsSync(path.join(f.cwd, ".openrig", "context-collector.cjs"))).toBe(false);
  });
});


describe("per-seat prompt handling in the shared settings composer", () => {
  it("replaces an owned overlay on restart and removes it on inherit without changing the authored settings", () => {
    const f = fixture();
    const source = path.join(f.cwd, "authored.json");
    const original = JSON.stringify({ permissions: { ask: ["Bash(example)"], deny: ["Write"] }, custom: "keep" });
    fs.writeFileSync(source, original);
    const compose = (args: string[], choice?: boolean) => withClaudeLaunchTelemetry(args, { ...f.material, denyInsteadOfPrompting: choice }, f.warnings);
    const first = compose(["--settings", source], true);
    expect(sentClaudeDenyInsteadOfPrompting(first, f.material)).toBe(true);
    expect(f.read(first).permissions).toEqual({ ask: ["Bash(example)"], deny: ["Write"], denyInsteadOfPrompting: true });
    expect(first.join(" ")).not.toContain("denyInsteadOfPrompting");
    const next = compose(first, false);
    expect(sentClaudeDenyInsteadOfPrompting(next, f.material)).toBe(false);
    const inherited = compose(next);
    expect(sentClaudeDenyInsteadOfPrompting(inherited, f.material)).toBeNull();
    expect(f.read(inherited).permissions).toEqual({ ask: ["Bash(example)"], deny: ["Write"] });
    expect(fs.readFileSync(source, "utf8")).toBe(original);
    expect(f.warnings).toEqual([]);
  });

  it.each([undefined, false])("keeps the inline source of a large plain stage when true is later cleared to %s", choice => {
    const f = fixture(), block = { environment: ["keep"] };
    const original = JSON.stringify({ autoMode: block, padding: "x".repeat(70 * 1024) });
    const staged = transportClaudeSettings(["--settings", original], f.material, f.warnings);
    expect(path.basename(staged[1]!)).toMatch(/^[a-f0-9]{64}\.json$/);
    expect(ownClaudeSettings(staged[1]!, f.material)).toBe(original);
    const enabled = withClaudeLaunchTelemetry(staged, { ...f.material, denyInsteadOfPrompting: true }, f.warnings);
    expect(sentClaudeDenyInsteadOfPrompting(enabled, f.material)).toBe(true);
    expect(ownClaudeSettings(enabled[1]!, f.material)).toBe(original);
    expect(sentClaudeAutoMode(enabled, f.material)).toEqual(block);
    const cleared = withClaudeLaunchTelemetry(enabled, { ...f.material, denyInsteadOfPrompting: choice }, f.warnings);
    expect(sentClaudeDenyInsteadOfPrompting(cleared, f.material)).toBe(choice === undefined ? null : false);
    expect(ownClaudeSettings(cleared[1]!, f.material)).toBe(original);
    expect(sentClaudeAutoMode(cleared, f.material)).toEqual(block);
    expect(f.warnings).toEqual([]);
  });

  it.each([false, undefined])("preserves an authored --settings true beside saved %s", choice => {
    const f = fixture();
    const args = withClaudeLaunchTelemetry(["--settings", JSON.stringify({ permissions: { denyInsteadOfPrompting: true }, custom: "keep" })],
      { ...f.material, denyInsteadOfPrompting: choice }, f.warnings);
    expect(sentClaudeDenyInsteadOfPrompting(args, f.material)).toBe(true);
    expect(f.read(args).custom).toBe("keep");
  });

  it("leaves native user/managed precedence to Claude and records only the sent value", () => {
    const f = fixture(), user = path.join(f.configDir, "settings.json");
    const original = JSON.stringify({ permissions: { denyInsteadOfPrompting: true } }); fs.writeFileSync(user, original);
    const args = withClaudeLaunchTelemetry([], { ...f.material, denyInsteadOfPrompting: false }, f.warnings);
    expect(sentClaudeDenyInsteadOfPrompting(args, f.material)).toBe(false);
    expect(fs.readFileSync(user, "utf8")).toBe(original);
  });

  it.each([null, [], "invalid"])("keeps malformed authored permissions %j visible instead of repairing them while adding a choice", permissions => {
    const f = fixture();
    const args = withClaudeLaunchTelemetry(["--settings", JSON.stringify({ permissions })], { ...f.material, denyInsteadOfPrompting: true }, f.warnings);
    expect(f.read(args).permissions).toEqual(permissions);
    expect(sentClaudeDenyInsteadOfPrompting(args, f.material)).toEqual({ unknown: "settings_file" });
    expect(f.warnings.join(" ")).toContain("saved denyInsteadOfPrompting choice was not applied");
  });

  it("keeps unreadable authored settings and records unknown instead of claiming the saved choice was passed", () => {
    const f = fixture(), args = ["--settings", path.join(f.cwd, "missing.json")];
    const out = withClaudeLaunchTelemetry(args, { ...f.material, denyInsteadOfPrompting: true }, f.warnings);
    expect(out).toEqual(args);
    expect(sentClaudeDenyInsteadOfPrompting(out, f.material)).toEqual({ unknown: "settings_file" });
    expect(f.warnings.join(" ")).toContain("could not read a settings object");
  });
});

it.each(["fresh", "fork", "resume", "legacy"] as const)("keeps the own folder and telemetry together through %s composition", async kind => {
  const f = fixture(), folder = path.join(f.openrigHome, "own notes");
  fs.writeFileSync(path.join(f.configDir, "settings.json"), JSON.stringify({ permissions: { blockWritesOutsideWorkingDirectories: true } }));
  const source = path.join(f.cwd, "operator.json");
  const original = JSON.stringify({ permissions: { additionalDirectories: ["/authored"], deny: ["Write(/blocked/**)"] }, privateMarker: "file-only" });
  fs.writeFileSync(source, original);
  const sendText = vi.fn(async (_session: string, _command: string) => ({ ok: true as const }));
  const tmux = { sendText, sendKeys: async () => ({ ok: true as const }), getPaneCommand: async () => "claude", getPanePid: async () => null,
    capturePaneContent: async () => `Claude Code v2.1.357\n${"─".repeat(60)}\n❯ \n${"─".repeat(60)}\n  ⏵⏵ accept edits on (shift+tab to cycle)` } as unknown as TmuxAdapter;
  const launchTelemetry: import("../src/adapters/claude-launch-telemetry.js").ClaudeLaunchTelemetry = async input =>
    withClaudeLaunchTelemetry(input.args, { ...f.material, seatFolder: input.seatFolder, onSeatFolderAdded: input.onSeatFolderAdded }, input.warnings);
  const continuation = { args: ["--settings", "operator.json"], warnings: [] };
  let launched: any;
  if (kind === "legacy") {
    const args: Parameters<ClaudeResumeAdapter["resume"]> = [f.session, "claude_id", "same", f.cwd];
    args[7] = "node"; args[16] = "/native/claude"; args[19] = continuation;
    launched = await new ClaudeResumeAdapter(tmux, { openrigHome: f.openrigHome, launchTelemetry, prepareSeatFolder: () => folder,
      maxWaitMs: 1, sleep: async () => {} }).resume(...args);
  } else {
    const adapter = new ClaudeCodeAdapter({ tmux, stateDir: f.openrigHome, launchTelemetry, prepareSeatFolder: () => folder,
      fsOps: { readFile: file => fs.readFileSync(file, "utf8"), writeFile: fs.writeFileSync, copyFile: fs.copyFileSync,
        exists: fs.existsSync, mkdirp: dir => { fs.mkdirSync(dir, { recursive: true }); } } });
    launched = await adapter.launchHarness({ id: "bind", nodeId: "node", cwd: f.cwd, tmuxSession: f.session,
      ...(kind === "resume" ? { claudeExecutable: "/native/claude", claudeLaunch: continuation } : {}) },
    { name: f.session, ...(kind === "resume" ? { resumeToken: "same" } : {}),
      ...(kind === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent" } } : {}) });
  }
  expect(launched).toMatchObject({ ok: true, appliedLaunch: { claudeNotesFolder: folder },
    warnings: expect.arrayContaining([`OpenRig added its notes folder for file access: ${folder}.`]) });
  const args = shellWords(sendText.mock.calls[0]![1]);
  const raw = lastClaudeSettingsEntry(args)!.value;
  const settings = JSON.parse(raw.startsWith("{") ? raw : fs.readFileSync(raw, "utf8"));
  expect(settings.permissions.additionalDirectories).toEqual([...(kind === "resume" || kind === "legacy" ? ["/authored"] : []), folder]);
  expect(settings).toMatchObject({ statusLine: { command: expect.stringContaining(f.collector) }, hooks: { SessionStart: expect.any(Array) } });
  if (kind === "resume" || kind === "legacy") {
    expect(settings).toMatchObject({ privateMarker: "file-only", permissions: { deny: ["Write(/blocked/**)"] } });
    expect(sendText.mock.calls[0]![1]).not.toContain("file-only");
  }
  expect(fs.readFileSync(source, "utf8")).toBe(original);
});

it.each([
  { kind: "inline", bridge: "kept" }, { kind: "file", bridge: "kept" }, { kind: "private-inline", bridge: "kept" },
  { kind: "private-inline", bridge: "added" }, { kind: "private-inline", bridge: "cleared" },
])("in-place restart prepares the folder after real composition: $kind, bridge $bridge", async ({ kind, bridge }) => {
  const f = fixture(), folder = path.join(f.openrigHome, "recorded own notes");
  const source = path.join(f.cwd, "operator.json");
  const local = '{"env":{"PROJECT_SETTING":"untouched"}}'; fs.writeFileSync(f.local, local);
  const cleanup = vi.fn(() => ({ file: f.local, apply: () => fs.writeFileSync(f.local, "{}") }));
  const customLine = { type: "command", command: "echo custom" };
  if (kind === "private-inline") fs.writeFileSync(path.join(f.configDir, "settings.json"), JSON.stringify({ statusLine: customLine }));
  const original = JSON.stringify({ privateMarker: "restart-only fixture", permissions: {
    additionalDirectories: ["/authored"], deny: ["Write(/blocked/**)"], blockWritesOutsideWorkingDirectories: true },
    ...(kind === "private-inline" ? { statusLine: { type: "command", command: managedClaudeNodeCommand(durableNodeExecutable(), f.collector,
      contextUsageDirectory(f.openrigHome), providerUsageDirectory(f.openrigHome)) } } : {}) });
  fs.writeFileSync(source, original);
  let args = ["--settings", kind === "file" ? source : original];
  const script = path.join(f.cwd, "claude-hook-bridge.cjs"); fs.writeFileSync(script, "");
  if (bridge === "cleared") args = withHookBridge(args, true, script);
  const captured = withClaudeLaunchTelemetry(args, { ...f.material, seatFolder: folder }, []);
  expect(f.read(captured).permissions.additionalDirectories).toEqual(["/authored", folder]);
  if (kind !== "inline") expect(lastClaudeSettingsEntry(captured)!.value).toMatch(/\/private-(?:inline-)?[a-f0-9]{64}\.json$/);
  const edited = JSON.stringify({ ...JSON.parse(original), env: { EDITOR: "new authored value" },
    permissions: { ...JSON.parse(original).permissions, additionalDirectories: ["/edited"] } });
  if (kind === "file") fs.writeFileSync(source, edited);
  const composed = composeClaudeRestartArguments(captured, { hookBridge: { on: bridge === "added" } }, f.material, script);
  if (bridge !== "kept") {
    expect(composed.settings[0]?.result).toBe(bridge === "added" ? "set" : "cleared");
    expect(lastClaudeSettingsEntry(composed.args)!.value).toMatch(/^\{/);
  }
  const prepareSeatFolder = vi.fn(() => folder);
  const adapter = new ClaudeCodeAdapter({ tmux: {} as TmuxAdapter, stateDir: f.openrigHome, prepareSeatFolder,
    launchTelemetry: async input => withClaudeLaunchTelemetry(input.args, { ...f.material,
      ...input, configDir: input.configDir ?? f.configDir,
      prepareLocalCleanup: input.keepProjectSettings ? undefined : cleanup }, input.warnings) });
  const result = await adapter.buildRestartCommand({ id: "bind", nodeId: "node", cwd: f.cwd, tmuxSession: f.session }, {
    resumeToken: "same", executable: "claude", configDir: f.configDir,
    args: [...composed.args, "--permission-mode", "plan", "--model", "same-model"], liveArgs: captured,
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.error);
  const restarted = shellWords(result.command)!, settings = f.read(restarted);
  expect(settings).toMatchObject({ permissions: { additionalDirectories: [kind === "file" ? "/edited" : "/authored", folder],
    deny: ["Write(/blocked/**)"], blockWritesOutsideWorkingDirectories: true }, privateMarker: "restart-only fixture",
    hooks: { SessionStart: expect.any(Array) } });
  expect(settings.statusLine).toEqual(kind === "private-inline" ? customLine : expect.objectContaining({ command: expect.stringContaining(f.collector) }));
  expect(restarted[restarted.indexOf("--permission-mode") + 1]).toBe("plan");
  expect(restarted[restarted.indexOf("--model") + 1]).toBe("same-model");
  expect(prepareSeatFolder).toHaveBeenCalledExactlyOnceWith(f.session, true);
  expect(restarted.filter(arg => arg === "--settings" || arg.startsWith("--settings="))).toHaveLength(1);
  expect(restarted).not.toContain("--add-dir");
  if (kind !== "inline") {
    expect(result.command).not.toContain("restart-only fixture");
    expect(fs.statSync(lastClaudeSettingsEntry(restarted)!.value).mode & 0o777).toBe(0o600);
  }
  expect(fs.readFileSync(source, "utf8")).toBe(kind === "file" ? edited : original);
  expect(fs.readFileSync(f.local, "utf8")).toBe(local);
  expect(cleanup).not.toHaveBeenCalled();
  // The former stage is still available to the running Claude until stopping is actually authorized.
  if (kind !== "inline") expect(fs.existsSync(lastClaudeSettingsEntry(captured)!.value)).toBe(true);
});

it.each(["resume", "legacy", "restart"].flatMap(kind => ["moved", "linked"].map(change => ({ kind, change }))))(
  "$kind recomputes the owned grant after the topology is $change", async ({ kind, change }) => {
    const f = fixture();
    let root = path.join(f.openrigHome, "old-topology");
    const prepare = (name: string, reportUnavailable?: boolean) => prepareCodexSeatFolder(name, root, reportUnavailable);
    const oldFolder = prepare(f.session)!;
    const original = { permissions: { blockWritesOutsideWorkingDirectories: true,
      additionalDirectories: ["/authored"], deny: [`Edit(/${oldFolder}/**)`] } };
    const captured = withClaudeLaunchTelemetry(["--settings", JSON.stringify(original)], { ...f.material, seatFolder: () => prepare(f.session, true) }, []);
    const oldFile = lastClaudeSettingsEntry(captured)!.value;
    const target = path.join(f.openrigHome, "link-target"); fs.mkdirSync(target);
    if (change === "moved") root = path.join(f.openrigHome, "new-topology");
    else { fs.rmdirSync(oldFolder); fs.symlinkSync(target, oldFolder); }
    const sendText = vi.fn(async (_session: string, _command: string) => ({ ok: true as const }));
    const tmux = { sendText, sendKeys: async () => ({ ok: true as const }), getPaneCommand: async () => "claude", getPanePid: async () => null,
      capturePaneContent: async () => `Claude Code v2.1.357\n${"─".repeat(60)}\n❯ \n${"─".repeat(60)}\n  ⏵⏵ accept edits on (shift+tab to cycle)` } as unknown as TmuxAdapter;
    const launchTelemetry: import("../src/adapters/claude-launch-telemetry.js").ClaudeLaunchTelemetry = async input =>
      withClaudeLaunchTelemetry(input.args, { ...f.material, ...input, configDir: input.configDir ?? f.configDir }, input.warnings);
    const adapter = new ClaudeCodeAdapter({ tmux, stateDir: f.openrigHome, launchTelemetry, prepareSeatFolder: prepare });
    const binding = { id: "bind", nodeId: "node", cwd: f.cwd, tmuxSession: f.session };
    let result: any, command: string;
    if (kind === "restart") {
      result = await adapter.buildRestartCommand(binding, { resumeToken: "same", executable: "claude", configDir: f.configDir,
        args: captured, liveArgs: captured });
      command = result.command;
    } else if (kind === "legacy") {
      const args: Parameters<ClaudeResumeAdapter["resume"]> = [f.session, "claude_id", "same", f.cwd];
      args[7] = "node"; args[16] = "/native/claude"; args[19] = { args: captured, warnings: [], configDir: f.configDir };
      result = await new ClaudeResumeAdapter(tmux, { openrigHome: f.openrigHome, launchTelemetry, prepareSeatFolder: prepare,
        maxWaitMs: 1, sleep: async () => {} }).resume(...args);
      command = sendText.mock.calls[0]![1];
    } else {
      result = await adapter.launchHarness({ ...binding, claudeExecutable: "/native/claude", claudeLaunch: { args: captured, warnings: [], configDir: f.configDir } },
        { name: f.session, resumeToken: "same" });
      command = sendText.mock.calls[0]![1];
    }
    expect(result.ok).toBe(true);
    const value = lastClaudeSettingsEntry(shellWords(command)!)!.value;
    const settings = JSON.parse(value.startsWith("{") ? value : fs.readFileSync(value, "utf8"));
    const current = change === "moved" ? path.join(root, "rigs/rig/seats/test") : null;
    expect(settings.permissions).toEqual({ ...original.permissions,
      additionalDirectories: ["/authored", ...(current ? [current] : [])] });
    expect(settings.permissions.allow).toBeUndefined();
    expect(kind === "restart" ? result.claudeNotesFolder : result.appliedLaunch.claudeNotesFolder).toBe(kind === "restart" ? current : current ?? undefined);
    expect(result.warnings?.filter((line: string) => line.startsWith("OpenRig added its notes folder")) ?? [])
      .toEqual(current ? [`OpenRig added its notes folder for file access: ${current}.`] : []);
    expect(fs.existsSync(oldFile)).toBe(true);
    expect(fs.readdirSync(target)).toEqual([]);
  });

it.each(["fresh", "resume", "restart"])("%s leaves the resolver and notices alone without a known block", async kind => {
  const f = fixture(), prepareSeatFolder = vi.fn(() => "/must-not-be-resolved");
  const sendText = vi.fn(async () => ({ ok: true as const }));
  const tmux = { sendText, sendKeys: async () => ({ ok: true as const }), getPaneCommand: async () => "claude", getPanePid: async () => null,
    capturePaneContent: async () => `Claude Code v2.1.357\n${"─".repeat(60)}\n❯ \n${"─".repeat(60)}\n  ⏵⏵ accept edits on (shift+tab to cycle)` } as unknown as TmuxAdapter;
  const adapter = new ClaudeCodeAdapter({ tmux, stateDir: f.openrigHome, prepareSeatFolder,
    launchTelemetry: async input => withClaudeLaunchTelemetry(input.args, { ...f.material, ...input, configDir: input.configDir ?? f.configDir }, input.warnings) });
  const binding = { id: "bind", nodeId: "node", cwd: f.cwd, tmuxSession: f.session };
  const result = kind === "restart" ? await adapter.buildRestartCommand(binding,
    { resumeToken: "same", executable: "claude", args: [], configDir: f.configDir }) : await adapter.launchHarness(binding,
      { name: f.session, ...(kind === "resume" ? { resumeToken: "same" } : {}) });
  expect(result.ok).toBe(true);
  expect(prepareSeatFolder).not.toHaveBeenCalled();
  expect(result.warnings?.some(line => line.includes("notes folder")) ?? false).toBe(false);
});
