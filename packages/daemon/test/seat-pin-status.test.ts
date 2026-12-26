// A seat's recorded size pin can drift from the tiles attached to it (a layout change, a
// hand-resized tile); reading it back must change nothing on the seat.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { tmuxFixtureName } from "../../../test/tmux-fixture-sweep.js";
import { pinnedTileAttachArgv, SEAT_PIN_HEIGHT_OPTION, SEAT_PIN_WIDTH_OPTION } from "../src/domain/terminal/tile-attach.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
import { parseWindowPinLine, pinDriftState, seatTiles, WINDOW_PIN_FORMAT } from "../src/domain/terminal/seat-pin-read.js";
import { CLIENT_SIZE_FORMAT, parseClientSizeLine, parseLines } from "../src/adapters/tmux.js";
import { TerminalService, type TerminalServiceDeps, type BulkSeatRow } from "../src/domain/terminal/terminal-service.js";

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

/** A seat session at 160x50, or never-sized (as OpenRig creates seats) with []. */
function seatOn(name: string, session = "seat@rig", size: string[] = ["-x", "160", "-y", "50"]) {
  const socket = server(name);
  tmux(socket, ["new-session", "-d", "-s", "anchor", "sleep 120"]);
  tmux(socket, ["new-session", "-d", "-s", session, ...size, "-e", "OPENRIG_NODE_ID=node1", "sleep 120"]);
  const option = (opt: string) => tmux(socket, ["show-options", "-wqv", "-t", `=${session}:`, opt]).trim();
  return { socket, session, option };
}

/** The real pinned tile argv in a pane of its own server, as a Herdr tile. */
function tileOn(seat: ReturnType<typeof seatOn>, { size = ["100", "30"] } = {}) {
  const socket = server("tile");
  const argv = pinnedTileAttachArgv("tmux", ["-L", seat.socket], seat.session);
  tmux(socket, ["new-session", "-d", "-s", "tile", "-x", size[0]!, "-y", size[1]!, `env -u TMUX ${argv.map(shellQuote).join(" ")}`]);
  const focus = (key: "49" | "4f") => tmux(socket, ["send-keys", "-t", "tile", "-H", "1b", "5b", key]);
  return { socket, focusIn: () => focus("49"), focusOut: () => focus("4f"), close: () => tmux(socket, ["kill-server"]) };
}

/** A client attached read-only: present in list-clients with client_readonly=1, never comparable. */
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

const clientLines = (seat: ReturnType<typeof seatOn>) =>
  tmux(seat.socket, ["list-clients", "-F", "#{client_session}|#{client_readonly}|#{client_flags}"]).trim();

/** Wait until the seat has `count` clients listed — the pin is written before the attach
 *  completes, so waiting on the pin alone reads a client list that is still empty. */
const awaitClients = (seat: ReturnType<typeof seatOn>, count = 1) =>
  eventually(() => tmux(seat.socket, ["list-clients", "-F", "#{client_session}"]).trim().split("\n").filter((line) => line.trim() === seat.session).length, count);

function windowSnapshot(seat: ReturnType<typeof seatOn>) {
  const options = tmux(seat.socket, ["show-options", "-w", "-t", `=${seat.session}:`]);
  const hooks = tmux(seat.socket, ["show-hooks", "-t", seat.session]);
  const size = tmux(seat.socket, ["display-message", "-p", "-t", `=${seat.session}:`, "#{window_width} #{window_height} #{window-size}"]);
  return `${options}\n--\n${hooks}\n--\n${size}`;
}

function readSeat(seat: ReturnType<typeof seatOn>) {
  const clients = parseLines(tmux(seat.socket, ["list-clients", "-F", CLIENT_SIZE_FORMAT]), parseClientSizeLine)
    .filter((client) => client.session === seat.session);
  const window = parseWindowPinLine(tmux(seat.socket, ["list-windows", "-a", "-F", WINDOW_PIN_FORMAT])
    .split(/\r?\n/).map((line) => line.trim()).find((line) => line.startsWith(`${seat.session}|`))!)!;
  return { ...window, tiles: seatTiles(clients, window.statusLines) };
}

const statusService = (seats: ReturnType<typeof seatOn>[], opts?: { countCalls?: Map<string, number>; extraRows?: BulkSeatRow[]; failingInventory?: boolean; noBatchReader?: boolean; afterFirstClientRead?: () => void }) => {
  const rows: BulkSeatRow[] = seats.map((seat) => ({ canonicalSessionName: seat.session, attachmentType: "tmux", tmuxSession: seat.session }));
  let clientReads = 0;
  const svc = new TerminalService({
    resolveProvider: () => null, viewsStore: { get: () => null, list: () => [] },
    listRigSeats: () => null, listPodSeats: () => null, listRigNames: () => ["rig1"],
    ...(opts?.noBatchReader ? {} : { listRigSeatsBatch: () => opts?.failingInventory ? Promise.reject(new Error("inventory unavailable")) : Promise.resolve(new Map([["rig1", [...rows, ...(opts?.extraRows ?? [])]]])) }),
    resolveHost: () => null, hasSession: () => true,
    tmuxExec: (args: string[]) => {
      if (opts?.countCalls) opts.countCalls.set(args[0]!, (opts.countCalls.get(args[0]!) ?? 0) + 1);
      const result = Promise.resolve(tmux(seats[0]!.socket, args));
      if (args[0] === "list-clients") {
        clientReads += 1;
        if (clientReads === 1 && opts?.afterFirstClientRead) {
          result.then(() => opts.afterFirstClientRead!());
        }
      }
      return result;
    },
  } as unknown as TerminalServiceDeps);
  return svc;
};

const statusOf = async (seats: ReturnType<typeof seatOn>[], opts?: { countCalls?: Map<string, number>; extraRows?: BulkSeatRow[]; failingInventory?: boolean; noBatchReader?: boolean; afterFirstClientRead?: () => void }) =>
  statusService(seats, opts).status() as Promise<{
    pins?: Array<{ session: string; state: string; pin: { width: number; height: number }; tile: { width: number; height: number } | null; tiles: { writable: number; readOnly: number } }>;
    handFixed?: number;
    pinsOmitted?: string;
  }>;

const comparableSizes = (read: ReturnType<typeof readSeat>) =>
  read.tiles.filter((tile) => tile.comparable && tile.size !== null).map((tile) => tile.size!);

describe("reading a seat's pin back, strictly read-only", () => {
  it("reports in-sync while the tile matches the pin it set, and the read changes nothing", async () => {
    const seat = seatOn("sync", "seat@rig", []);
    const tile = tileOn(seat);
    expect(await eventually(() => seat.option(SEAT_PIN_WIDTH_OPTION), "100")).toBe("100");
    expect(await awaitClients(seat)).toBe(1);
    expect([seat.option(SEAT_PIN_WIDTH_OPTION), seat.option(SEAT_PIN_HEIGHT_OPTION), seat.option("window-size")]).toEqual(["100", "29", "manual"]);
    const before = windowSnapshot(seat);
    const read = readSeat(seat);
    const sizes = comparableSizes(read);
    expect(sizes).toEqual([{ width: 100, height: 29 }]);
    expect(read.pin).toEqual(sizes[0]!);
    expect(pinDriftState(read.pin, sizes)).toBe("in-sync");
    expect(read.windowSizeMode).toBe("manual");
    expect(read.handFixed).toBe(false);
    expect(read.holderActive).toBe(false);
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
      const read = readSeat(seat);
      const sizes = comparableSizes(read);
      expect(sizes).toEqual([{ width: 100, height: expected }]); // the TypeScript rule, equal
      expect(read.pin).toEqual(sizes[0]!);
      tile.close();
    }
  });

  it("reports drift after the tile's layout changes to a different size", async () => {
    const seat = seatOn("drift", "seat@rig", []);
    const tile = tileOn(seat);
    expect(await awaitClients(seat)).toBe(1);
    expect(await eventually(() => seat.option(SEAT_PIN_WIDTH_OPTION), "100")).toBe("100");
    tmux(tile.socket, ["resize-window", "-t", "tile:", "-x", "120", "-y", "40"]);
    await pause(300);
    const read = readSeat(seat);
    const sizes = comparableSizes(read);
    expect(sizes).toEqual([{ width: 120, height: 39 }]);
    expect(pinDriftState(read.pin, sizes)).toBe("drift");
    tile.close();
  });

  it("reports ambiguous with two tiles of different sizes, never picking one", async () => {
    const seat = seatOn("ambiguous", "seat@rig", []);
    const first = tileOn(seat);
    expect(await awaitClients(seat)).toBe(1);
    expect(await eventually(() => seat.option(SEAT_PIN_WIDTH_OPTION), "100")).toBe("100");
    const second = tileOn(seat, { size: ["80", "24"] });
    expect(await awaitClients(seat, 2)).toBe(2);
    await pause(200);
    const read = readSeat(seat);
    const sizes = comparableSizes(read);
    expect(sizes).toHaveLength(2);
    expect(pinDriftState(read.pin, sizes)).toBe("ambiguous");
    const status = await statusOf([seat]);
    expect(status.pins![0]!.state).toBe("ambiguous");
    expect(status.pins![0]!.tile).toBeNull(); // never a chosen size
    first.close();
    second.close();
  });

  it("several tiles of the same size count as one size, not ambiguity", async () => {
    const seat = seatOn("same", "seat@rig", []);
    const first = tileOn(seat);
    expect(await awaitClients(seat)).toBe(1);
    expect(await eventually(() => seat.option(SEAT_PIN_WIDTH_OPTION), "100")).toBe("100");
    const second = tileOn(seat);
    expect(await awaitClients(seat, 2)).toBe(2);
    await pause(200);
    const read = readSeat(seat);
    const sizes = comparableSizes(read);
    expect(sizes).toHaveLength(2);
    expect(pinDriftState(read.pin, sizes)).toBe("in-sync");
    first.close();
    second.close();
  });

  it("a detached pinned seat reports unknown with tile null and no tiles", async () => {
    const seat = seatOn("unknown", "seat@rig", []);
    const tile = tileOn(seat);
    expect(await awaitClients(seat)).toBe(1);
    expect(await eventually(() => seat.option(SEAT_PIN_WIDTH_OPTION), "100")).toBe("100");
    tile.close();
    await eventually(() => tmux(seat.socket, ["list-clients", "-F", "#{client_name}"]).trim(), "");
    const read = readSeat(seat);
    expect(read.pin).toEqual({ width: 100, height: 29 });
    expect(pinDriftState(read.pin, comparableSizes(read))).toBe("unknown");
    const status = await statusOf([seat]);
    expect(status.pins).toEqual([{
      session: seat.session, window: "@1", state: "unknown", pin: { width: 100, height: 29 },
      tile: null, tiles: { writable: 0, readOnly: 0 }, focusFitted: false,
    }]);
  });

  it("ignores a read-only client: never comparable, only counted", async () => {
    const seat = seatOn("ro", "seat@rig", []);
    const writable = tileOn(seat);
    expect(await awaitClients(seat)).toBe(1);
    expect(await eventually(() => seat.option(SEAT_PIN_WIDTH_OPTION), "100")).toBe("100");
    const inspector = readOnlyClientOn(seat, ["80", "24"]);
    expect(await eventually(() => clientLines(seat).split("\n").filter((line) => line.startsWith(`${seat.session}|1|`)).length, 1)).toBe(1);
    const read = readSeat(seat);
    const sizes = comparableSizes(read);
    expect(sizes).toEqual([{ width: 100, height: 29 }]); // only the writable tile compares
    expect(read.tiles.filter((tile) => tile.readOnly)).toHaveLength(1);
    expect(pinDriftState(read.pin, sizes)).toBe("in-sync");
    const status = await statusOf([seat]);
    expect(status.pins![0]!.tiles).toEqual({ writable: 1, readOnly: 1 });
    writable.close();
    inspector.close();
  });

  it("ignores an ignore-size client as incomparable", async () => {
    const seat = seatOn("igsz", "seat@rig", []);
    const tile = tileOn(seat);
    expect(await awaitClients(seat)).toBe(1);
    expect(await eventually(() => seat.option(SEAT_PIN_WIDTH_OPTION), "100")).toBe("100");
    const fixed = ignoreSizeClientOn(seat, ["80", "24"]);
    expect(await eventually(() => clientLines(seat).split("\n").some((line) => line.includes("ignore-size")) ? 1 : 0, 1)).toBe(1);
    const read = readSeat(seat);
    expect(comparableSizes(read)).toEqual([{ width: 100, height: 29 }]);
    tile.close();
    fixed.close();
  });

  it("never reports a hand-fixed window as drift, and the status counts it", async () => {
    const seat = seatOn("hand", "seat@rig", ["-x", "120", "-y", "40"]);
    tmux(seat.socket, ["set-option", "-w", "-t", `=${seat.session}:`, "window-size", "manual"]);
    const read = readSeat(seat);
    expect(read.handFixed).toBe(true);
    expect(read.pin).toBeNull();
    const status = await statusOf([seat]);
    expect(status.pins ?? []).toEqual([]);
    expect(status.handFixed).toBe(1);
  });

  it("status reads every managed seat from ONE client snapshot, grouped per session", async () => {
    const first = seatOn("multi", "seat-a@rig", []);
    // Both managed seats on one server: one status read must cover both.
    tmux(first.socket, ["new-session", "-d", "-s", "seat-b@rig", "-e", "OPENRIG_NODE_ID=n1", "sleep 120"]);
    const second = {
      socket: first.socket, session: "seat-b@rig",
      option: (opt: string) => tmux(first.socket, ["show-options", "-wqv", "-t", "=seat-b@rig:", opt]).trim(),
    };
    const tileA = tileOn(first);
    const tileB = tileOn(second, { size: ["120", "40"] });
    expect(await awaitClients(first)).toBe(1);
    expect(await awaitClients(second)).toBe(1);
    expect(await eventually(() => first.option(SEAT_PIN_WIDTH_OPTION), "100")).toBe("100");
    expect(await eventually(() => second.option(SEAT_PIN_WIDTH_OPTION), "120")).toBe("120");
    const calls = new Map<string, number>();
    const status = await statusOf([first, second], { countCalls: calls });
    expect(status.pins).toHaveLength(2);
    const bySession = new Map(status.pins!.map((pin) => [pin.session, pin]));
    expect(bySession.get("seat-a@rig")).toMatchObject({ state: "in-sync", pin: { width: 100, height: 29 }, tile: { width: 100, height: 29 }, tiles: { writable: 1, readOnly: 0 } });
    expect(bySession.get("seat-b@rig")).toMatchObject({ state: "in-sync", pin: { width: 120, height: 39 }, tile: { width: 120, height: 39 }, tiles: { writable: 1, readOnly: 0 } });
    expect(calls.get("list-windows")).toBe(1);
    expect(calls.get("list-clients")).toBe(1);
    tileA.close();
    tileB.close();
  });

  it("parses a session name that itself contains the field separator", async () => {
    const seat = seatOn("sep", "seat|aux@rig", []);
    const tile = tileOn(seat);
    expect(await awaitClients(seat)).toBe(1);
    expect(await eventually(() => seat.option(SEAT_PIN_WIDTH_OPTION), "100")).toBe("100");
    const read = readSeat(seat);
    expect(read.session).toBe("seat|aux@rig");
    expect(read.pin).toEqual({ width: 100, height: 29 });
    expect(pinDriftState(read.pin, comparableSizes(read))).toBe("in-sync");
    const status = await statusOf([seat]);
    expect(status.pins![0]!.session).toBe("seat|aux@rig");
    tile.close();
  });

  it("an external_cli seat's name does not admit a namesake window into the report", async () => {
    const seat = seatOn("xcli", "seat@rig", []);
    const tile = tileOn(seat);
    expect(await awaitClients(seat)).toBe(1);
    expect(await eventually(() => seat.option(SEAT_PIN_WIDTH_OPTION), "100")).toBe("100");
    // A pinned manual window whose session name matches an external_cli row's canonicalSessionName.
    tmux(seat.socket, ["new-session", "-d", "-s", "stranger@rig", "-x", "90", "-y", "30"]);
    tmux(seat.socket, ["set-option", "-w", "-t", "=stranger@rig:", "window-size", "manual"]);
    tmux(seat.socket, ["set-option", "-w", "-t", "=stranger@rig:", SEAT_PIN_WIDTH_OPTION, "90"]);
    tmux(seat.socket, ["set-option", "-w", "-t", "=stranger@rig:", SEAT_PIN_HEIGHT_OPTION, "30"]);
    const externalRow = { canonicalSessionName: "stranger@rig", attachmentType: "external_cli", tmuxSession: "stranger@rig" } as BulkSeatRow;
    const status = await statusOf([seat], { extraRows: [externalRow] });
    expect(status.pins!.map((pin) => pin.session)).toEqual(["seat@rig"]);
    tile.close();
  });

  it("focusFitted holds only while the fitted client is still attached", async () => {
    const seat = seatOn("focus", "seat@rig", []);
    const tile = tileOn(seat);
    expect(await awaitClients(seat)).toBe(1);
    expect(await eventually(() => seat.option(SEAT_PIN_WIDTH_OPTION), "100")).toBe("100");
    tile.focusIn();
    // The focus hook fits the window to the tile and records its client.
    await eventually(() => seat.option("@openrig-pin-focused-client") !== "" ? "set" : "", "set");
    const fitted = readSeat(seat);
    expect(fitted.focusedClient).not.toBeNull();
    const statusWhileAttached = await statusOf([seat]);
    expect(statusWhileAttached.pins![0]!.focusFitted).toBe(true);
    tile.close();
    // Whether or not the hangup hook cleared the marker, a fit with no attached client is false.
    await eventually(() => tmux(seat.socket, ["list-clients", "-F", "#{client_name}"]).trim(), "");
    const statusAfter = await statusOf([seat]);
    expect(statusAfter.pins![0]!.focusFitted).toBe(false);
    // A stale marker naming a departed client still reads as no fit: the marker survives some
    // paths, but only a client in the same sample makes the fit current.
    const departed = fitted.focusedClient!;
    tmux(seat.socket, ["set-option", "-w", "-t", `=${seat.session}:`, "@openrig-pin-focused-client", departed]);
    const stale = readSeat(seat);
    expect(stale.focusedClient).toBe(departed);
    const statusStale = await statusOf([seat]);
    expect(statusStale.pins![0]!.focusFitted).toBe(false);
  });

  it("a failing seat inventory reports the pins unavailable, never as zero", async () => {
    const seat = seatOn("invfail", "seat@rig", []);
    const status = await statusOf([seat], { failingInventory: true });
    expect(status.pins).toBeUndefined();
    expect(status.handFixed).toBeUndefined();
    expect(status.pinsOmitted).toBe("pin_inventory_unavailable");
  });

  it("a missing batch seat reader reports the pins unavailable, never as zero", async () => {
    const seat = seatOn("nordr", "seat@rig", []);
    const status = await statusOf([seat], { noBatchReader: true });
    expect(status.pins).toBeUndefined();
    expect(status.handFixed).toBeUndefined();
    expect(status.pinsOmitted).toBe("pin_inventory_unavailable");
  });

  it("a session recreated between the client and window reads reports unknown, whatever the size", async () => {
    for (const [name, size] of [["same-size", ["100", "30"]], ["other-size", ["140", "44"]]] as const) {
      const seat = seatOn(`recreated-${name}`, "seat@rig", []);
      const tile = tileOn(seat);
      expect(await awaitClients(seat)).toBe(1);
      expect(await eventually(() => seat.option(SEAT_PIN_WIDTH_OPTION), "100")).toBe("100");
      const status = await statusOf([seat], {
        afterFirstClientRead: () => {
          // The session dies and is recreated under the SAME name between the two reads; the
          // client snapshot now belongs to a different session instance than the window.
          tmux(seat.socket, ["kill-session", "-t", seat.session]);
          tmux(seat.socket, ["new-session", "-d", "-s", seat.session, "-x", size[0]!, "-y", size[1]!, "-e", "OPENRIG_NODE_ID=node1", "sleep 120"]);
          tmux(seat.socket, ["set-option", "-w", "-t", `=${seat.session}:`, "window-size", "manual"]);
          tmux(seat.socket, ["set-option", "-w", "-t", `=${seat.session}:`, SEAT_PIN_WIDTH_OPTION, size[0]!]);
          tmux(seat.socket, ["set-option", "-w", "-t", `=${seat.session}:`, SEAT_PIN_HEIGHT_OPTION, size[1]!]);
        },
      });
      expect(status.pins).toHaveLength(1);
      expect(status.pins![0]!.state).toBe("unknown");
      expect(status.pins![0]!.tile).toBeNull();
    }
  });

  it("a server restarted between the reads reports unknown: the session id alone can be reused", async () => {
    const seat = seatOn("server-restart", "seat@rig", []);
    const tile = tileOn(seat);
    expect(await awaitClients(seat)).toBe(1);
    expect(await eventually(() => seat.option(SEAT_PIN_WIDTH_OPTION), "100")).toBe("100");
    const before = tmux(seat.socket, ["display-message", "-p", "-t", seat.session, "#{session_id}|#{pid}"]).trim();
    const status = await statusOf([seat], {
      afterFirstClientRead: () => {
        // The whole server dies between the two reads. Its successor reuses the same session
        // id for the recreated session (the anchor is recreated first, so the seat is $1 again
        // exactly as before), so only the server instance tells the two apart.
        tmux(seat.socket, ["kill-server"]);
        tmux(seat.socket, ["new-session", "-d", "-s", "anchor", "sleep 120"]);
        tmux(seat.socket, ["new-session", "-d", "-s", seat.session, "-x", "100", "-y", "30", "-e", "OPENRIG_NODE_ID=node1", "sleep 120"]);
        tmux(seat.socket, ["set-option", "-w", "-t", `=${seat.session}:`, "window-size", "manual"]);
        tmux(seat.socket, ["set-option", "-w", "-t", `=${seat.session}:`, SEAT_PIN_WIDTH_OPTION, "100"]);
        tmux(seat.socket, ["set-option", "-w", "-t", `=${seat.session}:`, SEAT_PIN_HEIGHT_OPTION, "30"]);
      },
    });
    const after = tmux(seat.socket, ["display-message", "-p", "-t", seat.session, "#{session_id}|#{pid}"]).trim();
    const [beforeId, beforePid] = before.split("|");
    const [afterId, afterPid] = after.split("|");
    expect(afterId).toBe(beforeId);
    expect(afterPid).not.toBe(beforePid);
    expect(status.pins).toHaveLength(1);
    expect(status.pins![0]!.state).toBe("unknown");
    expect(status.pins![0]!.tile).toBeNull();
  });

  it("a provider-filtered call omits the pin report; the unfiltered doctor path keeps it", async () => {
    const seat = seatOn("pfilter", "seat@rig", []);
    const tile = tileOn(seat);
    expect(await awaitClients(seat)).toBe(1);
    expect(await eventually(() => seat.option(SEAT_PIN_WIDTH_OPTION), "100")).toBe("100");
    const svc = statusService([seat]);
    const filtered = await svc.status("herdr");
    expect(filtered.pins).toBeUndefined();
    expect(filtered.handFixed).toBeUndefined();
    const unfiltered = await svc.status();
    expect(unfiltered.pins).toEqual([{
      session: seat.session, window: "@1", state: "in-sync", pin: { width: 100, height: 29 },
      tile: { width: 100, height: 29 }, tiles: { writable: 1, readOnly: 0 }, focusFitted: false,
    }]);
    tile.close();
  });

  it("status carries the pins array for a pinned seat and nothing for an unmanaged one", async () => {
    const seat = seatOn("report", "seat@rig", []);
    // An unmanaged pinned seat on the same server.
    tmux(seat.socket, ["new-session", "-d", "-s", "stranger@rig", "-x", "90", "-y", "30"]);
    tmux(seat.socket, ["set-option", "-w", "-t", "=stranger@rig:", "window-size", "manual"]);
    tmux(seat.socket, ["set-option", "-w", "-t", "=stranger@rig:", SEAT_PIN_WIDTH_OPTION, "90"]);
    tmux(seat.socket, ["set-option", "-w", "-t", "=stranger@rig:", SEAT_PIN_HEIGHT_OPTION, "30"]);
    const tile = tileOn(seat);
    expect(await awaitClients(seat)).toBe(1);
    expect(await eventually(() => seat.option(SEAT_PIN_WIDTH_OPTION), "100")).toBe("100");
    const before = windowSnapshot(seat);
    const status = await statusOf([seat]);
    expect(status.pins).toEqual([{
      session: seat.session, window: "@1", state: "in-sync", pin: { width: 100, height: 29 },
      tile: { width: 100, height: 29 }, tiles: { writable: 1, readOnly: 0 }, focusFitted: false,
    }]);
    expect(status.handFixed).toBe(0);
    expect(windowSnapshot(seat)).toBe(before); // the whole status read leaves the window untouched
    tile.close();
  });
});
