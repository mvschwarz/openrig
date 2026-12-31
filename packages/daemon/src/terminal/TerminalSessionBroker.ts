import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { TmuxResult, TmuxCursorPosition, TmuxScreenState, SessionProbe } from "../adapters/tmux.js";
import { newPinHolder, readPinSizing, recordPin, releasePin, WINDOW_SIZE_PRIOR_OPTION, withWindowPin } from "./window-pin.js";
import { unpinTileWindow } from "../domain/terminal/tile-attach.js";
import { CLAUDE_TRY_SUGGESTION, classifyPaneActivity, classifyStyledFrame, screenWithoutPromptSuggestion } from "../domain/session-transport.js";
import { COLLAPSED_PASTE, composerRegion, QUEUED_PLACEHOLDER } from "../domain/startup-submission-evidence.js";

// OPR.0.4.0.38 - real-terminal session broker.
//
// The product invariant from the founder is: NO LIVE TERMINAL LIES. A live
// terminal surface must show the true session state and report honestly when a
// session dies - never a silently stale "live" pane.
//
// Before this slice, every WebSocket connection opened its OWN tmux pipe-pane
// for the same session (the per-connection bug): a second viewer of one seat
// fought the first for output. The broker fixes that: ONE tmux pipe per
// session, MANY subscribers, output fanned out to all, each subscriber seeded
// with a cursor-safe snapshot of the current screen on attach, optional fixed geometry,
// honest session-death reporting to ALL subscribers,
// and full cleanup when the last subscriber leaves.

const PIPE_PANE_POLL_MS = 50;
const MAX_OUTPUT_BUFFER = 64 * 1024;
const DEFAULT_LIVENESS_MS = 2000;
/** Upper bound on a viewer's scroll-back offset in lines; tmux returns no more than its history anyway. */
const MAX_SCROLL_OFFSET = 1_000_000;
/** After the pane's size changes, each live viewer gets the screen again once the agent's redraw is over: at least RESEED_AFTER_RESIZE_MS
 *  after the last size change, with no output for RESEED_QUIET_MS (a capture taken while the agent still writes would leave out what it
 *  writes during the repaint), and at the latest RESEED_MAX_WAIT_MS after the first change, for an agent that never goes quiet. */
const RESEED_AFTER_RESIZE_MS = 300;
const RESEED_QUIET_MS = 150;
const RESEED_MAX_WAIT_MS = 3000;
/** How far back Find reads, in lines above the live screen (the found frame says how many it really searched). */
export const FIND_LINES = 10_000;
/** Escape sequences (CSI, OSC, and the two-byte ones) taken out of a captured line before Find matches it, so colour never splits a word. */
const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

/**
 * Bounded size of the broker-owned recent-output history ring (AC-5 / FR-4).
 * Mirrors the 64KB per-read tail sizing: a session-level window of recent
 * output, replayed to late subscribers so they share the scrollback the
 * earlier subscribers have - NOT per-xterm local. Bounded so a long-lived
 * session never accumulates unbounded memory.
 */
const MAX_HISTORY_BYTES = 64 * 1024;

/**
 * Browser rendering grid and explicit fixed-geometry opt-in size. The default broker does not resize the
 * agent PTY; native clients control it. Keep these browser grid values in sync with LIVE_TERMINAL_COLS/ROWS
 * in packages/ui/src/terminal/terminal-geometry.ts. This does not make the browser a native sizing client.
 */
export const CANONICAL_COLS = 90;
export const CANONICAL_ROWS = 27;

/** A connected viewer of one broker. The route adapts a WebSocket to this. */
export interface TerminalSubscriber {
  send(data: string): void;
  close(code: number, reason: string): void;
  /** Present only for a viewer that asked for the pane's size: told the columns and rows when it joins and whenever
   *  they change. It is told, never asked (FR-7). */
  geometry?(cols: number, rows: number): void;
  /** Present only for a viewer that asked for geometry: who holds "Fit to my phone" now (null: nobody) and whether it's this
   *  viewer. Told on every change. */
  fit?(holder: string | null, you: boolean, why?: string): void;
  /** Present only for a viewer that asked for geometry: a composer submit from this viewer that didn't go, and why: choice_waiting
   *  (a menu on the screen), draft_waiting (text already in the input box), words_changed (other text joined the words) or any other
   *  failure's code. `staged`: the words are already at the prompt, without Enter. `id`: the submit's own id, when it sent one. */
  refused?(why: string, o?: { staged?: boolean; id?: string }): void;
  /** Present only for a viewer that asked for geometry: where its scroll-back landed, in lines above the live bottom (0: live again), and
   *  whether that's the top of the history, so a page counting wheel turns can't run past what there is. */
  scrolled?(offset: number, top: boolean): void;
  /** Present only for a viewer that asked for geometry: what its Find found. total: matching lines (0: none); index: which one it's on,
   *  newest first; offset: where its view now sits, in lines above the live bottom; row: the match's row in that view (-1: none);
   *  searched: how many lines were read (0: the pane couldn't be read); text and asked: the words and index this answers, so a page can tell
   *  an answer to an earlier Find from the latest. */
  found?(result: { total: number; index: number; offset: number; row: number; searched: number; text: string; asked: number }): void;
}

/** The reasons the daemon's own screen reader gives for a menu waiting on the person: a question's choices, a permission, a hook's
 *  trust gate. Enter there picks an option. */
const MENU_REASONS = new Set(["selection_prompt", "permission_prompt", "hook_trust_gate"]);
/** How long a composer submit waits for its words to show in the input box before judging them: up to STAGED_READS reads, STAGED_READ_MS
 *  apart. A box that stays empty that long gets its Enter (nothing joined the words); only other text holds it back. */
const STAGED_READS = 8, STAGED_READ_MS = 40;
/** Seconds after a client attaches before its activity counts as someone typing in it (takesSize). */
const ATTACH_QUIET_S = 2;
/** An input box holding only what the composer's picture put there: Claude's "[Image #N]" (one or more), or one image file's path. Matched
 *  on composerRegion's body, which has its spaces removed. */
const PICTURE_ONLY = /^(?:(?:\[Image#\d+\])+|\/\S+\.(?:png|jpe?g|gif|webp))$/i;
/** How many pictures a picture-only input box holds: Claude's "[Image #N]" labels, or picture paths run together. */
const picturesIn = (body: string): number =>
  body.match(/\[Image#\d+\]/gi)?.length ?? body.match(/\.(?:png|jpe?g|gif|webp)(?=\/|$)/gi)?.length ?? 0;
/** Whether a native client takes the size from the current fit (option A): it gains focus, or its person types in it, after the fit began.
 *  With tmux's focus-events on, only a client focused now: a terminal that loses focus (a screen locking, another app or tile clicked)
 *  also bumps its activity (tmux reads the focus-out it reports), and must not take the size. A client that was focused when the fit
 *  began takes it only on activity after that. A client that attached after the fit began takes it only on activity at least
 *  ATTACH_QUIET_S after it attached: attaching makes activity of its own (the terminal answering tmux's queries), and a tile restarting
 *  isn't anyone typing. With focus-events off, no client is ever focused and none reports focus-outs, so activity alone says typing. */
export function takesSize(c: { name: string; focused: boolean; activity: number; created?: number; focusEvents?: boolean },
  seen: { at: number; focused: Set<string>; present: Set<string> | null }): boolean {
  const attachedSince = seen.present !== null && !seen.present.has(c.name);
  const typed = attachedSince ? c.activity >= (c.created ?? 0) + ATTACH_QUIET_S && c.activity > seen.at : c.activity > seen.at;
  if (c.focusEvents === false) return typed;
  if (!c.focused) return false;
  return attachedSince ? typed : (!seen.focused.has(c.name) || typed);
}
/** Whether a failed send-keys was refused before it typed anything: tmux's read-only-client refusal, or an input guard's own refusal code.
 *  Not a timeout, a session that's gone, or an error tmux didn't explain ("unknown"), which may have typed the keys. */
export function refusedBeforeTyping(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (/client is read-only/i.test(String(message ?? ""))) return true;
  return typeof code === "string" && code !== "unknown" && code !== "session_not_found" && !/time(?:d)?_?out/i.test(code)
    && !/timed out/i.test(String(message ?? ""));
}
/** One typed character: a single code point, not a control character (Studio sends each keystroke this way; term-socket.mjs frameFor). */
const TYPED_CHAR = /^[^\u0000-\u001f\u007f]$/u;

/**
 * The subset of TmuxAdapter the broker drives. Declared structurally so the
 * broker is unit-testable with a plain mock; the real TmuxAdapter satisfies it.
 */
export interface BrokerTmux {
  readonly isNativeWindows?: boolean;
  humanInput?<T>(name: string, fn: () => Promise<T>): Promise<T>;
  hasSession(name: string): Promise<boolean>;
  /** Whether a pane (`%N`) or window (`@N`) still exists, classified as probeSession classifies a session. With `server`,
   *  only that server can answer `absent`. */
  probeTarget?(target: string, server?: { pid: string; start: string }): Promise<SessionProbe>;
  /** The panes of the session's current window, so the broker can name the pane its pipe runs on. When it's offered and
   *  names no active pane, a later stop can't be verified. Without it (other embedders), the pipe is targeted by session. */
  listPanes?(target: string): Promise<Array<{ id: string; active: boolean }>>;
  /** The tmux server a pane is on (pid and start time). A replaced server reuses pane ids for other sessions' panes, so
   *  the pipe's stop is held to this server. Missing or null: the pane counts as unnamed. */
  paneTerminal?(pane: string): Promise<{ server: { pid: string; start: string } } | null>;
  setWindowOption(name: string, option: string, value: string): Promise<TmuxResult>;
  /** The window's own value (null: none set, so it inherits; undefined: unreadable). */
  getWindowLocalOption?(name: string, option: string): Promise<string | null | undefined>;
  /** The window a session name (its current window) or `@N` names: its immutable id and one of its user options ("" when
   *  unset); null: unreadable. */
  readWindow?(target: string, userOption: string): Promise<{ id: string; userOption: string } | null>;
  restoreWindowOption?(name: string, option: string, value: string | null): Promise<TmuxResult>;
  resizeWindow(name: string, cols: number, rows: number): Promise<TmuxResult>;
  startPipePane(name: string, outputPath: string): Promise<TmuxResult>;
  /** With `server`, tmux stops the pipe only while that server holds the pane, in one command. */
  stopPipePane(name: string, server?: { pid: string; start: string }): Promise<TmuxResult>;
  sendKeys(name: string, keys: string[]): Promise<TmuxResult>;
  sendText(name: string, text: string): Promise<TmuxResult>;
  capturePaneScreen(name: string, opts?: { escapeSequences?: boolean; alternate?: boolean }): Promise<string | null>;
  getPaneCursorPosition(name: string): Promise<TmuxCursorPosition | null>;
  /** The state a capture doesn't carry (scroll region, hidden cursor, alternate screen). Without it, a viewer is seeded with the screen only. */
  getPaneScreenState?(name: string): Promise<TmuxScreenState | null>;
  /** Capture the last `lines` lines INCLUDING scrollback history (tmux
   *  capture-pane -S -lines). Used for the per-subscriber scroll-back window. */
  capturePaneContent(name: string, lines: number, opts?: { escapeSequences?: boolean }): Promise<string | null>;
  /** Leave the pane's mode (copy mode), so keys reach the program again. */
  cancelPaneMode?(name: string): Promise<TmuxResult>;
  /** The session's clients as sizing sees them (TmuxAdapter listSizingClients). Without it, a fit is never handed to a native client. */
  listSizingClients?(session: string): Promise<Array<{ name: string; focused: boolean; activity: number; created?: number; focusEvents?: boolean; width: number; height: number; control: boolean; readonly: boolean; ignoreSize: boolean }> | null>;
}

export interface BrokerOptions {
  /** Explicit web fixed-geometry opt-in. Default false; native clients otherwise own the PTY size. */
  fixedGeometry?: boolean | (() => boolean);
  /** File-tail poll interval (ms). Default 50. */
  pollMs?: number;
  /** Session-liveness probe interval (ms). Default 2000. */
  livenessMs?: number;
  /** Who sizes the agent: "lease" (default): every resize goes through the fit lease, a native client (a Herdr tile, a person's own
   *  attach) taking it by focus or typing; "latest": tmux's own latest-client rule for native clients, the lease for Studio only. */
  sizing?: "lease" | "latest" | (() => "lease" | "latest");
  /** Canonical pane width. Default CANONICAL_COLS (90). */
  cols?: number;
  /** Canonical pane height. Default CANONICAL_ROWS (27). */
  rows?: number;
  /** Bounded size of the recent-output history ring in bytes. Default 64KB. */
  maxHistoryBytes?: number;
  /** "Fit to my phone" (FR-7's one exception): how long a fit lasts without a renewal, and how long without input from
   *  its holder before it's given back. Defaults 12 s and 10 minutes. */
  fitLeaseMs?: number;
  fitIdleMs?: number;
  /** Called when the broker has no remaining subscribers (or open failed). */
  onEmpty?: (sessionName: string) => void;
  /** Report an owned resource cleanup failure (or its later verified success) to the daemon registry. */
  onCleanup?: (resource: string, error: Error | null) => void;
  /** The registry's session input sequence, shared with HTTP image writes even when no viewer is attached. */
  sequenceInput?: (op: () => Promise<void>) => Promise<void>;
}

/** The smallest and largest pane a fit asks for (a phone is about 40-60 columns; a tablet more). */
export const FIT_MIN_COLS = 20, FIT_MAX_COLS = 300, FIT_MIN_ROWS = 5, FIT_MAX_ROWS = 200;
/** A window user option a fit writes beside the pin record: the pane's size from before the fit ("<cols>x<rows>"). A fit whose
 *  daemon crashed leaves the window pinned at the phone's size with nobody to put it back; the next fit on that window reads this, so
 *  its own give-back restores the real size, not the phone's. Cleared when a fit gives the size back. */
export const FIT_BEFORE_OPTION = "@openrig-fit-before";
function parseFitSize(v: string | null | undefined): { width: number; height: number } | null {
  const m = /^(\d{1,4})x(\d{1,4})$/.exec(String(v ?? "").trim());
  return m && Number(m[1]) > 0 && Number(m[2]) > 0 ? { width: Number(m[1]), height: Number(m[2]) } : null;
}
export const DEFAULT_FIT_LEASE_MS = 12_000, DEFAULT_FIT_IDLE_MS = 10 * 60_000;   // 12 s: four 3 s renewals, so a lossy phone network losing two or three doesn't flip the width

/** Client-driven input. There is deliberately NO resize message (FR-7); "Fit to my phone" is its own request (fitTo). */
export type TerminalInputMessage =
  | { type: "keys"; keys: string[] }
  | { type: "text"; text: string; submit?: boolean; pictures?: number };   // submit: Enter after the words, only once they were written;
  // pictures: how many pictures already at the prompt this submit covers (the composer's count when Send was pressed)

/** ANSI 1-based absolute cursor move (terminal coords are 1-based; tmux is 0-based). */
export function cursorPositionEscape(x: number, y: number): string {
  return `\x1b[${y + 1};${x + 1}H`;
}

/**
 * Build the cursor-safe seed escape sequence for a captured screen. Each row is
 * painted with an ABSOLUTE cursor move so the client renders the screen at the
 * exact same rows tmux has it - never a relative append that drifts as content
 * scrolls. Normalizes CRLF, drops one trailing print newline, and (when a pane
 * height is known and the capture is taller) keeps only the last `height` rows.
 * SGR carries across captured rows. Replay skipped rows' SGR, and reset only at the paint boundaries.
 */
export function screenSnapshotEscape(
  snapshot: string,
  cursor: { x: number; y: number; height?: number } | null,
  priorRows = "",
  screen: { state: TmuxScreenState; main?: string | null } | null = null,
): string {
  const paint = (captured: string, height?: number) => {
    const normalized = captured.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const rows = (normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized).split("\n");
    const firstRow = height ? Math.max(0, rows.length - height) : 0;
    const priorStyle = `${priorRows}\n${rows.slice(0, firstRow).join("\n")}`.match(/\x1b\[[0-9;:]*m/g)?.join("") ?? "";
    return `\x1b[2J${priorStyle}${rows.slice(firstRow).map((row, index) => `\x1b[${index + 1};1H${row}`).join("")}\x1b[0m`;
  };
  if (!screen || !cursor) return `\x1b[0m${paint(snapshot, cursor?.height)}${cursor ? cursorPositionEscape(cursor.x, cursor.y) : "\x1b[H"}`;
  // With the pane's state: start from plain modes (the main screen, no scroll region, no origin or insert mode, wrapping on), whatever this
  // viewer last saw. A program on the alternate screen gets the main screen saved behind it first, so leaving it shows what tmux shows.
  // Then the screen, then the program's modes, then the cursor (inside the region when origin mode is on) and whether it shows.
  const { state, main } = screen;
  const height = cursor.height ?? state.region.bottom + 1;
  const behind = state.alternate
    ? `${main != null ? paint(main, height) : "\x1b[2J"}${cursorPositionEscape(state.alternate.x, state.alternate.y)}\x1b[?1049h`
    : "";
  const full = state.region.top === 0 && state.region.bottom >= height - 1;
  const modes = `${full ? "" : `\x1b[${state.region.top + 1};${state.region.bottom + 1}r`}${state.origin ? "\x1b[?6h" : ""}`
    + `${state.wrap ? "" : "\x1b[?7l"}${state.insert ? "\x1b[4h" : ""}`;
  const y = state.origin ? Math.max(0, cursor.y - state.region.top) : cursor.y;
  return `\x1b[0m\x1b[?1049l\x1b[r\x1b[?6l\x1b[?7h\x1b[4l${behind}${paint(snapshot, cursor.height)}${modes}`
    + `${cursorPositionEscape(cursor.x, y)}${state.hidden ? "\x1b[?25l" : "\x1b[?25h"}`;
}

/** The pane's state and, on the alternate screen, the main screen behind it: null when the adapter can't say (seed the screen only). */
async function readScreenState(tmux: Pick<BrokerTmux, "getPaneScreenState" | "capturePaneScreen">, name: string):
  Promise<{ state: TmuxScreenState; main: string | null } | null> {
  const state = await tmux.getPaneScreenState?.(name).catch(() => null) ?? null;
  if (!state) return null;
  const main = state.alternate ? await tmux.capturePaneScreen(name, { escapeSequences: true, alternate: true }).catch(() => null) : null;
  return { state, main };
}

/**
 * Raw pipe output from a full-screen TUI is a repaint stream, not durable
 * scrollback. Replaying cursor-addressed history into a fresh xterm before the
 * current snapshot causes stale prompt/status rows to appear above or under the
 * real screen. Preserve the AC-5 shared-history behavior for plain line output
 * (and simple SGR color), but skip history that contains cursor movement,
 * erase, alternate-screen, OSC, or carriage-return repaint semantics.
 */
export function isSafeHistoryReplay(data: string): boolean {
  if (!data) return false;
  if (/\r(?!\n)/.test(data)) return false;

  const escapePattern = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[\(\)][ -~]|[@-Z\\-_])/g;
  let match: RegExpExecArray | null;
  while ((match = escapePattern.exec(data)) !== null) {
    const sequence = match[0];
    const final = sequence.at(-1);
    if (final !== "m") return false;
  }
  return true;
}

/**
 * One broker per live tmux session. Owns a single pipe-pane and fans its output
 * out to every attached subscriber.
 */
export class TerminalSessionBroker {
  readonly sessionName: string;
  private readonly tmux: BrokerTmux;
  private readonly pollMs: number;
  private readonly livenessMs: number;
  private readonly sizingOpt: "lease" | "latest" | (() => "lease" | "latest");
  /** The sizing setting as last read: kept while a read fails, and said once per run of failed reads. */
  private sizingLast: "lease" | "latest" = "lease";
  private sizingReadFailed = false;
  /** When the current fit began (tmux's seconds), which native clients had focus then, and which were attached (null: not read). */
  private fitSeen: { at: number; focused: Set<string>; present: Set<string> | null } | null = null;
  /** A native client the fit was handed to, named to viewers until it lets go (loses focus or leaves). */
  private external: { label: string; client: string } | null = null;
  private sizingBusy = false;
  private readonly cols: number;
  private readonly rows: number;
  private readonly maxHistoryBytes: number;
  private readonly onEmpty?: (sessionName: string) => void;

  private readonly subscribers = new Set<TerminalSubscriber>();
  // Attaches that have started and not finished (awaiting the open or the seed). Each counts as a viewer for the
  // last-viewer teardown, so a viewer leaving while another is still attaching doesn't tear the broker down under it.
  private attaching = 0;
  // OPR.0.4.0.39: per-subscriber scroll-back offset (lines above the live bottom).
  // 0/absent = live. A scrolled subscriber is PAINTED a tmux history window and is
  // SKIPPED by the live fanout (so live output doesn't yank it back); read-only on
  // the pane (capture-pane), so every viewer scrolls independently and nobody else's
  // live view is disturbed (multi-subscriber-safe scrollback - vs pane-global copy-mode).
  private readonly scrollOffsets = new Map<TerminalSubscriber, number>();
  // The latest scroll each subscriber asked for. A scroll whose capture finishes after a newer one started neither paints
  // nor changes the offset, so a late capture can't paint over the newer state. The numbers come from one broker-wide
  // counter, so a subscriber that detaches and attaches again never gets a number an older scroll still holds.
  private readonly scrollSeq = new Map<TerminalSubscriber, number>();
  private scrollCount = 0;
  // The pane size each opted-in subscriber was last told ("<cols>x<rows>") and the read it came from, so a size is sent
  // only when it changes, and never from a read older than the one that told it.
  private readonly sentGeometry = new Map<TerminalSubscriber, { key: string; read: number }>();
  private geometryReads = 0;
  private geometryReadInFlight = false;
  // A size read asked for while one was running (a fit's read during a liveness tick's): it runs again when that one ends.
  private geometryReadAgain = false;
  // A pending repaint of every live viewer after a size change: its timer, when it may land (each size change moves that on), and the
  // latest it waits for the output to go quiet. lastOutputAt: when the pane last wrote anything.
  private reseedTimer: ReturnType<typeof setTimeout> | null = null;
  private reseedDue = 0;
  private reseedDeadline = 0;
  // The repaint now pending is the one follow-up a repaint forced by the deadline gets (no chain of them for an agent that never goes quiet).
  private reseedFollowUp = false;
  private lastOutputAt = 0;
  // Broker-owned recent-output ring (AC-5): raw fanned-out bytes, bounded,
  // replayed to late subscribers so their scrollback matches the earlier ones.
  private history: string[] = [];
  private historyBytes = 0;
  private outputPath: string | null = null;
  private pipeActive = false;
  // The pane the pipe runs on (`%N`), read when it starts. The pipe is stopped there, and proved gone there: the pane can
  // outlive this session when its window is linked into another one. Null when it couldn't be read.
  private pipePane: string | null = null;
  // The tmux server the pane was named on, set exactly when pipePane is.
  private pipeServer: { pid: string; start: string } | null = null;
  // True when the pane read was available and failed to name one. The pipe then starts on the session's active pane,
  // which can change before it's stopped, so a stop by session can't show the pipe's own pane stopped.
  private pipePaneUnknown = false;
  private tailInterval: ReturnType<typeof setInterval> | null = null;
  /** Reads the output file as soon as tmux writes to it (pollMs stays as the backstop): typed characters echo without waiting out a poll. */
  private tailWatcher: fs.FSWatcher | null = null;
  /** Typed characters waiting for their turn to go together (input): the batch still open to more. */
  private keyBatch: { keys: string[]; done: Promise<void> } | null = null;
  /** The pane was in a mode (copy mode) at the last size read: the next typed key leaves it first. */
  private paneInMode = false;
  private tailReadQueued = false;
  private livenessInterval: ReturnType<typeof setInterval> | null = null;
  private lastSize = 0;
  private outputDecoder = new StringDecoder("utf8");
  private inputQueue: Promise<void> = Promise.resolve();
  private readonly sequenceInput?: (op: () => Promise<void>) => Promise<void>;
  // Native Windows: counts failed texts. Input that took an earlier count is cancelled (see input).
  private failedTexts = 0;
  // Singleflight the pipe-open as a shared promise so EVERY concurrent attach
  // awaits the SAME open result before it seeds/adds (a bare boolean would let a
  // later attach add itself before the open result is known, then never be
  // closed if the open fails). Null until the first attach starts the open.
  private openPromise: Promise<{ ok: true } | { ok: false; code: number; reason: string }> | null = null;
  private tailStarted = false;
  private torndown = false;
  private teardownPromise: Promise<void> | null = null;
  private readonly onCleanup?: BrokerOptions["onCleanup"];
  // The honest close reason a subscriber should get if it resumes (after an
  // async open/seed) to find the broker already torn down. Set on every
  // teardown path so a late/racing attach never goes silently live.
  private lastClose: { code: number; reason: string } | null = null;
  // The window this broker pinned, by its immutable id, and listed itself as a holder of. When the last live holder lets
  // go, the window gets back its own `window-size`, so native clients (Herdr, attach) size it again. Null: nothing held.
  private pinnedWindow: string | null = null;
  // "Fit to my phone" (FR-7's one exception). One holder at a time: the
  // viewer that last asked. Its size is held on a lease the holder renews while it types; a missed renewal, the holder
  // leaving Type (an explicit release), idling or disconnecting gives the size back. Every change bumps fitGen, so a stale
  // release, timer or renewal from an earlier holder never undoes a newer holder's width.
  // before: the pane's size when this pin began, put back at the give-back (as a readable capture does), since tmux doesn't
  // resize a window with no client attached when its window-size comes back.
  private fit: { sub: TerminalSubscriber; label: string; gen: number; holder: string; window: string; before: { width: number; height: number } | null; size: { cols: number; rows: number }; timer: ReturnType<typeof setTimeout> | null; lastInputAt: number } | null = null;
  private fitGen = 0;
  /** The newest fit request still being made (fitTo before it holds the fit): its viewer letting go cancels it. */
  private fitPending: { sub: TerminalSubscriber; gen: number } | null = null;
  private readonly fitLeaseMs: number;
  private readonly fitIdleMs: number;
  private readonly fixedGeometry: boolean;
  private readonly holder = newPinHolder();

  constructor(sessionName: string, tmux: BrokerTmux, opts: BrokerOptions = {}) {
    this.sessionName = sessionName;
    this.tmux = tmux;
    this.pollMs = opts.pollMs ?? PIPE_PANE_POLL_MS;
    this.livenessMs = opts.livenessMs ?? DEFAULT_LIVENESS_MS;
    this.sizingOpt = opts.sizing ?? "lease";
    this.cols = opts.cols ?? CANONICAL_COLS;
    this.rows = opts.rows ?? CANONICAL_ROWS;
    this.fixedGeometry = typeof opts.fixedGeometry === "function" ? opts.fixedGeometry() : opts.fixedGeometry === true;
    this.maxHistoryBytes = opts.maxHistoryBytes ?? MAX_HISTORY_BYTES;
    this.fitLeaseMs = opts.fitLeaseMs ?? DEFAULT_FIT_LEASE_MS;
    this.fitIdleMs = opts.fitIdleMs ?? DEFAULT_FIT_IDLE_MS;
    this.onEmpty = opts.onEmpty;
    this.onCleanup = opts.onCleanup;
    this.sequenceInput = opts.sequenceInput;
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  /** Current size of the broker-owned history ring in bytes (bounded). */
  get historyByteLength(): number {
    return this.historyBytes;
  }

  /** The session-scoped pipe output file (one per session). Null until open. */
  get pipeOutputPath(): string | null {
    return this.outputPath;
  }

  get isTorndown(): boolean {
    return this.torndown;
  }

  get teardownComplete(): Promise<void> {
    return this.teardownPromise ?? Promise.resolve();
  }

  /**
   * Attach a subscriber. The FIRST subscriber stands up the single pipe-pane
   * (fixed geometry, one outputPath, tail + liveness). Every subscriber - first
   * or later - is seeded with the current screen BEFORE it joins the fanout, so
   * it sees coherent state immediately and does not depend on a resize message.
   * While it's in flight it counts as a viewer: the last other viewer leaving
   * then leaves the broker up for it, and the last of the two to finish tears down.
   */
  async attach(sub: TerminalSubscriber): Promise<void> {
    if (this.torndown) {
      this.closeTorndown(sub);
      return;
    }
    this.attaching += 1;
    try {
      await this.attachInFlight(sub);
    } finally {
      this.attaching -= 1;
      if (this.subscribers.size === 0 && this.attaching === 0) void this.teardown();
    }
  }

  private async attachInFlight(sub: TerminalSubscriber): Promise<void> {
    // Start the single pipe-open exactly once; every concurrent attach awaits
    // the SAME result before it seeds/adds.
    if (!this.openPromise) {
      // A window an earlier release's Herdr tile left pinned (manual, nobody holding it) gets its own sizing back as Studio opens it.
      this.openPromise = (async () => { await unpinTileWindow(this.tmux, this.sessionName).catch(() => false); return this.openPipe(); })();
    }
    const open = await this.openPromise;

    // The broker may have been torn down while we awaited - a co-waiter's open
    // failed, or the session died. Close this subscriber HONESTLY; never leave a
    // live-looking subscriber on a dead broker (the no-live-terminal-lies rule).
    if (this.torndown) {
      this.closeTorndown(sub);
      return;
    }

    if (!open.ok) {
      // Open failed: remember the reason and tear down ONCE, then close THIS
      // subscriber. Every co-waiter takes a torndown branch and closes with the
      // same remembered reason - none is left live.
      this.lastClose = { code: open.code, reason: open.reason };
      this.torndown = true;
      this.teardownResources();
      this.teardownPromise = (async () => {
        await this.restoreWindowSize();
        this.onEmpty?.(this.sessionName);
      })();
      await this.teardownPromise;
      sub.close(open.code, open.reason);
      return;
    }

    // Open succeeded: seed this subscriber (ring replay + current screen) BEFORE
    // it joins the fanout.
    await this.seed(sub);
    // RECHECK after the async seed: liveness/dispose may have torn the broker
    // down while the capture was pending. Never add a subscriber to a dead
    // broker - close it honestly with the remembered teardown reason.
    if (this.torndown) {
      this.closeTorndown(sub);
      return;
    }
    this.subscribers.add(sub);
    // A viewer joining is told who holds "Fit to my phone", or that nobody does: a page that reconnected after its fit was
    // given back must hear it, or it would keep saying "Fitted" and renewing a lease nobody holds.
    if (sub.fit) { try { sub.fit(this.fitHolder(), false); } catch { /* closed */ } }
    if (!this.tailStarted) {
      this.tailStarted = true;
      this.startTail();
      this.startLiveness();
    }
  }

  /** Close a subscriber that resumed after teardown, with the remembered reason. */
  private closeTorndown(sub: TerminalSubscriber): void {
    this.sentGeometry.delete(sub);
    const c = this.lastClose ?? { code: 1011, reason: "terminal broker unavailable" };
    try {
      sub.close(c.code, c.reason);
    } catch {
      // already-closed subscriber is fine
    }
  }

  /** The count of failed texts now; pass it to `input` for input that was queued before it ran. */
  get inputGeneration(): number { return this.failedTexts; }

  /** Forward client input to tmux, serialized so rapid input keeps order (FR-3). `from`: the viewer typing, so a fit's
   *  holder counts as active (its idle clock restarts); input never takes a fit over. On native Windows a failed text
   *  cancels the input queued behind it: `generation`, taken when the input was queued, is older than its failure. */
  async input(msg: TerminalInputMessage, from?: TerminalSubscriber, generation = this.failedTexts): Promise<void> {
    if (from && this.fit?.sub === from) this.fit.lastInputAt = Date.now();
    if (this.torndown) return;
    // A typed character waiting behind a write still in progress joins the characters typed after it: when its turn comes they go as one
    // send-keys (one input check, one tmux call), so a fast burst doesn't pay each key's cost in turn. Only printable typed characters join; a
    // named key (Backspace, an arrow, Enter, Ctrl-C) or text closes the open batch, so nothing ever moves ahead of it.
    // On native Windows, frames never join a pending batch: each keeps the generation check that cancels input behind a failed text.
    if (msg.type === "keys" && msg.keys.length > 0 && msg.keys.every((key) => TYPED_CHAR.test(key))) {
      if (!this.tmux.isNativeWindows && this.keyBatch) { this.keyBatch.keys.push(...msg.keys); return this.keyBatch.done; }
      const batch: { keys: string[]; done: Promise<void> } = { keys: [...msg.keys], done: Promise.resolve() };
      this.keyBatch = this.tmux.isNativeWindows ? null : batch;
      batch.done = this.enqueueInput(async () => {
        if (this.keyBatch === batch) this.keyBatch = null;
        if (this.torndown) return;
        if (generation !== this.failedTexts) throw Object.assign(new Error("Earlier terminal text failed."), { code: "terminal_input_cancelled" });
        await this.leaveCopyMode();
        const send = async (keys: string[]) => {
          const write = async () => {
            const result = await this.tmux.sendKeys(this.sessionName, keys);
            if (!result.ok) throw Object.assign(new Error(result.message ?? "Terminal input was not sent."), { code: result.code });
          };
          if (this.tmux.humanInput) await this.tmux.humanInput(this.sessionName, write); else await write();
        };
        if (batch.keys.length === 1) { await send(batch.keys); return; }
        try { await send(batch.keys); }
        catch (error) {
          // Refused before anything was typed (a read-only client attached, an input guard): each key goes again on its own, in order, a
          // lone character with the adapter's own fallback, and one refused key doesn't stop the rest. A failure that may have typed them
          // (a timeout, an error tmux didn't explain) isn't replayed: the keys would arrive twice.
          if (!refusedBeforeTyping(error)) throw error;
          let first: unknown = null;
          for (const k of batch.keys) { try { await send([k]); } catch (e) { first ??= e; } }
          if (first) throw first;
        }
      });
      return batch.done;
    }
    this.keyBatch = null;
    await this.enqueueInput(async () => {
      // A caller may have queued this write while an earlier input was in
      // flight. Drop it if the last subscriber detached before its turn;
      // otherwise stale terminal input would reach the seat after teardown.
      if (this.torndown) return;
      if (generation !== this.failedTexts) {
        throw Object.assign(new Error("Earlier terminal text failed."), { code: "terminal_input_cancelled" });
      }
      // The composer's words then Enter never go to a menu on the screen: Enter would pick its highlighted option, and the agent's
      // state can take seconds to say a menu is up. Read the screen itself, whole: a narrow pane draws Claude Code's menu as a
      // scrolling list with a short footer that the current-dialog reader doesn't know, while the whole read still sees its pointed
      // choice ("❯ 1."). Holding words back by mistake costs a retry; answering a menu by mistake can't be undone. A screen that
      // can't be read doesn't hold the words back. Keys always go: they're how a person answers a menu.
      let keep = "";
      if (msg.type === "text" && msg.submit === true) {
        const screen = await this.readScreen();
        const seen = screen ? classifyPaneActivity(screen) : null;
        if (seen?.state === "attention" && MENU_REASONS.has(seen.reason)) {
          throw Object.assign(new Error("A menu is waiting on the screen, so the words weren't sent."), { code: "choice_waiting" });
        }
        // Text a person (or Claude Code, putting a prompt back after an interrupt) left in the agent's input box would go with them: the
        // words don't join it. What isn't a draft: an empty box, Claude's queued label, its "Try …" suggestion, and a picture the
        // composer put there (its path, or "[Image #1]"), which the words are meant to go with ("Add words if you like, then Send").
        const before = screen ? composerRegion(screen).body : null;
        if (before && before !== QUEUED_PLACEHOLDER && !CLAUDE_TRY_SUGGESTION.test(before)) {
          // A picture is the composer's only when this Send covers it: one that reached the prompt after Send was pressed (`pictures`
          // counts the ones it covers) waits for the next Send rather than going with this one.
          if (!PICTURE_ONLY.test(before) || (msg.pictures !== undefined && picturesIn(before) > msg.pictures)) {
            throw Object.assign(new Error("The agent's input box already has text in it, so the words weren't sent."), { code: "draft_waiting" });
          }
          keep = before;
        }
      }
      if (msg.type === "keys") await this.leaveCopyMode();
      const write = async () => {
        // Empty words with submit: the composer sending a picture whose path is already at the prompt. Nothing is pasted; only the
        // guarded Enter below goes, after the same menu, draft and staged-input checks as words.
        const result = msg.type === "keys"
          ? await this.tmux.sendKeys(this.sessionName, msg.keys)
          : msg.text === "" && msg.submit === true ? { ok: true as const } : await this.tmux.sendText(this.sessionName, msg.text);
        if (!result.ok) throw Object.assign(new Error(result.message ?? "Terminal input was not sent."), { code: result.code, inputIssued: result.inputIssued });
        // The composer's Enter belongs to its words: pressed in the same guarded write, and never when the words didn't land
        // (an Enter on its own would submit whatever else sits at the prompt).
        if (msg.type === "text" && msg.submit === true) {
          // Enter only for the words as sent: where the input box can be read and holds something else (text that arrived while they
          // were pasted), Enter isn't pressed and the words stay there for the person to see. A box that can't be read (a shell, an
          // agent without one) has no evidence either way, as before.
          // From here on the words are at the prompt (inputIssued): a failure says so, so they're never put back in the composer too.
          const staged = await this.stagedAsSent(msg.text, keep);
          if (staged === "menu") {
            throw Object.assign(new Error("A menu came up while the words were pasted, so Enter wasn't pressed."), { code: "choice_waiting", inputIssued: true });
          }
          if (!staged) {
            throw Object.assign(new Error("Other text joined the words in the agent's input box, so Enter wasn't pressed."), { code: "words_changed", inputIssued: true });
          }
          // The last viewer left while the words were pasted: the terminal is closing, so Enter isn't pressed after it.
          if (this.torndown) {
            throw Object.assign(new Error("The terminal closed before Enter, so the words are at the prompt, unsent."), { code: "terminal_closed", inputIssued: true });
          }
          const enter = await this.tmux.sendKeys(this.sessionName, ["Enter"]);
          if (!enter.ok) throw Object.assign(new Error(enter.message ?? "Enter was not sent."), { code: enter.code, inputIssued: true });
        }
      };
      try {
        if (this.tmux.humanInput) await this.tmux.humanInput(this.sessionName, write);
        else await write();
      } catch (error) {
        if (!this.tmux.isNativeWindows || msg.type !== "text") throw error;
        // The text may be partly in the console, where a queued Enter could run it in the pane's shell.
        this.failedTexts++;
        throw Object.assign(error instanceof Error ? error : new Error("Terminal text failed."), { cancelQueued: true });
      }
    });
  }

  /** Whether the input box shows exactly `text` (or Claude's collapsed label for it), read a few times while the agent draws the paste.
   *  True as well when the box can't be read at all. False only on evidence: a readable box that settled on something else. "menu": a
   *  menu came up on the screen meanwhile (its screen has no input box to read), so Enter would pick an option. */
  private async stagedAsSent(text: string, keep = ""): Promise<boolean | "menu"> {
    const sent = keep + text.replace(/\s+/g, "");
    let last: string | null | undefined;
    for (let i = 0; i < STAGED_READS; i++) {
      if (i) await new Promise((r) => setTimeout(r, STAGED_READ_MS));
      const screen = await this.readScreen();
      if (!screen) return true;
      const seen = classifyPaneActivity(screen);
      if (seen.state === "attention" && MENU_REASONS.has(seen.reason)) return "menu";
      const body = composerRegion(screen).body;
      if (body === sent) return true;
      // Claude shows a long paste as its label ("[Pasted text #2 +3 lines]"), with a count that can differ from the text's own: the
      // label alone is the paste; other text beside it would make the body something else.
      if (body === null || COLLAPSED_PASTE.test(body)) return true;
      // Still empty (or still only the picture, or Claude's suggestion), or still growing: the agent hasn't drawn the whole paste yet.
      if (body === "" || body === keep || CLAUDE_TRY_SUGGESTION.test(body) || body !== last) { last = body; continue; }
      return false;
    }
    // Out of reads while the box was still empty or still changing: no evidence that anything joined the words, so as before.
    return true;
  }

  /** Typed keys go to the program, not to a mode: a pane left in copy mode (someone scrolling back from their own terminal, which Studio's
   *  view never shows) would take "q" as quit and letters as moves. Read on the 2 s size read; while it says a mode, the next key leaves it. */
  private async leaveCopyMode(): Promise<void> {
    if (!this.paneInMode || !this.tmux.cancelPaneMode) return;
    this.paneInMode = false;
    await this.tmux.cancelPaneMode(this.sessionName).catch(() => {});
  }

  /** The screen as the person sees it: one capture with its styles, less Claude's faint prompt suggestion (nobody typed it). Null
   *  when it can't be read. */
  private async readScreen(): Promise<string | null> {
    const styled = await this.tmux.capturePaneScreen(this.sessionName, { escapeSequences: true }).catch(() => null);
    if (!styled) return null;
    return screenWithoutPromptSuggestion(classifyStyledFrame(styled).frame, styled);
  }

  /**
   * OPR.0.4.0.39: per-subscriber scroll-back. `offset` = lines above the live
   * bottom (0 = live). Reads tmux scrollback via capture-pane (READ-ONLY on the
   * pane, so it never disturbs the live view of OTHER subscribers) and paints the
   * windowed history to THIS subscriber. At offset 0 it repaints the current screen
   * and the subscriber rejoins the live fanout.
   */
  async scroll(sub: TerminalSubscriber, offset: number): Promise<void> {
    if (this.torndown || !this.subscribers.has(sub)) return;
    // A client sends any number: bound it (NaN reads as live) so the capture always gets a plain line count.
    const requested = Math.floor(offset);
    const clamped = requested > 0 ? Math.min(requested, MAX_SCROLL_OFFSET) : 0;
    const seq = ++this.scrollCount;
    this.scrollSeq.set(sub, seq);
    const current = () => this.scrollSeq.get(sub) === seq;
    if (clamped === 0) {
      // Keep the subscriber out of live fanout until the screen repaint is complete.
      // Otherwise new pipe bytes can arrive before the snapshot and be overwritten.
      // If the repaint did not land, the viewer keeps its offset, as in the failed-history path below.
      this.scrollOffsets.set(sub, 1);
      let painted = false;
      try {
        painted = await this.repaintScreen(sub, current);
      } finally {
        if (painted && current()) this.scrollOffsets.delete(sub);
      }
      if (painted && current()) { try { sub.scrolled?.(0, false); } catch { /* closed */ } }
      return;
    }
    this.scrollOffsets.set(sub, clamped);
    // tmux `capture-pane -p -S -(offset+rows)` returns a buffer that ENDS at the live
    // bottom (verified against real tmux: `-S -N` returns ~N history lines above the
    // visible screen PLUS the screen, ending at the bottom row). To show a window
    // `offset` lines ABOVE the live bottom, the slice must be BOTTOM-anchored: drop
    // the last `offset` lines (toward live) and take the `rows` above them. Slicing
    // the TOP `rows` would jump a whole extra screen up on the first wheel notch.
    let content: string | null = null;
    try {
      content = await this.tmux.capturePaneContent(this.sessionName, clamped + this.rows, { escapeSequences: true });
    } catch {
      content = null;
    }
    if (!current()) return;
    if (content === null) {
      // No history to show: return this viewer to live the same way scroll(0) does. The offset still holds it out of
      // the fanout while the screen repaints, and is cleared only if the repaint landed; if it did not, the viewer
      // keeps its offset rather than get live bytes appended to a screen we could not refresh.
      if (await this.repaintScreen(sub, current) && current()) {
        this.scrollOffsets.delete(sub);
        try { sub.scrolled?.(0, true); } catch { /* closed */ }
      }
      return;
    }
    const lines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
    // Drop a single trailing empty line (capture-pane's trailing newline) so the last
    // element is the true live-bottom row and the offset stays honest.
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const bottom = lines.length - clamped; // exclusive end: the window sits `offset` up
    const firstRow = Math.max(0, bottom - this.rows);
    const window = lines.slice(firstRow, firstRow + this.rows);
    const landed = Math.max(0, lines.length - firstRow - window.length);
    if (landed === 0) {
      // No older screen exists: repaint before rejoining live, exactly as an explicit scroll to zero does.
      if (await this.repaintScreen(sub, current) && current()) {
        this.scrollOffsets.delete(sub);
        try { sub.scrolled?.(0, true); } catch { /* closed */ }
      }
      return;
    }
    try {
      sub.send(screenSnapshotEscape(window.join("\n"), null, lines.slice(0, firstRow).join("\n")));
      // Where it landed: the offset asked for, or less at the top of the history (the window then starts at its first line).
      sub.scrolled?.(landed, firstRow === 0);
    } catch { /* dead subscriber */ }
  }

  /**
   * Find `text` (case-insensitive, colour ignored) in the pane's last FIND_LINES lines of history and its live screen, and show this viewer
   * the `index`th matching line, newest first (wrapping either way), with the match mid-view where it can be. Read-only on the pane, through
   * the same per-viewer window scroll() paints: only this viewer moves. A match on the live screen takes the viewer back to live.
   */
  async find(sub: TerminalSubscriber, text: string, index: number): Promise<void> {
    if (this.torndown || !this.subscribers.has(sub) || !sub.found) return;
    const words = String(text).slice(0, 200), needle = words.toLowerCase();
    const n = Number(index), asked = Number.isFinite(n) ? Math.trunc(Math.max(-1_000_000, Math.min(1_000_000, n))) : 0;
    const answer = (r: { total: number; index: number; offset: number; row: number; searched: number }) => { try { sub.found?.({ ...r, text: words, asked }); } catch { /* closed */ } };
    // Words that are only spaces find nothing, and say so (no answer at all would read as a Core that can't search).
    if (!needle.trim()) { answer({ total: 0, index: 0, offset: 0, row: -1, searched: 0 }); return; }
    const seq = ++this.scrollCount;
    this.scrollSeq.set(sub, seq);
    const current = () => this.scrollSeq.get(sub) === seq;
    let content: string | null = null;
    try { content = await this.tmux.capturePaneContent(this.sessionName, FIND_LINES + this.rows, { escapeSequences: true }); } catch { content = null; }
    if (!current() || !this.subscribers.has(sub)) return;
    const none = (searched: number) => answer({ total: 0, index: 0, offset: 0, row: -1, searched });
    if (content === null) { none(0); return; }
    const lines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const hits: number[] = [];
    for (let i = lines.length - 1; i >= 0; i--) if (lines[i]!.replace(ESCAPES, "").toLowerCase().includes(needle)) hits.push(i);
    if (hits.length === 0) { none(lines.length); return; }
    const k = ((asked % hits.length) + hits.length) % hits.length, at = hits[k]!;
    const firstRow = Math.max(0, Math.min(lines.length - this.rows, at - Math.floor(this.rows / 2)));
    const offset = Math.max(0, lines.length - (firstRow + this.rows));
    if (offset === 0) {
      // scroll() takes the viewer's latest-request slot at once; anything newer that arrives while it repaints owns the answer, not this.
      const live = this.scroll(sub, 0), mine = this.scrollSeq.get(sub);
      await live;
      if (this.scrollSeq.get(sub) !== mine || !this.subscribers.has(sub)) return;
      answer({ total: hits.length, index: k, offset: 0, row: at - Math.max(0, lines.length - this.rows), searched: lines.length });
      return;
    }
    this.scrollOffsets.set(sub, offset);
    const window = lines.slice(firstRow, firstRow + this.rows);
    try {
      sub.send(screenSnapshotEscape(window.join("\n"), null, lines.slice(0, firstRow).join("\n")));
      // The top of the history only when the read reached its start (it returned fewer lines than asked), not the edge of what Find reads.
      sub.scrolled?.(offset, firstRow === 0 && lines.length < FIND_LINES + this.rows);
      answer({ total: hits.length, index: k, offset, row: at - firstRow, searched: lines.length });
    } catch { /* dead subscriber */ }
  }

  /** Repaint the current visible screen to ONE subscriber (scroll-back to live). */
  /** Resolves true only when the live screen was painted to the viewer. */
  private async repaintScreen(sub: TerminalSubscriber, current: () => boolean): Promise<boolean> {
    const screenRead = readScreenState(this.tmux, this.sessionName);   // beside the capture and the cursor, as the seed reads it
    let snapshot: string | null = null;
    let cursor: TmuxCursorPosition | null = null;
    try { snapshot = await this.tmux.capturePaneScreen(this.sessionName, { escapeSequences: true }); } catch { snapshot = null; }
    const read = ++this.geometryReads;
    try { cursor = await this.tmux.getPaneCursorPosition(this.sessionName); } catch { cursor = null; }
    const screen = await screenRead;
    // A viewer that left during these reads gets nothing: telling it the size would record it again after detach.
    if (!this.subscribers.has(sub)) return false;
    this.sendGeometry(sub, cursor, read);
    // A newer scroll started during these reads: it owns the paint.
    if (snapshot === null || !current()) return false;
    try { sub.send(screenSnapshotEscape(snapshot, cursor, "", screen)); } catch { return false; }
    return true;
  }

  /**
   * Detach a subscriber. The broker SURVIVES while other subscribers remain
   * (FR-6); the LAST detach tears the pipe down and deletes the temp file,
   * unless an attach is still in flight, which then tears down if it ends empty.
   */
  detach(sub: TerminalSubscriber): void {
    if (!this.subscribers.delete(sub)) return;
    if (this.fit?.sub === sub) void this.releaseFit(sub, "disconnected");
    this.scrollOffsets.delete(sub);
    this.scrollSeq.delete(sub);
    this.sentGeometry.delete(sub);
    if (this.subscribers.size === 0 && this.attaching === 0) {
      void this.teardown();
    }
  }

  /** Force teardown (used by the registry/route on shutdown and by tests). Resolves once the sizing is given back. */
  async dispose(): Promise<void> {
    if (this.torndown) return this.teardownPromise ?? Promise.resolve();
    this.lastClose = { code: 1011, reason: "terminal broker unavailable" };
    this.torndown = true;
    this.subscribers.clear();
    this.scrollOffsets.clear();
    this.scrollSeq.clear();
    this.teardownResources();
    this.teardownPromise = (async () => {
      if (this.pipeActive) {
        this.pipeActive = false;
        await this.stopPipe("shutdown dispose");
      }
      // An open still in flight finishes its pin first, so the release below sees it. Then, before onEmpty as in
      // teardown, the release: a broker created next reads the given-back value, not this one's pin.
      await this.openPromise?.catch(() => {});
      await this.restoreWindowSize();
      this.onEmpty?.(this.sessionName);
    })();
    return this.teardownPromise;
  }

  private async openPipe(): Promise<{ ok: true } | { ok: false; code: number; reason: string }> {
    // Close codes mirror the pre-broker route so the UI keeps its semantics:
    // 1008 (policy) = the session genuinely does not exist; 1011 (server error)
    // = the pipe/temp-file machinery failed. Both are honest; neither is a lie.
    const alive = await this.tmux.hasSession(this.sessionName);
    if (!alive) return { ok: false, code: 1008, reason: `session not found: ${this.sessionName}` };

    // Fixed web geometry is explicit opt-in. Record each holder on the immutable window id;
    // the last release unsets the temporary override so native clients size it again.
    // Unknown sizing is observed without making an untracked manual pin.
    if (this.fixedGeometry) {
      const window = (await this.tmux.readWindow?.(this.sessionName, WINDOW_SIZE_PRIOR_OPTION).catch(() => null))?.id ?? null;
      const pinned = await (window ? withWindowPin(window, () => this.pinWindow(window)) : this.pinWindow(null));
      if (!pinned || this.torndown) return { ok: false, code: 1011, reason: "terminal broker unavailable" };
    }
    // The pane `pipe-pane -t <session>` reaches is the session's current window's active pane: name it, so the pipe is
    // started, stopped and proved gone on that pane. Unreadable leaves the session as the target, as before.
    const active = (await this.tmux.listPanes?.(this.sessionName).catch(() => []))?.find((p) => p.active)?.id ?? null;
    // A replaced tmux server reuses pane ids, where one can name another session's pane. So the pane is kept with the
    // server it was named on, and the stop acts on it only while that server holds it. A pane whose server can't be read
    // counts as unnamed.
    const server = active ? (await this.tmux.paneTerminal?.(active).catch(() => null))?.server ?? null : null;
    const pane = server ? active : null;
    // Disposed (a daemon shutdown) while the session check or the pane read above was in flight: its teardown ran before
    // any output file existed, so create none now. From here on the file is recorded before the pipe starts, and teardown
    // removes it.
    if (this.torndown) return { ok: false, code: 1011, reason: "terminal broker unavailable" };

    const outputPath = path.join(
      os.tmpdir(),
      `openrig-term-${this.sessionName.replace(/[^a-zA-Z0-9@-]/g, "_")}-${Date.now()}.log`,
    );
    try {
      fs.writeFileSync(outputPath, "", "utf-8");
    } catch (err) {
      return { ok: false, code: 1011, reason: `pipe output file failed: ${String(err)}` };
    }
    this.outputPath = outputPath;
    this.pipePane = pane;
    this.pipeServer = server;
    this.pipePaneUnknown = pane === null && this.tmux.listPanes !== undefined;

    const pipe = await this.tmux.startPipePane(pane ?? this.sessionName, outputPath);
    if (!pipe.ok) {
      return { ok: false, code: 1011, reason: `pipe-pane failed: ${pipe.message}` };
    }
    if (this.torndown) {
      // Disposed (a daemon shutdown) while the pipe was starting: teardown already ran without it, so stop it and remove
      // the file it recreated here. dispose() waits for this open, so no pipe outlives the broker.
      await this.stopPipe("in-flight open");
      this.removeOutput(outputPath);
      return { ok: false, code: 1011, reason: "terminal broker unavailable" };
    }
    this.pipeActive = true;

    // Nudge a redraw so the freshly attached pipe captures current pane content
    // (parity with the prior single-connection behavior; FR-9 no regression).
    await this.tmux.sendKeys(this.sessionName, ["", ""]).catch(() => {});
    return { ok: true };
  }

  /** Read the window's sizing, record this broker as a holder, then pin the window (FR-7). False: disposed first. */
  private async pinWindow(window: string | null): Promise<boolean> {
    const sizing = window ? await readPinSizing(this.tmux, window) : null;
    if (this.torndown) return false; // disposed: pin nothing
    if (!sizing) return true; // Unknown geometry: observe normally rather than leave an untracked manual pin.
    // A person's fixed window is not an OpenRig pin to take over or unset.
    if (sizing.live === "manual" && !(await this.tmux.readWindow?.(sizing.window, WINDOW_SIZE_PRIOR_OPTION).catch(() => null))?.userOption.trim()) return true;
    this.pinnedWindow = sizing.window;
    if (!(await recordPin(this.tmux, sizing, this.holder))) { this.pinnedWindow = null; return true; }
    const target = sizing.window;
    await this.tmux.setWindowOption(target, "window-size", "manual").catch(() => {});
    await this.tmux.resizeWindow(target, this.cols, this.rows).catch(() => {});
    return true;
  }

  private async seed(sub: TerminalSubscriber): Promise<void> {
    // A viewer that asked for the pane's size is told it before any output, so it sizes its grid before it paints.
    if (sub.geometry) {
      let size: TmuxCursorPosition | null = null;
      const read = ++this.geometryReads;
      try { size = await this.tmux.getPaneCursorPosition(this.sessionName); } catch { size = null; }
      this.sendGeometry(sub, size, read);
    }
    // AC-5: replay the broker-owned recent-output ring FIRST so the late
    // subscriber's xterm builds the same scrollback the earlier subscribers
    // have for plain terminal streams. Cursor-addressed TUI repaint history is
    // not scrollback; replaying it corrupts late subscribers, so those sessions
    // seed from the current visible-screen snapshot only.
    if (this.historyBytes > 0) {
      const history = this.history.join("");
      if (isSafeHistoryReplay(history)) {
        try { sub.send(history); } catch { /* dead subscriber */ }
      }
    }
    // Best-effort: a failed capture (or an adapter without the seed methods)
    // must never break the attach - the tail still streams live output.
    // The pane's state is read beside the capture and the cursor (never after them), so a program switching screens in between can't
    // mix one screen's capture with the other's state. readScreenState never rejects.
    const screenRead = readScreenState(this.tmux, this.sessionName);
    let snapshot: string | null = null;
    let cursor: TmuxCursorPosition | null = null;
    try {
      snapshot = await this.tmux.capturePaneScreen(this.sessionName, { escapeSequences: true });
    } catch {
      snapshot = null;
    }
    const read = ++this.geometryReads;
    try {
      cursor = await this.tmux.getPaneCursorPosition(this.sessionName);
    } catch {
      cursor = null;
    }
    this.sendGeometry(sub, cursor, read);
    const screen = await screenRead;
    if (snapshot != null) {
      try {
        sub.send(screenSnapshotEscape(snapshot, cursor, "", screen));
      } catch {
        // a dead subscriber is harmless here; the route handles its own close
      }
    }
  }

  private startTail(): void {
    if (this.tailInterval) return;
    this.tailInterval = setInterval(() => this.readTail(), this.pollMs);
    // tmux's pipe-pane appends to the file; a change notice reads it at once (one read per turn of the event loop, however many writes
    // arrived). The interval above still reads on its own, so a platform or file system that drops notices only costs the old delay.
    const p = this.outputPath;
    if (p) {
      try {
        this.tailWatcher = fs.watch(p, { persistent: false }, () => {
          if (this.tailReadQueued) return;
          this.tailReadQueued = true;
          setImmediate(() => { this.tailReadQueued = false; this.readTail(); });
        });
        this.tailWatcher.on("error", () => { this.tailWatcher?.close(); this.tailWatcher = null; });
      } catch {
        this.tailWatcher = null;   // no notices here: the interval reads alone
      }
    }
  }

  private readTail(): void {
    const p = this.outputPath;
    if (!p) return;
    try {
      const stat = fs.statSync(p);
      if (stat.size > this.lastSize) {
        const fd = fs.openSync(p, "r");
        const buf = Buffer.alloc(Math.min(stat.size - this.lastSize, MAX_OUTPUT_BUFFER));
        fs.readSync(fd, buf, 0, buf.length, this.lastSize);
        fs.closeSync(fd);
        this.lastSize += buf.length;
        // A pipe write or the read bound can split a multibyte character.
        // Retain its pending bytes until the next poll before broadcasting.
        const output = this.outputDecoder.write(buf);
        if (output) this.fanout(output);
      }
    } catch {
      // transient stat/read failures are tolerated; liveness owns death
    }
  }

  private fanout(data: string): void {
    this.lastOutputAt = Date.now();
    // Feed the broker-owned ring from the SAME single tail that fans out, so
    // late subscribers can replay the recent window before going live (AC-5).
    this.appendHistory(data);
    // One subscriber whose send throws must not break delivery to the others,
    // and it should be detached cleanly (a throwing send means a dead socket).
    let dead: TerminalSubscriber[] | null = null;
    for (const sub of this.subscribers) {
      // OPR.0.4.0.39: a subscriber scrolled back into history is viewing a static
      // tmux capture window; skip the live fanout so output does not overwrite it.
      // It rejoins live when it scrolls back to the bottom (offset 0).
      if ((this.scrollOffsets.get(sub) ?? 0) > 0) continue;
      try {
        sub.send(data);
      } catch {
        (dead ??= []).push(sub);
      }
    }
    // Detach AFTER the loop so we never mutate the set mid-iteration.
    if (dead) {
      for (const sub of dead) this.detach(sub);
    }
  }

  /** Append to the bounded ring, dropping oldest chunks past the byte cap. */
  private appendHistory(data: string): void {
    if (!data) return;
    this.history.push(data);
    this.historyBytes += Buffer.byteLength(data, "utf-8");
    // Keep at least the most recent chunk so a single large burst is never
    // fully discarded; otherwise drop oldest until within the cap.
    while (this.historyBytes > this.maxHistoryBytes && this.history.length > 1) {
      const dropped = this.history.shift()!;
      this.historyBytes -= Buffer.byteLength(dropped, "utf-8");
    }
  }

  private startLiveness(): void {
    if (this.livenessInterval) return;
    this.livenessInterval = setInterval(() => {
      this.tmux
        .hasSession(this.sessionName)
        .then((alive) => {
          if (!alive) void this.handleSessionDeath();
          else {
            void this.refreshGeometry();
            // Nothing awaits this tick's sizing check, so its failure is said here instead of escaping as an unhandled rejection.
            this.watchSizing().catch((error) => console.warn(`[terminal] ${this.sessionName}: the sizing check failed: ${error instanceof Error ? error.message : String(error)}`));
          }
        })
        .catch(() => {
          void this.handleSessionDeath();
        });
    }, this.livenessMs);
  }

  /** On the liveness tick, and at once after a fit: read the pane's size once and tell each opted-in subscriber whose size
   *  changed. A viewer told a new size then gets the screen again (reseedLive): the agent redrew for the new size while that
   *  viewer's grid still had the old one, so what it drew there is garbled until it's painted again. */
  private async refreshGeometry(): Promise<void> {
    if (![...this.subscribers].some((sub) => sub.geometry)) return;
    if (this.geometryReadInFlight) { this.geometryReadAgain = true; return; }
    this.geometryReadInFlight = true;
    let size: TmuxCursorPosition | null = null;
    const read = ++this.geometryReads;
    try { size = await this.tmux.getPaneCursorPosition(this.sessionName); } catch { size = null; } finally { this.geometryReadInFlight = false; }
    if (this.torndown) return;
    if (size) this.paneInMode = size.inMode === true;
    let changed = false;
    for (const sub of this.subscribers) if (this.sendGeometry(sub, size, read)) changed = true;
    if (changed) this.reseedLive();
    if (this.geometryReadAgain) { this.geometryReadAgain = false; void this.refreshGeometry(); }
  }

  /** Once the size has settled and the agent's redraw for it is over (see RESEED_QUIET_MS), paint the current screen again to every live
   *  viewer that follows the size, the way a joining viewer is seeded. A viewer scrolled back keeps its window; it gets the screen when it
   *  returns. */
  private reseedLive(): void {
    const now = Date.now();
    if (!this.reseedTimer) { this.reseedDeadline = now + RESEED_MAX_WAIT_MS; this.reseedFollowUp = false; }
    this.reseedDue = now + RESEED_AFTER_RESIZE_MS;
    this.armReseed(RESEED_AFTER_RESIZE_MS);
  }

  private armReseed(ms: number): void {
    if (this.reseedTimer) clearTimeout(this.reseedTimer);
    this.reseedTimer = setTimeout(() => {
      this.reseedTimer = null;
      if (this.torndown) return;
      const now = Date.now();
      const quietAt = this.lastOutputAt + RESEED_QUIET_MS;
      const wait = Math.min(Math.max(this.reseedDue, quietAt), this.reseedDeadline) - now;
      if (wait > 0) { this.armReseed(wait); return; }
      // Forced by the deadline while the agent was still writing (a size change just before it, say): this repaint may land mid-redraw, so
      // it gets one more once the output goes quiet, within another RESEED_MAX_WAIT_MS. That follow-up gets none of its own.
      const forced = (now < quietAt || now < this.reseedDue) && !this.reseedFollowUp;
      for (const sub of this.subscribers) {
        if (!sub.geometry || this.scrollOffsets.has(sub)) continue;
        void this.reseed(sub);
      }
      if (forced) {
        this.reseedFollowUp = true; this.reseedDue = now + RESEED_AFTER_RESIZE_MS; this.reseedDeadline = now + RESEED_MAX_WAIT_MS;
        this.armReseed(RESEED_AFTER_RESIZE_MS);
      }
    }, Math.max(0, ms));
    this.reseedTimer.unref?.();
  }

  /** Repaint one live viewer, held out of the fanout while it paints as scroll(sub, 0) does. A scroll the viewer asks for meanwhile
   *  takes over (it owns the paint), and a repaint that didn't land leaves the viewer live, as it was. */
  private async reseed(sub: TerminalSubscriber): Promise<void> {
    const seq = ++this.scrollCount;
    this.scrollSeq.set(sub, seq);
    const current = () => this.scrollSeq.get(sub) === seq;
    this.scrollOffsets.set(sub, 1);
    try { await this.repaintScreen(sub, current); } finally { if (current()) this.scrollOffsets.delete(sub); }
  }

  /** Tell one opted-in subscriber the pane's size when it differs from what it was last told. An unreadable size sends
   *  nothing, and the viewer keeps working without it. `read` numbers the size read, taken before it started: a read
   *  that started before the one this viewer was last told about is stale and sends nothing. */
  private sendGeometry(sub: TerminalSubscriber, size: TmuxCursorPosition | null, read: number): boolean {
    if (!sub.geometry || !size) return false;
    const last = this.sentGeometry.get(sub);
    if (last && last.read > read) return false;
    const key = `${size.width}x${size.height}`;
    this.sentGeometry.set(sub, { key, read });
    if (last?.key === key) return false;
    try { sub.geometry(size.width, size.height); } catch { /* dead subscriber */ }
    return Boolean(last);   // a first size (at join) comes with the join's own seed
  }

  /** FR-5: a dead session closes ALL subscribers honestly - never silent stale-live. */
  private async handleSessionDeath(): Promise<void> {
    if (this.torndown) return this.teardownPromise ?? Promise.resolve();
    this.lastClose = { code: 1001, reason: "tmux session terminated" };
    this.torndown = true;
    const subs = [...this.subscribers];
    this.subscribers.clear();
    this.teardownResources();
    for (const sub of subs) {
      try {
        sub.close(1001, "tmux session terminated");
      } catch {
        // already-closed subscriber is fine
      }
    }
    this.teardownPromise = (async () => {
      if (this.pipeActive) {
        this.pipeActive = false;
        await this.stopPipe("session death");
      }
      // A probe that couldn't reach tmux isn't proof the window is gone, so give the sizing back anyway. It acts only on a
      // window that still lists this broker, so a gone window or one on a restarted tmux server is left alone.
      await this.restoreWindowSize();
      this.onEmpty?.(this.sessionName);
    })();
    return this.teardownPromise;
  }

  private async teardown(): Promise<void> {
    if (this.torndown) return this.teardownPromise ?? Promise.resolve();
    this.lastClose = { code: 1011, reason: "terminal broker unavailable" };
    this.torndown = true;
    this.teardownResources();
    this.teardownPromise = (async () => {
      if (this.pipeActive) {
        this.pipeActive = false;
        await this.stopPipe("viewer detach");
      }
      // Before onEmpty: a later broker for this window then reads the restored value, not this one's pin.
      await this.restoreWindowSize();
      this.onEmpty?.(this.sessionName);
    })();
    return this.teardownPromise;
  }

  // ---- "Fit to my phone" -----------------------------------------------------------------------------------------------

  /** Who holds a fit now, for a viewer that asked for geometry: a binary frame `{"type":"fit","holder":<label>|null,"you":bool}`.
   *  Every viewer that opted in hears it, so the others can say "Sized for <label>". */
  private notifyFit(): void {
    for (const sub of this.subscribers) {
      if (!sub.fit) continue;
      try { sub.fit(this.fitHolder(), this.fit?.sub === sub); } catch { /* closed */ }
    }
  }

  /**
   * An explicit request from `sub` to fit the agent's pane to its own grid (cols x rows). Only this takes a fit over, never
   * connecting, input, a renewal or another viewer's rotation. It pins the window through the same record and queue as the
   * fixed geometry and readable captures (window-pin.ts), then resizes it. A person's own fixed window (manual with no
   * OpenRig record) isn't taken: the answer is "fit_unavailable". Resolves to whether this request holds the fit.
   */
  async fitTo(sub: TerminalSubscriber, cols: number, rows: number, label = ""): Promise<boolean> {
    if (this.torndown || !this.subscribers.has(sub)) return false;
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < FIT_MIN_COLS || cols > FIT_MAX_COLS || rows < FIT_MIN_ROWS || rows > FIT_MAX_ROWS) {
      throw Object.assign(new Error("A fit names whole columns and rows in range."), { code: "fit_bad_size" });
    }
    const gen = ++this.fitGen;
    this.fitPending = { sub, gen };
    try { return await this.fitToAs(gen, sub, cols, rows, label); }
    finally { if (this.fitPending?.gen === gen) this.fitPending = null; }
  }

  private async fitToAs(gen: number, sub: TerminalSubscriber, cols: number, rows: number, label: string): Promise<boolean> {
    const shown = String(label).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 40) || "a phone";
    const window = (await this.tmux.readWindow?.(this.sessionName, WINDOW_SIZE_PRIOR_OPTION).catch(() => null))?.id ?? null;
    if (gen !== this.fitGen || this.torndown || !this.subscribers.has(sub)) return false;
    if (!window) throw Object.assign(new Error("The window can't be read, so it can't be fitted."), { code: "fit_unavailable" });
    // The session's current window changed since this broker's fit began: give that window back first, so its pin and
    // phone size never stay behind when the fit moves to another window.
    if (this.fit && this.fit.window !== window) { await this.dropFit(); this.notifyFit(); }   // viewers hear it even if the new fit fails
    // An earlier tile's pin on it goes first (outside the window's queue, which it takes itself), so the fit starts from tmux's own sizing.
    if (!this.fit) await unpinTileWindow(this.tmux, window).catch(() => false);
    // A holder this request recorded but never handed to this.fit (a newer request came while it was resizing): nothing else would
    // release it, so its pin would hold the window at this size past every later give-back.
    let orphan = null as { holder: string; before: { width: number; height: number } | null } | null;
    const held = await withWindowPin(window, async () => {
      if (gen !== this.fitGen || this.torndown || !this.subscribers.has(sub)) return false;   // a newer request, or gone
      let holder = this.fit?.window === window ? this.fit.holder : null;
      let before = this.fit?.window === window ? this.fit.before : null;
      const reused = holder !== null;
      if (!holder) {
        const sizing = await readPinSizing(this.tmux, window);
        if (!sizing) return false;
        if (sizing.live === "manual" && !(await this.tmux.readWindow?.(window, WINDOW_SIZE_PRIOR_OPTION).catch(() => null))?.userOption.trim()) {
          // No OpenRig pin record: a person's own fixed window, or an earlier tile's pin the cleanup above couldn't clear. Left alone
          // (fit_unavailable): taking it and putting the tile's pin back after would leave the window fixed with nobody holding it.
          return false;
        } else if (sizing.live !== "manual") {
          const pane = await this.tmux.getPaneCursorPosition(this.sessionName).catch(() => null);
          before = pane ? { width: pane.width, height: pane.height } : null;
        } else if (sizing.holders.length === 0) {
          // Pinned by holders that are gone (a daemon that crashed mid-fit): the pane is still at the phone's size, so the size to
          // give back is the one that fit recorded.
          before = parseFitSize((await this.tmux.readWindow?.(window, FIT_BEFORE_OPTION).catch(() => null))?.userOption);
        } else {
          before = null;   // a live pin (a fixed-geometry broker) holds it: that holder gives the size back
        }
        holder = newPinHolder();
        if (!(await recordPin(this.tmux, sizing, holder))) return false;
        // Resized first: resize-window fixes the window at that size by itself, while setting manual first would show tmux's default
        // size (80x24) for a moment, and Claude Code redraws for every size it's given.
        await this.tmux.resizeWindow(window, cols, rows).catch(() => {});
        await this.tmux.setWindowOption(window, "window-size", "manual").catch(() => {});
        if (before) await this.tmux.setWindowOption(window, FIT_BEFORE_OPTION, `${before.width}x${before.height}`).catch(() => {});
      }
      if (gen !== this.fitGen) {
        // A reused holder still belongs to the current fit; only one this request recorded is left without an owner.
        if (!reused) orphan = { holder, before };
        return false;
      }
      await this.tmux.resizeWindow(window, cols, rows).catch(() => {});
      if (this.fit?.timer) clearTimeout(this.fit.timer);
      this.fit = { sub, label: shown, gen, holder, window, before, size: { cols, rows }, timer: null, lastInputAt: Date.now() };
      this.armFit(gen);
      return true;
    });
    if (orphan) await this.releaseOrphan(window, orphan, { cols, rows });
    if (!held) {
      if (gen === this.fitGen && !this.fit) throw Object.assign(new Error("This terminal's size is fixed here, so it can't be fitted."), { code: "fit_unavailable" });
      return false;
    }
    // The viewer left (its socket closed) or the broker was torn down while the fit was being made: its leave found no fit to give back,
    // so give it back now. Kept, its pin record would hold the window at this size for good, past every later fit and give-back.
    if (this.fit?.gen === gen && (this.torndown || !this.subscribers.has(sub))) {
      await this.dropFit();
      if (!this.torndown) this.notifyFit();
      return false;
    }
    this.external = null;
    void this.noteFitStart();
    this.notifyFit();
    // Viewers hear the new size now, not on the next liveness tick: until then their grid draws the agent's redraw at the old size.
    void this.refreshGeometry();
    return true;
  }

  /** The sizing setting. A live setting that can't be read (a malformed settings file) keeps the last one read, or the lease default,
   *  rather than failing the liveness tick that asks. */
  private sizingMode(): "lease" | "latest" {
    if (typeof this.sizingOpt !== "function") return this.sizingOpt;
    try {
      this.sizingLast = this.sizingOpt();
      this.sizingReadFailed = false;
    } catch (error) {
      if (!this.sizingReadFailed) {
        console.warn(`[terminal] ${this.sessionName}: the terminal sizing setting couldn't be read, so it stays "${this.sizingLast}": ${error instanceof Error ? error.message : String(error)}`);
      }
      this.sizingReadFailed = true;
    }
    return this.sizingLast;
  }

  /** A fit just began: when (in tmux's seconds) and which native clients had focus then, so only a client that gains focus or types
   *  after it takes the size (a desktop tile still focused from before isn't a new driver). */
  private async noteFitStart(): Promise<void> {
    // The time is set at once, so a tick before the client list answers judges this fit by its own start, not the previous fit's.
    const seen: NonNullable<typeof this.fitSeen> = { at: Math.floor(Date.now() / 1000), focused: new Set(), present: null };
    this.fitSeen = seen;
    const clients = await this.tmux.listSizingClients?.(this.sessionName).catch(() => null);
    if (this.fitSeen !== seen || !clients) return;
    for (const c of clients) if (c.focused) seen.focused.add(c.name);
    seen.present = new Set(clients.map((c) => c.name));
  }

  /** On the liveness tick, under "lease": a native client (a Herdr tile, a person's own attach) that gains focus or types after the
   *  current fit began takes the size: the fit is given back and the window fitted to that client, and viewers are told who has it.
   *  A client the size was handed to is named until it loses focus or leaves. */
  private async watchSizing(): Promise<void> {
    if (this.sizingBusy || this.torndown || this.sizingMode() !== "lease" || !this.tmux.listSizingClients || (!this.fit && !this.external)) return;
    this.sizingBusy = true;
    try {
      const clients = await this.tmux.listSizingClients(this.sessionName).catch(() => null);
      if (!clients || this.torndown) return;
      const drivers = clients.filter((c) => !c.control && !c.readonly && !c.ignoreSize && c.width > 0 && c.height > 0);
      if (this.fit && this.fitSeen) {
        const seen = this.fitSeen;
        for (const name of [...seen.focused]) if (!drivers.some((c) => c.name === name && c.focused)) seen.focused.delete(name);
        // The holder's own typing counts too: a native client's activity before the holder's last key (both inside one tick) doesn't take it.
        const typedAt = Math.floor(this.fit.lastInputAt / 1000);
        const judged = typedAt > seen.at ? { ...seen, at: typedAt } : seen;
        const taker = drivers.find((c) => takesSize(c, judged));
        if (taker) await this.handTo(taker);
      } else if (this.external && !this.fit) {
        const c = drivers.find((x) => x.name === this.external?.client);
        if (!c || !c.focused) { this.external = null; this.notifyFit(); }
      }
    } finally { this.sizingBusy = false; }
  }

  private async handTo(c: { name: string; width: number; height: number }): Promise<void> {
    const f = this.fit;
    if (!f) return;
    this.external = { label: "a terminal on this computer", client: c.name };
    if (!(await this.releaseFit(f.sub, "taken"))) { this.external = null; return; }
  }

  /** The holder renews its lease while it types. A renewal from anyone else, or for an earlier fit, does nothing. */
  renewFit(sub: TerminalSubscriber): boolean {
    if (!this.fit || this.fit.sub !== sub) return false;
    this.armFit(this.fit.gen);
    return true;
  }

  private armFit(gen: number): void {
    if (!this.fit || this.fit.gen !== gen) return;
    if (this.fit.timer) clearTimeout(this.fit.timer);
    this.fit.timer = setTimeout(() => {
      if (!this.fit || this.fit.gen !== gen) return;
      void this.releaseFit(this.fit.sub, "lease");
    }, this.fitLeaseMs);
    this.fit.timer.unref?.();
    if (Date.now() - this.fit.lastInputAt > this.fitIdleMs) void this.releaseFit(this.fit.sub, "idle");
  }

  /** Who holds a fit now (its label), or null. */
  fitHolder(): string | null { return this.fit ? this.fit.label : this.external?.label ?? null; }

  /**
   * Give a fit's size back. `by`: the holder (leaving Type, a missed lease, idle, disconnect), or any viewer that chose
   * "Give the size back" (reason "given-back", an explicit person's act). It acts only on the fit current when it was called: a later fit by
   * someone else is never undone. The fit's pin record is let go through releasePin, so a newer pin (a readable capture, a
   * fixed-geometry broker) keeps the window; with this broker's own fixed geometry, the window goes back to that size.
   */
  async releaseFit(by: TerminalSubscriber, reason: "given-back" | "released" | "lease" | "idle" | "disconnected" | "taken" = "released"): Promise<boolean> {
    // This viewer letting go while its own newest fit request is still being made: that request won't take the window after all. A
    // newer request from another viewer is left alone.
    if (this.fitPending?.sub === by && this.fitPending.gen === this.fitGen) { this.fitGen++; this.fitPending = null; }
    const f = this.fit;
    if (!f) return false;
    // Only "Give the size back" (a person's explicit act, from any viewer) releases someone else's fit. Everything automatic,
    // a page leaving Type or closing included, releases only the sender's own: a page whose lease lapsed while it was hidden
    // must never undo the fit another viewer took since.
    if (reason !== "given-back" && f.sub !== by) return false;
    const gen = f.gen;
    const done = await withWindowPin(f.window, async () => {
      if (!this.fit || this.fit.gen !== gen) return false;   // superseded meanwhile
      if (this.fit.timer) clearTimeout(this.fit.timer);
      this.fit = null;
      return true;
    });
    if (!done) return false;
    const result = await releasePin(this.tmux, f.window, f.holder, this.clearFitBefore(f), { afterGiveBack: this.sizeBack(f) }).catch(() => "failed" as const);
    this.handSizeOn(f, result);
    // This broker's own fixed geometry still holds the window: put its size back (no other fit has started meanwhile).
    if (result === "kept-by-another-holder" && this.pinnedWindow === f.window && !this.fit) {
      await withWindowPin(f.window, async () => { if (!this.fit) await this.tmux.resizeWindow(f.window, this.cols, this.rows).catch(() => {}); });
    }
    if (result === "failed") this.onCleanup?.(`window:${f.window}`, new Error(`terminal ${this.sessionName}: a fit's size could not be given back`));
    this.notifyFit();
    return true;
  }

  /** At teardown: the fit goes before this broker's own pin, so the last of them gives the window back. */
  private async dropFit(): Promise<void> {
    const f = this.fit;
    if (!f) return;
    if (f.timer) clearTimeout(f.timer);
    this.fit = null;
    const result = await releasePin(this.tmux, f.window, f.holder, this.clearFitBefore(f), { afterGiveBack: this.sizeBack(f) }).catch(() => "failed" as const);
    this.handSizeOn(f, result);
    if (result === "failed") this.onCleanup?.(`window:${f.window}`, new Error(`terminal ${this.sessionName}: a fit's size could not be given back`));
  }

  /** A fit let go while a newer fit already held its window (it started between the two): that fit found the window pinned and had no
   *  size from before to give back, so it takes this one's. Without it, the window would stay at a phone's size after its give-back. */
  private handSizeOn(f: { window: string; before: { width: number; height: number } | null }, result: string): void {
    if (result === "kept-by-another-holder" && f.before && this.fit && this.fit.window === f.window && !this.fit.before) this.fit.before = f.before;
  }

  /** Release a holder a superseded fit recorded (fitTo's orphan), outside the window's queue, which releasePin takes itself. While a newer
   *  holder remains it only drops this one, and a newer fit that found the window already pinned learns the size from before both; as
   *  the last holder it gives the window back as a fit's give-back does. */
  private async releaseOrphan(window: string, o: { holder: string; before: { width: number; height: number } | null }, size: { cols: number; rows: number }): Promise<void> {
    const f = { window, before: o.before, size };
    const result = await releasePin(this.tmux, window, o.holder, this.clearFitBefore(f), { afterGiveBack: this.sizeBack(f) }).catch(() => "failed" as const);
    if (result === "failed") { this.onCleanup?.(`window:${window}`, new Error(`terminal ${this.sessionName}: a fit's size could not be given back`)); return; }
    this.handSizeOn(f, result);
  }

  /** As the last holder, before the window gets its own sizing back: the record of the size from before the fit goes. */
  private clearFitBefore(f: { window: string }): () => Promise<void> {
    return async () => { await this.tmux.restoreWindowOption?.(f.window, FIT_BEFORE_OPTION, null).catch(() => {}); };
  }

  /** Once the window has its own sizing back: when nothing resized it from the fit's size (no client sizes it, or the person's tmux has
   *  window-size manual, set globally), the size from before the fit goes back, and the window its own setting again (resize-window
   *  fixes a window by itself). When a client did size it, nothing more: resizing to the size from before first would show that size
   *  for a moment, and the agent redraws for every size it's given. */
  private sizeBack(f: { window: string; before: { width: number; height: number } | null; size: { cols: number; rows: number } }): (own: string | null) => Promise<void> {
    return async (own) => {
      const before = f.before;
      if (!before || (before.width === f.size.cols && before.height === f.size.rows)) return;
      // This window's own size (the session may have moved to another window since: a fit that moved gives this one back).
      const now = await this.tmux.getPaneCursorPosition(f.window).catch(() => null);
      if (!now || now.width !== f.size.cols || now.height !== f.size.rows) return;
      await this.tmux.resizeWindow(f.window, before.width, before.height).catch(() => {});
      await this.tmux.restoreWindowOption?.(f.window, "window-size", own).catch(() => {});
    };
  }

  /** Let go of the pinned window, once: drop this broker from its holders, and when no live holder is left, give back
   *  the `window-size` it had before the first pin. */
  private async restoreWindowSize(): Promise<void> {
    await this.dropFit();
    const window = this.pinnedWindow;
    this.pinnedWindow = null;
    if (window) {
      try {
        const result = await releasePin(this.tmux, window, this.holder);
        if (result === "failed") throw new Error("window sizing could not be restored");
        // releasePin also answers "not-listed" when the pin record couldn't be read, since a window read can't tell a
        // gone window from an unreadable one. Only the window itself, classified absent, proves this terminal's sizing
        // went with it: the window can outlive this session when it's linked into another one.
        if (result === "not-listed" && (await this.tmux.probeTarget?.(window))?.state !== "absent") {
          throw new Error("its pin record couldn't be read or no longer lists this terminal, so whether its sizing was given back is unknown");
        }
        // Given back, or the window proved absent: either clears an earlier failure recorded for it, by any terminal.
        if (result === "given-back" || result === "not-listed") this.onCleanup?.(`window:${window}`, null);
      } catch (error) {
        this.onCleanup?.(`window:${window}`, new Error(`terminal ${this.sessionName}: window ${window} cleanup failed: ${String(error)}`));
      }
    }
  }

  private async stopPipe(context: string): Promise<void> {
    const pane = this.pipePane;
    const resource = `pipe:${pane ?? this.sessionName}`;
    try {
      // Stop it on the pane it runs on, held to the server that pane was named on: a replaced server's pane with the same
      // id is left alone, and the stop fails. A failed stop is done only when that pane is classified absent; with no pane
      // named, nothing can prove the pipe gone, so the failure stays.
      const target = pane ?? this.sessionName;
      const result = await (this.pipeServer ? this.tmux.stopPipePane(target, this.pipeServer) : this.tmux.stopPipePane(target));
      // Another server answered: nothing it says, its pane's absence included, can show this pipe gone.
      if (!result.ok && result.code === "guard_target_changed") throw new Error(`${result.code}: ${result.message}`);
      // The pane's absence counts only from the server it was named on.
      if (!result.ok && !(pane && this.pipeServer && (await this.tmux.probeTarget?.(pane, this.pipeServer))?.state === "absent")) {
        throw new Error(`${result.code}: ${result.message}`);
      }
      // Stopped by session after the pane read failed: the session's active pane may not be the one the pipe started on.
      if (this.pipePaneUnknown) throw new Error("its pane couldn't be named when the pipe started, so a stop by session can't show the pipe's own pane stopped");
      this.onCleanup?.(resource, null);
    } catch (error) {
      // Ordinary detach remains best-effort; shutdown must remember its unverified cleanup even after eviction.
      this.onCleanup?.(resource, new Error(`terminal ${this.sessionName}: ${context} pipe stop failed: ${String(error)}`));
    }
  }

  private removeOutput(outputPath: string): void {
    try {
      fs.unlinkSync(outputPath);
      this.onCleanup?.(`file:${outputPath}`, null);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") this.onCleanup?.(`file:${outputPath}`, null);
      else this.onCleanup?.(`file:${outputPath}`, new Error(`terminal ${this.sessionName}: output cleanup failed: ${String(error)}`));
    }
  }

  private teardownResources(): void {
    if (this.tailInterval) {
      clearInterval(this.tailInterval);
      this.tailInterval = null;
    }
    this.tailWatcher?.close();
    this.tailWatcher = null;
    if (this.livenessInterval) {
      clearInterval(this.livenessInterval);
      this.livenessInterval = null;
    }
    if (this.reseedTimer) {
      clearTimeout(this.reseedTimer);
      this.reseedTimer = null;
    }
    if (this.outputPath) {
      this.removeOutput(this.outputPath);
      this.outputPath = null;
    }
    this.lastSize = 0;
    this.outputDecoder = new StringDecoder("utf8");
    this.sentGeometry.clear();
    // Clear the history ring so a torn-down broker leaks no retained output.
    this.history = [];
    this.historyBytes = 0;
  }

  /** An HTTP write is a boundary between key batches, and occupies the same input sequence as a complete submit. */
  externalInput(op: () => Promise<void>): Promise<void> {
    this.keyBatch = null;
    return this.enqueueInput(op);
  }

  private enqueueInput(op: () => Promise<void>): Promise<void> {
    if (this.sequenceInput) return this.sequenceInput(op);
    const run = this.inputQueue.then(op, op);
    this.inputQueue = run.catch(() => {});
    return run;
  }
}

/**
 * Daemon-owned registry of brokers keyed by canonical session name. Create the
 * broker on the first subscriber for a session; reuse it for later subscribers
 * (so only one pipe-pane exists per session); evict it when it empties.
 */
export class TerminalBrokerRegistry {
  private readonly brokers = new Map<string, TerminalSessionBroker>();
  private readonly pendingTeardown = new Map<string, Promise<void>>();
  private readonly cleanupErrors = new Map<string, Error>();
  private readonly inputQueues = new Map<string, Promise<void>>();

  constructor(private readonly tmux: BrokerTmux, private readonly opts: BrokerOptions = {}) {}

  get size(): number {
    return this.brokers.size;
  }

  get(sessionName: string): TerminalSessionBroker | undefined {
    const broker = this.brokers.get(sessionName);
    return broker && !broker.isTorndown ? broker : undefined;
  }

  private closing: Promise<void> | null = null;

  /** Image typing shares a session's submit sequence without starting a terminal pipe or requiring a viewer. */
  externalInput(sessionName: string, op: () => Promise<void>): Promise<void> {
    if (this.closing) return Promise.reject(new Error("the terminal broker registry is shutting down"));
    const broker = this.get(sessionName);
    return broker ? broker.externalInput(op) : this.sequenceInput(sessionName, op);
  }

  private sequenceInput(sessionName: string, op: () => Promise<void>): Promise<void> {
    const run = (this.inputQueues.get(sessionName) ?? Promise.resolve()).then(op, op);
    const tail = run.catch(() => {});
    this.inputQueues.set(sessionName, tail);
    void tail.then(() => { if (this.inputQueues.get(sessionName) === tail) this.inputQueues.delete(sessionName); });
    return run;
  }

  /** Shutdown: tear down every broker this registry holds, including one still opening its pipe, one already tearing
   *  down after its last viewer left, and any teardown a replaced broker left pending. No attach starts afterwards; one
   *  already waiting finds its broker torn down and closes its viewer. Rejects if any cleanup failed. */
  dispose(): Promise<void> {
    this.closing ??= Promise.allSettled([
      ...[...this.brokers.values()].map((broker) => broker.dispose()),
      ...this.pendingTeardown.values(),
      ...this.inputQueues.values(),
    ]).then((results) => {
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
      }
      if (this.cleanupErrors.size) throw this.cleanupErrors.values().next().value;
    });
    return this.closing;
  }

  /** Get-or-create the broker for a session, attach the subscriber, return the broker. */
  async attach(sessionName: string, sub: TerminalSubscriber): Promise<TerminalSessionBroker> {
    if (this.closing) throw new Error("the terminal broker registry is shutting down");
    let broker = this.brokers.get(sessionName);
    if (!broker || broker.isTorndown) {
      const priorTeardown = broker?.teardownComplete;
      broker = new TerminalSessionBroker(sessionName, this.tmux, {
        ...this.opts,
        sequenceInput: (op) => this.sequenceInput(sessionName, op),
        onCleanup: (resource, error) => {
          if (error) this.cleanupErrors.set(resource, error);
          else this.cleanupErrors.delete(resource);
          this.opts.onCleanup?.(resource, error);
        },
        onEmpty: (name) => {
          if (this.brokers.get(name) === broker) {
            this.brokers.delete(name);
          }
          this.opts.onEmpty?.(name);
        },
      });
      this.brokers.set(sessionName, broker);
      if (priorTeardown) {
        const pending = this.pendingTeardown.get(sessionName);
        const p = Promise.allSettled(
          pending ? [pending, priorTeardown] : [priorTeardown],
        ).then((results) => {
          for (const result of results) {
            if (result.status === "rejected") throw result.reason;
          }
        }).finally(() => {
          if (this.pendingTeardown.get(sessionName) === p) {
            this.pendingTeardown.delete(sessionName);
          }
        });
        this.pendingTeardown.set(sessionName, p);
      }
    }
    const pending = this.pendingTeardown.get(sessionName);
    if (pending) {
      await pending;
    }
    try {
      await broker.attach(sub);
    } catch (error) {
      // A rejected open never registers the subscriber, so detach cannot evict
      // this broker or remove a partially created output file.
      await broker.dispose();
      throw error;
    }
    return broker;
  }
}
