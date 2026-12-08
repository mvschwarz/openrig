import fs from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

// Native-suite tmux fixture sweep.
//
// The daemon suites spawn real tmux servers via `tmux -L <name>` whose names embed the
// worker's pid (`openrig-seatenv-<pid>`, `silent-<scope>-<pid>`, `dead-pane-<pid>-<hex>`, ...).
// tmux's socket dir is `<TMUX_TMPDIR or /tmp>/tmux-<uid>` — TMPDIR is ignored, but
// TMUX_TMPDIR is honored whenever it names an existing directory (the CI jobs run the
// whole suite with TMUX_TMPDIR set to a per-run root), and with a missing directory tmux
// silently falls back to /tmp. Both candidate dirs are swept. A tmux
// server is a daemon: it outlives the worker. Teardown is per-file afterAll/finally, so
// anything that skips it (a SIGKILLed or cancelled vitest worker, an OOM kill, a crashed
// test run) leaks the server AND its socket. A 2026-12-06 full-suite run on a dev laptop
// left ~770 stale socket files and multiple orphaned server processes behind.
//
// The sweep closes the class at the layer that already exists per worker:
//   OWN-PID EXIT SWEEP  — on worker exit and on the signals vitest uses to end workers
//                         (SIGTERM skips "exit" hooks), kill every server whose socket
//                         name carries THIS worker's pid as a delimited token.
//   STARTUP REAP        — on setup start, kill servers whose socket name carries pid
//                         tokens that are ALL dead (residue of killed workers, from this
//                         run or earlier ones). Names with no pid token are left alone:
//                         they cannot be attributed (the operator's `default` socket and
//                         non-test servers carry none either).
// Reaping is idempotent, so the first worker of a run sweeps the residue and the rest
// confirm nothing.

/** A socket the operator may own: names without a delimited pid token are never touched. */
const pidMax = 4_194_304;
const tokenPattern = (pid: number) => new RegExp(`(?:^|-)${pid}(?:$|-)`);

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

/** Kill one fixture server through its discovered socket, best-effort; wait for the socket to go, unlinking residue of a dead server. */
function killServer(name: string, dir: string): void {
  const env = { ...process.env } as NodeJS.ProcessEnv;
  delete env["TMUX"]; delete env["TMUX_PANE"];
  const socketPath = path.join(dir, name);
  // -L can resolve to a different root, leaving a live server behind after unlink.
  spawnSync("tmux", ["-S", socketPath, "kill-server"], { stdio: "ignore", timeout: 10_000, env });
  // The server unlinks its socket as it exits, which can trail the command's return.
  for (let i = 0; i < 20 && fs.existsSync(socketPath); i++) {
    spawnSync("sleep", ["0.1"], { stdio: "ignore", timeout: 1_000 });
  }
  if (!fs.existsSync(socketPath)) return;
  // Still there: either a server we could not reach (leave it) or residue of a dead one.
  const probe = spawnSync("tmux", ["-S", socketPath, "list-sessions"], { stdio: "ignore", timeout: 5_000, env });
  if (probe.error || probe.status !== 0) {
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

function pidTokens(name: string): number[] {
  const tokens: number[] = [];
  for (const match of name.matchAll(/(?:^|-)(\d+)(?:$|-|_)/g)) {
    const value = Number(match[1]);
    // Pids only: timestamps (13-digit Date.now()) and hex suffixes fall outside the range.
    if (value >= 100 && value <= pidMax) tokens.push(value);
  }
  return [...new Set(tokens)];
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    // EPERM: exists, owned by another user. ESRCH: dead. Anything else: treat as alive.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Kill servers whose socket name carries this pid as a delimited token (the worker's own). */
export function killOwnTmuxServers(pid: number): void {
  if (!available) return;
  const own = tokenPattern(pid);
  for (const dir of tmuxSocketDirs()) {
    for (const name of listSockets(dir)) {
      if (own.test(name)) killServer(name, dir);
    }
  }
}

/** Kill servers whose socket-name pid tokens are all dead; leaves pid-less names alone. */
export function sweepStaleTmuxServers(): void {
  if (!available) return;
  for (const dir of tmuxSocketDirs()) {
    for (const name of listSockets(dir)) {
      const tokens = pidTokens(name);
      if (tokens.length === 0) continue;
      if (tokens.some((pid) => pidAlive(pid))) continue;
      killServer(name, dir);
    }
  }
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
