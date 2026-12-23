// The seat's recorded size pin and the sizes of the tiles attached to it, read
// strictly read-only (one list-windows, one list-clients per status), so drift
// can be REPORTED without anything being resized. The recorded pin is compared
// with the tiles' comparable sizes, never with the window's current size,
// which is legitimately the focused tile's size while a tile has focus.
import { SEAT_PIN_HEIGHT_OPTION, SEAT_PIN_WIDTH_OPTION } from "./tile-attach.js";
import { WINDOW_SIZE_PRIOR_OPTION } from "../../terminal/window-pin.js";
import { type TmuxClientSize } from "../../adapters/tmux.js";

/** The tile shell's record of which client currently holds the fit (`tile-attach.ts`). */
const PIN_FOCUS_OPTION = "@openrig-pin-focused-client";

/** One `list-windows -a -F` line: every field a pinned seat's drift state needs. Empty options
 *  read as empty fields. The trailing `session_id` is the instance identity: a session recreated
 *  under the same name gets a new one, so the client snapshot and the window read stay tied to
 *  the same instance or the state reads unknown. */
export const WINDOW_PIN_FORMAT = [
  "#{session_name}",
  "#{window_id}",
  "#{window_width}",
  "#{window_height}",
  "#{window-size}",
  "#{status}",
  `#{${SEAT_PIN_WIDTH_OPTION}}`,
  `#{${SEAT_PIN_HEIGHT_OPTION}}`,
  `#{${WINDOW_SIZE_PRIOR_OPTION}}`,
  `#{${PIN_FOCUS_OPTION}}`,
  "#{session_id}",
  // The server's pid: a restarted tmux server reuses $N session ids, so only the server
  // instance tells a window on the new server apart from a client snapshot on the old one.
  "#{pid}",
].join("|");

export interface SeatWindowPin {
  session: string;
  /** The session instance's unique id: same name, new instance, different id. */
  sessionId: string;
  /** The tmux server's pid: with sessionId, the full instance identity (a restart reuses $N). */
  serverPid: string;
  window: string;
  windowSize: { width: number; height: number } | null;
  windowSizeMode: string;
  /** The recorded pin (both options set and window-size manual), or null when there is none. */
  pin: { width: number; height: number } | null;
  /** manual with no pin record: someone fixed this window's size by hand, and it is left alone. */
  handFixed: boolean;
  /** A temporary window pin (a readable capture's, `window-pin.ts`) holds the window. */
  holderActive: boolean;
  /** The client the focus hook fitted the window to, or null. */
  focusedClient: string | null;
  statusLines: number | null;
}

export function parseWindowPinLine(line: string): SeatWindowPin | null {
  const parts = line.split("|");
  if (parts.length < 12) return null;
  // A session name may itself contain separators (session-name.ts permits them), so the
  // eleven trailing metadata fields are fixed and everything before them is the session.
  const session = parts.slice(0, -11).join("|");
  const [window, ww, wh, ws, st, pw, ph, prior, focused, sessionId, serverPid] = parts.slice(-11) as [string, string, string, string, string, string, string, string, string, string, string];
  if (session === "" || window === "" || sessionId === "" || serverPid === "") return null;
  const number = (value: string): number | null => (/^\d+$/.test(value) ? Number(value) : null);
  const windowWidth = number(ww);
  const windowHeight = number(wh);
  const pinWidth = number(pw);
  const pinHeight = number(ph);
  const hasPin = ws === "manual" && pinWidth !== null && pinHeight !== null;
  return {
    session,
    sessionId,
    serverPid,
    window,
    windowSize: windowWidth !== null && windowHeight !== null ? { width: windowWidth, height: windowHeight } : null,
    windowSizeMode: ws,
    pin: hasPin ? { width: pinWidth!, height: pinHeight! } : null,
    // A temporary pin (@openrig-window-size-prior, a readable capture's or a fixed-geometry
    // browser terminal's) holds the window without a seat pin: that is not a hand fix.
    handFixed: ws === "manual" && pinWidth === null && prior === "",
    holderActive: prior !== "",
    focusedClient: focused !== "" ? focused : null,
    statusLines: statusLineCount(st),
  };
}

export interface SeatPinTile {
  name: string;
  pid: number | null;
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

/** One seat's tiles from the single client snapshot: the comparable sizes stay consistent across
 *  every seat because they all read the same sample. */
export function seatTiles(clients: readonly TmuxClientSize[], statusLines: number | null): SeatPinTile[] {
  return clients.map((client) => {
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
}
