// A Herdr view's writable tile is a tmux client of its seat, so watching a seat in Herdr resized the agent's real pane to
// the tile, where it stayed. These cells run the real pinned tile script on isolated tmux servers: a 160x50 seat, and a
// 100x30 "tile" (a pane on a second server running the tile's argv, as a Herdr tile does), with focus in and out sent as
// the terminal would send them.
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { tmuxFixtureName } from "../../../test/tmux-fixture-sweep.js";
import { pinnedTileAttachArgv, SEAT_PIN_HEIGHT_OPTION, SEAT_PIN_WIDTH_OPTION, tileAttachArgv } from "../src/domain/terminal/tile-attach.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
import { WINDOW_SIZE_PRIOR_OPTION } from "../src/terminal/window-pin.js";
import { composeView, type ViewMemberInput } from "../src/domain/terminal/view-composer.js";
import { TerminalService, type TerminalServiceDeps } from "../src/domain/terminal/terminal-service.js";
import { HerdrAdapter } from "../src/domain/terminal/herdr-adapter.js";
import type { ComposedView, OpenViewResult, TerminalProvider } from "../src/domain/terminal/terminal-provider.js";

const servers: string[] = [];
const probeDirs: string[] = [];
// Fixture sockets carry the sweep's explicit openrig-fx-<pid>- prefix: an all-digit hex run in
// the suffix can never be read as a foreign worker's pid, and a leaked server is reaped.
const server = (name: string) => { const socket = tmuxFixtureName(`${name.slice(0, 3)}-${randomBytes(3).toString("hex")}`); servers.push(socket); return socket; };
const tmux = (socket: string, args: string[]) =>
  execFileSync("tmux", ["-L", socket, "-f", "/dev/null", ...args], { encoding: "utf8", stdio: "pipe", env: { ...process.env, TMUX: "" } });
afterEach(() => { for (const socket of servers.splice(0)) { try { tmux(socket, ["kill-server"]); } catch { /* already gone */ } } for (const dir of probeDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function eventually(read: () => string, want: string): Promise<string> {
  let seen = read();
  for (let i = 0; i < 100 && seen !== want; i++) { await pause(50); try { seen = read(); } catch { seen = ""; } }
  return seen;
}

/** A seat session at 160x50 (or the size given; none, as OpenRig creates seats) with a managed identity, on a server an
 * anchor session keeps alive through a replacement. */
function seatOn(name: string, session = "seat@rig", size = ["-x", "160", "-y", "50"]) {
  const socket = server(name);
  tmux(socket, ["new-session", "-d", "-s", "anchor", "sleep 120"]);
  const create = () => tmux(socket, ["new-session", "-d", "-s", session, ...size, "-e", "OPENRIG_NODE_ID=node1", "sleep 120"]);
  create();
  const read = (format: string) => tmux(socket, ["display-message", "-p", "-t", `=${session}:`, format]).trim();
  const option = (name: string) => tmux(socket, ["show-options", "-wqv", "-t", `=${session}:`, name]).trim();
  const hooks = () => tmux(socket, ["show-hooks", "-t", session]).split("\n").filter(line => line.includes("resize-window")).map(line => line.split(" ")[0]);
  const clients = () => tmux(socket, ["list-clients", "-F", "#{session_name}"]).trim();
  const clientPid = () => Number(tmux(socket, ["list-clients", "-F", "#{client_pid}"]).trim());
  const inMode = () => read("#{pane_in_mode}");
  return { socket, session, create, size: () => read("#{window_width}x#{window_height}"), sessionId: () => read("#{session_id}"), option, hooks, clients, clientPid, inMode };
}

/** The tile: the real pinned argv in a 100x30 pane (or the size given) on its own server. Focus in is ESC [ I, focus out ESC [ O. */
function tileOn(seat: ReturnType<typeof seatOn>, localeLess = false, readOnly = false, [x, y] = ["100", "30"], retrySeconds = 30, executable = "tmux") {
  const socket = server("tile");
  const argv = readOnly ? tileAttachArgv(executable, ["-L", seat.socket], seat.session, true, retrySeconds)
    : pinnedTileAttachArgv(executable, ["-L", seat.socket], seat.session, retrySeconds);
  const locale = localeLess ? "-u LANG -u LC_ALL -u LC_CTYPE " : "";
  tmux(socket, ["new-session", "-d", "-s", "tile", "-x", x, "-y", y, `env -u TMUX ${locale}${argv.map(shellQuote).join(" ")}`]);
  const focus = (key: "49" | "4f") => tmux(socket, ["send-keys", "-t", "tile", "-H", "1b", "5b", key]);
  const panePid = () => Number(tmux(socket, ["display-message", "-p", "-t", "tile", "#{pane_pid}"]).trim());
  return { socket, focusIn: () => focus("49"), focusOut: () => focus("4f"), close: () => tmux(socket, ["kill-server"]), panePid };
}

function missingProbes(seat: ReturnType<typeof seatOn>) {
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "tile-missing-probes-"));
  probeDirs.push(dir);
  const executable = nodePath.join(dir, "tmux"), log = nodePath.join(dir, "missing");
  fs.writeFileSync(executable, `#!/bin/sh
if [ "$3" = -u ] && [ "$4" = display-message ] && ! tmux -L ${shellQuote(seat.socket)} has-session -t ${shellQuote(`=${seat.session}`)} 2>/dev/null; then
  echo missing >> ${shellQuote(log)}
fi
exec tmux "$@"
`, { mode: 0o700 });
  return { executable, count: () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").length : 0 };
}

describe("a Herdr view's writable tile pins its seat before each attach", () => {
  it.each([false, true])("#3873 a restored tile waits for a late seat (read-only %s)", async readOnly => {
    const seat = seatOn("late-boot");
    tmux(seat.socket, ["kill-session", "-t", `=${seat.session}`]);
    const probes = missingProbes(seat);
    const tile = tileOn(seat, false, readOnly, ["100", "30"], 1, probes.executable);
    await expect.poll(probes.count, { timeout: 6000 }).toBeGreaterThanOrEqual(3);
    seat.create();
    tmux(seat.socket, ["send-keys", "-t", `=${seat.session}:`, "-l", "RESTORED-LATE-SEAT"]);
    expect(await eventually(() => tmux(tile.socket, ["capture-pane", "-p", "-t", "tile"]).includes("RESTORED-LATE-SEAT") ? "visible" : "", "visible")).toBe("visible");
    expect(seat.clients()).toBe(readOnly ? "" : seat.session);
  }, 10000);

  it.each([false, true])("#3873 the same tile follows its seat after a slow replacement (read-only %s)", async readOnly => {
    const seat = seatOn("late-replace");
    const probes = missingProbes(seat);
    const tile = tileOn(seat, false, readOnly, ["100", "30"], 1, probes.executable);
    tmux(seat.socket, ["send-keys", "-t", `=${seat.session}:`, "-l", "ORIGINAL-SEAT"]);
    const visible = (text: string) => tmux(tile.socket, ["capture-pane", "-p", "-t", "tile"]).includes(text) ? "visible" : "";
    expect(await eventually(() => visible("ORIGINAL-SEAT"), "visible")).toBe("visible");
    expect(seat.clients()).toBe(readOnly ? "" : seat.session);
    tmux(seat.socket, ["kill-session", "-t", `=${seat.session}`]);
    await expect.poll(probes.count, { timeout: 6000 }).toBeGreaterThanOrEqual(3);
    seat.create();
    tmux(seat.socket, ["send-keys", "-t", `=${seat.session}:`, "-l", "REPLACEMENT-SEAT"]);
    expect(await eventually(() => visible("REPLACEMENT-SEAT"), "visible")).toBe("visible");
    expect(seat.clients()).toBe(readOnly ? "" : seat.session);
  }, 10000);

  it("#3873 waiting for a replacement never attaches to a different managed seat", async () => {
    const seat = seatOn("changed-node");
    const tile = tileOn(seat, false, false, ["100", "30"], 1);
    expect(await eventually(seat.clients, seat.session)).toBe(seat.session);
    tmux(seat.socket, ["kill-session", "-t", `=${seat.session}`]);
    tmux(seat.socket, ["new-session", "-d", "-s", seat.session, "-e", "OPENRIG_NODE_ID=other-node", "sleep 120"]);
    const tileState = () => { try { tmux(tile.socket, ["has-session", "-t", "=tile"]); return "alive"; } catch { return "closed"; } };
    expect(await eventually(tileState, "closed")).toBe("closed");
    expect(seat.clients()).toBe("");
  }, 10000);

  it("#4220 a locale-less writable client preserves the seat's Unicode output", async () => {
    const seat = seatOn("unicode", "seat雪@rig");
    const text = "UNICODE: ╭─ José → • ✻ 雪 ─╮ END";
    tmux(seat.socket, ["send-keys", "-t", seat.session, "-l", text]);
    tmux(seat.socket, ["send-keys", "-t", seat.session, "Enter"]);
    const tile = tileOn(seat, true);
    expect(await eventually(() => tmux(seat.socket, ["list-clients", "-F", "#{client_utf8}"]).trim(), "1")).toBe("1");
    expect(await eventually(() => tmux(tile.socket, ["capture-pane", "-p", "-t", "tile"]).includes(text) ? "Unicode" : "", "Unicode")).toBe("Unicode");
    expect(seat.size()).toBe("160x50");
  });

  it("#4220 a locale-less observer preserves Unicode without attaching or resizing the seat", async () => {
    const seat = seatOn("unicode-observer", "seat雪@rig");
    const text = "OBSERVER: ╭─ José → • ✻ 雪 ─╮ END";
    tmux(seat.socket, ["send-keys", "-t", seat.session, "-l", text]);
    tmux(seat.socket, ["send-keys", "-t", seat.session, "Enter"]);
    const tile = tileOn(seat, true, true);
    expect(await eventually(() => tmux(tile.socket, ["capture-pane", "-p", "-t", "tile"]).includes(text) ? "Unicode" : "", "Unicode")).toBe("Unicode");
    expect(seat.clients()).toBe("");
    expect(seat.size()).toBe("160x50");
  });

  it("keeps the seat at its size while the tile watches, fits it only while the tile has focus, and gives the size back", async () => {
    const seat = seatOn("watch");
    const tile = tileOn(seat);
    expect(await eventually(seat.clients, seat.session)).toBe(seat.session);
    expect(seat.size()).toBe("160x50"); // watched: unchanged
    expect([seat.option("window-size"), seat.option(SEAT_PIN_WIDTH_OPTION), seat.option(SEAT_PIN_HEIGHT_OPTION)]).toEqual(["manual", "160", "50"]);
    expect(seat.hooks()).toEqual(["client-detached[93]", "client-focus-in[93]", "client-focus-out[93]", "client-resized[93]"]);

    tile.focusIn();
    expect(await eventually(seat.size, "100x30")).toBe("100x30"); // typing: it fits the focused tile
    tile.focusOut();
    expect(await eventually(seat.size, "160x50")).toBe("160x50"); // focus elsewhere: its own size again
    tile.focusIn();
    expect(await eventually(seat.size, "100x30")).toBe("100x30");
    tile.close();
    expect(await eventually(seat.size, "160x50")).toBe("160x50"); // the tile closed: its own size again
  });

  it("follows only the focused tile through zoom and unzoom without another focus event", async () => {
    const seat = seatOn("zoom");
    const tile = tileOn(seat);
    const resize = (socket: string, width: string, height: string) =>
      tmux(socket, ["resize-window", "-t", "tile:", "-x", width, "-y", height]);
    const observed = "@test-tile-resized";
    tmux(seat.socket, ["set-hook", "-t", seat.session, "client-resized[94]", "set-option -w " + observed + " 1"]);
    const expectIgnoredResize = async (socket: string, width: string, height: string, seatSize: string) => {
      tmux(seat.socket, ["set-option", "-wu", "-t", seat.session, observed]);
      resize(socket, width, height);
      expect(await eventually(() => seat.option(observed), "1")).toBe("1");
      expect(seat.size()).toBe(seatSize);
    };
    expect(await eventually(seat.clients, seat.session)).toBe(seat.session);
    tile.focusIn();
    expect(await eventually(seat.size, "100x30")).toBe("100x30");
    resize(tile.socket, "180", "60");
    expect(await eventually(seat.size, "180x60")).toBe("180x60");
    const watching = tileOn(seat, false, false, ["75", "25"]);
    const both = [seat.session, seat.session].join("\n");
    expect(await eventually(seat.clients, both)).toBe(both);
    await expectIgnoredResize(watching.socket, "90", "27", "180x60");
    resize(tile.socket, "100", "30");
    expect(await eventually(seat.size, "100x30")).toBe("100x30");
    resize(tile.socket, "180", "60");
    tile.focusOut();
    expect(await eventually(seat.size, "160x50")).toBe("160x50");
    await expectIgnoredResize(tile.socket, "110", "35", "160x50");
    tile.focusIn();
    expect(await eventually(seat.size, "110x35")).toBe("110x35");
    resize(tile.socket, "100", "30");
    tile.close();
    expect(await eventually(seat.size, "160x50")).toBe("160x50");
    await expectIgnoredResize(watching.socket, "95", "28", "160x50");
  });

  // A terminal closing a tile hangs up its pane. A tmux client that exits on a hangup leaves its session before tmux runs
  // client-detached, so that hook runs in another session's context and the seat's own hook isn't read: without the
  // tile's own give-back, the seat stayed at the tile's size. Each way of hanging up is driven exactly, not left to a race.
  it.each([
    ["its tmux client", (seat: ReturnType<typeof seatOn>) => process.kill(seat.clientPid(), "SIGHUP")],
    ["its whole pane", (_seat: ReturnType<typeof seatOn>, tile: ReturnType<typeof tileOn>) => process.kill(-tile.panePid(), "SIGHUP")],
  ] as const)("gives the seat its own size back when %s gets a hangup while the tile has focus", async (_label, hangUp) => {
    const seat = seatOn("hangup");
    const tile = tileOn(seat);
    expect(await eventually(seat.clients, seat.session)).toBe(seat.session);
    tile.focusIn();
    expect(await eventually(seat.size, "100x30")).toBe("100x30");
    hangUp(seat, tile);
    expect(await eventually(seat.size, "160x50")).toBe("160x50");
    expect([seat.option("window-size"), seat.option(SEAT_PIN_WIDTH_OPTION), seat.option(SEAT_PIN_HEIGHT_OPTION)]).toEqual(["manual", "160", "50"]);
  });

  it("pins a replacement session with the same seat identity before the tile attaches to it", async () => {
    const seat = seatOn("replace");
    tileOn(seat);
    expect(await eventually(seat.clients, seat.session)).toBe(seat.session);
    const first = seat.sessionId();
    tmux(seat.socket, ["kill-session", "-t", first]);
    seat.create(); // a handover, fresh launch or restart: same name, same managed identity, no new open
    const second = seat.sessionId();
    expect(second).not.toBe(first);
    expect(await eventually(seat.clients, seat.session)).toBe(seat.session); // the tile followed it
    expect(seat.size()).toBe("160x50");
    expect([seat.option("window-size"), seat.option(SEAT_PIN_WIDTH_OPTION), seat.option(SEAT_PIN_HEIGHT_OPTION)]).toEqual(["manual", "160", "50"]);
    expect(seat.hooks()).toEqual(["client-detached[93]", "client-focus-in[93]", "client-focus-out[93]", "client-resized[93]"]);
  });

  it("stays unpinned once window-size is unset: focus, blur and detach leave the seat to its clients", async () => {
    const seat = seatOn("unpin");
    const tile = tileOn(seat);
    expect(await eventually(seat.clients, seat.session)).toBe(seat.session);
    expect(seat.option("window-size")).toBe("manual");
    tmux(seat.socket, ["set-option", "-w", "-u", "-t", `=${seat.session}:`, "window-size"]); // the documented unpin
    // The tile is its latest client now: 100x29 under the tile's status line. A focus fit would make it 100x30 and manual
    // again, and a blur or detach would give back 160x50.
    expect(await eventually(seat.size, "100x29")).toBe("100x29");
    for (const step of [tile.focusIn, tile.focusOut, tile.focusIn, tile.close]) {
      step();
      await pause(600); // the hooks run in the background; give a resize the time a fit takes above
      expect(seat.option("window-size")).toBe("");
      expect(seat.size()).toBe("100x29");
      expect(seat.inMode()).toBe("0"); // #4288: a hook that doesn't act shows nothing over the seat's pane
    }
  });

  // #4288: OpenRig creates a seat without a size, so until a client sizes it, its window is at tmux's default 80x24.
  it("#4288 a never-sized seat takes its first tile's size, without focus too, and keeps it after the tile closes", async () => {
    const seat = seatOn("never", "seat@rig", []);
    expect(seat.size()).toBe("80x24");
    const tile = tileOn(seat);
    expect(await eventually(seat.clients, seat.session)).toBe(seat.session);
    // No focus yet, as with a terminal that doesn't report focus: the tile's size under its status line.
    expect(seat.size()).toBe("100x29");
    expect([seat.option("window-size"), seat.option(SEAT_PIN_WIDTH_OPTION), seat.option(SEAT_PIN_HEIGHT_OPTION)]).toEqual(["manual", "100", "29"]);
    tile.focusIn();
    expect(await eventually(seat.size, "100x30")).toBe("100x30");
    tile.focusOut();
    expect(await eventually(seat.size, "100x29")).toBe("100x29");
    tile.close();
    await pause(600);
    expect(seat.size()).toBe("100x29");
    const again = tileOn(seat, false, false, ["150", "45"]); // reopened at another size: the seat has its own size now
    expect(await eventually(seat.clients, seat.session)).toBe(seat.session);
    expect([seat.size(), seat.option(SEAT_PIN_WIDTH_OPTION), seat.option(SEAT_PIN_HEIGHT_OPTION)]).toEqual(["100x29", "100", "29"]);
    again.focusIn();
    expect(await eventually(seat.size, "150x45")).toBe("150x45");
    again.focusOut();
    expect(await eventually(seat.size, "100x29")).toBe("100x29");
  });

  it("#4288 a never-sized replacement takes the watching tile's size", async () => {
    const seat = seatOn("never-replace", "seat@rig", []);
    tileOn(seat);
    expect(await eventually(seat.clients, seat.session)).toBe(seat.session);
    const first = seat.sessionId();
    tmux(seat.socket, ["kill-session", "-t", first]);
    seat.create(); // a fresh launch or a restore: a new session, again without a size
    const followed = () => (seat.sessionId() !== first && seat.clients() === seat.session ? "followed" : "");
    expect(await eventually(followed, "followed")).toBe("followed");
    expect(seat.size()).toBe("100x29");
    expect([seat.option("window-size"), seat.option(SEAT_PIN_WIDTH_OPTION), seat.option(SEAT_PIN_HEIGHT_OPTION)]).toEqual(["manual", "100", "29"]);
  });

  it("#4288 a seat a person's terminal sized first keeps that size while a tile watches", async () => {
    const seat = seatOn("person", "seat@rig", []);
    const person = server("person");
    tmux(person, ["new-session", "-d", "-s", "p", "-x", "200", "-y", "60", `env -u TMUX tmux -L ${seat.socket} attach -t ${shellQuote(`=${seat.session}`)}`]);
    expect(await eventually(seat.size, "200x59")).toBe("200x59");
    tmux(person, ["kill-server"]);
    expect(await eventually(seat.clients, "")).toBe("");
    const tile = tileOn(seat);
    expect(await eventually(seat.clients, seat.session)).toBe(seat.session);
    expect(seat.size()).toBe("200x59"); // not the 80x24 it was created at
    expect([seat.option(SEAT_PIN_WIDTH_OPTION), seat.option(SEAT_PIN_HEIGHT_OPTION)]).toEqual(["200", "59"]);
    tile.focusIn();
    expect(await eventually(seat.size, "100x30")).toBe("100x30");
    tile.focusOut();
    expect(await eventually(seat.size, "200x59")).toBe("200x59");
  });

  it("#4288 a seat created at 80x24 on purpose keeps that size", async () => {
    const seat = seatOn("chosen", "seat@rig", ["-x", "80", "-y", "24"]);
    tileOn(seat);
    expect(await eventually(seat.clients, seat.session)).toBe(seat.session);
    expect([seat.size(), seat.option(SEAT_PIN_WIDTH_OPTION), seat.option(SEAT_PIN_HEIGHT_OPTION)]).toEqual(["80x24", "80", "24"]);
  });

  it("after the complete unpin, a size the person fixes is theirs: focus, blur, close and the next tile leave it", async () => {
    const seat = seatOn("owner");
    const tile = tileOn(seat);
    expect(await eventually(seat.clients, seat.session)).toBe(seat.session);
    const w = `=${seat.session}:`;
    // The documented unpin: the window's setting and OpenRig's record together.
    tmux(seat.socket, ["set-window-option", "-t", w, "-u", "window-size", ";", "set-window-option", "-t", w, "-u", SEAT_PIN_WIDTH_OPTION,
      ";", "set-window-option", "-t", w, "-u", SEAT_PIN_HEIGHT_OPTION]);
    expect([seat.option(SEAT_PIN_WIDTH_OPTION), seat.option(SEAT_PIN_HEIGHT_OPTION)]).toEqual(["", ""]);
    tmux(seat.socket, ["resize-window", "-t", w, "-x", "90", "-y", "27"]); // the person's own fixed size (manual)
    for (const step of [tile.focusIn, tile.focusOut, tile.close]) {
      step();
      await pause(600);
      expect([seat.size(), seat.option("window-size")]).toEqual(["90x27", "manual"]);
    }
    tileOn(seat); // the next Herdr tile: a manual window without the record is someone else's
    expect(await eventually(seat.clients, seat.session)).toBe(seat.session);
    expect([seat.size(), seat.option(SEAT_PIN_WIDTH_OPTION)]).toEqual(["90x27", ""]);
  });

  it("after an unpin, a temporary window pin (a web terminal's or a readable capture's) holds the window without the hooks", async () => {
    const seat = seatOn("temporary");
    const tile = tileOn(seat);
    expect(await eventually(seat.clients, seat.session)).toBe(seat.session);
    tmux(seat.socket, ["set-option", "-w", "-u", "-t", `=${seat.session}:`, "window-size"]);
    // As window-pin.ts pins: its record, then manual at its own size.
    tmux(seat.socket, ["set-option", "-w", "-t", `=${seat.session}:`, WINDOW_SIZE_PRIOR_OPTION, "inherit 99999.1"]);
    tmux(seat.socket, ["set-option", "-w", "-t", `=${seat.session}:`, "window-size", "manual"]);
    tmux(seat.socket, ["resize-window", "-t", `=${seat.session}:`, "-x", "90", "-y", "27"]);
    for (const step of [tile.focusIn, tile.focusOut, tile.close]) {
      step();
      await pause(600);
      expect(seat.size()).toBe("90x27");
    }
  });

  it("leaves a window someone else fixed alone, hooks included", async () => {
    const seat = seatOn("fixed");
    tmux(seat.socket, ["set-option", "-w", "-t", `=${seat.session}:`, "window-size", "manual"]);
    tileOn(seat);
    expect(await eventually(seat.clients, seat.session)).toBe(seat.session);
    expect(seat.option(SEAT_PIN_WIDTH_OPTION)).toBe("");
    expect(seat.hooks()).toEqual([]);
    expect(seat.size()).toBe("160x50");
  });

  // A Herdr view of a team: several seats on one server, each watched by its own tile. A client format in the focus hook
  // can name another tile's client, so each seat took the other tile's size; the hook reads its own client's size instead.
  it("fits each of two seats on one server to its own focused tile, not the other tile", async () => {
    const socket = server("two");
    tmux(socket, ["new-session", "-d", "-s", "a@rig", "-x", "160", "-y", "50", "-e", "OPENRIG_NODE_ID=nodeA", "sleep 120"]);
    tmux(socket, ["new-session", "-d", "-s", "b@rig", "-x", "140", "-y", "45", "-e", "OPENRIG_NODE_ID=nodeB", "sleep 120"]);
    const size = (session: string) => () => tmux(socket, ["display-message", "-p", "-t", `=${session}:`, "#{window_width}x#{window_height}"]).trim();
    const watch = (session: string, x: string, y: string) => {
      const tile = server("tile");
      const argv = pinnedTileAttachArgv("tmux", ["-L", socket], session);
      tmux(tile, ["new-session", "-d", "-s", "tile", "-x", x, "-y", y, `env -u TMUX ${argv.map(shellQuote).join(" ")}`]);
      return () => tmux(tile, ["send-keys", "-t", "tile", "-H", "1b", "5b", "49"]);
    };
    const focusA = watch("a@rig", "100", "30");
    const focusB = watch("b@rig", "90", "25");
    const sessions = () => tmux(socket, ["list-clients", "-F", "#{session_name}"]).trim().split("\n").sort().join(" ");
    expect(await eventually(sessions, "a@rig b@rig")).toBe("a@rig b@rig");
    focusA();
    expect(await eventually(size("a@rig"), "100x30")).toBe("100x30");
    focusB();
    expect(await eventually(size("b@rig"), "90x25")).toBe("90x25");
    expect(size("a@rig")()).toBe("100x30"); // its own tile still has focus
  });
});

describe("which tiles pin their seat", () => {
  const local = (seat: string, readOnly = false): ViewMemberInput => ({ seat, label: seat, tmuxSession: seat, host: null, readOnly, alive: true });
  const remote: ViewMemberInput = { seat: "r", label: "r", tmuxSession: "r", host: "edge", readOnly: false, alive: true };
  const resolveHost = (id: string) => (id === "edge" ? { id: "edge", transport: "ssh" as const, target: "fixture" } : null);

  it("a pinning provider's local writable tiles pin; read-only, ssh and other providers' tiles are unchanged", () => {
    const members = [local("a"), local("b", true), remote];
    const ctx = { resolveHost, localTmux: "/usr/bin/tmux", localTmuxServer: ["-L", "openrig"] };
    const pinned = composeView("v", members, { ...ctx, pinWritableSeats: true });
    const sizing = composeView("v", members, ctx);
    expect(pinned.opened[0]!.attachArgv).toEqual(pinnedTileAttachArgv("/usr/bin/tmux", ["-L", "openrig"], "a"));
    expect(sizing.opened[0]!.attachArgv).toEqual(tileAttachArgv("/usr/bin/tmux", ["-L", "openrig"], "a", false));
    expect(pinned.opened.slice(1)).toEqual(sizing.opened.slice(1));
    // Herdr takes a restart command only without apostrophes or control characters (herdrResumeArgv), so a Herdr restart
    // brings the pinned tile back rather than a shell.
    expect(pinned.opened[0]!.attachArgv!.filter(arg => /['\u0000-\u001f\u007f]/.test(arg))).toEqual([]);
    const transport = { probe: async () => ({ alive: false, version: null, protocol: null }), request: async () => ({}) };
    expect(new HerdrAdapter({ transportFactory: () => transport }).pinsWritableSeats).toBe(true);
  });

  class Recording implements TerminalProvider {
    readonly panesPerPage = 16;
    last: ComposedView | null = null;
    constructor(readonly name: string, readonly pinsWritableSeats?: boolean) {}
    async status() { return { provider: this.name, available: true, capabilities: {} }; }
    async liveness() { return { alive: true }; }
    async openView(view: ComposedView): Promise<OpenViewResult> {
      this.last = view;
      return { provider: this.name, ok: true, opened: view.opened.map((p) => p.seat), absent: view.absent, degraded: view.degraded, pages: view.pages.length };
    }
  }

  it.each([["herdr", true], ["cmux", undefined]] as const)("the service composes %s's tiles by the provider's own choice, and the preview's plan matches the open", async (name, pins) => {
    const provider = new Recording(name, pins);
    const rows = [{ canonicalSessionName: "a@r", attachmentType: "tmux" as const, tmuxSession: "a@r", rigName: "r", logicalId: "pod.a" }];
    const svc = new TerminalService({
      resolveProvider: (n: string) => (n === name ? provider : null), viewsStore: { get: () => null, list: () => [] },
      listRigSeats: (r: string) => (r === "r" ? rows : null), listPodSeats: () => null, listRigNames: () => ["r"],
      resolveHost: () => null, hasSession: () => true, resolveLocalTmux: () => "/usr/bin/tmux",
    } as TerminalServiceDeps);
    const preview = await svc.previewView({ view: "rig:r", provider: name }) as { planId: string };
    const res = await svc.openView({ view: "rig:r", provider: name, expectedPlan: preview.planId });
    expect(res.code).toBeUndefined();
    const argv = provider.last!.opened[0]!.attachArgv!;
    expect(argv).toEqual(pins ? pinnedTileAttachArgv(argv[5]!, argv.slice(6), "a@r") : tileAttachArgv(argv[5]!, argv.slice(6), "a@r", false));
  });

  it("pinnedTileAttachArgv waits for a missing session to appear at start before attaching (#3873)", async () => {
    const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-tile-wait-"));
    try {
      const marker = nodePath.join(dir, "ready");
      const attached = nodePath.join(dir, "attached");
      const fakeTmux = nodePath.join(dir, "tmux");
      fs.writeFileSync(
        fakeTmux,
        [
          "#!/bin/sh",
          'if [ "$1" = "-u" ] && [ "$2" = "display-message" ]; then',
          `  if [ ! -f "${marker}" ]; then touch "${marker}"; exit 1; fi`,
          '  printf "%s\\n" "123 \\$1:seat"',
          "  exit 0",
          "fi",
          'if [ "$1" = "show-environment" ]; then exit 1; fi',
          'if [ "$1" = "-u" ] && [ "$2" = "attach" ]; then',
          `  printf "%s\\n" "$*" > "${attached}"`,
          "  exit 0",
          "fi",
          "exit 0",
        ].join("\n"),
        { mode: 0o755 },
      );
      const argv = pinnedTileAttachArgv(fakeTmux, [], "seat", 3);
      expect(argv.every((word) => !/['\u0000-\u001f\u007f]/.test(word))).toBe(true);
      await promisify(execFile)(argv[0]!, argv.slice(1), { timeout: 10_000 });
      expect(fs.readFileSync(attached, "utf8").trim()).toBe("-u attach -t $1");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
