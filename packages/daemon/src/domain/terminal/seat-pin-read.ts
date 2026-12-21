// The seat's recorded size pin and the sizes of the tiles attached to it, read
// strictly read-only (display-message and list-clients only), so drift can be
// REPORTED without anything being resized. The recorded pin is compared with
// the tiles' comparable sizes, never with the window's current size, which is
// legitimately the focused tile's size while a tile has focus.
import { SEAT_PIN_HEIGHT_OPTION, SEAT_PIN_WIDTH_OPTION } from "./tile-attach.js";
import { WINDOW_SIZE_PRIOR_OPTION } from "../../terminal/window-pin.js";
import { CLIENT_SIZE_FORMAT, parseClientSizeLine, parseLines, type TmuxClientSize } from "../../adapters/tmux.js";

/** The tile shell's record of which client currently holds the fit (`tile-attach.ts`). */
const PIN_FOCUS_OPTION = "@openrig-pin-focused-client";

/** Runs one tmux command against the seat's server, returning its stdout. */
export type TmuxRun = (args: string[]) => Promise<string>;

export interface SeatPinTile {
  /** The client tmux names it by (a terminal device for a local tile). */
  name: string;
  pid: number | null;
  /** The client terminal's cells, or null when tmux reports no readable size. */
  width: number | null;
  height: number | null;
  readOnly: boolean;
  flags: string;
  /** Writable, not ignore-size, attached to this seat, size readable, and the seat's status-line
   *  count readable: the tiles whose sizes may be compared with the pin. */
  comparable: boolean;
  /** The comparable size (the client's cells less the seat's status lines), or null when not comparable. */
  size: { width: number; height: number } | null;
}

export interface SeatPinRead {
  session: string;
  window: string;
  /** The recorded pin (both options set and window-size manual), or null when there is none. */
  pin: { width: number; height: number } | null;
  /** The window's current size, which is the focused tile's while one has focus. */
  windowSize: { width: number; height: number } | null;
  windowSizeMode: string;
  /** manual with no pin record: someone fixed this window's size by hand, and it is left alone. */
  handFixed: boolean;
  /** A temporary window pin (a readable capture's, `window-pin.ts`) holds the window. */
  holderActive: boolean;
  /** The client the focus hook fitted the window to, or null. */
  focusedClient: string | null;
  statusLines: number | null;
  tiles: SeatPinTile[];
}

/** A seat's status-line count by the tile shell's own rule (tile-attach `pin()`): `off` is 0,
 *  `on` is 1, anything else is its numeric value. Null when the value is not one of those, so
 *  the caller treats the tiles' comparable sizes as unreadable rather than guessing. */
export function statusLineCount(status: string): number | null {
  if (status === "off") return 0;
  if (status === "on") return 1;
  if (/^\d+$/.test(status)) return Number(status);
  return null;
}

/** The drift state of one seat's pin, from the pin and the comparable tiles' DISTINCT sizes:
 *  one size equal to the pin is in-sync, one different is drift, two or more is ambiguous (never
 *  picking one), and none is unknown. Several tiles of the same size count as one size. */
export function pinDriftState(
  pin: { width: number; height: number } | null,
  sizes: Array<{ width: number; height: number }>,
): "in-sync" | "drift" | "ambiguous" | "unknown" {
  const distinct = new Set(sizes.map(({ width, height }) => `${width}x${height}`));
  if (distinct.size > 1) return "ambiguous";
  if (distinct.size === 0) return "unknown";
  if (!pin) return "unknown";
  return distinct.has(`${pin.width}x${pin.height}`) ? "in-sync" : "drift";
}

/** Read one seat's pin record, window facts and attached tiles. Null when the session or its
 *  server cannot be read. Read-only: one display-message and one list-clients. */
export async function readSeatPin(runTmux: TmuxRun, session: string): Promise<SeatPinRead | null> {
  // Values that can be empty carry a letter before them, so an empty one cannot shift the fields.
  let out: string;
  try {
    out = await runTmux(["display-message", "-p", "-t", `=${session}:`,
      `#{window_id} #{window_width} #{window_height} #{window-size} #{status} p#{${SEAT_PIN_WIDTH_OPTION}} q#{${SEAT_PIN_HEIGHT_OPTION}} r#{${WINDOW_SIZE_PRIOR_OPTION}} c#{${PIN_FOCUS_OPTION}}`]);
  } catch {
    return null;
  }
  const fields = out.trim().split(" ");
  if (fields.length !== 9) return null;
  const [window, ww, wh, ws, st, pw, ph, prior, focused] = fields as [string, string, string, string, string, string, string, string, string];
  const number = (value: string): number | null => (/^\d+$/.test(value) ? Number(value) : null);
  const windowWidth = number(ww);
  const windowHeight = number(wh);
  const pinWidth = pw.startsWith("p") ? number(pw.slice(1)) : null;
  const pinHeight = ph.startsWith("q") ? number(ph.slice(1)) : null;
  const priorValue = prior.startsWith("r") ? prior.slice(1) : "";
  const focusedValue = focused.startsWith("c") ? focused.slice(1) : "";
  const statusLines = statusLineCount(st);
  const hasPin = ws === "manual" && pinWidth !== null && pinHeight !== null;
  let clients: TmuxClientSize[] = [];
  try {
    clients = parseLines(await runTmux(["list-clients", "-F", CLIENT_SIZE_FORMAT]), parseClientSizeLine)
      .filter((client) => client.session === session);
  } catch {
    clients = [];
  }
  const tiles: SeatPinTile[] = clients.map((client) => {
    const comparable = !client.readOnly && !client.flags.split(",").includes("ignore-size")
      && client.width !== null && client.height !== null && statusLines !== null
      && client.height > statusLines;
    return {
      name: client.name,
      pid: client.pid,
      width: client.width,
      height: client.height,
      readOnly: client.readOnly,
      flags: client.flags,
      comparable,
      size: comparable && client.width !== null && client.height !== null
        ? { width: client.width, height: client.height - statusLines! }
        : null,
    };
  });
  return {
    session,
    window,
    pin: hasPin ? { width: pinWidth!, height: pinHeight! } : null,
    windowSize: windowWidth !== null && windowHeight !== null ? { width: windowWidth, height: windowHeight } : null,
    windowSizeMode: ws,
    handFixed: ws === "manual" && pinWidth === null,
    holderActive: priorValue !== "",
    focusedClient: focusedValue !== "" ? focusedValue : null,
    statusLines,
    tiles,
  };
}
