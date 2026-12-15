// #3766 fleet form, native: a REAL tmux server on a private -L socket (and a private TMUX_TMPDIR), a compiled stub
// `claude` (no real Claude, no account), the REAL ClaudeCodeAdapter and the production routes. One rig with two Claude
// seats, one of each pane shape, planned and applied as a fleet: each is restarted in its own pane on its own
// conversation, one after the other, with the run's handle on its restart journal; planned again, both read nothing to
// change. This proves OpenRig's plumbing, not that a real Claude update reaches the conversation (see the PR body).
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
import { fleetRuns } from "../src/domain/claude-fleet-restart.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { makeNativeTmuxDir } from "./helpers/native-tmux-dir.js";

const pexec = promisify(execFile);
const SOCK = `openrig-claude-fleet-${process.pid}`;
const root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-claude-fleet-native-")));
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

function available(): boolean {
  try {
    execFileSync("sh", ["-c", "command -v tmux && command -v cc && command -v ps"], { env: cleanEnv, stdio: "ignore" });
    return process.platform === "darwin" || fs.existsSync("/proc/self/environ");
  } catch { return false; }
}

const HELP = [
  "Usage: claude [options] [command] [prompt]", "", "Options:",
  "  --model <model>                 Model for the current session",
  "  --settings <file-or-json>       Path to a settings JSON file or a JSON string",
  "  -n, --name <name>               A name for this session",
  "  -r, --resume [value]            Resume a conversation by session ID",
  "  -v, --version                   Output the version number",
  "  -h, --help                      Display help for command", "",
].join("\\n");

const STUB_C = `
#include <stdio.h>
#include <string.h>
#include <signal.h>
#include <unistd.h>
static void bye(int s) { (void)s; _exit(0); }
int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "--version") == 0) { puts("2.1.999 (Claude Code)"); return 0; }
  if (argc > 1 && strcmp(argv[1], "--help") == 0) { fputs("${HELP}", stdout); return 0; }
  signal(SIGTERM, bye);
  const char *conversation = "?";
  for (int i = 1; i + 1 < argc; i++) if (strcmp(argv[i], "--resume") == 0) conversation = argv[i + 1];
  printf("\\xe2\\x95\\xad\\xe2\\x94\\x80\\xe2\\x94\\x80\\xe2\\x94\\x80\\n Claude Code v2.1.999-stub\\nstub conversation %s pid %d\\n", conversation, (int)getpid());
  printf("\\xe2\\x94\\x80\\xe2\\x94\\x80\\xe2\\x94\\x80\\n\\xe2\\x9d\\xaf \\n\\xe2\\x94\\x80\\xe2\\x94\\x80\\xe2\\x94\\x80\\n");
  fflush(stdout);
  for (;;) pause();
}
`;

const bin = nodePath.join(root, "bin");
const stub = nodePath.join(bin, "claude");
const configDir = nodePath.join(root, "claude-config");
const work = nodePath.join(root, "work");
const launchPath = `${bin}:/usr/bin:/bin`;
const sessions: string[] = [];
const PS_ARGS = ["-A", "-ww", "-o", "pid=,ppid=,args="];
function processTable(): Array<{ pid: number; args: string }> {
  return execFileSync("ps", PS_ARGS, { env: cleanEnv, encoding: "utf8" }).split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), args: m[3]! }] : [];
  });
}
/** The stubs resuming this conversation (each run's tokens are its own, so concurrent runs can't see each other's). */
const claudesOn = (token: string) => processTable().filter((row) => (row.args === stub || row.args.startsWith(`${stub} `)) && row.args.split(" ").includes(token));

afterAll(async () => {
  fleetRuns.reset();
  for (const name of sessions) await tmux(`kill-session -t ${q(name)}`).catch(() => {});
  for (const row of processTable().filter((r) => r.args.startsWith(`${stub} `))) { try { process.kill(row.pid, "SIGKILL"); } catch { /* gone */ } }
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(tmuxDir, { recursive: true, force: true });
});

describe.runIf(available())("Claude fleet restart, native (private tmux socket, stub claude)", { concurrent: false }, () => {
  it("restarts each seat of both pane shapes in its own pane on its own conversation, one after the other, marked with the run", async () => {
    for (const dir of [bin, configDir, work]) fs.mkdirSync(dir, { recursive: true });
    const source = nodePath.join(root, "claude.c");
    fs.writeFileSync(source, STUB_C);
    execFileSync("cc", ["-o", stub, source], { env: cleanEnv });
    fs.writeFileSync(nodePath.join(bin, "rig"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const resolved = execFileSync("/bin/sh", ["-c", "command -v claude"], { env: { PATH: launchPath }, encoding: "utf8" }).trim();
    if (resolved !== stub) throw new Error(`Refusing to run: claude on the pinned PATH is ${resolved}, not the stub.`);

    const db = createFullTestDb();
    const realTmux = new TmuxAdapter(exec);
    const seatLaunchEnvironment = new SeatLaunchEnvironment(realTmux, { PATH: launchPath, OPENRIG_HOME: root }, work, nodePath.join(bin, "rig"));
    const adapter = new ClaudeCodeAdapter({ tmux: realTmux, seatLaunchEnvironment, stateDir: root,
      fsOps: { readFile: (p) => fs.readFileSync(p, "utf8"), writeFile: () => {}, exists: (p) => fs.existsSync(p), mkdirp: () => {}, homedir: root } });
    const app = createTestApp(db, { tmux: realTmux, adapters: { "claude-code": adapter },
      appDeps: { seatActivityService: { getSeatState: () => ({ seatNodeId: "", activity: "idle-at-prompt", needsInput: { count: 0, reason: null },
        needsInputEvidence: null, decidedBy: null, seq: 1, changedAt: "", rungs: [], lastSwap: null }) } as never } });
    const rig = app.rigRepo.createRig("fleet-rig");
    const seats: Array<{ seat: string; shape: "shell_backed" | "direct_native"; token: string; pane: string; nodeId: string; oldPid: number }> = [];
    for (const shape of ["direct_native", "shell_backed"] as const) {
      const logical = shape === "shell_backed" ? "a.shell" : "b.native";
      const seat = `${logical.replace(".", "-")}@fleet-rig`;
      const token = randomUUID();
      sessions.push(seat);
      const node = app.rigRepo.addNode(rig.id, logical, { runtime: "claude-code", cwd: work });
      const session = app.sessionRegistry.registerSession(node.id, seat);
      app.sessionRegistry.updateStatus(session.id, "running");
      app.sessionRegistry.updateResumeToken(session.id, "claude_id", token, "scrape");
      const launch = [stub, "--model", "stub-model", "--name", seat, "--resume", token].map(q).join(" ");
      const env = `-e ${q(`PATH=${launchPath}`)} -e ${q(`CLAUDE_CONFIG_DIR=${configDir}`)} -e ${q(`HOME=${root}`)}`;
      const cleanStart = ["env", "-i", `PATH=${launchPath}`, `HOME=${root}`, `CLAUDE_CONFIG_DIR=${configDir}`, "TERM=screen"];
      if (shape === "shell_backed") {
        const shell = fs.existsSync("/bin/zsh") ? ["/bin/zsh", "-f"] : ["/bin/sh"];
        await tmux(`-f /dev/null new-session -d -s ${q(seat)} -x 120 -y 30 -c ${q(work)} ${env} ${[...cleanStart, ...shell].map(q).join(" ")}`);
        await sleep(300);
        const sent = await realTmux.sendShellCommand(seat, `exec ${launch}`);
        if (!sent.ok) throw new Error(sent.message);
      } else {
        await tmux(`-f /dev/null new-session -d -s ${q(seat)} -x 120 -y 30 -c ${q(work)} ${env} ${[...cleanStart, "/bin/sh", "-c", `exec ${launch}`].map(q).join(" ")}`);
      }
      for (let i = 0; i < 50 && claudesOn(token).length === 0; i++) await sleep(100);
      await sleep(300);
      const pane = (await tmux(`list-panes -t ${q(seat)} -F '#{pane_id}'`)).trim();
      app.sessionRegistry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: seat, tmuxPane: pane });
      const running = claudesOn(token);
      expect(running, `${seat}: one Claude on its conversation`).toHaveLength(1);
      seats.push({ seat, shape, token, pane, nodeId: node.id, oldPid: running[0]!.pid });
    }
    const request = async (method: "GET" | "POST", path: string, body?: unknown) => {
      const res = await app.app.request(`/api/seat/${path}`, { method, headers: { "Content-Type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, body: await res.json() as Record<string, any> };
    };

    const plan = await request("POST", "restart-fleet-plan", { rigs: ["fleet-rig"] });
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    expect(plan.body.plan.selection).toMatch(/^Claude Code only/);
    expect(plan.body.plan.rows.map((r: any) => [r.seat, r.verdict])).toEqual([["a-shell@fleet-rig", "would_restart"], ["b-native@fleet-rig", "would_restart"]]);
    for (const s of seats) expect(claudesOn(s.token).map((r) => r.pid), `${s.seat}: the plan stopped nothing`).toEqual([s.oldPid]);

    const applied = await request("POST", "restart-fleet", { rigs: ["fleet-rig"], digest: plan.body.plan.digest, reason: "fleet native test" });
    expect(applied.status, JSON.stringify(applied.body)).toBe(202);
    const handle = applied.body.run.handle as string;
    const run = await fleetRuns.settled(handle);
    expect(run!.outcome, JSON.stringify(run)).toBe("completed");
    expect(Object.fromEntries(run!.results.map((r) => [r.seat, r.kind]))).toEqual({ "a-shell@fleet-rig": "restarted", "b-native@fleet-rig": "restarted" });

    for (const s of seats) {
      const now = claudesOn(s.token);
      expect(now, `${s.seat} (${s.shape}): one Claude on its own conversation`).toHaveLength(1);
      expect(now[0]!.pid, `${s.seat}: a new process`).not.toBe(s.oldPid);
      expect(now[0]!.args.split(" ").filter((w) => w === "--resume")).toHaveLength(1);
      expect((await tmux(`list-panes -t ${q(s.seat)} -F '#{pane_id}'`)).trim(), `${s.seat}: the same pane`).toBe(s.pane);
      const result = run!.results.find((r) => r.seat === s.seat)!;
      expect(result.verify?.conversation, `${s.seat}: the conversation it resumed`).not.toBe("unproven");
    }
    // One after the other: the first seat's restart finished before the second's started. Each carries the run's handle.
    const events = (db.prepare("SELECT type, payload FROM events WHERE type LIKE 'seat.restart_in_place%' ORDER BY seq").all() as Array<{ type: string; payload: string }>)
      .map((row) => ({ type: row.type, ...JSON.parse(row.payload) as { sessionName: string; fleetRun?: string; reason?: string } }));
    expect(events.map((e) => [e.type.replace("seat.restart_in_place_", ""), e.sessionName, e.fleetRun])).toEqual([
      ["started", "a-shell@fleet-rig", handle], ["finished", "a-shell@fleet-rig", handle],
      ["started", "b-native@fleet-rig", handle], ["finished", "b-native@fleet-rig", handle]]);
    expect(events[0]!.reason).toBe("fleet native test");

    // The view, and the same run after a daemon restart (memory gone): rebuilt from the journals, nothing resumed.
    expect((await request("GET", `restart-fleet/${handle}`)).body.run).toMatchObject({ handle, state: "ended", outcome: "completed" });
    fleetRuns.reset();
    const rebuilt = await request("GET", `restart-fleet/${handle}`);
    expect(rebuilt.body.run).toMatchObject({ reconstructed: true });
    expect(rebuilt.body.run.results.map((r: any) => r.kind)).toEqual(["restarted", "restarted"]);

    // Planned again, each seat reads nothing to change: its replacement's launch record holds the version it started on.
    const again = await request("POST", "restart-fleet-plan", { rigs: ["fleet-rig"] });
    expect(again.body.plan.rows.map((r: any) => [r.seat, r.verdict]), JSON.stringify(again.body.plan.rows.map((r: any) => r.reasons))).toEqual([
      ["a-shell@fleet-rig", "nothing_to_change"], ["b-native@fleet-rig", "nothing_to_change"]]);
    db.close();
  }, 120_000);
});
