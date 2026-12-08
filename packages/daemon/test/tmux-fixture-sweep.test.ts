import { describe, it, expect } from "vitest";
import { promisify } from "node:util";
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { killOwnTmuxServers, sweepStaleTmuxServers, tmuxSocketDirs } from "../../../test/tmux-fixture-sweep.js";

// The sweep keeps the native suites from leaking tmux servers: every `-L` fixture name
// embeds pids, the sweep kills servers whose pid tokens are dead, and the worker's own
// exit sweep kills servers carrying its pid. These tests prove the three properties the
// safety of that rests on: dead-pid servers die, live-pid servers survive, and pid-less
// names (the operator's own servers among them) are never touched.

const pexec = promisify(execFile);
const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
delete cleanEnv.TMUX;
const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
const exec = async (cmd: string): Promise<string> => (await pexec("sh", ["-c", cmd], { env: cleanEnv })).stdout;
const available = (() => { try { execFileSync("sh", ["-c", "command -v tmux"], { env: cleanEnv, stdio: "ignore" }); return true; } catch { return false; } })();

// A pid in the token range that no process holds: verified dead before use.
const deadPid = (() => {
  for (let pid = 4_194_000; pid < 4_194_304; pid++) {
    try { process.kill(pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return pid; }
  }
  return undefined;
})();

// tmux puts `-L` sockets in <TMUX_TMPDIR or /tmp>/tmux-<uid>; assert in every candidate.
const socketDirs = tmuxSocketDirs();
const startServer = async (name: string): Promise<void> => {
  await exec(`tmux -L ${q(name)} new-session -d -x 80 -y 24 ${q("sleep 300")}`);
};
const serverAlive = async (name: string): Promise<boolean> => {
  try { await exec(`tmux -L ${q(name)} list-sessions`); return true; } catch { return false; }
};
const cleanup = async (...names: string[]): Promise<void> => {
  for (const name of names) await exec(`tmux -L ${q(name)} kill-server 2>/dev/null || true`);
};

describe("tmux fixture sweep", () => {
  it.runIf(available && deadPid !== undefined)("kills a server whose name carries only dead pids", async () => {
    const name = `openrig-sweeptest-${deadPid}`;
    await startServer(name);
    expect(await serverAlive(name)).toBe(true);
    try {
      sweepStaleTmuxServers();
      expect(await serverAlive(name)).toBe(false);
      expect(socketDirs.every((dir) => !fs.existsSync(path.join(dir, name)))).toBe(true);
    } finally {
      await cleanup(name);
    }
  });

  it.runIf(available && process.getuid !== undefined)("stops a live fallback-dir server under a TMUX_TMPDIR override", async () => {
    const fallbackDir = path.join("/tmp", `tmux-${process.getuid?.()}`);
    fs.mkdirSync(fallbackDir, { recursive: true, mode: 0o700 });
    const overrideDir = fs.mkdtempSync("/tmp/or-sweep-");
    // The name's pid token is held LIVE until this test's own sweep: concurrent workers
    // run startup sweeps while this file runs, and a dead token would let them reap the
    // fixture mid-setup.
    const holder = spawn("sleep", ["300"], { stdio: "ignore" });
    const name = `openrig-sweeptest-${holder.pid}-fallback${overrideDir.slice(-6)}`;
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

  it.runIf(available)("leaves a server whose name carries a live pid", async () => {
    const holder = spawn("sleep", ["300"], { stdio: "ignore" });
    const name = `openrig-sweeptest-${holder.pid}`;
    try {
      await startServer(name);
      sweepStaleTmuxServers();
      expect(await serverAlive(name)).toBe(true);
    } finally {
      await cleanup(name);
      holder.kill("SIGKILL");
    }
  });

  it.runIf(available)("leaves pid-less names alone", async () => {
    const name = "openrig-sweeptest-plain";
    try {
      await startServer(name);
      sweepStaleTmuxServers();
      expect(await serverAlive(name)).toBe(true);
    } finally {
      await cleanup(name);
    }
  });

  it.runIf(available)("kills the worker's own servers on demand", async () => {
    const name = `openrig-sweeptest-own-${process.pid}`;
    try {
      await startServer(name);
      expect(await serverAlive(name)).toBe(true);
      killOwnTmuxServers(process.pid);
      expect(await serverAlive(name)).toBe(false);
    } finally {
      await cleanup(name);
    }
  });
});
