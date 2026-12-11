// #3766 — native harness for a Claude seat's in-place restart, on macOS as well as Linux: a REAL tmux server on a
// private -L socket (and a private TMUX_TMPDIR, so even an unnamed tmux call can't reach another server), a compiled stub
// `claude` (no real Claude, no account, no credentials), the REAL ClaudeCodeAdapter with a SeatLaunchEnvironment as the
// daemon wires it, the production route factory, and the default process readers (macOS: ps, the KERN_PROCARGS2 launch
// record and lsof; Linux: /proc). Both pane shapes.
//
// The stub draws what Claude's resume probe reads (the "Claude Code v" header and the ❯ composer), answers --help with
// the options the continuation maps, and --version. Every launch names the stub by its absolute path; the pane's PATH
// has no other `claude`, and an in-pane preflight refuses to start anything unless `claude` resolves to the stub.
// Processes are found by their command line's first word (a stub's absolute path), never by matching text.
//
// Two harder stubs: a launcher shim (`claude` spawns a node-like Claude running …/claude-code/cli.js, and exits on TERM
// without passing it on, while that Claude ignores TERM and HUP), and a Claude that ignores TERM while the harness
// withholds the restart's KILL at the tmux adapter (no process can ignore KILL; that stands in for one that survives it).
import { randomUUID } from "node:crypto";
import { describe, it, expect, afterAll } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";
import { listNativeProcesses } from "../src/domain/native-process-lineage.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { makeNativeTmuxDir } from "./helpers/native-tmux-dir.js";

const pexec = promisify(execFile);
const SOCK = `openrig-claude-restart-${process.pid}`;
const root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-claude-restart-native-")));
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
// Per run: the harness finds (and kills) its stubs by `--resume <TOKEN>` across the machine's process table, so a fixed
// token would let concurrent runs see and kill each other's.
const TOKEN = randomUUID();
/** The conversation a recorded rotation started from: the running Claude names it, the seat stores TOKEN. */
const OLD = randomUUID();
/** A person's own settings on the running launch (no spaces, so ps shows it as one word); the restart keeps it. */
const CUSTOM_SETTINGS = '{"includeCoAuthoredBy":false}';

function available(): boolean {
  try {
    execFileSync("sh", ["-c", "command -v tmux && command -v cc && command -v ps"], { env: cleanEnv, stdio: "ignore" });
    return process.platform === "darwin" || fs.existsSync("/proc/self/environ");
  } catch { return false; }
}

const HELP = [
  "Usage: claude [options] [command] [prompt]",
  "",
  "Options:",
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
  "  -h, --help                      Display help for command",
  "",
].join("\\n");

// One source, built per case: -DIGNORE_TERM ignores TERM and HUP; -DSHIM_CHILD/-DSHIM_SCRIPT make it a launcher shim
// that spawns SHIM_CHILD SHIM_SCRIPT <its own arguments>, waits, and exits on TERM without passing the signal on.
const STUB_C = `
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <signal.h>
#include <unistd.h>
static void bye(int s) { (void)s; _exit(0); }
int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "--version") == 0) { puts("2.1.999 (Claude Code)"); return 0; }
  if (argc > 1 && strcmp(argv[1], "--help") == 0) { fputs("${HELP}", stdout); return 0; }
#ifdef SHIM_CHILD
  pid_t child = fork();
  if (child == 0) {
    char **args = calloc((size_t)argc + 2, sizeof(char *));
    args[0] = SHIM_CHILD; args[1] = SHIM_SCRIPT;
    for (int i = 1; i < argc; i++) args[i + 1] = argv[i];
    execv(SHIM_CHILD, args);
    _exit(127);
  }
  signal(SIGTERM, bye);
  for (;;) pause();
#else
#ifdef IGNORE_TERM
  signal(SIGTERM, SIG_IGN);
  signal(SIGHUP, SIG_IGN);
#else
  signal(SIGTERM, bye);
#endif
  const char *conversation = "?";
  for (int i = 1; i + 1 < argc; i++) if (strcmp(argv[i], "--resume") == 0 || strcmp(argv[i], "-r") == 0) conversation = argv[i + 1];
  if (!getenv("STUB_QUIET")) for (int i = 1; i <= 30; i++) printf("history line %d from pid %d\\n", i, (int)getpid());
  printf("\\xe2\\x95\\xad\\xe2\\x94\\x80\\xe2\\x94\\x80\\xe2\\x94\\x80\\n");
  printf(" Claude Code v2.1.999-stub\\n");
  printf("stub conversation %s pid %d\\n", conversation, (int)getpid());
  printf("\\xe2\\x94\\x80\\xe2\\x94\\x80\\xe2\\x94\\x80\\n\\xe2\\x9d\\xaf \\n\\xe2\\x94\\x80\\xe2\\x94\\x80\\xe2\\x94\\x80\\n");
  fflush(stdout);
  for (;;) pause();
#endif
}
`;

const sessions: string[] = [];
const bin = nodePath.join(root, "bin");
const stub = nodePath.join(bin, "claude");
/** The shim cases' Claude: a node-like stub (its OS name is node) running Claude's entry script. */
const fakeNode = nodePath.join(root, "node-bin", "node");
const cliScript = nodePath.join(root, "lib", "claude-code", "cli.js");
const configDir = nodePath.join(root, "claude-config");
const work = nodePath.join(root, "work");
const launchPath = `${bin}:/usr/bin:/bin`;

/** Every running process, with its parent and its full command line (one ps read; no /proc). */
function parseTable(out: string): Array<{ pid: number; ppid: number; args: string }> {
  return out.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), args: m[3]! }] : [];
  });
}
const PS_ARGS = ["-A", "-ww", "-o", "pid=,ppid=,args="];
function processTable() { return parseTable(execFileSync("ps", PS_ARGS, { env: cleanEnv, encoding: "utf8" })); }
const startsWith = (args: string, path: string) => args === path || args.startsWith(`${path} `);
/** Every process this file started from a stub: launchers and Claudes. */
function ownPids(): number[] {
  return processTable().filter((row) => startsWith(row.args, stub) || startsWith(row.args, fakeNode)).map((row) => row.pid);
}
/** The running Claudes: the stub itself, or the shim's node-like Claude. */
let claudePath = stub;
function stubPids(): number[] {
  return processTable().filter((row) => startsWith(row.args, claudePath)).map((row) => row.pid);
}
function argsOf(pid: number): string | null { return processTable().find((row) => row.pid === pid)?.args ?? null; }
function parentOf(pid: number): number | null { return processTable().find((row) => row.pid === pid)?.ppid ?? null; }
function killOwn(): void {
  for (const pid of ownPids()) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
}

afterAll(async () => {
  for (const name of sessions) await tmux(`kill-session -t ${q(name)}`).catch(() => {});
  killOwn();
  // The private server exits with its last session; its socket lives in the private TMUX_TMPDIR.
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(tmuxDir, { recursive: true, force: true });
});

async function panePid(pane: string): Promise<number> {
  return Number((await tmux(`display-message -p -t ${q(pane)} '#{pane_pid}'`)).trim());
}

function build(output: string, defines: string[]): void {
  fs.mkdirSync(nodePath.dirname(output), { recursive: true });
  const source = nodePath.join(root, "claude.c");
  fs.writeFileSync(source, STUB_C);
  execFileSync("cc", [...defines, "-o", `${output}.new`, source], { env: cleanEnv });
  fs.renameSync(`${output}.new`, output);
}

/** The most Claudes (by `claudePath`) seen running at once while `during` runs, sampled every ~25 ms. */
async function maxConcurrentClaudes<T>(during: Promise<T>): Promise<{ value: T; max: number }> {
  let done = false;
  let max = 0;
  const sampler = (async () => {
    while (!done) {
      const { stdout } = await pexec("ps", PS_ARGS, { env: cleanEnv });
      max = Math.max(max, parseTable(stdout).filter((row) => startsWith(row.args, claudePath)).length);
      await sleep(25);
    }
  })();
  try { return { value: await during, max }; } finally { done = true; await sampler; }
}

describe.runIf(available())("Claude in-place restart, native (private tmux socket, stub claude)", { concurrent: false }, () => {
  async function setup(shape: "shell_backed" | "direct_native", opts: {
    quiet?: boolean;
    /** `claude` is a launcher shim that spawns a node-like Claude; the shim exits on TERM, its Claude ignores TERM and HUP. */
    shim?: boolean;
    /** The Claude ignores TERM and HUP. */
    ignoreTerm?: boolean;
    /** The tmux adapter withholds every KILL the restart sends (recorded in `withheld`). */
    withholdKill?: boolean;
    /** The seat stores TOKEN by a recorded, process-bound rotation from OLD, which the running Claude names. */
    rotation?: boolean;
  } = {}) {
    for (const name of sessions) await tmux(`kill-session -t ${q(name)}`).catch(() => {});
    killOwn();
    for (let i = 0; i < 50 && ownPids().length > 0; i++) await sleep(100);
    expect(ownPids(), "no stub left from an earlier case").toEqual([]);
    for (const dir of [bin, configDir, work]) fs.mkdirSync(dir, { recursive: true });
    claudePath = opts.shim ? fakeNode : stub;
    if (opts.shim) {
      build(fakeNode, ["-DIGNORE_TERM"]);
      build(stub, [`-DSHIM_CHILD="${fakeNode}"`, `-DSHIM_SCRIPT="${cliScript}"`]);
    } else {
      build(stub, opts.ignoreTerm ? ["-DIGNORE_TERM"] : []);
    }
    if (!fs.existsSync(nodePath.join(bin, "rig"))) fs.writeFileSync(nodePath.join(bin, "rig"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const resolved = execFileSync("/bin/sh", ["-c", "command -v claude"], { env: { PATH: launchPath }, encoding: "utf8" }).trim();
    if (resolved !== stub) throw new Error(`Refusing to run: claude on the pinned PATH is ${resolved}, not the stub.`);
    expect(configDir).not.toBe(nodePath.join(os.homedir(), ".claude"));

    const seat = `dev-claude@${shape === "shell_backed" ? "shell" : "native"}-rig`;
    sessions.push(seat);
    const db = createFullTestDb();
    const realTmux = new TmuxAdapter(exec);
    const withheld: string[] = [];
    if (opts.withholdKill) {
      const signalPid = realTmux.signalPid.bind(realTmux);
      realTmux.signalPid = async (pid, signal) => {
        if (signal === "KILL") { withheld.push(`pid ${pid}`); return { ok: true }; }
        return signalPid(pid, signal);
      };
      const signalPaneProcess = realTmux.signalPaneProcess.bind(realTmux);
      realTmux.signalPaneProcess = async (pane, signal, check) => {
        if (signal === "KILL") { withheld.push(`pane ${pane}`); return { ok: true }; }
        return signalPaneProcess(pane, signal, check);
      };
    }
    const seatLaunchEnvironment = new SeatLaunchEnvironment(realTmux, { PATH: launchPath, OPENRIG_HOME: root }, work, nodePath.join(bin, "rig"));
    const adapter = new ClaudeCodeAdapter({
      tmux: realTmux, seatLaunchEnvironment, stateDir: root,
      fsOps: { readFile: (p) => fs.readFileSync(p, "utf8"), writeFile: () => {}, exists: (p) => fs.existsSync(p), mkdirp: () => {}, homedir: root },
    });
    const setupApp = createTestApp(db, { tmux: realTmux, adapters: { "claude-code": adapter },
      appDeps: { seatActivityService: { getSeatState: () => ({ seatNodeId: "", activity: "idle-at-prompt", needsInput: { count: 0, reason: null },
        needsInputEvidence: null, decidedBy: null, seq: 1, changedAt: "", rungs: [], lastSwap: null }) } as never } });
    const rig = setupApp.rigRepo.createRig(seat.split("@")[1]!);
    const node = setupApp.rigRepo.addNode(rig.id, "dev.claude", { runtime: "claude-code", cwd: work });
    const session = setupApp.sessionRegistry.registerSession(node.id, seat);
    setupApp.sessionRegistry.updateStatus(session.id, "running");
    const running = opts.rotation ? OLD : TOKEN;
    setupApp.sessionRegistry.updateResumeToken(session.id, "claude_id", running, "scrape");

    // The running Claude: a launch with options the continuation maps, and the conversation. (An option OpenRig's argv
    // reader doesn't know, --add-dir included, makes the conversation unprovable: the restart refuses before any signal.)
    const argv = [stub, "--model", "stub-model", "--effort", "high", "--settings", CUSTOM_SETTINGS, "--name", seat, "--resume", running];
    const launch = argv.map(q).join(" ");
    const env = `-e ${q(`PATH=${launchPath}`)} -e ${q(`CLAUDE_CONFIG_DIR=${configDir}`)} -e ${q(`HOME=${root}`)}`;
    const cleanStart = ["env", "-i", `PATH=${launchPath}`, `HOME=${root}`, `CLAUDE_CONFIG_DIR=${configDir}`, "TERM=screen",
      ...(opts.quiet ? ["STUB_QUIET=1"] : [])];
    const preflight = `[ "$(command -v claude)" = ${q(stub)} ] && [ "$CLAUDE_CONFIG_DIR" = ${q(configDir)} ]`;
    if (shape === "shell_backed") {
      // A login-free zsh where there is one (macOS panes usually run it), else sh, typed into the way OpenRig types a
      // launch (a staged script).
      const shell = fs.existsSync("/bin/zsh") ? ["/bin/zsh", "-f"] : ["/bin/sh"];
      await tmux(`-f /dev/null new-session -d -s ${q(seat)} -x 120 -y 30 -c ${q(work)} ${env} ${[...cleanStart, ...shell].map(q).join(" ")}`);
      await sleep(300);
      const sent = await realTmux.sendShellCommand(seat, `${preflight} && exec ${launch} || printf '%s-%s\\n' PREFLIGHT REFUSED`);
      if (!sent.ok) throw new Error(sent.message);
    } else {
      const script = `${preflight} || { printf '%s-%s\\n' PREFLIGHT REFUSED; exec sleep 30; }; exec ${launch}`;
      await tmux(`-f /dev/null new-session -d -s ${q(seat)} -x 120 -y 30 -c ${q(work)} ${env} ${[...cleanStart, "/bin/sh", "-c", script].map(q).join(" ")}`);
    }
    for (let i = 0; i < 50 && stubPids().length === 0; i++) await sleep(100);
    await sleep(300);
    const refused = (await tmux(`capture-pane -p -t ${q(seat)} -S -200`)).split("\n").some((line) => line.trim() === "PREFLIGHT-REFUSED");
    expect(refused, "the in-pane preflight found the stub and the temp CLAUDE_CONFIG_DIR").toBe(false);
    const pane = (await tmux(`list-panes -t ${q(seat)} -F '#{pane_id}'`)).trim();
    setupApp.sessionRegistry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: seat, tmuxPane: pane });
    expect(stubPids(), "exactly one Claude, started by the pane").toHaveLength(1);
    if (opts.shim) expect(processTable().filter((row) => startsWith(row.args, stub)), "and one launcher shim above it").toHaveLength(1);

    if (opts.rotation) {
      // OpenRig launched the running Claude to resume OLD, and its first hook said Claude continued OLD as TOKEN.
      const claude = processTable().find((row) => startsWith(row.args, stub))!;
      const startedAt = (await listNativeProcesses()).find((row) => row.pid === claude.pid)?.startedAt;
      expect(startedAt, "the running Claude's start time, as the product reads it").toBeTruthy();
      const process = { pid: claude.pid, startedAt: startedAt! };
      setupApp.sessionRegistry.recordResumeLaunch(session.id, OLD);
      setupApp.sessionRegistry.recordResumeLaunchProcess(session.id, OLD, process);
      setupApp.sessionRegistry.recordHookSessionIdentity(session.id, "claude_id", TOKEN, { source: "resume", currentGeneration: true,
        resumeLaunch: OLD, launchedProcess: process });
    }

    const post = async (route: string, body: Record<string, unknown> = {}) => {
      const res = await setupApp.app.request(`/api/seat/${route}/${encodeURIComponent(seat)}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() as Record<string, any> };
    };
    const sessionRows = () => db.prepare("SELECT id, node_id, session_name, status, resume_type, resume_token FROM sessions WHERE node_id = ? ORDER BY id").all(node.id);
    /** Every column, the rotation and launch records included. */
    const fullSessionRows = () => db.prepare("SELECT * FROM sessions WHERE node_id = ? ORDER BY id").all(node.id);
    const tenures = () => db.prepare("SELECT * FROM occupant_tenures WHERE node_id = ?").all(node.id);
    const events = () => (db.prepare("SELECT type, payload FROM events WHERE node_id = ? AND type LIKE 'seat.restart_in_place%' ORDER BY seq").all(node.id) as Array<{ type: string; payload: string }>)
      .map((row) => ({ type: row.type, ...JSON.parse(row.payload) as Record<string, any> }));
    return { seat, pane, post, sessionRows, fullSessionRows, tenures, events, withheld };
  }

  /** The replacement's command line: the stub by path, the running options kept, one exact resume. */
  function expectResumeArgs(args: string | null) {
    expect(args, "the replacement's command line").not.toBeNull();
    const words = args!.split(" ");
    expect(words[0]).toBe(stub);
    expect(words.filter((word) => word === "--resume")).toHaveLength(1);
    expect(words[words.indexOf("--resume") + 1]).toBe(TOKEN);
    expect(words).toEqual(expect.arrayContaining(["--model", "stub-model", "--effort", "high", "--settings", CUSTOM_SETTINGS, "--name"]));
  }

  it.each(["shell_backed", "direct_native"] as const)("%s: --plan changes nothing; a run stops only the stub and resumes it once in the same pane; --verify restarts nothing", async (shape) => {
    const { seat, pane, post, sessionRows, tenures, events } = await setup(shape);
    const rootBefore = await panePid(pane);
    const [oldStub] = stubPids();
    const rowsBefore = sessionRows();
    const tenuresBefore = tenures();

    // --plan: read-only.
    const screenBeforePlan = await tmux(`capture-pane -p -t ${q(pane)}`);
    const plan = await post("restart-plan");
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    expect(plan.body).toMatchObject({ ok: true, runtime: "claude-code", planOnly: true, paneShape: shape, pane,
      conversation: { requested: TOKEN, proof: "argv" }, process: { pid: oldStub }, oldProcess: { pid: shape === "direct_native" ? rootBefore : oldStub },
      launch: { model: "stub-model", effort: "high", configDir: { value: configDir } }, change: { applies: true } });
    expect(plan.body.launch.notCarried).toEqual([]);
    expect(plan.body.fingerprint).toMatch(/^[0-9a-f]{32}$/);
    expect(stubPids(), "the plan stopped nothing").toEqual([oldStub]);
    expect(await panePid(pane)).toBe(rootBefore);
    expect(await tmux(`capture-pane -p -t ${q(pane)}`), "the plan typed nothing").toBe(screenBeforePlan);
    expect(events(), "the plan journals nothing").toEqual([]);
    expect(sessionRows()).toEqual(rowsBefore);

    // The run, with the plan's fingerprint.
    const result = await post("restart", { reason: `native ${shape}`, operator: "dev-qa@test", fingerprint: plan.body.fingerprint });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body).toMatchObject({ ok: true, outcome: "restarted", pane, paneShape: shape, oldProcess: { pid: shape === "direct_native" ? rootBefore : oldStub },
      conversation: { requested: TOKEN, observed: TOKEN, rotation: null }, versions: { observedAfter: { sameAsTarget: true } } });
    const replacement = result.body.newProcess.pid as number;
    expect(replacement).not.toBe(oldStub);
    expect(stubPids(), "only the replacement stub runs").toEqual([replacement]);
    expectResumeArgs(argsOf(replacement));
    expect((await tmux(`list-panes -t ${q(seat)} -F '#{pane_id}'`)).trim(), "the same, single pane").toBe(pane);
    if (shape === "shell_backed") {
      expect(await panePid(pane), "the same pane shell").toBe(rootBefore);
    } else {
      const after = await panePid(pane);
      expect([replacement, parentOf(replacement)], "the replacement is the respawned pane's root or its direct child").toContain(after);
      expect((await tmux(`show-options -p -v -t ${q(pane)} remain-on-exit`)).trim(), "no pane-local setting left behind").toBe("");
    }
    const screen = await tmux(`capture-pane -p -t ${q(pane)} -S -300`);
    expect(screen, "the original's output stays in the pane").toContain(`from pid ${oldStub}`);
    expect(screen).toContain(`stub conversation ${TOKEN} pid ${replacement}`);
    // The same occupant: the session row and occupant tenure are unchanged.
    expect(sessionRows()).toEqual(rowsBefore);
    expect(tenures()).toEqual(tenuresBefore);
    expect(events().map((e) => [e.type, e.outcome ?? null])).toEqual([["seat.restart_in_place_started", null], ["seat.restart_in_place_finished", "restarted"]]);
    expect(events()[1]).toMatchObject({ runtime: "claude-code", conversationId: TOKEN, newPid: replacement, executable: stub, targetVersion: "2.1.999" });

    // --verify: re-reads, restarts nothing.
    const verified = await post("restart-verify", {});
    expect(verified.status, JSON.stringify(verified.body)).toBe(200);
    expect(verified.body).toMatchObject({ ok: true, runtime: "claude-code", cutover: { state: "verified" }, conversation: { state: "same" },
      versions: { observedAfter: { sameAsTarget: true } } });
    expect(stubPids(), "verify restarted nothing").toEqual([replacement]);
    expect(events(), "verify journals nothing").toHaveLength(2);

    // A stale fingerprint (the first plan's, from before the restart): plan_changed, nothing stopped.
    const stale = await post("restart", { reason: `native ${shape} stale`, fingerprint: plan.body.fingerprint });
    expect(stale.body, JSON.stringify(stale.body)).toMatchObject({ ok: false, code: "plan_changed", plan: { process: { pid: replacement } } });
    expect(stubPids(), "the stale run stopped nothing").toEqual([replacement]);
    expect(events(), "the stale run journals nothing").toHaveLength(2);
    // And without any fingerprint: plan_required, nothing stopped.
    const bare = await post("restart", { reason: `native ${shape} bare` });
    expect(bare.status).toBe(400);
    expect(bare.body).toMatchObject({ ok: false, code: "plan_required" });
    expect(stubPids()).toEqual([replacement]);

    // A second restart from a fresh plan: the first recorded its replacement's launch and version (#3766 slice 03) and
    // nothing changed since, so it is a conclusive no-op; --restart-anyway runs it, in the same pane again.
    const plan2 = await post("restart-plan");
    expect(plan2.body, JSON.stringify(plan2.body)).toMatchObject({ change: { applies: false, reasons: [], unknown: [] },
      // The first restart reconstructed its launcher (this seat's launch wasn't recorded); it stays a reconstruction.
      launcher: { retained: false, detail: expect.stringContaining("a reconstruction, carried forward") },
      versions: { runningBefore: { value: "2.1.999" }, target: { value: "2.1.999" } } });
    const noop = await post("restart", { reason: `native ${shape} round 2`, fingerprint: plan2.body.fingerprint });
    expect(noop.body, JSON.stringify(noop.body)).toMatchObject({ ok: true, outcome: "nothing_to_change" });
    expect(stubPids(), "the no-op stopped nothing").toEqual([replacement]);
    const second = await post("restart", { reason: `native ${shape} round 2`, fingerprint: plan2.body.fingerprint, restartAnyway: true });
    expect(second.body, JSON.stringify(second.body)).toMatchObject({ ok: true, outcome: "restarted", pane, paneShape: shape });
    expect(stubPids()).toEqual([second.body.newProcess.pid]);
    expectResumeArgs(argsOf(second.body.newProcess.pid));
    if (shape === "shell_backed") expect(await panePid(pane)).toBe(rootBefore);
    expect(sessionRows()).toEqual(rowsBefore);
  }, 90_000);

  it.each(["shell_backed", "direct_native"] as const)("%s, launcher shim: the shim exits on TERM, its Claude doesn't; nothing resumes while that Claude runs", async (shape) => {
    const { pane, post, events } = await setup(shape, { shim: true });
    const [oldClaude] = stubPids();
    const shim = processTable().find((row) => startsWith(row.args, stub))!.pid;
    expect(parentOf(oldClaude!), "the Claude is the shim's child").toBe(shim);
    expect(argsOf(oldClaude!)).toContain(`${fakeNode} ${cliScript} `);

    const plan = await post("restart-plan");
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    expect(plan.body).toMatchObject({ ok: true, paneShape: shape, process: { pid: shim }, conversation: { requested: TOKEN, proof: "argv" } });
    const started = Date.now();
    const { value: result, max } = await maxConcurrentClaudes(post("restart", { reason: `native shim ${shape}`, fingerprint: plan.body.fingerprint }));
    const tookMs = Date.now() - started;
    const remaining = stubPids();
    // Evidence first, whatever the outcome: what ran, and for how long.
    const summary = JSON.stringify({ outcome: result.body.outcome, code: result.body.code, message: result.body.message, newProcess: result.body.newProcess,
      maxConcurrentClaudes: max, oldClaudeStillRunning: remaining.includes(oldClaude!), remaining, tookMs });
    expect(max, `never two Claudes on the conversation: ${summary}`).toBeLessThanOrEqual(1);
    expect(remaining, `the old Claude is gone: ${summary}`).not.toContain(oldClaude);
    expect(result.status, summary).toBe(200);
    expect(result.body, summary).toMatchObject({ ok: true, outcome: "restarted", pane, paneShape: shape });
    // The shim's Claude ignored TERM and was killed: the result names the forced stop and the process killed.
    expect(result.body.stop, summary).toEqual({ path: "forced", detail: expect.stringMatching(new RegExp(`pid ${oldClaude} was killed\\.$`)) });
    expect(remaining, "one Claude runs: the replacement shim's").toHaveLength(1);
    expect(parentOf(remaining[0]!), "under the replacement shim").toBe(result.body.newProcess.pid);
    expectResumeArgs(argsOf(result.body.newProcess.pid));
    expect(events().map((e) => [e.type, e.outcome ?? null])).toEqual([["seat.restart_in_place_started", null], ["seat.restart_in_place_finished", "restarted"]]);
  }, 90_000);

  it.each(["shell_backed", "direct_native"] as const)("%s, launcher shim whose Claude survives TERM and KILL: nothing respawned or typed, the Claude still runs", async (shape) => {
    const { post, events, withheld } = await setup(shape, { shim: true, withholdKill: true });
    const [oldClaude] = stubPids();
    const plan = await post("restart-plan");
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    const { value: result, max } = await maxConcurrentClaudes(post("restart", { reason: `native shim survivor ${shape}`, fingerprint: plan.body.fingerprint }));
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    // The shim is gone and its Claude still runs: part of the chain stopped, so native_unknown (not "nothing was stopped"),
    // naming the Claude to stop first, and no resume is offered beside it.
    expect(result.body, JSON.stringify(result.body)).toMatchObject({ ok: true, outcome: "native_unknown",
      observedAfterStop: { pane: "present", process: "partial" }, remainingStep: expect.stringMatching(new RegExp(`^Process ${oldClaude} of the original Claude's chain still runs\\.`)) });
    expect(result.body).not.toHaveProperty("recoveryCommand");
    if (shape === "direct_native") expect(result.body.paneHeld, "the pane is left held for recovery").toMatchObject({ option: "remain-on-exit", value: "on" });
    expect(withheld.length, "KILL was sent (withheld here)").toBeGreaterThan(0);
    expect(max, "never two Claudes").toBeLessThanOrEqual(1);
    expect(stubPids(), "the shim's Claude still runs, and nothing replaced it").toEqual([oldClaude]);
    expect(processTable().filter((row) => startsWith(row.args, stub)), "no new launcher was started").toHaveLength(0);
    expect(events().map((e) => [e.type, e.outcome ?? null])).toEqual([["seat.restart_in_place_started", null], ["seat.restart_in_place_finished", "native_unknown"]]);
  }, 90_000);

  it.each(["shell_backed", "direct_native"] as const)("%s: a Claude that survives TERM and KILL is not restarted, and the seat still plans on its kept rotation proof", async (shape) => {
    const { pane, post, fullSessionRows, events, withheld } = await setup(shape, { ignoreTerm: true, withholdKill: true, rotation: true });
    const [oldStub] = stubPids();
    const rowsBefore = fullSessionRows();

    const plan = await post("restart-plan");
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    expect(plan.body).toMatchObject({ ok: true, paneShape: shape, conversation: { requested: TOKEN, proof: "rotation" }, process: { pid: oldStub } });
    const result = await post("restart", { reason: `native unstoppable ${shape}`, fingerprint: plan.body.fingerprint });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body, JSON.stringify(result.body)).toMatchObject({ ok: true, outcome: "not_started" });
    expect(withheld.length, "the restart sent KILL (withheld here)").toBeGreaterThan(0);
    expect(stubPids(), "the original Claude still runs, and nothing was resumed").toEqual([oldStub]);
    expect((await tmux(`capture-pane -p -t ${q(pane)} -S -300`)).split("\n").filter((line) => line.startsWith("stub conversation"))).toHaveLength(1);
    expect(events().map((e) => [e.type, e.outcome ?? null])).toEqual([["seat.restart_in_place_started", null], ["seat.restart_in_place_finished", "not_started"]]);
    // The launch was never recorded: the rotation proof the running Claude stands on is kept, column for column.
    expect(fullSessionRows()).toEqual(rowsBefore);

    const again = await post("restart-plan");
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body).toMatchObject({ ok: true, planOnly: true, paneShape: shape, conversation: { requested: TOKEN, proof: "rotation" },
      process: { pid: oldStub }, lastRestart: { outcome: "not_started" } });
    expect(again.body.staleRestart).toBeUndefined();
  }, 90_000);
});
