// A seat's recorded size pin can drift from the tiles attached to it (a layout change, a
// hand-resized tile). These cells run the real pinned tile script on isolated tmux servers and
// read the pin back through the daemon's strictly read-only path: one display-message and one
// list-clients per seat, never a write.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { tmuxFixtureName } from "../../../test/tmux-fixture-sweep.js";
import { pinnedTileAttachArgv, SEAT_PIN_HEIGHT_OPTION, SEAT_PIN_WIDTH_OPTION, tileAttachArgv } from "../src/domain/terminal/tile-attach.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
import { pinDriftState, readSeatPin } from "../src/domain/terminal/seat-pin-read.js";
import { TerminalService, type TerminalServiceDeps } from "../src/domain/terminal/terminal-service.js";

const servers: string[] = [];
// Fixture sockets carry the sweep's explicit openrig-fx-<pid>- prefix: an all-digit hex run in
// the suffix can never be read as a foreign worker's pid, and a leaked server is reaped.
const server = (name: string) => { const socket = tmuxFixtureName(`${name.slice(0, 3)}-${randomBytes(3).toString("hex")}`); servers.push(socket); return socket; };
const tmux = (socket: string, args: string[]) =>
  execFileSync("tmux", ["-L", socket, "-f", "/dev/null", ...args], { encoding: "utf8", stdio: "pipe", env: { ...process.env, TMUX: "" } });
afterEach(() => { for (const socket of servers.splice(0)) { try { tmux(socket, ["kill-server"]); } catch { /* already gone */ } } });
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function eventually<T>(read: () => T, want: T): Promise<T> {
  let seen = read();
  for (let i = 0; i < 100 && seen !== want; i++) { await pause(50); try { seen = read(); } catch { seen = undefined as unknown as T; } }
  return seen;
}

/** A seat session at 160x50, or never-sized (as OpenRig creates seats) with [], on a server an
 * anchor session keeps alive. */
function seatOn(name: string, session = "seat@rig", size: string[] = ["-x", "160", "-y", "50"]) {
  const socket = server(name);
  tmux(socket, ["new-session", "-d", "-s", "anchor", "sleep 120"]);
  tmux(socket, ["new-session", "-d", "-s", session, ...size, "-e", "OPENRIG_NODE_ID=node1", "sleep 120"]);
  const run = (args: string[]) => Promise.resolve(tmux(socket, args));
  const option = (opt: string) => tmux(socket, ["show-options", "-wqv", "-t", `=${session}:`, opt]).trim();
  return { socket, session, run, option };
}

/** The real tile argv in a pane of its own server, as a Herdr tile: writable and pinned by
 * default, a read-only observer with readOnly. */
function tileOn(seat: ReturnType<typeof seatOn>, { readOnly = false, size = ["100", "30"] } = {}) {
  const socket = server("tile");
  const argv = readOnly
    ? tileAttachArgv("tmux", ["-L", seat.socket], seat.session, true)
    : pinnedTileAttachArgv("tmux", ["-L", seat.socket], seat.session);
  tmux(socket, ["new-session", "-d", "-s", "tile", "-x", size[0]!, "-y", size[1]!, `env -u TMUX ${argv.map(shellQuote).join(" ")}`]);
  return { socket, close: () => tmux(socket, ["kill-server"]) };
}

/** A client attached read-only (an inspecting observer's attach): present in list-clients with
 *  client_readonly=1, never comparable. */
function readOnlyClientOn(seat: ReturnType<typeof seatOn>, size = ["80", "24"]) {
  const socket = server("rocl");
  tmux(socket, ["new-session", "-d", "-s", "rocl", "-x", size[0]!, "-y", size[1]!,
    `env -u TMUX tmux -L ${shellQuote(seat.socket)} attach-session -t ${shellQuote(seat.session)} -r`]);
  return { socket, close: () => tmux(socket, ["kill-server"]) };
}

/** A client attached with ignore-size (the pre-0.7.10 fixed-size tile form): never comparable. */
function ignoreSizeClientOn(seat: ReturnType<typeof seatOn>, size = ["100", "30"]) {
  const socket = server("igsz");
  tmux(socket, ["new-session", "-d", "-s", "igsz", "-x", size[0]!, "-y", size[1]!,
    `env -u TMUX tmux -L ${shellQuote(seat.socket)} attach-session -t ${shellQuote(seat.session)} -f ignore-size`]);
  return { socket, close: () => tmux(socket, ["kill-server"]) };
}

/** The seat's attached clients as `session|readonly|flags` lines, for presence assertions. */
const clientLines = (seat: ReturnType<typeof seatOn>) =>
  tmux(seat.socket, ["list-clients", "-F", "#{client_session}|#{client_readonly}|#{client_flags}"]).trim();

/** Wait until the seat has `count` clients listed — the pin is written before the attach
 *  completes, so waiting on the pin alone reads a client list that is still empty. */
const awaitClients = (seat: ReturnType<typeof seatOn>, count = 1) =>
  eventually(() => tmux(seat.socket, ["list-clients", "-F", "#{client_session}"]).trim().split("\n").filter((line) => line.trim() === seat.session).length, count);

/** A full snapshot of a seat's window options, hooks and size, for the read-only proof. */
function windowSnapshot(seat: ReturnType<typeof seatOn>) {
  const options = tmux(seat.socket, ["show-options", "-w", "-t", `=${seat.session}:`]);
  const hooks = tmux(seat.socket, ["show-hooks", "-t", seat.session]);
  const size = tmux(seat.socket, ["display-message", "-p", "-t", `=${seat.session}:`, "#{window_width} #{window_height} #{window-size}"]);
  return `${options}\n--\n${hooks}\n--\n${size}`;
}

const statusOf = async (seat: ReturnType<typeof seatOn>) => {
  const svc = new TerminalService({
    resolveProvider: () => null, viewsStore: { get: () => null, list: () => [] },
    listRigSeats: () => null, listPodSeats: () => null, listRigNames: () => [],
    resolveHost: () => null, hasSession: () => true,
    tmuxExec: (args: string[]) => Promise.resolve(tmux(seat.socket, args)),
  } as unknown as TerminalServiceDeps);
  return svc.status() as Promise<{
    pins?: Array<{ session: string; state: string; pin: { width: number; height: number }; tile: { width: number; height: number } | null; tiles: { writable: number; readOnly: number }; focusFitted: boolean }>;
    handFixed?: number;
  }>;
};

const comparableSizes = async (seat: ReturnType<typeof seatOn>) => {
  const read = await readSeatPin(seat.run, seat.session);
  return { read, sizes: read!.tiles.filter((tile) => tile.comparable && tile.size !== null).map((tile) => tile.size!) };
};

describe("reading a seat's pin back, strictly read-only", () => {
  it("reports in-sync while the tile matches the pin it set, and the read changes nothing", async () => {
    const seat = seatOn("sync", "seat@rig", []);
    const tile = tileOn(seat);
    expect(await eventually(() => seat.option(SEAT_PIN_WIDTH_OPTION), "100")).toBe("100");
    expect(await awaitClients(seat)).toBe(1);
    expect([seat.option(SEAT_PIN_WIDTH_OPTION), seat.option(SEAT_PIN_HEIGHT_OPTION), seat.option("window-size")]).toEqual(["100", "29", "manual"]);
    const before = windowSnapshot(seat);
    const { read, sizes } = await comparableSizes(seat);
    // The shell pinned the seat at the tile's size under the status line; the TypeScript rule
    // computes the same comparable size from the same fixture.
    expect(sizes).toEqual([{ width: 100, height: 29 }]);
    expect(read!.pin).toEqual(sizes[0]!);
    expect(pinDriftState(read!.pin, sizes)).toBe("in-sync");
    expect(read!.windowSizeMode).toBe("manual");
    expect(read!.handFixed).toBe(false);
    expect(read!.holderActive).toBe(false);
    expect(windowSnapshot(seat)).toBe(before); // strictly read-only: options, hooks and the size are untouched
    tile.close();
  });

  it("the TypeScript status-line rule equals the tile shell's own arithmetic, status off and on", async () => {
    for (const [name, setting, expected] of [["off", "off", 30], ["on", "on", 29]] as const) {
      const seat = seatOn(`rule-${name}`, "seat@rig", []);
      tmux(seat.socket, ["set-option", "-g", "status", setting]);
      const tile = tileOn(seat);
      expect(await awaitClients(seat)).toBe(1);
      const pin = `${await eventually(() => seat.option(SEAT_PIN_WIDTH_OPTION), "100")}x${seat.option(SEAT_PIN_HEIGHT_OPTION)}`;
      expect(pin).toBe(`100x${expected}`); // the shell's own rule, recorded in the options
      const { read, sizes } = await comparableSizes(seat);
      expect(sizes).toEqual([{ width: 100, height: expected }]); // the TypeScript rule, equal
      expect(read!.pin).toEqual(sizes[0]!);
      tile.close();
    }
  });

  it("reports drift after the tile's layout changes to a different size", async () => {
    const seat = seatOn("drift", "seat@rig", []);
    const tile = tileOn(seat);
    expect(await eventually(() => seat.option(SEAT_PIN_WIDTH_OPTION), "100")).toBe("100");
    expect(await awaitClients(seat)).toBe(1);
    // The person's layout changes: the tile pane is resized to a different size.
    tmux(tile.socket, ["resize-window", "-t", "tile:", "-x", "120", "-y", "40"]);
    await pause(300);
    const { read, sizes } = await comparableSizes(seat);
    expect(sizes).toEqual([{ width: 120, height: 39 }]);
    expect(pinDriftState(read!.pin, sizes)).toBe("drift");
    tile.close();
  });

  it("reports ambiguous with two tiles of different sizes, never picking one", async () => {
    const seat = seatOn("ambiguous", "seat@rig", []);
    const first = tileOn(seat);
    expect(await eventually(() => seat.option(SEAT_PIN_WIDTH_OPTION), "100")).toBe("100");
    expect(await awaitClients(seat)).toBe(1);
    const second = tileOn(seat, { size: ["80", "24"] });
    expect(await awaitClients(seat, 2)).toBe(2);
    await pause(200);
    const { read, sizes } = await comparableSizes(seat);
    expect(sizes).toHaveLength(2);
    expect(pinDriftState(read!.pin, sizes)).toBe("ambiguous");
    const status = await statusOf(seat);
    expect(status.pins![0]!.state).toBe("ambiguous");
    expect(status.pins![0]!.tile).toBeNull(); // never a chosen size
    first.close();
    second.close();
  });

  it("several tiles of the same size count as one size, not ambiguity", async () => {
    const seat = seatOn("same", "seat@rig", []);
    const first = tileOn(seat);
    expect(await eventually(() => seat.option(SEAT_PIN_WIDTH_OPTION), "100")).toBe("100");
    expect(await awaitClients(seat)).toBe(1);
    const second = tileOn(seat);
    expect(await awaitClients(seat, 2)).toBe(2);
    await pause(200);
    const { read, sizes } = await comparableSizes(seat);
    expect(sizes).toHaveLength(2);
    expect(pinDriftState(read!.pin, sizes)).toBe("in-sync");
    first.close();
    second.close();
  });

  it("reports unknown with no comparable tile", async () => {
    const seat = seatOn("unknown", "seat@rig", []);
    const tile = tileOn(seat);
    expect(await eventually(() => seat.option(SEAT_PIN_WIDTH_OPTION), "100")).toBe("100");
    tile.close();
    await eventually(() => tmux(seat.socket, ["list-clients", "-F", "#{client_name}"]).trim(), "");
    const { read, sizes } = await comparableSizes(seat);
    expect(read!.pin).toEqual({ width: 100, height: 29 });
    expect(sizes).toEqual([]);
    expect(pinDriftState(read!.pin, sizes)).toBe("unknown");
  });

  it("ignores a read-only client: never comparable, only counted", async () => {
    const seat = seatOn("ro", "seat@rig", []);
    const writable = tileOn(seat);
    expect(await eventually(() => seat.option(SEAT_PIN_WIDTH_OPTION), "100")).toBe("100");
    expect(await awaitClients(seat)).toBe(1);
    const inspector = readOnlyClientOn(seat, ["80", "24"]);
    expect(await awaitClients(seat, 2)).toBe(2);
    await pause(200);
    // The read-only client is really there, and its size would differ if it were comparable.
    expect(clientLines(seat).split("\n").some((line) => line.startsWith(`${seat.session}|1|`))).toBe(true);
    const { read, sizes } = await comparableSizes(seat);
    expect(sizes).toEqual([{ width: 100, height: 29 }]); // only the writable tile compares
    expect(read!.tiles.filter((tile) => tile.readOnly)).toHaveLength(1);
    expect(pinDriftState(read!.pin, sizes)).toBe("in-sync");
    const status = await statusOf(seat);
    expect(status.pins![0]!.tiles).toEqual({ writable: 1, readOnly: 1 });
    writable.close();
    inspector.close();
  });

  it("ignores an ignore-size client as incomparable", async () => {
    const seat = seatOn("igsz", "seat@rig", []);
    const tile = tileOn(seat);
    expect(await eventually(() => seat.option(SEAT_PIN_WIDTH_OPTION), "100")).toBe("100");
    expect(await awaitClients(seat)).toBe(1);
    const fixed = ignoreSizeClientOn(seat, ["80", "24"]);
    expect(await awaitClients(seat, 2)).toBe(2);
    await pause(200);
    // The ignore-size client is really there; a comparable one at 80x23 would read as drift.
    expect(clientLines(seat).split("\n").some((line) => line.includes("ignore-size"))).toBe(true);
    const { sizes } = await comparableSizes(seat);
    expect(sizes).toEqual([{ width: 100, height: 29 }]);
    tile.close();
    fixed.close();
  });

  it("never reports a hand-fixed window as drift, and the status counts it", async () => {
    const seat = seatOn("hand", "seat@rig", ["-x", "120", "-y", "40"]);
    tmux(seat.socket, ["set-option", "-w", "-t", `=${seat.session}:`, "window-size", "manual"]);
    const read = await readSeatPin(seat.run, seat.session);
    expect(read?.handFixed).toBe(true);
    expect(read?.pin).toBeNull();
    const status = await statusOf(seat);
    expect(status.pins ?? []).toEqual([]);
    expect(status.handFixed).toBe(1);
  });

  it("status carries the pins array for a pinned seat and nothing for an unpinned one", async () => {
    const seat = seatOn("report", "seat@rig", []);
    const tile = tileOn(seat);
    expect(await eventually(() => seat.option(SEAT_PIN_WIDTH_OPTION), "100")).toBe("100");
    expect(await awaitClients(seat)).toBe(1);
    const before = windowSnapshot(seat);
    const status = await statusOf(seat);
    expect(status.pins).toEqual([{
      session: seat.session, window: "@1", state: "in-sync", pin: { width: 100, height: 29 },
      tile: { width: 100, height: 29 }, tiles: { writable: 1, readOnly: 0 }, focusFitted: false,
    }]);
    expect(status.handFixed).toBe(0);
    expect(windowSnapshot(seat)).toBe(before); // the whole status read leaves the window untouched
    tile.close();
  });
});
