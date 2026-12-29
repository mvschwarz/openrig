import fs from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

// Native-suite tmux fixture sweep.
//
// The daemon suites spawn real tmux servers via `tmux -L <name>`. tmux's socket dir is
// `<TMUX_TMPDIR or /tmp>/tmux-<uid>` — TMPDIR is ignored, but TMUX_TMPDIR is honored
// whenever it names an existing directory (the CI jobs run the whole suite with
// TMUX_TMPDIR set to a per-run root), and with a missing directory tmux silently falls
// back to /tmp. Both candidate dirs are swept. A tmux server is a daemon: it outlives
// the worker. Teardown is per-file afterAll/finally, so anything that skips it (a
// SIGKILLed or cancelled vitest worker, an OOM kill, a crashed test run) leaks the
// server AND its socket. A 2026-12-06 full-suite run on a dev laptop left ~770 stale
// socket files and multiple orphaned server processes behind.
//
// Fixture identity is EXPLICIT: every server a test spawns for itself is named
// `openrig-fx-<worker pid>-<suffix>` (tmuxFixtureName below). The worker pid sits in
// one fixed position, so a fixture is attributed to exactly one worker — numbers in
// the suffix are never read as pids. Servers whose names carry no fixture prefix are
// never touched: they cannot be attributed (the operator's `default` socket, a
// personal `work-2024`, a non-test server whose name happens to contain a pid).
//
// The sweep closes the class at the layer that already exists per worker:
//   OWN-PID EXIT SWEEP  — on worker exit and on the signals vitest uses to end workers
//                         (SIGTERM skips "exit" hooks), kill every fixture whose name
//                         carries THIS worker's pid.
//   STARTUP REAP        — on setup start, kill fixtures whose worker pid is dead
//                         (residue of killed workers, from this run or earlier ones), and the runner
//                         check's servers whose check pid is dead (a SIGKILLed check can't end its own).
// Reaping is idempotent, so the first worker of a run sweeps the residue and the rest
// confirm nothing.

/** Candidate socket dirs, mirroring where tmux places `-L` sockets in this environment. */
export function tmuxSocketDirs(): string[] {
  if (process.platform !== "linux" && process.platform !== "darwin") return [];
  const uid = process.getuid?.();
  if (uid === undefined) return [];
  const bases = ["/tmp"];
  const tmpdir = process.env["TMUX_TMPDIR"];
  if (tmpdir && tmpdir !== "/tmp" && fs.existsSync(tmpdir)) bases.unshift(tmpdir);
  const dirs: string[] = [];
  for (const base of bases) {
    const dir = path.join(base, `tmux-${uid}`);
    if (!dirs.includes(dir)) dirs.push(dir);
  }
  return dirs;
}

function tmuxAvailable(): boolean {
  if (process.platform !== "linux" && process.platform !== "darwin") return false;
  try {
    spawnSync("tmux", ["-V"], { stdio: "ignore", timeout: 5_000 });
    return true;
  } catch { return false; }
}
const available = tmuxAvailable();

/** The worker pid sits directly after this prefix and nowhere else; the suffix is opaque. */
const fixturePattern = /^openrig-fx-(\d+)(?:$|-)/;

/** The runner conformance check (docs/reference/runner-conformance) names its server for its own pid. */
const runnerCheckPattern = /^openrig-runner-check-(\d+)$/;

/** A fixture socket name for THIS worker: `openrig-fx-<pid>-<suffix>`. */
export function tmuxFixtureName(suffix: string): string {
  return tmuxFixtureNameFor(process.pid, suffix);
}

/** A fixture socket name for a given worker — the sweep's own tests simulate other workers with it. */
export function tmuxFixtureNameFor(pid: number, suffix: string): string {
  return `openrig-fx-${pid}${suffix ? `-${suffix}` : ""}`;
}

/** The worker a fixture socket name belongs to; undefined for every non-fixture name. */
export function fixtureWorkerPid(name: string): number | undefined {
  const match = fixturePattern.exec(name);
  return match ? Number(match[1]) : undefined;
}

/** Kill one fixture server through its discovered socket, best-effort. Unlink the socket file only when the
 *  kill or the probe establishes the endpoint is gone: a probe that timed out, failed to start, or found the
 *  server alive leaves a reachable socket in place rather than orphaning a running server on a dead path. */
export function killServer(name: string, dir: string): void {
  const env = { ...process.env } as NodeJS.ProcessEnv;
  delete env["TMUX"]; delete env["TMUX_PANE"];
  const socketPath = path.join(dir, name);
  // -L can resolve to a different root, leaving a live server behind after unlink.
  const kill = spawnSync("tmux", ["-S", socketPath, "kill-server"], { stdio: "ignore", timeout: 10_000, env });
  // The server unlinks its socket as it exits, which can trail the command's return.
  for (let i = 0; i < 20 && fs.existsSync(socketPath); i++) {
    spawnSync("sleep", ["0.1"], { stdio: "ignore", timeout: 1_000 });
  }
  if (!fs.existsSync(socketPath)) return;
  // kill-server exited cleanly but the socket file persists: residue of a dead server.
  if (!kill.error && kill.status === 0) {
    try { fs.rmSync(socketPath, { force: true }); } catch { /* leave it */ }
    return;
  }
  // The kill could not tell. Probe; only a definitive "no server running" unlinks.
  const probe = spawnSync("tmux", ["-S", socketPath, "list-sessions"], { stdio: ["ignore", "pipe", "pipe"], timeout: 5_000, env });
  // Timed out, failed to start, or the server answered: the endpoint is not established gone.
  if (probe.error || probe.status === null || probe.status === 0) return;
  const stderr = String(probe.stderr ?? "");
  if (/no server running/i.test(stderr)) {
    try { fs.rmSync(socketPath, { force: true }); } catch { /* leave it */ }
  }
}

function listSockets(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((entry) => {
      if (entry === "default") return false; // the operator's own server is never ours to kill
      try { return fs.statSync(path.join(dir, entry)).isSocket(); } catch { return false; }
    });
  } catch { return []; }
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    // EPERM: exists, owned by another user. ESRCH: dead. Anything else: treat as alive.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Kill every fixture named for this worker (the worker's own exit sweep). */
export function killOwnTmuxServers(pid: number): void {
  if (!available) return;
  for (const dir of tmuxSocketDirs()) {
    for (const name of listSockets(dir)) {
      if (fixtureWorkerPid(name) === pid) killServer(name, dir);
    }
  }
}

/** Kill fixtures whose worker is dead; every other server — numbered or not — is left alone. */
export function sweepStaleTmuxServers(): void {
  if (!available) return;
  for (const dir of tmuxSocketDirs()) {
    for (const name of listSockets(dir)) {
      const owner = fixtureWorkerPid(name) ?? Number(runnerCheckPattern.exec(name)?.[1] ?? Number.NaN);
      if (Number.isNaN(owner) || pidAlive(owner)) continue;
      killServer(name, dir);
    }
  }
}

// Ad hoc `tmux -S <path>` servers a test starts under the worker's own TMPDIR (an `o-XXXXXX` folder,
// see hermetic-env.setup.ts) carry no fixture name. Removing that folder deletes their socket and
// leaves them running unreachable, so they are found by process instead: a tmux process whose `-S`
// argument names a path inside the folder. tmux keeps its argv on Linux and macOS.

/** The file in a worker TMPDIR naming the worker that made it. */
export const OWNER_PID_FILE = ".owner-pid";

/** The `-S` socket path in effect in a tmux command line, or undefined. Only options before the command are
 *  read; when `-S` is given more than once the last one wins, as in tmux. */
export function tmuxSocketArg(args: string[]): string | undefined {
  if (path.basename(args[0] ?? "") !== "tmux") return undefined;
  let socket: string | undefined;
  for (let i = 1; i < args.length && args[i]!.startsWith("-"); i++) {
    const flag = args[i]!;
    if (flag === "--") break;
    if (flag === "-S") { socket = args[i + 1]; i++; continue; }
    if (flag.startsWith("-S")) { socket = flag.slice(2); continue; }
    if (["-L", "-f", "-c", "-T"].includes(flag)) i++;
  }
  return socket;
}

/** Running tmux processes started with `-S`, with their socket path. */
function socketTmuxProcesses(): { pid: number; socketPath: string }[] {
  if (process.platform !== "linux" && process.platform !== "darwin") return [];
  const ps = spawnSync("ps", ["-A", "-o", "pid=,args="], { encoding: "utf8", timeout: 5_000 });
  if (ps.error || ps.status !== 0) return [];
  const found: { pid: number; socketPath: string }[] = [];
  for (const line of String(ps.stdout).split("\n")) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const socketPath = tmuxSocketArg(match[2]!.trim().split(/\s+/));
    // A relative path depends on the process's own working directory, which `ps` does not show: skip it
    // rather than resolve it against ours.
    if (socketPath && path.isAbsolute(socketPath) && pid !== process.pid) found.push({ pid, socketPath: path.normalize(socketPath) });
  }
  return found;
}

/** SIGTERM the processes and wait for them to end; SIGKILL what is left. A server told to exit stays up while a
 *  foreground `run-shell` job runs, and its socket folder is removed right after this returns: a server still
 *  running then could never be reached again. */
function stop(pids: number[]): void {
  // A zombie has ended (a client whose parent has not reaped it yet): /proc tells, where there is one.
  const running = (pid: number) => {
    if (!pidAlive(pid)) return false;
    try { return !/^\S+ \(.*\) Z /s.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return true; }
  };
  const waitFor = (rounds: number) => {
    for (let i = 0; i < rounds && pids.some(running); i++) spawnSync("sleep", ["0.1"], { stdio: "ignore", timeout: 1_000 });
  };
  for (const pid of pids) {
    try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
  }
  waitFor(20);
  for (const pid of pids.filter(running)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
  waitFor(10);
}

/** Stop every tmux server (or client) whose `-S` socket is `root` itself (a kept sibling's socket entry) or lives under it. */
export function killTmuxServersUnder(root: string): void {
  const exact = path.resolve(root);
  const prefix = exact + path.sep;
  stop(socketTmuxProcesses().filter(({ socketPath }) => socketPath === exact || socketPath.startsWith(prefix)).map(({ pid }) => pid));
}

/** Stop `-S` servers inside dead workers' TMPDIRs (`<base>/o-*` carrying an owner pid that is gone): the
 *  residue of a worker killed before its own cleanup ran. A folder without an owner file, or one a test
 *  retained (`.openrig-retained`), is left alone. */
export function sweepStaleTmpdirTmuxServers(base: string): void {
  const root = path.resolve(base);
  const stale: number[] = [];
  for (const { pid, socketPath } of socketTmuxProcesses()) {
    if (!socketPath.startsWith(root + path.sep)) continue;
    const [top, entry] = path.relative(root, socketPath).split(path.sep);
    if (!top?.startsWith("o-")) continue;
    let owner: number;
    try { owner = Number(fs.readFileSync(path.join(root, top, OWNER_PID_FILE), "utf8").trim()); } catch { continue; }
    if (!Number.isInteger(owner) || owner <= 0 || pidAlive(owner)) continue;
    if (entry && fs.existsSync(path.join(root, top, entry, ".openrig-retained"))) continue;
    stale.push(pid);
  }
  stop(stale);
}

const installed = Symbol.for("openrig.test.tmux-sweep-installed");

/** Idempotent per worker (setupFiles run per test FILE; `process` outlives re-imports). */
export function installTmuxFixtureSweep(): void {
  if (!available) return;
  const state = process as unknown as Record<symbol, boolean | undefined>;
  if (state[installed]) return;
  state[installed] = true;
  const sweep = () => killOwnTmuxServers(process.pid);
  process.once("exit", sweep);
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.once(signal, () => { sweep(); process.kill(process.pid, signal); });
  }
}
