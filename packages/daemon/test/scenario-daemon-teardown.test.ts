import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { reapScenarioDaemon } from "./helpers/scenario-daemon.js";

// A run that's stopped skips afterAll. The scenario daemon and its tmux server are detached, so unless the helper ends
// them they outlive the run, with every agent started in them.
const hasTmux = spawnSync("tmux", ["-V"]).status === 0;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe.skipIf(!hasTmux || process.platform === "win32")("scenario daemon teardown", () => {
  it.each([
    ["a started daemon", "daemon.json", (pid: number) => JSON.stringify({ pid }, null, 2)],
    ["a daemon still starting", "daemon-start.lock", (pid: number) => `{}\n${JSON.stringify({ childPid: pid })}\n`],
  ])("ends %s and the tmux server with what runs in it", async (_name, file, record) => {
    const root = mkdtempSync(join(tmpdir(), "sd-"));
    const socket = join(root, "s");
    const daemon = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const exited = new Promise((resolve) => daemon.once("exit", (_code, signal) => resolve(signal)));
    try {
      expect(spawnSync("tmux", ["-S", socket, "new-session", "-d", "sleep 60"]).status).toBe(0);
      const pane = Number(spawnSync("tmux", ["-S", socket, "list-panes", "-F", "#{pane_pid}"], { encoding: "utf8" }).stdout);
      writeFileSync(join(root, file), record(daemon.pid!));
      reapScenarioDaemon({ openrigHome: root, tmuxSocketPath: socket });
      expect(await Promise.race([exited, sleep(5_000).then(() => "still running")])).toBe("SIGTERM");
      for (let i = 0; i < 50 && alive(pane); i++) await sleep(100);
      expect(alive(pane)).toBe(false);
    } finally {
      daemon.kill("SIGKILL");
      spawnSync("tmux", ["-S", socket, "kill-server"]);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
