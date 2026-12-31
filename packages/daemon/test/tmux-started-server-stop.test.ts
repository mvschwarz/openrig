import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TmuxAdapter, type ArgvExecFn, type ExecFn } from "../src/adapters/tmux.js";
import { execArgvCommand, execTmuxCommand } from "../src/adapters/tmux-exec.js";

let tmux = false;
try { execFileSync("tmux", ["-V"], { stdio: "ignore" }); tmux = true; } catch { /* Native prerequisite absent. */ }

// Every tmux command here names the test's own private socket (-S): none reaches a live server.
const cleanup: Array<() => void> = [];
afterEach(() => { vi.unstubAllEnvs(); for (const fn of cleanup.splice(0).reverse()) fn(); });

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Stands in for `systemd-run --user --scope [options] -- command…`: like the real one with --scope, it runs the command
 *  in its own place, so nothing reaches the host's systemd. */
const SYSTEMD_RUN_STAND_IN = '#!/bin/sh\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\n[ "$#" -gt 0 ] && shift\nexec "$@"\n';

function privateServer(options: { userScope?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "or-started-"));
  const socket = join(dir, "socket");
  const tmuxOn = (...args: string[]) => spawnSync("tmux", ["-f", "/dev/null", "-S", socket, ...args], { encoding: "utf8", timeout: 5000 });
  cleanup.push(() => { tmuxOn("kill-server"); rmSync(dir, { recursive: true, force: true }); });
  if (options.userScope) {
    // A daemon that is a systemd user service (Linux): it starts the server in a user scope of its own.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "systemd-run"), SYSTEMD_RUN_STAND_IN, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
    vi.stubEnv("XDG_RUNTIME_DIR", dir);
    vi.stubEnv("MANAGERPID", "1");
  } else {
    // Not a systemd user service: the daemon's own start, as on macOS or a daemon run from a shell.
    vi.stubEnv("MANAGERPID", undefined);
  }
  /** Run once: `beforeStart` just before the daemon's server start runs, `afterRequest` once the next tmux request the
   *  daemon makes has returned. */
  const hooks: { beforeStart?: () => void; afterRequest?: () => Promise<void> } = {};
  const exec: ExecFn = async (cmd, opts) => {
    if (/ -D /.test(cmd)) { const run = hooks.beforeStart; hooks.beforeStart = undefined; run?.(); }
    return execTmuxCommand(cmd, opts);
  };
  const argvExec: ArgvExecFn = async (argv, opts) => {
    try { return await execArgvCommand(argv, opts); } finally {
      const run = hooks.afterRequest;
      hooks.afterRequest = undefined;
      await run?.();
    }
  };
  const adapter = new TmuxAdapter(exec, undefined, argvExec, ["-f", "/dev/null", "-S", socket]);
  /** The daemon's tmux steps at stop, in its order. */
  const stopDaemon = async () => { await adapter.closeControlClient(); await adapter.endEmptyStartedServer(); };
  const answers = () => tmuxOn("list-sessions", "-F", "#{session_name}").status === 0;
  /** Whether the server still answers after a moment: tmux ends an empty server as soon as its last client leaves. */
  const answersAfter = async () => {
    for (let i = 0; i < 40 && answers(); i++) await sleep(50);
    return answers();
  };
  /** A person's own server, kept up with no session as their configuration may ask: started on this socket now. */
  const personStarts = () => tmuxOn("start-server", ";", "set-option", "-g", "exit-empty", "off").status;
  const mark = () => tmuxOn("show-options", "-gqv", "@openrig-started-server").stdout.trim();
  const exitEmpty = () => tmuxOn("show-options", "-gv", "exit-empty").stdout.trim();
  return { adapter, tmuxOn, hooks, stopDaemon, answers, answersAfter, personStarts, mark, exitEmpty };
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

  // The daemon found no server, then started one. Its start in a systemd user scope (Linux) goes through a stand-in
  // systemd-run that runs the scope's command in its own place, as the real one does.
  const starts = [
    { start: "the daemon's own start", userScope: false },
    ...(process.platform === "linux" ? [{ start: "a start in a systemd user scope", userScope: true }] : []),
  ];

  it.each(starts)("$start marks the server it made with that server's process id, and the stop ends it once empty", async ({ userScope }) => {
    const s = privateServer({ userScope });
    expect(await s.adapter.startServer()).toEqual({ ok: true });
    expect(s.mark()).toBe(s.tmuxOn("display-message", "-p", "#{pid}").stdout.trim());
    await s.stopDaemon();
    expect(await s.answersAfter()).toBe(false);
  });

  it.each(starts)("$start: a server another program started after the daemon found none stays unmarked and keeps running", async ({ userScope }) => {
    const s = privateServer({ userScope });
    let person: number | null = null;
    // The person's server wins the start: the daemon's `tmux -D` then meets it and is only its client.
    s.hooks.beforeStart = () => { person = s.personStarts(); };
    expect(await s.adapter.startServer()).toEqual({ ok: true });
    expect(person).toBe(0);
    await s.stopDaemon();
    expect(await s.answersAfter(), "the person's server still runs after the daemon's stop").toBe(true);
    expect(s.exitEmpty()).toBe("off");
    expect(s.mark()).toBe("");
  });

  it("a server that replaced OpenRig's on the socket after the stop's first request keeps running, with its own exit-empty", async () => {
    const s = privateServer();
    expect(await s.adapter.startServer()).toEqual({ ok: true });
    let replaced = false;
    s.hooks.afterRequest = async () => {
      // OpenRig's server goes (on this test's own socket), and a person's own empty server takes the socket.
      s.tmuxOn("kill-server");
      for (let i = 0; i < 40 && s.answers(); i++) await sleep(50);
      for (let i = 0; i < 20 && !replaced; i++) { replaced = s.personStarts() === 0; if (!replaced) await sleep(50); }
    };
    await s.stopDaemon();
    expect(replaced).toBe(true);
    expect(await s.answersAfter(), "the replacement still runs after the daemon's stop").toBe(true);
    expect(s.exitEmpty()).toBe("off");
    expect(s.mark()).toBe("");
  });
});

describe("the mark on the server a start made", () => {
  const NO_SERVER = () => Object.assign(new Error("Command failed: tmux has-session\nno server running on /tmp/tmux-1000/default"), {
    execStderr: "no server running on /tmp/tmux-1000/default\n",
  });
  /** A host with no server until the start's `tmux -D` makes one; that start prints `printed`. */
  function host(printed: string) {
    vi.stubEnv("MANAGERPID", undefined);
    let up = false;
    const calls: string[] = [];
    const adapter = new TmuxAdapter(async (cmd: string) => {
      calls.push(cmd);
      if (/^tmux -D /.test(cmd)) { up = true; return printed; }
      if (cmd.startsWith("tmux has-session")) throw up ? new Error("can't find session: x") : NO_SERVER();
      return "";
    });
    return { adapter, marks: () => calls.filter(cmd => cmd.includes("@openrig-started-server")) };
  }

  it("is asked of the server that answers, for the started tmux's own process id", async () => {
    const h = host("4321\n");
    expect(await h.adapter.startServer()).toEqual({ ok: true });
    expect(h.marks()).toEqual(["tmux if-shell -F '#{==:#{pid},4321}' 'set-option -g @openrig-started-server 4321'"]);
  });

  it("isn't set when the start printed no process id: the start still counts, and the server is left as it is", async () => {
    const h = host("");
    expect(await h.adapter.startServer()).toEqual({ ok: true });
    expect(h.marks()).toEqual([]);
  });
});
