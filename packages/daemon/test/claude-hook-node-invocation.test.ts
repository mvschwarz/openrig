import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { afterEach, expect, it } from "vitest";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { contextCollectorPath } from "../src/domain/telemetry-state-paths.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
import { parseManagedClaudeNodeCommand } from "../src/domain/claude-activity-hooks.js";
import { RestoreCheckService, type NodeInventoryEntry } from "../src/domain/restore-check-service.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import type { ProjectionPlan } from "../src/domain/projection-planner.js";
import { windowsClaudePluginHooks } from "../src/domain/windows-claude-plugin-hooks.js";

const nativeShell = process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe") : "/bin/sh";
const shellArgs = (command: string) => process.platform === "win32" ? ["-NoProfile", "-NonInteractive", "-Command", command] : ["-c", command];
const shellOnlyPath = process.platform === "win32" ? path.dirname(nativeShell) : "";
// Retain Windows process infrastructure while removing every spelling of PATH.
// A nearly empty environment can silently prevent PowerShell's native child
// from consuming redirected stdin, which does not exercise the hook contract.
const shellEnvironment = () => {
  const env = process.platform === "win32" ? { ...process.env } : {};
  for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH") delete env[key];
  return { ...env, PATH: shellOnlyPath };
};

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const relay = path.resolve(import.meta.dirname, "../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs");
const collector = path.resolve(import.meta.dirname, "../assets/claude-statusline-context.cjs");
const relayParser = createRequire(import.meta.url)(relay) as { settingsRelayPath(command: string): { executable: string; relay: string } | null };
const activityCommand = (executable: string, script: string) => process.platform === "win32"
  ? "& " + [executable, script].map(value => "'" + value.replaceAll("'", "''") + "'").join(" ")
  : `exec ${shellQuote(executable)} ${shellQuote(script)}`;
// A runtime outside the ownership grammar keeps the legacy bare `node` word, which is unquoted in the
// generated command so PATH resolution still applies.
const legacyActivityCommand = (script: string) => process.platform === "win32"
  ? "& " + ["node", script].map(value => "'" + value.replaceAll("'", "''") + "'").join(" ")
  : `exec node ${shellQuote(script)}`;
const collectorCommand = (executable: string, ...args: string[]) => process.platform === "win32"
  ? "powershell.exe -NoProfile -NonInteractive -EncodedCommand " + Buffer.from("& " + [executable, ...args].map(value => "'" + value.replaceAll("'", "''") + "'").join(" "), "utf16le").toString("base64")
  : "exec " + [executable, ...args].map(shellQuote).join(" ");
const legacyCollectorCommand = (...args: string[]) => process.platform === "win32"
  ? "powershell.exe -NoProfile -NonInteractive -EncodedCommand " + Buffer.from("& " + ["node", ...args].map(value => "'" + value.replaceAll("'", "''") + "'").join(" "), "utf16le").toString("base64")
  : "exec node " + args.map(shellQuote).join(" ");

it.runIf(process.platform === "win32")("recognizes literal native short paths in both readers without accepting tilde expansion", () => {
  const executable = "C:/PROGRA~1/nodejs/node.exe", script = "C:/Users/USERNA~1/state/claude-activity-hooks/activity-relay.cjs";
  const command = `${executable} ${script}`;
  expect(parseManagedClaudeNodeCommand(command)).toEqual({ executable, args: [script] });
  expect(relayParser.settingsRelayPath(command)).toEqual({ executable, relay: script });
  for (const invalid of [`~node ${script}`, "node ~/state/claude-activity-hooks/activity-relay.cjs", command + " && echo extra", command + " $(echo extra)"]) {
    expect(parseManagedClaudeNodeCommand(invalid)).toBeNull();
    expect(relayParser.settingsRelayPath(invalid)).toBeNull();
  }
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hook-node-")); roots.push(root);
  const cwd = path.join(root, "O'Brien project"), state = path.join(root, "instance's state");
  fs.mkdirSync(path.join(cwd, ".claude"), { recursive: true });
  const settings = path.join(cwd, ".claude/settings.local.json");
  const relayDest = path.join(state, "state/claude-activity-hooks/activity-relay.cjs");
  const collectorDest = contextCollectorPath(state);
  const adapter = (nodeExecutable = process.execPath) => new ClaudeCodeAdapter({
    tmux: {} as ConstructorParameters<typeof ClaudeCodeAdapter>[0]["tmux"], stateDir: state, nodeExecutable,
    activityRelayPath: relay, collectorAssetPath: collector,
    claudeHooksManifestPath: path.resolve(path.dirname(relay), "../claude.json"),
    fsOps: {
      readFile: p => fs.readFileSync(p, "utf8"), writeFile: (p, value) => fs.writeFileSync(p, value),
      regularFileSize: (p: string) => { try { const st = fs.lstatSync(p); return st.isFile() ? st.size : null; } catch { return null; } },
      exists: fs.existsSync, mkdirp: p => { fs.mkdirSync(p, { recursive: true }); }, copyFile: (src: string, dest: string) => fs.copyFileSync(src, dest),
    },
  });
  const project = async (a: ClaudeCodeAdapter) => {
    await a.project({ runtime: "claude-code", cwd, entries: [{ category: "runtime_resource", resourceType: "claude_activity_hooks",
      effectiveId: "activity", classification: "safe_projection", sourceSpec: "shared", sourcePath: relay,
      resourcePath: "activity", absolutePath: relay }], startup: { files: [], actions: [] },
      conflicts: [], noOps: [], diagnostics: [] } as ProjectionPlan, { cwd } as NodeBinding);
    a.ensureContextCollector({ cwd });
    return JSON.parse(fs.readFileSync(settings, "utf8"));
  };
  return { root, cwd, state, settings, relayDest, collectorDest, adapter, project };
}

const kinds = ["legacy", "pinned", "unquoted", "absolute-unquoted", "plugin-unquoted"];
// Settings written before #3416 hold the command without `exec`, and later ones with it: a launch owns and refreshes both.
it.each(kinds.flatMap(kind => [[kind, ""], [kind, "exec "]]))("refreshes %s commands (prefix %j) through the actual writers and preserves unrelated settings", async (kind, prefix) => {
  const f = fixture();
  const unquoted = kind.includes("unquoted");
  const old = prefix + (kind === "legacy" || kind === "unquoted" || kind === "plugin-unquoted" ? "node"
    : unquoted ? "/old/runtime/node" : shellQuote("/old Node's version/node"));
  const oldRelay = kind === "plugin-unquoted" ? path.join(f.root, "plugins/openrig-core/hooks/scripts/activity-relay.cjs")
    : unquoted ? path.join(f.root, "state/claude-activity-hooks/activity-relay.cjs") : f.relayDest;
  const oldCollector = unquoted ? path.join(f.root, ".openrig/context-collector.cjs") : f.collectorDest;
  // These exercise literal shell words. Backslashes in an unquoted native
  // Windows path are shell escapes, so use its valid forward-slash spelling.
  const arg = (value: string) => unquoted ? value.replaceAll("\\", "/") : shellQuote(value);
  const custom = { type: "command", command: `custom-wrapper ${shellQuote(f.relayDest)}` };
  const permissions = { allow: ["Bash(ls:*)"] };
  fs.writeFileSync(f.settings, JSON.stringify({ permissions,
    statusLine: { type: "command", command: `${old} ${arg(oldCollector)} ${arg("/old/context")} ${arg("/old/provider")}`, padding: 3 },
    hooks: { Stop: [{ hooks: [custom, { type: "command", command: `${old} ${arg(oldRelay)}` }] }] },
  }));
  const a = f.adapter();
  const result = await f.project(a);
  const wanted = activityCommand(process.execPath, f.relayDest);
  expect(result.hooks.Stop.flatMap((g: any) => g.hooks)).toEqual([custom, { type: "command", command: wanted, timeout: 5, ...(process.platform === "win32" ? { shell: "powershell" } : {}) }]);
  expect(result.permissions).toEqual(permissions);
  expect(result.statusLine).toEqual({ type: "command", padding: 3,
    command: collectorCommand(process.execPath, f.collectorDest, path.join(f.state, "state/context-usage"), path.join(f.state, "state/provider-usage")) });
  const bytes = fs.readFileSync(f.settings, "utf8");
  await f.project(a);
  expect(fs.readFileSync(f.settings, "utf8")).toBe(bytes);
});

it.each(["{ bad json", "[]", JSON.stringify({ statusLine: { command: "custom status" }, extra: 1 })])(
  "keeps malformed and custom status-line settings during collector refresh: %s", async original => {
    const f = fixture(); fs.writeFileSync(f.settings, original);
    f.adapter().ensureContextCollector({ cwd: f.cwd });
    expect(fs.readFileSync(f.settings, "utf8")).toBe(original);
  });

it("keeps non-node-named runtimes on the recognized legacy form through refresh and restore-check", async () => {
  const f = fixture();
  const executable = path.join(f.root, "node-22");
  fs.symlinkSync(process.execPath, executable);
  const a = f.adapter(executable);
  const first = await f.project(a);
  expect(first.hooks.Stop[0].hooks[0].command).toBe(legacyActivityCommand(f.relayDest));
  expect(first.statusLine.command).toBe(legacyCollectorCommand(f.collectorDest, path.join(f.state, "state/context-usage"), path.join(f.state, "state/provider-usage")));
  expect(relayParser.settingsRelayPath(first.hooks.Stop[0].hooks[0].command))
    .toEqual({ executable: "node", relay: f.relayDest });
  const bytes = fs.readFileSync(f.settings, "utf8");
  await f.project(a);
  expect(fs.readFileSync(f.settings, "utf8")).toBe(bytes); // no duplicate relays

  const service = new RestoreCheckService({
    stateDir: f.state, listRigs: () => [{ rigId: "fixture-rig", name: "fixture-rig" }],
    getNodeInventory: () => [{ nodeId: "fixture-node", logicalId: "fixture-worker", nodeKind: "agent",
      canonicalSessionName: "fixture-worker", runtime: "claude-code", cwd: f.cwd,
      sessionStatus: "running", startupStatus: "ready" } as NodeInventoryEntry],
    getStartupContext: () => ({ status: "ok", runtime: "claude-code", resolvedStartupFiles: [],
      projectionEntries: [{ absolutePath: f.relayDest, category: "runtime_resource", resourceType: "claude_activity_hooks" }] }),
    getClaudeActivityHookEvents: () => Object.keys(first.hooks), hasSnapshot: () => false,
    getRestoreInputs: () => ({ unavailable: "fixture does not select restore" }),
    probeDaemonHealth: () => ({ healthy: true, evidence: "Daemon running (fixture)" }),
    exists: fs.existsSync, readFile: p => fs.readFileSync(p, "utf8"),
  });
  const hook = service.check({ noQueue: true }).checks.find(c => c.check === "seat.fixture-worker.hooks");
  expect(hook?.status).toBe("green");
  expect(hook?.evidence).toContain("activity hooks are projected");

  // A later recognized interpreter replaces the collector rather than treating it as user-owned.
  const refreshed = await f.project(f.adapter());
  expect(refreshed.statusLine.command).toBe(collectorCommand(process.execPath, f.collectorDest, path.join(f.state, "state/context-usage"), path.join(f.state, "state/provider-usage")));
  expect(refreshed.hooks.Stop).toHaveLength(1);
});

it("executes both actual generated commands with no Node on PATH and quoted interpreter/project names", async () => {
  const f = fixture();
  const executable = path.join(f.root, "Node O'Brien", process.platform === "win32" ? "node.exe" : "node");
  fs.mkdirSync(path.dirname(executable)); fs.symlinkSync(process.execPath, executable);
  const result = await f.project(f.adapter(executable));
  const posts: unknown[] = [];
  const server = createServer((req, res) => {
    let input = ""; req.on("data", chunk => { input += chunk; });
    req.on("end", () => { posts.push(JSON.parse(input)); res.end("{}"); });
  });
  await new Promise<void>(ok => server.listen(0, "127.0.0.1", ok));
  try {
    const port = (server.address() as { port: number }).port;
    const command = result.hooks.Stop[0].hooks[0].command as string;
    expect(command).toBe(activityCommand(executable, f.relayDest));
    await new Promise<void>((ok, fail) => {
      const child = spawn(nativeShell, shellArgs(command), { cwd: f.cwd, timeout: 5000, windowsHide: true,
        env: { ...shellEnvironment(), HOME: f.root, OPENRIG_HOME: f.state, OPENRIG_URL: `http://127.0.0.1:${port}`,
          OPENRIG_ACTIVITY_HOOK_TOKEN: "fixture-only", OPENRIG_RUNTIME: "claude-code", OPENRIG_NODE_ID: "fixture-node",
          OPENRIG_SESSION_NAME: "fixture-worker", OPENRIG_OCCUPANT_GENERATION: "fixture-generation" }, stdio: ["pipe", "ignore", "pipe"] });
      let error = ""; child.stderr.on("data", chunk => { error += chunk; });
      child.on("error", fail); child.on("close", code => code === 0 ? ok() : fail(new Error(error || `exit ${code}`)));
      child.stdin.end('{"hook_event_name":"Stop"}');
    });
    expect(posts).toEqual([expect.objectContaining({ hookEvent: "Stop", nodeId: "fixture-node", generation: "fixture-generation" })]);
    const sample = { session_id: "fixture-id", session_name: "fixture-worker", context_window: { used_percentage: 37 } };
    const r = spawnSync(nativeShell, shellArgs(result.statusLine.command), {
      cwd: f.cwd, env: { ...shellEnvironment(), HOME: f.root }, input: JSON.stringify(sample), encoding: "utf8", timeout: 5000, windowsHide: true,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(f.state, "state/context-usage/fixture-worker.json"), "utf8")))
      .toMatchObject({ session_id: "fixture-id", context_window: { used_percentage: 37 } });
    fs.unlinkSync(executable);
    const sidecar = path.join(f.state, "state/context-usage/fixture-worker.json");
    fs.unlinkSync(sidecar);
    const missing = spawnSync(nativeShell, shellArgs(result.statusLine.command), {
      cwd: f.cwd, env: shellEnvironment(), input: JSON.stringify(sample), encoding: "utf8", timeout: 5000, windowsHide: true,
    });
    expect(process.platform === "win32" ? [1] : [126, 127], missing.stderr).toContain(missing.status);
    expect(fs.existsSync(sidecar)).toBe(false);
  } finally { await new Promise<void>(ok => server.close(() => ok())); }
});

// #3416: both generated commands start Node in place of the shell that runs them, with the pinned and the legacy interpreter.
it.each(["pinned", "legacy"])("runs the generated relay and status line commands as the Node process itself (%s)", async kind => {
  const f = fixture();
  const executable = kind === "pinned" ? process.execPath : path.join(f.root, "node-22");
  if (kind === "legacy") fs.symlinkSync(process.execPath, executable);
  const result = await f.project(f.adapter(executable));
  // The scripts the commands name are swapped for one that reports its own pid; the commands stay as written.
  const report = 'process.stdout.write(String(process.pid));';
  fs.writeFileSync(f.relayDest, report); fs.writeFileSync(f.collectorDest, report);
  for (const command of [result.hooks.Stop[0].hooks[0].command as string, result.statusLine.command as string]) {
    expect(command.startsWith("exec ")).toBe(true);
    const r = spawnSync("/bin/sh", ["-c", command], { cwd: f.cwd, encoding: "utf8", timeout: 5000, input: "{}",
      env: { PATH: path.dirname(process.execPath), HOME: f.root } });
    expect(r.status, r.stderr).toBe(0);
    expect(Number(r.stdout)).toBe(r.pid);
  }
});

it.each(["node", shellQuote("/Node O'Brien/node")].flatMap(e => [[e, ""], [e, "exec "], [e, "exec \t"]]))("keeps the adapter and standalone relay command grammar in parity: %s (prefix %j)", (executable, prefix) => {
  const script = "/instance O'Brien/state/claude-activity-hooks/activity-relay.cjs";
  const command = `${prefix}${executable} ${shellQuote(script)}`;
  expect(parseManagedClaudeNodeCommand(command)).toEqual({ executable: executable === "node" ? "node" : "/Node O'Brien/node", args: [script] });
  expect(relayParser.settingsRelayPath(command)).toEqual({ executable: executable === "node" ? "node" : "/Node O'Brien/node", relay: script });
  const bare = `${executable} ${shellQuote(script)}`;
  for (const invalid of [command + " extra", command + " 'extra'", `${prefix}${shellQuote("/custom/wrapper")} ${shellQuote(script)}`, command + "\necho extra"]) {
    expect(relayParser.settingsRelayPath(invalid)).toBeNull();
  }
  // Only one plain leading `exec` is OpenRig's: not doubled, not with options, not quoted, not without a space, not alone,
  // and no other wrapper.
  for (const invalid of [`exec exec ${bare}`, `exec -a name ${bare}`, `'exec' ${bare}`, `exec${bare}`, `exec ${shellQuote(script)}`, "exec", `nice ${bare}`]) {
    expect(relayParser.settingsRelayPath(invalid)).toBeNull();
    expect(parseManagedClaudeNodeCommand(invalid)).toBeNull();
  }
});

it.runIf(process.platform === "win32")("executes a generated activity hook in the native PowerShell fallback without Git Bash", async () => {
  const f = fixture();
  const result = await f.project(f.adapter());
  // Keep the real writer's command, replacing only the owned copied script's effects.
  fs.writeFileSync(f.relayDest, "let s='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>process.stdout.write('owned-native-hook-executed:'+JSON.parse(s).value))");
  const executable = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH") delete env[key];
  env.PATH = "";
  const hook = result.hooks.Stop[0].hooks[0];
  expect(hook.shell).toBe("powershell");
  expect(parseManagedClaudeNodeCommand(hook.command)).toEqual({ executable: process.execPath, args: [f.relayDest] });
  expect(relayParser.settingsRelayPath(hook.command)).toEqual({ executable: process.execPath, relay: f.relayDest });
  for (const suffix of ["; echo injected", " | echo injected", " $(echo injected)", " extra", "\necho injected"]) {
    expect(parseManagedClaudeNodeCommand(hook.command + suffix)).toBeNull();
    expect(relayParser.settingsRelayPath(hook.command + suffix)).toBeNull();
  }
  const run = spawnSync(executable, ["-NoProfile", "-NonInteractive", "-Command", hook.command], {
    cwd: f.cwd, env, encoding: "utf8", input: JSON.stringify({ value: "原生 O'Brien" }), timeout: 5000, windowsHide: true,
  });
  expect(run.error).toBeUndefined();
  expect(run.status, run.stderr).toBe(0);
  expect(run.stdout).toBe("owned-native-hook-executed:原生 O'Brien");
});

it.runIf(process.platform === "win32").for(["PowerShell", "Git Bash"])("executes the generated status collector through %s without Node on PATH", async (shell, context) => {
  const f = fixture();
  const result = await f.project(f.adapter());
  const executable = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
  const bash = path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git/bin/bash.exe");
  if (shell === "Git Bash" && !fs.existsSync(bash)) context.skip();
  const env = { ...process.env, HOME: f.root };
  for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH") delete env[key];
  env.PATH = path.dirname(executable);
  const sample = { session_id: "原生 O'Brien", session_name: "fixture-native", context_window: { used_percentage: 37 } };
  const run = spawnSync(shell === "PowerShell" ? executable : bash,
    shell === "PowerShell" ? ["-NoProfile", "-NonInteractive", "-Command", result.statusLine.command] : ["-c", result.statusLine.command], {
    cwd: f.cwd, env, encoding: "utf8", input: JSON.stringify(sample), timeout: 5000, windowsHide: true,
  });
  expect(run.error).toBeUndefined();
  expect(run.status, run.stderr).toBe(0);
  expect(JSON.parse(fs.readFileSync(path.join(f.state, "state/context-usage/fixture-native.json"), "utf8")))
    .toMatchObject({ session_id: sample.session_id, context_window: sample.context_window });
  expect(parseManagedClaudeNodeCommand(result.statusLine.command)).toEqual({ executable: process.execPath,
    args: [f.collectorDest, path.join(f.state, "state/context-usage"), path.join(f.state, "state/provider-usage")] });
  for (const suffix of ["; echo injected", " extra", "\necho injected"]) {
    expect(parseManagedClaudeNodeCommand(result.statusLine.command + suffix)).toBeNull();
  }
});

it.each(["explicit", "legacy"])("runs every Claude plugin hook command with the %s interpreter selection", kind => {
  const f = fixture();
  const plugin = path.join(f.root, "plugin's hooks");
  const source = fs.readFileSync(path.resolve(path.dirname(relay), "../claude.json"), "utf8");
  const manifest = JSON.parse(process.platform === "win32" ? windowsClaudePluginHooks(source) : source);
  const hooks = Object.values(manifest.hooks).flatMap((groups: any) => groups.flatMap((g: any) => g.hooks)) as Array<{ command: string; args?: string[] }>;
  for (const hook of hooks) {
    const relative = process.platform === "win32" ? hook.args!.find(arg => arg.startsWith("${CLAUDE_PLUGIN_ROOT}/"))!.slice("${CLAUDE_PLUGIN_ROOT}".length)
      : /\$\{CLAUDE_PLUGIN_ROOT\}([^"\s]+)/.exec(hook.command)![1]!;
    const script = path.join(plugin, relative);
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, 'process.stdout.write(JSON.stringify({ node: process.execPath, pid: process.pid, args: process.argv.slice(2) }));');
    const r = spawnSync(process.platform === "win32" ? hook.command : "/bin/sh",
      process.platform === "win32" ? hook.args!.map(arg => arg.replaceAll("${CLAUDE_PLUGIN_ROOT}", plugin)) : ["-c", hook.command], { encoding: "utf8", timeout: 5000, windowsHide: true,
      env: { PATH: kind === "explicit" ? "" : path.dirname(process.execPath), CLAUDE_PLUGIN_ROOT: plugin,
        ...(kind === "explicit" ? { OPENRIG_NODE: process.execPath } : {}) } });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).node).toBe(fs.realpathSync(process.execPath));
    // #3416: `exec` makes the shell become Node, so a hook costs one process, not a waiting `sh` plus Node (dash keeps it).
    if (process.platform !== "win32") expect(hook.command.startsWith("exec ")).toBe(true);
    expect(JSON.parse(r.stdout).pid).toBe(r.pid);
  }
});

it.each(["node", "/old/runtime/node", "'/old/runtime/node'"].flatMap(e => [[e, ""], [e, "exec "]]))("recognizes unquoted relay paths in both readers: %s (prefix %j)", (executable, prefix) => {
  const script = "/instance/state/claude-activity-hooks/activity-relay.cjs";
  const command = `${prefix}${executable} ${script}`;
  const wanted = executable === "node" ? "node" : "/old/runtime/node";
  expect(parseManagedClaudeNodeCommand(command)).toEqual({ executable: wanted, args: [script] });
  expect(relayParser.settingsRelayPath(command)).toEqual({ executable: wanted, relay: script });
  for (const suffix of ["; echo extra", " && echo extra", " | cat", " $(echo extra)", "*", "\nnode extra"]) {
    expect(parseManagedClaudeNodeCommand(command + suffix)).toBeNull();
    expect(relayParser.settingsRelayPath(command + suffix)).toBeNull();
  }
});
