import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { promisify } from "node:util";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  OWNER_PID_FILE, fixtureWorkerPid, killOwnTmuxServers, killServer, killTmuxServersUnder, sweepStaleTmpdirTmuxServers,
  sweepStaleTmuxServers, tmuxFixtureName, tmuxFixtureNameFor, tmuxSocketArg, tmuxSocketDirs,
} from "../../../test/tmux-fixture-sweep.js";

// The sweep keeps the native suites from leaking tmux servers: every test-spawned server is named
// `openrig-fx-<worker pid>-<suffix>` (tmuxFixtureName), the worker's exit sweep kills the fixtures named
// for it, and the startup reap kills fixtures whose worker pid is dead. These tests prove the properties
// that safety rests on: dead-worker fixtures die, live-worker fixtures survive, and servers without the
// fixture prefix — including numbered personal names like `work-2024` — are never touched. The killServer
// cases pin the unlink rule: the socket file goes only when the kill or the probe establishes the endpoint
// is gone; a probe that timed out, failed to start, or found the server alive leaves it in place.

const pexec = promisify(execFile);
const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
delete cleanEnv.TMUX;
const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
const exec = async (cmd: string): Promise<string> => (await pexec("sh", ["-c", cmd], { env: cleanEnv, timeout: 10_000 })).stdout;
const available = (() => { try { execFileSync("sh", ["-c", "command -v tmux"], { env: cleanEnv, stdio: "ignore" }); return true; } catch { return false; } })();
const posix = process.platform === "linux" || process.platform === "darwin";

// A pid in the token range that no process holds: verified dead before use.
const deadPid = (() => {
  for (let pid = 4_194_000; pid < 4_194_304; pid++) {
    try { process.kill(pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return pid; }
  }
  return undefined;
})();

const tmux = (name: string, ...args: string[]) => pexec("tmux", ["-L", name, ...args], { env: cleanEnv, timeout: 5_000 });
const startServer = async (name: string): Promise<void> => {
  await tmux(name, "new-session", "-d", "-x", "80", "-y", "24", "sleep 300");
};
const serverGone = (error: unknown): boolean => {
  const failure = error as { code?: unknown; stderr?: unknown };
  return failure?.code === 1 && /no server running|No such file or directory/i.test(String(failure.stderr));
};
const serverAlive = async (name: string): Promise<boolean> => {
  try { await tmux(name, "list-sessions"); return true; }
  catch (error) { if (serverGone(error)) return false; throw error; }
};
const cleanup = async (...names: string[]): Promise<void> => {
  const results = await Promise.allSettled(names.map(name => tmux(name, "kill-server")));
  for (const result of results) {
    if (result.status === "rejected" && !serverGone(result.reason)) throw result.reason;
  }
};

// GitHub macOS runners confine the suite with sandbox-exec: unix-socket connects are allowed only
// under the run's IPC root (where TMUX_TMPDIR points), so a server planted in the real fallback
// root /tmp/tmux-<uid> — exactly what the fallback-dir test below does — is unreachable by any
// client: tmux answers "error connecting to ... (Operation not permitted)". Probe that capability
// before the suite runs: spawn a throwaway server in the fallback root and connect a client to it.
// An environment that cannot exercise the fallback root skips that one test, with the reason logged
// below; the test's own assertions are untouched.
const fallbackProbeName = tmuxFixtureNameFor(process.pid, "fb-probe");
let fallbackProbeReason: string | undefined;
const fallbackRootUsable = (() => {
  if (!available || process.getuid === undefined) return false;
  const dir = path.join("/tmp", `tmux-${process.getuid()}`);
  const socketPath = path.join(dir, fallbackProbeName);
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); }
  catch (error) { fallbackProbeReason = `cannot create the fallback root ${dir}: ${String(error)}`; return false; }
  try {
    // The probe session self-terminates (short sleep): a sandbox that denies client connects also
    // denies kill-server, so an unkillable probe server must not outlive its own session.
    const start = spawnSync("sh", ["-c", `tmux -S ${q(socketPath)} new-session -d -x 80 -y 24 ${q("sleep 30")}`], { env: cleanEnv, timeout: 15_000 });
    if (start.error !== undefined) { fallbackProbeReason = `new-session in the fallback root failed to start: ${String(start.error)}`; return false; }
    if (start.status !== 0) { fallbackProbeReason = `new-session in the fallback root failed: ${String(start.stderr ?? "").trim()}`; return false; }
    const connect = spawnSync("sh", ["-c", `tmux -S ${q(socketPath)} list-sessions`], { env: cleanEnv, timeout: 10_000 });
    if (connect.error !== undefined) { fallbackProbeReason = `a client cannot reach a server in the fallback root: ${String(connect.error)}`; return false; }
    if (connect.status !== 0) { fallbackProbeReason = `a client cannot reach a server in the fallback root: ${String(connect.stderr ?? "").trim()}`; return false; }
    return true;
  } finally {
    // Full teardown on every path: kill the probe server, wait out the server's trailing socket
    // unlink, and clear residue the kill could not remove (the server self-terminates otherwise).
    spawnSync("sh", ["-c", `tmux -S ${q(socketPath)} kill-server 2>/dev/null || true`], { env: cleanEnv, timeout: 10_000 });
    for (let i = 0; i < 20 && fs.existsSync(socketPath); i++) spawnSync("sleep", ["0.1"], { timeout: 1_000 });
    try { fs.rmSync(socketPath, { force: true }); } catch { /* leave it */ }
  }
})();
if (fallbackProbeReason !== undefined) {
  console.warn(`tmux-fixture-sweep: skipping "stops a live fallback-dir fixture under a TMUX_TMPDIR override" — this environment cannot exercise the real fallback root: ${fallbackProbeReason}`);
}

describe("tmux fixture sweep naming", () => {
  it("attributes a fixture to the one worker pid in its fixed position, never to numbers in the suffix", () => {
    expect(tmuxFixtureName("pin-a-1234")).toBe(`openrig-fx-${process.pid}-pin-a-1234`);
    expect(fixtureWorkerPid(tmuxFixtureNameFor(12345, "j14-6789"))).toBe(12345);
    expect(fixtureWorkerPid(tmuxFixtureNameFor(12345, ""))).toBe(12345);
    // Non-fixture names — including numbered personal ones — are never attributed.
    expect(fixtureWorkerPid("work-2024")).toBeUndefined();
    expect(fixtureWorkerPid("openrig-sweeptest-4194000-12345")).toBeUndefined();
    expect(fixtureWorkerPid("default")).toBeUndefined();
    // The parser reads the pid only at the fixed position: a pid further in never overrides it.
    expect(fixtureWorkerPid(tmuxFixtureNameFor(4194000, "12345"))).toBe(4194000);
  });
});

describe("tmux fixture sweep", () => {
  let socketRoot: string;
  let previousTmuxTmpdir: string | undefined;
  beforeEach(() => {
    // Other workers sweep the shared socket directory, not subdirectories of TMUX_TMPDIR.
    // Stay under CI's permitted IPC root while keeping the deliberately dead fixtures private.
    previousTmuxTmpdir = process.env.TMUX_TMPDIR;
    const base = previousTmuxTmpdir && fs.existsSync(previousTmuxTmpdir) ? previousTmuxTmpdir : "/tmp";
    socketRoot = fs.mkdtempSync(path.join(base, "s-"));
    process.env.TMUX_TMPDIR = cleanEnv.TMUX_TMPDIR = socketRoot;
  });
  afterEach(() => {
    if (previousTmuxTmpdir === undefined) {
      delete process.env.TMUX_TMPDIR;
      delete cleanEnv.TMUX_TMPDIR;
    } else {
      process.env.TMUX_TMPDIR = cleanEnv.TMUX_TMPDIR = previousTmuxTmpdir;
    }
    fs.rmSync(socketRoot, { recursive: true, force: true });
  });

  it.runIf(available && deadPid !== undefined)("kills a fixture whose worker pid is dead", async () => {
    const name = tmuxFixtureNameFor(deadPid!, "sweeptest");
    try {
      await startServer(name);
      expect(await serverAlive(name)).toBe(true);
      sweepStaleTmuxServers();
      expect(await serverAlive(name)).toBe(false);
      expect(tmuxSocketDirs().every((dir) => !fs.existsSync(path.join(dir, name)))).toBe(true);
    } finally {
      await cleanup(name);
    }
  });

  it.runIf(available)("leaves a fixture whose worker pid is live", async () => {
    const holder = spawn("sleep", ["300"], { stdio: "ignore" });
    const name = tmuxFixtureNameFor(holder.pid, "sweeptest");
    try {
      await startServer(name);
      sweepStaleTmuxServers();
      expect(await serverAlive(name)).toBe(true);
    } finally {
      holder.kill("SIGKILL");
      await cleanup(name);
    }
  });

  it.runIf(available && deadPid !== undefined)("leaves a numbered non-fixture server alone in both cleanup paths", async () => {
    // The pre-explicit-naming failures: `work-2024` with pid 2024 absent was reaped at
    // startup, and an unrelated name containing the exiting worker's pid was killed at exit.
    const name = `work-${deadPid}`;
    const mine = `personal-${process.pid}-misc`;
    try {
      await startServer(name);
      await startServer(mine);
      sweepStaleTmuxServers();
      killOwnTmuxServers(process.pid);
      expect(await serverAlive(name)).toBe(true);
      expect(await serverAlive(mine)).toBe(true);
      expect(tmuxSocketDirs().some((dir) => fs.existsSync(path.join(dir, name)))).toBe(true);
    } finally {
      await cleanup(name, mine);
    }
  });

  it.runIf(available && deadPid !== undefined)("checks the one pid it relies on: a dead token in the suffix does not doom a live worker's fixture, and a live token does not save a dead worker's", async () => {
    const holder = spawn("sleep", ["300"], { stdio: "ignore" });
    const liveWorker = tmuxFixtureNameFor(holder.pid, `${deadPid}`); // suffix carries a dead pid
    const deadWorker = tmuxFixtureNameFor(deadPid!, `${holder.pid}`); // suffix carries a live pid
    try {
      await startServer(liveWorker);
      await startServer(deadWorker);
      expect(fs.statSync(path.join(socketRoot, `tmux-${process.getuid?.()}`, deadWorker)).isSocket()).toBe(true);
      expect(await serverAlive(deadWorker)).toBe(true);
      sweepStaleTmuxServers();
      expect(await serverAlive(liveWorker)).toBe(true);
      expect(await serverAlive(deadWorker)).toBe(false);
    } finally {
      holder.kill("SIGKILL");
      await cleanup(liveWorker, deadWorker);
    }
  });

  it.runIf(available)("leaves another worker's live fixture alone when this worker exits", async () => {
    const holder = spawn("sleep", ["300"], { stdio: "ignore" });
    const other = tmuxFixtureNameFor(holder.pid, "other");
    const own = tmuxFixtureName("own");
    try {
      await startServer(other);
      await startServer(own);
      expect(await serverAlive(own)).toBe(true);
      killOwnTmuxServers(process.pid);
      // The exit sweep takes only this worker's fixtures; the other worker's survive.
      expect(await serverAlive(other)).toBe(true);
      expect(await serverAlive(own)).toBe(false);
    } finally {
      holder.kill("SIGKILL");
      await cleanup(other, own);
    }
  });

  it.runIf(available)("kills the worker's own fixture on demand", async () => {
    const name = tmuxFixtureName("own");
    try {
      await startServer(name);
      expect(await serverAlive(name)).toBe(true);
      killOwnTmuxServers(process.pid);
      expect(await serverAlive(name)).toBe(false);
    } finally {
      await cleanup(name);
    }
  });

  it.runIf(available && process.getuid !== undefined && fallbackRootUsable)("stops a live fallback-dir fixture under a TMUX_TMPDIR override", async () => {
    const fallbackDir = path.join("/tmp", `tmux-${process.getuid?.()}`);
    fs.mkdirSync(fallbackDir, { recursive: true, mode: 0o700 });
    const overrideDir = fs.mkdtempSync("/tmp/or-sweep-");
    // The fixture's worker is held LIVE until this test's own sweep: concurrent workers
    // run startup sweeps while this file runs, and a dead worker would let them reap the
    // fixture mid-setup.
    const holder = spawn("sleep", ["300"], { stdio: "ignore" });
    const name = tmuxFixtureNameFor(holder.pid, `fb-${overrideDir.slice(-6)}`);
    const socketPath = path.join(fallbackDir, name);
    const previous = process.env.TMUX_TMPDIR;
    let panePid: number | undefined;
    try {
      await exec(`tmux -S ${q(socketPath)} new-session -d -x 80 -y 24 ${q("sleep 300")}`);
      // The pane process is the server's child: the server process ended iff it is dead.
      panePid = Number((await exec(`tmux -S ${q(socketPath)} list-panes -a -F '#{pane_pid}'`)).trim());
      expect(Number.isInteger(panePid) && panePid > 0).toBe(true);
      holder.kill("SIGKILL");
      await expect.poll(() => { try { process.kill(holder.pid, 0); return "alive"; } catch { return "dead"; } }, { timeout: 5_000 }).toBe("dead");
      process.env.TMUX_TMPDIR = overrideDir;
      sweepStaleTmuxServers();
      expect(tmuxSocketDirs().every((dir) => !fs.existsSync(path.join(dir, name)))).toBe(true);
      // Process death, not just socket removal: an unlink alone would leave the server —
      // and this pane, its child — running on a destroyed socket path.
      await expect.poll(() => { try { process.kill(panePid!, 0); return "alive"; } catch { return "dead"; } }, { timeout: 10_000 }).toBe("dead");
    } finally {
      if (previous === undefined) delete process.env.TMUX_TMPDIR;
      else process.env.TMUX_TMPDIR = previous;
      holder.kill("SIGKILL");
      if (panePid !== undefined) { try { process.kill(panePid, "SIGKILL"); } catch { /* already dead */ } }
      await exec(`tmux -S ${q(socketPath)} kill-server 2>/dev/null || true`);
      fs.rmSync(overrideDir, { recursive: true, force: true });
      fs.rmSync(socketPath, { force: true });
    }
  });

  // The conformance check names its server for its own pid. One that was killed outright (SIGKILL) can't end it.
  it("the startup reap ends a dead runner check's server and leaves a live one", async () => {
    const dead = `openrig-runner-check-${deadPid}`;
    const live = `openrig-runner-check-${process.pid}`;
    try {
      await startServer(dead);
      await startServer(live);
      sweepStaleTmuxServers();
      expect(await serverAlive(dead)).toBe(false);
      expect(await serverAlive(live)).toBe(true);
    } finally { await cleanup(dead, live); }
  });
});

// Ad hoc `tmux -S` servers under a worker's TMPDIR (an `o-` folder) carry no fixture name: removing the folder
// used to delete their socket and leave them running. They are stopped before the removal, and a dead worker's
// are reaped at the next startup through the folder's owner pid.
describe("tmux -S servers under a worker TMPDIR", () => {
  // A zombie has ended (its parent has not reaped it yet): count it as dead, as the sweep's own wait does.
  const pidState = (pid: number) => {
    try { process.kill(pid, 0); } catch { return "dead"; }
    try { if (/^\S+ \(.*\) Z /s.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8"))) return "dead"; } catch { /* no /proc */ }
    return "alive";
  };
  let base: string;
  // Registered before the first tmux command: a server that started but failed a later lookup is still stopped.
  const started: { socketPath: string; pids: number[] }[] = [];
  const start = async (socketPath: string): Promise<number> => {
    const entry = { socketPath, pids: [] as number[] };
    started.push(entry);
    await exec(`tmux -S ${q(socketPath)} new-session -d -x 80 -y 24 ${q("sleep 300")}`);
    const [serverPid, panePid] = (await exec(`tmux -S ${q(socketPath)} list-panes -a -F '#{pid} #{pane_pid}'`)).trim().split(" ").map(Number);
    entry.pids.push(serverPid!, panePid!);
    return panePid!;
  };
  beforeEach(() => { base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "b-")); });
  afterEach(async () => {
    for (const { socketPath, pids } of started.splice(0)) {
      await exec(`tmux -S ${q(socketPath)} kill-server 2>/dev/null || true`);
      for (const pid of pids) { try { process.kill(pid, "SIGKILL"); } catch { /* already dead */ } }
    }
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("reads the -S socket path from a tmux command line, and nothing else", () => {
    expect(tmuxSocketArg(["tmux", "-S", "/tmp/o-1/s", "new-session", "-d"])).toBe("/tmp/o-1/s");
    expect(tmuxSocketArg(["/usr/bin/tmux", "-f", "/dev/null", "-S/tmp/o-1/s"])).toBe("/tmp/o-1/s");
    expect(tmuxSocketArg(["tmux", "-L", "-S", "new-session"])).toBeUndefined();
    expect(tmuxSocketArg(["tmux", "new-session", "-S", "/tmp/o-1/s"])).toBeUndefined();
    expect(tmuxSocketArg(["sleep", "-S", "/tmp/o-1/s"])).toBeUndefined();
  });

  it("reads the -S that takes effect when several are given", () => {
    expect(tmuxSocketArg(["tmux", "-S", "/tmp/o-1/a", "-S", "/tmp/elsewhere/b", "new-session"])).toBe("/tmp/elsewhere/b");
    expect(tmuxSocketArg(["tmux", "-S/tmp/elsewhere/b", "-S", "/tmp/o-1/a", "list-panes"])).toBe("/tmp/o-1/a");
  });

  it.runIf(available)("leaves a server whose -S path is relative, and one overridden by a later -S", async () => {
    const dir = path.join(base, "o-own");
    const elsewhere = path.join(base, "elsewhere");
    fs.mkdirSync(dir);
    fs.mkdirSync(elsewhere);
    // Relative: its directory is the server's, which ps does not show; ours must not be used to guess it.
    const relative = path.join(dir, "rel");
    started.push({ socketPath: relative, pids: [] });
    await exec(`cd ${q(dir)} && tmux -S rel new-session -d -x 80 -y 24 ${q("sleep 300")}`);
    const relativePane = Number((await exec(`tmux -S ${q(relative)} list-panes -a -F '#{pane_pid}'`)).trim());
    started.at(-1)!.pids.push(relativePane);
    // Overridden: the first -S is under the folder, the one in effect is not.
    const overridden = path.join(elsewhere, "s");
    started.push({ socketPath: overridden, pids: [] });
    await exec(`tmux -S ${q(path.join(dir, "ignored"))} -S ${q(overridden)} new-session -d -x 80 -y 24 ${q("sleep 300")}`);
    const overriddenPane = Number((await exec(`tmux -S ${q(overridden)} list-panes -a -F '#{pane_pid}'`)).trim());
    started.at(-1)!.pids.push(overriddenPane);
    // Run from `dir`, where a relative path would wrongly resolve under the folder if we guessed with our cwd.
    const cwd = process.cwd();
    process.chdir(dir);
    try { killTmuxServersUnder(dir); } finally { process.chdir(cwd); }
    expect(pidState(relativePane)).toBe("alive");
    expect(pidState(overriddenPane)).toBe("alive");
  });

  it.runIf(available)("stops a server whose socket is the entry itself, as when a sibling is kept", async () => {
    const dir = path.join(base, "o-own");
    fs.mkdirSync(dir);
    const socketPath = path.join(dir, "s");
    const pane = await start(socketPath);
    killTmuxServersUnder(socketPath);
    await expect.poll(() => pidState(pane), { timeout: 10_000 }).toBe("dead");
  });

  it.runIf(available)("stops the servers whose socket is under the folder and leaves the others", async () => {
    const inside = path.join(base, "o-own");
    const outside = path.join(base, "elsewhere");
    fs.mkdirSync(path.join(inside, "nested"), { recursive: true });
    fs.mkdirSync(outside);
    const insidePane = await start(path.join(inside, "nested", "s"));
    const outsidePane = await start(path.join(outside, "s"));
    killTmuxServersUnder(inside);
    await expect.poll(() => pidState(insidePane), { timeout: 10_000 }).toBe("dead");
    expect(pidState(outsidePane)).toBe("alive");
  });

  it.runIf(available)("returns only once the server is gone, even while a foreground run-shell job holds it up", async () => {
    const dir = path.join(base, "o-own");
    fs.mkdirSync(dir);
    const socketPath = path.join(dir, "s");
    await start(socketPath);
    const entry = started.at(-1)!;
    const serverPid = entry.pids[0]!;
    // A foreground job: told to exit, tmux waits for it before the server ends.
    const jobPidFile = path.join(base, "job.pid");
    const client = spawn("tmux", ["-S", socketPath, "run-shell", `echo $$ > ${q(jobPidFile)}; exec sleep 300`], { env: cleanEnv, stdio: "ignore" });
    try {
      await expect.poll(() => fs.existsSync(jobPidFile) && fs.readFileSync(jobPidFile, "utf8").trim() !== "", { timeout: 5_000 }).toBe(true);
      entry.pids.push(Number(fs.readFileSync(jobPidFile, "utf8").trim()));
      killTmuxServersUnder(dir);
      // No polling: the folder is removed right after this returns, so the server must already be gone.
      expect(pidState(serverPid)).toBe("dead");
    } finally {
      client.kill("SIGKILL");
    }
  });

  it.runIf(available && deadPid !== undefined)("reaps a dead worker's folder at startup, never a live worker's or an unowned one", async () => {
    const holder = spawn("sleep", ["300"], { stdio: "ignore" });
    try {
      const folders = { dead: path.join(base, "o-dead"), live: path.join(base, "o-live"), unowned: path.join(base, "o-none") };
      for (const dir of Object.values(folders)) fs.mkdirSync(dir);
      fs.writeFileSync(path.join(folders.dead, OWNER_PID_FILE), String(deadPid));
      fs.writeFileSync(path.join(folders.live, OWNER_PID_FILE), String(holder.pid));
      const deadPane = await start(path.join(folders.dead, "s"));
      const livePane = await start(path.join(folders.live, "s"));
      const unownedPane = await start(path.join(folders.unowned, "s"));
      sweepStaleTmpdirTmuxServers(base);
      await expect.poll(() => pidState(deadPane), { timeout: 10_000 }).toBe("dead");
      expect(pidState(livePane)).toBe("alive");
      expect(pidState(unownedPane)).toBe("alive");
    } finally {
      holder.kill("SIGKILL");
    }
  });
});

// killServer's unlink rule, driven through a stub tmux on PATH so each probe outcome is exact.
// The "socket" is a plain file: killServer only spawns tmux against the path and unlinks it.
describe("tmux fixture sweep keeps the socket when the probe cannot tell", () => {
  const withStubPath = async (script: string | null, run: () => void | Promise<void>): Promise<void> => {
    const previous = process.env.PATH;
    const stubDir = fs.mkdtempSync("/tmp/or-fx-stub-");
    try {
      if (script !== null) {
        fs.writeFileSync(path.join(stubDir, "tmux"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
        process.env.PATH = `${stubDir}:${previous ?? ""}`;
      } else {
        process.env.PATH = stubDir; // no tmux anywhere: every spawn fails to start
      }
      await run();
    } finally {
      process.env.PATH = previous;
      fs.rmSync(stubDir, { recursive: true, force: true });
    }
  };
  const socketFile = (): { dir: string; name: string; socketPath: string } => {
    const dir = fs.mkdtempSync("/tmp/or-fx-probe-");
    const name = tmuxFixtureNameFor(4_194_303, "probe"); // dead pid: a real sweep would target it
    const socketPath = path.join(dir, name);
    fs.writeFileSync(socketPath, "residue");
    return { dir, name, socketPath };
  };

  it.runIf(posix)("keeps the socket when the probe times out", async () => {
    const { dir, name, socketPath } = socketFile();
    try {
      await withStubPath('case "$3" in kill-server) exit 1;; list-sessions) sleep 60;; esac', () => {
        killServer(name, dir);
      });
      expect(fs.existsSync(socketPath)).toBe(true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it.runIf(posix)("keeps the socket when the probe fails to start", async () => {
    const { dir, name, socketPath } = socketFile();
    try {
      await withStubPath(null, () => { killServer(name, dir); });
      expect(fs.existsSync(socketPath)).toBe(true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it.runIf(posix)("keeps the socket when the probe finds the server running", async () => {
    const { dir, name, socketPath } = socketFile();
    try {
      await withStubPath('case "$3" in kill-server) exit 1;; list-sessions) exit 0;; esac', () => {
        killServer(name, dir);
      });
      expect(fs.existsSync(socketPath)).toBe(true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it.runIf(posix)("unlinks the residue when the probe reports no server running", async () => {
    const { dir, name, socketPath } = socketFile();
    try {
      await withStubPath('case "$3" in kill-server) exit 1;; list-sessions) echo "no server running on $2" >&2; exit 1;; esac', () => {
        killServer(name, dir);
      });
      expect(fs.existsSync(socketPath)).toBe(false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it.runIf(posix)("unlinks the residue after a clean kill-server exit", async () => {
    const { dir, name, socketPath } = socketFile();
    try {
      await withStubPath('case "$3" in kill-server) exit 0;; *) exit 1;; esac', () => {
        killServer(name, dir);
      });
      expect(fs.existsSync(socketPath)).toBe(false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
