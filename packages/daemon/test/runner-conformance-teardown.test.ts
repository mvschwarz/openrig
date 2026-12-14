import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { CHECK, check, hasTmux, stopLiveChecks } from "./helpers/runner-conformance.js";

// The check runs each runner in a private tmux server, which outlives the check unless the check ends it. A test that
// times out, or a run that's stopped, ends the check by signal; the server and every runner in it must end with it.
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const panes = async (socket: string): Promise<number[]> => {
  try { return (await promisify(execFile)("tmux", ["-L", socket, "list-panes", "-a", "-F", "#{pane_pid}"])).stdout.trim().split("\n").map(Number); }
  catch { return []; }
};
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(ok: () => Promise<boolean> | boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await ok()) return true; await sleep(100); }
  return false;
}
// A runner that never opens a conversation, so the check is still waiting on it when it's stopped.
const HANGING = `${JSON.stringify(process.execPath)} -e 'setInterval(() => {}, 1000)' {agent}`;

describe.skipIf(!hasTmux || process.platform === "win32")("runner conformance check teardown", () => {
  it.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)("a check ended by %s leaves no tmux server or runner behind", async (signal) => {
    const child = spawn(process.execPath, [CHECK, "--runner", HANGING, "--name", "minimal", "--cases", "1", "--launch-wait-ms", "60000"], { stdio: "ignore" });
    const socket = `openrig-runner-check-${child.pid}`;
    let pids: number[] = [];
    try {
      expect(await until(async () => (pids = await panes(socket)).length > 0)).toBe(true);
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill(signal);
      await exited;
      expect(await until(async () => (await panes(socket)).length === 0 && !pids.some(alive))).toBe(true);
    } finally {
      child.kill("SIGKILL");
      spawnSync("tmux", ["-L", socket, "kill-server"]);
    }
  });

  // A stopped run signals the check's process group, and the helper signals it again while it's still cleaning up.
  it("a second signal doesn't cut the check's own cleanup short", async () => {
    const bin = mkdtempSync(join(tmpdir(), "slow-tmux-"));
    const real = execFileSync("/bin/sh", ["-c", "command -v tmux"], { encoding: "utf8" }).trim();
    writeFileSync(join(bin, "tmux"), `#!/bin/sh\ncase "$*" in *kill-server*) sleep 1; kill -0 $PPID 2>/dev/null || exit 0;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
    const child = spawn(process.execPath, [CHECK, "--runner", HANGING, "--name", "minimal", "--cases", "1", "--launch-wait-ms", "60000"],
      { stdio: "ignore", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    const socket = `openrig-runner-check-${child.pid}`;
    let pids: number[] = [];
    try {
      expect(await until(async () => (pids = await panes(socket)).length > 0)).toBe(true);
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      await sleep(300);
      child.kill("SIGTERM");
      await exited;
      expect(await until(async () => (await panes(socket)).length === 0 && !pids.some(alive), 3_000)).toBe(true);
    } finally {
      child.kill("SIGKILL");
      spawnSync("tmux", ["-L", socket, "kill-server"]);
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("stopping live checks ends a check a test left running", async () => {
    const running = check(["--cases", "1", "--launch-wait-ms", "60000"], "", [], 90_000, undefined, "exec sleep 60 # ");
    const rejected = expect(running).rejects.toThrow("didn't report");
    await sleep(1000);
    await stopLiveChecks();
    await rejected;
  });
});
