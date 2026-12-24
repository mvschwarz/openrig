// #3766 slice 03 — the installed version a Claude seat's in-place restart picks up, on a real pane. A REAL tmux server on
// a private -L socket (and a private TMUX_TMPDIR), stub Claude installations whose `--version` the test controls, the
// REAL ClaudeCodeAdapter and production routes, and the default process readers (macOS: ps, KERN_PROCARGS2, lsof).
//
// The installations, laid out as the real ones are:
// - npm: `npm/bin/claude` links to `…/@anthropic-ai/claude-code/cli.js`, a node script (`#!/usr/bin/env node`), which
//   npm replaces in place on an update;
// - native: `native/bin/claude` is a symlink to `native/versions/<version>`, a compiled stub, repointed on an update while
//   the old version's file stays;
// - a custom wrapper: a shell script that execs one pinned version.
// Each stub appends what it was run for to calls.log (its version and `--version`, or `run`), so the test can tell which
// installation anything ran, the daemon's version reads included.
//
// The first launch is typed into the pane; then the StartupOrchestrator's own launch recorder (`recordClaudeLaunch`, the
// one every startNode path calls after a Claude launch) records it, reading the pane's process natively. Startup's other
// steps aren't run here; dev-core's unit tests cover that startNode calls it.
import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { makeNativeTmuxDir } from "./helpers/native-tmux-dir.js";

const pexec = promisify(execFile);
const SOCK = `openrig-claude-version-${process.pid}`;
const root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-claude-version-native-")));
// Not under root, which can be too deep for a socket path: under an inherited TMUX_TMPDIR when the socket fits there
// (the macOS CI sandbox takes sockets only under its own root), else under /tmp (#4258). mkdtemp makes it 0700.
const tmuxDir = makeNativeTmuxDir(SOCK);
const cleanEnv: NodeJS.ProcessEnv = { ...process.env, TMUX_TMPDIR: tmuxDir };
delete cleanEnv.TMUX;
delete cleanEnv.TMUX_PANE;
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const exec = async (cmd: string): Promise<string> => {
  const safe = cmd.startsWith("tmux ") ? `tmux -L ${SOCK} ${cmd.slice(5)}` : cmd;
  const { stdout } = await pexec("sh", ["-c", safe], { env: cleanEnv });
  return stdout;
};
const tmux = (args: string) => exec(`tmux ${args}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Per run: this file finds and stops its own Claudes by this conversation id, so two runs at once never touch each
 *  other's. */
const TOKEN = `3766c0de-0000-4000-8000-${randomBytes(6).toString("hex")}`;

function available(): boolean {
  try {
    execFileSync("sh", ["-c", "command -v tmux && command -v cc && command -v ps"], { env: cleanEnv, stdio: "ignore" });
    return process.platform === "darwin" || fs.existsSync("/proc/self/environ");
  } catch { return false; }
}

const HELP = [
  "Usage: claude [options] [command] [prompt]", "", "Options:",
  "  -d, --debug [filter]            Enable debug mode",
  "  --model <model>                 Model for the current session",
  "  --effort <level>                Effort level for the current session",
  "  --permission-mode <mode>        Permission mode to use for the session",
  "  --dangerously-skip-permissions  Bypass all permission checks",
  "  --settings <file-or-json>       Path to a settings JSON file or a JSON string",
  "  --add-dir <directories...>      Additional directories to allow tool access to",
  "  -n, --name <name>               A name for this session",
  "  -r, --resume [value]            Resume a conversation by session ID",
  "  -v, --version                   Output the version number",
  "  -h, --help                      Display help for command", "",
];
const calls = nodePath.join(root, "calls.log");
/** While this file exists, every stub's --version prints nothing and fails: an unreadable version. */
const broken = nodePath.join(root, "version-unreadable");

const STUB_C = `
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <signal.h>
#include <unistd.h>
static void bye(int s) { (void)s; _exit(0); }
static void note(const char *what) { FILE *f = fopen("${calls}", "a"); if (f) { fprintf(f, "%s %s\\n", VERSION, what); fclose(f); } }
int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "--version") == 0) { note("--version"); if (access("${broken}", F_OK) == 0) return 3; printf("%s (Claude Code)\\n", VERSION); return 0; }
  if (argc > 1 && strcmp(argv[1], "--help") == 0) { fputs("${HELP.join("\\n")}", stdout); return 0; }
  note("run");
  signal(SIGTERM, bye);
  const char *conversation = "?";
  for (int i = 1; i + 1 < argc; i++) if (strcmp(argv[i], "--resume") == 0 || strcmp(argv[i], "-r") == 0) conversation = argv[i + 1];
  printf("\\xe2\\x95\\xad\\xe2\\x94\\x80\\xe2\\x94\\x80\\xe2\\x94\\x80\\n Claude Code v%s\\nstub conversation %s pid %d version %s\\n", VERSION, conversation, (int)getpid(), VERSION);
  printf("\\xe2\\x94\\x80\\xe2\\x94\\x80\\xe2\\x94\\x80\\n\\xe2\\x9d\\xaf \\n\\xe2\\x94\\x80\\xe2\\x94\\x80\\xe2\\x94\\x80\\n");
  fflush(stdout);
  for (;;) pause();
}
`;
const npmCli = (version: string) => `#!/usr/bin/env node
const fs = require("fs");
const VERSION = ${JSON.stringify(version)};
const note = (what) => fs.appendFileSync(${JSON.stringify(calls)}, VERSION + " " + what + "\\n");
const args = process.argv.slice(2);
if (args[0] === "--version") { note("--version"); if (fs.existsSync(${JSON.stringify(broken)})) process.exit(3); console.log(VERSION + " (Claude Code)"); process.exit(0); }
if (args[0] === "--help") { process.stdout.write(${JSON.stringify(HELP.join("\n"))}); process.exit(0); }
note("run");
const at = args.findIndex((a) => a === "--resume" || a === "-r");
process.stdout.write("\\u256d\\u2500\\u2500\\u2500\\n Claude Code v" + VERSION + "\\nstub conversation " + (at >= 0 ? args[at + 1] : "?") + " pid " + process.pid + " version " + VERSION + "\\n\\u2500\\u2500\\u2500\\n\\u276f \\n\\u2500\\u2500\\u2500\\n");
setInterval(() => {}, 1 << 30);
`;

const work = nodePath.join(root, "work");
const configDir = nodePath.join(root, "claude-config");
const toolBin = nodePath.join(root, "tool-bin"); // node (for npm's shebang) and a no-op rig
/** The native installer's layout under the run's own HOME: versions in ~/.local/share/claude/versions, the launcher a
 *  symlink in ~/.local/bin (that layout is how OpenRig recognises a Claude running as its version file). */
const native = nodePath.join(root, ".local", "share", "claude");
const nativeBin = nodePath.join(root, ".local", "bin");
const npm = nodePath.join(root, "npm");
const npmPackage = nodePath.join(npm, "lib", "node_modules", "@anthropic-ai", "claude-code");
const npmScript = nodePath.join(npmPackage, "cli.js");
/** An npm install whose bin is a native `claude` (npm replaces the file at the same path on an update). */
const npmBinary = nodePath.join(npmPackage, "bin", "claude");
const wrapper = nodePath.join(root, "wrap", "bin", "claude");
/** The Claude a custom wrapper pins: a kept copy of 2.1.300, named claude as an executable Claude is. */
const pinned = nodePath.join(root, "pinned-2.1.300", "claude");
function writeWrapper(): void {
  buildStub(pinned, "2.1.300");
  fs.mkdirSync(nodePath.dirname(wrapper), { recursive: true });
  fs.writeFileSync(wrapper, `#!/bin/sh\necho "wrapper $1" >> ${q(calls)}\nexec ${q(pinned)} "$@"\n`, { mode: 0o755 });
}
/** Another installation, first on the daemon's PATH and on no seat's: nothing should run it. */
const daemonInstall = nodePath.join(root, "daemon-install");
const sessions: string[] = [];
let savedPath: string | undefined;

function buildStub(output: string, version: string): void {
  fs.mkdirSync(nodePath.dirname(output), { recursive: true });
  const source = nodePath.join(root, "claude.c");
  fs.writeFileSync(source, STUB_C);
  execFileSync("cc", [`-DVERSION="${version}"`, "-o", `${output}.new`, source], { env: cleanEnv });
  fs.renameSync(`${output}.new`, output);
}
/** Point a symlink somewhere new in one step, as an installer's update does. */
function repoint(link: string, target: string): void {
  fs.symlinkSync(target, `${link}.new`);
  fs.renameSync(`${link}.new`, link);
}
/** npm's in-place replacement: a new file renamed over the old path. */
function writeNpm(version: string): void {
  fs.mkdirSync(nodePath.dirname(npmScript), { recursive: true });
  fs.writeFileSync(`${npmScript}.new`, npmCli(version), { mode: 0o755 });
  fs.renameSync(`${npmScript}.new`, npmScript);
}
const callLines = () => fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) : [];

type Row = { pid: number; ppid: number; args: string };
function processTable(): Row[] {
  return execFileSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,args="], { env: cleanEnv, encoding: "utf8" }).split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), args: m[3]! }] : [];
  });
}
/** This file's running Claudes: every stub runs with `--resume TOKEN`. */
const claudes = () => processTable().filter((row) => row.args.includes(`--resume ${TOKEN}`) && !row.args.startsWith("tmux"));
const argsOf = (pid: number) => processTable().find((row) => row.pid === pid)?.args ?? null;
/** Waits until ps shows a process started now in a later second than every write before this call. ps start times have
 *  whole seconds, and Linux's are derived from the boot time, which can trail the wall clock by a second or more (1.8 s
 *  in a container, enough to fail a fixed one-second wait on CI, #4258). */
async function pastWritesInPs(): Promise<void> {
  const writes = Math.floor(Date.now() / 1000);
  for (let i = 0; i < 50; i++) {
    const probe = spawn("sleep", ["5"], { env: cleanEnv, stdio: "ignore" });
    try {
      const lstart = execFileSync("ps", ["-o", "lstart=", "-p", String(probe.pid)], { env: { ...cleanEnv, LC_ALL: "C" }, encoding: "utf8" });
      if (Math.floor(Date.parse(lstart.trim()) / 1000) > writes) return;
    } finally { probe.kill("SIGKILL"); }
    await sleep(200);
  }
  throw new Error("ps never showed a process started after the stubs' writes");
}
function killOwn(): void {
  for (const row of claudes()) { try { process.kill(row.pid, "SIGKILL"); } catch { /* gone */ } }
}

beforeAll(() => {
  if (!available()) return;
  for (const dir of [work, configDir, toolBin]) fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(process.execPath, nodePath.join(toolBin, "node"));
  fs.writeFileSync(nodePath.join(toolBin, "rig"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  buildStub(nodePath.join(daemonInstall, "claude"), "9.9.9");
  // The daemon's own PATH leads with another installation: a version read or launcher lookup on it would run 9.9.9.
  savedPath = process.env.PATH;
  process.env.PATH = `${daemonInstall}:${process.env.PATH ?? ""}`;
});

afterAll(async () => {
  if (savedPath !== undefined) process.env.PATH = savedPath;
  await tmux("kill-server").catch(() => {}); // -L: this file's private server only (see exec)
  killOwn();
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(tmuxDir, { recursive: true, force: true });
});

describe.runIf(available())("Claude installed version, native (private tmux socket, stub installations)", { concurrent: false }, () => {
  async function setup(name: string, opts: { seatPath: string; command: string;
    /** What the launch reports it ran, as a launch naming its executable (managed, or a recorded launch path) does. */
    launchedExecutable?: { path: string; isScript: boolean; launcher?: string };
    /** --version can't be read while the launch is recorded. */
    unreadableAtLaunch?: boolean }) {
    for (const session of sessions) await tmux(`kill-session -t ${q(session)}`).catch(() => {});
    killOwn();
    for (let i = 0; i < 50 && claudes().length > 0; i++) await sleep(100);
    expect(claudes(), "no Claude left from an earlier case").toEqual([]);
    fs.rmSync(broken, { force: true });
    fs.rmSync(calls, { force: true });
    const resolved = execFileSync("/bin/sh", ["-c", "command -v claude"], { env: { PATH: opts.seatPath }, encoding: "utf8" }).trim();
    expect(resolved.startsWith(root), `the seat's claude is one of this file's installations (${resolved})`).toBe(true);

    const seat = `dev-claude@${name}-rig`;
    sessions.push(seat);
    const db = createFullTestDb();
    const realTmux = new TmuxAdapter(exec);
    const seatLaunchEnvironment = new SeatLaunchEnvironment(realTmux, { PATH: opts.seatPath, OPENRIG_HOME: root }, work, nodePath.join(toolBin, "rig"));
    const adapter = new ClaudeCodeAdapter({ tmux: realTmux, seatLaunchEnvironment, stateDir: root,
      fsOps: { readFile: (p) => fs.readFileSync(p, "utf8"), writeFile: () => {}, exists: (p) => fs.existsSync(p), mkdirp: () => {}, homedir: root } });
    const setupApp = createTestApp(db, { tmux: realTmux, adapters: { "claude-code": adapter },
      appDeps: { seatActivityService: { getSeatState: () => ({ seatNodeId: "", activity: "idle-at-prompt", needsInput: { count: 0, reason: null },
        needsInputEvidence: null, decidedBy: null, seq: 1, changedAt: "", rungs: [], lastSwap: null }) } as never } });
    const rig = setupApp.rigRepo.createRig(seat.split("@")[1]!);
    const node = setupApp.rigRepo.addNode(rig.id, "dev.claude", { runtime: "claude-code", cwd: work });
    const session = setupApp.sessionRegistry.registerSession(node.id, seat);
    setupApp.sessionRegistry.updateStatus(session.id, "running");
    setupApp.sessionRegistry.updateResumeToken(session.id, "claude_id", TOKEN, "scrape");

    const seatEnv = { PATH: opts.seatPath, HOME: root, CLAUDE_CONFIG_DIR: configDir, TERM: "screen" };
    const envFlags = Object.entries(seatEnv).map(([k, v]) => `-e ${q(`${k}=${v}`)}`).join(" ");
    // A login-free zsh where there is one (macOS panes usually run it), else sh: Linux CI runners have no zsh (#4258).
    const shell = fs.existsSync("/bin/zsh") ? ["/bin/zsh", "-f"] : ["/bin/sh"];
    const cleanStart = ["env", "-i", ...Object.entries(seatEnv).map(([k, v]) => `${k}=${v}`), ...shell];
    await tmux(`-f /dev/null new-session -d -s ${q(seat)} -x 120 -y 30 -c ${q(work)} ${envFlags} ${cleanStart.map(q).join(" ")}`);
    await sleep(300);
    const pane = (await tmux(`list-panes -t ${q(seat)} -F '#{pane_id}'`).catch((error: unknown) => {
      throw new Error(`the seat's session exited at once (its shell: ${shell.join(" ")}): ${String(error)}`);
    })).trim();
    setupApp.sessionRegistry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: seat, tmuxPane: pane });
    // A launch in the same ps second as its file's last write can't be shown to run it unchanged, and its version is then
    // recorded unknown (the record's own rule).
    await pastWritesInPs();
    const sent = await realTmux.sendShellCommand(seat, `exec ${opts.command} --model stub-model --name ${q(seat)} --resume ${TOKEN}`);
    if (!sent.ok) throw new Error(sent.message);
    for (let i = 0; i < 200 && claudes().length === 0; i++) await sleep(100); // a new binary's first exec can be slow on macOS
    await sleep(500);
    if (claudes().length !== 1) {
      const strip = (t: string) => t.replaceAll(root, "<root>");
      throw new Error(`one Claude, started in the pane: ${JSON.stringify(claudes().map((r) => ({ ...r, args: strip(r.args) })))}; pane: ${strip(await tmux(`capture-pane -p -t ${q(pane)} -S -40`))}`);
    }
    const [first] = claudes();

    // The launch's record, by the startup path's own recorder.
    if (opts.unreadableAtLaunch) fs.writeFileSync(broken, "");
    await (setupApp.startupOrchestrator as unknown as { recordClaudeLaunch(sessionId: string, target: string, cwd: string,
      launched: unknown): Promise<void> }).recordClaudeLaunch(session.id, pane, work, opts.launchedExecutable);
    fs.rmSync(broken, { force: true });
    const record = () => setupApp.sessionRegistry.claudeLaunch(session.id);
    const post = async (route: string, body: Record<string, unknown> = {}) => {
      const res = await setupApp.app.request(`/api/seat/${route}/${encodeURIComponent(seat)}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() as Record<string, any> };
    };
    const screen = async () => tmux(`capture-pane -p -t ${q(pane)} -S -300`);
    const recordLaunch = (launched: unknown) => (setupApp.startupOrchestrator as unknown as { recordClaudeLaunch(sessionId: string, target: string, cwd: string,
      launched: unknown): Promise<void> }).recordClaudeLaunch(session.id, pane, work, launched);
    return { first: first!, record, recordLaunch, post, screen, db, sessionId: session.id, pane, seat, nodeId: node.id, adapter, app: setupApp };
  }

  /** Plan, run with its fingerprint (and `restartAnyway` when asked), and the one Claude after. */
  async function restart(post: Awaited<ReturnType<typeof setup>>["post"], restartAnyway = false) {
    const plan = await post("restart-plan");
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    const run = await post("restart", { reason: "native installed version", fingerprint: plan.body.fingerprint, ...(restartAnyway ? { restartAnyway } : {}) });
    expect(run.status, JSON.stringify(run.body)).toBe(200);
    return { plan: plan.body, run: run.body };
  }

  it("npm-style: the installed claude replaced in place after the launch — running-before is the launch's, target the new file's, observed-after the replacement's", async () => {
    buildStub(npmBinary, "2.1.300");
    const link = nodePath.join(npm, "bin", "claude");
    fs.mkdirSync(nodePath.dirname(link), { recursive: true });
    fs.rmSync(link, { force: true });
    fs.symlinkSync("../lib/node_modules/@anthropic-ai/claude-code/bin/claude", link);
    const { first, record, post, screen } = await setup("npm", { seatPath: `${nodePath.join(npm, "bin")}:${toolBin}:/usr/bin:/bin`, command: "claude" });
    expect(record(), "recorded at the launch").toMatchObject({ pid: first.pid, launcher: link, executable: npmBinary, version: "2.1.300", by: "startup" });
    const inodeBefore = fs.statSync(npmBinary).ino;

    buildStub(npmBinary, "2.1.301"); // the update, while 2.1.300 runs: a new file at the same path
    expect(fs.statSync(npmBinary).ino).not.toBe(inodeBefore);
    const { plan, run } = await restart(post);
    expect(plan, JSON.stringify(plan)).toMatchObject({ launcher: { launcher: link, retained: true, target: npmBinary },
      versions: { runningBefore: { value: "2.1.300" }, target: { executable: npmBinary, value: "2.1.301" } }, change: { applies: true, unknown: [] } });
    expect(plan.versions.runningBefore.detail).toContain("read at this Claude's launch");
    expect(plan.change.reasons.join(" | ")).toContain("2.1.300 → 2.1.301");
    expect(run, JSON.stringify(run)).toMatchObject({ ok: true, outcome: "restarted", versions: { observedAfter: { value: "2.1.301" } } });
    const [replacement] = claudes();
    expect(replacement!.pid).toBe(run.newProcess.pid);
    expect(await screen(), "the replacement itself says it is 2.1.301").toContain(`pid ${replacement!.pid} version 2.1.301`);
    expect(record(), "the relaunch's own record").toMatchObject({ pid: replacement!.pid, version: "2.1.301", by: "restart_in_place" });
    const verify = await post("restart-verify", {});
    expect(verify.body, JSON.stringify(verify.body)).toMatchObject({ ok: true, versions: { target: "2.1.301", observedAfter: { value: "2.1.301" } } });
    expect(callLines().filter((line) => line.startsWith("9.9.9")), "the daemon's own installation was never run").toEqual([]);
  }, 90_000);

  it("npm's node-run cli.js (observation only): what the launch records and what the plan answers", async () => {
    writeNpm("2.1.300");
    // npm's Claude names its process `claude`, which replaces its command line: the process runs node, and the script node
    // runs can no longer be read from it. This stub does so once the launch is up (the marker), as a running one is. Linux
    // also renames the process, which is the name tmux reports for the pane; macOS keeps `node` there.
    const titled = nodePath.join(root, "npm-title-now");
    fs.writeFileSync(npmScript, npmCli("2.1.300").replace('const fs = require("fs");',
      `const fs = require("fs");\nsetInterval(() => { if (fs.existsSync(${JSON.stringify(titled)})) process.title = "claude"; }, 50);`), { mode: 0o755 });
    const link = nodePath.join(npm, "bin", "claude");
    fs.mkdirSync(nodePath.dirname(link), { recursive: true });
    fs.rmSync(link, { force: true });
    fs.symlinkSync("../lib/node_modules/@anthropic-ai/claude-code/cli.js", link);
    const ctx = await setup("npm-node", { seatPath: `${nodePath.join(npm, "bin")}:${toolBin}:/usr/bin:/bin`, command: "claude" });
    const { first, record, post } = ctx;
    const plan = await post("restart-plan");
    fs.writeFileSync(nodePath.join(process.env["QA_DUMP"] ?? root, "npm-node.json"), JSON.stringify({ argv01: first.args.split(" ").slice(0, 2).map((a) => a.replace(root, "<root>")),
      record: record(), planStatus: plan.status, planCode: plan.body.code ?? null, planMessage: plan.body.message ?? null }, null, 1));
    expect(plan.status).toBeGreaterThanOrEqual(200);
    // The pane shell's `claude` was an alias: the file it runs is node's script, which its command line no longer names, so
    // the record names no file and no version, with a note, never node's own version.
    fs.writeFileSync(titled, "");
    await new Promise((resolve) => setTimeout(resolve, 500));
    const lookup = nodePath.join(root, "run", "claude-lookup", "npm-node");
    fs.mkdirSync(nodePath.dirname(lookup), { recursive: true });
    fs.writeFileSync(lookup, "alias\n");
    await (ctx.app.startupOrchestrator as unknown as { recordClaudeLaunch(sessionId: string, target: string, cwd: string, launched: unknown,
      pinned: unknown, freshToken: unknown, lookupFile: string): Promise<void> }).recordClaudeLaunch(ctx.sessionId, ctx.pane, work, undefined, undefined, undefined, lookup);
    if (process.platform === "darwin") {
      // macOS: tmux reports the pane as `node`, and the pane identity check doesn't take a bare Node for Claude, so a classic
      // launch of npm's Claude records nothing, as before; its next launch looks `claude` up again.
      expect(record(), JSON.stringify(record())).toBeNull();
      return;
    }
    expect(record(), JSON.stringify(record())).toMatchObject({ pid: first.pid, paneShell: "alias", executable: null, version: null,
      versionNote: expect.any(String) });
  }, 90_000);

  it("native: the launcher symlink repointed to a new version while the old file stays — the relaunch runs the new one", async () => {
    const v300 = nodePath.join(native, "versions", "2.1.300");
    const v301 = nodePath.join(native, "versions", "2.1.301");
    const link = nodePath.join(nativeBin, "claude");
    buildStub(v300, "2.1.300");
    fs.mkdirSync(nodePath.dirname(link), { recursive: true });
    fs.rmSync(link, { force: true });
    fs.symlinkSync(v300, link);
    const { first, record, post, screen } = await setup("native", { seatPath: `${nativeBin}:${toolBin}:/usr/bin:/bin`, command: "claude" });
    expect(record()).toMatchObject({ pid: first.pid, launcher: link, executable: v300, version: "2.1.300", launcherHow: "the launch typed `claude`, looked up on its own PATH" });

    buildStub(v301, "2.1.301");
    repoint(link, v301);
    expect(fs.existsSync(v300), "the old version's file stays").toBe(true);
    const { plan, run } = await restart(post);
    expect(plan, JSON.stringify(plan)).toMatchObject({ launcher: { launcher: link, retained: true, target: v301 },
      versions: { runningBefore: { value: "2.1.300" }, target: { executable: v301, value: "2.1.301" } }, change: { applies: true } });
    expect(run, JSON.stringify(run)).toMatchObject({ outcome: "restarted", versions: { observedAfter: { value: "2.1.301", sameAsTarget: true } } });
    const args = argsOf(run.newProcess.pid)!;
    expect(args.startsWith(`${v301} `), `the replacement runs the new version's file: ${args}`).toBe(true);
    expect(await screen()).toContain(`pid ${run.newProcess.pid} version 2.1.301`);
    expect(callLines().filter((line) => line === "2.1.300 run"), "2.1.300 ran once: the original launch").toHaveLength(1);

    // Nothing changed since the relaunch: a conclusive "nothing to change" now.
    const again = await post("restart-plan");
    expect(again.body, JSON.stringify(again.body)).toMatchObject({ change: { applies: false, reasons: [], unknown: [] },
      versions: { runningBefore: { value: "2.1.301" }, target: { value: "2.1.301" } } });
  }, 90_000);

  it("two installations: the daemon's PATH and the seat's pick different ones — the target follows the seat's launcher, recorded or reconstructed", async () => {
    const seatInstall = nodePath.join(root, "seat-install");
    buildStub(nodePath.join(seatInstall, "claude"), "2.1.310");
    // The seat's PATH leads with its own installation; the daemon's installation is further down it too.
    const { first, record, post, db, sessionId } = await setup("paths", { seatPath: `${seatInstall}:${daemonInstall}:${toolBin}:/usr/bin:/bin`, command: "claude" });
    expect(execFileSync("/bin/sh", ["-c", "command -v claude"], { env: process.env, encoding: "utf8" }).trim(), "the daemon's PATH picks the other one")
      .toBe(nodePath.join(daemonInstall, "claude"));
    expect(record()).toMatchObject({ pid: first.pid, launcher: nodePath.join(seatInstall, "claude"), version: "2.1.310" });
    const recorded = await post("restart-plan");
    expect(recorded.body, JSON.stringify(recorded.body)).toMatchObject({ launcher: { launcher: nodePath.join(seatInstall, "claude"), retained: true },
      versions: { target: { executable: nodePath.join(seatInstall, "claude"), value: "2.1.310" } } });

    // No usable record (a Claude OpenRig didn't record): the launcher is reconstructed from the process's own PATH.
    db.prepare("UPDATE sessions SET claude_launch = NULL WHERE id = ?").run(sessionId);
    const { plan, run } = await restart(post);
    expect(plan, JSON.stringify(plan)).toMatchObject({ launcher: { launcher: nodePath.join(seatInstall, "claude"), retained: false },
      versions: { runningBefore: { value: null }, target: { executable: nodePath.join(seatInstall, "claude"), value: "2.1.310" } }, change: { applies: true } });
    expect(plan.launcher.detail).toContain("reconstruct");
    expect(plan.change.unknown.join(" | ")).toContain("running Claude's version");
    expect(run, JSON.stringify(run)).toMatchObject({ outcome: "restarted", versions: { observedAfter: { value: "2.1.310" } } });
    expect(argsOf(run.newProcess.pid)!.startsWith(`${nodePath.join(seatInstall, "claude")} `)).toBe(true);
    expect(callLines().filter((line) => line.startsWith("9.9.9")), "the daemon's installation was never run, not even for --version").toEqual([]);
  }, 90_000);

  it("a custom wrapper pinned to the old version, named by the launch: kept and reported, no update claimed; a forced relaunch goes through it", async () => {
    const v300 = nodePath.join(native, "versions", "2.1.300");
    const v301 = nodePath.join(native, "versions", "2.1.301");
    const link = nodePath.join(nativeBin, "claude");
    buildStub(v300, "2.1.300");
    fs.mkdirSync(nodePath.dirname(link), { recursive: true });
    repoint(link, v300);
    writeWrapper();
    const { first, record, post } = await setup("wrapper", { seatPath: `${nodePath.dirname(wrapper)}:${nativeBin}:${toolBin}:/usr/bin:/bin`,
      command: q(wrapper), launchedExecutable: { path: wrapper, isScript: true, launcher: wrapper } });
    expect(record()).toMatchObject({ pid: first.pid, launcher: wrapper, executable: wrapper, version: "2.1.300" });

    buildStub(v301, "2.1.301");
    repoint(link, v301); // the installation updated; the wrapper still pins 2.1.300
    const { plan, run } = await restart(post);
    expect(plan, JSON.stringify(plan)).toMatchObject({ launcher: { launcher: wrapper, target: wrapper, customScript: true },
      versions: { runningBefore: { value: "2.1.300" }, target: { executable: wrapper, value: "2.1.300" } }, change: { applies: false, reasons: [], unknown: [] } });
    expect(plan.launcher.detail).toContain("custom launcher script");
    expect(JSON.stringify(plan)).not.toContain("2.1.301");
    expect(run, JSON.stringify(run)).toMatchObject({ ok: true, outcome: "nothing_to_change" });
    expect(claudes().map((row) => row.pid), "nothing stopped").toEqual([first.pid]);

    const wrapperRunsBefore = callLines().filter((line) => line === "wrapper --model").length;
    const forced = await restart(post, true);
    expect(forced.run, JSON.stringify(forced.run)).toMatchObject({ outcome: "restarted", versions: { observedAfter: { value: "2.1.300" } } });
    expect(callLines().filter((line) => line === "wrapper --model").length, "the relaunch went through the wrapper").toBe(wrapperRunsBefore + 1);
    expect(argsOf(forced.run.newProcess.pid)!.startsWith(`${pinned} `)).toBe(true);
    expect(callLines().filter((line) => line === "2.1.301 run"), "2.1.301 never ran").toEqual([]);
  }, 90_000);

  it("a custom wrapper the pane's shell found on PATH (classic, bare `claude`): kept and reported, never bypassed", async () => {
    writeWrapper();
    const { first, record, post } = await setup("wrapper-path", { seatPath: `${nodePath.dirname(wrapper)}:${toolBin}:/usr/bin:/bin`, command: "claude" });
    const rec = record();
    const plan = (await post("restart-plan")).body;
    const forced = await restart(post, true);
    const strip = (value: unknown) => JSON.parse(JSON.stringify(value ?? null).replaceAll(root, "<root>"));
    const observation = { firstArgv0: strip(first.args.split(" ")[0]), record: strip(rec && { launcher: rec.launcher, launcherHow: rec.launcherHow, executable: rec.executable, version: rec.version }),
      planLauncher: strip(plan.launcher), change: plan.change, outcome: forced.run.outcome, relaunchArgv0: strip(argsOf(forced.run.newProcess.pid)?.split(" ")[0]),
      // Launches through the wrapper (its version and help reads go through it too, as the target).
      wrapperRuns: callLines().filter((line) => line === "wrapper --model").length };
    fs.writeFileSync(nodePath.join(process.env["QA_DUMP"] ?? root, "wrapper-path.json"), JSON.stringify(observation, null, 1));
    expect(plan.change, "no update claimed").toMatchObject({ applies: false, reasons: [] });
    expect(forced.run.outcome).toBe("restarted");
    // SPEC: a custom wrapper is kept and its choice reported, never bypassed.
    expect(plan.launcher, JSON.stringify(observation)).toMatchObject({ launcher: wrapper, customScript: true });
    expect(observation.wrapperRuns, `the forced relaunch went through the wrapper: ${JSON.stringify(observation)}`).toBe(2);
  }, 90_000);

  // dev-review2's A: with no record, a kept pane's reader looks `claude` up on the running Claude's PATH first, as the
  // restart does: a managed launch runs the version file itself, so its command line names no launcher.
  it("a kept pane whose Claude was started by its version file, with no record: its launcher is the `claude` on its PATH", async () => {
    const v300 = nodePath.join(native, "versions", "2.1.300");
    const link = nodePath.join(nativeBin, "claude");
    buildStub(v300, "2.1.300");
    fs.mkdirSync(nativeBin, { recursive: true });
    repoint(link, v300);
    const ctx = await setup("kept-version-file", { seatPath: `${nativeBin}:${toolBin}:/usr/bin:/bin`, command: q(v300) });
    expect(ctx.first.args.split(" ")[0], "the command line names only the version file").toBe(v300);
    ctx.db.prepare("UPDATE sessions SET claude_launch = NULL WHERE id = ?").run(ctx.sessionId);
    const continuation = await (ctx.app.restoreOrchestrator as unknown as { claudeContinuationExecutable(pane: string, sideload: boolean, keepLaunch: boolean,
      session: string, nodeId: string): Promise<{ executable: string; launcher?: { path: string; how: string; reconstructed: boolean } } | undefined> })
      .claudeContinuationExecutable(ctx.pane, true, false, ctx.seat, ctx.nodeId);
    expect(continuation).toMatchObject({ executable: v300,
      launcher: { path: link, reconstructed: true, how: expect.stringContaining("looked up on the running Claude's own PATH") } });
  }, 90_000);

  it.each([["recorded", true], ["reconstructed", false]] as const)("a kept-pane relaunch (the provider switch) on a native install, its launcher %s, then the launcher repointed: an update, never 'nothing to change'", async (label, recorded) => {
    const v300 = nodePath.join(native, "versions", "2.1.300");
    const v301 = nodePath.join(native, "versions", "2.1.301");
    const link = nodePath.join(nativeBin, "claude");
    buildStub(v300, "2.1.300");
    fs.mkdirSync(nativeBin, { recursive: true });
    repoint(link, v300);
    const ctx = await setup(`kept-${label}`, { seatPath: `${nativeBin}:${toolBin}:/usr/bin:/bin`, command: "claude" });
    expect(ctx.record()).toMatchObject({ pid: ctx.first.pid, launcher: link, executable: v300, version: "2.1.300" });
    if (!recorded) ctx.db.prepare("UPDATE sessions SET claude_launch = NULL WHERE id = ?").run(ctx.sessionId);

    // The kept pane's read of the running Claude, by the restore path's own reader, before the takeover ends it.
    const continuation = await (ctx.app.restoreOrchestrator as unknown as { claudeContinuationExecutable(pane: string, sideload: boolean, keepLaunch: boolean,
      session: string, nodeId: string): Promise<{ executable: string; launcher?: { path: string; how: string; reconstructed: boolean } } | undefined> })
      .claudeContinuationExecutable(ctx.pane, true, false, ctx.seat, ctx.nodeId);
    expect(continuation, "the running Claude's resolved file, with the installation's launcher carried forward").toMatchObject({ executable: v300,
      launcher: recorded ? { path: link, reconstructed: false } : { path: link, reconstructed: true, how: expect.stringContaining("reconstructed when the pane was kept") } });

    // The takeover stops the running Claude and keeps the pane's shell; the real adapter relaunches in it with what the
    // kept pane hands it (the resolved file as the executable, the launcher carried forward), and startup records it.
    process.kill(ctx.first.pid, "SIGTERM");
    for (let i = 0; i < 50 && claudes().length > 0; i++) await sleep(100);
    expect(claudes()).toEqual([]);
    await sleep(500);
    const launched = await ctx.adapter.launchHarness({ nodeId: ctx.nodeId, tmuxSession: ctx.seat, tmuxPane: ctx.pane, cwd: work,
      claudeExecutable: continuation!.executable, claudeLauncher: continuation!.launcher } as never, { name: ctx.seat, resumeToken: TOKEN });
    expect(launched, JSON.stringify(launched)).toMatchObject({ ok: true, launchedExecutable: { path: v300, launcher: link } });
    for (let i = 0; i < 200 && claudes().length === 0; i++) await sleep(100);
    await sleep(500);
    const relaunched = claudes();
    expect(relaunched.map((row) => row.args.split(" ")[0]), "the kept pane relaunched the running file").toEqual([v300]);
    await ctx.recordLaunch((launched as { launchedExecutable: unknown }).launchedExecutable);
    expect(ctx.record(), "the relaunch's record names the launcher, never the file it runs").toMatchObject({ pid: relaunched[0]!.pid, launcher: link,
      executable: v300, version: "2.1.300", ...(recorded ? {} : { launcherReconstructed: true }) });

    // The installation updates: the launcher now selects 2.1.301, and 2.1.300's file stays.
    buildStub(v301, "2.1.301");
    repoint(link, v301);
    const { plan, run } = await restart(ctx.post);
    expect(plan, JSON.stringify(plan)).toMatchObject({ launcher: { launcher: link, retained: recorded, target: v301 },
      versions: { runningBefore: { value: "2.1.300" }, target: { executable: v301, value: "2.1.301" } }, change: { applies: true } });
    expect(plan.change.reasons.join(" | ")).toContain("2.1.300 → 2.1.301");
    expect(run, JSON.stringify(run)).toMatchObject({ outcome: "restarted", versions: { observedAfter: { value: "2.1.301" } } });
    expect(argsOf(run.newProcess.pid)!.startsWith(`${v301} `)).toBe(true);
  }, 120_000);

  // #4488: a shim first on the pane shell's PATH that takes itself off PATH before it runs the installation,
  // as a wrapper that sets the seat's environment does. Claude's own PATH no longer finds it, so only the pane shell's lookup
  // names it: the record takes it from there, and a restart, with or without a record of this very process, goes through it.
  it("a PATH shim that leaves Claude's PATH: recorded from the pane shell's lookup, and every restart goes through it", async () => {
    const shimDir = nodePath.join(root, "shim-bin");
    const shim = nodePath.join(shimDir, "claude");
    const install = nodePath.join(root, "shim-install");
    buildStub(nodePath.join(install, "claude"), "2.1.310");
    fs.mkdirSync(shimDir, { recursive: true });
    fs.writeFileSync(shim, `#!/bin/sh\necho "shim $1" >> ${q(calls)}\nPATH=$(printf '%s' "$PATH" | sed "s#^${shimDir}:##")\nexport PATH\nexec claude "$@"\n`, { mode: 0o755 });
    const ctx = await setup("shim", { seatPath: `${shimDir}:${install}:${toolBin}:/usr/bin:/bin`, command: "claude" });
    expect(callLines().filter((line) => line === "shim --model"), "the pane's `claude` was the shim").toHaveLength(1);
    expect(ctx.record()?.launcher, "Claude's own PATH can't find the shim: a launcher rebuilt from it names the installation")
      .toBe(nodePath.join(install, "claude"));

    // What the classic launch's pane shell wrote before Claude started (seat-launch-environment's claudeLookupFile).
    const lookup = nodePath.join(root, "run", "claude-lookup", "shim");
    fs.mkdirSync(nodePath.dirname(lookup), { recursive: true });
    fs.writeFileSync(lookup, `${shim}\n`);
    await (ctx.app.startupOrchestrator as unknown as { recordClaudeLaunch(sessionId: string, target: string, cwd: string, launched: unknown,
      pinned: unknown, freshToken: unknown, lookupFile: string): Promise<void> }).recordClaudeLaunch(ctx.sessionId, ctx.pane, work, undefined, undefined, undefined, lookup);
    expect(ctx.record(), "the record names the shim the pane shell found").toMatchObject({ pid: ctx.first.pid, launcher: shim, paneShell: "path",
      launcherHow: expect.stringContaining("pane shell") });

    const shimRuns = () => callLines().filter((line) => line === "shim --model").length;
    const one = await restart(ctx.post, true);
    expect(one.plan.launcher, JSON.stringify(one.plan)).toMatchObject({ launcher: shim, customScript: true });
    expect(one.run, JSON.stringify(one.run)).toMatchObject({ outcome: "restarted" });
    expect(shimRuns(), "the restart went through the shim").toBe(2);
    expect(await ctx.screen(), "the shim ran the installation").toContain(`pid ${one.run.newProcess.pid} version 2.1.310`);

    // No record of this very process (a move's successor, or a launch OpenRig didn't record): the seat's latest record is
    // its start path, before any lookup on Claude's own PATH.
    ctx.db.prepare("UPDATE sessions SET claude_launch = json_set(claude_launch, '$.pid', 1) WHERE id = ?").run(ctx.sessionId);
    const two = await restart(ctx.post, true);
    expect(two.plan.launcher, JSON.stringify(two.plan)).toMatchObject({ launcher: shim, customScript: true });
    expect(two.plan.versions.runningBefore.value, "another process's version isn't this one's").toBeNull();
    expect(two.run, JSON.stringify(two.run)).toMatchObject({ outcome: "restarted" });
    expect(shimRuns(), "the second restart went through the shim too").toBe(3);
    expect(await ctx.screen()).toContain(`pid ${two.run.newProcess.pid} version 2.1.310`);
    expect(ctx.record(), "the relaunch's record keeps the start path's own account, not a reconstruction").toMatchObject({ pid: two.run.newProcess.pid,
      launcher: shim, launcherHow: expect.stringContaining("pane shell"), by: "restart_in_place" });
    expect(ctx.record()).not.toHaveProperty("launcherReconstructed");
    expect(callLines().filter((line) => line.startsWith("9.9.9")), "the daemon's installation was never run").toEqual([]);
  }, 120_000);

  it("an unreadable --version, at the launch or now: unknown, never 'nothing to change', and the restart goes ahead", async () => {
    const v300 = nodePath.join(native, "versions", "2.1.300");
    const link = nodePath.join(nativeBin, "claude");
    buildStub(v300, "2.1.300");
    fs.mkdirSync(nodePath.dirname(link), { recursive: true });
    repoint(link, v300);
    const seatPath = `${nativeBin}:${toolBin}:/usr/bin:/bin`;

    // Unreadable at the launch, readable (and the same file) now.
    const atLaunch = await setup("unreadable-launch", { seatPath, command: "claude", unreadableAtLaunch: true });
    expect(atLaunch.record(), "recorded, with its version unknown").toMatchObject({ pid: atLaunch.first.pid, launcher: link, version: null });
    const one = await restart(atLaunch.post);
    expect(one.plan, JSON.stringify(one.plan)).toMatchObject({ versions: { runningBefore: { value: null }, target: { value: "2.1.300" } }, change: { applies: true, reasons: [] } });
    expect(one.plan.change.unknown.join(" | ")).toContain("couldn't be read at its launch");
    expect(one.run, JSON.stringify(one.run)).toMatchObject({ outcome: "restarted", versions: { observedAfter: { value: "2.1.300" } } });

    // Readable at the launch, unreadable now.
    const now = await setup("unreadable-now", { seatPath, command: "claude" });
    expect(now.record()).toMatchObject({ pid: now.first.pid, version: "2.1.300" });
    fs.writeFileSync(broken, "");
    try {
      const two = await restart(now.post);
      expect(two.plan, JSON.stringify(two.plan)).toMatchObject({ versions: { runningBefore: { value: "2.1.300" }, target: { value: null } }, change: { applies: true, reasons: [] } });
      expect(two.plan.change.unknown.join(" | ")).toContain("target's version");
      expect(two.run, JSON.stringify(two.run)).toMatchObject({ outcome: "restarted", versions: { observedAfter: { value: null } } });
      expect(JSON.stringify(two.run.versions)).not.toContain("2.1.301");
    } finally { fs.rmSync(broken, { force: true }); }
  }, 90_000);
});
