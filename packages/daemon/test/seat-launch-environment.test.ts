import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, readlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import Database from "better-sqlite3";
import { SeatLaunchEnvironment, publicSeatEnvironment, resolveLaunchWrapperArgv, WRAPPED_CLAUDE_LOOKUP_REFUSAL } from "../src/domain/seat-launch-environment.js";
import { ClaudeManagedLaunch } from "../src/domain/claude-managed-launch.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { readClassicLookup } from "../src/domain/startup-orchestrator.js";

// Only private fake executables, a loopback fixture and memory SQLite. No daemon,
// provider, native account, tmux server, startup/config bootstrap or global homes.
const exec = promisify(execFile);
let hasZsh = false;
try { execFileSync("zsh", ["--version"], { stdio: "ignore" }); hasZsh = true; } catch { /* optional shell */ }
/** An optional shell's absolute path on this machine, or null: the staged runs pass their own PATH. */
const shellPath = (name: string): string | null => {
  try { return execFileSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim() || null; } catch { return null; }
};
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const f of cleanup.splice(0).reverse()) await f(); });
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "seat-env-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "current bin's"); const userBin = path.join(root, "user-bin");
  for (const dir of [bin, userBin, path.join(root, "workspace"), path.join(root, "home")]) mkdirSync(dir);
  const writeExe = (file: string, body: string) => writeFileSync(file, body, { mode: 0o700 });
  writeExe(path.join(userBin, "rig"), "#!/bin/sh\necho wrong-rig\n");
  writeExe(path.join(userBin, "codex"), "#!/bin/sh\necho wrong-codex\n");
  writeExe(path.join(userBin, "user-tool"), "#!/bin/sh\necho user-tool-preserved\n");
  writeExe(path.join(bin, "rig"), `#!${process.execPath}\nconst http=require('node:http');const r=http.get(process.env.OPENRIG_URL+'/whoami',{headers:{authorization:'Bearer '+process.env.OPENRIG_ACTIVITY_HOOK_TOKEN}},s=>{let b='';s.on('data',c=>b+=c);s.on('end',()=>{console.log(JSON.stringify({body:JSON.parse(b),home:process.env.OPENRIG_HOME,node:process.env.OPENRIG_NODE_ID,runtime:process.env.OPENRIG_RUNTIME,generation:process.env.OPENRIG_OCCUPANT_GENERATION,PATH:process.env.PATH,HOME:process.env.HOME,CODEX_HOME:process.env.CODEX_HOME,CLAUDE_CONFIG_DIR:process.env.CLAUDE_CONFIG_DIR,USER_VALUE:process.env.USER_VALUE,OPENRIG_DB:process.env.OPENRIG_DB,TMUX_TMPDIR:process.env.TMUX_TMPDIR}));});});r.on('error',e=>{console.error(e.message);process.exitCode=1;});\n`);
  for (const name of ["claude", "codex"]) writeExe(path.join(bin, name), `#!/bin/sh\nif [ "$1" = --help ]; then printf '%s\\n' '--permission-mode <mode> (choices: "auto", "default")'; else rig whoami; user-tool >/dev/null; fi\n`);
  const identity: Record<string, string> = { OPENRIG_NODE_ID: "node-current", OPENRIG_SESSION_NAME: "seat@rig", OPENRIG_RUNTIME: "claude-code", OPENRIG_OCCUPANT_GENERATION: "successor-generation" };
  const tmux = new TmuxAdapter(async cmd => {
    expect(cmd).toMatch(/^tmux show-environment /);
    const key = Object.keys(identity).find(k => cmd.endsWith(shellQuote(k)));
    if (!key) throw Error("unexpected environment read");
    return `${key}=${identity[key]}\n`;
  });
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: path.join(root, "home"), OPENRIG_HOME: path.join(root, "instance"), OPENRIG_DB: path.join(root, "selected db.sqlite"), TMUX_TMPDIR: path.join(root, "tmux directory"), OPENRIG_URL: "http://127.0.0.1:1", OPENRIG_ACTIVITY_HOOK_TOKEN: "synthetic-channel-secret", ANTHROPIC_API_KEY: "synthetic-provider-secret", CODEX_HOME: "/daemon/codex" };
  const rc = path.join(root, "rc");
  writeFileSync(rc, `export OPENRIG_DB=/wrong.sqlite TMUX_TMPDIR=/wrong-tmux OPENRIG_HOME=/wrong OPENRIG_URL=http://127.0.0.1:1 OPENRIG_NODE_ID=wrong OPENRIG_OCCUPANT_GENERATION=wrong\nexport PATH=${shellQuote(userBin + ":" + bin + ":/usr/bin:/bin")}\nexport HOME=/user/home CODEX_HOME=/user/codex CLAUDE_CONFIG_DIR=/user/claude USER_VALUE=keep\n`);
  const launch = new SeatLaunchEnvironment(tmux, env, root, path.join(bin, "rig"));
  const commands: string[] = [];
  const binding: NodeBinding = { id: "b", nodeId: "node-current", tmuxSession: "seat@rig", tmuxPane: "%1", tmuxWindow: null, cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: path.join(root, "workspace") };
  const send = async (_session: string, command: string) => { commands.push(command); return { ok: true as const }; };
  vi.spyOn(tmux, "sendText").mockImplementation(send);
  vi.spyOn(tmux, "sendShellCommand").mockImplementation(send);
  vi.spyOn(tmux, "sendKeys").mockResolvedValue({ ok: true });
  vi.spyOn(tmux, "getPaneCommand").mockResolvedValue("claude");
  vi.spyOn(tmux, "capturePaneContent").mockResolvedValue("Claude Code\n> ");
  const fsOps = { readFile: () => "", writeFile: () => { throw Error("no projection"); }, exists: () => false, mkdirp: () => { throw Error("no projection"); }, copyFile: () => { throw Error("no projection"); }, homedir: path.join(root, "home") };
  async function serve() {
    const server = createServer((req, res) => { res.writeHead(req.headers.authorization === "Bearer synthetic-channel-secret" ? 200 : 401); res.end(JSON.stringify({ node: req.headers.authorization === "Bearer synthetic-channel-secret" ? "node-current" : "unauthorized" })); });
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
    cleanup.push(() => new Promise<void>((r, reject) => server.close(e => e ? reject(e) : r())));
    env.OPENRIG_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  }
  /** Execute the launch envelope and verify the child received the fixture connection and environment. */
  async function execute(command: string, managed = false) {
    expect(command).not.toContain(env.OPENRIG_ACTIVITY_HOOK_TOKEN);
    expect(command).not.toContain(env.ANTHROPIC_API_KEY);
    // This starts a shell, a Node fixture and its CLI child before the local HTTP check.
    const { stdout } = await exec("/bin/bash", ["--noprofile", "--rcfile", rc, "-ic", command], { env, cwd: binding.cwd, timeout: 15_000 });
    // The last line: an interactive bash also prints what /etc/bash.bashrc prints (Ubuntu: a sudo hint).
    const observed = JSON.parse(stdout.trimEnd().split("\n").at(-1)!);
    expect(observed).toMatchObject({ body: { node: "node-current" }, home: env.OPENRIG_HOME, node: "node-current", OPENRIG_DB: env.OPENRIG_DB, TMUX_TMPDIR: env.TMUX_TMPDIR });
    if (!managed) expect(observed).toMatchObject({ generation: "successor-generation", HOME: "/user/home", CODEX_HOME: "/user/codex", CLAUDE_CONFIG_DIR: "/user/claude", USER_VALUE: "keep" });
    if (!managed) {
      const [owned, ...rest] = observed.PATH.split(":");
      expect(rest.join(":")).toBe(`${userBin}:${bin}:/usr/bin:/bin`);
      expect(readlinkSync(path.join(owned, "rig"))).toBe(realpathSync(path.join(bin, "rig")));
    }
    return observed;
  }
  return { root, bin, env, identity, tmux, launch, binding, fsOps, commands, serve, execute };
}

describe.skipIf(process.platform === "win32")("seat launch environment after shell rc", () => {
  it.each(["fresh", "resume", "fork"] as const)("classic Claude %s reaches its daemon without replacing user settings", async kind => {
    const f = fixture(); await f.serve();
    const adapter = new ClaudeCodeAdapter({ tmux: f.tmux, fsOps: f.fsOps, seatLaunchEnvironment: f.launch, sleep: async () => {} });
    vi.spyOn(adapter as any, "verifyResumeLaunch").mockResolvedValue({ ok: true });
    const result = await adapter.launchHarness(f.binding, { name: "seat", ...(kind === "resume" ? { resumeToken: "old-id" } : kind === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent-id" } } : {}) });
    expect(result.ok).toBe(true); expect(f.commands).toHaveLength(1);
    await f.execute(f.commands[0]!);
    expect(f.tmux.sendKeys).not.toHaveBeenCalled(); // staged helper owns the one submit
  });
  it.each(["fresh", "resume", "fork"] as const)("Codex %s pins its probed executable but preserves the child tool PATH", async kind => {
    const f = fixture(); await f.serve(); f.identity.OPENRIG_RUNTIME = "codex";
    const adapter = new CodexRuntimeAdapter({ tmux: f.tmux, fsOps: f.fsOps, seatLaunchEnvironment: f.launch, launchPath: f.env.PATH,
      detectDaemonSupport: async () => ({ kind: "supported" }), resolveGitAddDirs: async () => [], listProcesses: () => [], sleep: async () => {} });
    vi.spyOn(adapter as any, "dismissSkippableCodexUpdatePrompt").mockResolvedValue(undefined);
    vi.spyOn(adapter as any, "verifyResumeLaunch").mockResolvedValue({ ok: true });
    vi.spyOn(adapter as any, "captureFreshThreadId").mockResolvedValue("new-native-id");
    vi.spyOn(adapter as any, "captureVerifiedForkId").mockResolvedValue("new-native-id");
    const result = await adapter.launchHarness(f.binding, { name: "seat", ...(kind === "resume" ? { resumeToken: "old-id" } : kind === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent-id" } } : {}) });
    expect(result.ok).toBe(true); expect(f.commands).toHaveLength(1);
    expect(f.commands[0]).toContain(`${shellQuote(path.join(f.bin, "codex"))} --no-daemon`);
    await f.execute(f.commands[0]!);
  });
  it.each(["claude", "codex"] as const)("legacy %s resume uses the same correction", async runtime => {
    const f = fixture(); await f.serve();
    const adapter = runtime === "claude" ? new ClaudeResumeAdapter(f.tmux, { seatLaunchEnvironment: f.launch }) : new CodexResumeAdapter(f.tmux, { seatLaunchEnvironment: f.launch, launchPath: f.env.PATH });
    vi.spyOn(adapter as any, "verifyResume").mockResolvedValue({ ok: true });
    expect((await adapter.resume("seat@rig", runtime === "claude" ? "claude_id" : "codex_id", "native-id", f.binding.cwd)).ok).toBe(true);
    await f.execute(f.commands[0]!);
  });
  it("managed Claude has the same public-channel override defect, without changing its bound native environment", async () => {
    const f = fixture(); await f.serve();
    const db = new Database(":memory:"); cleanup.push(() => { db.close(); });
    db.exec("CREATE TABLE nodes(id TEXT,runtime TEXT,cwd TEXT); CREATE TABLE bindings(id TEXT,node_id TEXT,tmux_session TEXT,tmux_pane TEXT); CREATE TABLE occupant_tenures(node_id TEXT,generation_uuid TEXT,generation_ordinal INTEGER)");
    db.prepare("INSERT INTO nodes VALUES ('node-current','claude-code',?)").run(f.binding.cwd);
    db.exec("INSERT INTO bindings VALUES ('b','node-current','seat@rig','%1'); INSERT INTO occupant_tenures VALUES ('node-current','current-generation',1)");
    // Include the same user-tool dir in the existing managed PATH; managed PATH/HOME stay bound.
    f.env.PATH += ":" + path.join(f.root, "user-bin");
    const managed = new ClaudeManagedLaunch(db, f.env, {});
    const prepared = await managed.prepare({ nodeId: "node-current", session: "seat@rig", pane: "%1" }, "auto");
    const observed = await f.execute(prepared.command(["--permission-mode", "auto"]), true);
    expect(observed.HOME).toBe(f.env.HOME); expect(observed.PATH).toBe(f.env.PATH);
    expect(observed.generation).toBe("current-generation");
  });
  it("managed Claude keeps a non-public URL on its inherited channel without changing the native context", async () => {
    const f = fixture();
    f.env.OPENRIG_URL = "http://user:synthetic-private-value@localhost:7433";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = new Database(":memory:"); cleanup.push(() => { db.close(); });
    db.exec("CREATE TABLE nodes(id TEXT,runtime TEXT,cwd TEXT); CREATE TABLE bindings(id TEXT,node_id TEXT,tmux_session TEXT,tmux_pane TEXT); CREATE TABLE occupant_tenures(node_id TEXT,generation_uuid TEXT,generation_ordinal INTEGER)");
    db.prepare("INSERT INTO nodes VALUES ('node-current','claude-code',?)").run(f.binding.cwd);
    db.exec("INSERT INTO bindings VALUES ('b','node-current','seat@rig','%1'); INSERT INTO occupant_tenures VALUES ('node-current','current-generation',1)");
    const prepared = await new ClaudeManagedLaunch(db, f.env, {}).prepare({ nodeId: "node-current", session: "seat@rig", pane: "%1" }, "auto");
    const command = prepared.command(["--permission-mode", "auto"]);
    expect(command).not.toContain(f.env.OPENRIG_URL);
    expect(command).toContain('export OPENRIG_URL="${OPENRIG_URL-}"');
    expect(command).toContain(shellQuote(`HOME=${f.env.HOME}`));
    expect(command).toContain(shellQuote(`PATH=${f.env.PATH}`));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("synthetic-private-value");
  });
  it("same-pane successor reasserts its reserved generation, not tmux's predecessor environment", async () => {
    const f = fixture(); await f.serve(); f.identity.OPENRIG_OCCUPANT_GENERATION = "predecessor-generation"; f.identity.OPENRIG_RUNTIME = "codex";
    const adapter = new ClaudeCodeAdapter({ tmux: f.tmux, fsOps: f.fsOps, seatLaunchEnvironment: f.launch });
    expect((await adapter.launchHarness({ ...f.binding, launchGeneration: "successor-generation" }, { name: "seat" })).ok).toBe(true);
    expect((await f.execute(f.commands[0]!)).runtime).toBe("claude-code");
    expect(await f.launch.command("seat@rig", "claude", { nodeId: "different-node" })).toBe("claude");
  });
  it("preserves the previous command if the metadata transport is unavailable", async () => {
    const f = fixture(); vi.spyOn(f.tmux, "getSessionEnv").mockRejectedValue(Error("unavailable"));
    expect(await f.launch.command("seat@rig", "claude")).toBe("claude");
    expect(f.commands).toEqual([]);
  });
  it("explicit allowlist never types unknown secrets or runtime/user variables", () => {
    expect(publicSeatEnvironment({ OPENRIG_HOME: "/instance", OPENRIG_URL: "http://127.0.0.1:1234", OPENRIG_NEW_SECRET: "secret", OPENRIG_ACTIVITY_HOOK_TOKEN: "token", ANTHROPIC_API_KEY: "key", HOME: "/home", CLAUDE_CONFIG_DIR: "/claude", CODEX_HOME: "/codex" })).toEqual({ OPENRIG_HOME: "/instance", OPENRIG_URL: "http://127.0.0.1:1234" });
    expect(publicSeatEnvironment({ OPENRIG_URL: "http://user:secret@127.0.0.1" })).toEqual({});
  });
  it.each(["fresh", "resume", "fork"] as const)("Codex %s with launch_wrapper resolves wrapper on daemon PATH before resolved Codex entry and preserves literal args", async kind => {
    const f = fixture(); await f.serve(); f.identity.OPENRIG_RUNTIME = "codex";
    vi.spyOn(f.tmux, "getPaneCommand").mockResolvedValue("bash");
    const wrapperLog = path.join(f.root, "wrapper-observed.json");
    writeFileSync(path.join(f.root, "user-bin", "test-wrapper"), "#!/bin/sh\necho wrong-user-wrapper >&2; exit 99\n", { mode: 0o700 });
    writeFileSync(path.join(f.bin, "test-wrapper"), `#!${process.execPath}\nconst fs=require('node:fs'),{spawnSync}=require('node:child_process');const args=process.argv.slice(2);const sep=args.indexOf('--');const wArgs=args.slice(0,sep),cmd=args.slice(sep+1);fs.writeFileSync(${JSON.stringify(wrapperLog)},JSON.stringify({wArgs,cmd,cwd:process.cwd(),node:process.env.OPENRIG_NODE_ID,runtime:process.env.OPENRIG_RUNTIME}));const r=spawnSync(cmd[0],cmd.slice(1),{stdio:'inherit',env:process.env});process.exit(r.status??1);\n`, { mode: 0o700 });
    const wrapper = ["test-wrapper", "space arg", "quote's", "$HOME; echo pwned", "", "--"];
    const adapter = new CodexRuntimeAdapter({ tmux: f.tmux, fsOps: f.fsOps, seatLaunchEnvironment: f.launch, launchPath: f.env.PATH,
      detectDaemonSupport: async () => ({ kind: "supported" }), resolveGitAddDirs: async () => [], listProcesses: () => [], sleep: async () => {} });
    vi.spyOn(adapter as any, "dismissSkippableCodexUpdatePrompt").mockResolvedValue(undefined);
    vi.spyOn(adapter as any, "verifyResumeLaunch").mockResolvedValue({ ok: true });
    vi.spyOn(adapter as any, "captureFreshThreadId").mockResolvedValue("new-native-id");
    vi.spyOn(adapter as any, "captureVerifiedForkId").mockResolvedValue("new-native-id");
    const result = await adapter.launchHarness({ ...f.binding, launchWrapper: wrapper } as NodeBinding, { name: "seat", ...(kind === "resume" ? { resumeToken: "old-id" } : kind === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent-id" } } : {}) });
    expect(result.ok).toBe(true); expect(f.commands).toHaveLength(1);
    const expectedPrefix = `${shellQuote(path.join(f.bin, "test-wrapper"))} 'space arg' 'quote'"'"'s' '$HOME; echo pwned' '' '--' ${shellQuote(path.join(f.bin, "codex"))} --no-daemon`;
    expect(f.commands[0]).toContain(expectedPrefix);
    await f.execute(f.commands[0]!);
    const recorded = JSON.parse(require("node:fs").readFileSync(wrapperLog, "utf8"));
    expect(recorded.wArgs).toEqual(["space arg", "quote's", "$HOME; echo pwned", ""]);
    expect(recorded.cmd[0]).toBe(path.join(f.bin, "codex"));
    expect(recorded.node).toBe("node-current");
    expect(recorded.runtime).toBe("codex");
  });
  it("sets the Codex pre-review window var to 0 when off (default or explicit), and carries it when set", async () => {
    const f = fixture(); await f.serve(); f.identity.OPENRIG_RUNTIME = "codex";
    vi.spyOn(f.tmux, "getPaneCommand").mockResolvedValue("bash");
    const unset = await f.launch.command("seat@rig", "codex -s workspace-write resume 'native-id'", { codexCwd: f.binding.cwd, runtime: "codex" });
    const zero = await f.launch.command("seat@rig", "codex -s workspace-write resume 'native-id'", { codexCwd: f.binding.cwd, runtime: "codex", prereviewWindowSeconds: 0 });
    expect(unset).toContain("OPENRIG_CODEX_PREREVIEW_WINDOW_SECONDS=0");
    expect(zero).toBe(unset);
    const windowed = await f.launch.command("seat@rig", "codex -s workspace-write resume 'native-id'", { codexCwd: f.binding.cwd, runtime: "codex", prereviewWindowSeconds: 45 });
    expect(windowed).toContain("OPENRIG_CODEX_PREREVIEW_WINDOW_SECONDS=45");
  });
  it("a managed-off setting clears an inherited positive pre-review window var rather than leaving it unset", async () => {
    const f = fixture(); await f.serve(); f.identity.OPENRIG_RUNTIME = "codex";
    vi.spyOn(f.tmux, "getPaneCommand").mockResolvedValue("bash");
    // Simulate a stale positive value reaching the daemon's own launch environment (e.g. inherited
    // from a prior occupant or shell) while the managed setting is explicitly off (0).
    f.env.OPENRIG_CODEX_PREREVIEW_WINDOW_SECONDS = "99";
    const managedOff = await f.launch.command("seat@rig", "codex -s workspace-write resume 'native-id'", { codexCwd: f.binding.cwd, runtime: "codex", prereviewWindowSeconds: 0 });
    expect(managedOff).toContain("OPENRIG_CODEX_PREREVIEW_WINDOW_SECONDS=0");
    expect(managedOff).not.toContain("OPENRIG_CODEX_PREREVIEW_WINDOW_SECONDS=99");
  });
  it("a Nushell-pane fallback launch carries the managed pre-review window, including off, instead of an inherited value", async () => {
    const f = fixture(); f.identity.OPENRIG_RUNTIME = "codex";
    vi.spyOn(f.tmux, "getPaneCommand").mockResolvedValue("nu");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    f.env.OPENRIG_CODEX_PREREVIEW_WINDOW_SECONDS = "99";
    const managedOff = await f.launch.command("seat@rig", "codex -s workspace-write resume 'native-id'", { codexCwd: f.binding.cwd, runtime: "codex", prereviewWindowSeconds: 0 });
    expect(managedOff).toContain("OPENRIG_CODEX_PREREVIEW_WINDOW_SECONDS=0");
    expect(managedOff).not.toContain("OPENRIG_CODEX_PREREVIEW_WINDOW_SECONDS=99");
    const windowed = await f.launch.command("seat@rig", "codex -s workspace-write resume 'native-id'", { codexCwd: f.binding.cwd, runtime: "codex", prereviewWindowSeconds: 45 });
    expect(windowed).toContain("OPENRIG_CODEX_PREREVIEW_WINDOW_SECONDS=45");
    expect(windowed).not.toContain("OPENRIG_CODEX_PREREVIEW_WINDOW_SECONDS=99");
    expect(warn).toHaveBeenCalledTimes(2);
  });
  it("a legacy-resume fallback launch carries the managed pre-review window, including off, instead of an inherited value", async () => {
    const f = fixture(); f.identity.OPENRIG_RUNTIME = "codex";
    vi.spyOn(f.tmux, "getPaneCommand").mockResolvedValue("fish");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    f.env.OPENRIG_CODEX_PREREVIEW_WINDOW_SECONDS = "99";
    const warnings: string[] = [];
    const managedOff = await f.launch.command("seat@rig", "codex -s workspace-write resume 'native-id'", { codexCwd: f.binding.cwd, runtime: "codex", accountHome: "/selected/home", prereviewWindowSeconds: 0, startOnFailedCorrection: (why) => warnings.push(why) });
    expect(managedOff).toContain("OPENRIG_CODEX_PREREVIEW_WINDOW_SECONDS=0");
    expect(managedOff).not.toContain("OPENRIG_CODEX_PREREVIEW_WINDOW_SECONDS=99");
    expect(warnings).toHaveLength(1);
    const windowed = await f.launch.command("seat@rig", "codex -s workspace-write resume 'native-id'", { codexCwd: f.binding.cwd, runtime: "codex", accountHome: "/selected/home", prereviewWindowSeconds: 45, startOnFailedCorrection: (why) => warnings.push(why) });
    expect(windowed).toContain("OPENRIG_CODEX_PREREVIEW_WINDOW_SECONDS=45");
    expect(windowed).not.toContain("OPENRIG_CODEX_PREREVIEW_WINDOW_SECONDS=99");
    expect(warnings).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(2);
  });
  it("legacy CodexResumeAdapter with launchWrapper prefixes resolved wrapper and keeps unconfigured byte-identical", async () => {
    const f = fixture(); await f.serve(); f.identity.OPENRIG_RUNTIME = "codex";
    vi.spyOn(f.tmux, "getPaneCommand").mockResolvedValue("bash");
    writeFileSync(path.join(f.bin, "test-wrapper"), `#!/bin/sh\nwhile [ "$#" -gt 0 ]; do shift; [ "$1" = "--" ] && { shift; break; }; done\nexec "$@"\n`, { mode: 0o700 });
    const adapter = new CodexResumeAdapter(f.tmux, { seatLaunchEnvironment: f.launch, launchPath: f.env.PATH });
    vi.spyOn(adapter as any, "verifyResume").mockResolvedValue({ ok: true });
    const unwrapped = await f.launch.command("seat@rig", "codex -s workspace-write resume 'native-id'", { codexCwd: f.binding.cwd, runtime: "codex" });
    const emptyWrapped = await f.launch.command("seat@rig", "codex -s workspace-write resume 'native-id'", { codexCwd: f.binding.cwd, runtime: "codex", launchWrapper: [] });
    expect(emptyWrapped).toBe(unwrapped);
    expect((await adapter.resume("seat@rig", "codex_id", "native-id", f.binding.cwd, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, ["test-wrapper", "--flag", "--"])).ok).toBe(true);
    expect(f.commands[0]).toContain(`${shellQuote(path.join(f.bin, "test-wrapper"))} '--flag' '--' ${shellQuote(path.join(f.bin, "codex"))}`);
    await f.execute(f.commands[0]!);
  });
  /** A wrapper that logs the argv it was handed after its own `--`, one line per argument, and then execs it. */
  function loggingWrapper(f: ReturnType<typeof fixture>, name = "test-wrapper") {
    vi.spyOn(f.tmux, "getPaneCommand").mockResolvedValue("bash"); // a POSIX pane shell, where the shim applies
    const log = path.join(f.root, `${name}-argv.log`);
    writeFileSync(path.join(f.bin, name), `#!/bin/sh\nwhile [ "$#" -gt 0 ]; do a="$1"; shift; [ "$a" = "--" ] && break; done\nfor a in "$@"; do printf '%s\\n' "$a"; done > ${shellQuote(log)}\nexec "$@"\n`, { mode: 0o700 });
    return { log, argv: () => require("node:fs").readFileSync(log, "utf8").split("\n").slice(0, -1) as string[] };
  }
  /** Run a staged command in the pane shell after its rc. */
  async function runStaged(f: ReturnType<typeof fixture>, command: string, extraRc = "", shell = "bash") {
    const rc = path.join(f.root, "rc-extra");
    writeFileSync(rc, require("node:fs").readFileSync(path.join(f.root, "rc"), "utf8") + "\n" + extraRc + "\n");
    try {
      const name = path.basename(shell);
      const args = name === "zsh" ? ["-f", "-ic", `source ${shellQuote(rc)}\n${command}`]
        : ["ksh", "mksh"].includes(name) ? ["-c", `. ${shellQuote(rc)}\n${command}`] : ["--noprofile", "--rcfile", rc, "-ic", command];
      const { stdout, stderr } = await exec(shell, args, { env: f.env, cwd: f.binding.cwd, timeout: 15_000 });
      return { code: 0, stdout, stderr };
    } catch (error) { const e = error as { code?: number; stdout?: string; stderr?: string }; return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" }; }
  }
  it.each(["fresh", "resume", "fork"] as const)("classic Claude %s with launch_wrapper forwards the rc-selected executable and native args", async kind => {
    const f = fixture(); const w = loggingWrapper(f);
    const childLog = path.join(f.root, "child-argv");
    const claude = path.join(f.root, "user-bin", "claude");
    writeFileSync(claude, `#!/bin/sh\nprintf '%s\\n' "$@" > ${shellQuote(childLog)}\n`, { mode: 0o700 });
    const adapter = new ClaudeCodeAdapter({ tmux: f.tmux, fsOps: f.fsOps, seatLaunchEnvironment: f.launch, sleep: async () => {} });
    vi.spyOn(adapter as any, "verifyResumeLaunch").mockResolvedValue({ ok: true });
    const result = await adapter.launchHarness({ ...f.binding, launchWrapper: ["test-wrapper", "--tag", "space arg", "--"] } as NodeBinding,
      { name: "seat", ...(kind === "resume" ? { resumeToken: "old-id" } : kind === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent-id" } } : {}) });
    expect(result.ok).toBe(true); expect(f.commands).toHaveLength(1);
    const run = await runStaged(f, f.commands[0]!);
    expect(run.code, run.stderr).toBe(0);
    const argv = w.argv();
    expect(argv).toEqual([claude, ...require("node:fs").readFileSync(childLog, "utf8").trim().split("\n")]);
    expect(argv).toEqual(expect.arrayContaining(kind === "resume" ? ["--resume", "old-id"] : kind === "fork" ? ["--resume", "parent-id", "--fork-session"] : ["--session-id"]));
    for (const intermediary of ["eval", "bash", "sh", "claude", "env", "exec"]) expect(argv).not.toContain(intermediary);
  });
  it("classic Claude selects the same executable through a relative pane PATH with or without a wrapper", async () => {
    const f = fixture(); const w = loggingWrapper(f);
    const relativeBin = path.join(f.binding.cwd!, "relative-bin"); mkdirSync(relativeBin);
    const log = path.join(f.root, "selected-claude.log");
    writeFileSync(path.join(relativeBin, "claude"), `#!/bin/sh\nprintf '%s\\n' "$@" > ${shellQuote(log)}\n`, { mode: 0o700 });
    const rc = `export PATH=relative-bin:"$PATH"`;
    const plain = await f.launch.command("seat@rig", "claude --resume 'same-id'", { nodeId: "node-current", runtime: "claude-code" });
    const wrapped = await f.launch.command("seat@rig", "claude --resume 'same-id'", { nodeId: "node-current", runtime: "claude-code", launchWrapper: ["test-wrapper", "--"] });
    const plainRun = await runStaged(f, plain, rc);
    expect(plainRun.code, plainRun.stderr).toBe(0);
    const plainArgs = require("node:fs").readFileSync(log, "utf8"); rmSync(log);
    const wrappedRun = await runStaged(f, wrapped, rc);
    expect(wrappedRun.code, wrappedRun.stderr).toBe(0);
    expect(require("node:fs").readFileSync(log, "utf8")).toBe(plainArgs);
    expect(w.argv()).toEqual(["relative-bin/claude", "--resume", "same-id"]);
  });
  it("classic Claude with launch_wrapper fails closed and never starts claude when the wrapper is missing", async () => {
    const f = fixture(); vi.spyOn(f.tmux, "getPaneCommand").mockResolvedValue("bash");
    const marker = path.join(f.root, "claude-ran");
    writeFileSync(path.join(f.bin, "claude"), `#!/bin/sh\n: > ${shellQuote(marker)}\n`, { mode: 0o700 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const staged = await f.launch.command("seat@rig", "claude --resume 'x'", { nodeId: "node-current", runtime: "claude-code", launchWrapper: ["no-such-wrapper", "--"] });
    expect(staged).toBe("printf '%s\\n' 'OpenRig: launch_wrapper unavailable; no agent started.' >&2; false");
    expect(warn).toHaveBeenCalledWith("[seat launch] launch_wrapper unavailable; no agent started.");
    const run = await runStaged(f, staged);
    expect(require("node:fs").existsSync(marker), `claude ran; ${run.stdout}${run.stderr}`).toBe(false);
    expect(run.code, `${run.stdout}${run.stderr}`).not.toBe(0);
  });
  it("classic Claude with launch_wrapper refuses shells where the shim cannot apply", async () => {
    const f = fixture(); loggingWrapper(f);
    for (const shell of ["fish", "ksh", "mksh", "nu"]) {
      vi.spyOn(f.tmux, "getPaneCommand").mockResolvedValue(shell);
      expect(await f.launch.command("seat@rig", "claude --resume 'x'", { nodeId: "node-current", runtime: "claude-code", launchWrapper: ["test-wrapper", "--"] }), shell)
        .toBe("printf '%s\\n' 'OpenRig: launch_wrapper unavailable; no agent started.' >&2; false");
    }
  });
  describe.each(["bash", "zsh"])("classic Claude aliases in %s", shell => {
    it.skipIf(shell === "zsh" && !hasZsh).each(["none", "errexit", "flag", "assignment", "function", "absolute", "command", "env", "invalid-assignment"])("%s wraps an executable file or refuses aliases and functions", async kind => {
      const f = fixture(); const w = loggingWrapper(f);
      vi.spyOn(f.tmux, "getPaneCommand").mockResolvedValue(shell);
      const childLog = path.join(f.root, "claude-args"); const envLog = path.join(f.root, "claude-env");
      const functionLog = path.join(f.root, "function-ran");
      writeFileSync(path.join(f.bin, "claude"), `#!/bin/sh\nprintf '%s\\n' "$@" > ${shellQuote(childLog)}\nprintf '%s' "\${FOO-}" > ${shellQuote(envLog)}\n`, { mode: 0o700 });
      if (kind === "function") writeFileSync(path.join(f.binding.cwd!, "claude"), `#!/bin/sh\n: > ${shellQuote(functionLog)}\n`, { mode: 0o700 });
      writeFileSync(path.join(f.bin, "forward-x=claude"), '#!/bin/sh\nexec "$@"\n', { mode: 0o700 });
      const rc = kind === "flag" ? "alias claude='claude --alias-flag'" : kind === "assignment" ? "alias claude='FOO=1 claude --alias-flag'"
        : kind === "function" ? `claude() { : > ${shellQuote(functionLog)}; }`
        : kind === "absolute" ? `alias claude=${shellQuote(shellQuote(path.join(f.bin, "claude")) + " --alias-flag")}`
        : kind === "command" ? "alias claude='command claude --alias-flag'"
        : kind === "env" ? "alias claude='env FOO=1 claude --alias-flag'"
        : kind === "invalid-assignment" ? "alias claude='forward-x=claude claude --alias-flag'"
        : kind === "errexit" ? "set -e" : "";
      const command = await f.launch.command("seat@rig", "claude --resume 'same-id'", { nodeId: "node-current", runtime: "claude-code", launchWrapper: ["test-wrapper", "--"] });
      const result = await runStaged(f, command, rc, shell);
      if (!["none", "errexit"].includes(kind)) {
        for (const file of [functionLog, childLog, w.log]) expect(existsSync(file), file).toBe(false);
        expect(result.code, result.stderr).not.toBe(0);
        // #3746: the refusal names which it is, and never prints the alias's or function's text.
        expect(result.stderr).toContain(WRAPPED_CLAUDE_LOOKUP_REFUSAL(kind === "function" ? "function" : "alias"));
        expect(result.stderr).not.toContain("launch_wrapper unavailable");
        expect(result.stderr).not.toContain("--alias-flag");
      } else {
        expect(result.code, result.stderr).toBe(0);
        const args = ["--resume", "same-id"];
        expect(w.argv()).toEqual([path.join(f.bin, "claude"), ...args]);
        expect(require("node:fs").readFileSync(childLog, "utf8").trim().split("\n")).toEqual(args);
        expect(require("node:fs").readFileSync(envLog, "utf8")).toBe("");
      }
    });
  });
  // #4488: what the pane shell's `claude` lookup found, written before Claude starts, so the launch's record names
  // the start path the shell used: a shim first on the shell's PATH, or the kind of shell-only command, never its text.
  describe.each(["bash", "zsh"])("classic Claude's lookup record in %s", shell => {
    it.skipIf(shell === "zsh" && !hasZsh).each(["shim", "relative shim", "alias", "alias naming a path", "function", "wrapped shim"] as const)("%s", async kind => {
      const f = fixture(); const w = loggingWrapper(f);
      vi.spyOn(f.tmux, "getPaneCommand").mockResolvedValue(shell);
      const shimBin = path.join(f.root, "shim-bin"); mkdirSync(shimBin);
      const ran = path.join(f.root, "ran");
      writeFileSync(path.join(shimBin, "claude"), `#!/bin/sh\nprintf shim > ${shellQuote(ran)}\n`, { mode: 0o700 });
      writeFileSync(path.join(f.bin, "claude"), `#!/bin/sh\nprintf bin > ${shellQuote(ran)}\n`, { mode: 0o700 });
      // A shim on a relative PATH entry, which bash's `command -v` answers relative to the pane's directory.
      const relativeBin = path.join(f.binding.cwd!, "rel-bin"); mkdirSync(relativeBin);
      writeFileSync(path.join(relativeBin, "claude"), `#!/bin/sh\nprintf shim > ${shellQuote(ran)}\n`, { mode: 0o700 });
      const shim = kind === "relative shim" ? path.join(realpathSync(f.binding.cwd!), "rel-bin", "claude") : path.join(shimBin, "claude");
      const lookup = path.join(f.root, "run", "claude-lookup");
      mkdirSync(path.dirname(lookup));
      // An alias whose text holds a slash is still an alias: its record must say so, or the reader drops it.
      const rc = kind === "alias" ? "alias claude='claude --alias-flag-text'"
        : kind === "alias naming a path" ? `alias claude=${shellQuote(shellQuote(path.join(f.bin, "claude")) + " --alias-flag-text")}`
        : kind === "function" ? `claude() { printf function > ${shellQuote(ran)}; }`
        : kind === "relative shim" ? 'export PATH=rel-bin:"$PATH"'
        : `export PATH=${shellQuote(shimBin)}:"$PATH"`;
      const command = await f.launch.command("seat@rig", "claude --resume 'same-id'", { nodeId: "node-current", runtime: "claude-code",
        claudeLookupFile: lookup, ...(kind === "wrapped shim" ? { launchWrapper: ["test-wrapper", "--"] } : {}) });
      const result = await runStaged(f, command, rc, shell);
      expect(result.code, result.stderr).toBe(0);
      const written = require("node:fs").readFileSync(lookup, "utf8");
      const alias = kind === "alias" || kind === "alias naming a path";
      expect(written).toBe(alias ? "alias\n" : kind === "function" ? "function\n" : `${shim}\n`);
      expect(written).not.toContain("alias-flag-text");
      // The record's reader takes it as the launch does (a later launch keeps the alias, claude-runtime-adapter.test.ts).
      expect(readClassicLookup(lookup)).toEqual(alias ? { kind: "alias" } : kind === "function" ? { kind: "function" }
        : { kind: "path", path: shim });
      // The lookup it wrote is the `claude` that ran.
      expect(require("node:fs").readFileSync(ran, "utf8")).toBe(kind === "function" ? "function" : alias ? "bin" : "shim");
      if (kind === "wrapped shim") expect(w.argv()).toEqual([path.join(shimBin, "claude"), "--resume", "same-id"]);
    });
    it.skipIf(shell === "zsh" && !hasZsh)("an unwritable lookup file doesn't stop the launch", async () => {
      const f = fixture(); vi.spyOn(f.tmux, "getPaneCommand").mockResolvedValue(shell);
      const ran = path.join(f.root, "ran");
      writeFileSync(path.join(f.bin, "claude"), `#!/bin/sh\nprintf bin > ${shellQuote(ran)}\n`, { mode: 0o700 });
      const command = await f.launch.command("seat@rig", "claude --resume 'same-id'", { nodeId: "node-current", runtime: "claude-code",
        claudeLookupFile: path.join(f.root, "no-such-folder", "claude-lookup") });
      const result = await runStaged(f, command, "", shell);
      expect(result.code, result.stderr).toBe(0);
      expect(require("node:fs").readFileSync(ran, "utf8")).toBe("bin");
    });
  });
  // ksh and mksh keep their own launch form (every leading assignment reaches Claude) and record their lookup first.
  // ksh93 answers `command -v` for an alias with its quoted text alone; mksh, as bash does.
  describe.each(["ksh", "mksh"])("classic Claude's lookup record in %s", name => {
    const shell = shellPath(name);
    it.skipIf(!shell).each(["shim", "alias", "alias naming a path", "function"] as const)("%s", async kind => {
      const f = fixture();
      vi.spyOn(f.tmux, "getPaneCommand").mockResolvedValue(name);
      const shimBin = path.join(f.root, "shim-bin"); mkdirSync(shimBin);
      const ran = path.join(f.root, "ran");
      writeFileSync(path.join(shimBin, "claude"), `#!/bin/sh\nprintf shim > ${shellQuote(ran)}\n`, { mode: 0o700 });
      writeFileSync(path.join(f.bin, "claude"), `#!/bin/sh\nprintf bin > ${shellQuote(ran)}\n`, { mode: 0o700 });
      const lookup = path.join(f.root, "run", "claude-lookup");
      mkdirSync(path.dirname(lookup));
      const rc = kind === "alias" ? "alias claude='claude --alias-flag-text'"
        : kind === "alias naming a path" ? `alias claude=${shellQuote(shellQuote(path.join(f.bin, "claude")) + " --alias-flag-text")}`
        : kind === "function" ? `claude() { printf function > ${shellQuote(ran)}; }`
        : `export PATH=${shellQuote(shimBin)}:"$PATH"`;
      const command = await f.launch.command("seat@rig", "claude --resume 'same-id'", { nodeId: "node-current", runtime: "claude-code", claudeLookupFile: lookup });
      const result = await runStaged(f, command, rc, shell!);
      expect(result.code, result.stderr).toBe(0);
      const alias = kind === "alias" || kind === "alias naming a path";
      expect(readClassicLookup(lookup)).toEqual(alias ? { kind: "alias" } : kind === "function" ? { kind: "function" }
        : { kind: "path", path: path.join(shimBin, "claude") });
      expect(require("node:fs").readFileSync(lookup, "utf8")).not.toContain("alias-flag-text");
      expect(require("node:fs").readFileSync(ran, "utf8")).toBe(kind === "function" ? "function" : alias ? "bin" : "shim");
    });
  });
  it("unwrapped classic Claude keeps alias flags and environment assignments", async () => {
    const f = fixture(); vi.spyOn(f.tmux, "getPaneCommand").mockResolvedValue("bash");
    writeFileSync(path.join(f.bin, "claude"), '#!/bin/sh\nprintf "%s\\n" "$FOO" "$@"\n', { mode: 0o700 });
    const command = await f.launch.command("seat@rig", "claude --resume 'same-id'", { nodeId: "node-current", runtime: "claude-code" });
    const result = await runStaged(f, command, "alias claude='FOO=keep claude --alias-flag'");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n").slice(-4)).toEqual(["keep", "--alias-flag", "--resume", "same-id"]);
  });
  it("a pinned classic Claude continuation puts the wrapper in front of the pinned executable", async () => {
    const f = fixture(); const w = loggingWrapper(f);
    const pinned = path.join(f.root, "pinned-claude");
    rmSync(path.join(f.bin, "claude"));
    writeFileSync(pinned, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const adapter = new ClaudeCodeAdapter({ tmux: f.tmux, fsOps: f.fsOps, seatLaunchEnvironment: f.launch, sleep: async () => {} });
    vi.spyOn(adapter as any, "verifyResumeLaunch").mockResolvedValue({ ok: true });
    const result = await adapter.launchHarness({ ...f.binding, claudeExecutable: pinned, launchWrapper: ["test-wrapper", "--"] } as NodeBinding, { name: "seat", resumeToken: "old-id" });
    expect(result.ok).toBe(true);
    expect(f.commands[0]).toContain(`exec ${shellQuote(path.join(f.bin, "test-wrapper"))} '--' ${shellQuote(pinned)} `);
    const run = await runStaged(f, f.commands[0]!);
    expect(run.code, run.stderr).toBe(0);
    expect(w.argv()[0]).toBe(pinned);
    expect(w.argv()).toEqual(expect.arrayContaining(["--resume", "old-id"]));
  });
  it.each(["identity", "shell"])("a pinned wrapped Claude refuses an unavailable %s environment", async kind => {
    const f = fixture(); const w = loggingWrapper(f);
    const pinned = path.join(f.root, "pinned-claude"); const marker = path.join(f.root, "claude-ran");
    writeFileSync(pinned, `#!/bin/sh\n: > ${shellQuote(marker)}\n`, { mode: 0o700 });
    if (kind === "identity") f.identity.OPENRIG_NODE_ID = "other-node";
    else vi.spyOn(f.tmux, "getPaneCommand").mockResolvedValue("fish");
    const adapter = new ClaudeCodeAdapter({ tmux: f.tmux, fsOps: f.fsOps, seatLaunchEnvironment: f.launch, sleep: async () => {} });
    await adapter.launchHarness({ ...f.binding, claudeExecutable: pinned, launchWrapper: ["test-wrapper", "--"] }, { name: "seat" });
    const run = await runStaged(f, f.commands[0]!);
    expect(existsSync(marker)).toBe(false); expect(existsSync(w.log)).toBe(false);
    expect(run.code, run.stderr).not.toBe(0);
    expect(run.stderr).toContain("launch_wrapper unavailable; no agent started.");
  });
  it("unwrapped classic Claude is byte-identical, and an empty launch_wrapper is the same as none", async () => {
    const f = fixture(); vi.spyOn(f.tmux, "getPaneCommand").mockResolvedValue("bash");
    const base = await f.launch.command("seat@rig", "claude --resume 'x'", { nodeId: "node-current", runtime: "claude-code" });
    expect(await f.launch.command("seat@rig", "claude --resume 'x'", { nodeId: "node-current", runtime: "claude-code", launchWrapper: [] })).toBe(base);
    expect(base.split("\n").slice(0, 5)).toEqual([
      'if _openrig_claude_executable=$(command -v claude) && [ -f "$_openrig_claude_executable" ] && [ -x "$_openrig_claude_executable" ]; then',
      '  case "$_openrig_claude_executable" in',
      "    */*) eval 'claude() { exec \"$_openrig_claude_executable\" \"$@\"; }' ;;",
      '  esac',
      'fi',
    ]);
  });
  it("legacy ClaudeResumeAdapter with launchWrapper hands the wrapper the real claude executable and the resume args", async () => {
    const f = fixture();
    const w = loggingWrapper(f);
    writeFileSync(path.join(f.bin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const adapter = new ClaudeResumeAdapter(f.tmux, { seatLaunchEnvironment: f.launch });
    vi.spyOn(adapter as any, "verifyResume").mockResolvedValue({ ok: true });
    const args = [f.binding.cwd, undefined, undefined, undefined, "node-current"] as const;
    expect((await adapter.resume("seat@rig", "claude_id", "native-id", ...args, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, ["test-wrapper", "--"])).ok).toBe(true);
    const run = await runStaged(f, f.commands[0]!);
    expect(run.code, run.stderr).toBe(0);
    expect(w.argv()[0]).toBe(path.join(f.bin, "claude"));
    expect(w.argv()).toEqual(expect.arrayContaining(["--resume", "native-id"]));
    // No seat launch environment: the wrapper cannot be applied, so nothing is typed.
    const bare = new ClaudeResumeAdapter(f.tmux, {});
    const sent = f.commands.length;
    const refused = await bare.resume("seat@rig", "claude_id", "native-id", ...args, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, ["test-wrapper", "--"]);
    expect(refused).toMatchObject({ ok: false, code: "resume_failed" });
    expect(f.commands).toHaveLength(sent);
  });
  it.each(["classic", "managed"] as const)("%s Claude never starts when its resolved wrapper disappears or cannot exec at spawn time", async mode => {
    const f = fixture(); loggingWrapper(f);
    const marker = path.join(f.root, "claude-ran");
    writeFileSync(path.join(f.bin, "claude"), `#!/bin/sh\nif [ "$1" = --help ]; then printf '%s\\n' '--permission-mode <mode> (choices: "auto", "default")'; else : > ${shellQuote(marker)}; fi\n`, { mode: 0o700 });
    let command: string;
    if (mode === "managed") {
      const db = new Database(":memory:"); cleanup.push(() => { db.close(); });
      db.exec("CREATE TABLE nodes(id TEXT,runtime TEXT,cwd TEXT); CREATE TABLE bindings(id TEXT,node_id TEXT,tmux_session TEXT,tmux_pane TEXT); CREATE TABLE occupant_tenures(node_id TEXT,generation_uuid TEXT,generation_ordinal INTEGER)");
      db.prepare("INSERT INTO nodes VALUES ('node-current','claude-code',?)").run(f.binding.cwd);
      db.exec("INSERT INTO bindings VALUES ('b','node-current','seat@rig','%1'); INSERT INTO occupant_tenures VALUES ('node-current','current-generation',1)");
      command = (await new ClaudeManagedLaunch(db, f.env, {}).prepare({ nodeId: "node-current", launchWrapper: ["test-wrapper", "--"] }, "auto")).command(["--resume", "same-id"]);
    } else command = await f.launch.command("seat@rig", "claude --resume 'same-id'", { nodeId: "node-current", runtime: "claude-code", launchWrapper: ["test-wrapper", "--"] });
    const wrapper = path.join(f.bin, "test-wrapper");
    for (const failure of ["missing", "not-executable", "bad-interpreter"]) {
      if (failure === "missing") rmSync(wrapper);
      else {
        writeFileSync(wrapper, failure === "bad-interpreter" ? "#!/openrig-missing-interpreter\n" : "#!/bin/sh\nexec \"$@\"\n");
        chmodSync(wrapper, failure === "not-executable" ? 0o600 : 0o700);
      }
      const run = await runStaged(f, command);
      expect(require("node:fs").existsSync(marker), `${failure}: Claude ran; ${run.stdout}${run.stderr}`).toBe(false);
      expect(run.code, `${failure}: ${run.stdout}${run.stderr}`).not.toBe(0);
    }
  });
  it("in-place launchShell hint validates the target execution shell when the pane foreground is codex/node and throws on refusal without leaking env values", async () => {
    const f = fixture();
    f.identity.OPENRIG_RUNTIME = "codex";
    const getPaneCommand = vi.spyOn(f.tmux, "getPaneCommand").mockResolvedValue("codex");
    writeFileSync(path.join(f.bin, "test-wrapper"), "#!/bin/sh\nexec \"$@\"\n", { mode: 0o700 });
    const wrapper = ["test-wrapper", "sandbox", "--profile=dev team", "--"];

    // 1. With launchShell: "bash" (or "/bin/zsh") and a wrapper while foreground is codex, returns the wrapped command without probing pane foreground.
    const wrapped = await f.launch.command("seat@rig", "codex -s workspace-write resume 'native-id'", {
      codexCwd: f.binding.cwd,
      runtime: "codex",
      launchWrapper: wrapper,
      launchShell: "bash",
    });
    expect(wrapped).toContain(`${shellQuote(path.join(f.bin, "test-wrapper"))} 'sandbox' '--profile=dev team' '--' ${shellQuote(path.join(f.bin, "codex"))} -s workspace-write resume 'native-id'`);
    expect(getPaneCommand).not.toHaveBeenCalled();

    // 2. With launchShell: "fish" or "nu", rejects with fixed message and no env values.
    for (const badShell of ["fish", "/usr/bin/fish", "nu", ""] as const) {
      let caught: Error | undefined;
      try {
        await f.launch.command("seat@rig", "codex -s workspace-write resume 'native-id'", {
          codexCwd: f.binding.cwd,
          runtime: "codex",
          launchWrapper: wrapper,
          launchShell: badShell,
        });
      } catch (err) {
        caught = err as Error;
      }
      expect(caught?.message).toBe("launch_wrapper unavailable; no agent started.");
      expect(caught?.message).not.toContain(f.env.OPENRIG_ACTIVITY_HOOK_TOKEN);
      expect(caught?.message).not.toContain(f.env.ANTHROPIC_API_KEY);
    }

    // 3. Without launchShell hint, a wrapper when getPaneCommand returns "codex" or "node" still returns the printf...false string (normal guard unchanged).
    for (const fg of ["codex", "node"] as const) {
      getPaneCommand.mockResolvedValueOnce(fg);
      const noHintWrapped = await f.launch.command("seat@rig", "codex -s workspace-write resume 'native-id'", {
        codexCwd: f.binding.cwd,
        runtime: "codex",
        launchWrapper: wrapper,
      });
      expect(noHintWrapped).toBe("printf '%s\\n' 'OpenRig: launch_wrapper unavailable; no agent started.' >&2; false");
    }

    // 4. Unwrapped with getPaneCommand returning "codex" is unchanged.
    getPaneCommand.mockResolvedValueOnce("codex");
    const unwrapped = await f.launch.command("seat@rig", "codex -s workspace-write resume 'native-id'", {
      codexCwd: f.binding.cwd,
      runtime: "codex",
    });
    expect(unwrapped).toContain(`${shellQuote(path.join(f.bin, "codex"))} -s workspace-write resume 'native-id'`);
    expect(unwrapped).not.toContain("test-wrapper");
  });

  it("resolveLaunchWrapperArgv and SeatLaunchEnvironment.resolveLaunchWrapper use daemonCwd (not codexCwd) as the single PATH authority and reject Pi shell prefixing", async () => {
    const f = fixture();
    f.identity.OPENRIG_RUNTIME = "codex";
    vi.spyOn(f.tmux, "getPaneCommand").mockResolvedValue("bash");

    const daemonRelBin = path.join(f.root, "rel-wrapper-bin");
    const seatRelBin = path.join(f.binding.cwd, "rel-wrapper-bin");
    mkdirSync(daemonRelBin, { recursive: true });
    mkdirSync(seatRelBin, { recursive: true });
    const daemonWrapper = path.join(daemonRelBin, "rel-wrapper");
    const seatWrapper = path.join(seatRelBin, "rel-wrapper");
    writeFileSync(daemonWrapper, "#!/bin/sh\nexec \"$@\"\n", { mode: 0o700 });
    writeFileSync(seatWrapper, "#!/bin/sh\necho wrong-seat-cwd-wrapper >&2; exit 95\n", { mode: 0o700 });
    writeFileSync(path.join(f.binding.cwd, "rel-wrapper-bin", "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });

    f.env.PATH = `rel-wrapper-bin:${f.bin}:/usr/bin:/bin`;
    const wrapper = ["rel-wrapper", "arg 1", "--"];

    expect(resolveLaunchWrapperArgv(wrapper, f.env.PATH, f.root)).toEqual([daemonWrapper, "arg 1", "--"]);
    expect(f.launch.resolveLaunchWrapper(wrapper)).toEqual([daemonWrapper, "arg 1", "--"]);

    const codexCmd = await f.launch.command("seat@rig", "codex --no-daemon", {
      codexCwd: f.binding.cwd,
      runtime: "codex",
      launchWrapper: wrapper,
    });
    expect(codexCmd).toContain(`${shellQuote(daemonWrapper)} 'arg 1' '--'`);
    expect(codexCmd).not.toContain(seatWrapper);

    // Passing launchWrapper to SeatLaunchEnvironment.command for runtime "pi" fails closed so shell prefixing cannot re-enter.
    const piRefusal = await f.launch.command("seat@rig", "node '/runner.js'", {
      runtime: "pi",
      launchWrapper: wrapper,
    });
    expect(piRefusal).toBe("printf '%s\\n' 'OpenRig: launch_wrapper unavailable; no agent started.' >&2; false");
  });
});
