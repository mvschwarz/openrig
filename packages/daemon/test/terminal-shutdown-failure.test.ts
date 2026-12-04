import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { TerminalBrokerRegistry, type BrokerTmux, type TerminalSubscriber } from "../src/terminal/TerminalSessionBroker.js";
import { createDaemonShutdown } from "../src/daemon-shutdown.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const run of cleanup.splice(0)) await run(); });
function fixture(failure: "false" | "throw", opening?: ReturnType<typeof deferred>) {
  const started = deferred();
  const state = { active: false, stops: 0 };
  const ok = async () => ({ ok: true as const });
  const tmux: BrokerTmux = {
    hasSession: async () => true, setWindowOption: ok, resizeWindow: ok, sendKeys: ok, sendText: ok,
    capturePaneScreen: async () => null, capturePaneContent: async () => null, getPaneCursorPosition: async () => null,
    startPipePane: async () => { started.resolve(); await opening?.promise; state.active = true; return { ok: true }; },
    stopPipePane: async () => { state.stops++; if (failure === "throw") throw new Error("pipe-stop fixture failure");
      return { ok: false, code: "write_failed", message: "pipe-stop fixture failure" }; },
    paneTerminal: async () => ({ server: { pid: "4100", start: "1700000000" } }),
  };
  const registry = new TerminalBrokerRegistry(tmux);
  const sub: TerminalSubscriber = { send() {}, close() {} };
  cleanup.push(async () => { opening?.resolve(); await registry.dispose().catch(() => {}); });
  return { registry, sub, state, started, tmux };
}
async function shutdown(registry: TerminalBrokerRegistry) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-failed-stop-"));
  const receiptPath = path.join(dir, "receipt.json");
  let markClean = false, tmuxClosed = false;
  let exited!: (code: number) => void;
  const exit = new Promise<number>((resolve) => { exited = resolve; });
  createDaemonShutdown({ receiptPath, phases: [
    ["terminal-sessions", () => registry.dispose()], ["tmux-control", () => { tmuxClosed = true; }],
  ], markClean: () => { markClean = true; }, exit: exited, log: () => {} })("SIGTERM");
  const code = await exit;
  const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
  fs.rmSync(dir, { recursive: true });
  return { code, receipt, markClean, tmuxClosed };
}

describe("terminal cleanup failures keep shutdown honest", () => {
  for (const failure of ["false", "throw"] as const) {
    for (const timing of ["active", "detached", "opening"] as const) {
      it(`${failure} pipe-stop while ${timing} never marks shutdown clean`, async () => {
        const opening = timing === "opening" ? deferred() : undefined;
        const f = fixture(failure, opening);
        const attaching = f.registry.attach("failure-fixture", f.sub);
        await f.started.promise;
        if (timing !== "opening") {
          const broker = await attaching;
          if (timing === "detached") { broker.detach(f.sub); await broker.teardownComplete.catch(() => {}); await setImmediate(); }
        }
        const stopping = shutdown(f.registry);
        opening?.resolve();
        await attaching.catch(() => {});
        const result = await stopping;
        expect(f.state.stops).toBe(1);
        expect(f.state.active).toBe(true); // the failed stop leaves this owned pipe alive
        expect(result.tmuxClosed).toBe(true); // later cleanup still runs
        expect(result.receipt.outcome).toBe("failed");
        expect(result.receipt.failures).toEqual(expect.arrayContaining([expect.objectContaining({ phase: "terminal-sessions" })]));
        expect(result.receipt.failures[0].error).toContain("failure-fixture");
        if (timing === "detached") expect(result.receipt.failures[0].error).toContain("viewer detach");
        expect(result.markClean).toBe(false);
        expect(result.code).toBe(1);
      });
    }
  }
});


describe("terminal cleanup error boundaries", () => {
  it("reports a file cleanup failure even after the broker was evicted", async () => {
    const f = fixture("false");
    f.tmux.stopPipePane = async () => { f.state.active = false; return { ok: true }; };
    const broker = await f.registry.attach("file-fixture", f.sub);
    const output = broker.pipeOutputPath!;
    fs.unlinkSync(output);
    fs.mkdirSync(output); // a real unlink error; no spy on a copied ESM binding
    try {
      broker.detach(f.sub);
      await broker.teardownComplete;
      expect(f.registry.size).toBe(0);
      expect(fs.statSync(output).isDirectory()).toBe(true);
      const result = await shutdown(f.registry);
      expect(result.receipt.outcome).toBe("failed");
      expect(result.receipt.failures[0].error).toContain("output cleanup failed");
      expect(result.markClean).toBe(false);
    } finally { fs.rmSync(output, { recursive: true, force: true }); }
  });

  it("does not report a stale pipe failure after a later verified stop", async () => {
    const f = fixture("false");
    const first = await f.registry.attach("recovered-fixture", f.sub);
    first.detach(f.sub);
    await first.teardownComplete;
    f.tmux.stopPipePane = async () => { f.state.active = false; return { ok: true }; };
    await f.registry.attach("recovered-fixture", f.sub);
    const result = await shutdown(f.registry);
    expect(result.receipt.outcome).toBe("clean");
    expect(result.markClean).toBe(true);
    expect(f.state.active).toBe(false);
  });

  it("waits for a replaced broker's pending teardown and refuses a late attach", async () => {
    const f = fixture("false");
    const stopping = deferred();
    f.tmux.stopPipePane = async () => { await stopping.promise; f.state.active = false; return { ok: true }; };
    const first = await f.registry.attach("replacement-fixture", f.sub);
    first.detach(f.sub);
    const replacement = f.registry.attach("replacement-fixture", { send() {}, close() {} });
    let finished = false;
    const draining = shutdown(f.registry).then((r) => { finished = true; return r; });
    await setImmediate();
    expect(finished).toBe(false);
    await expect(f.registry.attach("late-fixture", f.sub)).rejects.toThrow("shutting down");
    stopping.resolve();
    await replacement;
    const result = await draining;
    expect(result.receipt.outcome).toBe("clean");
    expect(f.state.active).toBe(false);
  });

  it("reports a failed return of a pinned window", async () => {
    const f = fixture("false");
    f.tmux.stopPipePane = async () => ({ ok: true });
    let record = "";
    f.tmux.readWindow = async () => ({ id: "@741", userOption: record });
    f.tmux.getWindowLocalOption = async () => "latest";
    f.tmux.setWindowOption = async (_name, option, value) => { if (option.startsWith("@")) record = value; return { ok: true }; };
    f.tmux.restoreWindowOption = async () => ({ ok: false, code: "write_failed", message: "restore fixture failure" });
    const registry = new TerminalBrokerRegistry(f.tmux, { fixedGeometry: true });
    cleanup.push(async () => { await registry.dispose().catch(() => {}); });
    await registry.attach("pinned-fixture", f.sub);
    expect(record).not.toBe("");
    const result = await shutdown(registry);
    expect(result.receipt.outcome).toBe("failed");
    expect(result.receipt.failures[0].error).toContain("window @741 cleanup failed");
    expect(result.markClean).toBe(false);
  });

  it("stops the pipe on the pane it started on, and proves a failed stop only by that pane", async () => {
    for (const probe of [undefined, "present", "transport_unavailable", "absent"] as const) {
      const f = fixture("false");
      const targets: string[] = [];
      f.tmux.listPanes = async () => [{ id: "%7", active: false }, { id: "%8", active: true }];
      const start = f.tmux.startPipePane;
      f.tmux.startPipePane = async (target, file) => { targets.push(`start ${target}`); return start(target, file); };
      f.tmux.stopPipePane = async (target) => { targets.push(`stop ${target}`); f.state.stops++;
        return { ok: false, code: "write_failed", message: "pipe-stop fixture failure" }; };
      if (probe) f.tmux.probeTarget = async (target) => {
        targets.push(`probe ${target}`);
        return probe === "transport_unavailable" ? { state: probe, cause: "socket gone" } : { state: probe };
      };
      await f.registry.attach(`pane-fixture-${probe ?? "none"}`, f.sub);
      // The pipe's former session is gone either way: that alone proves nothing (its window may be linked elsewhere).
      f.tmux.hasSession = async () => false;
      const result = await shutdown(f.registry);
      expect(targets.slice(0, 2)).toEqual(["start %8", "stop %8"]);
      if (probe) expect(targets[2]).toBe("probe %8");
      if (probe === "absent") {
        expect(result.receipt.outcome).toBe("clean");
        expect(result.markClean).toBe(true);
      } else {
        expect(result.receipt.outcome).toBe("failed");
        expect(result.receipt.failures[0].error).toContain("pipe stop failed");
        expect(result.markClean).toBe(false);
      }
    }
  });

  it.each(["throws", "names no active pane"] as const)("reports the pipe unverified when the pane read %s, even though the stop by session reports ok", async (how) => {
    const f = fixture("false");
    const targets: string[] = [];
    f.tmux.listPanes = how === "throws"
      ? async () => { throw new Error("list-panes fixture failure"); }
      : async () => [{ id: "%2", active: false }];
    const start = f.tmux.startPipePane;
    f.tmux.startPipePane = async (target, file) => { targets.push(`start ${target}`); return start(target, file); };
    // The stop by session reaches whatever pane is active now, which may not be the one the pipe started on.
    f.tmux.stopPipePane = async (target) => { targets.push(`stop ${target}`); return { ok: true }; };
    const session = `unnamed-pane-${how === "throws" ? "throws" : "inactive"}`;
    await f.registry.attach(session, f.sub);
    const result = await shutdown(f.registry);
    expect(targets).toEqual([`start ${session}`, `stop ${session}`]);
    expect(result.receipt.outcome).toBe("failed");
    expect(result.receipt.failures[0].error).toContain("couldn't be named when the pipe started");
    expect(result.markClean).toBe(false);
    expect(result.tmuxClosed).toBe(true); // later cleanup still runs
  });

  it("holds the pane's stop to the tmux server it was named on, and keeps the stop unverified when that server was replaced", async () => {
    const f = fixture("false");
    const stops: Array<[string, unknown]> = [];
    f.tmux.listPanes = async () => [{ id: "%8", active: true }];
    f.tmux.paneTerminal = async (pane) => (pane === "%8" ? { server: { pid: "4100", start: "1700000000" } } : null);
    // The adapter's guarded stop: the server holding %8 now isn't the one it was named on, so nothing was stopped.
    f.tmux.stopPipePane = async (target, server) => { stops.push([target, server]);
      return { ok: false, code: "guard_target_changed", message: `${target} is no longer that pane on the tmux server it was read from` }; };
    f.tmux.probeTarget = async () => ({ state: "present" }); // the id names another session's pane now
    await f.registry.attach("replaced-server-fixture", f.sub);
    const result = await shutdown(f.registry);
    expect(stops).toEqual([["%8", { pid: "4100", start: "1700000000" }]]);
    expect(result.receipt.outcome).toBe("failed");
    expect(result.receipt.failures[0].error).toContain("guard_target_changed");
    expect(result.markClean).toBe(false);
    expect(result.tmuxClosed).toBe(true); // later cleanup still runs
  });

  it("keeps a mismatched-server stop failed even when the current server reads the pane absent", async () => {
    const f = fixture("false");
    const probes: Array<[string, unknown]> = [];
    f.tmux.listPanes = async () => [{ id: "%8", active: true }];
    f.tmux.stopPipePane = async (target) => ({ ok: false, code: "guard_target_changed", message: `${target} is no longer that pane on the tmux server it was read from` });
    f.tmux.probeTarget = async (target, server) => { probes.push([target, server]); return { state: "absent" }; };
    await f.registry.attach("mismatch-absent-fixture", f.sub);
    const result = await shutdown(f.registry);
    expect(result.receipt.outcome).toBe("failed");
    expect(result.receipt.failures[0].error).toContain("guard_target_changed");
    expect(result.markClean).toBe(false);
    expect(probes).toEqual([]); // another server's answer can't discharge this stop, so it isn't asked
  });

  it("asks only the pane's own server whether the pane is gone after a failed stop", async () => {
    const f = fixture("false"); // the stop fails
    const probes: Array<[string, unknown]> = [];
    f.tmux.listPanes = async () => [{ id: "%8", active: true }];
    f.tmux.probeTarget = async (target, server) => { probes.push([target, server]); return { state: "absent" }; };
    await f.registry.attach("own-server-probe-fixture", f.sub);
    const result = await shutdown(f.registry);
    expect(probes).toEqual([["%8", { pid: "4100", start: "1700000000" }]]);
    expect(result.receipt.outcome).toBe("clean");
  });

  it("counts the pane as unnamed when its server can't be read, so the stop by session stays unverified", async () => {
    const f = fixture("false");
    const targets: string[] = [];
    f.tmux.listPanes = async () => [{ id: "%8", active: true }];
    f.tmux.paneTerminal = async () => null;
    const start = f.tmux.startPipePane;
    f.tmux.startPipePane = async (target, file) => { targets.push(`start ${target}`); return start(target, file); };
    f.tmux.stopPipePane = async (target, server) => { targets.push(`stop ${target} ${server ? "held" : "unheld"}`); return { ok: true }; };
    await f.registry.attach("unread-server-fixture", f.sub);
    const result = await shutdown(f.registry);
    expect(targets).toEqual(["start unread-server-fixture", "stop unread-server-fixture unheld"]);
    expect(result.receipt.outcome).toBe("failed");
    expect(result.receipt.failures[0].error).toContain("couldn't be named when the pipe started");
    expect(result.markClean).toBe(false);
  });

  it("clears a shared window's earlier failure once another terminal proves the window gone", async () => {
    const f = fixture("false");
    f.tmux.stopPipePane = async () => ({ ok: true });
    let record = "";
    let unreadable = false;
    let windowGone = false;
    f.tmux.readWindow = async () => (unreadable ? null : { id: "@745", userOption: record });
    f.tmux.getWindowLocalOption = async () => "latest";
    f.tmux.setWindowOption = async (_name, option, value) => { if (option.startsWith("@")) record = value; return { ok: true }; };
    f.tmux.restoreWindowOption = async () => ({ ok: true });
    f.tmux.probeTarget = async () => ({ state: windowGone ? "absent" : "present" });
    const registry = new TerminalBrokerRegistry(f.tmux, { fixedGeometry: true });
    cleanup.push(async () => { await registry.dispose().catch(() => {}); });
    const first = await registry.attach("shared-window-a", f.sub);
    await registry.attach("shared-window-b", { send() {}, close() {} }); // the same window, through another session
    unreadable = true;
    first.detach(f.sub);
    await first.teardownComplete; // its record can't be read and the window is still there: a failure for @745
    windowGone = true;
    const result = await shutdown(registry); // the second terminal's release proves @745 absent
    expect(result.receipt.outcome).toBe("clean");
    expect(result.markClean).toBe(true);
  });

  it("keeps a failed stop when no pane could be named, whatever the session says", async () => {
    const f = fixture("false");
    await f.registry.attach("no-pane-fixture", f.sub); // the fixture's tmux names no panes
    f.tmux.hasSession = async () => false;
    f.tmux.probeTarget = async () => ({ state: "absent" });
    const result = await shutdown(f.registry);
    expect(result.receipt.outcome).toBe("failed");
    expect(result.markClean).toBe(false);
  });

  it.each(["false", "throw"] as const)("creates no output file for a terminal whose session check was running when shutdown began (%s pipe start)", async (failure) => {
    const f = fixture("false");
    const checking = deferred();
    const asked = deferred();
    f.tmux.hasSession = async () => { asked.resolve(); await checking.promise; return true; };
    let starts = 0;
    f.tmux.startPipePane = async () => {
      starts++;
      if (failure === "throw") throw new Error("pipe-start fixture failure");
      return { ok: false, code: "write_failed", message: "pipe-start fixture failure" };
    };
    const session = `late-file-${failure}-${process.pid}-${Date.now()}`;
    const leftovers = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(`openrig-term-${session}-`));
    const attaching = f.registry.attach(session, f.sub).catch(() => null);
    await asked.promise; // the open is waiting on the session check
    const stopping = shutdown(f.registry);
    checking.resolve();
    await attaching;
    const result = await stopping;
    expect(starts).toBe(0);
    expect(leftovers()).toEqual([]);
    expect(result.receipt.outcome).toBe("clean");
    expect(result.markClean).toBe(true);
  });

  it("reports a pinned window whose record can't be read at release, unless the window itself is proved absent", async () => {
    for (const probe of [undefined, "present", "transport_unavailable", "absent"] as const) {
      const f = fixture("false");
      f.tmux.stopPipePane = async () => { f.state.active = false; return { ok: true }; };
      let record = "";
      let unreadable = false;
      f.tmux.readWindow = async () => (unreadable ? null : { id: "@743", userOption: record });
      f.tmux.getWindowLocalOption = async () => "latest";
      f.tmux.setWindowOption = async (_name, option, value) => { if (option.startsWith("@")) record = value; return { ok: true }; };
      f.tmux.restoreWindowOption = async () => ({ ok: true });
      const probed: string[] = [];
      if (probe) f.tmux.probeTarget = async (target) => { probed.push(target);
        return probe === "transport_unavailable" ? { state: probe, cause: "socket gone" } : { state: probe }; };
      const registry = new TerminalBrokerRegistry(f.tmux, { fixedGeometry: true });
      cleanup.push(async () => { await registry.dispose().catch(() => {}); });
      await registry.attach("unread-pin-fixture", f.sub);
      expect(record).not.toBe("");
      unreadable = true; // the release's read of the pin record fails
      f.tmux.hasSession = async () => false; // its session's absence alone proves nothing about the window
      const result = await shutdown(registry);
      if (probe) expect(probed).toEqual(["@743"]);
      if (probe === "absent") {
        expect(result.receipt.outcome).toBe("clean");
        expect(result.markClean).toBe(true);
      } else {
        expect(result.receipt.outcome).toBe("failed");
        expect(result.receipt.failures[0].error).toContain("window @743 cleanup failed");
        expect(result.receipt.failures[0].error).toContain("whether its sizing was given back is unknown");
        expect(result.markClean).toBe(false);
      }
    }
  });

  it("accepts a failed stop when the pane itself is gone, as after a seat's session ended", async () => {
    const f = fixture("false");
    f.tmux.listPanes = async () => [{ id: "%9", active: true }];
    await f.registry.attach("gone-fixture", f.sub);
    f.tmux.hasSession = async () => false;
    f.tmux.probeTarget = async (target) => ({ state: target === "%9" ? "absent" : "present" });
    f.state.active = false; // a pane that no longer exists cannot retain its pipe
    const result = await shutdown(f.registry);
    expect(result.receipt.outcome).toBe("clean");
    expect(result.markClean).toBe(true);
  });
});
