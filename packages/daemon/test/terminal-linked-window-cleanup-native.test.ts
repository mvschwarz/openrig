// A tmux window, and the pane in it, can be linked into a second session and outlive the session the web terminal
// opened. Shutdown must then prove its cleanup on the pane and window themselves, never on that first session's
// absence. Real tmux on a private server, the real TmuxAdapter, the real broker registry and the production shutdown
// helper.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { TerminalBrokerRegistry } from "../src/terminal/TerminalSessionBroker.js";
import { createDaemonShutdown } from "../src/daemon-shutdown.js";

const pexec = promisify(execFile);
const SOCK = `openrig-linked-${process.pid}`;
const env: NodeJS.ProcessEnv = { ...process.env };
delete env.TMUX;
delete env.TMUX_PANE;
// Both helpers reach one private server, started without the person's tmux configuration (whose base-index would
// rename "origin:0").
const exec = async (cmd: string): Promise<string> =>
  (await pexec("sh", ["-c", cmd.startsWith("tmux ") ? `tmux -L ${SOCK} -f /dev/null ${cmd.slice(5)}` : cmd], { env })).stdout;
// The fixture's own `new-session` can meet a server that a step before it just killed and is still exiting; on a loaded
// machine tmux then answers "server exited unexpectedly" before any assertion. Only that call, with only that answer, is
// tried again, briefly; every other call, and everything the code under test runs, runs once.
const tmux = async (...args: string[]): Promise<string> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return (await pexec("tmux", ["-L", SOCK, "-f", "/dev/null", ...args], { env })).stdout.trim();
    } catch (error) {
      const raced = args[0] === "new-session" && String((error as { stderr?: unknown }).stderr ?? "").includes("server exited unexpectedly");
      if (!raced || attempt === 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
    }
  }
};
const available = (() => { try { execFileSync("sh", ["-c", "command -v tmux"], { stdio: "ignore" }); return true; } catch { return false; } })();

/** Sessions "origin" and "survivor" naming the same window: origin's window is linked into survivor, and survivor's
 *  own window is removed. A third session keeps the server, and so its ids, alive when both are gone. */
async function linkedWindow(): Promise<{ window: string; pane: string }> {
  await tmux("new-session", "-d", "-s", "keeper", "sleep 600");
  await tmux("new-session", "-d", "-s", "origin", "sleep 600");
  await tmux("new-session", "-d", "-s", "survivor", "sleep 600");
  await tmux("link-window", "-s", "origin:0", "-t", "survivor:1");
  await tmux("kill-window", "-t", "survivor:0");
  const window = await tmux("display-message", "-p", "-t", "origin", "#{window_id}");
  expect(await tmux("display-message", "-p", "-t", "survivor", "#{window_id}")).toBe(window);
  return { window, pane: await tmux("display-message", "-p", "-t", "origin", "#{pane_id}") };
}

async function shutdown(registry: TerminalBrokerRegistry) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-linked-"));
  let markClean = false, later = false;
  let exited!: (code: number) => void;
  const exit = new Promise<number>((resolve) => { exited = resolve; });
  createDaemonShutdown({ receiptPath: path.join(dir, "receipt.json"), phases: [
    ["terminal-sessions", () => registry.dispose()], ["later", () => { later = true; }],
  ], markClean: () => { markClean = true; }, exit: exited, log: () => {} })("SIGTERM");
  const code = await exit;
  const receipt = JSON.parse(fs.readFileSync(path.join(dir, "receipt.json"), "utf8"));
  fs.rmSync(dir, { recursive: true });
  return { code, receipt, markClean, later };
}

describe.skipIf(!available)("terminal cleanup on a window linked into another session (real tmux)", () => {
  let registry: TerminalBrokerRegistry | undefined;
  afterEach(async () => {
    await registry?.dispose().catch(() => {});
    registry = undefined;
    await tmux("kill-server").catch(() => {});
  });

  it("proves the attached pipe gone when the last pane exits and the same server stays up", async (ctx) => {
    await tmux("new-session", "-d", "-s", "last", "exec cat");
    await tmux("set-option", "-s", "exit-empty", "off");
    const count = await tmux("display-message", "-p", "#{server_sessions}");
    if (count === "") ctx.skip("this tmux does not report server_sessions");
    expect(count).toBe("1");
    const identity = await tmux("display-message", "-p", "#{pid}:#{start_time}");
    const pane = await tmux("display-message", "-p", "-t", "last", "#{pane_id}");
    const adapter = new TmuxAdapter(exec);
    registry = new TerminalBrokerRegistry(adapter, { fixedGeometry: false, livenessMs: 100 });
    let closed!: (close: [number, string]) => void;
    const end = new Promise<[number, string]>((resolve) => { closed = resolve; });
    await registry.attach("last", { send() {}, close(code, reason) { closed([code, reason]); } });
    expect(await tmux("display-message", "-p", "-t", "last", "#{pane_pipe}")).toBe("1");
    await tmux("send-keys", "-t", "last", "C-d");
    expect(await end).toEqual([1001, "tmux session terminated"]);
    expect(await tmux("display-message", "-p", "#{pid}:#{start_time}:#{server_sessions}")).toBe(`${identity}:0`);
    // A different server with zero sessions still cannot vouch for the pipe.
    expect((await adapter.probeTarget(pane, { pid: "0", start: "0" })).state).toBe("transport_unavailable");
    const result = await shutdown(registry);
    expect(result.receipt.outcome, JSON.stringify(result.receipt.failures)).toBe("clean");
    expect(result.markClean).toBe(true);
    expect(result.code).toBe(0);
  });

  it("the adapter classifies a linked pane and window by themselves, not by the session that made them", async () => {
    const adapter = new TmuxAdapter(exec);
    const { window, pane } = await linkedWindow();
    await tmux("kill-session", "-t", "origin");
    expect(await adapter.probeSession("origin")).toEqual({ state: "absent" });
    expect(await adapter.probeTarget(pane)).toEqual({ state: "present" });
    expect(await adapter.probeTarget(window)).toEqual({ state: "present" });
    await tmux("kill-session", "-t", "survivor"); // the keeper session holds the server, so absence is tmux's own answer
    expect(await adapter.probeTarget(pane)).toEqual({ state: "absent" });
    expect(await adapter.probeTarget(window)).toEqual({ state: "absent" });
    await tmux("kill-server");
    expect((await adapter.probeTarget(pane)).state).toBe("transport_unavailable");
  });

  it("stops the pipe and gives the sizing back on the linked window, and only then reads clean", async () => {
    const adapter = new TmuxAdapter(exec);
    const { window } = await linkedWindow();
    registry = new TerminalBrokerRegistry(adapter, { fixedGeometry: true, livenessMs: 60_000 });
    await registry.attach("origin", { send() {}, close() {} });
    expect(await tmux("list-panes", "-t", "survivor", "-F", "#{pane_pipe}")).toBe("1");
    expect(await tmux("show-options", "-w", "-v", "-t", window, "window-size")).toBe("manual");
    await tmux("kill-session", "-t", "origin");
    const result = await shutdown(registry);
    expect(await tmux("list-panes", "-t", "survivor", "-F", "#{pane_pipe}")).toBe("0");
    expect(await tmux("show-options", "-q", "-w", "-v", "-t", window, "window-size")).not.toBe("manual");
    expect(result.receipt.outcome).toBe("clean");
    expect(result.markClean).toBe(true);
    expect(result.later).toBe(true);
  });

  it("reports the linked window unverified when its pin record can't be read, and still runs later phases", async () => {
    const adapter = new TmuxAdapter(exec);
    const { window } = await linkedWindow();
    registry = new TerminalBrokerRegistry(adapter, { fixedGeometry: true, livenessMs: 60_000 });
    await registry.attach("origin", { send() {}, close() {} });
    await tmux("kill-session", "-t", "origin");
    adapter.readWindow = async () => null; // one unreadable record; the shared window itself is still there
    const result = await shutdown(registry);
    expect(await tmux("list-panes", "-t", "survivor", "-F", "#{pane_pipe}")).toBe("0"); // its pipe was still reached
    expect(await tmux("show-options", "-w", "-v", "-t", window, "window-size")).toBe("manual");
    expect(result.receipt.outcome).toBe("failed");
    expect(result.receipt.failures[0].error).toContain(`window ${window} cleanup failed`);
    expect(result.markClean).toBe(false);
    expect(result.later).toBe(true);
  });

  it("reports the pipe unverified when its pane couldn't be named and the session's active pane moved before the stop", async () => {
    const adapter = new TmuxAdapter(exec);
    await tmux("new-session", "-d", "-s", "moved", "sleep 600");
    const first = await tmux("display-message", "-p", "-t", "moved", "#{pane_id}");
    adapter.listPanes = async () => { throw new Error("pane read fixture failure"); }; // discovery fails at open
    registry = new TerminalBrokerRegistry(adapter, { livenessMs: 60_000 });
    await registry.attach("moved", { send() {}, close() {} });
    expect(await tmux("display-message", "-p", "-t", first, "#{pane_pipe}")).toBe("1");
    await tmux("split-window", "-t", "moved", "sleep 600"); // a new pane becomes the session's active one
    const second = await tmux("display-message", "-p", "-t", "moved", "#{pane_id}");
    expect(second).not.toBe(first);
    const result = await shutdown(registry);
    // The stop by session reached the new pane; the pipe on the first pane is still attached, so the stop isn't verified.
    expect(await tmux("display-message", "-p", "-t", first, "#{pane_pipe}")).toBe("1");
    expect(result.receipt.outcome).toBe("failed");
    expect(result.receipt.failures[0].error).toContain("couldn't be named when the pipe started");
    expect(result.markClean).toBe(false);
    expect(result.later).toBe(true);
  });

  it("leaves a pane alone when a replaced tmux server gave its id to another session, and reports the stop unverified", async () => {
    const adapter = new TmuxAdapter(exec);
    await tmux("new-session", "-d", "-s", "first", "sleep 600");
    const pane = await tmux("display-message", "-p", "-t", "first", "#{pane_id}");
    registry = new TerminalBrokerRegistry(adapter, { livenessMs: 60_000 });
    await registry.attach("first", { send() {}, close() {} });
    expect(await tmux("display-message", "-p", "-t", pane, "#{pane_pipe}")).toBe("1");
    await tmux("kill-server"); // the server is replaced, and its ids start over
    await tmux("new-session", "-d", "-s", "other", "sleep 600");
    expect(await tmux("display-message", "-p", "-t", "other", "#{pane_id}")).toBe(pane); // the same id, another session's pane
    await tmux("pipe-pane", "-t", pane, "cat > /dev/null"); // that session's own viewer pipe
    const result = await shutdown(registry);
    expect(await tmux("display-message", "-p", "-t", pane, "#{pane_pipe}")).toBe("1"); // left alone
    expect(result.receipt.outcome).toBe("failed");
    expect(result.receipt.failures[0].error).toContain("guard_target_changed");
    expect(result.markClean).toBe(false);
    expect(result.later).toBe(true);
  });

  it("keeps the stop failed when another server answers at the socket without that pane id, while the original keeps its pipe", async () => {
    const adapter = new TmuxAdapter(exec);
    await tmux("new-session", "-d", "-s", "filler", "sleep 600");
    await tmux("new-session", "-d", "-s", "first", "sleep 600");
    const pane = await tmux("display-message", "-p", "-t", "first", "#{pane_id}");
    const socket = await tmux("display-message", "-p", "-t", "first", "#{socket_path}");
    registry = new TerminalBrokerRegistry(adapter, { livenessMs: 60_000 });
    await registry.attach("first", { send() {}, close() {} });
    const moved = `${socket}.original`;
    fs.renameSync(socket, moved); // the original server keeps running, reachable only at the moved socket
    const original = async (...args: string[]) => (await pexec("tmux", ["-S", moved, "-f", "/dev/null", ...args], { env })).stdout.trim();
    try {
      await tmux("new-session", "-d", "-s", "keeper", "sleep 600"); // a new server at the socket, with no pane of that id
      expect((await tmux("list-panes", "-a", "-F", "#{pane_id}")).split("\n")).not.toContain(pane);
      expect(await original("display-message", "-p", "-t", pane, "#{pane_pipe}")).toBe("1");
      const result = await shutdown(registry);
      expect(await original("display-message", "-p", "-t", pane, "#{pane_pipe}")).toBe("1"); // the pipe still runs there
      expect(result.receipt.outcome).toBe("failed");
      expect(result.receipt.failures[0].error).toContain("guard_target_changed");
      expect(result.markClean).toBe(false);
      expect(result.later).toBe(true);
    } finally {
      await original("kill-server").catch(() => {});
      fs.rmSync(moved, { force: true });
    }
  });

  it("accepts the cleanup when the pane and window are truly gone with their last session", async () => {
    const adapter = new TmuxAdapter(exec);
    const { window } = await linkedWindow();
    registry = new TerminalBrokerRegistry(adapter, { fixedGeometry: true, livenessMs: 60_000 });
    await registry.attach("origin", { send() {}, close() {} });
    await tmux("kill-session", "-t", "origin");
    await tmux("kill-session", "-t", "survivor");
    expect(await adapter.probeTarget(window)).toEqual({ state: "absent" });
    const result = await shutdown(registry);
    expect(result.receipt.outcome).toBe("clean");
    expect(result.markClean).toBe(true);
  });
});
