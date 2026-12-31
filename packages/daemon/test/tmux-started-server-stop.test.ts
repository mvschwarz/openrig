import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { execArgvCommand, execTmuxCommand } from "../src/adapters/tmux-exec.js";

let tmux = false;
try { execFileSync("tmux", ["-V"], { stdio: "ignore" }); tmux = true; } catch { /* Native prerequisite absent. */ }

// Every tmux command here names the test's own private socket (-S): none reaches a live server.
const cleanup: Array<() => void> = [];
afterEach(() => { vi.unstubAllEnvs(); for (const fn of cleanup.splice(0).reverse()) fn(); });

function privateServer() {
  const dir = mkdtempSync(join(tmpdir(), "or-started-"));
  const socket = join(dir, "socket");
  const tmuxOn = (...args: string[]) => spawnSync("tmux", ["-f", "/dev/null", "-S", socket, ...args], { encoding: "utf8", timeout: 5000 });
  cleanup.push(() => { tmuxOn("kill-server"); rmSync(dir, { recursive: true, force: true }); });
  // Not a systemd user service: the daemon's own start, as on macOS or a daemon run from a shell.
  vi.stubEnv("MANAGERPID", undefined);
  const adapter = new TmuxAdapter(execTmuxCommand, undefined, execArgvCommand, ["-f", "/dev/null", "-S", socket]);
  /** The daemon's tmux steps at stop, in its order. */
  const stopDaemon = async () => { await adapter.closeControlClient(); await adapter.endEmptyStartedServer(); };
  const answers = () => tmuxOn("list-sessions", "-F", "#{session_name}").status === 0;
  /** Whether the server still answers after a moment: tmux ends an empty server as soon as its last client leaves. */
  const answersAfter = async () => {
    for (let i = 0; i < 40 && answers(); i++) await new Promise(resolve => setTimeout(resolve, 50));
    return answers();
  };
  return { adapter, tmuxOn, stopDaemon, answersAfter };
}

describe.skipIf(!tmux || process.platform === "win32")("the tmux server OpenRig started, at daemon stop", () => {
  it("ends once no session is left on it (tmux -D had turned exit-empty off)", async () => {
    const s = privateServer();
    expect(await s.adapter.startServer()).toEqual({ ok: true });
    expect(s.tmuxOn("show-options", "-gv", "exit-empty").stdout.trim()).toBe("off");
    expect(s.tmuxOn("list-sessions", "-F", "#{session_name}").stdout).toBe("");
    await s.stopDaemon();
    expect(await s.answersAfter()).toBe(false);
  });

  it("keeps running, with its sessions, while a session is left on it", async () => {
    const s = privateServer();
    expect(await s.adapter.startServer()).toEqual({ ok: true });
    expect(s.tmuxOn("new-session", "-d", "-s", "still-running").status).toBe(0);
    await s.stopDaemon();
    expect(await s.answersAfter()).toBe(true);
    expect(s.tmuxOn("list-sessions", "-F", "#{session_name}").stdout.trim()).toBe("still-running");
    expect(s.tmuxOn("show-options", "-gv", "exit-empty").stdout.trim()).toBe("off");
  });

  it("leaves a server OpenRig didn't start running, even when it's empty", async () => {
    const s = privateServer();
    // A person's own server kept up with no session, as their configuration may ask.
    expect(s.tmuxOn("start-server", ";", "set-option", "-g", "exit-empty", "off").status).toBe(0);
    expect(await s.adapter.startServer()).toEqual({ ok: true });
    await s.stopDaemon();
    expect(await s.answersAfter()).toBe(true);
    expect(s.tmuxOn("show-options", "-gv", "exit-empty").stdout.trim()).toBe("off");
  });
});
