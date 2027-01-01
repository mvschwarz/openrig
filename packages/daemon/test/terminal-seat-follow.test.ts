// Real private tmux servers and terminal seats; no provider apps or model calls.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { composeView } from "../src/domain/terminal/view-composer.js";
import { tileAttachArgv } from "../src/domain/terminal/tile-attach.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { terminatePaneInPlace } from "../src/domain/pane-cutover.js";
const exec = promisify(execFile);
const until = async (predicate: () => Promise<boolean>, message = "Timed out waiting for the tile's observed state") => {
  for (let i = 0; i < 100; i++) {
    if (await predicate()) return;
    await new Promise(r => setTimeout(r, 40));
  }
  throw new Error(message);
};
const stopSeatsServer = async (seats: (args: string[]) => Promise<string>) => {
  const pid = Number(await seats(["display-message", "-p", "#{pid}"]));
  await seats(["kill-server"]);
  await until(async () => {
    try { process.kill(pid, 0); return false; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
      throw error;
    }
  }, "Timed out waiting for the old tmux server to exit");
};
const diag = async (label: string, read: () => Promise<string>) => {
  try { console.log(label, await read()); }
  catch (diagnosticError) { console.log(label, "unavailable:", diagnosticError); }
};
// macOS refuses a new pty (ENXIO) at its pty limit or when its allocator is raced; the kernel logs which.
const kernelPtyRefusals = async () => (await exec("/usr/bin/log", ["show", "--last", "10m", "--style", "compact",
  "--predicate", 'processID == 0 AND eventMessage CONTAINS "ptmx_get_ioctl"'], { timeout: 60_000 })).stdout.trim();
// A failure-time read that can take tens of seconds (that kernel log) runs after the test, with its own budget, so it
// can't hold the test past its deadline: the test's own failure is always the one reported.
const afterFailure: Array<() => Promise<void>> = [];
afterEach(async () => { for (const read of afterFailure.splice(0)) await read(); }, 75_000);
async function fixture(run: (f: {
  socket: string; seats: (args: string[]) => Promise<string>;
  viewer: (args: string[]) => Promise<string>; adapter: TmuxAdapter;
}) => Promise<void>, options: { kernelLog?: () => Promise<string> } = {}) {
  const root = mkdtempSync(join(tmpdir(), "tile-follow-")), socket = join(root, "seats");
  const env = { ...process.env, TERM: "xterm-256color" };
  delete env.TMUX; delete env.TMUX_TMPDIR;
  const tmux = async (sock: string, args: string[]) => (await exec("tmux", ["-S", sock, ...args], { env })).stdout.trim();
  const seats = (args: string[]) => tmux(socket, args), viewer = (args: string[]) => tmux(join(root, "viewer"), args);
  // A shell string would reach the default tmux server, so the only one run is the pane stop's own `kill` (signalPid).
  const adapter = new TmuxAdapter(async command => {
    const kill = /^kill -(TERM|HUP|KILL) (\d+)$/.exec(command);
    if (!kill) throw new Error("argv only");
    process.kill(Number(kill[2]), `SIG${kill[1]}` as NodeJS.Signals);
    return "";
  }, undefined, args => seats(args.slice(1)));
  try {
    await seats(["-f", "/dev/null", "new-session", "-d", "-s", "anchor", "sleep 60"]);
    // Even a user's permissive global option must not switch a tile to another seat (#187).
    await seats(["set-option", "-g", "detach-on-destroy", "off"]);
    await viewer(["-f", "/dev/null", "new-session", "-d", "-s", "anchor", "sleep 60"]);
    await viewer(["set-option", "-g", "-w", "remain-on-exit", "on"]);
    try { await run({ socket, seats, viewer, adapter }); }
    catch (error) {
      await diag("TILE_DIAG seats", () => seats(["list-sessions", "-F", "#{pid} #{session_id} #{session_name} #{session_attached}"]));
      if (process.platform === "darwin") {
        await diag("TILE_DIAG ptys in use", async () => String(readdirSync("/dev").filter(name => /^ttys\d{3}$/.test(name)).length));
        await diag("TILE_DIAG pty limit", async () => (await exec("sysctl", ["-n", "kern.tty.ptmx_max"])).stdout.trim());
      }
      const kernelLog = options.kernelLog ?? (process.platform === "darwin" ? kernelPtyRefusals : undefined);
      if (kernelLog) afterFailure.push(() => diag("TILE_DIAG kernel pty refusals", kernelLog));
      let panes = "";
      await diag("TILE_DIAG panes", async () => { panes = await viewer(["list-panes", "-t", "=view:", "-F", "#{pane_id}"]); return panes; });
      for (const pane of panes.split("\n").filter(Boolean)) await diag(`TILE_DIAG pane ${pane}`, () => viewer(["capture-pane", "-p", "-S", "-100", "-t", pane]));
      throw error;
    }
  } finally {
    await viewer(["kill-server"]).catch(() => {});
    await seats(["kill-server"]).catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
}
const terminal = (command: string) => `env -u TMUX sh -c ${shellQuote(command)}`;
it.skipIf(process.platform === "win32")("keeps all four terminal tiles on their seats after a fresh session replaces one", async () => {
  await fixture(async ({ socket, seats, viewer, adapter }) => {
    const names = Array.from({ length: 4 }, (_, i) => `dev${i}@demo`);
    // The seat's process is the pane's own (exec), as an agent's is, so ending it leaves nothing holding the pane's pty.
    const create = (i: number, text = `SEAT${i}`) => seats(["new-session", "-d", "-s", names[i]!, "-e", `OPENRIG_NODE_ID=node${i}`, `printf '%s\\n' ${text}; exec sleep 60`]);
    for (let i = 0; i < 4; i++) await create(i);
    const view = composeView("demo", names.map((seat, i) => ({ seat, label: seat, tmuxSession: seat, host: null, readOnly: i === 3, alive: true })), {
      resolveHost: () => null, localTmuxServer: ["-S", socket],
    });
    const panes: string[] = [];
    for (const [i, tile] of view.opened.entries()) {
      panes.push(await viewer(i === 0 ? ["new-session", "-d", "-P", "-F", "#{pane_id}", "-s", "view", terminal(tile.paneCommand)] : ["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", "=view:", terminal(tile.paneCommand)]));
      await viewer(["select-layout", "-t", "=view:", "tiled"]);
    }
    const shows = async (i: number, text: string) => (await viewer(["capture-pane", "-p", "-t", panes[i]!])).includes(text);
    // Writable tiles are sizing clients; the read-only tile remains an observer.
    for (let i = 0; i < 4; i++) await until(() => shows(i, `SEAT${i}`));
    expect((await seats(["list-clients", "-F", "#{session_name}"])).split("\n").sort()).toEqual(names.slice(0, 3));
    expect((await adapter.killSession(names[1]!)).ok).toBe(true);
    await create(1, "REPLACED_SEAT1");
    await until(() => shows(1, "REPLACED_SEAT1"));
    expect((await viewer(["list-panes", "-t", "=view:", "-F", "#{pane_dead}"])).split("\n")).toEqual(["0", "0", "0", "0"]);
    for (const i of [0, 2, 3]) expect(await shows(i, `SEAT${i}`)).toBe(true);
    // Current handover/restart respawn in place, as the seat restart does it: hold the pane, end its process, then respawn
    // the dead pane without -k. The same tile keeps viewing it. (A -k respawn of a live pane closes its pty while the old
    // process still holds it and opens a new one at once, which macOS can refuse: "fork failed: Device not configured".)
    const pane0 = await seats(["display-message", "-p", "-t", `=${names[0]}:`, "#{pane_id}"]);
    const stopped = await terminatePaneInPlace(adapter, pane0, { pollMs: 40, timeoutMs: 4000, sleep: ms => new Promise(r => setTimeout(r, ms)) }, "Seat");
    expect(stopped, JSON.stringify(stopped)).toMatchObject({ ok: true });
    const respawned = await adapter.respawnPane(pane0, "printf 'RESPAWNED_SEAT0\\n'; sleep 60");
    expect(respawned, JSON.stringify(respawned)).toMatchObject({ ok: true });
    await until(() => shows(0, "RESPAWNED_SEAT0"));
    // A fresh launch of the last session restarts the server and can reuse $0.
    for (const i of [0, 2, 3]) expect((await adapter.killSession(names[i]!)).ok).toBe(true);
    await seats(["kill-session", "-t", "=anchor"]);
    expect((await adapter.killSession(names[1]!)).ok).toBe(true);
    await create(1, "NEW_SERVER_SEAT1");
    await until(() => shows(1, "NEW_SERVER_SEAT1"));
    expect(await viewer(["display-message", "-p", "-t", panes[1]!, "#{pane_dead}"])).toBe("0");
  });
});

// A slow failure-time read (a stand-in for macOS's kernel log) doesn't hold back the test's own failure: the assertion
// is reported without waiting for the read, which runs after the test. The test keeps the configured timeout.
it.skipIf(process.platform === "win32")("reports a failing assertion at once and leaves a slow failure-time read for after the test", async () => {
  let read = false;
  const slow = () => new Promise<string>(resolve => setTimeout(() => { read = true; resolve("stand-in kernel lines"); }, 6_000));
  await expect(fixture(async () => { expect("observed").toBe("expected"); }, { kernelLog: slow }))
    .rejects.toThrow("expected 'observed' to be 'expected'");
  expect(read).toBe(false);
  expect(afterFailure).toHaveLength(1);
});

it.skipIf(process.platform === "win32").each(["identity", "removed", "unmanaged", "removed-marker"])("ends the tile on %s without viewing a sibling", async mode => {
  await fixture(async ({ socket, seats, viewer, adapter }) => {
    await seats(["new-session", "-d", "-s", "seat", ...(mode === "unmanaged" ? [] : ["-e", "OPENRIG_NODE_ID=original"]), "printf 'ORIGINAL\\n'; sleep 60"]);
    if (mode === "removed-marker") await seats(["set-environment", "-r", "-t", "=seat", "OPENRIG_NODE_ID"]);
    const command = tileAttachArgv("tmux", ["-S", socket], "seat", false, 2).map(shellQuote).join(" ");
    await viewer(["new-session", "-d", "-s", "view", terminal(command)]);
    await until(async () => (await viewer(["capture-pane", "-p", "-t", "=view:"])).includes("ORIGINAL"));
    expect((await adapter.killSession("seat")).ok).toBe(true);
    const name = mode === "removed" ? "seat-prefix" : "seat";
    await seats(["new-session", "-d", "-s", name, "-e", "OPENRIG_NODE_ID=other-seat", "printf 'SIBLING\\n'; sleep 60",
      ...(mode === "removed-marker" ? [";", "set-environment", "-r", "-t", "=seat", "OPENRIG_NODE_ID"] : [])]);
    await until(async () => (await viewer(["display-message", "-p", "-t", "=view:", "#{pane_dead}"])) === "1");
    expect(await seats(["list-clients", "-F", "#{session_name}"])).toBe("");
    expect(await viewer(["capture-pane", "-p", "-t", "=view:"])).not.toContain("SIBLING");
  });
});

// A restarted server numbers its sessions afresh, so the seat's old session id can belong to another seat.
it.skipIf(process.platform === "win32").each([["seat-other", true], ["seat", true], ["seat-other", false]])("never shows or types into another seat that holds the old session id on a restarted server, named %s (managed: %s)", async (name, managed) => {
  await fixture(async ({ socket, seats, viewer }) => {
    await seats(["new-session", "-d", "-s", "seat", ...(managed ? ["-e", "OPENRIG_NODE_ID=original"] : []), "printf 'ORIGINAL\\n'; exec cat"]);
    const command = tileAttachArgv("tmux", ["-S", socket], "seat", false, 2).map(shellQuote).join(" ");
    await viewer(["new-session", "-d", "-s", "view", terminal(command)]);
    await until(async () => (await viewer(["capture-pane", "-p", "-t", "=view:"])).includes("ORIGINAL"));
    const id = await seats(["display-message", "-p", "-t", "=seat:", "#{session_id}"]);
    await stopSeatsServer(seats);
    await seats(["-f", "/dev/null", "new-session", "-d", "-s", "anchor", "sleep 60", ";",
      "new-session", "-d", "-s", name, "-e", "OPENRIG_NODE_ID=DIFFERENT", "printf 'OTHER-SEAT\\n'; exec cat"]);
    expect(await seats(["display-message", "-p", "-t", id, "#{session_name}"])).toBe(name);
    await viewer(["send-keys", "-t", "=view:", "-l", "KEY-FOR-ORIGINAL"]);
    await until(async () => (await viewer(["display-message", "-p", "-t", "=view:", "#{pane_dead}"])) === "1");
    expect(await viewer(["capture-pane", "-p", "-t", "=view:"])).not.toContain("OTHER-SEAT");
    expect(await seats(["capture-pane", "-p", "-t", `=${name}:`])).not.toContain("KEY-FOR-ORIGINAL");
    expect(await seats(["list-clients", "-F", "#{session_name}"])).toBe("");
  });
});

// With no key typed, only the view's own reads can tell the seat changed.
it.skipIf(process.platform === "win32").each([false, true])("a read-only tile stops showing a restarted server's session that another seat now holds (managed: %s)", async managed => {
  await fixture(async ({ socket, seats, viewer }) => {
    await seats(["new-session", "-d", "-s", "seat", ...(managed ? ["-e", "OPENRIG_NODE_ID=original"] : []), "printf 'ORIGINAL\\n'; exec cat"]);
    const wrapper = `${socket}-probe`, missing = `${socket}-missing`;
    writeFileSync(wrapper, `#!/bin/sh
if [ "$3" = -u ] && [ "$4" = display-message ] && ! tmux -S ${shellQuote(socket)} has-session -t =seat 2>/dev/null; then
  echo missing >> ${shellQuote(missing)}
fi
exec tmux "$@"
`, { mode: 0o700 });
    const command = tileAttachArgv(wrapper, ["-S", socket], "seat", true, 2).map(shellQuote).join(" ");
    await viewer(["new-session", "-d", "-s", "view", terminal(command)]);
    await until(async () => (await viewer(["capture-pane", "-p", "-t", "=view:"])).includes("ORIGINAL"));
    const id = await seats(["display-message", "-p", "-t", "=seat:", "#{session_id}"]);
    await stopSeatsServer(seats);
    await seats(["-f", "/dev/null", "new-session", "-d", "-s", "anchor", "sleep 60", ";",
      "new-session", "-d", "-s", "seat-other", "-e", "OPENRIG_NODE_ID=DIFFERENT", "printf 'OTHER-SEAT\\n'; exec cat"]);
    expect(await seats(["display-message", "-p", "-t", id, "#{session_name}"])).toBe("seat-other");
    if (managed) {
      await expect.poll(() => existsSync(missing) ? readFileSync(missing, "utf8").trim().split("\n").length : 0, { timeout: 8000 }).toBeGreaterThanOrEqual(3);
      expect(await viewer(["display-message", "-p", "-t", "=view:", "#{pane_dead}"])).toBe("0");
      process.kill(Number(await viewer(["display-message", "-p", "-t", "=view:", "#{pane_pid}"])), "SIGTERM");
    }
    await until(async () => (await viewer(["display-message", "-p", "-t", "=view:", "#{pane_dead}"])) === "1");
    expect(await viewer(["capture-pane", "-p", "-t", "=view:"])).not.toContain("OTHER-SEAT");
  });
});

it.skipIf(process.platform === "win32")("stops showing a session whose seat identity changed in place", async () => {
  await fixture(async ({ socket, seats, viewer }) => {
    await seats(["new-session", "-d", "-s", "seat", "-e", "OPENRIG_NODE_ID=original", "printf 'ORIGINAL\\n'; exec cat"]);
    const command = tileAttachArgv("tmux", ["-S", socket], "seat", true, 2).map(shellQuote).join(" ");
    await viewer(["new-session", "-d", "-s", "view", terminal(command)]);
    await until(async () => (await viewer(["capture-pane", "-p", "-t", "=view:"])).includes("ORIGINAL"));
    await seats(["set-environment", "-t", "=seat", "OPENRIG_NODE_ID", "DIFFERENT", ";", "send-keys", "-t", "=seat:", "-l", "OTHER-SEAT"]);
    await until(async () => (await viewer(["display-message", "-p", "-t", "=view:", "#{pane_dead}"])) === "1");
    expect(await viewer(["capture-pane", "-p", "-t", "=view:"])).not.toContain("OTHER-SEAT");
  });
});

it.skipIf(process.platform === "win32")("an ordinary detach ends the sizing tile while preserving its seat", async () => {
  await fixture(async ({ socket, seats, viewer }) => {
    await seats(["new-session", "-d", "-s", "seat", "-e", "OPENRIG_NODE_ID=original", "printf 'ORIGINAL\\n'; exec cat"]);
    const command = tileAttachArgv("tmux", ["-S", socket], "seat", false, 2).map(shellQuote).join(" ");
    await viewer(["new-session", "-d", "-s", "view", terminal(command)]);
    await until(async () => (await viewer(["capture-pane", "-p", "-t", "=view:"])).includes("ORIGINAL"));
    await viewer(["send-keys", "-t", "=view:", "-l", "typed"]);
    await until(async () => (await seats(["list-clients", "-t", "=seat", "-F", "#{session_name}"])) === "seat");
    await until(async () => (await seats(["capture-pane", "-p", "-t", "=seat:"])).includes("typed"));
    await seats(["detach-client", "-s", "=seat"]);
    await until(async () => (await seats(["list-clients", "-F", "#{session_name}"])) === "");
    await until(async () => (await viewer(["display-message", "-p", "-t", "=view:", "#{pane_dead}"])) === "1");
    expect(await seats(["has-session", "-t", "=seat"])).toBe("");
    expect(await viewer(["capture-pane", "-p", "-t", "=view:"])).toContain("reopen the view");
  });
});

it.skipIf(process.platform === "win32")("waits through missing-target observations without reading a sibling's identity", async () => {
  await fixture(async ({ socket, seats, viewer, adapter }) => {
    await seats(["set-environment", "-t", "=anchor", "OPENRIG_NODE_ID", "sibling"]);
    const create = (text: string) => seats(["new-session", "-d", "-s", "seat", "-e", "OPENRIG_NODE_ID=original", `printf '${text}\\n'; sleep 60`]);
    await create("ORIGINAL");
    const wrapper = `${socket}-probe`, missing = `${socket}-missing`;
    // Observe actual tmux absence; don't create the replacement until two retry probes saw it.
    writeFileSync(wrapper, `#!/bin/sh
if [ "$3" = -u ] && [ "$4" = display-message ] && ! tmux -S ${shellQuote(socket)} has-session -t =seat 2>/dev/null; then
  printf '%s\\n' missing >> ${shellQuote(missing)}
fi
exec tmux "$@"
`, { mode: 0o700 });
    const command = tileAttachArgv(wrapper, ["-S", socket], "seat", false).map(shellQuote).join(" ");
    await viewer(["new-session", "-d", "-s", "view", terminal(command)]);
    await until(async () => (await viewer(["capture-pane", "-p", "-t", "=view:"])).includes("ORIGINAL"));
    expect((await adapter.killSession("seat")).ok).toBe(true);
    await until(async () => existsSync(missing) && readFileSync(missing, "utf8").trim().split("\n").length >= 2);
    await create("REPLACEMENT");
    await until(async () => (await viewer(["capture-pane", "-p", "-t", "=view:"])).includes("REPLACEMENT"));
    expect(await viewer(["display-message", "-p", "-t", "=view:", "#{pane_dead}"])).toBe("0");
  });
});
it.skipIf(process.platform === "win32")("does not attach a sibling when the requested session disappeared before opening", async () => {
  await fixture(async ({ socket, seats, viewer }) => {
    await seats(["set-environment", "-t", "=anchor", "OPENRIG_NODE_ID", "sibling"]);
    const command = tileAttachArgv("tmux", ["-S", socket], "missing", false).map(shellQuote).join(" ");
    await viewer(["new-session", "-d", "-s", "view", terminal(command)]);
    await until(async () => (await viewer(["display-message", "-p", "-t", "=view:", "#{pane_dead}"])) === "1");
    expect(await seats(["list-clients", "-F", "#{session_name}"])).toBe("");
  });
});
