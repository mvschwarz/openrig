// #3766 — native harness for a Claude seat's in-place restart, on macOS as well as Linux: a REAL tmux server on a
// private -L socket (and a private TMUX_TMPDIR, so even an unnamed tmux call can't reach another server), a compiled stub
// `claude` (no real Claude, no account, no credentials), the REAL ClaudeCodeAdapter with a SeatLaunchEnvironment as the
// daemon wires it, the production route factory, and the default process readers (macOS: ps, the KERN_PROCARGS2 launch
// record and lsof; Linux: /proc). Both pane shapes.
//
// The stub draws what Claude's resume probe reads (the "Claude Code v" header and the ❯ composer), answers --help with
// the options the continuation maps, and --version. Every launch names the stub by its absolute path; the pane's PATH
// has no other `claude`, and an in-pane preflight refuses to start anything unless `claude` resolves to the stub.
// Processes are found by their command line's first word (the stub's absolute path), never by matching text.
import { describe, it, expect, afterAll } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

const pexec = promisify(execFile);
const SOCK = `openrig-claude-restart-${process.pid}`;
const root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-claude-restart-native-")));
const tmuxDir = nodePath.join(root, "tmux");
fs.mkdirSync(tmuxDir, { recursive: true, mode: 0o700 });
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
const TOKEN = "3766c0de-0000-4000-8000-00000000c1a0";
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
  signal(SIGTERM, bye);
  const char *conversation = "?";
  for (int i = 1; i + 1 < argc; i++) if (strcmp(argv[i], "--resume") == 0 || strcmp(argv[i], "-r") == 0) conversation = argv[i + 1];
  if (!getenv("STUB_QUIET")) for (int i = 1; i <= 30; i++) printf("history line %d from pid %d\\n", i, (int)getpid());
  printf("\\xe2\\x95\\xad\\xe2\\x94\\x80\\xe2\\x94\\x80\\xe2\\x94\\x80\\n");
  printf(" Claude Code v2.1.999-stub\\n");
  printf("stub conversation %s pid %d\\n", conversation, (int)getpid());
  printf("\\xe2\\x94\\x80\\xe2\\x94\\x80\\xe2\\x94\\x80\\n\\xe2\\x9d\\xaf \\n\\xe2\\x94\\x80\\xe2\\x94\\x80\\xe2\\x94\\x80\\n");
  fflush(stdout);
  for (;;) pause();
}
`;

const sessions: string[] = [];
const pids = new Set<number>();
afterAll(async () => {
  for (const name of sessions) await tmux(`kill-session -t ${q(name)}`).catch(() => {});
  for (const pid of pids) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
  // The private server exits with its last session; its socket lives in the private TMUX_TMPDIR under root.
  fs.rmSync(root, { recursive: true, force: true });
});

const bin = nodePath.join(root, "bin");
const stub = nodePath.join(bin, "claude");
const configDir = nodePath.join(root, "claude-config");
const work = nodePath.join(root, "work");
const launchPath = `${bin}:/usr/bin:/bin`;

/** Every running process, with its parent and its full command line (one ps read; no /proc). */
function processTable(): Array<{ pid: number; ppid: number; args: string }> {
  const out = execFileSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,args="], { env: cleanEnv, encoding: "utf8" });
  return out.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), args: m[3]! }] : [];
  });
}
/** Running stub processes: their command line's first word is the stub's absolute path. */
function stubPids(): number[] {
  return processTable().filter((row) => row.args === stub || row.args.startsWith(`${stub} `)).map((row) => row.pid);
}
function argsOf(pid: number): string | null { return processTable().find((row) => row.pid === pid)?.args ?? null; }
function parentOf(pid: number): number | null { return processTable().find((row) => row.pid === pid)?.ppid ?? null; }

async function panePid(pane: string): Promise<number> {
  return Number((await tmux(`display-message -p -t ${q(pane)} '#{pane_pid}'`)).trim());
}

describe.runIf(available()).sequential("Claude in-place restart, native (private tmux socket, stub claude)", () => {
  async function setup(shape: "shell_backed" | "direct_native", opts: { quiet?: boolean } = {}) {
    for (const name of sessions) await tmux(`kill-session -t ${q(name)}`).catch(() => {});
    for (let i = 0; i < 50 && stubPids().length > 0; i++) await sleep(100);
    expect(stubPids(), "no stub left from an earlier case").toEqual([]);
    for (const dir of [bin, configDir, work]) fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(stub)) {
      fs.writeFileSync(nodePath.join(root, "claude.c"), STUB_C);
      execFileSync("cc", ["-o", stub, nodePath.join(root, "claude.c")], { env: cleanEnv });
      fs.writeFileSync(nodePath.join(bin, "rig"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    const resolved = execFileSync("/bin/sh", ["-c", "command -v claude"], { env: { PATH: launchPath }, encoding: "utf8" }).trim();
    if (resolved !== stub) throw new Error(`Refusing to run: claude on the pinned PATH is ${resolved}, not the stub.`);
    expect(configDir).not.toBe(nodePath.join(os.homedir(), ".claude"));

    const seat = `dev-claude@${shape === "shell_backed" ? "shell" : "native"}-rig`;
    sessions.push(seat);
    const db = createFullTestDb();
    const realTmux = new TmuxAdapter(exec);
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
    setupApp.sessionRegistry.updateResumeToken(session.id, "claude_id", TOKEN, "scrape");

    // The running Claude: a launch with options the continuation maps, and the conversation. (An option OpenRig's argv
    // reader doesn't know, --add-dir included, makes the conversation unprovable: the restart refuses before any signal.)
    const running = [stub, "--model", "stub-model", "--effort", "high", "--settings", CUSTOM_SETTINGS, "--name", seat, "--resume", TOKEN];
    const launch = running.map(q).join(" ");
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
      const sent = await realTmux.sendShellCommand(seat, `${preflight} && exec ${launch} || echo PREFLIGHT-REFUSED`);
      if (!sent.ok) throw new Error(sent.message);
    } else {
      const script = `${preflight} || { echo PREFLIGHT-REFUSED; exec sleep 30; }; exec ${launch}`;
      await tmux(`-f /dev/null new-session -d -s ${q(seat)} -x 120 -y 30 -c ${q(work)} ${env} ${[...cleanStart, "/bin/sh", "-c", script].map(q).join(" ")}`);
    }
    for (let i = 0; i < 50 && stubPids().length === 0; i++) await sleep(100);
    await sleep(300);
    const refused = (await tmux(`capture-pane -p -t ${q(seat)} -S -200`)).split("\n").some((line) => line.trim() === "PREFLIGHT-REFUSED");
    expect(refused, "the in-pane preflight found the stub and the temp CLAUDE_CONFIG_DIR").toBe(false);
    const pane = (await tmux(`list-panes -t ${q(seat)} -F '#{pane_id}'`)).trim();
    setupApp.sessionRegistry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: seat, tmuxPane: pane });
    for (const pid of stubPids()) pids.add(pid);
    expect(stubPids(), "exactly one stub claude, started by the pane").toHaveLength(1);

    const post = async (route: string, body: Record<string, unknown> = {}) => {
      const res = await setupApp.app.request(`/api/seat/${route}/${encodeURIComponent(seat)}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() as Record<string, any> };
    };
    const sessionRows = () => db.prepare("SELECT id, node_id, session_name, status, resume_type, resume_token FROM sessions WHERE node_id = ? ORDER BY id").all(node.id);
    const tenures = () => db.prepare("SELECT * FROM occupant_tenures WHERE node_id = ?").all(node.id);
    const events = () => (db.prepare("SELECT type, payload FROM events WHERE node_id = ? AND type LIKE 'seat.restart_in_place%' ORDER BY seq").all(node.id) as Array<{ type: string; payload: string }>)
      .map((row) => ({ type: row.type, ...JSON.parse(row.payload) as Record<string, any> }));
    return { seat, pane, post, sessionRows, tenures, events };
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
    for (const pid of stubPids()) pids.add(pid);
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

    // A second restart from a fresh plan, in the same pane again.
    const plan2 = await post("restart-plan");
    const second = await post("restart", { reason: `native ${shape} round 2`, fingerprint: plan2.body.fingerprint });
    expect(second.body, JSON.stringify(second.body)).toMatchObject({ ok: true, outcome: "restarted", pane, paneShape: shape });
    for (const pid of stubPids()) pids.add(pid);
    expect(stubPids()).toEqual([second.body.newProcess.pid]);
    expectResumeArgs(argsOf(second.body.newProcess.pid));
    if (shape === "shell_backed") expect(await panePid(pane)).toBe(rootBefore);
    expect(sessionRows()).toEqual(rowsBefore);
  }, 90_000);
});
