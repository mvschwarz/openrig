// #3766 slice 02 — the hook and identity fence on a real pane. A REAL tmux server on a private -L socket (and a private
// TMUX_TMPDIR), a compiled stub `claude` that runs the REAL hook scripts the way Claude runs a SessionStart hook (its own
// child, `/bin/sh -c`, the hook input on stdin): assets/claude-hook-bridge.cjs `waiter` and the openrig-core plugin's
// activity-relay.cjs, which reports the session identity. The daemon is the production app (createTestApp: real routes,
// SeatLifecycleService, HookBridge, delivery guard, the default process readers) served over HTTP on 127.0.0.1 only, on
// a port the OS picks, with a token made for this run; the hooks reach it by OPENRIG_URL as a seat's hooks do.
//
// Observation only: the server's fetch is wrapped to record each hook request, the daemon's answer, and which stub the
// hook ran under when it was answered (walked up from the hook's pid with ps). Nothing the product checks is replaced.
import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { HookBridge } from "../src/domain/hook-bridge.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { makeNativeTmuxDir } from "./helpers/native-tmux-dir.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";

const pexec = promisify(execFile);
const SOCK = `openrig-claude-fence-${process.pid}`;
const root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-claude-fence-native-")));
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
const HOOK_TOKEN = randomBytes(24).toString("hex");

const daemonDir = nodePath.resolve(import.meta.dirname, "..");
const SOURCE_BRIDGE = nodePath.join(daemonDir, "assets", "claude-hook-bridge.cjs");
const SOURCE_RELAY_DIR = nodePath.join(daemonDir, "assets", "plugins", "openrig-core", "hooks", "scripts");
// The stub runs this run's own copies of the real scripts, so their paths mark this run's hook processes: teardown finds
// them by path, also once orphaned, and never another run's, or a daemon's from this checkout, running the originals.
const BRIDGE = nodePath.join(root, "hooks", "claude-hook-bridge.cjs");
const RELAY = nodePath.join(root, "hooks", "relay", "activity-relay.cjs");
if (fs.existsSync(SOURCE_BRIDGE) && fs.existsSync(nodePath.join(SOURCE_RELAY_DIR, "activity-relay.cjs"))) {
  fs.mkdirSync(nodePath.dirname(RELAY), { recursive: true });
  fs.copyFileSync(SOURCE_BRIDGE, BRIDGE);
  // The relay loads helpers from beside itself: its whole folder comes along.
  fs.cpSync(SOURCE_RELAY_DIR, nodePath.dirname(RELAY), { recursive: true });
}

function available(): boolean {
  try {
    execFileSync("sh", ["-c", "command -v tmux && command -v cc && command -v ps"], { env: cleanEnv, stdio: "ignore" });
    return (process.platform === "darwin" || fs.existsSync("/proc/self/environ")) && fs.existsSync(BRIDGE) && fs.existsSync(RELAY);
  } catch { return false; }
}

const HELP = [
  "Usage: claude [options] [command] [prompt]", "", "Options:",
  "  --model <model>                 Model for the current session",
  "  --settings <file-or-json>       Path to a settings JSON file or a JSON string",
  "  -n, --name <name>               A name for this session",
  "  -r, --resume [value]            Resume a conversation by session ID",
  "",
].join("\\n");

// On start the stub runs Claude's SessionStart hooks as its own children, through /bin/sh -c, the hook input on stdin:
// the bridge's waiter at once, and the identity relay after STUB_IDENTITY_DELAY seconds when that is set (a delayed hook).
const STUB_C = `
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <signal.h>
#include <unistd.h>
static void bye(int s) { (void)s; _exit(0); }
static void hook(const char *script, const char *mode, const char *conversation, const char *delay) {
  char pre[64] = "";
  char cmd[8192];
  if (delay && *delay) snprintf(pre, sizeof pre, "sleep %s; ", delay);
  snprintf(cmd, sizeof cmd, "%sprintf '%%s' '{\\"hook_event_name\\":\\"SessionStart\\",\\"session_id\\":\\"%s\\",\\"source\\":\\"resume\\"}' | '%s' '%s' %s >> '%s' 2>&1",
    pre, conversation, NODE_BIN, script, mode, HOOK_LOG);
  if (fork() == 0) { execl("/bin/sh", "sh", "-c", cmd, (char *)0); _exit(127); }
}
int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "--version") == 0) { puts("2.1.999 (Claude Code)"); return 0; }
  if (argc > 1 && strcmp(argv[1], "--help") == 0) { fputs("${HELP}", stdout); return 0; }
  signal(SIGTERM, bye);
  signal(SIGCHLD, SIG_IGN);
  const char *conversation = "?";
  for (int i = 1; i + 1 < argc; i++) if (strcmp(argv[i], "--resume") == 0 || strcmp(argv[i], "-r") == 0) conversation = argv[i + 1];
  printf(" Claude Code v2.1.999-stub\\nstub conversation %s pid %d\\n", conversation, (int)getpid());
  printf("\\xe2\\x94\\x80\\xe2\\x94\\x80\\xe2\\x94\\x80\\n\\xe2\\x9d\\xaf \\n\\xe2\\x94\\x80\\xe2\\x94\\x80\\xe2\\x94\\x80\\n");
  fflush(stdout);
  if (getenv("OPENRIG_URL")) {
    hook(BRIDGE, "waiter", conversation, NULL);
    hook(RELAY, "", conversation, getenv("STUB_IDENTITY_DELAY"));
  }
  for (;;) pause();
}
`;

const bin = nodePath.join(root, "bin");
const stub = nodePath.join(bin, "claude");
const configDir = nodePath.join(root, "claude-config");
const work = nodePath.join(root, "work");
const hookLog = nodePath.join(root, "hooks.log");
const launchPath = `${bin}:/usr/bin:/bin`;

type Row = { pid: number; ppid: number; args: string };
const PS_ARGS = ["-A", "-ww", "-o", "pid=,ppid=,args="];
function parseTable(out: string): Row[] {
  return out.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), args: m[3]! }] : [];
  });
}
function processTable(): Row[] { return parseTable(execFileSync("ps", PS_ARGS, { env: cleanEnv, encoding: "utf8" })); }
const isStub = (row: Row) => row.args === stub || row.args.startsWith(`${stub} `);
function stubPids(): number[] { return processTable().filter(isStub).map((row) => row.pid); }
/** This file's hook processes still running: waiters and relays started from a stub (by their script path). */
function hookProcesses(): Row[] { return processTable().filter((row) => row.args.includes(BRIDGE) || row.args.includes(RELAY)); }
/** The stub a process runs under, walking up its parents; null when none (its Claude is gone). */
function stubAbove(rows: Row[], pid: number): number | null {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  let current = byPid.get(pid);
  for (let hops = 0; current && hops < 20; hops++) {
    if (isStub(current)) return current.pid;
    current = byPid.get(current.ppid);
  }
  return null;
}
function killOwn(): void {
  for (const row of processTable()) {
    if (isStub(row) || row.args.includes(BRIDGE) || row.args.includes(RELAY) || (row.args.startsWith("sh -c ") && row.args.includes(hookLog))) {
      try { process.kill(row.pid, "SIGKILL"); } catch { /* gone */ }
    }
  }
}

/** Each hook request the daemon answered: route, the hook's pid and the stub above it then, and the answer. */
interface Seen { at: number; route: string; hookPid: number | null; under: number | null; underRead: "answered" | "request" | null; family: string | null;
  generation: string | null; status: number; ok: unknown; code: unknown; stop: unknown; retryAfterMs: unknown; tokenPersisted: unknown; armId: unknown; error?: unknown }
const seen: Seen[] = [];
let currentApp: { fetch(request: Request): Response | Promise<Response> } | null = null;
let server: ServerType | null = null;
let baseUrl = "";

beforeAll(async () => {
  if (!available()) return;
  server = serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
    if (!currentApp) return new Response("no app", { status: 503 });
    const url = new URL(request.url);
    const watched = url.pathname.startsWith("/api/hook-bridge/") || url.pathname === "/api/activity/hooks";
    const body = watched ? await request.clone().json().catch(() => null) as Record<string, unknown> | null : null;
    const hookPid = typeof body?.hookPid === "number" ? body.hookPid : null;
    // A process table read as the request arrives, alongside the daemon's handling (it doesn't delay the hook).
    const atRequest = hookPid ? pexec("ps", PS_ARGS, { env: cleanEnv }).then((r) => parseTable(r.stdout), () => null) : null;
    const response = await currentApp.fetch(request);
    // The stub above the hook once the daemon has answered, the moment `at` records. Read before the answer, a Claude
    // stopped while the request was in flight would still show above a hook the daemon, reading its own table later, found
    // orphaned and told to stop. A waiter is still waiting for this reply. The identity relay isn't always: it gives up
    // after 1.5 s (its POST_TIMEOUT_MS) and exits, so on a slow answer it's gone from this read. A hook can't gain a Claude,
    // so for a hook that has exited, the read taken while its request arrived says which Claude it ran under.
    let under: number | null = null;
    let underRead: Seen["underRead"] = null;
    if (hookPid) {
      const answered = parseTable((await pexec("ps", PS_ARGS, { env: cleanEnv })).stdout);
      const requestRows = await atRequest;
      if (answered.some((row) => row.pid === hookPid) || !requestRows) { under = stubAbove(answered, hookPid); underRead = "answered"; }
      else { under = stubAbove(requestRows, hookPid); underRead = "request"; }
    }
    if (watched && body) {
      const out = await response.clone().json().catch(() => ({})) as Record<string, unknown>;
      seen.push({ at: Date.now(), route: url.pathname.replace(/^\/api\//, ""), hookPid, under, underRead, family: typeof body.eventFamily === "string" ? body.eventFamily : null,
        generation: typeof body.generation === "string" ? body.generation : null, status: response.status, ok: out.ok, code: out.code, stop: out.stop, retryAfterMs: out.retryAfterMs, tokenPersisted: out.tokenPersisted, armId: out.armId, ...(response.status >= 500 ? { error: (await response.clone().text()).slice(0, 200) } : {}) });
    }
    return response;
  } });
  await new Promise<void>((resolve) => server!.once("listening", () => resolve()));
  const address = server.address() as AddressInfo;
  expect(address.address).toBe("127.0.0.1");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await tmux("kill-server").catch(() => {}); // -L ${SOCK}: this file's private server only (see exec)
  killOwn();
  await new Promise<void>((resolve) => server ? server.close(() => resolve()) : resolve());
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(tmuxDir, { recursive: true, force: true });
});

async function waitFor<T>(what: string, read: () => T | undefined | null | false, ms = 20_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    // The waiters' 1 s polls would fill the tail: the other hook requests are listed apart from the latest polls.
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}. Seen: ${JSON.stringify(seen.filter((s) => s.route !== "hook-bridge/poll").slice(-12))}`
      + ` Latest polls: ${JSON.stringify(seen.filter((s) => s.route === "hook-bridge/poll").slice(-4))}`);
    await sleep(100);
  }
}

/** The stub `claude` and a no-op `rig` in this run's bin, built once. */
function compileStub(): void {
  if (fs.existsSync(stub)) return;
  fs.mkdirSync(nodePath.dirname(stub), { recursive: true });
  for (const dir of [configDir, work, nodePath.join(root, "tmp")]) fs.mkdirSync(dir, { recursive: true });
  const source = nodePath.join(root, "claude.c");
  fs.writeFileSync(source, STUB_C);
  execFileSync("cc", [`-DNODE_BIN="${process.execPath}"`, `-DBRIDGE="${BRIDGE}"`, `-DRELAY="${RELAY}"`, `-DHOOK_LOG="${hookLog}"`, "-o", stub, source], { env: cleanEnv });
  fs.writeFileSync(nodePath.join(bin, "rig"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  expect(execFileSync("/bin/sh", ["-c", "command -v claude"], { env: { PATH: launchPath }, encoding: "utf8" }).trim()).toBe(stub);
}

describe.runIf(available())("Claude launch fence, native (private tmux socket, stub claude running the real hooks)", { concurrent: false }, () => {
  it("shell_backed: old hooks refused after an in-place restart, the replacement's accepted, a hand relaunch adopted, orphans stopped", async () => {
    compileStub();

    const seat = "dev-claude@fence-rig";
    const db = createFullTestDb();
    migrate(db, ALL_MIGRATIONS); // the delivery guard's tables, which the full test database leaves out
    const realTmux = new TmuxAdapter(exec);
    const guard = new SeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name), async () => {});
    realTmux.deliveryGuard = guard;
    const hookBridge = new HookBridge(db, { lease: (id, fn) => guard.exclusive(id, fn) });
    const seatLaunchEnvironment = new SeatLaunchEnvironment(realTmux, { PATH: launchPath, OPENRIG_HOME: root }, work, nodePath.join(bin, "rig"));
    const adapter = new ClaudeCodeAdapter({ tmux: realTmux, seatLaunchEnvironment, stateDir: root,
      fsOps: { readFile: (p) => fs.readFileSync(p, "utf8"), writeFile: () => {}, exists: (p) => fs.existsSync(p), mkdirp: () => {}, homedir: root } });
    const setupApp = createTestApp(db, { tmux: realTmux, adapters: { "claude-code": adapter }, activityHookToken: HOOK_TOKEN,
      appDeps: { hookBridge } });
    currentApp = setupApp.app;
    const rig = setupApp.rigRepo.createRig(seat.split("@")[1]!);
    const node = setupApp.rigRepo.addNode(rig.id, "dev.claude", { runtime: "claude-code", cwd: work });
    const session = setupApp.sessionRegistry.registerSession(node.id, seat);
    setupApp.sessionRegistry.updateStatus(session.id, "running");
    setupApp.sessionRegistry.updateResumeToken(session.id, "claude_id", TOKEN, "scrape");
    hookBridge.setPreference(node.id, true, "dev-qa@test", "native fence harness");
    const generation = setupApp.sessionRegistry.currentOccupantTenure(node.id)?.generationUuid ?? null;

    // The seat's environment, as a launched seat's hooks see it. TMPDIR keeps the relay's local records in this run's folder.
    const seatEnv: Record<string, string> = { PATH: launchPath, HOME: root, TMPDIR: nodePath.join(root, "tmp"), CLAUDE_CONFIG_DIR: configDir,
      OPENRIG_HOME: root, OPENRIG_URL: baseUrl, OPENRIG_ACTIVITY_HOOK_TOKEN: HOOK_TOKEN, OPENRIG_SESSION_NAME: seat, OPENRIG_NODE_ID: node.id,
      OPENRIG_RUNTIME: "claude-code", ...(generation ? { OPENRIG_OCCUPANT_GENERATION: generation } : {}), TERM: "screen" };
    const envFlags = Object.entries(seatEnv).map(([k, v]) => `-e ${q(`${k}=${v}`)}`).join(" ");
    const cleanStart = ["env", "-i", ...Object.entries(seatEnv).map(([k, v]) => `${k}=${v}`)];
    const shell = fs.existsSync("/bin/zsh") ? ["/bin/zsh", "-f"] : ["/bin/sh"];
    await tmux(`-f /dev/null new-session -d -s ${q(seat)} -x 120 -y 30 -c ${q(work)} ${envFlags} ${[...cleanStart, ...shell].map(q).join(" ")}`);
    await sleep(300);
    const pane = (await tmux(`list-panes -t ${q(seat)} -F '#{pane_id}'`)).trim();
    setupApp.sessionRegistry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: seat, tmuxPane: pane });
    // The first Claude: its identity hook is delayed 8 s, so it lands after the restart (a delayed hook of the old process).
    const launch = [stub, "--model", "stub-model", "--name", seat, "--resume", TOKEN].map(q).join(" ");
    const sent = await realTmux.sendShellCommand(seat, `STUB_IDENTITY_DELAY=8 exec ${launch}`);
    if (!sent.ok) throw new Error(sent.message);
    const [oldClaude] = await waitFor("the first stub", () => { const p = stubPids(); return p.length === 1 ? p : null; });
    // Before any fence: the old Claude's waiter arms as today.
    const oldArm = await waitFor("the old waiter's arm", () => seen.find((s) => s.route === "hook-bridge/arm" && s.under === oldClaude && s.ok === true));
    const oldWaiterPid = oldArm.hookPid!;
    expect(setupApp.sessionRegistry.launchFence(node.id), "no fence before the restart").toBeNull();

    const sessionRow = () => db.prepare("SELECT resume_token, resume_launch_token, resume_launch_process FROM sessions WHERE id = ?").get(session.id) as
      { resume_token: string; resume_launch_token: string | null; resume_launch_process: string | null };
    const post = async (route: string, body: Record<string, unknown> = {}) => {
      const res = await setupApp.app.request(`/api/seat/${route}/${encodeURIComponent(seat)}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() as Record<string, any> };
    };

    // (1) The in-place restart.
    const plan = await post("restart-plan");
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    const restartAt = Date.now();
    const result = await post("restart", { reason: "native fence", fingerprint: plan.body.fingerprint });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body, JSON.stringify(result.body)).toMatchObject({ ok: true, outcome: "restarted" });
    const replacement = result.body.newProcess.pid as number;
    expect(stubPids()).toEqual([replacement]);
    const fence = setupApp.sessionRegistry.launchFence(node.id);
    expect(fence, "the fence is required on the replacement").toMatchObject({ state: "required", process: { pid: replacement } });

    // The replacement's own hooks: its waiter arms (after any "try again" while pending) and its identity is recorded.
    await waitFor("the replacement's waiter armed", () => seen.find((s) => s.route === "hook-bridge/arm" && s.under === replacement && s.ok === true));
    await waitFor("the replacement's identity recorded", () => seen.find((s) => s.route === "activity/hooks" && s.family === "session_identity"
      && s.under === replacement && s.ok === true && s.tokenPersisted === true));
    // The old Claude's leftover waiter: its next request after the restart is refused with stop, and it exits.
    const oldStop = await waitFor("the old waiter refused", () => seen.find((s) => s.hookPid === oldWaiterPid && s.at > restartAt && s.stop === true));
    expect(oldStop, JSON.stringify(oldStop)).toMatchObject({ status: 409, code: "hook_bridge_retired_process", under: null });
    await waitFor("the old waiter to exit", () => !processTable().some((row) => row.pid === oldWaiterPid));
    // The old Claude's delayed identity hook lands after the restart: not recorded.
    const oldIdentity = await waitFor("the old identity hook", () => seen.find((s) => s.route === "activity/hooks" && s.family === "session_identity"
      && s.at > restartAt && s.under === null), 20_000);
    expect(oldIdentity, JSON.stringify(oldIdentity)).toMatchObject({ status: 409, code: "identity_retired_process", tokenPersisted: false });
    expect(sessionRow().resume_token).toBe(TOKEN);

    // A Claude of the same occupant still running outside the pane (another tmux session, the seat's environment): its
    // waiter and its identity are refused, and it doesn't take the seat over.
    const otherSession = "dev-claude-stray";
    await tmux(`-f /dev/null new-session -d -s ${q(otherSession)} -x 120 -y 30 -c ${q(work)} ${envFlags} ${[...cleanStart, stub, "--resume", TOKEN].map(q).join(" ")}`);
    const stray = await waitFor("the stray stub", () => stubPids().find((pid) => pid !== replacement));
    const strayArm = await waitFor("the stray waiter's answer", () => seen.find((s) => s.route === "hook-bridge/arm" && s.under === stray));
    expect(strayArm, JSON.stringify(strayArm)).toMatchObject({ status: 409, code: "hook_bridge_retired_process", stop: true });
    const strayIdentity = await waitFor("the stray identity's answer", () => seen.find((s) => s.route === "activity/hooks" && s.family === "session_identity" && s.under === stray));
    expect(strayIdentity, JSON.stringify(strayIdentity)).toMatchObject({ status: 409, code: "identity_retired_process", tokenPersisted: false });
    expect(setupApp.sessionRegistry.launchFence(node.id)).toMatchObject({ state: "required", process: { pid: replacement } });
    await tmux(`kill-session -t ${q(otherSession)}`);
    await waitFor("the stray stub to exit", () => !stubPids().includes(stray));

    // (2) The person quits the replacement and starts Claude by hand in the pane: that launch is recorded.
    const replacementWaiter = seen.find((s) => s.route === "hook-bridge/arm" && s.under === replacement && s.ok === true)!.hookPid!;
    process.kill(replacement, "SIGTERM");
    await waitFor("the replacement to exit", () => !stubPids().includes(replacement));
    await sleep(500);
    const handAt = Date.now();
    await tmux(`send-keys -t ${q(pane)} -l -- ${q(`${q(stub)} --model stub-model --resume ${TOKEN}`)}`);
    await tmux(`send-keys -t ${q(pane)} Enter`);
    const hand = await waitFor("the hand-started stub", () => stubPids()[0]);
    await waitFor("the hand-started waiter armed", () => seen.find((s) => s.route === "hook-bridge/arm" && s.under === hand && s.ok === true));
    await waitFor("the hand-started identity recorded", () => seen.find((s) => s.route === "activity/hooks" && s.family === "session_identity"
      && s.under === hand && s.ok === true && s.tokenPersisted === true));
    const adopted = setupApp.sessionRegistry.launchFence(node.id);
    expect(adopted, "the hand launch is the seat's canonical process now").toMatchObject({ state: "required", process: { pid: hand } });
    const row = sessionRow();
    expect(JSON.parse(row.resume_launch_process!)).toMatchObject({ pid: hand });
    expect(JSON.parse(row.resume_launch_process!).token, "fresh evidence: no token, never rotation proof").toBeUndefined();
    expect(row.resume_launch_token).toBeNull();
    // (3) The replacement's waiter, left behind when it quit: told to stop, and gone.
    const leftStop = await waitFor("the replacement's leftover waiter refused", () => seen.find((s) => s.hookPid === replacementWaiter && s.at > handAt - 2000 && s.stop === true));
    expect(leftStop, JSON.stringify(leftStop)).toMatchObject({ status: 409, code: "hook_bridge_retired_process", under: null });
    await waitFor("the replacement's leftover waiter to exit", () => !processTable().some((p) => p.pid === replacementWaiter));
    // Only the hand-started Claude's waiter is still running.
    const waiters = hookProcesses().filter((p) => p.args.startsWith(`${process.execPath} ${BRIDGE}`)); // the node waiter, not its sh -c
    expect(waiters.map((p) => stubAbove(processTable(), p.pid)), "only the current Claude's waiter remains").toEqual([hand]);

    fs.writeFileSync(nodePath.join(process.env["QA_DUMP"] ?? root, "fence-seen.json"), JSON.stringify({ oldClaude, replacement, stray, hand, seen }, null, 1));
  }, 180_000);
  // dev-qa's real-Claude finding on fb64fd3ea: an account switch relaunches the seat under a new occupant tenure, in a
  // new pane shell, while the tmux session's environment still names the first tenure. The restart's replacement must
  // launch under the current tenure (the one its fence and the bridge admit), so its waiter arms.
  it("shell_backed, after a new occupant tenure: the replacement launches under the current tenure and its waiter arms", async () => {
    compileStub();
    const seat = "dev-claude@tenure-rig";
    const token = randomUUID();
    const mine = () => processTable().filter((row) => isStub(row) && row.args.includes(token)).map((row) => row.pid);
    const db = createFullTestDb();
    migrate(db, ALL_MIGRATIONS);
    const realTmux = new TmuxAdapter(exec);
    const guard = new SeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name), async () => {});
    realTmux.deliveryGuard = guard;
    const hookBridge = new HookBridge(db, { lease: (id, fn) => guard.exclusive(id, fn) });
    const seatLaunchEnvironment = new SeatLaunchEnvironment(realTmux, { PATH: launchPath, OPENRIG_HOME: root }, work, nodePath.join(bin, "rig"));
    const adapter = new ClaudeCodeAdapter({ tmux: realTmux, seatLaunchEnvironment, stateDir: root,
      fsOps: { readFile: (p) => fs.readFileSync(p, "utf8"), writeFile: () => {}, exists: (p) => fs.existsSync(p), mkdirp: () => {}, homedir: root } });
    const setupApp = createTestApp(db, { tmux: realTmux, adapters: { "claude-code": adapter }, activityHookToken: HOOK_TOKEN, appDeps: { hookBridge } });
    currentApp = setupApp.app;
    const rig = setupApp.rigRepo.createRig(seat.split("@")[1]!);
    const node = setupApp.rigRepo.addNode(rig.id, "dev.claude", { runtime: "claude-code", cwd: work });
    const session = setupApp.sessionRegistry.registerSession(node.id, seat);
    setupApp.sessionRegistry.updateStatus(session.id, "running");
    setupApp.sessionRegistry.updateResumeToken(session.id, "claude_id", token, "scrape");
    hookBridge.setPreference(node.id, true, "dev-qa@test", "native tenure harness");
    const first = setupApp.sessionRegistry.currentOccupantTenure(node.id)!.generationUuid;
    const envFor = (generation: string): Record<string, string> => ({ PATH: launchPath, HOME: root, TMPDIR: nodePath.join(root, "tmp"),
      CLAUDE_CONFIG_DIR: configDir, OPENRIG_HOME: root, OPENRIG_URL: baseUrl, OPENRIG_ACTIVITY_HOOK_TOKEN: HOOK_TOKEN, OPENRIG_SESSION_NAME: seat,
      OPENRIG_NODE_ID: node.id, OPENRIG_RUNTIME: "claude-code", OPENRIG_OCCUPANT_GENERATION: generation, TERM: "screen" });
    // The account switch: a new tenure, and a pane shell started with it; the session's environment keeps the first.
    const current = setupApp.sessionRegistry.mintOccupantTenure(node.id, "initial").generationUuid;
    expect(current).not.toBe(first);
    const envFlags = Object.entries(envFor(first)).map(([k, v]) => `-e ${q(`${k}=${v}`)}`).join(" ");
    const shell = fs.existsSync("/bin/zsh") ? ["/bin/zsh", "-f"] : ["/bin/sh"];
    const paneShell = ["env", "-i", ...Object.entries(envFor(current)).map(([k, v]) => `${k}=${v}`), ...shell];
    await tmux(`-f /dev/null new-session -d -s ${q(seat)} -x 120 -y 30 -c ${q(work)} ${envFlags} ${paneShell.map(q).join(" ")}`);
    await sleep(300);
    expect((await tmux(`show-environment -t ${q(seat)} OPENRIG_OCCUPANT_GENERATION`)).trim()).toBe(`OPENRIG_OCCUPANT_GENERATION=${first}`);
    const pane = (await tmux(`list-panes -t ${q(seat)} -F '#{pane_id}'`)).trim();
    setupApp.sessionRegistry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: seat, tmuxPane: pane });
    const sent = await realTmux.sendShellCommand(seat, `exec ${[stub, "--model", "stub-model", "--name", seat, "--resume", token].map(q).join(" ")}`);
    if (!sent.ok) throw new Error(sent.message);
    const [running] = await waitFor("the switched-in stub", () => { const p = mine(); return p.length === 1 ? p : null; });
    // The switch's own Claude runs under the current tenure (its pane shell's), and its waiter arms.
    expect(await waitFor("its waiter armed", () => seen.find((s) => s.route === "hook-bridge/arm" && s.under === running && s.ok === true)))
      .toMatchObject({ generation: current });

    const post = async (route: string, body: Record<string, unknown> = {}) => {
      const res = await setupApp.app.request(`/api/seat/${route}/${encodeURIComponent(seat)}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() as Record<string, any> };
    };
    const plan = await post("restart-plan");
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    const result = await post("restart", { reason: "native tenure", fingerprint: plan.body.fingerprint });
    expect(result.body, JSON.stringify(result.body)).toMatchObject({ ok: true, outcome: "restarted" });
    const replacement = result.body.newProcess.pid as number;
    expect(mine()).toEqual([replacement]);
    // The replacement's waiter speaks for the current tenure and arms; nothing of it is refused as a prior occupant's.
    const arm = await waitFor("the replacement's waiter armed", () => seen.find((s) => s.route === "hook-bridge/arm" && s.under === replacement && s.ok === true));
    expect(arm).toMatchObject({ generation: current });
    expect(seen.filter((s) => s.under === replacement && s.code === "hook_bridge_stale_occupant"), "no prior-occupant refusal").toEqual([]);
    expect(hookBridge.preference(node.id)).toMatchObject({ desired: true, armedGeneration: current });

    // dev-qa: the replacement's own environment names the current tenure, not the session environment's first one.
    const generationOf = (pid: number): string | null => {
      const env = process.platform === "linux"
        ? fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").join("\n")
        : execFileSync("ps", ["-E", "-ww", "-o", "command=", "-p", String(pid)], { env: cleanEnv, encoding: "utf8" }).split(" ").join("\n");
      return /^OPENRIG_OCCUPANT_GENERATION=(\S+)$/m.exec(env)?.[1] ?? null;
    };
    expect(generationOf(replacement)).toBe(current);
    expect((await tmux(`show-environment -t ${q(seat)} OPENRIG_OCCUPANT_GENERATION`)).trim(), "the session env still names the first tenure")
      .toBe(`OPENRIG_OCCUPANT_GENERATION=${first}`);
    // dev-qa: the replacement's identity is recorded (before the fix it was refused as another occupant's).
    const identity = await waitFor("the replacement's identity recorded", () => seen.find((s) => s.route === "activity/hooks" && s.family === "session_identity"
      && s.under === replacement));
    expect(identity, JSON.stringify(identity)).toMatchObject({ status: 200, ok: true, tokenPersisted: true });
    // dev-qa: a send goes through the bridge. The transport's handoff (deposit, under the seat's lease) queues it; the
    // replacement's real waiter polls, takes it and acks it for the current tenure.
    const outboxId = `qa-${randomUUID()}`;
    const deposited = await guard.exclusive(node.id, async () => hookBridge.deposit({ nodeId: node.id, session: seat, occupant: current, pane }, seat,
      "dev-qa: a message through the bridge", { actorSession: "dev-qa@test" }, [outboxId]));
    expect(deposited).toMatchObject({ ok: true, outcome: "bridged", outboxIds: [outboxId] });
    const acked = await waitFor("the replacement's waiter acked the message", () => seen.find((s) => s.route === "hook-bridge/ack" && s.under === replacement && s.status === 200));
    expect(acked, JSON.stringify(acked)).toMatchObject({ generation: current });
    const row = db.prepare("SELECT delivery_state AS deliveryState, json_extract(guard_delivery, '$.state') AS state, json_extract(guard_delivery, '$.armId') AS armId FROM outbox_entries WHERE outbox_id = ?")
      .get(outboxId) as Record<string, unknown>;
    expect(row, JSON.stringify(row)).toMatchObject({ deliveryState: "delivered", state: "handed-to-hook", armId: arm.armId });
    expect(hookBridge.queued(node.id).map((r) => r.outboxId), "nothing left queued").toEqual([]);
    fs.writeFileSync(nodePath.join(process.env["QA_DUMP"] ?? root, "tenure-seen.json"), JSON.stringify({ first, current, running, replacement, row, seen }, null, 1));
  }, 120_000);
});
